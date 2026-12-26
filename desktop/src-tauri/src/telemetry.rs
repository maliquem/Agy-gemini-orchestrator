use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_TAIL_LINES_PER_POLL: usize = 64;
const MAX_TAIL_LINE_BYTES: usize = 16 * 1024;

/// Format a `SystemTime` as UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`) without pulling in chrono.
pub fn format_iso_utc(time: SystemTime) -> String {
    let secs = time
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    unix_secs_to_iso_utc(secs)
}

pub fn now_iso_utc() -> String {
    format_iso_utc(SystemTime::now())
}

pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Howard Hinnant's civil-from-days conversion for zero-dependency UTC ISO-8601 timestamps.
pub fn unix_secs_to_iso_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Parse an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS[.fff]Z`) into Unix epoch seconds.
pub fn parse_iso_utc_to_unix_secs(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b' ') {
        return None;
    }
    if bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u64 = s[5..7].parse().ok()?;
    let day: u64 = s[8..10].parse().ok()?;
    let hour: u64 = s[11..13].parse().ok()?;
    let minute: u64 = s[14..16].parse().ok()?;
    let second: u64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    if days < 0 {
        return None;
    }
    Some(days as u64 * 86_400 + hour * 3_600 + minute * 60 + second.min(59))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuildQueueJob {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolkitTelemetry {
    pub ls_connected: bool,
    pub ls_address: Option<String>,
    pub queue_running: usize,
    pub queue_pending: usize,
    #[serde(default)]
    pub queue_paused: bool,
    pub active_jobs: Vec<BuildQueueJob>,
    pub cpu_pct: Option<f64>,
    pub gpu_pct: Option<f64>,
    pub ram_pct: Option<f64>,
    pub inbox_count: usize,
    pub monitor_html_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolkitActivityRecord {
    pub ts: String,
    pub module: String,
    pub action: String,
    pub status: String,
    pub title: String,
    pub detail: String,
    pub cycle_id: Option<String>,
    pub repo_name: Option<String>,
}

pub fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

pub fn local_app_data_dir() -> Option<PathBuf> {
    if let Some(v) = std::env::var_os("LOCALAPPDATA") {
        return Some(PathBuf::from(v));
    }
    user_home_dir().map(|h| h.join(".local").join("share"))
}

pub fn toolkit_data_dir() -> Option<PathBuf> {
    user_home_dir().map(|h| {
        h.join(".gemini")
            .join("antigravity")
            .join("plugin_data")
            .join("agy-toolkit")
    })
}

pub fn primary_daemon_dir() -> Option<PathBuf> {
    user_home_dir().map(|h| h.join(".gemini").join("antigravity").join("daemon"))
}

pub fn carbon_loop_dir() -> Option<PathBuf> {
    if let Some(env_dir) = std::env::var_os("AGY_ORCHESTRATOR_DATA_DIR") {
        let p = PathBuf::from(env_dir);
        if !p.as_os_str().is_empty() && !crate::services::is_isolated_cli_bridge_path(&p) {
            return Some(p);
        }
    }
    toolkit_data_dir().map(|d| d.join("carbon-loop"))
}

pub fn carbon_user_stopped_sentinel_path(carbon_dir: &Path) -> PathBuf {
    carbon_dir.join("user-stopped.json")
}

pub fn is_carbon_user_stopped_in(carbon_dir: &Path) -> bool {
    carbon_user_stopped_sentinel_path(carbon_dir).is_file()
}

pub fn is_carbon_user_stopped() -> bool {
    carbon_loop_dir().is_some_and(|d| is_carbon_user_stopped_in(&d))
}

pub fn clear_carbon_user_stopped_in(carbon_dir: &Path) -> bool {
    let sentinel = carbon_user_stopped_sentinel_path(carbon_dir);
    if sentinel.exists() {
        fs::remove_file(&sentinel).is_ok()
    } else {
        false
    }
}

pub fn clear_carbon_user_stopped() -> bool {
    carbon_loop_dir().is_some_and(|d| clear_carbon_user_stopped_in(&d))
}

pub fn should_auto_spawn_local_orchestrator(is_local: bool, carbon_dir: Option<&Path>) -> bool {
    is_local && !carbon_dir.is_some_and(is_carbon_user_stopped_in)
}

pub fn agy_memory_dir() -> Option<PathBuf> {
    if let Some(env_dir) = std::env::var_os("AGY_MEMORY_DIR") {
        let p = PathBuf::from(env_dir);
        if !p.as_os_str().is_empty() {
            return Some(p);
        }
    }
    #[cfg(target_os = "windows")]
    {
        local_app_data_dir().map(|d| d.join("agy-toolkit").join("memory"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        user_home_dir().map(|h| h.join(".local").join("share").join("agy-toolkit").join("memory"))
    }
}

fn fila_build_dir_with(
    env_override: Option<PathBuf>,
    local_app_data: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(p) = env_override.filter(|p| !p.as_os_str().is_empty()) {
        return Some(p);
    }
    local_app_data.map(|d| d.join("fila-build"))
}

pub fn fila_build_dir() -> Option<PathBuf> {
    let env_override = std::env::var_os("FILA_BUILD_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    fila_build_dir_with(env_override, local_app_data_dir())
}

pub fn resolve_toolkit_monitor_html() -> Option<PathBuf> {
    if let Some(home) = user_home_dir() {
        let primary = home
            .join(".gemini")
            .join("config")
            .join("plugins")
            .join("agy-toolkit")
            .join("modules")
            .join("dashboard")
            .join("ui")
            .join("monitor.html");
        if primary.is_file() {
            return Some(primary);
        }
    }
    let sibling = PathBuf::from(r"c:\src\agy-toolkit\modules\dashboard\ui\monitor.html");
    if sibling.is_file() {
        return Some(sibling);
    }
    None
}

/// Incremental byte-offset JSONL tailer for `activity.jsonl` that handles truncation/rotation.
pub struct ActivityTailer {
    path: PathBuf,
    offset: u64,
    initialized: bool,
}

impl ActivityTailer {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            offset: 0,
            initialized: false,
        }
    }

    /// On first poll, seek near the end so startup shows the latest few entries without replaying megabytes.
    pub fn poll_new(&mut self) -> Vec<ToolkitActivityRecord> {
        let meta = match fs::metadata(&self.path) {
            Ok(m) => m,
            Err(_) => return Vec::new(),
        };
        let len = meta.len();
        if !self.initialized {
            self.initialized = true;
            // Read up to the last 8 KB on first boot to hydrate recent activity.
            self.offset = len.saturating_sub(8 * 1024);
        } else if len < self.offset {
            // File was truncated or rotated.
            self.offset = 0;
        } else if len == self.offset {
            return Vec::new();
        }

        let mut file = match File::open(&self.path) {
            Ok(f) => f,
            Err(_) => return Vec::new(),
        };
        let started_mid_file = self.offset > 0;
        if file.seek(SeekFrom::Start(self.offset)).is_err() {
            return Vec::new();
        }

        let mut reader = BufReader::new(file);
        let mut records = Vec::new();
        let mut line = String::new();
        let mut is_first_chunk = true;

        while records.len() < MAX_TAIL_LINES_PER_POLL {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(n) => {
                    // Wait for newline on partial writes unless at EOF after big boot seek.
                    if !line.ends_with('\n') && n < MAX_TAIL_LINE_BYTES {
                        break;
                    }
                    self.offset = self.offset.saturating_add(n as u64);
                    // When seeking into the middle of an existing file on boot, discard the partial first line.
                    if is_first_chunk && started_mid_file && records.is_empty() && !line.trim_start().starts_with('{') {
                        is_first_chunk = false;
                        continue;
                    }
                    is_first_chunk = false;
                    if let Some(rec) = parse_activity_line(&line) {
                        records.push(rec);
                    }
                }
                Err(_) => break,
            }
        }
        records
    }
}

pub fn parse_activity_line(line: &str) -> Option<ToolkitActivityRecord> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let title = val.get("title")?.as_str()?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let ts = val
        .get("ts")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(now_iso_utc);
    let module = val
        .get("module")
        .and_then(Value::as_str)
        .unwrap_or("toolkit")
        .to_string();
    let action = val
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("event")
        .to_string();
    let status = val
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("ok")
        .to_string();
    let detail = val
        .get("detail")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let meta = val.get("meta");
    let cycle_id = meta
        .and_then(|m| m.get("cycleId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let repo_name = meta
        .and_then(|m| m.get("repo"))
        .and_then(Value::as_str)
        .map(str::to_string);

    Some(ToolkitActivityRecord {
        ts,
        module,
        action,
        status,
        title,
        detail,
        cycle_id,
        repo_name,
    })
}

/// Filter noisy micro-events so the Fixed Master Chat stays crisp and informative.
pub fn is_noteworthy_activity(rec: &ToolkitActivityRecord) -> bool {
    let action = rec.action.as_str();
    let module = rec.module.as_str();
    if module == "carbon-loop" {
        return true;
    }
    if rec.status != "ok" {
        return true;
    }
    matches!(
        action,
        "bridge_git_pipeline"
            | "bridge_drive_backup"
            | "build_and_test"
            | "perf_run"
            | "game_smoke"
            | "carbon_plan"
            | "executor_start"
            | "executor_finish"
            | "review_submit"
            | "plugin_install"
    )
}

fn extract_host_port_from_ls_addr(addr: &str) -> Option<(String, u16)> {
    let mut trimmed = addr.trim();
    if let Some(rest) = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
    {
        trimmed = rest;
    }
    let host_port = trimmed.split('/').next().unwrap_or(trimmed).trim();
    let (host_part, port_str) = host_port.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok().filter(|&p| p > 0)?;
    let host = host_part.trim();
    if host.is_empty() {
        return None;
    }
    Some((host.to_string(), port))
}

fn read_daemon_hub_pid(daemon_dir: &Path, port: u16) -> Option<u32> {
    let hub_path = daemon_dir.join(format!("hub_{port}.json"));
    let raw = fs::read_to_string(&hub_path).ok()?;
    let clean = raw.trim_start_matches('\u{feff}');
    let val = serde_json::from_str::<Value>(clean).ok()?;
    val.get("pid")
        .and_then(Value::as_u64)
        .and_then(|p| u32::try_from(p).ok())
        .filter(|&p| p > 0)
}

fn read_live_primary_daemon_hub(daemon_dir: &Path) -> Option<(bool, Option<String>)> {
    let entries = fs::read_dir(daemon_dir).ok()?;
    let mut files: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with("hub_") && name.ends_with(".json") {
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            files.push((mtime, path));
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));

    // Filter dead PIDs BEFORE capping at 24 live entries so stale hub_*.json files never hide a live hub.
    let mut live_checked = 0usize;
    for (_, path) in files {
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let clean = raw.trim_start_matches('\u{feff}');
        let Ok(val) = serde_json::from_str::<Value>(clean) else {
            continue;
        };
        let Some(pid) = val
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|p| u32::try_from(p).ok())
            .filter(|&p| p > 0)
        else {
            continue;
        };
        if !crate::services::is_pid_alive(pid) {
            continue;
        }
        live_checked += 1;
        if live_checked > 24 {
            break;
        }
        let Some(port) = val
            .get("httpPort")
            .and_then(Value::as_u64)
            .and_then(|p| u16::try_from(p).ok())
            .filter(|&p| p > 0)
        else {
            continue;
        };
        let has_csrf = val
            .get("csrfToken")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !has_csrf {
            continue;
        }
        return Some((true, Some(format!("127.0.0.1:{port}"))));
    }
    None
}

pub fn read_ls_bridge_info_with_daemon(
    toolkit_dir: &Path,
    daemon_dir: Option<&Path>,
) -> (bool, Option<String>) {
    let mut stale_addr: Option<String> = None;
    let path = toolkit_dir.join("carbon-loop").join("ls-bridge.json");
    if let Ok(raw) = fs::read_to_string(path) {
        let clean = raw.trim_start_matches('\u{feff}');
        if let Ok(val) = serde_json::from_str::<Value>(clean) {
            let addr = val
                .get("lsAddress")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(ref addr_str) = addr {
                // NOTE: `ls-bridge.json`'s `pid` is written by an ephemeral hook process (which exits immediately),
                // so NEVER treat that `pid` as LS liveness. Prefer `daemon/hub_<port>.json` PID when present,
                // then a quick loopback TCP probe, and only fall back to `updatedAt` in offline fixture mode (`daemon_dir.is_none()`).
                let alive = if let Some((host, port)) = extract_host_port_from_ls_addr(addr_str) {
                    if let Some(dpid) = daemon_dir.and_then(|dd| read_daemon_hub_pid(dd, port)) {
                        crate::services::is_pid_alive(dpid)
                    } else if crate::services::is_loopback_port_open_sync(
                        &host,
                        port,
                        std::time::Duration::from_millis(80),
                    ) {
                        true
                    } else if daemon_dir.is_none() {
                        val.get("updatedAt")
                            .and_then(Value::as_str)
                            .and_then(parse_iso_utc_to_unix_secs)
                            .map(|ts| {
                                let now = now_unix_ms() / 1000;
                                now.saturating_sub(ts) <= 3600
                            })
                            .unwrap_or(false)
                    } else {
                        false
                    }
                } else {
                    false
                };
                if alive {
                    return (true, addr);
                }
                stale_addr = addr;
            }
        }
    }

    if let Some(dd) = daemon_dir {
        if let Some(live_daemon) = read_live_primary_daemon_hub(dd) {
            return live_daemon;
        }
    }

    (false, stale_addr)
}

pub fn read_ls_bridge_info(toolkit_dir: &Path) -> (bool, Option<String>) {
    read_ls_bridge_info_with_daemon(toolkit_dir, primary_daemon_dir().as_deref())
}

pub fn read_fila_build_state(
    fila_dir: &Path,
) -> (usize, usize, bool, Vec<BuildQueueJob>, Option<f64>, Option<f64>, Option<f64>) {
    let mut cpu_pct = None;
    let mut gpu_pct = None;
    let mut ram_pct = None;

    if let Ok(raw) = fs::read_to_string(fila_dir.join("metrics-cache.json")) {
        let clean = raw.trim_start_matches('\u{feff}');
        if let Ok(val) = serde_json::from_str::<Value>(clean) {
            cpu_pct = val.get("cpuPct").and_then(Value::as_f64);
            gpu_pct = val.get("gpuPct").and_then(Value::as_f64);
            ram_pct = val.get("ramPct").and_then(Value::as_f64);
        }
    }

    let paused = fila_dir.join("pausa").exists() || fila_dir.join("pausado").exists();
    let mut running = 0usize;
    let mut pending = 0usize;
    let mut jobs = Vec::new();
    let fichas_dir = fila_dir.join("fichas");
    if let Ok(entries) = fs::read_dir(&fichas_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let raw = match fs::read_to_string(&path) {
                Ok(s) => s,
                Err(_) => continue,
            };
            let clean = raw.trim_start_matches('\u{feff}');
            let val: Value = match serde_json::from_str(clean) {
                Ok(v) => v,
                Err(_) => continue,
            };

            // Prune orphaned fichas whose owner/child PIDs are no longer alive (matching queue.mjs)
            let parse_pid = |v: Option<&Value>| -> Option<u32> {
                v.and_then(|x| {
                    x.as_u64()
                        .or_else(|| x.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
                })
                .and_then(|p| u32::try_from(p).ok())
                .filter(|&p| p > 0)
            };
            let owner_pid = parse_pid(val.get("pid").or_else(|| val.get("Pid")));
            let child_pid = parse_pid(val.get("childPid").or_else(|| val.get("ChildPid")));
            if owner_pid.is_some() || child_pid.is_some() {
                let alive = owner_pid.is_some_and(crate::services::is_pid_alive)
                    || child_pid.is_some_and(crate::services::is_pid_alive);
                if !alive {
                    continue;
                }
            }

            let file_stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            let id = val
                .get("id")
                .or_else(|| val.get("Id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(file_stem)
                .to_string();
            let name = val
                .get("nome")
                .or_else(|| val.get("Nome"))
                .or_else(|| val.get("name"))
                .or_else(|| val.get("Name"))
                .and_then(Value::as_str)
                .unwrap_or("Build")
                .to_string();
            let kind = val
                .get("tipo")
                .or_else(|| val.get("Tipo"))
                .or_else(|| val.get("kind"))
                .or_else(|| val.get("Kind"))
                .and_then(Value::as_str)
                .unwrap_or("Build")
                .to_string();
            let state = val
                .get("estado")
                .or_else(|| val.get("Estado"))
                .or_else(|| val.get("state"))
                .or_else(|| val.get("State"))
                .and_then(Value::as_str)
                .unwrap_or("esperando")
                .to_string();

            if state.eq_ignore_ascii_case("rodando")
                || state.eq_ignore_ascii_case("running")
                || state.eq_ignore_ascii_case("executando")
                || state.eq_ignore_ascii_case("active")
            {
                running += 1;
            } else {
                pending += 1;
            }
            jobs.push(BuildQueueJob {
                id,
                name,
                kind,
                state,
            });
        }
    }

    jobs.sort_by(|a, b| a.id.cmp(&b.id));
    (running, pending, paused, jobs, cpu_pct, gpu_pct, ram_pct)
}

/// Count pending cross-project messages in `agy-memory` (`%LOCALAPPDATA%\agy-toolkit\memory\procedural.json`
/// plus optional `procedural.wal.jsonl` replay), matching `modules/inbox-and-cache-guard/lib/inbox.mjs`.
pub fn count_pending_inbox_in_memory_dir(memory_dir: &Path) -> usize {
    let proc_path = memory_dir.join("procedural.json");
    let wal_path = memory_dir.join("procedural.wal.jsonl");

    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_legacy_ids: HashSet<String> = HashSet::new();
    // Each entry: (optional id, state string)
    let mut messages: Vec<(Option<String>, String)> = Vec::new();

    if let Ok(raw) = fs::read_to_string(&proc_path) {
        let clean = raw.trim_start_matches('\u{feff}');
        if let Ok(val) = serde_json::from_str::<Value>(clean) {
            if let Some(arr) = val.get("messages").and_then(Value::as_array) {
                for m in arr {
                    let id = m.get("id").and_then(Value::as_str).map(str::to_string);
                    let legacy_id = m
                        .get("legacyId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    let state = m
                        .get("state")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if let Some(ref s) = id {
                        seen_ids.insert(s.clone());
                    }
                    if let Some(ref s) = legacy_id {
                        seen_legacy_ids.insert(s.clone());
                    }
                    messages.push((id, state));
                }
            }
        }
    }

    if let Ok(wal_file) = File::open(&wal_path) {
        let mut reader = BufReader::new(wal_file);
        let mut raw_line = String::new();
        while reader.read_line(&mut raw_line).unwrap_or(0) > 0 {
            let line = raw_line.trim().trim_start_matches('\u{feff}');
            if !line.is_empty() && line.starts_with('{') {
                if let Ok(entry) = serde_json::from_str::<Value>(line) {
                    match entry.get("op").and_then(Value::as_str) {
                        Some("add_message") => {
                            if let Some(m) = entry.get("message").filter(|v| v.is_object()) {
                                let id = m.get("id").and_then(Value::as_str).map(str::to_string);
                                let legacy_id = m
                                    .get("legacyId")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string);
                                let dup = id.as_ref().is_some_and(|s| seen_ids.contains(s))
                                    || legacy_id
                                        .as_ref()
                                        .is_some_and(|s| seen_legacy_ids.contains(s));
                                if !dup {
                                    let state = m
                                        .get("state")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string();
                                    if let Some(ref s) = id {
                                        seen_ids.insert(s.clone());
                                    }
                                    if let Some(ref s) = legacy_id {
                                        seen_legacy_ids.insert(s.clone());
                                    }
                                    messages.push((id, state));
                                }
                            }
                        }
                        Some("mark_read") => {
                            if let Some(ids_arr) = entry.get("ids").and_then(Value::as_array) {
                                let id_set: HashSet<&str> =
                                    ids_arr.iter().filter_map(Value::as_str).collect();
                                if !id_set.is_empty() {
                                    for (msg_id, state) in &mut messages {
                                        if msg_id.as_deref().is_some_and(|id| id_set.contains(id)) {
                                            *state = "read".to_string();
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            raw_line.clear();
        }
    }

    messages
        .iter()
        .filter(|(_, state)| state.eq_ignore_ascii_case("pending"))
        .count()
}

pub fn count_toolkit_inbox(memory_dir: &Path) -> usize {
    count_pending_inbox_in_memory_dir(memory_dir)
}

pub fn collect_toolkit_telemetry_with_dirs(
    toolkit_dir: Option<&Path>,
    fila_dir: Option<&Path>,
    daemon_dir: Option<&Path>,
    memory_dir: Option<&Path>,
) -> ToolkitTelemetry {
    let (ls_connected, ls_address) = match toolkit_dir {
        Some(dir) => read_ls_bridge_info_with_daemon(dir, daemon_dir),
        None => match daemon_dir {
            Some(dd) => read_live_primary_daemon_hub(dd).unwrap_or((false, None)),
            None => (false, None),
        },
    };
    let inbox_count = memory_dir
        .map(count_pending_inbox_in_memory_dir)
        .unwrap_or(0);
    let (queue_running, queue_pending, queue_paused, active_jobs, cpu_pct, gpu_pct, ram_pct) =
        match fila_dir {
            Some(dir) => read_fila_build_state(dir),
            None => (0, 0, false, Vec::new(), None, None, None),
        };
    let monitor_html_path = resolve_toolkit_monitor_html().map(|p| p.to_string_lossy().to_string());

    ToolkitTelemetry {
        ls_connected,
        ls_address,
        queue_running,
        queue_pending,
        queue_paused,
        active_jobs,
        cpu_pct,
        gpu_pct,
        ram_pct,
        inbox_count,
        monitor_html_path,
    }
}

pub fn collect_toolkit_telemetry(
    toolkit_dir: Option<&Path>,
    fila_dir: Option<&Path>,
) -> ToolkitTelemetry {
    let default_tk = toolkit_data_dir();
    let is_default_toolkit_dir = match (toolkit_dir, default_tk.as_deref()) {
        (None, _) => true,
        (Some(d), Some(def)) => crate::services::paths_match_platform(d, def),
        (Some(_), None) => false,
    };
    let daemon_dir = if is_default_toolkit_dir {
        primary_daemon_dir()
    } else {
        None
    };
    let memory_dir = if is_default_toolkit_dir {
        agy_memory_dir()
    } else {
        toolkit_dir.map(|d| d.join("memory"))
    };
    collect_toolkit_telemetry_with_dirs(
        toolkit_dir,
        fila_dir,
        daemon_dir.as_deref(),
        memory_dir.as_deref(),
    )
}

/// Tracks `fila-build` job transitions across polls so we emit notices on new/completed jobs.
#[derive(Default)]
pub struct QueueDiffTracker {
    seen: HashMap<String, BuildQueueJob>,
    initialized: bool,
}

impl QueueDiffTracker {
    pub fn diff(&mut self, current_jobs: &[BuildQueueJob]) -> Vec<(String, String, String)> {
        let mut events = Vec::new();
        let current_ids: HashSet<&str> = current_jobs.iter().map(|j| j.id.as_str()).collect();

        if !self.initialized {
            self.initialized = true;
            for job in current_jobs {
                self.seen.insert(job.id.clone(), job.clone());
            }
            return events;
        }

        for job in current_jobs {
            if !self.seen.contains_key(&job.id) {
                events.push((
                    "info".to_string(),
                    format!("Fila Build · {}", job.name),
                    format!("{} iniciado ({})", job.kind, job.state),
                ));
                self.seen.insert(job.id.clone(), job.clone());
            }
        }

        let finished: Vec<BuildQueueJob> = self
            .seen
            .iter()
            .filter(|(id, _)| !current_ids.contains(id.as_str()))
            .map(|(_, j)| j.clone())
            .collect();

        for job in finished {
            self.seen.remove(&job.id);
            events.push((
                "success".to_string(),
                format!("Fila Build concluída · {}", job.name),
                format!("{} finalizado na fila local", job.kind),
            ));
        }

        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn iso_utc_roundtrip_and_known_epoch() {
        assert_eq!(unix_secs_to_iso_utc(0), "1970-01-01T00:00:00Z");
        let ts = "2026-12-25T21:33:26Z";
        let secs = parse_iso_utc_to_unix_secs(ts).expect("valid iso");
        assert_eq!(unix_secs_to_iso_utc(secs), ts);
        assert_eq!(
            parse_iso_utc_to_unix_secs("2026-12-25T21:33:26.940Z"),
            Some(secs)
        );
    }

    #[test]
    fn activity_tailer_reads_incremental_and_handles_truncation() {
        let tmp = std::env::temp_dir().join(format!("agy_tailer_test_{}", now_unix_ms()));
        let _ = fs::create_dir_all(&tmp);
        let path = tmp.join("activity.jsonl");

        {
            let mut f = File::create(&path).unwrap();
            writeln!(
                f,
                r#"{{"ts":"2026-12-25T21:00:00Z","module":"carbon-loop","action":"carbon_plan","status":"ok","title":"Plan 1","detail":"Detail 1","meta":{{"cycleId":"cyc_abc123_0001","repo":"RepoA"}}}}"#
            )
            .unwrap();
        }

        let mut tailer = ActivityTailer::new(path.clone());
        let first = tailer.poll_new();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].title, "Plan 1");
        assert_eq!(first[0].cycle_id.as_deref(), Some("cyc_abc123_0001"));
        assert!(is_noteworthy_activity(&first[0]));

        // No new lines
        assert!(tailer.poll_new().is_empty());

        // Append second line
        {
            let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(
                f,
                r#"{{"ts":"2026-12-25T21:01:00Z","module":"tools","action":"fast_search","status":"ok","title":"Search","detail":"3 hits"}}"#
            )
            .unwrap();
        }
        let second = tailer.poll_new();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].action, "fast_search");
        assert!(!is_noteworthy_activity(&second[0]));

        // Truncate/rotate file to shorter content
        {
            let mut f = File::create(&path).unwrap();
            writeln!(
                f,
                r#"{{"ts":"2026-12-25T21:02:00Z","module":"carbon-loop","action":"executor_start","status":"ok","title":"Rotated","detail":"Fresh"}}"#
            )
            .unwrap();
        }
        let third = tailer.poll_new();
        assert_eq!(third.len(), 1);
        assert_eq!(third[0].title, "Rotated");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn fila_build_and_ls_bridge_parsing() {
        let tmp = std::env::temp_dir().join(format!("agy_fila_test_{}", now_unix_ms()));
        let fichas = tmp.join("fichas");
        let carbon = tmp.join("carbon-loop");
        fs::create_dir_all(&fichas).unwrap();
        fs::create_dir_all(&carbon).unwrap();

        fs::write(
            tmp.join("metrics-cache.json"),
            r#"{"cpuPct":42.5,"gpuPct":12.0,"ramPct":61.2}"#,
        )
        .unwrap();
        fs::write(
            fichas.join("job1.json"),
            r#"{"id":"j1","nome":"Cargo test","tipo":"Teste","estado":"rodando"}"#,
        )
        .unwrap();
        fs::write(
            fichas.join("job2.json"),
            r#"{"id":"j2","nome":"Asset build","tipo":"Build","estado":"esperando"}"#,
        )
        .unwrap();
        fs::write(
            carbon.join("ls-bridge.json"),
            format!(
                r#"{{"lsAddress":"localhost:56488","updatedAt":"{}"}}"#,
                now_iso_utc()
            ),
        )
        .unwrap();

        let telemetry = collect_toolkit_telemetry(Some(&tmp), Some(&tmp));
        assert!(telemetry.ls_connected);
        assert_eq!(telemetry.ls_address.as_deref(), Some("localhost:56488"));
        assert_eq!(telemetry.queue_running, 1);
        assert_eq!(telemetry.queue_pending, 1);
        assert!(!telemetry.queue_paused);
        assert_eq!(telemetry.cpu_pct, Some(42.5));
        assert_eq!(telemetry.active_jobs.len(), 2);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn telemetry_prunes_dead_queue_pids_reads_pause_reads_memory_inbox_and_falls_back_to_daemon_hub() {
        let tmp = std::env::temp_dir().join(format!("agy_tele_sota_{}", now_unix_ms()));
        let fichas = tmp.join("fichas");
        let carbon = tmp.join("carbon-loop");
        let daemon = tmp.join("daemon");
        let memory = tmp.join("memory");
        fs::create_dir_all(&fichas).unwrap();
        fs::create_dir_all(&carbon).unwrap();
        fs::create_dir_all(&daemon).unwrap();
        fs::create_dir_all(&memory).unwrap();

        let live_pid = std::process::id();
        // 1) Dead PID ficha must be filtered out; live PID ficha kept; `pausa` flag detected
        fs::write(
            fichas.join("dead.json"),
            r#"{"id":"dead","nome":"Dead Build","tipo":"Build","estado":"rodando","pid":9999999}"#,
        )
        .unwrap();
        fs::write(
            fichas.join("live.json"),
            format!(
                r#"{{"id":"live","nome":"Live Build","tipo":"Build","estado":"rodando","pid":{live_pid}}}"#
            ),
        )
        .unwrap();
        fs::write(tmp.join("pausa"), "").unwrap();

        // 2) Stale dead-PID ls-bridge.json falls back to live daemon/hub_*.json
        fs::write(
            carbon.join("ls-bridge.json"),
            r#"{"lsAddress":"localhost:65102","csrfToken":"old","pid":9999999,"updatedAt":"2020-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        fs::write(
            daemon.join("hub_57935.json"),
            format!(
                r#"{{"pid":{live_pid},"httpPort":57935,"csrfToken":"tok-live"}}"#
            ),
        )
        .unwrap();

        // 3) agy-memory procedural.json + procedural.wal.jsonl replay (2 pending -> 1 read + 1 added = 2 pending)
        fs::write(
            memory.join("procedural.json"),
            "\u{feff}{\"version\":1,\"messages\":[{\"id\":\"m1\",\"state\":\"pending\"},{\"id\":\"m2\",\"state\":\"pending\"},{\"id\":\"m3\",\"state\":\"read\"}]}",
        )
        .unwrap();
        fs::write(
            memory.join("procedural.wal.jsonl"),
            concat!(
                "{\"op\":\"mark_read\",\"ids\":[\"m1\"]}\n",
                "{\"op\":\"add_message\",\"message\":{\"id\":\"m4\",\"state\":\"pending\"}}\n",
                "{\"op\":\"add_message\",\"message\":{\"id\":\"m2\",\"state\":\"pending\"}}\n",
            ),
        )
        .unwrap();

        let tele = collect_toolkit_telemetry_with_dirs(
            Some(&tmp),
            Some(&tmp),
            Some(&daemon),
            Some(&memory),
        );
        assert!(tele.ls_connected);
        assert_eq!(tele.ls_address.as_deref(), Some("127.0.0.1:57935"));
        assert_eq!(tele.queue_running, 1);
        assert_eq!(tele.queue_pending, 0);
        assert!(tele.queue_paused);
        assert_eq!(tele.active_jobs.len(), 1);
        assert_eq!(tele.active_jobs[0].id, "live");
        assert_eq!(tele.inbox_count, 2);

        // 4) Carbon Loop user-stopped.json sentinel contract
        assert!(should_auto_spawn_local_orchestrator(true, Some(&carbon)));
        assert!(!should_auto_spawn_local_orchestrator(false, Some(&carbon)));
        fs::write(
            carbon_user_stopped_sentinel_path(&carbon),
            r#"{"stoppedAt":"2026-12-26T13:45:00Z","by":"toolkit"}"#,
        )
        .unwrap();
        assert!(is_carbon_user_stopped_in(&carbon));
        assert!(!should_auto_spawn_local_orchestrator(true, Some(&carbon)));
        assert!(clear_carbon_user_stopped_in(&carbon));
        assert!(!is_carbon_user_stopped_in(&carbon));
        assert!(should_auto_spawn_local_orchestrator(true, Some(&carbon)));

        // 5) Ephemeral dead hook PID in ls-bridge.json MUST NOT mark a live LS as dead
        // 5a) Live daemon/hub_<port>.json overrides dead hook pid in ls-bridge.json
        fs::write(
            carbon.join("ls-bridge.json"),
            r#"{"lsAddress":"localhost:57935","csrfToken":"tok-live","pid":9999999,"updatedAt":"2020-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        let (ephem_conn, ephem_addr) = read_ls_bridge_info_with_daemon(&tmp, Some(&daemon));
        assert!(ephem_conn, "live daemon hub PID must keep ls-bridge.json connected despite dead hook PID");
        assert_eq!(ephem_addr.as_deref(), Some("localhost:57935"));

        // 5b) Live loopback TCP listener without hub_<port>.json keeps ls-bridge.json connected despite dead hook PID
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let tcp_port = listener.local_addr().unwrap().port();
        fs::write(
            carbon.join("ls-bridge.json"),
            format!(
                r#"{{"lsAddress":"127.0.0.1:{tcp_port}","csrfToken":"tok-tcp","pid":9999999,"updatedAt":"2020-01-01T00:00:00Z"}}"#
            ),
        )
        .unwrap();
        let (tcp_conn, tcp_addr) = read_ls_bridge_info_with_daemon(&tmp, Some(&daemon));
        assert!(tcp_conn, "live loopback TCP port must keep ls-bridge.json connected despite dead hook PID");
        assert_eq!(tcp_addr.as_deref(), Some(format!("127.0.0.1:{tcp_port}").as_str()));
        drop(listener);

        // 6) More than 24 dead daemon/hub_*.json files must NOT truncate away a live hub
        let crowded_daemon = tmp.join("daemon_crowded");
        fs::create_dir_all(&crowded_daemon).unwrap();
        fs::write(
            crowded_daemon.join("hub_44100.json"),
            format!(r#"{{"pid":{live_pid},"httpPort":44100,"csrfToken":"tok-crowded"}}"#),
        )
        .unwrap();
        for i in 0..30u16 {
            let p = 50000 + i;
            fs::write(
                crowded_daemon.join(format!("hub_{p}.json")),
                format!(r#"{{"pid":9999999,"httpPort":{p},"csrfToken":"tok-dead-{i}"}}"#),
            )
            .unwrap();
        }
        let (crowded_conn, crowded_addr) =
            read_live_primary_daemon_hub(&crowded_daemon).expect("must find live hub past 30 dead hubs");
        assert!(crowded_conn);
        assert_eq!(crowded_addr.as_deref(), Some("127.0.0.1:44100"));

        // 7) fila-build PascalCase keys + file-stem id fallback + FILA_BUILD_DIR override
        let pascal_fila = tmp.join("fila_pascal");
        let pascal_fichas = pascal_fila.join("fichas");
        fs::create_dir_all(&pascal_fichas).unwrap();
        fs::write(
            pascal_fichas.join("ficha_stem_42.json"),
            format!(
                r#"{{"Nome":"Rust Clippy","Tipo":"Lint","Estado":"executando","Pid":{live_pid}}}"#
            ),
        )
        .unwrap();
        fs::write(
            pascal_fichas.join("dead_pascal.json"),
            r#"{"Id":"dead-p","Nome":"Orphan","Tipo":"Build","Estado":"rodando","Pid":9999999}"#,
        )
        .unwrap();
        let (p_run, p_pend, p_paused, p_jobs, _, _, _) = read_fila_build_state(&pascal_fila);
        assert_eq!(p_run, 1);
        assert_eq!(p_pend, 0);
        assert!(!p_paused);
        assert_eq!(p_jobs.len(), 1);
        assert_eq!(p_jobs[0].id, "ficha_stem_42");
        assert_eq!(p_jobs[0].name, "Rust Clippy");
        assert_eq!(p_jobs[0].kind, "Lint");
        assert_eq!(
            fila_build_dir_with(Some(pascal_fila.clone()), Some(tmp.clone())),
            Some(pascal_fila)
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
