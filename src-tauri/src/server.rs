use crate::config::{
    apply_autostart, get_data_dir, get_resource_dir, get_scratch_dir, is_within_output_dir,
    load_settings, make_job_dir, open_path_in_os, open_url_in_os, output_ready, save_settings,
    Settings, AUTHOR, APP_NAME, EXTENSION_ID, VERSION,
};
use crate::crx::{ensure_signing_key, get_extension_status, install_extension_policy, pack_crx3};
use crate::device_stats::{collect_device_stats, recommend_workers};
use crate::parallel_chrome::{plan_sections, run_parallel_job};
use crate::stitch::{
    ffmpeg_bin, format_ffmpeg_headers, inspect_manifest_drm, make_preview_clip, make_thumbnail,
    quiet_command, select_manifest_maps, stitch_sections, tools_available,
};
use crate::updater::{check_for_updates, download_and_apply_update};
use axum::body::Bytes;
use axum::extract::{Path as AxPath, Query, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tower_http::cors::{Any, CorsLayer};

fn now_ts() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParallelSection {
    pub index: u32,
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadItem {
    pub job_id: String,
    pub title: String,
    pub url: String,
    #[serde(rename = "type")]
    pub stream_type: String,
    pub quality_height: Option<u32>,
    pub status: String,
    pub progress: f64,
    pub phase: String,
    pub output_path: Option<String>,
    pub output_dir: Option<String>,
    pub file_size: u64,
    pub error: Option<String>,
    pub fallback_recommended: bool,
    pub created_at: f64,
    pub updated_at: f64,
}

#[derive(Debug, Clone)]
pub struct RecorderJob {
    pub job_id: String,
    pub title: String,
    pub url: String,
    pub duration: f64,
    pub sections: u32,
    pub overlap: f64,
    pub mode: String,
    pub status: String,
    pub phase: String,
    pub progress: f64,
    pub scratch_dir: PathBuf,
    pub parts: HashMap<u32, PathBuf>,
    pub output_dir: Option<String>,
    pub output_path: Option<String>,
    pub file_size: u64,
    pub report: Option<Value>,
    pub error: Option<String>,
    pub fallback_recommended: bool,
    pub cancelled: bool,
    pub created_at: f64,
    pub updated_at: f64,
}

impl RecorderJob {
    fn to_public_json(&self) -> Value {
        let mut uploaded: Vec<u32> = self.parts.keys().copied().collect();
        uploaded.sort();
        json!({
            "jobId": self.job_id,
            "title": self.title,
            "url": self.url,
            "duration": self.duration,
            "sections": self.sections,
            "overlap": self.overlap,
            "mode": self.mode,
            "status": self.status,
            "phase": self.phase,
            "progress": self.progress,
            "uploadedParts": uploaded,
            "outputDir": self.output_dir,
            "outputPath": self.output_path,
            "fileSize": self.file_size,
            "report": self.report,
            "error": self.error,
            "fallbackRecommended": self.fallback_recommended,
            "cancelled": self.cancelled,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub ok: bool,
    pub status: String,
    pub progress: f64,
    pub phase: String,
    pub error: Option<String>,
}

pub struct AppState {
    pub downloads: Mutex<HashMap<String, DownloadItem>>,
    pub jobs: Mutex<HashMap<String, RecorderJob>>,
    pub settings: Mutex<Settings>,
    pub update_status: Mutex<UpdateStatus>,
    pub preview_dir: PathBuf,
    pub port: u16,
}

impl AppState {
    pub fn new(port: u16) -> Arc<Self> {
        let cfg = load_settings();
        let out_dir = PathBuf::from(&cfg.output_dir);
        let _ = output_ready(&out_dir);
        let preview_dir = get_scratch_dir(&out_dir).join("previews");
        let _ = fs::create_dir_all(&preview_dir);
        Arc::new(Self {
            downloads: Mutex::new(HashMap::new()),
            jobs: Mutex::new(HashMap::new()),
            settings: Mutex::new(cfg),
            update_status: Mutex::new(UpdateStatus {
                ok: true,
                status: "idle".to_string(),
                progress: 0.0,
                phase: String::new(),
                error: None,
            }),
            preview_dir,
            port,
        })
    }

    pub fn output_dir(&self) -> PathBuf {
        PathBuf::from(self.settings.lock().unwrap().output_dir.clone())
    }

    pub fn is_job_cancelled(&self, job_id: &str) -> bool {
        self.jobs
            .lock()
            .unwrap()
            .get(job_id)
            .map_or(true, |j| j.cancelled)
    }

    pub fn get_job_scratch(&self, job_id: &str) -> Option<PathBuf> {
        self.jobs.lock().unwrap().get(job_id).map(|j| j.scratch_dir.clone())
    }

    pub fn uploaded_part_count(&self, job_id: &str) -> usize {
        self.jobs.lock().unwrap().get(job_id).map_or(0, |j| j.parts.len())
    }

    pub fn get_job_part_paths(&self, job_id: &str) -> Vec<PathBuf> {
        let map = self.jobs.lock().unwrap();
        let Some(j) = map.get(job_id) else { return Vec::new() };
        let mut keys: Vec<u32> = j.parts.keys().copied().collect();
        keys.sort();
        keys.into_iter().filter_map(|k| j.parts.get(&k).cloned()).collect()
    }

    pub fn create_output_dir(&self, title: &str) -> Result<PathBuf, String> {
        make_job_dir(&self.output_dir(), title)
    }

    pub fn update_job_progress(&self, job_id: &str, status: &str, phase: &str, progress: f64) {
        if let Some(j) = self.jobs.lock().unwrap().get_mut(job_id) {
            if !j.cancelled {
                j.status = status.to_string();
                j.phase = phase.to_string();
                j.progress = (progress * 1000.0).round() / 1000.0;
                j.updated_at = now_ts();
            }
        }
    }

    pub fn fail_job(&self, job_id: &str, error: &str, fallback: bool) {
        if let Some(j) = self.jobs.lock().unwrap().get_mut(job_id) {
            if !j.cancelled {
                j.status = "error".to_string();
                j.phase = "Failed".to_string();
                j.error = Some(error.to_string());
                j.fallback_recommended = fallback;
                j.updated_at = now_ts();
            }
        }
    }

    pub fn finish_job(&self, job_id: &str, out_dir: PathBuf, mp4: PathBuf, size: u64, report: Value) {
        if let Some(j) = self.jobs.lock().unwrap().get_mut(job_id) {
            j.status = "done".to_string();
            j.phase = "Recording complete".to_string();
            j.progress = 1.0;
            j.output_dir = Some(out_dir.to_string_lossy().to_string());
            j.output_path = Some(mp4.to_string_lossy().to_string());
            j.file_size = size;
            j.report = Some(report);
            j.updated_at = now_ts();
        }
    }

    pub fn list_library(&self) -> Vec<Value> {
        let out_dir = self.output_dir();
        let _ = output_ready(&out_dir);
        let mut by_path: HashMap<String, Value> = HashMap::new();
        let exts = ["mp4", "webm", "mkv", "mov"];

        let mut push_item = |p: &Path, title: Option<&str>, dur: Option<f64>, mode: &str, ts: Option<f64>, sz: Option<u64>| {
            if !p.is_file() {
                return;
            }
            let key = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()).to_string_lossy().to_string();
            let meta = fs::metadata(p).ok();
            let size = sz.or_else(|| meta.as_ref().map(|m| m.len())).unwrap_or(0);
            let mtime = ts
                .or_else(|| meta.and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64()))
                .unwrap_or(0.0);
            let clean = title
                .filter(|t| !t.trim().is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("Video");
                    let raw = if stem.eq_ignore_ascii_case("final") {
                        p.parent().and_then(|d| d.file_name()).and_then(|s| s.to_str()).unwrap_or(stem)
                    } else {
                        stem
                    };
                    let re = regex::Regex::new(r"\s*-\s*\d{8}-\d{6}$").unwrap();
                    re.replace(raw, "").trim().to_string()
                });
            by_path.entry(key.clone()).or_insert_with(|| {
                json!({
                    "title": if clean.is_empty() { "Video" } else { &clean },
                    "outputPath": key,
                    "fileSize": size,
                    "duration": dur,
                    "mode": mode,
                    "createdAt": mtime,
                })
            });
        };

        for j in self.jobs.lock().unwrap().values() {
            if j.status == "done" {
                if let Some(op) = &j.output_path {
                    let dur = j.report.as_ref().and_then(|r| r.get("seconds")).and_then(|v| v.as_f64()).or(Some(j.duration));
                    push_item(Path::new(op), Some(&j.title), dur, &j.mode, Some(j.updated_at), Some(j.file_size));
                }
            }
        }
        for d in self.downloads.lock().unwrap().values() {
            if d.status == "done" {
                if let Some(op) = &d.output_path {
                    push_item(Path::new(op), Some(&d.title), None, "direct", Some(d.updated_at), Some(d.file_size));
                }
            }
        }
        if let Ok(entries) = fs::read_dir(&out_dir) {
            for e in entries.flatten() {
                let p = e.path();
                if e.file_name().to_string_lossy().starts_with('.') {
                    continue;
                }
                if p.is_file() {
                    let ext = p.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
                    if exts.contains(&ext.as_str()) {
                        push_item(&p, None, None, "direct", None, None);
                    }
                } else if p.is_dir() {
                    let rep: Option<Value> = fs::read_to_string(p.join("report.json"))
                        .ok()
                        .and_then(|s| serde_json::from_str(&s).ok());
                    let dur = rep.as_ref().and_then(|r| r.get("seconds")).and_then(|v| v.as_f64());
                    let mode = rep.as_ref().and_then(|r| r.get("mode")).and_then(|v| v.as_str()).unwrap_or("recorded");
                    let final_mp4 = p.join("final.mp4");
                    if final_mp4.is_file() {
                        push_item(&final_mp4, None, dur, mode, None, None);
                    } else if let Ok(sub) = fs::read_dir(&p) {
                        for c in sub.flatten() {
                            let cp = c.path();
                            let ext = cp.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
                            if cp.is_file() && exts.contains(&ext.as_str()) {
                                push_item(&cp, None, dur, mode, None, None);
                            }
                        }
                    }
                }
            }
        }
        let mut items: Vec<Value> = by_path.into_values().collect();
        items.sort_by(|a, b| {
            let ta = a.get("createdAt").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let tb = b.get("createdAt").and_then(|v| v.as_f64()).unwrap_or(0.0);
            tb.partial_cmp(&ta).unwrap_or(std::cmp::Ordering::Equal)
        });
        items.truncate(100);
        items
    }
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers(Any);

    Router::new()
        .route("/health", get(h_health))
        .route("/app/info", get(h_app_info))
        .route("/app/settings", get(h_get_settings).post(h_set_settings))
        .route("/app/extension/repair", post(h_repair_ext))
        .route("/app/update/check", get(h_check_update))
        .route("/app/update/apply", post(h_apply_update))
        .route("/app/update/status", get(h_update_status))
        .route("/app/open-url", post(h_open_url))
        .route("/estimate", get(h_estimate))
        .route("/library", get(h_library))
        .route("/downloads", get(h_list_downloads))
        .route("/downloads/:id", get(h_get_download))
        .route("/download-stream", post(h_download_stream))
        .route("/thumbnail", post(h_thumbnail))
        .route("/preview-clip", post(h_preview_clip))
        .route("/preview-clip/:file", get(h_get_preview_clip))
        .route("/recorder/jobs", get(h_list_jobs))
        .route("/recorder/job", post(h_create_job))
        .route("/recorder/parallel", post(h_create_parallel_job))
        .route("/recorder/job/:id", get(h_get_job))
        .route("/recorder/job/:id/part/:index", post(h_upload_part))
        .route("/recorder/job/:id/stitch", post(h_stitch_job))
        .route("/recorder/job/:id/cancel", post(h_cancel_job))
        .route("/play", post(h_open_path))
        .route("/open-folder", post(h_open_folder))
        .layer(axum::middleware::from_fn(pna_header_mw))
        .layer(cors)
        .with_state(state)
}

async fn pna_header_mw(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let mut res = next.run(req).await;
    res.headers_mut()
        .insert("Access-Control-Allow-Private-Network", HeaderValue::from_static("true"));
    res
}

async fn h_health(State(st): State<Arc<AppState>>) -> Json<Value> {
    let (ff, fp) = tools_available();
    let active = st.downloads.lock().unwrap().values().filter(|d| d.status == "checking" || d.status == "downloading").count()
        + st.jobs.lock().unwrap().values().filter(|j| matches!(j.status.as_str(), "preparing" | "recording" | "aligning" | "encoding")).count();
    Json(json!({
        "ok": true,
        "name": APP_NAME,
        "version": VERSION,
        "author": AUTHOR,
        "platform": std::env::consts::OS,
        "ffmpeg": ff,
        "ffprobe": fp,
        "outputDir": st.output_dir().to_string_lossy(),
        "activeJobs": active,
    }))
}

async fn h_app_info(State(st): State<Arc<AppState>>) -> Json<Value> {
    let (ff, fp) = tools_available();
    let cfg = st.settings.lock().unwrap().clone();
    let out_dir = PathBuf::from(&cfg.output_dir);
    let active = st.downloads.lock().unwrap().values().filter(|d| d.status == "checking" || d.status == "downloading").count()
        + st.jobs.lock().unwrap().values().filter(|j| matches!(j.status.as_str(), "preparing" | "recording" | "aligning" | "encoding")).count();
    let stats = collect_device_stats(&out_dir, None);
    let rec = recommend_workers(&stats, 1.5, cfg.max_workers, Some(5400.0));
    Json(json!({
        "ok": true,
        "name": APP_NAME,
        "version": VERSION,
        "author": AUTHOR,
        "platform": std::env::consts::OS,
        "repo": crate::config::GITHUB_REPO,
        "ffmpeg": ff,
        "ffprobe": fp,
        "outputDir": cfg.output_dir,
        "settings": cfg,
        "extension": get_extension_status(EXTENSION_ID, VERSION),
        "activeJobs": active,
        "device": stats,
        "autoEstimate": {
            "recommendedSections": rec.recommended_sections,
            "autoSections": rec.auto_sections,
            "maxWorkers": rec.max_workers,
            "limits": rec.limits,
            "limitingFactor": rec.limiting_factor,
            "summary": rec.summary,
            "estimatedSeconds": rec.estimated_seconds,
        }
    }))
}

async fn h_get_settings(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({ "ok": true, "settings": st.settings.lock().unwrap().clone() }))
}

async fn h_set_settings(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Json<Value> {
    let mut cfg = st.settings.lock().unwrap().clone();
    if let Some(out) = body.get("outputDir").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(out);
        if let Err(e) = output_ready(&p) {
            return Json(json!({ "ok": false, "error": e }));
        }
        cfg.output_dir = p.to_string_lossy().to_string();
    }
    if let Some(b) = body.get("autoStart").and_then(|v| v.as_bool()) {
        cfg.auto_start = b;
        apply_autostart(b);
    }
    if let Some(b) = body.get("checkUpdates").and_then(|v| v.as_bool()) {
        cfg.check_updates = b;
    }
    if let Some(w) = body.get("maxWorkers").and_then(|v| v.as_u64()) {
        cfg.max_workers = (w as u32).min(8);
    }
    if let Some(t) = body.get("theme").and_then(|v| v.as_str()) {
        if t == "dark" || t == "light" {
            cfg.theme = t.to_string();
        }
    }
    if let Some(sc) = body.get("seedColor").and_then(|v| v.as_str()) {
        cfg.seed_color = sc.trim().to_string();
    }
    if let Some(tr) = body.get("transparency").and_then(|v| v.as_str()) {
        if tr == "glass" || tr == "reduced" {
            cfg.transparency = tr.to_string();
        }
    }
    if let Some(sc) = body.get("setupComplete").and_then(|v| v.as_bool()) {
        cfg.setup_complete = sc;
    }
    match save_settings(&cfg) {
        Ok(saved) => {
            *st.settings.lock().unwrap() = saved.clone();
            Json(json!({ "ok": true, "settings": saved }))
        }
        Err(e) => Json(json!({ "ok": false, "error": e })),
    }
}

async fn h_repair_ext() -> Json<Value> {
    let data_dir = get_data_dir();
    let _ = fs::create_dir_all(&data_dir);
    let crx = data_dir.join("omnigrab.crx");
    let xml = data_dir.join("updates.xml");
    let ext_dir = get_resource_dir().join("extension");
    let res = (|| -> Result<Value, String> {
        let (kp, _, ext_id) = ensure_signing_key(None)?;
        if ext_dir.is_dir() {
            pack_crx3(&ext_dir, &kp, &crx, Some(VERSION))?;
        }
        install_extension_policy(&crx, &xml, &ext_id, VERSION)
    })();
    match res {
        Ok(_) => Json(json!({ "ok": true, "extension": get_extension_status(EXTENSION_ID, VERSION) })),
        Err(e) => Json(json!({ "ok": false, "error": e })),
    }
}

async fn h_check_update() -> Json<Value> {
    Json(serde_json::to_value(check_for_updates(VERSION).await).unwrap_or(json!({ "ok": false })))
}

async fn h_update_status(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(serde_json::to_value(st.update_status.lock().unwrap().clone()).unwrap_or(json!({ "ok": false })))
}

async fn h_apply_update(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Json<Value> {
    let url = body.get("assetUrl").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let name = body.get("assetName").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if url.is_empty() || name.is_empty() {
        return Json(json!({ "ok": false, "error": "Missing update asset info" }));
    }
    {
        let mut us = st.update_status.lock().unwrap();
        if us.status == "downloading" || us.status == "installing" {
            return Json(json!({ "ok": false, "error": "Update already running" }));
        }
        us.status = "downloading".to_string();
        us.progress = 0.05;
        us.phase = "Starting download…".to_string();
        us.error = None;
    }
    let st_bg = st.clone();
    tokio::spawn(async move {
        let st_cb = st_bg.clone();
        let res = download_and_apply_update(&url, &name, move |p, msg| {
            let mut us = st_cb.update_status.lock().unwrap();
            us.progress = p;
            us.phase = msg.to_string();
        })
        .await;
        let mut us = st_bg.update_status.lock().unwrap();
        match res {
            Ok(_) => {
                us.status = "done".to_string();
                us.progress = 1.0;
                us.phase = "Update ready".to_string();
            }
            Err(e) => {
                us.status = "error".to_string();
                us.phase = "Update failed".to_string();
                us.error = Some(e);
            }
        }
    });
    Json(json!({ "ok": true }))
}

async fn h_open_url(Json(body): Json<Value>) -> Json<Value> {
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("");
    match open_url_in_os(url) {
        Ok(()) => Json(json!({ "ok": true })),
        Err(e) => Json(json!({ "ok": false, "error": e })),
    }
}

async fn h_estimate(State(st): State<Arc<AppState>>, Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let dur: f64 = q.get("duration").and_then(|s| s.parse().ok()).unwrap_or(0.0);
    let br: f64 = q.get("bitrate").and_then(|s| s.parse::<f64>().ok()).map(|v| v / 1e6).unwrap_or(1.5);
    let cfg = st.settings.lock().unwrap().clone();
    let stats = collect_device_stats(Path::new(&cfg.output_dir), None);
    let rec = recommend_workers(&stats, br, cfg.max_workers, if dur > 0.0 { Some(dur) } else { None });
    Json(json!({
        "ok": true,
        "speedMbps": stats.network.speed_mbps,
        "freeRamGb": stats.memory.available_gb,
        "freeDiskGb": stats.disk.free_gb,
        "cpuCount": stats.cpu.logical_cores,
        "limits": rec.limits,
        "recommendedSections": rec.recommended_sections,
        "autoSections": rec.auto_sections,
        "maxWorkers": rec.max_workers,
        "limitingFactor": rec.limiting_factor,
        "summary": rec.summary,
        "estimatedSeconds": rec.estimated_seconds,
        "device": stats,
    }))
}

async fn h_library(State(st): State<Arc<AppState>>) -> Json<Value> {
    let items = st.list_library();
    let total_bytes: u64 = items.iter().filter_map(|x| x.get("fileSize").and_then(|v| v.as_u64())).sum();
    Json(json!({ "ok": true, "items": items, "totalBytes": total_bytes }))
}

async fn h_list_downloads(State(st): State<Arc<AppState>>) -> Json<Value> {
    let mut items: Vec<DownloadItem> = st.downloads.lock().unwrap().values().cloned().collect();
    items.sort_by(|a, b| b.created_at.partial_cmp(&a.created_at).unwrap_or(std::cmp::Ordering::Equal));
    Json(json!({ "ok": true, "downloads": items }))
}

async fn h_get_download(State(st): State<Arc<AppState>>, AxPath(id): AxPath<String>) -> Response {
    match st.downloads.lock().unwrap().get(&id).cloned() {
        Some(d) => Json(json!({ "ok": true, "download": d })).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": "Download not found" }))).into_response(),
    }
}

fn extract_headers(body: &Value) -> HashMap<String, String> {
    let mut hdrs = HashMap::new();
    if let Some(obj) = body.get("headers").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                hdrs.insert(k.clone(), s.to_string());
            }
        }
    }
    if let Some(c) = body.get("cookies").and_then(|v| v.as_str()) {
        if !c.is_empty() {
            hdrs.insert("Cookie".to_string(), c.to_string());
        }
    }
    hdrs
}

async fn h_download_stream(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Json<Value> {
    let url = body
        .get("variantUrl")
        .or_else(|| body.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Json(json!({ "ok": false, "error": "A valid http(s) URL is required" }));
    }
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("Video").to_string();
    let stream_type = body.get("type").and_then(|v| v.as_str()).unwrap_or("direct").to_lowercase();
    let quality_height = body.get("qualityHeight").and_then(|v| v.as_u64()).map(|v| v as u32);
    let hdrs = extract_headers(&body);
    let job_id = format!("dl-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let ts = now_ts();
    let item = DownloadItem {
        job_id: job_id.clone(),
        title: title.clone(),
        url: url.clone(),
        stream_type: stream_type.clone(),
        quality_height,
        status: "checking".to_string(),
        progress: 0.0,
        phase: "Checking stream…".to_string(),
        output_path: None,
        output_dir: None,
        file_size: 0,
        error: None,
        fallback_recommended: false,
        created_at: ts,
        updated_at: ts,
    };
    st.downloads.lock().unwrap().insert(job_id.clone(), item.clone());

    let st_bg = st.clone();
    tokio::spawn(async move {
        let (is_drm, reason) = inspect_manifest_drm(&url, &hdrs).await;
        if is_drm {
            if let Some(d) = st_bg.downloads.lock().unwrap().get_mut(&job_id) {
                d.status = "failed".to_string();
                d.phase = "Protected stream detected".to_string();
                d.error = reason;
                d.fallback_recommended = true;
                d.updated_at = now_ts();
            }
            return;
        }
        let job_dir = match st_bg.create_output_dir(&title) {
            Ok(d) => d,
            Err(e) => {
                if let Some(d) = st_bg.downloads.lock().unwrap().get_mut(&job_id) {
                    d.status = "failed".to_string();
                    d.error = Some(e);
                    d.updated_at = now_ts();
                }
                return;
            }
        };
        let out_path = job_dir.join("video.mp4");
        if let Some(d) = st_bg.downloads.lock().unwrap().get_mut(&job_id) {
            d.status = "downloading".to_string();
            d.phase = "Downloading…".to_string();
            d.progress = 0.2;
            d.output_dir = Some(job_dir.to_string_lossy().to_string());
            d.updated_at = now_ts();
        }
        let hdr_blob = format_ffmpeg_headers(&hdrs);
        let url_cl = url.clone();
        let out_cl = out_path.clone();
        let is_manifest = url.to_lowercase().contains(".m3u8") || url.to_lowercase().contains(".mpd") || stream_type == "hls" || stream_type == "dash";

        let res = tokio::task::spawn_blocking(move || -> Result<(), String> {
            let mut cmd = quiet_command(&ffmpeg_bin());
            cmd.args(["-hide_banner", "-y"]);
            if !hdr_blob.is_empty() {
                cmd.args(["-headers", &hdr_blob]);
            }
            cmd.args(["-i", &url_cl]);
            if is_manifest {
                if let Some(qh) = quality_height {
                    let maps = select_manifest_maps(&url_cl, &hdr_blob, qh);
                    for a in maps {
                        cmd.arg(a);
                    }
                }
                cmd.args(["-c", "copy", "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart"]);
            } else {
                cmd.args(["-c", "copy", "-movflags", "+faststart"]);
            }
            cmd.arg(&out_cl);
            let out = cmd.output().map_err(|e| e.to_string())?;
            if out.status.success() && out_cl.is_file() && fs::metadata(&out_cl).map(|m| m.len()).unwrap_or(0) >= 1024 {
                return Ok(());
            }
            Err(String::from_utf8_lossy(&out.stderr).chars().rev().take(280).collect::<String>().chars().rev().collect())
        })
        .await;

        match res {
            Ok(Ok(())) => {
                let sz = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
                if let Some(d) = st_bg.downloads.lock().unwrap().get_mut(&job_id) {
                    d.status = "done".to_string();
                    d.progress = 1.0;
                    d.phase = "Download complete".to_string();
                    d.output_path = Some(out_path.to_string_lossy().to_string());
                    d.file_size = sz;
                    d.updated_at = now_ts();
                }
            }
            Ok(Err(e)) => {
                let _ = fs::remove_dir_all(&job_dir);
                if let Some(d) = st_bg.downloads.lock().unwrap().get_mut(&job_id) {
                    d.status = "failed".to_string();
                    d.phase = "Download failed".to_string();
                    d.error = Some(e);
                    d.fallback_recommended = true;
                    d.updated_at = now_ts();
                }
            }
            Err(e) => {
                let _ = fs::remove_dir_all(&job_dir);
                if let Some(d) = st_bg.downloads.lock().unwrap().get_mut(&job_id) {
                    d.status = "failed".to_string();
                    d.error = Some(e.to_string());
                    d.updated_at = now_ts();
                }
            }
        }
    });

    Json(json!({ "ok": true, "download": item }))
}

async fn h_thumbnail(Json(body): Json<Value>) -> Json<Value> {
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let hdr_blob = format_ffmpeg_headers(&extract_headers(&body));
    let thumb = tokio::task::spawn_blocking(move || make_thumbnail(&url, &hdr_blob)).await.ok().flatten();
    match thumb {
        Some(data_url) => Json(json!({ "ok": true, "thumbnail": data_url })),
        None => Json(json!({ "ok": false, "error": "Thumbnail unavailable" })),
    }
}

async fn h_preview_clip(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Json<Value> {
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if url.is_empty() {
        return Json(json!({ "ok": false, "error": "Missing url" }));
    }
    let key = format!("{:x}", Sha256::digest(url.as_bytes()))[..16].to_string();
    let out_path = st.preview_dir.join(format!("{}.mp4", key));
    let base = format!("http://127.0.0.1:{}", st.port);
    if out_path.is_file() {
        return Json(json!({ "ok": true, "previewUrl": format!("{}/preview-clip/{}.mp4", base, key), "duration": 6.0, "cached": true }));
    }
    let hdr_blob = format_ffmpeg_headers(&extract_headers(&body));
    let out_cl = out_path.clone();
    match tokio::task::spawn_blocking(move || make_preview_clip(&url, &hdr_blob, &out_cl)).await {
        Ok(Ok(dur)) => Json(json!({ "ok": true, "previewUrl": format!("{}/preview-clip/{}.mp4", base, key), "duration": dur, "cached": false })),
        Ok(Err(e)) => Json(json!({ "ok": false, "error": e })),
        Err(e) => Json(json!({ "ok": false, "error": e.to_string() })),
    }
}

async fn h_get_preview_clip(State(st): State<Arc<AppState>>, AxPath(file): AxPath<String>) -> Response {
    if !file.ends_with(".mp4") || file.len() != 20 {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    let p = st.preview_dir.join(&file);
    match fs::read(&p) {
        Ok(raw) => ([(header::CONTENT_TYPE, "video/mp4")], raw).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn h_list_jobs(State(st): State<Arc<AppState>>) -> Json<Value> {
    let mut jobs: Vec<Value> = st.jobs.lock().unwrap().values().map(|j| j.to_public_json()).collect();
    jobs.sort_by(|a, b| {
        b.get("createdAt").and_then(|v| v.as_f64()).unwrap_or(0.0)
            .partial_cmp(&a.get("createdAt").and_then(|v| v.as_f64()).unwrap_or(0.0))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Json(json!({ "ok": true, "jobs": jobs }))
}

async fn h_get_job(State(st): State<Arc<AppState>>, AxPath(id): AxPath<String>) -> Response {
    match st.jobs.lock().unwrap().get(&id) {
        Some(j) => Json(json!({ "ok": true, "job": j.to_public_json() })).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": "Recording job not found" }))).into_response(),
    }
}

async fn h_create_job(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Json<Value> {
    let out_dir = st.output_dir();
    let _ = output_ready(&out_dir);
    let job_id = format!("rec-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let scratch = get_scratch_dir(&out_dir).join(&job_id);
    let _ = fs::create_dir_all(&scratch);
    let ts = now_ts();
    let job = RecorderJob {
        job_id: job_id.clone(),
        title: body.get("title").and_then(|v| v.as_str()).unwrap_or("Recording").to_string(),
        url: body.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        duration: body.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0),
        sections: body.get("sections").and_then(|v| v.as_u64()).unwrap_or(1).max(1) as u32,
        overlap: body.get("overlap").and_then(|v| v.as_f64()).unwrap_or(8.0),
        mode: "single".to_string(),
        status: "recording".to_string(),
        phase: "Waiting for recorded sections…".to_string(),
        progress: 0.0,
        scratch_dir: scratch,
        parts: HashMap::new(),
        output_dir: None,
        output_path: None,
        file_size: 0,
        report: None,
        error: None,
        fallback_recommended: false,
        cancelled: false,
        created_at: ts,
        updated_at: ts,
    };
    let pub_v = job.to_public_json();
    st.jobs.lock().unwrap().insert(job_id, job);
    Json(json!({ "ok": true, "job": pub_v }))
}

async fn h_create_parallel_job(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Json<Value> {
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let dur = body.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0);
    if !(url.starts_with("http://") || url.starts_with("https://")) || dur < 30.0 {
        return Json(json!({ "ok": false, "error": "Invalid URL or video too short for parallel saving" }));
    }
    let cfg = st.settings.lock().unwrap().clone();
    let stats = collect_device_stats(Path::new(&cfg.output_dir), None);
    let rec = recommend_workers(&stats, 1.5, cfg.max_workers, Some(dur));
    if rec.recommended_sections < 2 {
        return Json(json!({ "ok": false, "error": "Single-tab saving recommended for current device power/load" }));
    }
    let (sections, overlap, hints) = plan_sections(dur, rec.recommended_sections);
    if sections.is_empty() {
        return Json(json!({ "ok": false, "error": "Video too short for parallel saving" }));
    }
    let out_dir = PathBuf::from(&cfg.output_dir);
    let _ = output_ready(&out_dir);
    let job_id = format!("rec-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let scratch = get_scratch_dir(&out_dir).join(&job_id);
    let _ = fs::create_dir_all(&scratch);
    let ts = now_ts();
    let job = RecorderJob {
        job_id: job_id.clone(),
        title: body.get("title").and_then(|v| v.as_str()).unwrap_or("Recording").to_string(),
        url,
        duration: dur,
        sections: sections.len() as u32,
        overlap,
        mode: "parallel-headless".to_string(),
        status: "preparing".to_string(),
        phase: "Preparing…".to_string(),
        progress: 0.03,
        scratch_dir: scratch,
        parts: HashMap::new(),
        output_dir: None,
        output_path: None,
        file_size: 0,
        report: None,
        error: None,
        fallback_recommended: false,
        cancelled: false,
        created_at: ts,
        updated_at: ts,
    };
    let pub_v = job.to_public_json();
    st.jobs.lock().unwrap().insert(job_id.clone(), job);
    let base_url = format!("http://127.0.0.1:{}", st.port);
    let st_bg = st.clone();
    tokio::spawn(async move {
        run_parallel_job(st_bg, job_id, body, sections, hints, base_url).await;
    });
    Json(json!({ "ok": true, "job": pub_v }))
}

async fn h_upload_part(
    State(st): State<Arc<AppState>>,
    AxPath((job_id, index)): AxPath<(String, u32)>,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let append = q.get("append").map_or(false, |v| v == "1" || v == "true");
    let ext = if q.get("ext").map(|s| s.to_lowercase()).as_deref() == Some("mp4") { "mp4" } else { "webm" };
    let scratch = match st.get_job_scratch(&job_id) {
        Some(s) => s,
        None => return (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": "Job not found" }))).into_response(),
    };
    if st.is_job_cancelled(&job_id) {
        return (StatusCode::CONFLICT, Json(json!({ "ok": false, "error": "Job cancelled" }))).into_response();
    }
    let part_path = scratch.join(format!("part-{}.{}", index, ext));
    let mut fh = match OpenOptions::new().create(true).write(true).append(append).truncate(!append).open(&part_path) {
        Ok(f) => f,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": e.to_string() }))).into_response(),
    };
    if let Err(e) = fh.write_all(&body) {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": e.to_string() }))).into_response();
    }
    let sz = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
    if let Some(j) = st.jobs.lock().unwrap().get_mut(&job_id) {
        j.parts.insert(index, part_path);
        j.phase = format!("Uploaded {}/{} sections", j.parts.len(), j.sections);
        j.updated_at = now_ts();
    }
    Json(json!({ "ok": true, "jobId": job_id, "index": index, "bytes": sz })).into_response()
}

async fn h_stitch_job(State(st): State<Arc<AppState>>, AxPath(id): AxPath<String>, body: Option<Json<Value>>) -> Response {
    let payload = body.map(|b| b.0).unwrap_or_else(|| json!({}));
    let (title, scratch, parts, hints) = {
        let mut map = st.jobs.lock().unwrap();
        let Some(j) = map.get_mut(&id) else {
            return (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": "Job not found" }))).into_response();
        };
        let mut keys: Vec<u32> = j.parts.keys().copied().collect();
        keys.sort();
        if keys.is_empty() {
            return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "No parts uploaded" }))).into_response();
        }
        let ps: Vec<PathBuf> = keys.iter().filter_map(|k| j.parts.get(k).cloned()).collect();
        let hs: Vec<f64> = payload
            .get("hints")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
            .unwrap_or_else(|| {
                if ps.len() > 1 {
                    let step = (j.duration - j.overlap) / (ps.len() as f64);
                    vec![step.max(1.0); ps.len() - 1]
                } else {
                    Vec::new()
                }
            });
        j.status = "aligning".to_string();
        j.phase = "Aligning sections…".to_string();
        j.progress = 0.05;
        j.updated_at = now_ts();
        (j.title.clone(), j.scratch_dir.clone(), ps, hs)
    };

    let st_bg = st.clone();
    let jid = id.clone();
    tokio::spawn(async move {
        let out_dir = match st_bg.create_output_dir(&title) {
            Ok(d) => d,
            Err(e) => {
                st_bg.fail_job(&jid, &e, false);
                return;
            }
        };
        let final_mp4 = out_dir.join("final.mp4");
        let st_cb = st_bg.clone();
        let jid_cb = jid.clone();
        let mp4_cl = final_mp4.clone();
        match tokio::task::spawn_blocking(move || {
            stitch_sections(&parts, &hints, &mp4_cl, move |f| {
                st_cb.update_job_progress(&jid_cb, if f >= 0.2 { "encoding" } else { "aligning" }, "Encoding final MP4…", f);
            })
        })
        .await
        {
            Ok(Ok(report)) => {
                let _ = fs::write(out_dir.join("report.json"), serde_json::to_string_pretty(&report).unwrap_or_default());
                let _ = fs::remove_dir_all(&scratch);
                let sz = fs::metadata(&final_mp4).map(|m| m.len()).unwrap_or(0);
                st_bg.finish_job(&jid, out_dir, final_mp4, sz, report);
            }
            Ok(Err(e)) => st_bg.fail_job(&jid, &e, false),
            Err(e) => st_bg.fail_job(&jid, &e.to_string(), false),
        }
    });

    match st.jobs.lock().unwrap().get(&id) {
        Some(j) => Json(json!({ "ok": true, "job": j.to_public_json() })).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "ok": false }))).into_response(),
    }
}

async fn h_cancel_job(State(st): State<Arc<AppState>>, AxPath(id): AxPath<String>) -> Json<Value> {
    if let Some(j) = st.jobs.lock().unwrap().get_mut(&id) {
        j.cancelled = true;
        j.status = "cancelled".to_string();
        j.phase = "Cancelled".to_string();
        j.updated_at = now_ts();
        let _ = fs::remove_dir_all(&j.scratch_dir);
        return Json(json!({ "ok": true, "job": j.to_public_json() }));
    }
    if let Some(d) = st.downloads.lock().unwrap().get_mut(&id) {
        d.status = "cancelled".to_string();
        d.phase = "Cancelled".to_string();
        d.updated_at = now_ts();
        return Json(json!({ "ok": true, "download": d.clone() }));
    }
    Json(json!({ "ok": false, "error": "Job not found" }))
}

async fn h_open_path(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Json<Value> {
    let raw = body.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let out_dir = st.output_dir();
    let Some(safe) = is_within_output_dir(&out_dir, Path::new(raw)) else {
        return Json(json!({ "ok": false, "error": "Path must be inside save folder" }));
    };
    match open_path_in_os(&safe) {
        Ok(()) => Json(json!({ "ok": true, "opened": safe.to_string_lossy() })),
        Err(e) => Json(json!({ "ok": false, "error": e })),
    }
}

async fn h_open_folder(State(st): State<Arc<AppState>>, Json(body): Json<Value>) -> Json<Value> {
    let out_dir = st.output_dir();
    let _ = output_ready(&out_dir);
    let raw = body.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
    let target = if raw.is_empty() {
        out_dir
    } else if let Some(safe) = is_within_output_dir(&out_dir, Path::new(raw)) {
        if safe.is_file() {
            safe.parent().map(|p| p.to_path_buf()).unwrap_or(out_dir)
        } else {
            safe
        }
    } else {
        out_dir
    };
    match open_path_in_os(&target) {
        Ok(()) => Json(json!({ "ok": true, "opened": target.to_string_lossy() })),
        Err(e) => Json(json!({ "ok": false, "error": e })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn router_smoke_endpoints() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state = AppState::new(addr.port());
        let app = build_router(state);
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://127.0.0.1:{}", addr.port());
        let client = reqwest::Client::new();

        for ep in ["/health", "/app/info", "/library", "/estimate?duration=300"] {
            let resp = client.get(format!("{}{}", base, ep)).send().await.unwrap();
            assert_eq!(resp.status(), 200, "endpoint {} failed", ep);
            let body: Value = resp.json().await.unwrap();
            assert_eq!(body.get("ok").and_then(|v| v.as_bool()), Some(true));
        }
    }
}
