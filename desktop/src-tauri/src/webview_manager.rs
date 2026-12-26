use crate::telemetry::local_app_data_dir;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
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

pub fn should_suppress_usage_popup_reopen(now_ms: u64, debounce_ms: u64) -> bool {
    let last = LAST_USAGE_POPUP_HIDE_MS.load(std::sync::atomic::Ordering::Acquire);
    last > 0 && now_ms.saturating_sub(last) < debounce_ms
}
pub const PARK_SIZE_W: f64 = 960.0;
pub const PARK_SIZE_H: f64 = 700.0;

#[cfg(target_os = "windows")]
pub const ANTI_THROTTLE_BROWSER_ARGS: &str =
    "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";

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
      Promise.resolve(internals.invoke('child_hotkey_event', { action: action })).catch(function () {});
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

/// Build the initialization script injected into every `colab-*` child WebView.
/// Wraps `desktop/shared/colab_dom_bridge.js` with `__AGY_WEBVIEW_LABEL__` and `__AGY_DESKTOP_EMIT__`.
pub fn build_colab_init_script(label: &str) -> String {
    let label_json = serde_json::to_string(label).unwrap_or_else(|_| "\"colab\"".into());
    format!(
        r#"(function () {{
  window.__AGY_WEBVIEW_LABEL__ = {label_json};
  window.__AGY_DESKTOP_EMIT__ = function (eventName, payload) {{
    try {{
      var internals = window.__TAURI_INTERNALS__;
      if (internals && typeof internals.invoke === 'function') {{
        Promise.resolve(internals.invoke('colab_dom_event', {{
          label: window.__AGY_WEBVIEW_LABEL__,
          event: String(eventName || ''),
          payload: payload == null ? {{}} : payload
        }})).catch(function () {{}});
      }}
    }} catch (_e) {{}}
  }};
}})();
{COLAB_DOM_BRIDGE_SOURCE}"#
    )
}

/// Build the initialization script injected into every `gemini-*` child WebView.
/// Wraps `desktop/shared/gemini_dom_bridge.js` with `__AGY_WEBVIEW_LABEL__` and `__AGY_DESKTOP_EMIT__`.
pub fn build_gemini_init_script(label: &str) -> String {
    let label_json = serde_json::to_string(label).unwrap_or_else(|_| "\"gemini\"".into());
    format!(
        r#"(function () {{
  window.__AGY_WEBVIEW_LABEL__ = {label_json};
  window.__AGY_DESKTOP_EMIT__ = function (eventName, payload) {{
    try {{
      var internals = window.__TAURI_INTERNALS__;
      if (internals && typeof internals.invoke === 'function') {{
        Promise.resolve(internals.invoke('gemini_dom_event', {{
          label: window.__AGY_WEBVIEW_LABEL__,
          event: String(eventName || ''),
          payload: payload == null ? {{}} : payload
        }})).catch(function () {{}});
      }}
    }} catch (_e) {{}}
  }};
}})();
{GEMINI_DOM_BRIDGE_SOURCE}"#
    )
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
    let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
    let phys = main_win
        .inner_size()
        .map_err(|e| format!("Failed reading window size: {e}"))?;
    let win_w = (phys.width as f64) / scale;
    let win_h = (phys.height as f64) / scale;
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
    let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
    let phys = main_win
        .inner_size()
        .map_err(|e| format!("Failed reading window size: {e}"))?;
    let win_w = (phys.width as f64) / scale;
    let win_h = (phys.height as f64) / scale;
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

/// Park a live child WebView off-screen at a non-zero viewport size so DOM observers stay live.
pub fn park_webview(app: &AppHandle, label: &str) {
    if let Some(wv) = app.get_webview(label) {
        let _ = wv.set_position(LogicalPosition::new(PARK_POS_X, TOP_BAR_HEIGHT));
        let _ = wv.set_size(LogicalSize::new(PARK_SIZE_W, PARK_SIZE_H));
        if is_visibility_aware_webview(label) {
            let _ = wv.eval(build_desktop_visibility_script(false));
        }
    }
}

/// Position a live child WebView cleanly into the right stage rectangle.
pub fn position_webview(app: &AppHandle, label: &str, bounds: StageBounds) {
    if let Some(wv) = app.get_webview(label) {
        let _ = wv.set_position(LogicalPosition::new(bounds.x, bounds.y));
        let _ = wv.set_size(LogicalSize::new(bounds.width, bounds.height));
        if is_visibility_aware_webview(label) {
            let _ = wv.eval(build_desktop_visibility_script(true));
        }
    }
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
            park_webview(app, label);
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

    if is_visibility_aware_webview(label) && overlay_open {
        if let Some(wv) = app.get_webview(label) {
            let _ = wv.eval(build_desktop_visibility_script(false));
        }
    }

    Ok(())
}

/// Re-apply single, dual-stage, or dock-hosted Toolkit geometry across all live child WebViews
/// (resize, splitter drag, split toggle, dock tab switch, or overlay).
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
        if !overlay_open && active_label == Some(label.as_str()) {
            position_webview(app, label, dual.primary);
        } else if !overlay_open
            && effective_split
            && secondary_label == Some(label.as_str())
        {
            if let Some(sec_bounds) = dual.secondary {
                position_webview(app, label, sec_bounds);
            } else {
                park_webview(app, label);
            }
        } else if !overlay_open && dock_toolkit_active && label == "toolkit-monitor" {
            if let Some(db) = dock_bounds {
                position_webview(app, label, db);
            } else {
                park_webview(app, label);
            }
        } else {
            park_webview(app, label);
        }
    }
    if !handled_toolkit && app.get_webview("toolkit-monitor").is_some() {
        if !overlay_open && dock_toolkit_active {
            if let Some(db) = dock_bounds {
                position_webview(app, "toolkit-monitor", db);
            } else {
                park_webview(app, "toolkit-monitor");
            }
        } else {
            park_webview(app, "toolkit-monitor");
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

/// Hide the floating `usage-popup` WebviewWindow cleanly (instant reopen, never blanks stage).
pub fn park_usage_popup_webview(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(USAGE_POPUP_LABEL) {
        let _ = win.hide();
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
      var sels = ['div.ql-editor[contenteditable="true"]', 'rich-textarea div[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'textarea[aria-label]', 'div[contenteditable="true"]'];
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
pub fn eval_actuate_decision_with_wait(
    app: &AppHandle,
    label: &str,
    request: &DecisionActuationRequest,
    max_wait_ms: u64,
) -> Result<(), String> {
    let wv = app
        .get_webview(label)
        .ok_or_else(|| format!("Gemini WebView '{label}' is not active (hibernated or closed)."))?;
    let script = build_actuate_decision_script(request, max_wait_ms)?;
    wv.eval(&script)
        .map_err(|e| format!("Failed evaluating decision actuation in '{label}': {e}"))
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
    }

    #[test]
    fn builds_colab_init_script_and_validates_colab_urls() {
        let script = build_colab_init_script("colab-7");
        assert!(script.contains("\"colab-7\""));
        assert!(script.contains("colab_dom_event"));
        assert!(script.contains("__AGY_COLAB_BRIDGE__"));
        assert!(!script.contains("innerHTML"));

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
}
