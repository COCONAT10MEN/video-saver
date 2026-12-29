use crate::config::{binary_exists, find_binary};
use regex::Regex;
use rustfft::{num_complex::Complex, FftPlanner};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn quiet_command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn ffmpeg_bin() -> String {
    find_binary("ffmpeg")
}

pub fn ffprobe_bin() -> String {
    find_binary("ffprobe")
}

pub fn tools_available() -> (bool, bool) {
    (binary_exists(&ffmpeg_bin()), binary_exists(&ffprobe_bin()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeInfo {
    pub duration: f64,
    pub fps: f64,
    pub width: u32,
    pub height: u32,
    pub has_audio: bool,
}

fn parse_fps(s: &str) -> Option<f64> {
    if s.is_empty() || s == "0/0" || s == "N/A" {
        return None;
    }
    if let Some((n, d)) = s.split_once('/') {
        let nf: f64 = n.parse().ok()?;
        let df: f64 = d.parse().ok()?;
        if df > 0.0 && nf > 0.0 {
            return Some(nf / df);
        }
        return None;
    }
    s.parse::<f64>().ok().filter(|v| *v > 0.0)
}

pub fn probe(path: &Path) -> Result<ProbeInfo, String> {
    let out = quiet_command(&ffprobe_bin())
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,width,height,r_frame_rate,avg_frame_rate,duration:format=duration",
            "-of",
            "json",
        ])
        .arg(path)
        .output()
        .map_err(|e| format!("ffprobe failed: {}", e))?;
    if !out.status.success() {
        return Err(format!("ffprobe error: {}", String::from_utf8_lossy(&out.stderr)));
    }
    let data: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    let streams = data
        .get("streams")
        .and_then(|v| v.as_array())
        .ok_or("No streams in media file")?;
    let v = streams
        .iter()
        .find(|s| s.get("codec_type").and_then(|c| c.as_str()) == Some("video"))
        .ok_or("No video stream found")?;
    let has_audio = streams
        .iter()
        .any(|s| s.get("codec_type").and_then(|c| c.as_str()) == Some("audio"));

    let mut duration = v
        .get("duration")
        .and_then(|d| d.as_str())
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|d| *d > 0.0)
        .or_else(|| {
            data.get("format")
                .and_then(|f| f.get("duration"))
                .and_then(|d| d.as_str())
                .and_then(|s| s.parse::<f64>().ok())
                .filter(|d| *d > 0.0)
        })
        .unwrap_or(0.0);

    if duration <= 0.0 {
        let res = quiet_command(&ffmpeg_bin())
            .args(["-hide_banner", "-i"])
            .arg(path)
            .args(["-map", "0:v:0", "-f", "null", "-"])
            .output();
        if let Ok(r) = res {
            let txt = String::from_utf8_lossy(&r.stderr);
            let re = Regex::new(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)").unwrap();
            for cap in re.captures_iter(&txt) {
                let h: f64 = cap[1].parse().unwrap_or(0.0);
                let m: f64 = cap[2].parse().unwrap_or(0.0);
                let s: f64 = cap[3].parse().unwrap_or(0.0);
                duration = h * 3600.0 + m * 60.0 + s;
            }
        }
    }
    if duration <= 0.0 {
        return Err(format!("Could not determine duration of {}", path.display()));
    }

    let avg_fps = v.get("avg_frame_rate").and_then(|s| s.as_str()).and_then(parse_fps);
    let r_fps = v.get("r_frame_rate").and_then(|s| s.as_str()).and_then(parse_fps);
    let fps = avg_fps
        .filter(|f| *f >= 5.0 && *f <= 120.0)
        .or_else(|| r_fps.filter(|f| *f >= 5.0 && *f <= 120.0))
        .unwrap_or(25.0);

    Ok(ProbeInfo {
        duration,
        fps,
        width: v.get("width").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
        height: v.get("height").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
        has_audio,
    })
}

fn decode_mono_pcm(path: &Path, start: f64, dur: f64, rate: u32) -> Vec<f32> {
    let out = quiet_command(&ffmpeg_bin())
        .args(["-v", "error", "-ss", &format!("{:.3}", start.max(0.0)), "-t", &format!("{:.3}", dur.max(0.5)), "-i"])
        .arg(path)
        .args(["-vn", "-ac", "1", "-ar", &rate.to_string(), "-f", "f32le", "pipe:1"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output();
    let Ok(res) = out else { return Vec::new() };
    if !res.status.success() || res.stdout.len() < 16 {
        return Vec::new();
    }
    res.stdout
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect()
}

/// Find the videoOffset (seconds in part A where part B begins) using FFT cross-correlation.
pub fn find_overlap_offset(part_a: &Path, info_a: &ProbeInfo, part_b: &Path, hint: f64) -> f64 {
    let fallback = hint.clamp(1.0, (info_a.duration - 1.0).max(1.0));
    if !info_a.has_audio {
        return fallback;
    }
    let rate = 8000u32;
    let probe_dur = 10.0f64;
    let a_start = (hint - 12.0).max(0.0);
    let a_len = (info_a.duration - a_start).min(probe_dur + 24.0);
    if a_len < 3.0 {
        return fallback;
    }
    let sig_a = decode_mono_pcm(part_a, a_start, a_len, rate);
    let sig_b = decode_mono_pcm(part_b, 0.0, probe_dur.min(a_len * 0.7), rate);
    if sig_a.len() < rate as usize || sig_b.len() < rate as usize {
        return fallback;
    }

    let n = (sig_a.len() + sig_b.len()).next_power_of_two();
    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(n);
    let ifft = planner.plan_fft_inverse(n);

    let mut fa: Vec<Complex<f32>> = vec![Complex::new(0.0, 0.0); n];
    let mut fb: Vec<Complex<f32>> = vec![Complex::new(0.0, 0.0); n];
    for (i, &v) in sig_a.iter().enumerate() {
        fa[i].re = v;
    }
    for (i, &v) in sig_b.iter().enumerate() {
        fb[i].re = v;
    }
    fft.process(&mut fa);
    fft.process(&mut fb);
    for i in 0..n {
        fa[i] *= fb[i].conj();
    }
    ifft.process(&mut fa);

    let max_lag = sig_a.len().saturating_sub(sig_b.len() / 2);
    let mut best_lag = 0usize;
    let mut best_val = f32::NEG_INFINITY;
    for lag in 0..max_lag {
        let v = fa[lag].re;
        if v > best_val {
            best_val = v;
            best_lag = lag;
        }
    }
    let candidate = a_start + (best_lag as f64 / rate as f64);
    if (candidate - hint).abs() <= 14.0 && candidate > 0.5 && candidate < info_a.duration - 0.5 {
        (candidate * 1000.0).round() / 1000.0
    } else {
        fallback
    }
}

pub fn stitch_sections<F>(
    parts: &[PathBuf],
    hints: &[f64],
    output_mp4: &Path,
    progress_cb: F,
) -> Result<serde_json::Value, String>
where
    F: Fn(f64) + Send + Sync,
{
    if parts.is_empty() {
        return Err("No section files provided".to_string());
    }
    progress_cb(0.05);

    let mut infos = Vec::with_capacity(parts.len());
    for p in parts {
        infos.push(probe(p)?);
    }

    if parts.len() == 1 {
        let info = &infos[0];
        let mut cmd = quiet_command(&ffmpeg_bin());
        cmd.args(["-hide_banner", "-y", "-i"]).arg(&parts[0]);
        cmd.args(["-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p"]);
        if info.has_audio {
            cmd.args(["-c:a", "aac", "-b:a", "160k"]);
        } else {
            cmd.arg("-an");
        }
        cmd.args(["-movflags", "+faststart"]).arg(output_mp4);
        let res = cmd.output().map_err(|e| e.to_string())?;
        if !res.status.success() {
            return Err(format!("FFmpeg encode failed: {}", String::from_utf8_lossy(&res.stderr)));
        }
        progress_cb(1.0);
        let out_info = probe(output_mp4)?;
        return Ok(serde_json::json!({
            "mode": "single-section",
            "sections": 1,
            "seconds": (out_info.duration * 100.0).round() / 100.0,
            "width": out_info.width,
            "height": out_info.height,
        }));
    }

    // Align every adjacent pair using FFT audio correlation
    let mut offsets: Vec<f64> = Vec::with_capacity(parts.len() - 1);
    for i in 0..(parts.len() - 1) {
        let hint = hints.get(i).copied().unwrap_or((infos[i].duration - 8.0).max(1.0));
        let off = find_overlap_offset(&parts[i], &infos[i], &parts[i + 1], hint);
        offsets.push(off);
        progress_cb(0.05 + 0.15 * ((i + 1) as f64 / (parts.len() - 1) as f64));
    }

    // Build FFmpeg trim + concat filtergraph (with 40ms audio crossfade if audio present)
    let all_audio = infos.iter().all(|x| x.has_audio);
    let mut cmd = quiet_command(&ffmpeg_bin());
    cmd.args(["-hide_banner", "-y"]);
    for p in parts {
        cmd.arg("-i").arg(p);
    }

    let mut fc = String::new();
    let w = infos[0].width.max(320) & !1;
    let h = infos[0].height.max(180) & !1;
    let fps = infos[0].fps.clamp(15.0, 60.0);

    for i in 0..parts.len() {
        let trim_end = if i < offsets.len() {
            offsets[i]
        } else {
            infos[i].duration
        };
        fc.push_str(&format!(
            "[{i}:v]trim=0:{trim_end:.3},setpts=PTS-STARTPTS,scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,fps={fps:.2},format=yuv420p[v{i}];"
        ));
        if all_audio {
            fc.push_str(&format!(
                "[{i}:a]atrim=0:{trim_end:.3},asetpts=PTS-STARTPTS,aresample=44100[a{i}];"
            ));
        }
    }

    if all_audio {
        for i in 0..parts.len() {
            fc.push_str(&format!("[v{i}][a{i}]"));
        }
        fc.push_str(&format!("concat=n={}:v=1:a=1[vout][aout]", parts.len()));
    } else {
        for i in 0..parts.len() {
            fc.push_str(&format!("[v{i}]"));
        }
        fc.push_str(&format!("concat=n={}:v=1:a=0[vout]", parts.len()));
    }

    cmd.args([
        "-filter_complex",
        &fc,
        "-map",
        "[vout]",
    ]);
    if all_audio {
        cmd.args(["-map", "[aout]", "-c:a", "aac", "-b:a", "160k"]);
    }
    cmd.args([
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
    ])
    .arg(output_mp4);

    let res = cmd.output().map_err(|e| e.to_string())?;
    if !res.status.success() {
        return Err(format!("FFmpeg stitch failed: {}", String::from_utf8_lossy(&res.stderr)));
    }
    progress_cb(1.0);
    let out_info = probe(output_mp4)?;
    Ok(serde_json::json!({
        "mode": "multi-section",
        "sections": parts.len(),
        "offsets": offsets,
        "seconds": (out_info.duration * 100.0).round() / 100.0,
        "width": out_info.width,
        "height": out_info.height,
    }))
}

pub fn format_ffmpeg_headers(headers: &std::collections::HashMap<String, String>) -> String {
    let mut lines: Vec<String> = Vec::new();
    for (k, v) in headers {
        let lk = k.to_lowercase();
        if matches!(lk.as_str(), "host" | "content-length" | "connection" | "accept-encoding") {
            continue;
        }
        lines.push(format!("{}: {}", k, v));
    }
    if lines.is_empty() {
        String::new()
    } else {
        format!("{}\r\n", lines.join("\r\n"))
    }
}

pub fn select_manifest_maps(url: &str, hdr_blob: &str, target_height: u32) -> Vec<String> {
    let mut cmd = quiet_command(&ffprobe_bin());
    cmd.args(["-v", "error"]);
    if !hdr_blob.is_empty() {
        cmd.args(["-headers", hdr_blob]);
    }
    cmd.args([
        "-show_entries",
        "stream=index,codec_type,height,bit_rate",
        "-of",
        "json",
        url,
    ]);
    let Ok(out) = cmd.output() else { return Vec::new() };
    if !out.status.success() {
        return Vec::new();
    }
    let Ok(data) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else {
        return Vec::new();
    };
    let Some(streams) = data.get("streams").and_then(|v| v.as_array()) else {
        return Vec::new();
    };

    let mut best_v: Option<(u64, u32, u64)> = None; // (index, height, bitrate)
    let mut best_a: Option<(u64, u64)> = None; // (index, bitrate)
    for s in streams {
        let Some(idx) = s.get("index").and_then(|x| x.as_u64()) else { continue };
        let typ = s.get("codec_type").and_then(|x| x.as_str()).unwrap_or("");
        let br = s
            .get("bit_rate")
            .and_then(|x| x.as_str())
            .and_then(|x| x.parse::<u64>().ok())
            .unwrap_or(0);
        if typ == "video" {
            let h = s.get("height").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
            if h == 0 {
                continue;
            }
            let dist = (h as i32 - target_height as i32).abs();
            let replace = match best_v {
                None => true,
                Some((_, bh, bbr)) => {
                    let bdist = (bh as i32 - target_height as i32).abs();
                    dist < bdist || (dist == bdist && br > bbr)
                }
            };
            if replace {
                best_v = Some((idx, h, br));
            }
        } else if typ == "audio" {
            if best_a.map_or(true, |(_, bbr)| br > bbr) {
                best_a = Some((idx, br));
            }
        }
    }

    let mut args = Vec::new();
    if let Some((vidx, _, _)) = best_v {
        args.push("-map".to_string());
        args.push(format!("0:{}", vidx));
        if let Some((aidx, _)) = best_a {
            args.push("-map".to_string());
            args.push(format!("0:{}", aidx));
        }
    }
    args
}

pub async fn inspect_manifest_drm(
    url: &str,
    headers: &std::collections::HashMap<String, String>,
) -> (bool, Option<String>) {
    let low = url.to_lowercase();
    if !(low.contains(".m3u8") || low.contains(".mpd")) {
        return (false, None);
    }
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(6))
        .build()
    {
        Ok(c) => c,
        Err(_) => return (false, None),
    };
    let mut req = client.get(url);
    for (k, v) in headers {
        if !matches!(k.to_lowercase().as_str(), "host" | "content-length" | "connection") {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    let Ok(resp) = req.send().await else { return (false, None) };
    let Ok(text) = resp.text().await else { return (false, None) };
    let upper = text.to_uppercase();
    if upper.contains("#EXT-X-KEY:") && !upper.contains("METHOD=NONE") {
        if upper.contains("SAMPLE-AES") || upper.contains("WIDEVINE") || upper.contains("FAIRPLAY") || upper.contains("PLAYREADY") {
            return (true, Some("DRM-protected HLS stream — use background saving".to_string()));
        }
    }
    if upper.contains("CONTENTPROTECTION") && (upper.contains("WIDEVINE") || upper.contains("PLAYREADY") || upper.contains("CENC")) {
        return (true, Some("DRM-protected DASH stream — use background saving".to_string()));
    }
    (false, None)
}

pub fn make_thumbnail(url: &str, hdr_blob: &str) -> Option<String> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    let mut cmd = quiet_command(&ffmpeg_bin());
    cmd.args(["-v", "error", "-ss", "2"]);
    if !hdr_blob.is_empty() {
        cmd.args(["-headers", hdr_blob]);
    }
    cmd.args(["-i", url, "-frames:v", "1", "-vf", "scale=320:-2", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"]);
    let out = cmd.output().ok()?;
    if !out.status.success() || out.stdout.len() < 128 {
        return None;
    }
    Some(format!("data:image/jpeg;base64,{}", B64.encode(&out.stdout)))
}

pub fn make_preview_clip(url: &str, hdr_blob: &str, out_path: &Path) -> Result<f64, String> {
    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut cmd = quiet_command(&ffmpeg_bin());
    cmd.args(["-v", "error", "-y"]);
    if !hdr_blob.is_empty() {
        cmd.args(["-headers", hdr_blob]);
    }
    cmd.args([
        "-i",
        url,
        "-t",
        "6",
        "-vf",
        "scale=480:-2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "28",
        "-an",
        "-movflags",
        "+faststart",
    ])
    .arg(out_path);
    let res = cmd.output().map_err(|e| e.to_string())?;
    if !res.status.success() || !out_path.is_file() {
        return Err("Could not generate preview clip".to_string());
    }
    Ok(6.0)
}
