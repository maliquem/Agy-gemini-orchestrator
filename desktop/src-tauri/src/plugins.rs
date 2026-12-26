use crate::services::{build_cli_command, configure_background_command, locate_agy_cli, locate_node_cli, strip_ansi_codes};
use crate::telemetry::{now_iso_utc, now_unix_ms, user_home_dir};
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

fn copy_dir_safe(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("Failed creating {}: {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("Failed reading {}: {e}", src.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        if name == ".git" || name == "node_modules" || name == "target" {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            continue;
        }
        let target = dst.join(&name);
        if meta.is_dir() {
            copy_dir_safe(&path, &target)?;
        } else if meta.is_file() {
            fs::copy(&path, &target)
                .map_err(|e| format!("Failed copying {}: {e}", path.display()))?;
        }
    }
    Ok(())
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
    if meta.file_type().is_symlink() {
        return Err("Refusing to operate on symlinked plugin path.".into());
    }
    let canon_target = fs::canonicalize(&target).map_err(|e| e.to_string())?;
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return Err("Plugin path escapes plugins directory.".into());
    }
    Ok(canon_target)
}

pub async fn update_plugin_in_dir(
    plugins_dir: &Path,
    slug: &str,
) -> Result<PluginActionResult, String> {
    let target = resolve_contained_plugin_path(plugins_dir, slug)?;
    if !target.join(".git").exists() {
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
        .and_then(|c| c.get("latestTokPerSec").or_else(|| c.get("lastKnownTokPerSec")))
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

    let active_pool = val
        .get("quotas")
        .and_then(|q| q.get("activePool"))
        .or_else(|| {
            val.get("quotas")
                .and_then(|q| q.get("pools"))
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
        });

    let active_pool_name = active_pool
        .and_then(|p| p.get("poolLabel").or_else(|| p.get("poolKey")))
        .and_then(Value::as_str)
        .map(str::to_string);

    let quota_5h_remaining = active_pool
        .and_then(|p| p.get("remainingPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let quota_5h_used = active_pool
        .and_then(|p| p.get("usedPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct)
        .or_else(|| quota_5h_remaining.map(|r| clamp_pct(100.0 - r)));

    let quota_weekly_remaining = active_pool
        .and_then(|p| p.get("weeklyRemainingPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let quota_weekly_used = active_pool
        .and_then(|p| p.get("weeklyUsedPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct)
        .or_else(|| quota_weekly_remaining.map(|r| clamp_pct(100.0 - r)));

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
        quota_5h_pct: quota_5h_used,
        quota_weekly_pct: quota_weekly_used,
        quota_5h_remaining_pct: quota_5h_remaining,
        quota_weekly_remaining_pct: quota_weekly_remaining,
        active_pool: active_pool_name,
        session_cost_usd,
        raw_summary: String::new(),
        panel_url: None,
        updated_at: now_iso_utc(),
    };
    telemetry.raw_summary = format_raw_summary(&telemetry);
    Some(telemetry)
}

/// Tier 2 parser: `node sidecars/panel/cli-statusline.mjs --json`
pub fn parse_usage_statusline_json(raw: &str) -> Option<UsageMonitorTelemetry> {
    let val: Value = serde_json::from_str(raw.trim()).ok()?;
    let speed = val.get("speed");
    let tokens_per_sec = speed
        .and_then(|s| s.get("tps"))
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

    let pool = val
        .get("quotas")
        .and_then(|q| q.get("pools"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.first());

    let active_pool = pool
        .and_then(|p| p.get("poolKey"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let rem_5h = pool
        .and_then(|p| p.get("remaining5hPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let rem_weekly = pool
        .and_then(|p| p.get("remainingWeeklyPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);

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
        quota_5h_pct: rem_5h.map(|r| clamp_pct(100.0 - r)),
        quota_weekly_pct: rem_weekly.map(|r| clamp_pct(100.0 - r)),
        quota_5h_remaining_pct: rem_5h,
        quota_weekly_remaining_pct: rem_weekly,
        active_pool,
        session_cost_usd,
        raw_summary: String::new(),
        panel_url: None,
        updated_at: now_iso_utc(),
    };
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

    let pool = val
        .get("quotas")
        .and_then(|q| q.get("pools"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.first());
    let active_pool = pool
        .and_then(|p| p.get("poolKey"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let rem_5h = pool
        .and_then(|p| p.get("remaining5hPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);
    let rem_weekly = pool
        .and_then(|p| p.get("remainingWeeklyPct"))
        .and_then(Value::as_f64)
        .map(clamp_pct);

    let mut telemetry = UsageMonitorTelemetry {
        installed: true,
        plugin_dir: None,
        source: "cli_usage_json".into(),
        active_sessions: val
            .get("diagnostics")
            .and_then(|d| d.get("liveScannedCount"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        subagent_sessions: sess
            .and_then(|s| s.get("subagentCount"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        tokens_per_sec,
        avg_tokens_per_sec,
        ttft_sec,
        context_used_pct,
        quota_5h_pct: rem_5h.map(|r| clamp_pct(100.0 - r)),
        quota_weekly_pct: rem_weekly.map(|r| clamp_pct(100.0 - r)),
        quota_5h_remaining_pct: rem_5h,
        quota_weekly_remaining_pct: rem_weekly,
        active_pool,
        session_cost_usd,
        raw_summary: String::new(),
        panel_url: None,
        updated_at: now_iso_utc(),
    };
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
    };
    telemetry.raw_summary = format_raw_summary(&telemetry);
    Some(telemetry)
}

fn candidate_snapshot_files(home_dir: &Path) -> Vec<PathBuf> {
    let gemini = home_dir.join(".gemini");
    vec![
        gemini
            .join("antigravity")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("panel")
            .join("data")
            .join("cli-status-snapshot.json"),
        gemini
            .join("antigravity-ide")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("panel")
            .join("data")
            .join("cli-status-snapshot.json"),
        gemini
            .join("antigravity-cli")
            .join("sidecar_data")
            .join("usage-monitor")
            .join("panel")
            .join("data")
            .join("cli-status-snapshot.json"),
    ]
}

fn read_fresh_snapshot_file(home_dir: &Path) -> Option<(UsageMonitorTelemetry, bool)> {
    let mut newest: Option<(SystemTime, PathBuf)> = None;
    for path in candidate_snapshot_files(home_dir) {
        if let Ok(meta) = fs::metadata(&path) {
            if let Ok(mtime) = meta.modified() {
                if newest.as_ref().map(|(t, _)| mtime > *t).unwrap_or(true) {
                    newest = Some((mtime, path));
                }
            }
        }
    }
    let (mtime, path) = newest?;
    let age_secs = SystemTime::now()
        .duration_since(mtime)
        .map(|d| d.as_secs())
        .unwrap_or(u64::MAX);
    let raw = fs::read_to_string(&path).ok()?;
    let telemetry = parse_usage_snapshot_json(&raw)?;
    Some((telemetry, age_secs <= SNAPSHOT_FRESH_MAX_AGE_SECS))
}

/// Zero-quota 3-tier poller:
/// 1. `<1 ms` direct read of fresh `cli-status-snapshot.json`
/// 2. `node sidecars/panel/cli-statusline.mjs --json`
/// 3. `node sidecars/panel/cli-usage.mjs overview --json` (or ANSI text fallback)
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

    // Tier 1: Direct zero-CPU read of live snapshot JSON
    let stale_snapshot = match read_fresh_snapshot_file(home_dir) {
        Some((mut tele, true)) => {
            tele.plugin_dir = Some(plugin_dir_str);
            tele.panel_url = cached_panel_url;
            return tele;
        }
        Some((tele, false)) => Some(tele),
        None => None,
    };

    // Tier 2: Fast CLI statusline JSON (~1s)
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
                return tele;
            }
        }
    }

    // Tier 3: `cli-usage.mjs overview --json` (or text fallback)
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
                return tele;
            }
        }
    }

    // Fallback to stale snapshot if CLI invocations timed out or returned empty
    if let Some(mut tele) = stale_snapshot {
        tele.plugin_dir = Some(plugin_dir_str);
        tele.panel_url = cached_panel_url;
        tele.source = "snapshot_stale".into();
        return tele;
    }

    UsageMonitorTelemetry {
        installed: true,
        plugin_dir: Some(plugin_dir_str),
        source: "installed_idle".into(),
        raw_summary: "Usage Monitor pronto".into(),
        panel_url: cached_panel_url,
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
          "runningCount": 5,
          "runningSubCount": 1,
          "quotas": {
            "activePool": {
              "poolLabel": "Gemini",
              "remainingPct": 80.1,
              "usedPct": 19.9,
              "weeklyRemainingPct": 61.9,
              "weeklyUsedPct": 38.1
            }
          },
          "activeConversation": {
            "usedPct": 68.5,
            "latestTokPerSec": 44.9,
            "avgTokPerSec": 142.7,
            "latestTtftSec": 6.22,
            "sessionCostUsd": 8.33
          }
        }"#;
        let t1 = parse_usage_snapshot_json(snap).expect("snapshot");
        assert_eq!(t1.active_sessions, 5);
        assert_eq!(t1.tokens_per_sec, Some(44.9));
        assert_eq!(t1.ttft_sec, Some(6.2));
        assert_eq!(t1.quota_5h_pct, Some(19.9));
        assert_eq!(t1.quota_weekly_pct, Some(38.1));

        let sl = r#"{
          "runningCount": 3,
          "speed": {"tps": 57.4, "avgTps": 109.5, "ttftSec": 3.59},
          "context": {"usedPct": 12},
          "quotas": {"pools": [{"poolKey": "Gemini", "remaining5hPct": 10.0, "remainingWeeklyPct": 60.0}]}
        }"#;
        let t2 = parse_usage_statusline_json(sl).expect("statusline");
        assert_eq!(t2.tokens_per_sec, Some(57.4));
        assert_eq!(t2.quota_5h_pct, Some(90.0));
        assert_eq!(t2.quota_weekly_pct, Some(40.0));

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
}
