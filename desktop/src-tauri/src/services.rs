use crate::telemetry::{local_app_data_dir, user_home_dir};
use std::collections::{HashSet, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, Mutex, RwLock};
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
    const ERROR_ACCESS_DENIED: u32 = 5;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit_handle: i32, process_id: u32) -> *mut std::ffi::c_void;
        fn GetLastError() -> u32;
        fn GetExitCodeProcess(handle: *mut std::ffi::c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

/// Quick synchronous loopback TCP reachability probe (used only from sync/blocking contexts
/// when daemon PID metadata is absent, so ephemeral hook PIDs in `ls-bridge.json` never cause false dead checks).
pub(crate) fn is_loopback_port_open_sync(host: &str, port: u16, timeout: Duration) -> bool {
    if port == 0 {
        return false;
    }
    let lower = host.trim().to_ascii_lowercase();
    let v4 = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let v6 = std::net::SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port));
    match lower.as_str() {
        "127.0.0.1" => std::net::TcpStream::connect_timeout(&v4, timeout).is_ok(),
        "::1" | "[::1]" => std::net::TcpStream::connect_timeout(&v6, timeout).is_ok(),
        "localhost" => {
            std::net::TcpStream::connect_timeout(&v4, timeout).is_ok()
                || std::net::TcpStream::connect_timeout(
                    &v6,
                    timeout.min(Duration::from_millis(40)),
                )
                .is_ok()
        }
        _ => false,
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

/// Isolated data directory passed as `AGY_ORCHESTRATOR_DATA_DIR` ONLY to throwaway/secondary
/// static-UI `agy --hub` processes (Tier 2 without `--app_data_dir=antigravity`) so they can
/// NEVER overwrite the live primary `carbon-loop/ls-bridge.json`.
pub fn isolated_cli_bridge_dir() -> PathBuf {
    local_app_data_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("AGYDesktop")
        .join("isolated-cli-bridge")
}

pub(crate) fn paths_match_platform(a: &Path, b: &Path) -> bool {
    let a_str = a.to_string_lossy().trim_end_matches(['\\', '/']).to_string();
    let b_str = b.to_string_lossy().trim_end_matches(['\\', '/']).to_string();
    #[cfg(target_os = "windows")]
    {
        a_str.replace('/', "\\").eq_ignore_ascii_case(&b_str.replace('/', "\\"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        a_str == b_str
    }
}

pub(crate) fn is_isolated_cli_bridge_path(path: &Path) -> bool {
    paths_match_platform(path, &isolated_cli_bridge_dir())
}

/// Isolate a throwaway Tier-2 static-UI `agy --hub` process so it never clobbers primary `carbon-loop/ls-bridge.json`.
fn configure_isolated_cli_hub_env(cmd: &mut Command) {
    let isolated = isolated_cli_bridge_dir();
    let _ = std::fs::create_dir_all(&isolated);
    cmd.env("AGY_TOOLKIT_DISABLE_LS_BRIDGE", "1")
        .env("AGY_ORCHESTRATOR_DATA_DIR", isolated);
}

/// Configure a primary Tier-3 `agy --hub --app_data_dir=antigravity` process so it uses the real
/// `carbon-loop` directory and publishes `ls-bridge.json` cleanly, stripping any inherited isolation env vars.
fn configure_primary_hub_env_with(cmd: &mut Command, inherited_data_dir: Option<&Path>) {
    cmd.env_remove("AGY_TOOLKIT_DISABLE_LS_BRIDGE");
    if inherited_data_dir.is_some_and(is_isolated_cli_bridge_path) {
        cmd.env_remove("AGY_ORCHESTRATOR_DATA_DIR");
    }
}

fn configure_primary_hub_env(cmd: &mut Command) {
    let inherited = std::env::var_os("AGY_ORCHESTRATOR_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    configure_primary_hub_env_with(cmd, inherited.as_deref());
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

fn locate_tailscale_cli_in(
    env_override: Option<&Path>,
    local_app_data: Option<&Path>,
    path_dirs: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(explicit) = env_override {
        if explicit.is_file() {
            return Some(explicit.to_path_buf());
        }
    }

    let bin_name = if cfg!(target_os = "windows") {
        "tailscale.exe"
    } else {
        "tailscale"
    };
    for dir in path_dirs {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    let mut deterministic: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        deterministic.push(PathBuf::from(r"C:\Program Files\Tailscale\tailscale.exe"));
        deterministic.push(PathBuf::from(r"C:\Program Files (x86)\Tailscale\tailscale.exe"));
        if let Some(lad) = local_app_data {
            deterministic.push(lad.join("Tailscale").join("tailscale.exe"));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = local_app_data;
        deterministic.push(PathBuf::from("/usr/local/bin/tailscale"));
        deterministic.push(PathBuf::from("/opt/homebrew/bin/tailscale"));
        deterministic.push(PathBuf::from("/usr/bin/tailscale"));
    }

    deterministic.into_iter().find(|p| p.is_file())
}

/// Deterministically resolve the `tailscale` CLI binary for Funnel auto-recovery.
pub fn locate_tailscale_cli() -> Option<PathBuf> {
    let env_override = std::env::var_os("TAILSCALE_BIN")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let lad = local_app_data_dir();
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    locate_tailscale_cli_in(env_override.as_deref(), lad.as_deref(), &path_dirs)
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

    // Also include live ls-bridge.json (`lsAddress` + `csrfToken`) if pointing at a primary port.
    // NOTE: `ls-bridge.json`'s `pid` is written by an ephemeral hook process (which exits immediately),
    // so NEVER treat that `pid` as LS liveness — always check `daemon/hub_<port>.json` PID when present,
    // or a quick loopback TCP probe when daemon metadata is absent.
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
            let parsed_target = if ls_addr.starts_with("http://") || ls_addr.starts_with("https://")
            {
                parse_host_port(ls_addr, 0)
            } else if !ls_addr.is_empty() {
                parse_host_port(&format!("http://{ls_addr}"), 0)
            } else {
                None
            };
            if let Some((host, port, _is_loopback)) =
                parsed_target.filter(|(_, p, lb)| *p > 0 && *lb)
            {
                let daemon_pid = read_hub_discovery_in_dir(&daemon_dir, port)
                    .and_then(|d| d.pid)
                    .filter(|&p| p > 0);
                let alive = match daemon_pid {
                    Some(dpid) => is_pid_alive(dpid),
                    None => is_loopback_port_open_sync(&host, port, Duration::from_millis(80)),
                };
                if alive {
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
                            pid: daemon_pid,
                            csrf_token: csrf,
                            bootstrap_url: None,
                            mtime,
                        });
                    }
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
        let code = resp.status().as_u16();
        if matches!(code, 400 | 401 | 403 | 415) {
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            if ct.contains("application/json")
                || ct.contains("application/grpc")
                || ct.contains("application/connect")
            {
                return true;
            }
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
    false
}

/// Upstream topology fronted by the persistent in-process `HubGateway`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActiveHubBackend {
    /// Upstream serves both Hub HTML/static assets and Connect/gRPC-Web/WebSocket RPCs
    /// (Tier 1 external primary Hub HTML daemon or Tier 3 standalone `agy --hub --app_data_dir=antigravity`).
    FullHub {
        port: u16,
        csrf_token: Option<String>,
        managed_by_us: bool,
    },
    /// Upstream `ls_port` serves RPC/WebSocket calls while isolated static UI server `ui_port` serves HTML/assets.
    SplitLsAndUi {
        ls_port: u16,
        ui_port: u16,
        csrf_token: Option<String>,
    },
}

impl ActiveHubBackend {
    pub fn rpc_port(&self) -> u16 {
        match self {
            Self::FullHub { port, .. } => *port,
            Self::SplitLsAndUi { ls_port, .. } => *ls_port,
        }
    }

    pub fn ui_port(&self) -> u16 {
        match self {
            Self::FullHub { port, .. } => *port,
            Self::SplitLsAndUi { ui_port, .. } => *ui_port,
        }
    }

    pub fn csrf_token(&self) -> Option<&str> {
        match self {
            Self::FullHub { csrf_token, .. } | Self::SplitLsAndUi { csrf_token, .. } => {
                csrf_token.as_deref().map(str::trim).filter(|s| !s.is_empty())
            }
        }
    }

    pub fn managed_by_us(&self) -> bool {
        match self {
            Self::FullHub { managed_by_us, .. } => *managed_by_us,
            Self::SplitLsAndUi { .. } => false,
        }
    }

    pub fn with_csrf_token(self, next_csrf: Option<String>) -> Self {
        match self {
            Self::FullHub {
                port,
                managed_by_us,
                ..
            } => Self::FullHub {
                port,
                csrf_token: next_csrf,
                managed_by_us,
            },
            Self::SplitLsAndUi {
                ls_port, ui_port, ..
            } => Self::SplitLsAndUi {
                ls_port,
                ui_port,
                csrf_token: next_csrf,
            },
        }
    }
}

/// Event emitted whenever `HubGateway` hot-swaps its upstream backend after failover.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HubFailoverEvent {
    pub gateway_url: String,
    pub new_csrf_token: Option<String>,
    pub previous_port: u16,
    pub new_port: u16,
    pub managed_by_us: bool,
}

type HubHealFuture = Pin<Box<dyn Future<Output = Result<ActiveHubBackend, String>> + Send>>;
type HubHealCallback = Arc<dyn Fn() -> HubHealFuture + Send + Sync>;

/// Persistent local Tokio HTTP/WebSocket gateway bound once for the lifetime of `AGY Desktop`.
/// Hot-swaps upstream ports and CSRF tokens behind the exact same loopback origin.
pub struct HubGateway {
    pub port: u16,
    pub backend: Arc<RwLock<ActiveHubBackend>>,
    task: tokio::task::JoinHandle<()>,
}

impl HubGateway {
    fn start_on_listener(
        listener: TcpListener,
        initial_backend: ActiveHubBackend,
        on_heal: Option<HubHealCallback>,
    ) -> Result<Self, String> {
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed reading Hub gateway address: {e}"))?
            .port();
        let backend = Arc::new(RwLock::new(initial_backend));
        let backend_task = Arc::clone(&backend);
        let http_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(800))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let backend_conn = Arc::clone(&backend_task);
                let client = http_client.clone();
                let heal_cb = on_heal.clone();
                tokio::spawn(async move {
                    handle_hub_proxy_connection(stream, backend_conn, client, heal_cb).await;
                });
            }
        });

        Ok(Self {
            port,
            backend,
            task,
        })
    }

    pub async fn start(
        preferred_port: u16,
        initial_backend: ActiveHubBackend,
        on_heal: Option<HubHealCallback>,
    ) -> Result<Self, String> {
        let listener = match TcpListener::bind(("127.0.0.1", preferred_port)).await {
            Ok(l) => l,
            Err(_) => TcpListener::bind(("127.0.0.1", 0))
                .await
                .map_err(|e| format!("Failed binding Hub gateway: {e}"))?,
        };
        Self::start_on_listener(listener, initial_backend, on_heal)
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub async fn current_backend(&self) -> ActiveHubBackend {
        self.backend.read().await.clone()
    }

    pub async fn swap_backend(&self, next: ActiveHubBackend) -> ActiveHubBackend {
        let mut guard = self.backend.write().await;
        std::mem::replace(&mut *guard, next)
    }

    pub fn abort(&self) {
        self.task.abort();
    }
}

async fn is_hub_backend_healthy(backend: &ActiveHubBackend) -> bool {
    match backend {
        ActiveHubBackend::FullHub { port, .. } => is_port_open("127.0.0.1", *port).await,
        ActiveHubBackend::SplitLsAndUi {
            ls_port, ui_port, ..
        } => is_port_open("127.0.0.1", *ls_port).await && is_port_open("127.0.0.1", *ui_port).await,
    }
}

/// Rewrite Hub HTML served through the persistent local gateway so `window.__APP_CONFIG__`
/// carries `"productName":"antigravity"` and the active `csrfToken`, plus a Trusted-Types-safe
/// inline bootstrap sync updating `localStorage['agy_session_csrf_token']` on token rotation.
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
        let tok_json = serde_json::to_string(tok)
            .unwrap_or_else(|_| "\"\"".into())
            .replace("</", "<\\/");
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
                } else if out[val_start..].starts_with("null") {
                    let after_null = val_start + 4;
                    let next_is_ident = out[after_null..]
                        .bytes()
                        .next()
                        .map(|b| b.is_ascii_alphanumeric() || b == b'_')
                        .unwrap_or(false);
                    if !next_is_ident {
                        out.replace_range(val_start..after_null, &tok_json);
                    }
                }
            }
        } else if let Some(cfg_pos) = out.find("window.__APP_CONFIG__") {
            if let Some(brace_rel) = out[cfg_pos..].find('{') {
                let insert_at = cfg_pos + brace_rel + 1;
                out.insert_str(insert_at, &format!("\"csrfToken\":{tok_json},"));
            }
        }

        // Inject Trusted-Types-safe localStorage sync snippet (leading newline prevents trailing // comment hazards;
        // inherits any CSP nonce on the existing config <script>).
        if !out.contains("__agySyncTok") {
            let sync_stmt = format!(
                "\n;try{{var __agySyncTok={tok_json};if(window.localStorage&&window.localStorage.getItem(\"agy_session_csrf_token\")!==__agySyncTok){{window.localStorage.setItem(\"agy_session_csrf_token\",__agySyncTok);}}}}catch(_e){{}}"
            );
            if let Some(cfg_pos) = out.find("window.__APP_CONFIG__") {
                if let Some(close_rel) = out[cfg_pos..].to_ascii_lowercase().find("</script>") {
                    let insert_at = cfg_pos + close_rel;
                    out.insert_str(insert_at, &sync_stmt);
                } else {
                    out.push_str(&format!("<script>(function(){{{sync_stmt}}})();</script>"));
                }
            } else if let Some(head_close) = out.to_ascii_lowercase().find("</head>") {
                out.insert_str(
                    head_close,
                    &format!("<script>(function(){{{sync_stmt}}})();</script>"),
                );
            } else {
                out.push_str(&format!("<script>(function(){{{sync_stmt}}})();</script>"));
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

async fn connect_rpc_with_failover(
    backend: &Arc<RwLock<ActiveHubBackend>>,
    on_heal: &Option<HubHealCallback>,
) -> Option<(TcpStream, ActiveHubBackend)> {
    let active = backend.read().await.clone();
    let addr = format!("127.0.0.1:{}", active.rpc_port());
    if let Ok(Ok(stream)) =
        tokio::time::timeout(Duration::from_millis(800), TcpStream::connect(&addr)).await
    {
        return Some((stream, active));
    }

    // Upstream RPC/WS port failed — trigger single-flight heal and retry once only if heal succeeded
    if let Some(heal_cb) = on_heal {
        if heal_cb().await.is_ok() {
            let healed = backend.read().await.clone();
            let healed_addr = format!("127.0.0.1:{}", healed.rpc_port());
            if let Ok(Ok(stream)) =
                tokio::time::timeout(Duration::from_millis(1200), TcpStream::connect(&healed_addr))
                    .await
            {
                return Some((stream, healed));
            }
        }
    }

    None
}

async fn handle_hub_proxy_connection(
    mut client: TcpStream,
    backend: Arc<RwLock<ActiveHubBackend>>,
    http_client: reqwest::Client,
    on_heal: Option<HubHealCallback>,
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
        let Some((mut upstream, active)) = connect_rpc_with_failover(&backend, &on_heal).await
        else {
            let _ = client
                .write_all(
                    b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            return;
        };

        let ls_addr = format!("127.0.0.1:{}", active.rpc_port());
        let active_csrf = active.csrf_token().map(str::to_string);
        let overwrite_csrf = active_csrf.is_some();

        let mut rebuilt = format!("{method} {path} {version}\r\n");
        let mut has_host = false;
        for (k, v) in &headers {
            if !is_ws
                && (k.eq_ignore_ascii_case("connection") || k.eq_ignore_ascii_case("keep-alive"))
            {
                continue;
            }
            // Strip stale client CSRF headers whenever ActiveHubBackend carries an active token
            // so hot-failover immediately authenticates in-flight RPC/WS requests against the new backend.
            if overwrite_csrf
                && (k.eq_ignore_ascii_case("x-codeium-csrf-token")
                    || k.eq_ignore_ascii_case("x-antigravity-csrf-token"))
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
                rebuilt.push_str(&format!("{k}: {v}\r\n"));
            }
        }
        if !has_host {
            rebuilt.push_str(&format!("Host: {ls_addr}\r\n"));
        }
        if let Some(ref tok) = active_csrf {
            rebuilt.push_str(&format!("x-codeium-csrf-token: {tok}\r\n"));
            rebuilt.push_str(&format!("x-antigravity-csrf-token: {tok}\r\n"));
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
        // Static UI / HTML asset branch (GET / HEAD) forwarded to active UI port with single-flight failover retry
        let req_method = if method.eq_ignore_ascii_case("HEAD") {
            reqwest::Method::HEAD
        } else {
            reqwest::Method::GET
        };

        let send_ui_req = |ui_port: u16| {
            let target_url = format!("http://127.0.0.1:{ui_port}{path}");
            let mut req_builder = http_client
                .request(req_method.clone(), &target_url)
                .timeout(Duration::from_secs(10));
            for (k, v) in &headers {
                if k.eq_ignore_ascii_case("accept") || k.eq_ignore_ascii_case("range") {
                    req_builder = req_builder.header(k.as_str(), v.as_str());
                }
            }
            req_builder.send()
        };

        let mut active = backend.read().await.clone();
        let resp = match send_ui_req(active.ui_port()).await {
            Ok(r) => r,
            Err(_) => {
                if let Some(ref heal_cb) = on_heal {
                    if heal_cb().await.is_ok() {
                        active = backend.read().await.clone();
                        match send_ui_req(active.ui_port()).await {
                            Ok(r) => r,
                            Err(_) => {
                                let _ = client
                                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                                    .await;
                                return;
                            }
                        }
                    } else {
                        let _ = client
                            .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                        return;
                    }
                } else {
                    let _ = client
                        .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    return;
                }
            }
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
            if is_html
                && matches!(
                    lower.as_str(),
                    "cache-control" | "etag" | "last-modified" | "pragma"
                )
            {
                continue;
            }
            if let Ok(vs) = value.to_str() {
                resp_headers.push((name.as_str().to_string(), vs.to_string()));
            }
        }
        if is_html {
            resp_headers.push(("Cache-Control".into(), "no-store".into()));
        }

        let body_bytes = if req_method == reqwest::Method::HEAD {
            Vec::new()
        } else {
            let raw = resp.bytes().await.unwrap_or_default().to_vec();
            if is_html {
                let text = String::from_utf8_lossy(&raw);
                rewrite_hub_html_config(&text, active.csrf_token()).into_bytes()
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

async fn is_usage_panel_healthy(client: &reqwest::Client, base_url: &str) -> bool {
    let trimmed = base_url.trim_end_matches('/');
    let Ok(resp) = client
        .get(format!("{trimmed}/api/telemetry"))
        .timeout(Duration::from_millis(900))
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
    val.get("quotas").is_some()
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

fn normalize_loopback_probe_url(base_url: &str) -> String {
    if let Ok(mut parsed) = Url::parse(base_url.trim()) {
        if parsed
            .host_str()
            .map(|h| h.eq_ignore_ascii_case("localhost"))
            .unwrap_or(false)
        {
            let _ = parsed.set_host(Some("127.0.0.1"));
            return parsed.as_str().trim_end_matches('/').to_string();
        }
    }
    base_url.trim().trim_end_matches('/').to_string()
}

pub(crate) async fn is_local_orchestrator_healthy(client: &reqwest::Client, base_url: &str) -> bool {
    let trimmed = normalize_loopback_probe_url(base_url);
    let Ok(resp) = client
        .get(format!("{trimmed}/health"))
        .timeout(Duration::from_millis(800))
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
        && val.get("service").and_then(|v| v.as_str()) == Some("agy-gemini-orchestrator")
}

#[derive(Default)]
struct ManagedProcesses {
    orchestrator: Option<Child>,
    antigravity_hub: Option<Child>,
    antigravity_hub_url: Option<String>,
    antigravity_hub_csrf: Option<String>,
    hub_static_ui_child: Option<Child>,
    hub_static_ui_port: Option<u16>,
    hub_gateway: Option<HubGateway>,
    hub_configured_url: Option<String>,
    toolkit_host: Option<Child>,
    toolkit_host_url: Option<String>,
    usage_panel: Option<Child>,
    usage_panel_url: Option<String>,
}

#[derive(Clone)]
pub struct ServiceManager {
    inner: Arc<Mutex<ManagedProcesses>>,
    orchestrator_launch_lock: Arc<Mutex<()>>,
    hub_launch_lock: Arc<Mutex<()>>,
    hub_failover_lock: Arc<Mutex<()>>,
    toolkit_launch_lock: Arc<Mutex<()>>,
    usage_launch_lock: Arc<Mutex<()>>,
    tunnel_repair_lock: Arc<Mutex<()>>,
    hub_failover_tx: broadcast::Sender<HubFailoverEvent>,
}

impl Default for ServiceManager {
    fn default() -> Self {
        let (hub_failover_tx, _) = broadcast::channel(16);
        Self {
            inner: Arc::new(Mutex::new(ManagedProcesses::default())),
            orchestrator_launch_lock: Arc::new(Mutex::new(())),
            hub_launch_lock: Arc::new(Mutex::new(())),
            hub_failover_lock: Arc::new(Mutex::new(())),
            toolkit_launch_lock: Arc::new(Mutex::new(())),
            usage_launch_lock: Arc::new(Mutex::new(())),
            tunnel_repair_lock: Arc::new(Mutex::new(())),
            hub_failover_tx,
        }
    }
}

impl ServiceManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn subscribe_hub_failover(&self) -> broadcast::Receiver<HubFailoverEvent> {
        self.hub_failover_tx.subscribe()
    }

    /// Ensure the local `Agy-gemini-orchestrator` (`node src/cli.mjs serve`) is healthy via `GET /health` when in Local Mode.
    pub async fn ensure_local_orchestrator(&self, base_url: &str) -> Result<bool, String> {
        self.ensure_local_orchestrator_with_carbon_dir(
            base_url,
            crate::telemetry::carbon_loop_dir().as_deref(),
        )
        .await
    }

    async fn ensure_local_orchestrator_with_carbon_dir(
        &self,
        base_url: &str,
        carbon_dir: Option<&Path>,
    ) -> Result<bool, String> {
        let _single_flight = self.orchestrator_launch_lock.lock().await;
        let Some((host, port, is_loopback)) = parse_host_port(base_url, 4877) else {
            return Err(format!("Invalid orchestrator URL: {base_url}"));
        };
        if !is_loopback {
            return Ok(false);
        }

        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(500))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        if is_local_orchestrator_healthy(&http, base_url).await {
            return Ok(false);
        }

        // Respect manual user stop sentinel written by AGY Toolkit ("Desligar") before spawning.
        if !crate::telemetry::should_auto_spawn_local_orchestrator(true, carbon_dir) {
            return Ok(false);
        }

        let cli_path = locate_orchestrator_cli()
            .ok_or_else(|| "Could not locate src/cli.mjs to auto-start local orchestrator".to_string())?;
        let work_dir = cli_path
            .parent()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let bind_host = if host == "::1" || host == "[::1]" {
            "::1"
        } else {
            "127.0.0.1"
        };

        {
            let mut guard = self.inner.lock().await;
            let already_alive = match guard.orchestrator.as_mut() {
                Some(child) => matches!(child.try_wait(), Ok(None)),
                None => false,
            };
            if !already_alive {
                // Re-check sentinel right before spawn to close any stop-vs-respawn race window.
                if !crate::telemetry::should_auto_spawn_local_orchestrator(true, carbon_dir) {
                    return Ok(false);
                }
                let node_bin = locate_node_cli();
                let mut cmd = build_cli_command(&node_bin);
                configure_primary_hub_env(&mut cmd);
                cmd.arg(&cli_path)
                    .arg("serve")
                    .arg("--host")
                    .arg(bind_host)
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
            if is_local_orchestrator_healthy(&http, base_url).await {
                return Ok(true);
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Err(format!(
            "Local orchestrator did not pass GET /health at {base_url} within 6s"
        ))
    }

    /// Re-arm Tailscale Funnel for `http://localhost:<local_port>` with a bounded 10s timeout.
    pub async fn repair_tailscale_funnel(&self, local_port: u16) -> Result<String, String> {
        let _single_flight = self.tunnel_repair_lock.lock().await;
        let tailscale_bin = locate_tailscale_cli().ok_or_else(|| {
            "CLI 'tailscale' não encontrado (C:\\Program Files\\Tailscale\\tailscale.exe ou PATH)."
                .to_string()
        })?;
        let target = format!("http://localhost:{local_port}");
        let mut cmd = build_cli_command(&tailscale_bin);
        cmd.arg("funnel")
            .arg("--bg")
            .arg(&target)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        let output = tokio::time::timeout(Duration::from_secs(10), cmd.output())
            .await
            .map_err(|_| {
                format!(
                    "Tempo limite (10s) excedido ao executar `tailscale funnel --bg {target}`."
                )
            })?
            .map_err(|e| format!("Falha ao executar `{}`: {e}", tailscale_bin.display()))?;

        let stdout = strip_ansi_codes(&String::from_utf8_lossy(&output.stdout))
            .trim()
            .to_string();
        let stderr = strip_ansi_codes(&String::from_utf8_lossy(&output.stderr))
            .trim()
            .to_string();
        if output.status.success() {
            if !stdout.is_empty() {
                Ok(stdout)
            } else {
                Ok(format!("Tailscale Funnel reativado para {target}."))
            }
        } else {
            let detail = if !stderr.is_empty() {
                stderr
            } else if !stdout.is_empty() {
                stdout
            } else {
                format!("exit {}", output.status)
            };
            Err(format!("tailscale funnel falhou: {detail}"))
        }
    }

    /// Ensure an isolated static-UI `agy --hub` process (WITHOUT `--app_data_dir=antigravity`) is running for Tier-2 proxying.
    async fn ensure_isolated_static_ui_hub(
        &self,
        http: &reqwest::Client,
        exclude_port: Option<u16>,
    ) -> Result<u16, String> {
        let existing_port = {
            let mut guard = self.inner.lock().await;
            let alive = match guard.hub_static_ui_child.as_mut() {
                Some(child) => matches!(child.try_wait(), Ok(None)),
                None => false,
            };
            if alive {
                guard.hub_static_ui_port.filter(|&p| Some(p) != exclude_port)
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
        let preferred_ui = if exclude_port == Some(4419) {
            None
        } else {
            Some(4419)
        };
        let ui_port = allocate_free_loopback_port(preferred_ui).await?;
        let mut cmd = build_cli_command(&agy_bin);
        configure_isolated_cli_hub_env(&mut cmd);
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

    /// Resolve the best live upstream backend (Tier 1 -> Tier 2 -> Tier 3), strictly excluding
    /// `gateway_port` so the persistent `HubGateway` can never proxy back to itself.
    async fn resolve_hub_backend(
        &self,
        configured_url: &str,
        gateway_port: Option<u16>,
    ) -> Result<ActiveHubBackend, String> {
        let Some((host, configured_port, true)) = parse_host_port(configured_url, 4400) else {
            return Err(format!("Invalid local Antigravity Hub URL: {configured_url}"));
        };

        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(500))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        // Discover primary `~/.gemini/antigravity` candidates (daemon/hub_*.json + ls-bridge.json)
        let primary_candidates: Vec<PrimaryHubCandidate> = user_home_dir()
            .map(|h| discover_primary_candidates_in(&h))
            .unwrap_or_default()
            .into_iter()
            .filter(|c| Some(c.port) != gateway_port)
            .collect();

        // Tier 1: Direct Primary Hub UI (live primary daemon serving non-CLI HTML)
        for cand in &primary_candidates {
            if !is_port_open("127.0.0.1", cand.port).await {
                continue;
            }
            if probe_hub_html(&http, cand.port).await == HubHtmlProbe::PrimaryHubHtml {
                return Ok(ActiveHubBackend::FullHub {
                    port: cand.port,
                    csrf_token: cand.csrf_token.clone(),
                    managed_by_us: false,
                });
            }
        }

        // Tier 2: Live Primary `language_server` (RPC reachable, no Hub HTML) -> SplitLsAndUi
        for cand in &primary_candidates {
            if !is_port_open("127.0.0.1", cand.port).await {
                continue;
            }
            if !probe_ls_rpc(&http, cand.port, cand.csrf_token.as_deref()).await {
                continue;
            }
            let ui_port = self
                .ensure_isolated_static_ui_hub(&http, gateway_port)
                .await?;
            return Ok(ActiveHubBackend::SplitLsAndUi {
                ls_port: cand.port,
                ui_port,
                csrf_token: cand.csrf_token.clone(),
            });
        }

        // Tier 3: Standalone Primary Store Hub (`agy --hub --hub-port <port> --app_data_dir=antigravity`)
        let mut target_port = if Some(configured_port) == gateway_port {
            allocate_free_loopback_port(None).await?
        } else {
            configured_port
        };

        if Some(target_port) != gateway_port && is_port_open(&host, target_port).await {
            match probe_hub_html(&http, target_port).await {
                HubHtmlProbe::PrimaryHubHtml => {
                    let csrf = read_primary_hub_discovery_for_port(target_port)
                        .and_then(|d| d.csrf_token);
                    return Ok(ActiveHubBackend::FullHub {
                        port: target_port,
                        csrf_token: csrf,
                        managed_by_us: false,
                    });
                }
                HubHtmlProbe::CliHubHtml => {
                    if let Some(cli_info) = read_cli_hub_discovery_for_port(target_port) {
                        if let Some(cli_pid) = cli_info.pid {
                            kill_pid_tree(cli_pid);
                            for _ in 0..10 {
                                if !is_port_open(&host, target_port).await {
                                    break;
                                }
                                tokio::time::sleep(Duration::from_millis(120)).await;
                            }
                        }
                    }
                    if is_port_open(&host, target_port).await {
                        target_port = allocate_free_loopback_port(None).await?;
                    }
                }
                _ => {
                    target_port = allocate_free_loopback_port(None).await?;
                }
            }
        }

        self.spawn_standalone_primary_hub(&host, target_port).await
    }

    /// Spawn a standalone primary-store Hub daemon (`agy --hub --hub-port <port> --app_data_dir=antigravity`)
    /// with primary `carbon-loop` LS-bridge environment (NOT isolated) and tight 50ms readiness polling.
    async fn spawn_standalone_primary_hub(
        &self,
        host: &str,
        target_port: u16,
    ) -> Result<ActiveHubBackend, String> {
        let Some(agy_bin) = locate_agy_cli() else {
            return Err(
                "CLI 'agy' não encontrado (%LOCALAPPDATA%\\agy\\bin, ~/.gemini/bin ou PATH)."
                    .to_string(),
            );
        };

        let spawn_time = SystemTime::now();
        let mut cmd = build_cli_command(&agy_bin);
        configure_primary_hub_env(&mut cmd);
        cmd.arg("--hub")
            .arg("--hub-port")
            .arg(target_port.to_string())
            .arg("--app_data_dir=antigravity")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "Falha ao iniciar `{} --hub --hub-port {target_port} --app_data_dir=antigravity`: {e}",
                agy_bin.display()
            )
        })?;
        let spawned_pid = child.id();

        let stderr = child.stderr.take();
        let stderr_tail: Arc<Mutex<VecDeque<String>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(12)));

        let mut stderr_task = stderr.map(|err| {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(line)) = lines.next_line().await {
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

        {
            let mut guard = self.inner.lock().await;
            if let Some(mut old) = guard.antigravity_hub.take() {
                kill_process_tree(&mut old);
            }
            guard.antigravity_hub = Some(child);
        }

        let mut captured_csrf: Option<String> = None;
        let mut port_open_since: Option<tokio::time::Instant> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(12);

        while tokio::time::Instant::now() < deadline {
            if is_port_open(host, target_port).await {
                let opened_at = *port_open_since.get_or_insert_with(tokio::time::Instant::now);
                if let Some(info) = read_primary_hub_discovery_for_port(target_port) {
                    if is_fresh_hub_discovery(&info, spawn_time, spawned_pid) {
                        if let Some(tok) = info.csrf_token {
                            captured_csrf = Some(tok);
                        }
                    }
                }

                if captured_csrf.is_some() || opened_at.elapsed() >= Duration::from_secs(2) {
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
                    if !is_port_open(host, target_port).await {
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
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        if !is_port_open(host, target_port).await {
            {
                let mut guard = self.inner.lock().await;
                if let Some(mut hung) = guard.antigravity_hub.take() {
                    kill_process_tree(&mut hung);
                }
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

        if captured_csrf.is_none() {
            if let Some(info) = read_primary_hub_discovery_for_port(target_port) {
                if is_fresh_hub_discovery(&info, spawn_time, spawned_pid) {
                    if let Some(tok) = info.csrf_token {
                        captured_csrf = Some(tok);
                    }
                }
            }
        }

        Ok(ActiveHubBackend::FullHub {
            port: target_port,
            csrf_token: captured_csrf,
            managed_by_us: true,
        })
    }

    /// Single-flight self-healing failover for the persistent `HubGateway`.
    /// Re-discovers a live primary daemon or spawns a standalone `agy --hub --app_data_dir=antigravity`,
    /// hot-swaps `ActiveHubBackend` on the exact same gateway port, and broadcasts `HubFailoverEvent`.
    pub async fn heal_antigravity_hub_backend(
        &self,
        configured_url: &str,
    ) -> Result<ActiveHubBackend, String> {
        let _failover_guard = self.hub_failover_lock.lock().await;

        let (gateway_port, gateway_url, backend_arc, fallback_cfg_url) = {
            let guard = self.inner.lock().await;
            let Some(ref gw) = guard.hub_gateway else {
                return Err("Hub gateway has not been initialized yet.".into());
            };
            (
                gw.port,
                gw.url(),
                Arc::clone(&gw.backend),
                guard
                    .hub_configured_url
                    .clone()
                    .unwrap_or_else(|| configured_url.to_string()),
            )
        };

        let current = backend_arc.read().await.clone();
        if is_hub_backend_healthy(&current).await {
            return Ok(current);
        }

        let effective_cfg_url = if configured_url.trim().is_empty() {
            fallback_cfg_url.as_str()
        } else {
            configured_url
        };

        let next_backend = self
            .resolve_hub_backend(effective_cfg_url, Some(gateway_port))
            .await?;
        let previous_port = current.rpc_port();
        let new_port = next_backend.rpc_port();
        let new_csrf = next_backend.csrf_token().map(str::to_string);
        let managed_by_us = next_backend.managed_by_us();

        {
            let mut bw = backend_arc.write().await;
            *bw = next_backend.clone();
        }
        let retired_static_ui = {
            let mut guard = self.inner.lock().await;
            guard.antigravity_hub_url = Some(gateway_url.clone());
            guard.antigravity_hub_csrf = new_csrf.clone();
            if matches!(next_backend, ActiveHubBackend::FullHub { .. }) {
                guard.hub_static_ui_port = None;
                guard.hub_static_ui_child.take()
            } else {
                None
            }
        };
        if let Some(mut old_ui) = retired_static_ui {
            kill_process_tree(&mut old_ui);
        }

        let _ = self.hub_failover_tx.send(HubFailoverEvent {
            gateway_url,
            new_csrf_token: new_csrf,
            previous_port,
            new_port,
            managed_by_us,
        });

        Ok(next_backend)
    }

    /// Fast-path health check invoked by the 2s background Hub Supervisor.
    /// Returns `Ok(true)` if failover ran and healed the backend, `Ok(false)` if already healthy or no gateway active.
    pub async fn check_and_heal_hub_if_needed(&self, configured_url: &str) -> Result<bool, String> {
        let current_opt = {
            let guard = self.inner.lock().await;
            guard.hub_gateway.as_ref().map(|gw| Arc::clone(&gw.backend))
        };
        let Some(backend_arc) = current_opt else {
            return Ok(false);
        };
        let current = backend_arc.read().await.clone();
        if is_hub_backend_healthy(&current).await {
            return Ok(false);
        }
        self.heal_antigravity_hub_backend(configured_url).await?;
        Ok(true)
    }

    /// Persistent Local Hub Gateway resolution:
    /// Always routes local `agy-hub` WebViews through a single persistent `HubGateway` port bound once
    /// for the lifetime of `AGY Desktop`, fronting Tier 1 / Tier 2 / Tier 3 backends seamlessly.
    pub async fn ensure_antigravity_hub(&self, configured_url: &str) -> Result<HubLaunchTarget, String> {
        let _single_flight = self.hub_launch_lock.lock().await;

        let Some((_, configured_port, is_loopback)) = parse_host_port(configured_url, 4400) else {
            return Err(format!("Invalid Antigravity Hub URL: {configured_url}"));
        };

        if !is_loopback {
            return Ok(HubLaunchTarget {
                url: configured_url.to_string(),
                csrf_token: None,
            });
        }

        // Reuse existing persistent HubGateway if already bound
        let existing_gw = {
            let mut guard = self.inner.lock().await;
            guard.hub_configured_url = Some(configured_url.to_string());
            guard
                .hub_gateway
                .as_ref()
                .map(|gw| (gw.url(), Arc::clone(&gw.backend)))
        };
        if let Some((gw_url, backend_arc)) = existing_gw {
            let current = backend_arc.read().await.clone();
            if is_hub_backend_healthy(&current).await {
                let fresh_csrf = read_primary_hub_discovery_for_port(current.rpc_port())
                    .and_then(|d| d.csrf_token)
                    .or_else(|| current.csrf_token().map(str::to_string));
                if fresh_csrf.as_deref() != current.csrf_token() {
                    let mut bw = backend_arc.write().await;
                    *bw = bw.clone().with_csrf_token(fresh_csrf.clone());
                }
                let mut guard = self.inner.lock().await;
                guard.antigravity_hub_url = Some(gw_url.clone());
                guard.antigravity_hub_csrf = fresh_csrf.clone();
                return Ok(HubLaunchTarget {
                    url: gw_url,
                    csrf_token: fresh_csrf,
                });
            }

            let healed = self.heal_antigravity_hub_backend(configured_url).await?;
            return Ok(HubLaunchTarget {
                url: gw_url,
                csrf_token: healed.csrf_token().map(str::to_string),
            });
        }

        // Bind the persistent gateway listener first so its port is reserved and excluded from upstream resolution.
        let desired_gateway_port = if is_port_open("127.0.0.1", configured_port).await {
            0
        } else {
            configured_port
        };
        let listener = match TcpListener::bind(("127.0.0.1", desired_gateway_port)).await {
            Ok(l) => l,
            Err(_) => TcpListener::bind(("127.0.0.1", 0))
                .await
                .map_err(|e| format!("Failed binding persistent Hub gateway: {e}"))?,
        };
        let gateway_port = listener
            .local_addr()
            .map_err(|e| format!("Failed reading persistent Hub gateway address: {e}"))?
            .port();

        let initial_backend = self
            .resolve_hub_backend(configured_url, Some(gateway_port))
            .await?;
        let initial_csrf = initial_backend.csrf_token().map(str::to_string);

        let mgr_for_heal = self.clone();
        let on_heal: HubHealCallback = Arc::new(move || {
            let mgr = mgr_for_heal.clone();
            Box::pin(async move { mgr.heal_antigravity_hub_backend("").await })
        });

        let gateway = HubGateway::start_on_listener(listener, initial_backend, Some(on_heal))?;
        let gw_url = gateway.url();
        {
            let mut guard = self.inner.lock().await;
            guard.hub_gateway = Some(gateway);
            guard.hub_configured_url = Some(configured_url.to_string());
            guard.antigravity_hub_url = Some(gw_url.clone());
            guard.antigravity_hub_csrf = initial_csrf.clone();
        }

        Ok(HubLaunchTarget {
            url: gw_url,
            csrf_token: initial_csrf,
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
        configure_primary_hub_env(&mut cmd);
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

    /// Stop the managed AGY Toolkit loopback host child process and clear its cached URL so
    /// the next open/reload spawns a fresh process loading updated `monitor.mjs`.
    pub async fn stop_toolkit_dashboard_server(&self) {
        let _single_flight = self.toolkit_launch_lock.lock().await;
        let child = {
            let mut guard = self.inner.lock().await;
            guard.toolkit_host_url = None;
            guard.toolkit_host.take()
        };
        if let Some(mut old) = child {
            kill_process_tree(&mut old);
        }
    }

    async fn spawn_usage_monitor_panel_on_port(
        &self,
        http: &reqwest::Client,
        node_bin: &Path,
        standalone: &Path,
        plugin_dir: &Path,
        port: u16,
    ) -> Result<String, String> {
        let mut cmd = build_cli_command(node_bin);
        cmd.arg(standalone)
            .arg("--port")
            .arg(port.to_string())
            .current_dir(plugin_dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "Failed to start Usage Monitor web panel ({}): {e}",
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
                    if let Some(url) = extract_usage_panel_url(&line) {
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
            if let Some(mut old) = guard.usage_panel.take() {
                kill_process_tree(&mut old);
            }
            guard.usage_panel = Some(child);
        }

        let probe_url = (port > 0).then(|| format!("http://127.0.0.1:{port}"));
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
                    if let Some(ref candidate) = probe_url {
                        if is_usage_panel_healthy(http, candidate).await {
                            url = Some(candidate.clone());
                            break;
                        }
                    }
                }
            }
        }

        if let Some(resolved) = url {
            if !is_usage_panel_healthy(http, &resolved).await {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            return Ok(resolved);
        }

        // Wait briefly for stderr reader to flush if child exited right as stdout closed
        tokio::time::sleep(Duration::from_millis(40)).await;
        let tail = stderr_tail.lock().await;
        let detail = if tail.is_empty() {
            String::new()
        } else {
            format!(": {}", tail.iter().cloned().collect::<Vec<_>>().join(" | "))
        };
        Err(format!(
            "Usage Monitor standalone web server did not bind port {port}{detail}"
        ))
    }

    /// Ensure the `antigravity-usage-monitor` 4-tab standalone web panel is listening locally.
    pub async fn ensure_usage_monitor_panel(
        &self,
        plugin_dir: &Path,
        port: u16,
    ) -> Result<String, String> {
        let _single_flight = self.usage_launch_lock.lock().await;
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(500))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let cached_url = self.inner.lock().await.usage_panel_url.clone();
        if let Some(cached) = cached_url {
            if is_usage_panel_healthy(&http, &cached).await {
                return Ok(cached);
            }
        }

        let preferred_url = format!("http://127.0.0.1:{port}");
        if port > 0 && is_usage_panel_healthy(&http, &preferred_url).await {
            self.inner.lock().await.usage_panel_url = Some(preferred_url.clone());
            return Ok(preferred_url);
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
        let initial_port = if port > 0 && is_port_open("127.0.0.1", port).await {
            0
        } else {
            port
        };

        let resolved = match self
            .spawn_usage_monitor_panel_on_port(&http, &node_bin, &standalone, plugin_dir, initial_port)
            .await
        {
            Ok(u) => u,
            Err(first_err) if initial_port != 0 => self
                .spawn_usage_monitor_panel_on_port(&http, &node_bin, &standalone, plugin_dir, 0)
                .await
                .map_err(|fb_err| format!("{first_err} (fallback port 0: {fb_err})"))?,
            Err(err) => return Err(err),
        };

        self.inner.lock().await.usage_panel_url = Some(resolved.clone());
        Ok(resolved)
    }

    /// Stop the managed `usage-monitor` standalone panel child process and clear its cached URL.
    pub async fn stop_usage_monitor_panel(&self) {
        let _single_flight = self.usage_launch_lock.lock().await;
        let child = {
            let mut guard = self.inner.lock().await;
            guard.usage_panel_url = None;
            guard.usage_panel.take()
        };
        if let Some(mut old) = child {
            kill_process_tree(&mut old);
        }
    }

    pub async fn shutdown_all(&self) {
        let mut guard = self.inner.lock().await;
        if let Some(gw) = guard.hub_gateway.take() {
            gw.abort();
        }
        guard.hub_configured_url = None;
        guard.hub_static_ui_port = None;
        guard.antigravity_hub_url = None;
        guard.antigravity_hub_csrf = None;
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

    #[tokio::test]
    async fn verifies_usage_panel_health_only_when_telemetry_contains_quotas() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        async fn spawn_mock_http(status_line: &'static str, body: &'static str) -> String {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            tokio::spawn(async move {
                if let Ok((mut sock, _)) = listener.accept().await {
                    let mut buf = [0u8; 1024];
                    let _ = sock.read(&mut buf).await;
                    let resp = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            });
            format!("http://127.0.0.1:{port}")
        }

        let client = reqwest::Client::new();
        let ok_url = spawn_mock_http("200 OK", r#"{"quotas":{"pools":[]}}"#).await;
        assert!(is_usage_panel_healthy(&client, &ok_url).await);

        let wrong_app_url = spawn_mock_http("200 OK", r#"{"ok":true,"service":"other"}"#).await;
        assert!(!is_usage_panel_healthy(&client, &wrong_app_url).await);

        let err_url = spawn_mock_http("404 Not Found", r#"{"error":"nope"}"#).await;
        assert!(!is_usage_panel_healthy(&client, &err_url).await);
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

        // Handles `"csrfToken": null` and trailing `//` comment before `</script>`
        let null_and_comment = "<script>window.__APP_CONFIG__ = {\"productName\":\"antigravity-cli\",\"csrfToken\": null}; // end</script>";
        let rewritten3 = rewrite_hub_html_config(null_and_comment, Some("tok_null"));
        assert!(rewritten3.contains("\"csrfToken\": \"tok_null\""));
        assert!(!rewritten3.contains("\"csrfToken\": null"));
        assert!(rewritten3.contains("\n;try{var __agySyncTok=\"tok_null\""));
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

        let gateway = HubGateway::start(
            0,
            ActiveHubBackend::SplitLsAndUi {
                ls_port,
                ui_port,
                csrf_token: Some("secret-primary-csrf".to_string()),
            },
            None,
        )
        .await
        .unwrap();
        let proxy_port = gateway.port;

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
        assert!(html_body.contains("agy_session_csrf_token"));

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

        gateway.abort();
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
        assert!(wrapper_html.contains("attachFrameHotkeys"));
        assert!(wrapper_html.contains("child_hotkey_event"));
        assert!(wrapper_html.contains("IntlBackslash"));
        assert!(wrapper_html.contains("agy-desktop-visibility"));
        assert!(wrapper_html.contains("/api/events?token="));
        let csrf_marker = "var CSRF = \"";
        let start = wrapper_html
            .find(csrf_marker)
            .expect("wrapper HTML must embed per-boot CSRF")
            + csrf_marker.len();
        let end = wrapper_html[start..].find('"').unwrap() + start;
        let csrf = &wrapper_html[start..end];
        assert_eq!(csrf.len(), 32);

        let origin = tk_url.trim_end_matches('/');
        // GET /monitor.html injects window.__AGY_TOOLKIT_TOKEN__ for same-origin SSE subscription
        let mon_html = client
            .get(format!("{origin}/monitor.html"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(mon_html.contains(&format!("window.__AGY_TOOLKIT_TOKEN__=\"{csrf}\"")));

        // GET /api/events rejects missing/wrong token with 403 and accepts valid token with text/event-stream
        let bad_sse = client
            .get(format!("{origin}/api/events?token=invalid"))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_sse.status().as_u16(), 403);
        let mut ok_sse = client
            .get(format!("{origin}/api/events?token={csrf}"))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_sse.status().as_u16(), 200);
        let ct = ok_sse
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        assert!(ct.contains("text/event-stream"), "expected text/event-stream, got {ct}");
        let first_chunk = tokio::time::timeout(Duration::from_secs(3), ok_sse.chunk())
            .await
            .expect("SSE initial comment chunk should arrive immediately")
            .unwrap()
            .unwrap();
        assert!(String::from_utf8_lossy(&first_chunk).contains(": connected"));
        drop(ok_sse);
        // Missing CSRF must be rejected immediately with 403 and id: null (no unauthenticated body read;
        // the wrapper iframe bridge backfills reply.id = msg.id on its side).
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
        let bad_json: serde_json::Value = bad_resp.json().await.unwrap();
        assert_eq!(bad_json.get("id"), Some(&serde_json::Value::Null));
        assert_eq!(
            bad_json.pointer("/error/code").and_then(|v| v.as_i64()),
            Some(-32003)
        );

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

    #[tokio::test]
    async fn hub_gateway_hot_failover_overwrites_stale_csrf_and_heals_on_same_port() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        // Helper mock FullHub server that serves both HTML and Connect-RPC verifying an exact CSRF token
        async fn spawn_mock_hub(
            expected_token: &'static str,
            tag: &'static str,
        ) -> (u16, tokio::sync::oneshot::Sender<()>) {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = &mut stop_rx => break,
                        res = listener.accept() => {
                            let Ok((mut s, _)) = res else { break };
                            tokio::spawn(async move {
                                let mut buf = [0u8; 4096];
                                let n = s.read(&mut buf).await.unwrap_or(0);
                                let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
                                if req_text.starts_with("GET / ") {
                                    let body = format!(
                                        r#"<!doctype html><html><head><script>window.__APP_CONFIG__ = {{"productName":"antigravity-cli","csrfToken":"{expected_token}"}};</script></head><body>{tag}</body></html>"#
                                    );
                                    let resp = format!(
                                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                        body.len(),
                                        body
                                    );
                                    let _ = s.write_all(resp.as_bytes()).await;
                                } else {
                                    let lower = req_text.to_ascii_lowercase();
                                    let expected_hdr = format!("x-codeium-csrf-token: {}", expected_token.to_ascii_lowercase());
                                    let has_only_expected = lower.contains(&expected_hdr)
                                        && lower.matches("x-codeium-csrf-token:").count() == 1;
                                    let (status, body) = if has_only_expected {
                                        ("200 OK", format!(r#"{{"ok":true,"upstream":"{tag}","token":"{expected_token}"}}"#))
                                    } else {
                                        ("403 Forbidden", r#"{"error":"stale csrf"}"#.to_string())
                                    };
                                    let resp = format!(
                                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                        body.len(),
                                        body
                                    );
                                    let _ = s.write_all(resp.as_bytes()).await;
                                }
                            });
                        }
                    }
                }
            });
            (port, stop_tx)
        }

        let (port_a, stop_a) = spawn_mock_hub("token_a", "hub_a").await;
        let (port_b, stop_b) = spawn_mock_hub("token_b", "hub_b").await;

        let heal_calls = Arc::new(AtomicUsize::new(0));
        let backend_holder: Arc<Mutex<Option<Arc<RwLock<ActiveHubBackend>>>>> =
            Arc::new(Mutex::new(None));
        let heal_calls_cb = Arc::clone(&heal_calls);
        let holder_cb = Arc::clone(&backend_holder);
        let on_heal: HubHealCallback = Arc::new(move || {
            let calls = Arc::clone(&heal_calls_cb);
            let holder = Arc::clone(&holder_cb);
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                let next = ActiveHubBackend::FullHub {
                    port: port_b,
                    csrf_token: Some("token_b".to_string()),
                    managed_by_us: true,
                };
                if let Some(arc) = holder.lock().await.as_ref() {
                    *arc.write().await = next.clone();
                }
                Ok(next)
            })
        });

        let gateway = HubGateway::start(
            0,
            ActiveHubBackend::FullHub {
                port: port_a,
                csrf_token: Some("token_a".to_string()),
                managed_by_us: false,
            },
            Some(on_heal),
        )
        .await
        .unwrap();
        *backend_holder.lock().await = Some(Arc::clone(&gateway.backend));
        let gw_url = gateway.url();

        let client = reqwest::Client::new();

        // 1) Initial request routes to upstream #1 (`token_a`)
        let r1 = client
            .post(format!("{gw_url}/exa.language_server_pb.LanguageServerService/Ping"))
            .header("x-codeium-csrf-token", "token_a")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(r1.status().as_u16(), 200);
        let v1: serde_json::Value = r1.json().await.unwrap();
        assert_eq!(v1["upstream"], "hub_a");

        // 2) Upstream #1 exits mid-session (simulating external Antigravity closing)
        let _ = stop_a.send(());
        for _ in 0..20 {
            if !is_port_open("127.0.0.1", port_a).await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(!is_port_open("127.0.0.1", port_a).await);

        // 3) Client STILL sends stale `x-codeium-csrf-token: token_a` to the EXACT SAME gateway URL:
        //    gateway triggers on_heal once, swaps to upstream #2 (`token_b`), overwrites header with `token_b`,
        //    and returns 200 OK on the first request without 403 or 502!
        let r2 = client
            .post(format!("{gw_url}/exa.language_server_pb.LanguageServerService/Ping"))
            .header("x-codeium-csrf-token", "token_a")
            .header("x-antigravity-csrf-token", "token_a")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(r2.status().as_u16(), 200);
        let v2: serde_json::Value = r2.json().await.unwrap();
        assert_eq!(v2["upstream"], "hub_b");
        assert_eq!(v2["token"], "token_b");
        assert_eq!(heal_calls.load(Ordering::SeqCst), 1);

        // 4) Subsequent GET / on the exact same gateway port serves rewritten HTML with token_b + localStorage sync
        let html_resp = client.get(format!("{gw_url}/")).send().await.unwrap();
        assert_eq!(html_resp.status().as_u16(), 200);
        assert_eq!(
            html_resp
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let html_body = html_resp.text().await.unwrap();
        assert!(html_body.contains("\"productName\":\"antigravity\""));
        assert!(html_body.contains("\"csrfToken\":\"token_b\""));
        assert!(html_body.contains("agy_session_csrf_token"));
        assert!(html_body.contains("hub_b"));

        let _ = stop_b.send(());
        gateway.abort();
    }

    #[tokio::test]
    async fn orchestrator_health_probe_distinguishes_valid_json_from_stale_tcp_socket() {
        // 1) Stale TCP listener that does not return `/health` JSON ok:true must return false
        let raw_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let raw_port = raw_listener.local_addr().unwrap().port();
        let raw_task = tokio::spawn(async move {
            if let Ok((mut s, _)) = raw_listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = s.read(&mut buf).await;
                let _ = s
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    .await;
            }
        });
        let client = reqwest::Client::new();
        assert!(
            !is_local_orchestrator_healthy(&client, &format!("http://127.0.0.1:{raw_port}")).await
        );
        raw_task.abort();

        // 2) Valid orchestrator `/health` returning `{"ok":true}` returns true
        let ok_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let ok_port = ok_listener.local_addr().unwrap().port();
        let ok_task = tokio::spawn(async move {
            if let Ok((mut s, _)) = ok_listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = s.read(&mut buf).await;
                let body = r#"{"ok":true,"service":"agy-gemini-orchestrator","instanceId":"orch_1","pid":42}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });
        assert!(
            is_local_orchestrator_healthy(&client, &format!("http://127.0.0.1:{ok_port}")).await
        );
        // `localhost` normalizes cleanly to IPv4 `127.0.0.1` without hitting Windows `[::1]` SYN timeout
        assert_eq!(
            normalize_loopback_probe_url("http://localhost:4877/"),
            "http://127.0.0.1:4877"
        );
        ok_task.abort();

        // 3) Unrelated service returning `{"ok":true}` without `"service":"agy-gemini-orchestrator"` returns false
        let other_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let other_port = other_listener.local_addr().unwrap().port();
        let other_task = tokio::spawn(async move {
            if let Ok((mut s, _)) = other_listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = s.read(&mut buf).await;
                let body = r#"{"ok":true,"service":"unrelated-app"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });
        assert!(
            !is_local_orchestrator_healthy(&client, &format!("http://127.0.0.1:{other_port}")).await
        );
        other_task.abort();
    }

    #[test]
    fn locates_tailscale_cli_deterministically() {
        let tmp = std::env::temp_dir().join(format!("agy-ts-locate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let path_dir = tmp.join("bin");
        let lad_dir = tmp.join("lad");
        std::fs::create_dir_all(&path_dir).unwrap();
        std::fs::create_dir_all(lad_dir.join("Tailscale")).unwrap();

        let bin_name = if cfg!(target_os = "windows") {
            "tailscale.exe"
        } else {
            "tailscale"
        };
        let path_bin = path_dir.join(bin_name);
        std::fs::write(&path_bin, "bin").unwrap();

        let found_path = locate_tailscale_cli_in(None, Some(&lad_dir), &[path_dir.clone()]);
        assert_eq!(found_path.as_deref(), Some(path_bin.as_path()));

        let env_bin = tmp.join("custom-tailscale.exe");
        std::fs::write(&env_bin, "bin").unwrap();
        let found_env = locate_tailscale_cli_in(Some(&env_bin), Some(&lad_dir), &[path_dir]);
        assert_eq!(found_env.as_deref(), Some(env_bin.as_path()));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn service_manager_failover_channel_and_dead_ls_bridge_filtering() {
        // 1) Dead unreachable ls-bridge.json (no daemon hub, closed port) is filtered out
        let tmp = std::env::temp_dir().join(format!("agy-disc-dead-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let bridge_path = primary_ls_bridge_path(&tmp);
        let daemon_dir = primary_hub_daemon_dir(&tmp);
        std::fs::create_dir_all(bridge_path.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&daemon_dir).unwrap();
        std::fs::write(
            &bridge_path,
            r#"{"lsAddress":"127.0.0.1:59991","csrfToken":"dead_tok","pid":9999999}"#,
        )
        .unwrap();
        let cands = discover_primary_candidates_in(&tmp);
        assert!(
            cands.is_empty(),
            "unreachable ls-bridge.json candidate must be excluded"
        );

        // 1b) Ephemeral dead hook PID in ls-bridge.json pointing at a LIVE loopback listener MUST be kept
        let live_bridge_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let live_bridge_port = live_bridge_listener.local_addr().unwrap().port();
        std::fs::write(
            &bridge_path,
            format!(
                r#"{{"lsAddress":"127.0.0.1:{live_bridge_port}","csrfToken":"hook_tok","pid":9999999}}"#
            ),
        )
        .unwrap();
        let cands_live_tcp = discover_primary_candidates_in(&tmp);
        assert_eq!(cands_live_tcp.len(), 1);
        assert_eq!(cands_live_tcp[0].port, live_bridge_port);
        assert_eq!(cands_live_tcp[0].csrf_token.as_deref(), Some("hook_tok"));
        assert_eq!(cands_live_tcp[0].pid, None);

        // 1c) Dead daemon/hub_<port>.json PID overrides ls-bridge.json and excludes it
        std::fs::write(
            daemon_dir.join(format!("hub_{live_bridge_port}.json")),
            format!(r#"{{"pid":9999999,"httpPort":{live_bridge_port},"csrfToken":"dead_hub"}}"#),
        )
        .unwrap();
        assert!(
            discover_primary_candidates_in(&tmp).is_empty(),
            "dead daemon/hub_<port>.json PID must exclude ls-bridge.json candidate"
        );
        drop(live_bridge_listener);
        let _ = std::fs::remove_dir_all(&tmp);

        // 2) ServiceManager subscribe_hub_failover + check_and_heal_hub_if_needed healthy fast-path
        let mgr = ServiceManager::new();
        let mut rx = mgr.subscribe_hub_failover();
        assert_eq!(
            mgr.check_and_heal_hub_if_needed("http://127.0.0.1:4400")
                .await
                .unwrap(),
            false
        );

        let live_listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let live_port = live_listener.local_addr().unwrap().port();
        let gw = HubGateway::start(
            0,
            ActiveHubBackend::FullHub {
                port: live_port,
                csrf_token: Some("tok_live".into()),
                managed_by_us: false,
            },
            None,
        )
        .await
        .unwrap();
        {
            let mut guard = mgr.inner.lock().await;
            guard.hub_gateway = Some(gw);
        }
        // Healthy backend returns Ok(false) without healing or broadcasting
        assert_eq!(
            mgr.check_and_heal_hub_if_needed("http://127.0.0.1:4400")
                .await
                .unwrap(),
            false
        );
        assert!(rx.try_recv().is_err());

        // 3) ensure_local_orchestrator_with_carbon_dir respects user-stopped.json sentinel before spawning
        let stop_dir = std::env::temp_dir().join(format!("agy-orch-stop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&stop_dir);
        std::fs::create_dir_all(&stop_dir).unwrap();
        std::fs::write(
            crate::telemetry::carbon_user_stopped_sentinel_path(&stop_dir),
            r#"{"stoppedAt":"2026-12-26T14:00:00Z","by":"toolkit"}"#,
        )
        .unwrap();
        let spawned = mgr
            .ensure_local_orchestrator_with_carbon_dir("http://127.0.0.1:59997", Some(&stop_dir))
            .await
            .expect("user-stopped sentinel must return Ok(false) without error");
        assert!(!spawned, "must not spawn local orchestrator while user-stopped.json exists");
        let _ = std::fs::remove_dir_all(&stop_dir);

        // 4) Windows is_pid_alive checks current PID, zero, dead PID, and elevated System PID (4)
        assert!(is_pid_alive(std::process::id()));
        assert!(!is_pid_alive(0));
        assert!(!is_pid_alive(9999999));
        #[cfg(target_os = "windows")]
        assert!(
            is_pid_alive(4),
            "elevated/protected System PID (ERROR_ACCESS_DENIED) must be treated as alive"
        );

        mgr.shutdown_all().await;
    }

    #[test]
    fn isolated_cli_hub_env_isolates_while_primary_hub_env_clears_isolation() {
        // 1) Tier-2 throwaway static-UI hub gets isolation env vars
        let mut iso_cmd = Command::new("agy");
        configure_isolated_cli_hub_env(&mut iso_cmd);
        let iso_envs: std::collections::HashMap<_, _> = iso_cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|x| x.to_string_lossy().into_owned())))
            .collect();
        assert_eq!(
            iso_envs.get("AGY_TOOLKIT_DISABLE_LS_BRIDGE"),
            Some(&Some("1".to_string()))
        );
        assert_eq!(
            iso_envs.get("AGY_ORCHESTRATOR_DATA_DIR"),
            Some(&Some(isolated_cli_bridge_dir().to_string_lossy().into_owned()))
        );

        // 2) Tier-3 primary hub strips AGY_TOOLKIT_DISABLE_LS_BRIDGE and strips inherited isolated-cli-bridge
        let isolated_dir = isolated_cli_bridge_dir();
        let mut primary_cmd = Command::new("agy");
        configure_primary_hub_env_with(&mut primary_cmd, Some(&isolated_dir));
        let primary_envs: std::collections::HashMap<_, _> = primary_cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|x| x.to_string_lossy().into_owned())))
            .collect();
        assert_eq!(
            primary_envs.get("AGY_TOOLKIT_DISABLE_LS_BRIDGE"),
            Some(&None),
            "primary hub must explicitly remove AGY_TOOLKIT_DISABLE_LS_BRIDGE"
        );
        assert_eq!(
            primary_envs.get("AGY_ORCHESTRATOR_DATA_DIR"),
            Some(&None),
            "primary hub must strip inherited isolated-cli-bridge AGY_ORCHESTRATOR_DATA_DIR"
        );

        // 3) Tier-3 primary hub preserves an explicit non-isolated custom data dir
        let custom_dir = PathBuf::from(r"C:\custom\carbon-loop");
        let mut custom_cmd = Command::new("agy");
        configure_primary_hub_env_with(&mut custom_cmd, Some(&custom_dir));
        let custom_envs: std::collections::HashMap<_, _> = custom_cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|x| x.to_string_lossy().into_owned())))
            .collect();
        assert_eq!(
            custom_envs.get("AGY_TOOLKIT_DISABLE_LS_BRIDGE"),
            Some(&None)
        );
        assert!(
            !custom_envs.contains_key("AGY_ORCHESTRATOR_DATA_DIR"),
            "non-isolated AGY_ORCHESTRATOR_DATA_DIR should be inherited undisturbed"
        );
    }
}
