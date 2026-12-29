use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::OnceLock;
use sysinfo::{Components, Disks, System};

pub const MAX_WORKERS: u32 = 8;
pub const RAM_PER_WORKER_GB: f64 = 0.95;
pub const RAM_RESERVE_GB: f64 = 2.5;
pub const STREAM_OVERHEAD: f64 = 1.3;
pub const LINE_HEADROOM: f64 = 0.85;

static GPU_CACHE: OnceLock<GpuInfo> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuStats {
    pub model: String,
    pub physical_cores: usize,
    pub logical_cores: usize,
    pub usage_percent: f64,
    pub headroom_percent: f64,
    pub freq_mhz: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStats {
    pub total_gb: f64,
    pub available_gb: f64,
    pub used_percent: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerStats {
    pub has_battery: bool,
    pub plugged_in: bool,
    pub on_battery: bool,
    pub battery_percent: Option<f64>,
    pub power_saver: bool,
    pub profile: String,
    pub watts: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub name: String,
    pub vendor: String,
    pub discrete: bool,
    pub hw_accel: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThermalStats {
    pub cpu_temp_c: Option<f64>,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskStats {
    pub free_gb: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkStats {
    pub speed_mbps: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStats {
    pub platform: String,
    pub cpu: CpuStats,
    pub memory: MemoryStats,
    pub power: PowerStats,
    pub gpu: GpuInfo,
    pub thermals: ThermalStats,
    pub disk: DiskStats,
    pub network: NetworkStats,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerRecommendation {
    pub recommended_sections: u32,
    pub auto_sections: u32,
    pub max_workers: u32,
    pub limits: HashMap<String, u32>,
    pub limiting_factor: String,
    pub summary: String,
    pub estimated_seconds: Option<u64>,
}

fn classify_gpu(name: &str) -> (&'static str, bool) {
    let low = name.to_lowercase();
    if ["nvidia", "geforce", "rtx", "gtx", "quadro", "tesla"].iter().any(|k| low.contains(k)) {
        return ("nvidia", true);
    }
    if ["amd", "radeon", "ati "].iter().any(|k| low.contains(k)) {
        let discrete = [" rx ", "rx ", "rx5", "rx6", "rx7", "rx8", "pro w", "vega", "fury", " xt"]
            .iter()
            .any(|k| low.contains(k));
        return ("amd", discrete);
    }
    if ["intel", "iris", "uhd", "hd graphics", "arc "].iter().any(|k| low.contains(k)) {
        return ("intel", low.contains("arc "));
    }
    ("unknown", false)
}

pub fn detect_gpu() -> GpuInfo {
    GPU_CACHE
        .get_or_init(|| {
            let mut name = String::new();
            #[allow(unused_assignments)]
            let mut hw_accel = false;

            #[cfg(windows)]
            {
                use winreg::enums::HKEY_LOCAL_MACHINE;
                use winreg::RegKey;
                let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
                let base = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
                for sub in ["0000", "0001", "0002"] {
                    if let Ok(key) = hklm.open_subkey(format!(r"{}\{}", base, sub)) {
                        if let Ok(desc) = key.get_value::<String, _>("DriverDesc") {
                            let d = desc.trim();
                            if !d.is_empty() && !d.to_lowercase().contains("basic display") {
                                name = d.to_string();
                                break;
                            }
                            if name.is_empty() && !d.is_empty() {
                                name = d.to_string();
                            }
                        }
                    }
                }
                let (vendor, _) = classify_gpu(&name);
                hw_accel = vendor != "unknown";
            }

            #[cfg(target_os = "linux")]
            {
                use std::process::Command;
                if let Ok(out) = Command::new("nvidia-smi")
                    .args(["--query-gpu=name", "--format=csv,noheader"])
                    .output()
                {
                    if out.status.success() {
                        if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                            name = first.trim().to_string();
                        }
                    }
                }
                if name.is_empty() {
                    if let Ok(out) = Command::new("lspci").output() {
                        if out.status.success() {
                            let txt = String::from_utf8_lossy(&out.stdout);
                            for line in txt.lines() {
                                let low = line.to_lowercase();
                                if low.contains("vga compatible controller")
                                    || low.contains("3d controller")
                                    || low.contains("display controller")
                                {
                                    let parts: Vec<&str> = line.splitn(3, ':').collect();
                                    let mut cand = parts.get(2).copied().unwrap_or(line).trim().to_string();
                                    if let Some(idx) = cand.rfind(" (rev ") {
                                        cand.truncate(idx);
                                    }
                                    let cl = cand.to_lowercase();
                                    name = cand;
                                    if cl.contains("nvidia") || cl.contains("rtx") || cl.contains("gtx") || cl.contains("radeon rx") {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
                hw_accel = std::fs::read_dir("/dev/dri")
                    .map(|entries| {
                        entries
                            .flatten()
                            .any(|e| e.file_name().to_string_lossy().starts_with("renderD"))
                    })
                    .unwrap_or(false);
            }

            let (vendor, discrete) = classify_gpu(&name);
            GpuInfo {
                name: if name.is_empty() { "Unknown GPU".to_string() } else { name },
                vendor: vendor.to_string(),
                discrete,
                hw_accel,
            }
        })
        .clone()
}

pub fn detect_power() -> PowerStats {
    let mut ps = PowerStats {
        has_battery: false,
        plugged_in: true,
        on_battery: false,
        battery_percent: None,
        power_saver: false,
        profile: "ac".to_string(),
        watts: None,
    };

    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
        unsafe {
            let mut sps = std::mem::zeroed::<SYSTEM_POWER_STATUS>();
            if GetSystemPowerStatus(&mut sps) != 0 {
                if sps.BatteryFlag != 128 && sps.BatteryFlag != 255 {
                    ps.has_battery = true;
                }
                match sps.ACLineStatus {
                    1 => {
                        ps.plugged_in = true;
                        ps.on_battery = false;
                        ps.profile = if ps.has_battery { "plugged" } else { "ac" }.to_string();
                    }
                    0 => {
                        ps.plugged_in = false;
                        ps.on_battery = true;
                        ps.profile = "battery".to_string();
                    }
                    _ => {}
                }
                if sps.BatteryLifePercent <= 100 {
                    ps.battery_percent = Some(sps.BatteryLifePercent as f64);
                }
                if sps.SystemStatusFlag == 1 {
                    ps.power_saver = true;
                    ps.profile = "power-saver".to_string();
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(prof) = std::fs::read_to_string("/sys/firmware/acpi/platform_profile") {
            let p = prof.trim().to_lowercase();
            if !p.is_empty() {
                ps.profile = p.clone();
                if matches!(p.as_str(), "low-power" | "quiet" | "power-saver") {
                    ps.power_saver = true;
                }
            }
        }
        if let Ok(entries) = std::fs::read_dir("/sys/class/power_supply") {
            let mut found_ac_online = None;
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let path = entry.path();
                if name.starts_with("BAT") {
                    ps.has_battery = true;
                    if let Ok(cap) = std::fs::read_to_string(path.join("capacity")) {
                        if let Ok(pct) = cap.trim().parse::<f64>() {
                            ps.battery_percent = Some(pct.clamp(0.0, 100.0));
                        }
                    }
                    if let Ok(st) = std::fs::read_to_string(path.join("status")) {
                        if st.trim().eq_ignore_ascii_case("discharging") {
                            ps.on_battery = true;
                            ps.plugged_in = false;
                            if !ps.power_saver {
                                ps.profile = "battery".to_string();
                            }
                        } else {
                            ps.on_battery = false;
                            ps.plugged_in = true;
                        }
                    }
                    if let Ok(uw_s) = std::fs::read_to_string(path.join("power_now")) {
                        if let Ok(uw) = uw_s.trim().parse::<f64>() {
                            if uw > 0.0 {
                                ps.watts = Some((uw / 100_000.0).round() / 10.0);
                            }
                        }
                    } else if let (Ok(ua_s), Ok(uv_s)) = (
                        std::fs::read_to_string(path.join("current_now")),
                        std::fs::read_to_string(path.join("voltage_now")),
                    ) {
                        if let (Ok(ua), Ok(uv)) = (ua_s.trim().parse::<f64>(), uv_s.trim().parse::<f64>()) {
                            let w = (ua * uv) / 1e12;
                            if w > 0.0 {
                                ps.watts = Some((w * 10.0).round() / 10.0);
                            }
                        }
                    }
                } else if name.starts_with("AC") || name.starts_with("ADP") {
                    if let Ok(on) = std::fs::read_to_string(path.join("online")) {
                        found_ac_online = Some(on.trim() == "1");
                    }
                }
            }
            if let Some(online) = found_ac_online {
                if ps.has_battery && !online {
                    ps.plugged_in = false;
                    ps.on_battery = true;
                }
            }
        }
    }

    ps
}

fn detect_thermals() -> ThermalStats {
    let comps = Components::new_with_refreshed_list();
    let mut best: Option<f64> = None;
    let preferred = ["coretemp", "k10temp", "zenpower", "cpu", "tctl", "tdie", "package", "acpitz"];
    for pat in preferred {
        for c in comps.list() {
            let lbl = c.label().to_lowercase();
            let t = c.temperature() as f64;
            if lbl.contains(pat) && t > 5.0 && t < 130.0 {
                best = Some(best.map_or(t, |cur| cur.max(t)));
            }
        }
        if best.is_some() {
            break;
        }
    }
    let state = match best {
        None => "unknown",
        Some(t) if t >= 88.0 => "throttled",
        Some(t) if t >= 80.0 => "warm",
        Some(_) => "cool",
    };
    ThermalStats {
        cpu_temp_c: best.map(|t| (t * 10.0).round() / 10.0),
        state: state.to_string(),
    }
}

pub fn free_disk_gb(target: &Path) -> f64 {
    let disks = Disks::new_with_refreshed_list();
    let target_canon = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let mut best_len = 0usize;
    let mut best_avail = 0u64;
    for d in disks.list() {
        let mp = d.mount_point();
        if target_canon.starts_with(mp) {
            let len = mp.as_os_str().len();
            if len >= best_len {
                best_len = len;
                best_avail = d.available_space();
            }
        }
    }
    let gb = best_avail as f64 / (1024.0 * 1024.0 * 1024.0);
    (gb * 100.0).round() / 100.0
}

pub fn collect_device_stats(output_dir: &Path, speed_mbps: Option<f64>) -> DeviceStats {
    let mut sys = System::new_all();
    std::thread::sleep(std::time::Duration::from_millis(120));
    sys.refresh_cpu_all();
    sys.refresh_memory();

    let cpus = sys.cpus();
    let logical = cpus.len().max(1);
    let phys = sys.physical_core_count().unwrap_or(logical).max(1);
    let usage = (sys.global_cpu_usage() as f64).clamp(0.0, 100.0);
    let headroom = (100.0 - usage).max(0.0);
    let model = cpus
        .first()
        .map(|c| c.brand().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown CPU".to_string());
    let freq_mhz = cpus.first().map(|c| c.frequency()).filter(|f| *f > 0);

    let total_gb = (sys.total_memory() as f64 / (1024.0 * 1024.0 * 1024.0) * 100.0).round() / 100.0;
    let avail_gb = (sys.available_memory() as f64 / (1024.0 * 1024.0 * 1024.0) * 100.0).round() / 100.0;
    let used_pct = if total_gb > 0.0 {
        (((total_gb - avail_gb) / total_gb) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    DeviceStats {
        platform: std::env::consts::OS.to_string(),
        cpu: CpuStats {
            model,
            physical_cores: phys,
            logical_cores: logical,
            usage_percent: (usage * 10.0).round() / 10.0,
            headroom_percent: (headroom * 10.0).round() / 10.0,
            freq_mhz,
        },
        memory: MemoryStats {
            total_gb,
            available_gb: avail_gb,
            used_percent: used_pct,
        },
        power: detect_power(),
        gpu: detect_gpu(),
        thermals: detect_thermals(),
        disk: DiskStats {
            free_gb: free_disk_gb(output_dir),
        },
        network: NetworkStats {
            speed_mbps: speed_mbps.map(|v| (v * 10.0).round() / 10.0),
        },
    }
}

fn short_gpu_name(name: &str) -> String {
    let mut s = name.to_string();
    for tok in ["NVIDIA ", "GeForce ", "AMD ", "Radeon ", "Intel ", "Corporation "] {
        s = s.replace(tok, "");
    }
    s.trim().to_string()
}

pub fn recommend_workers(
    stats: &DeviceStats,
    bitrate_mbps: f64,
    user_cap: u32,
    duration_secs: Option<f64>,
) -> WorkerRecommendation {
    let max_w = MAX_WORKERS;
    let cap = if user_cap > 0 { user_cap.clamp(1, max_w) } else { max_w };

    let mut limits: HashMap<String, u32> = HashMap::new();
    let mem_lim = if stats.memory.available_gb < 3.4 {
        1
    } else {
        (((stats.memory.available_gb - RAM_RESERVE_GB).max(0.0) / RAM_PER_WORKER_GB).floor() as u32).max(1)
    };
    limits.insert("memory".to_string(), mem_lim);

    let phys = stats.cpu.physical_cores.max(1) as f64;
    let logical = stats.cpu.logical_cores.max(stats.cpu.physical_cores) as f64;
    let eff_cores = phys + 0.35 * (logical - phys).max(0.0);
    let free_ratio = ((100.0 - stats.cpu.usage_percent) / 100.0).max(0.15);
    let cost_per = if stats.gpu.discrete { 1.25 } else { 1.5 };
    let mut cpu_lim = ((eff_cores * free_ratio) / cost_per).floor().max(1.0) as u32;
    if stats.cpu.usage_percent >= 80.0 {
        cpu_lim = 1;
    } else if stats.cpu.usage_percent >= 65.0 {
        cpu_lim = cpu_lim.min(2);
    }
    limits.insert("cpu".to_string(), cpu_lim);

    let pwr_lim = if stats.power.power_saver
        || (stats.power.on_battery && stats.power.battery_percent.map_or(false, |p| p < 25.0))
    {
        1
    } else if stats.power.on_battery {
        3
    } else {
        max_w
    };
    limits.insert("power".to_string(), pwr_lim);

    let therm_lim = match stats.thermals.state.as_str() {
        "throttled" => 2,
        "warm" => 4,
        _ => max_w,
    };
    limits.insert("thermal".to_string(), therm_lim);

    limits.insert("disk".to_string(), if stats.disk.free_gb < 2.0 { 1 } else { max_w });

    if let Some(mbps) = stats.network.speed_mbps {
        if mbps > 0.0 {
            let br = bitrate_mbps.max(0.3);
            let net_lim = (((mbps * LINE_HEADROOM) / (br * STREAM_OVERHEAD)).floor() as u32).max(1);
            limits.insert("internet".to_string(), net_lim);
        }
    }

    let auto_sections = limits.values().copied().min().unwrap_or(1).clamp(1, max_w);
    let recommended = auto_sections.min(cap);

    let limiting_factor = if user_cap > 0 && cap < auto_sections {
        "user-cap".to_string()
    } else {
        let mut lf = "optimal".to_string();
        for key in ["power", "thermal", "memory", "cpu", "internet", "disk"] {
            if let Some(&v) = limits.get(key) {
                if v == recommended && v < max_w {
                    lf = key.to_string();
                    break;
                }
            }
        }
        lf
    };

    let summary = match limiting_factor.as_str() {
        "power" => {
            if stats.power.power_saver {
                format!("Battery Saver active — limited to {} worker{}", recommended, if recommended == 1 { "" } else { "s" })
            } else if stats.power.battery_percent.map_or(false, |p| p < 25.0) {
                format!("Low battery ({:.0}%) — limited to 1 worker", stats.power.battery_percent.unwrap_or(0.0))
            } else {
                format!("On battery — capped at {} workers to save charge", recommended)
            }
        }
        "thermal" => format!(
            "CPU warm ({}) — capped at {} workers",
            stats.thermals.cpu_temp_c.map_or("high temp".to_string(), |t| format!("{:.0}°C", t)),
            recommended
        ),
        "user-cap" => format!("Manual limit active ({} of {} auto workers)", recommended, auto_sections),
        _ => {
            let mut pwr = if stats.power.on_battery { "On battery" } else { "AC power" }.to_string();
            if let Some(w) = stats.power.watts {
                pwr.push_str(&format!(" ({:.1}W)", w));
            }
            let gpu_s = short_gpu_name(&stats.gpu.name);
            let mut parts = vec![
                pwr,
                format!("{:.0}% CPU free", stats.cpu.headroom_percent),
                format!("{:.1} GB RAM free", stats.memory.available_gb),
            ];
            if !gpu_s.is_empty() && gpu_s != "Unknown GPU" {
                parts.push(gpu_s);
            }
            parts.join(" · ")
        }
    };

    let estimated_seconds = duration_secs.filter(|d| *d > 0.0).map(|dur| {
        let overlap = if dur >= 60.0 { 8.0 } else { 5.0 };
        let n = recommended as f64;
        let step = if recommended > 1 { (dur - overlap) / n } else { dur };
        let rec_time = step + if recommended > 1 { overlap } else { 0.0 } + 6.0;
        let encode_time = dur / 18.0;
        (rec_time + encode_time + 10.0).round() as u64
    });

    WorkerRecommendation {
        recommended_sections: recommended,
        auto_sections,
        max_workers: max_w,
        limits,
        limiting_factor,
        summary,
        estimated_seconds,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_stats(
        avail_ram: f64,
        cpu_usage: f64,
        on_battery: bool,
        battery_pct: Option<f64>,
        power_saver: bool,
        thermal: &str,
    ) -> DeviceStats {
        DeviceStats {
            platform: "linux".to_string(),
            cpu: CpuStats {
                model: "Test CPU".to_string(),
                physical_cores: 8,
                logical_cores: 16,
                usage_percent: cpu_usage,
                headroom_percent: 100.0 - cpu_usage,
                freq_mhz: Some(3600),
            },
            memory: MemoryStats {
                total_gb: 32.0,
                available_gb: avail_ram,
                used_percent: ((32.0 - avail_ram) / 32.0) * 100.0,
            },
            power: PowerStats {
                has_battery: on_battery,
                plugged_in: !on_battery,
                on_battery,
                battery_percent: battery_pct,
                power_saver,
                profile: if power_saver { "power-saver".to_string() } else { "ac".to_string() },
                watts: None,
            },
            gpu: GpuInfo {
                name: "NVIDIA RTX 4070".to_string(),
                vendor: "nvidia".to_string(),
                discrete: true,
                hw_accel: true,
            },
            thermals: ThermalStats {
                cpu_temp_c: Some(if thermal == "throttled" { 91.0 } else { 55.0 }),
                state: thermal.to_string(),
            },
            disk: DiskStats { free_gb: 120.0 },
            network: NetworkStats { speed_mbps: None },
        }
    }

    #[test]
    fn recommend_respects_power_saver_and_low_battery() {
        let s1 = fake_stats(20.0, 10.0, true, Some(80.0), true, "cool");
        assert_eq!(recommend_workers(&s1, 1.5, 0, Some(3600.0)).recommended_sections, 1);
        let s2 = fake_stats(20.0, 10.0, true, Some(15.0), false, "cool");
        assert_eq!(recommend_workers(&s2, 1.5, 0, Some(3600.0)).recommended_sections, 1);
        let s3 = fake_stats(20.0, 10.0, true, Some(70.0), false, "cool");
        assert_eq!(recommend_workers(&s3, 1.5, 0, Some(3600.0)).recommended_sections, 3);
    }

    #[test]
    fn recommend_respects_user_cap_and_thermal_throttle() {
        let s = fake_stats(24.0, 10.0, false, None, false, "cool");
        let rec_auto = recommend_workers(&s, 1.5, 0, Some(5400.0));
        assert!(rec_auto.recommended_sections >= 6);
        let rec_cap = recommend_workers(&s, 1.5, 2, Some(5400.0));
        assert_eq!(rec_cap.recommended_sections, 2);
        assert_eq!(rec_cap.limiting_factor, "user-cap");

        let hot = fake_stats(24.0, 10.0, false, None, false, "throttled");
        assert_eq!(recommend_workers(&hot, 1.5, 0, Some(5400.0)).recommended_sections, 2);
    }
}
