use crate::telemetry::{now_iso_utc, parse_iso_utc_to_unix_secs};
use crate::webview_manager::{DecisionCardPayload, TabEntry, TabKind, TabStatus};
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
        matches!(status_lower, "failed" | "approved" | "rejected" | "stopped")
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
            if status_lower == "executing" {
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

    /// Link a cycle to the best live Gemini tab by `mentionedCycleIds`, `mentionedConversationIds`, or `boundRepo`.
    pub fn match_tab_for_cycle<'a>(
        tabs: &'a [TabEntry],
        cycle: &CycleSummary,
    ) -> Option<&'a TabEntry> {
        let live_gemini: Vec<&TabEntry> = tabs
            .iter()
            .filter(|t| t.kind == TabKind::Gemini && !t.hibernated)
            .collect();

        // Priority 1: Explicit cycle ID mention (`cyc_*`)
        if let Some(tab) = live_gemini
            .iter()
            .find(|t| t.mentioned_cycle_ids.iter().any(|id| id.eq_ignore_ascii_case(&cycle.id)))
        {
            return Some(*tab);
        }

        // Priority 2: Mentioned Antigravity conversation UUID
        let mut cycle_convs: Vec<&str> = cycle.conversation_ids.iter().map(String::as_str).collect();
        if let Some(cid) = cycle.conversation_id.as_deref() {
            cycle_convs.push(cid);
        }
        if !cycle_convs.is_empty() {
            if let Some(tab) = live_gemini.iter().find(|t| {
                t.mentioned_conversation_ids
                    .iter()
                    .any(|id| cycle_convs.iter().any(|c| c.eq_ignore_ascii_case(id)))
            }) {
                return Some(*tab);
            }
        }

        // Priority 3: Bound repository match
        if !cycle.repo_name.is_empty() {
            let target_repo = cycle.repo_name.to_ascii_lowercase();
            if let Some(tab) = live_gemini.iter().find(|t| {
                t.bound_repo
                    .as_deref()
                    .map(|r| {
                        let rl = r.to_ascii_lowercase();
                        rl == target_repo
                            || rl.ends_with(&format!("\\{target_repo}"))
                            || rl.ends_with(&format!("/{target_repo}"))
                    })
                    .unwrap_or(false)
            }) {
                return Some(*tab);
            }
        }

        None
    }

    /// Evaluate cycles against live Gemini tabs and emit any ready wake actions.
    pub fn evaluate_cycles(
        &mut self,
        tabs: &[TabEntry],
        cycles: &[CycleSummary],
        mcp: &McpTelemetry,
        now_secs: u64,
    ) -> Vec<WatchdogAction> {
        if !self.baseline_seeded {
            self.seed_initial_baseline(cycles, now_secs);
        }

        for cycle in cycles {
            if cycle.status.eq_ignore_ascii_case("executing") {
                self.live_session_cycles.insert(cycle.id.clone());
            }
        }

        let mut actions = Vec::new();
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

            let Some(tab) = Self::match_tab_for_cycle(tabs, cycle) else {
                continue;
            };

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

            // Respect active streaming, user decision cards, and active user typing!
            if tab.status == TabStatus::Streaming
                || tab.status == TabStatus::WaitingDecision
                || tab.user_typing_active
            {
                continue;
            }

            let first_seen = *self.pending_wake_since.entry(key.clone()).or_insert(now_secs);
            if now_secs.saturating_sub(first_seen) < WAKE_SETTLE_DELAY_SECS {
                continue;
            }

            self.pending_wake_since.remove(&key);
            self.woken_keys.insert(key);

            let prompt = if status_lower == "failed" {
                format!(
                    "Antigravity cycle {} ({}) failed on iteration #{}. Call get_cycle_status and inspect the error/logs to decide the next step.",
                    cycle.id, cycle.repo_name, cycle.iteration
                )
            } else {
                format!(
                    "Antigravity cycle {} ({}) finished iteration #{} and is awaiting review. Call get_cycle_status and audit the diff/verification now.",
                    cycle.id, cycle.repo_name, cycle.iteration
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

        // Prune closed/hibernated/navigated-away contexts and only mark tabs seeded once hydrated
        let live_ctx_keys: HashSet<(String, Option<String>)> = tabs
            .iter()
            .filter(|t| t.kind == TabKind::Gemini && !t.hibernated && Self::tab_has_hydrated_context(t))
            .map(Self::tab_context_key)
            .collect();
        self.seeded_tab_contexts.retain(|k| live_ctx_keys.contains(k));
        for key in live_ctx_keys {
            self.seeded_tab_contexts.insert(key);
        }

        actions
    }

    /// Called when a Gemini tab emits `turn_settled`. If it woke on a cold MCP connector and settled
    /// without invoking MCP (and without asking the user a decision), emit ONE bounded auto-nudge.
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
        if classification_kind == "WAITING_USER_DECISION" || classification_kind == "ALL_COMPLETE" {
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
                "MCP connector was cold and no tool call was recorded yet for cycle {cycle_id}. Please invoke get_cycle_status(cycle_id=\"{cycle_id}\") via the @Agy Gemini Orchestrator connector now."
            ),
            force_mention_chip: true,
            is_nudge: true,
            reason: "cold_mcp_auto_nudge".into(),
        })
    }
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
            status,
            hibernated: false,
            user_typing_active: typing,
            active_decision_card: None,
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
}
