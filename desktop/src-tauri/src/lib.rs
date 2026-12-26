pub mod bridge_client;
pub mod plugins;
pub mod services;
pub mod telemetry;
pub mod webview_manager;

use bridge_client::{
    apply_bridge_headers, encode_base64_into, parse_bridge_status_payload,
    parse_public_tunnel_fields, BridgeConnectionState, CycleSummary, HostConfig, McpTelemetry,
    NoticeItem, RepoSummary, SseParser, WatchdogEngine, COLD_MCP_THRESHOLD_SECS,
};
use plugins::{
    default_plugins_dir, find_usage_monitor_dir, install_plugin_in_dir, now_unix_secs,
    poll_usage_monitor_telemetry, remove_plugin_in_dir, scan_plugins_in_dir, update_plugin_in_dir,
    PluginActionResult, PluginInfo, PluginInstallResult, QuotaAlertGuard, UsageMonitorTelemetry,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use services::{parse_host_port, ServiceManager};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Webview, WindowEvent};
use tauri_plugin_notification::NotificationExt;
use telemetry::{
    collect_toolkit_telemetry, fila_build_dir, is_noteworthy_activity, local_app_data_dir,
    now_iso_utc, parse_iso_utc_to_unix_secs, toolkit_data_dir, user_home_dir, ActivityTailer,
    QueueDiffTracker, ToolkitTelemetry,
};
use tokio::sync::{watch, Mutex, Notify, RwLock};
use webview_manager::{
    clamp_dock_width, clamp_split_ratio, close_child_webview, eval_actuate_decision,
    eval_actuate_decision_with_wait, open_or_focus_child_webview_in_bounds, relayout_all_children,
    resolve_pane_bounds, sync_hub_webview_after_failover, validate_child_url,
    DecisionActuationRequest, DecisionCardPayload, TabEntry, TabKind, TabStatus,
    DEFAULT_DOCK_WIDTH, DEFAULT_SPLIT_RATIO,
};

const MAX_NOTICES: usize = 200;
const USAGE_PANEL_PORT: u16 = 8787;
const TOOLKIT_HOST_PORT: u16 = 4878;
const POLL_CYCLE_NOTICE_COOLDOWN_SECS: u64 = 60;
const TUNNEL_AUTO_HEAL_COOLDOWN_SECS: u64 = 120;
const TUNNEL_AUTO_HEAL_THRESHOLD: u32 = 2;
const WORKSPACE_STATE_VERSION: u32 = 1;
const DEFAULT_RAM_GUARD_MINUTES: u32 = 20;
const MIN_RAM_GUARD_MINUTES: u32 = 5;
const MAX_RAM_GUARD_MINUTES: u32 = 240;
const RAM_GUARD_TICK_SECS: u64 = 30;
const ACTUATE_WAKE_TIMEOUT_MS: u64 = 6_000;
const ACTUATE_WAKE_POLL_MS: u64 = 250;
const MAX_VISUAL_ARTIFACT_BYTES: usize = 16 * 1024 * 1024;
const MAX_VISUAL_ARTIFACT_INDEX: usize = 4;

#[derive(Default)]
struct TunnelWatchdogState {
    consecutive_failures: u32,
    last_observed_checked_at: Option<String>,
    last_repair_at: Option<u64>,
    repair_in_flight: bool,
}

impl TunnelWatchdogState {
    fn record_check(
        &mut self,
        connected: bool,
        is_local: bool,
        tunnel_healthy: Option<bool>,
        last_checked_at: Option<&str>,
        server_consecutive_failures: u32,
        now_secs: u64,
    ) -> bool {
        if !connected || !is_local {
            self.consecutive_failures = 0;
            self.last_observed_checked_at = None;
            return false;
        }
        match tunnel_healthy {
            Some(false) => {
                // Deduplicate repeated reads of the exact same server keepalive probe snapshot
                if let Some(ts) = last_checked_at.map(str::trim).filter(|s| !s.is_empty()) {
                    if self.last_observed_checked_at.as_deref() == Some(ts) {
                        return false;
                    }
                    self.last_observed_checked_at = Some(ts.to_string());
                }
                self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                let effective_failures = self.consecutive_failures.max(server_consecutive_failures);
                if self.repair_in_flight || effective_failures < TUNNEL_AUTO_HEAL_THRESHOLD {
                    return false;
                }
                let in_cooldown = self
                    .last_repair_at
                    .map(|last| now_secs.saturating_sub(last) < TUNNEL_AUTO_HEAL_COOLDOWN_SECS)
                    .unwrap_or(false);
                if in_cooldown {
                    return false;
                }
                self.repair_in_flight = true;
                self.last_repair_at = Some(now_secs);
                self.consecutive_failures = 0;
                true
            }
            Some(true) | None => {
                self.consecutive_failures = 0;
                if let Some(ts) = last_checked_at.map(str::trim).filter(|s| !s.is_empty()) {
                    self.last_observed_checked_at = Some(ts.to_string());
                }
                false
            }
        }
    }

    fn mark_manual_repair_started(&mut self, now_secs: u64) {
        self.repair_in_flight = true;
        self.last_repair_at = Some(now_secs);
        self.consecutive_failures = 0;
    }

    fn finish_repair(&mut self) {
        self.repair_in_flight = false;
    }
}

static TAB_COUNTER: AtomicU64 = AtomicU64::new(1);
static WORKSPACE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn normalize_ram_guard_minutes(raw: u32) -> u32 {
    if raw == 0 {
        0
    } else {
        raw.clamp(MIN_RAM_GUARD_MINUTES, MAX_RAM_GUARD_MINUTES)
    }
}

fn default_workspace_version() -> u32 {
    WORKSPACE_STATE_VERSION
}

fn default_split_ratio() -> f64 {
    DEFAULT_SPLIT_RATIO
}

fn default_dock_width() -> f64 {
    DEFAULT_DOCK_WIDTH
}

fn default_ram_guard_minutes() -> u32 {
    DEFAULT_RAM_GUARD_MINUTES
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedTabRecord {
    pub label: String,
    pub kind: TabKind,
    pub title: String,
    #[serde(default)]
    pub custom_title: bool,
    #[serde(default)]
    pub detected_title: Option<String>,
    pub url: String,
    #[serde(default)]
    pub chat_id: Option<String>,
    #[serde(default)]
    pub bound_repo: Option<String>,
    #[serde(default)]
    pub plugin_slug: Option<String>,
    #[serde(default)]
    pub hibernated: bool,
    #[serde(default)]
    pub last_active_unix_secs: u64,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedWorkspaceState {
    #[serde(default = "default_workspace_version")]
    pub version: u32,
    #[serde(default)]
    pub tabs: Vec<PersistedTabRecord>,
    #[serde(default)]
    pub active_tab_label: Option<String>,
    #[serde(default)]
    pub split_enabled: bool,
    #[serde(default)]
    pub secondary_tab_label: Option<String>,
    #[serde(default = "default_split_ratio")]
    pub split_ratio: f64,
    #[serde(default = "default_dock_width")]
    pub dock_width: f64,
    #[serde(default)]
    pub muted: bool,
    #[serde(default = "default_ram_guard_minutes")]
    pub ram_guard_minutes: u32,
}

impl Default for PersistedWorkspaceState {
    fn default() -> Self {
        Self {
            version: WORKSPACE_STATE_VERSION,
            tabs: Vec::new(),
            active_tab_label: None,
            split_enabled: false,
            secondary_tab_label: None,
            split_ratio: DEFAULT_SPLIT_RATIO,
            dock_width: DEFAULT_DOCK_WIDTH,
            muted: false,
            ram_guard_minutes: DEFAULT_RAM_GUARD_MINUTES,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSnapshot {
    pub tabs: Vec<TabEntry>,
    pub active_tab_label: Option<String>,
    pub split_enabled: bool,
    pub secondary_tab_label: Option<String>,
    pub split_ratio: f64,
    pub dock_width: f64,
    pub muted: bool,
    pub ram_guard_minutes: u32,
    pub host_config: HostConfig,
    pub bridge_status: BridgeConnectionState,
    pub cycles: Vec<CycleSummary>,
    pub repos: Vec<RepoSummary>,
    pub notices: Vec<NoticeItem>,
    pub plugins: Vec<PluginInfo>,
    pub usage_monitor: UsageMonitorTelemetry,
    pub toolkit: ToolkitTelemetry,
}

struct CoreState {
    tabs: Vec<TabEntry>,
    active_tab_label: Option<String>,
    split_enabled: bool,
    secondary_tab_label: Option<String>,
    split_ratio: f64,
    dock_width: f64,
    overlay_open: bool,
    muted: bool,
    ram_guard_minutes: u32,
    bridge_ready_counts: HashMap<String, u64>,
    host_config: HostConfig,
    bridge_status: BridgeConnectionState,
    mcp_telemetry: McpTelemetry,
    cycles: Vec<CycleSummary>,
    repos: Vec<RepoSummary>,
    notices: Vec<NoticeItem>,
    plugins: Vec<PluginInfo>,
    usage_monitor: UsageMonitorTelemetry,
    toolkit: ToolkitTelemetry,
    watchdog: WatchdogEngine,
    tunnel_watchdog: TunnelWatchdogState,
    last_poll_cycle_notice_at: Option<u64>,
}

fn parse_gemini_label_num(label: &str) -> Option<u64> {
    label.strip_prefix("gemini-")?.parse::<u64>().ok()
}

fn bump_tab_counter_from_labels<'a>(labels: impl Iterator<Item = &'a str>) {
    let max_num = labels.filter_map(parse_gemini_label_num).max();
    if let Some(n) = max_num {
        TAB_COUNTER.fetch_max(n.saturating_add(1), Ordering::AcqRel);
    }
}

fn sanitize_persisted_workspace(mut raw: PersistedWorkspaceState) -> PersistedWorkspaceState {
    let mut seen_labels = HashSet::new();
    let mut valid_tabs = Vec::with_capacity(raw.tabs.len());
    for mut rec in raw.tabs.drain(..) {
        let trimmed_label = rec.label.trim().to_string();
        if trimmed_label.is_empty() || !seen_labels.insert(trimmed_label.clone()) {
            continue;
        }
        rec.label = trimmed_label;
        let allow_file = matches!(rec.kind, TabKind::AgyToolkit | TabKind::PluginPanel);
        let Ok(validated_url) = validate_child_url(&rec.url, allow_file) else {
            continue;
        };
        rec.url = validated_url.to_string();
        if rec.title.trim().is_empty() {
            rec.title = rec.label.clone();
        }
        if rec.kind == TabKind::PluginPanel && rec.plugin_slug.is_none() {
            rec.plugin_slug = rec.label.strip_prefix("plugin-").map(str::to_string);
        }
        valid_tabs.push(rec);
    }

    let mut active_tab_label = raw
        .active_tab_label
        .as_deref()
        .map(str::trim)
        .filter(|l| !l.is_empty() && valid_tabs.iter().any(|t| t.label == *l))
        .map(str::to_string);
    if active_tab_label.is_none() {
        active_tab_label = valid_tabs.first().map(|t| t.label.clone());
    }

    let mut secondary_tab_label = raw
        .secondary_tab_label
        .as_deref()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty()
                && active_tab_label.as_deref() != Some(*l)
                && valid_tabs.iter().any(|t| t.label == *l)
        })
        .map(str::to_string);
    let split_enabled = raw.split_enabled
        && secondary_tab_label
            .as_deref()
            .and_then(|l| valid_tabs.iter().find(|t| t.label == l))
            .map(|t| !t.hibernated)
            .unwrap_or(false);
    if !split_enabled && secondary_tab_label == active_tab_label {
        secondary_tab_label = None;
    }

    for rec in &mut valid_tabs {
        let is_visible_primary = active_tab_label.as_deref() == Some(rec.label.as_str());
        let is_visible_secondary =
            split_enabled && secondary_tab_label.as_deref() == Some(rec.label.as_str());
        if !is_visible_primary && !is_visible_secondary {
            rec.hibernated = true;
        }
    }

    PersistedWorkspaceState {
        version: WORKSPACE_STATE_VERSION,
        tabs: valid_tabs,
        active_tab_label,
        split_enabled,
        secondary_tab_label,
        split_ratio: clamp_split_ratio(raw.split_ratio),
        dock_width: clamp_dock_width(raw.dock_width),
        muted: raw.muted,
        ram_guard_minutes: normalize_ram_guard_minutes(raw.ram_guard_minutes),
    }
}

impl CoreState {
    #[cfg(test)]
    fn new(host_config: HostConfig) -> Self {
        Self::from_persisted(host_config, None, now_unix_secs())
    }

    fn from_persisted(
        host_config: HostConfig,
        persisted: Option<PersistedWorkspaceState>,
        now_secs: u64,
    ) -> Self {
        let plugins = default_plugins_dir()
            .map(|d| scan_plugins_in_dir(&d))
            .unwrap_or_default();
        let toolkit = collect_toolkit_telemetry(
            toolkit_data_dir().as_deref(),
            fila_build_dir().as_deref(),
        );
        let bridge_status = BridgeConnectionState {
            mode: host_config.mode.clone(),
            base_url: host_config.base_url.clone(),
            ..Default::default()
        };
        let initial_notices = vec![NoticeItem::simple(
            "system",
            "info",
            "AGY Desktop pronto",
            "Perfil WebView2 persistente ativo com anti-throttling e ponte 24/7.",
        )];

        let restored = persisted.map(sanitize_persisted_workspace);
        let (
            tabs,
            active_tab_label,
            split_enabled,
            secondary_tab_label,
            split_ratio,
            dock_width,
            muted,
            ram_guard_minutes,
        ) = if let Some(ws) = restored {
            bump_tab_counter_from_labels(ws.tabs.iter().map(|t| t.label.as_str()));
            let entries: Vec<TabEntry> = ws
                .tabs
                .into_iter()
                .map(|rec| {
                    let status = if rec.hibernated {
                        TabStatus::Hibernated
                    } else {
                        TabStatus::Idle
                    };
                    let last_active = if !rec.hibernated {
                        now_secs
                    } else {
                        rec.last_active_unix_secs
                    };
                    let updated_at = if rec.updated_at.trim().is_empty() {
                        now_iso_utc()
                    } else {
                        rec.updated_at
                    };
                    TabEntry {
                        label: rec.label,
                        kind: rec.kind,
                        title: rec.title,
                        custom_title: rec.custom_title,
                        detected_title: rec.detected_title,
                        url: rec.url,
                        chat_id: rec.chat_id,
                        bound_repo: rec.bound_repo,
                        status,
                        hibernated: rec.hibernated,
                        user_typing_active: false,
                        active_decision_card: None,
                        mentioned_cycle_ids: Vec::new(),
                        mentioned_conversation_ids: Vec::new(),
                        updated_at,
                        last_active_unix_secs: last_active,
                        plugin_slug: rec.plugin_slug,
                    }
                })
                .collect();
            (
                entries,
                ws.active_tab_label,
                ws.split_enabled,
                ws.secondary_tab_label,
                ws.split_ratio,
                ws.dock_width,
                ws.muted,
                ws.ram_guard_minutes,
            )
        } else {
            (
                Vec::new(),
                None,
                false,
                None,
                DEFAULT_SPLIT_RATIO,
                DEFAULT_DOCK_WIDTH,
                false,
                DEFAULT_RAM_GUARD_MINUTES,
            )
        };

        Self {
            tabs,
            active_tab_label,
            split_enabled,
            secondary_tab_label,
            split_ratio,
            dock_width,
            overlay_open: false,
            muted,
            ram_guard_minutes,
            bridge_ready_counts: HashMap::new(),
            host_config,
            bridge_status,
            mcp_telemetry: McpTelemetry::default(),
            cycles: Vec::new(),
            repos: Vec::new(),
            notices: initial_notices,
            plugins,
            usage_monitor: UsageMonitorTelemetry {
                installed: false,
                source: "initializing".into(),
                raw_summary: "Verificando Usage Monitor...".into(),
                updated_at: now_iso_utc(),
                ..Default::default()
            },
            toolkit,
            watchdog: WatchdogEngine::default(),
            tunnel_watchdog: TunnelWatchdogState::default(),
            last_poll_cycle_notice_at: None,
        }
    }

    fn to_persisted_workspace(&self) -> PersistedWorkspaceState {
        PersistedWorkspaceState {
            version: WORKSPACE_STATE_VERSION,
            tabs: self
                .tabs
                .iter()
                .map(|t| PersistedTabRecord {
                    label: t.label.clone(),
                    kind: t.kind,
                    title: t.title.clone(),
                    custom_title: t.custom_title,
                    detected_title: t.detected_title.clone(),
                    url: t.url.clone(),
                    chat_id: t.chat_id.clone(),
                    bound_repo: t.bound_repo.clone(),
                    plugin_slug: t.plugin_slug.clone(),
                    hibernated: t.hibernated,
                    last_active_unix_secs: t.last_active_unix_secs,
                    updated_at: t.updated_at.clone(),
                })
                .collect(),
            active_tab_label: self.active_tab_label.clone(),
            split_enabled: self.split_enabled,
            secondary_tab_label: self.secondary_tab_label.clone(),
            split_ratio: self.split_ratio,
            dock_width: self.dock_width,
            muted: self.muted,
            ram_guard_minutes: self.ram_guard_minutes,
        }
    }

    fn snapshot(&self) -> AppSnapshot {
        AppSnapshot {
            tabs: self.tabs.clone(),
            active_tab_label: self.active_tab_label.clone(),
            split_enabled: self.split_enabled,
            secondary_tab_label: self.secondary_tab_label.clone(),
            split_ratio: self.split_ratio,
            dock_width: self.dock_width,
            muted: self.muted,
            ram_guard_minutes: self.ram_guard_minutes,
            host_config: self.host_config.clone(),
            bridge_status: self.bridge_status.clone(),
            cycles: self.cycles.clone(),
            repos: self.repos.clone(),
            notices: self.notices.clone(),
            plugins: self.plugins.clone(),
            usage_monitor: self.usage_monitor.clone(),
            toolkit: self.toolkit.clone(),
        }
    }

    fn effective_split(&self) -> bool {
        self.split_enabled
            && self.secondary_tab_label.is_some()
            && self.secondary_tab_label != self.active_tab_label
            && self
                .secondary_tab_label
                .as_deref()
                .and_then(|l| self.tabs.iter().find(|t| t.label == l))
                .map(|t| !t.hibernated)
                .unwrap_or(false)
    }

    fn layout_state(&self) -> LayoutSnapshot {
        LayoutSnapshot {
            labels: self.all_tab_labels(),
            active: self.active_tab_label.clone(),
            secondary: self.secondary_tab_label.clone(),
            dock_width: self.dock_width,
            split_enabled: self.effective_split(),
            split_ratio: self.split_ratio,
            overlay_open: self.overlay_open,
        }
    }

    fn push_notice(&mut self, notice: NoticeItem) -> NoticeItem {
        self.notices.insert(0, notice.clone());
        if self.notices.len() > MAX_NOTICES {
            self.notices.truncate(MAX_NOTICES);
        }
        notice
    }

    fn all_tab_labels(&self) -> Vec<String> {
        self.tabs.iter().map(|t| t.label.clone()).collect()
    }
}

#[derive(Clone)]
struct WorkspacePersister {
    core: Arc<RwLock<CoreState>>,
    persist_lock: Arc<Mutex<()>>,
    dirty: Arc<AtomicBool>,
    immediate: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl WorkspacePersister {
    fn new(core: Arc<RwLock<CoreState>>) -> Self {
        Self {
            core,
            persist_lock: Arc::new(Mutex::new(())),
            dirty: Arc::new(AtomicBool::new(false)),
            immediate: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(Notify::new()),
        }
    }

    fn request(&self, immediate: bool) {
        self.dirty.store(true, Ordering::Release);
        if immediate {
            self.immediate.store(true, Ordering::Release);
        }
        self.notify.notify_one();
    }

    async fn flush_now(&self) {
        if !self.dirty.swap(false, Ordering::AcqRel) {
            return;
        }
        self.immediate.store(false, Ordering::Release);
        persist_workspace_with(&self.core, &self.persist_lock).await;
    }

    fn spawn_loop(&self) {
        let core = Arc::clone(&self.core);
        let persist_lock = Arc::clone(&self.persist_lock);
        let dirty = Arc::clone(&self.dirty);
        let immediate = Arc::clone(&self.immediate);
        let notify = Arc::clone(&self.notify);

        tauri::async_runtime::spawn(async move {
            loop {
                while !dirty.load(Ordering::Acquire) {
                    notify.notified().await;
                }
                if !immediate.load(Ordering::Acquire) {
                    let sleep = tokio::time::sleep(Duration::from_millis(150));
                    tokio::pin!(sleep);
                    loop {
                        tokio::select! {
                            _ = &mut sleep => break,
                            _ = notify.notified() => {
                                if immediate.load(Ordering::Acquire) {
                                    break;
                                }
                            }
                        }
                    }
                }
                dirty.store(false, Ordering::Release);
                immediate.store(false, Ordering::Release);
                persist_workspace_with(&core, &persist_lock).await;
            }
        });
    }
}

pub struct AppState {
    core: Arc<RwLock<CoreState>>,
    services: ServiceManager,
    host_tx: watch::Sender<HostConfig>,
    http: reqwest::Client,
    persister: WorkspacePersister,
}

impl AppState {
    fn request_persist(&self, immediate: bool) {
        self.persister.request(immediate);
    }
}

fn desktop_config_path() -> PathBuf {
    local_app_data_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("AGYDesktop")
        .join("desktop-config.json")
}

fn workspace_state_dir() -> PathBuf {
    local_app_data_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("AGYDesktop")
}

pub fn workspace_state_path() -> PathBuf {
    workspace_state_dir().join("desktop-workspace.json")
}

pub fn save_persisted_workspace_in_dir(
    dir: &Path,
    state: &PersistedWorkspaceState,
) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("Failed creating workspace directory '{}': {e}", dir.display()))?;
    let payload = serde_json::to_vec_pretty(state)
        .map_err(|e| format!("Failed serializing workspace state: {e}"))?;
    let seq = WORKSPACE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp_path = dir.join(format!("desktop-workspace.json.tmp.{pid}.{seq}"));
    let target_path = dir.join("desktop-workspace.json");

    {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed opening temp workspace file: {e}"))?;
        if let Err(e) = f.write_all(&payload).and_then(|_| f.sync_all()) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed writing temp workspace file: {e}"));
        }
    }

    let mut last_err = None;
    for attempt in 0..4 {
        match fs::rename(&tmp_path, &target_path) {
            Ok(()) => return Ok(()),
            Err(err) => {
                if err.kind() == std::io::ErrorKind::PermissionDenied {
                    if let Ok(meta) = fs::metadata(&target_path) {
                        let mut perms = meta.permissions();
                        if perms.readonly() {
                            perms.set_readonly(false);
                            let _ = fs::set_permissions(&target_path, perms);
                        }
                    }
                }
                last_err = Some(err);
                if attempt < 3 {
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
        }
    }

    let _ = fs::remove_file(&tmp_path);
    Err(format!(
        "Failed persisting workspace state after atomic rename retries: {}",
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".into())
    ))
}

pub fn load_persisted_workspace_in_dir(dir: &Path) -> Option<PersistedWorkspaceState> {
    let path = dir.join("desktop-workspace.json");
    let raw = fs::read_to_string(path).ok()?;
    let clean = raw.trim_start_matches('\u{feff}');
    let parsed = serde_json::from_str::<PersistedWorkspaceState>(clean).ok()?;
    Some(sanitize_persisted_workspace(parsed))
}

async fn persist_workspace_with(
    core: &Arc<RwLock<CoreState>>,
    persist_lock: &Arc<Mutex<()>>,
) {
    let _guard = persist_lock.lock().await;
    let snapshot = core.read().await.to_persisted_workspace();
    let dir = workspace_state_dir();
    match tokio::task::spawn_blocking(move || save_persisted_workspace_in_dir(&dir, &snapshot)).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => eprintln!("[AGYDesktop] workspace persist failed: {err}"),
        Err(join_err) => eprintln!("[AGYDesktop] workspace persist task panicked: {join_err}"),
    }
}

async fn resolve_live_tab_target_with(
    core: &Arc<RwLock<CoreState>>,
    services: &ServiceManager,
    tab: &TabEntry,
) -> Result<(String, Option<String>), String> {
    match tab.kind {
        TabKind::AgyHub => {
            let hub_url = core.read().await.host_config.antigravity_hub_url.clone();
            let hub = services.ensure_antigravity_hub(&hub_url).await?;
            Ok((hub.url, hub.csrf_token))
        }
        TabKind::AgyToolkit => {
            let url = services
                .ensure_toolkit_dashboard_server(TOOLKIT_HOST_PORT)
                .await?;
            Ok((url, None))
        }
        TabKind::UsagePanel => {
            let plugins_dir = default_plugins_dir().ok_or_else(|| {
                "USAGE_MONITOR_NOT_INSTALLED: plugins directory unavailable".to_string()
            })?;
            let plugin_dir = find_usage_monitor_dir(&plugins_dir)
                .ok_or_else(|| "USAGE_MONITOR_NOT_INSTALLED".to_string())?;
            let panel_url = services
                .ensure_usage_monitor_panel(&plugin_dir, USAGE_PANEL_PORT)
                .await?;
            core.write().await.usage_monitor.panel_url = Some(panel_url.clone());
            Ok((panel_url, None))
        }
        TabKind::PluginPanel => {
            let slug_opt = tab
                .plugin_slug
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| tab.label.strip_prefix("plugin-").map(str::to_string));

            if let Some(slug) = slug_opt {
                let plugin_opt = {
                    let guard = core.read().await;
                    guard.plugins.iter().find(|p| p.slug == slug).cloned()
                }
                .or_else(|| {
                    default_plugins_dir()
                        .map(|d| scan_plugins_in_dir(&d))
                        .and_then(|list| list.into_iter().find(|p| p.slug == slug))
                });

                if let Some(plugin) = plugin_opt {
                    if let Some(entry_path) = plugin.panel_entry {
                        let file_url = url::Url::from_file_path(&entry_path)
                            .map_err(|_| format!("Invalid plugin panel path: {entry_path}"))?
                            .to_string();
                        return Ok((file_url, None));
                    }
                }
            }

            let validated = validate_child_url(&tab.url, true)?;
            if validated.scheme() == "file" {
                let exists = validated
                    .to_file_path()
                    .map(|p| p.is_file())
                    .unwrap_or(false);
                if !exists {
                    return Err(format!(
                        "Plugin panel file no longer exists: {}",
                        validated
                    ));
                }
            }
            Ok((validated.to_string(), None))
        }
        TabKind::Gemini | TabKind::AgyRemote => Ok((tab.url.clone(), None)),
    }
}

async fn resolve_live_tab_target(
    state: &AppState,
    tab: &TabEntry,
) -> Result<(String, Option<String>), String> {
    resolve_live_tab_target_with(&state.core, &state.services, tab).await
}

fn load_persisted_host_config() -> HostConfig {
    let path = desktop_config_path();
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<HostConfig>(&s).ok())
        .map(HostConfig::normalized)
        .unwrap_or_default()
}

fn save_persisted_host_config(cfg: &HostConfig) {
    let path = desktop_config_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(raw) = serde_json::to_string_pretty(cfg) {
        let _ = fs::write(path, raw);
    }
}

/// Security boundary: privileged commands may ONLY be called by the trusted local `"main"` shell WebView.
fn ensure_shell_webview(webview: &Webview) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Forbidden: command restricted to main desktop shell.".into());
    }
    Ok(())
}

fn is_allowed_child_hotkey_webview(label: &str) -> bool {
    label.starts_with("gemini-")
        || label.starts_with("agy-")
        || label.starts_with("toolkit-")
        || label.starts_with("usage-")
}

fn is_allowed_child_hotkey_action(action: &str) -> bool {
    matches!(action, "command_palette" | "toggle_split" | "swap_split")
}

fn sanitize_artifact_mime(raw_content_type: Option<&str>) -> Result<&'static str, String> {
    let mime = raw_content_type
        .unwrap_or("image/png")
        .split(';')
        .next()
        .unwrap_or("image/png")
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/png" => Ok("image/png"),
        "image/jpeg" | "image/jpg" => Ok("image/jpeg"),
        "image/webp" => Ok("image/webp"),
        other => Err(format!("Unsupported artifact content-type: '{other}'.")),
    }
}

fn find_project_gemini_tab<'a>(tabs: &'a [TabEntry], repo_name: &str) -> Option<&'a TabEntry> {
    let trimmed = repo_name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed.chars().take(80).collect();
    if let Some(exact) = tabs.iter().find(|t| {
        t.kind == TabKind::Gemini
            && t.bound_repo
                .as_deref()
                .map(|r| {
                    let rt = r.trim();
                    rt.eq_ignore_ascii_case(trimmed) || rt.eq_ignore_ascii_case(&bounded)
                })
                .unwrap_or(false)
    }) {
        return Some(exact);
    }
    let target_base = repo_basename_lower(trimmed);
    let bounded_base = repo_basename_lower(&bounded);
    tabs.iter().find(|t| {
        t.kind == TabKind::Gemini
            && t.bound_repo
                .as_deref()
                .map(|r| {
                    let rb = repo_basename_lower(r);
                    !rb.is_empty()
                        && ((!target_base.is_empty() && rb == target_base)
                            || (!bounded_base.is_empty() && rb == bounded_base))
                })
                .unwrap_or(false)
    })
}

fn emit_notice_and_maybe_toast(
    app: &AppHandle,
    notice: &NoticeItem,
    muted: bool,
    toast: bool,
) {
    let _ = app.emit("agy:notice", notice);
    if toast && !muted {
        let _ = app
            .notification()
            .builder()
            .title(&notice.title)
            .body(&notice.detail)
            .show();
    }
}

async fn push_system_notice(
    app: &AppHandle,
    state: &AppState,
    severity: &str,
    title: impl Into<String>,
    detail: impl Into<String>,
    toast: bool,
) {
    let (notice, muted) = {
        let mut guard = state.core.write().await;
        let n = guard.push_notice(NoticeItem::simple("system", severity, title, detail));
        (n, guard.muted)
    };
    emit_notice_and_maybe_toast(app, &notice, muted, toast);
}

struct LayoutSnapshot {
    labels: Vec<String>,
    active: Option<String>,
    secondary: Option<String>,
    dock_width: f64,
    split_enabled: bool,
    split_ratio: f64,
    overlay_open: bool,
}

fn apply_layout(app: &AppHandle, layout: &LayoutSnapshot) {
    relayout_all_children(
        app,
        &layout.labels,
        layout.active.as_deref(),
        layout.secondary.as_deref(),
        layout.dock_width,
        layout.split_enabled,
        layout.split_ratio,
        layout.overlay_open,
    );
}

fn apply_tab_order(tabs: &mut Vec<TabEntry>, ordered_labels: &[String]) {
    if ordered_labels.is_empty() || tabs.len() <= 1 {
        return;
    }
    let mut remaining: Vec<TabEntry> = std::mem::take(tabs);
    let mut reordered: Vec<TabEntry> = Vec::with_capacity(remaining.len());
    for label in ordered_labels {
        if let Some(pos) = remaining.iter().position(|t| t.label == *label) {
            reordered.push(remaining.remove(pos));
        }
    }
    reordered.extend(remaining);
    *tabs = reordered;
}

fn emit_tabs_event(
    app: &AppHandle,
    tabs: &[TabEntry],
    active_tab_label: &Option<String>,
    split_enabled: bool,
    secondary_tab_label: &Option<String>,
    split_ratio: f64,
) {
    let _ = app.emit(
        "agy:tabs-updated",
        json!({
            "tabs": tabs,
            "activeTabLabel": active_tab_label,
            "splitEnabled": split_enabled,
            "secondaryTabLabel": secondary_tab_label,
            "splitRatio": split_ratio,
        }),
    );
}

// =========================================================================
// Tauri IPC Commands
// =========================================================================

#[tauri::command]
async fn get_initial_state(
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<AppSnapshot, String> {
    ensure_shell_webview(&webview)?;
    Ok(state.core.read().await.snapshot())
}

#[tauri::command]
async fn open_gemini_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    url: Option<String>,
    title: Option<String>,
    bound_repo: Option<String>,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    let target_url = url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://gemini.google.com/app".to_string());
    let num = TAB_COUNTER.fetch_add(1, Ordering::Relaxed);
    let label = format!("gemini-{num}");
    let explicit_title = title.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let has_custom_title = explicit_title.is_some();
    let display_title = explicit_title.unwrap_or_else(|| match &bound_repo {
        Some(repo) if !repo.trim().is_empty() => format!("Gemini · {}", repo.trim()),
        _ => format!("Gemini #{num}"),
    });

    let layout_before = state.core.read().await.layout_state();
    let bounds = resolve_pane_bounds(
        &app,
        layout_before.dock_width,
        layout_before.split_enabled,
        layout_before.split_ratio,
        false,
    )?;

    if let Err(wv_err) = open_or_focus_child_webview_in_bounds(
        &app,
        &label,
        TabKind::Gemini,
        &target_url,
        bounds,
        layout_before.overlay_open,
        None,
    ) {
        push_system_notice(
            &app,
            &state,
            "error",
            "Falha ao abrir aba Gemini",
            &wv_err,
            false,
        )
        .await;
        return Err(wv_err);
    }

    let entry = TabEntry {
        label: label.clone(),
        kind: TabKind::Gemini,
        title: display_title,
        custom_title: has_custom_title,
        detected_title: None,
        url: target_url,
        chat_id: None,
        bound_repo,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_unix_secs(),
        plugin_slug: None,
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        guard.tabs.push(entry.clone());
        guard.active_tab_label = Some(label);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(entry)
}

#[tauri::command]
async fn open_antigravity_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    mode: String,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    let is_remote = mode.eq_ignore_ascii_case("remote");
    let host_cfg = state.core.read().await.host_config.clone();

    let (label, kind, title, target_url, hub_csrf) = if is_remote {
        (
            "agy-remote".to_string(),
            TabKind::AgyRemote,
            "Antigravity Remoto".to_string(),
            host_cfg.antigravity_remote_url.clone(),
            None,
        )
    } else {
        match state
            .services
            .ensure_antigravity_hub(&host_cfg.antigravity_hub_url)
            .await
        {
            Ok(hub) => (
                "agy-hub".to_string(),
                TabKind::AgyHub,
                "Antigravity Hub".to_string(),
                hub.url,
                hub.csrf_token,
            ),
            Err(hub_err) => {
                push_system_notice(
                    &app,
                    &state,
                    "warn",
                    "Antigravity Hub local indisponível — abrindo Modo Remoto",
                    &hub_err,
                    true,
                )
                .await;
                (
                    "agy-remote".to_string(),
                    TabKind::AgyRemote,
                    "Antigravity Remoto".to_string(),
                    host_cfg.antigravity_remote_url.clone(),
                    None,
                )
            }
        }
    };

    // Re-read current layout & overlay state AFTER async hub boot so concurrent modal opens, resizes, or tab switches are honored.
    let layout_before = state.core.read().await.layout_state();
    let bounds = resolve_pane_bounds(
        &app,
        layout_before.dock_width,
        layout_before.split_enabled,
        layout_before.split_ratio,
        false,
    )?;

    if let Err(wv_err) = open_or_focus_child_webview_in_bounds(
        &app,
        &label,
        kind,
        &target_url,
        bounds,
        layout_before.overlay_open,
        hub_csrf.as_deref(),
    ) {
        push_system_notice(
            &app,
            &state,
            "error",
            "Falha ao abrir aba Antigravity",
            &wv_err,
            false,
        )
        .await;
        return Err(wv_err);
    }

    let now_secs = now_unix_secs();
    let entry = TabEntry {
        label: label.clone(),
        kind,
        title,
        custom_title: false,
        detected_title: None,
        url: target_url,
        chat_id: None,
        bound_repo: None,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_secs,
        plugin_slug: None,
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        if let Some(existing) = guard.tabs.iter_mut().find(|t| t.label == label) {
            existing.url = entry.url.clone();
            existing.hibernated = false;
            existing.status = TabStatus::Idle;
            existing.last_active_unix_secs = now_secs;
            existing.updated_at = now_iso_utc();
        } else {
            guard.tabs.push(entry.clone());
        }
        if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
            if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != &label) {
                guard.secondary_tab_label = Some(prev);
            }
        }
        guard.active_tab_label = Some(label);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(entry)
}

#[tauri::command]
async fn open_toolkit_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    let host_url = match state
        .services
        .ensure_toolkit_dashboard_server(TOOLKIT_HOST_PORT)
        .await
    {
        Ok(url) => url,
        Err(err) => {
            push_system_notice(&app, &state, "error", "AGY Toolkit indisponível", &err, false)
                .await;
            return Err(err);
        }
    };

    let layout_before = state.core.read().await.layout_state();
    let bounds = resolve_pane_bounds(
        &app,
        layout_before.dock_width,
        layout_before.split_enabled,
        layout_before.split_ratio,
        false,
    )?;

    let label = "toolkit-monitor".to_string();
    if let Err(wv_err) = open_or_focus_child_webview_in_bounds(
        &app,
        &label,
        TabKind::AgyToolkit,
        &host_url,
        bounds,
        layout_before.overlay_open,
        None,
    ) {
        push_system_notice(
            &app,
            &state,
            "error",
            "Falha ao abrir AGY Toolkit",
            &wv_err,
            false,
        )
        .await;
        return Err(wv_err);
    }

    let now_secs = now_unix_secs();
    let entry = TabEntry {
        label: label.clone(),
        kind: TabKind::AgyToolkit,
        title: "AGY Toolkit".into(),
        custom_title: false,
        detected_title: None,
        url: host_url,
        chat_id: None,
        bound_repo: None,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_secs,
        plugin_slug: None,
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        if let Some(existing) = guard.tabs.iter_mut().find(|t| t.label == label) {
            existing.url = entry.url.clone();
            existing.hibernated = false;
            existing.status = TabStatus::Idle;
            existing.last_active_unix_secs = now_secs;
            existing.updated_at = now_iso_utc();
        } else {
            guard.tabs.push(entry.clone());
        }
        if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
            if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != &label) {
                guard.secondary_tab_label = Some(prev);
            }
        }
        guard.active_tab_label = Some(label);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(entry)
}

#[tauri::command]
async fn open_usage_panel_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    let plugins_dir = default_plugins_dir()
        .ok_or_else(|| "USAGE_MONITOR_NOT_INSTALLED: plugins directory unavailable".to_string())?;
    let plugin_dir = find_usage_monitor_dir(&plugins_dir)
        .ok_or_else(|| "USAGE_MONITOR_NOT_INSTALLED".to_string())?;

    let panel_url = match state
        .services
        .ensure_usage_monitor_panel(&plugin_dir, USAGE_PANEL_PORT)
        .await
    {
        Ok(u) => u,
        Err(err) => {
            push_system_notice(
                &app,
                &state,
                "error",
                "Falha ao iniciar Usage Monitor",
                &err,
                false,
            )
            .await;
            return Err(err);
        }
    };

    let layout_before = state.core.read().await.layout_state();
    let bounds = resolve_pane_bounds(
        &app,
        layout_before.dock_width,
        layout_before.split_enabled,
        layout_before.split_ratio,
        false,
    )?;

    let label = "usage-panel".to_string();
    if let Err(wv_err) = open_or_focus_child_webview_in_bounds(
        &app,
        &label,
        TabKind::UsagePanel,
        &panel_url,
        bounds,
        layout_before.overlay_open,
        None,
    ) {
        push_system_notice(
            &app,
            &state,
            "error",
            "Falha ao abrir Usage Monitor",
            &wv_err,
            false,
        )
        .await;
        return Err(wv_err);
    }

    let now_secs = now_unix_secs();
    let entry = TabEntry {
        label: label.clone(),
        kind: TabKind::UsagePanel,
        title: "Usage Monitor".into(),
        custom_title: false,
        detected_title: None,
        url: panel_url.clone(),
        chat_id: None,
        bound_repo: None,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_secs,
        plugin_slug: None,
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        guard.usage_monitor.panel_url = Some(panel_url);
        if let Some(existing) = guard.tabs.iter_mut().find(|t| t.label == label) {
            existing.url = entry.url.clone();
            existing.hibernated = false;
            existing.status = TabStatus::Idle;
            existing.last_active_unix_secs = now_secs;
            existing.updated_at = now_iso_utc();
        } else {
            guard.tabs.push(entry.clone());
        }
        if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
            if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != &label) {
                guard.secondary_tab_label = Some(prev);
            }
        }
        guard.active_tab_label = Some(label);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(entry)
}

#[tauri::command]
async fn open_plugin_panel_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    slug: String,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    let plugin = {
        let guard = state.core.read().await;
        guard
            .plugins
            .iter()
            .find(|p| p.slug == slug)
            .cloned()
            .ok_or_else(|| format!("Plugin '{slug}' not found."))?
    };

    if plugin.is_usage_monitor {
        return open_usage_panel_tab(app, webview, state).await;
    }
    if plugin.is_core {
        return open_toolkit_tab(app, webview, state).await;
    }
    let entry_path = plugin
        .panel_entry
        .ok_or_else(|| format!("Plugin '{}' has no web panel entry.", plugin.display_name))?;
    let file_url = url::Url::from_file_path(&entry_path)
        .map_err(|_| format!("Invalid plugin panel path: {entry_path}"))?
        .to_string();

    let layout_before = state.core.read().await.layout_state();
    let bounds = resolve_pane_bounds(
        &app,
        layout_before.dock_width,
        layout_before.split_enabled,
        layout_before.split_ratio,
        false,
    )?;

    let label = format!("plugin-{}", plugin.slug);
    if let Err(wv_err) = open_or_focus_child_webview_in_bounds(
        &app,
        &label,
        TabKind::PluginPanel,
        &file_url,
        bounds,
        layout_before.overlay_open,
        None,
    ) {
        push_system_notice(
            &app,
            &state,
            "error",
            format!("Falha ao abrir painel {}", plugin.display_name),
            &wv_err,
            false,
        )
        .await;
        return Err(wv_err);
    }

    let now_secs = now_unix_secs();
    let plugin_slug_val = plugin.slug.clone();
    let entry = TabEntry {
        label: label.clone(),
        kind: TabKind::PluginPanel,
        title: plugin.display_name,
        custom_title: false,
        detected_title: None,
        url: file_url,
        chat_id: None,
        bound_repo: None,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_secs,
        plugin_slug: Some(plugin_slug_val.clone()),
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        if let Some(existing) = guard.tabs.iter_mut().find(|t| t.label == label) {
            existing.url = entry.url.clone();
            existing.plugin_slug = Some(plugin_slug_val);
            existing.hibernated = false;
            existing.status = TabStatus::Idle;
            existing.last_active_unix_secs = now_secs;
            existing.updated_at = now_iso_utc();
        } else {
            guard.tabs.push(entry.clone());
        }
        if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
            if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != &label) {
                guard.secondary_tab_label = Some(prev);
            }
        }
        guard.active_tab_label = Some(label);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(entry)
}

#[tauri::command]
async fn switch_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
) -> Result<AppSnapshot, String> {
    ensure_shell_webview(&webview)?;
    let target_tab = {
        let guard = state.core.read().await;
        guard
            .tabs
            .iter()
            .find(|t| t.label == label)
            .cloned()
            .ok_or_else(|| format!("Tab '{label}' not found."))?
    };

    let mut refreshed_url = target_tab.url.clone();
    if target_tab.hibernated || app.get_webview(&target_tab.label).is_none() {
        let (fresh_url, refreshed_csrf) = resolve_live_tab_target(&state, &target_tab).await?;
        refreshed_url = fresh_url;
        // Re-check tab existence & read current layout AFTER async resolution
        let layout_now = {
            let guard = state.core.read().await;
            if !guard.tabs.iter().any(|t| t.label == label) {
                return Err(format!("Tab '{label}' was closed."));
            }
            guard.layout_state()
        };
        let bounds = resolve_pane_bounds(
            &app,
            layout_now.dock_width,
            layout_now.split_enabled,
            layout_now.split_ratio,
            false,
        )?;
        open_or_focus_child_webview_in_bounds(
            &app,
            &target_tab.label,
            target_tab.kind,
            &refreshed_url,
            bounds,
            layout_now.overlay_open,
            refreshed_csrf.as_deref(),
        )?;
    }

    let now_secs = now_unix_secs();
    let write_res = {
        let mut guard = state.core.write().await;
        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == label) {
            tab.url = refreshed_url;
            if tab.hibernated || tab.status == TabStatus::Hibernated {
                tab.hibernated = false;
                tab.status = TabStatus::Idle;
            }
            tab.last_active_unix_secs = now_secs;
            tab.updated_at = now_iso_utc();
            if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
                if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != &label) {
                    guard.secondary_tab_label = Some(prev);
                }
            }
            guard.active_tab_label = Some(label.clone());
            Some((guard.snapshot(), guard.layout_state()))
        } else {
            None
        }
    };
    let Some((snap, layout_after)) = write_res else {
        close_child_webview(&app, &label);
        return Err(format!("Tab '{label}' was closed."));
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(
        &app,
        &snap.tabs,
        &snap.active_tab_label,
        snap.split_enabled,
        &snap.secondary_tab_label,
        snap.split_ratio,
    );
    state.request_persist(true);
    Ok(snap)
}

#[tauri::command]
async fn set_split_view(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    enabled: bool,
    secondary_label: Option<String>,
    ratio: Option<f64>,
) -> Result<AppSnapshot, String> {
    ensure_shell_webview(&webview)?;
    let clamped_ratio = ratio.map(clamp_split_ratio);

    if !enabled {
        let (snap, layout_after) = {
            let mut guard = state.core.write().await;
            guard.split_enabled = false;
            if let Some(r) = clamped_ratio {
                guard.split_ratio = r;
            }
            (guard.snapshot(), guard.layout_state())
        };
        apply_layout(&app, &layout_after);
        emit_tabs_event(
            &app,
            &snap.tabs,
            &snap.active_tab_label,
            snap.split_enabled,
            &snap.secondary_tab_label,
            snap.split_ratio,
        );
        state.request_persist(true);
        return Ok(snap);
    }

    let (active_label, existing_sec, existing_tabs) = {
        let guard = state.core.read().await;
        (
            guard.active_tab_label.clone(),
            guard.secondary_tab_label.clone(),
            guard.tabs.clone(),
        )
    };

    let requested_sec = secondary_label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // Choose target secondary tab: explicit -> existing valid secondary -> toolkit-monitor -> auto-open toolkit -> any other tab
    let mut chosen_label: Option<String> = requested_sec
        .filter(|l| existing_tabs.iter().any(|t| t.label == *l))
        .or_else(|| {
            existing_sec
                .filter(|l| {
                    active_label.as_deref() != Some(l.as_str())
                        && existing_tabs.iter().any(|t| t.label == *l)
                })
        })
        .or_else(|| {
            if active_label.as_deref() != Some("toolkit-monitor")
                && existing_tabs.iter().any(|t| t.label == "toolkit-monitor")
            {
                Some("toolkit-monitor".to_string())
            } else {
                None
            }
        });

    let mut newly_created_toolkit: Option<TabEntry> = None;
    if chosen_label.is_none() && active_label.as_deref() != Some("toolkit-monitor") {
        // Default right-hand pane: auto-open live native AGY Toolkit
        if let Ok(tk_url) = state
            .services
            .ensure_toolkit_dashboard_server(TOOLKIT_HOST_PORT)
            .await
        {
            let tk_label = "toolkit-monitor".to_string();
            let entry = TabEntry {
                label: tk_label.clone(),
                kind: TabKind::AgyToolkit,
                title: "AGY Toolkit".into(),
                custom_title: false,
                detected_title: None,
                url: tk_url,
                chat_id: None,
                bound_repo: None,
                status: TabStatus::Idle,
                hibernated: false,
                user_typing_active: false,
                active_decision_card: None,
                mentioned_cycle_ids: Vec::new(),
                mentioned_conversation_ids: Vec::new(),
                updated_at: now_iso_utc(),
                last_active_unix_secs: now_unix_secs(),
                plugin_slug: None,
            };
            newly_created_toolkit = Some(entry);
            chosen_label = Some(tk_label);
        }
    }

    if chosen_label.is_none() {
        chosen_label = existing_tabs
            .iter()
            .find(|t| active_label.as_deref() != Some(t.label.as_str()))
            .map(|t| t.label.clone());
    }

    let Some(sec_label) = chosen_label else {
        return Err("Abra ou selecione uma segunda aba para dividir a tela.".into());
    };

    let sec_entry = newly_created_toolkit
        .clone()
        .or_else(|| existing_tabs.iter().find(|t| t.label == sec_label).cloned())
        .ok_or_else(|| format!("Tab '{sec_label}' not found."))?;

    let mut sec_url = sec_entry.url.clone();
    if sec_entry.hibernated || app.get_webview(&sec_label).is_none() {
        let (fresh_url, sec_csrf) = if newly_created_toolkit.is_some() {
            (sec_entry.url.clone(), None)
        } else {
            resolve_live_tab_target(&state, &sec_entry).await?
        };
        sec_url = fresh_url;
        // Re-check tab existence & read current layout AFTER async resolution
        let (dock_now, ratio_now, overlay_now) = {
            let guard = state.core.read().await;
            if newly_created_toolkit.is_none() && !guard.tabs.iter().any(|t| t.label == sec_label) {
                return Err(format!("Tab '{sec_label}' was closed."));
            }
            (
                guard.dock_width,
                clamped_ratio.unwrap_or(guard.split_ratio),
                guard.overlay_open,
            )
        };
        let sec_bounds = resolve_pane_bounds(&app, dock_now, true, ratio_now, true)?;
        open_or_focus_child_webview_in_bounds(
            &app,
            &sec_label,
            sec_entry.kind,
            &sec_url,
            sec_bounds,
            overlay_now,
            sec_csrf.as_deref(),
        )?;
    }

    let now_secs = now_unix_secs();
    let write_res = {
        let mut guard = state.core.write().await;
        if let Some(new_tk) = newly_created_toolkit {
            if !guard.tabs.iter().any(|t| t.label == new_tk.label) {
                guard.tabs.push(new_tk);
            }
        }
        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == sec_label) {
            tab.url = sec_url;
            tab.hibernated = false;
            if tab.status == TabStatus::Hibernated {
                tab.status = TabStatus::Idle;
            }
            tab.last_active_unix_secs = now_secs;
            tab.updated_at = now_iso_utc();
            if guard.active_tab_label.as_deref() == Some(sec_label.as_str()) {
                // Keep center and right distinct by picking another tab for center if available
                let alt_primary = guard
                    .tabs
                    .iter()
                    .find(|t| t.label != sec_label)
                    .map(|t| t.label.clone());
                if let Some(alt) = alt_primary {
                    guard.active_tab_label = Some(alt);
                }
            }
            guard.split_ratio = clamped_ratio.unwrap_or(guard.split_ratio);
            guard.secondary_tab_label = Some(sec_label.clone());
            guard.split_enabled = guard.secondary_tab_label != guard.active_tab_label;
            Some((guard.snapshot(), guard.layout_state()))
        } else {
            None
        }
    };

    let Some((snap, layout_after)) = write_res else {
        close_child_webview(&app, &sec_label);
        return Err(format!("Tab '{sec_label}' was closed."));
    };

    apply_layout(&app, &layout_after);
    emit_tabs_event(
        &app,
        &snap.tabs,
        &snap.active_tab_label,
        snap.split_enabled,
        &snap.secondary_tab_label,
        snap.split_ratio,
    );
    state.request_persist(true);
    Ok(snap)
}

#[tauri::command]
async fn set_split_ratio(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    ratio: f64,
) -> Result<f64, String> {
    ensure_shell_webview(&webview)?;
    let clamped = clamp_split_ratio(ratio);
    let layout_after = {
        let mut guard = state.core.write().await;
        guard.split_ratio = clamped;
        guard.layout_state()
    };
    apply_layout(&app, &layout_after);
    state.request_persist(false);
    Ok(clamped)
}

#[tauri::command]
async fn swap_split_panes(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<AppSnapshot, String> {
    ensure_shell_webview(&webview)?;
    let now_secs = now_unix_secs();
    let (snap, layout_after) = {
        let mut guard = state.core.write().await;
        if guard.split_enabled {
            if let (Some(a), Some(b)) = (
                guard.active_tab_label.clone(),
                guard.secondary_tab_label.clone(),
            ) {
                for tab in &mut guard.tabs {
                    if tab.label == a || tab.label == b {
                        tab.last_active_unix_secs = now_secs;
                        tab.updated_at = now_iso_utc();
                    }
                }
                guard.active_tab_label = Some(b);
                guard.secondary_tab_label = Some(a);
            }
        }
        (guard.snapshot(), guard.layout_state())
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(
        &app,
        &snap.tabs,
        &snap.active_tab_label,
        snap.split_enabled,
        &snap.secondary_tab_label,
        snap.split_ratio,
    );
    state.request_persist(true);
    Ok(snap)
}

fn apply_validated_dom_url(tab: &mut TabEntry, raw_url: &str) -> bool {
    if let Ok(parsed) = validate_child_url(raw_url, false) {
        tab.url = parsed.to_string();
        true
    } else {
        false
    }
}

fn apply_gemini_tab_meta_update(
    tab: &mut TabEntry,
    title: Option<String>,
    bound_repo: Option<String>,
) {
    if let Some(raw_repo) = bound_repo {
        let trimmed = raw_repo.trim();
        tab.bound_repo = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(80).collect())
        };
    }
    if let Some(raw_title) = title {
        let trimmed = raw_title.trim();
        if trimmed.is_empty() {
            tab.custom_title = false;
            tab.title = tab
                .detected_title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    tab.bound_repo
                        .as_deref()
                        .map(|r| format!("Gemini · {r}"))
                })
                .unwrap_or_else(|| tab.label.clone());
        } else {
            tab.title = trimmed.chars().take(80).collect();
            tab.custom_title = true;
        }
    }
}

#[tauri::command]
async fn update_gemini_tab_meta(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
    title: Option<String>,
    bound_repo: Option<String>,
    url: Option<String>,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    let validated_url = if let Some(raw_u) = url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(validate_child_url(raw_u, false)?)
    } else {
        None
    };

    let (updated, tabs_snap, active_snap, split_en, sec_snap, split_r, navigate_to) = {
        let mut guard = state.core.write().await;
        let tab = guard
            .tabs
            .iter_mut()
            .find(|t| t.label == label)
            .ok_or_else(|| format!("Tab '{label}' not found."))?;
        let mut nav_target = None;
        if let Some(parsed) = validated_url {
            let next_str = parsed.to_string();
            if next_str != tab.url {
                tab.url = next_str;
                tab.detected_title = None;
                tab.chat_id = None;
                nav_target = Some(parsed);
            }
        }
        apply_gemini_tab_meta_update(tab, title, bound_repo);
        tab.updated_at = now_iso_utc();
        let cloned = tab.clone();
        (
            cloned,
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            nav_target,
        )
    };

    if let Some(parsed) = navigate_to {
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.navigate(parsed);
        }
    }
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(updated)
}

#[tauri::command]
async fn reorder_tabs(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    ordered_labels: Vec<String>,
) -> Result<Vec<TabEntry>, String> {
    ensure_shell_webview(&webview)?;
    let (tabs_snap, active_snap, split_en, sec_snap, split_r) = {
        let mut guard = state.core.write().await;
        apply_tab_order(&mut guard.tabs, &ordered_labels);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
        )
    };
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(tabs_snap)
}

#[tauri::command]
async fn hibernate_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    close_child_webview(&app, &label);
    let (updated, tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        guard.bridge_ready_counts.remove(&label);
        let tab = guard
            .tabs
            .iter_mut()
            .find(|t| t.label == label)
            .ok_or_else(|| format!("Tab '{label}' not found."))?;
        tab.hibernated = true;
        tab.status = TabStatus::Hibernated;
        tab.updated_at = now_iso_utc();
        let cloned = tab.clone();
        if guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
            guard.secondary_tab_label = None;
            guard.split_enabled = false;
        }
        (
            cloned,
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(updated)
}

#[tauri::command]
async fn close_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
) -> Result<bool, String> {
    ensure_shell_webview(&webview)?;
    close_child_webview(&app, &label);

    let (layout_after, tabs_snap, next_active, split_en, sec_snap, split_r) = {
        let mut guard = state.core.write().await;
        let before = guard.tabs.len();
        guard.tabs.retain(|t| t.label != label);
        if guard.tabs.len() == before {
            return Ok(false);
        }
        guard.bridge_ready_counts.remove(&label);
        if guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
            guard.secondary_tab_label = None;
            guard.split_enabled = false;
        }
        if guard.active_tab_label.as_deref() == Some(label.as_str()) {
            let next = guard
                .tabs
                .iter()
                .rev()
                .find(|t| guard.secondary_tab_label.as_deref() != Some(t.label.as_str()))
                .or_else(|| guard.tabs.last())
                .map(|t| t.label.clone());
            guard.active_tab_label = next;
        }
        if guard.secondary_tab_label == guard.active_tab_label {
            guard.secondary_tab_label = None;
            guard.split_enabled = false;
        }
        (
            guard.layout_state(),
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &next_active, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(true)
}

#[tauri::command]
async fn set_dock_width(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    width: f64,
) -> Result<f64, String> {
    ensure_shell_webview(&webview)?;
    let clamped = clamp_dock_width(width);
    let layout_after = {
        let mut guard = state.core.write().await;
        guard.dock_width = clamped;
        guard.layout_state()
    };
    apply_layout(&app, &layout_after);
    state.request_persist(false);
    Ok(clamped)
}

#[tauri::command]
async fn set_overlay_open(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    open: bool,
) -> Result<bool, String> {
    ensure_shell_webview(&webview)?;
    let layout_after = {
        let mut guard = state.core.write().await;
        guard.overlay_open = open;
        guard.layout_state()
    };
    apply_layout(&app, &layout_after);
    Ok(open)
}

#[tauri::command]
async fn set_notifications_muted(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    muted: bool,
) -> Result<bool, String> {
    ensure_shell_webview(&webview)?;
    state.core.write().await.muted = muted;
    let _ = app.emit("agy:state-sync", json!({ "muted": muted }));
    state.request_persist(true);
    Ok(muted)
}

#[tauri::command]
async fn set_ram_guard_minutes(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    minutes: u32,
) -> Result<u32, String> {
    ensure_shell_webview(&webview)?;
    let normalized = normalize_ram_guard_minutes(minutes);
    state.core.write().await.ram_guard_minutes = normalized;
    let _ = app.emit("agy:state-sync", json!({ "ramGuardMinutes": normalized }));
    state.request_persist(true);
    Ok(normalized)
}

#[tauri::command]
async fn actuate_gemini_decision(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
    request: DecisionActuationRequest,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;

    enum ActuateWaitKind {
        None,
        Wake {
            tab: TabEntry,
            is_primary: bool,
            is_secondary: bool,
            prior_ready: u64,
            layout_before: LayoutSnapshot,
        },
        ColdBridge {
            prior_ready: u64,
        },
    }

    let wait_kind = {
        let guard = state.core.read().await;
        if let Some(tab) = guard.tabs.iter().find(|t| t.label == label).cloned() {
            if tab.kind == TabKind::Gemini {
                let prior_ready = guard.bridge_ready_counts.get(&label).copied().unwrap_or(0);
                if tab.hibernated || app.get_webview(&label).is_none() {
                    let is_primary = guard.active_tab_label.as_deref() == Some(label.as_str());
                    let is_secondary = guard.effective_split()
                        && guard.secondary_tab_label.as_deref() == Some(label.as_str());
                    ActuateWaitKind::Wake {
                        tab,
                        is_primary,
                        is_secondary,
                        prior_ready,
                        layout_before: guard.layout_state(),
                    }
                } else if prior_ready == 0 {
                    ActuateWaitKind::ColdBridge { prior_ready }
                } else {
                    ActuateWaitKind::None
                }
            } else {
                ActuateWaitKind::None
            }
        } else {
            ActuateWaitKind::None
        }
    };

    let mut js_wait_ms: u64 = 0;
    let mut prior_ready_to_wait: Option<u64> = None;

    match wait_kind {
        ActuateWaitKind::Wake {
            tab,
            is_primary,
            is_secondary,
            prior_ready,
            layout_before,
        } => {
            let bounds = resolve_pane_bounds(
                &app,
                layout_before.dock_width,
                layout_before.split_enabled,
                layout_before.split_ratio,
                is_secondary && !is_primary,
            )?;
            let park_on_create = layout_before.overlay_open || (!is_primary && !is_secondary);
            open_or_focus_child_webview_in_bounds(
                &app,
                &label,
                TabKind::Gemini,
                &tab.url,
                bounds,
                park_on_create,
                None,
            )?;

            let now_secs = now_unix_secs();
            let write_res = {
                let mut guard = state.core.write().await;
                if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == label) {
                    t.hibernated = false;
                    t.status = TabStatus::Idle;
                    t.last_active_unix_secs = now_secs;
                    t.updated_at = now_iso_utc();
                    Some((
                        guard.tabs.clone(),
                        guard.active_tab_label.clone(),
                        guard.split_enabled,
                        guard.secondary_tab_label.clone(),
                        guard.split_ratio,
                        guard.layout_state(),
                    ))
                } else {
                    None
                }
            };
            let Some((tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after)) =
                write_res
            else {
                close_child_webview(&app, &label);
                return Err(format!("Tab '{label}' was closed while waking up."));
            };
            apply_layout(&app, &layout_after);
            emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
            state.request_persist(true);
            prior_ready_to_wait = Some(prior_ready);
        }
        ActuateWaitKind::ColdBridge { prior_ready } => {
            prior_ready_to_wait = Some(prior_ready);
        }
        ActuateWaitKind::None => {}
    }

    if let Some(prior_ready) = prior_ready_to_wait {
        let start = tokio::time::Instant::now();
        let max_rust_wait = Duration::from_millis(ACTUATE_WAKE_TIMEOUT_MS);
        loop {
            let Some(wv) = app.get_webview(&label) else {
                close_child_webview(&app, &label);
                return Err(format!("Gemini WebView '{label}' was closed while waking up."));
            };
            let (tab_still_exists, ready_seen) = {
                let guard = state.core.read().await;
                let exists = guard.tabs.iter().any(|t| t.label == label);
                let ready = guard.bridge_ready_counts.get(&label).copied().unwrap_or(0) > prior_ready;
                (exists, ready)
            };
            if !tab_still_exists {
                close_child_webview(&app, &label);
                return Err(format!("Tab '{label}' was closed while waking up."));
            }
            let url_committed = wv
                .url()
                .ok()
                .map(|u| matches!(u.scheme(), "https" | "http"))
                .unwrap_or(false);
            let elapsed = start.elapsed();
            if ready_seen && url_committed {
                let rem = ACTUATE_WAKE_TIMEOUT_MS.saturating_sub(elapsed.as_millis() as u64);
                js_wait_ms = rem.max(2_000);
                break;
            }
            if elapsed >= max_rust_wait {
                return Err(format!(
                    "Gemini tab '{label}' did not become ready within {}s (offline or sign-in required).",
                    ACTUATE_WAKE_TIMEOUT_MS / 1000
                ));
            }
            tokio::time::sleep(Duration::from_millis(ACTUATE_WAKE_POLL_MS)).await;
        }
    }

    eval_actuate_decision_with_wait(&app, &label, &request, js_wait_ms)?;

    let now_secs = now_unix_secs();
    let (notice, notices_snap, tabs_snap, active_snap, split_en, sec_snap, split_r) = {
        let mut guard = state.core.write().await;
        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == label) {
            if request.mode == "card_option" {
                tab.active_decision_card = None;
                if tab.status == TabStatus::WaitingDecision {
                    tab.status = TabStatus::Idle;
                }
            }
            tab.last_active_unix_secs = now_secs;
            tab.updated_at = now_iso_utc();
        }
        let mut resolved_any = false;
        for n in &mut guard.notices {
            if n.tab_label.as_deref() == Some(label.as_str())
                && n.decision_card.is_some()
                && !n.resolved
            {
                n.resolved = true;
                resolved_any = true;
            }
        }
        let detail = if !request.option_labels.is_empty() {
            format!("Opção enviada: {}", request.option_labels.join(", "))
        } else if !request.prompt_text.is_empty() {
            request.prompt_text.chars().take(120).collect()
        } else {
            request.free_text.chars().take(120).collect()
        };
        let mut n = NoticeItem::simple("gemini", "info", format!("Enviado para {label}"), detail);
        n.tab_label = Some(label.clone());
        let saved = guard.push_notice(n);
        let notices_snap = if resolved_any {
            Some(guard.notices.clone())
        } else {
            None
        };
        (
            saved,
            notices_snap,
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
        )
    };
    if let Some(notices) = notices_snap {
        let _ = app.emit("agy:state-sync", json!({ "notices": notices }));
    } else {
        let _ = app.emit("agy:notice", &notice);
    }
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    Ok(json!({ "ok": true, "label": label }))
}

/// Receives live DOM events emitted by `desktop/shared/gemini_dom_bridge.js` inside `gemini-*` child WebViews.
#[tauri::command]
async fn gemini_dom_event(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
    event: String,
    payload: Value,
) -> Result<(), String> {
    // Strictly bind event source to the emitting child WebView label (`gemini-*`).
    let caller_label = webview.label().to_string();
    if !caller_label.starts_with("gemini-") {
        return Err("Forbidden: gemini_dom_event only accepted from gemini-* webviews.".into());
    }
    let effective_label = if label == caller_label {
        label
    } else {
        caller_label
    };

    let mut emitted_notice: Option<(NoticeItem, bool)> = None;
    let mut nudge_action = None;
    let mut resolved_notices_changed = false;
    let now_secs = now_unix_secs();

    let (
        tabs_snap,
        active_snap,
        split_en,
        sec_snap,
        split_r,
        muted,
        synced_notices,
        should_emit_tabs,
        should_persist_meta,
    ) = {
        let mut guard = state.core.write().await;
        if event == "bridge_ready" {
            let entry = guard
                .bridge_ready_counts
                .entry(effective_label.clone())
                .or_insert(0);
            *entry = entry.saturating_add(1);
        }
        let muted = guard.muted;
        let mcp_clone = guard.mcp_telemetry.clone();
        let is_visible = guard.active_tab_label.as_deref() == Some(effective_label.as_str())
            || (guard.effective_split()
                && guard.secondary_tab_label.as_deref() == Some(effective_label.as_str()));
        let mut clear_decision_notices = false;
        let before_tab = guard
            .tabs
            .iter()
            .find(|t| t.label == effective_label)
            .cloned();

        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
            if let Some(url) = payload.get("url").and_then(Value::as_str) {
                apply_validated_dom_url(tab, url);
            }
            if let Some(chat_val) = payload.get("chatId") {
                let next_chat = chat_val.as_str().filter(|s| !s.is_empty());
                if tab.chat_id.as_deref() != next_chat {
                    if tab.chat_id.is_some() {
                        tab.detected_title = None;
                    }
                    tab.chat_id = next_chat.map(str::to_string);
                }
            }
            let conv_title = payload
                .get("conversationTitle")
                .or_else(|| payload.get("snapshot").and_then(|s| s.get("conversationTitle")))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(next_title) = conv_title {
                let trimmed_80: String = next_title.chars().take(80).collect();
                tab.detected_title = Some(trimmed_80.clone());
                if !tab.custom_title {
                    tab.title = trimmed_80;
                }
            }
            if let Some(typing) = payload.get("userTypingActive").and_then(Value::as_bool) {
                tab.user_typing_active = typing;
            }
            if let Some(arr) = payload.get("mentionedCycleIds").and_then(Value::as_array) {
                tab.mentioned_cycle_ids = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
            }
            if let Some(arr) = payload
                .get("mentionedConversationIds")
                .and_then(Value::as_array)
            {
                tab.mentioned_conversation_ids = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
            }

            let awaiting_card = payload
                .get("awaitingUserDecisionCard")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let parsed_card = payload
                .get("decisionCard")
                .and_then(|v| serde_json::from_value::<DecisionCardPayload>(v.clone()).ok());
            if awaiting_card {
                tab.active_decision_card = parsed_card.clone();
                tab.status = TabStatus::WaitingDecision;
            } else if event == "decision_card_changed" {
                tab.active_decision_card = None;
                clear_decision_notices = true;
                if tab.status == TabStatus::WaitingDecision {
                    tab.status = TabStatus::Idle;
                }
            }

            let is_streaming = payload
                .get("isStreaming")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if is_streaming {
                tab.status = TabStatus::Streaming;
            } else if !awaiting_card && tab.status == TabStatus::Streaming {
                tab.status = TabStatus::Idle;
            }

            let meta_changed = before_tab
                .as_ref()
                .map(|b| {
                    b.url != tab.url
                        || b.chat_id != tab.chat_id
                        || b.title != tab.title
                        || b.custom_title != tab.custom_title
                        || b.detected_title != tab.detected_title
                })
                .unwrap_or(false);

            let has_live_activity = event != "heartbeat"
                || is_visible
                || is_streaming
                || awaiting_card
                || tab.user_typing_active
                || matches!(tab.status, TabStatus::Streaming | TabStatus::WaitingDecision)
                || tab.active_decision_card.is_some()
                || meta_changed;
            if has_live_activity {
                tab.last_active_unix_secs = now_secs;
            }

            tab.updated_at = now_iso_utc();
            let tab_title = tab.title.clone();

            match event.as_str() {
                "decision_card_changed" if awaiting_card => {
                    let detail = parsed_card
                        .as_ref()
                        .map(|c| c.question_text.clone())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "Decisão aguardando sua escolha no Gemini.".into());
                    let mut notice = NoticeItem::simple(
                        "decision",
                        "warn",
                        format!("Decisão pendente · {tab_title}"),
                        detail,
                    );
                    notice.tab_label = Some(effective_label.clone());
                    notice.decision_card = parsed_card;
                    emitted_notice = Some((guard.push_notice(notice), true));
                }
                "turn_settled" => {
                    let kind = payload
                        .get("classification")
                        .and_then(|c| c.get("kind"))
                        .and_then(Value::as_str)
                        .unwrap_or("NORMAL");
                    match kind {
                        "WAITING_USER_DECISION" => {
                            if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
                                t.status = TabStatus::WaitingDecision;
                            }
                            let excerpt = payload
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or("O agente pediu sua decisão.")
                                .chars()
                                .take(180)
                                .collect::<String>();
                            let mut notice = NoticeItem::simple(
                                "decision",
                                "warn",
                                format!("Decisão solicitada · {tab_title}"),
                                excerpt,
                            );
                            notice.tab_label = Some(effective_label.clone());
                            notice.decision_card = parsed_card;
                            emitted_notice = Some((guard.push_notice(notice), true));
                        }
                        "ALL_COMPLETE" => {
                            if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
                                t.status = TabStatus::Complete;
                            }
                            let mut notice = NoticeItem::simple(
                                "gemini",
                                "success",
                                format!("Plano concluído · {tab_title}"),
                                "Todas as fases foram concluídas. Você pode hibernar esta aba para liberar RAM.",
                            );
                            notice.tab_label = Some(effective_label.clone());
                            emitted_notice = Some((guard.push_notice(notice), true));
                        }
                        _ => {
                            if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
                                t.status = TabStatus::Idle;
                            }
                        }
                    }
                    nudge_action = guard
                        .watchdog
                        .on_tab_turn_settled(&effective_label, kind, &mcp_clone);
                }
                "disconnect_detected" => {
                    if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
                        t.status = TabStatus::Error;
                    }
                    let reason = payload
                        .get("disconnectSignal")
                        .and_then(|d| d.get("matchedPhrase"))
                        .and_then(Value::as_str)
                        .unwrap_or("Desconexão detectada no Gemini");
                    let mut notice = NoticeItem::simple(
                        "gemini",
                        "error",
                        format!("Conexão interrompida · {tab_title}"),
                        reason,
                    );
                    notice.tab_label = Some(effective_label.clone());
                    emitted_notice = Some((guard.push_notice(notice), true));
                }
                _ => {}
            }
        }

        if clear_decision_notices {
            for n in &mut guard.notices {
                if n.tab_label.as_deref() == Some(effective_label.as_str())
                    && n.decision_card.is_some()
                    && !n.resolved
                {
                    n.resolved = true;
                    resolved_notices_changed = true;
                }
            }
        }

        let synced_notices = if resolved_notices_changed {
            Some(guard.notices.clone())
        } else {
            None
        };
        let (tabs_changed, should_persist_meta) = match (
            before_tab.as_ref(),
            guard.tabs.iter().find(|t| t.label == effective_label),
        ) {
            (Some(before), Some(after)) => {
                let mut normalized = after.clone();
                normalized.updated_at = before.updated_at.clone();
                normalized.last_active_unix_secs = before.last_active_unix_secs;
                let meta_diff = before.url != after.url
                    || before.chat_id != after.chat_id
                    || before.title != after.title
                    || before.custom_title != after.custom_title
                    || before.detected_title != after.detected_title;
                (&normalized != before, meta_diff)
            }
            (None, None) => (false, false),
            _ => (true, false),
        };
        let should_emit_tabs = event != "heartbeat" || tabs_changed;
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            muted,
            synced_notices,
            should_emit_tabs,
            should_persist_meta,
        )
    };

    if should_emit_tabs {
        emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    }
    if should_persist_meta {
        state.request_persist(true);
    }
    if let Some(notices) = synced_notices {
        let _ = app.emit("agy:state-sync", json!({ "notices": notices }));
    }
    if let Some((notice, should_toast)) = emitted_notice {
        emit_notice_and_maybe_toast(&app, &notice, muted, should_toast);
    }

    if let Some(nudge) = nudge_action {
        let req = DecisionActuationRequest {
            mode: "composer_prompt".into(),
            option_indices: vec![],
            option_labels: vec![],
            free_text: String::new(),
            prompt_text: nudge.prompt,
            ensure_mention: nudge.force_mention_chip,
            force: true,
        };
        let _ = eval_actuate_decision(&app, &nudge.tab_label, &req);
        let notice = {
            let mut guard = state.core.write().await;
            let mut n = NoticeItem::simple(
                "system",
                "warn",
                "Escudo anti-50min acionado",
                format!(
                    "Conector MCP estava frio — reenvio automático com @Agy para ciclo {}.",
                    nudge.cycle_id
                ),
            );
            n.tab_label = Some(nudge.tab_label);
            n.cycle_id = Some(nudge.cycle_id);
            guard.push_notice(n)
        };
        let _ = app.emit("agy:notice", &notice);
    }

    Ok(())
}

#[tauri::command]
async fn update_host_config(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    mode: String,
    base_url: String,
    token: String,
    antigravity_hub_url: Option<String>,
    antigravity_remote_url: Option<String>,
) -> Result<HostConfig, String> {
    ensure_shell_webview(&webview)?;
    let (next, bridge_snap) = {
        let mut guard = state.core.write().await;
        let updated = HostConfig {
            mode,
            base_url,
            token,
            antigravity_hub_url: antigravity_hub_url
                .unwrap_or_else(|| guard.host_config.antigravity_hub_url.clone()),
            antigravity_remote_url: antigravity_remote_url
                .unwrap_or_else(|| guard.host_config.antigravity_remote_url.clone()),
        }
        .normalized();
        let host_changed = guard.host_config.mode != updated.mode
            || guard.host_config.base_url != updated.base_url;
        guard.host_config = updated.clone();
        guard.bridge_status.mode = updated.mode.clone();
        guard.bridge_status.base_url = updated.base_url.clone();
        if host_changed {
            guard.watchdog.reset_baseline();
        }
        (updated, guard.bridge_status.clone())
    };
    save_persisted_host_config(&next);
    let _ = state.host_tx.send(next.clone());
    let _ = app.emit(
        "agy:state-sync",
        json!({ "hostConfig": next, "bridgeStatus": bridge_snap }),
    );

    let notice = {
        let mut guard = state.core.write().await;
        guard.push_notice(NoticeItem::simple(
            "system",
            "info",
            "Conexão Bridge atualizada",
            format!("Modo {} em {}", next.mode, next.base_url),
        ))
    };
    let _ = app.emit("agy:notice", &notice);
    Ok(next)
}

#[tauri::command]
async fn control_cycle(
    webview: Webview,
    state: State<'_, AppState>,
    cycle_id: String,
    action: String,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let cfg = state.core.read().await.host_config.clone();
    let url = format!("{}/bridge/cycle-control", cfg.base_url);
    let req = apply_bridge_headers(
        state
            .http
            .post(&url)
            .json(&json!({ "cycleId": cycle_id, "action": action })),
        &cfg,
    );
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed sending cycle control: {e}"))?;
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid cycle control response: {e}"))?;
    Ok(body)
}

#[tauri::command]
async fn get_cycle_diff_details(
    webview: Webview,
    state: State<'_, AppState>,
    cycle_id: String,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let trimmed = cycle_id.trim();
    if trimmed.is_empty() {
        return Err("cycle_id is required.".into());
    }
    let cfg = state.core.read().await.host_config.clone();
    let mut url = url::Url::parse(&format!("{}/bridge/cycle-diff", cfg.base_url))
        .map_err(|e| format!("Invalid Bridge URL: {e}"))?;
    url.query_pairs_mut().append_pair("cycleId", trimmed);

    let resp = apply_bridge_headers(
        state.http.get(url).timeout(Duration::from_secs(15)),
        &cfg,
    )
    .send()
    .await
    .map_err(|e| format!("Failed fetching cycle diff: {e}"))?;
    let status = resp.status();
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid cycle diff response: {e}"))?;
    if !status.is_success() {
        let msg = body
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Failed fetching cycle diff.");
        return Err(format!("HTTP {}: {msg}", status.as_u16()));
    }
    Ok(body)
}

#[tauri::command]
async fn fetch_cycle_visual_artifact(
    webview: Webview,
    state: State<'_, AppState>,
    cycle_id: String,
    index: usize,
) -> Result<String, String> {
    ensure_shell_webview(&webview)?;
    let trimmed = cycle_id.trim();
    if trimmed.is_empty() {
        return Err("cycle_id is required.".into());
    }
    if index >= MAX_VISUAL_ARTIFACT_INDEX {
        return Err(format!(
            "Artifact index out of range (expected 0..{}).",
            MAX_VISUAL_ARTIFACT_INDEX - 1
        ));
    }
    let cfg = state.core.read().await.host_config.clone();
    let mut url = url::Url::parse(&format!("{}/bridge/cycle-artifact", cfg.base_url))
        .map_err(|e| format!("Invalid Bridge URL: {e}"))?;
    url.query_pairs_mut()
        .append_pair("cycleId", trimmed)
        .append_pair("index", &index.to_string());

    let mut resp = apply_bridge_headers(
        state.http.get(url).timeout(Duration::from_secs(30)),
        &cfg,
    )
    .send()
    .await
    .map_err(|e| format!("Failed fetching visual artifact: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let detail = resp.text().await.unwrap_or_default();
        return Err(format!(
            "HTTP {}: {}",
            status.as_u16(),
            detail.chars().take(200).collect::<String>()
        ));
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_VISUAL_ARTIFACT_BYTES as u64 {
            return Err("Visual artifact exceeds 16 MiB limit.".into());
        }
    }
    let mime = sanitize_artifact_mime(
        resp.headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
    )?;
    let initial_cap = resp
        .content_length()
        .map(|n| n.min(MAX_VISUAL_ARTIFACT_BYTES as u64) as usize)
        .unwrap_or(0);
    let mut bytes = Vec::with_capacity(initial_cap);
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed reading visual artifact chunk: {e}"))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_VISUAL_ARTIFACT_BYTES {
            return Err("Visual artifact exceeds 16 MiB limit.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err("Visual artifact payload is empty.".into());
    }
    let prefix = format!("data:{mime};base64,");
    let mut data_url = String::with_capacity(prefix.len() + bytes.len().div_ceil(3) * 4);
    data_url.push_str(&prefix);
    encode_base64_into(&bytes, &mut data_url);
    Ok(data_url)
}

#[tauri::command]
async fn activate_project_workspace(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    repo_name: String,
    split_with_toolkit: Option<bool>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let trimmed = repo_name.trim();
    if trimmed.is_empty() {
        return Err("repo_name is required.".into());
    }
    let bounded_repo: String = trimmed.chars().take(80).collect();
    let want_toolkit_split = split_with_toolkit == Some(true);

    // Resolve AGY Toolkit server before creating any new WebViews so failures leave zero orphan WebViews.
    let toolkit_url = if want_toolkit_split {
        Some(
            state
                .services
                .ensure_toolkit_dashboard_server(TOOLKIT_HOST_PORT)
                .await?,
        )
    } else {
        None
    };

    let existing_tab = {
        let guard = state.core.read().await;
        find_project_gemini_tab(&guard.tabs, &bounded_repo).cloned()
    };

    let mut newly_created_gemini: Option<TabEntry> = None;
    let mut refreshed_existing_url: Option<String> = None;
    let mut created_gemini_webview = false;
    let mut created_toolkit_webview = false;
    let tab_label: String;

    if let Some(existing) = existing_tab {
        tab_label = existing.label.clone();
        let was_missing_wv = app.get_webview(&tab_label).is_none();
        if existing.hibernated || was_missing_wv {
            let (fresh_url, _) = resolve_live_tab_target(&state, &existing).await?;
            let layout_now = {
                let guard = state.core.read().await;
                if !guard.tabs.iter().any(|t| t.label == tab_label) {
                    return Err(format!("Tab '{tab_label}' was closed."));
                }
                guard.layout_state()
            };
            let bounds = resolve_pane_bounds(
                &app,
                layout_now.dock_width,
                layout_now.split_enabled || want_toolkit_split,
                layout_now.split_ratio,
                false,
            )?;
            open_or_focus_child_webview_in_bounds(
                &app,
                &tab_label,
                TabKind::Gemini,
                &fresh_url,
                bounds,
                layout_now.overlay_open,
                None,
            )?;
            created_gemini_webview = was_missing_wv;
            refreshed_existing_url = Some(fresh_url);
        }
    } else {
        let num = TAB_COUNTER.fetch_add(1, Ordering::Relaxed);
        let label = format!("gemini-{num}");
        let target_url = "https://gemini.google.com/app".to_string();
        let layout_before = state.core.read().await.layout_state();
        let bounds = resolve_pane_bounds(
            &app,
            layout_before.dock_width,
            layout_before.split_enabled || want_toolkit_split,
            layout_before.split_ratio,
            false,
        )?;
        open_or_focus_child_webview_in_bounds(
            &app,
            &label,
            TabKind::Gemini,
            &target_url,
            bounds,
            layout_before.overlay_open,
            None,
        )?;
        created_gemini_webview = true;
        let now_secs = now_unix_secs();
        newly_created_gemini = Some(TabEntry {
            label: label.clone(),
            kind: TabKind::Gemini,
            title: format!("Gemini · {bounded_repo}"),
            custom_title: false,
            detected_title: None,
            url: target_url,
            chat_id: None,
            bound_repo: Some(bounded_repo.clone()),
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            mentioned_cycle_ids: Vec::new(),
            mentioned_conversation_ids: Vec::new(),
            updated_at: now_iso_utc(),
            last_active_unix_secs: now_secs,
            plugin_slug: None,
        });
        tab_label = label;
    }

    if let Some(ref tk_url) = toolkit_url {
        let layout_now = state.core.read().await.layout_state();
        let tk_was_missing = app.get_webview("toolkit-monitor").is_none();
        if let Err(err) = resolve_pane_bounds(
            &app,
            layout_now.dock_width,
            true,
            layout_now.split_ratio,
            true,
        )
        .and_then(|sec_bounds| {
            open_or_focus_child_webview_in_bounds(
                &app,
                "toolkit-monitor",
                TabKind::AgyToolkit,
                tk_url,
                sec_bounds,
                layout_now.overlay_open,
                None,
            )
        }) {
            if created_gemini_webview {
                close_child_webview(&app, &tab_label);
            }
            return Err(err);
        }
        created_toolkit_webview = tk_was_missing;
    }

    let now_secs = now_unix_secs();
    let created_new_gemini = newly_created_gemini.is_some();
    let write_res = {
        let mut guard = state.core.write().await;
        if let Some(new_entry) = newly_created_gemini {
            guard.tabs.push(new_entry);
        } else if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == tab_label) {
            if let Some(url) = refreshed_existing_url {
                tab.url = url;
            }
            if tab.hibernated || tab.status == TabStatus::Hibernated {
                tab.hibernated = false;
                tab.status = TabStatus::Idle;
            }
            tab.last_active_unix_secs = now_secs;
            tab.updated_at = now_iso_utc();
        } else {
            if created_gemini_webview {
                close_child_webview(&app, &tab_label);
            }
            if created_toolkit_webview && !guard.tabs.iter().any(|t| t.label == "toolkit-monitor") {
                close_child_webview(&app, "toolkit-monitor");
            }
            return Err(format!("Tab '{tab_label}' was closed."));
        }

        if let Some(tk_url) = toolkit_url {
            if let Some(tk_tab) = guard.tabs.iter_mut().find(|t| t.label == "toolkit-monitor") {
                tk_tab.url = tk_url;
                tk_tab.hibernated = false;
                if tk_tab.status == TabStatus::Hibernated {
                    tk_tab.status = TabStatus::Idle;
                }
                tk_tab.last_active_unix_secs = now_secs;
                tk_tab.updated_at = now_iso_utc();
            } else {
                guard.tabs.push(TabEntry {
                    label: "toolkit-monitor".into(),
                    kind: TabKind::AgyToolkit,
                    title: "AGY Toolkit".into(),
                    custom_title: false,
                    detected_title: None,
                    url: tk_url,
                    chat_id: None,
                    bound_repo: None,
                    status: TabStatus::Idle,
                    hibernated: false,
                    user_typing_active: false,
                    active_decision_card: None,
                    mentioned_cycle_ids: Vec::new(),
                    mentioned_conversation_ids: Vec::new(),
                    updated_at: now_iso_utc(),
                    last_active_unix_secs: now_secs,
                    plugin_slug: None,
                });
            }
            guard.active_tab_label = Some(tab_label.clone());
            guard.secondary_tab_label = Some("toolkit-monitor".into());
            guard.split_enabled = true;
        } else {
            if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(tab_label.as_str()) {
                if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != &tab_label) {
                    guard.secondary_tab_label = Some(prev);
                }
            }
            guard.active_tab_label = Some(tab_label.clone());
        }

        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = write_res;
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    state.request_persist(true);
    Ok(json!({
        "ok": true,
        "tabLabel": tab_label,
        "repoName": bounded_repo,
        "created": created_new_gemini,
        "splitEnabled": split_en,
    }))
}

/// Receives global keyboard shortcut relay events from known child WebViews.
#[tauri::command]
async fn child_hotkey_event(
    app: AppHandle,
    webview: Webview,
    action: String,
) -> Result<(), String> {
    let caller = webview.label();
    if !is_allowed_child_hotkey_webview(caller) {
        return Err(
            "Forbidden: child_hotkey_event only accepted from known child webviews.".into(),
        );
    }
    let trimmed = action.trim();
    if !is_allowed_child_hotkey_action(trimmed) {
        return Err(format!("Unsupported hotkey action: '{trimmed}'."));
    }
    let _ = app.emit("agy:hotkey", json!({ "action": trimmed }));
    Ok(())
}

#[tauri::command]
async fn list_plugins(
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<Vec<PluginInfo>, String> {
    ensure_shell_webview(&webview)?;
    let list = default_plugins_dir()
        .map(|d| scan_plugins_in_dir(&d))
        .unwrap_or_default();
    state.core.write().await.plugins = list.clone();
    Ok(list)
}

#[tauri::command]
async fn install_third_party_plugin(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    source: String,
) -> Result<PluginInstallResult, String> {
    ensure_shell_webview(&webview)?;
    let plugins_dir = default_plugins_dir()
        .ok_or_else(|| "Could not determine ~/.gemini/config/plugins directory.".to_string())?;
    let res = install_plugin_in_dir(&plugins_dir, &source).await?;
    let updated_plugins = scan_plugins_in_dir(&plugins_dir);

    let (notice, muted) = {
        let mut guard = state.core.write().await;
        guard.plugins = updated_plugins.clone();
        let routes = if res.plugin.routed_targets.is_empty() {
            "registrado no diretório de plugins".into()
        } else {
            format!("rotas ativas: {}", res.plugin.routed_targets.join(", "))
        };
        let n = guard.push_notice(NoticeItem::simple(
            "plugin",
            "success",
            format!("Plugin instalado · {}", res.plugin.display_name),
            routes,
        ));
        (n, guard.muted)
    };
    let _ = app.emit("agy:plugins-updated", &updated_plugins);
    emit_notice_and_maybe_toast(&app, &notice, muted, true);

    if res.plugin.is_usage_monitor {
        if let Some(home) = user_home_dir() {
            let tele = poll_usage_monitor_telemetry(&plugins_dir, &home, None).await;
            state.core.write().await.usage_monitor = tele.clone();
            let _ = app.emit("agy:usage-updated", &tele);
        }
    }

    Ok(res)
}

#[tauri::command]
async fn update_third_party_plugin(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    slug: String,
) -> Result<PluginActionResult, String> {
    ensure_shell_webview(&webview)?;
    let plugins_dir = default_plugins_dir()
        .ok_or_else(|| "Could not determine plugins directory.".to_string())?;
    let res = update_plugin_in_dir(&plugins_dir, &slug).await?;
    let updated_plugins = scan_plugins_in_dir(&plugins_dir);
    let notice = {
        let mut guard = state.core.write().await;
        guard.plugins = updated_plugins.clone();
        guard.push_notice(NoticeItem::simple(
            "plugin",
            "info",
            format!("Plugin atualizado · {slug}"),
            res.message.clone(),
        ))
    };
    let _ = app.emit("agy:plugins-updated", &updated_plugins);
    let _ = app.emit("agy:notice", &notice);
    Ok(res)
}

#[tauri::command]
async fn remove_third_party_plugin(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    slug: String,
) -> Result<PluginActionResult, String> {
    ensure_shell_webview(&webview)?;
    let plugins_dir = default_plugins_dir()
        .ok_or_else(|| "Could not determine plugins directory.".to_string())?;
    let res = remove_plugin_in_dir(&plugins_dir, &slug)?;
    let updated_plugins = scan_plugins_in_dir(&plugins_dir);
    let notice = {
        let mut guard = state.core.write().await;
        guard.plugins = updated_plugins.clone();
        guard.push_notice(NoticeItem::simple(
            "plugin",
            "info",
            format!("Plugin removido · {slug}"),
            res.message.clone(),
        ))
    };
    let _ = app.emit("agy:plugins-updated", &updated_plugins);
    let _ = app.emit("agy:notice", &notice);
    Ok(res)
}

#[tauri::command]
async fn refresh_usage_monitor(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<UsageMonitorTelemetry, String> {
    ensure_shell_webview(&webview)?;
    let Some(plugins_dir) = default_plugins_dir() else {
        return Ok(UsageMonitorTelemetry::default());
    };
    let Some(home) = user_home_dir() else {
        return Ok(UsageMonitorTelemetry::default());
    };
    let cached_panel_url = state.core.read().await.usage_monitor.panel_url.clone();
    let tele = poll_usage_monitor_telemetry(&plugins_dir, &home, cached_panel_url).await;
    state.core.write().await.usage_monitor = tele.clone();
    let _ = app.emit("agy:usage-updated", &tele);
    Ok(tele)
}

#[tauri::command]
async fn repair_public_tunnel(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<String, String> {
    ensure_shell_webview(&webview)?;
    let host_cfg = state.core.read().await.host_config.clone();
    if !host_cfg.is_local() {
        return Err("Reparo de Tailscale Funnel só está disponível no Modo Local.".into());
    }
    let local_port = parse_host_port(&host_cfg.base_url, 4877)
        .map(|(_, port, _)| port)
        .unwrap_or(4877);

    {
        let mut guard = state.core.write().await;
        guard.tunnel_watchdog.mark_manual_repair_started(now_unix_secs());
    }
    let repair_res = state.services.repair_tailscale_funnel(local_port).await;
    {
        let mut guard = state.core.write().await;
        guard.tunnel_watchdog.finish_repair();
    }

    match repair_res {
        Ok(msg) => {
            push_system_notice(
                &app,
                &state,
                "success",
                "Túnel MCP público restaurado",
                format!("Tailscale Funnel reativado para localhost:{local_port}. {msg}"),
                false,
            )
            .await;
            Ok(msg)
        }
        Err(err) => {
            push_system_notice(
                &app,
                &state,
                "error",
                "Falha ao reparar túnel MCP público",
                format!(
                    "Não foi possível restaurar o Tailscale Funnel ({err}). Verifique se o serviço Tailscale está ativo."
                ),
                true,
            )
            .await;
            Err(err)
        }
    }
}

#[tauri::command]
async fn send_desktop_notification(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    title: String,
    body: String,
) -> Result<bool, String> {
    ensure_shell_webview(&webview)?;
    if state.core.read().await.muted {
        return Ok(false);
    }
    let _ = app.notification().builder().title(&title).body(&body).show();
    Ok(true)
}

fn spawn_tunnel_auto_heal(
    app: AppHandle,
    core: Arc<RwLock<CoreState>>,
    services: ServiceManager,
    local_port: u16,
) {
    tauri::async_runtime::spawn(async move {
        let res = services.repair_tailscale_funnel(local_port).await;
        let (notice, muted, toast) = {
            let mut guard = core.write().await;
            guard.tunnel_watchdog.finish_repair();
            let (sev, title, detail, should_toast) = match res {
                Ok(msg) => (
                    "success",
                    "Túnel MCP público auto-restaurado",
                    format!(
                        "Tailscale Funnel reconectado automaticamente para localhost:{local_port}. {msg}"
                    ),
                    false,
                ),
                Err(err) => (
                    "warn",
                    "Túnel MCP público offline — atenção necessária",
                    format!(
                        "Tentativa automática de reparar Tailscale Funnel falhou ({err}). Pode ser necessário reiniciar o serviço Tailscale."
                    ),
                    true,
                ),
            };
            let n = guard.push_notice(NoticeItem::simple("system", sev, title, detail));
            (n, guard.muted, should_toast)
        };
        emit_notice_and_maybe_toast(&app, &notice, muted, toast);
    });
}

// =========================================================================
// Background Loops (Bridge SSE + Watchdog, Hub Supervisor, Toolkit Tailer, Usage Poller)
// =========================================================================

async fn refresh_bridge_status_and_watchdog(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    services: &ServiceManager,
    http: &reqwest::Client,
    cfg: &HostConfig,
) {
    let status_url = format!("{}/bridge/status", cfg.base_url);
    let req = apply_bridge_headers(http.get(&status_url), cfg);
    let Ok(resp) = req.timeout(Duration::from_secs(6)).send().await else {
        return;
    };
    let Ok(val) = resp.json::<Value>().await else {
        return;
    };
    if val.get("ok").and_then(Value::as_bool) != Some(true) {
        return;
    }

    let (conn, cycles, repos, mcp) = parse_bridge_status_payload(&val, cfg);
    let tunnel = parse_public_tunnel_fields(val.get("publicTunnel"));
    let now_secs = now_unix_secs();
    let (wake_actions, trigger_tunnel_heal) = {
        let mut guard = core.write().await;
        guard.bridge_status = conn.clone();
        guard.mcp_telemetry = mcp.clone();
        guard.cycles = cycles.clone();
        guard.repos = repos.clone();
        let tabs_clone = guard.tabs.clone();
        let wakes = guard
            .watchdog
            .evaluate_cycles(&tabs_clone, &cycles, &mcp, now_secs);
        let heal = guard.tunnel_watchdog.record_check(
            conn.connected,
            cfg.is_local(),
            conn.tunnel_healthy,
            tunnel.last_checked_at.as_deref(),
            tunnel.consecutive_failures,
            now_secs,
        );
        (wakes, heal)
    };

    if trigger_tunnel_heal {
        let local_port = parse_host_port(&cfg.base_url, 4877)
            .map(|(_, port, _)| port)
            .unwrap_or(4877);
        spawn_tunnel_auto_heal(app.clone(), core.clone(), services.clone(), local_port);
    }

    let _ = app.emit(
        "agy:bridge-updated",
        json!({
            "bridgeStatus": conn,
            "cycles": cycles,
            "repos": repos,
        }),
    );

    for action in wake_actions {
        let req = DecisionActuationRequest {
            mode: "composer_prompt".into(),
            option_indices: vec![],
            option_labels: vec![],
            free_text: String::new(),
            prompt_text: action.prompt,
            ensure_mention: action.force_mention_chip,
            force: true,
        };
        if eval_actuate_decision(app, &action.tab_label, &req).is_ok() {
            let notice = {
                let mut guard = core.write().await;
                let mut n = NoticeItem::simple(
                    "cycle",
                    "info",
                    format!("Watchdog acordou {}", action.tab_label),
                    format!("Ciclo {} pronto para revisão ({})", action.cycle_id, action.reason),
                );
                n.tab_label = Some(action.tab_label);
                n.cycle_id = Some(action.cycle_id);
                guard.push_notice(n)
            };
            let _ = app.emit("agy:notice", &notice);
        }
    }
}

fn spawn_bridge_sse_loop(
    app: AppHandle,
    core: Arc<RwLock<CoreState>>,
    services: ServiceManager,
    http: reqwest::Client,
    mut host_rx: watch::Receiver<HostConfig>,
) {
    tauri::async_runtime::spawn(async move {
        let mut last_event_id: Option<String> = None;
        let mut backoff_ms: u64 = 500;

        loop {
            let cfg = host_rx.borrow().clone();

            if cfg.is_local() {
                if let Err(err) = services.ensure_local_orchestrator(&cfg.base_url).await {
                    let mut guard = core.write().await;
                    guard.bridge_status.connected = false;
                    guard.bridge_status.connector_warm = false;
                    guard.mcp_telemetry.connector_warm = false;
                    guard.bridge_status.last_error = Some(err);
                    let _ = app.emit(
                        "agy:bridge-updated",
                        json!({
                            "bridgeStatus": guard.bridge_status,
                            "cycles": guard.cycles,
                            "repos": guard.repos,
                        }),
                    );
                }
            }

            refresh_bridge_status_and_watchdog(&app, &core, &services, &http, &cfg).await;

            let mut sse_url = format!("{}/bridge/events?stream=1", cfg.base_url);
            if let Some(id) = &last_event_id {
                sse_url.push_str("&since=");
                sse_url.push_str(id);
            }
            let mut req = apply_bridge_headers(
                http.get(&sse_url).header("Accept", "text/event-stream"),
                &cfg,
            );
            if let Some(id) = &last_event_id {
                req = req.header("Last-Event-ID", id);
            }

            let connect_res = tokio::select! {
                _ = host_rx.changed() => {
                    last_event_id = None;
                    backoff_ms = 500;
                    continue;
                }
                r = req.send() => r,
            };

            match connect_res {
                Ok(mut resp) if resp.status().is_success() => {
                    backoff_ms = 500;
                    let mut parser = SseParser::new();
                    let mut poll_tick = tokio::time::interval(Duration::from_secs(15));
                    poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

                    loop {
                        tokio::select! {
                            _ = host_rx.changed() => {
                                last_event_id = None;
                                break;
                            }
                            _ = poll_tick.tick() => {
                                refresh_bridge_status_and_watchdog(&app, &core, &services, &http, &cfg).await;
                            }
                            chunk_res = resp.chunk() => {
                                match chunk_res {
                                    Ok(Some(bytes)) => {
                                        for frame in parser.push_chunk(&bytes) {
                                            if let Some(id) = frame.id {
                                                last_event_id = Some(id);
                                            }
                                            handle_sse_frame(&app, &core, &services, &http, &cfg, &frame.event, &frame.data).await;
                                        }
                                    }
                                    Ok(None) | Err(_) => break,
                                }
                            }
                        }
                    }
                }
                Ok(resp) => {
                    let msg = format!("Bridge HTTP {}", resp.status());
                    let mut guard = core.write().await;
                    guard.bridge_status.connected = false;
                    guard.bridge_status.connector_warm = false;
                    guard.mcp_telemetry.connector_warm = false;
                    guard.bridge_status.last_error = Some(msg);
                    let _ = app.emit(
                        "agy:bridge-updated",
                        json!({
                            "bridgeStatus": guard.bridge_status,
                            "cycles": guard.cycles,
                            "repos": guard.repos,
                        }),
                    );
                }
                Err(err) => {
                    let mut guard = core.write().await;
                    guard.bridge_status.connected = false;
                    guard.bridge_status.connector_warm = false;
                    guard.mcp_telemetry.connector_warm = false;
                    guard.bridge_status.last_error = Some(err.to_string());
                    let _ = app.emit(
                        "agy:bridge-updated",
                        json!({
                            "bridgeStatus": guard.bridge_status,
                            "cycles": guard.cycles,
                            "repos": guard.repos,
                        }),
                    );
                }
            }

            tokio::select! {
                _ = host_rx.changed() => {
                    last_event_id = None;
                    backoff_ms = 500;
                }
                _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {
                    backoff_ms = (backoff_ms * 2).min(15_000);
                }
            }
        }
    });
}

struct SseTelemetryOutcome {
    emit_bridge_update: bool,
    notice: Option<NoticeItem>,
}

fn apply_sse_telemetry_frame(
    core: &mut CoreState,
    event_name: &str,
    val: &Value,
    now_secs: u64,
) -> SseTelemetryOutcome {
    let inner = val.get("data").unwrap_or(val);
    match event_name {
        "bridge_hello" | "hello" | "heartbeat" => {
            core.bridge_status.connected = true;
            core.bridge_status.last_error = None;
            if let Some(ls) = inner.get("lsConnected").and_then(Value::as_bool) {
                core.bridge_status.ls_connected = ls;
            }
            if let Some(mcp_val) = inner.get("mcpTelemetry") {
                if let Ok(mcp) = serde_json::from_value::<McpTelemetry>(mcp_val.clone()) {
                    core.mcp_telemetry = mcp.clone();
                    core.bridge_status.connector_warm = mcp.connector_warm;
                    core.bridge_status.last_mcp_activity_at = mcp.last_mcp_activity_at;
                    core.bridge_status.total_mcp_calls = mcp.total_mcp_calls;
                }
            }
            if let Some(tunnel_val) = inner.get("publicTunnel") {
                let tunnel = parse_public_tunnel_fields(Some(tunnel_val));
                core.bridge_status.public_url = tunnel.public_url;
                core.bridge_status.tunnel_healthy = tunnel.tunnel_healthy;
            }
            SseTelemetryOutcome {
                emit_bridge_update: true,
                notice: None,
            }
        }
        "mcp_activity" => {
            let warm = inner
                .get("connectorWarm")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let ts = inner
                .get("ts")
                .or_else(|| val.get("ts"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(now_iso_utc);
            let method = inner
                .get("method")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let tool_name = inner
                .get("toolName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let new_ts_secs = parse_iso_utc_to_unix_secs(&ts);
            let existing_ts_secs = core
                .mcp_telemetry
                .last_mcp_activity_at
                .as_deref()
                .and_then(parse_iso_utc_to_unix_secs);
            let is_stale_replay = match (new_ts_secs, existing_ts_secs) {
                (Some(new_s), Some(cur_s)) => new_s < cur_s,
                _ => false,
            };
            let is_fresh = match new_ts_secs {
                Some(new_s) => now_secs.saturating_sub(new_s) < COLD_MCP_THRESHOLD_SECS,
                None => true,
            };

            if !is_stale_replay && is_fresh {
                if let Some(streams) = inner.get("activeSseStreams").and_then(Value::as_u64) {
                    core.mcp_telemetry.active_sse_streams = streams;
                }
                if let Some(total) = inner.get("totalMcpCalls").and_then(Value::as_u64) {
                    core.mcp_telemetry.total_mcp_calls =
                        total.max(core.mcp_telemetry.total_mcp_calls);
                } else {
                    core.mcp_telemetry.total_mcp_calls =
                        core.mcp_telemetry.total_mcp_calls.saturating_add(1);
                }
                core.mcp_telemetry.connector_warm = warm;
                core.mcp_telemetry.last_mcp_activity_at = Some(ts.clone());
                if let Some(ref m) = method {
                    core.mcp_telemetry.last_mcp_method = Some(m.clone());
                }
                if let Some(ref tn) = tool_name {
                    core.mcp_telemetry.last_mcp_tool_name = Some(tn.clone());
                }
                core.bridge_status.connector_warm = warm;
                core.bridge_status.last_mcp_activity_at = Some(ts);
                core.bridge_status.total_mcp_calls = core.mcp_telemetry.total_mcp_calls;
            }

            core.bridge_status.connected = true;
            core.bridge_status.last_error = None;

            let notice = if is_stale_replay || !is_fresh {
                None
            } else {
                tool_name.and_then(|tn| {
                    if tn == "poll_cycle" {
                        let throttled = core
                            .last_poll_cycle_notice_at
                            .map(|last| now_secs.saturating_sub(last) < POLL_CYCLE_NOTICE_COOLDOWN_SECS)
                            .unwrap_or(false);
                        if throttled {
                            return None;
                        }
                        core.last_poll_cycle_notice_at = Some(now_secs);
                    }
                    let detail = format!(
                        "Chamada #{} via {}",
                        core.mcp_telemetry.total_mcp_calls,
                        method.as_deref().unwrap_or("tools/call")
                    );
                    Some(core.push_notice(NoticeItem::simple(
                        "system",
                        "info",
                        format!("MCP · {tn}"),
                        detail,
                    )))
                })
            };

            SseTelemetryOutcome {
                emit_bridge_update: true,
                notice,
            }
        }
        _ => SseTelemetryOutcome {
            emit_bridge_update: false,
            notice: None,
        },
    }
}

async fn handle_sse_frame(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    services: &ServiceManager,
    http: &reqwest::Client,
    cfg: &HostConfig,
    event_name: &str,
    data_str: &str,
) {
    let Ok(val) = serde_json::from_str::<Value>(data_str) else {
        return;
    };
    let inner = val.get("data").unwrap_or(&val);

    match event_name {
        "bridge_hello" | "hello" | "heartbeat" | "mcp_activity" => {
            let now_secs = now_unix_secs();
            let (bridge_payload, notice, trigger_tunnel_heal) = {
                let mut guard = core.write().await;
                let outcome = apply_sse_telemetry_frame(&mut guard, event_name, &val, now_secs);
                let heal = if matches!(event_name, "bridge_hello" | "hello" | "heartbeat")
                    && inner.get("publicTunnel").is_some()
                {
                    let tunnel = parse_public_tunnel_fields(inner.get("publicTunnel"));
                    let connected = guard.bridge_status.connected;
                    let tunnel_healthy = guard.bridge_status.tunnel_healthy;
                    guard.tunnel_watchdog.record_check(
                        connected,
                        cfg.is_local(),
                        tunnel_healthy,
                        tunnel.last_checked_at.as_deref(),
                        tunnel.consecutive_failures,
                        now_secs,
                    )
                } else {
                    false
                };
                let payload = if outcome.emit_bridge_update {
                    Some(json!({
                        "bridgeStatus": guard.bridge_status,
                        "cycles": guard.cycles,
                        "repos": guard.repos,
                    }))
                } else {
                    None
                };
                (payload, outcome.notice, heal)
            };
            if let Some(payload) = bridge_payload {
                let _ = app.emit("agy:bridge-updated", payload);
            }
            if let Some(n) = notice {
                let _ = app.emit("agy:notice", &n);
            }
            if trigger_tunnel_heal {
                let local_port = parse_host_port(&cfg.base_url, 4877)
                    .map(|(_, port, _)| port)
                    .unwrap_or(4877);
                spawn_tunnel_auto_heal(app.clone(), core.clone(), services.clone(), local_port);
            }
        }
        "cycle_updated" | "cycle_step" | "pipeline_event" => {
            let cycle_id = inner
                .get("cycleId")
                .and_then(Value::as_str)
                .map(str::to_string);
            let repo_name = inner
                .get("repoName")
                .or_else(|| inner.get("repo"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let status = inner
                .get("status")
                .or_else(|| inner.get("phase"))
                .and_then(Value::as_str)
                .unwrap_or("info");

            let (severity, should_toast, title, detail) = if event_name == "pipeline_event" {
                let pipe = inner
                    .get("pipeline")
                    .and_then(Value::as_str)
                    .unwrap_or("pipeline");
                let sev = match status {
                    "success" => "success",
                    "error" => "error",
                    _ => "info",
                };
                (
                    sev,
                    sev == "error",
                    format!("Pipeline {pipe} · {}", repo_name.as_deref().unwrap_or("repo")),
                    inner
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or(status)
                        .to_string(),
                )
            } else {
                let sev = match status {
                    "approved" | "completed" => "success",
                    "failed" => "error",
                    "awaiting_review" => "warn",
                    _ => "info",
                };
                let toast = matches!(status, "approved" | "failed" | "awaiting_review");
                let ctitle = inner
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("Ciclo Carbon Loop");
                let step = inner
                    .get("summary")
                    .or_else(|| inner.get("action"))
                    .and_then(Value::as_str)
                    .unwrap_or(status);
                (sev, toast, format!("Ciclo · {ctitle}"), step.to_string())
            };

            let (notice, muted) = {
                let mut guard = core.write().await;
                let mut n = NoticeItem::simple("cycle", severity, title, detail);
                n.cycle_id = cycle_id;
                n.repo_name = repo_name;
                (guard.push_notice(n), guard.muted)
            };
            emit_notice_and_maybe_toast(app, &notice, muted, should_toast);
            refresh_bridge_status_and_watchdog(app, core, services, http, cfg).await;
        }
        _ => {}
    }
}

/// Lightweight background Hub Supervisor ticking every 750ms whenever an `agy-hub` tab exists
/// and is not hibernated so external IDE exits are detected and healed within the `< 1.5s` budget.
/// Syncs live WebView CSRF/WS reconnect, emits Central AGY notices, and applies bounded backoff on heal errors.
fn spawn_hub_supervisor_loop(
    app: AppHandle,
    core: Arc<RwLock<CoreState>>,
    services: ServiceManager,
) {
    tauri::async_runtime::spawn(async move {
        let mut failover_rx = services.subscribe_hub_failover();
        let mut tick = tokio::time::interval(Duration::from_millis(750));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut consecutive_heal_errors: u32 = 0;
        let mut next_retry_at: Option<tokio::time::Instant> = None;
        let mut last_error_notice_at: Option<tokio::time::Instant> = None;

        loop {
            tokio::select! {
                ev_res = failover_rx.recv() => {
                    match ev_res {
                        Ok(ev) => {
                            consecutive_heal_errors = 0;
                            next_retry_at = None;
                            let _ = sync_hub_webview_after_failover(
                                &app,
                                "agy-hub",
                                &ev.gateway_url,
                                ev.new_csrf_token.as_deref(),
                            );
                            let (notice, muted) = {
                                let mut guard = core.write().await;
                                let n = guard.push_notice(NoticeItem::simple(
                                    "system",
                                    "info",
                                    "Auto-cura Antigravity ativa",
                                    "Antigravity externo fechado — servidor local assumido sem perda de sessões.",
                                ));
                                (n, guard.muted)
                            };
                            emit_notice_and_maybe_toast(&app, &notice, muted, false);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = tick.tick() => {
                    if let Some(retry_after) = next_retry_at {
                        if tokio::time::Instant::now() < retry_after {
                            continue;
                        }
                    }
                    let hub_url_opt = {
                        let guard = core.read().await;
                        let has_live_hub = guard
                            .tabs
                            .iter()
                            .any(|t| t.label == "agy-hub" && !t.hibernated);
                        if has_live_hub && guard.host_config.is_local() {
                            Some(guard.host_config.antigravity_hub_url.clone())
                        } else {
                            None
                        }
                    };
                    if let Some(hub_url) = hub_url_opt {
                        match services.check_and_heal_hub_if_needed(&hub_url).await {
                            Ok(_) => {
                                consecutive_heal_errors = 0;
                                next_retry_at = None;
                            }
                            Err(err) => {
                                consecutive_heal_errors = consecutive_heal_errors.saturating_add(1);
                                let backoff_secs = match consecutive_heal_errors {
                                    1 => 2,
                                    2 => 5,
                                    3 => 15,
                                    _ => 30,
                                };
                                next_retry_at = Some(
                                    tokio::time::Instant::now() + Duration::from_secs(backoff_secs),
                                );
                                let should_notify = last_error_notice_at
                                    .map(|last| last.elapsed() >= Duration::from_secs(60))
                                    .unwrap_or(true);
                                if should_notify {
                                    last_error_notice_at = Some(tokio::time::Instant::now());
                                    let (notice, muted) = {
                                        let mut guard = core.write().await;
                                        let n = guard.push_notice(NoticeItem::simple(
                                            "system",
                                            "warn",
                                            "Falha na auto-cura do Antigravity Hub",
                                            format!("{err} (nova tentativa em {backoff_secs}s)."),
                                        ));
                                        (n, guard.muted)
                                    };
                                    emit_notice_and_maybe_toast(&app, &notice, muted, false);
                                }
                            }
                        }
                    }
                }
            }
        }
    });
}

fn spawn_toolkit_telemetry_loop(app: AppHandle, core: Arc<RwLock<CoreState>>) {
    tauri::async_runtime::spawn(async move {
        let mut tailer = toolkit_data_dir().map(|d| ActivityTailer::new(d.join("activity.jsonl")));
        let mut queue_diff = QueueDiffTracker::default();
        let mut interval = tokio::time::interval(Duration::from_secs(3));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            interval.tick().await;
            let tele = collect_toolkit_telemetry(
                toolkit_data_dir().as_deref(),
                fila_build_dir().as_deref(),
            );
            let queue_events = queue_diff.diff(&tele.active_jobs);
            let new_records = tailer
                .as_mut()
                .map(ActivityTailer::poll_new)
                .unwrap_or_default();

            let mut notices_to_emit = Vec::new();
            {
                let mut guard = core.write().await;
                guard.toolkit = tele.clone();

                for (sev, title, detail) in queue_events {
                    notices_to_emit.push(guard.push_notice(NoticeItem::simple(
                        "system", &sev, title, detail,
                    )));
                }
                for rec in new_records.into_iter().filter(is_noteworthy_activity) {
                    let sev = if rec.status == "ok" { "info" } else { "warn" };
                    let cat = if rec.module == "carbon-loop" {
                        "cycle"
                    } else {
                        "system"
                    };
                    let mut n = NoticeItem::simple(cat, sev, rec.title, rec.detail);
                    n.ts = rec.ts;
                    n.cycle_id = rec.cycle_id;
                    n.repo_name = rec.repo_name;
                    notices_to_emit.push(guard.push_notice(n));
                }
            }

            let _ = app.emit("agy:toolkit-updated", &tele);
            for n in notices_to_emit {
                let _ = app.emit("agy:notice", &n);
            }
        }
    });
}

fn spawn_usage_monitor_loop(app: AppHandle, core: Arc<RwLock<CoreState>>) {
    tauri::async_runtime::spawn(async move {
        let mut quota_guard = QuotaAlertGuard::new();
        let mut interval = tokio::time::interval(Duration::from_secs(12));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            interval.tick().await;
            let (Some(plugins_dir), Some(home)) = (default_plugins_dir(), user_home_dir()) else {
                continue;
            };
            let cached_panel = core.read().await.usage_monitor.panel_url.clone();
            let tele = poll_usage_monitor_telemetry(&plugins_dir, &home, cached_panel).await;

            let quota_alert = quota_guard.evaluate(&tele, now_unix_secs());
            let (alert_notice, muted) = {
                let mut guard = core.write().await;
                guard.usage_monitor = tele.clone();
                let notice = quota_alert.map(|(title, detail)| {
                    guard.push_notice(NoticeItem::simple("quota", "warn", title, detail))
                });
                (notice, guard.muted)
            };

            let _ = app.emit("agy:usage-updated", &tele);
            if let Some(n) = alert_notice {
                emit_notice_and_maybe_toast(&app, &n, muted, true);
            }
        }
    });
}

fn repo_basename_lower(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase()
}

fn is_active_cycle_status(cycle: &CycleSummary) -> bool {
    if cycle.antigravity_running {
        return true;
    }
    let normalized = cycle.status.trim().to_ascii_lowercase();
    !normalized.is_empty()
        && !matches!(
            normalized.as_str(),
            "approved" | "stopped" | "failed" | "rejected"
        )
}

/// Pure eligibility predicate for Smart Idle RAM Guard.
/// Returns `true` only when `tab` is a non-visible idle Gemini tab that has no pending/streaming
/// interaction and is not linked to any active/non-terminal Carbon Loop cycle.
pub fn is_tab_eligible_for_ram_guard(
    tab: &TabEntry,
    active: Option<&str>,
    effective_secondary: Option<&str>,
    cycles: &[CycleSummary],
    idle_threshold_secs: u64,
    now_secs: u64,
) -> bool {
    if idle_threshold_secs == 0 || tab.kind != TabKind::Gemini || tab.hibernated {
        return false;
    }
    if active == Some(tab.label.as_str()) || effective_secondary == Some(tab.label.as_str()) {
        return false;
    }
    if matches!(
        tab.status,
        TabStatus::Streaming | TabStatus::WaitingDecision
    ) || tab.active_decision_card.is_some()
        || tab.user_typing_active
    {
        return false;
    }

    for cycle in cycles {
        if !is_active_cycle_status(cycle) {
            continue;
        }
        if tab
            .mentioned_cycle_ids
            .iter()
            .any(|id| id.eq_ignore_ascii_case(&cycle.id))
        {
            return false;
        }
        let has_conv_match = tab.mentioned_conversation_ids.iter().any(|tab_conv| {
            let trimmed = tab_conv.trim();
            if trimmed.is_empty() {
                return false;
            }
            cycle
                .conversation_id
                .as_deref()
                .map(|c| c.eq_ignore_ascii_case(trimmed))
                .unwrap_or(false)
                || cycle
                    .conversation_ids
                    .iter()
                    .any(|c| c.eq_ignore_ascii_case(trimmed))
        });
        if has_conv_match {
            return false;
        }
        if let Some(bound) = tab
            .bound_repo
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let bound_lower = bound.to_ascii_lowercase();
            let bound_base = repo_basename_lower(bound);
            let cycle_name_lower = cycle.repo_name.trim().to_ascii_lowercase();
            let cycle_path_lower = cycle.repo_path.trim().to_ascii_lowercase();
            let cycle_path_base = repo_basename_lower(&cycle.repo_path);

            let name_matches = !cycle_name_lower.is_empty()
                && (bound_lower == cycle_name_lower || bound_base == cycle_name_lower);
            let path_matches = !cycle_path_base.is_empty()
                && (bound_base == cycle_path_base || bound_lower == cycle_path_lower);
            if name_matches || path_matches {
                return false;
            }
        }
    }

    let effective_last_active = if tab.last_active_unix_secs == 0 {
        now_secs
    } else {
        tab.last_active_unix_secs
    };
    now_secs.saturating_sub(effective_last_active) >= idle_threshold_secs
}

fn spawn_ram_guard_loop(
    app: AppHandle,
    core: Arc<RwLock<CoreState>>,
    persister: WorkspacePersister,
) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(RAM_GUARD_TICK_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            interval.tick().await;
            let now_secs = now_unix_secs();
            let mut notices_to_emit = Vec::new();
            let mut hibernated_labels = Vec::new();

            let maybe_snapshot = {
                let mut guard = core.write().await;
                let active = guard.active_tab_label.clone();
                let effective_sec = if guard.effective_split() {
                    guard.secondary_tab_label.clone()
                } else {
                    None
                };
                let idle_threshold_secs = u64::from(guard.ram_guard_minutes) * 60;

                // Seed uninitialized timestamps on first observation and keep visible/busy tabs fresh
                for tab in &mut guard.tabs {
                    if tab.hibernated {
                        continue;
                    }
                    let is_visible = active.as_deref() == Some(tab.label.as_str())
                        || effective_sec.as_deref() == Some(tab.label.as_str());
                    let is_busy = matches!(
                        tab.status,
                        TabStatus::Streaming | TabStatus::WaitingDecision
                    ) || tab.active_decision_card.is_some()
                        || tab.user_typing_active;
                    if tab.last_active_unix_secs == 0 || is_visible || is_busy {
                        tab.last_active_unix_secs = now_secs;
                    }
                }

                let cycles_snapshot = guard.cycles.clone();
                let eligible_labels: Vec<String> = guard
                    .tabs
                    .iter()
                    .filter(|tab| {
                        is_tab_eligible_for_ram_guard(
                            tab,
                            active.as_deref(),
                            effective_sec.as_deref(),
                            &cycles_snapshot,
                            idle_threshold_secs,
                            now_secs,
                        )
                    })
                    .map(|tab| tab.label.clone())
                    .collect();

                if !eligible_labels.is_empty() {
                    let guard_mins = guard.ram_guard_minutes;
                    for label in &eligible_labels {
                        guard.bridge_ready_counts.remove(label);
                        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == *label) {
                            tab.hibernated = true;
                            tab.status = TabStatus::Hibernated;
                            tab.updated_at = now_iso_utc();
                            let title = tab.title.clone();
                            hibernated_labels.push(label.clone());
                            let mut notice = NoticeItem::simple(
                                "system",
                                "info",
                                "RAM Guard hibernou conversa ociosa",
                                format!(
                                    "Aba '{title}' hibernada após {guard_mins} min de inatividade."
                                ),
                            );
                            notice.tab_label = Some(label.clone());
                            notices_to_emit.push(guard.push_notice(notice));
                        }
                    }
                    Some((
                        guard.tabs.clone(),
                        guard.active_tab_label.clone(),
                        guard.split_enabled,
                        guard.secondary_tab_label.clone(),
                        guard.split_ratio,
                        guard.layout_state(),
                    ))
                } else {
                    None
                }
            };

            if let Some((tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after)) =
                maybe_snapshot
            {
                for label in &hibernated_labels {
                    close_child_webview(&app, label);
                }
                apply_layout(&app, &layout_after);
                emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
                for n in &notices_to_emit {
                    let _ = app.emit("agy:notice", n);
                }
                persister.request(true);
            }
        }
    });
}

fn spawn_startup_workspace_restore(
    app: AppHandle,
    core: Arc<RwLock<CoreState>>,
    services: ServiceManager,
    persister: WorkspacePersister,
) {
    tauri::async_runtime::spawn(async move {
        let (primary_tab, secondary_tab) = {
            let guard = core.read().await;
            let primary = guard
                .active_tab_label
                .as_deref()
                .and_then(|l| guard.tabs.iter().find(|t| t.label == l && !t.hibernated))
                .cloned();
            let secondary = if guard.effective_split() {
                guard
                    .secondary_tab_label
                    .as_deref()
                    .and_then(|l| guard.tabs.iter().find(|t| t.label == l && !t.hibernated))
                    .cloned()
            } else {
                None
            };
            (primary, secondary)
        };

        if primary_tab.is_none() && secondary_tab.is_none() {
            return;
        }

        let resolve_one = |maybe_tab: Option<TabEntry>| {
            let core_ref = Arc::clone(&core);
            let svc_ref = services.clone();
            async move {
                let tab = maybe_tab?;
                let res = resolve_live_tab_target_with(&core_ref, &svc_ref, &tab).await;
                Some((tab, res))
            }
        };

        let fut_p = resolve_one(primary_tab);
        let fut_s = resolve_one(secondary_tab);
        tokio::pin!(fut_p);
        tokio::pin!(fut_s);

        let mut p_done = false;
        let mut s_done = false;

        while !p_done || !s_done {
            let (resolved_item, is_secondary) = tokio::select! {
                res = &mut fut_p, if !p_done => {
                    p_done = true;
                    (res, false)
                }
                res = &mut fut_s, if !s_done => {
                    s_done = true;
                    (res, true)
                }
            };
            let Some((tab, resolve_res)) = resolved_item else {
                continue;
            };

            let mut pane_notice: Option<NoticeItem> = None;
            let mut pane_changed = false;

            match resolve_res {
                Ok((fresh_url, csrf)) => {
                    let (still_target, layout_before) = {
                        let guard = core.read().await;
                        let is_expected = if is_secondary {
                            guard.effective_split()
                                && guard.secondary_tab_label.as_deref() == Some(tab.label.as_str())
                        } else {
                            guard.active_tab_label.as_deref() == Some(tab.label.as_str())
                        };
                        let not_hib = guard
                            .tabs
                            .iter()
                            .find(|t| t.label == tab.label)
                            .map(|t| !t.hibernated)
                            .unwrap_or(false);
                        (is_expected && not_hib, guard.layout_state())
                    };
                    if !still_target {
                        if app.get_webview(&tab.label).is_none() {
                            let mut guard = core.write().await;
                            if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == tab.label) {
                                if !t.hibernated {
                                    t.hibernated = true;
                                    t.status = TabStatus::Hibernated;
                                    pane_changed = true;
                                }
                            }
                            if guard.secondary_tab_label.as_deref() == Some(tab.label.as_str()) {
                                guard.secondary_tab_label = None;
                                guard.split_enabled = false;
                                pane_changed = true;
                            }
                        }
                    } else {
                        let open_res = resolve_pane_bounds(
                            &app,
                            layout_before.dock_width,
                            layout_before.split_enabled,
                            layout_before.split_ratio,
                            is_secondary,
                        )
                        .and_then(|bounds| {
                            open_or_focus_child_webview_in_bounds(
                                &app,
                                &tab.label,
                                tab.kind,
                                &fresh_url,
                                bounds,
                                layout_before.overlay_open,
                                csrf.as_deref(),
                            )
                        });
                        match open_res {
                            Ok(()) => {
                                let mut guard = core.write().await;
                                if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == tab.label)
                                {
                                    t.url = fresh_url;
                                    t.status = TabStatus::Idle;
                                    t.hibernated = false;
                                    t.last_active_unix_secs = now_unix_secs();
                                    t.updated_at = now_iso_utc();
                                    pane_changed = true;
                                }
                            }
                            Err(err) => {
                                if app.get_webview(&tab.label).is_none() {
                                    let mut guard = core.write().await;
                                    if let Some(t) =
                                        guard.tabs.iter_mut().find(|t| t.label == tab.label)
                                    {
                                        t.hibernated = true;
                                        t.status = TabStatus::Hibernated;
                                    }
                                    if guard.secondary_tab_label.as_deref()
                                        == Some(tab.label.as_str())
                                    {
                                        guard.secondary_tab_label = None;
                                        guard.split_enabled = false;
                                    }
                                    pane_notice = Some(guard.push_notice(NoticeItem::simple(
                                        "system",
                                        "warn",
                                        format!("Falha ao restaurar aba · {}", tab.title),
                                        err,
                                    )));
                                    pane_changed = true;
                                }
                            }
                        }
                    }
                }
                Err(err) => {
                    if app.get_webview(&tab.label).is_none() {
                        let mut guard = core.write().await;
                        if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == tab.label) {
                            t.hibernated = true;
                            t.status = TabStatus::Hibernated;
                        }
                        if guard.secondary_tab_label.as_deref() == Some(tab.label.as_str()) {
                            guard.secondary_tab_label = None;
                            guard.split_enabled = false;
                        }
                        pane_notice = Some(guard.push_notice(NoticeItem::simple(
                            "system",
                            "warn",
                            format!("Serviço indisponível ao restaurar · {}", tab.title),
                            err,
                        )));
                        pane_changed = true;
                    }
                }
            }

            if pane_changed {
                let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
                    let guard = core.read().await;
                    (
                        guard.tabs.clone(),
                        guard.active_tab_label.clone(),
                        guard.split_enabled,
                        guard.secondary_tab_label.clone(),
                        guard.split_ratio,
                        guard.layout_state(),
                    )
                };
                apply_layout(&app, &layout_after);
                emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
                persister.request(true);
            }
            if let Some(notice) = pane_notice {
                let _ = app.emit("agy:notice", &notice);
            }
        }
    });
}

pub fn run() {
    let initial_host = load_persisted_host_config();
    let persisted_workspace = load_persisted_workspace_in_dir(&workspace_state_dir());
    let (host_tx, host_rx) = watch::channel(initial_host.clone());
    let core = Arc::new(RwLock::new(CoreState::from_persisted(
        initial_host,
        persisted_workspace,
        now_unix_secs(),
    )));
    let services = ServiceManager::new();
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let persister = WorkspacePersister::new(core.clone());

    let core_setup = core.clone();
    let services_setup = services.clone();
    let http_setup = http.clone();
    let persister_setup = persister.clone();
    let persister_exit = persister.clone();
    let services_exit = services.clone();
    let core_resize = core.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(AppState {
            core,
            services,
            host_tx,
            http,
            persister,
        })
        .invoke_handler(tauri::generate_handler![
            get_initial_state,
            open_gemini_tab,
            open_antigravity_tab,
            open_toolkit_tab,
            open_usage_panel_tab,
            open_plugin_panel_tab,
            switch_tab,
            set_split_view,
            set_split_ratio,
            swap_split_panes,
            update_gemini_tab_meta,
            reorder_tabs,
            hibernate_tab,
            close_tab,
            set_dock_width,
            set_overlay_open,
            set_notifications_muted,
            set_ram_guard_minutes,
            actuate_gemini_decision,
            gemini_dom_event,
            update_host_config,
            control_cycle,
            get_cycle_diff_details,
            fetch_cycle_visual_artifact,
            activate_project_workspace,
            child_hotkey_event,
            list_plugins,
            install_third_party_plugin,
            update_third_party_plugin,
            remove_third_party_plugin,
            refresh_usage_monitor,
            repair_public_tunnel,
            send_desktop_notification,
        ])
        .setup(move |app| {
            // Setup minimal native system tray
            if let Ok(show_i) = MenuItem::with_id(app, "show", "Mostrar AGY Desktop", true, None::<&str>) {
                if let Ok(quit_i) = MenuItem::with_id(app, "quit", "Sair", true, None::<&str>) {
                    if let Ok(menu) = Menu::with_items(app, &[&show_i, &quit_i]) {
                        let mut tray_builder = TrayIconBuilder::new()
                            .menu(&menu)
                            .tooltip("AGY Desktop")
                            .on_menu_event(|app, event| match event.id.as_ref() {
                                "show" => {
                                    if let Some(w) = app.get_window("main") {
                                        let _ = w.show();
                                        let _ = w.unminimize();
                                        let _ = w.set_focus();
                                    }
                                }
                                "quit" => {
                                    app.exit(0);
                                }
                                _ => {}
                            });
                        if let Some(icon) = app.default_window_icon().cloned() {
                            tray_builder = tray_builder.icon(icon);
                        }
                        let _ = tray_builder.build(app);
                    }
                }
            }

            let handle = app.handle().clone();
            persister_setup.spawn_loop();
            spawn_startup_workspace_restore(
                handle.clone(),
                core_setup.clone(),
                services_setup.clone(),
                persister_setup.clone(),
            );
            spawn_ram_guard_loop(handle.clone(), core_setup.clone(), persister_setup);
            spawn_bridge_sse_loop(
                handle.clone(),
                core_setup.clone(),
                services_setup.clone(),
                http_setup.clone(),
                host_rx,
            );
            spawn_hub_supervisor_loop(handle.clone(), core_setup.clone(), services_setup);
            spawn_toolkit_telemetry_loop(handle.clone(), core_setup.clone());
            spawn_usage_monitor_loop(handle, core_setup);
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() == "main" {
                if let WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } = event {
                    let app_handle = window.app_handle().clone();
                    let core_ref = core_resize.clone();
                    tauri::async_runtime::spawn(async move {
                        let layout = core_ref.read().await.layout_state();
                        apply_layout(&app_handle, &layout);
                    });
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("Failed to build AGY Desktop Tauri application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            tauri::async_runtime::block_on(async {
                persister_exit.flush_now().await;
                services_exit.shutdown_all().await;
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_bridge_hello_and_mcp_activity_sync_telemetry_and_throttle_poll_cycle() {
        let mut state = CoreState::new(HostConfig::default());
        state.bridge_status.connected = false;
        state.bridge_status.last_error = Some("timeout".into());
        let base_now = parse_iso_utc_to_unix_secs("2026-12-25T19:00:00Z").unwrap();

        // 1) bridge_hello updates connectivity, ls_connected, and cold MCP telemetry
        let hello = json!({
            "seq": 1,
            "type": "bridge_hello",
            "data": {
                "lsConnected": true,
                "mcpTelemetry": {
                    "lastMcpActivityAt": "2026-12-25T18:00:00Z",
                    "lastMcpMethod": "tools/list",
                    "lastMcpToolName": null,
                    "totalMcpCalls": 4,
                    "activeSseStreams": 1,
                    "connectorWarm": false
                }
            }
        });
        let r1 = apply_sse_telemetry_frame(&mut state, "bridge_hello", &hello, base_now);
        assert!(r1.emit_bridge_update);
        assert!(r1.notice.is_none());
        assert!(state.bridge_status.connected);
        assert!(state.bridge_status.ls_connected);
        assert!(!state.bridge_status.connector_warm);
        assert_eq!(state.bridge_status.total_mcp_calls, 4);
        assert!(state.bridge_status.last_error.is_none());

        // 1b) Stale replayed mcp_activity older than bridge_hello or COLD_MCP_THRESHOLD does NOT regress, increment calls, or overwrite active_sse_streams
        let stale_replay = json!({
            "data": {
                "method": "tools/call",
                "toolName": "old_tool",
                "ts": "2026-12-25T17:30:00Z",
                "activeSseStreams": 99,
                "connectorWarm": true
            }
        });
        let r_stale =
            apply_sse_telemetry_frame(&mut state, "mcp_activity", &stale_replay, base_now + 5);
        assert!(r_stale.emit_bridge_update);
        assert!(r_stale.notice.is_none());
        assert!(!state.bridge_status.connector_warm);
        assert_eq!(
            state.bridge_status.last_mcp_activity_at.as_deref(),
            Some("2026-12-25T18:00:00Z")
        );
        assert_eq!(state.bridge_status.total_mcp_calls, 4);
        assert_eq!(state.mcp_telemetry.active_sse_streams, 1);

        // 1c) Same-timestamp old replay (>=42m old, !is_fresh) does NOT clobber connector_warm=true from bridge_hello
        state.mcp_telemetry.connector_warm = true;
        state.bridge_status.connector_warm = true;
        let same_ts_old_replay = json!({
            "data": {
                "method": "tools/call",
                "toolName": "old_same_ts",
                "ts": "2026-12-25T18:00:00Z",
                "activeSseStreams": 0,
                "connectorWarm": true
            }
        });
        let r_old_same = apply_sse_telemetry_frame(
            &mut state,
            "mcp_activity",
            &same_ts_old_replay,
            base_now + 6,
        );
        assert!(r_old_same.notice.is_none());
        assert!(state.bridge_status.connector_warm);
        assert_eq!(state.mcp_telemetry.active_sse_streams, 1);
        assert_eq!(state.bridge_status.total_mcp_calls, 4);

        // 2) Fresh mcp_activity with non-polling tool warms connector and emits notice
        let start_call = json!({
            "seq": 2,
            "type": "mcp_activity",
            "ts": "2026-12-25T19:00:00Z",
            "data": {
                "method": "tools/call",
                "toolName": "start_cycle",
                "ts": "2026-12-25T19:00:00Z",
                "totalMcpCalls": 5,
                "activeSseStreams": 1,
                "connectorWarm": true
            }
        });
        let r2 = apply_sse_telemetry_frame(&mut state, "mcp_activity", &start_call, base_now + 10);
        assert!(r2.emit_bridge_update);
        let n2 = r2.notice.expect("notice for start_cycle");
        assert_eq!(n2.category, "system");
        assert_eq!(n2.title, "MCP · start_cycle");
        assert!(state.bridge_status.connector_warm);
        assert!(state.mcp_telemetry.connector_warm);
        assert_eq!(state.mcp_telemetry.last_mcp_tool_name.as_deref(), Some("start_cycle"));
        assert_eq!(state.bridge_status.total_mcp_calls, 5);

        // 3) poll_cycle emits first notice, then throttles within cooldown window, then emits again after cooldown
        let poll_call = json!({
            "data": {
                "method": "tools/call",
                "toolName": "poll_cycle",
                "ts": "2026-12-25T19:00:10Z",
                "totalMcpCalls": 6,
                "connectorWarm": true
            }
        });
        let r3 = apply_sse_telemetry_frame(&mut state, "mcp_activity", &poll_call, base_now + 20);
        assert!(r3.notice.is_some());
        assert_eq!(r3.notice.unwrap().title, "MCP · poll_cycle");

        let r4 = apply_sse_telemetry_frame(&mut state, "mcp_activity", &poll_call, base_now + 40);
        assert!(r4.emit_bridge_update);
        assert!(r4.notice.is_none());

        let r5 = apply_sse_telemetry_frame(&mut state, "mcp_activity", &poll_call, base_now + 85);
        assert!(r5.notice.is_some());
    }

    #[test]
    fn reorders_tabs_preserving_unmentioned_tabs_and_deduplicating() {
        let mk = |l: &str| TabEntry {
            label: l.into(),
            kind: TabKind::Gemini,
            title: l.into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app".into(),
            chat_id: None,
            bound_repo: None,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 0,
            plugin_slug: None,
        };
        let mut tabs = vec![mk("a"), mk("b"), mk("c"), mk("d")];
        apply_tab_order(
            &mut tabs,
            &["c".into(), "a".into(), "c".into(), "missing".into()],
        );
        let labels: Vec<&str> = tabs.iter().map(|t| t.label.as_str()).collect();
        assert_eq!(labels, vec!["c", "a", "b", "d"]);
    }

    #[test]
    fn clearing_custom_title_immediately_restores_detected_repo_or_label() {
        let mut tab = TabEntry {
            label: "gemini-1".into(),
            kind: TabKind::Gemini,
            title: "Custom Override".into(),
            custom_title: true,
            detected_title: Some("Detected DOM Title".into()),
            url: "https://gemini.google.com/app".into(),
            chat_id: None,
            bound_repo: Some("Agy-gemini-orchestrator".into()),
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 0,
            plugin_slug: None,
        };

        // 1) Clearing custom title with detected_title present restores detected_title immediately
        apply_gemini_tab_meta_update(&mut tab, Some("   ".into()), None);
        assert!(!tab.custom_title);
        assert_eq!(tab.title, "Detected DOM Title");

        // 2) Setting custom title preserves detected_title
        apply_gemini_tab_meta_update(&mut tab, Some("Pinned Name".into()), None);
        assert!(tab.custom_title);
        assert_eq!(tab.title, "Pinned Name");
        assert_eq!(tab.detected_title.as_deref(), Some("Detected DOM Title"));

        // 3) Clearing custom title with no detected_title uses newly updated bound_repo
        tab.detected_title = None;
        apply_gemini_tab_meta_update(&mut tab, Some("".into()), Some("Prisma".into()));
        assert!(!tab.custom_title);
        assert_eq!(tab.bound_repo.as_deref(), Some("Prisma"));
        assert_eq!(tab.title, "Gemini · Prisma");

        // 4) Clearing custom title and bound_repo with no detected_title falls back to label
        apply_gemini_tab_meta_update(&mut tab, Some("".into()), Some("".into()));
        assert!(!tab.custom_title);
        assert!(tab.bound_repo.is_none());
        assert_eq!(tab.title, "gemini-1");
    }

    #[test]
    fn tunnel_watchdog_auto_heals_after_two_consecutive_failures_with_cooldown() {
        let mut tw = TunnelWatchdogState::default();
        // Not local or not connected never triggers
        assert!(!tw.record_check(false, true, Some(false), Some("t0"), 1, 100));
        assert!(!tw.record_check(true, false, Some(false), Some("t0"), 1, 101));

        // 1st failure does not trigger yet; duplicate reads of the exact same `lastCheckedAt` do NOT double-count!
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:01:00Z"), 1, 200));
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:01:00Z"), 1, 201));
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:01:00Z"), 1, 202));

        // Healthy check resets streak
        assert!(!tw.record_check(true, true, Some(true), Some("2026-12-26T00:01:25Z"), 0, 205));
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:01:50Z"), 1, 210));
        // 2nd distinct probe triggers auto-heal
        assert!(tw.record_check(true, true, Some(false), Some("2026-12-26T00:02:15Z"), 2, 215));
        // While in-flight, does not double-trigger
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:02:40Z"), 3, 220));
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:03:05Z"), 4, 225));
        tw.finish_repair();

        // Within 120s cooldown, does not re-trigger
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:03:30Z"), 5, 300));
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:03:55Z"), 6, 310));
        // After 120s cooldown (>= 335), distinct failure triggers again
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:04:10Z"), 1, 334));
        assert!(tw.record_check(true, true, Some(false), Some("2026-12-26T00:04:35Z"), 2, 336));
        tw.finish_repair();

        // Manual repair sets cooldown so immediate poll doesn't duplicate
        tw.mark_manual_repair_started(500);
        tw.finish_repair();
        assert!(!tw.record_check(true, true, Some(false), Some("2026-12-26T00:07:00Z"), 2, 510));
    }

    #[test]
    fn sse_heartbeat_updates_public_tunnel_health() {
        let mut state = CoreState::new(HostConfig::default());
        let hb = json!({
            "type": "heartbeat",
            "data": {
                "publicTunnel": {
                    "configured": true,
                    "publicUrl": "https://pc.tailnet.ts.net",
                    "healthy": false,
                    "consecutiveFailures": 2
                }
            }
        });
        let outcome = apply_sse_telemetry_frame(&mut state, "heartbeat", &hb, 1000);
        assert!(outcome.emit_bridge_update);
        assert_eq!(
            state.bridge_status.public_url.as_deref(),
            Some("https://pc.tailnet.ts.net")
        );
        assert_eq!(state.bridge_status.tunnel_healthy, Some(false));
    }

    #[test]
    fn normalize_ram_guard_minutes_clamps_and_allows_zero_disable() {
        assert_eq!(normalize_ram_guard_minutes(0), 0);
        assert_eq!(normalize_ram_guard_minutes(1), MIN_RAM_GUARD_MINUTES);
        assert_eq!(normalize_ram_guard_minutes(4), MIN_RAM_GUARD_MINUTES);
        assert_eq!(normalize_ram_guard_minutes(5), 5);
        assert_eq!(normalize_ram_guard_minutes(20), 20);
        assert_eq!(normalize_ram_guard_minutes(240), 240);
        assert_eq!(normalize_ram_guard_minutes(999), MAX_RAM_GUARD_MINUTES);
    }

    #[test]
    fn persisted_workspace_round_trip_forces_background_hibernation_bumps_counter_and_rejects_bad_urls() {
        let tmp = std::env::temp_dir().join(format!(
            "agy_ws_roundtrip_{}_{}",
            std::process::id(),
            telemetry::now_unix_ms()
        ));
        let mk_rec = |label: &str, kind: TabKind, url: &str, hibernated: bool| PersistedTabRecord {
            label: label.into(),
            kind,
            title: format!("Title {label}"),
            custom_title: label == "gemini-1",
            detected_title: Some("Detected Chat".into()),
            url: url.into(),
            chat_id: Some("chat_abc".into()),
            bound_repo: Some("Agy-gemini-orchestrator".into()),
            plugin_slug: None,
            hibernated,
            last_active_unix_secs: 500,
            updated_at: "2026-12-26T00:00:00Z".into(),
        };

        let mut ws = PersistedWorkspaceState {
            version: WORKSPACE_STATE_VERSION,
            tabs: vec![
                mk_rec("gemini-1", TabKind::Gemini, "https://gemini.google.com/app/c1", false),
                mk_rec("gemini-bg", TabKind::Gemini, "https://gemini.google.com/app/c2", false),
                mk_rec("gemini-12", TabKind::Gemini, "https://gemini.google.com/app/c12", false),
                mk_rec("gemini-12", TabKind::Gemini, "https://gemini.google.com/app/dup", false),
                mk_rec("bad-http", TabKind::Gemini, "http://example.com/evil", false),
                mk_rec("bad-js", TabKind::Gemini, "javascript:alert(1)", false),
                mk_rec("bad-file", TabKind::Gemini, "file:///C:/secret.html", false),
                mk_rec("agy-hub", TabKind::AgyHub, "http://127.0.0.1:49999/", false),
            ],
            active_tab_label: Some("gemini-1".into()),
            split_enabled: true,
            secondary_tab_label: Some("gemini-12".into()),
            split_ratio: 0.99,
            dock_width: 999.0,
            muted: true,
            ram_guard_minutes: 2,
        };
        ws.tabs[0].custom_title = true;

        save_persisted_workspace_in_dir(&tmp, &ws).expect("save first write");
        // Second save overwrites atomically without leaving temp artifacts
        save_persisted_workspace_in_dir(&tmp, &ws).expect("atomic overwrite");
        let leftovers: Vec<_> = fs::read_dir(&tmp)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files found: {leftovers:?}");

        let loaded = load_persisted_workspace_in_dir(&tmp).expect("load persisted workspace");
        assert_eq!(loaded.version, WORKSPACE_STATE_VERSION);
        assert_eq!(loaded.dock_width, webview_manager::MAX_DOCK_WIDTH);
        assert_eq!(loaded.split_ratio, webview_manager::MAX_SPLIT_RATIO);
        assert_eq!(loaded.ram_guard_minutes, MIN_RAM_GUARD_MINUTES);
        assert!(loaded.muted);

        let core = CoreState::from_persisted(HostConfig::default(), Some(loaded), 10_000);
        let labels: Vec<&str> = core.tabs.iter().map(|t| t.label.as_str()).collect();
        assert_eq!(labels, vec!["gemini-1", "gemini-bg", "gemini-12", "agy-hub"]);

        // Visible primary & secondary preserve live intent (`hibernated == false`, `Idle`)
        assert!(!core.tabs[0].hibernated);
        assert_eq!(core.tabs[0].status, TabStatus::Idle);
        assert!(core.tabs[0].custom_title);
        assert_eq!(core.tabs[0].detected_title.as_deref(), Some("Detected Chat"));
        assert_eq!(core.tabs[0].chat_id.as_deref(), Some("chat_abc"));
        assert_eq!(core.tabs[0].bound_repo.as_deref(), Some("Agy-gemini-orchestrator"));

        assert!(!core.tabs[2].hibernated);
        assert_eq!(core.tabs[2].status, TabStatus::Idle);

        // Background tabs are forced to hibernated (`0 MB` RAM on boot)
        assert!(core.tabs[1].hibernated);
        assert_eq!(core.tabs[1].status, TabStatus::Hibernated);
        assert!(core.tabs[3].hibernated);
        assert_eq!(core.tabs[3].status, TabStatus::Hibernated);

        // TAB_COUNTER bumped past gemini-12 to >= 13
        let next_num = TAB_COUNTER.load(Ordering::Acquire);
        assert!(next_num >= 13, "expected TAB_COUNTER >= 13, got {next_num}");

        // UTF-8 BOM handling + split_enabled cleared when secondary tab is hibernated
        let bom_ws = PersistedWorkspaceState {
            split_enabled: true,
            secondary_tab_label: Some("gemini-12".into()),
            tabs: vec![
                mk_rec("gemini-1", TabKind::Gemini, "https://gemini.google.com/app/c1", false),
                mk_rec("gemini-12", TabKind::Gemini, "https://gemini.google.com/app/c12", true),
            ],
            ..ws
        };
        let bom_json = format!("\u{feff}{}", serde_json::to_string(&bom_ws).unwrap());
        fs::write(tmp.join("desktop-workspace.json"), bom_json.as_bytes()).unwrap();
        let loaded_bom = load_persisted_workspace_in_dir(&tmp).expect("load BOM workspace");
        assert!(!loaded_bom.split_enabled);

        // Corrupt JSON fails safely to None
        fs::write(tmp.join("desktop-workspace.json"), b"{corrupt_json").unwrap();
        assert!(load_persisted_workspace_in_dir(&tmp).is_none());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn dom_url_validation_rejects_blank_and_untrusted_schemes() {
        let mut tab = TabEntry {
            label: "gemini-1".into(),
            kind: TabKind::Gemini,
            title: "Gemini".into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app/valid123".into(),
            chat_id: None,
            bound_repo: None,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: "2026-12-26T00:00:00Z".into(),
            last_active_unix_secs: 1000,
            plugin_slug: None,
        };
        assert!(!apply_validated_dom_url(&mut tab, "about:blank"));
        assert!(!apply_validated_dom_url(&mut tab, "chrome-error://chromewebdata/"));
        assert!(!apply_validated_dom_url(&mut tab, "http://evil.example/phish"));
        assert_eq!(tab.url, "https://gemini.google.com/app/valid123");

        assert!(apply_validated_dom_url(&mut tab, "https://gemini.google.com/app/next456"));
        assert_eq!(tab.url, "https://gemini.google.com/app/next456");
    }

    #[test]
    fn ram_guard_eligibility_spares_visible_active_typing_decision_and_cycle_linked_tabs() {
        let mk_tab = |label: &str| TabEntry {
            label: label.into(),
            kind: TabKind::Gemini,
            title: label.into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app/x".into(),
            chat_id: Some("conv-1".into()),
            bound_repo: None,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: "2026-12-26T00:00:00Z".into(),
            last_active_unix_secs: 1000,
            plugin_slug: None,
        };
        let mk_cycle = |id: &str, status: &str, repo_name: &str, repo_path: &str, running: bool| {
            CycleSummary {
                id: id.into(),
                title: "Cycle".into(),
                repo_name: repo_name.into(),
                repo_path: repo_path.into(),
                status: status.into(),
                iteration: 1,
                max_iterations: 3,
                executor_model: None,
                updated_at: None,
                conversation_id: Some("aa-bb-cc".into()),
                conversation_ids: vec!["dd-ee-ff".into()],
                antigravity_running: running,
                latest_step: None,
                diff_stat_short: None,
                duration_ms: None,
                combined_total_tokens: None,
                visual_artifacts: vec![],
            }
        };

        let now = 2500; // 1500s since last_active (threshold 1200s = 20m)
        let threshold = 1200;
        let idle_bg = mk_tab("gemini-bg");
        assert!(is_tab_eligible_for_ram_guard(
            &idle_bg,
            Some("gemini-1"),
            Some("gemini-2"),
            &[],
            threshold,
            now
        ));

        // Disabled when idle_threshold_secs == 0
        assert!(!is_tab_eligible_for_ram_guard(
            &idle_bg,
            Some("gemini-1"),
            None,
            &[],
            0,
            now
        ));

        // Not expired yet
        assert!(!is_tab_eligible_for_ram_guard(
            &idle_bg,
            Some("gemini-1"),
            None,
            &[],
            threshold,
            2199
        ));

        // last_active_unix_secs == 0 treated as now_secs (never hibernates immediately)
        let mut zero_ts = mk_tab("gemini-zero");
        zero_ts.last_active_unix_secs = 0;
        assert!(!is_tab_eligible_for_ram_guard(
            &zero_ts,
            Some("gemini-1"),
            None,
            &[],
            threshold,
            now
        ));

        // Non-Gemini / already hibernated / visible primary / visible secondary spared
        let mut hub = mk_tab("agy-hub");
        hub.kind = TabKind::AgyHub;
        assert!(!is_tab_eligible_for_ram_guard(&hub, None, None, &[], threshold, now));

        let mut hib = mk_tab("gemini-hib");
        hib.hibernated = true;
        assert!(!is_tab_eligible_for_ram_guard(&hib, None, None, &[], threshold, now));

        assert!(!is_tab_eligible_for_ram_guard(
            &idle_bg,
            Some("gemini-bg"),
            None,
            &[],
            threshold,
            now
        ));
        assert!(!is_tab_eligible_for_ram_guard(
            &idle_bg,
            Some("gemini-1"),
            Some("gemini-bg"),
            &[],
            threshold,
            now
        ));

        // Streaming, WaitingDecision, decision card, user_typing spared
        let mut streaming = mk_tab("gemini-s");
        streaming.status = TabStatus::Streaming;
        assert!(!is_tab_eligible_for_ram_guard(&streaming, None, None, &[], threshold, now));

        let mut waiting = mk_tab("gemini-w");
        waiting.status = TabStatus::WaitingDecision;
        assert!(!is_tab_eligible_for_ram_guard(&waiting, None, None, &[], threshold, now));

        let mut card = mk_tab("gemini-c");
        card.active_decision_card = Some(DecisionCardPayload {
            reason: "q".into(),
            question_text: "Pick".into(),
            multi_select: false,
            options: vec![],
            has_free_text_input: false,
            free_text_placeholder: String::new(),
            submit_label: String::new(),
        });
        assert!(!is_tab_eligible_for_ram_guard(&card, None, None, &[], threshold, now));

        let mut typing = mk_tab("gemini-t");
        typing.user_typing_active = true;
        assert!(!is_tab_eligible_for_ram_guard(&typing, None, None, &[], threshold, now));

        // Active cycle protection by cycle ID, conversation ID, and bound_repo (case-insensitive + repo_path basename)
        let active_cycle = mk_cycle("cyc_123456_abcd", "awaiting_review", "MyRepo", r"c:\src\OtherPath", false);
        let mut by_cycle = mk_tab("gemini-cyc");
        by_cycle.mentioned_cycle_ids = vec!["CYC_123456_ABCD".into()];
        assert!(!is_tab_eligible_for_ram_guard(
            &by_cycle,
            None,
            None,
            &[active_cycle.clone()],
            threshold,
            now
        ));

        let mut by_conv = mk_tab("gemini-conv");
        by_conv.mentioned_conversation_ids = vec!["DD-EE-FF".into()];
        assert!(!is_tab_eligible_for_ram_guard(
            &by_conv,
            None,
            None,
            &[active_cycle.clone()],
            threshold,
            now
        ));

        let mut by_repo_name = mk_tab("gemini-rn");
        by_repo_name.bound_repo = Some("myrepo".into());
        assert!(!is_tab_eligible_for_ram_guard(
            &by_repo_name,
            None,
            None,
            &[active_cycle.clone()],
            threshold,
            now
        ));

        let mut by_repo_path = mk_tab("gemini-rp");
        by_repo_path.bound_repo = Some("otherpath".into());
        assert!(!is_tab_eligible_for_ram_guard(
            &by_repo_path,
            None,
            None,
            &[active_cycle],
            threshold,
            now
        ));

        // Non-terminal Carbon Loop statuses (`planned`, `changes_requested`) and `antigravity_running: true` protect tab
        for active_status in ["planned", "changes_requested"] {
            let cyc = mk_cycle("cyc_123456_abcd", active_status, "MyRepo", r"c:\src\MyRepo", false);
            assert!(!is_tab_eligible_for_ram_guard(
                &by_cycle,
                None,
                None,
                &[cyc],
                threshold,
                now
            ));
        }
        let running_flag_cyc = mk_cycle("cyc_123456_abcd", "approved", "MyRepo", r"c:\src\MyRepo", true);
        assert!(!is_tab_eligible_for_ram_guard(
            &by_cycle,
            None,
            None,
            &[running_flag_cyc],
            threshold,
            now
        ));

        // Terminal cycle with antigravity_running=false does NOT block RAM Guard
        let done_cycle = mk_cycle("cyc_123456_abcd", "approved", "MyRepo", r"c:\src\MyRepo", false);
        assert!(is_tab_eligible_for_ram_guard(
            &by_cycle,
            None,
            None,
            &[done_cycle],
            threshold,
            now
        ));
    }

    #[test]
    fn child_hotkey_guards_and_project_workspace_lookup_validate_inputs() {
        assert!(is_allowed_child_hotkey_webview("gemini-1"));
        assert!(is_allowed_child_hotkey_webview("agy-hub"));
        assert!(is_allowed_child_hotkey_webview("agy-remote"));
        assert!(is_allowed_child_hotkey_webview("toolkit-monitor"));
        assert!(is_allowed_child_hotkey_webview("usage-monitor"));
        assert!(!is_allowed_child_hotkey_webview("main"));
        assert!(!is_allowed_child_hotkey_webview("plugin-evil"));
        assert!(!is_allowed_child_hotkey_webview("unknown"));

        assert!(is_allowed_child_hotkey_action("command_palette"));
        assert!(is_allowed_child_hotkey_action("toggle_split"));
        assert!(is_allowed_child_hotkey_action("swap_split"));
        assert!(!is_allowed_child_hotkey_action("quit"));
        assert!(!is_allowed_child_hotkey_action(""));

        assert_eq!(sanitize_artifact_mime(Some("image/png")).unwrap(), "image/png");
        assert_eq!(
            sanitize_artifact_mime(Some("image/jpeg; charset=binary")).unwrap(),
            "image/jpeg"
        );
        assert_eq!(sanitize_artifact_mime(Some("image/webp")).unwrap(), "image/webp");
        assert!(sanitize_artifact_mime(Some("text/html")).is_err());

        let tabs = vec![
            TabEntry {
                label: "agy-hub".into(),
                kind: TabKind::AgyHub,
                title: "Hub".into(),
                custom_title: false,
                detected_title: None,
                url: "http://127.0.0.1:4400".into(),
                chat_id: None,
                bound_repo: Some("MyRepo".into()),
                status: TabStatus::Idle,
                hibernated: false,
                user_typing_active: false,
                active_decision_card: None,
                mentioned_cycle_ids: vec![],
                mentioned_conversation_ids: vec![],
                updated_at: now_iso_utc(),
                last_active_unix_secs: 0,
                plugin_slug: None,
            },
            TabEntry {
                label: "gemini-7".into(),
                kind: TabKind::Gemini,
                title: "Gemini · MyRepo".into(),
                custom_title: false,
                detected_title: None,
                url: "https://gemini.google.com/app".into(),
                chat_id: None,
                bound_repo: Some("MyRepo".into()),
                status: TabStatus::Hibernated,
                hibernated: true,
                user_typing_active: false,
                active_decision_card: None,
                mentioned_cycle_ids: vec![],
                mentioned_conversation_ids: vec![],
                updated_at: now_iso_utc(),
                last_active_unix_secs: 0,
                plugin_slug: None,
            },
        ];
        assert_eq!(
            find_project_gemini_tab(&tabs, "myrepo").map(|t| t.label.as_str()),
            Some("gemini-7")
        );
        assert!(find_project_gemini_tab(&tabs, "OtherRepo").is_none());

        // >80-char repo_name matches truncated stored bound_repo cleanly
        let long_repo = "a".repeat(95);
        let mut long_tabs = tabs;
        long_tabs.push(TabEntry {
            label: "gemini-99".into(),
            kind: TabKind::Gemini,
            title: "Long".into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app".into(),
            chat_id: None,
            bound_repo: Some(long_repo.chars().take(80).collect()),
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 0,
            plugin_slug: None,
        });
        assert_eq!(
            find_project_gemini_tab(&long_tabs, &long_repo).map(|t| t.label.as_str()),
            Some("gemini-99")
        );

        // Basename matching when bound_repo stores a full Windows/POSIX path
        long_tabs.push(TabEntry {
            label: "gemini-fullpath".into(),
            kind: TabKind::Gemini,
            title: "FullPath".into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app".into(),
            chat_id: None,
            bound_repo: Some(r"C:\src\ShadowHearts\".into()),
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 0,
            plugin_slug: None,
        });
        assert_eq!(
            find_project_gemini_tab(&long_tabs, "shadowhearts").map(|t| t.label.as_str()),
            Some("gemini-fullpath")
        );
        assert_eq!(
            find_project_gemini_tab(&long_tabs, "/mnt/work/ShadowHearts").map(|t| t.label.as_str()),
            Some("gemini-fullpath")
        );
    }

    #[test]
    fn audits_all_tauri_commands_for_shell_guard_and_child_capability_scope() {
        let src = include_str!("lib.rs");
        let lines: Vec<&str> = src.lines().collect();
        let mut audited_commands = Vec::new();
        for (idx, line) in lines.iter().enumerate() {
            if line.trim() != "#[tauri::command]" {
                continue;
            }
            let mut fn_name = None;
            let mut body_start = idx + 1;
            for (offset, next_line) in lines[idx + 1..lines.len().min(idx + 15)].iter().enumerate() {
                if let Some(pos) = next_line.find("fn ") {
                    let after = &next_line[pos + 3..];
                    let name = after.split('(').next().unwrap_or("").trim();
                    if !name.is_empty() {
                        fn_name = Some(name.to_string());
                    }
                }
                if next_line.contains('{') {
                    body_start = idx + 1 + offset;
                    break;
                }
            }
            let name = fn_name.expect("tauri::command must declare a fn");
            let window_end = lines.len().min(body_start + 15);
            let head_body = lines[body_start..window_end].join("\n");
            match name.as_str() {
                "gemini_dom_event" => {
                    assert!(
                        head_body.contains("starts_with(\"gemini-\")"),
                        "gemini_dom_event must guard caller prefix"
                    );
                }
                "child_hotkey_event" => {
                    assert!(
                        head_body.contains("is_allowed_child_hotkey_webview"),
                        "child_hotkey_event must guard caller prefix"
                    );
                }
                other => {
                    assert!(
                        head_body.contains("ensure_shell_webview(&webview)?"),
                        "Privileged command '{other}' is missing ensure_shell_webview(&webview)?"
                    );
                }
            }
            audited_commands.push(name);
        }
        assert!(audited_commands.contains(&"get_cycle_diff_details".to_string()));
        assert!(audited_commands.contains(&"fetch_cycle_visual_artifact".to_string()));
        assert!(audited_commands.contains(&"activate_project_workspace".to_string()));
        assert!(audited_commands.contains(&"child_hotkey_event".to_string()));
        assert!(audited_commands.len() >= 30);

        // Verify least-privilege child-hotkeys capability JSON
        let cap_raw = include_str!("../capabilities/child-hotkeys.json");
        let cap: Value = serde_json::from_str(cap_raw).expect("valid child-hotkeys.json");
        assert_eq!(cap.get("local").and_then(Value::as_bool), Some(false));
        let webviews: Vec<&str> = cap
            .get("webviews")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(webviews, vec!["agy-*", "toolkit-*", "usage-*"]);
        let urls: Vec<&str> = cap
            .get("remote")
            .and_then(|r| r.get("urls"))
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(urls.contains(&"http://127.0.0.1:*/*"));
        assert!(urls.contains(&"http://localhost:*/*"));
        assert!(urls.contains(&"https://antigravity.google.com/*"));
        let perms: Vec<&str> = cap
            .get("permissions")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(perms, vec!["core:default"]);
    }
}
