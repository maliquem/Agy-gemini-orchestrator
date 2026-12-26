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

pub fn fila_build_dir() -> Option<PathBuf> {
    local_app_data_dir().map(|d| d.join("fila-build"))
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

pub fn read_ls_bridge_info(toolkit_dir: &Path) -> (bool, Option<String>) {
    let path = toolkit_dir.join("carbon-loop").join("ls-bridge.json");
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return (false, None),
    };
    let val: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return (false, None),
    };
    let addr = val
        .get("lsAddress")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let fresh = val
        .get("updatedAt")
        .and_then(Value::as_str)
        .and_then(parse_iso_utc_to_unix_secs)
        .map(|ts| {
            let now = now_unix_ms() / 1000;
            now.saturating_sub(ts) <= 3600
        })
        .unwrap_or(true);
    (addr.is_some() && fresh, addr)
}

pub fn read_fila_build_state(
    fila_dir: &Path,
) -> (usize, usize, Vec<BuildQueueJob>, Option<f64>, Option<f64>, Option<f64>) {
    let mut cpu_pct = None;
    let mut gpu_pct = None;
    let mut ram_pct = None;

    if let Ok(raw) = fs::read_to_string(fila_dir.join("metrics-cache.json")) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            cpu_pct = val.get("cpuPct").and_then(Value::as_f64);
            gpu_pct = val.get("gpuPct").and_then(Value::as_f64);
            ram_pct = val.get("ramPct").and_then(Value::as_f64);
        }
    }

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
            let val: Value = match serde_json::from_str(&raw) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let id = val
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let name = val
                .get("nome")
                .or_else(|| val.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("Build")
                .to_string();
            let kind = val
                .get("tipo")
                .or_else(|| val.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("Build")
                .to_string();
            let state = val
                .get("estado")
                .or_else(|| val.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("esperando")
                .to_string();

            if state.eq_ignore_ascii_case("rodando") || state.eq_ignore_ascii_case("running") {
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
    (running, pending, jobs, cpu_pct, gpu_pct, ram_pct)
}

pub fn count_toolkit_inbox(toolkit_dir: &Path) -> usize {
    let inbox_dir = toolkit_dir.join("inbox");
    let Ok(entries) = fs::read_dir(inbox_dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| e.path().is_file())
        .count()
}

pub fn collect_toolkit_telemetry(
    toolkit_dir: Option<&Path>,
    fila_dir: Option<&Path>,
) -> ToolkitTelemetry {
    let (ls_connected, ls_address, inbox_count) = match toolkit_dir {
        Some(dir) => {
            let (conn, addr) = read_ls_bridge_info(dir);
            let inbox = count_toolkit_inbox(dir);
            (conn, addr, inbox)
        }
        None => (false, None, 0),
    };
    let (queue_running, queue_pending, active_jobs, cpu_pct, gpu_pct, ram_pct) = match fila_dir {
        Some(dir) => read_fila_build_state(dir),
        None => (0, 0, Vec::new(), None, None, None),
    };
    let monitor_html_path = resolve_toolkit_monitor_html().map(|p| p.to_string_lossy().to_string());

    ToolkitTelemetry {
        ls_connected,
        ls_address,
        queue_running,
        queue_pending,
        active_jobs,
        cpu_pct,
        gpu_pct,
        ram_pct,
        inbox_count,
        monitor_html_path,
    }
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
        assert_eq!(telemetry.cpu_pct, Some(42.5));
        assert_eq!(telemetry.active_jobs.len(), 2);

        let _ = fs::remove_dir_all(&tmp);
    }
}
