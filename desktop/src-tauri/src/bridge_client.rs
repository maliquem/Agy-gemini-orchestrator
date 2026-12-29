use crate::telemetry::{now_iso_utc, parse_iso_utc_to_unix_secs};
use crate::webview_manager::{
    DecisionCardPayload, PendingPermissionPayload, PendingQuestionPayload, TabEntry, TabKind,
    TabStatus,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub const BRIDGE_CLIENT_HEADER_VALUE: &str = "agy-tauri-app";
pub const DEFAULT_BRIDGE_URL: &str = "http://127.0.0.1:4877";
pub const DEFAULT_HUB_URL: &str = "http://127.0.0.1:4400";
pub const DEFAULT_REMOTE_AGY_URL: &str = "https://antigravity.google.com";
pub const COLD_MCP_THRESHOLD_SECS: u64 = 42 * 60;
pub const WAKE_SETTLE_DELAY_SECS: u64 = 3;
pub const STALE_AWAITING_REVIEW_BASELINE_SECS: u64 = 10 * 60;
const MAX_SSE_LINE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    pub mode: String, // "local" | "remote"
    pub base_url: String,
    pub token: String,
    pub antigravity_hub_url: String,
    pub antigravity_remote_url: String,
}

impl Default for HostConfig {
    fn default() -> Self {
        Self {
            mode: "local".into(),
            base_url: DEFAULT_BRIDGE_URL.into(),
            token: String::new(),
            antigravity_hub_url: DEFAULT_HUB_URL.into(),
            antigravity_remote_url: DEFAULT_REMOTE_AGY_URL.into(),
        }
    }
}

impl HostConfig {
    pub fn is_local(&self) -> bool {
        if self.mode.eq_ignore_ascii_case("remote") {
            return false;
        }
        url::Url::parse(&self.base_url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
            .map(|h| matches!(h.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1"))
            .unwrap_or(true)
    }

    pub fn normalized(mut self) -> Self {
        self.base_url = self.base_url.trim().trim_end_matches('/').to_string();
        if self.base_url.is_empty() {
            self.base_url = DEFAULT_BRIDGE_URL.into();
        }
        self.token = self.token.trim().to_string();
        self.antigravity_hub_url = self.antigravity_hub_url.trim().trim_end_matches('/').to_string();
        if self.antigravity_hub_url.is_empty() {
            self.antigravity_hub_url = DEFAULT_HUB_URL.into();
        }
        self.antigravity_remote_url = self
            .antigravity_remote_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        if self.antigravity_remote_url.is_empty() {
            self.antigravity_remote_url = DEFAULT_REMOTE_AGY_URL.into();
        }
        if self.mode != "remote" {
            self.mode = "local".into();
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpTelemetry {
    pub last_mcp_activity_at: Option<String>,
    pub last_mcp_method: Option<String>,
    pub last_mcp_tool_name: Option<String>,
    pub total_mcp_calls: u64,
    pub active_sse_streams: u64,
    pub connector_warm: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DriveTransferItem {
    #[serde(default)]
    pub transfer_id: String,
    #[serde(default)]
    pub direction: String,
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub repo_name: String,
    #[serde(default)]
    pub drive_path: String,
    #[serde(default)]
    pub transferred_bytes: u64,
    #[serde(default)]
    pub total_bytes: u64,
    #[serde(default)]
    pub pct: f64,
    #[serde(default)]
    pub bytes_per_sec: u64,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ColabWatchJobItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub repo_name: String,
    #[serde(default)]
    pub repo_path: String,
    #[serde(default)]
    pub drive_path: String,
    #[serde(default)]
    pub file_id: Option<String>,
    #[serde(default)]
    pub local_dest_path: String,
    #[serde(default)]
    pub notebook_url: Option<String>,
    #[serde(default)]
    pub cycle_id: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub completed_at: Option<String>,
    #[serde(default)]
    pub bytes: Option<u64>,
    #[serde(default)]
    pub md5_checksum: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DriveStatusSnapshot {
    #[serde(default)]
    pub connected: bool,
    #[serde(default = "default_drive_backend")]
    pub backend: String,
    #[serde(default)]
    pub account_email: Option<String>,
    #[serde(default = "default_drive_folder")]
    pub default_folder: String,
    #[serde(default)]
    pub storage_used_bytes: Option<u64>,
    #[serde(default)]
    pub storage_limit_bytes: Option<u64>,
    #[serde(default)]
    pub oauth_configured: bool,
    #[serde(default)]
    pub local_drive_root: Option<String>,
    #[serde(default)]
    pub active_transfers: Vec<DriveTransferItem>,
    #[serde(default)]
    pub watched_jobs: Vec<ColabWatchJobItem>,
}

fn default_drive_backend() -> String {
    "api".into()
}

fn default_drive_folder() -> String {
    "AGY-Colab".into()
}

impl Default for DriveStatusSnapshot {
    fn default() -> Self {
        Self {
            connected: false,
            backend: default_drive_backend(),
            account_email: None,
            default_folder: default_drive_folder(),
            storage_used_bytes: None,
            storage_limit_bytes: None,
            oauth_configured: false,
            local_drive_root: None,
            active_transfers: Vec::new(),
            watched_jobs: Vec::new(),
        }
    }
}

pub fn parse_drive_status_snapshot(val: Option<&Value>) -> DriveStatusSnapshot {
    let Some(v) = val else {
        return DriveStatusSnapshot::default();
    };
    if v.is_null() {
        return DriveStatusSnapshot::default();
    }
    serde_json::from_value::<DriveStatusSnapshot>(v.clone()).unwrap_or_default()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BridgeConnectionState {
    pub connected: bool,
    pub mode: String,
    pub base_url: String,
    pub active_runs: usize,
    pub ls_connected: bool,
    pub exec_backend: String,
    pub connector_warm: bool,
    pub last_mcp_activity_at: Option<String>,
    pub total_mcp_calls: u64,
    pub last_error: Option<String>,
    #[serde(default)]
    pub public_url: Option<String>,
    #[serde(default)]
    pub tunnel_healthy: Option<bool>,
    #[serde(default)]
    pub drive_status: DriveStatusSnapshot,
    #[serde(default)]
    pub nb3_status: Option<Value>,
}

impl Default for BridgeConnectionState {
    fn default() -> Self {
        Self {
            connected: false,
            mode: "local".into(),
            base_url: DEFAULT_BRIDGE_URL.into(),
            active_runs: 0,
            ls_connected: false,
            exec_backend: "cli".into(),
            connector_warm: false,
            last_mcp_activity_at: None,
            total_mcp_calls: 0,
            last_error: None,
            public_url: None,
            tunnel_healthy: None,
            drive_status: DriveStatusSnapshot::default(),
            nb3_status: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CycleVisualArtifact {
    pub index: usize,
    pub file_name: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CycleSummary {
    pub id: String,
    pub title: String,
    pub repo_name: String,
    pub repo_path: String,
    pub status: String,
    pub iteration: u32,
    pub max_iterations: u32,
    pub executor_model: Option<String>,
    pub updated_at: Option<String>,
    pub conversation_id: Option<String>,
    pub conversation_ids: Vec<String>,
    pub antigravity_running: bool,
    pub latest_step: Option<String>,
    #[serde(default)]
    pub diff_stat_short: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub combined_total_tokens: Option<u64>,
    #[serde(default)]
    pub visual_artifacts: Vec<CycleVisualArtifact>,
    #[serde(default)]
    pub progress_pct: Option<u8>,
    #[serde(default)]
    pub stage_label: Option<String>,
    #[serde(default)]
    pub linked_tab_label: Option<String>,
    #[serde(default)]
    pub linked_tab_title: Option<String>,
    #[serde(default)]
    pub linked_tab_status: Option<TabStatus>,
    #[serde(default)]
    pub linked_tab_hibernated: bool,
    #[serde(default)]
    pub linked_tab_question: Option<PendingQuestionPayload>,
    #[serde(default)]
    pub linked_tab_permission: Option<PendingPermissionPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoSummary {
    pub name: String,
    pub path: String,
    pub branch: Option<String>,
    pub dirty: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeItem {
    pub id: String,
    pub ts: String,
    pub category: String, // "decision" | "cycle" | "system" | "plugin" | "quota" | "gemini"
    pub severity: String, // "info" | "success" | "warn" | "error"
    pub title: String,
    pub detail: String,
    pub tab_label: Option<String>,
    pub cycle_id: Option<String>,
    pub repo_name: Option<String>,
    pub decision_card: Option<DecisionCardPayload>,
    #[serde(default)]
    pub retry_delivery: Option<Value>,
    #[serde(default)]
    pub alert_kind: Option<String>,
    #[serde(default)]
    pub action_buttons: Vec<String>,
    pub resolved: bool,
}

impl NoticeItem {
    pub fn simple(category: &str, severity: &str, title: impl Into<String>, detail: impl Into<String>) -> Self {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let id_num = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Self {
            id: format!("ntc_{id_num}"),
            ts: now_iso_utc(),
            category: category.into(),
            severity: severity.into(),
            title: title.into(),
            detail: detail.into(),
            tab_label: None,
            cycle_id: None,
            repo_name: None,
            decision_card: None,
            retry_delivery: None,
            alert_kind: None,
            action_buttons: Vec::new(),
            resolved: false,
        }
    }
}

/// Incremental SSE wire-format parser (`id:`, `event:`, `data:`, `: comment`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub id: Option<String>,
    pub event: String,
    pub data: String,
}

#[derive(Default)]
pub struct SseParser {
    buf: Vec<u8>,
    cur_id: Option<String>,
    cur_event: Option<String>,
    cur_data: Vec<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push_chunk(&mut self, chunk: &[u8]) -> Vec<SseFrame> {
        let mut frames = Vec::new();
        self.buf.extend_from_slice(chunk);

        let mut start = 0usize;
        while let Some(rel_nl) = self.buf[start..].iter().position(|&b| b == b'\n') {
            let nl_idx = start + rel_nl;
            let mut line_bytes = &self.buf[start..nl_idx];
            if line_bytes.ends_with(b"\r") {
                line_bytes = &line_bytes[..line_bytes.len() - 1];
            }
            start = nl_idx + 1;

            if line_bytes.len() > MAX_SSE_LINE_BYTES {
                // Guard against malformed oversized frames.
                self.reset_current();
                continue;
            }
            let line = String::from_utf8_lossy(line_bytes);
            if line.is_empty() {
                if !self.cur_data.is_empty() {
                    frames.push(SseFrame {
                        id: self.cur_id.take(),
                        event: self.cur_event.take().unwrap_or_else(|| "message".into()),
                        data: self.cur_data.join("\n"),
                    });
                    self.cur_data.clear();
                } else {
                    self.cur_event = None;
                }
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            let (field, val) = match line.split_once(':') {
                Some((k, v)) => (k, v.strip_prefix(' ').unwrap_or(v)),
                None => (line.as_ref(), ""),
            };
            match field {
                "id" => self.cur_id = Some(val.to_string()),
                "event" => self.cur_event = Some(val.to_string()),
                "data" => self.cur_data.push(val.to_string()),
                _ => {}
            }
        }

        if start > 0 {
            self.buf.drain(..start);
        }
        if self.buf.len() > MAX_SSE_LINE_BYTES {
            self.buf.clear();
            self.reset_current();
        }
        frames
    }

    fn reset_current(&mut self) {
        self.cur_id = None;
        self.cur_event = None;
        self.cur_data.clear();
    }
}

/// Parsed `publicTunnel` telemetry from `/bridge/status`, `bridge_hello`, or `heartbeat`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PublicTunnelTelemetry {
    pub public_url: Option<String>,
    pub tunnel_healthy: Option<bool>,
    pub last_checked_at: Option<String>,
    pub consecutive_failures: u32,
}

/// Parse `publicTunnel` object from `/bridge/status`, `bridge_hello`, or `heartbeat`.
pub fn parse_public_tunnel_fields(tunnel_val: Option<&Value>) -> PublicTunnelTelemetry {
    let Some(obj) = tunnel_val.and_then(Value::as_object) else {
        return PublicTunnelTelemetry::default();
    };
    let configured = obj
        .get("configured")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !configured {
        return PublicTunnelTelemetry::default();
    }
    let public_url = obj
        .get("publicUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let tunnel_healthy = obj.get("healthy").and_then(Value::as_bool);
    let last_checked_at = obj
        .get("lastCheckedAt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let consecutive_failures = obj
        .get("consecutiveFailures")
        .and_then(Value::as_u64)
        .map(|n| n.min(u32::MAX as u64) as u32)
        .unwrap_or(0);
    PublicTunnelTelemetry {
        public_url,
        tunnel_healthy,
        last_checked_at,
        consecutive_failures,
    }
}

/// Zero-dependency RFC 4648 standard Base64 encoder appending directly into an existing `String`.
pub fn encode_base64_into(input: &[u8], out: &mut String) {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    out.reserve(input.len().div_ceil(3) * 4);
    let mut chunks = input.chunks_exact(3);
    for chunk in &mut chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push(TABLE[(n & 0x3F) as usize] as char);
    }
    match chunks.remainder() {
        [b0] => {
            let n = (*b0 as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push('=');
            out.push('=');
        }
        [b0, b1] => {
            let n = ((*b0 as u32) << 16) | ((*b1 as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
}

/// Zero-dependency RFC 4648 standard Base64 encoder.
pub fn encode_base64(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    encode_base64_into(input, &mut out);
    out
}

/// Build HTTP client headers for `/bridge/*` endpoints.
pub fn apply_bridge_headers(
    mut req: reqwest::RequestBuilder,
    config: &HostConfig,
) -> reqwest::RequestBuilder {
    req = req.header("X-Agy-Bridge-Client", BRIDGE_CLIENT_HEADER_VALUE);
    if !config.token.is_empty() {
        req = req.header("X-Agy-Bridge-Token", &config.token);
    }
    req
}

/// Parse lowercased `coordination.extensionMentionedCycleIds` from `/bridge/status`.
pub fn parse_extension_mentioned_cycle_ids(val: &Value) -> HashSet<String> {
    val.get("coordination")
        .and_then(|c| c.get("extensionMentionedCycleIds"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// Parse `/bridge/status` JSON into structured connection state, cycles, repos, and MCP telemetry.
pub fn parse_bridge_status_payload(
    val: &Value,
    host_config: &HostConfig,
) -> (BridgeConnectionState, Vec<CycleSummary>, Vec<RepoSummary>, McpTelemetry) {
    let mcp = val
        .get("mcpTelemetry")
        .and_then(|v| serde_json::from_value::<McpTelemetry>(v.clone()).ok())
        .unwrap_or_default();

    let server = val.get("server");
    let active_runs = server
        .and_then(|s| s.get("activeRuns"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let ls_connected = server
        .and_then(|s| s.get("lsConnected"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let exec_backend = server
        .and_then(|s| s.get("execBackend"))
        .and_then(Value::as_str)
        .unwrap_or("cli")
        .to_string();

    let tunnel = parse_public_tunnel_fields(val.get("publicTunnel"));
    let drive_status = parse_drive_status_snapshot(val.get("driveStatus"));
    let nb3_status = val
        .get("nb3Status")
        .filter(|v| !v.is_null())
        .cloned();

    let conn = BridgeConnectionState {
        connected: true,
        mode: host_config.mode.clone(),
        base_url: host_config.base_url.clone(),
        active_runs,
        ls_connected,
        exec_backend,
        connector_warm: mcp.connector_warm,
        last_mcp_activity_at: mcp.last_mcp_activity_at.clone(),
        total_mcp_calls: mcp.total_mcp_calls,
        last_error: None,
        public_url: tunnel.public_url,
        tunnel_healthy: tunnel.tunnel_healthy,
        drive_status,
        nb3_status,
    };

    let mut cycles = Vec::new();
    let mut seen_ids = HashSet::new();
    for key in ["activeCycles", "recentCycles"] {
        if let Some(arr) = val.get(key).and_then(Value::as_array) {
            for item in arr {
                let Some(id) = item.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if !seen_ids.insert(id.to_string()) {
                    continue;
                }
                let conv_ids = item
                    .get("conversationIds")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let latest_step = item
                    .get("latestStep")
                    .and_then(|s| {
                        s.as_str()
                            .map(str::to_string)
                            .or_else(|| s.get("summary").and_then(Value::as_str).map(str::to_string))
                            .or_else(|| s.get("tool").and_then(Value::as_str).map(str::to_string))
                    });
                let diff_stat_short = item
                    .get("diffStatShort")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let duration_ms = item.get("durationMs").and_then(Value::as_u64);
                let combined_total_tokens = item.get("combinedTotalTokens").and_then(Value::as_u64);
                let visual_artifacts = item
                    .get("visualArtifacts")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| serde_json::from_value::<CycleVisualArtifact>(v.clone()).ok())
                            .take(4)
                            .collect()
                    })
                    .unwrap_or_default();
                let progress_pct = item
                    .get("progressPct")
                    .and_then(Value::as_u64)
                    .map(|n| n.min(100) as u8);
                let stage_label = item
                    .get("stageLabel")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                cycles.push(CycleSummary {
                    id: id.to_string(),
                    title: item
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("Ciclo")
                        .to_string(),
                    repo_name: item
                        .get("repoName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    repo_path: item
                        .get("repoPath")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    status: item
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_string(),
                    iteration: item.get("iteration").and_then(Value::as_u64).unwrap_or(1) as u32,
                    max_iterations: item
                        .get("maxIterations")
                        .and_then(Value::as_u64)
                        .unwrap_or(3) as u32,
                    executor_model: item
                        .get("executorModel")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    updated_at: item
                        .get("updatedAt")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    conversation_id: item
                        .get("conversationId")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    conversation_ids: conv_ids,
                    antigravity_running: item
                        .get("antigravityRunning")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    latest_step,
                    diff_stat_short,
                    duration_ms,
                    combined_total_tokens,
                    visual_artifacts,
                    progress_pct,
                    stage_label,
                    linked_tab_label: None,
                    linked_tab_title: None,
                    linked_tab_status: None,
                    linked_tab_hibernated: false,
                    linked_tab_question: None,
                    linked_tab_permission: None,
                });
            }
        }
    }

    let mut repos = Vec::new();
    if let Some(arr) = val.get("repos").and_then(Value::as_array) {
        for item in arr {
            let Some(name) = item.get("name").and_then(Value::as_str) else {
                continue;
            };
            repos.push(RepoSummary {
                name: name.to_string(),
                path: item
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                branch: item.get("branch").and_then(Value::as_str).map(str::to_string),
                dirty: item.get("dirty").and_then(Value::as_bool),
            });
        }
    }

    (conn, cycles, repos, mcp)
}

// =========================================================================
// Closed-Loop Watchdog + Anti-50-Min Cold MCP Shield (Pure Testable Core)
// =========================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchdogAction {
    pub tab_label: String,
    pub cycle_id: String,
    pub prompt: String,
    pub force_mention_chip: bool,
    pub is_nudge: bool,
    pub reason: String,
}

#[derive(Debug, Clone)]
struct PendingMcpCheck {
    cycle_id: String,
    baseline_mcp_calls: u64,
    nudged: bool,
}

#[derive(Default)]
pub struct WatchdogEngine {
    /// `(cycle_id, iteration, status)` -> first observed unix sec (for 3s debounce).
    pending_wake_since: HashMap<(String, u32, String), u64>,
    /// Already woken or baseline-seeded `(cycle_id, iteration, status)` keys so we don't repeat wakes.
    woken_keys: HashSet<(String, u32, String)>,
    /// Tab label -> pending post-wake verification when MCP connector was cold.
    pending_mcp_checks: HashMap<String, PendingMcpCheck>,
    /// True once the initial `/bridge/status` snapshot after startup has seeded historical terminal/stale cycles.
    baseline_seeded: bool,
    /// Hydrated live Gemini `(tab.label, tab.chat_id)` contexts whose initial attach baseline has been observed.
    seeded_tab_contexts: HashSet<(String, Option<String>)>,
    /// Cycle IDs observed actively executing during this session (exempt from per-tab historical suppression).
    live_session_cycles: HashSet<String>,
}

impl WatchdogEngine {
    /// Reset startup & per-tab baseline watermarks (e.g., when switching orchestrator hosts).
    pub fn reset_baseline(&mut self) {
        self.pending_wake_since.clear();
        self.woken_keys.clear();
        self.pending_mcp_checks.clear();
        self.baseline_seeded = false;
        self.seeded_tab_contexts.clear();
        self.live_session_cycles.clear();
    }

    fn tab_has_hydrated_context(tab: &TabEntry) -> bool {
        tab.chat_id
            .as_deref()
            .map(|c| !c.trim().is_empty())
            .unwrap_or(false)
            || !tab.mentioned_cycle_ids.is_empty()
            || !tab.mentioned_conversation_ids.is_empty()
    }

    fn tab_context_key(tab: &TabEntry) -> (String, Option<String>) {
        (
            tab.label.clone(),
            tab.chat_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
        )
    }

    fn is_terminal_baseline_status(status_lower: &str) -> bool {
        matches!(
            status_lower,
            "failed" | "approved" | "rejected" | "stopped" | "superseded"
        )
    }

    fn is_stale_awaiting_review(cycle: &CycleSummary, now_secs: u64) -> bool {
        if !cycle.status.eq_ignore_ascii_case("awaiting_review") {
            return false;
        }
        cycle
            .updated_at
            .as_deref()
            .and_then(parse_iso_utc_to_unix_secs)
            .map(|ts| now_secs.saturating_sub(ts) >= STALE_AWAITING_REVIEW_BASELINE_SECS)
            .unwrap_or(false)
    }

    fn seed_initial_baseline(&mut self, cycles: &[CycleSummary], now_secs: u64) {
        self.baseline_seeded = true;
        for cycle in cycles {
            let status_lower = cycle.status.to_ascii_lowercase();
            if status_lower == "executing" || status_lower == "queued" {
                self.live_session_cycles.insert(cycle.id.clone());
                continue;
            }
            if Self::is_terminal_baseline_status(&status_lower)
                || Self::is_stale_awaiting_review(cycle, now_secs)
            {
                self.woken_keys
                    .insert((cycle.id.clone(), cycle.iteration, status_lower));
            }
        }
    }

    pub fn is_mcp_cold(mcp: &McpTelemetry, now_secs: u64) -> bool {
        if !mcp.connector_warm {
            return true;
        }
        match mcp
            .last_mcp_activity_at
            .as_deref()
            .and_then(parse_iso_utc_to_unix_secs)
        {
            Some(last_secs) => now_secs.saturating_sub(last_secs) >= COLD_MCP_THRESHOLD_SECS,
            None => true,
        }
    }

    /// Match a cycle against a slice of candidate Gemini tabs by priority:
    /// `mentionedCycleIds` > `mentionedConversationIds` > `boundRepo`.
    /// When `include_hibernated` is true, within each priority tier live tabs are preferred over hibernated tabs.
    fn match_tab_for_cycle_inner<'a>(
        tabs: &'a [TabEntry],
        cycle: &CycleSummary,
        include_hibernated: bool,
    ) -> Option<&'a TabEntry> {
        let candidates: Vec<&TabEntry> = tabs
            .iter()
            .filter(|t| t.kind == TabKind::Gemini && (include_hibernated || !t.hibernated))
            .collect();
        if candidates.is_empty() {
            return None;
        }

        let pick_preferring_live = |pred: &dyn Fn(&TabEntry) -> bool| -> Option<&'a TabEntry> {
            candidates
                .iter()
                .copied()
                .find(|t| !t.hibernated && pred(t))
                .or_else(|| {
                    if include_hibernated {
                        candidates.iter().copied().find(|t| t.hibernated && pred(t))
                    } else {
                        None
                    }
                })
        };

        // Priority 1: Explicit cycle ID mention (`cyc_*`)
        if let Some(tab) = pick_preferring_live(&|t| {
            t.mentioned_cycle_ids
                .iter()
                .any(|id| id.eq_ignore_ascii_case(&cycle.id))
        }) {
            return Some(tab);
        }

        // Priority 2: Mentioned Antigravity conversation UUID
        let mut cycle_convs: Vec<&str> = cycle.conversation_ids.iter().map(String::as_str).collect();
        if let Some(cid) = cycle.conversation_id.as_deref() {
            cycle_convs.push(cid);
        }
        if !cycle_convs.is_empty() {
            if let Some(tab) = pick_preferring_live(&|t| {
                t.mentioned_conversation_ids
                    .iter()
                    .any(|id| cycle_convs.iter().any(|c| c.eq_ignore_ascii_case(id)))
            }) {
                return Some(tab);
            }
        }

        // Priority 3: Bound repository match (handles repo name or full path basename)
        let target_repo = cycle.repo_name.trim().to_ascii_lowercase();
        let target_path = cycle.repo_path.trim().trim_end_matches(['/', '\\']).to_ascii_lowercase();
        let target_path_base = target_path
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .to_string();
        if !target_repo.is_empty() || !target_path_base.is_empty() {
            if let Some(tab) = pick_preferring_live(&|t| {
                t.bound_repo
                    .as_deref()
                    .map(|r| {
                        let rl = r.trim().trim_end_matches(['/', '\\']).to_ascii_lowercase();
                        if rl.is_empty() {
                            return false;
                        }
                        let rbase = rl.rsplit(['/', '\\']).next().unwrap_or(rl.as_str());
                        (!target_repo.is_empty() && (rl == target_repo || rbase == target_repo))
                            || (!target_path_base.is_empty()
                                && (rl == target_path || rbase == target_path_base))
                    })
                    .unwrap_or(false)
            }) {
                return Some(tab);
            }
        }

        None
    }

    /// Link a cycle to the best live Gemini tab by `mentionedCycleIds`, `mentionedConversationIds`, or `boundRepo`.
    pub fn match_tab_for_cycle<'a>(
        tabs: &'a [TabEntry],
        cycle: &CycleSummary,
    ) -> Option<&'a TabEntry> {
        Self::match_tab_for_cycle_inner(tabs, cycle, false)
    }

    /// Link a cycle to the best Gemini tab (including hibernated tabs), preferring live > hibernated
    /// within each priority tier (`mentionedCycleIds` > `mentionedConversationIds` > `boundRepo`).
    pub fn match_tab_for_cycle_any<'a>(
        tabs: &'a [TabEntry],
        cycle: &CycleSummary,
    ) -> Option<&'a TabEntry> {
        Self::match_tab_for_cycle_inner(tabs, cycle, true)
    }

    /// Clear a previously woken or baseline-suppressed key so manual continuation or re-evaluation can proceed.
    pub fn clear_woken_key(&mut self, cycle_id: &str, iteration: u32, status: &str) {
        let key = (
            cycle_id.to_string(),
            iteration,
            status.trim().to_ascii_lowercase(),
        );
        self.woken_keys.remove(&key);
        self.pending_wake_since.remove(&key);
    }

    /// Arm the bounded cold-MCP post-wake verification check when manually waking/continuing a cycle.
    pub fn arm_cold_mcp_check_if_needed(
        &mut self,
        tab_label: &str,
        cycle_id: &str,
        mcp: &McpTelemetry,
        now_secs: u64,
    ) -> bool {
        if Self::is_mcp_cold(mcp, now_secs) {
            self.pending_mcp_checks.insert(
                tab_label.to_string(),
                PendingMcpCheck {
                    cycle_id: cycle_id.to_string(),
                    baseline_mcp_calls: mcp.total_mcp_calls,
                    nudged: false,
                },
            );
            true
        } else {
            false
        }
    }

    /// Returns true while at least one cycle is waiting out `WAKE_SETTLE_DELAY_SECS` before waking.
    pub fn has_pending_wakes(&self) -> bool {
        !self.pending_wake_since.is_empty()
    }

    /// Returns true if `tab` explicitly references `cycle` by cycle ID or Antigravity conversation UUID
    /// (Priority 1 or Priority 2), rather than matching only via loose `bound_repo` fallback (Priority 3).
    pub fn tab_explicitly_owns_cycle(tab: &TabEntry, cycle: &CycleSummary) -> bool {
        if tab
            .mentioned_cycle_ids
            .iter()
            .any(|id| id.eq_ignore_ascii_case(&cycle.id))
        {
            return true;
        }
        let mut cycle_convs: Vec<&str> = cycle.conversation_ids.iter().map(String::as_str).collect();
        if let Some(cid) = cycle.conversation_id.as_deref() {
            cycle_convs.push(cid);
        }
        !cycle_convs.is_empty()
            && tab
                .mentioned_conversation_ids
                .iter()
                .any(|id| cycle_convs.iter().any(|c| c.eq_ignore_ascii_case(id)))
    }

    /// Evaluate cycles against live Gemini tabs and emit any ready wake actions.
    pub fn evaluate_cycles(
        &mut self,
        tabs: &[TabEntry],
        cycles: &[CycleSummary],
        mcp: &McpTelemetry,
        now_secs: u64,
    ) -> Vec<WatchdogAction> {
        let empty = HashSet::new();
        self.evaluate_cycles_with_coordination(tabs, cycles, mcp, &empty, now_secs)
    }

    /// Evaluate cycles against live Gemini tabs while respecting cross-client ownership
    /// (`coordination.extensionMentionedCycleIds`) so Desktop does not steal a Chrome-owned cycle
    /// via loose Priority-3 `bound_repo` fallback.
    pub fn evaluate_cycles_with_coordination(
        &mut self,
        tabs: &[TabEntry],
        cycles: &[CycleSummary],
        mcp: &McpTelemetry,
        extension_mentioned_cycle_ids: &HashSet<String>,
        now_secs: u64,
    ) -> Vec<WatchdogAction> {
        if !self.baseline_seeded {
            self.seed_initial_baseline(cycles, now_secs);
        }

        for cycle in cycles {
            if cycle.status.eq_ignore_ascii_case("executing")
                || cycle.status.eq_ignore_ascii_case("queued")
            {
                self.live_session_cycles.insert(cycle.id.clone());
            }
        }

        let mut actions = Vec::new();
        let mut still_pending: HashSet<(String, u32, String)> = HashSet::new();
        let mcp_cold = Self::is_mcp_cold(mcp, now_secs);

        for cycle in cycles {
            let status_lower = cycle.status.to_ascii_lowercase();
            if status_lower != "awaiting_review" && status_lower != "failed" {
                continue;
            }
            let key = (cycle.id.clone(), cycle.iteration, status_lower.clone());
            if self.woken_keys.contains(&key) {
                continue;
            }

            let Some(tab) = Self::match_tab_for_cycle_any(tabs, cycle) else {
                continue;
            };

            // Respect Chrome Extension explicit cycle ownership: do not steal via loose Priority-3 bound_repo.
            if !Self::tab_explicitly_owns_cycle(tab, cycle)
                && extension_mentioned_cycle_ids.contains(&cycle.id.to_ascii_lowercase())
            {
                continue;
            }

            // Per-tab/chat attach baseline guard: if this hydrated (tab.label, chat_id) context is
            // newly attached (new tab after DOM hydration OR navigating an existing tab to an older chat)
            // and never observed this cycle executing in the current session, suppress pre-existing
            // failed or stale (>10 min) awaiting_review cycles instead of firing phantom prompts.
            let tab_ctx = Self::tab_context_key(tab);
            if !self.seeded_tab_contexts.contains(&tab_ctx)
                && !self.live_session_cycles.contains(&cycle.id)
                && (Self::is_terminal_baseline_status(&status_lower)
                    || Self::is_stale_awaiting_review(cycle, now_secs))
            {
                self.woken_keys.insert(key);
                continue;
            }

            // Respect active streaming, user decision cards, pending permissions/questions, and active user typing!
            if tab.status == TabStatus::Streaming
                || tab.status == TabStatus::WaitingDecision
                || tab.status == TabStatus::WaitingQuestion
                || tab.status == TabStatus::WaitingPermission
                || tab.active_decision_card.is_some()
                || tab.pending_question.is_some()
                || tab.pending_permission.is_some()
                || tab.user_typing_active
            {
                continue;
            }

            let first_seen = *self.pending_wake_since.entry(key.clone()).or_insert(now_secs);
            if now_secs.saturating_sub(first_seen) < WAKE_SETTLE_DELAY_SECS {
                still_pending.insert(key);
                continue;
            }

            self.pending_wake_since.remove(&key);
            self.woken_keys.insert(key);

            let prompt = if status_lower == "failed" {
                format!(
                    "Antigravity cycle {} ({}) failed on iteration #{}. Call poll_cycle(cycle_id=\"{}\", wait_seconds=0) to inspect the error/logs and decide the next step.",
                    cycle.id, cycle.repo_name, cycle.iteration, cycle.id
                )
            } else {
                format!(
                    "Antigravity cycle {} ({}) finished iteration #{} and is awaiting review. Call poll_cycle(cycle_id=\"{}\", wait_seconds=0), audit the diff/verification, and call submit_review now.",
                    cycle.id, cycle.repo_name, cycle.iteration, cycle.id
                )
            };

            if mcp_cold {
                self.pending_mcp_checks.insert(
                    tab.label.clone(),
                    PendingMcpCheck {
                        cycle_id: cycle.id.clone(),
                        baseline_mcp_calls: mcp.total_mcp_calls,
                        nudged: false,
                    },
                );
            }

            actions.push(WatchdogAction {
                tab_label: tab.label.clone(),
                cycle_id: cycle.id.clone(),
                prompt,
                force_mention_chip: true,
                is_nudge: false,
                reason: if mcp_cold {
                    "cycle_wake_cold_mcp_shield".into()
                } else {
                    "cycle_wake".into()
                },
            });
        }

        // Prune stale pending_wake_since entries whose cycle transitioned, became busy, or lost ownership
        self.pending_wake_since
            .retain(|k, _| still_pending.contains(k));

        // Prune closed/navigated-away contexts and mark live hydrated tabs as seeded.
        // Retain already-seeded contexts across RAM Guard hibernation so a tab active earlier in
        // this session still wakes on fast start->fail cycles while hibernated.
        let existing_ctx_keys: HashSet<(String, Option<String>)> = tabs
            .iter()
            .filter(|t| t.kind == TabKind::Gemini && Self::tab_has_hydrated_context(t))
            .map(Self::tab_context_key)
            .collect();
        self.seeded_tab_contexts
            .retain(|k| existing_ctx_keys.contains(k));
        for tab in tabs {
            if tab.kind == TabKind::Gemini
                && !tab.hibernated
                && Self::tab_has_hydrated_context(tab)
            {
                self.seeded_tab_contexts.insert(Self::tab_context_key(tab));
            }
        }

        actions
    }

    /// Called when a Gemini tab emits `turn_settled`. If it woke on a cold MCP connector and settled
    /// without invoking MCP (and without asking the user a decision/question), emit ONE bounded auto-nudge.
    pub fn on_tab_turn_settled(
        &mut self,
        tab_label: &str,
        classification_kind: &str,
        mcp: &McpTelemetry,
    ) -> Option<WatchdogAction> {
        let check = self.pending_mcp_checks.get_mut(tab_label)?;
        if mcp.total_mcp_calls > check.baseline_mcp_calls {
            self.pending_mcp_checks.remove(tab_label);
            return None;
        }
        if matches!(
            classification_kind,
            "WAITING_USER_DECISION" | "WAITING_USER_QUESTION" | "ALL_COMPLETE"
        ) {
            self.pending_mcp_checks.remove(tab_label);
            return None;
        }
        if check.nudged {
            self.pending_mcp_checks.remove(tab_label);
            return None;
        }
        check.nudged = true;
        let cycle_id = check.cycle_id.clone();
        Some(WatchdogAction {
            tab_label: tab_label.to_string(),
            cycle_id: cycle_id.clone(),
            prompt: format!(
                "MCP connector was cold and no tool call was recorded yet for cycle {cycle_id}. Please invoke poll_cycle(cycle_id=\"{cycle_id}\", wait_seconds=0) via the @Agy Gemini Orchestrator connector now."
            ),
            force_mention_chip: true,
            is_nudge: true,
            reason: "cold_mcp_auto_nudge".into(),
        })
    }
}

/// Populate `linked_tab_*` metadata on every `CycleSummary` using `WatchdogEngine::match_tab_for_cycle_any`.
pub fn enrich_cycles_with_tabs(cycles: &mut [CycleSummary], tabs: &[TabEntry]) {
    for cycle in cycles.iter_mut() {
        if let Some(tab) = WatchdogEngine::match_tab_for_cycle_any(tabs, cycle) {
            cycle.linked_tab_label = Some(tab.label.clone());
            cycle.linked_tab_title = Some(tab.title.clone());
            cycle.linked_tab_status = Some(tab.status);
            cycle.linked_tab_hibernated = tab.hibernated;
            cycle.linked_tab_question = tab.pending_question.clone();
            cycle.linked_tab_permission = tab.pending_permission.clone();
        } else {
            cycle.linked_tab_label = None;
            cycle.linked_tab_title = None;
            cycle.linked_tab_status = None;
            cycle.linked_tab_hibernated = false;
            cycle.linked_tab_question = None;
            cycle.linked_tab_permission = None;
        }
    }
}

/// Build the `@Agy Gemini Orchestrator` continuation prompt sent when the user clicks "Continuar" on a cycle.
pub fn build_continue_cycle_prompt(cycle: &CycleSummary) -> String {
    let status_lower = cycle.status.trim().to_ascii_lowercase();
    let repo = if cycle.repo_name.trim().is_empty() {
        "repository"
    } else {
        cycle.repo_name.trim()
    };
    match status_lower.as_str() {
        "awaiting_review" => format!(
            "Antigravity cycle {} ({}) finished iteration #{}/{} and is awaiting review. Call poll_cycle(cycle_id=\"{}\", wait_seconds=0), audit the diff/verification, call submit_review, and continue the plan.",
            cycle.id, repo, cycle.iteration, cycle.max_iterations, cycle.id
        ),
        "failed" | "stopped" => format!(
            "Antigravity cycle {} ({}) ended with status {} on iteration #{}/{}. Call poll_cycle(cycle_id=\"{}\", wait_seconds=0) to inspect the error/diff, decide the fix or retry, and continue the plan.",
            cycle.id, repo, status_lower, cycle.iteration, cycle.max_iterations, cycle.id
        ),
        "planned" => format!(
            "Antigravity cycle {} ({}) is planned and waiting to execute. Call poll_cycle(cycle_id=\"{}\", wait_seconds=0) and continue the plan.",
            cycle.id, repo, cycle.id
        ),
        _ => format!(
            "Continue Antigravity cycle {} ({}) (status: {}, iteration #{}/{}). Call poll_cycle(cycle_id=\"{}\", wait_seconds=0), review/submit_review if ready, and continue the plan.",
            cycle.id, repo, status_lower, cycle.iteration, cycle.max_iterations, cycle.id
        ),
    }
}

fn contains_token_case_insensitive(haystack: &str, needle: &str) -> bool {
    let h = haystack.to_ascii_lowercase();
    let n = needle.trim().to_ascii_lowercase();
    if n.is_empty() || h.len() < n.len() {
        return false;
    }
    let hb = h.as_bytes();
    let mut start = 0usize;
    while let Some(rel) = h[start..].find(&n) {
        let idx = start + rel;
        let end = idx + n.len();
        let left_ok = idx == 0 || !hb[idx - 1].is_ascii_alphanumeric();
        let right_ok = end == hb.len() || !hb[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

/// Infer automatic repository binding for a Gemini tab.
/// Priority: (1) `mentioned_cycle_ids` -> (2) `mentioned_conversation_ids` ->
/// (3) `detected_title`/`title` token match against `repos` -> (4) `mentioned_repo_hints`.
/// Never overwrites a `"manual"` binding when `tab.bound_repo` is already set.
pub fn infer_tab_repo_binding(
    tab: &TabEntry,
    cycles: &[CycleSummary],
    repos: &[RepoSummary],
    mentioned_repo_hints: &[String],
) -> Option<String> {
    if tab.kind != TabKind::Gemini {
        return None;
    }
    if tab.repo_binding_source.as_deref() == Some("manual") && tab.bound_repo.is_some() {
        return None;
    }

    // Priority 1: Explicit cycle ID mention -> cycle's repo_name
    for cid in tab.mentioned_cycle_ids.iter().rev() {
        if let Some(cyc) = cycles
            .iter()
            .find(|c| c.id.eq_ignore_ascii_case(cid) && !c.repo_name.trim().is_empty())
        {
            return Some(cyc.repo_name.trim().to_string());
        }
    }

    // Priority 2: Mentioned Antigravity conversation UUID -> cycle's repo_name
    for conv in tab.mentioned_conversation_ids.iter().rev() {
        if let Some(cyc) = cycles.iter().find(|c| {
            !c.repo_name.trim().is_empty()
                && (c
                    .conversation_id
                    .as_deref()
                    .map(|id| id.eq_ignore_ascii_case(conv))
                    .unwrap_or(false)
                    || c.conversation_ids
                        .iter()
                        .any(|id| id.eq_ignore_ascii_case(conv)))
        }) {
            return Some(cyc.repo_name.trim().to_string());
        }
    }

    // Sort known repos longest-name-first to avoid substring collisions
    let mut sorted_repos: Vec<&RepoSummary> = repos
        .iter()
        .filter(|r| !r.name.trim().is_empty())
        .collect();
    sorted_repos.sort_by(|a, b| b.name.len().cmp(&a.name.len()));

    // Priority 3: Title / detected_title token boundary match
    let titles = [
        tab.detected_title.as_deref().unwrap_or(""),
        tab.title.as_str(),
    ];
    for repo in &sorted_repos {
        if titles
            .iter()
            .any(|t| contains_token_case_insensitive(t, &repo.name))
        {
            return Some(repo.name.trim().to_string());
        }
    }

    // Priority 4: Mentioned repo path/name hints from recent turns
    for hint in mentioned_repo_hints.iter().rev() {
        let h_trimmed = hint.trim().trim_end_matches(['/', '\\']);
        if h_trimmed.is_empty() {
            continue;
        }
        let h_base = h_trimmed
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(h_trimmed)
            .to_ascii_lowercase();
        for repo in &sorted_repos {
            let rn = repo.name.trim().to_ascii_lowercase();
            if h_base == rn || contains_token_case_insensitive(h_trimmed, &repo.name) {
                return Some(repo.name.trim().to_string());
            }
        }
    }

    None
}

/// Hard safety gate for per-tab automatic continuation (`auto_continue`).
/// Returns `true` only when the tab is opted in, below the circuit breaker streak,
/// idle without pending questions/decisions/typing, and not linked to an actively executing cycle.
pub fn should_auto_continue_tab(
    tab: &TabEntry,
    cycles: &[CycleSummary],
    classification_kind: &str,
    auto_continue_streak: u8,
    max_streak: u8,
) -> bool {
    if !tab.auto_continue || tab.kind != TabKind::Gemini || tab.hibernated {
        return false;
    }
    if auto_continue_streak >= max_streak {
        return false;
    }
    if tab.user_typing_active
        || tab.pending_question.is_some()
        || tab.pending_permission.is_some()
        || tab.active_decision_card.is_some()
    {
        return false;
    }
    if matches!(
        tab.status,
        TabStatus::Streaming
            | TabStatus::WaitingDecision
            | TabStatus::WaitingQuestion
            | TabStatus::WaitingPermission
            | TabStatus::Error
            | TabStatus::Complete
    ) {
        return false;
    }
    if matches!(
        classification_kind,
        "WAITING_USER_DECISION" | "WAITING_USER_QUESTION" | "ALL_COMPLETE"
    ) {
        return false;
    }
    // Never auto-continue while a linked cycle is actively executing or queued in Antigravity
    // (unless another linked cycle for this tab has already failed or reached awaiting_review).
    let mut has_linked_queued = false;
    let mut has_linked_review_or_failed = false;
    for cycle in cycles {
        if WatchdogEngine::match_tab_for_cycle_any(std::slice::from_ref(tab), cycle).is_none() {
            continue;
        }
        let status_lower = cycle.status.to_ascii_lowercase();
        if cycle.antigravity_running || status_lower == "executing" {
            return false;
        }
        if status_lower == "queued" {
            has_linked_queued = true;
        } else if status_lower == "awaiting_review" || status_lower == "failed" {
            has_linked_review_or_failed = true;
        }
    }
    if has_linked_queued && !has_linked_review_or_failed {
        return false;
    }
    true
}

/// Detect assistant prose signaling that the MCP connector failed or could not be reached.
pub fn detect_mcp_tool_failure_in_prose(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let has_failure_phrase = [
        "nao tenho acesso",
        "não tenho acesso",
        "nao consegui acessar",
        "não consegui acessar",
        "cannot access",
        "don't have access",
        "do not have access",
        "unable to connect",
        "failed to invoke",
        "ferramenta indisponivel",
        "ferramenta indisponível",
        "connector unavailable",
        "extension is unavailable",
        "extensao indisponivel",
        "extensão indisponível",
    ]
    .iter()
    .any(|p| lower.contains(p));
    if !has_failure_phrase {
        return false;
    }
    [
        "agy",
        "orchestrator",
        "mcp",
        "poll_cycle",
        "start_cycle",
        "submit_review",
        "ferramenta",
        "connector",
        "tool",
    ]
    .iter()
    .any(|t| lower.contains(t))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_parser_handles_chunk_boundaries_crlf_and_comments() {
        let mut parser = SseParser::new();
        let f1 = parser.push_chunk(b": keepalive\r\n\r\nid: 7\r\nevent: cycle_upd");
        assert!(f1.is_empty());
        let f2 = parser.push_chunk(b"ated\r\ndata: {\"cycleId\":\"cyc_1\"}\r\ndata: line2\r\n\r\n");
        assert_eq!(f2.len(), 1);
        assert_eq!(f2[0].id.as_deref(), Some("7"));
        assert_eq!(f2[0].event, "cycle_updated");
        assert_eq!(f2[0].data, "{\"cycleId\":\"cyc_1\"}\nline2");
    }

    fn sample_tab(label: &str, status: TabStatus, typing: bool) -> TabEntry {
        TabEntry {
            label: label.into(),
            kind: TabKind::Gemini,
            title: "Gemini".into(),
            custom_title: false,
            detected_title: None,
            url: "https://gemini.google.com/app/abc12345".into(),
            chat_id: Some("abc12345".into()),
            bound_repo: Some("Agy-gemini-orchestrator".into()),
            repo_binding_source: None,
            auto_continue: false,
            pinned_as_tab: false,
            status,
            hibernated: false,
            user_typing_active: typing,
            active_decision_card: None,
            pending_question: None,
            pending_permission: None,
            live_telemetry: None,
            mentioned_cycle_ids: vec!["cyc_abc123_0001".into()],
            mentioned_conversation_ids: vec![],
            updated_at: now_iso_utc(),
            last_active_unix_secs: 0,
            plugin_slug: None,
        }
    }

    fn sample_cycle(status: &str) -> CycleSummary {
        CycleSummary {
            id: "cyc_abc123_0001".into(),
            title: "Cycle 2".into(),
            repo_name: "Agy-gemini-orchestrator".into(),
            repo_path: r"c:\src\Agy-gemini-orchestrator".into(),
            status: status.into(),
            iteration: 1,
            max_iterations: 3,
            executor_model: Some("neon-xhigh".into()),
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
            stage_label: None,
            linked_tab_label: None,
            linked_tab_title: None,
            linked_tab_status: None,
            linked_tab_hibernated: false,
            linked_tab_question: None,
            linked_tab_permission: None,
        }
    }

    #[test]
    fn watchdog_respects_decision_typing_debounce_and_cold_mcp_nudge() {
        let mut engine = WatchdogEngine::default();
        let cycle = sample_cycle("awaiting_review");
        let cold_mcp = McpTelemetry {
            last_mcp_activity_at: Some("2026-12-25T20:00:00Z".into()),
            total_mcp_calls: 10,
            connector_warm: false,
            ..Default::default()
        };

        // Suppressed while waiting user decision
        let blocked = sample_tab("gemini-1", TabStatus::WaitingDecision, false);
        assert!(engine
            .evaluate_cycles(&[blocked], &[cycle.clone()], &cold_mcp, 1000)
            .is_empty());

        // Suppressed while user typing
        let typing = sample_tab("gemini-1", TabStatus::Idle, true);
        assert!(engine
            .evaluate_cycles(&[typing], &[cycle.clone()], &cold_mcp, 1000)
            .is_empty());

        // Ready tab waits 3s debounce
        let ready = sample_tab("gemini-1", TabStatus::Idle, false);
        assert!(engine
            .evaluate_cycles(&[ready.clone()], &[cycle.clone()], &cold_mcp, 1000)
            .is_empty());
        let wakes = engine.evaluate_cycles(&[ready.clone()], &[cycle.clone()], &cold_mcp, 1003);
        assert_eq!(wakes.len(), 1);
        assert!(wakes[0].force_mention_chip);
        assert_eq!(wakes[0].reason, "cycle_wake_cold_mcp_shield");

        // Does not duplicate wake for same (cycle, iteration, status)
        assert!(engine
            .evaluate_cycles(&[ready], &[cycle], &cold_mcp, 1010)
            .is_empty());

        // Turn settles without MCP call -> emits ONE bounded nudge
        let nudge = engine
            .on_tab_turn_settled("gemini-1", "NORMAL", &cold_mcp)
            .expect("single cold-mcp nudge");
        assert!(nudge.is_nudge);
        assert!(nudge.force_mention_chip);

        // Second settle does NOT loop
        assert!(engine
            .on_tab_turn_settled("gemini-1", "NORMAL", &cold_mcp)
            .is_none());
    }

    #[test]
    fn watchdog_baseline_seeding_suppresses_historical_cycles_but_wakes_live_transitions() {
        let mut engine = WatchdogEngine::default();
        let warm_mcp = McpTelemetry {
            last_mcp_activity_at: Some("2026-12-26T00:00:00Z".into()),
            total_mcp_calls: 5,
            connector_warm: true,
            ..Default::default()
        };
        let now = parse_iso_utc_to_unix_secs("2026-12-26T00:20:00Z").unwrap();

        let mut old_failed = sample_cycle("failed");
        old_failed.id = "cyc_hist_failed".into();
        old_failed.updated_at = Some("2026-12-25T20:00:00Z".into());

        let mut stale_review = sample_cycle("awaiting_review");
        stale_review.id = "cyc_stale_review".into();
        // 15 minutes older than `now` (> 10 minute baseline threshold)
        stale_review.updated_at = Some("2026-12-26T00:05:00Z".into());

        let mut live_exec = sample_cycle("executing");
        live_exec.id = "cyc_live_exec".into();
        live_exec.updated_at = Some("2026-12-26T00:19:50Z".into());

        let mut live_exec_fail = sample_cycle("executing");
        live_exec_fail.id = "cyc_live_fail".into();
        live_exec_fail.updated_at = Some("2026-12-26T00:19:55Z".into());

        let mut tab = sample_tab("gemini-1", TabStatus::Idle, false);
        tab.mentioned_cycle_ids = vec![
            "cyc_hist_failed".into(),
            "cyc_stale_review".into(),
            "cyc_live_exec".into(),
            "cyc_live_fail".into(),
        ];

        // 1) Initial startup poll seeds old_failed & stale_review -> 0 wake actions
        let initial_cycles = vec![
            old_failed.clone(),
            stale_review.clone(),
            live_exec.clone(),
            live_exec_fail.clone(),
        ];
        assert!(engine
            .evaluate_cycles(&[tab.clone()], &initial_cycles, &warm_mcp, now)
            .is_empty());
        // Even after debounce window passes, historical cycles NEVER wake
        assert!(engine
            .evaluate_cycles(&[tab.clone()], &initial_cycles, &warm_mcp, now + 10)
            .is_empty());

        // 2) Live transition: executing -> awaiting_review produces 1 wake action after 3s debounce
        let mut live_review = live_exec.clone();
        live_review.status = "awaiting_review".into();
        live_review.updated_at = Some("2026-12-26T00:20:12Z".into());
        let step2_cycles = vec![
            old_failed.clone(),
            stale_review.clone(),
            live_review.clone(),
            live_exec_fail.clone(),
        ];
        assert!(engine
            .evaluate_cycles(&[tab.clone()], &step2_cycles, &warm_mcp, now + 12)
            .is_empty());
        let w2 = engine.evaluate_cycles(&[tab.clone()], &step2_cycles, &warm_mcp, now + 15);
        assert_eq!(w2.len(), 1);
        assert_eq!(w2[0].cycle_id, "cyc_live_exec");

        // 3) Live transition: executing -> failed produces 1 wake action after 3s debounce
        let mut live_failed = live_exec_fail.clone();
        live_failed.status = "failed".into();
        live_failed.updated_at = Some("2026-12-26T00:20:20Z".into());
        let step3_cycles = vec![
            old_failed.clone(),
            stale_review.clone(),
            live_review,
            live_failed,
        ];
        assert!(engine
            .evaluate_cycles(&[tab.clone()], &step3_cycles, &warm_mcp, now + 20)
            .is_empty());
        let w3 = engine.evaluate_cycles(&[tab.clone()], &step3_cycles, &warm_mcp, now + 23);
        assert_eq!(w3.len(), 1);
        assert_eq!(w3[0].cycle_id, "cyc_live_fail");

        // 4) Late-attaching tab loading before DOM hydration, then hydrating with an old cycle -> 0 wakes
        let mut loading_tab = sample_tab("gemini-late", TabStatus::Idle, false);
        loading_tab.chat_id = None;
        loading_tab.mentioned_cycle_ids = vec![];
        let mut aged_review = sample_cycle("awaiting_review");
        aged_review.id = "cyc_aged_rev".into();
        aged_review.updated_at = Some("2026-12-26T00:08:00Z".into()); // > 10m old at now+30
        assert!(engine
            .evaluate_cycles(&[tab.clone(), loading_tab.clone()], &[aged_review.clone()], &warm_mcp, now + 30)
            .is_empty());
        // Now DOM hydrates with chat_id + mentioned_cycle_ids
        loading_tab.chat_id = Some("old_chat_99".into());
        loading_tab.mentioned_cycle_ids = vec!["cyc_aged_rev".into()];
        assert!(engine
            .evaluate_cycles(&[tab.clone(), loading_tab.clone()], &[aged_review.clone()], &warm_mcp, now + 32)
            .is_empty());
        assert!(engine
            .evaluate_cycles(&[tab.clone(), loading_tab.clone()], &[aged_review], &warm_mcp, now + 40)
            .is_empty());

        // 5) Navigating an already-open tab to an older chat_id with an unseen historical failed cycle -> 0 wakes
        let mut navigated_tab = tab.clone();
        navigated_tab.chat_id = Some("older_chat_77".into());
        navigated_tab.mentioned_cycle_ids = vec!["cyc_ancient_fail".into()];
        let mut ancient_fail = sample_cycle("failed");
        ancient_fail.id = "cyc_ancient_fail".into();
        ancient_fail.updated_at = Some("2026-12-20T10:00:00Z".into());
        assert!(engine
            .evaluate_cycles(&[navigated_tab.clone()], &[ancient_fail.clone()], &warm_mcp, now + 45)
            .is_empty());
        assert!(engine
            .evaluate_cycles(&[navigated_tab.clone()], &[ancient_fail.clone()], &warm_mcp, now + 55)
            .is_empty());

        // 6) Host switch via reset_baseline() re-seeds historical cycles on the new host cleanly
        engine.reset_baseline();
        let mut new_host_fail = sample_cycle("failed");
        new_host_fail.id = "cyc_host2_old_fail".into();
        new_host_fail.updated_at = Some("2026-12-25T15:00:00Z".into());
        navigated_tab.mentioned_cycle_ids = vec!["cyc_host2_old_fail".into()];
        assert!(engine
            .evaluate_cycles(&[navigated_tab.clone()], &[new_host_fail.clone()], &warm_mcp, now + 60)
            .is_empty());
        assert!(engine
            .evaluate_cycles(&[navigated_tab], &[new_host_fail], &warm_mcp, now + 70)
            .is_empty());
    }

    #[test]
    fn parses_public_tunnel_telemetry_from_bridge_status() {
        let cfg = HostConfig::default();
        let payload = serde_json::json!({
            "ok": true,
            "server": { "activeRuns": 0, "lsConnected": true, "execBackend": "conversation" },
            "publicTunnel": {
                "configured": true,
                "publicUrl": "https://demo.tailnet.ts.net",
                "healthy": false,
                "lastCheckedAt": "2026-12-26T00:10:00Z",
                "consecutiveFailures": 3
            }
        });
        let (conn, _, _, _) = parse_bridge_status_payload(&payload, &cfg);
        assert_eq!(conn.public_url.as_deref(), Some("https://demo.tailnet.ts.net"));
        assert_eq!(conn.tunnel_healthy, Some(false));
        let parsed_tunnel = parse_public_tunnel_fields(payload.get("publicTunnel"));
        assert_eq!(parsed_tunnel.last_checked_at.as_deref(), Some("2026-12-26T00:10:00Z"));
        assert_eq!(parsed_tunnel.consecutive_failures, 3);

        let unconfigured = serde_json::json!({
            "ok": true,
            "server": { "activeRuns": 0, "lsConnected": false, "execBackend": "cli" },
            "publicTunnel": { "configured": false, "publicUrl": "", "healthy": false }
        });
        let (conn2, _, _, _) = parse_bridge_status_payload(&unconfigured, &cfg);
        assert_eq!(conn2.public_url, None);
        assert_eq!(conn2.tunnel_healthy, None);
    }

    #[test]
    fn encodes_base64_rfc4648_vectors() {
        // RFC 4648 Section 10 test vectors
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
        // PNG header signature bytes (exercises >127 bytes & padding)
        assert_eq!(
            encode_base64(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            "iVBORw0KGgo="
        );
    }

    #[test]
    fn parses_enriched_cycle_summary_fields_from_bridge_status() {
        let cfg = HostConfig::default();
        let payload = serde_json::json!({
            "ok": true,
            "server": { "activeRuns": 1, "lsConnected": true, "execBackend": "conversation" },
            "activeCycles": [
                {
                    "id": "cyc_rich_1",
                    "title": "Visual QA Cycle",
                    "repoName": "Agy-gemini-orchestrator",
                    "repoPath": "c:\\src\\Agy-gemini-orchestrator",
                    "status": "awaiting_review",
                    "iteration": 2,
                    "maxIterations": 3,
                    "executorModel": "gemini-4-neon-high",
                    "updatedAt": "2026-12-26T02:00:00Z",
                    "diffStatShort": "11 files, +2516 / -336",
                    "durationMs": 48250,
                    "combinedTotalTokens": 124500,
                    "progressPct": 90,
                    "stageLabel": "Aguardando revisão",
                    "visualArtifacts": [
                        { "index": 0, "fileName": "qa_before.png", "label": "Before" },
                        { "index": 1, "fileName": "qa_after.webp", "label": "After" }
                    ]
                }
            ],
            "recentCycles": [
                {
                    "id": "cyc_legacy_2",
                    "title": "Legacy Minimal Cycle",
                    "repoName": "RepoB",
                    "repoPath": "c:\\src\\RepoB",
                    "status": "approved",
                    "iteration": 1,
                    "maxIterations": 3
                }
            ]
        });

        let (_conn, cycles, _repos, _mcp) = parse_bridge_status_payload(&payload, &cfg);
        assert_eq!(cycles.len(), 2);

        let rich = &cycles[0];
        assert_eq!(rich.id, "cyc_rich_1");
        assert_eq!(rich.diff_stat_short.as_deref(), Some("11 files, +2516 / -336"));
        assert_eq!(rich.duration_ms, Some(48250));
        assert_eq!(rich.combined_total_tokens, Some(124500));
        assert_eq!(rich.progress_pct, Some(90));
        assert_eq!(rich.stage_label.as_deref(), Some("Aguardando revisão"));
        assert_eq!(
            rich.visual_artifacts,
            vec![
                CycleVisualArtifact {
                    index: 0,
                    file_name: "qa_before.png".into(),
                    label: "Before".into(),
                },
                CycleVisualArtifact {
                    index: 1,
                    file_name: "qa_after.webp".into(),
                    label: "After".into(),
                },
            ]
        );

        let legacy = &cycles[1];
        assert_eq!(legacy.id, "cyc_legacy_2");
        assert_eq!(legacy.diff_stat_short, None);
        assert_eq!(legacy.duration_ms, None);
        assert_eq!(legacy.combined_total_tokens, None);
        assert!(legacy.visual_artifacts.is_empty());
    }

    #[test]
    fn parses_drive_status_snapshot_from_bridge_status() {
        let cfg = HostConfig::default();
        let payload = serde_json::json!({
            "ok": true,
            "server": { "activeRuns": 0, "lsConnected": true, "execBackend": "conversation" },
            "driveStatus": {
                "connected": true,
                "backend": "api",
                "accountEmail": "user@example.com",
                "defaultFolder": "AGY-Colab",
                "storageUsedBytes": 1024000,
                "storageLimitBytes": 16106127360u64,
                "oauthConfigured": true,
                "localDriveRoot": null,
                "activeTransfers": [
                    {
                        "transferId": "tr_1",
                        "direction": "upload",
                        "fileName": "pack.zip",
                        "repoName": "QuoVadis",
                        "drivePath": "AGY-Colab/QuoVadis/pack.zip",
                        "transferredBytes": 512,
                        "totalBytes": 1024,
                        "pct": 50.0,
                        "bytesPerSec": 256,
                        "status": "running"
                    }
                ],
                "watchedJobs": [
                    {
                        "id": "colab_1",
                        "repoName": "QuoVadis",
                        "repoPath": "c:\\src\\QuoVadis",
                        "drivePath": "AGY-Colab/QuoVadis/out.zip",
                        "localDestPath": "work/out.zip",
                        "status": "watching"
                    }
                ]
            }
        });
        let (conn, _, _, _) = parse_bridge_status_payload(&payload, &cfg);
        assert!(conn.drive_status.connected);
        assert_eq!(conn.drive_status.backend, "api");
        assert_eq!(conn.drive_status.account_email.as_deref(), Some("user@example.com"));
        assert_eq!(conn.drive_status.storage_used_bytes, Some(1024000));
        assert_eq!(conn.drive_status.storage_limit_bytes, Some(16106127360u64));
        assert!(conn.drive_status.oauth_configured);
        assert_eq!(conn.drive_status.active_transfers.len(), 1);
        assert_eq!(conn.drive_status.active_transfers[0].transfer_id, "tr_1");
        assert_eq!(conn.drive_status.watched_jobs.len(), 1);
        assert_eq!(conn.drive_status.watched_jobs[0].id, "colab_1");
    }

    #[test]
    fn watchdog_prompts_use_poll_cycle_and_submit_review_and_respect_waiting_question() {
        let mut engine = WatchdogEngine::default();
        let cycle = sample_cycle("awaiting_review");
        let cold_mcp = McpTelemetry {
            last_mcp_activity_at: Some("2026-12-25T20:00:00Z".into()),
            total_mcp_calls: 2,
            connector_warm: false,
            ..Default::default()
        };

        // Suppressed while tab is waiting on a natural-language question
        let mut q_tab = sample_tab("gemini-1", TabStatus::WaitingQuestion, false);
        q_tab.pending_question = Some(PendingQuestionPayload {
            kind: "clarification".into(),
            question_text: "Qual porta devo usar?".into(),
            confidence: "high".into(),
            matched_rule: Some("clarification_prompt".into()),
            turn_hash: "abc12345".into(),
            detected_at: None,
        });
        assert!(engine
            .evaluate_cycles(&[q_tab], &[cycle.clone()], &cold_mcp, 1000)
            .is_empty());

        // Ready tab emits prompt using real MCP tool names (never get_cycle_status)
        let ready = sample_tab("gemini-1", TabStatus::Idle, false);
        assert!(engine
            .evaluate_cycles(&[ready.clone()], &[cycle.clone()], &cold_mcp, 1000)
            .is_empty());
        let wakes = engine.evaluate_cycles(&[ready], &[cycle], &cold_mcp, 1003);
        assert_eq!(wakes.len(), 1);
        assert!(wakes[0].prompt.contains("poll_cycle(cycle_id=\"cyc_abc123_0001\", wait_seconds=0)"));
        assert!(wakes[0].prompt.contains("submit_review"));
        assert!(!wakes[0].prompt.contains("get_cycle_status"));

        let nudge = engine
            .on_tab_turn_settled("gemini-1", "NORMAL", &cold_mcp)
            .expect("cold MCP nudge");
        assert!(nudge.prompt.contains("poll_cycle(cycle_id=\"cyc_abc123_0001\", wait_seconds=0)"));
        assert!(!nudge.prompt.contains("get_cycle_status"));
    }

    #[test]
    fn match_tab_for_cycle_any_prefers_live_within_tier_and_enriches_hibernated_and_questions() {
        let mut hib_explicit = sample_tab("gemini-hib", TabStatus::Hibernated, false);
        hib_explicit.hibernated = true;
        hib_explicit.mentioned_cycle_ids = vec!["cyc_abc123_0001".into()];
        hib_explicit.bound_repo = Some("OtherRepo".into());

        let mut live_repo_only = sample_tab("gemini-live-repo", TabStatus::Idle, false);
        live_repo_only.mentioned_cycle_ids = vec![];
        live_repo_only.bound_repo = Some("Agy-gemini-orchestrator".into());

        let cycle = sample_cycle("awaiting_review");
        // Live-only matcher skips hibernated explicit match and falls back to live repo tab
        assert_eq!(
            WatchdogEngine::match_tab_for_cycle(&[hib_explicit.clone(), live_repo_only.clone()], &cycle)
                .map(|t| t.label.as_str()),
            Some("gemini-live-repo")
        );
        // Any-tab matcher honors higher-priority explicit cycle mention even when hibernated
        assert_eq!(
            WatchdogEngine::match_tab_for_cycle_any(&[hib_explicit.clone(), live_repo_only.clone()], &cycle)
                .map(|t| t.label.as_str()),
            Some("gemini-hib")
        );

        // Within the same tier, live beats hibernated
        let mut live_explicit = hib_explicit.clone();
        live_explicit.label = "gemini-live-explicit".into();
        live_explicit.hibernated = false;
        live_explicit.status = TabStatus::WaitingQuestion;
        live_explicit.pending_question = Some(PendingQuestionPayload {
            kind: "confirmation".into(),
            question_text: "Posso aplicar a migração?".into(),
            confidence: "high".into(),
            matched_rule: Some("confirmation_prompt".into()),
            turn_hash: "h999".into(),
            detected_at: None,
        });
        let mut cycles = vec![cycle];
        enrich_cycles_with_tabs(&mut cycles, &[hib_explicit, live_explicit.clone()]);
        assert_eq!(cycles[0].linked_tab_label.as_deref(), Some("gemini-live-explicit"));
        assert!(!cycles[0].linked_tab_hibernated);
        assert_eq!(cycles[0].linked_tab_status, Some(TabStatus::WaitingQuestion));
        assert_eq!(
            cycles[0].linked_tab_question.as_ref().map(|q| q.question_text.as_str()),
            Some("Posso aplicar a migração?")
        );
    }

    #[test]
    fn parses_nb3_status_from_bridge_status_payload() {
        let cfg = HostConfig::default();
        let payload = serde_json::json!({
            "ok": true,
            "server": { "activeRuns": 0, "lsConnected": true, "execBackend": "conversation" },
            "nb3Status": {
                "running": true,
                "paused": false,
                "concurrency": 4,
                "legacyActive": true,
                "legacyLockHeld": true,
                "counts": { "queued": 5, "running": 2, "completed": 10, "total": 17 }
            }
        });
        let (conn, _, _, _) = parse_bridge_status_payload(&payload, &cfg);
        let nb3 = conn.nb3_status.expect("nb3_status parsed");
        assert_eq!(nb3.get("running").and_then(Value::as_bool), Some(true));
        assert_eq!(nb3.get("legacyLockHeld").and_then(Value::as_bool), Some(true));
        assert_eq!(
            nb3.get("counts").and_then(|c| c.get("queued")).and_then(Value::as_u64),
            Some(5)
        );
    }

    #[test]
    fn infers_tab_repo_binding_by_priority_and_respects_manual_binding() {
        let repos = vec![
            RepoSummary {
                name: "Prisma".into(),
                path: r"c:\src\Prisma".into(),
                branch: Some("main".into()),
                dirty: Some(false),
            },
            RepoSummary {
                name: "Prisma-HDR".into(),
                path: r"c:\src\Prisma-HDR".into(),
                branch: Some("main".into()),
                dirty: Some(false),
            },
            RepoSummary {
                name: "ShadowHearts".into(),
                path: r"c:\src\ShadowHearts".into(),
                branch: Some("main".into()),
                dirty: Some(false),
            },
        ];
        let mut cyc = sample_cycle("awaiting_review");
        cyc.id = "cyc_sh_99".into();
        cyc.repo_name = "ShadowHearts".into();
        cyc.conversation_id = Some("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee".into());

        // Priority 1: cycle ID beats title match
        let mut tab = sample_tab("gemini-1", TabStatus::Idle, false);
        tab.bound_repo = None;
        tab.title = "Prisma shader work".into();
        tab.mentioned_cycle_ids = vec!["cyc_sh_99".into()];
        assert_eq!(
            infer_tab_repo_binding(&tab, &[cyc.clone()], &repos, &[]).as_deref(),
            Some("ShadowHearts")
        );

        // Priority 2: conversation UUID
        tab.mentioned_cycle_ids.clear();
        tab.mentioned_conversation_ids = vec!["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee".into()];
        assert_eq!(
            infer_tab_repo_binding(&tab, &[cyc.clone()], &repos, &[]).as_deref(),
            Some("ShadowHearts")
        );

        // Priority 3: title token match prefers longest repo name (`Prisma-HDR` over `Prisma`)
        tab.mentioned_conversation_ids.clear();
        tab.detected_title = Some("Fixing Prisma-HDR tonemap".into());
        assert_eq!(
            infer_tab_repo_binding(&tab, &[cyc.clone()], &repos, &[]).as_deref(),
            Some("Prisma-HDR")
        );

        // Priority 4: mentionedRepoHints fallback
        tab.detected_title = Some("Generic chat".into());
        tab.title = "Gemini #1".into();
        assert_eq!(
            infer_tab_repo_binding(&tab, &[], &repos, &[r"C:\src\ShadowHearts\src".into()]).as_deref(),
            Some("ShadowHearts")
        );

        // Manual binding is NEVER overwritten
        tab.bound_repo = Some("Prisma".into());
        tab.repo_binding_source = Some("manual".into());
        tab.mentioned_cycle_ids = vec!["cyc_sh_99".into()];
        assert!(infer_tab_repo_binding(&tab, &[cyc], &repos, &[]).is_none());
    }

    #[test]
    fn auto_continue_enforces_safety_guards_and_circuit_breaker() {
        let mut tab = sample_tab("gemini-1", TabStatus::Idle, false);
        tab.auto_continue = true;

        // Allowed when idle, opted in, streak < 3, no executing cycle
        assert!(should_auto_continue_tab(&tab, &[], "PHASE_HANDOFF", 0, 3));
        assert!(should_auto_continue_tab(&tab, &[], "NORMAL", 2, 3));

        // Blocked by circuit breaker at streak == 3
        assert!(!should_auto_continue_tab(&tab, &[], "PHASE_HANDOFF", 3, 3));

        // Blocked when opted out
        tab.auto_continue = false;
        assert!(!should_auto_continue_tab(&tab, &[], "PHASE_HANDOFF", 0, 3));
        tab.auto_continue = true;

        // Blocked on ALL_COMPLETE / WAITING_USER_DECISION
        assert!(!should_auto_continue_tab(&tab, &[], "ALL_COMPLETE", 0, 3));
        assert!(!should_auto_continue_tab(&tab, &[], "WAITING_USER_DECISION", 0, 3));

        // Blocked when pending_question is present
        tab.pending_question = Some(PendingQuestionPayload {
            kind: "clarification".into(),
            question_text: "Qual opção?".into(),
            confidence: "high".into(),
            matched_rule: None,
            turn_hash: "h1".into(),
            detected_at: None,
        });
        assert!(!should_auto_continue_tab(&tab, &[], "NORMAL", 0, 3));
        tab.pending_question = None;

        // Blocked when user is typing
        tab.user_typing_active = true;
        assert!(!should_auto_continue_tab(&tab, &[], "NORMAL", 0, 3));
        tab.user_typing_active = false;

        // Blocked when linked cycle is executing in Antigravity
        let mut exec_cycle = sample_cycle("executing");
        exec_cycle.antigravity_running = true;
        assert!(!should_auto_continue_tab(&tab, &[exec_cycle], "NORMAL", 0, 3));
    }

    #[test]
    fn detects_mcp_tool_failure_prose_and_serializes_live_telemetry() {
        assert!(detect_mcp_tool_failure_in_prose(
            "Não consegui acessar a ferramenta @Agy Gemini Orchestrator MCP no momento."
        ));
        assert!(detect_mcp_tool_failure_in_prose(
            "I cannot access the poll_cycle tool right now because the connector is unavailable."
        ));
        assert!(!detect_mcp_tool_failure_in_prose(
            "All unit tests passed with zero warnings."
        ));

        let raw = serde_json::json!({
            "activity": "calling_tool",
            "activeToolLabel": "Agy Gemini Orchestrator",
            "detectedModel": "2.5 Pro",
            "streamingElapsedMs": 8200,
            "silentStreamMs": 400,
            "charsPerSec": 112.5,
            "turnCount": 14,
            "contextHeavy": false,
            "truncationSignal": { "truncated": false, "continueButtonFound": false }
        });
        let parsed: crate::webview_manager::GeminiLiveTelemetry =
            serde_json::from_value(raw).expect("parse GeminiLiveTelemetry");
        assert_eq!(parsed.activity, "calling_tool");
        assert_eq!(parsed.detected_model.as_deref(), Some("2.5 Pro"));
        assert_eq!(parsed.turn_count, 14);
        assert!(!parsed.context_heavy);
    }

    #[test]
    fn watchdog_has_pending_wakes_and_respects_extension_mentioned_cycle_ids() {
        let mut engine = WatchdogEngine::default();
        let mcp = McpTelemetry {
            connector_warm: true,
            last_mcp_activity_at: Some("2026-12-27T13:33:30Z".into()),
            total_mcp_calls: 10,
            ..Default::default()
        };

        let mut desktop_tab = sample_tab("gemini-11", TabStatus::Idle, false);
        desktop_tab.bound_repo = Some("Agy-gemini-orchestrator".into());
        desktop_tab.mentioned_cycle_ids = vec![];

        let mut cycle = sample_cycle("executing");
        cycle.id = "cyc_chrome_only_01".into();
        cycle.repo_name = "Agy-gemini-orchestrator".into();
        cycle.repo_path = "C:\\src\\Agy-gemini-orchestrator".into();

        // Parse coordination.extensionMentionedCycleIds from /bridge/status payload
        let status_val = serde_json::json!({
            "coordination": {
                "desktopOnline": true,
                "extensionMentionedCycleIds": ["CYC_CHROME_ONLY_01"]
            }
        });
        let ext_owned = parse_extension_mentioned_cycle_ids(&status_val);
        assert!(ext_owned.contains("cyc_chrome_only_01"));

        // Seed executing cycle
        let _ = engine.evaluate_cycles_with_coordination(
            &[desktop_tab.clone()],
            &[cycle.clone()],
            &mcp,
            &ext_owned,
            1000,
        );

        // Transition to awaiting_review: Desktop must NOT steal Chrome-owned cycle via loose bound_repo fallback
        cycle.status = "awaiting_review".into();
        cycle.antigravity_running = false;
        let blocked_t0 = engine.evaluate_cycles_with_coordination(
            &[desktop_tab.clone()],
            &[cycle.clone()],
            &mcp,
            &ext_owned,
            1005,
        );
        assert!(blocked_t0.is_empty());
        assert!(
            !engine.has_pending_wakes(),
            "Chrome-owned cycle must not arm pending_wake_since via Priority-3 bound_repo fallback"
        );
        let blocked_t1 = engine.evaluate_cycles_with_coordination(
            &[desktop_tab.clone()],
            &[cycle.clone()],
            &mcp,
            &ext_owned,
            1020,
        );
        assert!(blocked_t1.is_empty());

        // When Desktop tab explicitly mentions the cycle ID (Priority 1), Desktop arms pending_wake_since
        // and wakes promptly after WAKE_SETTLE_DELAY_SECS (3s)
        desktop_tab.mentioned_cycle_ids = vec!["cyc_chrome_only_01".into()];
        let armed = engine.evaluate_cycles_with_coordination(
            &[desktop_tab.clone()],
            &[cycle.clone()],
            &mcp,
            &ext_owned,
            1025,
        );
        assert!(armed.is_empty());
        assert!(
            engine.has_pending_wakes(),
            "has_pending_wakes() must be true while waiting WAKE_SETTLE_DELAY_SECS"
        );

        let woken = engine.evaluate_cycles_with_coordination(
            &[desktop_tab],
            &[cycle],
            &mcp,
            &ext_owned,
            1025 + WAKE_SETTLE_DELAY_SECS,
        );
        assert_eq!(woken.len(), 1);
        assert_eq!(woken[0].cycle_id, "cyc_chrome_only_01");
        assert!(
            !engine.has_pending_wakes(),
            "has_pending_wakes() must clear once wake action is emitted"
        );

        // Verify pending_wake_since is pruned if a pending cycle transitions to approved before WAKE_SETTLE_DELAY_SECS
        let mut cycle2 = sample_cycle("executing");
        cycle2.id = "cyc_prune_check_02".into();
        let mut tab2 = sample_tab("gemini-12", TabStatus::Idle, false);
        tab2.mentioned_cycle_ids = vec!["cyc_prune_check_02".into()];
        let _ = engine.evaluate_cycles(&[tab2.clone()], &[cycle2.clone()], &mcp, 2000);
        cycle2.status = "awaiting_review".into();
        cycle2.antigravity_running = false;
        let _ = engine.evaluate_cycles(&[tab2.clone()], &[cycle2.clone()], &mcp, 2001);
        assert!(engine.has_pending_wakes());
        cycle2.status = "approved".into();
        let _ = engine.evaluate_cycles(&[tab2], &[cycle2], &mcp, 2002);
        assert!(
            !engine.has_pending_wakes(),
            "has_pending_wakes() must prune stale entries when cycle transitions to approved"
        );
    }

    #[test]
    fn watchdog_auto_wakes_hibernated_tab_when_no_live_match_and_prefers_live_within_tier() {
        let mut engine = WatchdogEngine::default();
        let mcp = McpTelemetry {
            connector_warm: true,
            last_mcp_activity_at: Some("2099-01-01T00:00:00Z".into()),
            total_mcp_calls: 5,
            ..Default::default()
        };

        // 1. Live tab observes executing cycle, then gets hibernated by RAM Guard before completion
        let mut hib_tab = sample_tab("gemini-hib-1", TabStatus::Idle, false);
        hib_tab.mentioned_cycle_ids = vec!["cyc_hib_wake_01".into()];

        let mut cycle = sample_cycle("executing");
        cycle.id = "cyc_hib_wake_01".into();

        // Seed while live and executing
        let _ = engine.evaluate_cycles(&[hib_tab.clone()], &[cycle.clone()], &mcp, 5000);

        // Tab is hibernated, then cycle finishes -> watchdog must wake the hibernated tab
        hib_tab.hibernated = true;
        hib_tab.status = TabStatus::Hibernated;
        cycle.status = "awaiting_review".into();
        cycle.antigravity_running = false;

        let armed = engine.evaluate_cycles(&[hib_tab.clone()], &[cycle.clone()], &mcp, 5010);
        assert!(armed.is_empty());
        assert!(engine.has_pending_wakes());

        let woken = engine.evaluate_cycles(
            &[hib_tab.clone()],
            &[cycle.clone()],
            &mcp,
            5010 + WAKE_SETTLE_DELAY_SECS,
        );
        assert_eq!(woken.len(), 1);
        assert_eq!(woken[0].tab_label, "gemini-hib-1");
        assert_eq!(woken[0].cycle_id, "cyc_hib_wake_01");

        // 2. When both a live tab and a hibernated tab match the same tier, live tab is preferred
        let mut hib_same_tier = sample_tab("gemini-hib-2", TabStatus::Hibernated, false);
        hib_same_tier.hibernated = true;
        hib_same_tier.mentioned_cycle_ids = vec!["cyc_live_wins_02".into()];

        let mut live_same_tier = sample_tab("gemini-live-2", TabStatus::Idle, false);
        live_same_tier.mentioned_cycle_ids = vec!["cyc_live_wins_02".into()];

        let mut cycle2 = sample_cycle("executing");
        cycle2.id = "cyc_live_wins_02".into();
        let _ = engine.evaluate_cycles(
            &[hib_same_tier.clone(), live_same_tier.clone()],
            &[cycle2.clone()],
            &mcp,
            6000,
        );
        cycle2.status = "awaiting_review".into();
        cycle2.antigravity_running = false;
        let _ = engine.evaluate_cycles(
            &[hib_same_tier.clone(), live_same_tier.clone()],
            &[cycle2.clone()],
            &mcp,
            6005,
        );
        let woken2 = engine.evaluate_cycles(
            &[hib_same_tier, live_same_tier],
            &[cycle2],
            &mcp,
            6005 + WAKE_SETTLE_DELAY_SECS,
        );
        assert_eq!(woken2.len(), 1);
        assert_eq!(woken2[0].tab_label, "gemini-live-2");

        // 3. Startup pre-existing failed cycle on a hibernated tab is still suppressed by baseline guard
        let mut fresh_engine = WatchdogEngine::default();
        let mut startup_hib = sample_tab("gemini-hib-old", TabStatus::Hibernated, false);
        startup_hib.hibernated = true;
        startup_hib.mentioned_cycle_ids = vec!["cyc_old_failed".into()];
        let mut old_failed = sample_cycle("failed");
        old_failed.id = "cyc_old_failed".into();
        old_failed.antigravity_running = false;

        let t0 = fresh_engine.evaluate_cycles(&[startup_hib.clone()], &[old_failed.clone()], &mcp, 7000);
        let t1 = fresh_engine.evaluate_cycles(
            &[startup_hib],
            &[old_failed],
            &mcp,
            7000 + WAKE_SETTLE_DELAY_SECS + 5,
        );
        assert!(t0.is_empty());
        assert!(t1.is_empty());
    }
}
