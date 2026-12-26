pub mod bridge_client;
pub mod delivery_queue;
pub mod plugins;
pub mod services;
pub mod telemetry;
pub mod webview_manager;

use bridge_client::{
    apply_bridge_headers, build_continue_cycle_prompt, detect_mcp_tool_failure_in_prose,
    encode_base64_into, enrich_cycles_with_tabs, infer_tab_repo_binding,
    parse_bridge_status_payload, parse_drive_status_snapshot, parse_public_tunnel_fields,
    should_auto_continue_tab, BridgeConnectionState, ColabWatchJobItem, CycleSummary,
    DriveStatusSnapshot, DriveTransferItem, HostConfig, McpTelemetry, NoticeItem, RepoSummary,
    SseParser, WatchdogEngine, COLD_MCP_THRESHOLD_SECS,
};
use delivery_queue::{
    DeadLetterItem, DeliveryManager, DeliveryResult, QueuedDelivery, DEFAULT_WAIT_TIMEOUT_MS,
};
use plugins::{
    default_plugins_dir, find_usage_monitor_dir, install_plugin_in_dir, now_unix_secs,
    poll_usage_monitor_telemetry, remove_plugin_in_dir, scan_plugins_in_dir, update_plugin_in_dir,
    PluginActionResult, PluginInfo, PluginInstallResult, QuotaAlertGuard, UsageMonitorTelemetry,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use services::{is_local_orchestrator_healthy, parse_host_port, ServiceManager};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI8, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Webview, WindowEvent};
use tauri_plugin_notification::NotificationExt;
use telemetry::{
    carbon_loop_dir, clear_carbon_user_stopped, collect_toolkit_telemetry, fila_build_dir,
    is_noteworthy_activity, local_app_data_dir, now_iso_utc, now_unix_ms,
    parse_iso_utc_to_unix_secs, should_auto_spawn_local_orchestrator, toolkit_data_dir,
    user_home_dir, ActivityTailer, QueueDiffTracker, ToolkitTelemetry,
};
use tokio::sync::{oneshot, watch, Mutex, Notify, RwLock};
use webview_manager::{
    build_click_continue_generating_script, build_export_recent_turns_script,
    build_retry_last_turn_script, clamp_dock_width, clamp_split_ratio, close_child_webview,
    compute_usage_popup_bounds, eval_actuate_decision_with_wait, eval_script_in_webview,
    open_or_focus_child_webview_in_bounds, open_or_position_usage_popup_webview,
    park_usage_popup_webview, record_usage_popup_hidden_now, relayout_all_children,
    resolve_dock_toolkit_bounds, resolve_pane_bounds, should_suppress_usage_popup_reopen,
    sync_hub_webview_after_failover, validate_child_url, validate_colab_url,
    DecisionActuationRequest, DecisionCardPayload, GeminiLiveTelemetry, ImageAttachmentPayload,
    PendingPermissionPayload, PendingQuestionPayload, StageBounds, TabEntry, TabKind, TabStatus,
    DEFAULT_DOCK_WIDTH, DEFAULT_SPLIT_RATIO, USAGE_POPUP_REOPEN_DEBOUNCE_MS,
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
const MAX_AUTO_CONTINUE_STREAK: u8 = 3;
const MAX_AUTO_RETRY_ERRORS: u8 = 2;
const DELIVERY_SWEEP_TICK_SECS: u64 = 2;
const DOM_OPEN_LOCAL_COOLDOWN_MS: u64 = 400;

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

fn default_dock_tab() -> String {
    "central".into()
}

pub fn normalize_dock_tab(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("toolkit") {
        "toolkit".into()
    } else {
        "central".into()
    }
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
    pub repo_binding_source: Option<String>,
    #[serde(default)]
    pub auto_continue: bool,
    #[serde(default)]
    pub pinned_as_tab: bool,
    #[serde(default)]
    pub plugin_slug: Option<String>,
    #[serde(default)]
    pub mentioned_cycle_ids: Vec<String>,
    #[serde(default)]
    pub mentioned_conversation_ids: Vec<String>,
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
    #[serde(default = "default_dock_tab")]
    pub dock_tab: String,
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
            dock_tab: default_dock_tab(),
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
    #[serde(default = "default_dock_tab")]
    pub dock_tab: String,
    pub muted: bool,
    pub ram_guard_minutes: u32,
    pub host_config: HostConfig,
    pub bridge_status: BridgeConnectionState,
    #[serde(default)]
    pub drive_status: DriveStatusSnapshot,
    #[serde(default)]
    pub nb3_status: Option<Value>,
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
    dock_tab: String,
    overlay_open: bool,
    usage_popup_open: bool,
    usage_popup_bounds: Option<StageBounds>,
    muted: bool,
    ram_guard_minutes: u32,
    bridge_ready_counts: HashMap<String, u64>,
    host_config: HostConfig,
    bridge_status: BridgeConnectionState,
    drive_status: DriveStatusSnapshot,
    nb3_status: Option<Value>,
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
    last_question_notice_keys: HashMap<String, String>,
    last_permission_notice_keys: HashMap<String, String>,
    last_decision_notice_keys: HashMap<String, String>,
    last_pushed_tab_state_sig: String,
    client_instance_id: String,
    delivery: DeliveryManager,
    export_turn_waiters: HashMap<String, oneshot::Sender<Vec<Value>>>,
    auto_continue_streaks: HashMap<String, u8>,
    auto_retry_streaks: HashMap<String, (u8, u64)>,
    mcp_self_heal_attempted: HashSet<String>,
    last_selector_health_overall: HashMap<String, String>,
    last_dom_open_local_ms: HashMap<String, u64>,
}

fn parse_numbered_tab_label(label: &str) -> Option<u64> {
    label
        .strip_prefix("gemini-")
        .or_else(|| label.strip_prefix("colab-"))?
        .parse::<u64>()
        .ok()
}

fn bump_tab_counter_from_labels<'a>(labels: impl Iterator<Item = &'a str>) {
    let max_num = labels.filter_map(parse_numbered_tab_label).max();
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
        let validated_url = if rec.kind == TabKind::Colab {
            let Ok(u) = validate_colab_url(&rec.url) else {
                continue;
            };
            u
        } else {
            let allow_file = matches!(rec.kind, TabKind::AgyToolkit | TabKind::PluginPanel);
            let Ok(u) = validate_child_url(&rec.url, allow_file) else {
                continue;
            };
            u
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
        dock_tab: normalize_dock_tab(&raw.dock_tab),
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
            dock_tab,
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
                        repo_binding_source: rec.repo_binding_source,
                        auto_continue: rec.auto_continue,
                        pinned_as_tab: rec.pinned_as_tab,
                        status,
                        hibernated: rec.hibernated,
                        user_typing_active: false,
                        active_decision_card: None,
                        pending_question: None,
            pending_permission: None,
                        live_telemetry: None,
                        mentioned_cycle_ids: rec
                            .mentioned_cycle_ids
                            .into_iter()
                            .rev()
                            .take(6)
                            .collect::<Vec<_>>()
                            .into_iter()
                            .rev()
                            .collect(),
                        mentioned_conversation_ids: rec
                            .mentioned_conversation_ids
                            .into_iter()
                            .rev()
                            .take(6)
                            .collect::<Vec<_>>()
                            .into_iter()
                            .rev()
                            .collect(),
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
                ws.dock_tab,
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
                default_dock_tab(),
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
            dock_tab,
            overlay_open: false,
            usage_popup_open: false,
            usage_popup_bounds: None,
            muted,
            ram_guard_minutes,
            bridge_ready_counts: HashMap::new(),
            host_config,
            bridge_status,
            drive_status: DriveStatusSnapshot::default(),
            nb3_status: None,
            mcp_telemetry: McpTelemetry::default(),
            cycles: Vec::new(),
            repos: Vec::new(),
            notices: initial_notices,
            plugins,
            usage_monitor: match (default_plugins_dir(), user_home_dir()) {
                (Some(pd), Some(hd)) => plugins::read_initial_usage_monitor_telemetry(&pd, &hd),
                _ => UsageMonitorTelemetry {
                    installed: false,
                    source: "initializing".into(),
                    raw_summary: "Verificando Usage Monitor...".into(),
                    updated_at: now_iso_utc(),
                    ..Default::default()
                },
            },
            toolkit,
            watchdog: WatchdogEngine::default(),
            tunnel_watchdog: TunnelWatchdogState::default(),
            last_poll_cycle_notice_at: None,
            last_question_notice_keys: HashMap::new(),
            last_permission_notice_keys: HashMap::new(),
            last_decision_notice_keys: HashMap::new(),
            last_pushed_tab_state_sig: String::new(),
            client_instance_id: format!("desktop_{}_{}", std::process::id(), now_secs),
            delivery: DeliveryManager::default(),
            export_turn_waiters: HashMap::new(),
            auto_continue_streaks: HashMap::new(),
            auto_retry_streaks: HashMap::new(),
            mcp_self_heal_attempted: HashSet::new(),
            last_selector_health_overall: HashMap::new(),
            last_dom_open_local_ms: HashMap::new(),
        }
    }

    fn allow_dom_open_local_path(&mut self, label: &str, now_ms: u64) -> bool {
        if let Some(&prev_ms) = self.last_dom_open_local_ms.get(label) {
            if now_ms.saturating_sub(prev_ms) < DOM_OPEN_LOCAL_COOLDOWN_MS {
                return false;
            }
        }
        self.last_dom_open_local_ms
            .insert(label.to_string(), now_ms);
        true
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
                    repo_binding_source: t.repo_binding_source.clone(),
                    auto_continue: t.auto_continue,
                    pinned_as_tab: t.pinned_as_tab,
                    plugin_slug: t.plugin_slug.clone(),
                    mentioned_cycle_ids: t
                        .mentioned_cycle_ids
                        .iter()
                        .rev()
                        .take(6)
                        .cloned()
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect(),
                    mentioned_conversation_ids: t
                        .mentioned_conversation_ids
                        .iter()
                        .rev()
                        .take(6)
                        .cloned()
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect(),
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
            dock_tab: self.dock_tab.clone(),
            muted: self.muted,
            ram_guard_minutes: self.ram_guard_minutes,
        }
    }

    fn refresh_cycle_links(&mut self) {
        enrich_cycles_with_tabs(&mut self.cycles, &self.tabs);
    }

    fn snapshot(&self) -> AppSnapshot {
        let mut cycles = self.cycles.clone();
        enrich_cycles_with_tabs(&mut cycles, &self.tabs);
        AppSnapshot {
            tabs: self.tabs.clone(),
            active_tab_label: self.active_tab_label.clone(),
            split_enabled: self.split_enabled,
            secondary_tab_label: self.secondary_tab_label.clone(),
            split_ratio: self.split_ratio,
            dock_width: self.dock_width,
            dock_tab: self.dock_tab.clone(),
            muted: self.muted,
            ram_guard_minutes: self.ram_guard_minutes,
            host_config: self.host_config.clone(),
            bridge_status: self.bridge_status.clone(),
            drive_status: self.drive_status.clone(),
            nb3_status: self.nb3_status.clone(),
            cycles,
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
            dock_tab: self.dock_tab.clone(),
            split_enabled: self.effective_split(),
            split_ratio: self.split_ratio,
            overlay_open: self.overlay_open,
            usage_popup_open: self.usage_popup_open,
            usage_popup_bounds: self.usage_popup_bounds,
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
        TabKind::Gemini | TabKind::Colab | TabKind::AgyRemote => Ok((tab.url.clone(), None)),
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
        || label.starts_with("colab-")
        || label.starts_with("agy-")
        || label.starts_with("toolkit-")
        || label.starts_with("usage-")
}

/// Strictly validate an outbound Google OAuth authorization URL before launching the OS browser.
fn validate_google_oauth_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 4096
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '$' | '|' | ';' | '<' | '>'))
    {
        return Err("Invalid OAuth URL characters.".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("Invalid OAuth URL: {e}"))?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("accounts.google.com") {
        return Err("OAuth URL must target https://accounts.google.com/.".into());
    }
    let serialized = parsed.to_string();
    if !serialized.starts_with("https://accounts.google.com/") {
        return Err("OAuth URL must start with https://accounts.google.com/.".into());
    }
    Ok(serialized)
}

fn open_oauth_url_in_system_browser(validated_url: &str) -> Result<(), String> {
    open_url_in_default_browser(validated_url).map(|_| ())
}

/// Routing destination chosen by [`classify_local_open_mode`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalOpenMode {
    Browser,
    ExplorerSelect,
    ExplorerOpen,
}

impl LocalOpenMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Browser => "browser",
            Self::ExplorerSelect => "explorer_select",
            Self::ExplorerOpen => "explorer_open",
        }
    }
}

/// Validated target parsed from a Windows path, `file://` URI, or `http(s)://` URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedOpenTarget {
    HttpUrl(String),
    LocalPath {
        path: PathBuf,
        query: Option<String>,
        fragment: Option<String>,
    },
}

/// Strip Windows extended-length verbatim prefix (`\\?\`) so Explorer and display paths stay clean.
pub fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if rest.len() >= 2
            && rest.as_bytes()[0].is_ascii_alphabetic()
            && rest.as_bytes()[1] == b':'
        {
            return rest.to_string();
        }
    }
    raw.to_string()
}

/// Percent-decode a UTF-8 URI path component while rejecting embedded NUL (`%00`) and malformed escapes.
pub fn percent_decode_utf8(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("Malformed percent-encoding in file URI.".into());
            }
            let hi = (bytes[i + 1] as char)
                .to_digit(16)
                .ok_or_else(|| "Invalid hex escape in file URI.".to_string())?;
            let lo = (bytes[i + 2] as char)
                .to_digit(16)
                .ok_or_else(|| "Invalid hex escape in file URI.".to_string())?;
            let byte = ((hi << 4) | lo) as u8;
            if byte == 0 {
                return Err("Null byte (%00) is forbidden in file URI.".into());
            }
            out.push(byte);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return Err("Null byte is forbidden in path.".into());
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "File URI contains invalid UTF-8 bytes.".into())
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && (b[2] == b'\\' || b[2] == b'/')
}

fn normalize_windows_drive_path(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_sep = false;
    for (idx, ch) in raw.chars().enumerate() {
        let mapped = if ch == '/' { '\\' } else { ch };
        if idx == 0 {
            out.push(mapped.to_ascii_uppercase());
            prev_sep = false;
            continue;
        }
        if mapped == '\\' {
            if !prev_sep {
                out.push('\\');
            }
            prev_sep = true;
        } else {
            out.push(mapped);
            prev_sep = false;
        }
    }
    while out.len() > 3 && out.ends_with('\\') {
        out.pop();
    }
    out
}

fn has_uri_scheme_prefix(s: &str) -> bool {
    let Some(colon_idx) = s.find(':') else {
        return false;
    };
    if colon_idx < 2 {
        return false;
    }
    let prefix = &s[..colon_idx];
    let mut chars = prefix.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

/// Parse and strictly validate a local path, `file://` URI, or `http(s)://` URL.
pub fn parse_open_target(raw: &str) -> Result<ParsedOpenTarget, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Path or URL cannot be empty.".into());
    }
    if trimmed.len() > 4096 {
        return Err("Path or URL exceeds maximum length (4096).".into());
    }
    if trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("Path or URL contains forbidden control or null characters.".into());
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let parsed = url::Url::parse(trimmed).map_err(|e| format!("Invalid HTTP(S) URL: {e}"))?;
        if parsed.host_str().map(str::is_empty).unwrap_or(true) {
            return Err("HTTP(S) URL is missing a valid host.".into());
        }
        return Ok(ParsedOpenTarget::HttpUrl(parsed.to_string()));
    }

    if lower.starts_with("file:") {
        if !lower.starts_with("file://") {
            return Err("Invalid file URI: must start with file:///.".into());
        }
        let after_scheme = &trimmed[7..];
        let mut normalized_uri = if has_windows_drive_prefix(after_scheme) {
            format!("file:///{after_scheme}")
        } else {
            format!("file://{after_scheme}")
        };
        // Convert raw Windows backslashes in the URI path portion (before ? or #) into forward slashes.
        let split_at = normalized_uri
            .find(['?', '#'])
            .unwrap_or(normalized_uri.len());
        if normalized_uri[..split_at].contains('\\') {
            let head = normalized_uri[..split_at].replace('\\', "/");
            let tail = &normalized_uri[split_at..];
            normalized_uri = format!("{head}{tail}");
        }

        let parsed =
            url::Url::parse(&normalized_uri).map_err(|e| format!("Invalid file:// URI: {e}"))?;
        if parsed.scheme() != "file" {
            return Err("URI must use file:// scheme.".into());
        }
        if let Some(host) = parsed.host_str() {
            if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
                return Err(format!(
                    "Remote file:// host '{host}' is blocked for security; only local paths are allowed."
                ));
            }
        }
        let decoded = percent_decode_utf8(parsed.path())?;
        if decoded.chars().any(|c| c == '\0' || c.is_control() || c == '"') {
            return Err("Decoded file:// path contains forbidden characters.".into());
        }
        // Reject any UNC / device-namespace bypass regardless of slash direction (//, \\, /\, \/, \\?\UNC\)
        let slash_norm = decoded.replace('\\', "/");
        let slash_norm_lc = slash_norm.to_ascii_lowercase();
        if slash_norm.starts_with("//")
            || slash_norm_lc.starts_with("//?/unc/")
            || slash_norm_lc.starts_with("/?/unc/")
        {
            return Err("Remote UNC file:// paths are blocked for security.".into());
        }

        let clean_path = if decoded.starts_with('/') && has_windows_drive_prefix(&decoded[1..]) {
            normalize_windows_drive_path(&decoded[1..])
        } else if has_windows_drive_prefix(&decoded) {
            normalize_windows_drive_path(&decoded)
        } else {
            #[cfg(not(target_os = "windows"))]
            if decoded.starts_with('/') && decoded.len() > 1 {
                decoded
            } else {
                return Err("file:// URI did not resolve to an absolute local path.".into());
            }
            #[cfg(target_os = "windows")]
            return Err("file:// URI on Windows must resolve to a local drive path (e.g. C:\\...).".into());
        };

        return Ok(ParsedOpenTarget::LocalPath {
            path: PathBuf::from(clean_path),
            query: parsed.query().map(str::to_string),
            fragment: parsed.fragment().map(str::to_string),
        });
    }

    if trimmed.contains('"') {
        return Err("Local path contains forbidden quote characters.".into());
    }

    let raw_slash_norm_lc = lower.replace('\\', "/");
    if raw_slash_norm_lc.starts_with("//?/unc/") {
        return Err("Remote UNC paths are blocked for security.".into());
    }
    let stripped = strip_windows_verbatim_prefix(trimmed);
    let stripped_slash_norm = stripped.replace('\\', "/");
    if stripped_slash_norm.starts_with("//") {
        return Err("Remote UNC paths are blocked for security.".into());
    }

    if has_windows_drive_prefix(&stripped) {
        let normalized = normalize_windows_drive_path(&stripped);
        return Ok(ParsedOpenTarget::LocalPath {
            path: PathBuf::from(normalized),
            query: None,
            fragment: None,
        });
    }

    if has_uri_scheme_prefix(trimmed) {
        return Err("Unsupported or unsafe URI scheme.".into());
    }

    #[cfg(not(target_os = "windows"))]
    if stripped.starts_with('/') && stripped.len() > 1 {
        return Ok(ParsedOpenTarget::LocalPath {
            path: PathBuf::from(stripped),
            query: None,
            fragment: None,
        });
    }

    Err("Target must be an absolute local path, file:// URI, or http(s):// URL.".into())
}

/// Return true if the file path has an `.html` or `.htm` extension (case-insensitive).
pub fn is_html_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm"))
        .unwrap_or(false)
}

/// Return true if the file path has a web-safe static content extension permitted for `LocalOpenMode::Browser`.
/// Strictly blocks executable and script formats (`.exe`, `.bat`, `.cmd`, `.ps1`, `.msi`, etc.).
pub fn is_web_safe_browser_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "html"
                    | "htm"
                    | "svg"
                    | "pdf"
                    | "png"
                    | "jpg"
                    | "jpeg"
                    | "webp"
                    | "gif"
                    | "txt"
                    | "json"
            )
        })
        .unwrap_or(false)
}

/// Return true only when `raw` parses as a validated local filesystem path (never `HttpUrl`).
pub fn is_dom_open_local_path_allowed(raw: &str) -> bool {
    matches!(parse_open_target(raw), Ok(ParsedOpenTarget::LocalPath { .. }))
}

/// Classify how a local filesystem path should be opened based on type, extension, and optional explicit action.
pub fn classify_local_open_mode(
    path: &Path,
    is_dir: bool,
    action: Option<&str>,
) -> Result<LocalOpenMode, String> {
    let norm = action
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    match norm.as_deref() {
        None | Some("auto") => {
            if is_dir {
                Ok(LocalOpenMode::ExplorerOpen)
            } else if is_html_path(path) {
                Ok(LocalOpenMode::Browser)
            } else {
                Ok(LocalOpenMode::ExplorerSelect)
            }
        }
        Some("browser") => {
            if is_dir {
                Ok(LocalOpenMode::ExplorerOpen)
            } else if is_web_safe_browser_path(path) {
                Ok(LocalOpenMode::Browser)
            } else {
                Err(format!(
                    "Refusing to open non-web file '{}' in browser; reveal it in Explorer instead.",
                    path.display()
                ))
            }
        }
        Some("explorer") => {
            if is_dir {
                Ok(LocalOpenMode::ExplorerOpen)
            } else {
                Ok(LocalOpenMode::ExplorerSelect)
            }
        }
        Some(other) => Err(format!(
            "Unsupported open action '{other}'. Expected 'browser', 'explorer', or null."
        )),
    }
}

/// Parse the value payload from a Windows `reg.exe query` output regardless of OS locale (`(Default)`, `(padrão)`, etc.).
pub fn parse_reg_query_value(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        for reg_type in ["REG_EXPAND_SZ", "REG_SZ"] {
            if let Some(pos) = line.find(reg_type) {
                let value = line[pos + reg_type.len()..].trim();
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
    }
    None
}

fn expand_windows_env_vars(raw: &str) -> String {
    let mut out = raw.to_string();
    for var in [
        "ProgramFiles",
        "ProgramFiles(x86)",
        "LocalAppData",
        "SystemRoot",
        "WinDir",
    ] {
        let token = format!("%{var}%");
        if let Ok(val) = std::env::var(var) {
            // Case-insensitive token replacement
            let mut result = String::with_capacity(out.len());
            let lower_out = out.to_ascii_lowercase();
            let lower_tok = token.to_ascii_lowercase();
            let mut cursor = 0;
            while let Some(rel) = lower_out[cursor..].find(&lower_tok) {
                let start = cursor + rel;
                result.push_str(&out[cursor..start]);
                result.push_str(&val);
                cursor = start + token.len();
            }
            result.push_str(&out[cursor..]);
            out = result;
        }
    }
    out
}

/// Extract the browser executable path from a Windows registry `shell\open\command` template.
pub fn parse_browser_exe_from_registry_command(cmd_template: &str) -> Option<String> {
    let trimmed = cmd_template.trim();
    if trimmed.is_empty() {
        return None;
    }
    let raw_exe = if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        rest[..end].trim()
    } else {
        let lower = trimmed.to_ascii_lowercase();
        if let Some(exe_idx) = lower.find(".exe") {
            trimmed[..exe_idx + 4].trim()
        } else {
            trimmed.split_whitespace().next()?
        }
    };
    let expanded = expand_windows_env_vars(raw_exe);
    if expanded.is_empty()
        || expanded.chars().any(|c| c == '\0' || c.is_control())
        || !expanded.to_ascii_lowercase().ends_with(".exe")
    {
        return None;
    }
    Some(expanded)
}

#[cfg(target_os = "windows")]
fn resolve_windows_default_browser_exe() -> Option<PathBuf> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let user_choice = std::process::Command::new("reg.exe")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice",
            "/v",
            "ProgId",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok();

    if let Some(out) = user_choice.filter(|o| o.status.success()) {
        let stdout = String::from_utf8_lossy(&out.stdout);
        if let Some(prog_id) = parse_reg_query_value(&stdout) {
            let safe_prog_id = !prog_id.is_empty()
                && prog_id.len() <= 128
                && prog_id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
            if safe_prog_id {
                let key = format!(r"HKCR\{prog_id}\shell\open\command");
                if let Ok(cmd_out) = std::process::Command::new("reg.exe")
                    .args(["query", &key, "/ve"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
                {
                    if cmd_out.status.success() {
                        let cmd_stdout = String::from_utf8_lossy(&cmd_out.stdout);
                        if let Some(cmd_template) = parse_reg_query_value(&cmd_stdout) {
                            if let Some(exe) = parse_browser_exe_from_registry_command(&cmd_template) {
                                let p = PathBuf::from(&exe);
                                if p.is_file() {
                                    return Some(p);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Fallback to standard installed Windows browsers so .html still opens in a real browser (not an IDE)
    let candidates = [
        r"%ProgramFiles%\Google\Chrome\Application\chrome.exe",
        r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe",
        r"%LocalAppData%\Google\Chrome\Application\chrome.exe",
        r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe",
        r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe",
        r"%ProgramFiles%\Mozilla Firefox\firefox.exe",
        r"%ProgramFiles%\BraveSoftware\Brave-Browser\Application\brave.exe",
        r"%LocalAppData%\BraveSoftware\Brave-Browser\Application\brave.exe",
    ];
    for cand in candidates {
        let expanded = expand_windows_env_vars(cand);
        let p = PathBuf::from(&expanded);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn build_file_url_for_browser(
    canonical_path: &Path,
    query: Option<&str>,
    fragment: Option<&str>,
) -> Result<String, String> {
    let mut url = url::Url::from_file_path(canonical_path)
        .map_err(|_| format!("Failed converting '{}' to file:// URL.", canonical_path.display()))?;
    if let Some(q) = query.filter(|s| !s.is_empty()) {
        url.set_query(Some(q));
    }
    if let Some(f) = fragment.filter(|s| !s.is_empty()) {
        url.set_fragment(Some(f));
    }
    Ok(url.to_string())
}

fn open_url_in_default_browser(url_str: &str) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        if let Some(browser_exe) = resolve_windows_default_browser_exe() {
            std::process::Command::new(&browser_exe)
                .arg(url_str)
                .spawn()
                .map_err(|e| {
                    format!(
                        "Failed launching default browser '{}': {e}",
                        browser_exe.display()
                    )
                })?;
            return Ok(browser_exe.to_string_lossy().to_string());
        }
        // Defense-in-depth: never invoke rundll32 ShellExecute on non-web file:// targets
        let lower_u = url_str.to_ascii_lowercase();
        let rundll_safe = lower_u.starts_with("https://")
            || lower_u.starts_with("http://")
            || matches!(
                parse_open_target(url_str),
                Ok(ParsedOpenTarget::LocalPath { ref path, .. }) if is_web_safe_browser_path(path)
            );
        if !rundll_safe {
            return Err("Refusing rundll32 fallback for non-web target.".into());
        }
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(url_str)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed opening URL via rundll32: {e}"))?;
        return Ok("rundll32.exe".into());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url_str)
            .spawn()
            .map_err(|e| format!("Failed opening URL in browser: {e}"))?;
        return Ok("open".into());
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url_str)
            .spawn()
            .map_err(|e| format!("Failed opening URL in browser: {e}"))?;
        return Ok("xdg-open".into());
    }
}

fn open_path_in_explorer(canonical_clean_path: &str, select_file: bool) -> Result<(), String> {
    if canonical_clean_path.is_empty()
        || canonical_clean_path
            .chars()
            .any(|c| c == '\0' || c == '"' || c.is_control())
    {
        return Err("Refusing to open path containing unsafe characters.".into());
    }
    #[cfg(target_os = "windows")]
    {
        if select_file {
            use std::os::windows::process::CommandExt;
            std::process::Command::new("explorer.exe")
                .raw_arg(format!("/select,\"{canonical_clean_path}\""))
                .spawn()
                .map_err(|e| format!("Failed revealing file in Windows Explorer: {e}"))?;
        } else {
            std::process::Command::new("explorer.exe")
                .arg(canonical_clean_path)
                .spawn()
                .map_err(|e| format!("Failed opening folder in Windows Explorer: {e}"))?;
        }
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if select_file {
            cmd.arg("-R");
        }
        cmd.arg(canonical_clean_path)
            .spawn()
            .map_err(|e| format!("Failed opening path in Finder: {e}"))?;
        return Ok(());
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let target = if select_file {
            Path::new(canonical_clean_path)
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| canonical_clean_path.to_string())
        } else {
            canonical_clean_path.to_string()
        };
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("Failed opening path in file manager: {e}"))?;
        return Ok(());
    }
}

/// Smart cross-layer opener used by both `open_local_path` and child WebView link interceptors.
/// Routes `.html`/`.htm` & `http(s)://` URLs to the real Windows default browser, directories to Windows Explorer,
/// and all other local files to Windows Explorer `/select,` (highlight without executing).
pub(crate) fn open_local_or_external_target(
    raw_path: &str,
    action: Option<&str>,
) -> Result<Value, String> {
    match parse_open_target(raw_path)? {
        ParsedOpenTarget::HttpUrl(url_str) => {
            if action
                .map(str::trim)
                .map(|s| s.eq_ignore_ascii_case("explorer"))
                .unwrap_or(false)
            {
                return Err("Cannot open an HTTP(S) URL in Windows Explorer.".into());
            }
            let launcher = open_url_in_default_browser(&url_str)?;
            Ok(json!({
                "ok": true,
                "mode": LocalOpenMode::Browser.as_str(),
                "target": url_str,
                "launcher": launcher,
            }))
        }
        ParsedOpenTarget::LocalPath {
            path,
            query,
            fragment,
        } => {
            let meta = fs::metadata(&path)
                .map_err(|_| format!("Local path does not exist: {}", path.display()))?;
            let canonical_raw = fs::canonicalize(&path).unwrap_or(path);
            let canonical_clean = strip_windows_verbatim_prefix(&canonical_raw.to_string_lossy());
            let canonical_path = PathBuf::from(&canonical_clean);
            let mode = classify_local_open_mode(&canonical_path, meta.is_dir(), action)?;
            match mode {
                LocalOpenMode::Browser => {
                    let file_url = build_file_url_for_browser(
                        &canonical_path,
                        query.as_deref(),
                        fragment.as_deref(),
                    )?;
                    let launcher = open_url_in_default_browser(&file_url)?;
                    Ok(json!({
                        "ok": true,
                        "mode": mode.as_str(),
                        "target": file_url,
                        "path": canonical_clean,
                        "launcher": launcher,
                    }))
                }
                LocalOpenMode::ExplorerSelect => {
                    open_path_in_explorer(&canonical_clean, true)?;
                    Ok(json!({
                        "ok": true,
                        "mode": mode.as_str(),
                        "target": canonical_clean,
                    }))
                }
                LocalOpenMode::ExplorerOpen => {
                    open_path_in_explorer(&canonical_clean, false)?;
                    Ok(json!({
                        "ok": true,
                        "mode": mode.as_str(),
                        "target": canonical_clean,
                    }))
                }
            }
        }
    }
}

fn extract_colab_notebook_id(raw_url: &str) -> Option<String> {
    let parsed = url::Url::parse(raw_url.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|p| !p.is_empty()).collect())
        .unwrap_or_default();
    let idx = if segments.first() == Some(&"u")
        && segments
            .get(1)
            .map(|s| s.chars().all(|c| c.is_ascii_digit()))
            .unwrap_or(false)
    {
        2
    } else {
        0
    };
    if host == "colab.research.google.com" && segments.get(idx) == Some(&"drive") {
        return segments
            .get(idx + 1)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
    }
    if host == "drive.google.com"
        && segments.get(idx) == Some(&"file")
        && segments.get(idx + 1) == Some(&"d")
    {
        return segments
            .get(idx + 2)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
    }
    None
}

fn is_non_root_colab_url(parsed: &url::Url) -> bool {
    let p = parsed.path().trim_matches('/');
    !p.is_empty()
}

fn find_matching_colab_tab<'a>(tabs: &'a [TabEntry], parsed: &url::Url) -> Option<&'a TabEntry> {
    if !is_non_root_colab_url(parsed) {
        return None;
    }
    let normalized_target = parsed.as_str().trim_end_matches('/');
    let target_id = extract_colab_notebook_id(normalized_target);
    tabs.iter().find(|t| {
        if t.kind != TabKind::Colab {
            return false;
        }
        if t.url.trim().trim_end_matches('/').eq_ignore_ascii_case(normalized_target) {
            return true;
        }
        if let (Some(want), Some(have)) = (target_id.as_deref(), extract_colab_notebook_id(&t.url)) {
            return want == have;
        }
        false
    })
}

fn is_allowed_child_hotkey_action(action: &str) -> bool {
    matches!(
        action,
        "command_palette" | "toggle_split" | "swap_split" | "close_usage_popup"
    )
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

#[cfg(target_os = "windows")]
const POWERSHELL_WINRT_TOAST_AUMID: &str =
    r"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe";
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn build_windows_toast_ps_script(aumid: &str, is_critical: bool) -> String {
    let scenario = if is_critical {
        " scenario=\"reminder\""
    } else {
        ""
    };
    let audio = if is_critical {
        "<audio src=\"ms-winsoundevent:Notification.Reminder\"/>"
    } else {
        "<audio src=\"ms-winsoundevent:Notification.Default\"/>"
    };
    let escaped_aumid = aumid.replace('\'', "''");
    format!(
        "$ErrorActionPreference = 'Stop'; \
         $t = [System.Security.SecurityElement]::Escape([string]$env:AGY_TOAST_TITLE); \
         $b = [System.Security.SecurityElement]::Escape([string]$env:AGY_TOAST_BODY); \
         [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; \
         [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null; \
         $xml = New-Object Windows.Data.Xml.Dom.XmlDocument; \
         $xml.LoadXml('<toast{scenario}><visual><binding template=\"ToastGeneric\"><text>' + $t + '</text><text>' + $b + '</text></binding></visual>{audio}</toast>'); \
         $toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
         [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{escaped_aumid}').Show($toast)"
    )
}

fn encode_ps_utf16le_base64(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bridge_client::encode_base64(&bytes)
}

#[cfg(target_os = "windows")]
fn is_windows_aumid_registered(aumid: &str) -> bool {
    use std::os::windows::process::CommandExt;
    let key = format!(r"HKCU\Software\Classes\AppUserModelId\{aumid}");
    std::process::Command::new("reg.exe")
        .args(["query", &key])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(target_os = "windows")]
fn show_windows_winrt_toast_blocking(title: &str, body: &str, is_critical: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let script = build_windows_toast_ps_script(POWERSHELL_WINRT_TOAST_AUMID, is_critical);
    let encoded = encode_ps_utf16le_base64(&script);
    let output = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", &encoded])
        .env("AGY_TOAST_TITLE", title)
        .env("AGY_TOAST_BODY", body)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Failed spawning powershell toast helper: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(format!("PowerShell toast failed ({}): {}", output.status, stderr.trim()))
    }
}

fn show_native_os_notification(app: &AppHandle, title: &str, body: &str, is_critical: bool) {
    #[cfg(target_os = "windows")]
    {
        static AUMID_OK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        let aumid_registered = *AUMID_OK.get_or_init(|| is_windows_aumid_registered("dev.agy.desktop"));
        if aumid_registered {
            if let Err(err) = app.notification().builder().title(title).body(body).show() {
                eprintln!("[agy-desktop] tauri notification failed, falling back to WinRT toast: {err}");
                let t = title.to_string();
                let b = body.to_string();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(ps_err) = show_windows_winrt_toast_blocking(&t, &b, is_critical) {
                        eprintln!("[agy-desktop] WinRT fallback toast failed: {ps_err}");
                    }
                });
            }
        } else {
            let t = title.to_string();
            let b = body.to_string();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(ps_err) = show_windows_winrt_toast_blocking(&t, &b, is_critical) {
                    eprintln!("[agy-desktop] WinRT toast failed: {ps_err}");
                }
            });
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = is_critical;
        if let Err(err) = app.notification().builder().title(title).body(body).show() {
            eprintln!("[agy-desktop] native notification failed: {err}");
        }
    }
}

fn is_main_window_actively_focused(app: &AppHandle) -> bool {
    app.get_window("main")
        .map(|w| w.is_focused().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
        .unwrap_or(false)
}

fn request_main_window_attention(app: &AppHandle, is_critical: bool) {
    if let Some(win) = app.get_window("main") {
        let attention = if is_critical {
            tauri::UserAttentionType::Critical
        } else {
            tauri::UserAttentionType::Informational
        };
        if let Err(err) = win.request_user_attention(Some(attention)) {
            eprintln!("[agy-desktop] request_user_attention failed: {err}");
        }
    }
}

fn emit_notice_and_maybe_toast(
    app: &AppHandle,
    notice: &NoticeItem,
    muted: bool,
    toast: bool,
) {
    let _ = app.emit("agy:notice", notice);
    if toast && !muted {
        let is_critical = notice.alert_kind.as_deref() == Some("permission_request")
            || notice.severity == "error";
        show_native_os_notification(app, &notice.title, &notice.detail, is_critical);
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
    dock_tab: String,
    split_enabled: bool,
    split_ratio: f64,
    overlay_open: bool,
    usage_popup_open: bool,
    usage_popup_bounds: Option<StageBounds>,
}

fn apply_layout(app: &AppHandle, layout: &LayoutSnapshot) {
    let tk_in_stage = layout.active.as_deref() == Some("toolkit-monitor")
        || (layout.split_enabled && layout.secondary.as_deref() == Some("toolkit-monitor"));
    let dock_toolkit_active = layout.dock_tab == "toolkit" && !tk_in_stage;
    relayout_all_children(
        app,
        &layout.labels,
        layout.active.as_deref(),
        layout.secondary.as_deref(),
        layout.dock_width,
        layout.split_enabled,
        layout.split_ratio,
        layout.overlay_open,
        dock_toolkit_active,
    );
    if !layout.usage_popup_open {
        park_usage_popup_webview(app);
    }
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

#[allow(clippy::too_many_arguments)]
fn emit_tabs_and_cycles_event(
    app: &AppHandle,
    tabs: &[TabEntry],
    cycles: &[CycleSummary],
    active_tab_label: &Option<String>,
    split_enabled: bool,
    secondary_tab_label: &Option<String>,
    split_ratio: f64,
) {
    let _ = app.emit(
        "agy:tabs-updated",
        json!({
            "tabs": tabs,
            "cycles": cycles,
            "activeTabLabel": active_tab_label,
            "splitEnabled": split_enabled,
            "secondaryTabLabel": secondary_tab_label,
            "splitRatio": split_ratio,
        }),
    );
}

fn parse_pending_question(val: Option<&Value>) -> Option<PendingQuestionPayload> {
    let v = val?;
    if v.is_null() {
        return None;
    }
    let mut parsed = serde_json::from_value::<PendingQuestionPayload>(v.clone()).ok()?;
    let trimmed: String = parsed.question_text.trim().chars().take(360).collect();
    if trimmed.is_empty() {
        return None;
    }
    parsed.question_text = trimmed;
    if parsed.kind.trim().is_empty() {
        parsed.kind = "direct_question".into();
    }
    if parsed.confidence.trim().is_empty() {
        parsed.confidence = "medium".into();
    }
    if parsed.detected_at.as_deref().map(str::trim).unwrap_or("").is_empty() {
        parsed.detected_at = Some(now_iso_utc());
    }
    Some(parsed)
}

fn extract_tail_excerpt(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= max_chars {
        return trimmed.to_string();
    }
    chars[chars.len() - max_chars..].iter().collect()
}

fn parse_pending_permission(val: Option<&Value>) -> Option<PendingPermissionPayload> {
    let v = val?;
    if v.is_null() {
        return None;
    }
    let mut parsed = serde_json::from_value::<PendingPermissionPayload>(v.clone()).ok()?;
    let trimmed: String = parsed.prompt_text.trim().chars().take(360).collect();
    if trimmed.is_empty() {
        return None;
    }
    parsed.prompt_text = trimmed;
    if parsed.kind.trim().is_empty() {
        parsed.kind = "permission_request".into();
    }
    if parsed.source.trim().is_empty() {
        parsed.source = "inline_confirmation".into();
    }
    if parsed.confidence.trim().is_empty() {
        parsed.confidence = "high".into();
    }
    parsed.action_buttons = parsed
        .action_buttons
        .into_iter()
        .map(|s| s.trim().chars().take(64).collect::<String>())
        .filter(|s| !s.is_empty())
        .take(6)
        .collect();
    if parsed
        .detected_at
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        parsed.detected_at = Some(now_iso_utc());
    }
    Some(parsed)
}

fn build_desktop_tab_state_payload(client_instance_id: &str, tabs: &[TabEntry]) -> (String, Value) {
    let items: Vec<Value> = tabs
        .iter()
        .filter(|t| t.kind == TabKind::Gemini)
        .map(|t| {
            json!({
                "label": t.label,
                "title": t.title,
                "url": t.url,
                "chatId": t.chat_id,
                "status": t.status,
                "hibernated": t.hibernated,
                "boundRepo": t.bound_repo,
                "repoBindingSource": t.repo_binding_source,
                "autoContinue": t.auto_continue,
                "pendingQuestion": t.pending_question,
                "pendingPermission": t.pending_permission,
                "activeDecisionCard": t.active_decision_card,
                "liveTelemetry": t.live_telemetry,
                "mentionedCycleIds": t.mentioned_cycle_ids,
                "mentionedConversationIds": t.mentioned_conversation_ids,
                "updatedAt": t.updated_at,
            })
        })
        .collect();
    let sig_items: Vec<Value> = tabs
        .iter()
        .filter(|t| t.kind == TabKind::Gemini)
        .map(|t| {
            json!({
                "l": t.label,
                "t": t.title,
                "s": t.status,
                "h": t.hibernated,
                "r": t.bound_repo,
                "a": t.auto_continue,
                "q": t.pending_question.as_ref().map(|q| (&q.turn_hash, &q.question_text)),
                "p": t.pending_permission.as_ref().map(|p| (&p.permission_hash, &p.prompt_text)),
                "c": t.mentioned_cycle_ids,
                "cid": t.chat_id,
            })
        })
        .collect();
    let sig = serde_json::to_string(&sig_items).unwrap_or_default();
    let body = json!({
        "source": "desktop",
        "clientInstanceId": client_instance_id,
        "tabs": items,
    });
    (sig, body)
}

fn spawn_push_desktop_tab_state(
    core: Arc<RwLock<CoreState>>,
    http: reqwest::Client,
    force: bool,
) {
    tauri::async_runtime::spawn(async move {
        let maybe_req = {
            let mut guard = core.write().await;
            let (sig, body) =
                build_desktop_tab_state_payload(&guard.client_instance_id, &guard.tabs);
            if !force && sig == guard.last_pushed_tab_state_sig {
                None
            } else {
                guard.last_pushed_tab_state_sig = sig;
                Some((guard.host_config.clone(), body))
            }
        };
        let Some((cfg, body)) = maybe_req else {
            return;
        };
        let url = format!("{}/bridge/tab-state", cfg.base_url);
        let _ = apply_bridge_headers(http.post(&url).json(&body), &cfg)
            .timeout(Duration::from_secs(4))
            .send()
            .await;
    });
}

fn is_telemetry_actively_streaming(tab: &TabEntry) -> bool {
    tab.live_telemetry
        .as_ref()
        .map(|lt| {
            matches!(
                lt.activity.as_str(),
                "thinking" | "calling_tool" | "generating"
            )
        })
        .unwrap_or(false)
}

async fn try_acquire_dispatch_lease(
    core: &Arc<RwLock<CoreState>>,
    http: &reqwest::Client,
    key: &str,
    chat_id: Option<&str>,
    cycle_id: Option<&str>,
    reason: &str,
) -> bool {
    let (cfg, client_id) = {
        let guard = core.read().await;
        (guard.host_config.clone(), guard.client_instance_id.clone())
    };
    let url = format!("{}/bridge/dispatch-lease", cfg.base_url);
    let mut body = json!({
        "key": key,
        "source": "desktop",
        "clientInstanceId": client_id,
        "reason": reason,
        "ttlSec": 45,
    });
    if let Some(cid) = chat_id.map(str::trim).filter(|s| !s.is_empty()) {
        body["chatId"] = json!(cid);
    }
    if let Some(cyc) = cycle_id.map(str::trim).filter(|s| !s.is_empty()) {
        body["cycleId"] = json!(cyc);
    }
    let Ok(resp) = apply_bridge_headers(http.post(&url).json(&body), &cfg)
        .timeout(Duration::from_secs(3))
        .send()
        .await
    else {
        return true;
    };
    if !resp.status().is_success() {
        return true;
    }
    let Ok(val) = resp.json::<Value>().await else {
        return true;
    };
    val.get("granted").and_then(Value::as_bool).unwrap_or(true)
}

async fn emit_dead_letter_notice(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    dl: DeadLetterItem,
) {
    let (notice, muted) = {
        let mut guard = core.write().await;
        let tab_title = guard
            .tabs
            .iter()
            .find(|t| t.label == dl.tab_label)
            .map(|t| t.title.clone())
            .unwrap_or_else(|| dl.tab_label.clone());
        let mut n = NoticeItem::simple(
            "gemini",
            "error",
            format!("Falha ao entregar prompt · {tab_title}"),
            format!(
                "{} (erro: {}, {} tentativa(s)). Clique em Reenviar para tentar novamente.",
                dl.context_label, dl.last_error, dl.attempts
            ),
        );
        n.tab_label = Some(dl.tab_label.clone());
        n.retry_delivery = Some(json!({
            "cmd": "actuate_gemini_decision",
            "args": {
                "label": dl.tab_label,
                "request": dl.request,
            }
        }));
        (guard.push_notice(n), guard.muted)
    };
    emit_notice_and_maybe_toast(app, &notice, muted, true);
}

enum DeliveryOutcome {
    Delivered(DeliveryResult),
    Queued {
        delivery_id: String,
        reason: String,
    },
    Failed(DeliveryResult),
}

#[allow(clippy::too_many_arguments)]
async fn deliver_prompt_with_core(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    persister: &WorkspacePersister,
    http: &reqwest::Client,
    label: &str,
    mut request: DecisionActuationRequest,
    focus: bool,
    dedupe_key: Option<String>,
    context_label: &str,
    queue_on_busy_or_transient: bool,
) -> Result<DeliveryOutcome, String> {
    let max_retries = request
        .max_retries
        .unwrap_or(if queue_on_busy_or_transient { 3 } else { 0 });
    request.max_retries = Some(max_retries);

    let (is_gemini, busy_reason) = {
        let guard = core.read().await;
        match guard.tabs.iter().find(|t| t.label == label) {
            Some(tab) => {
                let is_g = tab.kind == TabKind::Gemini;
                let reason = if !is_g {
                    None
                } else if tab.user_typing_active {
                    Some("user_typing")
                } else if tab.status == TabStatus::Streaming || is_telemetry_actively_streaming(tab) {
                    Some("streaming_active")
                } else {
                    None
                };
                (is_g, reason)
            }
            None => return Err(format!("Tab '{label}' not found.")),
        }
    };

    if is_gemini {
        if let Some(reason) = busy_reason {
            if queue_on_busy_or_transient && max_retries > 0 {
                let delivery_id = request
                    .delivery_id
                    .clone()
                    .unwrap_or_else(DeliveryManager::next_delivery_id);
                request.delivery_id = Some(delivery_id.clone());
                let queued = QueuedDelivery {
                    delivery_id: delivery_id.clone(),
                    tab_label: label.to_string(),
                    request,
                    dedupe_key,
                    attempts: 0,
                    max_retries,
                    next_attempt_at_ms: now_unix_ms().saturating_add(1_500),
                    last_error: Some(reason.to_string()),
                    context_label: context_label.to_string(),
                };
                core.write().await.delivery.enqueue(queued);
                return Ok(DeliveryOutcome::Queued {
                    delivery_id,
                    reason: reason.to_string(),
                });
            }
        }
    }

    let js_wait_ms = if is_gemini {
        wake_gemini_tab_with_core(app, core, persister, http, label, focus)
            .await?
            .0
    } else {
        0
    };

    let delivery_id = request
        .delivery_id
        .clone()
        .unwrap_or_else(DeliveryManager::next_delivery_id);
    request.delivery_id = Some(delivery_id.clone());

    let rx = {
        let mut guard = core.write().await;
        guard.delivery.register_waiter(delivery_id.clone())
    };

    if let Err(eval_err) = eval_actuate_decision_with_wait(app, label, &request, js_wait_ms) {
        core.write().await.delivery.cancel_waiter(&delivery_id);
        return Err(eval_err);
    }

    let timeout_ms = DEFAULT_WAIT_TIMEOUT_MS.saturating_add(js_wait_ms);
    let result = match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => DeliveryResult {
            delivery_id: delivery_id.clone(),
            ok: false,
            error_reason: Some("waiter_cancelled".into()),
            ..Default::default()
        },
        Err(_) => {
            core.write().await.delivery.cancel_waiter(&delivery_id);
            DeliveryResult {
                delivery_id: delivery_id.clone(),
                ok: false,
                error_reason: Some("bridge_timeout".into()),
                ..Default::default()
            }
        }
    };

    if result.ok {
        return Ok(DeliveryOutcome::Delivered(result));
    }

    let err_reason = result
        .error_reason
        .clone()
        .unwrap_or_else(|| "delivery_failed".into());

    if queue_on_busy_or_transient
        && max_retries > 0
        && DeliveryManager::is_transient_reason(Some(&err_reason))
    {
        let backoff = DeliveryManager::compute_backoff_ms(0, result.suggested_backoff_ms);
        let queued = QueuedDelivery {
            delivery_id: delivery_id.clone(),
            tab_label: label.to_string(),
            request,
            dedupe_key,
            attempts: 1,
            max_retries,
            next_attempt_at_ms: now_unix_ms().saturating_add(backoff),
            last_error: Some(err_reason.clone()),
            context_label: context_label.to_string(),
        };
        core.write().await.delivery.enqueue(queued);
        return Ok(DeliveryOutcome::Queued {
            delivery_id,
            reason: err_reason,
        });
    }

    Ok(DeliveryOutcome::Failed(result))
}

async fn attempt_queued_delivery(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    persister: &WorkspacePersister,
    http: &reqwest::Client,
    mut item: QueuedDelivery,
) {
    let tab_exists = {
        let guard = core.read().await;
        guard
            .tabs
            .iter()
            .any(|t| t.label == item.tab_label && t.kind == TabKind::Gemini)
    };
    if !tab_exists {
        return;
    }

    let js_wait_ms = match wake_gemini_tab_with_core(
        app,
        core,
        persister,
        http,
        &item.tab_label,
        false,
    )
    .await
    {
        Ok((wait_ms, _)) => wait_ms,
        Err(err) => {
            let dead = {
                let mut guard = core.write().await;
                guard
                    .delivery
                    .record_attempt_failure(item, &err, None, now_unix_ms())
            };
            if let Some(dl) = dead {
                emit_dead_letter_notice(app, core, dl).await;
            }
            return;
        }
    };

    let attempt_dlv_id = DeliveryManager::next_delivery_id();
    item.delivery_id = attempt_dlv_id.clone();
    item.request.delivery_id = Some(attempt_dlv_id.clone());

    let rx = {
        let mut guard = core.write().await;
        guard.delivery.register_waiter(attempt_dlv_id.clone())
    };

    if let Err(err) =
        eval_actuate_decision_with_wait(app, &item.tab_label, &item.request, js_wait_ms)
    {
        core.write().await.delivery.cancel_waiter(&attempt_dlv_id);
        let dead = {
            let mut guard = core.write().await;
            guard
                .delivery
                .record_attempt_failure(item, &err, None, now_unix_ms())
        };
        if let Some(dl) = dead {
            emit_dead_letter_notice(app, core, dl).await;
        }
        return;
    }

    let timeout_ms = DEFAULT_WAIT_TIMEOUT_MS.saturating_add(js_wait_ms);
    let result = match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(res)) => res,
        _ => {
            core.write().await.delivery.cancel_waiter(&attempt_dlv_id);
            DeliveryResult {
                delivery_id: attempt_dlv_id,
                ok: false,
                error_reason: Some("bridge_timeout".into()),
                ..Default::default()
            }
        }
    };

    if result.ok {
        let now_secs = now_unix_secs();
        let (tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, notices_snap) = {
            let mut guard = core.write().await;
            if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == item.tab_label) {
                if item.request.mode == "card_option" {
                    t.active_decision_card = None;
                    if t.status == TabStatus::WaitingDecision {
                        t.status = TabStatus::Idle;
                    }
                }
                if t.pending_question.is_some() || t.status == TabStatus::WaitingQuestion {
                    t.pending_question = None;
                    if t.status == TabStatus::WaitingQuestion {
                        t.status = TabStatus::Idle;
                    }
                }
                t.last_active_unix_secs = now_secs;
                t.updated_at = now_iso_utc();
            }
            guard.last_question_notice_keys.remove(&item.tab_label);
            let mut resolved_any = false;
            for n in &mut guard.notices {
                if n.tab_label.as_deref() == Some(item.tab_label.as_str())
                    && (n.decision_card.is_some() || n.category == "decision")
                    && !n.resolved
                {
                    n.resolved = true;
                    resolved_any = true;
                }
            }
            guard.refresh_cycle_links();
            (
                guard.tabs.clone(),
                guard.cycles.clone(),
                guard.active_tab_label.clone(),
                guard.split_enabled,
                guard.secondary_tab_label.clone(),
                guard.split_ratio,
                if resolved_any {
                    Some(guard.notices.clone())
                } else {
                    None
                },
            )
        };
        if let Some(notices) = notices_snap {
            let _ = app.emit("agy:state-sync", json!({ "notices": notices }));
        }
        emit_tabs_and_cycles_event(
            app,
            &tabs_snap,
            &cycles_snap,
            &active_snap,
            split_en,
            &sec_snap,
            split_r,
        );
        spawn_push_desktop_tab_state(core.clone(), http.clone(), false);
        return;
    }

    let err_reason = result
        .error_reason
        .unwrap_or_else(|| "delivery_failed".into());
    let dead = {
        let mut guard = core.write().await;
        guard.delivery.record_attempt_failure(
            item,
            &err_reason,
            result.suggested_backoff_ms,
            now_unix_ms(),
        )
    };
    if let Some(dl) = dead {
        emit_dead_letter_notice(app, core, dl).await;
    }
}

fn spawn_flush_tab_delivery_queue(
    app: AppHandle,
    core: Arc<RwLock<CoreState>>,
    persister: WorkspacePersister,
    http: reqwest::Client,
    label: String,
) {
    tauri::async_runtime::spawn(async move {
        let next_item = {
            let mut guard = core.write().await;
            let is_busy = guard
                .tabs
                .iter()
                .find(|t| t.label == label)
                .map(|t| {
                    t.hibernated
                        || t.user_typing_active
                        || t.status == TabStatus::Streaming
                        || is_telemetry_actively_streaming(t)
                })
                .unwrap_or(true);
            if is_busy {
                None
            } else {
                guard.delivery.take_due_for_tab(&label, now_unix_ms())
            }
        };
        if let Some(item) = next_item {
            attempt_queued_delivery(&app, &core, &persister, &http, item).await;
        }
    });
}

fn spawn_delivery_sweep_loop(
    app: AppHandle,
    core: Arc<RwLock<CoreState>>,
    persister: WorkspacePersister,
    http: reqwest::Client,
) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(DELIVERY_SWEEP_TICK_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let due_items = {
                let mut guard = core.write().await;
                let busy_tabs: HashSet<String> = guard
                    .tabs
                    .iter()
                    .filter(|t| {
                        t.hibernated
                            || t.user_typing_active
                            || t.status == TabStatus::Streaming
                            || is_telemetry_actively_streaming(t)
                    })
                    .map(|t| t.label.clone())
                    .collect();
                guard.delivery.take_all_due(now_unix_ms(), &busy_tabs)
            };
            for item in due_items {
                let app_c = app.clone();
                let core_c = core.clone();
                let pers_c = persister.clone();
                let http_c = http.clone();
                tauri::async_runtime::spawn(async move {
                    attempt_queued_delivery(&app_c, &core_c, &pers_c, &http_c, item).await;
                });
            }
        }
    });
}

async fn run_correlated_helper_script(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    label: &str,
    build_script: impl FnOnce(&str) -> String,
    timeout_ms: u64,
) -> Result<DeliveryResult, String> {
    let dlv_id = DeliveryManager::next_delivery_id();
    let script = build_script(&dlv_id);
    let rx = {
        let mut guard = core.write().await;
        guard.delivery.register_waiter(dlv_id.clone())
    };
    if let Err(err) = eval_script_in_webview(app, label, &script) {
        core.write().await.delivery.cancel_waiter(&dlv_id);
        return Err(err);
    }
    match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(res)) => Ok(res),
        _ => {
            core.write().await.delivery.cancel_waiter(&dlv_id);
            Ok(DeliveryResult {
                delivery_id: dlv_id,
                ok: false,
                error_reason: Some("bridge_timeout".into()),
                ..Default::default()
            })
        }
    }
}

async fn export_recent_turns_from_tab(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    label: &str,
    max_turns: u8,
) -> Vec<Value> {
    if app.get_webview(label).is_none() {
        return Vec::new();
    }
    let req_id = DeliveryManager::next_delivery_id();
    let script = build_export_recent_turns_script(&req_id, max_turns);
    let (tx, rx) = oneshot::channel();
    {
        let mut guard = core.write().await;
        guard.export_turn_waiters.insert(req_id.clone(), tx);
    }
    if eval_script_in_webview(app, label, &script).is_err() {
        core.write().await.export_turn_waiters.remove(&req_id);
        return Vec::new();
    }
    match tokio::time::timeout(Duration::from_millis(2_500), rx).await {
        Ok(Ok(turns)) => turns,
        _ => {
            core.write().await.export_turn_waiters.remove(&req_id);
            Vec::new()
        }
    }
}

fn find_gemini_tab_for_nb3<'a>(
    tabs: &'a [TabEntry],
    tab_label: Option<&str>,
    chat_id: Option<&str>,
    repo: Option<&str>,
) -> Option<&'a TabEntry> {
    let gemini: Vec<&TabEntry> = tabs.iter().filter(|t| t.kind == TabKind::Gemini).collect();
    if let Some(lbl) = tab_label.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(t) = gemini.iter().copied().find(|t| t.label == lbl) {
            return Some(t);
        }
    }
    if let Some(cid) = chat_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(t) = gemini
            .iter()
            .copied()
            .find(|t| t.chat_id.as_deref() == Some(cid))
        {
            return Some(t);
        }
    }
    if let Some(r) = repo.map(str::trim).filter(|s| !s.is_empty()) {
        let target_base = repo_basename_lower(r);
        let target_lower = r.to_ascii_lowercase();
        let matches_repo = |t: &&TabEntry| {
            t.bound_repo
                .as_deref()
                .map(|br| {
                    let bl = br.trim().to_ascii_lowercase();
                    let bb = repo_basename_lower(br);
                    !bl.is_empty() && (bl == target_lower || bb == target_base)
                })
                .unwrap_or(false)
        };
        if let Some(t) = gemini
            .iter()
            .copied()
            .find(|t| !t.hibernated && matches_repo(t))
        {
            return Some(t);
        }
        if let Some(t) = gemini
            .iter()
            .copied()
            .find(|t| t.hibernated && matches_repo(t))
        {
            return Some(t);
        }
    }
    None
}

async fn wake_gemini_tab_with_core(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    persister: &WorkspacePersister,
    http: &reqwest::Client,
    label: &str,
    focus: bool,
) -> Result<(u64, bool), String> {
    enum WakeAction {
        AlreadyReady,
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

    let action = {
        let guard = core.read().await;
        let tab = guard
            .tabs
            .iter()
            .find(|t| t.label == label)
            .cloned()
            .ok_or_else(|| format!("Tab '{label}' not found."))?;
        if tab.kind != TabKind::Gemini {
            return Err(format!("Tab '{label}' is not a Gemini tab."));
        }
        let prior_ready = guard.bridge_ready_counts.get(label).copied().unwrap_or(0);
        if tab.hibernated || app.get_webview(label).is_none() {
            let is_primary = focus || guard.active_tab_label.as_deref() == Some(label);
            let is_secondary = !focus
                && guard.effective_split()
                && guard.secondary_tab_label.as_deref() == Some(label);
            WakeAction::Wake {
                tab,
                is_primary,
                is_secondary,
                prior_ready,
                layout_before: guard.layout_state(),
            }
        } else if prior_ready == 0 {
            WakeAction::ColdBridge { prior_ready }
        } else {
            WakeAction::AlreadyReady
        }
    };

    let mut js_wait_ms: u64 = 0;
    let mut prior_ready_to_wait: Option<u64> = None;
    let mut woke_from_hibernation = false;

    match action {
        WakeAction::Wake {
            tab,
            is_primary,
            is_secondary,
            prior_ready,
            layout_before,
        } => {
            woke_from_hibernation = true;
            let bounds = resolve_pane_bounds(
                app,
                layout_before.dock_width,
                layout_before.split_enabled,
                layout_before.split_ratio,
                is_secondary && !is_primary,
            )?;
            let park_on_create = layout_before.overlay_open || (!is_primary && !is_secondary);
            open_or_focus_child_webview_in_bounds(
                app,
                label,
                TabKind::Gemini,
                &tab.url,
                bounds,
                park_on_create,
                None,
            )?;

            let now_secs = now_unix_secs();
            let write_res = {
                let mut guard = core.write().await;
                if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == label) {
                    t.hibernated = false;
                    if t.status == TabStatus::Hibernated {
                        t.status = TabStatus::Idle;
                    }
                    t.last_active_unix_secs = now_secs;
                    t.updated_at = now_iso_utc();
                    if focus {
                        if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label) {
                            if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != label) {
                                guard.secondary_tab_label = Some(prev);
                            }
                        }
                        guard.active_tab_label = Some(label.to_string());
                    }
                    guard.refresh_cycle_links();
                    Some((
                        guard.tabs.clone(),
                        guard.cycles.clone(),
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
            let Some((tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, layout_after)) =
                write_res
            else {
                close_child_webview(app, label);
                return Err(format!("Tab '{label}' was closed while waking up."));
            };
            apply_layout(app, &layout_after);
            emit_tabs_and_cycles_event(
                app,
                &tabs_snap,
                &cycles_snap,
                &active_snap,
                split_en,
                &sec_snap,
                split_r,
            );
            persister.request(true);
            spawn_push_desktop_tab_state(core.clone(), http.clone(), false);
            prior_ready_to_wait = Some(prior_ready);
        }
        WakeAction::ColdBridge { prior_ready } => {
            if focus {
                let (tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
                    let mut guard = core.write().await;
                    if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label) {
                        if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != label) {
                            guard.secondary_tab_label = Some(prev);
                        }
                    }
                    guard.active_tab_label = Some(label.to_string());
                    guard.refresh_cycle_links();
                    (
                        guard.tabs.clone(),
                        guard.cycles.clone(),
                        guard.active_tab_label.clone(),
                        guard.split_enabled,
                        guard.secondary_tab_label.clone(),
                        guard.split_ratio,
                        guard.layout_state(),
                    )
                };
                apply_layout(app, &layout_after);
                emit_tabs_and_cycles_event(
                    app,
                    &tabs_snap,
                    &cycles_snap,
                    &active_snap,
                    split_en,
                    &sec_snap,
                    split_r,
                );
                persister.request(true);
            }
            prior_ready_to_wait = Some(prior_ready);
        }
        WakeAction::AlreadyReady => {
            if focus {
                let (tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
                    let mut guard = core.write().await;
                    if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label) {
                        if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != label) {
                            guard.secondary_tab_label = Some(prev);
                        }
                    }
                    guard.active_tab_label = Some(label.to_string());
                    guard.refresh_cycle_links();
                    (
                        guard.tabs.clone(),
                        guard.cycles.clone(),
                        guard.active_tab_label.clone(),
                        guard.split_enabled,
                        guard.secondary_tab_label.clone(),
                        guard.split_ratio,
                        guard.layout_state(),
                    )
                };
                apply_layout(app, &layout_after);
                emit_tabs_and_cycles_event(
                    app,
                    &tabs_snap,
                    &cycles_snap,
                    &active_snap,
                    split_en,
                    &sec_snap,
                    split_r,
                );
                persister.request(true);
            }
        }
    }

    if let Some(prior_ready) = prior_ready_to_wait {
        let start = tokio::time::Instant::now();
        let max_rust_wait = Duration::from_millis(ACTUATE_WAKE_TIMEOUT_MS);
        loop {
            let Some(wv) = app.get_webview(label) else {
                close_child_webview(app, label);
                return Err(format!("Gemini WebView '{label}' was closed while waking up."));
            };
            let (tab_still_exists, ready_seen) = {
                let guard = core.read().await;
                let exists = guard.tabs.iter().any(|t| t.label == label);
                let ready = guard.bridge_ready_counts.get(label).copied().unwrap_or(0) > prior_ready;
                (exists, ready)
            };
            if !tab_still_exists {
                close_child_webview(app, label);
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

    Ok((js_wait_ms, woke_from_hibernation))
}

async fn wake_gemini_tab_and_wait_ready(
    app: &AppHandle,
    state: &AppState,
    label: &str,
    focus: bool,
) -> Result<(u64, bool), String> {
    wake_gemini_tab_with_core(app, &state.core, &state.persister, &state.http, label, focus).await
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
        bound_repo: bound_repo.clone(),
        repo_binding_source: bound_repo.as_ref().map(|_| "manual".to_string()),
        auto_continue: false,
            pinned_as_tab: false,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        pending_question: None,
            pending_permission: None,
        live_telemetry: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_unix_secs(),
        plugin_slug: None,
    };

    let (tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        guard.tabs.push(entry.clone());
        guard.active_tab_label = Some(label);
        guard.refresh_cycle_links();
        (
            guard.tabs.clone(),
            guard.cycles.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_and_cycles_event(
        &app,
        &tabs_snap,
        &cycles_snap,
        &active_snap,
        split_en,
        &sec_snap,
        split_r,
    );
    state.request_persist(true);
    spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
    Ok(entry)
}

#[tauri::command]
async fn open_colab_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    url: Option<String>,
    title: Option<String>,
    bound_repo: Option<String>,
    split_right: Option<bool>,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    let raw_url = url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://colab.research.google.com/".to_string());
    let parsed_url = validate_colab_url(&raw_url)?;
    let target_url = parsed_url.to_string();
    let want_split_right = split_right.unwrap_or(false);

    let (existing_label, layout_before, can_use_secondary) = {
        let guard = state.core.read().await;
        let existing = find_matching_colab_tab(&guard.tabs, &parsed_url).map(|t| t.label.clone());
        let has_other_live_primary = guard
            .active_tab_label
            .as_deref()
            .map(|l| existing.as_deref() != Some(l))
            .unwrap_or(false)
            && guard
                .active_tab_label
                .as_deref()
                .and_then(|l| guard.tabs.iter().find(|t| t.label == l))
                .map(|t| !t.hibernated)
                .unwrap_or(false);
        (
            existing,
            guard.layout_state(),
            want_split_right && has_other_live_primary,
        )
    };

    let label = if let Some(existing) = existing_label {
        existing
    } else {
        let num = TAB_COUNTER.fetch_add(1, Ordering::Relaxed);
        format!("colab-{num}")
    };

    let bounds = resolve_pane_bounds(
        &app,
        layout_before.dock_width,
        can_use_secondary || layout_before.split_enabled,
        layout_before.split_ratio,
        can_use_secondary,
    )?;

    if let Err(wv_err) = open_or_focus_child_webview_in_bounds(
        &app,
        &label,
        TabKind::Colab,
        &target_url,
        bounds,
        layout_before.overlay_open,
        None,
    ) {
        push_system_notice(
            &app,
            &state,
            "error",
            "Falha ao abrir aba Colab",
            &wv_err,
            false,
        )
        .await;
        return Err(wv_err);
    }

    let explicit_title = title.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let clean_repo = bound_repo.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());

    let (entry, tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        let now_iso = now_iso_utc();
        let now_secs = now_unix_secs();
        let resulting_entry = if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == label) {
            tab.url = target_url.clone();
            tab.hibernated = false;
            if tab.status == TabStatus::Hibernated {
                tab.status = TabStatus::Idle;
            }
            if let Some(t) = explicit_title {
                tab.title = t;
                tab.custom_title = true;
            }
            if let Some(r) = clean_repo {
                tab.bound_repo = Some(r);
            }
            tab.updated_at = now_iso;
            tab.last_active_unix_secs = now_secs;
            tab.clone()
        } else {
            let has_custom_title = explicit_title.is_some();
            let display_title = explicit_title.unwrap_or_else(|| match &clean_repo {
                Some(repo) => format!("Colab · {repo}"),
                None => "Google Colab".to_string(),
            });
            let new_entry = TabEntry {
                label: label.clone(),
                kind: TabKind::Colab,
                title: display_title,
                custom_title: has_custom_title,
                detected_title: None,
                url: target_url,
                chat_id: extract_colab_notebook_id(parsed_url.as_str()),
                bound_repo: clean_repo,
                repo_binding_source: None,
                auto_continue: false,
            pinned_as_tab: false,
                status: TabStatus::Idle,
                hibernated: false,
                user_typing_active: false,
                active_decision_card: None,
                pending_question: None,
            pending_permission: None,
                live_telemetry: None,
                mentioned_cycle_ids: Vec::new(),
                mentioned_conversation_ids: Vec::new(),
                updated_at: now_iso,
                last_active_unix_secs: now_secs,
                plugin_slug: None,
            };
            guard.tabs.push(new_entry.clone());
            new_entry
        };

        let can_split_now = want_split_right
            && guard.active_tab_label.as_deref() != Some(label.as_str())
            && guard
                .active_tab_label
                .as_deref()
                .and_then(|l| guard.tabs.iter().find(|t| t.label == l))
                .map(|t| !t.hibernated)
                .unwrap_or(false);
        if can_split_now {
            guard.split_enabled = true;
            guard.secondary_tab_label = Some(label.clone());
        } else {
            if guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
                guard.secondary_tab_label = None;
                guard.split_enabled = false;
            }
            guard.active_tab_label = Some(label.clone());
        }
        (
            resulting_entry,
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
        repo_binding_source: None,
        auto_continue: false,
            pinned_as_tab: false,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        pending_question: None,
            pending_permission: None,
        live_telemetry: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_secs,
        plugin_slug: None,
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after, dock_reset) = {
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
        let mut dock_reset = false;
        if label == "toolkit-monitor" && guard.dock_tab == "toolkit" {
            guard.dock_tab = "central".into();
            dock_reset = true;
        }
        guard.active_tab_label = Some(label);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
            dock_reset,
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    if dock_reset {
        let _ = app.emit("agy:state-sync", json!({ "dockTab": "central" }));
    }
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
        repo_binding_source: None,
        auto_continue: false,
            pinned_as_tab: false,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        pending_question: None,
            pending_permission: None,
        live_telemetry: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_secs,
        plugin_slug: None,
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after, dock_reset) = {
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
        let mut dock_reset = false;
        if label == "toolkit-monitor" && guard.dock_tab == "toolkit" {
            guard.dock_tab = "central".into();
            dock_reset = true;
        }
        guard.active_tab_label = Some(label);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
            dock_reset,
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    if dock_reset {
        let _ = app.emit("agy:state-sync", json!({ "dockTab": "central" }));
    }
    state.request_persist(true);
    Ok(entry)
}

fn resolve_usage_popup_bounds_for_window(
    app: &AppHandle,
    anchor_right: f64,
    anchor_bottom: f64,
    config: Option<&plugins::UsageMonitorConfig>,
) -> Result<StageBounds, String> {
    let main_win = app
        .get_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;
    let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
    let phys = main_win
        .inner_size()
        .map_err(|e| format!("Failed reading window size: {e}"))?;
    let win_w = (phys.width as f64) / scale;
    let win_h = (phys.height as f64) / scale;
    let cfg_width = config.map(|c| c.popover_width).unwrap_or(540);
    let cfg_mode = config.map(|c| c.popover_width_mode.as_str()).unwrap_or("auto");
    let cfg_font = config.map(|c| c.font_scale.as_str()).unwrap_or("md");
    Ok(compute_usage_popup_bounds(
        win_w,
        win_h,
        anchor_right,
        anchor_bottom,
        cfg_width,
        cfg_mode,
        cfg_font,
    ))
}

#[tauri::command]
async fn open_usage_popup(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    anchor_right: f64,
    anchor_bottom: f64,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    // If clicking #usage-capsule just blurred & hid the floating popup, treat this as toggle-off.
    if should_suppress_usage_popup_reopen(now_unix_ms(), USAGE_POPUP_REOPEN_DEBOUNCE_MS) {
        let mut guard = state.core.write().await;
        guard.usage_popup_open = false;
        guard.usage_popup_bounds = None;
        return Ok(json!({
            "ok": true,
            "installed": true,
            "closed": true,
            "toggledOff": true
        }));
    }
    let plugins_dir = default_plugins_dir()
        .ok_or_else(|| "USAGE_MONITOR_NOT_INSTALLED: plugins directory unavailable".to_string())?;
    let Some(plugin_dir) = find_usage_monitor_dir(&plugins_dir) else {
        return Ok(json!({
            "ok": false,
            "installed": false,
            "error": "USAGE_MONITOR_NOT_INSTALLED"
        }));
    };

    let cfg = user_home_dir().map(|h| plugins::read_usage_monitor_settings(&h));
    let bounds = resolve_usage_popup_bounds_for_window(
        &app,
        anchor_right,
        anchor_bottom,
        cfg.as_ref(),
    )?;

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

    let layout_after = {
        let mut guard = state.core.write().await;
        guard.usage_monitor.panel_url = Some(panel_url.clone());
        if let Some(ref c) = cfg {
            guard.usage_monitor.config = Some(c.clone());
        }
        guard.usage_popup_open = true;
        guard.usage_popup_bounds = Some(bounds);
        guard.layout_state()
    };
    apply_layout(&app, &layout_after);

    if let Err(wv_err) = open_or_position_usage_popup_webview(&app, &panel_url, bounds) {
        let rollback = {
            let mut guard = state.core.write().await;
            guard.usage_popup_open = false;
            guard.usage_popup_bounds = None;
            guard.layout_state()
        };
        apply_layout(&app, &rollback);
        return Err(wv_err);
    }

    Ok(json!({
        "ok": true,
        "installed": true,
        "panelUrl": panel_url,
        "bounds": {
            "x": bounds.x,
            "y": bounds.y,
            "width": bounds.width,
            "height": bounds.height
        }
    }))
}

#[tauri::command]
async fn close_usage_popup(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<(), String> {
    ensure_shell_webview(&webview)?;
    let layout_after = {
        let mut guard = state.core.write().await;
        guard.usage_popup_open = false;
        guard.usage_popup_bounds = None;
        guard.layout_state()
    };
    record_usage_popup_hidden_now();
    apply_layout(&app, &layout_after);
    Ok(())
}

#[tauri::command]
async fn reposition_usage_popup(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    anchor_right: f64,
    anchor_bottom: f64,
) -> Result<Option<Value>, String> {
    ensure_shell_webview(&webview)?;
    let (is_open, cfg) = {
        let guard = state.core.read().await;
        (guard.usage_popup_open, guard.usage_monitor.config.clone())
    };
    if !is_open {
        return Ok(None);
    }
    let bounds = resolve_usage_popup_bounds_for_window(
        &app,
        anchor_right,
        anchor_bottom,
        cfg.as_ref(),
    )?;
    let layout_after = {
        let mut guard = state.core.write().await;
        if !guard.usage_popup_open {
            return Ok(None);
        }
        guard.usage_popup_bounds = Some(bounds);
        guard.layout_state()
    };
    apply_layout(&app, &layout_after);
    Ok(Some(json!({
        "x": bounds.x,
        "y": bounds.y,
        "width": bounds.width,
        "height": bounds.height
    })))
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
        repo_binding_source: None,
        auto_continue: false,
            pinned_as_tab: false,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        pending_question: None,
            pending_permission: None,
        live_telemetry: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_secs,
        plugin_slug: None,
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after, dock_reset) = {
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
        let mut dock_reset = false;
        if label == "toolkit-monitor" && guard.dock_tab == "toolkit" {
            guard.dock_tab = "central".into();
            dock_reset = true;
        }
        guard.active_tab_label = Some(label);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
            dock_reset,
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    if dock_reset {
        let _ = app.emit("agy:state-sync", json!({ "dockTab": "central" }));
    }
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
        repo_binding_source: None,
        auto_continue: false,
            pinned_as_tab: false,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        pending_question: None,
            pending_permission: None,
        live_telemetry: None,
        mentioned_cycle_ids: Vec::new(),
        mentioned_conversation_ids: Vec::new(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_secs,
        plugin_slug: Some(plugin_slug_val.clone()),
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after, dock_reset) = {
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
        let mut dock_reset = false;
        if label == "toolkit-monitor" && guard.dock_tab == "toolkit" {
            guard.dock_tab = "central".into();
            dock_reset = true;
        }
        guard.active_tab_label = Some(label);
        (
            guard.tabs.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
            dock_reset,
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    if dock_reset {
        let _ = app.emit("agy:state-sync", json!({ "dockTab": "central" }));
    }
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
            let mut dock_reset = false;
            if label == "toolkit-monitor" && guard.dock_tab == "toolkit" {
                guard.dock_tab = "central".into();
                dock_reset = true;
            }
            guard.active_tab_label = Some(label.clone());
            guard.refresh_cycle_links();
            Some((guard.snapshot(), guard.layout_state(), dock_reset))
        } else {
            None
        }
    };
    let Some((snap, layout_after, dock_reset)) = write_res else {
        close_child_webview(&app, &label);
        return Err(format!("Tab '{label}' was closed."));
    };
    apply_layout(&app, &layout_after);
    if let Some(win) = app.get_window("main") {
        let _ = win.request_user_attention(None);
    }
    emit_tabs_and_cycles_event(
        &app,
        &snap.tabs,
        &snap.cycles,
        &snap.active_tab_label,
        snap.split_enabled,
        &snap.secondary_tab_label,
        snap.split_ratio,
    );
    if dock_reset {
        let _ = app.emit("agy:state-sync", json!({ "dockTab": "central" }));
    }
    state.request_persist(true);
    spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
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
                repo_binding_source: None,
                auto_continue: false,
            pinned_as_tab: false,
                status: TabStatus::Idle,
                hibernated: false,
                user_typing_active: false,
                active_decision_card: None,
                pending_question: None,
            pending_permission: None,
                live_telemetry: None,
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
            let mut dock_reset = false;
            if sec_label == "toolkit-monitor" && guard.split_enabled && guard.dock_tab == "toolkit" {
                guard.dock_tab = "central".into();
                dock_reset = true;
            }
            Some((guard.snapshot(), guard.layout_state(), dock_reset))
        } else {
            None
        }
    };

    let Some((snap, layout_after, dock_reset)) = write_res else {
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
    if dock_reset {
        let _ = app.emit("agy:state-sync", json!({ "dockTab": "central" }));
    }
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
        if trimmed.is_empty() {
            tab.bound_repo = None;
            tab.repo_binding_source = None;
        } else {
            tab.bound_repo = Some(trimmed.chars().take(80).collect());
            tab.repo_binding_source = Some("manual".into());
        }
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
                    tab.bound_repo.as_deref().map(|r| {
                        if tab.kind == TabKind::Colab {
                            format!("Colab · {r}")
                        } else {
                            format!("Gemini · {r}")
                        }
                    })
                })
                .unwrap_or_else(|| {
                    if tab.kind == TabKind::Colab {
                        "Google Colab".into()
                    } else {
                        tab.label.clone()
                    }
                });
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
    let raw_url_opt = url.as_deref().map(str::trim).filter(|s| !s.is_empty());

    let (updated, tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, navigate_to) = {
        let mut guard = state.core.write().await;
        let tab = guard
            .tabs
            .iter_mut()
            .find(|t| t.label == label)
            .ok_or_else(|| format!("Tab '{label}' not found."))?;
        let validated_url = if let Some(raw_u) = raw_url_opt {
            if tab.kind == TabKind::Colab {
                Some(validate_colab_url(raw_u)?)
            } else {
                Some(validate_child_url(raw_u, false)?)
            }
        } else {
            None
        };
        let mut nav_target = None;
        if let Some(parsed) = validated_url {
            let next_str = parsed.to_string();
            if next_str != tab.url {
                tab.url = next_str;
                tab.detected_title = None;
                tab.chat_id = if tab.kind == TabKind::Colab {
                    extract_colab_notebook_id(parsed.as_str())
                } else {
                    None
                };
                nav_target = Some(parsed);
            }
        }
        apply_gemini_tab_meta_update(tab, title, bound_repo);
        tab.updated_at = now_iso_utc();
        let cloned = tab.clone();
        guard.refresh_cycle_links();
        (
            cloned,
            guard.tabs.clone(),
            guard.cycles.clone(),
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
    emit_tabs_and_cycles_event(
        &app,
        &tabs_snap,
        &cycles_snap,
        &active_snap,
        split_en,
        &sec_snap,
        split_r,
    );
    state.request_persist(true);
    spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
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
    let (updated, tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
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
        guard.refresh_cycle_links();
        (
            cloned,
            guard.tabs.clone(),
            guard.cycles.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_and_cycles_event(
        &app,
        &tabs_snap,
        &cycles_snap,
        &active_snap,
        split_en,
        &sec_snap,
        split_r,
    );
    state.request_persist(true);
    spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
    Ok(updated)
}

#[tauri::command]
async fn wake_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
    focus: Option<bool>,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    let want_focus = focus.unwrap_or(false);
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
        let (is_primary, is_secondary, layout_now) = {
            let guard = state.core.read().await;
            if !guard.tabs.iter().any(|t| t.label == label) {
                return Err(format!("Tab '{label}' was closed."));
            }
            let is_primary = want_focus || guard.active_tab_label.as_deref() == Some(label.as_str());
            let is_secondary = !want_focus
                && guard.effective_split()
                && guard.secondary_tab_label.as_deref() == Some(label.as_str());
            (is_primary, is_secondary, guard.layout_state())
        };
        let bounds = resolve_pane_bounds(
            &app,
            layout_now.dock_width,
            layout_now.split_enabled,
            layout_now.split_ratio,
            is_secondary && !is_primary,
        )?;
        let park_on_create = layout_now.overlay_open || (!is_primary && !is_secondary);
        open_or_focus_child_webview_in_bounds(
            &app,
            &target_tab.label,
            target_tab.kind,
            &refreshed_url,
            bounds,
            park_on_create,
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
            let cloned = tab.clone();
            if want_focus {
                if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
                    if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != &label) {
                        guard.secondary_tab_label = Some(prev);
                    }
                }
                guard.active_tab_label = Some(label.clone());
            }
            guard.refresh_cycle_links();
            Some((
                cloned,
                guard.tabs.clone(),
                guard.cycles.clone(),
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
    let Some((updated, tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, layout_after)) =
        write_res
    else {
        close_child_webview(&app, &label);
        return Err(format!("Tab '{label}' was closed."));
    };
    apply_layout(&app, &layout_after);
    emit_tabs_and_cycles_event(
        &app,
        &tabs_snap,
        &cycles_snap,
        &active_snap,
        split_en,
        &sec_snap,
        split_r,
    );
    state.request_persist(true);
    spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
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

    let (layout_after, tabs_snap, cycles_snap, next_active, split_en, sec_snap, split_r, dock_reset) = {
        let mut guard = state.core.write().await;
        let before = guard.tabs.len();
        guard.tabs.retain(|t| t.label != label);
        if guard.tabs.len() == before {
            return Ok(false);
        }
        guard.bridge_ready_counts.remove(&label);
        guard.last_question_notice_keys.remove(&label);
        guard.last_permission_notice_keys.remove(&label);
        guard.last_decision_notice_keys.remove(&label);
        guard.delivery.clear_tab(&label);
        guard.auto_continue_streaks.remove(&label);
        guard.auto_retry_streaks.remove(&label);
        guard.mcp_self_heal_attempted.remove(&label);
        guard.last_selector_health_overall.remove(&label);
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
        let mut dock_reset = false;
        if label == "toolkit-monitor" && guard.dock_tab == "toolkit" {
            guard.dock_tab = "central".into();
            dock_reset = true;
        }
        guard.refresh_cycle_links();
        (
            guard.layout_state(),
            guard.tabs.clone(),
            guard.cycles.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            dock_reset,
        )
    };
    apply_layout(&app, &layout_after);
    emit_tabs_and_cycles_event(
        &app,
        &tabs_snap,
        &cycles_snap,
        &next_active,
        split_en,
        &sec_snap,
        split_r,
    );
    if dock_reset {
        let _ = app.emit("agy:state-sync", json!({ "dockTab": "central" }));
    }
    state.request_persist(true);
    spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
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
async fn set_dock_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    tab: String,
) -> Result<String, String> {
    ensure_shell_webview(&webview)?;
    let normalized = normalize_dock_tab(&tab);

    if normalized == "toolkit" {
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
        let dock_bounds = resolve_dock_toolkit_bounds(&app, layout_before.dock_width)?;
        if let Err(wv_err) = open_or_focus_child_webview_in_bounds(
            &app,
            "toolkit-monitor",
            TabKind::AgyToolkit,
            &host_url,
            dock_bounds,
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

        let (layout_after, tabs_snap, active_snap, split_en, sec_snap, split_r, changed_stage) = {
            let mut guard = state.core.write().await;
            let mut changed_stage = false;
            if guard.secondary_tab_label.as_deref() == Some("toolkit-monitor") {
                guard.secondary_tab_label = None;
                guard.split_enabled = false;
                changed_stage = true;
            }
            if guard.active_tab_label.as_deref() == Some("toolkit-monitor") {
                guard.active_tab_label = guard
                    .tabs
                    .iter()
                    .find(|t| t.label != "toolkit-monitor")
                    .map(|t| t.label.clone());
                changed_stage = true;
            }
            guard.dock_tab = "toolkit".into();
            (
                guard.layout_state(),
                guard.tabs.clone(),
                guard.active_tab_label.clone(),
                guard.split_enabled,
                guard.secondary_tab_label.clone(),
                guard.split_ratio,
                changed_stage,
            )
        };
        apply_layout(&app, &layout_after);
        if changed_stage {
            emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
        }
        let _ = app.emit("agy:state-sync", json!({ "dockTab": "toolkit" }));
        state.request_persist(true);
        return Ok("toolkit".into());
    }

    let layout_after = {
        let mut guard = state.core.write().await;
        guard.dock_tab = "central".into();
        guard.layout_state()
    };
    apply_layout(&app, &layout_after);
    let _ = app.emit("agy:state-sync", json!({ "dockTab": "central" }));
    state.request_persist(true);
    Ok("central".into())
}

#[tauri::command]
async fn set_gemini_tab_pinned(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
    pinned: bool,
) -> Result<TabEntry, String> {
    ensure_shell_webview(&webview)?;
    let (updated, tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r) = {
        let mut guard = state.core.write().await;
        let tab = guard
            .tabs
            .iter_mut()
            .find(|t| t.label == label)
            .ok_or_else(|| format!("Tab '{label}' not found."))?;
        if tab.kind != TabKind::Gemini {
            return Err("Somente conversas Gemini podem ser fixadas ou recolhidas como aba.".into());
        }
        tab.pinned_as_tab = pinned;
        tab.updated_at = now_iso_utc();
        let cloned = tab.clone();
        guard.refresh_cycle_links();
        (
            cloned,
            guard.tabs.clone(),
            guard.cycles.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
        )
    };
    emit_tabs_and_cycles_event(
        &app,
        &tabs_snap,
        &cycles_snap,
        &active_snap,
        split_en,
        &sec_snap,
        split_r,
    );
    state.request_persist(true);
    spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
    Ok(updated)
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
async fn open_local_path(
    webview: Webview,
    path: String,
    action: Option<String>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    tokio::task::spawn_blocking(move || open_local_or_external_target(&path, action.as_deref()))
        .await
        .map_err(|e| format!("Failed joining local opener task: {e}"))?
}

#[tauri::command]
async fn window_minimize(window: tauri::Window, webview: Webview) -> Result<(), String> {
    ensure_shell_webview(&webview)?;
    window
        .minimize()
        .map_err(|e| format!("Failed minimizing window: {e}"))
}

#[tauri::command]
async fn window_toggle_maximize(
    app: AppHandle,
    window: tauri::Window,
    webview: Webview,
) -> Result<bool, String> {
    ensure_shell_webview(&webview)?;
    let currently_max = window
        .is_maximized()
        .map_err(|e| format!("Failed reading window maximize state: {e}"))?;
    if currently_max {
        window
            .unmaximize()
            .map_err(|e| format!("Failed unmaximizing window: {e}"))?;
    } else {
        window
            .maximize()
            .map_err(|e| format!("Failed maximizing window: {e}"))?;
    }
    let is_max = window.is_maximized().unwrap_or(!currently_max);
    let _ = app.emit("agy:window-state", json!({ "maximized": is_max }));
    Ok(is_max)
}

#[tauri::command]
async fn window_close(window: tauri::Window, webview: Webview) -> Result<(), String> {
    ensure_shell_webview(&webview)?;
    window
        .close()
        .map_err(|e| format!("Failed closing window: {e}"))
}

#[tauri::command]
async fn window_start_dragging(window: tauri::Window, webview: Webview) -> Result<(), String> {
    ensure_shell_webview(&webview)?;
    window
        .start_dragging()
        .map_err(|e| format!("Failed starting window drag: {e}"))
}

#[tauri::command]
async fn window_is_maximized(window: tauri::Window, webview: Webview) -> Result<bool, String> {
    ensure_shell_webview(&webview)?;
    window
        .is_maximized()
        .map_err(|e| format!("Failed reading window maximize state: {e}"))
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

    let req_mode = request.mode.clone();
    let req_option_labels = request.option_labels.clone();
    let req_prompt_text = request.prompt_text.clone();
    let req_free_text = request.free_text.clone();

    let outcome = deliver_prompt_with_core(
        &app,
        &state.core,
        &state.persister,
        &state.http,
        &label,
        request,
        false,
        None,
        "Envio interativo para o Gemini",
        true,
    )
    .await?;

    match outcome {
        DeliveryOutcome::Queued {
            delivery_id,
            reason,
        } => Ok(json!({
            "ok": false,
            "queued": true,
            "label": label,
            "deliveryId": delivery_id,
            "errorReason": reason,
        })),
        DeliveryOutcome::Failed(res) => Ok(json!({
            "ok": false,
            "queued": false,
            "label": label,
            "deliveryId": res.delivery_id,
            "verified": res.verified,
            "errorReason": res.error_reason.unwrap_or_else(|| "delivery_failed".into()),
        })),
        DeliveryOutcome::Delivered(res) => {
            let now_secs = now_unix_secs();
            let (
                notice,
                notices_snap,
                tabs_snap,
                cycles_snap,
                active_snap,
                split_en,
                sec_snap,
                split_r,
            ) = {
                let mut guard = state.core.write().await;
                guard.auto_continue_streaks.remove(&label);
                if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == label) {
                    if req_mode == "card_option" {
                        tab.active_decision_card = None;
                        if tab.status == TabStatus::WaitingDecision {
                            tab.status = TabStatus::Idle;
                        }
                    }
                    if tab.pending_question.is_some() || tab.status == TabStatus::WaitingQuestion {
                        tab.pending_question = None;
                        if tab.status == TabStatus::WaitingQuestion {
                            tab.status = TabStatus::Idle;
                        }
                    }
                    tab.last_active_unix_secs = now_secs;
                    tab.updated_at = now_iso_utc();
                }
                guard.last_question_notice_keys.remove(&label);
                let mut resolved_any = false;
                for n in &mut guard.notices {
                    if n.tab_label.as_deref() == Some(label.as_str())
                        && (n.decision_card.is_some() || n.category == "decision")
                        && !n.resolved
                    {
                        n.resolved = true;
                        resolved_any = true;
                    }
                }
                let detail = if !req_option_labels.is_empty() {
                    format!("Opção enviada: {}", req_option_labels.join(", "))
                } else if !req_prompt_text.is_empty() {
                    req_prompt_text.chars().take(120).collect()
                } else {
                    req_free_text.chars().take(120).collect()
                };
                let mut n =
                    NoticeItem::simple("gemini", "info", format!("Enviado para {label}"), detail);
                n.tab_label = Some(label.clone());
                let saved = guard.push_notice(n);
                let notices_snap = if resolved_any {
                    Some(guard.notices.clone())
                } else {
                    None
                };
                guard.refresh_cycle_links();
                (
                    saved,
                    notices_snap,
                    guard.tabs.clone(),
                    guard.cycles.clone(),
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
            emit_tabs_and_cycles_event(
                &app,
                &tabs_snap,
                &cycles_snap,
                &active_snap,
                split_en,
                &sec_snap,
                split_r,
            );
            spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
            Ok(json!({
                "ok": true,
                "label": label,
                "deliveryId": res.delivery_id,
                "verified": res.verified,
                "verificationSignal": res.verification_signal,
                "insertionTier": res.insertion_tier,
                "mentionChipResolved": res.mention_chip_resolved,
                "latencyMs": res.latency_ms,
            }))
        }
    }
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

    // Fast-path 1: Correlated delivery callback resolves oneshot waiter immediately
    if event == "delivery_result" {
        if let Ok(res) = serde_json::from_value::<DeliveryResult>(payload) {
            if !res.delivery_id.is_empty() {
                state.core.write().await.delivery.resolve_waiter(res);
            }
        }
        return Ok(());
    }

    // Fast-path 1b: Local file:// link clicked inside Gemini WebView (Chromium blocks file:// from https://)
    if event == "open_local_path" {
        if let Some(raw_path) = payload
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if is_dom_open_local_path_allowed(raw_path) {
                let allowed = state
                    .core
                    .write()
                    .await
                    .allow_dom_open_local_path(&effective_label, now_unix_ms());
                if allowed {
                    let owned_path = raw_path.to_string();
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = open_local_or_external_target(&owned_path, None);
                    })
                    .await;
                }
            }
        }
        return Ok(());
    }

    // Fast-path 2: Exported recent turns callback for Fresh Chat Handoff
    if event == "export_turns_result" {
        if let Some(req_id) = payload
            .get("requestId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let turns = payload
                .get("turns")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if let Some(tx) = state.core.write().await.export_turn_waiters.remove(req_id) {
                let _ = tx.send(turns);
            }
        }
        return Ok(());
    }

    // Fast-path 3: High-frequency streaming telemetry tick (no disk persistence)
    if event == "telemetry_tick" {
        let parsed_tel = payload
            .get("liveTelemetry")
            .or_else(|| if payload.get("activity").is_some() { Some(&payload) } else { None })
            .and_then(|v| serde_json::from_value::<GeminiLiveTelemetry>(v.clone()).ok());
        if let Some(tel) = parsed_tel {
            let now_secs = now_unix_secs();
            let maybe_snap = {
                let mut guard = state.core.write().await;
                if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
                    let is_active_stream = matches!(
                        tel.activity.as_str(),
                        "thinking" | "calling_tool" | "generating"
                    );
                    if is_active_stream {
                        tab.status = TabStatus::Streaming;
                        tab.last_active_unix_secs = now_secs;
                    } else if tel.activity == "error" {
                        tab.status = TabStatus::Error;
                    }
                    tab.live_telemetry = Some(tel);
                    tab.updated_at = now_iso_utc();
                    Some((
                        guard.tabs.clone(),
                        guard.active_tab_label.clone(),
                        guard.split_enabled,
                        guard.secondary_tab_label.clone(),
                        guard.split_ratio,
                    ))
                } else {
                    None
                }
            };
            if let Some((tabs_snap, active_snap, split_en, sec_snap, split_r)) = maybe_snap {
                emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
            }
        }
        return Ok(());
    }

    let mut emitted_notice: Option<(NoticeItem, bool)> = None;
    let mut attention_request: Option<bool> = None; // Some(is_critical)
    let window_focused = is_main_window_actively_focused(&app);
    let mut nudge_action = None;
    let mut resolved_notices_changed = false;
    let mut should_flush_delivery = false;
    let mut auto_continue_plan: Option<(bool, Option<String>, Option<String>)> = None; // (click_native_btn, handoff_chat_id, prompt_text)
    let mut mcp_self_heal_cycle: Option<(String, Option<String>)> = None; // (prompt, maybe_local_tunnel_repair)
    let mut auto_retry_delay_secs: Option<u64> = None;
    let now_secs = now_unix_secs();

    let (
        tabs_snap,
        cycles_snap,
        bridge_snap,
        repos_snap,
        active_snap,
        split_en,
        sec_snap,
        split_r,
        muted,
        synced_notices,
        should_emit_tabs,
        should_emit_bridge,
        should_persist_meta,
        should_persist_links,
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
        let mut clear_question_notices = false;
        let mut clear_permission_notices = false;
        let before_tab = guard
            .tabs
            .iter()
            .find(|t| t.label == effective_label)
            .cloned();
        let before_cycles = guard.cycles.clone();

        let snap_obj = payload.get("snapshot");
        let pending_q_val = payload
            .get("pendingQuestion")
            .or_else(|| snap_obj.and_then(|s| s.get("pendingQuestion")));
        let has_explicit_q_field = pending_q_val.is_some();
        let parsed_question = parse_pending_question(pending_q_val);
        let pending_perm_val = payload
            .get("pendingPermission")
            .or_else(|| snap_obj.and_then(|s| s.get("pendingPermission")));
        let has_explicit_perm_field = pending_perm_val.is_some();
        let parsed_permission = parse_pending_permission(pending_perm_val);
        let latest_turn_role = payload
            .get("latestTurnRole")
            .or_else(|| snap_obj.and_then(|s| s.get("latestTurnRole")))
            .and_then(Value::as_str)
            .unwrap_or("");

        let mut tab_title_for_notice = effective_label.clone();
        let mut tab_repo_for_notice: Option<String> = None;
        let mut tab_new_question_for_notice: Option<PendingQuestionPayload> = None;
        let mut tab_new_permission_for_notice: Option<PendingPermissionPayload> = None;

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
                .or_else(|| snap_obj.and_then(|s| s.get("conversationTitle")))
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
                if tab.user_typing_active && !typing {
                    should_flush_delivery = true;
                }
                tab.user_typing_active = typing;
            }
            if let Some(tel_val) = payload
                .get("liveTelemetry")
                .or_else(|| snap_obj.and_then(|s| s.get("liveTelemetry")))
            {
                if let Ok(tel) = serde_json::from_value::<GeminiLiveTelemetry>(tel_val.clone()) {
                    tab.live_telemetry = Some(tel);
                }
            }
            if let Some(sh_val) = payload
                .get("selectorHealth")
                .or_else(|| snap_obj.and_then(|s| s.get("selectorHealth")))
            {
                if let Ok(sh) =
                    serde_json::from_value::<webview_manager::GeminiSelectorHealth>(sh_val.clone())
                {
                    let lt = tab.live_telemetry.get_or_insert_with(Default::default);
                    lt.selector_health = Some(sh);
                }
            }
            if event == "stream_hung_detected" {
                let lt = tab.live_telemetry.get_or_insert_with(Default::default);
                lt.stream_hung = true;
                if let Some(ms) = payload.get("silentStreamMs").and_then(Value::as_u64) {
                    lt.silent_stream_ms = ms;
                }
            }
            if let Some(arr) = payload
                .get("mentionedCycleIds")
                .or_else(|| snap_obj.and_then(|s| s.get("mentionedCycleIds")))
                .and_then(Value::as_array)
            {
                tab.mentioned_cycle_ids = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
            }
            if let Some(arr) = payload
                .get("mentionedConversationIds")
                .or_else(|| snap_obj.and_then(|s| s.get("mentionedConversationIds")))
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
                .or_else(|| snap_obj.and_then(|s| s.get("awaitingUserDecisionCard")))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let parsed_card = payload
                .get("decisionCard")
                .or_else(|| snap_obj.and_then(|s| s.get("decisionCard")))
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
                .or_else(|| snap_obj.and_then(|s| s.get("isStreaming")))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if is_streaming {
                if tab.pending_permission.is_none() {
                    tab.status = TabStatus::Streaming;
                }
                if tab.pending_question.is_some() {
                    tab.pending_question = None;
                    clear_question_notices = true;
                }
            } else if !awaiting_card && tab.status == TabStatus::Streaming {
                tab.status = TabStatus::Idle;
            }

            // Reconcile permission prompts EVEN during streaming (MCP tool prompts pause mid-stream!)
            if let Some(ref perm) = parsed_permission {
                tab.pending_permission = Some(perm.clone());
                tab.status = TabStatus::WaitingPermission;
                tab_new_permission_for_notice = Some(perm.clone());
            } else if has_explicit_perm_field || event == "permission_state_changed" {
                if tab.pending_permission.is_some() {
                    tab.pending_permission = None;
                    clear_permission_notices = true;
                }
                if tab.status == TabStatus::WaitingPermission {
                    tab.status = if awaiting_card || tab.active_decision_card.is_some() {
                        TabStatus::WaitingDecision
                    } else if tab.pending_question.is_some() {
                        TabStatus::WaitingQuestion
                    } else if is_streaming {
                        TabStatus::Streaming
                    } else {
                        TabStatus::Idle
                    };
                }
            }

            // Reconcile natural-language pending question state
            if !is_streaming {
                if latest_turn_role == "user" {
                    if tab.pending_question.is_some() {
                        tab.pending_question = None;
                        clear_question_notices = true;
                    }
                    if tab.status == TabStatus::WaitingQuestion {
                        tab.status = TabStatus::Idle;
                    }
                } else if let Some(ref q) = parsed_question {
                    tab.pending_question = Some(q.clone());
                    if tab.pending_permission.is_none()
                        && !awaiting_card
                        && tab.active_decision_card.is_none()
                    {
                        tab.status = TabStatus::WaitingQuestion;
                    }
                    if tab.pending_permission.is_none() && !awaiting_card {
                        tab_new_question_for_notice = Some(q.clone());
                    }
                } else if has_explicit_q_field
                    || event == "question_state_changed"
                    || event == "turn_settled"
                {
                    if tab.pending_question.is_some() {
                        tab.pending_question = None;
                        clear_question_notices = true;
                    }
                    if tab.status == TabStatus::WaitingQuestion {
                        tab.status = TabStatus::Idle;
                    }
                }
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
                || matches!(
                    tab.status,
                    TabStatus::Streaming
                        | TabStatus::WaitingDecision
                        | TabStatus::WaitingQuestion
                        | TabStatus::WaitingPermission
                )
                || tab.active_decision_card.is_some()
                || tab.pending_question.is_some()
                || tab.pending_permission.is_some()
                || meta_changed;
            if has_live_activity {
                tab.last_active_unix_secs = now_secs;
            }

            tab.updated_at = now_iso_utc();
            tab_title_for_notice = tab.title.clone();
            tab_repo_for_notice = tab.bound_repo.clone();

            match event.as_str() {
                "decision_card_changed" if awaiting_card => {
                    let detail = parsed_card
                        .as_ref()
                        .map(|c| c.question_text.clone())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "Decisão aguardando sua escolha no Gemini.".into());
                    let d_key = format!("card|{detail}");
                    let already_sent = guard
                        .last_decision_notice_keys
                        .get(&effective_label)
                        .map(|prev| prev == &d_key)
                        .unwrap_or(false);
                    if !already_sent && tab_new_permission_for_notice.is_none() {
                        guard
                            .last_decision_notice_keys
                            .insert(effective_label.clone(), d_key);
                        let mut notice = NoticeItem::simple(
                            "decision",
                            "warn",
                            format!("Decisão pendente · {tab_title_for_notice}"),
                            detail,
                        );
                        notice.tab_label = Some(effective_label.clone());
                        notice.repo_name = tab_repo_for_notice.clone();
                        notice.decision_card = parsed_card;
                        notice.alert_kind = Some("decision".into());
                        let needs_attention = !muted && (!window_focused || !is_visible);
                        if needs_attention {
                            attention_request = Some(false);
                        }
                        emitted_notice = Some((guard.push_notice(notice), needs_attention));
                    }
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
                                if t.pending_permission.is_none() {
                                    t.status = if awaiting_card || t.active_decision_card.is_some() {
                                        TabStatus::WaitingDecision
                                    } else {
                                        TabStatus::WaitingQuestion
                                    };
                                }
                            }
                            let excerpt = parsed_question
                                .as_ref()
                                .map(|q| q.question_text.clone())
                                .filter(|s| !s.is_empty())
                                .or_else(|| {
                                    parsed_card
                                        .as_ref()
                                        .map(|c| c.question_text.clone())
                                        .filter(|s| !s.is_empty())
                                })
                                .unwrap_or_else(|| {
                                    let raw = payload
                                        .get("text")
                                        .and_then(Value::as_str)
                                        .unwrap_or("O agente pediu sua decisão.");
                                    extract_tail_excerpt(raw, 220)
                                });
                            if tab_new_permission_for_notice.is_none() {
                                let d_key = if let Some(ref q) = parsed_question {
                                    let q_key = format!("{}|{}", q.turn_hash, q.question_text);
                                    guard
                                        .last_question_notice_keys
                                        .insert(effective_label.clone(), q_key.clone());
                                    format!("turn_dec|{q_key}")
                                } else {
                                    format!("turn_dec|{excerpt}")
                                };
                                let already_sent = guard
                                    .last_decision_notice_keys
                                    .get(&effective_label)
                                    .map(|prev| prev == &d_key)
                                    .unwrap_or(false);
                                if !already_sent {
                                    guard
                                        .last_decision_notice_keys
                                        .insert(effective_label.clone(), d_key);
                                    let mut notice = NoticeItem::simple(
                                        "decision",
                                        "warn",
                                        format!("Decisão solicitada · {tab_title_for_notice}"),
                                        excerpt,
                                    );
                                    notice.tab_label = Some(effective_label.clone());
                                    notice.repo_name = tab_repo_for_notice.clone();
                                    notice.decision_card = parsed_card;
                                    notice.alert_kind = Some(if notice.decision_card.is_some() {
                                        "decision".into()
                                    } else {
                                        "question".into()
                                    });
                                    let needs_attention =
                                        !muted && (!window_focused || !is_visible);
                                    if needs_attention {
                                        attention_request = attention_request.or(Some(false));
                                    }
                                    emitted_notice =
                                        Some((guard.push_notice(notice), needs_attention));
                                }
                            }
                            tab_new_question_for_notice = None;
                        }
                        "ALL_COMPLETE" => {
                            if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
                                t.status = TabStatus::Complete;
                                t.pending_question = None;
                            }
                            let mut notice = NoticeItem::simple(
                                "gemini",
                                "success",
                                format!("Plano concluído · {tab_title_for_notice}"),
                                "Todas as fases foram concluídas. Você pode hibernar esta aba para liberar RAM.",
                            );
                            notice.tab_label = Some(effective_label.clone());
                            notice.repo_name = tab_repo_for_notice.clone();
                            emitted_notice = Some((guard.push_notice(notice), true));
                        }
                        _ => {
                            if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
                                if t.pending_question.is_some() {
                                    t.status = TabStatus::WaitingQuestion;
                                } else if !awaiting_card && t.active_decision_card.is_none() {
                                    t.status = TabStatus::Idle;
                                }
                            }
                        }
                    }
                    let effective_kind = if parsed_question.is_some() && kind == "NORMAL" {
                        "WAITING_USER_QUESTION"
                    } else {
                        kind
                    };
                    nudge_action = guard.watchdog.on_tab_turn_settled(
                        &effective_label,
                        effective_kind,
                        &mcp_clone,
                    );
                }
                "disconnect_detected" => {
                    if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
                        t.status = TabStatus::Error;
                    }
                    let banner_val = payload
                        .get("errorBanner")
                        .or_else(|| payload.get("disconnectSignal"));
                    let category = banner_val
                        .and_then(|d| d.get("category"))
                        .and_then(Value::as_str)
                        .unwrap_or("network_drop");
                    let retryable = banner_val
                        .and_then(|d| d.get("retryable"))
                        .and_then(Value::as_bool)
                        .unwrap_or(matches!(category, "network_drop" | "generation_error"));
                    let reason = banner_val
                        .and_then(|d| d.get("matchedPhrase").or_else(|| d.get("reason")))
                        .and_then(Value::as_str)
                        .unwrap_or("Desconexão detectada no Gemini");
                    let mut notice = NoticeItem::simple(
                        "gemini",
                        "error",
                        format!("Conexão interrompida · {tab_title_for_notice}"),
                        reason,
                    );
                    notice.tab_label = Some(effective_label.clone());
                    notice.repo_name = tab_repo_for_notice.clone();
                    emitted_notice = Some((guard.push_notice(notice), true));

                    // Bounded auto-retry (up to 2x: 5s -> 15s) on retryable network/generation error for active bound cycle
                    if retryable && matches!(category, "network_drop" | "generation_error") {
                        let has_active_cycle = guard.cycles.iter().any(|c| {
                            is_active_cycle_status(c)
                                && c.linked_tab_label.as_deref() == Some(effective_label.as_str())
                        });
                        if has_active_cycle {
                            let entry = guard
                                .auto_retry_streaks
                                .entry(effective_label.clone())
                                .or_insert((0, 0));
                            if now_secs.saturating_sub(entry.1) > 300 {
                                entry.0 = 0;
                            }
                            if entry.0 < MAX_AUTO_RETRY_ERRORS {
                                entry.0 += 1;
                                entry.1 = now_secs;
                                auto_retry_delay_secs = Some(if entry.0 == 1 { 5 } else { 15 });
                            }
                        }
                    }
                }
                "selector_health_changed" => {
                    let overall = payload
                        .get("overall")
                        .or_else(|| {
                            payload
                                .get("selectorHealth")
                                .and_then(|s| s.get("overall"))
                        })
                        .and_then(Value::as_str)
                        .unwrap_or("healthy")
                        .to_string();
                    let prev = guard
                        .last_selector_health_overall
                        .insert(effective_label.clone(), overall.clone());
                    if prev.as_deref() != Some(overall.as_str())
                        && matches!(overall.as_str(), "degraded_heuristic" | "broken")
                    {
                        let sev = if overall == "broken" { "error" } else { "warn" };
                        let mut n = NoticeItem::simple(
                            "system",
                            sev,
                            format!("Seletores DOM degradados · {tab_title_for_notice}"),
                            format!(
                                "Saúde dos seletores Gemini: {overall}. Fallback estrutural ativo."
                            ),
                        );
                        n.tab_label = Some(effective_label.clone());
                        emitted_notice = Some((guard.push_notice(n), overall == "broken"));
                    }
                }
                "stream_hung_detected" => {
                    let silent_secs = payload
                        .get("silentStreamMs")
                        .and_then(Value::as_u64)
                        .unwrap_or(45_000)
                        / 1000;
                    let mut n = NoticeItem::simple(
                        "gemini",
                        "warn",
                        format!("Stream travado · {tab_title_for_notice}"),
                        format!(
                            "Sem progresso há {silent_secs}s. Use Parar e Regenerar para recuperar."
                        ),
                    );
                    n.tab_label = Some(effective_label.clone());
                    n.repo_name = tab_repo_for_notice.clone();
                    emitted_notice = Some((guard.push_notice(n), true));
                }
                _ => {}
            }
        }

        // Automatic repo binding (never overwrites manual bindings)
        let repo_hints: Vec<String> = payload
            .get("mentionedRepoHints")
            .or_else(|| snap_obj.and_then(|s| s.get("mentionedRepoHints")))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let cycles_for_infer = guard.cycles.clone();
        let repos_for_infer = guard.repos.clone();
        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
            if let Some(inferred) =
                infer_tab_repo_binding(tab, &cycles_for_infer, &repos_for_infer, &repo_hints)
            {
                if tab.bound_repo.as_deref() != Some(inferred.as_str()) {
                    tab.bound_repo = Some(inferred);
                    tab.repo_binding_source = Some("auto".into());
                }
            }
        }

        // Reset auto-continue streak on user turn
        if latest_turn_role == "user" {
            guard.auto_continue_streaks.remove(&effective_label);
        }

        // Turn-settled post-checks: queue flush, MCP tool-failure self-heal, truncation & PHASE_HANDOFF auto-continue
        if event == "turn_settled" {
            should_flush_delivery = true;
            let settled_text = payload.get("text").and_then(Value::as_str).unwrap_or("");
            let cls_kind = payload
                .get("classification")
                .and_then(|c| c.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("NORMAL");
            let tab_snapshot = guard
                .tabs
                .iter()
                .find(|t| t.label == effective_label)
                .cloned();
            if let Some(tab_snap) = tab_snapshot {
                let err_is_mcp = tab_snap
                    .live_telemetry
                    .as_ref()
                    .and_then(|lt| lt.error_banner.as_ref())
                    .map(|eb| eb.detected && eb.category == "mcp_disconnected")
                    .unwrap_or(false);
                if (err_is_mcp || detect_mcp_tool_failure_in_prose(settled_text))
                    && !guard.mcp_self_heal_attempted.contains(&effective_label)
                {
                    guard
                        .mcp_self_heal_attempted
                        .insert(effective_label.clone());
                    let maybe_cycle = guard
                        .cycles
                        .iter()
                        .find(|c| c.linked_tab_label.as_deref() == Some(effective_label.as_str()));
                    let heal_prompt = if let Some(cyc) = maybe_cycle {
                        format!(
                            "The MCP connector appeared disconnected. Please reconnect and call poll_cycle(cycle_id=\"{}\", wait_seconds=0) via @Agy Gemini Orchestrator now.",
                            cyc.id
                        )
                    } else {
                        "The MCP connector appeared disconnected. Please reconnect via @Agy Gemini Orchestrator and call list_cycles to resume.".into()
                    };
                    let repair_url = if guard.host_config.is_local()
                        && guard.bridge_status.tunnel_healthy == Some(false)
                    {
                        Some(guard.host_config.base_url.clone())
                    } else {
                        None
                    };
                    mcp_self_heal_cycle = Some((heal_prompt, repair_url));
                } else {
                    let cur_streak = guard
                        .auto_continue_streaks
                        .get(&effective_label)
                        .copied()
                        .unwrap_or(0);
                    if should_auto_continue_tab(
                        &tab_snap,
                        &guard.cycles,
                        cls_kind,
                        cur_streak,
                        MAX_AUTO_CONTINUE_STREAK,
                    ) {
                        let trunc = tab_snap
                            .live_telemetry
                            .as_ref()
                            .and_then(|lt| lt.truncation_signal.as_ref());
                        if let Some(tr) = trunc.filter(|tr| tr.continue_button_found || tr.truncated)
                        {
                            guard
                                .auto_continue_streaks
                                .insert(effective_label.clone(), cur_streak + 1);
                            auto_continue_plan = Some((
                                tr.continue_button_found,
                                tab_snap.chat_id.clone(),
                                Some("Continue exatamente de onde parou, sem repetir o texto já escrito.".into()),
                            ));
                        } else if cls_kind == "PHASE_HANDOFF" {
                            guard
                                .auto_continue_streaks
                                .insert(effective_label.clone(), cur_streak + 1);
                            let next_phase = payload
                                .get("classification")
                                .and_then(|c| c.get("nextPhase"))
                                .and_then(Value::as_str);
                            let prompt = match next_phase {
                                Some(np) if !np.trim().is_empty() => format!(
                                    "Pode avançar para a próxima etapa ({np}) e continuar aplicando o plano via @Agy Gemini Orchestrator."
                                ),
                                _ => "Pode avançar para a próxima etapa e continuar aplicando o plano via @Agy Gemini Orchestrator.".into(),
                            };
                            auto_continue_plan =
                                Some((false, tab_snap.chat_id.clone(), Some(prompt)));
                        }
                    }
                }
            }
        }

        guard.refresh_cycle_links();

        if clear_permission_notices {
            guard.last_permission_notice_keys.remove(&effective_label);
            for n in &mut guard.notices {
                if n.tab_label.as_deref() == Some(effective_label.as_str())
                    && n.alert_kind.as_deref() == Some("permission_request")
                    && !n.resolved
                {
                    n.resolved = true;
                    resolved_notices_changed = true;
                }
            }
        }

        if let Some(perm) = tab_new_permission_for_notice {
            let p_key = format!("perm|{}|{}", perm.permission_hash, perm.prompt_text);
            let already_sent = guard
                .last_permission_notice_keys
                .get(&effective_label)
                .map(|prev| prev == &p_key)
                .unwrap_or(false);
            if !already_sent {
                guard
                    .last_permission_notice_keys
                    .insert(effective_label.clone(), p_key);
                let linked_cycle_id = guard
                    .cycles
                    .iter()
                    .find(|c| c.linked_tab_label.as_deref() == Some(effective_label.as_str()))
                    .map(|c| c.id.clone());
                let detail = if perm.action_buttons.is_empty() {
                    perm.prompt_text.clone()
                } else {
                    format!("{} [{}]", perm.prompt_text, perm.action_buttons.join(" / "))
                };
                let mut notice = NoticeItem::simple(
                    "decision",
                    "warn",
                    format!("Permissão necessária · {tab_title_for_notice}"),
                    detail,
                );
                notice.tab_label = Some(effective_label.clone());
                notice.cycle_id = linked_cycle_id;
                notice.repo_name = tab_repo_for_notice.clone();
                notice.alert_kind = Some("permission_request".into());
                notice.action_buttons = perm.action_buttons;
                let needs_attention = !muted && (!window_focused || !is_visible);
                if needs_attention {
                    attention_request = Some(true);
                }
                emitted_notice = Some((guard.push_notice(notice), needs_attention));
            }
        }

        if clear_question_notices {
            guard.last_question_notice_keys.remove(&effective_label);
            for n in &mut guard.notices {
                if n.tab_label.as_deref() == Some(effective_label.as_str())
                    && n.category == "decision"
                    && n.decision_card.is_none()
                    && n.alert_kind.as_deref() != Some("permission_request")
                    && !n.resolved
                {
                    n.resolved = true;
                    resolved_notices_changed = true;
                }
            }
        }

        if let Some(q) = tab_new_question_for_notice {
            if emitted_notice.is_none() {
                let q_key = format!("{}|{}", q.turn_hash, q.question_text);
                let already_sent = guard
                    .last_question_notice_keys
                    .get(&effective_label)
                    .map(|prev| prev == &q_key)
                    .unwrap_or(false);
                if !already_sent {
                    guard
                        .last_question_notice_keys
                        .insert(effective_label.clone(), q_key);
                    let linked_cycle_id = guard
                        .cycles
                        .iter()
                        .find(|c| c.linked_tab_label.as_deref() == Some(effective_label.as_str()))
                        .map(|c| c.id.clone());
                    let mut notice = NoticeItem::simple(
                        "decision",
                        "warn",
                        format!("Pergunta no Gemini · {tab_title_for_notice}"),
                        q.question_text,
                    );
                    notice.tab_label = Some(effective_label.clone());
                    notice.cycle_id = linked_cycle_id;
                    notice.repo_name = tab_repo_for_notice;
                    notice.alert_kind = Some("question".into());
                    let needs_attention = !muted && (!window_focused || !is_visible);
                    if needs_attention {
                        attention_request = attention_request.or(Some(false));
                    }
                    emitted_notice = Some((guard.push_notice(notice), needs_attention));
                }
            }
        }

        if clear_decision_notices {
            guard.last_decision_notice_keys.remove(&effective_label);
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
        let (tabs_changed, should_persist_meta, should_persist_links) = match (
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
                let links_diff = before.mentioned_cycle_ids != after.mentioned_cycle_ids
                    || before.mentioned_conversation_ids != after.mentioned_conversation_ids;
                (&normalized != before, meta_diff, links_diff)
            }
            (None, None) => (false, false, false),
            _ => (true, false, false),
        };
        let cycles_changed = before_cycles != guard.cycles;
        let should_emit_tabs = event != "heartbeat" || tabs_changed || cycles_changed;
        (
            guard.tabs.clone(),
            guard.cycles.clone(),
            guard.bridge_status.clone(),
            guard.repos.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            muted,
            synced_notices,
            should_emit_tabs,
            cycles_changed,
            should_persist_meta,
            should_persist_links,
        )
    };

    if should_emit_tabs {
        emit_tabs_and_cycles_event(
            &app,
            &tabs_snap,
            &cycles_snap,
            &active_snap,
            split_en,
            &sec_snap,
            split_r,
        );
        spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
    }
    if should_emit_bridge {
        let _ = app.emit(
            "agy:bridge-updated",
            json!({
                "bridgeStatus": bridge_snap,
                "cycles": cycles_snap,
                "repos": repos_snap,
            }),
        );
    }
    if should_persist_meta {
        state.request_persist(true);
    } else if should_persist_links {
        state.request_persist(false);
    }
    if let Some(notices) = synced_notices {
        let _ = app.emit("agy:state-sync", json!({ "notices": notices }));
    }
    if let Some(is_critical) = attention_request {
        request_main_window_attention(&app, is_critical);
    }
    if let Some((notice, should_toast)) = emitted_notice {
        emit_notice_and_maybe_toast(&app, &notice, muted, should_toast);
    }

    if let Some(nudge) = nudge_action {
        let app_c = app.clone();
        let core_c = state.core.clone();
        let pers_c = state.persister.clone();
        let http_c = state.http.clone();
        tauri::async_runtime::spawn(async move {
            let req = DecisionActuationRequest {
                mode: "composer_prompt".into(),
                option_indices: vec![],
                option_labels: vec![],
                free_text: String::new(),
                prompt_text: nudge.prompt,
                ensure_mention: nudge.force_mention_chip,
                force: true,
                delivery_id: None,
                max_retries: Some(2),
                image_attachment: None,
            };
            let _ = deliver_prompt_with_core(
                &app_c,
                &core_c,
                &pers_c,
                &http_c,
                &nudge.tab_label,
                req,
                false,
                Some(format!("cold_mcp_nudge:{}", nudge.cycle_id)),
                "Escudo anti-50min",
                true,
            )
            .await;
            let notice = {
                let mut guard = core_c.write().await;
                let mut n = NoticeItem::simple(
                    "system",
                    "warn",
                    "Escudo anti-50min acionado",
                    format!(
                        "Conector MCP estava frio — reenvio verificado com @Agy para ciclo {}.",
                        nudge.cycle_id
                    ),
                );
                n.tab_label = Some(nudge.tab_label);
                n.cycle_id = Some(nudge.cycle_id);
                guard.push_notice(n)
            };
            let _ = app_c.emit("agy:notice", &notice);
        });
    }

    if let Some((heal_prompt, maybe_repair_base_url)) = mcp_self_heal_cycle {
        let app_c = app.clone();
        let core_c = state.core.clone();
        let services_c = state.services.clone();
        let pers_c = state.persister.clone();
        let http_c = state.http.clone();
        let lbl = effective_label.clone();
        tauri::async_runtime::spawn(async move {
            if let Some(base_url) = maybe_repair_base_url {
                let local_port = parse_host_port(&base_url, 4877)
                    .map(|(_, port, _)| port)
                    .unwrap_or(4877);
                let _ = services_c.repair_tailscale_funnel(local_port).await;
            }
            let req = DecisionActuationRequest {
                mode: "composer_prompt".into(),
                option_indices: vec![],
                option_labels: vec![],
                free_text: String::new(),
                prompt_text: heal_prompt,
                ensure_mention: true,
                force: true,
                delivery_id: None,
                max_retries: Some(2),
                image_attachment: None,
            };
            let _ = deliver_prompt_with_core(
                &app_c,
                &core_c,
                &pers_c,
                &http_c,
                &lbl,
                req,
                false,
                Some(format!("mcp_self_heal:{lbl}")),
                "Auto-cura de conector MCP",
                true,
            )
            .await;
        });
    }

    if let Some((click_native_btn, chat_id_opt, prompt_opt)) = auto_continue_plan {
        let app_c = app.clone();
        let core_c = state.core.clone();
        let pers_c = state.persister.clone();
        let http_c = state.http.clone();
        let lbl = effective_label.clone();
        tauri::async_runtime::spawn(async move {
            if click_native_btn {
                let res = run_correlated_helper_script(
                    &app_c,
                    &core_c,
                    &lbl,
                    build_click_continue_generating_script,
                    6_000,
                )
                .await;
                if res.map(|r| r.ok).unwrap_or(false) {
                    return;
                }
            }
            let Some(prompt_text) = prompt_opt else {
                return;
            };
            tokio::time::sleep(Duration::from_secs(3)).await;
            let lease_key = format!("auto_continue:{lbl}:{}", chat_id_opt.as_deref().unwrap_or(""));
            if !try_acquire_dispatch_lease(
                &core_c,
                &http_c,
                &lease_key,
                chat_id_opt.as_deref(),
                None,
                "auto_continue",
            )
            .await
            {
                return;
            }
            let ensure_mention = prompt_text.contains("@Agy");
            let req = DecisionActuationRequest {
                mode: "composer_prompt".into(),
                option_indices: vec![],
                option_labels: vec![],
                free_text: String::new(),
                prompt_text,
                ensure_mention,
                force: true,
                delivery_id: None,
                max_retries: Some(2),
                image_attachment: None,
            };
            let _ = deliver_prompt_with_core(
                &app_c,
                &core_c,
                &pers_c,
                &http_c,
                &lbl,
                req,
                false,
                Some(lease_key),
                "Auto-continuar resposta/fase",
                true,
            )
            .await;
        });
    }

    if let Some(delay_secs) = auto_retry_delay_secs {
        let app_c = app.clone();
        let core_c = state.core.clone();
        let lbl = effective_label.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(delay_secs)).await;
            let _ = run_correlated_helper_script(
                &app_c,
                &core_c,
                &lbl,
                build_retry_last_turn_script,
                8_000,
            )
            .await;
        });
    }

    if should_flush_delivery {
        spawn_flush_tab_delivery_queue(
            app.clone(),
            state.core.clone(),
            state.persister.clone(),
            state.http.clone(),
            effective_label,
        );
    }

    Ok(())
}

/// Receives live DOM events emitted by `desktop/shared/colab_dom_bridge.js` inside `colab-*` child WebViews.
#[tauri::command]
async fn colab_dom_event(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
    event: String,
    payload: Value,
) -> Result<(), String> {
    let caller_label = webview.label().to_string();
    if !caller_label.starts_with("colab-") {
        return Err("Forbidden: colab_dom_event only accepted from colab-* webviews.".into());
    }
    let effective_label = if label == caller_label {
        label
    } else {
        caller_label
    };

    // Fast-path: Local file:// link clicked inside Colab WebView
    if event == "open_local_path" {
        if let Some(raw_path) = payload
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if is_dom_open_local_path_allowed(raw_path) {
                let allowed = state
                    .core
                    .write()
                    .await
                    .allow_dom_open_local_path(&effective_label, now_unix_ms());
                if allowed {
                    let owned_path = raw_path.to_string();
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = open_local_or_external_target(&owned_path, None);
                    })
                    .await;
                }
            }
        }
        return Ok(());
    }

    let now_secs = now_unix_secs();
    let mut emitted_notice: Option<(NoticeItem, bool)> = None;

    let (
        tabs_snap,
        active_snap,
        split_en,
        sec_snap,
        split_r,
        muted,
        should_emit_tabs,
        should_persist_meta,
    ) = {
        let mut guard = state.core.write().await;
        let muted = guard.muted;
        let before_tab = guard
            .tabs
            .iter()
            .find(|t| t.label == effective_label)
            .cloned();

        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
            let prev_url = tab.url.clone();
            let prev_chat_id = tab.chat_id.clone();
            if let Some(raw_url) = payload.get("url").and_then(Value::as_str) {
                if let Ok(parsed) = validate_colab_url(raw_url) {
                    tab.url = parsed.to_string();
                }
            }
            if let Some(fid) = payload
                .get("fileId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                tab.chat_id = Some(fid.to_string());
            }
            let navigated = tab.url != prev_url || tab.chat_id != prev_chat_id;
            if let Some(nb_title) = payload
                .get("notebookTitle")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let trimmed_80: String = nb_title.chars().take(80).collect();
                tab.detected_title = Some(trimmed_80.clone());
                if !tab.custom_title {
                    tab.title = trimmed_80;
                }
            }

            let is_executing = payload
                .get("isExecuting")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let has_cell_error = payload
                .get("hasCellError")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let disconnect_text = payload
                .get("disconnectModalText")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");

            if !disconnect_text.is_empty() || event == "disconnect_alert" {
                tab.status = TabStatus::Error;
            } else if is_executing {
                tab.status = TabStatus::Streaming;
            } else if has_cell_error {
                tab.status = TabStatus::Error;
            } else if event == "execution_settled" {
                tab.status = TabStatus::Complete;
            } else if event == "bridge_ready" || navigated || tab.status != TabStatus::Complete {
                tab.status = TabStatus::Idle;
            }

            tab.last_active_unix_secs = now_secs;
            tab.updated_at = now_iso_utc();
            let tab_title = tab.title.clone();

            match event.as_str() {
                "execution_settled" => {
                    let (sev, title, detail) = if has_cell_error {
                        (
                            "warn",
                            format!("Erro na célula Colab · {tab_title}"),
                            "Execução finalizou com saída de erro no notebook Colab.".to_string(),
                        )
                    } else {
                        (
                            "success",
                            format!("Colab concluído · {tab_title}"),
                            "Células finalizadas no Google Colab.".to_string(),
                        )
                    };
                    let mut n = NoticeItem::simple("system", sev, title, detail);
                    n.tab_label = Some(effective_label.clone());
                    emitted_notice = Some((guard.push_notice(n), true));
                }
                "disconnect_alert" => {
                    let detail = if disconnect_text.is_empty() {
                        "O runtime do Google Colab foi desconectado.".to_string()
                    } else {
                        disconnect_text.chars().take(220).collect()
                    };
                    let mut n = NoticeItem::simple(
                        "system",
                        "error",
                        format!("Runtime Colab desconectado · {tab_title}"),
                        detail,
                    );
                    n.tab_label = Some(effective_label.clone());
                    emitted_notice = Some((guard.push_notice(n), true));
                }
                _ => {}
            }
        }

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
    if let Some((notice, should_toast)) = emitted_notice {
        emit_notice_and_maybe_toast(&app, &notice, muted, should_toast);
    }
    Ok(())
}

async fn bridge_json_get(state: &AppState, path_and_query: &str, timeout_secs: u64) -> Result<Value, String> {
    let cfg = state.core.read().await.host_config.clone();
    let url = format!("{}{}", cfg.base_url, path_and_query);
    let resp = apply_bridge_headers(state.http.get(&url), &cfg)
        .timeout(Duration::from_secs(timeout_secs))
        .send()
        .await
        .map_err(|e| format!("Falha ao conectar ao Bridge ({path_and_query}): {e}"))?;
    let status = resp.status();
    let val = resp
        .json::<Value>()
        .await
        .map_err(|e| format!("Resposta inválida do Bridge ({path_and_query}): {e}"))?;
    if !status.is_success() {
        let msg = val
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Bridge request failed");
        return Err(format!("HTTP {}: {msg}", status.as_u16()));
    }
    Ok(val)
}

async fn bridge_json_post(
    state: &AppState,
    pathname: &str,
    body: Value,
    timeout_secs: u64,
) -> Result<Value, String> {
    let cfg = state.core.read().await.host_config.clone();
    let url = format!("{}{}", cfg.base_url, pathname);
    let resp = apply_bridge_headers(state.http.post(&url).json(&body), &cfg)
        .timeout(Duration::from_secs(timeout_secs))
        .send()
        .await
        .map_err(|e| format!("Falha ao enviar ao Bridge ({pathname}): {e}"))?;
    let status = resp.status();
    let val = resp
        .json::<Value>()
        .await
        .map_err(|e| format!("Resposta inválida do Bridge ({pathname}): {e}"))?;
    if !status.is_success() {
        let msg = val
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Bridge request failed");
        return Err(format!("HTTP {}: {msg}", status.as_u16()));
    }
    Ok(val)
}

#[tauri::command]
async fn get_drive_status(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let val = bridge_json_get(&state, "/bridge/drive/status", 15).await?;
    let parsed = parse_drive_status_snapshot(Some(&val));
    {
        let mut guard = state.core.write().await;
        guard.drive_status = parsed.clone();
        guard.bridge_status.drive_status = parsed.clone();
    }
    let _ = app.emit("agy:drive-updated", &parsed);
    Ok(val)
}

#[tauri::command]
async fn configure_drive(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    config: Value,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let val = bridge_json_post(&state, "/bridge/drive/config", config, 15).await?;
    if let Some(ds) = val.get("driveStatus") {
        let parsed = parse_drive_status_snapshot(Some(ds));
        {
            let mut guard = state.core.write().await;
            guard.drive_status = parsed.clone();
            guard.bridge_status.drive_status = parsed.clone();
        }
        let _ = app.emit("agy:drive-updated", &parsed);
    }
    Ok(val)
}

#[tauri::command]
async fn start_drive_oauth(
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let val = bridge_json_post(&state, "/bridge/drive/auth-start", json!({}), 15).await?;
    let auth_url = val
        .get("authUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| "Bridge did not return authUrl.".to_string())?;
    let validated = validate_google_oauth_url(auth_url)?;
    open_oauth_url_in_system_browser(&validated)?;
    Ok(json!({
        "ok": true,
        "authUrl": validated,
        "expiresInSec": val.get("expiresInSec").and_then(Value::as_u64).unwrap_or(300),
    }))
}

#[tauri::command]
async fn disconnect_drive(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let val = bridge_json_post(&state, "/bridge/drive/disconnect", json!({}), 15).await?;
    if let Some(ds) = val.get("driveStatus") {
        let parsed = parse_drive_status_snapshot(Some(ds));
        {
            let mut guard = state.core.write().await;
            guard.drive_status = parsed.clone();
            guard.bridge_status.drive_status = parsed.clone();
        }
        let _ = app.emit("agy:drive-updated", &parsed);
    }
    Ok(val)
}

#[tauri::command]
async fn list_drive_files(
    webview: Webview,
    state: State<'_, AppState>,
    drive_path: Option<String>,
    query: Option<String>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let mut url = url::Url::parse("http://127.0.0.1/bridge/drive/list")
        .map_err(|e| format!("URL build error: {e}"))?;
    {
        let mut pairs = url.query_pairs_mut();
        if let Some(p) = drive_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            pairs.append_pair("path", p);
        }
        if let Some(q) = query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            pairs.append_pair("query", q);
        }
    }
    let path_and_query = match url.query() {
        Some(q) if !q.is_empty() => format!("{}?{q}", url.path()),
        _ => url.path().to_string(),
    };
    bridge_json_get(&state, &path_and_query, 30).await
}

#[tauri::command]
async fn drive_upload_file(
    webview: Webview,
    state: State<'_, AppState>,
    repo: String,
    local_path: String,
    drive_path: Option<String>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let mut body = json!({
        "repo": repo,
        "localPath": local_path,
    });
    if let Some(dp) = drive_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        body["drivePath"] = json!(dp);
    }
    bridge_json_post(&state, "/bridge/drive/upload", body, 600).await
}

#[tauri::command]
async fn drive_download_file(
    webview: Webview,
    state: State<'_, AppState>,
    repo: String,
    local_path: String,
    file_id: Option<String>,
    drive_path: Option<String>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let mut body = json!({
        "repo": repo,
        "localPath": local_path,
    });
    if let Some(fid) = file_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        body["fileId"] = json!(fid);
    }
    if let Some(dp) = drive_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        body["drivePath"] = json!(dp);
    }
    bridge_json_post(&state, "/bridge/drive/download", body, 600).await
}

#[tauri::command]
async fn manage_colab_watch_job(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    action: String,
    job: Option<Value>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let norm_action = action.trim().to_ascii_lowercase();
    let val = if norm_action == "list" {
        bridge_json_get(&state, "/bridge/colab/jobs", 15).await?
    } else {
        let mut payload = match job {
            Some(Value::Object(map)) => Value::Object(map),
            _ => json!({}),
        };
        payload["action"] = json!(norm_action);
        bridge_json_post(&state, "/bridge/colab/jobs", payload, 30).await?
    };
    if let Some(jobs_val) = val.get("jobs") {
        if let Ok(jobs) = serde_json::from_value::<Vec<ColabWatchJobItem>>(jobs_val.clone()) {
            let snap = {
                let mut guard = state.core.write().await;
                guard.drive_status.watched_jobs = jobs.clone();
                guard.bridge_status.drive_status.watched_jobs = jobs;
                guard.drive_status.clone()
            };
            let _ = app.emit("agy:drive-updated", &snap);
        }
    }
    Ok(val)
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
    if next.is_local() {
        let _ = clear_carbon_user_stopped();
    }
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
async fn continue_cycle(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    cycle_id: String,
    focus_tab: Option<bool>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let trimmed_id = cycle_id.trim().to_string();
    if trimmed_id.is_empty() {
        return Err("cycle_id is required.".into());
    }
    let want_focus = focus_tab.unwrap_or(false);
    let cfg = state.core.read().await.host_config.clone();

    let url = format!("{}/bridge/cycle-control", cfg.base_url);
    let resp = apply_bridge_headers(
        state
            .http
            .post(&url)
            .json(&json!({ "cycleId": trimmed_id, "action": "continue" })),
        &cfg,
    )
    .timeout(Duration::from_secs(15))
    .send()
    .await
    .map_err(|e| format!("Falha ao enviar continue_cycle ao Bridge: {e}"))?;
    let status_code = resp.status();
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Resposta inválida de cycle-control: {e}"))?;

    if !status_code.is_success() || body.get("ok").and_then(Value::as_bool) == Some(false) {
        let msg = body
            .get("message")
            .or_else(|| body.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("Não foi possível continuar este ciclo.");
        return Ok(json!({
            "ok": false,
            "cycleId": trimmed_id,
            "reason": body.get("code").and_then(Value::as_str).unwrap_or("cycle_control_rejected"),
            "message": msg,
        }));
    }

    let result_obj = body.get("result").unwrap_or(&body);
    let already_running = result_obj
        .get("alreadyRunning")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let resumed_execution = result_obj
        .get("resumedExecution")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let needs_gemini_wake = result_obj
        .get("needsGeminiWake")
        .and_then(Value::as_bool)
        .unwrap_or(!already_running && !resumed_execution);
    let next_status = result_obj
        .get("status")
        .or_else(|| body.get("cycle").and_then(|c| c.get("status")))
        .and_then(Value::as_str)
        .map(str::to_string);

    let (mut cycle, matched_tab) = {
        let guard = state.core.read().await;
        let mut cyc = guard
            .cycles
            .iter()
            .find(|c| c.id == trimmed_id)
            .cloned()
            .unwrap_or_else(|| {
                let c_val = body.get("cycle");
                CycleSummary {
                    id: trimmed_id.clone(),
                    title: c_val
                        .and_then(|c| c.get("title"))
                        .and_then(Value::as_str)
                        .unwrap_or("Ciclo")
                        .to_string(),
                    repo_name: c_val
                        .and_then(|c| c.get("repoName"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    repo_path: c_val
                        .and_then(|c| c.get("repo"))
                        .or_else(|| c_val.and_then(|c| c.get("repoPath")))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    status: next_status
                        .clone()
                        .unwrap_or_else(|| "awaiting_review".into()),
                    iteration: c_val
                        .and_then(|c| c.get("iteration"))
                        .and_then(Value::as_u64)
                        .unwrap_or(1) as u32,
                    max_iterations: c_val
                        .and_then(|c| c.get("maxIterations"))
                        .and_then(Value::as_u64)
                        .unwrap_or(3) as u32,
                    executor_model: None,
                    updated_at: None,
                    conversation_id: c_val
                        .and_then(|c| c.get("conversationId"))
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    conversation_ids: vec![],
                    antigravity_running: already_running || resumed_execution,
                    latest_step: None,
                    diff_stat_short: None,
                    duration_ms: None,
                    combined_total_tokens: None,
                    visual_artifacts: vec![],
                    progress_pct: None,
                    stage_label: None,
                    linked_tab_label: None,
                    linked_tab_title: None,
                    linked_tab_status: None,
                    linked_tab_hibernated: false,
                    linked_tab_question: None,
            linked_tab_permission: None,
                }
            });
        if let Some(ref st) = next_status {
            cyc.status = st.clone();
        }
        let tab = WatchdogEngine::match_tab_for_cycle_any(&guard.tabs, &cyc).cloned();
        (cyc, tab)
    };

    if already_running {
        let mut woke_tab: Option<String> = None;
        if let Some(tab) = matched_tab {
            if tab.hibernated || app.get_webview(&tab.label).is_none() {
                wake_gemini_tab_and_wait_ready(&app, &state, &tab.label, want_focus).await?;
                woke_tab = Some(tab.label);
            }
        }
        refresh_bridge_status_and_watchdog(
            &app,
            &state.core,
            &state.services,
            &state.persister,
            &state.http,
            &cfg,
        )
        .await;
        return Ok(json!({
            "ok": true,
            "cycleId": trimmed_id,
            "alreadyRunning": true,
            "wokeTab": woke_tab,
        }));
    }

    if resumed_execution {
        let mut woke_tab: Option<String> = None;
        if let Some(tab) = matched_tab {
            if tab.hibernated || app.get_webview(&tab.label).is_none() {
                if wake_gemini_tab_and_wait_ready(&app, &state, &tab.label, false)
                    .await
                    .is_ok()
                {
                    woke_tab = Some(tab.label);
                }
            }
        }
        let notice = {
            let mut guard = state.core.write().await;
            let mut n = NoticeItem::simple(
                "cycle",
                "info",
                format!("Ciclo retomado · {}", cycle.title),
                format!(
                    "Execução Antigravity retomada em {} (R{}/{}).",
                    cycle.repo_name, cycle.iteration, cycle.max_iterations
                ),
            );
            n.cycle_id = Some(trimmed_id.clone());
            n.repo_name = Some(cycle.repo_name.clone());
            guard.push_notice(n)
        };
        let _ = app.emit("agy:notice", &notice);
        refresh_bridge_status_and_watchdog(
            &app,
            &state.core,
            &state.services,
            &state.persister,
            &state.http,
            &cfg,
        )
        .await;
        return Ok(json!({
            "ok": true,
            "cycleId": trimmed_id,
            "resumedExecution": true,
            "wokeTab": woke_tab,
        }));
    }

    if !needs_gemini_wake {
        refresh_bridge_status_and_watchdog(
            &app,
            &state.core,
            &state.services,
            &state.persister,
            &state.http,
            &cfg,
        )
        .await;
        return Ok(json!({
            "ok": true,
            "cycleId": trimmed_id,
            "status": cycle.status,
        }));
    }

    let Some(tab) = matched_tab else {
        return Ok(json!({
            "ok": false,
            "cycleId": trimmed_id,
            "reason": "no_linked_gemini_tab",
            "message": "Nenhuma aba Gemini vinculada a este ciclo/repositório. Abra ou vincule uma aba Gemini.",
        }));
    };

    let (_js_wait_ms, woke_from_hibernation) =
        wake_gemini_tab_and_wait_ready(&app, &state, &tab.label, want_focus).await?;

    let now_secs = now_unix_secs();
    {
        let mut guard = state.core.write().await;
        let mcp_clone = guard.mcp_telemetry.clone();
        guard
            .watchdog
            .clear_woken_key(&cycle.id, cycle.iteration, &cycle.status);
        guard
            .watchdog
            .arm_cold_mcp_check_if_needed(&tab.label, &cycle.id, &mcp_clone, now_secs);
    }

    let prompt = build_continue_cycle_prompt(&cycle);
    let req = DecisionActuationRequest {
        mode: "composer_prompt".into(),
        option_indices: vec![],
        option_labels: vec![],
        free_text: String::new(),
        prompt_text: prompt,
        ensure_mention: true,
        force: true,
        delivery_id: None,
        max_retries: Some(3),
        image_attachment: None,
    };
    let delivery_outcome = deliver_prompt_with_core(
        &app,
        &state.core,
        &state.persister,
        &state.http,
        &tab.label,
        req,
        want_focus,
        Some(format!("continue_cycle:{}", cycle.id)),
        &format!("Continuar ciclo {}", cycle.id),
        true,
    )
    .await?;

    match delivery_outcome {
        DeliveryOutcome::Queued {
            delivery_id,
            reason,
        } => {
            return Ok(json!({
                "ok": false,
                "queued": true,
                "cycleId": trimmed_id,
                "tabLabel": tab.label,
                "wokeTab": woke_from_hibernation,
                "deliveryId": delivery_id,
                "errorReason": reason,
            }));
        }
        DeliveryOutcome::Failed(res) => {
            return Ok(json!({
                "ok": false,
                "cycleId": trimmed_id,
                "tabLabel": tab.label,
                "wokeTab": woke_from_hibernation,
                "deliveryId": res.delivery_id,
                "errorReason": res.error_reason.unwrap_or_else(|| "delivery_failed".into()),
            }));
        }
        DeliveryOutcome::Delivered(_) => {}
    }

    cycle.linked_tab_hibernated = false;
    let (notice, tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r) = {
        let mut guard = state.core.write().await;
        if let Some(t) = guard.tabs.iter_mut().find(|t| t.label == tab.label) {
            t.pending_question = None;
            if matches!(t.status, TabStatus::WaitingQuestion | TabStatus::Hibernated) {
                t.status = TabStatus::Idle;
            }
            t.last_active_unix_secs = now_secs;
            t.updated_at = now_iso_utc();
        }
        guard.last_question_notice_keys.remove(&tab.label);
        guard.refresh_cycle_links();
        let detail = if woke_from_hibernation {
            format!(
                "Aba '{}' acordada e instruída a revisar/continuar o ciclo {}.",
                tab.title, cycle.id
            )
        } else {
            format!(
                "Instrução de continuação enviada para '{}' ({}).",
                tab.title, cycle.id
            )
        };
        let mut n = NoticeItem::simple("cycle", "info", format!("Ciclo continuado · {}", cycle.title), detail);
        n.tab_label = Some(tab.label.clone());
        n.cycle_id = Some(cycle.id.clone());
        n.repo_name = Some(cycle.repo_name.clone());
        let saved = guard.push_notice(n);
        (
            saved,
            guard.tabs.clone(),
            guard.cycles.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
        )
    };
    let _ = app.emit("agy:notice", &notice);
    emit_tabs_and_cycles_event(
        &app,
        &tabs_snap,
        &cycles_snap,
        &active_snap,
        split_en,
        &sec_snap,
        split_r,
    );
    spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
    refresh_bridge_status_and_watchdog(
        &app,
        &state.core,
        &state.services,
        &state.persister,
        &state.http,
        &cfg,
    )
    .await;

    Ok(json!({
        "ok": true,
        "cycleId": trimmed_id,
        "tabLabel": tab.label,
        "wokeTab": woke_from_hibernation,
        "promptedGemini": true,
    }))
}

async fn spawn_handoff_gemini_tab_inner(
    app: &AppHandle,
    state: &AppState,
    source_label: &str,
    hibernate_source: bool,
) -> Result<Value, String> {
    let source_tab = {
        let guard = state.core.read().await;
        guard
            .tabs
            .iter()
            .find(|t| t.label == source_label && t.kind == TabKind::Gemini)
            .cloned()
            .ok_or_else(|| format!("Gemini tab '{source_label}' not found."))?
    };

    let recent_turns = if !source_tab.hibernated {
        export_recent_turns_from_tab(app, &state.core, source_label, 4).await
    } else {
        Vec::new()
    };

    let linked_cycle_id = {
        let guard = state.core.read().await;
        source_tab
            .mentioned_cycle_ids
            .last()
            .cloned()
            .or_else(|| {
                guard
                    .cycles
                    .iter()
                    .find(|c| c.linked_tab_label.as_deref() == Some(source_label))
                    .map(|c| c.id.clone())
            })
    };

    let mut handoff_req = json!({
        "repo": source_tab.bound_repo.clone().unwrap_or_default(),
        "recentTurns": recent_turns,
        "maxChars": 4200,
    });
    if let Some(ref cid) = linked_cycle_id {
        handoff_req["cycleId"] = json!(cid);
    }

    let prompt_text = match bridge_json_post(state, "/bridge/handoff-pack", handoff_req, 15).await {
        Ok(val) => val
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                format!(
                    "Continuation handoff from chat '{}'{}. Use @Agy Gemini Orchestrator (list_cycles / poll_cycle) to inspect current repo state and continue seamlessly.",
                    source_tab.title,
                    source_tab
                        .bound_repo
                        .as_deref()
                        .map(|r| format!(" (repo: {r})"))
                        .unwrap_or_default()
                )
            }),
        Err(_) => format!(
            "Continuation handoff from chat '{}'{}. Use @Agy Gemini Orchestrator (list_cycles / poll_cycle) to inspect current repo state and continue seamlessly.",
            source_tab.title,
            source_tab
                .bound_repo
                .as_deref()
                .map(|r| format!(" (repo: {r})"))
                .unwrap_or_default()
        ),
    };

    let num = TAB_COUNTER.fetch_add(1, Ordering::Relaxed);
    let new_label = format!("gemini-{num}");
    let new_title = match source_tab.bound_repo.as_deref() {
        Some(r) if !r.trim().is_empty() => format!("Gemini · {} (cont.)", r.trim()),
        _ => format!("{} (cont.)", source_tab.title),
    };
    let target_url = "https://gemini.google.com/app".to_string();

    let layout_before = state.core.read().await.layout_state();
    let bounds = resolve_pane_bounds(
        app,
        layout_before.dock_width,
        layout_before.split_enabled,
        layout_before.split_ratio,
        false,
    )?;
    open_or_focus_child_webview_in_bounds(
        app,
        &new_label,
        TabKind::Gemini,
        &target_url,
        bounds,
        layout_before.overlay_open,
        None,
    )?;

    let now_secs = now_unix_secs();
    let new_entry = TabEntry {
        label: new_label.clone(),
        kind: TabKind::Gemini,
        title: new_title,
        custom_title: false,
        detected_title: None,
        url: target_url,
        chat_id: None,
        bound_repo: source_tab.bound_repo.clone(),
        repo_binding_source: source_tab.repo_binding_source.clone(),
        auto_continue: source_tab.auto_continue,
                pinned_as_tab: source_tab.pinned_as_tab,
        status: TabStatus::Idle,
        hibernated: false,
        user_typing_active: false,
        active_decision_card: None,
        pending_question: None,
            pending_permission: None,
        live_telemetry: None,
        mentioned_cycle_ids: source_tab.mentioned_cycle_ids.clone(),
        mentioned_conversation_ids: source_tab.mentioned_conversation_ids.clone(),
        updated_at: now_iso_utc(),
        last_active_unix_secs: now_secs,
        plugin_slug: None,
    };

    let (tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        guard.tabs.push(new_entry);
        guard.active_tab_label = Some(new_label.clone());
        if hibernate_source {
            guard.bridge_ready_counts.remove(source_label);
            if let Some(src) = guard.tabs.iter_mut().find(|t| t.label == source_label) {
                src.hibernated = true;
                src.status = TabStatus::Hibernated;
                src.updated_at = now_iso_utc();
            }
            if guard.secondary_tab_label.as_deref() == Some(source_label) {
                guard.secondary_tab_label = None;
                guard.split_enabled = false;
            }
        }
        guard.refresh_cycle_links();
        (
            guard.tabs.clone(),
            guard.cycles.clone(),
            guard.active_tab_label.clone(),
            guard.split_enabled,
            guard.secondary_tab_label.clone(),
            guard.split_ratio,
            guard.layout_state(),
        )
    };
    if hibernate_source {
        close_child_webview(app, source_label);
    }
    apply_layout(app, &layout_after);
    emit_tabs_and_cycles_event(
        app,
        &tabs_snap,
        &cycles_snap,
        &active_snap,
        split_en,
        &sec_snap,
        split_r,
    );
    state.request_persist(true);
    spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);

    let req = DecisionActuationRequest {
        mode: "composer_prompt".into(),
        option_indices: vec![],
        option_labels: vec![],
        free_text: String::new(),
        prompt_text,
        ensure_mention: true,
        force: true,
        delivery_id: None,
        max_retries: Some(3),
        image_attachment: None,
    };
    let delivery_outcome = deliver_prompt_with_core(
        app,
        &state.core,
        &state.persister,
        &state.http,
        &new_label,
        req,
        true,
        Some(format!("handoff:{new_label}")),
        "Transferência de contexto para novo chat",
        true,
    )
    .await?;

    let notice = {
        let mut guard = state.core.write().await;
        let mut n = NoticeItem::simple(
            "gemini",
            "success",
            "Novo chat com resumo criado",
            format!(
                "Contexto transferido de '{}' para '{}'.",
                source_tab.title, new_label
            ),
        );
        n.tab_label = Some(new_label.clone());
        n.repo_name = source_tab.bound_repo.clone();
        guard.push_notice(n)
    };
    let _ = app.emit("agy:notice", &notice);

    match delivery_outcome {
        DeliveryOutcome::Queued {
            delivery_id,
            reason,
        } => Ok(json!({
            "ok": true,
            "queued": true,
            "tabLabel": new_label,
            "sourceLabel": source_label,
            "hibernatedSource": hibernate_source,
            "deliveryId": delivery_id,
            "errorReason": reason,
        })),
        DeliveryOutcome::Failed(res) => Ok(json!({
            "ok": false,
            "tabLabel": new_label,
            "sourceLabel": source_label,
            "hibernatedSource": hibernate_source,
            "deliveryId": res.delivery_id,
            "errorReason": res.error_reason.unwrap_or_else(|| "handoff_delivery_failed".into()),
        })),
        DeliveryOutcome::Delivered(res) => Ok(json!({
            "ok": true,
            "tabLabel": new_label,
            "sourceLabel": source_label,
            "hibernatedSource": hibernate_source,
            "deliveryId": res.delivery_id,
            "verified": res.verified,
        })),
    }
}

#[tauri::command]
async fn spawn_handoff_gemini_tab(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    source_label: String,
    hibernate_source: Option<bool>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    spawn_handoff_gemini_tab_inner(
        &app,
        &state,
        source_label.trim(),
        hibernate_source.unwrap_or(true),
    )
    .await
}

#[tauri::command]
async fn gemini_quick_action(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    label: String,
    action: String,
    params: Option<Value>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let trimmed_label = label.trim().to_string();
    let norm_action = action.trim().to_ascii_lowercase();
    let params_val = params.unwrap_or_else(|| json!({}));

    let tab = {
        let guard = state.core.read().await;
        guard
            .tabs
            .iter()
            .find(|t| t.label == trimmed_label && t.kind == TabKind::Gemini)
            .cloned()
    };
    let Some(tab) = tab else {
        return Ok(json!({
            "ok": false,
            "errorReason": "tab_not_found",
            "message": format!("Aba Gemini '{trimmed_label}' não encontrada."),
        }));
    };

    match norm_action.as_str() {
        "toggle_auto_continue" => {
            let (next_val, tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r) = {
                let mut guard = state.core.write().await;
                let next_val = if let Some(t) =
                    guard.tabs.iter_mut().find(|t| t.label == trimmed_label)
                {
                    t.auto_continue = !t.auto_continue;
                    t.updated_at = now_iso_utc();
                    t.auto_continue
                } else {
                    false
                };
                if !next_val {
                    guard.auto_continue_streaks.remove(&trimmed_label);
                }
                guard.refresh_cycle_links();
                (
                    next_val,
                    guard.tabs.clone(),
                    guard.cycles.clone(),
                    guard.active_tab_label.clone(),
                    guard.split_enabled,
                    guard.secondary_tab_label.clone(),
                    guard.split_ratio,
                )
            };
            emit_tabs_and_cycles_event(
                &app,
                &tabs_snap,
                &cycles_snap,
                &active_snap,
                split_en,
                &sec_snap,
                split_r,
            );
            state.request_persist(true);
            spawn_push_desktop_tab_state(state.core.clone(), state.http.clone(), false);
            Ok(json!({
                "ok": true,
                "label": trimmed_label,
                "action": "toggle_auto_continue",
                "autoContinue": next_val,
            }))
        }
        "handoff_fresh_chat" => {
            let hib = params_val
                .get("hibernateSource")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            spawn_handoff_gemini_tab_inner(&app, &state, &trimmed_label, hib).await
        }
        "retry_turn" => {
            wake_gemini_tab_and_wait_ready(&app, &state, &trimmed_label, false).await?;
            let res = run_correlated_helper_script(
                &app,
                &state.core,
                &trimmed_label,
                build_retry_last_turn_script,
                8_000,
            )
            .await?;
            Ok(json!({
                "ok": res.ok,
                "label": trimmed_label,
                "action": "retry_turn",
                "deliveryId": res.delivery_id,
                "verified": res.verified,
                "errorReason": res.error_reason,
            }))
        }
        "continue_plan" => {
            let has_native_continue = tab
                .live_telemetry
                .as_ref()
                .and_then(|lt| lt.truncation_signal.as_ref())
                .map(|tr| tr.continue_button_found)
                .unwrap_or(false);
            if has_native_continue && !tab.hibernated {
                let res = run_correlated_helper_script(
                    &app,
                    &state.core,
                    &trimmed_label,
                    build_click_continue_generating_script,
                    6_000,
                )
                .await?;
                if res.ok {
                    return Ok(json!({
                        "ok": true,
                        "label": trimmed_label,
                        "action": "continue_plan",
                        "deliveryId": res.delivery_id,
                        "verified": true,
                    }));
                }
            }
            let prompt = "Continue o plano exatamente de onde parou. Verifique o estado atual com @Agy Gemini Orchestrator se necessário e execute os próximos passos.".to_string();
            let req = DecisionActuationRequest {
                mode: "composer_prompt".into(),
                option_indices: vec![],
                option_labels: vec![],
                free_text: String::new(),
                prompt_text: prompt,
                ensure_mention: true,
                force: true,
                delivery_id: None,
                max_retries: Some(2),
                image_attachment: None,
            };
            match deliver_prompt_with_core(
                &app,
                &state.core,
                &state.persister,
                &state.http,
                &trimmed_label,
                req,
                false,
                Some(format!("quick_continue:{trimmed_label}")),
                "Continuar plano",
                true,
            )
            .await?
            {
                DeliveryOutcome::Delivered(res) => Ok(json!({
                    "ok": true,
                    "label": trimmed_label,
                    "action": "continue_plan",
                    "deliveryId": res.delivery_id,
                    "verified": res.verified,
                })),
                DeliveryOutcome::Queued {
                    delivery_id,
                    reason,
                } => Ok(json!({
                    "ok": false,
                    "queued": true,
                    "label": trimmed_label,
                    "action": "continue_plan",
                    "deliveryId": delivery_id,
                    "errorReason": reason,
                })),
                DeliveryOutcome::Failed(res) => Ok(json!({
                    "ok": false,
                    "label": trimmed_label,
                    "action": "continue_plan",
                    "deliveryId": res.delivery_id,
                    "errorReason": res.error_reason.unwrap_or_else(|| "delivery_failed".into()),
                })),
            }
        }
        "review_now" => {
            let linked_cycle = {
                let guard = state.core.read().await;
                guard
                    .cycles
                    .iter()
                    .find(|c| c.linked_tab_label.as_deref() == Some(trimmed_label.as_str()))
                    .or_else(|| {
                        tab.bound_repo.as_deref().and_then(|br| {
                            guard
                                .cycles
                                .iter()
                                .find(|c| c.repo_name.eq_ignore_ascii_case(br))
                        })
                    })
                    .cloned()
            };
            let prompt = if let Some(cyc) = linked_cycle {
                build_continue_cycle_prompt(&cyc)
            } else {
                "Call list_cycles via @Agy Gemini Orchestrator, inspect any active or awaiting_review cycle with poll_cycle(cycle_id=\"...\", wait_seconds=0), audit the diff, and call submit_review.".into()
            };
            let req = DecisionActuationRequest {
                mode: "composer_prompt".into(),
                option_indices: vec![],
                option_labels: vec![],
                free_text: String::new(),
                prompt_text: prompt,
                ensure_mention: true,
                force: true,
                delivery_id: None,
                max_retries: Some(2),
                image_attachment: None,
            };
            match deliver_prompt_with_core(
                &app,
                &state.core,
                &state.persister,
                &state.http,
                &trimmed_label,
                req,
                false,
                Some(format!("review_now:{trimmed_label}")),
                "Pedir revisão agora",
                true,
            )
            .await?
            {
                DeliveryOutcome::Delivered(res) => Ok(json!({
                    "ok": true,
                    "label": trimmed_label,
                    "action": "review_now",
                    "deliveryId": res.delivery_id,
                    "verified": res.verified,
                })),
                DeliveryOutcome::Queued {
                    delivery_id,
                    reason,
                } => Ok(json!({
                    "ok": false,
                    "queued": true,
                    "label": trimmed_label,
                    "action": "review_now",
                    "deliveryId": delivery_id,
                    "errorReason": reason,
                })),
                DeliveryOutcome::Failed(res) => Ok(json!({
                    "ok": false,
                    "label": trimmed_label,
                    "action": "review_now",
                    "deliveryId": res.delivery_id,
                    "errorReason": res.error_reason.unwrap_or_else(|| "delivery_failed".into()),
                })),
            }
        }
        "send_repo_context" => {
            let repo_name = params_val
                .get("repo")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| tab.bound_repo.clone());
            let Some(repo) = repo_name else {
                return Ok(json!({
                    "ok": false,
                    "errorReason": "no_bound_repo",
                    "message": "Vincule um repositório a esta aba Gemini antes de enviar contexto.",
                }));
            };
            let mut url = url::Url::parse("http://127.0.0.1/bridge/context-snippet")
                .map_err(|e| format!("URL build error: {e}"))?;
            url.query_pairs_mut().append_pair("repo", &repo);
            let path_q = format!(
                "{}?{}",
                url.path(),
                url.query().unwrap_or_default()
            );
            let snippet = match bridge_json_get(&state, &path_q, 15).await {
                Ok(val) => val
                    .get("snippet")
                    .or_else(|| val.get("prompt"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("Contexto do repositório `{repo}` atualizado.")),
                Err(_) => format!(
                    "Contexto do repositório `{repo}`: use @Agy Gemini Orchestrator (list_files / git_diff / repo_brain) para inspecionar o estado atual."
                ),
            };
            let req = DecisionActuationRequest {
                mode: "composer_prompt".into(),
                option_indices: vec![],
                option_labels: vec![],
                free_text: String::new(),
                prompt_text: snippet.chars().take(3_000).collect(),
                ensure_mention: false,
                force: true,
                delivery_id: None,
                max_retries: Some(2),
                image_attachment: None,
            };
            match deliver_prompt_with_core(
                &app,
                &state.core,
                &state.persister,
                &state.http,
                &trimmed_label,
                req,
                false,
                None,
                "Enviar contexto do repositório",
                true,
            )
            .await?
            {
                DeliveryOutcome::Delivered(res) => Ok(json!({
                    "ok": true,
                    "label": trimmed_label,
                    "action": "send_repo_context",
                    "deliveryId": res.delivery_id,
                    "verified": res.verified,
                })),
                DeliveryOutcome::Queued {
                    delivery_id,
                    reason,
                } => Ok(json!({
                    "ok": false,
                    "queued": true,
                    "label": trimmed_label,
                    "action": "send_repo_context",
                    "deliveryId": delivery_id,
                    "errorReason": reason,
                })),
                DeliveryOutcome::Failed(res) => Ok(json!({
                    "ok": false,
                    "label": trimmed_label,
                    "action": "send_repo_context",
                    "deliveryId": res.delivery_id,
                    "errorReason": res.error_reason.unwrap_or_else(|| "delivery_failed".into()),
                })),
            }
        }
        "send_diff" => {
            let cycle_id = params_val
                .get("cycleId")
                .or_else(|| params_val.get("cycle_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "cycleId is required for send_diff.".to_string())?;
            let mut url = url::Url::parse("http://127.0.0.1/bridge/cycle-diff")
                .map_err(|e| format!("URL build error: {e}"))?;
            url.query_pairs_mut().append_pair("cycleId", cycle_id);
            let path_q = format!("{}?{}", url.path(), url.query().unwrap_or_default());
            let diff_val = bridge_json_get(&state, &path_q, 15).await?;
            let title = diff_val
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or(cycle_id);
            let stat = diff_val
                .get("diffStat")
                .and_then(Value::as_str)
                .unwrap_or("");
            let preview: String = diff_val
                .get("diffPreview")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(3_200)
                .collect();
            let prompt = format!(
                "Diff do ciclo {cycle_id} ({title}):\n{stat}\n\n```diff\n{preview}\n```\n\nAnalise este diff e decida o veredito (`submit_review`) via @Agy Gemini Orchestrator."
            );
            let req = DecisionActuationRequest {
                mode: "composer_prompt".into(),
                option_indices: vec![],
                option_labels: vec![],
                free_text: String::new(),
                prompt_text: prompt,
                ensure_mention: true,
                force: true,
                delivery_id: None,
                max_retries: Some(2),
                image_attachment: None,
            };
            match deliver_prompt_with_core(
                &app,
                &state.core,
                &state.persister,
                &state.http,
                &trimmed_label,
                req,
                false,
                None,
                &format!("Enviar diff do ciclo {cycle_id}"),
                true,
            )
            .await?
            {
                DeliveryOutcome::Delivered(res) => Ok(json!({
                    "ok": true,
                    "label": trimmed_label,
                    "action": "send_diff",
                    "deliveryId": res.delivery_id,
                    "verified": res.verified,
                })),
                DeliveryOutcome::Queued {
                    delivery_id,
                    reason,
                } => Ok(json!({
                    "ok": false,
                    "queued": true,
                    "label": trimmed_label,
                    "action": "send_diff",
                    "deliveryId": delivery_id,
                    "errorReason": reason,
                })),
                DeliveryOutcome::Failed(res) => Ok(json!({
                    "ok": false,
                    "label": trimmed_label,
                    "action": "send_diff",
                    "deliveryId": res.delivery_id,
                    "errorReason": res.error_reason.unwrap_or_else(|| "delivery_failed".into()),
                })),
            }
        }
        "send_artifact" => {
            let cycle_id = params_val
                .get("cycleId")
                .or_else(|| params_val.get("cycle_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "cycleId is required for send_artifact.".to_string())?;
            let index = params_val
                .get("artifactIndex")
                .or_else(|| params_val.get("index"))
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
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
                .append_pair("cycleId", cycle_id)
                .append_pair("index", &index.to_string());
            let mut resp = apply_bridge_headers(
                state.http.get(url).timeout(Duration::from_secs(30)),
                &cfg,
            )
            .send()
            .await
            .map_err(|e| format!("Failed fetching visual artifact: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {} fetching visual artifact.", resp.status().as_u16()));
            }
            let mime = sanitize_artifact_mime(
                resp.headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok()),
            )?;
            let mut bytes = Vec::new();
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|e| format!("Failed reading artifact chunk: {e}"))?
            {
                if bytes.len().saturating_add(chunk.len()) > MAX_VISUAL_ARTIFACT_BYTES {
                    return Err("Visual artifact exceeds 16 MiB limit.".into());
                }
                bytes.extend_from_slice(&chunk);
            }
            let mut data_url = format!("data:{mime};base64,");
            encode_base64_into(&bytes, &mut data_url);
            let ext = match mime {
                "image/jpeg" => "jpg",
                "image/webp" => "webp",
                _ => "png",
            };
            let file_name = format!("{cycle_id}_artifact_{index}.{ext}");
            let prompt = format!(
                "Evidência visual #{idx} do ciclo {cycle_id}. Inspecione a imagem anexada e avalie se há defeitos visuais antes do veredito.",
                idx = index + 1
            );
            let req = DecisionActuationRequest {
                mode: "composer_prompt".into(),
                option_indices: vec![],
                option_labels: vec![],
                free_text: String::new(),
                prompt_text: prompt,
                ensure_mention: false,
                force: true,
                delivery_id: None,
                max_retries: Some(2),
                image_attachment: Some(ImageAttachmentPayload {
                    data_url,
                    file_name,
                    mime_type: mime.to_string(),
                }),
            };
            match deliver_prompt_with_core(
                &app,
                &state.core,
                &state.persister,
                &state.http,
                &trimmed_label,
                req,
                false,
                None,
                &format!("Enviar captura #{idx} do ciclo {cycle_id}", idx = index + 1),
                true,
            )
            .await?
            {
                DeliveryOutcome::Delivered(res) => Ok(json!({
                    "ok": true,
                    "label": trimmed_label,
                    "action": "send_artifact",
                    "deliveryId": res.delivery_id,
                    "verified": res.verified,
                })),
                DeliveryOutcome::Queued {
                    delivery_id,
                    reason,
                } => Ok(json!({
                    "ok": false,
                    "queued": true,
                    "label": trimmed_label,
                    "action": "send_artifact",
                    "deliveryId": delivery_id,
                    "errorReason": reason,
                })),
                DeliveryOutcome::Failed(res) => Ok(json!({
                    "ok": false,
                    "label": trimmed_label,
                    "action": "send_artifact",
                    "deliveryId": res.delivery_id,
                    "errorReason": res.error_reason.unwrap_or_else(|| "delivery_failed".into()),
                })),
            }
        }
        other => Ok(json!({
            "ok": false,
            "errorReason": "unknown_action",
            "message": format!("Ação rápida desconhecida: {other}"),
        })),
    }
}

fn extract_flexible_json_payload(request: &tauri::ipc::Request<'_>) -> Result<Value, String> {
    let raw = match request.body() {
        tauri::ipc::InvokeBody::Json(val) => val.clone(),
        tauri::ipc::InvokeBody::Raw(bytes) => serde_json::from_slice::<Value>(bytes)
            .map_err(|e| format!("Invalid JSON payload: {e}"))?,
    };
    if let Value::Object(ref map) = raw {
        if let Some(inner) = map.get("payload") {
            if inner.is_object() || inner.is_array() {
                return Ok(inner.clone());
            }
        }
    }
    Ok(raw)
}

#[tauri::command]
async fn get_nb3_status(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let val = bridge_json_get(&state, "/bridge/nb3/status", 15).await?;
    let nb3_snap = val.get("status").filter(|v| v.is_object()).cloned().unwrap_or_else(|| val.clone());
    {
        let mut guard = state.core.write().await;
        guard.nb3_status = Some(nb3_snap.clone());
        guard.bridge_status.nb3_status = Some(nb3_snap.clone());
    }
    let _ = app.emit("agy:nb3-updated", &nb3_snap);
    Ok(val)
}

#[tauri::command]
async fn enqueue_nb3_item(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let payload = extract_flexible_json_payload(&request)?;
    let val = bridge_json_post(&state, "/bridge/nb3/enqueue", payload, 30).await?;
    if let Some(nb3_snap) = val
        .get("nb3Status")
        .or_else(|| val.get("status").filter(|v| v.is_object() && v.get("counts").is_some()))
        .cloned()
    {
        {
            let mut guard = state.core.write().await;
            guard.nb3_status = Some(nb3_snap.clone());
            guard.bridge_status.nb3_status = Some(nb3_snap.clone());
        }
        let _ = app.emit("agy:nb3-updated", &nb3_snap);
    }
    Ok(val)
}

#[tauri::command]
async fn manage_nb3_queue(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<Value, String> {
    ensure_shell_webview(&webview)?;
    let payload = extract_flexible_json_payload(&request)?;
    let val = bridge_json_post(&state, "/bridge/nb3/control", payload, 30).await?;
    if let Some(nb3_snap) = val
        .get("nb3Status")
        .or_else(|| val.get("status").filter(|v| v.is_object() && v.get("counts").is_some()))
        .cloned()
    {
        {
            let mut guard = state.core.write().await;
            guard.nb3_status = Some(nb3_snap.clone());
            guard.bridge_status.nb3_status = Some(nb3_snap.clone());
        }
        let _ = app.emit("agy:nb3-updated", &nb3_snap);
    }
    Ok(val)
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
            repo_binding_source: Some("manual".into()),
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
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
                    repo_binding_source: None,
                    auto_continue: false,
            pinned_as_tab: false,
                    status: TabStatus::Idle,
                    hibernated: false,
                    user_typing_active: false,
                    active_decision_card: None,
                    pending_question: None,
            pending_permission: None,
                    live_telemetry: None,
                    mentioned_cycle_ids: Vec::new(),
                    mentioned_conversation_ids: Vec::new(),
                    updated_at: now_iso_utc(),
                    last_active_unix_secs: now_secs,
                    plugin_slug: None,
                });
            }
            let mut dock_reset = false;
            guard.active_tab_label = Some(tab_label.clone());
            guard.secondary_tab_label = Some("toolkit-monitor".into());
            guard.split_enabled = true;
            if guard.dock_tab == "toolkit" {
                guard.dock_tab = "central".into();
                dock_reset = true;
            }
            (
                guard.tabs.clone(),
                guard.active_tab_label.clone(),
                guard.split_enabled,
                guard.secondary_tab_label.clone(),
                guard.split_ratio,
                guard.layout_state(),
                dock_reset,
            )
        } else {
            if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(tab_label.as_str()) {
                if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != &tab_label) {
                    guard.secondary_tab_label = Some(prev);
                }
            }
            guard.active_tab_label = Some(tab_label.clone());
            (
                guard.tabs.clone(),
                guard.active_tab_label.clone(),
                guard.split_enabled,
                guard.secondary_tab_label.clone(),
                guard.split_ratio,
                guard.layout_state(),
                false,
            )
        }
    };
    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after, dock_reset) = write_res;
    apply_layout(&app, &layout_after);
    emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
    if dock_reset {
        let _ = app.emit("agy:state-sync", json!({ "dockTab": "central" }));
    }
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
    let was_usage_monitor = slug.eq_ignore_ascii_case("usage-monitor")
        || slug.eq_ignore_ascii_case("antigravity-usage-monitor")
        || state
            .core
            .read()
            .await
            .plugins
            .iter()
            .any(|p| p.slug.eq_ignore_ascii_case(&slug) && p.is_usage_monitor);
    if was_usage_monitor {
        state.services.stop_usage_monitor_panel().await;
    }
    let res = update_plugin_in_dir(&plugins_dir, &slug).await?;
    let updated_plugins = scan_plugins_in_dir(&plugins_dir);
    let is_usage_monitor = was_usage_monitor
        || updated_plugins
            .iter()
            .any(|p| p.slug.eq_ignore_ascii_case(&slug) && p.is_usage_monitor);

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

    if slug.eq_ignore_ascii_case("agy-toolkit") {
        state.services.stop_toolkit_dashboard_server().await;
        if let Some(wv) = app.get_webview("toolkit-monitor") {
            if let Ok(fresh_url) = state
                .services
                .ensure_toolkit_dashboard_server(TOOLKIT_HOST_PORT)
                .await
            {
                if let Ok(parsed) = url::Url::parse(&fresh_url) {
                    let _ = wv.navigate(parsed);
                }
                let mut guard = state.core.write().await;
                if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == "toolkit-monitor") {
                    tab.url = fresh_url;
                }
            }
        }
    }

    if is_usage_monitor {
        if !was_usage_monitor {
            state.services.stop_usage_monitor_panel().await;
        }
        if let Some(home) = user_home_dir() {
            let tele = poll_usage_monitor_telemetry(&plugins_dir, &home, None).await;
            state.core.write().await.usage_monitor = tele.clone();
            let _ = app.emit("agy:usage-updated", &tele);
        }
    }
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
    let was_usage_monitor = slug.eq_ignore_ascii_case("usage-monitor")
        || slug.eq_ignore_ascii_case("antigravity-usage-monitor")
        || state
            .core
            .read()
            .await
            .plugins
            .iter()
            .any(|p| p.slug.eq_ignore_ascii_case(&slug) && p.is_usage_monitor);
    if was_usage_monitor {
        close_child_webview(&app, "usage-panel");
        state.services.stop_usage_monitor_panel().await;
    }
    let res = remove_plugin_in_dir(&plugins_dir, &slug)?;
    let updated_plugins = scan_plugins_in_dir(&plugins_dir);

    let (notice, removed_usage_tab, usage_reset_snap) = {
        let mut guard = state.core.write().await;
        guard.plugins = updated_plugins.clone();
        let mut tab_snap = None;
        let mut usage_snap = None;
        if was_usage_monitor {
            let before = guard.tabs.len();
            guard.tabs.retain(|t| t.label != "usage-panel");
            if guard.tabs.len() != before {
                if guard.secondary_tab_label.as_deref() == Some("usage-panel") {
                    guard.secondary_tab_label = None;
                    guard.split_enabled = false;
                }
                if guard.active_tab_label.as_deref() == Some("usage-panel") {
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
                tab_snap = Some((
                    guard.layout_state(),
                    guard.tabs.clone(),
                    guard.active_tab_label.clone(),
                    guard.split_enabled,
                    guard.secondary_tab_label.clone(),
                    guard.split_ratio,
                ));
            }
            let reset = UsageMonitorTelemetry {
                installed: false,
                source: "not_installed".into(),
                raw_summary: "Usage Monitor não instalado.".into(),
                updated_at: now_iso_utc(),
                ..Default::default()
            };
            guard.usage_monitor = reset.clone();
            usage_snap = Some(reset);
        }
        let n = guard.push_notice(NoticeItem::simple(
            "plugin",
            "info",
            format!("Plugin removido · {slug}"),
            res.message.clone(),
        ));
        (n, tab_snap, usage_snap)
    };

    if let Some((layout_after, tabs_snap, active_snap, split_en, sec_snap, split_r)) =
        removed_usage_tab
    {
        apply_layout(&app, &layout_after);
        emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
        state.request_persist(true);
    }
    if let Some(usage_snap) = usage_reset_snap {
        let _ = app.emit("agy:usage-updated", &usage_snap);
    }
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
    urgency: Option<String>,
) -> Result<bool, String> {
    ensure_shell_webview(&webview)?;
    if state.core.read().await.muted {
        return Ok(false);
    }
    let is_critical = matches!(
        urgency.as_deref().map(str::trim),
        Some("critical" | "permission" | "high")
    );
    show_native_os_notification(&app, &title, &body, is_critical);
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

#[allow(clippy::too_many_arguments)]
async fn refresh_bridge_status_and_watchdog(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    services: &ServiceManager,
    persister: &WorkspacePersister,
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

    let (conn, mut cycles, repos, mcp) = parse_bridge_status_payload(&val, cfg);
    let tunnel = parse_public_tunnel_fields(val.get("publicTunnel"));
    let now_secs = now_unix_secs();
    let (
        wake_actions,
        trigger_tunnel_heal,
        drive_snap,
        nb3_snap,
        auto_bound_tabs_snap,
        chat_ids_by_tab,
    ) = {
        let mut guard = core.write().await;
        let mut any_auto_bound = false;
        for tab in &mut guard.tabs {
            if let Some(inferred) = infer_tab_repo_binding(tab, &cycles, &repos, &[]) {
                if tab.bound_repo.as_deref() != Some(inferred.as_str()) {
                    tab.bound_repo = Some(inferred);
                    tab.repo_binding_source = Some("auto".into());
                    any_auto_bound = true;
                }
            }
        }
        let tabs_clone = guard.tabs.clone();
        enrich_cycles_with_tabs(&mut cycles, &tabs_clone);
        guard.bridge_status = conn.clone();
        guard.drive_status = conn.drive_status.clone();
        if let Some(ref nb3) = conn.nb3_status {
            guard.nb3_status = Some(nb3.clone());
        }
        guard.mcp_telemetry = mcp.clone();
        if mcp.connector_warm {
            guard.mcp_self_heal_attempted.clear();
        }
        guard.cycles = cycles.clone();
        guard.repos = repos.clone();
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
        let chat_map: HashMap<String, Option<String>> = tabs_clone
            .iter()
            .map(|t| (t.label.clone(), t.chat_id.clone()))
            .collect();
        let auto_snap = if any_auto_bound {
            Some((
                guard.tabs.clone(),
                guard.cycles.clone(),
                guard.active_tab_label.clone(),
                guard.split_enabled,
                guard.secondary_tab_label.clone(),
                guard.split_ratio,
            ))
        } else {
            None
        };
        (
            wakes,
            heal,
            guard.drive_status.clone(),
            conn.nb3_status.clone(),
            auto_snap,
            chat_map,
        )
    };

    if let Some((tabs_s, cycles_s, active_s, split_en, sec_s, split_r)) = auto_bound_tabs_snap {
        emit_tabs_and_cycles_event(
            app, &tabs_s, &cycles_s, &active_s, split_en, &sec_s, split_r,
        );
        persister.request(false);
        spawn_push_desktop_tab_state(core.clone(), http.clone(), false);
    }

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
            "driveStatus": drive_snap,
            "nb3Status": nb3_snap,
            "cycles": cycles,
            "repos": repos,
        }),
    );
    let _ = app.emit("agy:drive-updated", &drive_snap);
    if let Some(ref nb3) = nb3_snap {
        let _ = app.emit("agy:nb3-updated", nb3);
    }

    for action in wake_actions {
        let chat_id = chat_ids_by_tab
            .get(&action.tab_label)
            .and_then(|c| c.as_deref());
        let lease_key = format!("watchdog:{}:{}", action.cycle_id, action.reason);
        if !try_acquire_dispatch_lease(
            core,
            http,
            &lease_key,
            chat_id,
            Some(&action.cycle_id),
            &action.reason,
        )
        .await
        {
            continue;
        }
        let req = DecisionActuationRequest {
            mode: "composer_prompt".into(),
            option_indices: vec![],
            option_labels: vec![],
            free_text: String::new(),
            prompt_text: action.prompt,
            ensure_mention: action.force_mention_chip,
            force: true,
            delivery_id: None,
            max_retries: Some(3),
            image_attachment: None,
        };
        let app_c = app.clone();
        let core_c = core.clone();
        let pers_c = persister.clone();
        let http_c = http.clone();
        tauri::async_runtime::spawn(async move {
            match deliver_prompt_with_core(
                &app_c,
                &core_c,
                &pers_c,
                &http_c,
                &action.tab_label,
                req,
                false,
                Some(lease_key),
                &format!("Watchdog ciclo {}", action.cycle_id),
                true,
            )
            .await
            {
                Ok(DeliveryOutcome::Delivered(_)) => {
                    let notice = {
                        let mut guard = core_c.write().await;
                        let mut n = NoticeItem::simple(
                            "cycle",
                            "info",
                            format!("Watchdog acordou {}", action.tab_label),
                            format!(
                                "Ciclo {} pronto para revisão ({})",
                                action.cycle_id, action.reason
                            ),
                        );
                        n.tab_label = Some(action.tab_label);
                        n.cycle_id = Some(action.cycle_id);
                        guard.push_notice(n)
                    };
                    let _ = app_c.emit("agy:notice", &notice);
                }
                Ok(DeliveryOutcome::Failed(res)) => {
                    emit_dead_letter_notice(
                        &app_c,
                        &core_c,
                        DeadLetterItem {
                            delivery_id: res.delivery_id,
                            tab_label: action.tab_label,
                            request: DecisionActuationRequest {
                                mode: "composer_prompt".into(),
                                option_indices: vec![],
                                option_labels: vec![],
                                free_text: String::new(),
                                prompt_text: format!(
                                    "Call poll_cycle(cycle_id=\"{}\", wait_seconds=0) and submit_review.",
                                    action.cycle_id
                                ),
                                ensure_mention: true,
                                force: true,
                                delivery_id: None,
                                max_retries: Some(2),
                                image_attachment: None,
                            },
                            attempts: 1,
                            last_error: res.error_reason.unwrap_or_else(|| "watchdog_failed".into()),
                            context_label: format!("Watchdog ciclo {}", action.cycle_id),
                        },
                    )
                    .await;
                }
                _ => {}
            }
        });
    }
}

fn spawn_bridge_sse_loop(
    app: AppHandle,
    core: Arc<RwLock<CoreState>>,
    services: ServiceManager,
    persister: WorkspacePersister,
    http: reqwest::Client,
    mut host_rx: watch::Receiver<HostConfig>,
) {
    tauri::async_runtime::spawn(async move {
        let mut last_event_id: Option<String> = None;
        let mut backoff_ms: u64 = 500;

        loop {
            let cfg = host_rx.borrow().clone();

            if cfg.is_local() {
                if !should_auto_spawn_local_orchestrator(true, carbon_loop_dir().as_deref()) {
                    if !is_local_orchestrator_healthy(&http, &cfg.base_url).await {
                        const STOPPED_MSG: &str =
                            "Servidor parado manualmente pelo usuário (AGY Toolkit).";
                        let mut guard = core.write().await;
                        let changed = guard.bridge_status.connected
                            || guard.bridge_status.last_error.as_deref() != Some(STOPPED_MSG);
                        guard.bridge_status.connected = false;
                        guard.bridge_status.connector_warm = false;
                        guard.mcp_telemetry.connector_warm = false;
                        guard.bridge_status.last_error = Some(STOPPED_MSG.into());
                        if changed {
                            let _ = app.emit(
                                "agy:bridge-updated",
                                json!({
                                    "bridgeStatus": guard.bridge_status,
                                    "cycles": guard.cycles,
                                    "repos": guard.repos,
                                }),
                            );
                        }
                        drop(guard);
                        tokio::select! {
                            _ = host_rx.changed() => {
                                last_event_id = None;
                                backoff_ms = 500;
                            }
                            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                        }
                        continue;
                    }
                } else {
                    match services.ensure_local_orchestrator(&cfg.base_url).await {
                        Ok(false)
                            if !should_auto_spawn_local_orchestrator(
                                true,
                                carbon_loop_dir().as_deref(),
                            ) && !is_local_orchestrator_healthy(&http, &cfg.base_url).await =>
                        {
                            const STOPPED_MSG: &str =
                                "Servidor parado manualmente pelo usuário (AGY Toolkit).";
                            let mut guard = core.write().await;
                            let changed = guard.bridge_status.connected
                                || guard.bridge_status.last_error.as_deref() != Some(STOPPED_MSG);
                            guard.bridge_status.connected = false;
                            guard.bridge_status.connector_warm = false;
                            guard.mcp_telemetry.connector_warm = false;
                            guard.bridge_status.last_error = Some(STOPPED_MSG.into());
                            if changed {
                                let _ = app.emit(
                                    "agy:bridge-updated",
                                    json!({
                                        "bridgeStatus": guard.bridge_status,
                                        "cycles": guard.cycles,
                                        "repos": guard.repos,
                                    }),
                                );
                            }
                            drop(guard);
                            tokio::select! {
                                _ = host_rx.changed() => {
                                    last_event_id = None;
                                    backoff_ms = 500;
                                }
                                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                            }
                            continue;
                        }
                        Err(err) => {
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
                        Ok(_) => {}
                    }
                }
            }

            refresh_bridge_status_and_watchdog(&app, &core, &services, &persister, &http, &cfg).await;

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
                                refresh_bridge_status_and_watchdog(&app, &core, &services, &persister, &http, &cfg).await;
                            }
                            chunk_res = resp.chunk() => {
                                match chunk_res {
                                    Ok(Some(bytes)) => {
                                        for frame in parser.push_chunk(&bytes) {
                                            if let Some(id) = frame.id {
                                                last_event_id = Some(id);
                                            }
                                            handle_sse_frame(
                                                &app,
                                                &core,
                                                &services,
                                                &persister,
                                                &http,
                                                &cfg,
                                                &frame.event,
                                                &frame.data,
                                            )
                                            .await;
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
            if let Some(drive_val) = inner.get("driveStatus") {
                if !drive_val.is_null() {
                    let parsed = parse_drive_status_snapshot(Some(drive_val));
                    core.drive_status = parsed.clone();
                    core.bridge_status.drive_status = parsed;
                }
            }
            if let Some(nb3_val) = inner.get("nb3Status") {
                if !nb3_val.is_null() {
                    core.nb3_status = Some(nb3_val.clone());
                    core.bridge_status.nb3_status = Some(nb3_val.clone());
                }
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
                if warm {
                    core.mcp_self_heal_attempted.clear();
                }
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

struct DriveSseOutcome {
    drive_status: DriveStatusSnapshot,
    notice: Option<(NoticeItem, bool)>,
}

fn apply_drive_sse_event(core: &mut CoreState, event_name: &str, val: &Value) -> Option<DriveSseOutcome> {
    let inner = val.get("data").unwrap_or(val);
    match event_name {
        "drive_transfer" => {
            let item = serde_json::from_value::<DriveTransferItem>(inner.clone()).ok()?;
            if let Some(existing) = core
                .drive_status
                .active_transfers
                .iter_mut()
                .find(|t| t.transfer_id == item.transfer_id)
            {
                *existing = item;
            } else {
                core.drive_status.active_transfers.push(item);
                if core.drive_status.active_transfers.len() > 24 {
                    let excess = core.drive_status.active_transfers.len() - 24;
                    core.drive_status.active_transfers.drain(0..excess);
                }
            }
            core.bridge_status.drive_status = core.drive_status.clone();
            Some(DriveSseOutcome {
                drive_status: core.drive_status.clone(),
                notice: None,
            })
        }
        "drive_auth" => {
            if let Some(ds_val) = inner.get("driveStatus") {
                let parsed = parse_drive_status_snapshot(Some(ds_val));
                core.drive_status = parsed.clone();
                core.bridge_status.drive_status = parsed;
            }
            let auth_ev = inner.get("event").and_then(Value::as_str).unwrap_or("");
            let notice = match auth_ev {
                "connected" => {
                    let who = core
                        .drive_status
                        .account_email
                        .as_deref()
                        .unwrap_or("Google Drive");
                    Some((
                        core.push_notice(NoticeItem::simple(
                            "system",
                            "success",
                            "Google Drive conectado",
                            format!("Conta conectada ({who}) via {}.", core.drive_status.backend),
                        )),
                        true,
                    ))
                }
                "disconnected" => Some((
                    core.push_notice(NoticeItem::simple(
                        "system",
                        "info",
                        "Google Drive desconectado",
                        "Credenciais removidas desta estação.",
                    )),
                    false,
                )),
                "error" => {
                    let err_msg = inner
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("Falha na autenticação OAuth do Google Drive.");
                    Some((
                        core.push_notice(NoticeItem::simple(
                            "system",
                            "error",
                            "Falha ao conectar Google Drive",
                            err_msg,
                        )),
                        true,
                    ))
                }
                _ => None,
            };
            Some(DriveSseOutcome {
                drive_status: core.drive_status.clone(),
                notice,
            })
        }
        "colab_job" => {
            if let Some(jobs_val) = inner.get("watchedJobs") {
                if let Ok(jobs) = serde_json::from_value::<Vec<ColabWatchJobItem>>(jobs_val.clone()) {
                    core.drive_status.watched_jobs = jobs;
                }
            } else if let Some(job_val) = inner.get("job") {
                if let Ok(job) = serde_json::from_value::<ColabWatchJobItem>(job_val.clone()) {
                    if let Some(existing) = core
                        .drive_status
                        .watched_jobs
                        .iter_mut()
                        .find(|j| j.id == job.id)
                    {
                        *existing = job;
                    } else {
                        core.drive_status.watched_jobs.insert(0, job);
                    }
                }
            }
            core.bridge_status.drive_status = core.drive_status.clone();
            let job_obj = inner.get("job");
            let job_status = job_obj
                .and_then(|j| j.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let repo_name = job_obj
                .and_then(|j| j.get("repoName"))
                .and_then(Value::as_str)
                .unwrap_or("repositório");
            let local_dest = job_obj
                .and_then(|j| j.get("localDestPath"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let notice = match job_status {
                "completed" => {
                    let mut n = NoticeItem::simple(
                        "system",
                        "success",
                        format!("Colab baixado automaticamente · {repo_name}"),
                        format!("Arquivo salvo e verificado em {local_dest}."),
                    );
                    n.repo_name = Some(repo_name.to_string());
                    Some((core.push_notice(n), true))
                }
                "failed" => {
                    let err_msg = job_obj
                        .and_then(|j| j.get("error"))
                        .and_then(Value::as_str)
                        .unwrap_or("Erro ao baixar saída do Colab.");
                    let mut n = NoticeItem::simple(
                        "system",
                        "error",
                        format!("Falha no download do Colab · {repo_name}"),
                        err_msg,
                    );
                    n.repo_name = Some(repo_name.to_string());
                    Some((core.push_notice(n), true))
                }
                _ => None,
            };
            Some(DriveSseOutcome {
                drive_status: core.drive_status.clone(),
                notice,
            })
        }
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_sse_frame(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
    services: &ServiceManager,
    persister: &WorkspacePersister,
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
                    Some((
                        json!({
                            "bridgeStatus": guard.bridge_status,
                            "driveStatus": guard.drive_status,
                            "nb3Status": guard.nb3_status,
                            "cycles": guard.cycles,
                            "repos": guard.repos,
                        }),
                        if inner.get("driveStatus").map(|v| !v.is_null()).unwrap_or(false) {
                            Some(guard.drive_status.clone())
                        } else {
                            None
                        },
                        if inner.get("nb3Status").map(|v| !v.is_null()).unwrap_or(false) {
                            guard.nb3_status.clone()
                        } else {
                            None
                        },
                    ))
                } else {
                    None
                };
                (payload, outcome.notice, heal)
            };
            if let Some((payload, maybe_drive, maybe_nb3)) = bridge_payload {
                let _ = app.emit("agy:bridge-updated", payload);
                if let Some(ds) = maybe_drive {
                    let _ = app.emit("agy:drive-updated", &ds);
                }
                if let Some(nb3) = maybe_nb3 {
                    let _ = app.emit("agy:nb3-updated", &nb3);
                }
            }
            if matches!(event_name, "bridge_hello" | "hello") {
                spawn_push_desktop_tab_state(core.clone(), http.clone(), true);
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
            refresh_bridge_status_and_watchdog(app, core, services, persister, http, cfg).await;
        }
        "mcp_health_changed" => {
            let warm = inner
                .get("connectorWarm")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let err_msg = inner
                .get("lastMcpError")
                .and_then(|e| {
                    e.as_str()
                        .or_else(|| e.get("reason").and_then(Value::as_str))
                        .or_else(|| e.get("message").and_then(Value::as_str))
                })
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let (bridge_payload, notice, muted) = {
                let mut guard = core.write().await;
                guard.mcp_telemetry.connector_warm = warm;
                guard.bridge_status.connector_warm = warm;
                if warm {
                    guard.mcp_self_heal_attempted.clear();
                }
                let n = err_msg.map(|msg| {
                    guard.push_notice(NoticeItem::simple(
                        "system",
                        "warn",
                        "Conector MCP reportou erro",
                        msg,
                    ))
                });
                (
                    json!({
                        "bridgeStatus": guard.bridge_status,
                        "driveStatus": guard.drive_status,
                        "nb3Status": guard.nb3_status,
                        "cycles": guard.cycles,
                        "repos": guard.repos,
                    }),
                    n,
                    guard.muted,
                )
            };
            let _ = app.emit("agy:bridge-updated", bridge_payload);
            if let Some(n) = notice {
                emit_notice_and_maybe_toast(app, &n, muted, false);
            }
        }
        "drive_transfer" | "drive_auth" | "colab_job" => {
            let (outcome, muted) = {
                let mut guard = core.write().await;
                let out = apply_drive_sse_event(&mut guard, event_name, &val);
                (out, guard.muted)
            };
            if let Some(out) = outcome {
                let _ = app.emit("agy:drive-updated", &out.drive_status);
                if let Some((notice, should_toast)) = out.notice {
                    emit_notice_and_maybe_toast(app, &notice, muted, should_toast);
                }
            }
        }
        "nb3_job" | "nb3_batch" | "nb3_quota" | "nb3_batch_ready" | "nb3_item_ready" => {
            let embedded_status = inner
                .get("nb3Status")
                .or_else(|| {
                    inner
                        .get("status")
                        .filter(|v| v.is_object() && v.get("counts").is_some())
                })
                .filter(|v| !v.is_null())
                .cloned();

            let refreshed_status = if let Some(st) = embedded_status {
                Some(st)
            } else {
                let status_url = format!("{}/bridge/nb3/status", cfg.base_url);
                match apply_bridge_headers(http.get(&status_url), cfg)
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        resp.json::<Value>().await.ok().map(|v| {
                            v.get("status")
                                .filter(|s| s.is_object())
                                .cloned()
                                .unwrap_or(v)
                        })
                    }
                    _ => None,
                }
            };

            if let Some(ref st) = refreshed_status {
                let mut guard = core.write().await;
                guard.nb3_status = Some(st.clone());
                guard.bridge_status.nb3_status = Some(st.clone());
                let _ = app.emit("agy:nb3-updated", st);
            }

            if event_name == "nb3_quota" {
                let paused = inner
                    .get("paused")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if paused {
                    let reason = inner
                        .get("pauseReason")
                        .and_then(Value::as_str)
                        .unwrap_or("Limite de cota NB3 atingido");
                    let resume_at = inner
                        .get("resumeAt")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let detail = if resume_at.is_empty() {
                        reason.to_string()
                    } else {
                        format!("{reason} (retoma em {resume_at})")
                    };
                    let (notice, muted) = {
                        let mut guard = core.write().await;
                        let n = guard.push_notice(NoticeItem::simple(
                            "quota",
                            "warn",
                            "Fila NB3 pausada por cota",
                            detail,
                        ));
                        (n, guard.muted)
                    };
                    emit_notice_and_maybe_toast(app, &notice, muted, true);
                }
            } else if matches!(event_name, "nb3_batch_ready" | "nb3_item_ready") {
                let source_session = inner.get("sourceSession");
                let source_tab_label = inner
                    .get("sourceTabLabel")
                    .or_else(|| source_session.and_then(|s| s.get("tabLabel")))
                    .and_then(Value::as_str);
                let source_chat_id = inner
                    .get("chatId")
                    .or_else(|| source_session.and_then(|s| s.get("chatId")))
                    .and_then(Value::as_str);
                let repo = inner
                    .get("boundRepo")
                    .or_else(|| inner.get("repo"))
                    .or_else(|| source_session.and_then(|s| s.get("repoPath")))
                    .and_then(Value::as_str);
                let auto_wake = inner
                    .get("autoWake")
                    .or_else(|| source_session.and_then(|s| s.get("autoWake")))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let manifest_path = inner
                    .get("manifestPath")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let delivered_path = inner
                    .get("deliveredPath")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let label = inner
                    .get("label")
                    .or_else(|| inner.get("batchId"))
                    .or_else(|| inner.get("itemId"))
                    .and_then(Value::as_str)
                    .unwrap_or("NB3");
                let summary = inner
                    .get("summary")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        if !manifest_path.is_empty() {
                            format!("Entregue em {manifest_path}")
                        } else if !delivered_path.is_empty() {
                            format!("Entregue em {delivered_path}")
                        } else {
                            "Processamento NB3 concluído e verificado.".into()
                        }
                    });

                let (notice, muted, matched_tab_label) = {
                    let mut guard = core.write().await;
                    let matched =
                        find_gemini_tab_for_nb3(&guard.tabs, source_tab_label, source_chat_id, repo)
                            .map(|t| t.label.clone());
                    let title = if event_name == "nb3_batch_ready" {
                        format!("Lote NB3 pronto · {label}")
                    } else {
                        format!("Imagem NB3 pronta · {label}")
                    };
                    let mut n = NoticeItem::simple("system", "success", title, summary.clone());
                    n.tab_label = matched.clone();
                    n.repo_name = repo.map(str::to_string);
                    (guard.push_notice(n), guard.muted, matched)
                };
                emit_notice_and_maybe_toast(app, &notice, muted, true);

                if auto_wake {
                    if let Some(tab_label) = matched_tab_label {
                        let app_c = app.clone();
                        let core_c = core.clone();
                        let pers_c = persister.clone();
                        let http_c = http.clone();
                        let label_owned = label.to_string();
                        let manifest_owned = manifest_path.to_string();
                        let delivered_owned = delivered_path.to_string();
                        let summary_owned = summary.clone();
                        tauri::async_runtime::spawn(async move {
                            let mut prompt = format!(
                                "NB3 queue delivery completed ({label_owned}): {summary_owned}."
                            );
                            if !manifest_owned.is_empty() {
                                prompt.push_str(&format!(
                                    " Verify the delivered files listed in manifest `{manifest_owned}` and continue the workflow."
                                ));
                            } else if !delivered_owned.is_empty() {
                                prompt.push_str(&format!(
                                    " Verify `{delivered_owned}` and continue the workflow."
                                ));
                            }
                            let req = DecisionActuationRequest {
                                mode: "composer_prompt".into(),
                                option_indices: vec![],
                                option_labels: vec![],
                                free_text: String::new(),
                                prompt_text: prompt,
                                ensure_mention: true,
                                force: true,
                                delivery_id: None,
                                max_retries: Some(3),
                                image_attachment: None,
                            };
                            let _ = deliver_prompt_with_core(
                                &app_c,
                                &core_c,
                                &pers_c,
                                &http_c,
                                &tab_label,
                                req,
                                false,
                                Some(format!("nb3_ready:{label_owned}")),
                                &format!("Entrega NB3 {label_owned}"),
                                true,
                            )
                            .await;
                        });
                    }
                }
            }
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
            let (tele, new_records, returned_tailer) = match tokio::task::spawn_blocking(move || {
                let tele = collect_toolkit_telemetry(
                    toolkit_data_dir().as_deref(),
                    fila_build_dir().as_deref(),
                );
                let new_records = tailer
                    .as_mut()
                    .map(ActivityTailer::poll_new)
                    .unwrap_or_default();
                (tele, new_records, tailer)
            })
            .await
            {
                Ok(res) => res,
                Err(_) => {
                    tailer =
                        toolkit_data_dir().map(|d| ActivityTailer::new(d.join("activity.jsonl")));
                    continue;
                }
            };
            tailer = returned_tailer;
            let queue_events = queue_diff.diff(&tele.active_jobs);

            let mut notices_to_emit = Vec::new();
            {
                let mut guard = core.write().await;
                guard.toolkit = tele.clone();

                for (sev, title, detail) in queue_events {
                    notices_to_emit.push(guard.push_notice(NoticeItem::simple(
                        "queue", &sev, title, detail,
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
            "approved" | "stopped" | "failed" | "rejected" | "superseded"
        )
}

/// Pure eligibility predicate for Smart Idle RAM Guard.
/// Returns `true` only when `tab` is a non-visible idle Gemini tab that has no pending/streaming
/// interaction and is not linked to any active/non-terminal Carbon Loop cycle.
/// `TabKind::Colab` is explicitly immune so live Colab runtimes are never auto-hibernated.
pub fn is_tab_eligible_for_ram_guard(
    tab: &TabEntry,
    active: Option<&str>,
    effective_secondary: Option<&str>,
    cycles: &[CycleSummary],
    idle_threshold_secs: u64,
    now_secs: u64,
) -> bool {
    if idle_threshold_secs == 0 || tab.kind == TabKind::Colab || tab.kind != TabKind::Gemini || tab.hibernated {
        return false;
    }
    if active == Some(tab.label.as_str()) || effective_secondary == Some(tab.label.as_str()) {
        return false;
    }
    if matches!(
        tab.status,
        TabStatus::Streaming
            | TabStatus::WaitingDecision
            | TabStatus::WaitingQuestion
            | TabStatus::WaitingPermission
    ) || tab.active_decision_card.is_some()
        || tab.pending_question.is_some()
        || tab.pending_permission.is_some()
        || is_telemetry_actively_streaming(tab)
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
    http: reqwest::Client,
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
                        TabStatus::Streaming
                            | TabStatus::WaitingDecision
                            | TabStatus::WaitingQuestion
                            | TabStatus::WaitingPermission
                    ) || tab.active_decision_card.is_some()
                        || tab.pending_question.is_some()
                        || tab.pending_permission.is_some()
                        || is_telemetry_actively_streaming(tab)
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
                    guard.refresh_cycle_links();
                    Some((
                        guard.tabs.clone(),
                        guard.cycles.clone(),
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

            if let Some((tabs_snap, cycles_snap, active_snap, split_en, sec_snap, split_r, layout_after)) =
                maybe_snapshot
            {
                for label in &hibernated_labels {
                    close_child_webview(&app, label);
                }
                apply_layout(&app, &layout_after);
                emit_tabs_and_cycles_event(
                    &app,
                    &tabs_snap,
                    &cycles_snap,
                    &active_snap,
                    split_en,
                    &sec_snap,
                    split_r,
                );
                for n in &notices_to_emit {
                    let _ = app.emit("agy:notice", n);
                }
                persister.request(true);
                spawn_push_desktop_tab_state(core.clone(), http.clone(), false);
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
        let (primary_tab, secondary_tab, want_dock_toolkit) = {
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
            let tk_in_stage = primary.as_ref().map(|t| t.label.as_str()) == Some("toolkit-monitor")
                || secondary.as_ref().map(|t| t.label.as_str()) == Some("toolkit-monitor");
            let want_dock_tk = guard.dock_tab == "toolkit" && !tk_in_stage;
            (primary, secondary, want_dock_tk)
        };

        if primary_tab.is_none() && secondary_tab.is_none() && !want_dock_toolkit {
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

        if want_dock_toolkit && app.get_webview("toolkit-monitor").is_none() {
            if let Ok(host_url) = services
                .ensure_toolkit_dashboard_server(TOOLKIT_HOST_PORT)
                .await
            {
                let (still_want, layout_now) = {
                    let guard = core.read().await;
                    let tk_in_stage = guard.active_tab_label.as_deref()
                        == Some("toolkit-monitor")
                        || (guard.effective_split()
                            && guard.secondary_tab_label.as_deref() == Some("toolkit-monitor"));
                    (guard.dock_tab == "toolkit" && !tk_in_stage, guard.layout_state())
                };
                if still_want {
                    if let Ok(dock_bounds) =
                        resolve_dock_toolkit_bounds(&app, layout_now.dock_width)
                    {
                        if open_or_focus_child_webview_in_bounds(
                            &app,
                            "toolkit-monitor",
                            TabKind::AgyToolkit,
                            &host_url,
                            dock_bounds,
                            layout_now.overlay_open,
                            None,
                        )
                        .is_ok()
                        {
                            apply_layout(&app, &layout_now);
                        }
                    }
                }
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
    let last_win_maximized = Arc::new(AtomicI8::new(-1));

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
            open_colab_tab,
            open_antigravity_tab,
            open_toolkit_tab,
            open_usage_popup,
            close_usage_popup,
            reposition_usage_popup,
            open_usage_panel_tab,
            open_plugin_panel_tab,
            switch_tab,
            set_split_view,
            set_split_ratio,
            swap_split_panes,
            update_gemini_tab_meta,
            reorder_tabs,
            hibernate_tab,
            wake_tab,
            close_tab,
            set_dock_width,
            set_dock_tab,
            set_gemini_tab_pinned,
            set_overlay_open,
            set_notifications_muted,
            set_ram_guard_minutes,
            open_local_path,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_start_dragging,
            window_is_maximized,
            actuate_gemini_decision,
            gemini_dom_event,
            colab_dom_event,
            get_drive_status,
            configure_drive,
            start_drive_oauth,
            disconnect_drive,
            list_drive_files,
            drive_upload_file,
            drive_download_file,
            manage_colab_watch_job,
            get_nb3_status,
            enqueue_nb3_item,
            manage_nb3_queue,
            update_host_config,
            control_cycle,
            continue_cycle,
            gemini_quick_action,
            spawn_handoff_gemini_tab,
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
            // Clear any prior toolkit manual-stop sentinel on fresh Desktop launch so Local Mode starts normally.
            let _ = clear_carbon_user_stopped();
            persister_setup.spawn_loop();
            spawn_startup_workspace_restore(
                handle.clone(),
                core_setup.clone(),
                services_setup.clone(),
                persister_setup.clone(),
            );
            spawn_ram_guard_loop(
                handle.clone(),
                core_setup.clone(),
                persister_setup.clone(),
                http_setup.clone(),
            );
            spawn_delivery_sweep_loop(
                handle.clone(),
                core_setup.clone(),
                persister_setup.clone(),
                http_setup.clone(),
            );
            spawn_bridge_sse_loop(
                handle.clone(),
                core_setup.clone(),
                services_setup.clone(),
                persister_setup,
                http_setup,
                host_rx,
            );
            spawn_hub_supervisor_loop(handle.clone(), core_setup.clone(), services_setup);
            spawn_toolkit_telemetry_loop(handle.clone(), core_setup.clone());
            spawn_usage_monitor_loop(handle, core_setup);
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() == "main" {
                if let WindowEvent::Moved(_) = event {
                    let app_handle = window.app_handle().clone();
                    let core_ref = core_resize.clone();
                    tauri::async_runtime::spawn(async move {
                        let was_open = {
                            let mut guard = core_ref.write().await;
                            let prev = guard.usage_popup_open;
                            if prev {
                                guard.usage_popup_open = false;
                                guard.usage_popup_bounds = None;
                            }
                            prev
                        };
                        if was_open {
                            record_usage_popup_hidden_now();
                            park_usage_popup_webview(&app_handle);
                            let _ = app_handle.emit("agy:state-sync", json!({ "usagePopupOpen": false }));
                        }
                    });
                }
                if let WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } = event {
                    let maximized = window.is_maximized().unwrap_or(false);
                    let next_flag = if maximized { 1i8 } else { 0i8 };
                    let prev_flag = last_win_maximized.swap(next_flag, Ordering::AcqRel);
                    let app_handle = window.app_handle().clone();
                    if prev_flag != next_flag {
                        let _ = app_handle.emit("agy:window-state", json!({ "maximized": maximized }));
                    }
                    let core_ref = core_resize.clone();
                    tauri::async_runtime::spawn(async move {
                        let (was_open, layout) = {
                            let mut guard = core_ref.write().await;
                            let prev = guard.usage_popup_open;
                            if prev {
                                guard.usage_popup_open = false;
                                guard.usage_popup_bounds = None;
                                record_usage_popup_hidden_now();
                            }
                            (prev, guard.layout_state())
                        };
                        apply_layout(&app_handle, &layout);
                        if was_open {
                            let _ = app_handle.emit("agy:state-sync", json!({ "usagePopupOpen": false }));
                        }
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
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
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
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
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
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            plugin_slug: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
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
            dock_tab: "toolkit".into(),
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
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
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
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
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
                progress_pct: None,
                stage_label: None,
                linked_tab_label: None,
                linked_tab_title: None,
                linked_tab_status: None,
                linked_tab_hibernated: false,
                linked_tab_question: None,
            linked_tab_permission: None,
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

        // Non-Gemini / Colab / already hibernated / visible primary / visible secondary spared
        let mut hub = mk_tab("agy-hub");
        hub.kind = TabKind::AgyHub;
        assert!(!is_tab_eligible_for_ram_guard(&hub, None, None, &[], threshold, now));

        let mut colab = mk_tab("colab-1");
        colab.kind = TabKind::Colab;
        colab.url = "https://colab.research.google.com/drive/1AbCdEfGhIjKlMn".into();
        assert!(!is_tab_eligible_for_ram_guard(&colab, None, None, &[], threshold, now));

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
        assert!(is_allowed_child_hotkey_webview("colab-1"));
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
                repo_binding_source: None,
                auto_continue: false,
            pinned_as_tab: false,
                status: TabStatus::Idle,
                hibernated: false,
                user_typing_active: false,
                active_decision_card: None,
                pending_question: None,
            pending_permission: None,
                live_telemetry: None,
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
                repo_binding_source: None,
                auto_continue: false,
            pinned_as_tab: false,
                status: TabStatus::Hibernated,
                hibernated: true,
                user_typing_active: false,
                active_decision_card: None,
                pending_question: None,
            pending_permission: None,
                live_telemetry: None,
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
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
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
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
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
                "colab_dom_event" => {
                    assert!(
                        head_body.contains("starts_with(\"colab-\")"),
                        "colab_dom_event must guard caller prefix"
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
        assert!(audited_commands.contains(&"open_colab_tab".to_string()));
        assert!(audited_commands.contains(&"colab_dom_event".to_string()));
        assert!(audited_commands.contains(&"get_drive_status".to_string()));
        assert!(audited_commands.contains(&"configure_drive".to_string()));
        assert!(audited_commands.contains(&"start_drive_oauth".to_string()));
        assert!(audited_commands.contains(&"disconnect_drive".to_string()));
        assert!(audited_commands.contains(&"list_drive_files".to_string()));
        assert!(audited_commands.contains(&"drive_upload_file".to_string()));
        assert!(audited_commands.contains(&"drive_download_file".to_string()));
        assert!(audited_commands.contains(&"manage_colab_watch_job".to_string()));
        assert!(audited_commands.contains(&"open_local_path".to_string()));
        assert!(audited_commands.contains(&"window_minimize".to_string()));
        assert!(audited_commands.contains(&"window_toggle_maximize".to_string()));
        assert!(audited_commands.contains(&"window_close".to_string()));
        assert!(audited_commands.contains(&"window_start_dragging".to_string()));
        assert!(audited_commands.contains(&"window_is_maximized".to_string()));
        assert!(audited_commands.len() >= 46);

        // Verify frameless main window config and default capability window permissions
        let tauri_conf_raw = include_str!("../tauri.conf.json");
        let tauri_conf: Value = serde_json::from_str(tauri_conf_raw).expect("valid tauri.conf.json");
        let main_win = &tauri_conf["app"]["windows"][0];
        assert_eq!(main_win.get("label").and_then(Value::as_str), Some("main"));
        assert_eq!(main_win.get("decorations").and_then(Value::as_bool), Some(false));
        assert_eq!(main_win.get("resizable").and_then(Value::as_bool), Some(true));

        let def_cap_raw = include_str!("../capabilities/default.json");
        let def_cap: Value = serde_json::from_str(def_cap_raw).expect("valid default.json");
        let def_perms: Vec<&str> = def_cap
            .get("permissions")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        // Window actions execute strictly via shell-guarded Rust commands (no over-scoped core:window:allow-* in shared default.json)
        for forbidden_perm in [
            "core:window:allow-start-dragging",
            "core:window:allow-minimize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-close",
            "core:window:allow-is-maximized",
        ] {
            assert!(
                !def_perms.contains(&forbidden_perm),
                "capabilities/default.json must not over-scope '{forbidden_perm}' to child webviews"
            );
        }

        // Verify least-privilege child-hotkeys capability JSON (colab-* isolated exclusively in colab-bridge.json)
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
        assert!(!urls.contains(&"https://colab.research.google.com/*"));
        let perms: Vec<&str> = cap
            .get("permissions")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(perms, vec!["core:default"]);

        // Verify least-privilege colab-bridge capability JSON
        let colab_cap_raw = include_str!("../capabilities/colab-bridge.json");
        let colab_cap: Value = serde_json::from_str(colab_cap_raw).expect("valid colab-bridge.json");
        assert_eq!(colab_cap.get("local").and_then(Value::as_bool), Some(false));
        let colab_webviews: Vec<&str> = colab_cap
            .get("webviews")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(colab_webviews, vec!["colab-*"]);
        let colab_urls: Vec<&str> = colab_cap
            .get("remote")
            .and_then(|r| r.get("urls"))
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(colab_urls.contains(&"https://colab.research.google.com/*"));
        assert!(colab_urls.contains(&"https://drive.google.com/*"));
    }

    #[test]
    fn validates_google_oauth_urls_and_handles_drive_sse_events() {
        assert!(validate_google_oauth_url(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=123&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive"
        ).is_ok());
        assert!(validate_google_oauth_url("http://accounts.google.com/o/oauth2/v2/auth").is_err());
        assert!(validate_google_oauth_url("https://evil.example.com/auth").is_err());
        assert!(validate_google_oauth_url("https://accounts.google.com/auth\"|calc").is_err());

        let mut core = CoreState::new(HostConfig::default());
        let tr_ev = json!({
            "data": {
                "transferId": "tr_abc",
                "direction": "upload",
                "fileName": "pack.zip",
                "repoName": "QuoVadis",
                "drivePath": "AGY-Colab/QuoVadis/pack.zip",
                "transferredBytes": 500,
                "totalBytes": 1000,
                "pct": 50.0,
                "bytesPerSec": 1000,
                "status": "running"
            }
        });
        let out1 = apply_drive_sse_event(&mut core, "drive_transfer", &tr_ev).unwrap();
        assert_eq!(out1.drive_status.active_transfers.len(), 1);
        assert_eq!(out1.drive_status.active_transfers[0].pct, 50.0);

        let auth_ev = json!({
            "data": {
                "event": "connected",
                "driveStatus": {
                    "connected": true,
                    "backend": "api",
                    "accountEmail": "jael@example.com",
                    "defaultFolder": "AGY-Colab",
                    "oauthConfigured": true
                }
            }
        });
        let out2 = apply_drive_sse_event(&mut core, "drive_auth", &auth_ev).unwrap();
        assert!(out2.drive_status.connected);
        assert_eq!(out2.drive_status.account_email.as_deref(), Some("jael@example.com"));
        let (notice, toast) = out2.notice.expect("connected notice");
        assert!(toast);
        assert!(notice.title.contains("Google Drive conectado"));

        let job_ev = json!({
            "data": {
                "action": "completed",
                "job": {
                    "id": "colab_99",
                    "repoName": "QuoVadis",
                    "repoPath": "c:\\src\\QuoVadis",
                    "drivePath": "AGY-Colab/QuoVadis/out.zip",
                    "localDestPath": "out/out.zip",
                    "status": "completed",
                    "bytes": 4096
                },
                "watchedJobs": [
                    {
                        "id": "colab_99",
                        "repoName": "QuoVadis",
                        "repoPath": "c:\\src\\QuoVadis",
                        "drivePath": "AGY-Colab/QuoVadis/out.zip",
                        "localDestPath": "out/out.zip",
                        "status": "completed",
                        "bytes": 4096
                    }
                ]
            }
        });
        let out3 = apply_drive_sse_event(&mut core, "colab_job", &job_ev).unwrap();
        assert_eq!(out3.drive_status.watched_jobs.len(), 1);
        let (job_notice, job_toast) = out3.notice.expect("job completed notice");
        assert!(job_toast);
        assert!(job_notice.title.contains("Colab baixado automaticamente"));
    }

    #[test]
    fn persisted_workspace_roundtrips_colab_tab_and_reuses_matching_notebook_url() {
        let parsed = validate_colab_url("https://colab.research.google.com/drive/1AbCdEfGhIjKlMn").unwrap();
        let tab = TabEntry {
            label: "colab-5".into(),
            kind: TabKind::Colab,
            title: "Upscale.ipynb".into(),
            custom_title: false,
            detected_title: Some("Upscale.ipynb".into()),
            url: parsed.to_string(),
            chat_id: Some("1AbCdEfGhIjKlMn".into()),
            bound_repo: Some("QuoVadis".into()),
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 1000,
            plugin_slug: None,
        };
        let tabs_arr = [tab.clone()];
        let found = find_matching_colab_tab(&tabs_arr, &parsed);
        assert_eq!(found.map(|t| t.label.as_str()), Some("colab-5"));

        // Root Colab URL should not match a notebook tab
        let root_url = validate_colab_url("https://colab.research.google.com/").unwrap();
        assert!(find_matching_colab_tab(&tabs_arr, &root_url).is_none());

        // Persisted workspace keeps TabKind::Colab and lazily hibernates background Colab tab
        let ws = PersistedWorkspaceState {
            version: WORKSPACE_STATE_VERSION,
            tabs: vec![
                PersistedTabRecord {
                    label: "gemini-1".into(),
                    kind: TabKind::Gemini,
                    title: "Gemini".into(),
                    custom_title: false,
                    detected_title: None,
                    url: "https://gemini.google.com/app".into(),
                    chat_id: None,
                    bound_repo: None,
                    repo_binding_source: None,
                    auto_continue: false,
            pinned_as_tab: false,
                    plugin_slug: None,
                    mentioned_cycle_ids: vec![],
                    mentioned_conversation_ids: vec![],
                    hibernated: false,
                    last_active_unix_secs: 1000,
                    updated_at: now_iso_utc(),
                },
                PersistedTabRecord {
                    label: "colab-5".into(),
                    kind: TabKind::Colab,
                    title: "Upscale.ipynb".into(),
                    custom_title: false,
                    detected_title: Some("Upscale.ipynb".into()),
                    url: "https://colab.research.google.com/drive/1AbCdEfGhIjKlMn".into(),
                    chat_id: Some("1AbCdEfGhIjKlMn".into()),
                    bound_repo: Some("QuoVadis".into()),
                    repo_binding_source: None,
                    auto_continue: false,
            pinned_as_tab: false,
                    plugin_slug: None,
                    mentioned_cycle_ids: vec![],
                    mentioned_conversation_ids: vec![],
                    hibernated: false,
                    last_active_unix_secs: 1000,
                    updated_at: now_iso_utc(),
                },
            ],
            active_tab_label: Some("gemini-1".into()),
            split_enabled: false,
            secondary_tab_label: None,
            split_ratio: DEFAULT_SPLIT_RATIO,
            dock_width: DEFAULT_DOCK_WIDTH,
            dock_tab: default_dock_tab(),
            muted: false,
            ram_guard_minutes: DEFAULT_RAM_GUARD_MINUTES,
        };
        let sanitized = sanitize_persisted_workspace(ws);
        assert_eq!(sanitized.tabs.len(), 2);
        assert_eq!(sanitized.tabs[1].kind, TabKind::Colab);
        assert!(sanitized.tabs[1].hibernated, "background Colab tab restores lazily at 0 RAM");

        // Persisted TabKind::Colab with forged non-Colab URL must be stripped by sanitize_persisted_workspace
        let forged_ws = PersistedWorkspaceState {
            version: WORKSPACE_STATE_VERSION,
            tabs: vec![PersistedTabRecord {
                label: "colab-evil".into(),
                kind: TabKind::Colab,
                title: "Evil".into(),
                custom_title: false,
                detected_title: None,
                url: "https://evil.example.com/phish".into(),
                chat_id: None,
                bound_repo: None,
                repo_binding_source: None,
                auto_continue: false,
            pinned_as_tab: false,
                plugin_slug: None,
                mentioned_cycle_ids: vec![],
                mentioned_conversation_ids: vec![],
                hibernated: false,
                last_active_unix_secs: 1000,
                updated_at: now_iso_utc(),
            }],
            active_tab_label: Some("colab-evil".into()),
            split_enabled: false,
            secondary_tab_label: None,
            split_ratio: DEFAULT_SPLIT_RATIO,
            dock_width: DEFAULT_DOCK_WIDTH,
            dock_tab: default_dock_tab(),
            muted: false,
            ram_guard_minutes: DEFAULT_RAM_GUARD_MINUTES,
        };
        assert!(sanitize_persisted_workspace(forged_ws).tabs.is_empty());
    }

    #[test]
    fn dock_tab_and_pinned_gemini_tab_persistence_round_trip() {
        assert_eq!(normalize_dock_tab("toolkit"), "toolkit");
        assert_eq!(normalize_dock_tab(" TOOLKIT "), "toolkit");
        assert_eq!(normalize_dock_tab("central"), "central");
        assert_eq!(normalize_dock_tab("invalid"), "central");

        let mut ws = PersistedWorkspaceState::default();
        ws.dock_tab = "TOOLKIT".into();
        ws.tabs.push(PersistedTabRecord {
            label: "gemini-pin-1".into(),
            kind: TabKind::Gemini,
            title: "Pinned Chat".into(),
            custom_title: true,
            detected_title: None,
            url: "https://gemini.google.com/app/pin1".into(),
            chat_id: None,
            bound_repo: Some("Agy-gemini-orchestrator".into()),
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: true,
            plugin_slug: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            hibernated: false,
            last_active_unix_secs: 1000,
            updated_at: now_iso_utc(),
        });
        ws.active_tab_label = Some("gemini-pin-1".into());

        let sanitized = sanitize_persisted_workspace(ws);
        assert_eq!(sanitized.dock_tab, "toolkit");
        assert!(sanitized.tabs[0].pinned_as_tab);

        let core = CoreState::from_persisted(HostConfig::default(), Some(sanitized), 10_000);
        assert_eq!(core.dock_tab, "toolkit");
        assert!(core.tabs[0].pinned_as_tab);

        let persisted_back = core.to_persisted_workspace();
        assert_eq!(persisted_back.dock_tab, "toolkit");
        assert!(persisted_back.tabs[0].pinned_as_tab);
    }

    #[test]
    fn ram_guard_spares_waiting_question_and_ignores_superseded_cycles() {
        let mut q_tab = TabEntry {
            label: "gemini-q".into(),
            kind: TabKind::Gemini,
            title: "Gemini Q".into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app/q1".into(),
            chat_id: Some("q1".into()),
            bound_repo: Some("Prisma".into()),
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::WaitingQuestion,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 100,
            plugin_slug: None,
        };
        assert!(!is_tab_eligible_for_ram_guard(
            &q_tab,
            Some("gemini-other"),
            None,
            &[],
            600,
            2000
        ));

        // Even if status is Idle, a non-null pending_question protects the tab
        q_tab.status = TabStatus::Idle;
        q_tab.pending_question = Some(PendingQuestionPayload {
            kind: "clarification".into(),
            question_text: "Qual branch devo usar?".into(),
            confidence: "high".into(),
            matched_rule: Some("clarification_prompt".into()),
            turn_hash: "th_1".into(),
            detected_at: None,
        });
        assert!(!is_tab_eligible_for_ram_guard(
            &q_tab,
            Some("gemini-other"),
            None,
            &[],
            600,
            2000
        ));

        // Once question clears, a superseded cycle does NOT block RAM Guard
        q_tab.pending_question = None;
        q_tab.mentioned_cycle_ids = vec!["cyc_old_superseded".into()];
        let superseded = CycleSummary {
            id: "cyc_old_superseded".into(),
            title: "Old".into(),
            repo_name: "Prisma".into(),
            repo_path: r"c:\src\Prisma".into(),
            status: "superseded".into(),
            iteration: 1,
            max_iterations: 2,
            executor_model: None,
            updated_at: None,
            conversation_id: None,
            conversation_ids: vec![],
            antigravity_running: false,
            latest_step: None,
            diff_stat_short: None,
            duration_ms: None,
            combined_total_tokens: None,
            visual_artifacts: vec![],
            progress_pct: None,
            stage_label: Some("Substituído".into()),
            linked_tab_label: None,
            linked_tab_title: None,
            linked_tab_status: None,
            linked_tab_hibernated: false,
            linked_tab_question: None,
            linked_tab_permission: None,
        };
        assert!(is_tab_eligible_for_ram_guard(
            &q_tab,
            Some("gemini-other"),
            None,
            &[superseded],
            600,
            2000
        ));
    }

    #[test]
    fn persisted_workspace_preserves_mentioned_cycle_and_conversation_ids_for_hibernated_tabs() {
        let mut core = CoreState::new(HostConfig::default());
        core.tabs.push(TabEntry {
            label: "gemini-1".into(),
            kind: TabKind::Gemini,
            title: "Active".into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app/a1".into(),
            chat_id: Some("a1".into()),
            bound_repo: Some("RepoA".into()),
            repo_binding_source: Some("manual".into()),
            auto_continue: true,
                pinned_as_tab: false,
            status: TabStatus::Idle,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
            mentioned_cycle_ids: vec!["cyc_a1".into()],
            mentioned_conversation_ids: vec!["11111111-1111-1111-1111-111111111111".into()],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 1000,
            plugin_slug: None,
        });
        core.tabs.push(TabEntry {
            label: "gemini-2".into(),
            kind: TabKind::Gemini,
            title: "Bg Hibernated".into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app/b2".into(),
            chat_id: Some("b2".into()),
            bound_repo: None,
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Hibernated,
            hibernated: true,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
            mentioned_cycle_ids: vec!["cyc_b2_old".into(), "cyc_b2_new".into()],
            mentioned_conversation_ids: vec!["22222222-2222-2222-2222-222222222222".into()],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 900,
            plugin_slug: None,
        });
        core.active_tab_label = Some("gemini-1".into());

        let persisted = core.to_persisted_workspace();
        let restored = CoreState::from_persisted(HostConfig::default(), Some(persisted), 2000);
        assert!(restored.tabs[1].hibernated);
        assert_eq!(
            restored.tabs[1].mentioned_cycle_ids,
            vec!["cyc_b2_old".to_string(), "cyc_b2_new".to_string()]
        );
        assert_eq!(
            restored.tabs[1].mentioned_conversation_ids,
            vec!["22222222-2222-2222-2222-222222222222".to_string()]
        );
    }

    #[test]
    fn parses_pending_question_and_finds_nb3_target_tab_and_telemetry_nb3_status() {
        let parsed = parse_pending_question(Some(&json!({
            "kind": "clarification",
            "questionText": "   Qual resolução você prefere?  ",
            "confidence": "high",
            "matchedRule": "clarification_prompt",
            "turnHash": "deadbeef"
        })))
        .expect("valid pending question");
        assert_eq!(parsed.question_text, "Qual resolução você prefere?");
        assert_eq!(parsed.turn_hash, "deadbeef");
        assert!(parse_pending_question(Some(&json!({ "questionText": "   " }))).is_none());

        let mut core = CoreState::new(HostConfig::default());
        let hello = json!({
            "type": "bridge_hello",
            "data": {
                "nb3Status": {
                    "running": true,
                    "counts": { "queued": 3, "running": 1, "completed": 5, "total": 9 }
                }
            }
        });
        let out = apply_sse_telemetry_frame(&mut core, "bridge_hello", &hello, 1000);
        assert!(out.emit_bridge_update);
        assert_eq!(
            core.nb3_status
                .as_ref()
                .and_then(|v| v.get("counts"))
                .and_then(|c| c.get("queued"))
                .and_then(Value::as_u64),
            Some(3)
        );

        let tabs = vec![TabEntry {
            label: "gemini-nb3".into(),
            kind: TabKind::Gemini,
            title: "Upscale Chat".into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app/nb3chat".into(),
            chat_id: Some("nb3chat".into()),
            bound_repo: Some("ShadowHearts".into()),
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status: TabStatus::Hibernated,
            hibernated: true,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 500,
            plugin_slug: None,
        }];
        assert_eq!(
            find_gemini_tab_for_nb3(&tabs, Some("gemini-nb3"), None, None).map(|t| t.label.as_str()),
            Some("gemini-nb3")
        );
        assert_eq!(
            find_gemini_tab_for_nb3(&tabs, None, Some("nb3chat"), None).map(|t| t.label.as_str()),
            Some("gemini-nb3")
        );
        assert_eq!(
            find_gemini_tab_for_nb3(&tabs, None, None, Some(r"C:\src\ShadowHearts")).map(|t| t.label.as_str()),
            Some("gemini-nb3")
        );
    }

    #[test]
    fn parses_file_uris_and_windows_paths_with_security_hardening() {
        // Standard file:/// URI with percent-encoded spaces, UTF-8, and fragment
        let parsed = parse_open_target(
            "file:///C:/Users/Jael/My%20Docs/relat%C3%B3rio%20final.html#sec-2",
        )
        .expect("valid file URI");
        assert_eq!(
            parsed,
            ParsedOpenTarget::LocalPath {
                path: PathBuf::from(r"C:\Users\Jael\My Docs\relatório final.html"),
                query: None,
                fragment: Some("sec-2".into()),
            }
        );

        // Two-slash file://C:/... and raw backslash file:///C:\... variants normalize cleanly
        let two_slash = parse_open_target("file://c:/src/demo/preview.htm?v=1").unwrap();
        assert_eq!(
            two_slash,
            ParsedOpenTarget::LocalPath {
                path: PathBuf::from(r"C:\src\demo\preview.htm"),
                query: Some("v=1".into()),
                fragment: None,
            }
        );
        let backslashes = parse_open_target(r"file:///C:\src\demo\shot.png").unwrap();
        assert_eq!(
            backslashes,
            ParsedOpenTarget::LocalPath {
                path: PathBuf::from(r"C:\src\demo\shot.png"),
                query: None,
                fragment: None,
            }
        );

        // Verbatim \\?\ prefix stripping and forward-slash Windows paths
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\C:\src\Agy-gemini-orchestrator\README.md"),
            r"C:\src\Agy-gemini-orchestrator\README.md"
        );
        let verbatim = parse_open_target(r"\\?\c:\Users\Jael\My Folder\report.html").unwrap();
        assert_eq!(
            verbatim,
            ParsedOpenTarget::LocalPath {
                path: PathBuf::from(r"C:\Users\Jael\My Folder\report.html"),
                query: None,
                fragment: None,
            }
        );
        let fwd = parse_open_target("c:/src//Agy/test/index.html").unwrap();
        assert_eq!(
            fwd,
            ParsedOpenTarget::LocalPath {
                path: PathBuf::from(r"C:\src\Agy\test\index.html"),
                query: None,
                fragment: None,
            }
        );

        // HTTP/HTTPS passthrough
        let https = parse_open_target("https://example.com/docs?q=1").unwrap();
        assert_eq!(
            https,
            ParsedOpenTarget::HttpUrl("https://example.com/docs?q=1".into())
        );

        // Reject null bytes, remote UNC/SMB hosts (including mixed-slash %5C bypasses), dangerous schemes, quotes, and relative paths
        for bad in [
            "",
            "   ",
            "file:///C:/foo%00bar.html",
            "file://evil.example.com/share/payload.exe",
            "file:///%5Cevil-server/share/a.html",
            "file:///%5C%5C%3F%5CUNC%5Cevil/share/a.html",
            "file:////evil-server/share/a.html",
            r"file:///\/evil-server/share/a.html",
            r"/\evil-server/share/a.html",
            r"\\evil-server\share\file.html",
            r"\\?\UNC\evil-server\share\file.html",
            "javascript:alert(1)",
            "ms-msdt:/id",
            "vbscript:msgbox(1)",
            "C:\\foo\\bad\"quote.txt",
            "C:\\foo\nbar.txt",
            "relative/path/file.html",
        ] {
            assert!(
                parse_open_target(bad).is_err(),
                "Expected parse_open_target to reject '{bad}'"
            );
        }
        #[cfg(target_os = "windows")]
        assert!(
            parse_open_target("file:///etc/passwd").is_err(),
            "Non-drive Unix file:// paths must be rejected on Windows"
        );
    }

    #[test]
    fn classifies_local_open_modes_and_parses_windows_browser_registry() {
        assert_eq!(
            classify_local_open_mode(Path::new(r"C:\out\report.html"), false, None).unwrap(),
            LocalOpenMode::Browser
        );
        assert_eq!(
            classify_local_open_mode(Path::new(r"C:\out\INDEX.HTM"), false, None).unwrap(),
            LocalOpenMode::Browser
        );
        assert_eq!(
            classify_local_open_mode(Path::new(r"C:\out\report.html"), false, Some("explorer"))
                .unwrap(),
            LocalOpenMode::ExplorerSelect
        );
        assert_eq!(
            classify_local_open_mode(Path::new(r"C:\out\sprite.png"), false, None).unwrap(),
            LocalOpenMode::ExplorerSelect
        );
        assert_eq!(
            classify_local_open_mode(Path::new(r"C:\out\manifest.json"), false, None).unwrap(),
            LocalOpenMode::ExplorerSelect
        );
        // Web-safe extensions allowed for explicit action="browser"
        for safe in [
            r"C:\out\preview.svg",
            r"C:\out\doc.pdf",
            r"C:\out\shot.png",
            r"C:\out\pic.jpeg",
            r"C:\out\log.txt",
            r"C:\out\data.json",
        ] {
            assert_eq!(
                classify_local_open_mode(Path::new(safe), false, Some("browser")).unwrap(),
                LocalOpenMode::Browser
            );
        }
        // Executable/script formats rejected for action="browser" (still safely highlight in Explorer when action=None)
        for dangerous in [
            r"C:\out\tool.exe",
            r"C:\out\run.bat",
            r"C:\out\run.cmd",
            r"C:\out\script.ps1",
            r"C:\out\setup.msi",
        ] {
            assert!(
                classify_local_open_mode(Path::new(dangerous), false, Some("browser")).is_err(),
                "Expected browser action to reject executable '{dangerous}'"
            );
            assert_eq!(
                classify_local_open_mode(Path::new(dangerous), false, None).unwrap(),
                LocalOpenMode::ExplorerSelect
            );
        }

        // DOM open_local_path gate rejects HttpUrl and enforces 400ms per-tab cooldown
        assert!(is_dom_open_local_path_allowed("file:///C:/out/report.html"));
        assert!(!is_dom_open_local_path_allowed("https://example.com/"));
        assert!(!is_dom_open_local_path_allowed("file:///%5Cevil-server/share/a.html"));
        let mut core = CoreState::new(HostConfig::default());
        assert!(core.allow_dom_open_local_path("gemini-1", 10_000));
        assert!(!core.allow_dom_open_local_path("gemini-1", 10_150));
        assert!(core.allow_dom_open_local_path("colab-1", 10_150));
        assert!(core.allow_dom_open_local_path("gemini-1", 10_400));
        assert_eq!(
            classify_local_open_mode(Path::new(r"C:\out\batch_dir"), true, None).unwrap(),
            LocalOpenMode::ExplorerOpen
        );
        assert_eq!(
            classify_local_open_mode(Path::new(r"C:\out\batch_dir"), true, Some("explorer"))
                .unwrap(),
            LocalOpenMode::ExplorerOpen
        );
        assert!(
            classify_local_open_mode(Path::new(r"C:\out\a.txt"), false, Some("shell")).is_err()
        );

        // Localized Windows reg.exe outputs (PT-BR `(padrão)` and EN `(Default)` and `ProgId`)
        let reg_progid = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice\r\n    ProgId    REG_SZ    ChromeHTML\r\n";
        assert_eq!(
            parse_reg_query_value(reg_progid).as_deref(),
            Some("ChromeHTML")
        );

        let reg_cmd_pt = "\r\nHKEY_CLASSES_ROOT\\ChromeHTML\\shell\\open\\command\r\n    (padrão)    REG_SZ    \"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\" --single-argument %1\r\n";
        let tpl = parse_reg_query_value(reg_cmd_pt).expect("pt-br reg value");
        assert_eq!(
            parse_browser_exe_from_registry_command(&tpl).as_deref(),
            Some(r"C:\Program Files\Google\Chrome\Application\chrome.exe")
        );

        let reg_cmd_ff = r#""C:\Program Files\Mozilla Firefox\firefox.exe" -osint -url "%1""#;
        assert_eq!(
            parse_browser_exe_from_registry_command(reg_cmd_ff).as_deref(),
            Some(r"C:\Program Files\Mozilla Firefox\firefox.exe")
        );

        let reg_cmd_unquoted = r#"C:\Custom Browser\vivaldi.exe --new-tab %1"#;
        assert_eq!(
            parse_browser_exe_from_registry_command(reg_cmd_unquoted).as_deref(),
            Some(r"C:\Custom Browser\vivaldi.exe")
        );
    }

    #[test]
    fn feature3_permission_parsing_ram_guard_watchdog_and_toast_script() {
        let parsed = parse_pending_permission(Some(&json!({
            "kind": "permission_request",
            "promptText": "  Permitir que o Gemini use poll_cycle?  ",
            "actionButtons": ["Permitir uma vez", "Sempre permitir", "", "Negar"],
            "source": "dialog",
            "permissionHash": "ph_abc123"
        })))
        .expect("valid permission payload");
        assert_eq!(parsed.prompt_text, "Permitir que o Gemini use poll_cycle?");
        assert_eq!(parsed.action_buttons, vec!["Permitir uma vez", "Sempre permitir", "Negar"]);
        assert_eq!(parsed.source, "dialog");
        assert_eq!(parsed.permission_hash, "ph_abc123");
        assert!(parsed.detected_at.is_some());
        assert!(parse_pending_permission(Some(&json!({ "promptText": "   " }))).is_none());

        // RAM Guard protects WaitingPermission status AND pending_permission payload even when status is Idle
        let mut p_tab = TabEntry {
            label: "gemini-perm".into(),
            kind: TabKind::Gemini,
            title: "MCP Perm".into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app/p1".into(),
            chat_id: Some("p1".into()),
            bound_repo: Some("RepoP".into()),
            repo_binding_source: None,
            auto_continue: true,
            pinned_as_tab: false,
            status: TabStatus::WaitingPermission,
            hibernated: false,
            user_typing_active: false,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
            mentioned_cycle_ids: vec![],
            mentioned_conversation_ids: vec![],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 100,
            plugin_slug: None,
        };
        assert!(!is_tab_eligible_for_ram_guard(&p_tab, Some("agy-hub"), None, &[], 600, 2000));
        assert!(!should_auto_continue_tab(&p_tab, &[], "PHASE_HANDOFF", 0, 3));

        p_tab.status = TabStatus::Idle;
        p_tab.pending_permission = Some(parsed.clone());
        assert!(!is_tab_eligible_for_ram_guard(&p_tab, Some("agy-hub"), None, &[], 600, 2000));
        assert!(!should_auto_continue_tab(&p_tab, &[], "PHASE_HANDOFF", 0, 3));

        // Tab-state payload carries pendingPermission and signature changes on permissionHash
        let (sig1, body1) = build_desktop_tab_state_payload("inst_1", std::slice::from_ref(&p_tab));
        assert_eq!(
            body1["tabs"][0]["pendingPermission"]["permissionHash"].as_str(),
            Some("ph_abc123")
        );
        p_tab.pending_permission = None;
        let (sig2, body2) = build_desktop_tab_state_payload("inst_1", std::slice::from_ref(&p_tab));
        assert_ne!(sig1, sig2);
        assert!(body2["tabs"][0]["pendingPermission"].is_null());

        // WinRT PowerShell toast script uses env vars (no raw title/body interpolation) and XML escaping
        let crit_script = build_windows_toast_ps_script("AGY'Test", true);
        assert!(crit_script.contains("$ErrorActionPreference = 'Stop'"));
        assert!(crit_script.contains("$env:AGY_TOAST_TITLE"));
        assert!(crit_script.contains("$env:AGY_TOAST_BODY"));
        assert!(crit_script.contains("SecurityElement]::Escape"));
        assert!(crit_script.contains("scenario=\"reminder\""));
        assert!(crit_script.contains("Notification.Reminder"));
        assert!(crit_script.contains("'AGY''Test'"));
        // UTF-16LE Base64 for "ok" -> "bwBrAA=="
        assert_eq!(encode_ps_utf16le_base64("ok"), "bwBrAA==");

        let info_script = build_windows_toast_ps_script("AGY", false);
        assert!(!info_script.contains("scenario=\"reminder\""));
        assert!(info_script.contains("Notification.Default"));
    }
}
