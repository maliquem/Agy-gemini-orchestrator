use crate::services::{build_cli_command, configure_background_command, locate_agy_cli, locate_node_cli, strip_ansi_codes};
use crate::telemetry::{now_iso_utc, now_unix_ms, unix_secs_to_iso_utc, user_home_dir};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::process::Command;
use url::Url;

pub const HIGH_QUOTA_WARN_THRESHOLD_PCT: f64 = 85.0;
const HIGH_QUOTA_RESET_HYSTERESIS_PCT: f64 = 80.0;
const HIGH_QUOTA_COOLDOWN_SECS: u64 = 900;
const SNAPSHOT_FRESH_MAX_AGE_SECS: u64 = 90;
const DEFAULT_USAGE_PANEL_PORT: u16 = 8787;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub slug: String,
    pub name: String,
    pub display_name: String,
    pub version: String,
    pub description: String,
    pub path: String,
    pub is_core: bool,
    pub has_agent_hooks: bool,
    pub has_mcp_servers: bool,
    pub skill_count: usize,
    pub has_top_capsule: bool,
    pub has_web_panel: bool,
    pub panel_entry: Option<String>,
    pub routed_targets: Vec<String>,
    pub is_usage_monitor: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallResult {
    pub ok: bool,
    pub plugin: PluginInfo,
    pub method: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginActionResult {
    pub ok: bool,
    pub slug: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageQuotaPool {
    pub pool_key: String,
    pub pool_label: String,
    pub quota_5h_pct: Option<f64>,
    pub quota_weekly_pct: Option<f64>,
    pub quota_5h_remaining_pct: Option<f64>,
    pub quota_weekly_remaining_pct: Option<f64>,
    pub reset_5h_at: Option<String>,
    pub reset_weekly_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageMonitorConfig {
    #[serde(default = "default_true_bool")]
    pub show_topbar_multi_session: bool,
    #[serde(default = "default_show_str")]
    pub topbar_multi_session_mode: String,
    #[serde(default = "default_full_str")]
    pub multi_session_capsule_style: String,
    #[serde(default = "default_capsule_slots")]
    pub topbar_capsule_slots: Vec<String>,
    #[serde(default = "default_used_str")]
    pub quota_display_mode: String,
    #[serde(default = "default_relative_str")]
    pub quota_reset_time_format: String,
    #[serde(default = "default_auto_str")]
    pub popover_width_mode: String,
    #[serde(default = "default_popover_width")]
    pub popover_width: u32,
    #[serde(default = "default_compact_str")]
    pub token_unit_mode: String,
    #[serde(default = "default_auto_str")]
    pub display_currency: String,
    #[serde(default = "default_auto_str")]
    pub language: String,
    #[serde(default = "default_md_str")]
    pub font_scale: String,
    #[serde(default = "default_host_str")]
    pub theme_accent: String,
}

fn default_true_bool() -> bool {
    true
}
fn default_show_str() -> String {
    "show".into()
}
fn default_full_str() -> String {
    "full".into()
}
fn default_used_str() -> String {
    "used".into()
}
fn default_relative_str() -> String {
    "relative".into()
}
fn default_auto_str() -> String {
    "auto".into()
}
fn default_compact_str() -> String {
    "compact".into()
}
fn default_md_str() -> String {
    "md".into()
}
fn default_host_str() -> String {
    "host".into()
}
fn default_popover_width() -> u32 {
    520
}
fn default_capsule_slots() -> Vec<String> {
    vec![
        "tps".into(),
        "session_tokens".into(),
        "context".into(),
        "session_cost".into(),
        "gemini_quota".into(),
    ]
}

impl Default for UsageMonitorConfig {
    fn default() -> Self {
        Self {
            show_topbar_multi_session: true,
            topbar_multi_session_mode: default_show_str(),
            multi_session_capsule_style: default_full_str(),
            topbar_capsule_slots: default_capsule_slots(),
            quota_display_mode: default_used_str(),
            quota_reset_time_format: default_relative_str(),
            popover_width_mode: default_auto_str(),
            popover_width: default_popover_width(),
            token_unit_mode: default_compact_str(),
            display_currency: default_auto_str(),
            language: default_auto_str(),
            font_scale: default_md_str(),
            theme_accent: default_host_str(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageMonitorTelemetry {
    pub installed: bool,
    pub plugin_dir: Option<String>,
    pub source: String,
    pub active_sessions: u64,
    pub subagent_sessions: u64,
    pub tokens_per_sec: Option<f64>,
    pub avg_tokens_per_sec: Option<f64>,
    pub ttft_sec: Option<f64>,
    pub context_used_pct: Option<f64>,
    pub quota_5h_pct: Option<f64>,
    pub quota_weekly_pct: Option<f64>,
    pub quota_5h_remaining_pct: Option<f64>,
    pub quota_weekly_remaining_pct: Option<f64>,
    pub active_pool: Option<String>,
    pub session_cost_usd: Option<f64>,
    pub raw_summary: String,
    pub panel_url: Option<String>,
    pub updated_at: String,
    #[serde(default)]
    pub quota_5h_reset_at: Option<String>,
    #[serde(default)]
    pub quota_weekly_reset_at: Option<String>,
    #[serde(default)]
    pub cache_hit_pct: Option<f64>,
    #[serde(default)]
    pub active_model: Option<String>,
    #[serde(default)]
    pub quota_is_stale: bool,
    #[serde(default)]
    pub ai_credits: Option<f64>,
    #[serde(default)]
    pub pools: Vec<UsageQuotaPool>,
    #[serde(default)]
    pub step_count: Option<u64>,
    #[serde(default)]
    pub session_tokens: Option<u64>,
    #[serde(default)]
    pub latest_step_cost_usd: Option<f64>,
    #[serde(default)]
    pub config: Option<UsageMonitorConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginSource {
    GitUrl { url: String, slug: String },
    LocalDir { path: PathBuf, slug: String },
}

pub fn default_plugins_dir() -> Option<PathBuf> {
    user_home_dir().map(|h| h.join(".gemini").join("config").join("plugins"))
}

/// Strictly validate a plugin directory slug to prevent traversal or CLI flag injection.
pub fn validate_plugin_slug(slug: &str) -> Result<String, String> {
    let trimmed = slug.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("Plugin slug must be 1..64 characters.".into());
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains("..") {
        return Err("Plugin slug cannot contain path traversal segments.".into());
    }
    let bytes = trimmed.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err("Plugin slug must start with an ASCII letter or digit.".into());
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'.' | b'_' | b'-'))
    {
        return Err("Plugin slug contains invalid characters.".into());
    }
    Ok(trimmed.to_string())
}

/// Parse & validate a user-supplied plugin source (GitHub URL, `owner/repo` shorthand, or local directory).
pub fn parse_plugin_source(raw: &str) -> Result<PluginSource, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return Err("Plugin source must be a non-empty URL, owner/repo, or local folder path.".into());
    }
    if trimmed.starts_with('-') {
        return Err("Plugin source cannot start with '-'.".into());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || matches!(c, ';' | '|' | '&' | '`' | '$' | '<' | '>' | '\0'))
    {
        return Err("Plugin source contains disallowed characters.".into());
    }

    // 1. HTTPS Git URL (or loopback HTTP for tests)
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid plugin URL: {e}"))?;
        let host = parsed
            .host_str()
            .ok_or_else(|| "Plugin URL is missing host.".to_string())?
            .to_ascii_lowercase();
        let allowed_scheme = if parsed.scheme() == "https" {
            true
        } else {
            matches!(host.as_str(), "127.0.0.1" | "localhost")
        };
        if !allowed_scheme {
            return Err("Only HTTPS Git URLs are allowed for remote plugins.".into());
        }
        let segments: Vec<&str> = parsed
            .path_segments()
            .map(|s| s.filter(|seg| !seg.is_empty()).collect())
            .unwrap_or_default();
        if segments.len() < 2 {
            return Err("Git repository URL must include owner and repository name.".into());
        }
        let raw_repo = segments.last().copied().unwrap_or_default();
        let repo_no_git = raw_repo.strip_suffix(".git").unwrap_or(raw_repo);
        let slug = validate_plugin_slug(repo_no_git)?;
        return Ok(PluginSource::GitUrl {
            url: parsed.to_string(),
            slug,
        });
    }

    // 2. Existing local directory path
    let local_path = PathBuf::from(trimmed);
    if local_path.is_dir() {
        let dir_name = local_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| "Local plugin directory has no valid folder name.".to_string())?;
        let slug = validate_plugin_slug(dir_name)?;
        return Ok(PluginSource::LocalDir {
            path: local_path,
            slug,
        });
    }

    // 3. GitHub `owner/repo` shorthand
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.len() == 2 && !trimmed.contains('\\') && !trimmed.contains(':') {
        let owner = validate_plugin_slug(parts[0])?;
        let repo_raw = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
        let repo = validate_plugin_slug(repo_raw)?;
        return Ok(PluginSource::GitUrl {
            url: format!("https://github.com/{owner}/{repo}.git"),
            slug: repo,
        });
    }

    Err("Expected a GitHub HTTPS URL, `owner/repo` shorthand, or an existing local directory.".into())
}

fn count_skills_in_plugin(plugin_dir: &Path) -> usize {
    let skills_dir = plugin_dir.join("skills");
    let Ok(entries) = fs::read_dir(&skills_dir) else {
        return 0;
    };
    let mut count = 0usize;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() && p.join("SKILL.md").is_file() {
            count += 1;
        } else if p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("md") {
            count += 1;
        }
    }
    count
}

fn find_plugin_html_entry(plugin_dir: &Path) -> Option<String> {
    let known = [
        plugin_dir
            .join("modules")
            .join("dashboard")
            .join("ui")
            .join("monitor.html"),
        plugin_dir.join("sidecars").join("panel").join("index.html"),
        plugin_dir.join("ui").join("index.html"),
    ];
    for candidate in known {
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    let ui_dir = plugin_dir.join("ui");
    if let Ok(entries) = fs::read_dir(ui_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("html") {
                return Some(p.to_string_lossy().to_string());
            }
        }
    }
    None
}

pub fn inspect_plugin_dir(plugin_dir: &Path) -> Option<PluginInfo> {
    if !plugin_dir.is_dir() {
        return None;
    }
    let slug = plugin_dir.file_name()?.to_str()?.to_string();
    if slug.starts_with('.') {
        return None;
    }

    let manifest: Option<Value> = fs::read_to_string(plugin_dir.join("plugin.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let name = manifest
        .as_ref()
        .and_then(|v| v.get("name"))
        .and_then(Value::as_str)
        .unwrap_or(&slug)
        .to_string();
    let display_name = manifest
        .as_ref()
        .and_then(|v| v.get("displayName"))
        .and_then(Value::as_str)
        .unwrap_or(&name)
        .to_string();
    let version = manifest
        .as_ref()
        .and_then(|v| v.get("version"))
        .and_then(Value::as_str)
        .unwrap_or("0.0.0")
        .to_string();
    let description = manifest
        .as_ref()
        .and_then(|v| v.get("description"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let has_agent_hooks = plugin_dir.join("hooks.json").is_file()
        || plugin_dir.join("hooks").join("hooks.json").is_file();
    let has_mcp_servers = plugin_dir.join("mcp_config.json").is_file();
    let skill_count = count_skills_in_plugin(plugin_dir);

    let panel_dir = plugin_dir.join("sidecars").join("panel");
    let has_cli_usage = panel_dir.join("cli-usage.mjs").is_file()
        || panel_dir.join("cli-statusline.mjs").is_file();
    let has_bridge_daemon = panel_dir.join("bridge-daemon.mjs").is_file()
        || panel_dir.join("standalone.mjs").is_file();
    let html_entry = find_plugin_html_entry(plugin_dir);

    let has_top_capsule = has_cli_usage;
    let has_web_panel = has_bridge_daemon || html_entry.is_some();
    let panel_entry = if panel_dir.join("standalone.mjs").is_file() {
        Some(panel_dir.join("standalone.mjs").to_string_lossy().to_string())
    } else {
        html_entry
    };

    let slug_lower = slug.to_ascii_lowercase();
    let name_lower = name.to_ascii_lowercase();
    let is_usage_monitor = slug_lower == "usage-monitor"
        || slug_lower == "antigravity-usage-monitor"
        || name_lower == "usage-monitor"
        || (has_cli_usage && has_bridge_daemon);
    let is_core = slug_lower == "agy-toolkit";

    let mut routed_targets = Vec::new();
    if has_agent_hooks {
        routed_targets.push("Hooks".to_string());
    }
    if has_mcp_servers {
        routed_targets.push("MCP".to_string());
    }
    if skill_count > 0 {
        routed_targets.push(format!("Skills ({skill_count})"));
    }
    if has_top_capsule {
        routed_targets.push("Cápsula".to_string());
    }
    if has_web_panel {
        routed_targets.push("Painel Web".to_string());
    }

    Some(PluginInfo {
        slug,
        name,
        display_name,
        version,
        description,
        path: plugin_dir.to_string_lossy().to_string(),
        is_core,
        has_agent_hooks,
        has_mcp_servers,
        skill_count,
        has_top_capsule,
        has_web_panel,
        panel_entry,
        routed_targets,
        is_usage_monitor,
    })
}

pub fn scan_plugins_in_dir(plugins_dir: &Path) -> Vec<PluginInfo> {
    let Ok(entries) = fs::read_dir(plugins_dir) else {
        return Vec::new();
    };
    let mut list = Vec::new();
    for entry in entries.flatten() {
        if let Some(info) = inspect_plugin_dir(&entry.path()) {
            list.push(info);
        }
    }
    list.sort_by(|a, b| {
        b.is_core
            .cmp(&a.is_core)
            .then_with(|| b.is_usage_monitor.cmp(&a.is_usage_monitor))
            .then_with(|| a.slug.cmp(&b.slug))
    });
    list
}

pub fn find_usage_monitor_dir(plugins_dir: &Path) -> Option<PathBuf> {
    for candidate in ["usage-monitor", "antigravity-usage-monitor"] {
        let dir = plugins_dir.join(candidate);
        if dir.is_dir() {
            return Some(dir);
        }
    }
    scan_plugins_in_dir(plugins_dir)
        .into_iter()
        .find(|p| p.is_usage_monitor)
        .map(|p| PathBuf::from(p.path))
}

const TOOLKIT_SYNC_SUBDIRS: &[&str] = &[
    "modules",
    "skills",
    "rules",
    "claude",
    "config-templates",
    "scripts",
    "assets",
];

const TOOLKIT_SYNC_TOP_FILES: &[&str] = &[
    "hooks.json",
    "mcp_config.json",
    "plugin.json",
    "package.json",
    "README.md",
    "README.pt-BR.md",
];

static PLUGIN_UPDATE_LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> =
    std::sync::OnceLock::new();

fn plugin_update_lock() -> &'static tokio::sync::Mutex<()> {
    PLUGIN_UPDATE_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn ensure_safe_dest_dir(dst: &Path) -> Result<(), String> {
    match fs::symlink_metadata(dst) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) {
                return Err(format!(
                    "Refusing to write into symlink/junction directory: {}",
                    dst.display()
                ));
            }
            if !meta.is_dir() {
                return Err(format!(
                    "Destination path is not a directory: {}",
                    dst.display()
                ));
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(dst).map_err(|err| format!("Failed creating {}: {err}", dst.display()))
        }
        Err(e) => Err(format!("Failed inspecting {}: {e}", dst.display())),
    }
}

fn copy_dir_safe(src: &Path, dst: &Path) -> Result<(), String> {
    ensure_safe_dest_dir(dst)?;
    for entry in fs::read_dir(src).map_err(|e| format!("Failed reading {}: {e}", src.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        if name == ".git"
            || name == "node_modules"
            || name == "__pycache__"
            || name == ".pytest_cache"
            || name == "target"
        {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if is_symlink_or_reparse(&meta) {
            continue;
        }
        let target = dst.join(&name);
        if let Ok(target_meta) = fs::symlink_metadata(&target) {
            if is_symlink_or_reparse(&target_meta) {
                return Err(format!(
                    "Refusing to overwrite symlink or junction at {}",
                    target.display()
                ));
            }
            if meta.is_dir() && !target_meta.is_dir() {
                return Err(format!(
                    "Destination conflict: {} exists and is not a directory",
                    target.display()
                ));
            }
            if meta.is_file() && target_meta.is_dir() {
                return Err(format!(
                    "Destination conflict: {} exists and is a directory",
                    target.display()
                ));
            }
        }
        if meta.is_dir() {
            copy_dir_safe(&path, &target)?;
        } else if meta.is_file() {
            fs::copy(&path, &target)
                .map_err(|e| format!("Failed copying {}: {e}", path.display()))?;
        }
    }
    Ok(())
}

fn sync_core_toolkit_allowlisted_fallback(source_dir: &Path, dest_dir: &Path) -> Result<String, String> {
    ensure_safe_dest_dir(dest_dir)?;
    let canon_src = fs::canonicalize(source_dir).map_err(|e| e.to_string())?;
    let canon_dst = fs::canonicalize(dest_dir).map_err(|e| e.to_string())?;
    if canon_src == canon_dst
        || canon_dst.starts_with(&canon_src)
        || canon_src.starts_with(&canon_dst)
    {
        return Err("Refusing overlapping toolkit sync paths.".into());
    }

    for rel_file in TOOLKIT_SYNC_TOP_FILES {
        let src_file = canon_src.join(rel_file);
        let Ok(src_meta) = fs::symlink_metadata(&src_file) else {
            continue;
        };
        if is_symlink_or_reparse(&src_meta) || !src_meta.is_file() {
            continue;
        }
        let dst_file = canon_dst.join(rel_file);
        if let Ok(dst_meta) = fs::symlink_metadata(&dst_file) {
            if is_symlink_or_reparse(&dst_meta) {
                return Err(format!(
                    "Refusing to overwrite symlink or junction at {}",
                    dst_file.display()
                ));
            }
            if dst_meta.is_dir() {
                return Err(format!(
                    "Destination conflict: {} is a directory",
                    dst_file.display()
                ));
            }
        }
        fs::copy(&src_file, &dst_file)
            .map_err(|e| format!("Failed copying {}: {e}", src_file.display()))?;
    }

    for rel_dir in TOOLKIT_SYNC_SUBDIRS {
        let src_sub = canon_src.join(rel_dir);
        let Ok(src_meta) = fs::symlink_metadata(&src_sub) else {
            continue;
        };
        if is_symlink_or_reparse(&src_meta) || !src_meta.is_dir() {
            continue;
        }
        let dst_sub = canon_dst.join(rel_dir);
        copy_dir_safe(&src_sub, &dst_sub)?;
    }

    Ok("sincronizado via cópia local (allowlist)".into())
}

pub async fn install_plugin_in_dir(
    plugins_dir: &Path,
    raw_source: &str,
) -> Result<PluginInstallResult, String> {
    fs::create_dir_all(plugins_dir)
        .map_err(|e| format!("Failed creating plugins directory: {e}"))?;

    let parsed = parse_plugin_source(raw_source)?;
    match parsed {
        PluginSource::LocalDir { path, slug } => {
            let target = plugins_dir.join(&slug);
            let canon_src = fs::canonicalize(&path).map_err(|e| e.to_string())?;
            let canon_root = fs::canonicalize(plugins_dir).map_err(|e| e.to_string())?;
            if target.exists() {
                let canon_dst = fs::canonicalize(&target).map_err(|e| e.to_string())?;
                if canon_dst == canon_src {
                    let info = inspect_plugin_dir(&target)
                        .ok_or_else(|| "Failed to inspect local plugin directory.".to_string())?;
                    return Ok(PluginInstallResult {
                        ok: true,
                        plugin: info,
                        method: "existing".into(),
                        message: format!("Plugin '{slug}' already installed."),
                    });
                }
            }
            if canon_root.starts_with(&canon_src) {
                return Err("Cannot copy parent directory into plugins folder.".into());
            }
            copy_dir_safe(&canon_src, &target)?;
            let info = inspect_plugin_dir(&target)
                .ok_or_else(|| "Failed to inspect copied plugin directory.".to_string())?;
            Ok(PluginInstallResult {
                ok: true,
                plugin: info,
                method: "local_copy".into(),
                message: format!("Installed local plugin '{slug}'."),
            })
        }
        PluginSource::GitUrl { url, slug } => {
            let target = plugins_dir.join(&slug);
            let pre_existing: Vec<String> = scan_plugins_in_dir(plugins_dir)
                .into_iter()
                .map(|p| p.slug)
                .collect();

            // Attempt native `agy plugin install <url>` first so AGY hooks/MCP register cleanly.
            if let Some(agy_bin) = locate_agy_cli() {
                let mut agy_cmd = build_cli_command(&agy_bin);
                agy_cmd
                    .arg("plugin")
                    .arg("install")
                    .arg(&url)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped());

                if let Ok(Ok(output)) =
                    tokio::time::timeout(Duration::from_secs(45), agy_cmd.output()).await
                {
                    if output.status.success() {
                        if let Some(info) = inspect_plugin_dir(&target) {
                            return Ok(PluginInstallResult {
                                ok: true,
                                plugin: info,
                                method: "agy_cli".into(),
                                message: format!("Installed '{slug}' via `agy plugin install`."),
                            });
                        }
                        // `agy plugin install` may name the folder after manifest `name` (e.g. `usage-monitor`).
                        let post = scan_plugins_in_dir(plugins_dir);
                        if let Some(new_plugin) =
                            post.into_iter().find(|p| !pre_existing.contains(&p.slug))
                        {
                            let installed_slug = new_plugin.slug.clone();
                            return Ok(PluginInstallResult {
                                ok: true,
                                plugin: new_plugin,
                                method: "agy_cli".into(),
                                message: format!(
                                    "Installed '{installed_slug}' via `agy plugin install`."
                                ),
                            });
                        }
                    }
                }
            }

            if target.exists() {
                if let Some(info) = inspect_plugin_dir(&target) {
                    return Ok(PluginInstallResult {
                        ok: true,
                        plugin: info,
                        method: "existing".into(),
                        message: format!("Plugin '{slug}' is already installed."),
                    });
                }
            }

            // Fallback: shallow `git clone --depth 1 -- <url> <target>` (argument-vector safe, no shell).
            let mut git_cmd = Command::new("git");
            git_cmd
                .arg("clone")
                .arg("--depth")
                .arg("1")
                .arg("--")
                .arg(&url)
                .arg(&target)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true);
            configure_background_command(&mut git_cmd);

            let out = tokio::time::timeout(Duration::from_secs(60), git_cmd.output())
                .await
                .map_err(|_| "Timed out cloning plugin repository.".to_string())?
                .map_err(|e| format!("Failed invoking git clone: {e}"))?;

            if !out.status.success() {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(format!("git clone failed for {slug}: {stderr}"));
            }

            let info = inspect_plugin_dir(&target)
                .ok_or_else(|| "Cloned plugin directory could not be inspected.".to_string())?;
            Ok(PluginInstallResult {
                ok: true,
                plugin: info,
                method: "git_clone".into(),
                message: format!("Installed '{slug}' via git clone."),
            })
        }
    }
}

fn resolve_contained_plugin_path(plugins_dir: &Path, slug: &str) -> Result<PathBuf, String> {
    let valid_slug = validate_plugin_slug(slug)?;
    let canon_root = fs::canonicalize(plugins_dir)
        .map_err(|e| format!("Plugins directory unavailable: {e}"))?;
    let target = plugins_dir.join(&valid_slug);
    let meta = fs::symlink_metadata(&target)
        .map_err(|_| format!("Plugin '{valid_slug}' not found."))?;
    if is_symlink_or_reparse(&meta) {
        return Err("Refusing to operate on symlinked plugin path.".into());
    }
    let canon_target = fs::canonicalize(&target).map_err(|e| e.to_string())?;
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return Err("Plugin path escapes plugins directory.".into());
    }
    Ok(canon_target)
}

fn locate_toolkit_source_repo(explicit_override: Option<&Path>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = explicit_override {
        candidates.push(p.to_path_buf());
    }
    if let Some(env_src) = std::env::var_os("AGY_TOOLKIT_SOURCE_DIR") {
        if !env_src.is_empty() {
            candidates.push(PathBuf::from(env_src));
        }
    }
    #[cfg(target_os = "windows")]
    {
        candidates.push(PathBuf::from(r"C:\src\agy-toolkit"));
    }
    if let Some(home) = user_home_dir() {
        candidates.push(home.join("src").join("agy-toolkit"));
    }
    candidates.into_iter().find(|p| p.join(".git").exists() && p.join("plugin.json").is_file())
}

async fn sync_core_toolkit_via_updater(source_dir: &Path, dest_dir: &Path) -> Result<String, String> {
    let updater = source_dir
        .join("modules")
        .join("dashboard")
        .join("lib")
        .join("github_updater.mjs");
    if updater.is_file() {
        let node_bin = locate_node_cli();
        let script = r#"
import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(process.env.AGY_UPDATER_MJS).href);
const res = mod.syncToolkitToInstalledPlugin({
  sourceDir: process.env.AGY_SYNC_SRC,
  destDir: process.env.AGY_SYNC_DST,
});
process.stdout.write(JSON.stringify(res));
"#;
        let mut cmd = build_cli_command(&node_bin);
        cmd.arg("--input-type=module")
            .arg("-e")
            .arg(script)
            .env("AGY_UPDATER_MJS", &updater)
            .env("AGY_SYNC_SRC", source_dir)
            .env("AGY_SYNC_DST", dest_dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        let out = tokio::time::timeout(Duration::from_secs(30), cmd.output())
            .await
            .map_err(|_| {
                "Tempo limite (30s) ao sincronizar agy-toolkit via github_updater.mjs.".to_string()
            })?
            .map_err(|e| {
                format!(
                    "Falha ao executar Node ({}) para sincronizar agy-toolkit: {e}",
                    node_bin.display()
                )
            })?;

        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if let Ok(val) = serde_json::from_str::<Value>(stdout.trim()) {
                let copied = val.get("copiedFiles").and_then(Value::as_u64).unwrap_or(0);
                let removed = val.get("removedStale").and_then(Value::as_u64).unwrap_or(0);
                return Ok(format!(
                    "sincronizado ({copied} atualizado(s), {removed} obsoleto(s) removido(s))"
                ));
            }
            return Ok("sincronizado via github_updater.mjs".into());
        }
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let detail = if stderr.is_empty() {
            format!("exit {}", out.status)
        } else {
            stderr
        };
        return Err(format!("Falha ao sincronizar agy-toolkit: {detail}"));
    }

    // Allowlisted pure-Rust fallback ONLY when github_updater.mjs is absent (e.g. minimal fixtures)
    sync_core_toolkit_allowlisted_fallback(source_dir, dest_dir)
}

async fn update_core_toolkit_plugin(
    target: &Path,
    source_override: Option<&Path>,
) -> Result<PluginActionResult, String> {
    let source = locate_toolkit_source_repo(source_override).ok_or_else(|| {
        "Repositório Git fonte do 'agy-toolkit' não encontrado (defina AGY_TOOLKIT_SOURCE_DIR ou atualize pela aba GitHub no painel AGY Toolkit).".to_string()
    })?;

    // Check dirty status first so uncommitted edits in source repo are protected (matching github_updater.mjs)
    let mut status_cmd = Command::new("git");
    status_cmd
        .arg("-C")
        .arg(&source)
        .arg("status")
        .arg("--porcelain")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut status_cmd);

    let status_out = tokio::time::timeout(Duration::from_secs(15), status_cmd.output())
        .await
        .map_err(|_| "Tempo limite ao verificar git status do agy-toolkit.".to_string())?
        .map_err(|e| format!("Falha ao executar git status: {e}"))?;
    if !status_out.status.success() {
        let err = String::from_utf8_lossy(&status_out.stderr).trim().to_string();
        return Err(format!("git status falhou em {}: {err}", source.display()));
    }

    let dirty_lines = String::from_utf8_lossy(&status_out.stdout)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count();

    let git_summary = if dirty_lines > 0 {
        format!("worktree local com {dirty_lines} alteração(ões) (pull protegido)")
    } else {
        let mut pull_cmd = Command::new("git");
        pull_cmd
            .arg("-C")
            .arg(&source)
            .arg("pull")
            .arg("--ff-only")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        configure_background_command(&mut pull_cmd);

        let pull_out = tokio::time::timeout(Duration::from_secs(45), pull_cmd.output())
            .await
            .map_err(|_| "Tempo limite ao atualizar agy-toolkit via git pull.".to_string())?
            .map_err(|e| format!("Falha ao executar git pull: {e}"))?;

        if !pull_out.status.success() {
            let err = String::from_utf8_lossy(&pull_out.stderr).trim().to_string();
            return Err(format!("Update failed for 'agy-toolkit': {err}"));
        }
        let stdout = String::from_utf8_lossy(&pull_out.stdout).trim().to_string();
        if stdout.is_empty() {
            "git pull concluído".into()
        } else {
            stdout.lines().last().unwrap_or(&stdout).trim().to_string()
        }
    };

    let sync_summary = sync_core_toolkit_via_updater(&source, target).await?;
    Ok(PluginActionResult {
        ok: true,
        slug: "agy-toolkit".to_string(),
        message: format!("AGY Toolkit: {git_summary}; plugin {sync_summary}."),
    })
}

pub async fn update_plugin_in_dir_with_source(
    plugins_dir: &Path,
    slug: &str,
    toolkit_source_override: Option<&Path>,
) -> Result<PluginActionResult, String> {
    let _update_guard = plugin_update_lock().lock().await;
    let target = resolve_contained_plugin_path(plugins_dir, slug)?;
    if !target.join(".git").exists() {
        if slug.eq_ignore_ascii_case("agy-toolkit") {
            return update_core_toolkit_plugin(&target, toolkit_source_override).await;
        }
        return Err(format!("Plugin '{slug}' is not a Git repository."));
    }
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(&target)
        .arg("pull")
        .arg("--ff-only")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let out = tokio::time::timeout(Duration::from_secs(45), cmd.output())
        .await
        .map_err(|_| format!("Timed out updating '{slug}'."))?
        .map_err(|e| format!("Failed executing git pull: {e}"))?;

    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("Update failed for '{slug}': {err}"));
    }
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Ok(PluginActionResult {
        ok: true,
        slug: slug.to_string(),
        message: if stdout.is_empty() {
            format!("Plugin '{slug}' updated.")
        } else {
            stdout
        },
    })
}

pub async fn update_plugin_in_dir(
    plugins_dir: &Path,
    slug: &str,
) -> Result<PluginActionResult, String> {
    update_plugin_in_dir_with_source(plugins_dir, slug, None).await
}

pub fn remove_plugin_in_dir(plugins_dir: &Path, slug: &str) -> Result<PluginActionResult, String> {
    if slug.eq_ignore_ascii_case("agy-toolkit") {
        return Err("Core plugin 'agy-toolkit' cannot be removed from AGY Desktop.".into());
    }
    let target = resolve_contained_plugin_path(plugins_dir, slug)?;
    fs::remove_dir_all(&target).map_err(|e| format!("Failed removing plugin '{slug}': {e}"))?;
    Ok(PluginActionResult {
        ok: true,
        slug: slug.to_string(),
        message: format!("Removed plugin '{slug}'."),
    })
}

// =========================================================================
// First-Class Antigravity Usage Monitor Telemetry (Zero-Quota 3-Tier Poller)
// =========================================================================

fn clamp_pct(v: f64) -> f64 {
    (v.clamp(0.0, 100.0) * 10.0).round() / 10.0
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn format_raw_summary(t: &UsageMonitorTelemetry) -> String {
    let mut parts = Vec::new();
    if let Some(tps) = t.tokens_per_sec {
        parts.push(format!("{tps:.1} t/s"));
    }
    if let Some(ttft) = t.ttft_sec {
        parts.push(format!("TTFT {ttft:.1}s"));
    }
    if let Some(q5) = t.quota_5h_pct {
        parts.push(format!("5h {q5:.0}%"));
    }
    if let Some(qw) = t.quota_weekly_pct {
        parts.push(format!("Sem {qw:.0}%"));
    }
    if parts.is_empty() {
        "Usage Monitor ativo".into()
    } else {
        parts.join(" | ")
    }
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn ms_to_iso_utc(v: Option<&Value>) -> Option<String> {
    let ms = v.and_then(|x| {
        x.as_u64()
            .or_else(|| x.as_f64().filter(|f| *f > 0.0).map(|f| f as u64))
    })?;
    if ms == 0 {
        return None;
    }
    Some(unix_secs_to_iso_utc(ms / 1000))
}

fn parse_quota_pool_value(p: &Value) -> UsageQuotaPool {
    let pool_key = non_empty_str(p.get("poolKey").or_else(|| p.get("family")))
        .unwrap_or_else(|| "Gemini".into());
    let pool_label = non_empty_str(p.get("poolLabel")).unwrap_or_else(|| pool_key.clone());

    let rem_5h = p
        .get("remainingPct")
        .or_else(|| p.get("remaining5hPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let used_5h = p
        .get("usedPct")
        .and_then(Value::as_f64)
        .map(clamp_pct)
        .or_else(|| rem_5h.map(|r| clamp_pct(100.0 - r)));
    let rem_5h = rem_5h.or_else(|| used_5h.map(|u| clamp_pct(100.0 - u)));

    let rem_weekly = p
        .get("weeklyRemainingPct")
        .or_else(|| p.get("remainingWeeklyPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let used_weekly = p
        .get("weeklyUsedPct")
        .and_then(Value::as_f64)
        .map(clamp_pct)
        .or_else(|| rem_weekly.map(|r| clamp_pct(100.0 - r)));
    let rem_weekly = rem_weekly.or_else(|| used_weekly.map(|u| clamp_pct(100.0 - u)));

    let reset_5h_at = non_empty_str(p.get("resetTime").or_else(|| p.get("reset5h")))
        .or_else(|| ms_to_iso_utc(p.get("reset5hMs")));
    let reset_weekly_at = non_empty_str(p.get("weeklyResetTime").or_else(|| p.get("resetWeekly")))
        .or_else(|| ms_to_iso_utc(p.get("resetWeeklyMs")));

    UsageQuotaPool {
        pool_key,
        pool_label,
        quota_5h_pct: used_5h,
        quota_weekly_pct: used_weekly,
        quota_5h_remaining_pct: rem_5h,
        quota_weekly_remaining_pct: rem_weekly,
        reset_5h_at,
        reset_weekly_at,
    }
}

fn parse_quota_pools(quotas: Option<&Value>) -> Vec<UsageQuotaPool> {
    quotas
        .and_then(|q| q.get("pools"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().map(parse_quota_pool_value).collect())
        .unwrap_or_default()
}

fn select_primary_quota_pool(
    pools: &[UsageQuotaPool],
    explicit_active: Option<&UsageQuotaPool>,
) -> Option<UsageQuotaPool> {
    if let Some(active) = explicit_active {
        if active.quota_5h_pct.is_some() || active.quota_weekly_pct.is_some() {
            return Some(active.clone());
        }
    }
    if let Some(gemini) = pools.iter().find(|p| {
        p.pool_key.eq_ignore_ascii_case("gemini")
            && (p.quota_5h_pct.is_some() || p.quota_weekly_pct.is_some())
    }) {
        return Some(gemini.clone());
    }
    if let Some(with_5h) = pools.iter().find(|p| p.quota_5h_pct.is_some()) {
        return Some(with_5h.clone());
    }
    pools
        .iter()
        .find(|p| p.quota_weekly_pct.is_some())
        .cloned()
        .or_else(|| explicit_active.cloned())
}

fn apply_quota_fields(
    tele: &mut UsageMonitorTelemetry,
    quotas: Option<&Value>,
    fallback_auto_rem: Option<f64>,
) {
    let pools = parse_quota_pools(quotas);
    let explicit_active = quotas
        .and_then(|q| q.get("activePool"))
        .filter(|v| v.is_object())
        .map(parse_quota_pool_value);
    let chosen = select_primary_quota_pool(&pools, explicit_active.as_ref());

    tele.pools = pools;
    tele.quota_is_stale = quotas
        .and_then(|q| {
            q.get("meta")
                .and_then(|m| m.get("isStale"))
                .or_else(|| q.get("isStale"))
        })
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if let Some(pool) = chosen {
        tele.active_pool = Some(pool.pool_label.clone());
        tele.quota_5h_pct = pool.quota_5h_pct;
        tele.quota_5h_remaining_pct = pool.quota_5h_remaining_pct;
        tele.quota_weekly_pct = pool.quota_weekly_pct;
        tele.quota_weekly_remaining_pct = pool.quota_weekly_remaining_pct;
        tele.quota_5h_reset_at = pool.reset_5h_at;
        tele.quota_weekly_reset_at = pool.reset_weekly_at;
    }

    if let Some(weekly) = quotas.and_then(|q| q.get("weekly")).filter(|v| v.is_object()) {
        if tele.quota_weekly_remaining_pct.is_none() && tele.quota_weekly_pct.is_none() {
            let rem = weekly.get("remainingPct").and_then(Value::as_f64).map(clamp_pct);
            let used = weekly
                .get("usedPct")
                .and_then(Value::as_f64)
                .map(clamp_pct)
                .or_else(|| rem.map(|r| clamp_pct(100.0 - r)));
            let rem = rem.or_else(|| used.map(|u| clamp_pct(100.0 - u)));
            tele.quota_weekly_pct = used;
            tele.quota_weekly_remaining_pct = rem;
        }
        if tele.quota_weekly_reset_at.is_none() {
            tele.quota_weekly_reset_at = non_empty_str(weekly.get("resetTime"));
        }
        if tele.active_pool.is_none() {
            tele.active_pool = non_empty_str(weekly.get("poolFamily"));
        }
    }

    if tele.quota_5h_pct.is_none() {
        if let Some(rem) = fallback_auto_rem.map(clamp_pct) {
            tele.quota_5h_remaining_pct = Some(rem);
            tele.quota_5h_pct = Some(clamp_pct(100.0 - rem));
        }
    }
}

fn merge_quotas_if_missing(tele: &mut UsageMonitorTelemetry, donor: &UsageMonitorTelemetry) {
    if tele.quota_5h_pct.is_none() {
        tele.quota_5h_pct = donor.quota_5h_pct;
        tele.quota_5h_remaining_pct = donor.quota_5h_remaining_pct;
        tele.quota_5h_reset_at = donor.quota_5h_reset_at.clone();
    }
    if tele.quota_weekly_pct.is_none() {
        tele.quota_weekly_pct = donor.quota_weekly_pct;
        tele.quota_weekly_remaining_pct = donor.quota_weekly_remaining_pct;
        tele.quota_weekly_reset_at = donor.quota_weekly_reset_at.clone();
    }
    if tele.active_pool.is_none() {
        tele.active_pool = donor.active_pool.clone();
    }
    if tele.pools.is_empty() && !donor.pools.is_empty() {
        tele.pools = donor.pools.clone();
        tele.quota_is_stale = true;
    }
    tele.raw_summary = format_raw_summary(tele);
}

/// Tier 1 parser: `~/.gemini/antigravity/sidecar_data/usage-monitor/panel/data/cli-status-snapshot.json`
pub fn parse_usage_snapshot_json(raw: &str) -> Option<UsageMonitorTelemetry> {
    let val: Value = serde_json::from_str(raw.trim()).ok()?;
    let active_sessions = val.get("runningCount").and_then(Value::as_u64).unwrap_or(0);
    let subagent_sessions = val
        .get("runningSubCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let conv = val.get("activeConversation");
    let tokens_per_sec = conv
        .and_then(|c| {
            c.get("latestTokPerSec")
                .or_else(|| c.get("lastKnownTokPerSec"))
                .or_else(|| c.get("latestStreamTokPerSec"))
        })
        .and_then(Value::as_f64)
        .map(round1);
    let avg_tokens_per_sec = conv
        .and_then(|c| c.get("avgTokPerSec"))
        .and_then(Value::as_f64)
        .map(round1);
    let ttft_sec = conv
        .and_then(|c| c.get("latestTtftSec").or_else(|| c.get("lastKnownTtftSec")))
        .and_then(Value::as_f64)
        .map(round1);
    let context_used_pct = conv
        .and_then(|c| c.get("usedPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let session_cost_usd = conv
        .and_then(|c| c.get("sessionCostUsd"))
        .and_then(Value::as_f64);
    let cache_hit_pct = conv
        .and_then(|c| c.get("latestCacheHitPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let active_model = conv.and_then(|c| {
        non_empty_str(c.get("modelDisplayName").or_else(|| c.get("model")))
    });
    let step_count = conv.and_then(|c| c.get("stepCount")).and_then(Value::as_u64);
    let session_tokens = conv.and_then(|c| c.get("totalTokens")).and_then(Value::as_u64);
    let latest_step_cost_usd = conv
        .and_then(|c| c.get("latestStepCostUsd"))
        .and_then(Value::as_f64);

    let mut telemetry = UsageMonitorTelemetry {
        installed: true,
        plugin_dir: None,
        source: "snapshot_json".into(),
        active_sessions,
        subagent_sessions,
        tokens_per_sec,
        avg_tokens_per_sec,
        ttft_sec,
        context_used_pct,
        session_cost_usd,
        cache_hit_pct,
        active_model,
        step_count,
        session_tokens,
        latest_step_cost_usd,
        updated_at: now_iso_utc(),
        ..Default::default()
    };
    apply_quota_fields(&mut telemetry, val.get("quotas"), None);
    telemetry.raw_summary = format_raw_summary(&telemetry);
    Some(telemetry)
}

/// Live HTTP panel parser: `GET http://127.0.0.1:<port>/api/telemetry`
pub fn parse_usage_api_telemetry_json(raw: &str) -> Option<UsageMonitorTelemetry> {
    let val: Value = serde_json::from_str(raw.trim()).ok()?;
    let running_arr = val.get("runningConversations").and_then(Value::as_array);
    let active_sessions = running_arr.map(|a| a.len() as u64).unwrap_or(0);
    let subagent_sessions = running_arr
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("runningSubagentCount").and_then(Value::as_u64))
                .sum()
        })
        .unwrap_or(0);

    let conv = val.get("activeConversation");
    let agg = conv.and_then(|c| c.get("aggregated")).or(conv);
    let tokens_per_sec = agg
        .and_then(|c| {
            c.get("latestTokPerSec")
                .or_else(|| c.get("lastKnownTokPerSec"))
                .or_else(|| c.get("latestStreamTokPerSec"))
        })
        .and_then(Value::as_f64)
        .map(round1);
    let avg_tokens_per_sec = agg
        .and_then(|c| c.get("avgTokPerSec"))
        .and_then(Value::as_f64)
        .map(round1);
    let ttft_sec = agg
        .and_then(|c| c.get("latestTtftSec").or_else(|| c.get("lastKnownTtftSec")))
        .and_then(Value::as_f64)
        .map(round1);
    let session_cost_usd = agg
        .and_then(|c| c.get("sessionCostUsd"))
        .and_then(Value::as_f64);
    let cache_hit_pct = agg
        .and_then(|c| c.get("latestCacheHitPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let active_model = conv.and_then(|c| {
        non_empty_str(
            c.get("modelDisplayName")
                .or_else(|| c.get("model"))
                .or_else(|| c.get("latestModel")),
        )
    });

    let context_used_pct = conv.and_then(|c| {
        c.get("usedPct").and_then(Value::as_f64).map(clamp_pct).or_else(|| {
            let ctx = c.get("context")?;
            if let Some(p) = ctx.get("usedPct").and_then(Value::as_f64) {
                return Some(clamp_pct(p));
            }
            let total = ctx.get("totalTokens").and_then(Value::as_f64)?;
            let limit = ctx
                .get("compactionLimitTokens")
                .or_else(|| ctx.get("limitTokens"))
                .and_then(Value::as_f64)
                .filter(|l| *l > 0.0)?;
            Some(clamp_pct((total / limit) * 100.0))
        })
    });

    let ai_credits = val
        .get("account")
        .and_then(|a| a.get("aiCredits"))
        .and_then(Value::as_f64);
    let step_count = conv
        .and_then(|c| c.get("stepCount"))
        .and_then(Value::as_u64);
    let session_tokens = agg
        .and_then(|c| c.get("totalTokens").or_else(|| c.get("sessionTotalTokens")))
        .and_then(Value::as_u64);
    let latest_step_cost_usd = agg
        .and_then(|c| c.get("latestStepCostUsd"))
        .and_then(Value::as_f64);

    let mut telemetry = UsageMonitorTelemetry {
        installed: true,
        plugin_dir: None,
        source: "panel_api".into(),
        active_sessions,
        subagent_sessions,
        tokens_per_sec,
        avg_tokens_per_sec,
        ttft_sec,
        context_used_pct,
        session_cost_usd,
        cache_hit_pct,
        active_model,
        ai_credits,
        step_count,
        session_tokens,
        latest_step_cost_usd,
        updated_at: now_iso_utc(),
        ..Default::default()
    };
    apply_quota_fields(&mut telemetry, val.get("quotas"), None);
    telemetry.raw_summary = format_raw_summary(&telemetry);
    Some(telemetry)
}

/// Tier 2 parser: `node sidecars/panel/cli-statusline.mjs --json`
pub fn parse_usage_statusline_json(raw: &str) -> Option<UsageMonitorTelemetry> {
    let val: Value = serde_json::from_str(raw.trim()).ok()?;
    let speed = val.get("speed");
    let tokens_per_sec = speed
        .and_then(|s| s.get("tps").or_else(|| s.get("streamTps")))
        .and_then(Value::as_f64)
        .map(round1);
    let avg_tokens_per_sec = speed
        .and_then(|s| s.get("avgTps"))
        .and_then(Value::as_f64)
        .map(round1);
    let ttft_sec = speed
        .and_then(|s| s.get("ttftSec"))
        .and_then(Value::as_f64)
        .map(round1);
    let context_used_pct = val
        .get("context")
        .and_then(|c| c.get("usedPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let session_cost_usd = val
        .get("cost")
        .and_then(|c| c.get("sessionUsd"))
        .and_then(Value::as_f64);
    let cache_hit_pct = val
        .get("cache")
        .and_then(|c| c.get("hitPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let active_model = val
        .get("model")
        .and_then(|m| non_empty_str(m.get("displayName")));

    let auto_rem = val
        .get("quotas")
        .and_then(|q| q.get("autoRemainingPct"))
        .and_then(Value::as_f64);

    let mut telemetry = UsageMonitorTelemetry {
        installed: true,
        plugin_dir: None,
        source: "cli_statusline_json".into(),
        active_sessions: val.get("runningCount").and_then(Value::as_u64).unwrap_or(0),
        subagent_sessions: val
            .get("runningSubCount")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        tokens_per_sec,
        avg_tokens_per_sec,
        ttft_sec,
        context_used_pct,
        session_cost_usd,
        cache_hit_pct,
        active_model,
        updated_at: now_iso_utc(),
        ..Default::default()
    };
    apply_quota_fields(&mut telemetry, val.get("quotas"), auto_rem);
    telemetry.raw_summary = format_raw_summary(&telemetry);
    Some(telemetry)
}

/// Tier 3a parser: `node sidecars/panel/cli-usage.mjs overview --json`
pub fn parse_usage_cli_json(raw: &str) -> Option<UsageMonitorTelemetry> {
    let val: Value = serde_json::from_str(raw.trim()).ok()?;
    let sess = val.get("session");
    let tokens_per_sec = sess
        .and_then(|s| s.get("latestTps"))
        .and_then(Value::as_f64)
        .map(round1);
    let avg_tokens_per_sec = sess
        .and_then(|s| s.get("avgTps"))
        .and_then(Value::as_f64)
        .map(round1);
    let ttft_sec = sess
        .and_then(|s| s.get("latestTtftSec").or_else(|| s.get("avgTtftSec")))
        .and_then(Value::as_f64)
        .map(round1);
    let context_used_pct = sess
        .and_then(|s| s.get("usedPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let session_cost_usd = sess
        .and_then(|s| s.get("costUsd"))
        .and_then(Value::as_f64);
    let cache_hit_pct = sess
        .and_then(|s| s.get("cacheHitPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let active_model = sess.and_then(|s| non_empty_str(s.get("model")));

    // `diagnostics.liveScannedCount` is the count of scanned ledger/PB files, NOT running sessions.
    let is_current_running = val
        .get("isCurrentSession")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        && sess
            .and_then(|s| s.get("isRunning"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

    let mut telemetry = UsageMonitorTelemetry {
        installed: true,
        plugin_dir: None,
        source: "cli_usage_json".into(),
        active_sessions: if is_current_running { 1 } else { 0 },
        subagent_sessions: sess
            .and_then(|s| s.get("subagentCount"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        tokens_per_sec,
        avg_tokens_per_sec,
        ttft_sec,
        context_used_pct,
        session_cost_usd,
        cache_hit_pct,
        active_model,
        updated_at: now_iso_utc(),
        ..Default::default()
    };
    apply_quota_fields(&mut telemetry, val.get("quotas"), None);
    telemetry.raw_summary = format_raw_summary(&telemetry);
    Some(telemetry)
}

fn parse_first_number_before(haystack: &str, needle: &str) -> Option<f64> {
    let lower = haystack.to_ascii_lowercase();
    let idx = lower.find(&needle.to_ascii_lowercase())?;
    let prefix = haystack[..idx].trim_end();
    let num_start = prefix
        .rfind(|c: char| !(c.is_ascii_digit() || c == '.'))
        .map(|i| i + 1)
        .unwrap_or(0);
    prefix[num_start..].parse::<f64>().ok()
}

fn parse_first_number_after(haystack: &str, labels: &[&str]) -> Option<f64> {
    let lower = haystack.to_ascii_lowercase();
    for label in labels {
        if let Some(idx) = lower.find(&label.to_ascii_lowercase()) {
            let after = &haystack[idx + label.len()..];
            let trimmed = after.trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '=' | '-' | '(' | '[')
            });
            let end = trimmed
                .find(|c: char| !(c.is_ascii_digit() || c == '.'))
                .unwrap_or(trimmed.len());
            if end > 0 {
                if let Ok(v) = trimmed[..end].parse::<f64>() {
                    return Some(v);
                }
            }
        }
    }
    None
}

/// Tier 3b parser: clean ANSI/text summary fallback when `--json` is unavailable.
pub fn parse_usage_text_fallback(raw: &str) -> Option<UsageMonitorTelemetry> {
    let clean = strip_ansi_codes(raw);
    if clean.trim().is_empty() {
        return None;
    }
    let tps = parse_first_number_before(&clean, "t/s")
        .or_else(|| parse_first_number_before(&clean, "tok/s"))
        .or_else(|| parse_first_number_after(&clean, &["tps"]))
        .map(round1);
    let ttft = parse_first_number_after(&clean, &["ttft"]).map(round1);
    let q5 = parse_first_number_after(&clean, &["5h used", "5h"]).map(clamp_pct);
    let qw = parse_first_number_after(&clean, &["weekly used", "weekly", "7d", "sem"]).map(clamp_pct);

    if tps.is_none() && ttft.is_none() && q5.is_none() && qw.is_none() {
        return None;
    }
    let mut telemetry = UsageMonitorTelemetry {
        installed: true,
        plugin_dir: None,
        source: "cli_text_fallback".into(),
        active_sessions: 0,
        subagent_sessions: 0,
        tokens_per_sec: tps,
        avg_tokens_per_sec: None,
        ttft_sec: ttft,
        context_used_pct: None,
        quota_5h_pct: q5,
        quota_weekly_pct: qw,
        quota_5h_remaining_pct: q5.map(|u| clamp_pct(100.0 - u)),
        quota_weekly_remaining_pct: qw.map(|u| clamp_pct(100.0 - u)),
        active_pool: None,
        session_cost_usd: None,
        raw_summary: String::new(),
        panel_url: None,
        updated_at: now_iso_utc(),
        ..Default::default()
    };
    telemetry.raw_summary = format_raw_summary(&telemetry);
    Some(telemetry)
}

fn candidate_usage_data_dirs(home_dir: &Path) -> Vec<PathBuf> {
    let gemini = home_dir.join(".gemini");
    vec![
        gemini
            .join("antigravity")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("panel")
            .join("data"),
        gemini
            .join("antigravity")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("data"),
        gemini
            .join("antigravity-ide")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("panel")
            .join("data"),
        gemini
            .join("antigravity-cli")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("panel")
            .join("data"),
        gemini
            .join("antigravity-idea")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("panel")
            .join("data"),
    ]
}

fn candidate_snapshot_files(home_dir: &Path) -> Vec<PathBuf> {
    candidate_usage_data_dirs(home_dir)
        .into_iter()
        .map(|d| d.join("cli-status-snapshot.json"))
        .collect()
}

fn resolve_snapshot_timestamp_ms(raw: &str, mtime: Option<SystemTime>) -> u64 {
    if let Ok(val) = serde_json::from_str::<Value>(raw.trim()) {
        if let Some(ms) = val.get("updatedAtMs").and_then(Value::as_u64).filter(|v| *v > 0) {
            return ms;
        }
    }
    mtime
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn read_fresh_snapshot_file(home_dir: &Path) -> Option<(UsageMonitorTelemetry, bool)> {
    let now_ms = now_unix_ms();
    let mut best: Option<(u64, UsageMonitorTelemetry)> = None;
    for path in candidate_snapshot_files(home_dir) {
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Some(tele) = parse_usage_snapshot_json(&raw) else {
            continue;
        };
        let mtime = fs::metadata(&path).ok().and_then(|m| m.modified().ok());
        let ts_ms = resolve_snapshot_timestamp_ms(&raw, mtime);
        if best.as_ref().map(|(prev_ts, _)| ts_ms > *prev_ts).unwrap_or(true) {
            best = Some((ts_ms, tele));
        }
    }
    let (ts_ms, mut telemetry) = best?;
    let age_secs = now_ms.saturating_sub(ts_ms) / 1000;
    let is_fresh = ts_ms > 0 && age_secs <= SNAPSHOT_FRESH_MAX_AGE_SECS;
    if !is_fresh {
        telemetry.quota_is_stale = true;
    }
    Some((telemetry, is_fresh))
}

/// Parse the shared `usage-monitor` plugin `settings.json` written by Antigravity.
pub fn parse_usage_settings_json(raw: &str) -> UsageMonitorConfig {
    let mut cfg = UsageMonitorConfig::default();
    let Ok(val) = serde_json::from_str::<Value>(raw.trim()) else {
        return cfg;
    };
    if let Some(b) = val.get("showTopbarMultiSession").and_then(Value::as_bool) {
        cfg.show_topbar_multi_session = b;
    }
    if let Some(s) = non_empty_str(val.get("topbarMultiSessionMode")) {
        cfg.topbar_multi_session_mode = s;
    }
    if let Some(s) = non_empty_str(val.get("multiSessionCapsuleStyle")) {
        cfg.multi_session_capsule_style = s;
    }
    if let Some(arr) = val.get("topbarCapsuleSlots").and_then(Value::as_array) {
        let slots: Vec<String> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        if !slots.is_empty() {
            cfg.topbar_capsule_slots = slots;
        }
    }
    if let Some(s) = non_empty_str(val.get("quotaDisplayMode")) {
        cfg.quota_display_mode = s;
    }
    if let Some(s) = non_empty_str(val.get("quotaResetTimeFormat")) {
        cfg.quota_reset_time_format = s;
    }
    if let Some(s) = non_empty_str(val.get("popoverWidthMode")) {
        cfg.popover_width_mode = s;
    }
    if let Some(w) = val.get("popoverWidth").and_then(Value::as_u64) {
        cfg.popover_width = w.clamp(380, 900) as u32;
    }
    if let Some(s) = non_empty_str(val.get("tokenUnitMode")) {
        cfg.token_unit_mode = s;
    }
    if let Some(s) = non_empty_str(val.get("displayCurrency")) {
        cfg.display_currency = s;
    }
    if let Some(s) = non_empty_str(val.get("language")) {
        cfg.language = s;
    }
    if let Some(s) = non_empty_str(val.get("fontScale")) {
        cfg.font_scale = s;
    }
    if let Some(s) = non_empty_str(val.get("themeAccent")) {
        cfg.theme_accent = s;
    }
    cfg
}

/// Read the exact same `settings.json` used by Antigravity's `usage-monitor` plugin.
pub fn read_usage_monitor_settings(home_dir: &Path) -> UsageMonitorConfig {
    for dir in candidate_usage_data_dirs(home_dir) {
        let settings_path = dir.join("settings.json");
        if let Ok(raw) = fs::read_to_string(settings_path) {
            return parse_usage_settings_json(&raw);
        }
    }
    UsageMonitorConfig::default()
}

/// Fast synchronous startup read (<1ms) so `CoreState` knows immediately whether Usage Monitor
/// is installed and hydrates any fresh snapshot before the async poller loop finishes its first tick.
pub fn read_initial_usage_monitor_telemetry(
    plugins_dir: &Path,
    home_dir: &Path,
) -> UsageMonitorTelemetry {
    let Some(plugin_dir) = find_usage_monitor_dir(plugins_dir) else {
        return UsageMonitorTelemetry {
            installed: false,
            source: "not_installed".into(),
            raw_summary: "Usage Monitor não instalado".into(),
            updated_at: now_iso_utc(),
            ..Default::default()
        };
    };
    let plugin_dir_str = plugin_dir.to_string_lossy().to_string();
    let cfg = Some(read_usage_monitor_settings(home_dir));
    if let Some((mut tele, is_fresh)) = read_fresh_snapshot_file(home_dir) {
        tele.plugin_dir = Some(plugin_dir_str);
        tele.config = cfg;
        if !is_fresh {
            tele.source = "snapshot_stale".into();
        }
        return tele;
    }
    UsageMonitorTelemetry {
        installed: true,
        plugin_dir: Some(plugin_dir_str),
        source: "initializing".into(),
        raw_summary: "Usage Monitor pronto".into(),
        config: cfg,
        updated_at: now_iso_utc(),
        ..Default::default()
    }
}

fn resolve_configured_standalone_port(home_dir: &Path) -> Option<u16> {
    for dir in candidate_usage_data_dirs(home_dir) {
        let settings_path = dir.join("settings.json");
        let Ok(raw) = fs::read_to_string(settings_path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if let Some(port) = val.get("standalonePort").and_then(Value::as_u64) {
            if (1024..=65535).contains(&port) {
                return Some(port as u16);
            }
        }
    }
    None
}

fn is_loopback_http_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "http" {
        return false;
    }
    matches!(
        parsed.host_str().unwrap_or_default().to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "[::1]" | "::1"
    )
}

fn candidate_live_panel_urls(cached_panel_url: Option<&str>, home_dir: &Path) -> Vec<String> {
    let mut candidate_urls = Vec::new();
    if let Some(url) = cached_panel_url.filter(|u| is_loopback_http_url(u)) {
        candidate_urls.push(url.trim_end_matches('/').to_string());
    }
    if let Some(port) = resolve_configured_standalone_port(home_dir) {
        let url = format!("http://127.0.0.1:{port}");
        if !candidate_urls.contains(&url) {
            candidate_urls.push(url);
        }
    }
    let default_url = format!("http://127.0.0.1:{DEFAULT_USAGE_PANEL_PORT}");
    if !candidate_urls.contains(&default_url) {
        candidate_urls.push(default_url);
    }
    candidate_urls
}

async fn fetch_live_panel_telemetry_from_urls(
    candidate_urls: &[String],
) -> Option<(UsageMonitorTelemetry, String)> {
    if candidate_urls.is_empty() {
        return None;
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_millis(350))
        .timeout(Duration::from_millis(900))
        .build()
        .ok()?;

    for base in candidate_urls {
        let target = format!("{base}/api/telemetry?range=today");
        let Ok(resp) = client.get(&target).send().await else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(body) = resp.text().await else {
            continue;
        };
        if let Some(tele) = parse_usage_api_telemetry_json(&body) {
            return Some((tele, base.clone()));
        }
    }
    None
}

async fn fetch_live_panel_telemetry(
    cached_panel_url: Option<&str>,
    home_dir: &Path,
) -> Option<(UsageMonitorTelemetry, String)> {
    let candidate_urls = candidate_live_panel_urls(cached_panel_url, home_dir);
    fetch_live_panel_telemetry_from_urls(&candidate_urls).await
}

/// Zero-quota multi-tier poller:
/// 1. `<1 ms` direct read of fresh `cli-status-snapshot.json`
/// 2. Live loopback HTTP `GET /api/telemetry` if the Usage Monitor panel/daemon is already running
/// 3. `node sidecars/panel/cli-statusline.mjs --json`
/// 4. `node sidecars/panel/cli-usage.mjs overview --json` (or ANSI text fallback)
pub async fn poll_usage_monitor_telemetry(
    plugins_dir: &Path,
    home_dir: &Path,
    cached_panel_url: Option<String>,
) -> UsageMonitorTelemetry {
    let Some(plugin_dir) = find_usage_monitor_dir(plugins_dir) else {
        return UsageMonitorTelemetry {
            installed: false,
            source: "not_installed".into(),
            raw_summary: "Usage Monitor não instalado".into(),
            updated_at: now_iso_utc(),
            ..Default::default()
        };
    };

    let plugin_dir_str = plugin_dir.to_string_lossy().to_string();
    let cfg = Some(read_usage_monitor_settings(home_dir));

    // Tier 1: Direct zero-CPU read of live snapshot JSON
    let stale_snapshot = match read_fresh_snapshot_file(home_dir) {
        Some((mut tele, true)) => {
            tele.plugin_dir = Some(plugin_dir_str);
            tele.panel_url = cached_panel_url;
            tele.config = cfg;
            return tele;
        }
        Some((tele, false)) => Some(tele),
        None => None,
    };

    // Tier 2: Live local panel `/api/telemetry` when already running
    if let Some((mut tele, resolved_url)) =
        fetch_live_panel_telemetry(cached_panel_url.as_deref(), home_dir).await
    {
        tele.plugin_dir = Some(plugin_dir_str);
        tele.panel_url = Some(cached_panel_url.unwrap_or(resolved_url));
        tele.config = cfg;
        if let Some(ref donor) = stale_snapshot {
            merge_quotas_if_missing(&mut tele, donor);
        }
        return tele;
    }

    // Tier 3: Fast CLI statusline JSON (~1s; skipped automatically by plugin if enableCliStatusLine == false)
    let node_bin = locate_node_cli();
    let statusline = plugin_dir
        .join("sidecars")
        .join("panel")
        .join("cli-statusline.mjs");
    if statusline.is_file() {
        let mut cmd = build_cli_command(&node_bin);
        cmd.arg(&statusline)
            .arg("--json")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());

        if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(10), cmd.output()).await {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if let Some(mut tele) = parse_usage_statusline_json(&stdout)
                .or_else(|| parse_usage_text_fallback(&stdout))
            {
                tele.plugin_dir = Some(plugin_dir_str);
                tele.panel_url = cached_panel_url;
                tele.config = cfg;
                if let Some(ref donor) = stale_snapshot {
                    merge_quotas_if_missing(&mut tele, donor);
                }
                return tele;
            }
        }
    }

    // Tier 4: `cli-usage.mjs overview --json` (works even when CLI statusLine is disabled)
    let cli_usage = plugin_dir
        .join("sidecars")
        .join("panel")
        .join("cli-usage.mjs");
    if cli_usage.is_file() {
        let mut cmd = build_cli_command(&node_bin);
        cmd.arg(&cli_usage)
            .arg("overview")
            .arg("--json")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());

        if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(20), cmd.output()).await {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if let Some(mut tele) =
                parse_usage_cli_json(&stdout).or_else(|| parse_usage_text_fallback(&stdout))
            {
                tele.plugin_dir = Some(plugin_dir_str);
                tele.panel_url = cached_panel_url;
                tele.config = cfg;
                if let Some(ref donor) = stale_snapshot {
                    merge_quotas_if_missing(&mut tele, donor);
                }
                return tele;
            }
        }
    }

    // Fallback to stale snapshot if CLI invocations timed out or returned empty
    if let Some(mut tele) = stale_snapshot {
        tele.plugin_dir = Some(plugin_dir_str);
        tele.panel_url = cached_panel_url;
        tele.source = "snapshot_stale".into();
        tele.quota_is_stale = true;
        tele.config = cfg;
        return tele;
    }

    UsageMonitorTelemetry {
        installed: true,
        plugin_dir: Some(plugin_dir_str),
        source: "installed_idle".into(),
        raw_summary: "Usage Monitor pronto".into(),
        panel_url: cached_panel_url,
        config: cfg,
        updated_at: now_iso_utc(),
        ..Default::default()
    }
}

/// Hysteresis + cooldown guard so high-quota warnings notify once without spamming every 12s.
#[derive(Default)]
pub struct QuotaAlertGuard {
    last_alert_5h_secs: u64,
    last_alert_weekly_secs: u64,
    armed_5h: bool,
    armed_weekly: bool,
}

impl QuotaAlertGuard {
    pub fn new() -> Self {
        Self {
            last_alert_5h_secs: 0,
            last_alert_weekly_secs: 0,
            armed_5h: true,
            armed_weekly: true,
        }
    }

    pub fn evaluate(&mut self, tele: &UsageMonitorTelemetry, now_secs: u64) -> Option<(String, String)> {
        if !tele.installed {
            return None;
        }
        let mut triggers = Vec::new();

        if let Some(q5) = tele.quota_5h_pct {
            if q5 < HIGH_QUOTA_RESET_HYSTERESIS_PCT {
                self.armed_5h = true;
            } else if q5 >= HIGH_QUOTA_WARN_THRESHOLD_PCT
                && (self.armed_5h
                    || now_secs.saturating_sub(self.last_alert_5h_secs) >= HIGH_QUOTA_COOLDOWN_SECS)
            {
                self.armed_5h = false;
                self.last_alert_5h_secs = now_secs;
                triggers.push(format!("Janela 5h em {q5:.0}%"));
            }
        }

        if let Some(qw) = tele.quota_weekly_pct {
            if qw < HIGH_QUOTA_RESET_HYSTERESIS_PCT {
                self.armed_weekly = true;
            } else if qw >= HIGH_QUOTA_WARN_THRESHOLD_PCT
                && (self.armed_weekly
                    || now_secs.saturating_sub(self.last_alert_weekly_secs)
                        >= HIGH_QUOTA_COOLDOWN_SECS)
            {
                self.armed_weekly = false;
                self.last_alert_weekly_secs = now_secs;
                triggers.push(format!("Cota semanal em {qw:.0}%"));
            }
        }

        if triggers.is_empty() {
            return None;
        }
        let pool = tele.active_pool.as_deref().unwrap_or("Antigravity");
        Some((
            format!("Alerta de cota · {pool}"),
            format!("{} — considere reduzir modelos pesados ou aguardar reset.", triggers.join(" e ")),
        ))
    }
}

pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_else(|_| now_unix_ms() / 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_slug_and_blocks_traversal_and_flags() {
        assert_eq!(validate_plugin_slug("usage-monitor").unwrap(), "usage-monitor");
        assert_eq!(validate_plugin_slug("agy_toolkit.v2").unwrap(), "agy_toolkit.v2");
        assert!(validate_plugin_slug("../evil").is_err());
        assert!(validate_plugin_slug("-rf").is_err());
        assert!(validate_plugin_slug("a/b").is_err());
        assert!(validate_plugin_slug("").is_err());
    }

    #[test]
    fn parses_plugin_sources_and_blocks_injection() {
        assert_eq!(
            parse_plugin_source("yuhuan-dev/antigravity-usage-monitor").unwrap(),
            PluginSource::GitUrl {
                url: "https://github.com/yuhuan-dev/antigravity-usage-monitor.git".into(),
                slug: "antigravity-usage-monitor".into(),
            }
        );
        assert_eq!(
            parse_plugin_source("https://github.com/DietrichGebert/ponytail").unwrap(),
            PluginSource::GitUrl {
                url: "https://github.com/DietrichGebert/ponytail".into(),
                slug: "ponytail".into(),
            }
        );
        assert!(parse_plugin_source("--upload-pack=calc.exe").is_err());
        assert!(parse_plugin_source("https://github.com/a/b;rm -rf /").is_err());
        assert!(parse_plugin_source("javascript:alert(1)").is_err());
    }

    #[test]
    fn detects_plugin_layers_and_routes() {
        let tmp = std::env::temp_dir().join(format!("agy_plugin_scan_{}", now_unix_ms()));
        let um = tmp.join("usage-monitor");
        fs::create_dir_all(um.join("sidecars").join("panel")).unwrap();
        fs::write(
            um.join("plugin.json"),
            r#"{"name":"usage-monitor","displayName":"Usage & Speed Monitor","version":"1.6.6","description":"Live telemetry"}"#,
        )
        .unwrap();
        fs::write(um.join("mcp_config.json"), "{}").unwrap();
        fs::write(um.join("sidecars").join("panel").join("cli-usage.mjs"), "").unwrap();
        fs::write(um.join("sidecars").join("panel").join("standalone.mjs"), "").unwrap();

        let tk = tmp.join("agy-toolkit");
        fs::create_dir_all(tk.join("skills").join("analise")).unwrap();
        fs::write(tk.join("hooks.json"), "{}").unwrap();
        fs::write(tk.join("skills").join("analise").join("SKILL.md"), "# Analise").unwrap();

        let plugins = scan_plugins_in_dir(&tmp);
        assert_eq!(plugins.len(), 2);
        assert_eq!(plugins[0].slug, "agy-toolkit");
        assert!(plugins[0].is_core);
        assert!(plugins[0].has_agent_hooks);
        assert_eq!(plugins[0].skill_count, 1);

        assert_eq!(plugins[1].slug, "usage-monitor");
        assert!(plugins[1].is_usage_monitor);
        assert!(plugins[1].has_top_capsule);
        assert!(plugins[1].has_web_panel);
        assert!(plugins[1].has_mcp_servers);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_all_usage_monitor_formats_and_quota_guard() {
        let snap = r#"{
          "updatedAtMs": 1798292612699,
          "runningCount": 5,
          "runningSubCount": 1,
          "quotas": {
            "meta": {"isStale": false},
            "activePool": {
              "poolKey": "Gemini",
              "poolLabel": "Gemini",
              "remainingPct": 80.1,
              "usedPct": 19.9,
              "resetTime": "2026-12-26T15:44:07Z"
            },
            "pools": [
              {"poolKey": "Gemini", "poolLabel": "Gemini", "remainingPct": 80.1, "usedPct": 19.9, "weeklyRemainingPct": 61.9, "weeklyUsedPct": 38.1},
              {"poolKey": "Claude & GPT", "poolLabel": "Claude & GPT", "remainingPct": 100, "usedPct": 0, "weeklyRemainingPct": 100, "weeklyUsedPct": 0}
            ],
            "weekly": {
              "poolFamily": "Gemini",
              "remainingPct": 61.9,
              "usedPct": 38.1,
              "resetTime": "2026-12-26T21:52:02Z"
            }
          },
          "activeConversation": {
            "usedPct": 68.5,
            "latestTokPerSec": 44.9,
            "avgTokPerSec": 142.7,
            "latestTtftSec": 6.22,
            "latestCacheHitPct": 86.3,
            "sessionCostUsd": 8.33
          }
        }"#;
        let t1 = parse_usage_snapshot_json(snap).expect("snapshot");
        assert_eq!(t1.active_sessions, 5);
        assert_eq!(t1.tokens_per_sec, Some(44.9));
        assert_eq!(t1.ttft_sec, Some(6.2));
        assert_eq!(t1.cache_hit_pct, Some(86.3));
        assert_eq!(t1.quota_5h_pct, Some(19.9));
        assert_eq!(t1.quota_weekly_pct, Some(38.1));
        assert_eq!(t1.quota_5h_reset_at.as_deref(), Some("2026-12-26T15:44:07Z"));
        assert_eq!(t1.quota_weekly_reset_at.as_deref(), Some("2026-12-26T21:52:02Z"));
        assert_eq!(t1.pools.len(), 2);

        let sl = r#"{
          "runningCount": 3,
          "model": {"displayName": "Gemini Neon (High)"},
          "speed": {"tps": 57.4, "avgTps": 109.5, "ttftSec": 3.59},
          "cache": {"hitPct": 91.3},
          "context": {"usedPct": 12},
          "quotas": {
            "autoRemainingPct": 40.0,
            "pools": [
              {"poolKey": "Argon", "remaining5hPct": null, "remainingWeeklyPct": 80.0},
              {"poolKey": "Gemini", "remaining5hPct": 10.0, "remainingWeeklyPct": 60.0, "reset5h": "2026-12-26T15:44:07Z"}
            ]
          }
        }"#;
        let t2 = parse_usage_statusline_json(sl).expect("statusline");
        assert_eq!(t2.tokens_per_sec, Some(57.4));
        assert_eq!(t2.active_pool.as_deref(), Some("Gemini"));
        assert_eq!(t2.active_model.as_deref(), Some("Gemini Neon (High)"));
        assert_eq!(t2.cache_hit_pct, Some(91.3));
        assert_eq!(t2.quota_5h_pct, Some(90.0));
        assert_eq!(t2.quota_weekly_pct, Some(40.0));
        assert_eq!(t2.quota_5h_reset_at.as_deref(), Some("2026-12-26T15:44:07Z"));

        // cli-usage overview --json must NOT report diagnostics.liveScannedCount (30) as active_sessions
        let cli_json = r#"{
          "isCurrentSession": false,
          "session": {
            "model": "neon-4-xhigh",
            "subagentCount": 6,
            "cacheHitPct": 74.1,
            "latestTps": 114.9,
            "avgTps": 133.7,
            "latestTtftSec": 4.43,
            "costUsd": 2.99,
            "usedPct": 32.5
          },
          "quotas": {
            "isStale": false,
            "pools": [
              {"poolKey": "Gemini", "remaining5hPct": 88, "remainingWeeklyPct": 45, "reset5hMs": 1798299847000, "resetWeeklyMs": 1798321922000}
            ]
          },
          "diagnostics": {"liveScannedCount": 30}
        }"#;
        let t_cli = parse_usage_cli_json(cli_json).expect("cli overview");
        assert_eq!(t_cli.active_sessions, 0);
        assert_eq!(t_cli.subagent_sessions, 6);
        assert_eq!(t_cli.active_model.as_deref(), Some("neon-4-xhigh"));
        assert_eq!(t_cli.quota_5h_pct, Some(12.0));
        assert_eq!(t_cli.quota_weekly_pct, Some(55.0));
        assert_eq!(t_cli.quota_5h_reset_at.as_deref(), Some("2026-12-26T15:44:07Z"));
        assert_eq!(t_cli.quota_weekly_reset_at.as_deref(), Some("2026-12-26T21:52:02Z"));

        let api_json = r#"{
          "account": {"aiCredits": 1250},
          "runningConversations": [
            {"cascadeId": "a", "runningSubagentCount": 2},
            {"cascadeId": "b", "runningSubagentCount": 1}
          ],
          "activeConversation": {
            "modelDisplayName": "Gemini Neon",
            "latestTokPerSec": 77.9,
            "avgTokPerSec": 105.1,
            "latestTtftSec": 5.63,
            "latestCacheHitPct": 86.3,
            "sessionCostUsd": 0.51,
            "context": {"totalTokens": 51200, "compactionLimitTokens": 512000}
          },
          "quotas": {
            "meta": {"isStale": false},
            "activePool": {"poolKey": "Gemini", "remainingPct": 86.0, "usedPct": 14.0, "weeklyRemainingPct": 44.5, "weeklyUsedPct": 55.5}
          }
        }"#;
        let t_api = parse_usage_api_telemetry_json(api_json).expect("api telemetry");
        assert_eq!(t_api.source, "panel_api");
        assert_eq!(t_api.active_sessions, 2);
        assert_eq!(t_api.subagent_sessions, 3);
        assert_eq!(t_api.ai_credits, Some(1250.0));
        assert_eq!(t_api.context_used_pct, Some(10.0));
        assert_eq!(t_api.quota_5h_pct, Some(14.0));
        assert_eq!(t_api.quota_weekly_pct, Some(55.5));

        let ansi_txt = "\x1b[36m38.4 t/s\x1b[0m | TTFT: 2.7s | 5h: 88% | Weekly: 42%";
        let t3 = parse_usage_text_fallback(ansi_txt).expect("text fallback");
        assert_eq!(t3.tokens_per_sec, Some(38.4));
        assert_eq!(t3.ttft_sec, Some(2.7));
        assert_eq!(t3.quota_5h_pct, Some(88.0));
        assert_eq!(t3.quota_weekly_pct, Some(42.0));

        let mut guard = QuotaAlertGuard::new();
        assert!(guard.evaluate(&t1, 1000).is_none());
        assert!(guard.evaluate(&t2, 1010).is_some());
        // Cooldown prevents spamming on the very next 12s poll
        assert!(guard.evaluate(&t2, 1022).is_none());
        // After cooldown elapses, re-notifies if still >= 85%
        assert!(guard.evaluate(&t2, 2000).is_some());
    }

    #[test]
    fn reads_initial_usage_monitor_snapshot_and_legacy_path() {
        let tmp = std::env::temp_dir().join(format!("agy_um_init_{}", now_unix_ms()));
        let plugins_dir = tmp.join("plugins");
        let um_dir = plugins_dir.join("usage-monitor");
        let home_dir = tmp.join("home");
        let legacy_data = home_dir
            .join(".gemini")
            .join("antigravity")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("data");
        fs::create_dir_all(&um_dir).unwrap();
        fs::create_dir_all(&legacy_data).unwrap();
        fs::write(um_dir.join("plugin.json"), r#"{"name":"usage-monitor"}"#).unwrap();
        let fresh_ms = now_unix_ms();
        fs::write(
            legacy_data.join("cli-status-snapshot.json"),
            format!(
                r#"{{"updatedAtMs":{fresh_ms},"runningCount":2,"quotas":{{"activePool":{{"poolKey":"Gemini","remainingPct":75,"usedPct":25,"weeklyRemainingPct":50,"weeklyUsedPct":50}}}},"activeConversation":{{"latestTokPerSec":62.5,"latestTtftSec":1.8}}}}"#
            ),
        )
        .unwrap();

        let init = read_initial_usage_monitor_telemetry(&plugins_dir, &home_dir);
        assert!(init.installed);
        assert_eq!(init.source, "snapshot_json");
        assert_eq!(init.active_sessions, 2);
        assert_eq!(init.tokens_per_sec, Some(62.5));
        assert_eq!(init.quota_5h_pct, Some(25.0));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn updates_non_git_core_agy_toolkit_via_source_pull_and_sync_while_blocking_other_non_git_plugins() {
        let tmp = std::env::temp_dir().join(format!("agy_core_upd_{}", now_unix_ms()));
        let remote = tmp.join("remote.git");
        let source = tmp.join("source-toolkit");
        let plugins_dir = tmp.join("plugins");
        let installed_tk = plugins_dir.join("agy-toolkit");
        let installed_other = plugins_dir.join("other-plugin");
        fs::create_dir_all(&installed_tk).unwrap();
        fs::create_dir_all(&installed_other).unwrap();

        // Helper to run git synchronously in tests
        let run_git = |cwd: &Path, args: &[&str]| {
            let mut c = std::process::Command::new("git");
            c.arg("-C").arg(cwd).args(args);
            let out = c.output().expect("git should run");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };

        fs::create_dir_all(&remote).unwrap();
        run_git(&remote, &["init", "--bare"]);
        let clone_out = std::process::Command::new("git")
            .args([
                "clone",
                remote.to_str().unwrap(),
                source.to_str().unwrap(),
            ])
            .output()
            .unwrap();
        assert!(clone_out.status.success());
        run_git(&source, &["config", "user.email", "test@agy.local"]);
        run_git(&source, &["config", "user.name", "AGY Test"]);
        fs::write(
            source.join("plugin.json"),
            r#"{"name":"agy-toolkit","version":"2.1.0"}"#,
        )
        .unwrap();
        run_git(&source, &["add", "."]);
        run_git(&source, &["commit", "-m", "init"]);
        run_git(&source, &["push", "-u", "origin", "HEAD"]);

        // Installed agy-toolkit has NO .git and older version
        fs::write(
            installed_tk.join("plugin.json"),
            r#"{"name":"agy-toolkit","version":"2.0.0"}"#,
        )
        .unwrap();
        fs::write(
            installed_other.join("plugin.json"),
            r#"{"name":"other-plugin","version":"1.0.0"}"#,
        )
        .unwrap();

        // 1) Non-core non-git plugin still returns not-a-git-repo error
        let other_err = update_plugin_in_dir_with_source(&plugins_dir, "other-plugin", Some(&source))
            .await
            .unwrap_err();
        assert!(other_err.contains("not a Git repository"));

        // 2) Clean source repo pulls & syncs non-git core agy-toolkit
        let res = update_plugin_in_dir_with_source(&plugins_dir, "agy-toolkit", Some(&source))
            .await
            .expect("core agy-toolkit update should succeed");
        assert!(res.ok);
        assert_eq!(res.slug, "agy-toolkit");
        assert!(fs::read_to_string(installed_tk.join("plugin.json"))
            .unwrap()
            .contains("2.1.0"));

        // 3) Dirty source repo protects worktree (skips git pull) and still syncs allowlisted files only
        fs::write(
            source.join("plugin.json"),
            r#"{"name":"agy-toolkit","version":"2.2.0-dirty"}"#,
        )
        .unwrap();
        fs::write(source.join(".env"), "SECRET_KEY=must-not-copy").unwrap();
        fs::create_dir_all(source.join("modules").join("demo")).unwrap();
        fs::write(
            source.join("modules").join("demo").join("ok.mjs"),
            "export const ok = true;\n",
        )
        .unwrap();
        let dirty_res = update_plugin_in_dir_with_source(&plugins_dir, "agy-toolkit", Some(&source))
            .await
            .expect("dirty core agy-toolkit sync should succeed without clobbering");
        assert!(dirty_res.ok);
        assert!(dirty_res.message.contains("pull protegido"));
        assert!(fs::read_to_string(installed_tk.join("plugin.json"))
            .unwrap()
            .contains("2.2.0-dirty"));
        assert!(installed_tk.join("modules").join("demo").join("ok.mjs").is_file());
        assert!(
            !installed_tk.join(".env").exists(),
            "allowlisted fallback must NEVER copy non-allowlisted files like .env"
        );

        // 4) If github_updater.mjs exists and fails, sync MUST return Err (no silent fallthrough)
        let updater_dir = source.join("modules").join("dashboard").join("lib");
        fs::create_dir_all(&updater_dir).unwrap();
        fs::write(
            updater_dir.join("github_updater.mjs"),
            "export function syncToolkitToInstalledPlugin() { throw new Error('boom-updater'); }\n",
        )
        .unwrap();
        let fail_err = update_plugin_in_dir_with_source(&plugins_dir, "agy-toolkit", Some(&source))
            .await
            .unwrap_err();
        assert!(
            fail_err.contains("boom-updater") || fail_err.contains("Falha ao sincronizar"),
            "updater failure must propagate as Err instead of silent fallback: {fail_err}"
        );

        // 5) copy_dir_safe rejects destination symlink/junction traversal
        #[cfg(target_os = "windows")]
        {
            let outside_dir = tmp.join("outside_secret");
            fs::create_dir_all(&outside_dir).unwrap();
            let dst_root = tmp.join("dst_junction_test");
            fs::create_dir_all(&dst_root).unwrap();
            let junc = dst_root.join("modules");
            let mkj = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&junc)
                .arg(&outside_dir)
                .output()
                .unwrap();
            if mkj.status.success() {
                let err = sync_core_toolkit_allowlisted_fallback(&source, &dst_root)
                    .expect_err("must reject destination junction");
                assert!(
                    err.contains("symlink") || err.contains("junction"),
                    "unexpected error: {err}"
                );
                let _ = fs::remove_dir(&junc);
            }
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn probes_default_8787_and_live_panel_api_candidates() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let tmp = std::env::temp_dir().join(format!("agy_um_urls_{}", now_unix_ms()));
        let home_empty = tmp.join("home_empty");
        fs::create_dir_all(&home_empty).unwrap();

        // 1) Even with no cached_panel_url and no settings.json, default 8787 is always probed
        assert_eq!(
            candidate_live_panel_urls(None, &home_empty),
            vec!["http://127.0.0.1:8787".to_string()]
        );

        // 2) Configured standalonePort precedes default 8787 without duplicating when equal
        let data_dir = home_empty
            .join(".gemini")
            .join("antigravity")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("panel")
            .join("data");
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(data_dir.join("settings.json"), r#"{"standalonePort": 9191}"#).unwrap();
        assert_eq!(
            candidate_live_panel_urls(Some("http://127.0.0.1:4900/"), &home_empty),
            vec![
                "http://127.0.0.1:4900".to_string(),
                "http://127.0.0.1:9191".to_string(),
                "http://127.0.0.1:8787".to_string(),
            ]
        );

        // 3) Live loopback /api/telemetry probe succeeds on ephemeral mock server
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"runningConversations":[{"cascadeId":"c1","runningSubagentCount":1}],"activeConversation":{"latestTokPerSec":68.4,"latestTtftSec":1.9},"quotas":{"activePool":{"poolKey":"Gemini","remainingPct":82.0,"usedPct":18.0,"weeklyRemainingPct":55.0,"weeklyUsedPct":45.0}}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        let urls = vec![format!("http://127.0.0.1:{port}")];
        let (tele, resolved) = fetch_live_panel_telemetry_from_urls(&urls)
            .await
            .expect("live telemetry probe should succeed");
        assert_eq!(resolved, format!("http://127.0.0.1:{port}"));
        assert_eq!(tele.source, "panel_api");
        assert_eq!(tele.active_sessions, 1);
        assert_eq!(tele.tokens_per_sec, Some(68.4));
        assert_eq!(tele.quota_5h_pct, Some(18.0));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_shared_usage_monitor_settings_and_extended_snapshot() {
        let tmp = std::env::temp_dir().join(format!("agy_um_cfg_{}", now_unix_ms()));
        let data_dir = tmp
            .join(".gemini")
            .join("antigravity")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("panel")
            .join("data");
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(
            data_dir.join("settings.json"),
            r#"{
              "showTopbarMultiSession": true,
              "topbarMultiSessionMode": "show",
              "multiSessionCapsuleStyle": "full",
              "topbarCapsuleSlots": ["tps", "session_tokens", "context", "session_cost", "gemini_quota"],
              "quotaDisplayMode": "remaining",
              "quotaResetTimeFormat": "relative",
              "popoverWidthMode": "fixed",
              "popoverWidth": 580,
              "fontScale": "lg",
              "themeAccent": "host"
            }"#,
        )
        .unwrap();

        let cfg = read_usage_monitor_settings(&tmp);
        assert!(cfg.show_topbar_multi_session);
        assert_eq!(cfg.topbar_capsule_slots.len(), 5);
        assert_eq!(cfg.topbar_capsule_slots[0], "tps");
        assert_eq!(cfg.topbar_capsule_slots[4], "gemini_quota");
        assert_eq!(cfg.quota_display_mode, "remaining");
        assert_eq!(cfg.popover_width_mode, "fixed");
        assert_eq!(cfg.popover_width, 580);
        assert_eq!(cfg.font_scale, "lg");

        // Snapshot extended fields (exact Antigravity parity)
        let snap = r#"{
          "updatedAtMs": 1798310165748,
          "runningCount": 2,
          "activeConversation": {
            "stepCount": 11,
            "totalTokens": 1425119,
            "latestStepCostUsd": 0.0981,
            "sessionCostUsd": 1.07,
            "usedPct": 34.9,
            "latestTokPerSec": 144.9,
            "avgTokPerSec": 120.9,
            "latestTtftSec": 4.425
          }
        }"#;
        let t = parse_usage_snapshot_json(snap).expect("extended snapshot");
        assert_eq!(t.active_sessions, 2);
        assert_eq!(t.step_count, Some(11));
        assert_eq!(t.session_tokens, Some(1425119));
        assert_eq!(t.latest_step_cost_usd, Some(0.0981));
        assert_eq!(t.session_cost_usd, Some(1.07));
        assert_eq!(t.context_used_pct, Some(34.9));

        // Invalid JSON falls back cleanly to defaults
        let def = parse_usage_settings_json("{not json");
        assert!(def.show_topbar_multi_session);
        assert_eq!(def.popover_width_mode, "auto");

        let _ = fs::remove_dir_all(&tmp);
    }
}
