#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use walkdir::WalkDir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub fn pack_sfx_archive(stub_exe: &Path, stage_dir: &Path, out_exe: &Path) -> Result<usize, String> {
    if !stub_exe.is_file() {
        return Err(format!("Stub executable not found: {}", stub_exe.display()));
    }
    if !stage_dir.is_dir() {
        return Err(format!("Stage directory not found: {}", stage_dir.display()));
    }
    if let Some(parent) = out_exe.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let mut out = File::create(out_exe).map_err(|e| e.to_string())?;
    let mut stub = File::open(stub_exe).map_err(|e| e.to_string())?;
    io::copy(&mut stub, &mut out).map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())?;

    let mut zw = ZipWriter::new(out);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut count = 0usize;

    for entry in WalkDir::new(stage_dir).into_iter().filter_map(|e| e.ok()) {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let rel = p.strip_prefix(stage_dir).map_err(|e| e.to_string())?;
        let name = rel.to_string_lossy().replace('\\', "/");
        zw.start_file(&name, opts).map_err(|e| e.to_string())?;
        let mut src = File::open(p).map_err(|e| e.to_string())?;
        io::copy(&mut src, &mut zw).map_err(|e| e.to_string())?;
        count += 1;
    }

    let mut finished = zw.finish().map_err(|e| e.to_string())?;
    finished.flush().map_err(|e| e.to_string())?;
    drop(finished);

    // Immediately verify resulting SFX can be read as a valid zip
    verify_sfx_payload(out_exe)?;
    Ok(count)
}

pub fn verify_sfx_payload(exe_path: &Path) -> Result<usize, String> {
    let f = File::open(exe_path).map_err(|e| e.to_string())?;
    let mut ar = ZipArchive::new(f).map_err(|e| format!("Invalid SFX archive: {}", e))?;
    let mut has_bin = false;
    let mut has_manifest = false;
    let total = ar.len();
    for i in 0..total {
        let entry = ar.by_index(i).map_err(|e| e.to_string())?;
        let n = entry.name().replace('\\', "/");
        if n == "VideoSaver.exe" || n == "VideoSaver" {
            has_bin = true;
        } else if n == "extension/manifest.json" {
            has_manifest = true;
        }
    }
    if !has_bin {
        return Err("SFX payload missing VideoSaver(.exe)".to_string());
    }
    if !has_manifest {
        return Err("SFX payload missing extension/manifest.json".to_string());
    }
    Ok(total)
}

pub fn extract_sfx_archive(exe_path: &Path, dst_dir: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(dst_dir).map_err(|e| e.to_string())?;
    let f = File::open(exe_path).map_err(|e| e.to_string())?;
    let mut ar = ZipArchive::new(f).map_err(|e| format!("Could not read setup archive: {}", e))?;

    for i in 0..ar.len() {
        let mut entry = ar.by_index(i).map_err(|e| e.to_string())?;
        let Some(rel) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            continue;
        };
        let out_path = dst_dir.join(rel);
        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = File::create(&out_path).map_err(|e| e.to_string())?;
            io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            if let Some(mode) = entry.unix_mode() {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(mode));
            }
        }
    }

    for name in ["VideoSaver.exe", "VideoSaver"] {
        let cand = dst_dir.join(name);
        if cand.is_file() {
            return Ok(cand);
        }
    }
    Err("Extracted payload did not contain VideoSaver executable".to_string())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();

    if let Some(pos) = args.iter().position(|a| a == "--pack") {
        if args.len() < pos + 4 {
            eprintln!("Usage: video-saver-setup --pack <stub_exe> <stage_dir> <out_exe>");
            std::process::exit(2);
        }
        match pack_sfx_archive(
            Path::new(&args[pos + 1]),
            Path::new(&args[pos + 2]),
            Path::new(&args[pos + 3]),
        ) {
            Ok(n) => {
                println!("Packed {} files into {}", n, args[pos + 3]);
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("Pack failed: {}", e);
                std::process::exit(1);
            }
        }
    }

    if args.iter().any(|a| a == "--verify-payload") {
        let exe = match std::env::current_exe() {
            Ok(p) => p,
            Err(e) => {
                eprintln!("Failed resolving current_exe: {}", e);
                std::process::exit(1);
            }
        };
        match verify_sfx_payload(&exe) {
            Ok(n) => {
                println!("Verified SFX payload: {} entries", n);
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("Payload verification failed: {}", e);
                std::process::exit(1);
            }
        }
    }

    let silent = args
        .iter()
        .any(|a| a.eq_ignore_ascii_case("/SILENT") || a == "--silent");

    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => std::process::exit(1),
    };
    let tmp_dir = std::env::temp_dir().join(format!("VideoSaver-Setup-{}", std::process::id()));
    if tmp_dir.exists() {
        let _ = fs::remove_dir_all(&tmp_dir);
    }

    let inner_exe = match extract_sfx_archive(&exe, &tmp_dir) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("Setup extraction error: {}", e);
            let _ = fs::remove_dir_all(&tmp_dir);
            std::process::exit(1);
        }
    };

    let mut cmd = Command::new(&inner_exe);
    if silent {
        cmd.arg("--silent-install")
            .arg("--installer-source")
            .arg(&tmp_dir);
    } else {
        cmd.arg("--setup")
            .arg("--installer-source")
            .arg(&tmp_dir);
    }

    let code = cmd
        .status()
        .ok()
        .and_then(|s| s.code())
        .unwrap_or(1);

    let _ = fs::remove_dir_all(&tmp_dir);
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_verify_and_extract_roundtrip_with_stub() {
        let base = std::env::temp_dir().join(format!("vs-sfx-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let stage = base.join("stage");
        fs::create_dir_all(stage.join("extension/icons")).unwrap();
        fs::write(stage.join("VideoSaver.exe"), b"MZ-fake-binary").unwrap();
        fs::write(stage.join("extension/manifest.json"), r#"{"name":"Video Saver"}"#).unwrap();
        fs::write(stage.join("extension/icons/icon128.png"), b"png-bytes").unwrap();

        let stub = base.join("stub.bin");
        fs::write(&stub, b"STUB-HEADER-BYTES-0123456789ABCDEF").unwrap();
        let out = base.join("Setup.exe");

        let count = pack_sfx_archive(&stub, &stage, &out).unwrap();
        assert_eq!(count, 3);
        assert_eq!(verify_sfx_payload(&out).unwrap(), 3);

        let extracted = base.join("extracted");
        let found = extract_sfx_archive(&out, &extracted).unwrap();
        assert_eq!(found, extracted.join("VideoSaver.exe"));
        assert_eq!(fs::read(&found).unwrap(), b"MZ-fake-binary");
        assert!(extracted.join("extension/manifest.json").is_file());
        assert!(extracted.join("extension/icons/icon128.png").is_file());

        let _ = fs::remove_dir_all(&base);
    }
}
