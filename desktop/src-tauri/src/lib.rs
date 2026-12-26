pub mod bridge_client;
pub mod plugins;
pub mod services;
pub mod telemetry;
pub mod webview_manager;

use bridge_client::{
    apply_bridge_headers, parse_bridge_status_payload, BridgeConnectionState, CycleSummary,
    HostConfig, McpTelemetry, NoticeItem, RepoSummary, SseParser, WatchdogEngine,
    COLD_MCP_THRESHOLD_SECS,
};
use plugins::{
    default_plugins_dir, find_usage_monitor_dir, install_plugin_in_dir, now_unix_secs,
    poll_usage_monitor_telemetry, remove_plugin_in_dir, scan_plugins_in_dir, update_plugin_in_dir,
    PluginActionResult, PluginInfo, PluginInstallResult, QuotaAlertGuard, UsageMonitorTelemetry,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use services::ServiceManager;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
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
use tokio::sync::{watch, RwLock};
use webview_manager::{
    clamp_dock_width, clamp_split_ratio, close_child_webview, eval_actuate_decision,
    open_or_focus_child_webview_in_bounds, relayout_all_children, resolve_pane_bounds,
    validate_child_url, DecisionActuationRequest, DecisionCardPayload, TabEntry, TabKind,
    TabStatus, DEFAULT_DOCK_WIDTH, DEFAULT_SPLIT_RATIO,
};

const MAX_NOTICES: usize = 200;
const USAGE_PANEL_PORT: u16 = 8787;
const TOOLKIT_HOST_PORT: u16 = 4878;
const POLL_CYCLE_NOTICE_COOLDOWN_SECS: u64 = 60;

static TAB_COUNTER: AtomicU64 = AtomicU64::new(1);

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
    last_poll_cycle_notice_at: Option<u64>,
}

impl CoreState {
    fn new(host_config: HostConfig) -> Self {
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
        let mut initial_notices = Vec::new();
        initial_notices.push(NoticeItem::simple(
            "system",
            "info",
            "AGY Desktop pronto",
            "Perfil WebView2 persistente ativo com anti-throttling e ponte 24/7.",
        ));
        Self {
            tabs: Vec::new(),
            active_tab_label: None,
            split_enabled: false,
            secondary_tab_label: None,
            split_ratio: DEFAULT_SPLIT_RATIO,
            dock_width: DEFAULT_DOCK_WIDTH,
            overlay_open: false,
            muted: false,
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
            last_poll_cycle_notice_at: None,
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

pub struct AppState {
    core: Arc<RwLock<CoreState>>,
    services: ServiceManager,
    host_tx: watch::Sender<HostConfig>,
    http: reqwest::Client,
}

fn desktop_config_path() -> PathBuf {
    local_app_data_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("AGYDesktop")
        .join("desktop-config.json")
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
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        if let Some(existing) = guard.tabs.iter_mut().find(|t| t.label == label) {
            existing.url = entry.url.clone();
            existing.hibernated = false;
            existing.status = TabStatus::Idle;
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
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        if let Some(existing) = guard.tabs.iter_mut().find(|t| t.label == label) {
            existing.url = entry.url.clone();
            existing.hibernated = false;
            existing.status = TabStatus::Idle;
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
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        guard.usage_monitor.panel_url = Some(panel_url);
        if let Some(existing) = guard.tabs.iter_mut().find(|t| t.label == label) {
            existing.url = entry.url.clone();
            existing.hibernated = false;
            existing.status = TabStatus::Idle;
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
    };

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, layout_after) = {
        let mut guard = state.core.write().await;
        if let Some(existing) = guard.tabs.iter_mut().find(|t| t.label == label) {
            existing.hibernated = false;
            existing.status = TabStatus::Idle;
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
    let (target_tab, host_cfg, layout_before) = {
        let guard = state.core.read().await;
        let tab = guard
            .tabs
            .iter()
            .find(|t| t.label == label)
            .cloned()
            .ok_or_else(|| format!("Tab '{label}' not found."))?;
        (tab, guard.host_config.clone(), guard.layout_state())
    };

    let mut refreshed_url = target_tab.url.clone();
    let mut refreshed_csrf: Option<String> = None;

    if target_tab.hibernated || app.get_webview(&target_tab.label).is_none() {
        if target_tab.kind == TabKind::AgyToolkit {
            refreshed_url = state
                .services
                .ensure_toolkit_dashboard_server(TOOLKIT_HOST_PORT)
                .await?;
        } else if target_tab.kind == TabKind::AgyHub {
            if let Ok(hub) = state
                .services
                .ensure_antigravity_hub(&host_cfg.antigravity_hub_url)
                .await
            {
                refreshed_url = hub.url;
                refreshed_csrf = hub.csrf_token;
            }
        }
        let bounds = resolve_pane_bounds(
            &app,
            layout_before.dock_width,
            layout_before.split_enabled,
            layout_before.split_ratio,
            false,
        )?;
        open_or_focus_child_webview_in_bounds(
            &app,
            &target_tab.label,
            target_tab.kind,
            &refreshed_url,
            bounds,
            layout_before.overlay_open,
            refreshed_csrf.as_deref(),
        )?;
    }

    let (snap, layout_after) = {
        let mut guard = state.core.write().await;
        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == label) {
            tab.url = refreshed_url;
            if tab.hibernated {
                tab.hibernated = false;
                tab.status = TabStatus::Idle;
            }
            tab.updated_at = now_iso_utc();
        }
        if guard.split_enabled && guard.secondary_tab_label.as_deref() == Some(label.as_str()) {
            if let Some(prev) = guard.active_tab_label.clone().filter(|p| p != &label) {
                guard.secondary_tab_label = Some(prev);
            }
        }
        guard.active_tab_label = Some(label);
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
        return Ok(snap);
    }

    let (active_label, existing_sec, existing_tabs, host_cfg, dock_width, current_ratio, overlay_open) = {
        let guard = state.core.read().await;
        (
            guard.active_tab_label.clone(),
            guard.secondary_tab_label.clone(),
            guard.tabs.clone(),
            guard.host_config.clone(),
            guard.dock_width,
            clamped_ratio.unwrap_or(guard.split_ratio),
            guard.overlay_open,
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
    let mut sec_csrf: Option<String> = None;
    if sec_entry.hibernated || app.get_webview(&sec_label).is_none() {
        if sec_entry.kind == TabKind::AgyToolkit {
            sec_url = state
                .services
                .ensure_toolkit_dashboard_server(TOOLKIT_HOST_PORT)
                .await?;
        } else if sec_entry.kind == TabKind::AgyHub {
            if let Ok(hub) = state
                .services
                .ensure_antigravity_hub(&host_cfg.antigravity_hub_url)
                .await
            {
                sec_url = hub.url;
                sec_csrf = hub.csrf_token;
            }
        }
        let sec_bounds = resolve_pane_bounds(&app, dock_width, true, current_ratio, true)?;
        open_or_focus_child_webview_in_bounds(
            &app,
            &sec_label,
            sec_entry.kind,
            &sec_url,
            sec_bounds,
            overlay_open,
            sec_csrf.as_deref(),
        )?;
    }

    let (snap, layout_after) = {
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
            tab.updated_at = now_iso_utc();
        }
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
        guard.split_ratio = current_ratio;
        guard.secondary_tab_label = Some(sec_label);
        guard.split_enabled = guard.secondary_tab_label != guard.active_tab_label;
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
    Ok(clamped)
}

#[tauri::command]
async fn swap_split_panes(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<AppSnapshot, String> {
    ensure_shell_webview(&webview)?;
    let (snap, layout_after) = {
        let mut guard = state.core.write().await;
        if guard.split_enabled {
            if let (Some(a), Some(b)) = (
                guard.active_tab_label.clone(),
                guard.secondary_tab_label.clone(),
            ) {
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
    Ok(snap)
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
    Ok(muted)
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
    eval_actuate_decision(&app, &label, &request)?;

    let (notice, notices_snap, tabs_snap, active_snap, split_en, sec_snap, split_r) = {
        let mut guard = state.core.write().await;
        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == label) {
            if request.mode == "card_option" {
                tab.active_decision_card = None;
                if tab.status == TabStatus::WaitingDecision {
                    tab.status = TabStatus::Idle;
                }
            }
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

    let (tabs_snap, active_snap, split_en, sec_snap, split_r, muted, synced_notices, should_emit_tabs) = {
        let mut guard = state.core.write().await;
        let muted = guard.muted;
        let mcp_clone = guard.mcp_telemetry.clone();
        let mut clear_decision_notices = false;
        let before_tab = guard
            .tabs
            .iter()
            .find(|t| t.label == effective_label)
            .cloned();

        if let Some(tab) = guard.tabs.iter_mut().find(|t| t.label == effective_label) {
            if let Some(url) = payload.get("url").and_then(Value::as_str) {
                if !url.is_empty() {
                    tab.url = url.to_string();
                }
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
        let tabs_changed = match (
            before_tab.as_ref(),
            guard.tabs.iter().find(|t| t.label == effective_label),
        ) {
            (Some(before), Some(after)) => {
                let mut normalized = after.clone();
                normalized.updated_at = before.updated_at.clone();
                &normalized != before
            }
            (None, None) => false,
            _ => true,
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
        )
    };

    if should_emit_tabs {
        emit_tabs_event(&app, &tabs_snap, &active_snap, split_en, &sec_snap, split_r);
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
        guard.host_config = updated.clone();
        guard.bridge_status.mode = updated.mode.clone();
        guard.bridge_status.base_url = updated.base_url.clone();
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

// =========================================================================
// Background Loops (Bridge SSE + Watchdog, Toolkit Tailer, Usage Poller)
// =========================================================================

async fn refresh_bridge_status_and_watchdog(
    app: &AppHandle,
    core: &Arc<RwLock<CoreState>>,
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
    let wake_actions = {
        let mut guard = core.write().await;
        guard.bridge_status = conn.clone();
        guard.mcp_telemetry = mcp.clone();
        guard.cycles = cycles.clone();
        guard.repos = repos.clone();
        let tabs_clone = guard.tabs.clone();
        guard
            .watchdog
            .evaluate_cycles(&tabs_clone, &cycles, &mcp, now_unix_secs())
    };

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

            refresh_bridge_status_and_watchdog(&app, &core, &http, &cfg).await;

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
                                refresh_bridge_status_and_watchdog(&app, &core, &http, &cfg).await;
                            }
                            chunk_res = resp.chunk() => {
                                match chunk_res {
                                    Ok(Some(bytes)) => {
                                        for frame in parser.push_chunk(&bytes) {
                                            if let Some(id) = frame.id {
                                                last_event_id = Some(id);
                                            }
                                            handle_sse_frame(&app, &core, &http, &cfg, &frame.event, &frame.data).await;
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
            let (bridge_payload, notice) = {
                let mut guard = core.write().await;
                let outcome = apply_sse_telemetry_frame(&mut guard, event_name, &val, now_unix_secs());
                let payload = if outcome.emit_bridge_update {
                    Some(json!({
                        "bridgeStatus": guard.bridge_status,
                        "cycles": guard.cycles,
                        "repos": guard.repos,
                    }))
                } else {
                    None
                };
                (payload, outcome.notice)
            };
            if let Some(payload) = bridge_payload {
                let _ = app.emit("agy:bridge-updated", payload);
            }
            if let Some(n) = notice {
                let _ = app.emit("agy:notice", &n);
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
            refresh_bridge_status_and_watchdog(app, core, http, cfg).await;
        }
        _ => {}
    }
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

pub fn run() {
    let initial_host = load_persisted_host_config();
    let (host_tx, host_rx) = watch::channel(initial_host.clone());
    let core = Arc::new(RwLock::new(CoreState::new(initial_host)));
    let services = ServiceManager::new();
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let core_setup = core.clone();
    let services_setup = services.clone();
    let http_setup = http.clone();
    let services_exit = services.clone();
    let core_resize = core.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(AppState {
            core,
            services,
            host_tx,
            http,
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
            actuate_gemini_decision,
            gemini_dom_event,
            update_host_config,
            control_cycle,
            list_plugins,
            install_third_party_plugin,
            update_third_party_plugin,
            remove_third_party_plugin,
            refresh_usage_monitor,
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
            spawn_bridge_sse_loop(
                handle.clone(),
                core_setup.clone(),
                services_setup.clone(),
                http_setup.clone(),
                host_rx,
            );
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
            tauri::async_runtime::block_on(services_exit.shutdown_all());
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
}
