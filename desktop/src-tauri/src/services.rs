use crate::telemetry::{local_app_data_dir, user_home_dir};
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use url::Url;

const TOOLKIT_HOST_SERVER_SOURCE: &str = include_str!("../../shared/toolkit_host_server.mjs");

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(target_os = "windows")]
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

/// Configure a Tokio background process to stay hidden (no console flash) and low-priority on Windows.
pub fn configure_background_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

/// Configure a synchronous std::process::Command identically.
pub fn configure_std_background_command(cmd: &mut std::process::Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

pub fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for ch in chars.by_ref() {
                    if ('@'..='~').contains(&ch) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

fn trim_url_trailing_punct(raw: &str) -> &str {
    raw.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, ')' | ']' | '}' | ',' | ';' | '.' | '"' | '\'' | '>')
    })
}

/// Extract the Antigravity Hub bootstrap URL (preferring `#t=<token>`) from a line of `agy --hub` output.
pub fn extract_hub_bootstrap_url(line: &str) -> Option<String> {
    let clean = strip_ansi_codes(line);
    let mut best: Option<String> = None;

    for scheme in ["http://", "https://"] {
        let mut search_from = 0;
        while let Some(rel_idx) = clean[search_from..].find(scheme) {
            let start = search_from + rel_idx;
            let tail = &clean[start..];
            let end = tail
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>'))
                .unwrap_or(tail.len());
            let candidate = trim_url_trailing_punct(&tail[..end]);
            if let Ok(parsed) = Url::parse(candidate) {
                let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
                if matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "::1") {
                    if parsed
                        .fragment()
                        .map(|f| f.starts_with("t=") && f.len() > 2)
                        .unwrap_or(false)
                    {
                        return Some(candidate.to_string());
                    }
                    if best.is_none() {
                        best = Some(candidate.to_string());
                    }
                }
            }
            search_from = start + scheme.len();
        }
    }

    best
}

/// Extract the listening URL from `usage-monitor` `standalone.mjs` stdout.
pub fn extract_usage_panel_url(line: &str) -> Option<String> {
    let clean = strip_ansi_codes(line);
    let idx = clean.find("http://").or_else(|| clean.find("https://"))?;
    let tail = &clean[idx..];
    let end = tail
        .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>'))
        .unwrap_or(tail.len());
    let candidate = trim_url_trailing_punct(&tail[..end]);
    let parsed = Url::parse(candidate).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "::1") {
        Some(candidate.to_string())
    } else {
        None
    }
}

pub fn parse_host_port(raw_url: &str, default_port: u16) -> Option<(String, u16, bool)> {
    let parsed = Url::parse(raw_url).ok()?;
    let host = parsed.host_str()?.to_string();
    let port = parsed.port_or_known_default().unwrap_or(default_port);
    let is_loopback = matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "[::1]" | "::1"
    );
    Some((host, port, is_loopback))
}

pub async fn is_port_open(host: &str, port: u16) -> bool {
    let connect_host = if host.eq_ignore_ascii_case("localhost") {
        "127.0.0.1"
    } else {
        host
    };
    let addr = format!("{connect_host}:{port}");
    matches!(
        tokio::time::timeout(Duration::from_millis(250), TcpStream::connect(&addr)).await,
        Ok(Ok(_))
    )
}

/// Build a Tokio background `Command` for a CLI binary.
/// Uses `Command::new(bin)` directly (Rust 1.77+ safely escapes Windows `.cmd`/`.bat` arguments per CVE-2024-24576),
/// configures hidden low-priority execution on Windows, and enables `kill_on_drop(true)` so timed-out children never leak.
pub fn build_cli_command(bin: &Path) -> Command {
    let mut cmd = Command::new(bin);
    configure_background_command(&mut cmd);
    cmd.kill_on_drop(true);
    cmd
}

/// Check whether an OS process ID is currently alive without spawning a subprocess.
#[cfg(target_os = "windows")]
pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit_handle: i32, process_id: u32) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(handle: *mut std::ffi::c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(not(target_os = "windows"))]
pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    Path::new(&format!("/proc/{pid}")).exists()
}

/// Terminate an OS process tree by PID (used only for our managed children or verified stale `antigravity-cli` hub PIDs).
fn kill_pid_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        let mut tk = std::process::Command::new("taskkill");
        tk.arg("/PID")
            .arg(pid.to_string())
            .arg("/T")
            .arg("/F")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        configure_std_background_command(&mut tk);
        let _ = tk.status();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = std::process::Command::new("kill")
            .arg("-9")
            .arg(pid.to_string())
            .status();
    }
}

/// Terminate a managed child process and (on Windows) its full process tree so `.cmd` wrappers or MCP sidecars do not leak.
fn kill_process_tree(child: &mut Child) {
    #[cfg(target_os = "windows")]
    if let Some(pid) = child.id() {
        kill_pid_tree(pid);
    }
    let _ = child.start_kill();
}

/// Isolated data directory passed as `AGY_ORCHESTRATOR_DATA_DIR` to every spawned `agy --hub` process
/// so its SessionStart hook can NEVER overwrite the live primary `carbon-loop/ls-bridge.json`.
pub fn isolated_cli_bridge_dir() -> PathBuf {
    local_app_data_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("AGYDesktop")
        .join("isolated-cli-bridge")
}

fn configure_agy_hub_env(cmd: &mut Command) {
    let isolated = isolated_cli_bridge_dir();
    let _ = std::fs::create_dir_all(&isolated);
    cmd.env("AGY_TOOLKIT_DISABLE_LS_BRIDGE", "1")
        .env("AGY_ORCHESTRATOR_DATA_DIR", isolated);
}

fn locate_agy_cli_in(
    env_override: Option<&Path>,
    home: Option<&Path>,
    local_app_data: Option<&Path>,
    path_dirs: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(explicit) = env_override {
        if explicit.is_file() {
            return Some(explicit.to_path_buf());
        }
    }

    let mut deterministic: Vec<PathBuf> = Vec::new();
    if let Some(lad) = local_app_data {
        // Primary Windows installer location (`%LOCALAPPDATA%\agy\bin\agy.exe`)
        for name in ["agy.exe", "agy.cmd", "agy"] {
            deterministic.push(lad.join("agy").join("bin").join(name));
        }
        for name in ["agy.exe", "agy.cmd", "antigravity.exe", "antigravity.cmd"] {
            deterministic.push(lad.join("Programs").join("Antigravity").join("bin").join(name));
        }
        for name in ["agy.exe", "agy.cmd", "antigravity.cmd"] {
            deterministic.push(
                lad.join("Programs")
                    .join("Antigravity")
                    .join("resources")
                    .join("app")
                    .join("bin")
                    .join(name),
            );
        }
    }
    if let Some(h) = home {
        for name in ["agy.exe", "agy.cmd", "agy"] {
            deterministic.push(h.join(".gemini").join("bin").join(name));
        }
        for name in ["agy.exe", "agy.cmd", "agy"] {
            deterministic.push(h.join(".antigravity").join("bin").join(name));
        }
        for name in ["agy.exe", "agy"] {
            deterministic.push(h.join(".cargo").join("bin").join(name));
        }
    }

    if let Some(found) = deterministic.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }

    // Scan PATH preferring direct native executables over `.cmd` batch wrappers.
    let preferred_names: &[&str] = if cfg!(target_os = "windows") {
        &["agy.exe", "antigravity.exe"]
    } else {
        &["agy", "antigravity"]
    };
    for name in preferred_names {
        for dir in path_dirs {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let fallback_names: &[&str] = if cfg!(target_os = "windows") {
        &["agy.cmd", "antigravity.cmd", "agy", "antigravity"]
    } else {
        &[]
    };
    for name in fallback_names {
        for dir in path_dirs {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

/// Deterministically resolve the `agy` / `antigravity` CLI binary even when launched from Windows Explorer without `~/.gemini/bin` or `%LOCALAPPDATA%\agy\bin` in `PATH`.
pub fn locate_agy_cli() -> Option<PathBuf> {
    let env_override = std::env::var_os("AGY_BIN")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let home = user_home_dir();
    let lad = local_app_data_dir();
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    locate_agy_cli_in(env_override.as_deref(), home.as_deref(), lad.as_deref(), &path_dirs)
}

fn locate_node_cli_in(
    env_override: Option<&Path>,
    home: Option<&Path>,
    local_app_data: Option<&Path>,
    nvm_symlink: Option<&Path>,
    path_dirs: &[PathBuf],
) -> PathBuf {
    if let Some(explicit) = env_override {
        if explicit.is_file() {
            return explicit.to_path_buf();
        }
    }

    let bin_name = if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    };
    for dir in path_dirs {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return candidate;
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        candidates.push(PathBuf::from(r"C:\Program Files\nodejs\node.exe"));
        candidates.push(PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        candidates.push(PathBuf::from("/usr/local/bin/node"));
        candidates.push(PathBuf::from("/opt/homebrew/bin/node"));
        candidates.push(PathBuf::from("/usr/bin/node"));
    }
    if let Some(lad) = local_app_data {
        candidates.push(lad.join("Programs").join("nodejs").join(bin_name));
    }
    if let Some(nvm) = nvm_symlink {
        candidates.push(nvm.join(bin_name));
    }
    if let Some(h) = home {
        candidates.push(h.join(".volta").join("bin").join(bin_name));
    }
    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return found;
    }

    if let Some(lad) = local_app_data {
        let fnm_dir = lad.join("fnm_multishells");
        if let Ok(entries) = std::fs::read_dir(&fnm_dir) {
            for entry in entries.flatten() {
                let candidate = entry.path().join(bin_name);
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
    }

    PathBuf::from("node")
}

/// Deterministically resolve `node.exe` / `node` so Explorer-launched desktop sessions can always spawn sidecars.
pub fn locate_node_cli() -> PathBuf {
    let env_override = std::env::var_os("NODE_BIN")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let home = user_home_dir();
    let lad = local_app_data_dir();
    let nvm = std::env::var_os("NVM_SYMLINK")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    locate_node_cli_in(
        env_override.as_deref(),
        home.as_deref(),
        lad.as_deref(),
        nvm.as_deref(),
        &path_dirs,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HubLaunchTarget {
    pub url: String,
    pub csrf_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HubDiscoveryInfo {
    port: u16,
    pid: Option<u32>,
    csrf_token: Option<String>,
    bootstrap_url: Option<String>,
    mtime: SystemTime,
}

fn parse_hub_discovery_json(
    raw: &str,
    fallback_port: Option<u16>,
    mtime: SystemTime,
) -> Option<HubDiscoveryInfo> {
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    let port = val
        .get("httpPort")
        .and_then(|v| v.as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p > 0)
        .or(fallback_port)?;
    let pid = val
        .get("pid")
        .and_then(|v| v.as_u64())
        .and_then(|p| u32::try_from(p).ok())
        .filter(|&p| p > 0);
    let csrf_token = val
        .get("csrfToken")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let bootstrap_url = val
        .get("url")
        .or_else(|| val.get("bootstrapUrl"))
        .and_then(|v| v.as_str())
        .and_then(extract_hub_bootstrap_url)
        .or_else(|| {
            val.get("bootstrapToken")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|tok| format!("http://127.0.0.1:{port}/#t={tok}"))
        });
    Some(HubDiscoveryInfo {
        port,
        pid,
        csrf_token,
        bootstrap_url,
        mtime,
    })
}

fn primary_hub_daemon_dir(home: &Path) -> PathBuf {
    home.join(".gemini").join("antigravity").join("daemon")
}

fn cli_hub_daemon_dir(home: &Path) -> PathBuf {
    home.join(".gemini").join("antigravity-cli").join("daemon")
}

fn primary_ls_bridge_path(home: &Path) -> PathBuf {
    home.join(".gemini")
        .join("antigravity")
        .join("plugin_data")
        .join("agy-toolkit")
        .join("carbon-loop")
        .join("ls-bridge.json")
}

fn read_hub_discovery_in_dir(dir: &Path, port: u16) -> Option<HubDiscoveryInfo> {
    let path = dir.join(format!("hub_{port}.json"));
    let raw = std::fs::read_to_string(&path).ok()?;
    let mtime = std::fs::metadata(&path)
        .and_then(|m| m.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH);
    parse_hub_discovery_json(&raw, Some(port), mtime)
}

fn read_primary_hub_discovery_for_port(port: u16) -> Option<HubDiscoveryInfo> {
    let home = user_home_dir()?;
    read_hub_discovery_in_dir(&primary_hub_daemon_dir(&home), port)
}

fn read_cli_hub_discovery_for_port(port: u16) -> Option<HubDiscoveryInfo> {
    let home = user_home_dir()?;
    read_hub_discovery_in_dir(&cli_hub_daemon_dir(&home), port)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PrimaryHubCandidate {
    port: u16,
    pid: Option<u32>,
    csrf_token: Option<String>,
    bootstrap_url: Option<String>,
    mtime: SystemTime,
}

fn discover_primary_candidates_in(home: &Path) -> Vec<PrimaryHubCandidate> {
    let mut files: Vec<(SystemTime, PathBuf)> = Vec::new();
    let daemon_dir = primary_hub_daemon_dir(home);
    if let Ok(entries) = std::fs::read_dir(&daemon_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with("hub_") && name.ends_with(".json") {
                let mtime = entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(SystemTime::UNIX_EPOCH);
                files.push((mtime, path));
            }
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));

    let mut seen_ports: HashSet<u16> = HashSet::new();
    let mut out: Vec<PrimaryHubCandidate> = Vec::new();
    for (mtime, path) in files {
        if out.len() >= 24 {
            break;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Some(info) = parse_hub_discovery_json(&raw, None, mtime) else {
            continue;
        };
        if let Some(pid) = info.pid {
            if !is_pid_alive(pid) {
                continue;
            }
        }
        if seen_ports.insert(info.port) {
            out.push(PrimaryHubCandidate {
                port: info.port,
                pid: info.pid,
                csrf_token: info.csrf_token,
                bootstrap_url: info.bootstrap_url,
                mtime: info.mtime,
            });
        }
    }

    // Also include live ls-bridge.json (`lsAddress` + `csrfToken`) if pointing at a primary port
    let bridge_path = primary_ls_bridge_path(home);
    if let Ok(raw) = std::fs::read_to_string(&bridge_path) {
        let trimmed = raw.trim_start_matches('\u{feff}');
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            let ls_addr = val
                .get("lsAddress")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or_default();
            let csrf = val
                .get("csrfToken")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let pid = val
                .get("pid")
                .and_then(|v| v.as_u64())
                .and_then(|p| u32::try_from(p).ok())
                .filter(|&p| p > 0);
            let parsed_port = if ls_addr.starts_with("http://") || ls_addr.starts_with("https://") {
                parse_host_port(ls_addr, 0).map(|(_, p, _)| p)
            } else if !ls_addr.is_empty() {
                parse_host_port(&format!("http://{ls_addr}"), 0).map(|(_, p, _)| p)
            } else {
                None
            };
            if let Some(port) = parsed_port.filter(|&p| p > 0) {
                if let Some(existing) = out.iter_mut().find(|c| c.port == port) {
                    if existing.csrf_token.is_none() {
                        existing.csrf_token = csrf;
                    }
                } else {
                    let mtime = std::fs::metadata(&bridge_path)
                        .and_then(|m| m.modified())
                        .unwrap_or(SystemTime::UNIX_EPOCH);
                    out.push(PrimaryHubCandidate {
                        port,
                        pid,
                        csrf_token: csrf,
                        bootstrap_url: None,
                        mtime,
                    });
                }
            }
        }
    }

    out
}

fn is_fresh_hub_discovery(
    info: &HubDiscoveryInfo,
    spawn_time: SystemTime,
    spawned_pid: Option<u32>,
) -> bool {
    if let (Some(expected), Some(actual)) = (spawned_pid, info.pid) {
        if expected == actual {
            return true;
        }
    }
    info.mtime >= spawn_time
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HubHtmlProbe {
    NotReachable,
    NotHtml(u16),
    CliHubHtml,
    PrimaryHubHtml,
}

fn classify_hub_html(body: &str) -> HubHtmlProbe {
    let lower = body.to_ascii_lowercase();
    if !lower.contains("<!doctype html") && !lower.contains("<html") {
        return HubHtmlProbe::NotHtml(200);
    }
    if body.contains("\"productName\":\"antigravity-cli\"")
        || body.contains("\"productName\": \"antigravity-cli\"")
    {
        HubHtmlProbe::CliHubHtml
    } else {
        HubHtmlProbe::PrimaryHubHtml
    }
}

async fn probe_hub_html(client: &reqwest::Client, port: u16) -> HubHtmlProbe {
    let url = format!("http://127.0.0.1:{port}/");
    let Ok(resp) = client
        .get(&url)
        .timeout(Duration::from_millis(600))
        .send()
        .await
    else {
        return HubHtmlProbe::NotReachable;
    };
    let status = resp.status().as_u16();
    if status != 200 {
        return HubHtmlProbe::NotHtml(status);
    }
    let Ok(body) = resp.text().await else {
        return HubHtmlProbe::NotHtml(status);
    };
    classify_hub_html(&body)
}

async fn probe_ls_rpc(client: &reqwest::Client, port: u16, csrf_token: Option<&str>) -> bool {
    let url = format!(
        "http://127.0.0.1:{port}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories"
    );
    let mut req = client
        .post(&url)
        .header("Content-Type", "application/json")
        .header("Connect-Protocol-Version", "1")
        .body("{}")
        .timeout(Duration::from_millis(700));
    if let Some(tok) = csrf_token.filter(|s| !s.trim().is_empty()) {
        req = req
            .header("x-codeium-csrf-token", tok)
            .header("x-antigravity-csrf-token", tok);
    }
    if let Ok(resp) = req.send().await {
        if resp.status().is_success() {
            return true;
        }
    }
    if let Ok(resp) = client
        .get(format!("http://127.0.0.1:{port}/healthz"))
        .timeout(Duration::from_millis(500))
        .send()
        .await
    {
        if resp.status().is_success() {
            return true;
        }
    }
    is_port_open("127.0.0.1", port).await
}

/// Rewrite static Hub HTML served through the Tier-2 loopback proxy so `window.__APP_CONFIG__`
/// carries `"productName":"antigravity"` and the live primary `csrfToken`.
pub fn rewrite_hub_html_config(html: &str, csrf_token: Option<&str>) -> String {
    let mut out = html
        .replace(
            "\"productName\":\"antigravity-cli\"",
            "\"productName\":\"antigravity\"",
        )
        .replace(
            "\"productName\": \"antigravity-cli\"",
            "\"productName\":\"antigravity\"",
        );

    if let Some(tok) = csrf_token.map(str::trim).filter(|s| !s.is_empty()) {
        let tok_json = serde_json::to_string(tok).unwrap_or_else(|_| "\"\"".into());
        if let Some(key_pos) = out.find("\"csrfToken\"") {
            if let Some(colon_rel) = out[key_pos + "\"csrfToken\"".len()..].find(':') {
                let after_colon = key_pos + "\"csrfToken\"".len() + colon_rel + 1;
                let ws_len = out[after_colon..]
                    .bytes()
                    .take_while(|b| b.is_ascii_whitespace())
                    .count();
                let val_start = after_colon + ws_len;
                if out[val_start..].starts_with('"') {
                    let bytes = out.as_bytes();
                    let mut i = val_start + 1;
                    let mut escaped = false;
                    while i < bytes.len() {
                        if escaped {
                            escaped = false;
                        } else if bytes[i] == b'\\' {
                            escaped = true;
                        } else if bytes[i] == b'"' {
                            let val_end = i + 1;
                            out.replace_range(val_start..val_end, &tok_json);
                            break;
                        }
                        i += 1;
                    }
                }
            }
        } else if let Some(cfg_pos) = out.find("window.__APP_CONFIG__") {
            if let Some(brace_rel) = out[cfg_pos..].find('{') {
                let insert_at = cfg_pos + brace_rel + 1;
                out.insert_str(insert_at, &format!("\"csrfToken\":{tok_json},"));
            }
        }
    }

    out
}

fn is_websocket_upgrade(headers: &[(String, String)]) -> bool {
    headers.iter().any(|(k, v)| {
        k.eq_ignore_ascii_case("upgrade") && v.to_ascii_lowercase().contains("websocket")
    })
}

fn is_hub_rpc_or_ws_request(method: &str, path: &str, headers: &[(String, String)]) -> bool {
    if is_websocket_upgrade(headers) {
        return true;
    }
    if matches!(
        method.to_ascii_uppercase().as_str(),
        "POST" | "PUT" | "DELETE" | "PATCH"
    ) {
        return true;
    }
    const RPC_PREFIXES: &[&str] = &[
        "/exa.",
        "/product.",
        "/connect.",
        "/auth",
        "/healthz",
        "/mcp",
        "/api",
        "/v1",
    ];
    RPC_PREFIXES.iter().any(|p| path.starts_with(p))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

async fn handle_hub_proxy_connection(
    mut client: TcpStream,
    ls_port: u16,
    ui_port: u16,
    csrf_token: Option<String>,
    http_client: reqwest::Client,
) {
    const MAX_HEAD: usize = 64 * 1024;
    let mut buf: Vec<u8> = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];

    let head_end = loop {
        if let Some(end) = find_header_end(&buf) {
            break end;
        }
        if buf.len() >= MAX_HEAD {
            return;
        }
        let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(5), client.read(&mut tmp)).await
        else {
            return;
        };
        if n == 0 {
            return;
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    let head_str = String::from_utf8_lossy(&buf[..head_end - 4]);
    let mut lines = head_str.split("\r\n");
    let Some(req_line) = lines.next() else {
        return;
    };
    let mut parts = req_line.split_whitespace();
    let (Some(method), Some(path), Some(version)) = (parts.next(), parts.next(), parts.next())
    else {
        return;
    };
    if !path.starts_with('/') {
        let _ = client
            .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return;
    }

    let mut headers: Vec<(String, String)> = Vec::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }

    if is_hub_rpc_or_ws_request(method, path, &headers) {
        let is_ws = is_websocket_upgrade(&headers);
        let ls_addr = format!("127.0.0.1:{ls_port}");
        let Ok(mut upstream) = TcpStream::connect(&ls_addr).await else {
            let _ = client
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            return;
        };

        let mut rebuilt = format!("{method} {path} {version}\r\n");
        let mut has_host = false;
        let mut has_codeium_csrf = false;
        let mut has_agy_csrf = false;
        for (k, v) in &headers {
            if !is_ws
                && (k.eq_ignore_ascii_case("connection") || k.eq_ignore_ascii_case("keep-alive"))
            {
                continue;
            }
            if k.eq_ignore_ascii_case("host") {
                has_host = true;
                rebuilt.push_str(&format!("Host: {ls_addr}\r\n"));
            } else if k.eq_ignore_ascii_case("origin") {
                let lower = v.to_ascii_lowercase();
                if lower.starts_with("http://127.0.0.1:")
                    || lower.starts_with("http://localhost:")
                    || lower == "http://127.0.0.1"
                    || lower == "http://localhost"
                {
                    rebuilt.push_str(&format!("Origin: http://{ls_addr}\r\n"));
                } else {
                    rebuilt.push_str(&format!("{k}: {v}\r\n"));
                }
            } else {
                if k.eq_ignore_ascii_case("x-codeium-csrf-token") && !v.is_empty() {
                    has_codeium_csrf = true;
                }
                if k.eq_ignore_ascii_case("x-antigravity-csrf-token") && !v.is_empty() {
                    has_agy_csrf = true;
                }
                rebuilt.push_str(&format!("{k}: {v}\r\n"));
            }
        }
        if !has_host {
            rebuilt.push_str(&format!("Host: {ls_addr}\r\n"));
        }
        if let Some(ref tok) = csrf_token {
            if !tok.is_empty() {
                if !has_codeium_csrf {
                    rebuilt.push_str(&format!("x-codeium-csrf-token: {tok}\r\n"));
                }
                if !has_agy_csrf {
                    rebuilt.push_str(&format!("x-antigravity-csrf-token: {tok}\r\n"));
                }
            }
        }
        if !is_ws {
            rebuilt.push_str("Connection: close\r\n");
        }
        rebuilt.push_str("\r\n");

        if upstream.write_all(rebuilt.as_bytes()).await.is_err() {
            return;
        }
        if head_end < buf.len() && upstream.write_all(&buf[head_end..]).await.is_err() {
            return;
        }
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    } else {
        // Static UI asset branch (GET / HEAD) forwarded to isolated static UI server
        let req_method = if method.eq_ignore_ascii_case("HEAD") {
            reqwest::Method::HEAD
        } else {
            reqwest::Method::GET
        };
        let target_url = format!("http://127.0.0.1:{ui_port}{path}");
        let mut req_builder = http_client
            .request(req_method.clone(), &target_url)
            .timeout(Duration::from_secs(10));
        for (k, v) in &headers {
            if k.eq_ignore_ascii_case("accept") || k.eq_ignore_ascii_case("range") {
                req_builder = req_builder.header(k.as_str(), v.as_str());
            }
        }

        let Ok(resp) = req_builder.send().await else {
            let _ = client
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            return;
        };

        let status = resp.status();
        let status_code = status.as_u16();
        let reason = status.canonical_reason().unwrap_or("OK");
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let is_html = content_type.to_ascii_lowercase().contains("text/html");

        let mut resp_headers: Vec<(String, String)> = Vec::new();
        for (name, value) in resp.headers() {
            let lower = name.as_str().to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "content-length" | "transfer-encoding" | "content-encoding" | "connection"
            ) {
                continue;
            }
            if let Ok(vs) = value.to_str() {
                resp_headers.push((name.as_str().to_string(), vs.to_string()));
            }
        }

        let body_bytes = if req_method == reqwest::Method::HEAD {
            Vec::new()
        } else {
            let raw = resp.bytes().await.unwrap_or_default().to_vec();
            if is_html {
                let text = String::from_utf8_lossy(&raw);
                rewrite_hub_html_config(&text, csrf_token.as_deref()).into_bytes()
            } else {
                raw
            }
        };

        let mut out_head = format!("HTTP/1.1 {status_code} {reason}\r\n");
        for (k, v) in resp_headers {
            out_head.push_str(&format!("{k}: {v}\r\n"));
        }
        out_head.push_str(&format!("Content-Length: {}\r\n", body_bytes.len()));
        out_head.push_str("Connection: close\r\n\r\n");

        if client.write_all(out_head.as_bytes()).await.is_ok() && !body_bytes.is_empty() {
            let _ = client.write_all(&body_bytes).await;
        }
        let _ = client.shutdown().await;
    }
}

async fn spawn_hub_loopback_proxy(
    preferred_port: u16,
    ls_port: u16,
    ui_port: u16,
    csrf_token: Option<String>,
) -> Result<(u16, tokio::task::JoinHandle<()>), String> {
    let listener = match TcpListener::bind(("127.0.0.1", preferred_port)).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| format!("Failed binding Hub loopback proxy: {e}"))?,
    };
    let actual_port = listener
        .local_addr()
        .map_err(|e| format!("Failed reading Hub proxy address: {e}"))?
        .port();
    let http_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let csrf = csrf_token.clone();
            let client = http_client.clone();
            tokio::spawn(async move {
                handle_hub_proxy_connection(stream, ls_port, ui_port, csrf, client).await;
            });
        }
    });

    Ok((actual_port, handle))
}

async fn allocate_free_loopback_port(preferred: Option<u16>) -> Result<u16, String> {
    if let Some(p) = preferred {
        if let Ok(l) = TcpListener::bind(("127.0.0.1", p)).await {
            return Ok(l.local_addr().map(|a| a.port()).unwrap_or(p));
        }
    }
    let l = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("Failed allocating loopback port: {e}"))?;
    Ok(l.local_addr()
        .map_err(|e| format!("Failed reading allocated port: {e}"))?
        .port())
}

/// Extract the listening URL from `toolkit_host_server.mjs` stdout.
pub fn extract_toolkit_host_url(line: &str) -> Option<String> {
    let clean = strip_ansi_codes(line);
    if !clean.contains("[toolkit-host]") {
        return None;
    }
    extract_usage_panel_url(&clean)
}

/// Atomically materialize embedded `toolkit_host_server.mjs` into `%LOCALAPPDATA%\AGYDesktop\runtime\`.
pub fn materialize_toolkit_host_script() -> Result<PathBuf, String> {
    let runtime_dir = local_app_data_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("AGYDesktop")
        .join("runtime");
    std::fs::create_dir_all(&runtime_dir)
        .map_err(|e| format!("Failed creating runtime dir {}: {e}", runtime_dir.display()))?;
    let target = runtime_dir.join("toolkit_host_server.mjs");
    if let Ok(existing) = std::fs::read_to_string(&target) {
        if existing == TOOLKIT_HOST_SERVER_SOURCE {
            return Ok(target);
        }
    }
    let tmp = runtime_dir.join(format!("toolkit_host_server.{}.tmp", std::process::id()));
    std::fs::write(&tmp, TOOLKIT_HOST_SERVER_SOURCE)
        .map_err(|e| format!("Failed writing temp toolkit host script: {e}"))?;
    if let Err(_rename_err) = std::fs::rename(&tmp, &target) {
        // Fallback overwrite on Windows if destination exists
        std::fs::write(&target, TOOLKIT_HOST_SERVER_SOURCE)
            .map_err(|e| format!("Failed updating {}: {e}", target.display()))?;
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(target)
}

async fn is_toolkit_host_healthy(client: &reqwest::Client, base_url: &str) -> bool {
    let trimmed = base_url.trim_end_matches('/');
    let Ok(resp) = client
        .get(format!("{trimmed}/healthz"))
        .timeout(Duration::from_millis(600))
        .send()
        .await
    else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(val) = resp.json::<serde_json::Value>().await else {
        return false;
    };
    val.get("ok").and_then(|v| v.as_bool()) == Some(true)
        && val.get("service").and_then(|v| v.as_str()) == Some("agy-toolkit-host")
}

/// Locate the repository root containing `src/cli.mjs` relative to the desktop binary or dev cwd.
pub fn locate_orchestrator_cli() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("AGY_ORCHESTRATOR_CLI") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().take(6) {
            candidates.push(ancestor.join("src").join("cli.mjs"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(5) {
            candidates.push(ancestor.join("src").join("cli.mjs"));
        }
    }
    candidates.push(PathBuf::from(r"c:\src\Agy-gemini-orchestrator\src\cli.mjs"));

    candidates.into_iter().find(|p| p.is_file())
}

#[derive(Default)]
struct ManagedProcesses {
    orchestrator: Option<Child>,
    antigravity_hub: Option<Child>,
    antigravity_hub_url: Option<String>,
    antigravity_hub_csrf: Option<String>,
    hub_static_ui_child: Option<Child>,
    hub_static_ui_port: Option<u16>,
    hub_proxy_task: Option<tokio::task::JoinHandle<()>>,
    hub_proxy_port: Option<u16>,
    hub_proxy_upstream_port: Option<u16>,
    toolkit_host: Option<Child>,
    toolkit_host_url: Option<String>,
    usage_panel: Option<Child>,
    usage_panel_url: Option<String>,
}

#[derive(Clone, Default)]
pub struct ServiceManager {
    inner: Arc<Mutex<ManagedProcesses>>,
    hub_launch_lock: Arc<Mutex<()>>,
    toolkit_launch_lock: Arc<Mutex<()>>,
    usage_launch_lock: Arc<Mutex<()>>,
}

impl ServiceManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Ensure the local `Agy-gemini-orchestrator` (`node src/cli.mjs serve`) is listening when in Local Mode.
    pub async fn ensure_local_orchestrator(&self, base_url: &str) -> Result<bool, String> {
        let Some((host, port, is_loopback)) = parse_host_port(base_url, 4877) else {
            return Err(format!("Invalid orchestrator URL: {base_url}"));
        };
        if !is_loopback {
            return Ok(false);
        }
        if is_port_open(&host, port).await {
            return Ok(false);
        }

        let cli_path = locate_orchestrator_cli()
            .ok_or_else(|| "Could not locate src/cli.mjs to auto-start local orchestrator".to_string())?;
        let work_dir = cli_path
            .parent()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));

        {
            let mut guard = self.inner.lock().await;
            let already_alive = match guard.orchestrator.as_mut() {
                Some(child) => matches!(child.try_wait(), Ok(None)),
                None => false,
            };
            if !already_alive {
                let node_bin = locate_node_cli();
                let mut cmd = build_cli_command(&node_bin);
                cmd.arg(&cli_path)
                    .arg("serve")
                    .arg("--host")
                    .arg("127.0.0.1")
                    .arg("--port")
                    .arg(port.to_string())
                    .current_dir(&work_dir)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .kill_on_drop(true);
                let child = cmd
                    .spawn()
                    .map_err(|e| format!("Failed to spawn local orchestrator ({}): {e}", node_bin.display()))?;
                guard.orchestrator = Some(child);
            }
        }

        for _ in 0..24 {
            if is_port_open(&host, port).await {
                return Ok(true);
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Err(format!(
            "Local orchestrator did not bind {host}:{port} within 6s"
        ))
    }

    /// Ensure an isolated static-UI `agy --hub` process (WITHOUT `--app_data_dir=antigravity`) is running for Tier-2 proxying.
    async fn ensure_isolated_static_ui_hub(&self, http: &reqwest::Client) -> Result<u16, String> {
        let existing_port = {
            let mut guard = self.inner.lock().await;
            let alive = match guard.hub_static_ui_child.as_mut() {
                Some(child) => matches!(child.try_wait(), Ok(None)),
                None => false,
            };
            if alive {
                guard.hub_static_ui_port
            } else {
                None
            }
        };
        if let Some(port) = existing_port {
            if matches!(
                probe_hub_html(http, port).await,
                HubHtmlProbe::CliHubHtml | HubHtmlProbe::PrimaryHubHtml
            ) {
                return Ok(port);
            }
        }

        let agy_bin = locate_agy_cli().ok_or_else(|| {
            "CLI 'agy' não encontrado (%LOCALAPPDATA%\\agy\\bin, ~/.gemini/bin ou PATH)."
                .to_string()
        })?;
        let ui_port = allocate_free_loopback_port(Some(4419)).await?;
        let mut cmd = build_cli_command(&agy_bin);
        configure_agy_hub_env(&mut cmd);
        cmd.arg("--hub")
            .arg("--hub-port")
            .arg(ui_port.to_string())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());

        let child = cmd.spawn().map_err(|e| {
            format!(
                "Falha ao iniciar UI estática `{} --hub --hub-port {ui_port}`: {e}",
                agy_bin.display()
            )
        })?;

        {
            let mut guard = self.inner.lock().await;
            if let Some(mut old) = guard.hub_static_ui_child.take() {
                kill_process_tree(&mut old);
            }
            guard.hub_static_ui_child = Some(child);
            guard.hub_static_ui_port = Some(ui_port);
        }

        let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
        while tokio::time::Instant::now() < deadline {
            if matches!(
                probe_hub_html(http, ui_port).await,
                HubHtmlProbe::CliHubHtml | HubHtmlProbe::PrimaryHubHtml
            ) {
                return Ok(ui_port);
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        Err(format!(
            "Servidor estático de UI Antigravity não respondeu na porta {ui_port}"
        ))
    }

    /// 3-Tier Primary Antigravity Hub resolution:
    /// - Tier 1: Direct Primary Hub UI (live `~/.gemini/antigravity` daemon serving non-CLI HTML).
    /// - Tier 2: In-process Tokio HTTP + WebSocket loopback proxy to live primary `language_server` + isolated static UI.
    /// - Tier 3: Standalone `agy --hub --app_data_dir=antigravity` when Desktop IDE is closed.
    /// Always sets `AGY_TOOLKIT_DISABLE_LS_BRIDGE=1` and isolated `AGY_ORCHESTRATOR_DATA_DIR` on spawned `agy --hub`.
    pub async fn ensure_antigravity_hub(&self, configured_url: &str) -> Result<HubLaunchTarget, String> {
        let _single_flight = self.hub_launch_lock.lock().await;

        let Some((host, configured_port, is_loopback)) = parse_host_port(configured_url, 4400)
        else {
            return Err(format!("Invalid Antigravity Hub URL: {configured_url}"));
        };

        if !is_loopback {
            return Ok(HubLaunchTarget {
                url: configured_url.to_string(),
                csrf_token: None,
            });
        }

        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(500))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        // Validate cached Hub target first: must still be alive AND NOT serving `"productName":"antigravity-cli"`.
        let cached = {
            let guard = self.inner.lock().await;
            (
                guard.antigravity_hub_url.clone(),
                guard.antigravity_hub_csrf.clone(),
                guard.hub_proxy_port,
                guard.hub_proxy_upstream_port,
                guard.hub_static_ui_port,
            )
        };
        if let Some(cached_url) = cached.0 {
            if let Some((_, cached_port, true)) = parse_host_port(&cached_url, configured_port) {
                let upstream_ok = match (cached.2, cached.3, cached.4) {
                    (Some(pp), Some(up), Some(uip)) if pp == cached_port => {
                        is_port_open("127.0.0.1", up).await && is_port_open("127.0.0.1", uip).await
                    }
                    _ => true,
                };
                if upstream_ok
                    && probe_hub_html(&http, cached_port).await == HubHtmlProbe::PrimaryHubHtml
                {
                    let fresh_csrf = read_primary_hub_discovery_for_port(cached_port)
                        .and_then(|d| d.csrf_token)
                        .or(cached.1);
                    let mut guard = self.inner.lock().await;
                    guard.antigravity_hub_csrf = fresh_csrf.clone();
                    return Ok(HubLaunchTarget {
                        url: cached_url,
                        csrf_token: fresh_csrf,
                    });
                }
            }
            // Invalidate stale cache before re-resolving
            let mut guard = self.inner.lock().await;
            guard.antigravity_hub_url = None;
            guard.antigravity_hub_csrf = None;
        }

        // Discover primary `~/.gemini/antigravity` candidates (daemon/hub_*.json + ls-bridge.json)
        let primary_candidates = user_home_dir()
            .map(|h| discover_primary_candidates_in(&h))
            .unwrap_or_default();

        // Tier 1: Direct Primary Hub UI (serving non-CLI HTML directly from the live primary daemon)
        for cand in &primary_candidates {
            if !is_port_open("127.0.0.1", cand.port).await {
                continue;
            }
            if probe_hub_html(&http, cand.port).await == HubHtmlProbe::PrimaryHubHtml {
                let url = cand
                    .bootstrap_url
                    .clone()
                    .unwrap_or_else(|| format!("http://127.0.0.1:{}", cand.port));
                let mut guard = self.inner.lock().await;
                guard.antigravity_hub_url = Some(url.clone());
                guard.antigravity_hub_csrf = cand.csrf_token.clone();
                return Ok(HubLaunchTarget {
                    url,
                    csrf_token: cand.csrf_token.clone(),
                });
            }
        }

        // Tier 2: Live Primary `language_server` (RPC reachable, no Hub HTML) -> Tokio HTTP+WS Loopback Proxy + isolated static UI
        for cand in &primary_candidates {
            if !is_port_open("127.0.0.1", cand.port).await {
                continue;
            }
            if !probe_ls_rpc(&http, cand.port, cand.csrf_token.as_deref()).await {
                continue;
            }

            let ui_port = self.ensure_isolated_static_ui_hub(&http).await?;
            // Prefer configured_port if free; if occupied by stale antigravity-cli or another service, pick a free loopback port.
            let desired_proxy_port = if is_port_open("127.0.0.1", configured_port).await {
                0
            } else {
                configured_port
            };
            {
                let mut guard = self.inner.lock().await;
                if let Some(old_task) = guard.hub_proxy_task.take() {
                    old_task.abort();
                }
            }
            let (proxy_port, proxy_handle) = spawn_hub_loopback_proxy(
                desired_proxy_port,
                cand.port,
                ui_port,
                cand.csrf_token.clone(),
            )
            .await?;
            let url = format!("http://127.0.0.1:{proxy_port}");
            {
                let mut guard = self.inner.lock().await;
                guard.hub_proxy_task = Some(proxy_handle);
                guard.hub_proxy_port = Some(proxy_port);
                guard.hub_proxy_upstream_port = Some(cand.port);
                guard.antigravity_hub_url = Some(url.clone());
                guard.antigravity_hub_csrf = cand.csrf_token.clone();
            }
            return Ok(HubLaunchTarget {
                url,
                csrf_token: cand.csrf_token.clone(),
            });
        }

        // Tier 3: Standalone Primary Store Hub (`agy --hub --hub-port <port> --app_data_dir=antigravity`)
        let mut target_port = configured_port;
        if is_port_open(&host, configured_port).await {
            match probe_hub_html(&http, configured_port).await {
                HubHtmlProbe::PrimaryHubHtml => {
                    let discovery = read_primary_hub_discovery_for_port(configured_port);
                    let url = discovery
                        .as_ref()
                        .and_then(|d| d.bootstrap_url.clone())
                        .unwrap_or_else(|| format!("http://127.0.0.1:{configured_port}"));
                    let csrf = discovery.and_then(|d| d.csrf_token);
                    let mut guard = self.inner.lock().await;
                    guard.antigravity_hub_url = Some(url.clone());
                    guard.antigravity_hub_csrf = csrf.clone();
                    return Ok(HubLaunchTarget {
                        url,
                        csrf_token: csrf,
                    });
                }
                HubHtmlProbe::CliHubHtml => {
                    // Reclaim port from stale `antigravity-cli` hub if its PID is listed in `~/.gemini/antigravity-cli/daemon/hub_<port>.json`
                    if let Some(cli_info) = read_cli_hub_discovery_for_port(configured_port) {
                        if let Some(cli_pid) = cli_info.pid {
                            kill_pid_tree(cli_pid);
                            for _ in 0..10 {
                                if !is_port_open(&host, configured_port).await {
                                    break;
                                }
                                tokio::time::sleep(Duration::from_millis(120)).await;
                            }
                        }
                    }
                    if is_port_open(&host, configured_port).await {
                        target_port = allocate_free_loopback_port(None).await?;
                    }
                }
                _ => {
                    target_port = allocate_free_loopback_port(None).await?;
                }
            }
        }

        let Some(agy_bin) = locate_agy_cli() else {
            return Err(
                "CLI 'agy' não encontrado (%LOCALAPPDATA%\\agy\\bin, ~/.gemini/bin ou PATH)."
                    .to_string(),
            );
        };

        let spawn_time = SystemTime::now();
        let mut cmd = build_cli_command(&agy_bin);
        configure_agy_hub_env(&mut cmd);
        cmd.arg("--hub")
            .arg("--hub-port")
            .arg(target_port.to_string())
            .arg("--app_data_dir=antigravity")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "Falha ao iniciar `{} --hub --hub-port {target_port} --app_data_dir=antigravity`: {e}",
                agy_bin.display()
            )
        })?;
        let spawned_pid = child.id();

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(32);
        let stderr_tail: Arc<Mutex<VecDeque<String>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(12)));

        if let Some(out) = stdout {
            let tx_out = tx.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(out).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(url) = extract_hub_bootstrap_url(&line) {
                        let _ = tx_out.try_send(url);
                    }
                }
            });
        }
        let mut stderr_task = stderr.map(|err| {
            let tx_err = tx.clone();
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(url) = extract_hub_bootstrap_url(&line) {
                        let _ = tx_err.try_send(url);
                    }
                    let cleaned = strip_ansi_codes(&line).trim().to_string();
                    if !cleaned.is_empty() {
                        let mut buf = tail.lock().await;
                        if buf.len() >= 12 {
                            buf.pop_front();
                        }
                        buf.push_back(cleaned.chars().take(240).collect());
                    }
                }
            })
        });
        drop(tx);

        {
            let mut guard = self.inner.lock().await;
            if let Some(mut old) = guard.antigravity_hub.take() {
                kill_process_tree(&mut old);
            }
            guard.antigravity_hub = Some(child);
        }

        let mut captured_url: Option<String> = None;
        let mut captured_csrf: Option<String> = None;
        let mut port_open_since: Option<tokio::time::Instant> = None;
        let mut rx_closed = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(12);

        while tokio::time::Instant::now() < deadline {
            if rx_closed {
                tokio::time::sleep(Duration::from_millis(150)).await;
            } else {
                match tokio::time::timeout(Duration::from_millis(250), rx.recv()).await {
                    Ok(Some(found)) => {
                        let is_token_url = found.contains("#t=");
                        if is_token_url || captured_url.is_none() {
                            captured_url = Some(found);
                        }
                    }
                    Ok(None) => {
                        rx_closed = true;
                        tokio::time::sleep(Duration::from_millis(150)).await;
                    }
                    Err(_) => {}
                }
            }

            if is_port_open(&host, target_port).await {
                let opened_at = *port_open_since.get_or_insert_with(tokio::time::Instant::now);
                if let Some(info) = read_primary_hub_discovery_for_port(target_port) {
                    if is_fresh_hub_discovery(&info, spawn_time, spawned_pid) {
                        if let Some(tok) = info.csrf_token {
                            captured_csrf = Some(tok);
                        }
                        if !captured_url.as_deref().map(|u| u.contains("#t=")).unwrap_or(false) {
                            if let Some(burl) = info.bootstrap_url {
                                captured_url = Some(burl);
                            }
                        }
                    }
                }

                let has_token_url = captured_url.as_deref().map(|u| u.contains("#t=")).unwrap_or(false);
                if has_token_url
                    || (captured_csrf.is_some() && opened_at.elapsed() >= Duration::from_millis(400))
                    || opened_at.elapsed() >= Duration::from_secs(2)
                {
                    break;
                }
            } else {
                let early_exit = {
                    let mut guard = self.inner.lock().await;
                    match guard.antigravity_hub.as_mut() {
                        Some(child) => match child.try_wait() {
                            Ok(Some(status)) => {
                                guard.antigravity_hub = None;
                                Some(status)
                            }
                            _ => None,
                        },
                        None => None,
                    }
                };
                if let Some(status) = early_exit {
                    if !is_port_open(&host, target_port).await {
                        if let Some(handle) = stderr_task.take() {
                            let _ = tokio::time::timeout(Duration::from_millis(200), handle).await;
                        }
                        let tail = stderr_tail.lock().await;
                        let detail = if tail.is_empty() {
                            String::new()
                        } else {
                            format!(": {}", tail.iter().cloned().collect::<Vec<_>>().join(" | "))
                        };
                        return Err(format!(
                            "`agy --hub --hub-port {target_port} --app_data_dir=antigravity` encerrou antes de abrir a porta ({status}){detail}"
                        ));
                    }
                }
            }
        }

        if !is_port_open(&host, target_port).await {
            {
                let mut guard = self.inner.lock().await;
                if let Some(mut hung) = guard.antigravity_hub.take() {
                    kill_process_tree(&mut hung);
                }
                guard.antigravity_hub_url = None;
                guard.antigravity_hub_csrf = None;
            }
            if let Some(handle) = stderr_task.take() {
                let _ = tokio::time::timeout(Duration::from_millis(200), handle).await;
            }
            let tail = stderr_tail.lock().await;
            let detail = if tail.is_empty() {
                String::new()
            } else {
                format!(" ({})", tail.iter().cloned().collect::<Vec<_>>().join(" | "))
            };
            return Err(format!(
                "Antigravity Hub não respondeu em {host}:{target_port} após 12s{detail}"
            ));
        }

        if let Some(info) = read_primary_hub_discovery_for_port(target_port) {
            if is_fresh_hub_discovery(&info, spawn_time, spawned_pid) {
                if let Some(tok) = info.csrf_token {
                    captured_csrf = Some(tok);
                }
                if !captured_url.as_deref().map(|u| u.contains("#t=")).unwrap_or(false) {
                    if let Some(burl) = info.bootstrap_url {
                        captured_url = Some(burl);
                    }
                }
            }
        }

        let final_url = captured_url.unwrap_or_else(|| format!("http://127.0.0.1:{target_port}"));
        {
            let mut guard = self.inner.lock().await;
            guard.antigravity_hub_url = Some(final_url.clone());
            guard.antigravity_hub_csrf = captured_csrf.clone();
        }
        Ok(HubLaunchTarget {
            url: final_url,
            csrf_token: captured_csrf,
        })
    }

    /// Ensure the first-party native live AGY Toolkit loopback HTTP host is listening (`127.0.0.1`).
    pub async fn ensure_toolkit_dashboard_server(&self, preferred_port: u16) -> Result<String, String> {
        let _single_flight = self.toolkit_launch_lock.lock().await;
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(500))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let cached_url = self.inner.lock().await.toolkit_host_url.clone();
        if let Some(url) = cached_url {
            if is_toolkit_host_healthy(&http, &url).await {
                return Ok(url);
            }
        }

        let preferred_url = format!("http://127.0.0.1:{preferred_port}/");
        if is_toolkit_host_healthy(&http, &preferred_url).await {
            self.inner.lock().await.toolkit_host_url = Some(preferred_url.clone());
            return Ok(preferred_url);
        }

        let script_path = materialize_toolkit_host_script()?;
        let node_bin = locate_node_cli();
        let mut cmd = build_cli_command(&node_bin);
        cmd.arg(&script_path)
            .arg("--port")
            .arg(preferred_port.to_string())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "Falha ao iniciar AGY Toolkit Host ({}): {e}",
                node_bin.display()
            )
        })?;

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(16);
        let stderr_tail: Arc<Mutex<VecDeque<String>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(8)));

        if let Some(out) = stdout {
            let tx_out = tx.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(out).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(url) = extract_toolkit_host_url(&line) {
                        let _ = tx_out.try_send(url);
                    }
                }
            });
        }
        if let Some(err) = stderr {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let cleaned = strip_ansi_codes(&line).trim().to_string();
                    if !cleaned.is_empty() {
                        let mut buf = tail.lock().await;
                        if buf.len() >= 8 {
                            buf.pop_front();
                        }
                        buf.push_back(cleaned.chars().take(240).collect());
                    }
                }
            });
        }
        drop(tx);

        {
            let mut guard = self.inner.lock().await;
            if let Some(mut old) = guard.toolkit_host.take() {
                kill_process_tree(&mut old);
            }
            guard.toolkit_host = Some(child);
        }

        let mut resolved_url: Option<String> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(250), rx.recv()).await {
                Ok(Some(found)) => {
                    resolved_url = Some(if found.ends_with('/') {
                        found
                    } else {
                        format!("{found}/")
                    });
                    break;
                }
                Ok(None) => break,
                Err(_) => {
                    if is_toolkit_host_healthy(&http, &preferred_url).await {
                        resolved_url = Some(preferred_url.clone());
                        break;
                    }
                }
            }
        }

        let Some(url) = resolved_url else {
            let tail = stderr_tail.lock().await;
            let detail = if tail.is_empty() {
                String::new()
            } else {
                format!(": {}", tail.iter().cloned().collect::<Vec<_>>().join(" | "))
            };
            return Err(format!(
                "AGY Toolkit Host não iniciou em 10s{detail}"
            ));
        };

        if !is_toolkit_host_healthy(&http, &url).await {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        self.inner.lock().await.toolkit_host_url = Some(url.clone());
        Ok(url)
    }

    /// Ensure the `antigravity-usage-monitor` 4-tab standalone web panel is listening locally.
    pub async fn ensure_usage_monitor_panel(
        &self,
        plugin_dir: &Path,
        port: u16,
    ) -> Result<String, String> {
        let _single_flight = self.usage_launch_lock.lock().await;
        {
            let guard = self.inner.lock().await;
            if let Some(cached) = &guard.usage_panel_url {
                if is_port_open("127.0.0.1", port).await {
                    return Ok(cached.clone());
                }
            }
        }
        if is_port_open("127.0.0.1", port).await {
            let url = format!("http://127.0.0.1:{port}");
            self.inner.lock().await.usage_panel_url = Some(url.clone());
            return Ok(url);
        }

        let standalone = plugin_dir
            .join("sidecars")
            .join("panel")
            .join("standalone.mjs");
        if !standalone.is_file() {
            return Err(format!(
                "Usage Monitor standalone entry not found at {}",
                standalone.display()
            ));
        }

        let node_bin = locate_node_cli();
        let mut cmd = build_cli_command(&node_bin);
        cmd.arg(&standalone)
            .arg("--port")
            .arg(port.to_string())
            .current_dir(plugin_dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start Usage Monitor web panel ({}): {e}", node_bin.display()))?;

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(16);

        if let Some(out) = stdout {
            let tx_out = tx.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(out).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(url) = extract_usage_panel_url(&line) {
                        let _ = tx_out.try_send(url);
                    }
                }
            });
        }
        if let Some(err) = stderr {
            tokio::spawn(async move {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(_)) = lines.next_line().await {}
            });
        }
        drop(tx);

        {
            let mut guard = self.inner.lock().await;
            if let Some(mut old) = guard.usage_panel.take() {
                let _ = old.start_kill();
            }
            guard.usage_panel = Some(child);
        }

        let mut url = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(250), rx.recv()).await {
                Ok(Some(found)) => {
                    url = Some(found);
                    break;
                }
                Ok(None) => break,
                Err(_) => {
                    if is_port_open("127.0.0.1", port).await {
                        url = Some(format!("http://127.0.0.1:{port}"));
                        break;
                    }
                }
            }
        }

        let resolved = url.ok_or_else(|| {
            format!("Usage Monitor standalone web server did not bind port {port}")
        })?;
        self.inner.lock().await.usage_panel_url = Some(resolved.clone());
        Ok(resolved)
    }

    pub async fn shutdown_all(&self) {
        let mut guard = self.inner.lock().await;
        if let Some(task) = guard.hub_proxy_task.take() {
            task.abort();
        }
        guard.hub_proxy_port = None;
        guard.hub_proxy_upstream_port = None;
        guard.hub_static_ui_port = None;
        let children = [
            guard.antigravity_hub.take(),
            guard.hub_static_ui_child.take(),
            guard.toolkit_host.take(),
            guard.usage_panel.take(),
            guard.orchestrator.take(),
        ];
        drop(guard);
        for mut child in children.into_iter().flatten() {
            kill_process_tree(&mut child);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_hub_bootstrap_token_url_even_with_ansi() {
        let line = "\x1b[32mAntigravity Hub ready at http://localhost:4400/#t=abc_123-XYZ.token\x1b[0m";
        assert_eq!(
            extract_hub_bootstrap_url(line).as_deref(),
            Some("http://localhost:4400/#t=abc_123-XYZ.token")
        );

        let line2 = "Listening: (http://127.0.0.1:4400/#t=deadbeef99).";
        assert_eq!(
            extract_hub_bootstrap_url(line2).as_deref(),
            Some("http://127.0.0.1:4400/#t=deadbeef99")
        );

        // IPv6 loopback `[::1]` is accepted
        assert_eq!(
            extract_hub_bootstrap_url("Hub ready at http://[::1]:4400/#t=ipv6tok").as_deref(),
            Some("http://[::1]:4400/#t=ipv6tok")
        );

        // Non-loopback external URL must be ignored for local hub bootstrap
        assert_eq!(extract_hub_bootstrap_url("docs at https://example.com/#t=123"), None);
    }

    #[test]
    fn extracts_usage_monitor_panel_url() {
        let line = "[usage-monitor] Standalone Web UI listening at http://127.0.0.1:8787";
        assert_eq!(
            extract_usage_panel_url(line).as_deref(),
            Some("http://127.0.0.1:8787")
        );
    }

    #[test]
    fn parses_host_and_port_loopback_flag() {
        assert_eq!(
            parse_host_port("http://127.0.0.1:4877", 4877),
            Some(("127.0.0.1".into(), 4877, true))
        );
        assert_eq!(
            parse_host_port("https://my-pc.ts.net:8443", 4877),
            Some(("my-pc.ts.net".into(), 8443, false))
        );
    }

    #[test]
    fn locates_agy_cli_deterministically_and_prefers_exe_over_cmd() {
        let tmp = std::env::temp_dir().join(format!(
            "agy-locate-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let home = tmp.join("home");
        let lad = tmp.join("local");
        let path_a = tmp.join("path_a");
        let path_b = tmp.join("path_b");
        std::fs::create_dir_all(lad.join("agy").join("bin")).unwrap();
        std::fs::create_dir_all(&path_a).unwrap();
        std::fs::create_dir_all(&path_b).unwrap();

        // PATH fallback prefers `.exe` over `.cmd` even when `.cmd` appears earlier in PATH
        let cmd_in_path = path_a.join("agy.cmd");
        let exe_in_path = path_b.join("agy.exe");
        std::fs::write(&cmd_in_path, "@echo off").unwrap();
        std::fs::write(&exe_in_path, "MZ").unwrap();

        let from_path = locate_agy_cli_in(None, Some(&home), Some(&lad), &[path_a.clone(), path_b.clone()]);
        if cfg!(target_os = "windows") {
            assert_eq!(from_path.as_deref(), Some(exe_in_path.as_path()));
        }

        // Deterministic `%LOCALAPPDATA%\agy\bin\agy.exe` wins even with empty PATH
        let lad_exe = lad.join("agy").join("bin").join("agy.exe");
        std::fs::write(&lad_exe, "MZ").unwrap();
        let from_lad = locate_agy_cli_in(None, Some(&home), Some(&lad), &[]);
        assert_eq!(from_lad.as_deref(), Some(lad_exe.as_path()));

        // Explicit `AGY_BIN` override wins above all
        let custom = tmp.join("custom-agy.exe");
        std::fs::write(&custom, "MZ").unwrap();
        let from_env = locate_agy_cli_in(Some(&custom), Some(&home), Some(&lad), &[]);
        assert_eq!(from_env.as_deref(), Some(custom.as_path()));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_hub_discovery_json_with_csrf_token() {
        let now = SystemTime::now();
        let raw = r#"{
            "pid": 16852,
            "httpsPort": 0,
            "httpPort": 4400,
            "lsVersion": "2.43.0",
            "csrfToken": "b87646e9-8599-48b7-bfa5-d92f71b6a20e",
            "subclientType": "hub"
        }"#;
        let info = parse_hub_discovery_json(raw, None, now).expect("should parse hub discovery json");
        assert_eq!(info.port, 4400);
        assert_eq!(info.pid, Some(16852));
        assert_eq!(
            info.csrf_token.as_deref(),
            Some("b87646e9-8599-48b7-bfa5-d92f71b6a20e")
        );
        assert_eq!(info.bootstrap_url, None);
        assert!(is_fresh_hub_discovery(&info, now, Some(16852)));
        assert!(!is_fresh_hub_discovery(
            &info,
            now + Duration::from_secs(5),
            Some(99999)
        ));

        let with_boot = r#"{"httpPort":4401,"bootstrapToken":"tok_xyz","csrfToken":"csrf_1"}"#;
        let info2 = parse_hub_discovery_json(with_boot, None, now).unwrap();
        assert_eq!(info2.port, 4401);
        assert_eq!(
            info2.bootstrap_url.as_deref(),
            Some("http://127.0.0.1:4401/#t=tok_xyz")
        );
    }

    #[test]
    fn rewrites_hub_html_config_product_name_and_csrf_token() {
        let cli_html = r#"<!doctype html><html lang="en"><head><script>window.__APP_CONFIG__ = {"productName":"antigravity-cli","csrfToken":"","appVersion":"2.43.1"};</script></head><body></body></html>"#;
        assert_eq!(classify_hub_html(cli_html), HubHtmlProbe::CliHubHtml);

        let rewritten = rewrite_hub_html_config(cli_html, Some("live-csrf-999"));
        assert_eq!(classify_hub_html(&rewritten), HubHtmlProbe::PrimaryHubHtml);
        assert!(rewritten.contains("\"productName\":\"antigravity\""));
        assert!(!rewritten.contains("antigravity-cli"));
        assert!(rewritten.contains("\"csrfToken\":\"live-csrf-999\""));

        let missing_csrf = r#"<script>window.__APP_CONFIG__ = {"productName":"antigravity-cli"};</script>"#;
        let rewritten2 = rewrite_hub_html_config(missing_csrf, Some("tok_abc"));
        assert!(rewritten2.contains("\"csrfToken\":\"tok_abc\""));
    }

    #[tokio::test]
    async fn tier2_loopback_proxy_rewrites_static_html_and_forwards_rpc_with_csrf() {
        // Mock static UI server returning CLI HTML
        let ui_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let ui_port = ui_listener.local_addr().unwrap().port();
        let ui_task = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut s, _)) = ui_listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf).await;
                let body = r#"<!doctype html><html><head><script>window.__APP_CONFIG__ = {"productName":"antigravity-cli","csrfToken":""};</script></head><body>UI</body></html>"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });

        // Mock primary language_server verifying x-codeium-csrf-token injection on Connect-RPC POST
        let ls_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let ls_port = ls_listener.local_addr().unwrap().port();
        let ls_task = tokio::spawn(async move {
            let Ok((mut s, _)) = ls_listener.accept().await else {
                return;
            };
            let mut buf = [0u8; 4096];
            let n = s.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
            let has_csrf = req_text
                .to_ascii_lowercase()
                .contains("x-codeium-csrf-token: secret-primary-csrf");
            let body = if has_csrf {
                r#"{"trajectorySummaries":{"conv-1":{"summary":"Real Session"}}}"#
            } else {
                r#"{"error":"missing csrf"}"#
            };
            let status = if has_csrf { "200 OK" } else { "401 Unauthorized" };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = s.write_all(resp.as_bytes()).await;
        });

        let (proxy_port, proxy_handle) = spawn_hub_loopback_proxy(
            0,
            ls_port,
            ui_port,
            Some("secret-primary-csrf".to_string()),
        )
        .await
        .unwrap();

        let client = reqwest::Client::new();
        let html_resp = client
            .get(format!("http://127.0.0.1:{proxy_port}/"))
            .send()
            .await
            .unwrap();
        assert_eq!(html_resp.status().as_u16(), 200);
        let html_body = html_resp.text().await.unwrap();
        assert!(html_body.contains("\"productName\":\"antigravity\""));
        assert!(!html_body.contains("antigravity-cli"));
        assert!(html_body.contains("\"csrfToken\":\"secret-primary-csrf\""));

        let rpc_resp = client
            .post(format!(
                "http://127.0.0.1:{proxy_port}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories"
            ))
            .header("Content-Type", "application/json")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(rpc_resp.status().as_u16(), 200);
        let rpc_val: serde_json::Value = rpc_resp.json().await.unwrap();
        assert!(rpc_val
            .get("trajectorySummaries")
            .and_then(|v| v.get("conv-1"))
            .is_some());

        proxy_handle.abort();
        ui_task.abort();
        ls_task.abort();
    }

    #[tokio::test]
    async fn live_primary_antigravity_hub_and_toolkit_host_verification() {
        let mgr = ServiceManager::new();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();

        // 1) Verify live AGY Toolkit Host serves real snapshot with zero ShadowHeartsRecomp demo data
        let tk_url = mgr
            .ensure_toolkit_dashboard_server(0)
            .await
            .expect("live toolkit host should start cleanly");
        assert!(tk_url.starts_with("http://127.0.0.1:"));

        let wrapper_html = client.get(&tk_url).send().await.unwrap().text().await.unwrap();
        assert!(wrapper_html.contains("src=\"/monitor.html\""));
        let csrf_marker = "var CSRF = \"";
        let start = wrapper_html
            .find(csrf_marker)
            .expect("wrapper HTML must embed per-boot CSRF")
            + csrf_marker.len();
        let end = wrapper_html[start..].find('"').unwrap() + start;
        let csrf = &wrapper_html[start..end];
        assert_eq!(csrf.len(), 32);

        let origin = tk_url.trim_end_matches('/');
        // Missing CSRF must be rejected with 403
        let bad_resp = client
            .post(format!("{origin}/api/rpc"))
            .header("Origin", origin)
            .json(&serde_json::json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "monitor_snapshot", "arguments": {} }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_resp.status().as_u16(), 403);

        // Valid CSRF + Origin returns live snapshot without ShadowHeartsRecomp demo data
        let rpc_resp = client
            .post(format!("{origin}/api/rpc"))
            .header("Origin", origin)
            .header("X-Agy-Toolkit-Csrf", csrf)
            .json(&serde_json::json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "monitor_snapshot", "arguments": { "moduleFilter": "all", "limit": 20 } }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(rpc_resp.status().as_u16(), 200);
        let rpc_text = rpc_resp.text().await.unwrap();
        assert!(
            !rpc_text.contains("ShadowHeartsRecomp"),
            "Toolkit host must NEVER return demo snapshot data"
        );
        let rpc_json: serde_json::Value = serde_json::from_str(&rpc_text).unwrap();
        assert!(
            rpc_json
                .pointer("/result/structuredContent")
                .and_then(|v| v.as_object())
                .is_some(),
            "Toolkit RPC must return structuredContent snapshot"
        );

        // 2) If a live primary Antigravity daemon is running on this host, verify real sessions (> 0 trajectories)
        let primary_cands = user_home_dir()
            .map(|h| discover_primary_candidates_in(&h))
            .unwrap_or_default();
        if !primary_cands.is_empty() {
            let hub = mgr
                .ensure_antigravity_hub("http://127.0.0.1:4400")
                .await
                .expect("should resolve live primary Antigravity Hub");
            let hub_html = client
                .get(&hub.url)
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap();
            assert_eq!(classify_hub_html(&hub_html), HubHtmlProbe::PrimaryHubHtml);

            let mut rpc_req = client
                .post(format!(
                    "{}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories",
                    hub.url.trim_end_matches('/')
                ))
                .header("Content-Type", "application/json")
                .header("Connect-Protocol-Version", "1")
                .body("{}");
            if let Some(tok) = hub.csrf_token.as_deref() {
                rpc_req = rpc_req
                    .header("x-codeium-csrf-token", tok)
                    .header("x-antigravity-csrf-token", tok);
            }
            let traj_resp = rpc_req.send().await.unwrap();
            assert_eq!(traj_resp.status().as_u16(), 200);
            let traj_val: serde_json::Value = traj_resp.json().await.unwrap();
            let count = traj_val
                .get("trajectorySummaries")
                .and_then(|v| v.as_object())
                .map(|m| m.len())
                .unwrap_or(0);
            println!(
                "[live-qa] GetAllCascadeTrajectories returned {count} real user trajectories (hub={})",
                hub.url
            );
            assert!(
                count > 0,
                "Live primary Antigravity Hub must expose > 0 real user trajectories (got {count})"
            );
        }

        mgr.shutdown_all().await;
    }
}
