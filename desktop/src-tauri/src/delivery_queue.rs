use crate::webview_manager::DecisionActuationRequest;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::oneshot;

pub const MAX_QUEUED_PER_TAB: usize = 4;
pub const DELIVERY_BACKOFF_MS: [u64; 3] = [1_500, 4_000, 10_000];
pub const DEFAULT_WAIT_TIMEOUT_MS: u64 = 12_000;

const TRANSIENT_ERROR_REASONS: &[&str] = &[
    "streaming_active",
    "user_typing",
    "composer_not_found",
    "composer_not_empty",
    "send_unverified",
    "bridge_timeout",
    "rate_limit",
    "insert_failed",
    "tab_busy",
];

static DELIVERY_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryResult {
    #[serde(default)]
    pub delivery_id: String,
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub verified: bool,
    #[serde(default)]
    pub verification_signal: Option<String>,
    #[serde(default)]
    pub insertion_tier: Option<String>,
    #[serde(default)]
    pub mention_chip_resolved: Option<bool>,
    #[serde(default)]
    pub pre_user_count: Option<u32>,
    #[serde(default)]
    pub post_user_count: Option<u32>,
    #[serde(default)]
    pub latency_ms: Option<u64>,
    #[serde(default)]
    pub error_reason: Option<String>,
    #[serde(default)]
    pub suggested_backoff_ms: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct QueuedDelivery {
    pub delivery_id: String,
    pub tab_label: String,
    pub request: DecisionActuationRequest,
    pub dedupe_key: Option<String>,
    pub attempts: u8,
    pub max_retries: u8,
    pub next_attempt_at_ms: u64,
    pub last_error: Option<String>,
    pub context_label: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DeadLetterItem {
    pub delivery_id: String,
    pub tab_label: String,
    pub request: DecisionActuationRequest,
    pub attempts: u8,
    pub last_error: String,
    pub context_label: String,
}

#[derive(Default)]
pub struct DeliveryManager {
    pending_waiters: HashMap<String, oneshot::Sender<DeliveryResult>>,
    queued_by_tab: HashMap<String, VecDeque<QueuedDelivery>>,
}

impl DeliveryManager {
    pub fn next_delivery_id() -> String {
        let seq = DELIVERY_SEQ.fetch_add(1, Ordering::Relaxed);
        format!("dlv_{seq}")
    }

    pub fn is_transient_reason(reason: Option<&str>) -> bool {
        let Some(r) = reason.map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        let lower = r.to_ascii_lowercase();
        TRANSIENT_ERROR_REASONS.iter().any(|t| *t == lower)
    }

    pub fn compute_backoff_ms(attempt_idx: u8, suggested_ms: Option<u64>) -> u64 {
        if let Some(s) = suggested_ms.filter(|&v| v > 0) {
            return s.clamp(1_000, 120_000);
        }
        let idx = usize::from(attempt_idx).min(DELIVERY_BACKOFF_MS.len() - 1);
        DELIVERY_BACKOFF_MS[idx]
    }

    pub fn register_waiter(&mut self, delivery_id: String) -> oneshot::Receiver<DeliveryResult> {
        let (tx, rx) = oneshot::channel();
        self.pending_waiters.insert(delivery_id, tx);
        rx
    }

    pub fn resolve_waiter(&mut self, result: DeliveryResult) -> bool {
        if let Some(tx) = self.pending_waiters.remove(&result.delivery_id) {
            let _ = tx.send(result);
            true
        } else {
            false
        }
    }

    pub fn cancel_waiter(&mut self, delivery_id: &str) {
        self.pending_waiters.remove(delivery_id);
    }

    /// Enqueue a delivery onto `item.tab_label`'s FIFO queue (cap `MAX_QUEUED_PER_TAB`).
    /// Deduplicates by `dedupe_key` when present (updating the existing queued entry in place).
    /// Returns `true` if a new entry was inserted, `false` if an existing deduped entry was replaced.
    pub fn enqueue(&mut self, item: QueuedDelivery) -> bool {
        let queue = self
            .queued_by_tab
            .entry(item.tab_label.clone())
            .or_default();
        if let Some(ref key) = item.dedupe_key {
            if let Some(existing) = queue
                .iter_mut()
                .find(|q| q.dedupe_key.as_deref() == Some(key.as_str()))
            {
                *existing = item;
                return false;
            }
        }
        while queue.len() >= MAX_QUEUED_PER_TAB {
            queue.pop_front();
        }
        queue.push_back(item);
        true
    }

    /// Pop the next due delivery for `tab_label` if `next_attempt_at_ms <= now_ms`.
    pub fn take_due_for_tab(&mut self, tab_label: &str, now_ms: u64) -> Option<QueuedDelivery> {
        let queue = self.queued_by_tab.get_mut(tab_label)?;
        if queue.front().map(|q| q.next_attempt_at_ms <= now_ms).unwrap_or(false) {
            let item = queue.pop_front();
            if queue.is_empty() {
                self.queued_by_tab.remove(tab_label);
            }
            item
        } else {
            None
        }
    }

    /// Pop up to one due delivery per idle tab (skipping tabs listed in `busy_tabs`).
    pub fn take_all_due(
        &mut self,
        now_ms: u64,
        busy_tabs: &HashSet<String>,
    ) -> Vec<QueuedDelivery> {
        let mut ready_tabs = Vec::new();
        for (label, queue) in &self.queued_by_tab {
            if busy_tabs.contains(label) {
                continue;
            }
            if queue
                .front()
                .map(|q| q.next_attempt_at_ms <= now_ms)
                .unwrap_or(false)
            {
                ready_tabs.push(label.clone());
            }
        }
        let mut out = Vec::with_capacity(ready_tabs.len());
        for label in ready_tabs {
            if let Some(item) = self.take_due_for_tab(&label, now_ms) {
                out.push(item);
            }
        }
        out
    }

    /// Record a failed attempt on a queued delivery.
    /// If transient and retries remain, re-queues at the front with exponential backoff and returns `None`.
    /// Otherwise returns `Some(DeadLetterItem)` so the caller can surface a retryable dead-letter notice.
    pub fn record_attempt_failure(
        &mut self,
        mut item: QueuedDelivery,
        error_reason: &str,
        suggested_backoff_ms: Option<u64>,
        now_ms: u64,
    ) -> Option<DeadLetterItem> {
        let clean_err = if error_reason.trim().is_empty() {
            "delivery_failed"
        } else {
            error_reason.trim()
        };
        let prior_attempts = item.attempts;
        item.attempts = item.attempts.saturating_add(1);
        item.last_error = Some(clean_err.to_string());

        let is_transient = Self::is_transient_reason(Some(clean_err));
        if is_transient && item.attempts <= item.max_retries {
            let delay = Self::compute_backoff_ms(prior_attempts, suggested_backoff_ms);
            item.next_attempt_at_ms = now_ms.saturating_add(delay);
            let queue = self
                .queued_by_tab
                .entry(item.tab_label.clone())
                .or_default();
            while queue.len() >= MAX_QUEUED_PER_TAB {
                queue.pop_back();
            }
            queue.push_front(item);
            None
        } else {
            Some(DeadLetterItem {
                delivery_id: item.delivery_id,
                tab_label: item.tab_label,
                request: item.request,
                attempts: item.attempts,
                last_error: clean_err.to_string(),
                context_label: item.context_label,
            })
        }
    }

    pub fn queued_count_for_tab(&self, tab_label: &str) -> usize {
        self.queued_by_tab
            .get(tab_label)
            .map(VecDeque::len)
            .unwrap_or(0)
    }

    pub fn clear_tab(&mut self, tab_label: &str) {
        self.queued_by_tab.remove(tab_label);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_req(prompt: &str) -> DecisionActuationRequest {
        DecisionActuationRequest {
            mode: "composer_prompt".into(),
            option_indices: vec![],
            option_labels: vec![],
            free_text: String::new(),
            prompt_text: prompt.into(),
            ensure_mention: true,
            force: true,
            delivery_id: None,
            max_retries: Some(3),
            image_attachment: None,
        }
    }

    #[test]
    fn correlates_oneshot_waiter_by_delivery_id() {
        let mut mgr = DeliveryManager::default();
        let id = DeliveryManager::next_delivery_id();
        assert!(id.starts_with("dlv_"));
        let mut rx = mgr.register_waiter(id.clone());

        let resolved = mgr.resolve_waiter(DeliveryResult {
            delivery_id: id.clone(),
            ok: true,
            verified: true,
            verification_signal: Some("user_turn_added".into()),
            insertion_tier: Some("execCommand".into()),
            mention_chip_resolved: Some(true),
            pre_user_count: Some(3),
            post_user_count: Some(4),
            latency_ms: Some(280),
            error_reason: None,
            suggested_backoff_ms: None,
        });
        assert!(resolved);
        assert!(!mgr.resolve_waiter(DeliveryResult {
            delivery_id: id.clone(),
            ..Default::default()
        }));

        let got = rx.try_recv().expect("oneshot resolved");
        assert!(got.ok);
        assert_eq!(got.delivery_id, id);
        assert_eq!(got.verification_signal.as_deref(), Some("user_turn_added"));
    }

    #[test]
    fn enforces_dedupe_per_tab_cap_backoff_schedule_and_dead_letter() {
        let mut mgr = DeliveryManager::default();
        let mk = |id: &str, dedupe: Option<&str>, due: u64| QueuedDelivery {
            delivery_id: id.into(),
            tab_label: "gemini-1".into(),
            request: sample_req(id),
            dedupe_key: dedupe.map(str::to_string),
            attempts: 0,
            max_retries: 2,
            next_attempt_at_ms: due,
            last_error: None,
            context_label: "test".into(),
        };

        // Dedupe replaces in-place without growing queue
        assert!(mgr.enqueue(mk("dlv_1", Some("cycle:c1"), 1000)));
        assert!(!mgr.enqueue(mk("dlv_1b", Some("cycle:c1"), 1000)));
        assert_eq!(mgr.queued_count_for_tab("gemini-1"), 1);

        // Cap at MAX_QUEUED_PER_TAB = 4 (drops oldest on 5th distinct item)
        for i in 2..=6 {
            assert!(mgr.enqueue(mk(&format!("dlv_{i}"), None, 1000)));
        }
        assert_eq!(mgr.queued_count_for_tab("gemini-1"), MAX_QUEUED_PER_TAB);

        // Respects busy tabs during sweep
        let mut busy = HashSet::new();
        busy.insert("gemini-1".to_string());
        assert!(mgr.take_all_due(1000, &busy).is_empty());

        let due = mgr.take_all_due(1000, &HashSet::new());
        assert_eq!(due.len(), 1);
        let item = due.into_iter().next().unwrap();

        // Retry 1 -> backoff 1500ms
        let dl1 = mgr.record_attempt_failure(item, "send_unverified", None, 1000);
        assert!(dl1.is_none());
        assert!(mgr.take_due_for_tab("gemini-1", 2499).is_none());
        let retry1 = mgr.take_due_for_tab("gemini-1", 2500).expect("due at +1500ms");
        assert_eq!(retry1.attempts, 1);

        // Retry 2 -> custom rate_limit backoff 15000ms
        let dl2 = mgr.record_attempt_failure(retry1, "rate_limit", Some(15_000), 2500);
        assert!(dl2.is_none());
        assert!(mgr.take_due_for_tab("gemini-1", 17_499).is_none());
        let retry2 = mgr.take_due_for_tab("gemini-1", 17_500).expect("due at +15000ms");
        assert_eq!(retry2.attempts, 2);

        // Retry 3 exceeds max_retries (2) -> DeadLetterItem emitted
        let dead = mgr
            .record_attempt_failure(retry2, "send_unverified", None, 17_500)
            .expect("dead letter after exhausting retries");
        assert_eq!(dead.attempts, 3);
        assert_eq!(dead.last_error, "send_unverified");

        // Non-transient error goes straight to dead letter on first failure
        let non_transient = mk("dlv_auth", None, 1000);
        let dead_now = mgr
            .record_attempt_failure(non_transient, "auth_expired", None, 1000)
            .expect("immediate dead letter for non-transient error");
        assert_eq!(dead_now.last_error, "auth_expired");
    }
}
