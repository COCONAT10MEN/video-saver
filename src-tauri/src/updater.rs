use crate::config::{get_app_dir, GITHUB_REPO, VERSION};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub ok: bool,
    pub update_available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_notes: Option<String>,
    pub release_url: Option<String>,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GhAsset {
    pub name: String,
    pub browser_download_url: String,
    #[serde(default)]
    pub size: u64,
}

pub fn parse_semver(tag: &str) -> (u32, u32, u32, u32) {
    let clean = tag.trim().trim_start_matches(|c| c == 'v' || c == 'V');
    let nums: Vec<u32> = clean
        .split(|c: char| !c.is_ascii_digit())
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<u32>().ok())
        .collect();
    (
        nums.first().copied().unwrap_or(0),
        nums.get(1).copied().unwrap_or(0),
        nums.get(2).copied().unwrap_or(0),
        nums.get(3).copied().unwrap_or(0),
    )
}

pub fn select_asset<'a>(assets: &'a [GhAsset], plat: &str) -> Option<&'a GhAsset> {
    let p = plat.to_lowercase();
    for a in assets {
        let low = a.name.to_lowercase();
        if p.starts_with("win") && low.ends_with(".exe") && (low.contains("setup") || low.contains("videosaver")) {
            return Some(a);
        }
        if p.starts_with("linux") && (low.ends_with(".tar.gz") || low.ends_with(".tgz")) && low.contains("linux") {
            return Some(a);
        }
        if p == "macos" && low.ends_with(".dmg") {
            return Some(a);
        }
    }
    None
}

pub async fn check_for_updates(current_version: &str) -> UpdateCheckResult {
    let cur = if current_version.is_empty() { VERSION } else { current_version };
    let url = format!("https://api.github.com/repos/{}/releases/latest", GITHUB_REPO);
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .user_agent(format!("VideoSaver/{}", cur))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return UpdateCheckResult {
                ok: false,
                update_available: false,
                current_version: cur.to_string(),
                latest_version: None,
                release_notes: None,
                release_url: None,
                asset_name: None,
                asset_url: None,
                asset_size: 0,
                error: Some(e.to_string()),
            };
        }
    };

    let resp = match client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return UpdateCheckResult {
                ok: false,
                update_available: false,
                current_version: cur.to_string(),
                latest_version: None,
                release_notes: None,
                release_url: None,
                asset_name: None,
                asset_url: None,
                asset_size: 0,
                error: Some(e.to_string()),
            };
        }
    };

    if !resp.status().is_success() {
        return UpdateCheckResult {
            ok: false,
            update_available: false,
            current_version: cur.to_string(),
            latest_version: None,
            release_notes: None,
            release_url: None,
            asset_name: None,
            asset_url: None,
            asset_size: 0,
            error: Some(format!("HTTP {}", resp.status())),
        };
    }

    let data: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            return UpdateCheckResult {
                ok: false,
                update_available: false,
                current_version: cur.to_string(),
                latest_version: None,
                release_notes: None,
                release_url: None,
                asset_name: None,
                asset_url: None,
                asset_size: 0,
                error: Some(e.to_string()),
            };
        }
    };

    let latest = data
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .trim_start_matches(|c| c == 'v' || c == 'V')
        .to_string();
    let assets: Vec<GhAsset> = data
        .get("assets")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let picked = select_asset(&assets, std::env::consts::OS);
    let is_newer = !latest.is_empty() && parse_semver(&latest) > parse_semver(cur);
    UpdateCheckResult {
        ok: true,
        update_available: is_newer,
        current_version: cur.to_string(),
        latest_version: if latest.is_empty() { Some(cur.to_string()) } else { Some(latest) },
        release_notes: data.get("body").and_then(|v| v.as_str()).map(|s| s.trim().to_string()),
        release_url: data
            .get("html_url")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| Some(format!("https://github.com/{}/releases/latest", GITHUB_REPO))),
        asset_name: picked.map(|a| a.name.clone()),
        asset_url: picked.map(|a| a.browser_download_url.clone()),
        asset_size: picked.map(|a| a.size).unwrap_or(0),
        error: None,
    }
}

pub async fn download_and_apply_update<F>(
    asset_url: &str,
    asset_name: &str,
    progress_cb: F,
) -> Result<String, String>
where
    F: Fn(f64, &str) + Send + Sync,
{
    let tmp_dir = std::env::temp_dir().join(format!("videosaver-upd-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
    let dest = tmp_dir.join(asset_name);

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .user_agent(format!("VideoSaver/{}", VERSION))
        .build()
        .map_err(|e| e.to_string())?;

    let mut resp = client.get(asset_url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Download failed: HTTP {}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    let mut got: u64 = 0;
    let mut file = fs::File::create(&dest).map_err(|e| e.to_string())?;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        got += chunk.len() as u64;
        if total > 0 {
            let frac = (got as f64 / total as f64).min(0.9);
            progress_cb(frac, &format!("Downloading update ({} MB)…", got / 1_048_576));
        }
    }
    drop(file);
    progress_cb(0.94, "Installing update…");

    #[cfg(windows)]
    {
        Command::new(&dest)
            .args(["/SILENT", "/CLOSEAPPLICATIONS", "/RESTARTAPPLICATIONS"])
            .spawn()
            .map_err(|e| e.to_string())?;
        progress_cb(1.0, "Installer launched");
        return Ok(dest.to_string_lossy().to_string());
    }

    #[cfg(unix)]
    {
        let target_dir = get_app_dir();
        let extract_dir = tmp_dir.join("extracted");
        fs::create_dir_all(&extract_dir).map_err(|e| e.to_string())?;
        let gz = fs::File::open(&dest).map_err(|e| e.to_string())?;
        let dec = flate2::read::GzDecoder::new(gz);
        let mut ar = tar::Archive::new(dec);
        ar.unpack(&extract_dir).map_err(|e| e.to_string())?;

        let mut src_root = extract_dir.clone();
        if let Ok(mut it) = fs::read_dir(&extract_dir) {
            if let Some(Ok(first)) = it.next() {
                if it.next().is_none() && first.path().is_dir() {
                    src_root = first.path();
                }
            }
        }
        copy_dir_all(&src_root, &target_dir)?;
        let exe = target_dir.join("VideoSaver");
        if exe.is_file() {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&exe, fs::Permissions::from_mode(0o755));
            let _ = Command::new(&exe).arg("--install-extension").status();
            let _ = Command::new(&exe).spawn();
        }
        let _ = fs::remove_dir_all(&tmp_dir);
        progress_cb(1.0, "Update installed");
        Ok(target_dir.to_string_lossy().to_string())
    }
}

#[cfg(unix)]
fn copy_dir_all(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let e = entry.map_err(|e| e.to_string())?;
        let p = e.path();
        let out = dst.join(e.file_name());
        if p.is_dir() {
            copy_dir_all(&p, &out)?;
        } else {
            let tmp: PathBuf = out.with_extension("upd_tmp");
            fs::copy(&p, &tmp).map_err(|e| e.to_string())?;
            fs::rename(&tmp, &out).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_semver_handles_v_prefix() {
        assert_eq!(parse_semver("v1.2.3"), (1, 2, 3, 0));
        assert!(parse_semver("v1.10.0") > parse_semver("v1.9.9"));
        assert!(parse_semver("1.0.0") == parse_semver("v1.0.0"));
    }

    #[test]
    fn select_asset_matches_os() {
        let assets = vec![
            GhAsset { name: "VideoSaver-1.0.0-Setup.exe".into(), browser_download_url: "u1".into(), size: 10 },
            GhAsset { name: "VideoSaver-1.0.0-linux-x86_64.tar.gz".into(), browser_download_url: "u2".into(), size: 20 },
        ];
        assert_eq!(select_asset(&assets, "windows").unwrap().name, "VideoSaver-1.0.0-Setup.exe");
        assert_eq!(select_asset(&assets, "linux").unwrap().name, "VideoSaver-1.0.0-linux-x86_64.tar.gz");
        assert!(select_asset(&assets, "macos").is_none());
    }
}
