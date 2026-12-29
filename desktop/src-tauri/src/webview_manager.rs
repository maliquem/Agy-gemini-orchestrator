use crate::telemetry::local_app_data_dir;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl};
use url::Url;

pub const TOP_BAR_HEIGHT: f64 = 70.0;
pub const DOCK_HEADER_HEIGHT: f64 = 44.0;
pub const DEFAULT_DOCK_WIDTH: f64 = 388.0;
pub const MIN_DOCK_WIDTH: f64 = 320.0;
pub const MAX_DOCK_WIDTH: f64 = 520.0;
pub const DEFAULT_SPLIT_RATIO: f64 = 0.54;
pub const MIN_SPLIT_RATIO: f64 = 0.28;
pub const MAX_SPLIT_RATIO: f64 = 0.72;
pub const SPLIT_GAP_WIDTH: f64 = 4.0;
pub const USAGE_POPUP_LABEL: &str = "usage-popup";
pub const USAGE_POPUP_DEFAULT_WIDTH: f64 = 540.0;
pub const USAGE_POPUP_DEFAULT_HEIGHT: f64 = 620.0;
pub const USAGE_POPUP_MIN_WIDTH: f64 = 440.0;
pub const USAGE_POPUP_MAX_WIDTH: f64 = 720.0;
pub const USAGE_POPUP_MIN_HEIGHT: f64 = 360.0;
pub const USAGE_POPUP_REOPEN_DEBOUNCE_MS: u64 = 280;
pub const PARK_POS_X: f64 = -20_000.0;

static LAST_USAGE_POPUP_HIDE_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

pub fn record_usage_popup_hidden_now() {
    LAST_USAGE_POPUP_HIDE_MS.store(
        crate::telemetry::now_unix_ms(),
        std::sync::atomic::Ordering::Release,
    );
}

pub fn usage_popup_hidden_since_ms() -> u64 {
    LAST_USAGE_POPUP_HIDE_MS.load(std::sync::atomic::Ordering::Acquire)
}

pub fn should_suppress_usage_popup_reopen(now_ms: u64, debounce_ms: u64) -> bool {
    let last = LAST_USAGE_POPUP_HIDE_MS.load(std::sync::atomic::Ordering::Acquire);
    last > 0 && now_ms.saturating_sub(last) < debounce_ms
}
pub const PARK_SIZE_W: f64 = 960.0;
pub const PARK_SIZE_H: f64 = 700.0;
pub const DEFAULT_MAIN_LOGICAL_WIDTH: f64 = 1440.0;
pub const DEFAULT_MAIN_LOGICAL_HEIGHT: f64 = 900.0;
const MIN_NORMAL_PHYSICAL_EXTENT: u32 = 64;

static LAST_NORMAL_MAIN_SIZE: std::sync::Mutex<(f64, f64)> =
    std::sync::Mutex::new((DEFAULT_MAIN_LOGICAL_WIDTH, DEFAULT_MAIN_LOGICAL_HEIGHT));

pub const WEBVIEW2_ANTI_THROTTLE_ARGS: &str =
    "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --process-per-site --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling";

pub const ANTI_THROTTLE_BROWSER_ARGS: &str = WEBVIEW2_ANTI_THROTTLE_ARGS;

const REQUIRED_MAIN_SHELL_WEBVIEW2_FLAGS: [&str; 2] = [
    "--disable-background-timer-throttling",
    "--process-per-site",
];

const REQUIRED_WEBVIEW2_FLAGS: [&str; 4] = [
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--process-per-site",
];

const REQUIRED_WEBVIEW2_DISABLE_FEATURES: [&str; 2] = [
    "CalculateNativeWinOcclusion",
    "IntensiveWakeUpThrottling",
];

fn split_browser_arg_tokens(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in input.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                cur.push(ch);
            }
            c if c.is_whitespace() && !in_quotes => {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

fn merge_webview2_browser_args_with_flags(
    existing: Option<&str>,
    required_flags: &[&str],
) -> String {
    let mut out_tokens: Vec<String> = Vec::new();
    let mut disabled_features: Vec<String> = Vec::new();
    let mut disable_features_slot: Option<usize> = None;

    if let Some(raw) = existing {
        for token in split_browser_arg_tokens(raw) {
            if let Some(rest) = token.strip_prefix("--disable-features=") {
                if disable_features_slot.is_none() {
                    disable_features_slot = Some(out_tokens.len());
                    out_tokens.push(String::new());
                }
                for feat in rest
                    .trim()
                    .trim_matches('"')
                    .split(',')
                    .map(|s| s.trim().trim_matches('"'))
                    .filter(|s| !s.is_empty())
                {
                    if !disabled_features.iter().any(|existing_f| existing_f == feat) {
                        disabled_features.push(feat.to_string());
                    }
                }
            } else {
                let is_required_flag = required_flags.contains(&token.as_str());
                if is_required_flag && out_tokens.iter().any(|t| t == &token) {
                    continue;
                }
                out_tokens.push(token);
            }
        }
    }

    for &flag in required_flags {
        if !out_tokens.iter().any(|t| t == flag) {
            out_tokens.push(flag.to_string());
        }
    }

    for &feat in &REQUIRED_WEBVIEW2_DISABLE_FEATURES {
        if !disabled_features.iter().any(|existing_f| existing_f == feat) {
            disabled_features.push(feat.to_string());
        }
    }

    let disable_features_arg = format!("--disable-features={}", disabled_features.join(","));
    if let Some(slot) = disable_features_slot {
        out_tokens[slot] = disable_features_arg;
    } else {
        out_tokens.push(disable_features_arg);
    }

    out_tokens.join(" ")
}

/// Idempotently merges all required anti-throttling and anti-occlusion Chromium flags into an
/// existing `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` string, consolidating `--disable-features=...`
/// without duplicating flags or clobbering user/environment arguments.
pub fn merge_webview2_browser_args(existing: Option<&str>) -> String {
    merge_webview2_browser_args_with_flags(existing, &REQUIRED_WEBVIEW2_FLAGS)
}

/// Idempotently merges process-wide shell-safe WebView2 arguments (`--disable-background-timer-throttling`,
/// `--process-per-site`, and `--disable-features=...`) without adding `--disable-renderer-backgrounding`
/// or `--disable-backgrounding-occluded-windows`, allowing the lightweight `main` shell window to
/// perform normal Chromium tile cleanup when occluded/minimized while child WebViews still receive
/// full `ANTI_THROTTLE_BROWSER_ARGS` via `WebviewBuilder::additional_browser_args`.
pub fn merge_main_shell_webview2_browser_args(existing: Option<&str>) -> String {
    merge_webview2_browser_args_with_flags(existing, &REQUIRED_MAIN_SHELL_WEBVIEW2_FLAGS)
}

/// Compute effective logical main window dimensions, falling back to `last_normal` whenever the
/// host window is minimized or reports degenerate (`< 64px`) physical dimensions on Windows.
/// Returns `((logical_w, logical_h), should_update_cached_normal)`.
pub fn effective_main_logical_size(
    is_minimized: bool,
    phys_width: u32,
    phys_height: u32,
    scale: f64,
    last_normal: (f64, f64),
) -> ((f64, f64), bool) {
    if is_minimized
        || phys_width < MIN_NORMAL_PHYSICAL_EXTENT
        || phys_height < MIN_NORMAL_PHYSICAL_EXTENT
    {
        return (last_normal, false);
    }
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale.max(0.5)
    } else {
        1.0
    };
    (
        (
            (phys_width as f64) / safe_scale,
            (phys_height as f64) / safe_scale,
        ),
        true,
    )
}

const GEMINI_DOM_BRIDGE_SOURCE: &str = include_str!("../../shared/gemini_dom_bridge.js");
const COLAB_DOM_BRIDGE_SOURCE: &str = include_str!("../../shared/colab_dom_bridge.js");

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum TabKind {
    Gemini,
    Colab,
    AgyHub,
    AgyRemote,
    AgyToolkit,
    UsagePanel,
    PluginPanel,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TabStatus {
    Idle,
    Streaming,
    WaitingDecision,
    WaitingQuestion,
    WaitingPermission,
    Complete,
    Error,
    Hibernated,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingPermissionPayload {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub prompt_text: String,
    #[serde(default)]
    pub action_buttons: Vec<String>,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub confidence: String,
    #[serde(default)]
    pub matched_rule: Option<String>,
    #[serde(default)]
    pub permission_hash: String,
    #[serde(default)]
    pub detected_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingQuestionPayload {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub question_text: String,
    #[serde(default)]
    pub confidence: String,
    #[serde(default)]
    pub matched_rule: Option<String>,
    #[serde(default)]
    pub turn_hash: String,
    #[serde(default)]
    pub detected_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionOption {
    pub index: usize,
    pub label: String,
    pub kind: String,
    pub checked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionCardPayload {
    pub reason: String,
    pub question_text: String,
    pub multi_select: bool,
    pub options: Vec<DecisionOption>,
    pub has_free_text_input: bool,
    pub free_text_placeholder: String,
    pub submit_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageAttachmentPayload {
    pub data_url: String,
    pub file_name: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeminiErrorBanner {
    #[serde(default)]
    pub detected: bool,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub matched_phrase: Option<String>,
    #[serde(default)]
    pub retryable: bool,
    #[serde(default)]
    pub retry_button_available: bool,
    #[serde(default)]
    pub suggested_backoff_ms: Option<u64>,
    #[serde(default)]
    pub excerpt: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeminiTruncationSignal {
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub continue_button_found: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeminiSelectorHealth {
    #[serde(default)]
    pub overall: String,
    #[serde(default)]
    pub composer: Option<serde_json::Value>,
    #[serde(default)]
    pub send_button: Option<serde_json::Value>,
    #[serde(default)]
    pub assistant_message: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeminiLiveTelemetry {
    #[serde(default)]
    pub activity: String,
    #[serde(default)]
    pub active_tool_label: Option<String>,
    #[serde(default)]
    pub thought_excerpt: Option<String>,
    #[serde(default)]
    pub detected_model: Option<String>,
    #[serde(default)]
    pub is_gem: bool,
    #[serde(default)]
    pub gem_id: Option<String>,
    #[serde(default)]
    pub streaming_elapsed_ms: u64,
    #[serde(default)]
    pub silent_stream_ms: u64,
    #[serde(default)]
    pub stream_hung: bool,
    #[serde(default)]
    pub response_chars: u64,
    #[serde(default)]
    pub chars_per_sec: f64,
    #[serde(default)]
    pub turn_count: u32,
    #[serde(default)]
    pub total_chat_chars: u64,
    #[serde(default)]
    pub context_heavy: bool,
    #[serde(default)]
    pub truncation_signal: Option<GeminiTruncationSignal>,
    #[serde(default)]
    pub error_banner: Option<GeminiErrorBanner>,
    #[serde(default)]
    pub selector_health: Option<GeminiSelectorHealth>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionActuationRequest {
    #[serde(default = "default_actuate_mode", alias = "kind")]
    pub mode: String,
    #[serde(default)]
    pub option_indices: Vec<usize>,
    #[serde(default)]
    pub option_labels: Vec<String>,
    #[serde(default)]
    pub free_text: String,
    #[serde(default, alias = "prompt")]
    pub prompt_text: String,
    #[serde(default = "default_true")]
    pub ensure_mention: bool,
    #[serde(default = "default_true")]
    pub force: bool,
    #[serde(default)]
    pub delivery_id: Option<String>,
    #[serde(default)]
    pub max_retries: Option<u8>,
    #[serde(default)]
    pub image_attachment: Option<ImageAttachmentPayload>,
}

fn default_actuate_mode() -> String {
    "card_option".into()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TabEntry {
    pub label: String,
    pub kind: TabKind,
    pub title: String,
    #[serde(default)]
    pub custom_title: bool,
    #[serde(default)]
    pub detected_title: Option<String>,
    pub url: String,
    pub chat_id: Option<String>,
    pub bound_repo: Option<String>,
    #[serde(default)]
    pub repo_binding_source: Option<String>,
    #[serde(default)]
    pub auto_continue: bool,
    #[serde(default)]
    pub pinned_as_tab: bool,
    pub status: TabStatus,
    pub hibernated: bool,
    #[serde(default)]
    pub user_typing_active: bool,
    pub active_decision_card: Option<DecisionCardPayload>,
    #[serde(default)]
    pub pending_question: Option<PendingQuestionPayload>,
    #[serde(default)]
    pub pending_permission: Option<PendingPermissionPayload>,
    #[serde(default)]
    pub live_telemetry: Option<GeminiLiveTelemetry>,
    pub mentioned_cycle_ids: Vec<String>,
    #[serde(default)]
    pub mentioned_conversation_ids: Vec<String>,
    pub updated_at: String,
    #[serde(default)]
    pub last_active_unix_secs: u64,
    #[serde(default)]
    pub plugin_slug: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StageBounds {
    pub dock_width: f64,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayCutoutRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Compute physical `(x1, y1, x2, y2)` cutout rectangles translated into a child WebView's
/// local client coordinate space and clamped to `[0, phys_w] x [0, phys_h]`.
/// Non-overlapping, degenerate, or non-finite rectangles are filtered out.
pub fn compute_local_physical_cutouts(
    webview_bounds: StageBounds,
    phys_w: i32,
    phys_h: i32,
    scale: f64,
    cutouts: &[OverlayCutoutRect],
) -> Vec<(i32, i32, i32, i32)> {
    if phys_w <= 0 || phys_h <= 0 || cutouts.is_empty() {
        return Vec::new();
    }
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale.max(0.5)
    } else {
        1.0
    };
    let mut out = Vec::with_capacity(cutouts.len());
    for c in cutouts {
        if !c.x.is_finite()
            || !c.y.is_finite()
            || !c.width.is_finite()
            || !c.height.is_finite()
            || c.width <= 0.0
            || c.height <= 0.0
        {
            continue;
        }
        let x1 = ((c.x - webview_bounds.x) * safe_scale).floor() as i32;
        let y1 = ((c.y - webview_bounds.y) * safe_scale).floor() as i32;
        let x2 = ((c.x + c.width - webview_bounds.x) * safe_scale).ceil() as i32;
        let y2 = ((c.y + c.height - webview_bounds.y) * safe_scale).ceil() as i32;
        let cx1 = x1.clamp(0, phys_w);
        let cy1 = y1.clamp(0, phys_h);
        let cx2 = x2.clamp(0, phys_w);
        let cy2 = y2.clamp(0, phys_h);
        if cx2 > cx1 && cy2 > cy1 {
            out.push((cx1, cy1, cx2, cy2));
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DualStageBounds {
    pub primary: StageBounds,
    pub secondary: Option<StageBounds>,
    pub splitter_x: Option<f64>,
}

pub fn clamp_dock_width(raw: f64) -> f64 {
    if !raw.is_finite() {
        return DEFAULT_DOCK_WIDTH;
    }
    raw.clamp(MIN_DOCK_WIDTH, MAX_DOCK_WIDTH)
}

pub fn clamp_split_ratio(raw: f64) -> f64 {
    if !raw.is_finite() {
        return DEFAULT_SPLIT_RATIO;
    }
    raw.clamp(MIN_SPLIT_RATIO, MAX_SPLIT_RATIO)
}

/// Compute exact logical coordinates for the right native child WebView stage.
pub fn compute_stage_bounds(win_w: f64, win_h: f64, dock_width: f64) -> StageBounds {
    let clamped_dock = clamp_dock_width(dock_width);
    let stage_w = (win_w - clamped_dock).max(320.0);
    let stage_h = (win_h - TOP_BAR_HEIGHT).max(240.0);
    StageBounds {
        dock_width: clamped_dock,
        x: clamped_dock,
        y: TOP_BAR_HEIGHT,
        width: stage_w,
        height: stage_h,
    }
}

/// Compute exact logical coordinates for the left dock body pane (used when Toolkit is active in the dock).
pub fn compute_dock_body_bounds(_win_w: f64, win_h: f64, dock_width: f64) -> StageBounds {
    let clamped_dock = clamp_dock_width(dock_width);
    let y = TOP_BAR_HEIGHT + DOCK_HEADER_HEIGHT;
    let width = (clamped_dock - 1.0).max(240.0);
    let height = (win_h - y).max(160.0);
    StageBounds {
        dock_width: clamped_dock,
        x: 0.0,
        y,
        width,
        height,
    }
}

/// Compute exact logical coordinates for dual-stage split mode (Center primary + 4px gap + Right secondary).
pub fn compute_dual_stage_bounds(
    win_w: f64,
    win_h: f64,
    dock_width: f64,
    split_enabled: bool,
    split_ratio: f64,
) -> DualStageBounds {
    if !split_enabled {
        return DualStageBounds {
            primary: compute_stage_bounds(win_w, win_h, dock_width),
            secondary: None,
            splitter_x: None,
        };
    }
    let clamped_dock = clamp_dock_width(dock_width);
    let clamped_ratio = clamp_split_ratio(split_ratio);
    let stage_total_w = (win_w - clamped_dock).max(320.0);
    let stage_h = (win_h - TOP_BAR_HEIGHT).max(240.0);
    let usable_w = (stage_total_w - SPLIT_GAP_WIDTH).max(240.0);
    let min_pane = 180.0_f64.min(usable_w / 2.0);
    let primary_w = (usable_w * clamped_ratio)
        .round()
        .clamp(min_pane, (usable_w - min_pane).max(min_pane));
    let secondary_w = (usable_w - primary_w).max(min_pane);
    let splitter_x = clamped_dock + primary_w;
    DualStageBounds {
        primary: StageBounds {
            dock_width: clamped_dock,
            x: clamped_dock,
            y: TOP_BAR_HEIGHT,
            width: primary_w,
            height: stage_h,
        },
        secondary: Some(StageBounds {
            dock_width: clamped_dock,
            x: splitter_x + SPLIT_GAP_WIDTH,
            y: TOP_BAR_HEIGHT,
            width: secondary_w,
            height: stage_h,
        }),
        splitter_x: Some(splitter_x),
    }
}

/// Single persistent shared WebView2 profile directory so Google Login authenticates all Gemini + Remote tabs.
pub fn shared_webview2_profile_dir() -> PathBuf {
    local_app_data_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("AGYDesktop")
        .join("webview2-profile")
}

/// Validate a child WebView URL (allowing https, local loopback http, or local html file:// URLs).
pub fn validate_child_url(raw: &str, allow_file: bool) -> Result<Url, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid URL '{trimmed}': {e}"))?;
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" => {
            let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
            if matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1") {
                Ok(parsed)
            } else {
                Err("Non-loopback HTTP URLs are blocked; use HTTPS.".into())
            }
        }
        "file" if allow_file => Ok(parsed),
        other => Err(format!("Unsupported URL scheme '{other}' for child WebView.")),
    }
}

/// Build a tiny Trusted-Types-safe initialization script injected into child WebViews
/// (`Gemini`, `AgyHub`, `AgyRemote`, `AgyToolkit`, `UsagePanel`) that relays global desktop
/// shell hotkeys (`Ctrl/Cmd+K`, `Ctrl/Cmd+\`, `Ctrl/Cmd+Shift+\`) to `child_hotkey_event`.
/// Supports same-origin subframes (e.g. `toolkit_host_server.mjs` hosting `/monitor.html`)
/// by falling back cleanly to `window.parent.__TAURI_INTERNALS__`.
pub fn build_child_hotkey_relay_script() -> &'static str {
    r#"(function () {
  if (window.__AGY_HOTKEY_RELAY_INSTALLED__) return;
  window.__AGY_HOTKEY_RELAY_INSTALLED__ = true;
  window.addEventListener('keydown', function (e) {
    try {
      if (!e || e.repeat || e.altKey || !(e.ctrlKey || e.metaKey)) return;
      var code = String(e.code || '');
      var key = String(e.key || '');
      var action = null;
      if (!e.shiftKey && (code === 'KeyK' || key.toLowerCase() === 'k')) {
        action = 'command_palette';
      } else if (!e.shiftKey && (code === 'Backslash' || code === 'IntlBackslash' || key === '\\')) {
        action = 'toggle_split';
      } else if (e.shiftKey && (code === 'Backslash' || code === 'IntlBackslash' || key === '|' || key === '\\')) {
        action = 'swap_split';
      }
      if (!action) return;
      var internals = window.__TAURI_INTERNALS__;
      if ((!internals || typeof internals.invoke !== 'function') && window.parent && window.parent !== window) {
        try { internals = window.parent.__TAURI_INTERNALS__; } catch (_crossOrigin) {}
      }
      if (!internals || typeof internals.invoke !== 'function') return;
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      Promise.resolve(internals.invoke('child_hotkey_event', { action: action })).catch(function (err) {
        window.__AGY_HOTKEY_ERR_COUNT__ = (window.__AGY_HOTKEY_ERR_COUNT__ || 0) + 1;
        if (window.__AGY_HOTKEY_ERR_COUNT__ <= 3 && typeof console !== 'undefined' && console.warn) {
          console.warn('[AGY Desktop] child_hotkey_event rejected:', err);
        }
      });
    } catch (_err) {}
  }, true);
})();"#
}

/// Decision returned by [`classify_new_window_request`] for WebView2 `window.open` / `target="_blank"` requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewWindowDecision {
    /// Allow WebView2 to open a native child popup sharing the exact same profile/cookies and live `window.opener`.
    AllowNativePopup,
    /// Intercept and route through AGY Desktop's smart opener (default browser or Windows Explorer), denying the popup.
    OpenExternally,
    /// Deny completely (unsafe/unsupported schemes such as `javascript:`, `data:`, etc.).
    Deny,
}

/// Decision returned by [`classify_navigation_request`] for top-level child WebView navigations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavigationDecision {
    /// Permit the child WebView to navigate in place.
    AllowInWebview,
    /// Route through AGY Desktop's smart opener and cancel in-webview navigation.
    OpenExternallyAndCancel,
    /// Block navigation without launching anything externally.
    Cancel,
}

fn host_is_or_subdomain(host: &str, domain: &str) -> bool {
    host == domain
        || (host.len() > domain.len()
            && host.ends_with(domain)
            && host.as_bytes()[host.len() - domain.len() - 1] == b'.')
}

/// Match regional Google ccTLD auth hosts such as `accounts.google.com.br`, `accounts.google.co.uk`, `accounts.google.de`.
fn is_google_regional_host_prefix(host: &str, subdomain: &str) -> bool {
    let prefix = format!("{subdomain}.google.");
    let Some(rest) = host.strip_prefix(&prefix) else {
        return false;
    };
    let is_two_ascii_letters = |s: &str| s.len() == 2 && s.bytes().all(|b| b.is_ascii_lowercase());
    if is_two_ascii_letters(rest) {
        return true;
    }
    if let Some(cc) = rest.strip_prefix("com.") {
        return is_two_ascii_letters(cc);
    }
    if let Some(cc) = rest.strip_prefix("co.") {
        return is_two_ascii_letters(cc);
    }
    false
}

/// Return true if `url` is a trusted Google Auth / Colab OAuth popup target that must stay inside WebView2
/// so `window.opener.postMessage(...)` and shared WebView2 cookies work seamlessly (e.g. `drive.mount`).
pub fn is_trusted_google_oauth_popup_url(kind: TabKind, url: &Url) -> bool {
    if url.scheme().eq_ignore_ascii_case("about") {
        // Google Colab and Google OAuth SDKs frequently call `window.open("", ...)` / `window.open("about:blank", ...)`
        // synchronously on click and then redirect the popup to `accounts.google.com/o/oauth2/...`.
        return url.as_str().eq_ignore_ascii_case("about:blank")
            && matches!(kind, TabKind::Colab | TabKind::Gemini | TabKind::AgyRemote);
    }
    if url.scheme() != "https" {
        return false;
    }
    let host = url
        .host_str()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }

    if host_is_or_subdomain(&host, "accounts.google.com")
        || is_google_regional_host_prefix(&host, "accounts")
        || matches!(
            host.as_str(),
            "accounts.youtube.com"
                | "myaccount.google.com"
                | "consent.google.com"
                | "gds.google.com"
                | "oauth2.googleapis.com"
        )
    {
        return true;
    }

    if host_is_or_subdomain(&host, "google.com") {
        let path_lc = url.path().to_ascii_lowercase();
        if path_lc.contains("/o/oauth2")
            || path_lc.contains("/oauth2")
            || path_lc.contains("/signin/oauth")
            || path_lc.contains("/servicelogin")
            || path_lc.contains("/accountchooser")
        {
            return true;
        }
    }

    if kind == TabKind::Colab
        && host != "googleusercontent.com"
        && host_is_or_subdomain(&host, "googleusercontent.com")
    {
        return true;
    }

    if matches!(kind, TabKind::Colab | TabKind::Gemini | TabKind::AgyRemote) {
        if host_is_or_subdomain(&host, "colab.research.google.com")
            || host_is_or_subdomain(&host, "colab.google")
            || host == "drive.google.com"
        {
            return true;
        }
    }

    false
}

/// Classify a `window.open` / `target="_blank"` request from a child WebView.
pub fn classify_new_window_request(kind: TabKind, url: &Url) -> NewWindowDecision {
    if is_trusted_google_oauth_popup_url(kind, url) {
        return NewWindowDecision::AllowNativePopup;
    }
    match url.scheme() {
        "file" | "https" | "http" => NewWindowDecision::OpenExternally,
        _ => NewWindowDecision::Deny,
    }
}

/// Return true if `url` belongs to Google/Colab/Gemini app or sign-in infrastructure allowed for in-webview navigation.
pub fn is_in_app_google_navigation_host(url: &Url) -> bool {
    if !matches!(url.scheme(), "https" | "http") {
        return false;
    }
    let host = url
        .host_str()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    host_is_or_subdomain(&host, "google.com")
        || host_is_or_subdomain(&host, "googleusercontent.com")
        || host_is_or_subdomain(&host, "gstatic.com")
        || host_is_or_subdomain(&host, "googleapis.com")
        || host_is_or_subdomain(&host, "youtube.com")
        || host_is_or_subdomain(&host, "colab.google")
        || host_is_or_subdomain(&host, "withgoogle.com")
        || host == "g.co"
        || is_google_regional_host_prefix(&host, "accounts")
        || is_google_regional_host_prefix(&host, "www")
}

/// Classify a top-level navigation inside a child WebView.
pub fn classify_navigation_request(kind: TabKind, url: &Url) -> NavigationDecision {
    match url.scheme() {
        "file" => {
            if matches!(kind, TabKind::AgyToolkit | TabKind::PluginPanel) {
                NavigationDecision::AllowInWebview
            } else {
                NavigationDecision::OpenExternallyAndCancel
            }
        }
        "about" | "blob" | "data" => NavigationDecision::AllowInWebview,
        "https" | "http" => {
            if matches!(kind, TabKind::Gemini | TabKind::Colab) {
                if is_in_app_google_navigation_host(url) {
                    NavigationDecision::AllowInWebview
                } else {
                    NavigationDecision::OpenExternallyAndCancel
                }
            } else {
                NavigationDecision::AllowInWebview
            }
        }
        _ => NavigationDecision::Cancel,
    }
}

/// Validate a Google Colab or Drive HTTPS URL strictly restricted to official Colab/Drive hosts.
pub fn validate_colab_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid Colab URL '{trimmed}': {e}"))?;
    if parsed.scheme() != "https" {
        return Err("Colab URLs must use HTTPS.".into());
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if matches!(host.as_str(), "colab.research.google.com" | "drive.google.com") {
        Ok(parsed)
    } else {
        Err(format!(
            "Colab tab host '{host}' is forbidden; only colab.research.google.com and drive.google.com are allowed."
        ))
    }
}

fn build_dom_bridge_init_script(
    label: &str,
    default_label_json: &str,
    event_command: &str,
    err_counter_prop: &str,
    bridge_source: &str,
) -> String {
    let label_json =
        serde_json::to_string(label).unwrap_or_else(|_| default_label_json.to_string());
    format!(
        r#"(function () {{
  try {{
    if (window.top && window.self && window.self !== window.top) return;
  }} catch (_e) {{
    return;
  }}
  var __agyPathname = String((window.location && window.location.pathname) || '');
  if (!__agyPathname && window.location && window.location.href && typeof URL === 'function') {{
    try {{ __agyPathname = new URL(String(window.location.href)).pathname || ''; }} catch (_u) {{}}
  }}
  if (__agyPathname.startsWith('/_/')) return;
  window.__AGY_WEBVIEW_LABEL__ = {label_json};
  window.__AGY_DESKTOP_EMIT__ = function (eventName, payload) {{
    try {{
      var internals = window.__TAURI_INTERNALS__;
      if (internals && typeof internals.invoke === 'function') {{
        Promise.resolve(internals.invoke('{event_command}', {{
          label: window.__AGY_WEBVIEW_LABEL__,
          event: String(eventName || ''),
          payload: payload == null ? {{}} : payload
        }})).catch(function (err) {{
          window['{err_counter_prop}'] = (window['{err_counter_prop}'] || 0) + 1;
          if (window['{err_counter_prop}'] <= 3 && typeof console !== 'undefined' && console.warn) {{
            console.warn('[AGY Desktop] {event_command} rejected:', err);
          }}
        }});
      }}
    }} catch (_e) {{}}
  }};
{bridge_source}
}})();"#
    )
}

/// Build the initialization script injected into every `colab-*` child WebView.
/// Wraps `desktop/shared/colab_dom_bridge.js` with `__AGY_WEBVIEW_LABEL__` and `__AGY_DESKTOP_EMIT__`,
/// short-circuiting immediately in subframes and Google `/_/` utility iframe paths.
pub fn build_colab_init_script(label: &str) -> String {
    build_dom_bridge_init_script(
        label,
        "\"colab\"",
        "colab_dom_event",
        "__AGY_COLAB_ERR_COUNT__",
        COLAB_DOM_BRIDGE_SOURCE,
    )
}

/// Build the initialization script injected into every `gemini-*` child WebView.
/// Wraps `desktop/shared/gemini_dom_bridge.js` with `__AGY_WEBVIEW_LABEL__` and `__AGY_DESKTOP_EMIT__`,
/// short-circuiting immediately in subframes and Google `/_/` utility iframe paths.
pub fn build_gemini_init_script(label: &str) -> String {
    build_dom_bridge_init_script(
        label,
        "\"gemini\"",
        "gemini_dom_event",
        "__AGY_GEMINI_ERR_COUNT__",
        GEMINI_DOM_BRIDGE_SOURCE,
    )
}

fn resolve_effective_main_logical_size(main_win: &tauri::Window) -> Result<(f64, f64), String> {
    let is_minimized = main_win.is_minimized().unwrap_or(false);
    let scale = main_win.scale_factor().unwrap_or(1.0);
    let phys = main_win
        .inner_size()
        .map_err(|e| format!("Failed reading window size: {e}"))?;
    let mut guard = LAST_NORMAL_MAIN_SIZE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (resolved, should_update) =
        effective_main_logical_size(is_minimized, phys.width, phys.height, scale, *guard);
    if should_update {
        *guard = resolved;
    }
    Ok(resolved)
}

fn current_main_dual_stage_bounds(
    app: &AppHandle,
    dock_width: f64,
    split_enabled: bool,
    split_ratio: f64,
) -> Result<DualStageBounds, String> {
    let main_win = app
        .get_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;
    let (win_w, win_h) = resolve_effective_main_logical_size(&main_win)?;
    Ok(compute_dual_stage_bounds(
        win_w,
        win_h,
        dock_width,
        split_enabled,
        split_ratio,
    ))
}

fn current_main_stage_bounds(app: &AppHandle, dock_width: f64) -> Result<StageBounds, String> {
    Ok(current_main_dual_stage_bounds(app, dock_width, false, DEFAULT_SPLIT_RATIO)?.primary)
}

/// Compute target StageBounds for the dock Toolkit child WebView inside window `"main"`.
pub fn resolve_dock_toolkit_bounds(app: &AppHandle, dock_width: f64) -> Result<StageBounds, String> {
    let main_win = app
        .get_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;
    let (win_w, win_h) = resolve_effective_main_logical_size(&main_win)?;
    Ok(compute_dock_body_bounds(win_w, win_h, dock_width))
}

/// Static Trusted-Types-safe script notifying a visibility-aware child WebView (`toolkit-monitor`)
/// whether it is currently shown on stage (`visible = true`) or parked off-screen (`visible = false`).
/// Deduplicates repeated relayout calls via `window.__AGY_DESKTOP_VISIBLE__`.
pub fn build_desktop_visibility_script(visible: bool) -> &'static str {
    if visible {
        "(function(){try{if(window.__AGY_DESKTOP_VISIBLE__===true)return;window.__AGY_DESKTOP_VISIBLE__=true;window.dispatchEvent(new CustomEvent('agy-desktop-visibility',{detail:{visible:true}}));}catch(_e){}})();"
    } else {
        "(function(){try{if(window.__AGY_DESKTOP_VISIBLE__===false)return;window.__AGY_DESKTOP_VISIBLE__=false;window.dispatchEvent(new CustomEvent('agy-desktop-visibility',{detail:{visible:false}}));}catch(_e){}})();"
    }
}

fn is_visibility_aware_webview(label: &str) -> bool {
    label == "toolkit-monitor"
}

fn last_applied_geometry_map() -> &'static Mutex<HashMap<String, (StageBounds, u64)>> {
    static MAP: OnceLock<Mutex<HashMap<String, (StageBounds, u64)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn active_cdp_focus_map() -> &'static Mutex<HashMap<String, HashSet<String>>> {
    static MAP: OnceLock<Mutex<HashMap<String, HashSet<String>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn current_main_scale_factor(app: &AppHandle) -> f64 {
    app.get_window("main")
        .and_then(|w| w.scale_factor().ok())
        .filter(|s| s.is_finite() && *s > 0.0)
        .map(|s| s.max(0.5))
        .unwrap_or(1.0)
}

fn sync_webview_geometry_if_changed(
    wv: &tauri::Webview,
    label: &str,
    bounds: StageBounds,
    scale: f64,
) {
    let scale_bits = scale.to_bits();
    let changed = {
        let mut guard = last_applied_geometry_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let same = guard
            .get(label)
            .map(|(prev_b, prev_s)| *prev_b == bounds && *prev_s == scale_bits)
            .unwrap_or(false);
        if !same {
            guard.insert(label.to_string(), (bounds, scale_bits));
        }
        !same
    };
    if changed {
        let _ = wv.set_position(LogicalPosition::new(bounds.x, bounds.y));
        let _ = wv.set_size(LogicalSize::new(bounds.width, bounds.height));
    }
}

fn record_webview_geometry(label: &str, bounds: StageBounds, scale: f64) {
    let mut guard = last_applied_geometry_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.insert(label.to_string(), (bounds, scale.to_bits()));
}

static MINIMIZE_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Increment and return the monotonic minimize/restore generation counter so out-of-order
/// async minimize tasks can never reparent WebViews into the keeper after a restore.
pub fn advance_minimize_epoch() -> u64 {
    MINIMIZE_EPOCH
        .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
        .wrapping_add(1)
}

pub fn current_minimize_epoch() -> u64 {
    MINIMIZE_EPOCH.load(std::sync::atomic::Ordering::Acquire)
}

pub fn invalidate_all_cached_webview_geometry() {
    let mut guard = last_applied_geometry_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.clear();
}

#[cfg(target_os = "windows")]
mod win32_webview {
    use super::{compute_local_physical_cutouts, OverlayCutoutRect, StageBounds};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::{Mutex, OnceLock};
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller, ICoreWebView2ExecuteScriptCompletedHandler, ICoreWebView2_19,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows::core::{w, Interface, HSTRING, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, RGN_DIFF,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, IsIconic, IsWindow,
        RegisterClassExW, SetLayeredWindowAttributes, SetWindowPos, ShowWindow, HWND_BOTTOM,
        HWND_TOP, LWA_ALPHA, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE,
        WNDCLASSEXW, WS_CLIPCHILDREN, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        WS_EX_TRANSPARENT, WS_POPUP,
    };

    #[derive(Clone, Copy)]
    pub(super) struct ReparentedControllerEntry {
        pub original_parent_hwnd: isize,
        pub saved_bounds: RECT,
    }

    pub(super) struct MinimizedWebviewKeeper {
        keeper_hwnd: AtomicIsize,
        reparented: Mutex<HashMap<String, ReparentedControllerEntry>>,
    }

    impl MinimizedWebviewKeeper {
        fn new() -> Self {
            Self {
                keeper_hwnd: AtomicIsize::new(0),
                reparented: Mutex::new(HashMap::new()),
            }
        }

        pub(super) fn global() -> &'static Self {
            static INSTANCE: OnceLock<MinimizedWebviewKeeper> = OnceLock::new();
            INSTANCE.get_or_init(MinimizedWebviewKeeper::new)
        }

        pub(super) fn is_keeper_hwnd(&self, hwnd: HWND) -> bool {
            let stored = self.keeper_hwnd.load(Ordering::Acquire);
            stored != 0 && stored == hwnd.0 as isize
        }

        pub(super) fn has_reparented(&self, label: &str) -> bool {
            self.reparented
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(label)
        }

        pub(super) fn forget_label(&self, label: &str) {
            self.reparented
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(label);
        }

        pub(super) fn drain_reparented(&self) -> Vec<(String, ReparentedControllerEntry)> {
            let mut guard = self.reparented.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().collect()
        }

        /// Lazily create the hidden non-iconic 1x1 layered WS_POPUP host HWND on the Win32 UI thread.
        pub(super) fn ensure_keeper_hwnd_on_ui_thread(&self) -> Option<HWND> {
            let existing = self.keeper_hwnd.load(Ordering::Acquire);
            if existing != 0 {
                let hwnd = HWND(existing as *mut std::ffi::c_void);
                if unsafe { IsWindow(Some(hwnd)).as_bool() } {
                    return Some(hwnd);
                }
                self.keeper_hwnd.store(0, Ordering::Release);
            }

            unsafe extern "system" fn keeper_wnd_proc(
                hwnd: HWND,
                msg: u32,
                wparam: WPARAM,
                lparam: LPARAM,
            ) -> LRESULT {
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }

            let class_name = w!("AGY_MINIMIZED_KEEPER_HOST");
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(keeper_wnd_proc),
                lpszClassName: class_name,
                ..Default::default()
            };
            unsafe {
                let _ = RegisterClassExW(&wc);
                let Ok(hwnd) = CreateWindowExW(
                    WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT,
                    class_name,
                    PCWSTR::null(),
                    WS_POPUP | WS_CLIPCHILDREN,
                    0,
                    0,
                    1,
                    1,
                    None,
                    None,
                    None,
                    None,
                ) else {
                    return None;
                };
                let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 1, LWA_ALPHA);
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_BOTTOM),
                    0,
                    0,
                    1,
                    1,
                    SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
                );
                self.keeper_hwnd.store(hwnd.0 as isize, Ordering::Release);
                Some(hwnd)
            }
        }

        pub(super) fn attach_controller_on_ui_thread(
            &self,
            label: &str,
            controller: &ICoreWebView2Controller,
            main_hwnd_raw: isize,
            expected_epoch: Option<u64>,
            fallback_phys_size: (i32, i32),
            keep_normal_memory: bool,
        ) {
            if let Some(exp) = expected_epoch {
                if super::current_minimize_epoch() != exp {
                    return;
                }
            }
            if main_hwnd_raw != 0 {
                let main_hwnd = HWND(main_hwnd_raw as *mut std::ffi::c_void);
                if unsafe { !IsIconic(main_hwnd).as_bool() } {
                    return;
                }
            }
            let Some(keeper_hwnd) = self.ensure_keeper_hwnd_on_ui_thread() else {
                return;
            };
            unsafe {
                let mut current_parent = HWND::default();
                if controller.ParentWindow(&mut current_parent).is_err()
                    || current_parent.0.is_null()
                {
                    return;
                }
                if current_parent != keeper_hwnd {
                    let mut bounds = RECT::default();
                    let _ = controller.Bounds(&mut bounds);
                    if bounds.right <= bounds.left || bounds.bottom <= bounds.top {
                        bounds = RECT {
                            left: 0,
                            top: 0,
                            right: fallback_phys_size.0.max(320),
                            bottom: fallback_phys_size.1.max(240),
                        };
                    }
                    {
                        let mut guard = self.reparented.lock().unwrap_or_else(|e| e.into_inner());
                        guard
                            .entry(label.to_string())
                            .or_insert(ReparentedControllerEntry {
                                original_parent_hwnd: current_parent.0 as isize,
                                saved_bounds: bounds,
                            });
                    }
                    let _ = controller.SetParentWindow(keeper_hwnd);
                    let _ = controller.SetBounds(bounds);
                    let _ = controller.NotifyParentWindowPositionChanged();
                }
                let _ = controller.SetIsVisible(true);
                set_controller_memory_target(controller, !keep_normal_memory);
            }
        }

        pub(super) fn destroy_on_ui_thread(&self) {
            let stored = self.keeper_hwnd.swap(0, Ordering::AcqRel);
            if stored != 0 {
                let hwnd = HWND(stored as *mut std::ffi::c_void);
                unsafe {
                    if IsWindow(Some(hwnd)).as_bool() {
                        let _ = DestroyWindow(hwnd);
                    }
                }
            }
        }
    }

    pub(super) fn set_controller_memory_target(controller: &ICoreWebView2Controller, low: bool) {
        unsafe {
            if let Ok(core_wv) = controller.CoreWebView2() {
                if let Ok(wv19) = core_wv.cast::<ICoreWebView2_19>() {
                    let level = if low {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    };
                    let _ = wv19.SetMemoryUsageTargetLevel(level);
                }
            }
        }
    }

    pub(super) fn call_cdp_method_on_controller(
        controller: &ICoreWebView2Controller,
        method: &str,
        params_json: &str,
    ) {
        unsafe {
            if let Ok(core_wv) = controller.CoreWebView2() {
                let method_h = HSTRING::from(method);
                let params_h = HSTRING::from(params_json);
                let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                    |_hr, _result| Ok(()),
                ));
                let _ = core_wv.CallDevToolsProtocolMethod(&method_h, &params_h, &handler);
            }
        }
    }

    /// Sequence CDP `Page.setWebLifecycleState("active")` -> `Emulation.setFocusEmulationEnabled(true)`
    /// -> `ICoreWebView2::ExecuteScript` strictly in completion order on the STA UI thread so
    /// 0-wait actuation scripts never race ahead of lifecycle/focus activation.
    pub(super) fn run_cdp_activate_then_eval(
        controller: &ICoreWebView2Controller,
        script: String,
    ) {
        unsafe {
            let Ok(core_wv) = controller.CoreWebView2() else {
                return;
            };
            let script_for_fallback = script.clone();
            let core_for_step2 = core_wv.clone();
            let step1_method = HSTRING::from("Page.setWebLifecycleState");
            let step1_params = HSTRING::from(r#"{"state":"active"}"#);
            let step1_handler =
                CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |_hr, _res| {
                    let core_for_eval = core_for_step2.clone();
                    let script_for_eval = script.clone();
                    let step2_method = HSTRING::from("Emulation.setFocusEmulationEnabled");
                    let step2_params = HSTRING::from(r#"{"enabled":true}"#);
                    let step2_handler = CallDevToolsProtocolMethodCompletedHandler::create(
                        Box::new(move |_hr2, _res2| {
                            let script_h = HSTRING::from(script_for_eval.as_str());
                            let _ = core_for_eval.ExecuteScript(
                                &script_h,
                                None::<&ICoreWebView2ExecuteScriptCompletedHandler>,
                            );
                            Ok(())
                        }),
                    );
                    if core_for_step2
                        .CallDevToolsProtocolMethod(&step2_method, &step2_params, &step2_handler)
                        .is_err()
                    {
                        let script_h = HSTRING::from(script.as_str());
                        let _ = core_for_step2.ExecuteScript(
                            &script_h,
                            None::<&ICoreWebView2ExecuteScriptCompletedHandler>,
                        );
                    }
                    Ok(())
                }));
            if core_wv
                .CallDevToolsProtocolMethod(&step1_method, &step1_params, &step1_handler)
                .is_err()
            {
                let script_h = HSTRING::from(script_for_fallback.as_str());
                let _ = core_wv.ExecuteScript(
                    &script_h,
                    None::<&ICoreWebView2ExecuteScriptCompletedHandler>,
                );
            }
        }
    }

    pub(super) enum PresentationMode {
        VisibleNormal,
        VisibleOverlayCutouts(Vec<OverlayCutoutRect>),
        BackgroundParked,
    }

    pub(super) fn apply_controller_presentation(
        controller: &ICoreWebView2Controller,
        bounds: StageBounds,
        scale: f64,
        mode: &PresentationMode,
    ) {
        unsafe {
            let mut hwnd = HWND::default();
            if controller.ParentWindow(&mut hwnd).is_err() || hwnd.0.is_null() {
                return;
            }
            // Never apply child clipping/Z-order to the minimized keeper popup itself.
            if MinimizedWebviewKeeper::global().is_keeper_hwnd(hwnd) {
                set_controller_memory_target(
                    controller,
                    matches!(mode, PresentationMode::BackgroundParked),
                );
                return;
            }
            match mode {
                PresentationMode::VisibleNormal => {
                    let _ = SetWindowRgn(hwnd, None, true);
                    let _ = SetWindowPos(
                        hwnd,
                        Some(HWND_TOP),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                    );
                    set_controller_memory_target(controller, false);
                }
                PresentationMode::VisibleOverlayCutouts(cutouts) => {
                    if cutouts.is_empty() {
                        let empty_rgn = CreateRectRgn(0, 0, 0, 0);
                        if !empty_rgn.is_invalid() && SetWindowRgn(hwnd, Some(empty_rgn), true) == 0
                        {
                            let _ = DeleteObject(empty_rgn.into());
                        }
                    } else {
                        let mut rc = RECT::default();
                        let (phys_w, phys_h) = if GetClientRect(hwnd, &mut rc).is_ok()
                            && rc.right > rc.left
                            && rc.bottom > rc.top
                        {
                            (rc.right - rc.left, rc.bottom - rc.top)
                        } else {
                            let safe_scale = if scale.is_finite() && scale > 0.0 {
                                scale.max(0.5)
                            } else {
                                1.0
                            };
                            (
                                (bounds.width * safe_scale).round() as i32,
                                (bounds.height * safe_scale).round() as i32,
                            )
                        };
                        let local_cuts =
                            compute_local_physical_cutouts(bounds, phys_w, phys_h, scale, cutouts);
                        if local_cuts.is_empty() {
                            let _ = SetWindowRgn(hwnd, None, true);
                        } else {
                            let acc = CreateRectRgn(0, 0, phys_w, phys_h);
                            if !acc.is_invalid() {
                                for (x1, y1, x2, y2) in local_cuts {
                                    let cut = CreateRectRgn(x1, y1, x2, y2);
                                    if !cut.is_invalid() {
                                        let _ = CombineRgn(Some(acc), Some(acc), Some(cut), RGN_DIFF);
                                        let _ = DeleteObject(cut.into());
                                    }
                                }
                                if SetWindowRgn(hwnd, Some(acc), true) == 0 {
                                    let _ = DeleteObject(acc.into());
                                }
                            }
                        }
                    }
                    let _ = SetWindowPos(
                        hwnd,
                        Some(HWND_TOP),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                    );
                    set_controller_memory_target(controller, false);
                }
                PresentationMode::BackgroundParked => {
                    let empty_rgn = CreateRectRgn(0, 0, 0, 0);
                    if !empty_rgn.is_invalid() && SetWindowRgn(hwnd, Some(empty_rgn), true) == 0 {
                        let _ = DeleteObject(empty_rgn.into());
                    }
                    let _ = SetWindowPos(
                        hwnd,
                        Some(HWND_BOTTOM),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                    );
                    set_controller_memory_target(controller, true);
                }
            }
        }
    }
}

/// Set WebView2 `ICoreWebView2_19` memory usage target level (`Low` when parked/backgrounded,
/// `Normal` when visible on stage/dock or during active message actuation).
pub fn set_webview_memory_target(wv: &tauri::Webview, low: bool) {
    #[cfg(target_os = "windows")]
    {
        let _ = wv.with_webview(move |platform_wv| {
            win32_webview::set_controller_memory_target(&platform_wv.controller(), low);
        });
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (wv, low);
    }
}

/// Reparent live `gemini-*` child WebView controllers to the non-iconic hidden keeper host
/// when the `main` window is minimized so Chromium `BeginFrame` / `rAF` stays alive without un-minimizing.
pub fn attach_gemini_webviews_to_minimized_keeper(
    app: &AppHandle,
    labels: &[String],
    active_label: Option<&str>,
    fallback_bounds: StageBounds,
    expected_epoch: u64,
) {
    #[cfg(target_os = "windows")]
    {
        if current_minimize_epoch() != expected_epoch {
            return;
        }
        let main_hwnd_raw = app
            .get_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        let scale = current_main_scale_factor(app);
        let fallback_phys = (
            (fallback_bounds.width * scale).round() as i32,
            (fallback_bounds.height * scale).round() as i32,
        );
        for label in labels {
            if !label.starts_with("gemini-") {
                continue;
            }
            if let Some(wv) = app.get_webview(label) {
                let lbl = label.clone();
                let keep_normal = active_label == Some(label.as_str());
                let _ = wv.with_webview(move |platform_wv| {
                    win32_webview::MinimizedWebviewKeeper::global().attach_controller_on_ui_thread(
                        &lbl,
                        &platform_wv.controller(),
                        main_hwnd_raw,
                        Some(expected_epoch),
                        fallback_phys,
                        keep_normal,
                    );
                });
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, labels, active_label, fallback_bounds, expected_epoch);
    }
}

/// Restore all `gemini-*` WebView controllers from the minimized keeper back to their original
/// `wry` child container HWNDs inside `main` when `main` restores from minimized state.
pub fn restore_all_gemini_from_minimized_keeper(app: &AppHandle) -> bool {
    #[cfg(target_os = "windows")]
    {
        let entries = win32_webview::MinimizedWebviewKeeper::global().drain_reparented();
        if entries.is_empty() {
            return false;
        }
        for (label, entry) in entries {
            last_applied_geometry_map()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&label);
            if let Some(wv) = app.get_webview(&label) {
                let _ = wv.with_webview(move |platform_wv| {
                    use windows::Win32::Foundation::HWND;
                    use windows::Win32::UI::WindowsAndMessaging::IsWindow;
                    let orig = HWND(entry.original_parent_hwnd as *mut std::ffi::c_void);
                    unsafe {
                        if IsWindow(Some(orig)).as_bool() {
                            let controller = platform_wv.controller();
                            let _ = controller.SetParentWindow(orig);
                            let _ = controller.SetBounds(entry.saved_bounds);
                            let _ = controller.NotifyParentWindowPositionChanged();
                            let _ = controller.SetIsVisible(true);
                        }
                    }
                });
            }
        }
        true
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        false
    }
}

/// Clean up the minimized keeper HWND on application exit.
pub fn shutdown_minimized_keeper(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        let _ = app.run_on_main_thread(|| {
            win32_webview::MinimizedWebviewKeeper::global().destroy_on_ui_thread();
        });
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

/// Prepare a `gemini-*` child WebView for programmatic actuation and execute `script` strictly
/// after CDP `Page.setWebLifecycleState({"state":"active"})` and
/// `Emulation.setFocusEmulationEnabled({"enabled":true})` complete on the UI thread.
pub fn eval_gemini_script_with_cdp_focus(
    app: &AppHandle,
    label: &str,
    delivery_key: &str,
    script: &str,
) -> Result<(), String> {
    let wv = app
        .get_webview(label)
        .ok_or_else(|| format!("WebView '{label}' is not active (hibernated or closed)."))?;
    if !label.starts_with("gemini-") {
        return wv
            .eval(script)
            .map_err(|e| format!("Failed evaluating script in '{label}': {e}"));
    }
    {
        let mut guard = active_cdp_focus_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard
            .entry(label.to_string())
            .or_default()
            .insert(delivery_key.to_string());
    }
    #[cfg(target_os = "windows")]
    {
        let main_hwnd_raw = app
            .get_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        let fallback_phys = {
            let scale = current_main_scale_factor(app);
            let (lw, lh) = *LAST_NORMAL_MAIN_SIZE
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let sb = compute_stage_bounds(lw, lh, DEFAULT_DOCK_WIDTH);
            (
                (sb.width * scale).round() as i32,
                (sb.height * scale).round() as i32,
            )
        };
        let lbl = label.to_string();
        let script_owned = script.to_string();
        wv.with_webview(move |platform_wv| {
            let controller = platform_wv.controller();
            // On-UI-thread IsIconic check avoids stale off-thread minimize races.
            win32_webview::MinimizedWebviewKeeper::global().attach_controller_on_ui_thread(
                &lbl,
                &controller,
                main_hwnd_raw,
                None,
                fallback_phys,
                true,
            );
            win32_webview::set_controller_memory_target(&controller, false);
            win32_webview::run_cdp_activate_then_eval(&controller, script_owned);
        })
        .map_err(|e| format!("Failed dispatching CDP actuation script in '{label}': {e}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        wv.eval(script)
            .map_err(|e| format!("Failed evaluating script in '{label}': {e}"))
    }
}

/// Complete a Gemini actuation cycle (called on `delivery_result` or timeout/error cleanup):
/// unconditionally disables CDP `Emulation.setFocusEmulationEnabled({"enabled":false})` once no
/// other in-flight delivery remains (preventing background focus-emulation leaks), and restores
/// `MemoryUsageTargetLevel(LOW)` for non-visible background tabs.
pub fn finish_gemini_webview_actuation(
    app: &AppHandle,
    label: &str,
    delivery_key: &str,
    is_visible_on_stage: bool,
) {
    if !label.starts_with("gemini-") {
        return;
    }
    let still_active = {
        let mut guard = active_cdp_focus_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(keys) = guard.get_mut(label) else {
            return;
        };
        if delivery_key.is_empty() {
            keys.clear();
        } else if !keys.remove(delivery_key) {
            return;
        }
        let rem = !keys.is_empty();
        if !rem {
            guard.remove(label);
        }
        rem
    };
    if still_active {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        let should_drop_to_low_mem = !is_visible_on_stage;
        if let Some(wv) = app.get_webview(label) {
            let _ = wv.with_webview(move |platform_wv| {
                let controller = platform_wv.controller();
                win32_webview::call_cdp_method_on_controller(
                    &controller,
                    "Emulation.setFocusEmulationEnabled",
                    r#"{"enabled":false}"#,
                );
                if should_drop_to_low_mem {
                    win32_webview::set_controller_memory_target(&controller, true);
                }
            });
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, is_visible_on_stage);
    }
}

/// Park a live background child WebView at primary stage bounds with an empty `0x0` Win32 region,
/// `HWND_BOTTOM`, and `MemoryUsageTargetLevel(LOW)` on Windows (zero `WM_SIZE` resize, zero reload flash).
/// Falls back to off-screen positioning on non-Windows platforms.
pub fn park_webview_at_stage_bounds(app: &AppHandle, label: &str, stage_bounds: StageBounds) {
    if let Some(wv) = app.get_webview(label) {
        #[cfg(target_os = "windows")]
        {
            if !win32_webview::MinimizedWebviewKeeper::global().has_reparented(label) {
                let scale = current_main_scale_factor(app);
                sync_webview_geometry_if_changed(&wv, label, stage_bounds, scale);
                let _ = wv.with_webview(move |platform_wv| {
                    win32_webview::apply_controller_presentation(
                        &platform_wv.controller(),
                        stage_bounds,
                        scale,
                        &win32_webview::PresentationMode::BackgroundParked,
                    );
                });
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = stage_bounds;
            let _ = wv.set_position(LogicalPosition::new(PARK_POS_X, TOP_BAR_HEIGHT));
            let _ = wv.set_size(LogicalSize::new(PARK_SIZE_W, PARK_SIZE_H));
        }
        if is_visibility_aware_webview(label) {
            let _ = wv.eval(build_desktop_visibility_script(false));
        }
    }
}

/// Park a live child WebView using current main stage bounds (preserving dimensions on Windows).
pub fn park_webview(app: &AppHandle, label: &str) {
    let stage_bounds = current_main_stage_bounds(app, DEFAULT_DOCK_WIDTH).unwrap_or_else(|_| {
        compute_stage_bounds(
            DEFAULT_MAIN_LOGICAL_WIDTH,
            DEFAULT_MAIN_LOGICAL_HEIGHT,
            DEFAULT_DOCK_WIDTH,
        )
    });
    park_webview_at_stage_bounds(app, label, stage_bounds);
}

/// Position a live child WebView cleanly into the target stage/dock rectangle and apply either
/// unclipped visible presentation or `SetWindowRgn` modal cutouts (zero resize/move when overlay toggles).
pub fn position_webview_with_overlay(
    app: &AppHandle,
    label: &str,
    bounds: StageBounds,
    overlay_open: bool,
    overlay_cutouts: &[OverlayCutoutRect],
) {
    if let Some(wv) = app.get_webview(label) {
        #[cfg(target_os = "windows")]
        {
            if !win32_webview::MinimizedWebviewKeeper::global().has_reparented(label) {
                let scale = current_main_scale_factor(app);
                sync_webview_geometry_if_changed(&wv, label, bounds, scale);
                let mode = if overlay_open {
                    win32_webview::PresentationMode::VisibleOverlayCutouts(overlay_cutouts.to_vec())
                } else {
                    win32_webview::PresentationMode::VisibleNormal
                };
                let _ = wv.with_webview(move |platform_wv| {
                    win32_webview::apply_controller_presentation(
                        &platform_wv.controller(),
                        bounds,
                        scale,
                        &mode,
                    );
                });
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = overlay_cutouts;
            if overlay_open {
                let _ = wv.set_position(LogicalPosition::new(PARK_POS_X, TOP_BAR_HEIGHT));
                let _ = wv.set_size(LogicalSize::new(PARK_SIZE_W, PARK_SIZE_H));
            } else {
                let _ = wv.set_position(LogicalPosition::new(bounds.x, bounds.y));
                let _ = wv.set_size(LogicalSize::new(bounds.width, bounds.height));
            }
        }
        if is_visibility_aware_webview(label) {
            let _ = wv.eval(build_desktop_visibility_script(true));
        }
    }
}

/// Position a live child WebView cleanly into the right stage rectangle without overlay clipping.
pub fn position_webview(app: &AppHandle, label: &str, bounds: StageBounds) {
    position_webview_with_overlay(app, label, bounds, false, &[]);
}

/// Build a loopback-scoped one-shot initialization script that seeds `agy_session_csrf_token` for local Antigravity Hub
/// when `agy --hub` exposes its session token via `hub_<port>.json` instead of `#t=<bootstrapToken>` on stdout.
/// Uses a `sessionStorage` once-guard so reloads/F5 never overwrite a fresher `/auth`-exchanged or refreshed token.
pub fn build_hub_csrf_init_script(expected_origin: &str, csrf_token: &str) -> String {
    let origin_json = serde_json::to_string(expected_origin).unwrap_or_else(|_| "\"\"".into());
    let token_json = serde_json::to_string(csrf_token).unwrap_or_else(|_| "\"\"".into());
    let expected_port = Url::parse(expected_origin)
        .ok()
        .and_then(|u| u.port_or_known_default())
        .map(|p| p.to_string())
        .unwrap_or_default();
    let port_json = serde_json::to_string(&expected_port).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function () {{
  try {{
    if (!window.location) return;
    var isLoopback = window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
    var sameOrigin = window.location.origin === {origin_json} || (isLoopback && (!{port_json} || window.location.port === {port_json}));
    if (!sameOrigin) return;
    if (window.location.hash && window.location.hash.indexOf('t=') !== -1) return;
    if (window.sessionStorage.getItem('__agy_hub_csrf_seeded') === '1') return;
    window.sessionStorage.setItem('__agy_hub_csrf_seeded', '1');
    window.localStorage.setItem('agy_session_csrf_token', {token_json});
    if (window.__APP_CONFIG__ && !window.__APP_CONFIG__.csrfToken) {{
      window.__APP_CONFIG__.csrfToken = {token_json};
    }}
  }} catch (_e) {{}}
}})();"#
    )
}

/// Build a gentle CSRF + soft-reconnect helper evaluated in the live `agy-hub` WebView after
/// hot-failover swaps the gateway's upstream backend on the exact same origin.
pub fn build_hub_failover_sync_script(expected_origin: &str, csrf_token: Option<&str>) -> String {
    let origin_json = serde_json::to_string(expected_origin).unwrap_or_else(|_| "\"\"".into());
    let token_json = csrf_token
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|t| serde_json::to_string(t).ok())
        .unwrap_or_else(|| "null".into());
    format!(
        r#"(function () {{
  try {{
    if (!window.location || window.location.origin !== {origin_json}) return;
    var nextTok = {token_json};
    if (nextTok && window.localStorage) {{
      window.sessionStorage.setItem('__agy_hub_csrf_seeded', '1');
      window.localStorage.setItem('agy_session_csrf_token', nextTok);
      if (window.__APP_CONFIG__) {{
        window.__APP_CONFIG__.csrfToken = nextTok;
      }}
    }}
    try {{ window.dispatchEvent(new Event('online')); }} catch (_e) {{}}
    window.setTimeout(function () {{
      try {{
        var bodyText = (document.body && document.body.innerText) ? document.body.innerText.toLowerCase() : '';
        var disconnected = bodyText.indexOf('connection lost') !== -1 || bodyText.indexOf('lost connection') !== -1;
        if (disconnected) {{
          var now = Date.now();
          var last = Number(window.sessionStorage.getItem('__agy_hub_last_heal_reload') || '0');
          if (now - last > 8000) {{
            window.sessionStorage.setItem('__agy_hub_last_heal_reload', String(now));
            window.location.reload();
          }}
        }}
      }} catch (_e) {{}}
    }}, 900);
  }} catch (_e) {{}}
}})();"#
    )
}

/// Sync updated CSRF token and trigger a gentle soft-reconnect on a live `agy-hub` WebView after gateway failover.
pub fn sync_hub_webview_after_failover(
    app: &AppHandle,
    label: &str,
    gateway_url: &str,
    csrf_token: Option<&str>,
) -> Result<(), String> {
    let Some(wv) = app.get_webview(label) else {
        return Ok(());
    };
    let parsed = Url::parse(gateway_url).map_err(|e| format!("Invalid gateway URL: {e}"))?;
    let expected_origin = parsed.origin().ascii_serialization();
    let script = build_hub_failover_sync_script(&expected_origin, csrf_token);
    wv.eval(&script)
        .map_err(|e| format!("Failed syncing Hub WebView '{label}' after failover: {e}"))
}

/// Open (or focus if already live) a native child WebView inside window `"main"`.
/// MUST be called from an `async` command / non-UI thread on Windows to avoid WebView2 deadlocks.
pub fn open_or_focus_child_webview(
    app: &AppHandle,
    label: &str,
    kind: TabKind,
    raw_url: &str,
    dock_width: f64,
    overlay_open: bool,
    previous_active: Option<&str>,
) -> Result<(), String> {
    open_or_focus_child_webview_with_csrf(
        app,
        label,
        kind,
        raw_url,
        dock_width,
        overlay_open,
        previous_active,
        None,
    )
}

/// Variant of `open_or_focus_child_webview` that also seeds an origin-scoped CSRF token for `TabKind::AgyHub`.
#[allow(clippy::too_many_arguments)]
pub fn open_or_focus_child_webview_with_csrf(
    app: &AppHandle,
    label: &str,
    kind: TabKind,
    raw_url: &str,
    dock_width: f64,
    overlay_open: bool,
    previous_active: Option<&str>,
    hub_csrf_token: Option<&str>,
) -> Result<(), String> {
    let bounds = current_main_stage_bounds(app, dock_width)?;
    if let Some(prev) = previous_active {
        if prev != label {
            park_webview(app, prev);
        }
    }
    open_or_focus_child_webview_in_bounds(
        app,
        label,
        kind,
        raw_url,
        bounds,
        overlay_open,
        hub_csrf_token,
    )
}

/// Open or reuse a native child WebView positioned inside explicit `StageBounds` (supporting single or dual-stage split).
/// Uses in-place `existing.navigate(parsed_url)` on origin transitions for `AgyHub` / `AgyToolkit` to avoid
/// `existing.close()` + `add_child` duplicate-label races in WebView2.
#[allow(clippy::too_many_arguments)]
pub fn open_or_focus_child_webview_in_bounds(
    app: &AppHandle,
    label: &str,
    kind: TabKind,
    raw_url: &str,
    bounds: StageBounds,
    overlay_open: bool,
    hub_csrf_token: Option<&str>,
) -> Result<(), String> {
    let parsed_url = if kind == TabKind::Colab {
        validate_colab_url(raw_url)?
    } else {
        let allow_file = matches!(kind, TabKind::AgyToolkit | TabKind::PluginPanel);
        validate_child_url(raw_url, allow_file)?
    };
    let expected_origin = parsed_url.origin().ascii_serialization();

    if let Some(existing) = app.get_webview(label) {
        if matches!(
            kind,
            TabKind::AgyHub | TabKind::AgyToolkit | TabKind::UsagePanel
        ) {
            let current_origin = existing
                .url()
                .ok()
                .map(|u| u.origin().ascii_serialization());
            let has_bootstrap_fragment = parsed_url
                .fragment()
                .map(|f| f.contains("t="))
                .unwrap_or(false);
            let origin_changed = current_origin
                .as_deref()
                .map(|o| o != expected_origin)
                .unwrap_or(true);

            if origin_changed || has_bootstrap_fragment {
                let _ = existing.navigate(parsed_url.clone());
            }
            if kind == TabKind::AgyHub {
                if let Some(token) = hub_csrf_token.filter(|t| !t.trim().is_empty()) {
                    let origin_json =
                        serde_json::to_string(&expected_origin).unwrap_or_else(|_| "\"\"".into());
                    let token_json =
                        serde_json::to_string(token).unwrap_or_else(|_| "\"\"".into());
                    let refresh_js = format!(
                        "(function(){{ try {{ if (window.location.origin === {origin_json} && window.localStorage.getItem('agy_session_csrf_token') !== {token_json}) {{ window.sessionStorage.setItem('__agy_hub_csrf_seeded', '1'); window.localStorage.setItem('agy_session_csrf_token', {token_json}); if (window.__APP_CONFIG__) window.__APP_CONFIG__.csrfToken = {token_json}; window.location.reload(); }} }} catch(_e) {{}} }})();"
                    );
                    let _ = existing.eval(&refresh_js);
                    if origin_changed {
                        let app_clone = app.clone();
                        let label_owned = label.to_string();
                        tauri::async_runtime::spawn(async move {
                            for delay_ms in [450u64, 1200u64] {
                                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                                if let Some(wv) = app_clone.get_webview(&label_owned) {
                                    let _ = wv.eval(&refresh_js);
                                }
                            }
                        });
                    }
                }
            }
        }
        if overlay_open {
            position_webview_with_overlay(app, label, bounds, true, &[]);
        } else {
            position_webview(app, label, bounds);
        }
        return Ok(());
    }

    let main_win = app
        .get_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;

    let profile_dir = shared_webview2_profile_dir();
    let _ = std::fs::create_dir_all(&profile_dir);

    // Keep native Edge WebView2 User-Agent completely unmodified (no `.user_agent(...)` call)
    // so Google Sign-In (`accounts.google.com`) Sec-CH-UA Client Hints match seamlessly.
    let mut builder = WebviewBuilder::new(label, WebviewUrl::External(parsed_url))
        .data_directory(profile_dir);

    #[cfg(target_os = "windows")]
    {
        builder = builder.additional_browser_args(ANTI_THROTTLE_BROWSER_ARGS);
    }

    if kind == TabKind::AgyToolkit {
        // AGY Toolkit renders `/monitor.html` inside a same-origin `<iframe id="tk-frame">`;
        // inject into all frames so Ctrl+K / Ctrl+\ / Ctrl+Shift+\ work while focused in the monitor.
        // Do NOT bake boot-time `overlay_open` into initialization_script (a later reload would reset visibility);
        // live visibility is pushed dynamically via eval on park/show transitions.
        builder = builder.initialization_script_for_all_frames(build_child_hotkey_relay_script());
    } else if matches!(
        kind,
        TabKind::Gemini
            | TabKind::Colab
            | TabKind::AgyHub
            | TabKind::AgyRemote
            | TabKind::UsagePanel
    ) {
        builder = builder.initialization_script(build_child_hotkey_relay_script());
    }

    if kind == TabKind::Gemini {
        builder = builder.initialization_script(&build_gemini_init_script(label));
    } else if kind == TabKind::Colab {
        builder = builder.initialization_script(&build_colab_init_script(label));
    } else if kind == TabKind::AgyHub {
        if let Some(token) = hub_csrf_token.filter(|t| !t.trim().is_empty()) {
            builder =
                builder.initialization_script(&build_hub_csrf_init_script(&expected_origin, token));
        }
    }

    let new_win_kind = kind;
    builder = builder.on_new_window(move |url, _features| {
        match classify_new_window_request(new_win_kind, &url) {
            NewWindowDecision::AllowNativePopup => tauri::webview::NewWindowResponse::Allow,
            NewWindowDecision::OpenExternally => {
                let target = url.to_string();
                tauri::async_runtime::spawn_blocking(move || {
                    let _ = crate::open_local_or_external_target(&target, None);
                });
                tauri::webview::NewWindowResponse::Deny
            }
            NewWindowDecision::Deny => tauri::webview::NewWindowResponse::Deny,
        }
    });

    let nav_kind = kind;
    builder = builder.on_navigation(move |url| match classify_navigation_request(nav_kind, url) {
        NavigationDecision::AllowInWebview => true,
        NavigationDecision::OpenExternallyAndCancel => {
            let target = url.to_string();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = crate::open_local_or_external_target(&target, None);
            });
            false
        }
        NavigationDecision::Cancel => false,
    });

    #[cfg(target_os = "windows")]
    let (pos, size) = (
        LogicalPosition::new(bounds.x, bounds.y),
        LogicalSize::new(bounds.width, bounds.height),
    );
    #[cfg(not(target_os = "windows"))]
    let (pos, size) = if overlay_open {
        (
            LogicalPosition::new(PARK_POS_X, TOP_BAR_HEIGHT),
            LogicalSize::new(PARK_SIZE_W, PARK_SIZE_H),
        )
    } else {
        (
            LogicalPosition::new(bounds.x, bounds.y),
            LogicalSize::new(bounds.width, bounds.height),
        )
    };

    main_win
        .add_child(builder, pos, size)
        .map_err(|e| format!("Failed creating child WebView '{label}': {e}"))?;

    #[cfg(target_os = "windows")]
    {
        let scale = current_main_scale_factor(app);
        record_webview_geometry(label, bounds, scale);
        let main_hwnd_raw = main_win.hwnd().ok().map(|h| h.0 as isize).unwrap_or(0);
        let main_is_minimized = main_win.is_minimized().unwrap_or(false);
        let fallback_phys = (
            (bounds.width * scale).round() as i32,
            (bounds.height * scale).round() as i32,
        );
        if let Some(wv) = app.get_webview(label) {
            let lbl = label.to_string();
            let mode = if overlay_open {
                win32_webview::PresentationMode::VisibleOverlayCutouts(Vec::new())
            } else {
                win32_webview::PresentationMode::VisibleNormal
            };
            let attach_keeper = kind == TabKind::Gemini && main_is_minimized;
            let _ = wv.with_webview(move |platform_wv| {
                let controller = platform_wv.controller();
                if attach_keeper {
                    win32_webview::MinimizedWebviewKeeper::global().attach_controller_on_ui_thread(
                        &lbl,
                        &controller,
                        main_hwnd_raw,
                        None,
                        fallback_phys,
                        true,
                    );
                } else {
                    win32_webview::apply_controller_presentation(
                        &controller,
                        bounds,
                        scale,
                        &mode,
                    );
                }
            });
        }
    }

    #[cfg(not(target_os = "windows"))]
    if is_visibility_aware_webview(label) && overlay_open {
        if let Some(wv) = app.get_webview(label) {
            let _ = wv.eval(build_desktop_visibility_script(false));
        }
    }

    Ok(())
}

/// Re-apply single, dual-stage, or dock-hosted Toolkit geometry across all live child WebViews
/// (resize, splitter drag, split toggle, dock tab switch, or overlay modal cutout).
#[allow(clippy::too_many_arguments)]
pub fn relayout_all_children(
    app: &AppHandle,
    all_tab_labels: &[String],
    active_label: Option<&str>,
    secondary_label: Option<&str>,
    dock_width: f64,
    split_enabled: bool,
    split_ratio: f64,
    overlay_open: bool,
    overlay_cutouts: &[OverlayCutoutRect],
    dock_toolkit_active: bool,
) {
    let effective_split = split_enabled
        && secondary_label.is_some()
        && secondary_label != active_label;
    let Ok(dual) =
        current_main_dual_stage_bounds(app, dock_width, effective_split, split_ratio)
    else {
        return;
    };
    let dock_bounds = if dock_toolkit_active {
        resolve_dock_toolkit_bounds(app, dock_width).ok()
    } else {
        None
    };
    let mut handled_toolkit = false;
    for label in all_tab_labels {
        if label == "toolkit-monitor" {
            handled_toolkit = true;
        }
        if active_label == Some(label.as_str()) {
            position_webview_with_overlay(app, label, dual.primary, overlay_open, overlay_cutouts);
        } else if effective_split && secondary_label == Some(label.as_str()) {
            if let Some(sec_bounds) = dual.secondary {
                position_webview_with_overlay(
                    app,
                    label,
                    sec_bounds,
                    overlay_open,
                    overlay_cutouts,
                );
            } else {
                park_webview_at_stage_bounds(app, label, dual.primary);
            }
        } else if dock_toolkit_active && label == "toolkit-monitor" {
            if let Some(db) = dock_bounds {
                position_webview_with_overlay(app, label, db, overlay_open, overlay_cutouts);
            } else {
                park_webview_at_stage_bounds(app, label, dual.primary);
            }
        } else {
            park_webview_at_stage_bounds(app, label, dual.primary);
        }
    }
    if !handled_toolkit && app.get_webview("toolkit-monitor").is_some() {
        if dock_toolkit_active {
            if let Some(db) = dock_bounds {
                position_webview_with_overlay(
                    app,
                    "toolkit-monitor",
                    db,
                    overlay_open,
                    overlay_cutouts,
                );
            } else {
                park_webview_at_stage_bounds(app, "toolkit-monitor", dual.primary);
            }
        } else {
            park_webview_at_stage_bounds(app, "toolkit-monitor", dual.primary);
        }
    }
}

/// Compute target StageBounds for opening a primary or secondary tab inside current layout.
pub fn resolve_pane_bounds(
    app: &AppHandle,
    dock_width: f64,
    split_enabled: bool,
    split_ratio: f64,
    is_secondary: bool,
) -> Result<StageBounds, String> {
    let dual = current_main_dual_stage_bounds(app, dock_width, split_enabled, split_ratio)?;
    if is_secondary {
        Ok(dual.secondary.unwrap_or(dual.primary))
    } else {
        Ok(dual.primary)
    }
}

/// Compute clamped logical bounds for the anchored Usage Monitor floating popup.
/// Aligns the popup's right edge with `anchor_right` right below `anchor_bottom`,
/// matching Antigravity's popover geometry (`POPOVER_BASE_WIDTH = 540` scaled by `fontScale`)
/// while honoring `popoverWidthMode`/`popoverWidth`.
pub fn compute_usage_popup_bounds(
    win_w: f64,
    win_h: f64,
    anchor_right: f64,
    anchor_bottom: f64,
    configured_width: u32,
    width_mode: &str,
    font_scale: &str,
) -> StageBounds {
    let margin = 12.0;
    let safe_win_w = if win_w.is_finite() { win_w.max(360.0) } else { 1366.0 };
    let safe_win_h = if win_h.is_finite() { win_h.max(420.0) } else { 768.0 };

    let scaled_base = match font_scale.trim().to_ascii_lowercase().as_str() {
        "xs" | "sm" => 520.0,
        "lg" => 564.0,
        "xl" => 592.0,
        _ => USAGE_POPUP_DEFAULT_WIDTH,
    };
    let desired_w = if width_mode.eq_ignore_ascii_case("fixed") && configured_width > 0 {
        (configured_width as f64).clamp(USAGE_POPUP_MIN_WIDTH, USAGE_POPUP_MAX_WIDTH)
    } else {
        scaled_base
    };
    let max_avail_w = (safe_win_w - margin * 2.0).max(280.0);
    let width = desired_w.min(max_avail_w).round();

    let safe_bottom = if anchor_bottom.is_finite() {
        anchor_bottom.max(32.0)
    } else {
        36.0
    };
    let y = (safe_bottom + 6.0).clamp(36.0, (safe_win_h - 200.0).max(36.0)).round();
    let max_avail_h = (safe_win_h - y - margin).max(240.0);
    let height = USAGE_POPUP_DEFAULT_HEIGHT
        .clamp(USAGE_POPUP_MIN_HEIGHT.min(max_avail_h), max_avail_h)
        .round();

    let safe_right = if anchor_right.is_finite() {
        anchor_right
    } else {
        safe_win_w - margin
    };
    let raw_x = safe_right - width;
    let max_x = (safe_win_w - width - margin).max(margin);
    let x = raw_x.clamp(margin, max_x).round();

    StageBounds {
        dock_width: 0.0,
        x,
        y,
        width,
        height,
    }
}

/// Initialization script injected into the floating `usage-popup` WebviewWindow:
/// - Injects Trusted-Types-safe CSS hiding standalone-only CDP banners (`.app-bridge-banner-slot`)
///   and removing standalone desktop wrapper chrome so it matches Antigravity's popover UI 1:1.
/// - Relays `Escape` keydown to `child_hotkey_event({ action: 'close_usage_popup' })`.
pub fn build_usage_popup_init_script() -> &'static str {
    r#"(function () {
  if (window.__AGY_USAGE_POPUP_INIT__) return;
  window.__AGY_USAGE_POPUP_INIT__ = true;
  try {
    document.documentElement.style.backgroundColor = '#141416';
    function injectPopupCss() {
      if (document.getElementById('__agy_usage_popup_css')) return;
      var style = document.createElement('style');
      style.id = '__agy_usage_popup_css';
      style.textContent = [
        '.app-bridge-banner-slot { display: none !important; }',
        'html, body { background: #141416 !important; margin: 0 !important; overflow-x: hidden !important; }',
        'html[data-standalone="true"] .app-shell, .app-shell { max-width: none !important; width: 100% !important; min-height: 100vh !important; height: 100% !important; margin: 0 !important; border-radius: 0 !important; border: 0 !important; box-shadow: none !important; }'
      ].join('\n');
      (document.head || document.documentElement).appendChild(style);
    }
    if (document.head || document.documentElement) injectPopupCss();
    document.addEventListener('DOMContentLoaded', injectPopupCss, { once: true });
    window.addEventListener('keydown', function (e) {
      if (!e || e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey) return;
      var internals = window.__TAURI_INTERNALS__;
      if (!internals || typeof internals.invoke !== 'function') return;
      e.preventDefault();
      e.stopPropagation();
      Promise.resolve(internals.invoke('child_hotkey_event', { action: 'close_usage_popup' })).catch(function () {});
    }, true);
  } catch (_e) {}
})();"#
}

/// Hide the floating `usage-popup` WebviewWindow cleanly (instant reopen, low memory target).
pub fn park_usage_popup_webview(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(USAGE_POPUP_LABEL) {
        let _ = win.hide();
        set_webview_memory_target(win.as_ref(), true);
    }
}

/// Close the floating `usage-popup` WebviewWindow completely to reclaim its renderer process after idle grace.
pub fn close_usage_popup_webview(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(USAGE_POPUP_LABEL) {
        let _ = win.close();
    }
}

fn create_usage_popup_builder<'a>(
    app: &'a AppHandle,
    parsed_url: Url,
    bounds: StageBounds,
    screen_x: f64,
    screen_y: f64,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let profile_dir = shared_webview2_profile_dir();
    let _ = std::fs::create_dir_all(&profile_dir);

    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        USAGE_POPUP_LABEL,
        WebviewUrl::External(parsed_url),
    )
    .title("Usage Monitor")
    .decorations(false)
    .shadow(true)
    .skip_taskbar(true)
    .resizable(false)
    .always_on_top(true)
    .focused(true)
    .inner_size(bounds.width, bounds.height)
    .position(screen_x, screen_y)
    .data_directory(profile_dir)
    .initialization_script(build_child_hotkey_relay_script())
    .initialization_script(build_usage_popup_init_script());

    #[cfg(target_os = "windows")]
    {
        builder = builder.additional_browser_args(ANTI_THROTTLE_BROWSER_ARGS);
    }

    builder.on_new_window(move |url, _features| {
        let target = url.to_string();
        if matches!(url.scheme(), "https" | "http" | "file") {
            tauri::async_runtime::spawn_blocking(move || {
                let _ = crate::open_local_or_external_target(&target, None);
            });
        }
        tauri::webview::NewWindowResponse::Deny
    })
}

/// Open (or reposition & show if already created) the frameless owned floating `usage-popup`
/// `WebviewWindow` in screen logical coordinates right beneath `#usage-capsule`.
/// Does NOT park stage or dock WebViews so the live workspace remains visible behind the popup.
pub fn open_or_position_usage_popup_webview(
    app: &AppHandle,
    raw_url: &str,
    bounds: StageBounds,
) -> Result<(), String> {
    use tauri::Emitter;

    let parsed_url = validate_child_url(raw_url, false)?;
    let expected_origin = parsed_url.origin().ascii_serialization();

    let main_win = app
        .get_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;
    let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
    let origin_phys = main_win
        .inner_position()
        .map_err(|e| format!("Failed reading main window position: {e}"))?;
    let screen_x = (origin_phys.x as f64) / scale + bounds.x;
    let screen_y = (origin_phys.y as f64) / scale + bounds.y;

    if let Some(existing) = app.get_webview_window(USAGE_POPUP_LABEL) {
        let current_origin = existing
            .url()
            .ok()
            .map(|u| u.origin().ascii_serialization());
        if current_origin.as_deref() != Some(expected_origin.as_str()) {
            let _ = existing.navigate(parsed_url);
        }
        let _ = existing.set_size(LogicalSize::new(bounds.width, bounds.height));
        let _ = existing.set_position(LogicalPosition::new(screen_x, screen_y));
        set_webview_memory_target(existing.as_ref(), false);
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let mut builder = create_usage_popup_builder(app, parsed_url.clone(), bounds, screen_x, screen_y);

    #[cfg(target_os = "windows")]
    if let Some(owner_wv) = app.get_webview_window("main") {
        match builder.owner(&owner_wv) {
            Ok(owned) => builder = owned,
            Err(err) => {
                eprintln!("[usage-popup] owner() failed, falling back to always_on_top: {err}");
                builder = create_usage_popup_builder(app, parsed_url, bounds, screen_x, screen_y);
            }
        }
    }

    let win = builder
        .build()
        .map_err(|e| format!("Failed creating Usage Monitor popup window: {e}"))?;

    let app_for_blur = app.clone();
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(false) = event {
            record_usage_popup_hidden_now();
            if let Some(w) = app_for_blur.get_webview_window(USAGE_POPUP_LABEL) {
                let _ = w.hide();
                set_webview_memory_target(w.as_ref(), true);
            }
            if let Some(state) = app_for_blur.try_state::<crate::AppState>() {
                let core_ref = state.core.clone();
                tauri::async_runtime::spawn(async move {
                    let mut guard = core_ref.write().await;
                    guard.usage_popup_open = false;
                    guard.usage_popup_bounds = None;
                });
            }
            let _ = app_for_blur.emit("agy:state-sync", serde_json::json!({ "usagePopupOpen": false }));
        }
    });
    Ok(())
}

/// Hibernate or close a child WebView to reclaim 100% of its WebView2 renderer RAM.
pub fn close_child_webview(app: &AppHandle, label: &str) {
    last_applied_geometry_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(label);
    active_cdp_focus_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(label);
    #[cfg(target_os = "windows")]
    win32_webview::MinimizedWebviewKeeper::global().forget_label(label);
    if let Some(wv) = app.get_webview(label) {
        let _ = wv.close();
    }
}

/// Build a JS actuation script that executes `window.__AGY_GEMINI_BRIDGE__.actuateDecision(...)`
/// (or `attachImageAndPrompt(...)` when `imageAttachment` is present) immediately when ready,
/// or polls every 250ms up to `max_wait_ms`, always emitting a correlated `delivery_result` event.
pub fn build_actuate_decision_script(
    request: &DecisionActuationRequest,
    max_wait_ms: u64,
) -> Result<String, String> {
    let payload_json =
        serde_json::to_string(request).map_err(|e| format!("Failed serializing request: {e}"))?;
    Ok(format!(
        r#"(function(){{
  try {{
    var payload = {payload_json};
    var maxWait = {max_wait_ms};
    var start = Date.now();
    var done = false;
    var dlvId = payload && payload.deliveryId ? String(payload.deliveryId) : '';
    function emitResult(res) {{
      try {{
        if (typeof window.__AGY_DESKTOP_EMIT__ === 'function') {{
          var out = Object.assign({{ deliveryId: dlvId }}, res && typeof res === 'object' ? res : {{ ok: Boolean(res) }});
          if (!out.deliveryId) out.deliveryId = dlvId;
          window.__AGY_DESKTOP_EMIT__('delivery_result', out);
        }}
      }} catch (_e) {{}}
    }}
    function hasTargetDom() {{
      if (!document || !document.querySelectorAll) return false;
      if (payload && payload.mode === 'card_option') {{
        var cards = document.querySelectorAll('clarification-card, ask-question, ask-question-card, question-card, elicitation-card, elicitations-group, structured-question, multiple-choice-card, confirmation-card, tool-confirmation, action-confirmation, mat-radio-button, mat-checkbox, input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]');
        for (var c = 0; c < cards.length; c++) {{
          if (!cards[c].closest || !cards[c].closest('#agy-carbon-bridge-host')) return true;
        }}
        return false;
      }}
      var sels = ['div.ql-editor[contenteditable="true"]', 'rich-textarea div[contenteditable="true"]', 'rich-textarea [contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'textarea[aria-label]', 'div[contenteditable="true"]'];
      for (var i = 0; i < sels.length; i++) {{
        var nodes = document.querySelectorAll(sels[i]);
        for (var j = 0; j < nodes.length; j++) {{
          if (!nodes[j].closest || !nodes[j].closest('#agy-carbon-bridge-host')) return true;
        }}
      }}
      return false;
    }}
    function invokeBridge(b) {{
      var p;
      if (payload && payload.imageAttachment && typeof b.attachImageAndPrompt === 'function') {{
        p = b.attachImageAndPrompt({{
          dataUrl: payload.imageAttachment.dataUrl,
          fileName: payload.imageAttachment.fileName,
          mimeType: payload.imageAttachment.mimeType,
          promptText: payload.promptText || payload.freeText || '',
          ensureMention: payload.ensureMention !== false,
          deliveryId: dlvId,
          _emitResult: false
        }});
      }} else {{
        var reqObj = Object.assign({{}}, payload, {{ _emitResult: false }});
        p = b.actuateDecision(reqObj);
      }}
      Promise.resolve(p).then(function(res) {{
        emitResult(res);
      }}).catch(function(err) {{
        emitResult({{ ok: false, verified: false, errorReason: String(err && err.message ? err.message : err || 'actuate_exception') }});
      }});
    }}
    function attempt(forceNow) {{
      if (done) return true;
      var b = window.__AGY_GEMINI_BRIDGE__;
      var ready = Boolean(b && typeof b.actuateDecision === 'function' && hasTargetDom());
      if (ready || (forceNow && b && typeof b.actuateDecision === 'function')) {{
        done = true;
        invokeBridge(b);
        return true;
      }}
      if (forceNow) {{
        done = true;
        emitResult({{ ok: false, verified: false, errorReason: 'bridge_timeout' }});
        return true;
      }}
      return false;
    }}
    if (attempt(maxWait <= 0)) return;
    var timer = setInterval(function(){{
      var expired = (Date.now() - start) >= maxWait;
      if (attempt(expired) || expired) {{
        clearInterval(timer);
      }}
    }}, 250);
  }} catch(_e) {{
    try {{
      if (typeof window.__AGY_DESKTOP_EMIT__ === 'function') {{
        window.__AGY_DESKTOP_EMIT__('delivery_result', {{ deliveryId: '', ok: false, verified: false, errorReason: String(_e) }});
      }}
    }} catch (_e2) {{}}
  }}
}})();"#
    ))
}

/// Build a JS helper script that invokes `window.__AGY_GEMINI_BRIDGE__.retryLastTurn()` and emits `delivery_result`.
pub fn build_retry_last_turn_script(delivery_id: &str) -> String {
    let dlv_json = serde_json::to_string(delivery_id).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function(){{
  var dlvId = {dlv_json};
  function emitResult(res) {{
    try {{
      if (typeof window.__AGY_DESKTOP_EMIT__ === 'function') {{
        window.__AGY_DESKTOP_EMIT__('delivery_result', Object.assign({{ deliveryId: dlvId }}, res && typeof res === 'object' ? res : {{ ok: Boolean(res) }}));
      }}
    }} catch (_e) {{}}
  }}
  try {{
    var b = window.__AGY_GEMINI_BRIDGE__;
    if (!b || typeof b.retryLastTurn !== 'function') {{
      emitResult({{ ok: false, verified: false, errorReason: 'retry_helper_unavailable' }});
      return;
    }}
    Promise.resolve(b.retryLastTurn()).then(emitResult).catch(function(err) {{
      emitResult({{ ok: false, verified: false, errorReason: String(err && err.message ? err.message : err || 'retry_exception') }});
    }});
  }} catch (err) {{
    emitResult({{ ok: false, verified: false, errorReason: String(err) }});
  }}
}})();"#
    )
}

/// Build a JS helper script that invokes `window.__AGY_GEMINI_BRIDGE__.clickContinueGenerating()` and emits `delivery_result`.
pub fn build_click_continue_generating_script(delivery_id: &str) -> String {
    let dlv_json = serde_json::to_string(delivery_id).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function(){{
  var dlvId = {dlv_json};
  function emitResult(res) {{
    try {{
      if (typeof window.__AGY_DESKTOP_EMIT__ === 'function') {{
        window.__AGY_DESKTOP_EMIT__('delivery_result', Object.assign({{ deliveryId: dlvId }}, res && typeof res === 'object' ? res : {{ ok: Boolean(res) }}));
      }}
    }} catch (_e) {{}}
  }}
  try {{
    var b = window.__AGY_GEMINI_BRIDGE__;
    if (!b || typeof b.clickContinueGenerating !== 'function') {{
      emitResult({{ ok: false, verified: false, errorReason: 'continue_helper_unavailable' }});
      return;
    }}
    Promise.resolve(b.clickContinueGenerating()).then(emitResult).catch(function(err) {{
      emitResult({{ ok: false, verified: false, errorReason: String(err && err.message ? err.message : err || 'continue_exception') }});
    }});
  }} catch (err) {{
    emitResult({{ ok: false, verified: false, errorReason: String(err) }});
  }}
}})();"#
    )
}

/// Build a JS helper script that invokes `window.__AGY_GEMINI_BRIDGE__.exportRecentTurns(maxTurns)` and emits `export_turns_result`.
pub fn build_export_recent_turns_script(request_id: &str, max_turns: u8) -> String {
    let req_json = serde_json::to_string(request_id).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function(){{
  var reqId = {req_json};
  function emitTurns(turns) {{
    try {{
      if (typeof window.__AGY_DESKTOP_EMIT__ === 'function') {{
        window.__AGY_DESKTOP_EMIT__('export_turns_result', {{ requestId: reqId, turns: Array.isArray(turns) ? turns : [] }});
      }}
    }} catch (_e) {{}}
  }}
  try {{
    var b = window.__AGY_GEMINI_BRIDGE__;
    if (!b || typeof b.exportRecentTurns !== 'function') {{
      emitTurns([]);
      return;
    }}
    Promise.resolve(b.exportRecentTurns({max_turns}, {{ requestId: reqId, _emitResult: false }})).then(function(res) {{
      var list = Array.isArray(res) ? res : (res && Array.isArray(res.turns) ? res.turns : []);
      emitTurns(list);
    }}).catch(function() {{ emitTurns([]); }});
  }} catch (_err) {{
    emitTurns([]);
  }}
}})();"#
    )
}

/// Evaluate an arbitrary trusted JS helper script inside a live child WebView.
pub fn eval_script_in_webview(app: &AppHandle, label: &str, script: &str) -> Result<(), String> {
    let wv = app
        .get_webview(label)
        .ok_or_else(|| format!("WebView '{label}' is not active (hibernated or closed)."))?;
    wv.eval(script)
        .map_err(|e| format!("Failed evaluating script in '{label}': {e}"))
}

/// Dispatch an actuation payload to `window.__AGY_GEMINI_BRIDGE__?.actuateDecision(...)` inside a live Gemini child WebView,
/// optionally waiting boundedly in JS up to `max_wait_ms` for bridge and composer DOM readiness.
/// Elevates WebView2 memory target to `NORMAL`, ensures minimized keeper attachment, and sequences
/// CDP lifecycle/focus activation strictly before `ExecuteScript`.
pub fn eval_actuate_decision_with_wait(
    app: &AppHandle,
    label: &str,
    request: &DecisionActuationRequest,
    max_wait_ms: u64,
) -> Result<(), String> {
    let delivery_key = request
        .delivery_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or("__actuate__");
    let script = build_actuate_decision_script(request, max_wait_ms)?;
    eval_gemini_script_with_cdp_focus(app, label, delivery_key, &script)
}

/// Dispatch an actuation payload to `window.__AGY_GEMINI_BRIDGE__?.actuateDecision(...)` inside a live Gemini child WebView.
pub fn eval_actuate_decision(
    app: &AppHandle,
    label: &str,
    request: &DecisionActuationRequest,
) -> Result<(), String> {
    eval_actuate_decision_with_wait(app, label, request, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_stage_bounds_and_clamps_extremes() {
        let b = compute_stage_bounds(1440.0, 900.0, 388.0);
        assert_eq!(b.dock_width, 388.0);
        assert_eq!(b.x, 388.0);
        assert_eq!(b.y, TOP_BAR_HEIGHT);
        assert_eq!(b.y, 70.0);
        assert_eq!(b.width, 1052.0);
        assert_eq!(b.height, 830.0);

        // Extreme narrow/wide dock clamps cleanly
        let b_low = compute_stage_bounds(1366.0, 768.0, 100.0);
        assert_eq!(b_low.dock_width, 320.0);
        assert_eq!(b_low.width, 1046.0);

        let b_high = compute_stage_bounds(1366.0, 768.0, 900.0);
        assert_eq!(b_high.dock_width, 520.0);
        assert_eq!(b_high.width, 846.0);

        // Tiny window enforces minimum safe stage size
        let b_tiny = compute_stage_bounds(500.0, 200.0, 388.0);
        assert_eq!(b_tiny.width, 320.0);
        assert_eq!(b_tiny.height, 240.0);
    }

    #[test]
    fn builds_gemini_init_script_embedding_cycle1_bridge() {
        let script = build_gemini_init_script("gemini-42");
        assert!(script.contains("\"gemini-42\""));
        assert!(script.contains("__AGY_DESKTOP_EMIT__"));
        assert!(script.contains("gemini_dom_event"));
        assert!(script.contains("__AGY_GEMINI_BRIDGE__"));
        assert!(script.contains("@Agy Gemini Orchestrator"));
        assert!(script.contains("window.self !== window.top"));
        assert!(script.contains("startsWith('/_/')"));
        assert!(!script.contains("innerHTML"));
    }

    #[test]
    fn builds_colab_init_script_and_validates_colab_urls() {
        let script = build_colab_init_script("colab-7");
        assert!(script.contains("\"colab-7\""));
        assert!(script.contains("colab_dom_event"));
        assert!(script.contains("__AGY_COLAB_BRIDGE__"));
        assert!(script.contains("window.self !== window.top"));
        assert!(script.contains("startsWith('/_/')"));
        assert!(!script.contains("innerHTML"));

        let hotkey = build_child_hotkey_relay_script();
        assert!(!hotkey.contains("window.self !== window.top"));
        assert!(!hotkey.contains("/_/"));

        assert!(validate_colab_url("https://colab.research.google.com/drive/1AbCdEfGhIjKlMn").is_ok());
        assert!(validate_colab_url("https://drive.google.com/file/d/1AbCdEfGhIjKlMn/view").is_ok());
        assert!(validate_colab_url("http://colab.research.google.com/").is_err());
        assert!(validate_colab_url("https://evil.example.com/colab").is_err());
        assert!(validate_colab_url("javascript:alert(1)").is_err());

        let kind_json = serde_json::to_string(&TabKind::Colab).unwrap();
        assert_eq!(kind_json, "\"colab\"");
        let parsed: TabKind = serde_json::from_str("\"colab\"").unwrap();
        assert_eq!(parsed, TabKind::Colab);
    }

    #[test]
    fn validates_child_urls_and_blocks_unsafe_schemes() {
        assert!(validate_child_url("https://gemini.google.com/app", false).is_ok());
        assert!(validate_child_url("http://127.0.0.1:4400/#t=abc", false).is_ok());
        assert!(validate_child_url("http://example.com/", false).is_err());
        assert!(validate_child_url("javascript:alert(1)", false).is_err());
        assert!(validate_child_url("file:///C:/monitor.html", false).is_err());
        assert!(validate_child_url("file:///C:/monitor.html", true).is_ok());
    }

    #[test]
    fn builds_origin_scoped_hub_csrf_init_script() {
        let script = build_hub_csrf_init_script("http://127.0.0.1:4400", "tok-abc-123");
        assert!(script.contains("\"http://127.0.0.1:4400\""));
        assert!(script.contains("\"tok-abc-123\""));
        assert!(script.contains("agy_session_csrf_token"));
        assert!(script.contains("__agy_hub_csrf_seeded"));
        assert!(script.contains("window.location.origin ==="));
        assert!(script.contains("127.0.0.1"));
    }

    #[test]
    fn computes_dual_stage_bounds_with_clamped_ratio_and_splitter() {
        let single = compute_dual_stage_bounds(1366.0, 768.0, 388.0, false, 0.54);
        assert_eq!(single.primary.x, 388.0);
        assert_eq!(single.primary.width, 978.0);
        assert!(single.secondary.is_none());
        assert!(single.splitter_x.is_none());

        let dual = compute_dual_stage_bounds(1366.0, 768.0, 388.0, true, 0.54);
        let sec = dual.secondary.expect("secondary bounds");
        let sx = dual.splitter_x.expect("splitter_x");
        assert_eq!(dual.primary.x, 388.0);
        assert_eq!(sx, dual.primary.x + dual.primary.width);
        assert_eq!(sec.x, sx + SPLIT_GAP_WIDTH);
        assert_eq!(
            dual.primary.width + SPLIT_GAP_WIDTH + sec.width,
            1366.0 - 388.0
        );

        // Ratio clamps cleanly to 0.28..=0.72
        assert_eq!(clamp_split_ratio(0.05), MIN_SPLIT_RATIO);
        assert_eq!(clamp_split_ratio(0.95), MAX_SPLIT_RATIO);
        assert_eq!(clamp_split_ratio(f64::NAN), DEFAULT_SPLIT_RATIO);
    }

    #[test]
    fn builds_hub_failover_sync_script_with_origin_token_and_online_event() {
        let script = build_hub_failover_sync_script("http://127.0.0.1:4400", Some("token_b"));
        assert!(script.contains("\"http://127.0.0.1:4400\""));
        assert!(script.contains("\"token_b\""));
        assert!(script.contains("agy_session_csrf_token"));
        assert!(script.contains("new Event('online')"));
        assert!(script.contains("connection lost"));
    }

    #[test]
    fn builds_actuate_decision_script_immediate_and_bounded_wait() {
        let req = DecisionActuationRequest {
            mode: "composer_prompt".into(),
            option_indices: vec![],
            option_labels: vec![],
            free_text: String::new(),
            prompt_text: "hello".into(),
            ensure_mention: true,
            force: true,
            delivery_id: Some("dlv_99".into()),
            max_retries: Some(3),
            image_attachment: None,
        };
        let immediate = build_actuate_decision_script(&req, 0).expect("immediate script");
        assert!(immediate.contains("var maxWait = 0;"));
        assert!(immediate.contains("b.actuateDecision(reqObj)"));
        assert!(immediate.contains("_emitResult: false"));
        assert!(immediate.contains("delivery_result"));
        assert!(immediate.contains("bridge_timeout"));
        assert!(immediate.contains("attachImageAndPrompt"));

        let waited = build_actuate_decision_script(&req, 6000).expect("waited script");
        assert!(waited.contains("var maxWait = 6000;"));
        assert!(waited.contains("setInterval"));
        assert!(waited.contains("250"));
    }

    #[test]
    fn builds_trusted_types_safe_child_hotkey_relay_script() {
        let script = build_child_hotkey_relay_script();
        assert!(script.contains("__AGY_HOTKEY_RELAY_INSTALLED__"));
        assert!(script.contains("window.addEventListener('keydown'"));
        assert!(script.contains("}, true);"));
        assert!(script.contains("'command_palette'"));
        assert!(script.contains("'toggle_split'"));
        assert!(script.contains("'swap_split'"));
        assert!(script.contains("Backslash"));
        assert!(script.contains("IntlBackslash"));
        assert!(script.contains("window.parent.__TAURI_INTERNALS__"));
        assert!(script.contains("e.preventDefault()"));
        assert!(script.contains("e.stopPropagation()"));
        assert!(script.contains("child_hotkey_event"));
        let internals_pos = script.find("window.__TAURI_INTERNALS__").unwrap();
        let prevent_pos = script.find("e.preventDefault()").unwrap();
        assert!(
            internals_pos < prevent_pos,
            "hotkey relay must check __TAURI_INTERNALS__ before calling preventDefault()"
        );
        // Trusted-Types safety: no HTML/eval sinks
        assert!(!script.contains("innerHTML"));
        assert!(!script.contains("outerHTML"));
        assert!(!script.contains("eval("));
        assert!(!script.contains("new Function"));
    }

    #[test]
    fn builds_desktop_visibility_event_scripts_and_deduplicates_state() {
        let show = build_desktop_visibility_script(true);
        let hide = build_desktop_visibility_script(false);
        assert!(show.contains("window.__AGY_DESKTOP_VISIBLE__===true"));
        assert!(show.contains("agy-desktop-visibility"));
        assert!(show.contains("detail:{visible:true}"));
        assert!(hide.contains("window.__AGY_DESKTOP_VISIBLE__===false"));
        assert!(hide.contains("agy-desktop-visibility"));
        assert!(hide.contains("detail:{visible:false}"));
        assert!(!show.contains("innerHTML"));
        assert!(!hide.contains("eval("));
        assert!(is_visibility_aware_webview("toolkit-monitor"));
        assert!(!is_visibility_aware_webview("gemini-1"));
    }

    #[test]
    fn classifies_colab_and_gemini_oauth_popups_and_external_links() {
        let allow_colab_urls = [
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=colab",
            "https://accounts.google.com.br/ServiceLogin?continue=https://colab.research.google.com/",
            "https://accounts.youtube.com/accounts/SetSID?ssdc=1",
            "https://colab.research.google.com/tun/m/auth",
            "https://abc123.colab.googleusercontent.com/oauth",
            "https://drive.google.com/picker",
            "https://myaccount.google.com/permissions",
            "https://consent.google.com/m?continue=https://colab.research.google.com/",
            "https://gds.google.com/web/chip",
            "https://oauth2.googleapis.com/tokeninfo",
            "https://www.google.com/o/oauth2/auth",
            "about:blank",
        ];
        for raw in allow_colab_urls {
            let u = Url::parse(raw).unwrap();
            assert_eq!(
                classify_new_window_request(TabKind::Colab, &u),
                NewWindowDecision::AllowNativePopup,
                "Expected AllowNativePopup for Colab URL {raw}"
            );
        }

        // Gemini also permits about:blank + Google OAuth popups, while *.googleusercontent.com is scoped to Colab
        assert_eq!(
            classify_new_window_request(TabKind::Gemini, &Url::parse("about:blank").unwrap()),
            NewWindowDecision::AllowNativePopup
        );
        assert_eq!(
            classify_new_window_request(
                TabKind::Gemini,
                &Url::parse("https://accounts.google.com/o/oauth2/auth").unwrap()
            ),
            NewWindowDecision::AllowNativePopup
        );
        assert_eq!(
            classify_new_window_request(
                TabKind::Gemini,
                &Url::parse("https://lh3.googleusercontent.com/image").unwrap()
            ),
            NewWindowDecision::OpenExternally
        );

        // Non-Google tabs do NOT allow about:blank popups
        assert_eq!(
            classify_new_window_request(TabKind::AgyToolkit, &Url::parse("about:blank").unwrap()),
            NewWindowDecision::Deny
        );

        // Unrelated external URLs and spoofed lookalike hosts route externally, never as native popups
        let external_urls = [
            "https://github.com/owner/repo",
            "https://evil.example.com/o/oauth2/auth",
            "https://accounts.google.com.evil.com/o/oauth2/auth",
            "https://notgoogle.com/login",
            "https://googleusercontent.com/bare-root",
            "http://accounts.google.com/o/oauth2/auth",
            "file:///C:/Users/Jael/report.html",
            "file:///C:/Users/Jael/output.png",
        ];
        for raw in external_urls {
            let u = Url::parse(raw).unwrap();
            assert_eq!(
                classify_new_window_request(TabKind::Colab, &u),
                NewWindowDecision::OpenExternally,
                "Expected OpenExternally for URL {raw}"
            );
            assert_eq!(
                classify_new_window_request(TabKind::Gemini, &u),
                NewWindowDecision::OpenExternally,
                "Expected OpenExternally for Gemini URL {raw}"
            );
        }

        // Dangerous schemes are strictly denied
        for raw in ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>"] {
            let u = Url::parse(raw).unwrap();
            assert_eq!(
                classify_new_window_request(TabKind::Colab, &u),
                NewWindowDecision::Deny
            );
            assert_eq!(
                classify_new_window_request(TabKind::Gemini, &u),
                NewWindowDecision::Deny
            );
        }
    }

    #[test]
    fn classifies_child_webview_navigations_for_file_and_external_urls() {
        let file_html = Url::parse("file:///C:/src/demo/preview.html").unwrap();
        assert_eq!(
            classify_navigation_request(TabKind::Gemini, &file_html),
            NavigationDecision::OpenExternallyAndCancel
        );
        assert_eq!(
            classify_navigation_request(TabKind::Colab, &file_html),
            NavigationDecision::OpenExternallyAndCancel
        );
        assert_eq!(
            classify_navigation_request(TabKind::AgyToolkit, &file_html),
            NavigationDecision::AllowInWebview
        );
        assert_eq!(
            classify_navigation_request(TabKind::PluginPanel, &file_html),
            NavigationDecision::AllowInWebview
        );

        // In-app Google navigation stays inside Gemini / Colab
        for raw in [
            "https://gemini.google.com/app/abc123",
            "https://colab.research.google.com/drive/1abc",
            "https://accounts.google.com/v3/signin",
            "https://accounts.google.com.br/CheckCookie",
            "https://abc.colab.googleusercontent.com/index.html",
        ] {
            let u = Url::parse(raw).unwrap();
            assert_eq!(
                classify_navigation_request(TabKind::Gemini, &u),
                NavigationDecision::AllowInWebview
            );
            assert_eq!(
                classify_navigation_request(TabKind::Colab, &u),
                NavigationDecision::AllowInWebview
            );
        }

        // Non-Google external URLs in Gemini/Colab open in system browser without navigating away
        let ext = Url::parse("https://docs.rs/tauri/latest/tauri/").unwrap();
        assert_eq!(
            classify_navigation_request(TabKind::Gemini, &ext),
            NavigationDecision::OpenExternallyAndCancel
        );
        assert_eq!(
            classify_navigation_request(TabKind::Colab, &ext),
            NavigationDecision::OpenExternallyAndCancel
        );
        // Spoofed domain rejected from in-app navigation
        let spoof = Url::parse("https://accounts.google.com.evil.com/phish").unwrap();
        assert_eq!(
            classify_navigation_request(TabKind::Gemini, &spoof),
            NavigationDecision::OpenExternallyAndCancel
        );
    }

    #[test]
    fn computes_dock_body_bounds_and_clamps_extremes() {
        let b = compute_dock_body_bounds(1440.0, 900.0, 388.0);
        assert_eq!(b.dock_width, 388.0);
        assert_eq!(b.x, 0.0);
        assert_eq!(b.y, TOP_BAR_HEIGHT + DOCK_HEADER_HEIGHT);
        assert_eq!(b.y, 114.0);
        assert_eq!(b.width, 387.0);
        assert_eq!(b.height, 786.0);

        let b_low = compute_dock_body_bounds(1366.0, 768.0, 100.0);
        assert_eq!(b_low.dock_width, MIN_DOCK_WIDTH);
        assert_eq!(b_low.width, MIN_DOCK_WIDTH - 1.0);

        let b_high = compute_dock_body_bounds(1366.0, 768.0, 900.0);
        assert_eq!(b_high.dock_width, MAX_DOCK_WIDTH);
        assert_eq!(b_high.width, MAX_DOCK_WIDTH - 1.0);

        let b_tiny = compute_dock_body_bounds(500.0, 180.0, 388.0);
        assert_eq!(b_tiny.height, 160.0);
    }

    #[test]
    fn computes_clamped_usage_popup_bounds_within_window() {
        // Normal desktop window, auto width scaled by fontScale (md=540, lg=564)
        let b = compute_usage_popup_bounds(1440.0, 900.0, 1180.0, 36.0, 580, "auto", "md");
        assert_eq!(b.width, 540.0);
        assert_eq!(b.height, USAGE_POPUP_DEFAULT_HEIGHT);
        assert_eq!(b.y, 42.0);
        assert_eq!(b.x, 1180.0 - 540.0);

        let b_lg = compute_usage_popup_bounds(1440.0, 900.0, 1180.0, 36.0, 580, "auto", "lg");
        assert_eq!(b_lg.width, 564.0);

        // Fixed width from shared Antigravity settings.json (580px)
        let bf = compute_usage_popup_bounds(1440.0, 900.0, 1200.0, 36.0, 580, "fixed", "md");
        assert_eq!(bf.width, 580.0);
        assert_eq!(bf.x, 620.0);

        // Narrow window clamps both width and x/height inside window margins
        let bn = compute_usage_popup_bounds(460.0, 500.0, 455.0, 36.0, 700, "fixed", "lg");
        assert_eq!(bn.width, 436.0);
        assert_eq!(bn.x, 12.0);
        assert!(bn.y + bn.height <= 488.0);

        // Init script hides standalone banner and relays Escape
        let js = build_usage_popup_init_script();
        assert!(js.contains(".app-bridge-banner-slot"));
        assert!(js.contains("close_usage_popup"));
    }

    #[test]
    fn merges_webview2_browser_args_idempotently_and_consolidates_disable_features() {
        let from_none = merge_webview2_browser_args(None);
        assert_eq!(from_none, WEBVIEW2_ANTI_THROTTLE_ARGS);
        assert_eq!(merge_webview2_browser_args(Some("")), WEBVIEW2_ANTI_THROTTLE_ARGS);
        assert_eq!(merge_webview2_browser_args(Some(&from_none)), from_none);

        // Merges into existing --disable-features without creating a duplicate --disable-features flag
        let merged = merge_webview2_browser_args(Some(
            "--proxy-server=\"http://127.0.0.1:8080\" --disable-features=TranslateUI,CalculateNativeWinOcclusion --disable-background-timer-throttling",
        ));
        assert!(merged.contains("--proxy-server=\"http://127.0.0.1:8080\""));
        assert_eq!(merged.matches("--disable-features=").count(), 1);
        assert_eq!(merged.matches("--disable-background-timer-throttling").count(), 1);
        assert!(merged.contains("--disable-renderer-backgrounding"));
        assert!(merged.contains("--disable-backgrounding-occluded-windows"));
        assert_eq!(merged.matches("--process-per-site").count(), 1);
        assert!(merged.contains("--disable-features=TranslateUI,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling"));
        // Strict idempotency
        assert_eq!(merge_webview2_browser_args(Some(&merged)), merged);

        // Deduplicates pre-existing --process-per-site flag
        let dup_site = merge_webview2_browser_args(Some("--process-per-site --process-per-site"));
        assert_eq!(dup_site.matches("--process-per-site").count(), 1);
        assert_eq!(merge_webview2_browser_args(Some(&dup_site)), dup_site);

        // Main shell env merge excludes renderer/occluded anti-backgrounding flags so main shell can release tiles
        let shell_args = merge_main_shell_webview2_browser_args(None);
        assert!(shell_args.contains("--disable-background-timer-throttling"));
        assert!(shell_args.contains("--process-per-site"));
        assert!(shell_args.contains("CalculateNativeWinOcclusion"));
        assert!(shell_args.contains("IntensiveWakeUpThrottling"));
        assert!(!shell_args.contains("--disable-renderer-backgrounding"));
        assert!(!shell_args.contains("--disable-backgrounding-occluded-windows"));
        assert_eq!(merge_main_shell_webview2_browser_args(Some(&shell_args)), shell_args);

        // Minimize epoch advances monotonically
        let e1 = advance_minimize_epoch();
        let e2 = advance_minimize_epoch();
        assert!(e2 > e1);
        assert_eq!(current_minimize_epoch(), e2);

        // Consolidates multiple existing --disable-features= tokens
        let multi = merge_webview2_browser_args(Some(
            "--disable-features=Alpha --disable-features=Beta,Alpha",
        ));
        assert_eq!(multi.matches("--disable-features=").count(), 1);
        assert!(multi.contains("--disable-features=Alpha,Beta,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling"));

        // Strips quotes around --disable-features="..." values and deduplicates cleanly
        let quoted = merge_webview2_browser_args(Some(
            "--disable-features=\"TranslateUI, CalculateNativeWinOcclusion\" --foo",
        ));
        assert_eq!(quoted.matches("--disable-features=").count(), 1);
        assert!(!quoted.contains('"'));
        assert!(quoted.contains("--disable-features=TranslateUI,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling"));
        assert_eq!(merge_webview2_browser_args(Some(&quoted)), quoted);
    }

    #[test]
    fn computes_effective_main_logical_size_preserving_last_normal_while_minimized() {
        let last = (1600.0, 960.0);

        // Normal resize updates cached size using scale factor
        let (sz, updated) = effective_main_logical_size(false, 2560, 1440, 1.25, last);
        assert!(updated);
        assert_eq!(sz, (2048.0, 1152.0));

        // Minimized window preserves last_normal even if physical size is non-zero or zero
        assert_eq!(effective_main_logical_size(true, 1920, 1080, 1.0, last), (last, false));
        assert_eq!(effective_main_logical_size(true, 0, 0, 1.0, last), (last, false));

        // Degenerate (< 64px) physical extents preserve last_normal even if is_minimized reports false
        assert_eq!(effective_main_logical_size(false, 0, 0, 1.0, last), (last, false));
        assert_eq!(effective_main_logical_size(false, 63, 900, 1.0, last), (last, false));
        assert_eq!(effective_main_logical_size(false, 1440, 63, 1.0, last), (last, false));

        // Invalid scale falls back safely to 1.0
        let (sz_bad_scale, upd_bad) = effective_main_logical_size(false, 1440, 900, f64::NAN, last);
        assert!(upd_bad);
        assert_eq!(sz_bad_scale, (1440.0, 900.0));
        let (sz_zero_scale, upd_zero) = effective_main_logical_size(false, 1440, 900, 0.0, last);
        assert!(upd_zero);
        assert_eq!(sz_zero_scale, (1440.0, 900.0));
    }

    #[test]
    fn computes_local_physical_cutouts_with_hidpi_clamping_and_filtering() {
        let stage = StageBounds {
            dock_width: 388.0,
            x: 388.0,
            y: 70.0,
            width: 1052.0,
            height: 830.0,
        };
        let scale = 1.25;
        let phys_w = (stage.width * scale).round() as i32; // 1315
        let phys_h = (stage.height * scale).round() as i32; // 1038

        let cutouts = vec![
            // Modal centered across stage
            OverlayCutoutRect {
                x: 500.0,
                y: 120.0,
                width: 400.0,
                height: 300.0,
            },
            // Modal overlapping left dock + stage edge (clamped to x1 = 0)
            OverlayCutoutRect {
                x: 200.0,
                y: 50.0,
                width: 300.0,
                height: 120.0,
            },
            // Entirely outside stage (to the left in dock) -> filtered out
            OverlayCutoutRect {
                x: 10.0,
                y: 100.0,
                width: 300.0,
                height: 200.0,
            },
            // Degenerate / non-finite -> filtered out
            OverlayCutoutRect {
                x: 500.0,
                y: 120.0,
                width: 0.0,
                height: 100.0,
            },
            OverlayCutoutRect {
                x: f64::NAN,
                y: 120.0,
                width: 100.0,
                height: 100.0,
            },
        ];

        let rects = compute_local_physical_cutouts(stage, phys_w, phys_h, scale, &cutouts);
        assert_eq!(rects.len(), 2);
        // (500 - 388) * 1.25 = 140.0, (120 - 70) * 1.25 = 62.5 -> floor 62
        // (900 - 388) * 1.25 = 640.0, (420 - 70) * 1.25 = 437.5 -> ceil 438
        assert_eq!(rects[0], (140, 62, 640, 438));
        // (200 - 388) * 1.25 < 0 -> clamped 0; (500 - 388) * 1.25 = 140
        // (50 - 70) * 1.25 < 0 -> clamped 0; (170 - 70) * 1.25 = 125
        assert_eq!(rects[1], (0, 0, 140, 125));

        // Empty cutouts returns empty vec (triggers legacy full-hide 0x0 region)
        assert!(compute_local_physical_cutouts(stage, phys_w, phys_h, scale, &[]).is_empty());

        // camelCase serde round-trip matches JS invoke('set_overlay_open', { open: true, cutoutRects: [...] })
        let parsed: OverlayCutoutRect =
            serde_json::from_str(r#"{"x":10.5,"y":20.0,"width":300,"height":240}"#).unwrap();
        assert_eq!(parsed.x, 10.5);
        assert_eq!(parsed.width, 300.0);
    }
}
