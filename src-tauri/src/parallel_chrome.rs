use crate::config::{find_chrome, get_data_dir, get_resource_dir};
use crate::crx::derive_extension_id;
use crate::server::{AppState, ParallelSection};
use crate::stitch::stitch_sections;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use futures_util::{SinkExt, StreamExt};
use rand::rngs::OsRng;
use rsa::pkcs8::EncodePublicKey;
use rsa::{RsaPrivateKey, RsaPublicKey};
use serde_json::{json, Value};
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use sysinfo::System;
use tokio_tungstenite::tungstenite::Message;
use walkdir::WalkDir;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

pub fn plan_sections(duration: f64, requested_n: u32) -> (Vec<ParallelSection>, f64, Vec<f64>) {
    if duration < 30.0 {
        return (Vec::new(), 0.0, Vec::new());
    }
    let overlap = if duration >= 60.0 { 8.0 } else { 5.0 };
    let mut n = requested_n.clamp(2, 8);
    let min_step = 12.0f64.max(2.0 * overlap);
    while n > 1 && (duration - overlap) / (n as f64) < min_step {
        n -= 1;
    }
    if n < 2 {
        return (Vec::new(), 0.0, Vec::new());
    }
    let step = (duration - overlap) / (n as f64);
    let mut sections = Vec::with_capacity(n as usize);
    for i in 0..n {
        let start = ((i as f64) * step * 100.0).round() / 100.0;
        let end = if i == n - 1 {
            (duration * 100.0).round() / 100.0
        } else {
            (((i as f64 + 1.0) * step + overlap) * 100.0).round() / 100.0
        };
        sections.push(ParallelSection { index: i, start, end });
    }
    let hints: Vec<f64> = (1..sections.len())
        .map(|i| ((sections[i].start - sections[i - 1].start) * 1000.0).round() / 1000.0)
        .collect();
    (sections, overlap, hints)
}

fn ensure_worker_key() -> Result<(String, String), String> {
    let dir = get_data_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let pub_path = dir.join("worker_pub.b64");
    let id_path = dir.join("worker_id.txt");
    if pub_path.is_file() && id_path.is_file() {
        let pub_b64 = fs::read_to_string(&pub_path).unwrap_or_default().trim().to_string();
        let wid = fs::read_to_string(&id_path).unwrap_or_default().trim().to_string();
        if !pub_b64.is_empty() && wid.len() == 32 {
            return Ok((pub_b64, wid));
        }
    }
    let priv_k = RsaPrivateKey::new(&mut OsRng, 2048).map_err(|e| e.to_string())?;
    let pub_k = RsaPublicKey::from(&priv_k);
    let der = pub_k.to_public_key_der().map_err(|e| e.to_string())?.as_bytes().to_vec();
    let pub_b64 = B64.encode(&der);
    let wid = derive_extension_id(&der);
    fs::write(&pub_path, format!("{}\n", pub_b64)).map_err(|e| e.to_string())?;
    fs::write(&id_path, format!("{}\n", wid)).map_err(|e| e.to_string())?;
    Ok((pub_b64, wid))
}

fn stage_worker_extension(dest: &Path) -> Result<(PathBuf, String), String> {
    if dest.exists() {
        let _ = fs::remove_dir_all(dest);
    }
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let (pub_b64, wid) = ensure_worker_key()?;
    let ext_src = get_resource_dir().join("extension");
    for entry in WalkDir::new(&ext_src).into_iter().filter_map(|e| e.ok()) {
        let p = entry.path();
        let rel = match p.strip_prefix(&ext_src) {
            Ok(r) if !r.as_os_str().is_empty() => r,
            _ => continue,
        };
        let target = dest.join(rel);
        if p.is_dir() {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        } else if rel.to_string_lossy() == "EXTENSION_ID.txt" {
            continue;
        } else if rel.to_string_lossy() == "manifest.json" {
            let raw = fs::read_to_string(p).map_err(|e| e.to_string())?;
            let mut mf: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            if let Some(obj) = mf.as_object_mut() {
                obj.insert("key".to_string(), Value::String(pub_b64.clone()));
            }
            fs::write(&target, serde_json::to_string_pretty(&mf).unwrap() + "\n").map_err(|e| e.to_string())?;
        } else {
            fs::copy(p, &target).map_err(|e| e.to_string())?;
        }
    }
    Ok((dest.to_path_buf(), wid))
}

fn alloc_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .unwrap_or(9222)
}

fn fmt_clock(secs: f64) -> String {
    let s = secs.max(0.0).round() as u64;
    let (m, sec) = (s / 60, s % 60);
    let (h, m) = (m / 60, m % 60);
    if h > 0 {
        format!("{}:{:02}:{:02}", h, m, sec)
    } else {
        format!("{}:{:02}", m, sec)
    }
}

struct CdpClient {
    ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    next_id: u64,
}

impl CdpClient {
    async fn connect(ws_url: &str) -> Result<Self, String> {
        let (ws, _) = tokio_tungstenite::connect_async(ws_url)
            .await
            .map_err(|e| format!("CDP connect failed: {}", e))?;
        Ok(Self { ws, next_id: 0 })
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        let msg = json!({ "id": id, "method": method, "params": params });
        self.ws
            .send(Message::Text(msg.to_string()))
            .await
            .map_err(|e| e.to_string())?;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline - tokio::time::Instant::now();
            match tokio::time::timeout(remaining, self.ws.next()).await {
                Ok(Some(Ok(Message::Text(txt)))) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                        if v.get("id").and_then(|x| x.as_u64()) == Some(id) {
                            if let Some(err) = v.get("error") {
                                return Err(err.to_string());
                            }
                            return Ok(v.get("result").cloned().unwrap_or(Value::Null));
                        }
                    }
                }
                Ok(Some(Ok(_))) => continue,
                Ok(Some(Err(e))) => return Err(e.to_string()),
                Ok(None) => return Err("CDP socket closed".to_string()),
                Err(_) => return Err(format!("CDP timeout calling {}", method)),
            }
        }
        Err(format!("CDP timeout calling {}", method))
    }

    async fn eval(&mut self, expression: &str) -> Result<Value, String> {
        let res = self
            .call(
                "Runtime.evaluate",
                json!({ "expression": expression, "awaitPromise": true, "returnByValue": true }),
            )
            .await?;
        Ok(res.get("result").and_then(|r| r.get("value")).cloned().unwrap_or(Value::Null))
    }
}

async fn http_get_json(url: &str) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    resp.json::<Value>().await.map_err(|e| e.to_string())
}

fn spawn_headless_chrome(chrome_bin: &str, prof_dir: &Path, cdp_port: u16, worker_ext_id: &str) -> Result<Child, String> {
    let mut cmd = Command::new(chrome_bin);
    cmd.args([
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--disable-features=Translate,BackForwardCache,OptimizationHints,MediaRouter",
        "--renderer-process-limit=2",
        "--disable-sync",
        "--disable-default-apps",
        "--autoplay-policy=no-user-gesture-required",
        "--enable-unsafe-extension-debugging",
        "--window-size=1280,720",
    ]);
    cmd.arg(format!("--user-data-dir={}", prof_dir.to_string_lossy()));
    cmd.arg(format!("--remote-debugging-port={}", cdp_port));
    cmd.arg(format!("--allowlisted-extension-id={}", worker_ext_id));
    cmd.arg("about:blank");
    cmd.stdout(Stdio::null()).stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(BELOW_NORMAL_PRIORITY_CLASS | CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                libc::nice(10);
                Ok(())
            });
        }
    }
    cmd.spawn().map_err(|e| format!("Failed to spawn Chrome worker: {}", e))
}

fn kill_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

pub async fn run_parallel_job(
    state: Arc<AppState>,
    job_id: String,
    payload: Value,
    sections: Vec<ParallelSection>,
    hints: Vec<f64>,
    base_url: String,
) {
    let chrome_bin = match find_chrome() {
        Some(c) => c,
        None => {
            state.fail_job(&job_id, "Google Chrome not found for background saving", true);
            return;
        }
    };
    let scratch_dir = match state.get_job_scratch(&job_id) {
        Some(s) => s,
        None => return,
    };
    let worker_ext_dir = scratch_dir.join("worker_ext");
    let (_, worker_ext_id) = match stage_worker_extension(&worker_ext_dir) {
        Ok(x) => x,
        Err(e) => {
            state.fail_job(&job_id, &e, true);
            return;
        }
    };

    let url = payload.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let title = payload.get("title").and_then(|v| v.as_str()).unwrap_or("Video").to_string();
    let quality_id = payload.get("qualityId").cloned().unwrap_or(Value::Null);
    let target_height = payload.get("targetHeight").and_then(|v| v.as_u64()).unwrap_or(0);
    let user_agent = payload.get("userAgent").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let cookies = payload.get("cookies").cloned().unwrap_or(json!([]));
    let n = sections.len();

    let mut handles = Vec::new();
    let fracs = Arc::new(tokio::sync::Mutex::new(vec![0.0f64; n]));
    let ready_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    for sec in sections.clone() {
        let st = state.clone();
        let jid = job_id.clone();
        let ch = chrome_bin.clone();
        let ext_dir = worker_ext_dir.clone();
        let ext_id = worker_ext_id.clone();
        let w_url = url.clone();
        let w_title = title.clone();
        let w_base = base_url.clone();
        let w_qid = quality_id.clone();
        let w_ua = user_agent.clone();
        let w_cookies = cookies.clone();
        let w_scratch = scratch_dir.clone();
        let w_fracs = fracs.clone();
        let w_ready = ready_count.clone();

        handles.push(tokio::spawn(async move {
            let idx = sec.index;
            if idx > 0 {
                tokio::time::sleep(Duration::from_millis(500 * idx as u64)).await;
            }
            if st.is_job_cancelled(&jid) {
                return Ok::<(), String>(());
            }

            let prof_dir = w_scratch.join(format!("worker-{}", idx)).join("profile");
            let _ = fs::create_dir_all(&prof_dir);
            #[cfg(target_os = "linux")]
            if let Some(home) = dirs::home_dir() {
                let wv = home.join(".config/google-chrome/WidevineCdm");
                if wv.exists() && !prof_dir.join("WidevineCdm").exists() {
                    let _ = std::os::unix::fs::symlink(wv, prof_dir.join("WidevineCdm"));
                }
            }

            let port = alloc_port();
            let mut proc = spawn_headless_chrome(&ch, &prof_dir, port, &ext_id)?;
            let res: Result<(), String> = async {
                let mut ver_ws = None;
                let start = Instant::now();
                while start.elapsed() < Duration::from_secs(15) {
                    if st.is_job_cancelled(&jid) {
                        return Ok(());
                    }
                    if let Ok(v) = http_get_json(&format!("http://127.0.0.1:{}/json/version", port)).await {
                        if let Some(u) = v.get("webSocketDebuggerUrl").and_then(|x| x.as_str()) {
                            ver_ws = Some(u.to_string());
                            break;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                let ver_ws = ver_ws.ok_or_else(|| format!("Worker {} Chrome failed to start", idx))?;
                let mut bcdp = CdpClient::connect(&ver_ws).await?;
                bcdp.call("Extensions.loadUnpacked", json!({ "path": ext_dir.to_string_lossy() })).await?;

                let list = http_get_json(&format!("http://127.0.0.1:{}/json/list", port)).await?;
                let page_ws = list
                    .as_array()
                    .and_then(|a| a.iter().find(|t| t.get("type").and_then(|x| x.as_str()) == Some("page")))
                    .and_then(|t| t.get("webSocketDebuggerUrl"))
                    .and_then(|x| x.as_str())
                    .ok_or_else(|| format!("Worker {} page target missing", idx))?
                    .to_string();
                let mut pcdp = CdpClient::connect(&page_ws).await?;
                let _ = pcdp.call("Page.enable", json!({})).await;
                let _ = pcdp.call("Network.enable", json!({})).await;
                if !w_ua.is_empty() {
                    let _ = pcdp.call("Network.setUserAgentOverride", json!({ "userAgent": w_ua })).await;
                }
                if let Some(arr) = w_cookies.as_array() {
                    if !arr.is_empty() {
                        let _ = pcdp.call("Network.setCookies", json!({ "cookies": arr })).await;
                    }
                }
                pcdp.call("Page.navigate", json!({ "url": w_url })).await?;

                let mut sw_ws = None;
                let sw_start = Instant::now();
                while sw_start.elapsed() < Duration::from_secs(15) {
                    if st.is_job_cancelled(&jid) {
                        return Ok(());
                    }
                    if let Ok(tlist) = http_get_json(&format!("http://127.0.0.1:{}/json/list", port)).await {
                        sw_ws = tlist.as_array().and_then(|a| {
                            a.iter().find(|t| {
                                t.get("type").and_then(|x| x.as_str()) == Some("service_worker")
                                    && t.get("url").and_then(|u| u.as_str()).map_or(false, |u| u.contains(&ext_id))
                            })
                        }).and_then(|t| t.get("webSocketDebuggerUrl")).and_then(|x| x.as_str()).map(|s| s.to_string());
                        if sw_ws.is_some() {
                            break;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
                let sw_ws = sw_ws.ok_or_else(|| format!("Worker {} extension did not start", idx))?;
                let mut sw = CdpClient::connect(&sw_ws).await?;

                let mut tab_id: Option<u64> = None;
                let vid_start = Instant::now();
                let mut loaded = false;
                while vid_start.elapsed() < Duration::from_secs(28) {
                    if st.is_job_cancelled(&jid) {
                        return Ok(());
                    }
                    if tab_id.is_none() {
                        if let Ok(v) = sw.eval("globalThis.__omnigrabWorker?.getTab?.()").await {
                            tab_id = v.as_u64();
                        }
                    }
                    if let Some(tid) = tab_id {
                        if let Ok(st_v) = sw.eval(&format!("globalThis.__omnigrabWorker.status({})", tid)).await {
                            if st_v.get("hasVideo").and_then(|x| x.as_bool()) == Some(true)
                                && st_v.get("duration").and_then(|x| x.as_f64()).unwrap_or(0.0) > 0.0
                            {
                                loaded = true;
                                break;
                            }
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(700)).await;
                }
                if !loaded || tab_id.is_none() {
                    return Err("Video did not load in background worker".to_string());
                }
                let tid = tab_id.unwrap();
                let prep_args = json!({ "qualityId": w_qid, "targetHeight": target_height, "startSeconds": sec.start });
                let prep = sw.eval(&format!("globalThis.__omnigrabWorker.prepare({}, {})", tid, prep_args)).await?;
                let fid = prep.get("frameId").and_then(|x| x.as_u64()).unwrap_or(0);

                let rc = w_ready.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                if rc < n {
                    st.update_job_progress(&jid, "preparing", "Preparing...", 0.03 + (rc as f64 / n as f64) * 0.11);
                } else {
                    st.update_job_progress(&jid, "recording", "Saving...", 0.15);
                }

                let upload_url = format!("{}/recorder/job/{}/part/{}", w_base, jid, idx);
                let cap_args = json!({ "jobId": jid, "partIndex": idx, "title": w_title, "uploadUrl": upload_url, "frameId": fid });
                let cap = sw.eval(&format!("globalThis.__omnigrabWorker.startCapture({}, {})", tid, cap_args)).await?;
                let cap_id = cap.get("captureId").and_then(|x| x.as_str()).ok_or("Capture failed to start")?.to_string();

                let span = (sec.end - sec.start).max(1.0);
                let cap_start = Instant::now();
                let mut retried_play = false;
                while !st.is_job_cancelled(&jid) {
                    tokio::time::sleep(Duration::from_millis(1200)).await;
                    let mut sys = System::new();
                    sys.refresh_memory();
                    if sys.available_memory() < 600 * 1024 * 1024 {
                        return Err("Low memory — switching to standard mode".to_string());
                    }
                    let elapsed = cap_start.elapsed().as_secs_f64();
                    if let Ok(stv) = sw.eval(&format!("globalThis.__omnigrabWorker.status({})", tid)).await {
                        let cur = stv.get("currentTime").and_then(|x| x.as_f64()).unwrap_or(0.0);
                        let paused = stv.get("paused").and_then(|x| x.as_bool()).unwrap_or(false);
                        let ended = stv.get("ended").and_then(|x| x.as_bool()).unwrap_or(false);
                        if !retried_play && elapsed >= 2.5 && paused && !ended {
                            retried_play = true;
                            let _ = sw.eval(&format!("globalThis.__omnigrabWorker.retryPlay({}, {})", tid, fid)).await;
                        }
                        let f = ((cur - sec.start) / span).clamp(0.0, 1.0);
                        let avg = {
                            let mut fs_g = w_fracs.lock().await;
                            fs_g[idx as usize] = f;
                            fs_g.iter().sum::<f64>() / (n as f64)
                        };
                        if w_ready.load(std::sync::atomic::Ordering::SeqCst) >= n {
                            let rem = span * (1.0 - f);
                            st.update_job_progress(&jid, "recording", &format!("Saving · {} left", fmt_clock(rem)), 0.15 + avg * 0.65);
                        }
                        if elapsed >= 2.5 && (ended || cur >= sec.end - 0.12) {
                            break;
                        }
                    }
                    if elapsed > span + 45.0 {
                        break;
                    }
                }
                if !st.is_job_cancelled(&jid) {
                    st.update_job_progress(&jid, "recording", "Finalizing...", 0.80);
                    let _ = sw.eval(&format!("globalThis.__omnigrabWorker.stopCapture({})", json!(cap_id))).await;
                }
                Ok(())
            }.await;

            kill_child(&mut proc);
            let _ = fs::remove_dir_all(&prof_dir);
            res
        }));
    }

    for h in handles {
        match h.await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                if !state.is_job_cancelled(&job_id) {
                    state.fail_job(&job_id, &e, true);
                }
                return;
            }
            Err(e) => {
                state.fail_job(&job_id, &e.to_string(), true);
                return;
            }
        }
    }

    if state.is_job_cancelled(&job_id) {
        return;
    }

    // Wait briefly for final uploads
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if state.uploaded_part_count(&job_id) >= n {
            break;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    let part_paths = state.get_job_part_paths(&job_id);
    if part_paths.is_empty() {
        state.fail_job(&job_id, "No section files uploaded", true);
        return;
    }
    let out_dir = match state.create_output_dir(&title) {
        Ok(d) => d,
        Err(e) => {
            state.fail_job(&job_id, &e, false);
            return;
        }
    };
    let final_mp4 = out_dir.join("final.mp4");
    state.update_job_progress(&job_id, "encoding", "Stitching final MP4...", 0.85);
    let st_cb = state.clone();
    let jid_cb = job_id.clone();
    let final_mp4_cl = final_mp4.clone();
    let stitch_res = tokio::task::spawn_blocking(move || {
        stitch_sections(&part_paths, &hints, &final_mp4_cl, move |f| {
            st_cb.update_job_progress(&jid_cb, "encoding", "Encoding final MP4...", 0.85 + f * 0.14);
        })
    })
    .await;

    match stitch_res {
        Ok(Ok(report)) => {
            let _ = fs::write(out_dir.join("report.json"), serde_json::to_string_pretty(&report).unwrap_or_default());
            let _ = fs::remove_dir_all(&scratch_dir);
            let size = fs::metadata(&final_mp4).map(|m| m.len()).unwrap_or(0);
            state.finish_job(&job_id, out_dir, final_mp4, size, report);
        }
        Ok(Err(e)) => state.fail_job(&job_id, &e, false),
        Err(e) => state.fail_job(&job_id, &e.to_string(), false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_sections_splits_with_overlap_and_guards_short_videos() {
        assert!(plan_sections(15.0, 4).0.is_empty());
        let (secs, overlap, hints) = plan_sections(600.0, 4);
        assert_eq!(secs.len(), 4);
        assert_eq!(overlap, 8.0);
        assert_eq!(hints.len(), 3);
        assert_eq!(secs[0].start, 0.0);
        assert_eq!(secs[3].end, 600.0);
        assert!(secs[0].end > secs[1].start);
    }
}
