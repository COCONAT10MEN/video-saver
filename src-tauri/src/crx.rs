use crate::config::{find_chrome, get_data_dir, EXTENSION_ID};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use rand::rngs::OsRng;
use rsa::pkcs1::DecodeRsaPrivateKey;
use rsa::pkcs1v15::SigningKey;
use rsa::pkcs8::{DecodePrivateKey, EncodePrivateKey, EncodePublicKey, LineEnding};
use rsa::signature::{RandomizedSigner, SignatureEncoding};
use rsa::{RsaPrivateKey, RsaPublicKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use walkdir::WalkDir;
use zip::write::SimpleFileOptions;
use zip::CompressionMethod;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionStatus {
    pub chrome_found: bool,
    pub extension_id: String,
    pub policy_installed: bool,
    pub unpacked_version: Option<String>,
    pub expected_version: String,
    pub up_to_date: bool,
}

fn pb_varint(mut n: u64, out: &mut Vec<u8>) {
    loop {
        let mut b = (n & 0x7f) as u8;
        n >>= 7;
        if n != 0 {
            b |= 0x80;
        }
        out.push(b);
        if n == 0 {
            break;
        }
    }
}

fn pb_bytes(field: u64, data: &[u8], out: &mut Vec<u8>) {
    pb_varint((field << 3) | 2, out);
    pb_varint(data.len() as u64, out);
    out.extend_from_slice(data);
}

pub fn derive_extension_id(spki_der: &[u8]) -> String {
    let digest = Sha256::digest(spki_der);
    let mut out = String::with_capacity(32);
    for b in &digest[..16] {
        for nib in [(b >> 4) & 0x0f, b & 0x0f] {
            out.push((b'a' + nib) as char);
        }
    }
    out
}

fn load_private_key_pem(pem: &str) -> Result<RsaPrivateKey, String> {
    RsaPrivateKey::from_pkcs8_pem(pem)
        .or_else(|_| RsaPrivateKey::from_pkcs1_pem(pem))
        .map_err(|e| format!("Invalid key.pem: {}", e))
}

pub fn ensure_signing_key(key_path: Option<&Path>) -> Result<(PathBuf, Vec<u8>, String), String> {
    let kp = key_path
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| get_data_dir().join("key.pem"));
    if let Some(parent) = kp.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let priv_key = if kp.is_file() {
        let pem = fs::read_to_string(&kp).map_err(|e| e.to_string())?;
        load_private_key_pem(&pem)?
    } else {
        let k = RsaPrivateKey::new(&mut OsRng, 2048).map_err(|e| e.to_string())?;
        let pem = k.to_pkcs8_pem(LineEnding::LF).map_err(|e| e.to_string())?;
        fs::write(&kp, pem.as_bytes()).map_err(|e| e.to_string())?;
        k
    };
    let pub_key = RsaPublicKey::from(&priv_key);
    let der = pub_key.to_public_key_der().map_err(|e| e.to_string())?.as_bytes().to_vec();
    let ext_id = derive_extension_id(&der);
    Ok((kp, der, ext_id))
}

pub fn pack_crx3(
    ext_dir: &Path,
    key_path: &Path,
    out_crx: &Path,
    version_override: Option<&str>,
) -> Result<(PathBuf, String, String), String> {
    let pem = fs::read_to_string(key_path).map_err(|e| e.to_string())?;
    let priv_key = load_private_key_pem(&pem)?;
    let pub_key = RsaPublicKey::from(&priv_key);
    let pub_der = pub_key.to_public_key_der().map_err(|e| e.to_string())?.as_bytes().to_vec();
    let pub_b64 = B64.encode(&pub_der);
    let ext_id = derive_extension_id(&pub_der);
    let digest = Sha256::digest(&pub_der);
    let crx_id = &digest[..16];

    // Build extension zip in memory
    let mut zip_buf: Vec<u8> = Vec::new();
    {
        let mut zw = zip::ZipWriter::new(Cursor::new(&mut zip_buf));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for entry in WalkDir::new(ext_dir).into_iter().filter_map(|e| e.ok()) {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let rel = match p.strip_prefix(ext_dir) {
                Ok(r) => r,
                Err(_) => continue,
            };
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if rel_str == "EXTENSION_ID.txt" || rel_str.ends_with(".tmp") || rel_str.ends_with(".DS_Store") {
                continue;
            }
            zw.start_file(&rel_str, opts).map_err(|e| e.to_string())?;
            if rel_str == "manifest.json" {
                let raw = fs::read_to_string(p).map_err(|e| e.to_string())?;
                let mut mf: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                if let Some(obj) = mf.as_object_mut() {
                    obj.insert("key".to_string(), serde_json::Value::String(pub_b64.clone()));
                    if let Some(v) = version_override {
                        obj.insert("version".to_string(), serde_json::Value::String(v.to_string()));
                    }
                }
                let out_mf = serde_json::to_string_pretty(&mf).map_err(|e| e.to_string())?;
                zw.write_all(out_mf.as_bytes()).map_err(|e| e.to_string())?;
            } else {
                let bytes = fs::read(p).map_err(|e| e.to_string())?;
                zw.write_all(&bytes).map_err(|e| e.to_string())?;
            }
        }
        zw.finish().map_err(|e| e.to_string())?;
    }

    // SignedData protobuf (field 1: crx_id)
    let mut signed_data = Vec::new();
    pb_bytes(1, crx_id, &mut signed_data);

    // CRX3 signed payload: "CRX3 SignedData\0" + u32_le(len(signed_data)) + signed_data + zip
    let mut sign_msg = Vec::with_capacity(16 + 4 + signed_data.len() + zip_buf.len());
    sign_msg.extend_from_slice(b"CRX3 SignedData\x00");
    sign_msg.extend_from_slice(&(signed_data.len() as u32).to_le_bytes());
    sign_msg.extend_from_slice(&signed_data);
    sign_msg.extend_from_slice(&zip_buf);

    let signing_key = SigningKey::<Sha256>::new(priv_key);
    let sig = signing_key.sign_with_rng(&mut OsRng, &sign_msg);

    // AsymmetricKeyProof (field 1: public_key, field 2: signature)
    let mut proof = Vec::new();
    pb_bytes(1, &pub_der, &mut proof);
    pb_bytes(2, sig.to_bytes().as_ref(), &mut proof);

    // CrxFileHeader (field 2: sha256_with_rsa proof, field 10000: signed_header_data)
    let mut header = Vec::new();
    pb_bytes(2, &proof, &mut header);
    pb_bytes(10000, &signed_data, &mut header);

    if let Some(parent) = out_crx.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut out = Vec::with_capacity(12 + header.len() + zip_buf.len());
    out.extend_from_slice(b"Cr24");
    out.extend_from_slice(&3u32.to_le_bytes());
    out.extend_from_slice(&(header.len() as u32).to_le_bytes());
    out.extend_from_slice(&header);
    out.extend_from_slice(&zip_buf);
    fs::write(out_crx, &out).map_err(|e| e.to_string())?;

    Ok((out_crx.to_path_buf(), ext_id, pub_b64))
}

pub fn write_updates_xml(crx_path: &Path, xml_path: &Path, ext_id: &str, version: &str) -> Result<String, String> {
    let abs = fs::canonicalize(crx_path).unwrap_or_else(|_| crx_path.to_path_buf());
    let file_url = url::Url::from_file_path(&abs)
        .map_err(|_| "Could not build file URL for CRX".to_string())?
        .to_string();
    let xml = format!(
        "<?xml version='1.0' encoding='UTF-8'?>\n<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>\n  <app appid='{}'>\n    <updatecheck codebase='{}' version='{}' />\n  </app>\n</gupdate>\n",
        ext_id, file_url, version
    );
    if let Some(parent) = xml_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(xml_path, xml.as_bytes()).map_err(|e| e.to_string())?;
    let abs_xml = fs::canonicalize(xml_path).unwrap_or_else(|_| xml_path.to_path_buf());
    url::Url::from_file_path(&abs_xml)
        .map(|u| u.to_string())
        .map_err(|_| "Could not build file URL for updates.xml".to_string())
}

pub fn install_extension_policy(
    crx_path: &Path,
    xml_path: &Path,
    ext_id: &str,
    version: &str,
) -> Result<serde_json::Value, String> {
    let xml_url = write_updates_xml(crx_path, xml_path, ext_id, version)?;
    let entry = format!("{};{}", ext_id, xml_url);

    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE};
        use winreg::RegKey;
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let (key, _) = hklm
            .create_subkey(r"SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist")
            .map_err(|e| format!("Admin permissions required to register Chrome policy: {}", e))?;
        let mut idx = 1u32;
        let mut slot: Option<String> = None;
        if let Ok(rkey) = hklm.open_subkey_with_flags(
            r"SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist",
            KEY_READ | KEY_WRITE,
        ) {
            for item in rkey.enum_values().flatten() {
                let (name, val) = item;
                let s = val.to_string();
                if s.starts_with(ext_id) {
                    slot = Some(name);
                    break;
                }
                if let Ok(n) = name.parse::<u32>() {
                    if n >= idx {
                        idx = n + 1;
                    }
                }
            }
        }
        let target_name = slot.unwrap_or_else(|| idx.to_string());
        key.set_value(&target_name, &entry).map_err(|e| e.to_string())?;
        return Ok(serde_json::json!({
            "ok": true, "extId": ext_id, "version": version, "entry": entry,
        }));
    }

    #[cfg(unix)]
    {
        use std::process::Command;
        let pol_path = Path::new("/etc/opt/chrome/policies/managed/local-extensions.json");
        let mut data: serde_json::Value = fs::read_to_string(pol_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| serde_json::json!({}));
        let obj = data.as_object_mut().ok_or("Invalid policy JSON")?;
        let list = obj
            .entry("ExtensionInstallForcelist")
            .or_insert_with(|| serde_json::json!([]));
        let arr = list.as_array_mut().ok_or("ExtensionInstallForcelist is not an array")?;
        arr.retain(|v| !v.as_str().map_or(false, |s| s.starts_with(ext_id)));
        arr.push(serde_json::Value::String(entry.clone()));
        let text = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())? + "\n";

        let tmp = std::env::temp_dir().join("vs-local-extensions.json");
        fs::write(&tmp, text.as_bytes()).map_err(|e| e.to_string())?;
        let cmd_str = format!(
            "mkdir -p /etc/opt/chrome/policies/managed && install -m 644 '{}' '{}'",
            tmp.to_string_lossy(),
            pol_path.to_string_lossy()
        );
        let direct = fs::create_dir_all(pol_path.parent().unwrap())
            .and_then(|_| fs::write(pol_path, text.as_bytes()));
        if direct.is_err() {
            let sudo_ok = Command::new("sudo").args(["-n", "sh", "-c", &cmd_str]).status().map(|s| s.success()).unwrap_or(false);
            if !sudo_ok {
                let pk_ok = Command::new("pkexec").args(["sh", "-c", &cmd_str]).status().map(|s| s.success()).unwrap_or(false);
                if !pk_ok {
                    let _ = fs::remove_file(&tmp);
                    return Err("Could not write Chrome policy (needs sudo or pkexec)".to_string());
                }
            }
        }
        let _ = fs::remove_file(&tmp);
        Ok(serde_json::json!({
            "ok": true, "extId": ext_id, "version": version, "entry": entry,
        }))
    }
}

pub fn uninstall_extension_policy(ext_id: &str) -> Result<serde_json::Value, String> {
    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE};
        use winreg::RegKey;
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        if let Ok(key) = hklm.open_subkey_with_flags(
            r"SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist",
            KEY_READ | KEY_WRITE,
        ) {
            let to_del: Vec<String> = key
                .enum_values()
                .flatten()
                .filter(|(_, v)| v.to_string().starts_with(ext_id))
                .map(|(n, _)| n)
                .collect();
            for n in to_del {
                let _ = key.delete_value(&n);
            }
        }
        return Ok(serde_json::json!({ "ok": true }));
    }

    #[cfg(unix)]
    {
        use std::process::Command;
        let pol_path = Path::new("/etc/opt/chrome/policies/managed/local-extensions.json");
        if !pol_path.exists() {
            return Ok(serde_json::json!({ "ok": true }));
        }
        let mut data: serde_json::Value = match fs::read_to_string(pol_path).ok().and_then(|s| serde_json::from_str(&s).ok()) {
            Some(v) => v,
            None => return Ok(serde_json::json!({ "ok": true })),
        };
        if let Some(arr) = data.get_mut("ExtensionInstallForcelist").and_then(|v| v.as_array_mut()) {
            arr.retain(|v| !v.as_str().map_or(false, |s| s.starts_with(ext_id)));
        }
        let text = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())? + "\n";
        if fs::write(pol_path, text.as_bytes()).is_err() {
            let tmp = std::env::temp_dir().join("vs-local-extensions.json");
            fs::write(&tmp, text.as_bytes()).map_err(|e| e.to_string())?;
            let cmd_str = format!("install -m 644 '{}' '{}'", tmp.to_string_lossy(), pol_path.to_string_lossy());
            let _ = Command::new("sudo").args(["-n", "sh", "-c", &cmd_str]).status();
            let _ = fs::remove_file(&tmp);
        }
        Ok(serde_json::json!({ "ok": true }))
    }
}

pub fn get_extension_status(ext_id: &str, expected_version: &str) -> ExtensionStatus {
    let chrome_found = find_chrome().is_some();
    let mut policy_installed = false;
    let mut unpacked_version: Option<String> = None;

    #[cfg(windows)]
    {
        use winreg::enums::HKEY_LOCAL_MACHINE;
        use winreg::RegKey;
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        if let Ok(key) = hklm.open_subkey(r"SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist") {
            policy_installed = key.enum_values().flatten().any(|(_, v)| v.to_string().starts_with(ext_id));
        }
        if let Some(la) = std::env::var_os("LOCALAPPDATA") {
            let ext_dir = PathBuf::from(la).join("Google/Chrome/User Data/Default/Extensions").join(ext_id);
            if let Ok(entries) = fs::read_dir(ext_dir) {
                let mut vers: Vec<String> = entries
                    .flatten()
                    .filter(|e| e.path().is_dir())
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .collect();
                vers.sort();
                unpacked_version = vers.pop().map(|s| s.split('_').next().unwrap_or(&s).to_string());
            }
        }
    }

    #[cfg(unix)]
    {
        let pol_path = Path::new("/etc/opt/chrome/policies/managed/local-extensions.json");
        if let Ok(raw) = fs::read_to_string(pol_path) {
            if let Ok(data) = serde_json::from_str::<serde_json::Value>(&raw) {
                policy_installed = data
                    .get("ExtensionInstallForcelist")
                    .and_then(|v| v.as_array())
                    .map_or(false, |arr| {
                        arr.iter().any(|x| x.as_str().map_or(false, |s| s.starts_with(ext_id)))
                    });
            }
        }
        if let Some(home) = dirs::home_dir() {
            let ext_dir = home.join(".config/google-chrome/Default/Extensions").join(ext_id);
            if let Ok(entries) = fs::read_dir(ext_dir) {
                let mut vers: Vec<String> = entries
                    .flatten()
                    .filter(|e| e.path().is_dir())
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .collect();
                vers.sort();
                unpacked_version = vers.pop().map(|s| s.split('_').next().unwrap_or(&s).to_string());
            }
        }
    }

    let up_to_date = unpacked_version.as_deref() == Some(expected_version);
    ExtensionStatus {
        chrome_found,
        extension_id: if ext_id.is_empty() { EXTENSION_ID.to_string() } else { ext_id.to_string() },
        policy_installed,
        unpacked_version,
        expected_version: expected_version.to_string(),
        up_to_date,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derive_id_is_deterministic_32_a_to_p() {
        let id1 = derive_extension_id(b"sample-spki-der");
        let id2 = derive_extension_id(b"sample-spki-der");
        assert_eq!(id1, id2);
        assert_eq!(id1.len(), 32);
        assert!(id1.chars().all(|c| ('a'..='p').contains(&c)));
    }

    #[test]
    fn pack_crx3_and_pkcs1_fallback() {
        let tmp = std::env::temp_dir().join(format!("vs-crx-test-{}", uuid::Uuid::new_v4().simple()));
        let ext_dir = tmp.join("ext");
        fs::create_dir_all(&ext_dir).unwrap();
        fs::write(
            ext_dir.join("manifest.json"),
            r#"{"manifest_version":3,"name":"Test","version":"0.1.0"}"#,
        )
        .unwrap();
        fs::write(ext_dir.join("bg.js"), "console.log('ok');").unwrap();

        let kp = tmp.join("key.pem");
        let (_, _, id_a) = ensure_signing_key(Some(&kp)).unwrap();
        let out_crx = tmp.join("test.crx");
        let (_, id_b, _) = pack_crx3(&ext_dir, &kp, &out_crx, Some("1.0.0")).unwrap();
        assert_eq!(id_a, id_b);
        let bytes = fs::read(&out_crx).unwrap();
        assert!(bytes.starts_with(b"Cr24"));
        let ver = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        assert_eq!(ver, 3);

        // Verify PKCS#1 PEM loads via fallback
        let priv_k = RsaPrivateKey::from_pkcs8_pem(&fs::read_to_string(&kp).unwrap()).unwrap();
        use rsa::pkcs1::EncodeRsaPrivateKey;
        let pkcs1 = priv_k.to_pkcs1_pem(LineEnding::LF).unwrap();
        let reloaded = load_private_key_pem(&pkcs1).unwrap();
        let pub_der = RsaPublicKey::from(&reloaded).to_public_key_der().unwrap();
        assert_eq!(derive_extension_id(pub_der.as_bytes()), id_a);

        let _ = fs::remove_dir_all(&tmp);
    }
}
