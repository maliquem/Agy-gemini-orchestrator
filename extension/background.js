import './logic.js';

const Logic = globalThis.AgyBridgeLogic;
const STORE_KEY = 'agy_bridge_store_v1';
const RUNTIME_KEY = 'agy_bridge_runtime_v1';
const MAX_LOGS = 80;
const MAX_RUNTIMES = 50;
const PENDING_NEXT_PHASE_TTL_MS = 5 * 60_000;
const POLL_ALARM_NAME = 'agy_bridge_poll';
const BACKUP_ALARM_NAME = 'agy_drive_backup_schedule';
const SW_POLL_INTERVAL_MS = 4000;
const SW_QUIESCENCE_MS = 2400;
const REOPEN_COOLDOWN_MS = 45_000;
const STEP_BEFORE_MENTION_MS = 120;
const STEP_AFTER_MENTION_CHIP_MS = 160;
const STEP_AFTER_MENTION_NOOP_MS = 100;
const STEP_AFTER_SUBMIT_MS = 700;
const MICRO_WAKE_SETTLE_MS = 320;
const MICRO_WAKE_AFTER_SUBMIT_MS = 450;

const TAB_STATE_PUSH_MIN_INTERVAL_MS = 3500;
const TAB_STATE_HEARTBEAT_REFRESH_MS = 15_000;
const CLIENT_INSTANCE_ID =
  typeof globalThis.crypto?.randomUUID === 'function'
    ? `ext_${globalThis.crypto.randomUUID().slice(0, 8)}`
    : `ext_${Math.random().toString(36).slice(2, 10)}`;

const DEFAULT_STORE = {
  bridgeUrl: Logic.DEFAULT_BRIDGE_URL,
  theme: 'dark',
  backgroundPolicy: { ...Logic.DEFAULT_BACKGROUND_POLICY },
  chats: {},
  customSelectors: {
    composer: '',
    sendButton: '',
    stopButton: '',
    assistantMessage: '',
    errorBanner: '',
    retryButton: '',
  },
  logs: [],
};

let storeChain = Promise.resolve();
let runtimeChain = Promise.resolve();
let microWakeChain = Promise.resolve();
let reopenChain = Promise.resolve();
const activePipelines = new Set();
const activeRecoveries = new Set();
const activePendingDispatches = new Set();
const inFlightTurnLocks = new Set();
const reopenCooldownMap = new Map();
const swTurnObservation = new Map();
const keepAlivePorts = new Set();
const injectedTabOnce = new Set();
const pinnedAutoDiscardableTabs = new Set();
const seededSessionChatTabs = new Map(); // chatId -> tabId seeded during current SW session
const inFlightHealth = new Map();
const resolvedBridgeBases = new Map();
let isPollingMonitoredTabs = false;
let lastSwPollAt = 0;
let lastTabStatePushAt = 0;
let lastTabStateFingerprint = '';

function maybeMarkTabNonDiscardable(tabOrId) {
  const tabId = typeof tabOrId === 'number' ? tabOrId : tabOrId?.id;
  const autoDiscardable = typeof tabOrId === 'object' ? tabOrId?.autoDiscardable : undefined;
  if (!tabId || autoDiscardable === false || pinnedAutoDiscardableTabs.has(tabId)) return;
  pinnedAutoDiscardableTabs.add(tabId);
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {
    pinnedAutoDiscardableTabs.delete(tabId);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withStoreLock(fn) {
  const next = storeChain.then(fn, fn);
  storeChain = next.catch(() => {});
  return next;
}

function withRuntimeLock(fn) {
  const next = runtimeChain.then(fn, fn);
  runtimeChain = next.catch(() => {});
  return next;
}

function withMicroWakeLock(fn) {
  const next = microWakeChain.then(fn, fn);
  microWakeChain = next.catch(() => {});
  return next;
}

function withReopenLock(fn) {
  const next = reopenChain.then(fn, fn);
  reopenChain = next.catch(() => {});
  return next;
}

function getTabUrl(tab) {
  return tab?.url || tab?.pendingUrl || '';
}

function getTabChatId(tab) {
  return Logic.extractGeminiChatId(getTabUrl(tab));
}

function resolveMessageChatId(msg, sender) {
  return Logic.extractGeminiChatId(sender?.tab?.url || msg?.url || '') || msg?.chatId || null;
}

async function readStore() {
  const res = await chrome.storage.local.get([STORE_KEY]);
  const raw = res?.[STORE_KEY];
  if (!raw || typeof raw !== 'object') return structuredClone(DEFAULT_STORE);
  return {
    bridgeUrl: Logic.sanitizeBridgeUrl(raw.bridgeUrl) || Logic.DEFAULT_BRIDGE_URL,
    theme: raw.theme === 'light' ? 'light' : 'dark',
    backgroundPolicy: {
      ...Logic.DEFAULT_BACKGROUND_POLICY,
      ...(raw.backgroundPolicy && typeof raw.backgroundPolicy === 'object' ? raw.backgroundPolicy : {}),
    },
    chats: raw.chats && typeof raw.chats === 'object' ? raw.chats : {},
    customSelectors: { ...DEFAULT_STORE.customSelectors, ...(raw.customSelectors || {}) },
    logs: Array.isArray(raw.logs) ? raw.logs.slice(-MAX_LOGS) : [],
  };
}

async function maybePersistChatLastUrl(chatId, rawUrl) {
  if (!chatId || !rawUrl) return;
  let normalizedUrl = '';
  try {
    const parsed = new URL(String(rawUrl).trim());
    if (
      parsed.protocol === 'https:' &&
      /^([a-z0-9-]+\.)*gemini\.google\.com$/i.test(parsed.hostname) &&
      Logic.extractGeminiChatId(parsed.href) === chatId
    ) {
      normalizedUrl = parsed.href;
    }
  } catch {
    return;
  }
  if (!normalizedUrl) return;
  await withStoreLock(async () => {
    const store = await readStore();
    if (!store.chats || !Object.hasOwn(store.chats, chatId)) return;
    if (store.chats[chatId]?.lastUrl === normalizedUrl) return;
    store.chats[chatId] = {
      ...store.chats[chatId],
      lastUrl: normalizedUrl,
    };
    await writeStore(store);
  });
}

async function writeStore(store) {
  const next = {
    ...store,
    logs: Array.isArray(store.logs) ? store.logs.slice(-MAX_LOGS) : [],
  };
  await chrome.storage.local.set({ [STORE_KEY]: next });
  return next;
}

async function readRuntimes() {
  const res = await chrome.storage.local.get([RUNTIME_KEY]);
  return res?.[RUNTIME_KEY] && typeof res[RUNTIME_KEY] === 'object' ? res[RUNTIME_KEY] : {};
}

async function writeRuntimes(runtimes) {
  await chrome.storage.local.set({ [RUNTIME_KEY]: runtimes });
  return runtimes;
}

async function appendLog(entry) {
  return withStoreLock(async () => {
    const store = await readStore();
    store.logs.push({
      ts: new Date().toISOString(),
      level: entry.level || 'info',
      code: entry.code || '',
      chatId: entry.chatId || '',
      message: String(entry.message || '').slice(0, 260),
      ...(entry.detail ? { detail: String(entry.detail).slice(0, 320) } : {}),
    });
    if (store.logs.length > MAX_LOGS) {
      store.logs = store.logs.slice(-MAX_LOGS);
    }
    await writeStore(store);
    return store;
  });
}

function getChatConfigFromStore(store, chatId) {
  if (!chatId || !store?.chats || !Object.hasOwn(store.chats, chatId)) return { ...Logic.DEFAULT_CHAT_CONFIG };
  return { ...Logic.DEFAULT_CHAT_CONFIG, ...store.chats[chatId] };
}

function parseCustomSelectors(rawCustom) {
  const out = {};
  for (const key of Object.keys(Logic.DEFAULT_SELECTORS)) {
    const custom = String(rawCustom?.[key] || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    out[key] = [...custom, ...Logic.DEFAULT_SELECTORS[key]];
  }
  return out;
}

async function fetchBridge(bridgeUrl, pathname, { method = 'GET', body = null, timeoutMs = 15000, useResolvedBase = true } = {}) {
  const configuredBase = String(bridgeUrl || Logic.DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
  const base = useResolvedBase ? (resolvedBridgeBases.get(configuredBase) || configuredBase) : configuredBase;
  const url = `${base}${pathname}`;
  const headers = {
    'X-Agy-Bridge-Client': 'agy-chrome-ext',
  };
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(url, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = null;
  }
  return { ok: resp.ok, status: resp.status, data };
}

function getAlternateLoopbackBase(baseUrl) {
  try {
    const u = new URL(baseUrl);
    if (u.hostname === '127.0.0.1') {
      u.hostname = 'localhost';
      return u.origin;
    }
    if (u.hostname.toLowerCase() === 'localhost') {
      u.hostname = '127.0.0.1';
      return u.origin;
    }
  } catch {
    // ignore invalid URL
  }
  return '';
}

function formatBridgeFetchError(err) {
  if (!err) return 'Falha de conexão';
  if (err.name === 'TimeoutError' || err.name === 'AbortError' || /timed out|timeout/i.test(String(err.message || ''))) {
    return `Timeout (${err.message || 'tempo esgotado'})`;
  }
  return String(err.message || err);
}

async function probeBridgeBase(targetBase, pathname, timeoutMs) {
  const res = await fetchBridge(targetBase, pathname, { timeoutMs, useResolvedBase: false });
  if (res.ok && res.data?.ok) {
    return { bridgeReachable: true, bridgeNeedsRestart: false, bridgeStatus: res.data, bridgeError: '' };
  }
  if (res.status === 404) {
    try {
      const hz = await fetch(`${targetBase}/healthz`, {
        signal: AbortSignal.timeout(3000),
      });
      if (hz.ok) {
        return { bridgeReachable: true, bridgeNeedsRestart: true, bridgeStatus: null, bridgeError: '' };
      }
    } catch {
      // ignore
    }
  }
  return {
    bridgeReachable: false,
    bridgeNeedsRestart: false,
    bridgeStatus: null,
    bridgeError: `HTTP ${res.status} ${res.data?.code || ''}`.trim(),
  };
}

async function runQueryBridgeHealth(base, { light = false } = {}) {
  const pathname = light ? '/bridge/status?light=1' : '/bridge/status';
  const timeoutMs = light ? 8000 : 15000;
  try {
    const res = await probeBridgeBase(base, pathname, timeoutMs);
    if (res.bridgeReachable) {
      resolvedBridgeBases.set(base, base);
    }
    return res;
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError' || /timed?\s*out/i.test(String(err?.message || ''));
    const altBase = getAlternateLoopbackBase(base);
    if (altBase) {
      try {
        const altTimeoutMs = isTimeout ? Math.min(timeoutMs, 5000) : timeoutMs;
        const altRes = await probeBridgeBase(altBase, pathname, altTimeoutMs);
        if (altRes.bridgeReachable) {
          resolvedBridgeBases.set(base, altBase);
        }
        return altRes;
      } catch (altErr) {
        return {
          bridgeReachable: false,
          bridgeNeedsRestart: false,
          bridgeStatus: null,
          bridgeError: formatBridgeFetchError(altErr || err),
        };
      }
    }
    return {
      bridgeReachable: false,
      bridgeNeedsRestart: false,
      bridgeStatus: null,
      bridgeError: formatBridgeFetchError(err),
    };
  }
}

async function queryBridgeHealth(bridgeUrl, { light = false } = {}) {
  const base = String(bridgeUrl || Logic.DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
  const key = `${base}|${light ? '1' : '0'}`;
  if (inFlightHealth.has(key)) {
    return inFlightHealth.get(key);
  }
  const promise = runQueryBridgeHealth(base, { light }).finally(() => {
    if (inFlightHealth.get(key) === promise) {
      inFlightHealth.delete(key);
    }
  });
  inFlightHealth.set(key, promise);
  return promise;
}

async function updateBadge({ bridgeReachable, bridgeNeedsRestart, activeChatConfig, lastErrorCode }) {
  try {
    if (!bridgeReachable) {
      await chrome.action.setBadgeText({ text: 'OFF' });
      await chrome.action.setBadgeBackgroundColor({ color: '#64748b' });
      return;
    }
    if (bridgeNeedsRestart || (lastErrorCode && lastErrorCode.startsWith('ERR_'))) {
      await chrome.action.setBadgeText({ text: 'ERR' });
      await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
      return;
    }
    if (activeChatConfig?.continuousMode) {
      await chrome.action.setBadgeText({ text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
      return;
    }
    await chrome.action.setBadgeText({ text: '' });
  } catch {
    // ignore badge errors
  }
}

async function syncBackupAlarm(minutes) {
  const mins = Math.max(0, Math.round(Number(minutes) || 0));
  const existing = await chrome.alarms.get(BACKUP_ALARM_NAME);
  if (mins <= 0) {
    if (existing) await chrome.alarms.clear(BACKUP_ALARM_NAME);
    return;
  }
  const periodInMinutes = Math.max(1, mins);
  if (!existing || existing.periodInMinutes !== periodInMinutes) {
    await chrome.alarms.create(BACKUP_ALARM_NAME, { periodInMinutes });
  }
}

async function pushExtensionTabState({
  bridgeUrl,
  bridgeReachable,
  store,
  runtimes,
  tabs,
  force = false,
} = {}) {
  if (!bridgeReachable || !bridgeUrl) return { ok: false, skipped: true, reason: 'bridge_offline' };
  const tabList = Array.isArray(tabs) ? tabs : [];
  const payloads = [];
  const seenChats = new Set();
  for (const tab of tabList) {
    const cid = getTabChatId(tab);
    if (!cid || cid === 'draft' || seenChats.has(cid)) continue;
    const isSaved = Boolean(store?.chats && Object.hasOwn(store.chats, cid));
    const rt = runtimes && Object.hasOwn(runtimes, cid) ? runtimes[cid] : null;
    if (!isSaved && !rt) continue;
    seenChats.add(cid);
    const cfg = getChatConfigFromStore(store, cid);
    payloads.push({
      label: cfg.label || '',
      chatId: cid,
      title: String(tab?.title || '').slice(0, 120),
      url: getTabUrl(tab),
      status: rt?.isStreaming
        ? 'streaming'
        : rt?.pendingPermission
          ? 'waiting_permission'
          : rt?.waitingUserDecision
            ? 'waiting_decision'
            : rt?.pendingQuestion
              ? 'waiting_question'
              : rt?.waitingAntigravity
                ? 'waiting_antigravity'
                : 'idle',
      hibernated: Boolean(tab?.discarded),
      boundRepo: cfg.boundRepo || '',
      pendingQuestion: rt?.pendingQuestion || null,
      pendingPermission: rt?.pendingPermission || null,
      mentionedCycleIds: Array.isArray(rt?.mentionedCycleIds) ? rt.mentionedCycleIds : [],
      updatedAt: rt?.updatedAt || new Date().toISOString(),
    });
  }

  const now = Date.now();
  const fingerprint = JSON.stringify(payloads);
  const changed = fingerprint !== lastTabStateFingerprint;
  const elapsed = now - lastTabStatePushAt;
  if (!force && !changed && elapsed < TAB_STATE_HEARTBEAT_REFRESH_MS) {
    return { ok: true, skipped: true, reason: 'unchanged' };
  }
  if (!force && changed && elapsed < TAB_STATE_PUSH_MIN_INTERVAL_MS && lastTabStatePushAt > 0) {
    return { ok: true, skipped: true, reason: 'throttled' };
  }

  try {
    const res = await fetchBridge(bridgeUrl, '/bridge/tab-state', {
      method: 'POST',
      timeoutMs: 5000,
      body: {
        source: 'extension',
        clientInstanceId: CLIENT_INSTANCE_ID,
        tabs: payloads,
      },
    });
    if (res.ok) {
      lastTabStatePushAt = Date.now();
      lastTabStateFingerprint = fingerprint;
    }
    return res;
  } catch (err) {
    return { ok: false, status: 0, message: err?.message || 'tab_state_push_failed' };
  }
}

async function acquireExtensionDispatchLease({
  bridgeUrl,
  bridgeStatus = null,
  chatId = '',
  chatConfig = null,
  cycle = null,
  mentionedCycleIds = [],
  reason = 'auto_dispatch',
} = {}) {
  if (typeof Logic?.shouldExtensionEnterMirrorMode === 'function') {
    const mirror = Logic.shouldExtensionEnterMirrorMode({
      coordination: bridgeStatus?.coordination || null,
      chatId,
      cycle,
      boundRepo: chatConfig?.boundRepo || '',
      mentionedCycleIds,
    });
    if (mirror.mirror) {
      return {
        allowed: false,
        mirrorMode: true,
        reason: mirror.reason || 'desktop_is_leader',
      };
    }
  }

  const leaseKey = cycle?.id
    ? `cycle:${cycle.id}`
    : chatId
      ? `chat:${chatId}`
      : `ext:${Date.now()}`;

  try {
    const res = await fetchBridge(bridgeUrl, '/bridge/dispatch-lease', {
      method: 'POST',
      timeoutMs: 5000,
      body: {
        key: leaseKey,
        source: 'extension',
        clientInstanceId: CLIENT_INSTANCE_ID,
        chatId: chatId || '',
        cycleId: cycle?.id || '',
        mentionedCycleIds: Array.isArray(mentionedCycleIds) ? mentionedCycleIds : [],
        reason: reason || 'auto_dispatch',
        ttlSec: 45,
      },
    });
    if (res.status === 404) {
      return { allowed: true, legacyFallback: true };
    }
    if (res.data && typeof res.data.granted === 'boolean') {
      if (res.data.granted) {
        return { allowed: true, leaseId: res.data.leaseId || '' };
      }
      return {
        allowed: false,
        mirrorMode: res.data.reason === 'desktop_is_leader',
        reason: res.data.reason || 'lease_held',
        heldBy: res.data.heldBy || '',
      };
    }
    if (!res.ok) {
      return { allowed: false, reason: `lease_http_${res.status}` };
    }
    return { allowed: true };
  } catch {
    return { allowed: true, networkFallback: true };
  }
}

async function syncTabsForChat(chatId, store, bridgeStatus, runtime) {
  if (!chatId) return;
  try {
    const tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
    const chatConfig = getChatConfigFromStore(store, chatId);
    const customSelectors = parseCustomSelectors(store.customSelectors);
    for (const tab of tabs) {
      if (!tab.id) continue;
      if (getTabChatId(tab) !== chatId) continue;
      chrome.tabs
        .sendMessage(tab.id, {
          type: 'STATE_SYNC',
          chatId,
          chatConfig,
          theme: store.theme,
          customSelectors,
          tabRuntime: runtime || null,
          bridgeSummary: bridgeStatus
            ? {
                ok: true,
                activeCycles: bridgeStatus.activeCycles || [],
                recentTerminalCycles: bridgeStatus.recentTerminalCycles || [],
                repos: bridgeStatus.repos || [],
                server: bridgeStatus.server || null,
                coordination: bridgeStatus.coordination || null,
              }
            : { ok: false },
        })
        .catch(() => {});
    }
  } catch {
    // ignore tab messaging failures
  }
}

async function triggerContinuousCatchUp(chatId) {
  if (!chatId) return;
  try {
    const tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
    for (const tab of tabs) {
      if (!tab.id) continue;
      if (getTabChatId(tab) !== chatId) continue;
      chrome.tabs.sendMessage(tab.id, { type: 'RECHECK_LATEST_TURN' }).catch(() => {});
    }
  } catch {
    // ignore tab messaging failures
  }
}

function mapPipelineErrorCode(stepName, status, data) {
  const code = String(data?.code || '');
  if (code === 'TEST_GATE_FAILED') return 'ERR_TEST_GATE';
  if (code === 'MERGE_CONFLICT' || code === 'TARGET_WORKTREE_DIRTY' || code === 'REPO_DIRTY_FOR_MERGE' || code === 'GIT_CHECKOUT_FAILED') {
    return 'ERR_GIT_MERGE';
  }
  if (code === 'GIT_PUSH_FAILED') return 'ERR_GIT_PUSH';
  if (code === 'GIT_COMMIT_FAILED' || code === 'GIT_ADD_FAILED' || code === 'GIT_STATUS_FAILED') return 'ERR_GIT_COMMIT';
  if (stepName === 'drive') return 'ERR_DRIVE_BACKUP';
  if (status >= 400) return 'ERR_GIT_COMMIT';
  return '';
}

function notifyUser(title, message) {
  try {
    const res = chrome.notifications?.create({
      type: 'basic',
      iconUrl: 'icons/icon-128.png',
      title: String(title || 'AGY Carbon Bridge'),
      message: String(message || ''),
    });
    if (res && typeof res.catch === 'function') {
      res.catch(() => {});
    }
  } catch {
    // ignore notification errors
  }
}

async function maybeNotifyExtensionAlert(chatId, rt, store, health, tabTitle = '') {
  if (!chatId || !rt) return;
  const chatConfig = getChatConfigFromStore(store, chatId);
  const alertCycle =
    health?.bridgeStatus && typeof Logic?.findRelevantCycle === 'function'
      ? Logic.findRelevantCycle(health.bridgeStatus, chatConfig, {
          tabRuntime: rt,
          includeRecentTerminal: false,
        })
      : null;
  const mirror =
    typeof Logic?.shouldExtensionEnterMirrorMode === 'function'
      ? Logic.shouldExtensionEnterMirrorMode({
          coordination: health?.bridgeStatus?.coordination || null,
          chatId,
          cycle: alertCycle,
          boundRepo: chatConfig?.boundRepo || '',
          mentionedCycleIds: rt?.mentionedCycleIds || [],
        })
      : { mirror: false };
  const label = chatConfig?.label || tabTitle || 'Gemini';

  if (rt.pendingPermission?.promptText) {
    const pKey = `${rt.pendingPermission.permissionHash || ''}|${rt.pendingPermission.promptText}`;
    if (rt.lastNotifiedPermissionKey !== pKey) {
      await updateTabRuntime(chatId, (prev) => ({ ...prev, lastNotifiedPermissionKey: pKey }));
      if (!mirror.mirror) {
        notifyUser(`Permissão necessária · ${label}`, rt.pendingPermission.promptText);
      }
    }
    return;
  }
  if (rt.lastNotifiedPermissionKey) {
    await updateTabRuntime(chatId, (prev) => ({ ...prev, lastNotifiedPermissionKey: '' }));
  }

  if (rt.pendingQuestion?.questionText) {
    const qKey = `${rt.pendingQuestion.turnHash || ''}|${rt.pendingQuestion.questionText}`;
    if (rt.lastNotifiedQuestionKey !== qKey) {
      await updateTabRuntime(chatId, (prev) => ({ ...prev, lastNotifiedQuestionKey: qKey }));
      if (!mirror.mirror) {
        notifyUser(`Pergunta do Gemini · ${label}`, rt.pendingQuestion.questionText);
      }
    }
    return;
  }
  if (rt.lastNotifiedQuestionKey) {
    await updateTabRuntime(chatId, (prev) => ({ ...prev, lastNotifiedQuestionKey: '' }));
  }
}

let ensureWatchdogInFlight = null;

async function ensureWatchdogAndOpenTabs({ injectContent = false, forceReinject = false } = {}) {
  if (ensureWatchdogInFlight && !forceReinject) {
    return ensureWatchdogInFlight;
  }
  const run = (async () => {
    try {
      const existing = await chrome.alarms.get(POLL_ALARM_NAME);
      if (!existing) {
        await chrome.alarms.create(POLL_ALARM_NAME, { periodInMinutes: 0.5 });
      }
    } catch {
      // ignore alarm errors
    }
    try {
      const tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
      const store = injectContent ? await readStore() : null;
      for (const tab of tabs) {
        if (!tab?.id) continue;
        maybeMarkTabNonDiscardable(tab);
        if (injectContent && chrome.scripting?.executeScript) {
          try {
            if (!forceReinject && typeof chrome.tabs?.sendMessage === 'function') {
              const alive = await Promise.resolve(chrome.tabs.sendMessage(tab.id, { type: 'PING' })).catch(() => null);
              if (alive?.ok) {
                continue;
              }
            }
            await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['logic.js', 'content.js'] });
            const cid = getTabChatId(tab);
            if (cid && store && getChatConfigFromStore(store, cid).continuousMode) {
              const recheckTimer = setTimeout(() => {
                try {
                  if (typeof chrome !== 'undefined' && typeof chrome?.tabs?.sendMessage === 'function') {
                    Promise.resolve(chrome.tabs.sendMessage(tab.id, { type: 'RECHECK_LATEST_TURN' })).catch(() => {});
                  }
                } catch {
                  // ignore teardown/shutdown errors
                }
              }, 300);
              recheckTimer?.unref?.();
            }
          } catch {
            // ignore per-tab injection errors
          }
        }
      }
    } catch {
      // ignore tab query/injection errors
    }
  })();
  ensureWatchdogInFlight = run;
  try {
    return await run;
  } finally {
    if (ensureWatchdogInFlight === run) {
      ensureWatchdogInFlight = null;
    }
  }
}

async function executeGitAndDriveForChat({
  store,
  chatId,
  chatConfig,
  phaseLabel = 'Fase concluída',
  forceGit = null,
  forceDrive = null,
  isAutoHandoff = false,
}) {
  let plan = Logic.resolvePipelineTarget({
    chatConfig,
    forceGit,
    forceDrive,
    allowUnboundInference: !isAutoHandoff,
  });
  if (plan.skip) {
    return { ok: true, gitResult: null, backupResult: null };
  }
  if (!plan.repo && !isAutoHandoff) {
    const health = await queryBridgeHealth(store.bridgeUrl);
    plan = Logic.resolvePipelineTarget({
      chatConfig,
      forceGit,
      forceDrive,
      bridgeStatus: health.bridgeStatus,
      allowUnboundInference: true,
    });
  }
  if (!plan.repo) {
    if (isAutoHandoff) {
      await appendLog({
        level: 'warn',
        code: 'WARN_PIPELINE_SKIPPED_NO_REPO',
        chatId,
        message: 'Git/Drive ignorado no avanço automático (chat sem repositório vinculado).',
      });
      return { ok: true, skippedNoRepo: true, gitResult: null, backupResult: null };
    }
    return {
      ok: false,
      errorCode: plan.wantCommit || plan.wantMerge || plan.wantPush ? 'ERR_GIT_COMMIT' : 'ERR_DRIVE_BACKUP',
      message: 'Selecione o repositório vinculado a este chat no popup da extensão.',
    };
  }

  let gitResult = null;
  let backupResult = null;
  const { wantCommit, wantMerge, wantPush, wantDrive, repo } = plan;

  if (wantCommit || wantMerge || wantPush) {
    try {
      const gitBody = {
        repo,
        phaseLabel,
        commitMessage: forceGit?.commitMessage || '',
        requireCleanTests: forceGit?.requireCleanTests !== undefined ? forceGit.requireCleanTests : chatConfig.requireCleanTests,
        doCommit: Boolean(wantCommit),
        doMerge: Boolean(wantMerge),
        mergeTargetBranch: forceGit?.mergeTargetBranch || chatConfig.mergeTargetBranch || 'auto',
        doPush: Boolean(wantPush),
        pushRemote: forceGit?.pushRemote || chatConfig.pushRemote || 'origin',
      };
      let res = await fetchBridge(store.bridgeUrl, '/bridge/git-pipeline', {
        method: 'POST',
        timeoutMs: 60000,
        body: gitBody,
      });
      if (isAutoHandoff && res.status === 409 && res.data?.code === 'REPO_CYCLE_EXECUTING') {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        res = await fetchBridge(store.bridgeUrl, '/bridge/git-pipeline', {
          method: 'POST',
          timeoutMs: 60000,
          body: gitBody,
        });
      }
      if (!res.ok || !res.data?.ok) {
        const errorCode = mapPipelineErrorCode('git', res.status, res.data);
        await appendLog({
          level: 'error',
          code: errorCode,
          chatId,
          message: res.data?.message || `Git pipeline falhou (HTTP ${res.status})`,
          detail: res.data?.stderr || '',
        });
        return { ok: false, errorCode, message: res.data?.message || 'Git pipeline falhou', data: res.data };
      }
      gitResult = res.data;
      await appendLog({
        level: 'info',
        code: 'GIT_PIPELINE_OK',
        chatId,
        message: `Git OK (${gitResult.repoName}@${gitResult.branch})`,
        detail: JSON.stringify(gitResult.steps),
      });
    } catch (err) {
      await appendLog({ level: 'error', code: 'ERR_BRIDGE_OFFLINE', chatId, message: err?.message || 'Bridge unreachable' });
      return { ok: false, errorCode: 'ERR_BRIDGE_OFFLINE', message: err?.message || 'Bridge offline' };
    }
  }

  if (wantDrive) {
    try {
      const res = await fetchBridge(store.bridgeUrl, '/bridge/drive-backup', {
        method: 'POST',
        timeoutMs: 120000,
        body: {
          repo,
          phaseLabel,
          incrementalOnly: true,
        },
      });
      if (!res.ok || !res.data?.ok) {
        if (isAutoHandoff && res.data?.code === 'NO_DRIVE_DESTINATION') {
          await appendLog({
            level: 'warn',
            code: 'WARN_DRIVE_SKIPPED_NO_DEST',
            chatId,
            message: 'Drive Backup ignorado no avanço automático (destino do Google Drive não configurado).',
          });
          return { ok: true, skippedDriveNoDest: true, gitResult, backupResult: null };
        }
        const errorCode = 'ERR_DRIVE_BACKUP';
        await appendLog({
          level: 'error',
          code: errorCode,
          chatId,
          message: res.data?.message || `Drive Backup falhou (HTTP ${res.status})`,
        });
        return { ok: false, errorCode, gitResult, message: res.data?.message || 'Drive Backup falhou', data: res.data };
      }
      backupResult = res.data;
      await appendLog({
        level: 'info',
        code: 'DRIVE_BACKUP_OK',
        chatId,
        message: `Drive Backup OK (${backupResult.copiedCount} novos, ${backupResult.skippedUnchangedCount} mantidos)`,
        detail: backupResult.destinationDir || 'incremental_noop',
      });
    } catch (err) {
      await appendLog({ level: 'error', code: 'ERR_DRIVE_BACKUP', chatId, message: err?.message || 'Drive Backup error' });
      return { ok: false, errorCode: 'ERR_DRIVE_BACKUP', gitResult, message: err?.message || 'Drive Backup error' };
    }
  }

  return { ok: true, gitResult, backupResult };
}

async function runUnfocusedMicroWake(tabId, prompt, store) {
  return withMicroWakeLock(async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) return { ok: false, sent: false, reason: 'send_unverified' };
    const win = tab.windowId != null ? await chrome.windows.get(tab.windowId).catch(() => null) : null;
    const wasMinimized = win?.state === 'minimized';
    const wasInactive = !tab.active;
    if (!wasMinimized && !wasInactive) {
      return { ok: false, sent: false, reason: 'send_unverified' };
    }

    const [prevActive] =
      wasInactive && tab.windowId != null
        ? await chrome.tabs.query({ windowId: tab.windowId, active: true }).catch(() => [])
        : [];

    try {
      if (wasMinimized && win?.id != null && typeof chrome.windows?.update === 'function') {
        await chrome.windows.update(win.id, { state: 'normal', focused: false });
      }
      if (wasInactive && typeof chrome.tabs?.update === 'function') {
        await chrome.tabs.update(tabId, { active: true });
      }

      await sleep(MICRO_WAKE_SETTLE_MS);
      let wakeVer = await chrome.tabs.sendMessage(tabId, { type: 'STEP_VERIFY_PROMPT' });
      if (!wakeVer?.verified) {
        const wakeIns = await chrome.tabs.sendMessage(tabId, {
          type: 'STEP_INSERT_PROMPT',
          prompt,
          force: true,
        });
        if (!wakeIns?.ok) {
          return {
            ok: false,
            sent: false,
            stage: 'micro_wake',
            reason: wakeIns?.reason || 'insert_failed',
          };
        }
        await sleep(STEP_BEFORE_MENTION_MS);
        const resolved = await chrome.tabs.sendMessage(tabId, { type: 'STEP_RESOLVE_MENTION' }).catch(() => null);
        await sleep(resolved?.resolvedChip ? STEP_AFTER_MENTION_CHIP_MS : STEP_AFTER_MENTION_NOOP_MS);
        await chrome.tabs.sendMessage(tabId, { type: 'STEP_SUBMIT_PROMPT' });
        await sleep(MICRO_WAKE_AFTER_SUBMIT_MS);
        wakeVer = await chrome.tabs.sendMessage(tabId, { type: 'STEP_VERIFY_PROMPT' });
      }

      const verified = Boolean(wakeVer?.verified);
      if (verified) {
        await appendLog({
          level: 'info',
          code: 'MICRO_WAKE_SENT',
          chatId: getTabChatId(tab) || '',
          message: 'Envio concluído em 2º plano via Micro-Wake sem roubar foco',
        });
      }
      return {
        ok: verified,
        sent: verified,
        verified,
        stage: 'micro_wake',
        ...(verified ? {} : { reason: 'send_unverified' }),
      };
    } finally {
      const inWorkerWin = Boolean(
        store.backgroundPolicy?.useWorkerWindow &&
          store.backgroundPolicy?.workerWindowId != null &&
          win?.id === store.backgroundPolicy.workerWindowId,
      );
      if (
        wasInactive &&
        prevActive?.id &&
        prevActive.id !== tabId &&
        !inWorkerWin &&
        typeof chrome.tabs?.update === 'function'
      ) {
        await chrome.tabs.update(prevActive.id, { active: true }).catch(() => {});
      }
      if (
        wasMinimized &&
        !inWorkerWin &&
        win?.id != null &&
        typeof chrome.windows?.update === 'function'
      ) {
        const curWin =
          typeof chrome.windows?.get === 'function'
            ? await chrome.windows.get(win.id).catch(() => null)
            : null;
        if (!curWin?.focused) {
          await chrome.windows.update(win.id, { state: 'minimized' }).catch(() => {});
        }
      }
    }
  });
}

async function injectPromptIntoTab(tabId, prompt, reason, { force = false, allowMicroWake = true } = {}) {
  const rawTrimmed = String(prompt || '').trim();
  const finalPrompt = rawTrimmed ? Logic.ensureOrchestratorMention(rawTrimmed) : '';
  try {
    const ins = await chrome.tabs.sendMessage(tabId, {
      type: 'STEP_INSERT_PROMPT',
      prompt: finalPrompt,
      force,
    });
    if (
      !ins ||
      (ins.ok === false && /unknown message type/i.test(String(ins.message || ''))) ||
      (ins.ok === true && typeof ins.inserted !== 'boolean')
    ) {
      const legacyRes = await chrome.tabs.sendMessage(tabId, {
        type: 'INJECT_AND_SEND',
        prompt: finalPrompt,
        reason,
        force,
      });
      return legacyRes || { ok: false, sent: false, reason: 'no_response' };
    }

    if (!ins.ok) {
      return { ok: false, sent: false, reason: ins.reason || 'insert_failed' };
    }

    await sleep(STEP_BEFORE_MENTION_MS);
    const resolved = await chrome.tabs.sendMessage(tabId, { type: 'STEP_RESOLVE_MENTION' }).catch(() => null);
    await sleep(resolved?.resolvedChip ? STEP_AFTER_MENTION_CHIP_MS : STEP_AFTER_MENTION_NOOP_MS);
    const sub = await chrome.tabs.sendMessage(tabId, { type: 'STEP_SUBMIT_PROMPT' });
    if (sub?.immediateVerified) {
      return { ok: true, sent: true, verified: true, stage: 'silent_immediate' };
    }

    await sleep(STEP_AFTER_SUBMIT_MS);
    const ver = await chrome.tabs.sendMessage(tabId, { type: 'STEP_VERIFY_PROMPT' });
    if (ver?.verified) {
      return { ok: true, sent: true, verified: true, stage: 'silent' };
    }

    const store = await readStore();
    if (
      allowMicroWake === false ||
      store.backgroundPolicy?.microWakeHiddenTabs === false ||
      typeof chrome.tabs?.get !== 'function' ||
      typeof chrome.windows?.get !== 'function'
    ) {
      return { ok: false, sent: false, reason: ver?.reason || 'send_unverified' };
    }

    return await runUnfocusedMicroWake(tabId, finalPrompt, store);
  } catch (err) {
    return { ok: false, sent: false, reason: err?.message || 'tab_unreachable' };
  }
}

function createDefaultRuntime(chatId) {
  return {
    chatId,
    isStreaming: false,
    userTypingActive: false,
    latestTurnRole: 'none',
    lastUserTurnAt: 0,
    mentionedCycleIds: [],
    mentionedConversationIds: [],
    continueChipLabel: '',
    waitingAntigravity: false,
    waitingAntigravityCycleId: '',
    awaitingUserDecisionCard: false,
    decisionCardReason: '',
    waitingUserDecision: false,
    pendingQuestion: null,
    pendingPermission: null,
    lastNotifiedQuestionKey: '',
    lastNotifiedPermissionKey: '',
    lastTurnHash: '',
    lastDecisionLoggedTurnHash: '',
    lastAutoDispatchedTurnHash: '',
    lastTurnClassification: null,
    lastTurnHasNoHandoffTag: false,
    lastIdleProbedTurnHash: '',
    lastPromptSentAt: 0,
    lastPromptBaseTurnHash: '',
    disconnectSignal: null,
    consecutiveAutoRecoveries: 0,
    lastAutoRecoveryAt: 0,
    lastRecoveredCycleStamp: '',
    lastStreamEndAt: 0,
    lastTurnSettledAt: 0,
    trackedCycleId: null,
    selectorAudit: null,
    lastPipelineErrorCode: '',
    lastPipelineSummary: '',
    pendingNextPhasePrompt: null,
    baselineSeeded: false,
    baselineSeededAt: 0,
    baselineCycleStamps: [],
  };
}

function pruneRuntimes(runtimes, keepChatId) {
  const keys = Object.keys(runtimes);
  if (keys.length <= MAX_RUNTIMES) return;
  keys.sort((a, b) => {
    const ra = runtimes[a] || {};
    const rb = runtimes[b] || {};
    const ta = Math.max(ra.lastTurnSettledAt || 0, ra.lastStreamEndAt || 0, ra.lastAutoRecoveryAt || 0);
    const tb = Math.max(rb.lastTurnSettledAt || 0, rb.lastStreamEndAt || 0, rb.lastAutoRecoveryAt || 0);
    return ta - tb;
  });
  for (const oldKey of keys.slice(0, keys.length - MAX_RUNTIMES)) {
    if (oldKey !== keepChatId) delete runtimes[oldKey];
  }
}

async function updateTabRuntime(chatId, updater) {
  if (!chatId) return null;
  return withRuntimeLock(async () => {
    const runtimes = await readRuntimes();
    const existing = Object.hasOwn(runtimes, chatId) ? runtimes[chatId] : null;
    const prev = existing || createDefaultRuntime(chatId);
    const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
    runtimes[chatId] = next;
    pruneRuntimes(runtimes, chatId);
    await writeRuntimes(runtimes);
    return next;
  });
}

async function evaluateAndMaybeRecover({ chatId, tabId, store, health, runtime }) {
  if (!chatId || !tabId || !health.bridgeReachable || !health.bridgeStatus) return runtime || null;
  if (activeRecoveries.has(chatId)) return runtime || null;
  activeRecoveries.add(chatId);
  try {
    const runtimes = await readRuntimes();
    const latestRuntime = Object.hasOwn(runtimes, chatId) ? runtimes[chatId] : runtime;
    const chatConfig = getChatConfigFromStore(store, chatId);
    const decision = Logic.evaluateStallAndRecovery({
      bridgeStatus: health.bridgeStatus,
      chatConfig,
      tabRuntime: latestRuntime,
      nowMs: Date.now(),
    });

    if (decision.reason === 'waiting_antigravity') {
      const waitCycleId = decision.cycle?.id || '';
      if (
        !latestRuntime?.waitingAntigravity ||
        latestRuntime?.waitingAntigravityCycleId !== waitCycleId ||
        latestRuntime?.waitingUserDecision ||
        (latestRuntime?.consecutiveAutoRecoveries || 0) > 0 ||
        (waitCycleId && latestRuntime?.trackedCycleId !== waitCycleId)
      ) {
        const nextRt = await updateTabRuntime(chatId, (prev) => ({
          ...prev,
          waitingAntigravity: true,
          waitingAntigravityCycleId: waitCycleId,
          waitingUserDecision: false,
          trackedCycleId: waitCycleId || prev.trackedCycleId,
          consecutiveAutoRecoveries: 0,
        }));
        await syncTabsForChat(chatId, store, health.bridgeStatus, nextRt);
        return nextRt;
      }
      return latestRuntime;
    }

    if (decision.reason === 'waiting_user_decision') {
      if (
        !latestRuntime?.waitingUserDecision ||
        latestRuntime?.waitingAntigravity ||
        latestRuntime?.waitingAntigravityCycleId ||
        latestRuntime?.pendingNextPhasePrompt ||
        (latestRuntime?.consecutiveAutoRecoveries || 0) > 0
      ) {
        const nextRt = await updateTabRuntime(chatId, (prev) => ({
          ...prev,
          waitingUserDecision: true,
          waitingAntigravity: false,
          waitingAntigravityCycleId: '',
          pendingNextPhasePrompt: null,
          consecutiveAutoRecoveries: 0,
        }));
        await syncTabsForChat(chatId, store, health.bridgeStatus, nextRt);
        return nextRt;
      }
      return latestRuntime;
    }

    const needClearAg = Boolean(
      !decision.waitingAntigravity &&
        decision.reason !== 'still_streaming' &&
        decision.reason !== 'user_typing' &&
        (latestRuntime?.waitingAntigravity || latestRuntime?.waitingAntigravityCycleId),
    );
    const needClearUserDecision = Boolean(
      !decision.waitingUserDecision &&
        decision.reason !== 'still_streaming' &&
        decision.reason !== 'user_typing' &&
        latestRuntime?.waitingUserDecision,
    );
    if (needClearAg || needClearUserDecision) {
      const clearedRt = await updateTabRuntime(chatId, (prev) => ({
        ...prev,
        ...(needClearAg ? { waitingAntigravity: false, waitingAntigravityCycleId: '' } : {}),
        ...(needClearUserDecision ? { waitingUserDecision: false } : {}),
      }));
      await syncTabsForChat(chatId, store, health.bridgeStatus, clearedRt);
      if (!decision.shouldRecover) return clearedRt;
    }

    if (!decision.shouldRecover) return latestRuntime;

    const lease = await acquireExtensionDispatchLease({
      bridgeUrl: store.bridgeUrl,
      bridgeStatus: health.bridgeStatus,
      chatId,
      chatConfig,
      cycle: decision.cycle,
      mentionedCycleIds: latestRuntime?.mentionedCycleIds || [],
      reason: decision.reason,
    });
    if (!lease.allowed) {
      await appendLog({
        level: 'info',
        code: 'AUTO_WAKE_LEASE_BLOCKED',
        chatId,
        message: `Auto-wake ignorado (${lease.reason || 'lease_held'})`,
        detail: `${decision.reason || ''} ${decision.cycle?.id || ''}`.trim(),
      });
      return latestRuntime;
    }

    const prompt = Logic.buildRecoveryPrompt({
      reason: decision.reason,
      cycle: decision.cycle,
      continueChipLabel: decision.continueChipLabel || latestRuntime?.continueChipLabel || '',
    });
    const sent = await injectPromptIntoTab(tabId, prompt, decision.reason);
    if (sent?.ok && sent?.sent) {
      const sentAt = Date.now();
      const nextRt = await updateTabRuntime(chatId, (prev) => ({
        ...prev,
        waitingAntigravity: false,
        waitingAntigravityCycleId: '',
        consecutiveAutoRecoveries: (prev.consecutiveAutoRecoveries || 0) + 1,
        lastAutoRecoveryAt: sentAt,
        lastPromptSentAt: sentAt,
        lastPromptBaseTurnHash: prev.lastTurnHash || '',
        lastRecoveredCycleStamp: decision.cycleStamp
          ? decision.cycleStamp
          : decision.cycle
            ? `${decision.cycle.id}@${decision.cycle.updatedAt || ''}`
            : (prev.lastRecoveredCycleStamp || ''),
        lastIdleProbedTurnHash: decision.probeTurnHash || prev.lastIdleProbedTurnHash || '',
        disconnectSignal: null,
      }));
      await appendLog({
        level: 'warn',
        code: 'AUTO_RECONNECT_SENT',
        chatId,
        message: `Reconexão automática enviada (${decision.reason})`,
        detail: decision.cycle?.id || '',
      });
      await syncTabsForChat(chatId, store, health.bridgeStatus, nextRt);
      return nextRt;
    }
    await appendLog({
      level: 'warn',
      code: 'AUTO_WAKE_INJECT_FAILED',
      chatId,
      message: `Falha ao injetar auto-wake (${sent?.reason || 'unknown'})`,
      detail: `${decision.reason || ''} ${decision.cycle?.id || ''}`.trim(),
    });
    return latestRuntime;
  } finally {
    activeRecoveries.delete(chatId);
  }
}

function normRepoPath(p) {
  return String(p || '').trim().toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
}

function shouldAutoHealPipelineError({ rt, chatConfig, health }) {
  const errCode = rt?.lastPipelineErrorCode;
  if (!errCode || !health?.bridgeReachable || health?.bridgeNeedsRestart) {
    return false;
  }
  if (errCode === 'ERR_BRIDGE_OFFLINE') {
    return true;
  }
  if (errCode === 'ERR_TEST_GATE' && health.bridgeStatus && !health.bridgeStatus.light) {
    const bound = normRepoPath(chatConfig?.boundRepo);
    if (!bound) return false;
    if (!Array.isArray(health.bridgeStatus.recentCycles)) return false;
    const recent = health.bridgeStatus.recentCycles;
    const active = Array.isArray(health.bridgeStatus.activeCycles) ? health.bridgeStatus.activeCycles : [];
    const matchesBound = (c) => {
      if (!c) return false;
      const cPath = normRepoPath(c.repoPath || c.repo);
      const cName = String(c.repoName || '').trim().toLowerCase();
      if (cPath && bound.includes('\\')) {
        return cPath === bound;
      }
      if (cPath && cPath === bound) return true;
      return Boolean(cName && (cName === bound || bound.endsWith(`\\${cName}`)));
    };
    if (active.some((c) => matchesBound(c) && ['executing', 'queued'].includes(String(c.status || '').toLowerCase()))) {
      return false;
    }
    const latestMatching = recent.find(matchesBound);
    if (!latestMatching) {
      // /bridge/status caps recentCycles at 12; avoid healing when a repo's failure may be pushed past the window
      return recent.length < 12;
    }
    const latestStatus = String(latestMatching.status || '').toLowerCase();
    if (latestStatus === 'failed' || latestStatus === 'executing' || latestStatus === 'queued') return false;
    if (latestStatus !== 'approved' && latestMatching.verificationPassed === false) return false;
    return true;
  }
  return false;
}

async function maybeHealRuntimeError(chatId, rt, store, health) {
  if (!chatId || !rt?.lastPipelineErrorCode) return rt;
  const chatConfig = getChatConfigFromStore(store, chatId);
  if (!shouldAutoHealPipelineError({ rt, chatConfig, health })) {
    return rt;
  }
  return updateTabRuntime(chatId, (prev) => {
    if (!shouldAutoHealPipelineError({ rt: prev, chatConfig, health })) {
      return prev;
    }
    return {
      ...prev,
      lastPipelineErrorCode: '',
      lastPipelineSummary: '',
    };
  });
}

async function buildPopupSnapshot(requestedTabId = null) {
  const store = await readStore();
  const runtimes = await readRuntimes();
  const health = await queryBridgeHealth(store.bridgeUrl);

  if (health.bridgeStatus?.bridgeConfig) {
    syncBackupAlarm(health.bridgeStatus.bridgeConfig.backupScheduleMinutes).catch(() => {});
  }

  let activeTab = null;
  try {
    if (requestedTabId) {
      activeTab = await chrome.tabs.get(requestedTabId);
    } else {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTab = tab || null;
    }
  } catch {
    activeTab = null;
  }

  const geminiTabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] }).catch(() => []);
  const openChatIds = [
    ...new Set(
      geminiTabs
        .map((t) => getTabChatId(t))
        .filter((id) => id && id !== 'draft'),
    ),
  ];

  const activeChatId = activeTab ? getTabChatId(activeTab) : null;
  const activeChatConfig = getChatConfigFromStore(store, activeChatId);
  let activeTabRuntime = activeChatId && Object.hasOwn(runtimes, activeChatId) ? runtimes[activeChatId] : null;
  if (activeChatId && activeTabRuntime?.lastPipelineErrorCode) {
    const prevErrCode = activeTabRuntime.lastPipelineErrorCode;
    const healedRt = await maybeHealRuntimeError(activeChatId, activeTabRuntime, store, health);
    if (healedRt) {
      activeTabRuntime = healedRt;
      runtimes[activeChatId] = healedRt;
      if (prevErrCode && !healedRt.lastPipelineErrorCode) {
        await syncTabsForChat(activeChatId, store, health.bridgeStatus, healedRt);
      }
    }
  }

  await updateBadge({
    bridgeReachable: health.bridgeReachable,
    bridgeNeedsRestart: health.bridgeNeedsRestart,
    activeChatConfig,
    lastErrorCode: activeTabRuntime?.lastPipelineErrorCode || '',
  });

  const diagnosticReport = Logic.formatDiagnosticReport({
    extensionVersion: chrome.runtime.getManifest().version,
    bridgeUrl: store.bridgeUrl,
    bridgeReachable: health.bridgeReachable,
    bridgeNeedsRestart: health.bridgeNeedsRestart,
    bridgeError: health.bridgeError || '',
    bridgeStatus: health.bridgeStatus,
    chatId: activeChatId,
    chatConfig: activeChatConfig,
    tabRuntime: activeTabRuntime,
    selectorAudit: activeTabRuntime?.selectorAudit || null,
    recentLogs: store.logs,
  });

  return {
    ok: true,
    store,
    runtimes,
    bridgeReachable: health.bridgeReachable,
    bridgeNeedsRestart: health.bridgeNeedsRestart,
    bridgeError: health.bridgeError || '',
    bridgeStatus: health.bridgeStatus,
    activeTabId: activeTab?.id || null,
    activeTabUrl: activeTab?.url || '',
    activeChatId,
    openChatIds,
    activeChatConfig,
    activeTabRuntime,
    diagnosticReport,
  };
}

async function resolveLiveWorkerWindowId(store) {
  const policy = store?.backgroundPolicy;
  if (!policy?.useWorkerWindow || policy.workerWindowId == null || typeof chrome.windows?.get !== 'function') {
    return null;
  }
  try {
    const win = await chrome.windows.get(policy.workerWindowId);
    return win?.id != null ? win.id : null;
  } catch {
    return null;
  }
}

async function ensureMonitoredChatsOpen(store, health, openTabs, { bypassCooldown = false } = {}) {
  return withReopenLock(async () => {
    const latestStore = await readStore();
    if (!bypassCooldown && latestStore.backgroundPolicy?.autoReopenClosedChats === false) {
      return 0;
    }
    const canCreateTab = typeof chrome.tabs?.create === 'function';
    const canCreateWin = typeof chrome.windows?.create === 'function';
    if (!canCreateTab && !canCreateWin) return 0;

    const latestTabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] }).catch(() => openTabs || []);
    const openChatIds = new Set(
      (latestTabs || [])
        .map((t) => getTabChatId(t))
        .filter((id) => id && id !== 'draft'),
    );
    let workerWindowId = await resolveLiveWorkerWindowId(latestStore);
    let createdWorkerWinId = null;
    let reopenedCount = 0;

    for (const [cid, cfg] of Object.entries(latestStore.chats || {})) {
      if (openChatIds.has(cid)) continue;
      if (!Logic.shouldKeepChatOpen({ chatId: cid, chatConfig: cfg, bridgeStatus: health?.bridgeStatus || null })) {
        continue;
      }
      const lastReopenAt = reopenCooldownMap.get(cid) || 0;
      if (!bypassCooldown && Date.now() - lastReopenAt < REOPEN_COOLDOWN_MS) {
        continue;
      }
      const url = Logic.buildGeminiChatUrl(cid, cfg?.lastUrl || '');
      if (!url) continue;

      reopenCooldownMap.set(cid, Date.now());
      if (latestStore.backgroundPolicy?.useWorkerWindow && workerWindowId == null && canCreateWin) {
        const win = await chrome.windows
          .create({ url, type: 'normal', width: 980, height: 760, focused: false })
          .catch(() => null);
        if (win?.id != null) {
          workerWindowId = win.id;
          createdWorkerWinId = win.id;
          reopenedCount += 1;
          openChatIds.add(cid);
          const createdTabId = win?.tabs?.[0]?.id;
          if (createdTabId) maybeMarkTabNonDiscardable(createdTabId);
          await appendLog({
            level: 'info',
            code: 'CHAT_AUTO_REOPENED',
            chatId: cid,
            message: `Chat monitorado reaberto na Janela Worker (${cfg?.label || cid})`,
          });
          continue;
        }
      }

      if (!canCreateTab) continue;
      const createOpts =
        workerWindowId != null
          ? { windowId: workerWindowId, url, active: false }
          : { url, active: false, pinned: true };
      const created = await chrome.tabs.create(createOpts).catch(() => null);
      if (!created) continue;

      reopenedCount += 1;
      openChatIds.add(cid);
      if (created.id) maybeMarkTabNonDiscardable(created);
      await appendLog({
        level: 'info',
        code: 'CHAT_AUTO_REOPENED',
        chatId: cid,
        message: `Chat monitorado reaberto automaticamente (${cfg?.label || cid})`,
      });
    }

    if (createdWorkerWinId != null) {
      await withStoreLock(async () => {
        const s = await readStore();
        s.backgroundPolicy = {
          ...Logic.DEFAULT_BACKGROUND_POLICY,
          ...(s.backgroundPolicy || {}),
          workerWindowId: createdWorkerWinId,
        };
        return writeStore(s);
      });
    }
    return reopenedCount;
  });
}

async function applyTabStateToRuntime({
  chatId,
  tabId,
  isStreaming,
  userTypingActive,
  selectorAudit,
  disconnectSignal,
  latestTurnRole,
  mentionedCycleIds,
  mentionedConversationIds,
  continueChipLabel,
  awaitingUserDecisionCard,
  decisionCardReason,
  pendingQuestion = undefined,
  pendingPermission = undefined,
  store,
  health,
}) {
  if (!chatId) return null;
  return withRuntimeLock(async () => {
    const runtimes = await readRuntimes();
    const existing = Object.hasOwn(runtimes, chatId) ? runtimes[chatId] : null;
    const prev = existing || createDefaultRuntime(chatId);
    const wasStreaming = Boolean(prev.isStreaming);
    const nowStreaming = Boolean(isStreaming);
    const streamStarted = !wasStreaming && nowStreaming;
    const streamEnded = wasStreaming && !nowStreaming;

    const nextLatestTurnRole =
      latestTurnRole === 'user' || latestTurnRole === 'assistant' || latestTurnRole === 'none'
        ? latestTurnRole
        : prev.latestTurnRole || 'none';
    const nextMentionedCycleIds = Array.isArray(mentionedCycleIds)
      ? mentionedCycleIds.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean).slice(-16)
      : Array.isArray(prev.mentionedCycleIds)
        ? prev.mentionedCycleIds
        : [];
    const nextMentionedConvIds = Array.isArray(mentionedConversationIds)
      ? mentionedConversationIds.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean).slice(-6)
      : Array.isArray(prev.mentionedConversationIds)
        ? prev.mentionedConversationIds
        : [];
    const nextContinueChipLabel =
      typeof continueChipLabel === 'string' ? continueChipLabel.trim() : prev.continueChipLabel || '';
    const nextLastUserTurnAt =
      nextLatestTurnRole === 'user' && (prev.latestTurnRole !== 'user' || !prev.lastUserTurnAt)
        ? Date.now()
        : prev.lastUserTurnAt || 0;

    const chatConfig = getChatConfigFromStore(store, chatId);
    const candidateRuntime = {
      ...prev,
      mentionedCycleIds: nextMentionedCycleIds,
      mentionedConversationIds: nextMentionedConvIds,
    };
    const genericWatchdogEnabled = Boolean(chatConfig.continuousMode || chatConfig.autoReconnect);
    const initialTrackedCycle =
      health.bridgeReachable && health.bridgeStatus
        ? Logic.findRelevantCycle(health.bridgeStatus, chatConfig, {
            tabRuntime: candidateRuntime,
            includeRecentTerminal: false,
          })
        : null;
    let trackedCycle = initialTrackedCycle;
    const queuedState =
      trackedCycle && health.bridgeReachable && health.bridgeStatus
        ? Logic.resolveQueuedCycleBlockState(health.bridgeStatus, trackedCycle, candidateRuntime)
        : { isWaiting: false, blockerCycle: null };
    if (queuedState.blockerCycle) {
      trackedCycle = queuedState.blockerCycle;
    }
    const isDomMentionedCycle = (cycleObj) =>
      Boolean(
        cycleObj &&
          Logic.isCycleExplicitlyMentioned(cycleObj, candidateRuntime, { includeTrackedId: false }),
      );
    const activeCycleDomMentioned =
      isDomMentionedCycle(initialTrackedCycle) || isDomMentionedCycle(trackedCycle);
    let terminalCycle = null;
    let terminalCycleDomMentioned = false;
    if (health.bridgeReachable && health.bridgeStatus && !trackedCycle?.id) {
      terminalCycle = Logic.findRelevantCycle(health.bridgeStatus, chatConfig, {
        tabRuntime: candidateRuntime,
        includeRecentTerminal: true,
      });
      terminalCycleDomMentioned = Boolean(
        terminalCycle &&
          terminalCycle.status === 'failed' &&
          Logic.isCycleExplicitlyMentioned(terminalCycle, candidateRuntime, {
            includeTrackedId: genericWatchdogEnabled,
          }),
      );
    }

    const hasExplicitCycleRef = Boolean(
      chatConfig.autoWakeExplicitCycles !== false &&
        (health.bridgeReachable && health.bridgeStatus
          ? activeCycleDomMentioned || terminalCycleDomMentioned
          : Boolean(prev.trackedCycleId && (nextMentionedCycleIds.length > 0 || nextMentionedConvIds.length > 0))),
    );
    const isWatchdogActive = Boolean(genericWatchdogEnabled || hasExplicitCycleRef);

    let nextTrackedCycleId = prev.trackedCycleId;
    if (health.bridgeReachable && health.bridgeStatus) {
      if (trackedCycle?.id && (genericWatchdogEnabled || activeCycleDomMentioned)) {
        nextTrackedCycleId = trackedCycle.id;
      } else if (terminalCycle?.id && terminalCycleDomMentioned) {
        nextTrackedCycleId = terminalCycle.id;
      } else {
        nextTrackedCycleId = null;
      }
    }

    const isWaitingAg = Boolean(
      isWatchdogActive &&
        trackedCycle &&
        (genericWatchdogEnabled || activeCycleDomMentioned) &&
        queuedState.isWaiting,
    );
    const nextWaitingAntigravity = health.bridgeReachable && health.bridgeStatus ? isWaitingAg : Boolean(prev.waitingAntigravity);
    const nextWaitingCycleId =
      health.bridgeReachable && health.bridgeStatus
        ? isWaitingAg
          ? trackedCycle.id
          : ''
        : prev.waitingAntigravityCycleId || '';
    const nextAwaitingCard =
      typeof awaitingUserDecisionCard === 'boolean'
        ? awaitingUserDecisionCard
        : Boolean(prev.awaitingUserDecisionCard && nextLatestTurnRole !== 'user');
    const nextDecisionReason = nextAwaitingCard
      ? (typeof decisionCardReason === 'string' && decisionCardReason
          ? decisionCardReason
          : prev.decisionCardReason || 'dom_decision_card')
      : '';
    const isStaleDecisionClass =
      prev.lastTurnClassification?.kind === 'WAITING_USER_DECISION' &&
      (nextLatestTurnRole === 'user' ||
        streamStarted ||
        (Boolean(prev.awaitingUserDecisionCard) &&
          !nextAwaitingCard &&
          prev.lastTurnClassification?.matchedRule !== 'user_decision_prompt'));
    const nextLastTurnClassification = isStaleDecisionClass ? null : prev.lastTurnClassification;
    const nextWaitingUserDecision = Boolean(
      isWatchdogActive &&
        !nowStreaming &&
        !nextWaitingAntigravity &&
        nextLatestTurnRole !== 'user' &&
        (nextAwaitingCard || nextLastTurnClassification?.kind === 'WAITING_USER_DECISION'),
    );
    const nextPendingQuestion =
      pendingQuestion !== undefined
        ? pendingQuestion || null
        : nowStreaming || nextLatestTurnRole === 'user'
          ? null
          : prev.pendingQuestion || null;
    const nextPendingPermission =
      pendingPermission !== undefined
        ? pendingPermission || null
        : prev.pendingPermission || null;
    const nextConsecutiveRecoveries =
      nextWaitingAntigravity || nextWaitingUserDecision || nextPendingPermission
        ? 0
        : prev.consecutiveAutoRecoveries || 0;

    const nextDisconnect = disconnectSignal?.detected ? disconnectSignal : null;
    const nextSelectorAudit = selectorAudit || prev.selectorAudit;

    const sessionTabMatched =
      tabId != null
        ? seededSessionChatTabs.get(chatId) === tabId
        : seededSessionChatTabs.has(chatId);
    const tabChanged = Boolean(tabId != null && prev.tabId != null && prev.tabId !== tabId);
    const isSameTabSwRestart = Boolean(prev.baselineSeeded && !tabChanged && !sessionTabMatched);
    const shouldSeedBaseline = Boolean(
      health.bridgeReachable &&
        health.bridgeStatus &&
        (!prev.baselineSeeded || !sessionTabMatched || tabChanged),
    );
    const nowBaselineMs = Date.now();
    const nextBaselineSeeded = shouldSeedBaseline ? true : Boolean(prev.baselineSeeded);
    const nextBaselineSeededAt = shouldSeedBaseline
      ? isSameTabSwRestart && Number(prev.baselineSeededAt) > 0
        ? Number(prev.baselineSeededAt)
        : nowBaselineMs
      : Number(prev.baselineSeededAt) || 0;
    let nextBaselineCycleStamps = Array.isArray(prev.baselineCycleStamps) ? prev.baselineCycleStamps : [];
    if (shouldSeedBaseline) {
      const preservedLiveIds = isSameTabSwRestart
        ? new Set(
            [prev.waitingAntigravityCycleId, prev.trackedCycleId]
              .map((id) => String(id || '').trim().toLowerCase())
              .filter(Boolean),
          )
        : new Set();
      const freshStamps = Logic.seedBaselineCycleStamps(health.bridgeStatus, nowBaselineMs);
      const merged = [...nextBaselineCycleStamps];
      for (const s of freshStamps) {
        const stampCycleId = String(s || '').split(':')[0].trim().toLowerCase();
        if (preservedLiveIds.size > 0 && preservedLiveIds.has(stampCycleId)) continue;
        if (!merged.includes(s)) merged.push(s);
      }
      nextBaselineCycleStamps = merged.slice(-40);
      seededSessionChatTabs.set(chatId, tabId ?? '__no_tab__');
    }

    if (
      existing &&
      !shouldSeedBaseline &&
      !streamEnded &&
      !isStaleDecisionClass &&
      prev.tabId === tabId &&
      Boolean(prev.isStreaming) === nowStreaming &&
      Boolean(prev.userTypingActive) === Boolean(userTypingActive) &&
      (prev.latestTurnRole || 'none') === nextLatestTurnRole &&
      (prev.lastUserTurnAt || 0) === nextLastUserTurnAt &&
      (prev.continueChipLabel || '') === nextContinueChipLabel &&
      Boolean(prev.waitingAntigravity) === nextWaitingAntigravity &&
      (prev.waitingAntigravityCycleId || '') === nextWaitingCycleId &&
      Boolean(prev.awaitingUserDecisionCard) === nextAwaitingCard &&
      (prev.decisionCardReason || '') === nextDecisionReason &&
      Boolean(prev.waitingUserDecision) === nextWaitingUserDecision &&
      JSON.stringify(prev.pendingQuestion || null) === JSON.stringify(nextPendingQuestion) &&
      JSON.stringify(prev.pendingPermission || null) === JSON.stringify(nextPendingPermission) &&
      (prev.consecutiveAutoRecoveries || 0) === nextConsecutiveRecoveries &&
      prev.trackedCycleId === nextTrackedCycleId &&
      JSON.stringify(prev.mentionedCycleIds || []) === JSON.stringify(nextMentionedCycleIds) &&
      JSON.stringify(prev.mentionedConversationIds || []) === JSON.stringify(nextMentionedConvIds) &&
      JSON.stringify(prev.disconnectSignal || null) === JSON.stringify(nextDisconnect) &&
      JSON.stringify(prev.selectorAudit || null) === JSON.stringify(nextSelectorAudit || null)
    ) {
      return prev;
    }

    const next = {
      ...prev,
      tabId,
      isStreaming: nowStreaming,
      userTypingActive: Boolean(userTypingActive),
      latestTurnRole: nextLatestTurnRole,
      lastUserTurnAt: nextLastUserTurnAt,
      mentionedCycleIds: nextMentionedCycleIds,
      mentionedConversationIds: nextMentionedConvIds,
      continueChipLabel: nextContinueChipLabel,
      waitingAntigravity: nextWaitingAntigravity,
      waitingAntigravityCycleId: nextWaitingCycleId,
      awaitingUserDecisionCard: nextAwaitingCard,
      decisionCardReason: nextDecisionReason,
      waitingUserDecision: nextWaitingUserDecision,
      pendingQuestion: nextPendingQuestion,
      pendingPermission: nextPendingPermission,
      lastTurnClassification: nextLastTurnClassification,
      consecutiveAutoRecoveries: nextConsecutiveRecoveries,
      selectorAudit: nextSelectorAudit,
      disconnectSignal: nextDisconnect,
      lastStreamEndAt: streamEnded ? Date.now() : prev.lastStreamEndAt,
      trackedCycleId: nextTrackedCycleId,
      baselineSeeded: nextBaselineSeeded,
      baselineSeededAt: nextBaselineSeededAt,
      baselineCycleStamps: nextBaselineCycleStamps,
    };
    runtimes[chatId] = next;
    pruneRuntimes(runtimes, chatId);
    await writeRuntimes(runtimes);
    return next;
  });
}

async function maybeRetryPendingNextPhase({
  chatId,
  tabId,
  rt,
  isStreaming,
  userTypingActive,
  store = null,
  health = null,
}) {
  if (
    rt?.awaitingUserDecisionCard ||
    rt?.waitingUserDecision ||
    rt?.lastTurnClassification?.kind === 'WAITING_USER_DECISION'
  ) {
    if (chatId && rt?.pendingNextPhasePrompt) {
      return updateTabRuntime(chatId, (prev) => ({
        ...prev,
        pendingNextPhasePrompt: null,
      }));
    }
    return rt;
  }
  if (
    !chatId ||
    !tabId ||
    !rt?.pendingNextPhasePrompt ||
    isStreaming ||
    userTypingActive ||
    activePendingDispatches.has(chatId)
  ) {
    return rt;
  }
  const pending = rt.pendingNextPhasePrompt;
  const isExpired = Date.now() - (pending.createdAt || 0) > PENDING_NEXT_PHASE_TTL_MS;
  const isStaleTurn = Boolean(pending.turnHash && rt.lastTurnHash && pending.turnHash !== rt.lastTurnHash);
  if (isExpired || isStaleTurn) {
    return updateTabRuntime(chatId, (prev) => ({
      ...prev,
      pendingNextPhasePrompt: null,
      lastAutoDispatchedTurnHash:
        isExpired && pending.turnHash ? pending.turnHash : prev.lastAutoDispatchedTurnHash,
    }));
  }
  if (store && health?.bridgeReachable) {
    const chatConfig = getChatConfigFromStore(store, chatId);
    const relevantCycle = Logic.findRelevantCycle(health.bridgeStatus, chatConfig, {
      tabRuntime: rt,
      includeRecentTerminal: false,
    });
    const lease = await acquireExtensionDispatchLease({
      bridgeUrl: store.bridgeUrl,
      bridgeStatus: health.bridgeStatus,
      chatId,
      chatConfig,
      cycle: relevantCycle,
      mentionedCycleIds: rt?.mentionedCycleIds || [],
      reason: 'phase_handoff_retry',
    });
    if (!lease.allowed) {
      if (lease.mirrorMode) {
        return updateTabRuntime(chatId, (prev) => ({
          ...prev,
          pendingNextPhasePrompt: null,
        }));
      }
      return rt;
    }
  }
  activePendingDispatches.add(chatId);
  try {
    const retried = await injectPromptIntoTab(tabId, pending.prompt, 'phase_handoff_retry');
    if (retried?.ok && retried?.sent) {
      const sentAt = Date.now();
      const baseHash = pending.turnHash || rt.lastTurnHash || '';
      const nextRt = await updateTabRuntime(chatId, (prev) => ({
        ...prev,
        pendingNextPhasePrompt: null,
        lastAutoDispatchedTurnHash: baseHash || prev.lastAutoDispatchedTurnHash || '',
        lastPromptSentAt: sentAt,
        lastPromptBaseTurnHash: baseHash || prev.lastTurnHash || '',
      }));
      await appendLog({
        level: 'info',
        code: 'NEXT_PHASE_DISPATCHED',
        chatId,
        message: `Avanço automático reenviado (${pending.phaseLabel || 'Fase'} -> Fase ${pending.nextPhase || 'próxima'})`,
      });
      return nextRt;
    }
    return rt;
  } finally {
    activePendingDispatches.delete(chatId);
  }
}

async function processSettledTurn({
  chatId,
  tabId,
  url = '',
  text,
  turnHash,
  forceRecheck = false,
  selectorAudit = null,
  latestTurnRole = undefined,
  mentionedCycleIds = undefined,
  mentionedConversationIds = undefined,
  continueChipLabel = undefined,
  awaitingUserDecisionCard = false,
  decisionCardReason = '',
  pendingQuestion = undefined,
  pendingPermission = undefined,
}) {
  if (!chatId || !turnHash) {
    return { ok: false, reason: !chatId ? 'missing_chat_id' : 'missing_turn_hash' };
  }
  const lockKey = `${chatId}:${turnHash}`;
  if (inFlightTurnLocks.has(lockKey)) {
    return { ok: true, deduplicated: true, inFlight: true };
  }
  inFlightTurnLocks.add(lockKey);
  try {
    const store = await readStore();
    if (url && store.chats && Object.hasOwn(store.chats, chatId) && store.chats[chatId]?.lastUrl !== url) {
      await maybePersistChatLastUrl(chatId, url);
    }

    const classification = Logic.classifyAssistantTurn(text || '', {
      hasDecisionCard: Boolean(awaitingUserDecisionCard),
      decisionCardReason,
    });
    const hasNoHandoffTag = Logic.normalizeTextForMatch(text || '').includes('[agy_no_handoff]');
    let deduplicated = false;
    let rt = await updateTabRuntime(chatId, (prev) => {
      const alreadyAutoDispatched = Boolean(
        (prev.lastAutoDispatchedTurnHash && prev.lastAutoDispatchedTurnHash === turnHash) ||
          (prev.pendingNextPhasePrompt?.turnHash && prev.pendingNextPhasePrompt.turnHash === turnHash),
      );
      const isLateDecisionCard = Boolean(
        awaitingUserDecisionCard && prev.lastTurnClassification?.kind !== 'WAITING_USER_DECISION',
      );
      if (prev.lastTurnHash === turnHash && !(forceRecheck && !alreadyAutoDispatched) && !isLateDecisionCard) {
        deduplicated = true;
        return prev;
      }
      const nextLatestTurnRole =
        latestTurnRole === 'user' || latestTurnRole === 'assistant' || latestTurnRole === 'none'
          ? latestTurnRole
          : 'assistant';
      const nextMentionedCycleIds = Array.isArray(mentionedCycleIds)
        ? mentionedCycleIds.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean).slice(-16)
        : Array.isArray(prev.mentionedCycleIds)
          ? prev.mentionedCycleIds
          : [];
      const nextMentionedConvIds = Array.isArray(mentionedConversationIds)
        ? mentionedConversationIds.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean).slice(-6)
        : Array.isArray(prev.mentionedConversationIds)
          ? prev.mentionedConversationIds
          : [];
      const nextContinueChipLabel =
        typeof continueChipLabel === 'string' ? continueChipLabel.trim() : prev.continueChipLabel || '';
      return {
        ...prev,
        tabId,
        isStreaming: false,
        latestTurnRole: nextLatestTurnRole,
        mentionedCycleIds: nextMentionedCycleIds,
        mentionedConversationIds: nextMentionedConvIds,
        continueChipLabel: nextContinueChipLabel,
        lastTurnHash: turnHash,
        lastTurnClassification: classification,
        lastTurnHasNoHandoffTag: hasNoHandoffTag,
        awaitingUserDecisionCard: Boolean(awaitingUserDecisionCard),
        decisionCardReason: awaitingUserDecisionCard ? (decisionCardReason || 'dom_decision_card') : '',
        waitingUserDecision: classification.kind === 'WAITING_USER_DECISION' ? prev.waitingUserDecision : false,
        ...(pendingQuestion !== undefined ? { pendingQuestion: pendingQuestion || null } : {}),
        ...(pendingPermission !== undefined ? { pendingPermission: pendingPermission || null } : {}),
        lastTurnSettledAt: Date.now(),
        disconnectSignal: null,
        consecutiveAutoRecoveries: 0,
        lastIdleProbedTurnHash: prev.lastTurnHash !== turnHash ? '' : (prev.lastIdleProbedTurnHash || ''),
        lastRecoveredCycleStamp: prev.lastRecoveredCycleStamp || '',
        selectorAudit: selectorAudit || prev.selectorAudit,
      };
    });
    if (deduplicated) {
      return { ok: true, deduplicated: true };
    }

    const latestStore = await readStore();
    const chatConfig = getChatConfigFromStore(latestStore, chatId);
    const needsFullStatusForHeal =
      rt?.lastPipelineErrorCode === 'ERR_TEST_GATE' && Boolean(normRepoPath(chatConfig?.boundRepo));
    const health = await queryBridgeHealth(latestStore.bridgeUrl, { light: !needsFullStatusForHeal });

    const prevErrCode = rt?.lastPipelineErrorCode || '';
    rt = await maybeHealRuntimeError(chatId, rt, latestStore, health);
    if (prevErrCode && !rt?.lastPipelineErrorCode) {
      await updateBadge({
        bridgeReachable: health.bridgeReachable,
        bridgeNeedsRestart: health.bridgeNeedsRestart,
        activeChatConfig: chatConfig,
        lastErrorCode: '',
      });
    }

    const genericWatchdogEnabled = Boolean(chatConfig.continuousMode || chatConfig.autoReconnect);
    const settledMatchedActive =
      health.bridgeReachable && health.bridgeStatus
        ? Logic.findRelevantCycle(health.bridgeStatus, chatConfig, {
            allowUnboundSingle: false,
            tabRuntime: rt,
            includeRecentTerminal: false,
          })
        : null;
    const settledMatchedAny =
      settledMatchedActive ||
      (health.bridgeReachable && health.bridgeStatus
        ? Logic.findRelevantCycle(health.bridgeStatus, chatConfig, {
            allowUnboundSingle: false,
            tabRuntime: rt,
            includeRecentTerminal: true,
          })
        : null);
    const settledDomMentioned = Boolean(
      (settledMatchedActive &&
        Logic.isCycleExplicitlyMentioned(settledMatchedActive, rt, { includeTrackedId: false })) ||
        (settledMatchedAny &&
          settledMatchedAny.status === 'failed' &&
          Logic.isCycleExplicitlyMentioned(settledMatchedAny, rt, { includeTrackedId: false })),
    );
    if (health.bridgeReachable && health.bridgeStatus && (!rt?.baselineSeeded || (settledMatchedActive && settledDomMentioned))) {
      const settledQueuedState = settledMatchedActive
        ? Logic.resolveQueuedCycleBlockState(health.bridgeStatus, settledMatchedActive, rt)
        : { isWaiting: false, blockerCycle: null };
      const shouldTrackSettled = Boolean(
        settledMatchedActive?.id && (genericWatchdogEnabled || (chatConfig.autoWakeExplicitCycles !== false && settledDomMentioned)),
      );
      const nowBaseMs = Date.now();
      rt = await updateTabRuntime(chatId, (prev) => {
        let nextStamps = Array.isArray(prev.baselineCycleStamps) ? [...prev.baselineCycleStamps] : [];
        let nextBaseAt = Number(prev.baselineSeededAt) || 0;
        let nextBaseSeeded = Boolean(prev.baselineSeeded);
        if (!prev.baselineSeeded) {
          const fresh = Logic.seedBaselineCycleStamps(health.bridgeStatus, nowBaseMs);
          for (const s of fresh) {
            if (!nextStamps.includes(s)) nextStamps.push(s);
          }
          nextStamps = nextStamps.slice(-40);
          nextBaseAt = nowBaseMs;
          nextBaseSeeded = true;
          seededSessionChatTabs.set(chatId, tabId ?? '__no_tab__');
        }
        return {
          ...prev,
          baselineSeeded: nextBaseSeeded,
          baselineSeededAt: nextBaseAt,
          baselineCycleStamps: nextStamps,
          ...(shouldTrackSettled
            ? {
                trackedCycleId: settledMatchedActive.id,
                waitingAntigravity: Boolean(settledQueuedState.isWaiting),
                waitingAntigravityCycleId: settledQueuedState.isWaiting ? settledMatchedActive.id : '',
              }
            : {}),
        };
      });
    }

    if (classification.kind === 'WAITING_USER_DECISION') {
      const hasExplicitCycleRef = Boolean(
        chatConfig.autoWakeExplicitCycles !== false &&
          (health.bridgeReachable && health.bridgeStatus
            ? settledDomMentioned
            : Boolean(rt?.trackedCycleId)),
      );
      const isWatchdogActive = Boolean(genericWatchdogEnabled || hasExplicitCycleRef);
      let shouldLogDecision = false;
      rt = await updateTabRuntime(chatId, (prev) => {
        shouldLogDecision = prev.lastDecisionLoggedTurnHash !== turnHash;
        return {
          ...prev,
          waitingUserDecision: isWatchdogActive,
          pendingNextPhasePrompt: null,
          consecutiveAutoRecoveries: 0,
          lastDecisionLoggedTurnHash: turnHash,
        };
      });
      if (shouldLogDecision) {
        await appendLog({
          level: 'info',
          code: 'WAITING_USER_DECISION',
          chatId,
          message: 'Modo Contínuo aguardando decisão do usuário no chat',
          detail: classification.matchedRule || '',
        });
      }
      await syncTabsForChat(chatId, latestStore, health.bridgeStatus, rt);
      return { ok: true, classification };
    }

    if (chatConfig.continuousMode && (classification.kind === 'PHASE_HANDOFF' || classification.kind === 'ALL_COMPLETE')) {
      if (activePipelines.has(chatId)) {
        return { ok: true, busy: true, classification };
      }
      activePipelines.add(chatId);
      try {
        const phaseLabel =
          classification.kind === 'ALL_COMPLETE'
            ? 'Plano completo'
            : classification.completedPhase
              ? `Fase ${classification.completedPhase} concluída`
              : 'Fase concluída';
        const pipeRes = await executeGitAndDriveForChat({
          store: latestStore,
          chatId,
          chatConfig,
          phaseLabel,
          isAutoHandoff: true,
        });

        rt = await updateTabRuntime(chatId, (prev) => ({
          ...prev,
          lastPipelineErrorCode: pipeRes.ok ? '' : pipeRes.errorCode || 'ERR_GIT_COMMIT',
          lastPipelineSummary: pipeRes.ok ? phaseLabel : pipeRes.message || 'Erro na esteira',
        }));

        await updateBadge({
          bridgeReachable: health.bridgeReachable,
          bridgeNeedsRestart: health.bridgeNeedsRestart,
          activeChatConfig: chatConfig,
          lastErrorCode: rt?.lastPipelineErrorCode || '',
        });

        if (!pipeRes.ok) {
          notifyUser(
            'AGY Carbon Bridge — Esteira Pausada',
            `${pipeRes.errorCode ? `${pipeRes.errorCode}: ` : ''}${pipeRes.message || 'Falha na esteira contínua.'}`,
          );
          await syncTabsForChat(chatId, latestStore, health.bridgeStatus, rt);
          return { ok: false, classification, pipeline: pipeRes };
        }

        if (classification.kind === 'PHASE_HANDOFF' && tabId) {
          const prompt = Logic.buildNextPhasePrompt({
            completedPhase: classification.completedPhase,
            nextPhase: classification.nextPhase,
            gitResult: pipeRes.gitResult,
            backupResult: pipeRes.backupResult,
            customTemplate: chatConfig.customPromptTemplate,
          });
          const handoffCycle = health.bridgeStatus
            ? Logic.findRelevantCycle(health.bridgeStatus, chatConfig, { tabRuntime: rt, includeRecentTerminal: false })
            : null;
          const lease = health.bridgeReachable
            ? await acquireExtensionDispatchLease({
                bridgeUrl: latestStore.bridgeUrl,
                bridgeStatus: health.bridgeStatus,
                chatId,
                chatConfig,
                cycle: handoffCycle,
                mentionedCycleIds: rt?.mentionedCycleIds || [],
                reason: 'phase_handoff',
              })
            : { allowed: true };

          if (!lease.allowed) {
            if (lease.mirrorMode) {
              rt = await updateTabRuntime(chatId, (prev) => ({
                ...prev,
                pendingNextPhasePrompt: null,
                lastAutoDispatchedTurnHash: turnHash,
              }));
            }
          } else {
            const injected = await injectPromptIntoTab(tabId, prompt, 'phase_handoff');
            if (injected.ok) {
              const sentAt = Date.now();
              rt = await updateTabRuntime(chatId, (prev) => ({
                ...prev,
                pendingNextPhasePrompt: null,
                lastAutoDispatchedTurnHash: turnHash,
                lastPromptSentAt: sentAt,
                lastPromptBaseTurnHash: turnHash,
              }));
            } else {
              rt = await updateTabRuntime(chatId, (prev) => ({
                ...prev,
                pendingNextPhasePrompt: {
                  prompt,
                  phaseLabel,
                  nextPhase: classification.nextPhase || null,
                  turnHash,
                  createdAt: Date.now(),
                },
              }));
              notifyUser(
                'AGY Carbon Bridge — Avanço Aguardando Composer',
                `Não foi possível enviar a próxima fase automaticamente (${injected.reason || 'busy'}). Tentaremos novamente no próximo ciclo ocioso.`,
              );
            }
            await appendLog({
              level: injected.ok ? 'info' : 'warn',
              code: injected.ok ? 'NEXT_PHASE_DISPATCHED' : 'NEXT_PHASE_INJECT_DEFERRED',
              chatId,
              message: injected.ok
                ? `Avanço automático enviado (${phaseLabel} -> Fase ${classification.nextPhase || 'próxima'})`
                : `Avanço aguardando composer (${injected.reason || 'busy'})`,
            });
          }
        } else if (classification.kind === 'ALL_COMPLETE') {
          rt = await updateTabRuntime(chatId, (prev) => ({
            ...prev,
            lastAutoDispatchedTurnHash: turnHash,
          }));
          await appendLog({
            level: 'info',
            code: 'ALL_PHASES_COMPLETE',
            chatId,
            message: 'Todas as fases concluídas; esteira final executada e avanço encerrado.',
          });
          notifyUser(
            'AGY Carbon Bridge — Plano 100% Concluído',
            'Todas as fases foram concluídas e a esteira final foi executada.',
          );
        }
      } finally {
        activePipelines.delete(chatId);
      }
    }

    await syncTabsForChat(chatId, latestStore, health.bridgeStatus, rt);
    return { ok: true, classification };
  } finally {
    inFlightTurnLocks.delete(lockKey);
  }
}

async function pollAllMonitoredTabs() {
  if (isPollingMonitoredTabs) return;
  isPollingMonitoredTabs = true;
  lastSwPollAt = Date.now();
  const settlementPromises = [];
  try {
    const store = await readStore();
    const runtimes = await readRuntimes();
    const tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] }).catch(() => []);
    const hasOpenGeminiTab = tabs.some((t) => {
      const cid = getTabChatId(t);
      return Boolean(cid && cid !== 'draft');
    });
    const hasMonitoredOpenTab = tabs.some((t) => {
      const cid = getTabChatId(t);
      return Boolean(cid && cid !== 'draft' && (Object.hasOwn(store.chats || {}, cid) || Object.hasOwn(runtimes || {}, cid)));
    });
    const chatValues = Object.values(store.chats || {});
    const hasAutoReopenContinuous = chatValues.some((cfg) => Boolean(cfg?.continuousMode));
    const hasAutoReconnectBound = chatValues.some((cfg) => Boolean(cfg?.autoReconnect && String(cfg?.boundRepo || '').trim()));
    if (!hasOpenGeminiTab && !hasAutoReopenContinuous && !hasAutoReconnectBound) {
      return;
    }

    const needsFullStatusForHeal = tabs.some((t) => {
      const cid = getTabChatId(t);
      if (!cid || cid === 'draft') return false;
      const existingRt = Object.hasOwn(runtimes, cid) ? runtimes[cid] : null;
      return (
        existingRt?.lastPipelineErrorCode === 'ERR_TEST_GATE' &&
        Boolean(normRepoPath(getChatConfigFromStore(store, cid)?.boundRepo))
      );
    });

    const health =
      hasOpenGeminiTab || hasAutoReconnectBound
        ? await queryBridgeHealth(store.bridgeUrl, { light: !needsFullStatusForHeal })
        : { bridgeReachable: false, bridgeNeedsRestart: false, bridgeStatus: null, bridgeError: '' };

    const hasWakeableBridgeCycles = Boolean(
      health.bridgeReachable &&
        health.bridgeStatus &&
        Array.isArray(health.bridgeStatus.activeCycles) &&
        health.bridgeStatus.activeCycles.length > 0,
    );
    if (!hasMonitoredOpenTab && !hasAutoReopenContinuous && !hasAutoReconnectBound && !hasWakeableBridgeCycles) {
      return;
    }

    await ensureMonitoredChatsOpen(store, health, tabs);

    for (const tab of tabs) {
      if (!tab?.id) continue;
      const cid = getTabChatId(tab);
      if (!cid || cid === 'draft') continue;
      const isSavedChat = Boolean(store.chats && Object.hasOwn(store.chats, cid));
      const existingRt = Object.hasOwn(runtimes, cid) ? runtimes[cid] : null;
      if (!isSavedChat && !existingRt && !hasWakeableBridgeCycles) continue;

      const tabUrl = getTabUrl(tab);
      if (isSavedChat && tabUrl && store.chats[cid]?.lastUrl !== tabUrl) {
        await maybePersistChatLastUrl(cid, tabUrl);
      }
      maybeMarkTabNonDiscardable(tab);

      let snap = null;
      try {
        snap = await chrome.tabs.sendMessage(tab.id, { type: 'PULL_TAB_SNAPSHOT' });
      } catch {
        snap = null;
      }
      if ((!snap || !snap.ok) && tab.status === 'complete' && chrome.scripting?.executeScript && !injectedTabOnce.has(tab.id)) {
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['logic.js', 'content.js'] });
          injectedTabOnce.add(tab.id);
          snap = await chrome.tabs.sendMessage(tab.id, { type: 'PULL_TAB_SNAPSHOT' }).catch(() => null);
        } catch {
          injectedTabOnce.delete(tab.id);
          snap = null;
        }
      }
      if (!snap?.ok) continue;

      const snapChatId = snap.chatId || cid;
      const snapChatConfig = getChatConfigFromStore(store, snapChatId);
      const snapMatchedActiveCycle =
        health.bridgeReachable && health.bridgeStatus
          ? Logic.findRelevantCycle(health.bridgeStatus, snapChatConfig, {
              allowUnboundSingle: false,
              tabRuntime: snap,
              includeRecentTerminal: false,
            })
          : null;
      const snapHasVerifiedExplicitCycleRef = Boolean(
        snapChatConfig.autoWakeExplicitCycles !== false &&
          snapMatchedActiveCycle &&
          Logic.isCycleExplicitlyMentioned(snapMatchedActiveCycle, snap, { includeTrackedId: false }),
      );
      if (!isSavedChat && !existingRt && !snapHasVerifiedExplicitCycleRef) {
        continue;
      }
      if (snap.url && store.chats && Object.hasOwn(store.chats, snapChatId) && store.chats[snapChatId]?.lastUrl !== snap.url) {
        await maybePersistChatLastUrl(snapChatId, snap.url);
      }

      const prevWaitingId = existingRt?.waitingAntigravityCycleId || '';
      const prevWaiting = Boolean(existingRt?.waitingAntigravity);
      const prevWaitingUserDecision = Boolean(existingRt?.waitingUserDecision);
      const prevPendingQ = JSON.stringify(existingRt?.pendingQuestion || null);
      const prevPendingP = JSON.stringify(existingRt?.pendingPermission || null);
      let rt = await applyTabStateToRuntime({
        chatId: snapChatId,
        tabId: tab.id,
        isStreaming: Boolean(snap.isStreaming),
        userTypingActive: Boolean(snap.userTypingActive),
        selectorAudit: snap.selectorAudit || null,
        disconnectSignal: snap.disconnectSignal || null,
        latestTurnRole: snap.latestTurnRole,
        mentionedCycleIds: snap.mentionedCycleIds,
        mentionedConversationIds: snap.mentionedConversationIds,
        continueChipLabel: snap.continueChipLabel,
        awaitingUserDecisionCard: snap.awaitingUserDecisionCard,
        decisionCardReason: snap.decisionCardReason,
        pendingQuestion: snap.pendingQuestion,
        pendingPermission: snap.pendingPermission,
        store,
        health,
      });

      if (
        rt &&
        (Boolean(rt.waitingAntigravity) !== prevWaiting ||
          (rt.waitingAntigravityCycleId || '') !== prevWaitingId ||
          Boolean(rt.waitingUserDecision) !== prevWaitingUserDecision ||
          JSON.stringify(rt.pendingQuestion || null) !== prevPendingQ ||
          JSON.stringify(rt.pendingPermission || null) !== prevPendingP)
      ) {
        await maybeNotifyExtensionAlert(snapChatId, rt, store, health, tab?.title || '');
        await syncTabsForChat(snapChatId, store, health.bridgeStatus, rt);
      }

      const prevErrCode = rt?.lastPipelineErrorCode || '';
      rt = await maybeHealRuntimeError(snapChatId, rt, store, health);
      if (prevErrCode && !rt?.lastPipelineErrorCode) {
        if (tab.active) {
          await updateBadge({
            bridgeReachable: health.bridgeReachable,
            bridgeNeedsRestart: health.bridgeNeedsRestart,
            activeChatConfig: getChatConfigFromStore(store, snapChatId),
            lastErrorCode: '',
          });
        }
        await syncTabsForChat(snapChatId, store, health.bridgeStatus, rt);
      }

      rt = await maybeRetryPendingNextPhase({
        chatId: snapChatId,
        tabId: tab.id,
        rt,
        isStreaming: Boolean(snap.isStreaming),
        userTypingActive: Boolean(snap.userTypingActive),
        store,
        health,
      });

      const snapClassification =
        !snap.isStreaming && (snap.assistantText || snap.awaitingUserDecisionCard)
          ? Logic.classifyAssistantTurn(snap.assistantText || '', {
              hasDecisionCard: Boolean(snap.awaitingUserDecisionCard),
              decisionCardReason: snap.decisionCardReason || '',
            })
          : null;
      const allowColdExplicitCycleWake = Boolean(
        !existingRt &&
          hasWakeableBridgeCycles &&
          snapHasVerifiedExplicitCycleRef &&
          !snap.isStreaming &&
          !snap.awaitingUserDecisionCard &&
          !snap.pendingPermission &&
          snapClassification?.kind !== 'WAITING_USER_DECISION' &&
          snapClassification?.kind !== 'PHASE_HANDOFF' &&
          snapClassification?.kind !== 'ALL_COMPLETE',
      );
      if (allowColdExplicitCycleWake && snap.turnHash && !rt?.lastTurnHash) {
        rt = await updateTabRuntime(snapChatId, (prev) =>
          prev.lastTurnHash
            ? prev
            : {
                ...prev,
                lastTurnHash: snap.turnHash,
                lastTurnClassification: snapClassification || prev.lastTurnClassification,
              },
        );
      }
      const hasUnsettledTurn =
        !snap.isStreaming &&
        Boolean(snap.turnHash) &&
        snap.turnHash !== rt?.lastTurnHash &&
        !snap.disconnectSignal?.detected &&
        !allowColdExplicitCycleWake;
      if (health.bridgeReachable && !hasUnsettledTurn) {
        const prevCyclesSig = Array.isArray(existingRt?.mentionedCycleIds)
          ? existingRt.mentionedCycleIds.join(',')
          : '';
        const nextCyclesSig = Array.isArray(rt?.mentionedCycleIds) ? rt.mentionedCycleIds.join(',') : '';
        if (!existingRt || prevCyclesSig !== nextCyclesSig) {
          const freshRuntimes = await readRuntimes();
          await pushExtensionTabState({
            bridgeUrl: store.bridgeUrl,
            bridgeReachable: health.bridgeReachable,
            store,
            runtimes: freshRuntimes,
            tabs,
            force: true,
          });
        }
        rt = await evaluateAndMaybeRecover({ chatId: snapChatId, tabId: tab.id, store, health, runtime: rt });
      }

      if (snap.isStreaming || !snap.turnHash || (allowColdExplicitCycleWake && rt?.lastTurnHash === snap.turnHash)) {
        swTurnObservation.delete(snapChatId);
        continue;
      }

      const now = Date.now();
      const obs = swTurnObservation.get(snapChatId);
      if (!obs || obs.turnHash !== snap.turnHash) {
        swTurnObservation.set(snapChatId, { turnHash: snap.turnHash, firstSeenAt: now });
        continue;
      }

      if (now - obs.firstSeenAt >= SW_QUIESCENCE_MS) {
        const chatCfg = getChatConfigFromStore(store, snapChatId);
        const shouldProcessNewTurn = snap.turnHash !== rt?.lastTurnHash;
        const resolvedClassification =
          snapClassification ||
          Logic.classifyAssistantTurn(snap.assistantText || '', {
            hasDecisionCard: Boolean(snap.awaitingUserDecisionCard),
            decisionCardReason: snap.decisionCardReason || '',
          });
        const isLateDecisionCard = Boolean(
          snap.awaitingUserDecisionCard && rt?.lastTurnClassification?.kind !== 'WAITING_USER_DECISION',
        );
        const shouldForceHandoff =
          Boolean(chatCfg.continuousMode) &&
          rt?.lastAutoDispatchedTurnHash !== snap.turnHash &&
          rt?.pendingNextPhasePrompt?.turnHash !== snap.turnHash &&
          !rt?.lastPipelineErrorCode &&
          (resolvedClassification.kind === 'PHASE_HANDOFF' || resolvedClassification.kind === 'ALL_COMPLETE');
        if (shouldProcessNewTurn || shouldForceHandoff || isLateDecisionCard) {
          settlementPromises.push(
            processSettledTurn({
              chatId: snapChatId,
              tabId: tab.id,
              url: snap.url || tabUrl,
              text: snap.assistantText || '',
              turnHash: snap.turnHash,
              forceRecheck: !shouldProcessNewTurn && (shouldForceHandoff || isLateDecisionCard),
              selectorAudit: snap.selectorAudit || null,
              latestTurnRole: snap.latestTurnRole,
              mentionedCycleIds: snap.mentionedCycleIds,
              mentionedConversationIds: snap.mentionedConversationIds,
              continueChipLabel: snap.continueChipLabel,
              awaitingUserDecisionCard: Boolean(snap.awaitingUserDecisionCard),
              decisionCardReason: snap.decisionCardReason || '',
              pendingQuestion: snap.pendingQuestion,
              pendingPermission: snap.pendingPermission,
            }).catch(() => {}),
          );
        }
      }
    }

    if (health.bridgeReachable) {
      const latestRuntimes = await readRuntimes();
      await pushExtensionTabState({
        bridgeUrl: store.bridgeUrl,
        bridgeReachable: health.bridgeReachable,
        store,
        runtimes: latestRuntimes,
        tabs,
      });
    }
  } finally {
    isPollingMonitoredTabs = false;
  }
  if (settlementPromises.length > 0) {
    await Promise.allSettled(settlementPromises);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  ensureWatchdogAndOpenTabs({ injectContent: true, forceReinject: true }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensureWatchdogAndOpenTabs({ injectContent: true, forceReinject: false }).catch(() => {});
});

ensureWatchdogAndOpenTabs({ injectContent: true, forceReinject: false }).catch(() => {});

chrome.runtime.onConnect?.addListener?.((port) => {
  if (port?.name !== 'agy-keepalive') return;
  keepAlivePorts.add(port);
  port.onMessage?.addListener?.((msg) => {
    if (msg?.type === 'KEEPALIVE_PING') {
      if (Date.now() - lastSwPollAt >= SW_POLL_INTERVAL_MS) {
        pollAllMonitoredTabs().catch(() => {});
      }
    }
  });
  port.onDisconnect?.addListener?.(() => {
    keepAlivePorts.delete(port);
  });
});

chrome.windows?.onRemoved?.addListener?.((windowId) => {
  withStoreLock(async () => {
    const store = await readStore();
    if (store.backgroundPolicy?.workerWindowId === windowId) {
      store.backgroundPolicy = {
        ...store.backgroundPolicy,
        workerWindowId: null,
      };
      await writeStore(store);
    }
  }).catch(() => {});
});

chrome.tabs?.onRemoved?.addListener?.((tabId) => {
  injectedTabOnce.delete(tabId);
  pinnedAutoDiscardableTabs.delete(tabId);
});

chrome.tabs?.onUpdated?.addListener?.((tabId, changeInfo) => {
  if (changeInfo?.status === 'loading' || changeInfo?.url) {
    injectedTabOnce.delete(tabId);
    pinnedAutoDiscardableTabs.delete(tabId);
  }
});

if (globalThis.__AGY_BG_POLL_INTERVAL__) {
  clearInterval(globalThis.__AGY_BG_POLL_INTERVAL__);
  globalThis.__AGY_BG_POLL_INTERVAL__ = null;
}
const swPollInterval = setInterval(() => {
  pollAllMonitoredTabs().catch(() => {});
}, SW_POLL_INTERVAL_MS);
swPollInterval?.unref?.();
globalThis.__AGY_BG_POLL_INTERVAL__ = swPollInterval;
globalThis.__AGY_BG_STOP_POLLER__ = () => {
  if (globalThis.__AGY_BG_POLL_INTERVAL__) {
    clearInterval(globalThis.__AGY_BG_POLL_INTERVAL__);
    globalThis.__AGY_BG_POLL_INTERVAL__ = null;
  }
};

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === POLL_ALARM_NAME) {
    await pollAllMonitoredTabs();
    return;
  }

  if (alarm.name === BACKUP_ALARM_NAME) {
    const store = await readStore();
    const health = await queryBridgeHealth(store.bridgeUrl);
    if (!health.bridgeReachable || !health.bridgeStatus) return;
    const targetRepos = new Set();
    for (const cfg of Object.values(store.chats || {})) {
      if (cfg?.doDriveBackup && cfg?.boundRepo) targetRepos.add(cfg.boundRepo);
    }
    if (targetRepos.size === 0 && health.bridgeStatus.repos?.length) {
      targetRepos.add(health.bridgeStatus.repos[0].path);
    }
    for (const repo of targetRepos) {
      try {
        const res = await fetchBridge(store.bridgeUrl, '/bridge/drive-backup', {
          method: 'POST',
          timeoutMs: 120000,
          body: { repo, phaseLabel: 'scheduled-backup', incrementalOnly: true },
        });
        await appendLog({
          level: res.ok ? 'info' : 'error',
          code: res.ok ? 'SCHEDULED_BACKUP_OK' : 'ERR_DRIVE_BACKUP',
          message: res.ok
            ? `Backup agendado OK (${res.data?.copiedCount ?? 0} arquivos)`
            : res.data?.message || 'Backup agendado falhou',
        });
      } catch (err) {
        await appendLog({ level: 'error', code: 'ERR_DRIVE_BACKUP', message: err?.message || 'Backup agendado falhou' });
      }
    }
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    const type = msg?.type;

    if (type === 'CONTENT_INIT') {
      const tabId = sender?.tab?.id || null;
      if (tabId) {
        maybeMarkTabNonDiscardable(sender?.tab || tabId);
      }
      const store = await readStore();
      const chatId = resolveMessageChatId(msg, sender);
      const tabUrl = sender?.tab?.url || msg?.url || '';
      if (chatId && tabUrl && store.chats && Object.hasOwn(store.chats, chatId) && store.chats[chatId]?.lastUrl !== tabUrl) {
        await maybePersistChatLastUrl(chatId, tabUrl);
      }
      const health = await queryBridgeHealth(store.bridgeUrl, { light: true });
      const runtimes = await readRuntimes();
      return {
        ok: true,
        chatId,
        chatConfig: getChatConfigFromStore(store, chatId),
        theme: store.theme,
        customSelectors: parseCustomSelectors(store.customSelectors),
        tabRuntime: chatId && Object.hasOwn(runtimes, chatId) ? runtimes[chatId] : null,
        bridgeSummary: health.bridgeStatus || { ok: false },
      };
    }

    if (type === 'PERMISSION_STATE_CHANGED') {
      const store = await readStore();
      const chatId = resolveMessageChatId(msg, sender);
      if (!chatId) return { ok: false, reason: 'missing_chat_id' };
      const health = await queryBridgeHealth(store.bridgeUrl, { light: true });
      const rt = await updateTabRuntime(chatId, (prev) => ({
        ...prev,
        tabId: sender?.tab?.id || prev.tabId,
        pendingPermission: msg.pendingPermission || null,
      }));
      await maybeNotifyExtensionAlert(chatId, rt, store, health, sender?.tab?.title || '');
      await syncTabsForChat(chatId, store, health.bridgeStatus, rt);
      return { ok: true, tabRuntime: rt };
    }

    if (type === 'CONTENT_HEARTBEAT' || type === 'DISCONNECT_DETECTED') {
      const store = await readStore();
      const chatId = resolveMessageChatId(msg, sender);
      const tabId = sender?.tab?.id || null;
      const tabUrl = sender?.tab?.url || msg?.url || '';
      if (chatId && tabUrl && store.chats && Object.hasOwn(store.chats, chatId) && store.chats[chatId]?.lastUrl !== tabUrl) {
        await maybePersistChatLastUrl(chatId, tabUrl);
      }
      if (tabId) {
        maybeMarkTabNonDiscardable(sender?.tab || tabId);
      }
      const health = await queryBridgeHealth(store.bridgeUrl, { light: true });

      let rt = await applyTabStateToRuntime({
        chatId,
        tabId,
        isStreaming: Boolean(msg.isStreaming),
        userTypingActive: Boolean(msg.userTypingActive),
        selectorAudit: msg.selectorAudit || null,
        disconnectSignal: msg.disconnectSignal || null,
        latestTurnRole: msg.latestTurnRole,
        mentionedCycleIds: msg.mentionedCycleIds,
        mentionedConversationIds: msg.mentionedConversationIds,
        continueChipLabel: msg.continueChipLabel,
        awaitingUserDecisionCard: msg.awaitingUserDecisionCard,
        decisionCardReason: msg.decisionCardReason,
        pendingQuestion: msg.pendingQuestion,
        pendingPermission: msg.pendingPermission,
        store,
        health,
      });
      await maybeNotifyExtensionAlert(chatId, rt, store, health, sender?.tab?.title || '');

      if (type === 'DISCONNECT_DETECTED' && msg.disconnectSignal?.detected) {
        await appendLog({
          level: 'warn',
          code: 'GEMINI_DISCONNECT_SIGNAL',
          chatId,
          message: `Queda detectada (${msg.disconnectSignal.reason}: "${msg.disconnectSignal.matchedPhrase}")`,
        });
      }

      rt = await maybeRetryPendingNextPhase({
        chatId,
        tabId,
        rt,
        isStreaming: Boolean(msg.isStreaming),
        userTypingActive: Boolean(msg.userTypingActive),
        store,
        health,
      });

      if (chatId && tabId && (!msg.quiescencePending || msg.disconnectSignal?.detected)) {
        rt = await evaluateAndMaybeRecover({ chatId, tabId, store, health, runtime: rt });
      }
      return {
        ok: true,
        chatConfig: getChatConfigFromStore(store, chatId),
        theme: store.theme,
        tabRuntime: rt,
        bridgeSummary: health.bridgeStatus || { ok: false },
      };
    }

    if (type === 'TURN_SETTLED') {
      const chatId = resolveMessageChatId(msg, sender);
      const tabId = sender?.tab?.id || null;
      return processSettledTurn({
        chatId,
        tabId,
        url: sender?.tab?.url || msg?.url || '',
        text: msg.text || '',
        turnHash: msg.turnHash,
        forceRecheck: Boolean(msg.forceRecheck),
        selectorAudit: msg.selectorAudit || null,
        latestTurnRole: msg.latestTurnRole,
        mentionedCycleIds: msg.mentionedCycleIds,
        mentionedConversationIds: msg.mentionedConversationIds,
        continueChipLabel: msg.continueChipLabel,
        awaitingUserDecisionCard: Boolean(msg.awaitingUserDecisionCard),
        decisionCardReason: msg.decisionCardReason || '',
        pendingQuestion: msg.pendingQuestion,
        pendingPermission: msg.pendingPermission,
      });
    }

    if (type === 'HUD_ACTION') {
      const store = await readStore();
      const chatId = resolveMessageChatId(msg, sender);
      const tabId = sender?.tab?.id || null;
      const action = msg.action;

      if (action === 'toggleContinuous' && chatId) {
        let turnedOn = false;
        const updatedStore = await withStoreLock(async () => {
          const s = await readStore();
          const isNewChat = !s.chats || !Object.hasOwn(s.chats, chatId);
          const cur = getChatConfigFromStore(s, chatId);
          const nextContinuous = !cur.continuousMode;
          turnedOn = !cur.continuousMode && nextContinuous;
          const nextAutoReconnect =
            isNewChat && (nextContinuous || Boolean(String(cur.boundRepo || '').trim()))
              ? true
              : cur.autoReconnect;
          s.chats[chatId] = {
            ...cur,
            continuousMode: nextContinuous,
            autoReconnect: nextAutoReconnect,
            lastUrl: sender?.tab?.url || cur.lastUrl || '',
            updatedAt: new Date().toISOString(),
          };
          return writeStore(s);
        });
        const health = await queryBridgeHealth(updatedStore.bridgeUrl);
        const runtimes = await readRuntimes();
        const chatRt = chatId && Object.hasOwn(runtimes, chatId) ? runtimes[chatId] : null;
        const updatedChatCfg = getChatConfigFromStore(updatedStore, chatId);
        await updateBadge({
          bridgeReachable: health.bridgeReachable,
          bridgeNeedsRestart: health.bridgeNeedsRestart,
          activeChatConfig: updatedChatCfg,
          lastErrorCode: chatRt?.lastPipelineErrorCode || '',
        });
        await syncTabsForChat(chatId, updatedStore, health.bridgeStatus, chatRt);
        if (turnedOn) {
          await triggerContinuousCatchUp(chatId);
        }
        return { ok: true, chatConfig: updatedChatCfg };
      }

      if (action === 'reconnect' && tabId) {
        const health = await queryBridgeHealth(store.bridgeUrl);
        const runtimes = await readRuntimes();
        const curRt = chatId && Object.hasOwn(runtimes, chatId) ? runtimes[chatId] : null;
        const foundCycle = Logic.findRelevantCycle(health.bridgeStatus, getChatConfigFromStore(store, chatId), {
          allowUnboundSingle: true,
          tabRuntime: curRt,
          includeRecentTerminal: true,
        });
        const cycle =
          foundCycle && foundCycle.status !== 'approved' && foundCycle.status !== 'stopped' ? foundCycle : null;
        const prompt = Logic.buildRecoveryPrompt({ reason: 'manual_reconnect', cycle });
        const sent = await injectPromptIntoTab(tabId, prompt, 'manual_reconnect', { force: true });
        if (sent?.ok && sent?.sent && chatId) {
          const sentAt = Date.now();
          await updateTabRuntime(chatId, (prev) => ({
            ...prev,
            lastPromptSentAt: sentAt,
            lastPromptBaseTurnHash: prev.lastTurnHash || '',
          }));
        }
        return sent;
      }

      if (action === 'commit' || action === 'merge' || action === 'push' || action === 'drive') {
        const chatConfig = getChatConfigFromStore(store, chatId);
        const forceGit =
          action === 'drive'
            ? { doCommit: false, doMerge: false, doPush: false }
            : {
                doCommit: action === 'commit',
                doMerge: action === 'merge',
                doPush: action === 'push',
              };
        const pipeRes = await executeGitAndDriveForChat({
          store,
          chatId,
          chatConfig,
          phaseLabel: `HUD ${action}`,
          forceGit,
          forceDrive: action === 'drive',
        });
        await updateTabRuntime(chatId, (prev) => ({
          ...prev,
          lastPipelineErrorCode: pipeRes.ok ? '' : pipeRes.errorCode || '',
          lastPipelineSummary: pipeRes.ok ? `HUD ${action} OK` : pipeRes.message || '',
        }));
        return pipeRes;
      }

      if (action === 'clearError') {
        if (!chatId) {
          return { ok: false, message: 'Abra uma conversa do Gemini Web para limpar o alerta.' };
        }
        const clearedRt = await updateTabRuntime(chatId, (prev) => ({
          ...prev,
          lastPipelineErrorCode: '',
          lastPipelineSummary: '',
        }));
        const health = await queryBridgeHealth(store.bridgeUrl, { light: true });
        await updateBadge({
          bridgeReachable: health.bridgeReachable,
          bridgeNeedsRestart: health.bridgeNeedsRestart,
          activeChatConfig: getChatConfigFromStore(store, chatId),
          lastErrorCode: '',
        });
        await syncTabsForChat(chatId, store, health.bridgeStatus, clearedRt);
        return { ok: true, cleared: true, tabRuntime: clearedRt };
      }

      if (action === 'copyDiagnostic') {
        const snap = await buildPopupSnapshot(tabId);
        return { ok: true, diagnosticReport: snap.diagnosticReport };
      }
      return { ok: false, message: 'Unknown HUD action.' };
    }

    if (type === 'POPUP_GET_STATE') {
      return await buildPopupSnapshot(msg.activeTabId || null);
    }

    if (type === 'POPUP_SAVE_CHAT_CONFIG') {
      const chatId = msg.chatId;
      if (!chatId) return { ok: false, message: 'Abra uma conversa do Gemini Web para vincular.' };
      let tabUrlForChat = '';
      try {
        let tab = msg.activeTabId && typeof chrome.tabs?.get === 'function' ? await chrome.tabs.get(msg.activeTabId).catch(() => null) : null;
        if (!tab) {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
          tab = active || null;
        }
        if (tab?.url && Logic.extractGeminiChatId(tab.url) === chatId) {
          tabUrlForChat = tab.url;
        }
      } catch {
        // ignore tab lookup failures
      }
      let turnedOn = false;
      let boundRepoChanged = false;
      const updatedStore = await withStoreLock(async () => {
        const s = await readStore();
        const isNewChat = !s.chats || !Object.hasOwn(s.chats, chatId);
        const cur = getChatConfigFromStore(s, chatId);
        const patch = msg.patch || {};
        const merged = {
          ...cur,
          ...patch,
          lastUrl: patch.lastUrl || tabUrlForChat || cur.lastUrl || '',
          updatedAt: new Date().toISOString(),
        };
        turnedOn = !cur.continuousMode && Boolean(merged.continuousMode);
        boundRepoChanged =
          Object.hasOwn(patch, 'boundRepo') &&
          normRepoPath(cur.boundRepo) !== normRepoPath(merged.boundRepo);
        const isEnabling = Boolean(merged.continuousMode) || Boolean(String(merged.boundRepo || '').trim());
        if (isNewChat && isEnabling && patch.autoReconnect !== false) {
          merged.autoReconnect = true;
        }
        s.chats[chatId] = merged;
        return writeStore(s);
      });
      if (boundRepoChanged) {
        await withRuntimeLock(async () => {
          const runtimes = await readRuntimes();
          if (
            Object.hasOwn(runtimes, chatId) &&
            (runtimes[chatId]?.lastPipelineErrorCode || runtimes[chatId]?.lastPipelineSummary)
          ) {
            runtimes[chatId] = {
              ...runtimes[chatId],
              lastPipelineErrorCode: '',
              lastPipelineSummary: '',
            };
            await writeRuntimes(runtimes);
          }
        });
      }
      const snap = await buildPopupSnapshot(msg.activeTabId || null);
      await syncTabsForChat(chatId, updatedStore, snap.bridgeStatus, snap.activeTabRuntime);
      if (turnedOn) {
        await triggerContinuousCatchUp(chatId);
      }
      return snap;
    }

    if (type === 'POPUP_SAVE_BG_POLICY') {
      const patch = msg.policy && typeof msg.policy === 'object' ? msg.policy : msg;
      await withStoreLock(async () => {
        const s = await readStore();
        const cur = { ...Logic.DEFAULT_BACKGROUND_POLICY, ...(s.backgroundPolicy || {}) };
        if (typeof patch.autoReopenClosedChats === 'boolean') cur.autoReopenClosedChats = patch.autoReopenClosedChats;
        if (typeof patch.microWakeHiddenTabs === 'boolean') cur.microWakeHiddenTabs = patch.microWakeHiddenTabs;
        if (typeof patch.useWorkerWindow === 'boolean') cur.useWorkerWindow = patch.useWorkerWindow;
        s.backgroundPolicy = cur;
        return writeStore(s);
      });
      return await buildPopupSnapshot(msg.activeTabId || null);
    }

    if (type === 'POPUP_MOVE_TO_WORKER_WINDOW') {
      return withReopenLock(async () => {
        const store = await readStore();
        const targetIds = new Set();
        for (const [cid, cfg] of Object.entries(store.chats || {})) {
          if (cfg?.continuousMode && Logic.buildGeminiChatUrl(cid, cfg.lastUrl || '')) {
            targetIds.add(cid);
          }
        }
        if (
          msg.activeChatId &&
          store.chats &&
          Object.hasOwn(store.chats, msg.activeChatId) &&
          Logic.buildGeminiChatUrl(msg.activeChatId, store.chats[msg.activeChatId]?.lastUrl || '')
        ) {
          targetIds.add(msg.activeChatId);
        }
        if (targetIds.size === 0) {
          return {
            ok: false,
            message: 'Ative o Modo Contínuo em pelo menos um chat antes de mover para a Janela Worker.',
            snapshot: await buildPopupSnapshot(msg.activeTabId || null),
          };
        }

        const geminiTabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] }).catch(() => []);
        const openTabByChat = new Map();
        for (const t of geminiTabs) {
          const cid = getTabChatId(t);
          if (cid && !openTabByChat.has(cid)) {
            openTabByChat.set(cid, t);
          }
        }

        const openTargets = [];
        const closedTargets = [];
        for (const cid of targetIds) {
          const cfg = store.chats[cid] || {};
          const openTab = openTabByChat.get(cid);
          if (openTab?.id) {
            openTargets.push({ cid, tab: openTab, cfg });
          } else {
            const url = Logic.buildGeminiChatUrl(cid, cfg.lastUrl || '');
            if (url) closedTargets.push({ cid, url, cfg });
          }
        }

        let workerWindowId = await resolveLiveWorkerWindowId({
          ...store,
          backgroundPolicy: { ...store.backgroundPolicy, useWorkerWindow: true },
        });
        let movedCount = 0;
        let openedCount = 0;

        if (workerWindowId == null && typeof chrome.windows?.create === 'function') {
          if (closedTargets.length > 0) {
            const first = closedTargets.shift();
            const win = await chrome.windows.create({
              url: first.url,
              type: 'normal',
              width: 980,
              height: 760,
              focused: false,
            });
            workerWindowId = win?.id ?? null;
            if (workerWindowId != null) {
              openedCount += 1;
              const createdTabId = win?.tabs?.[0]?.id;
              if (createdTabId) maybeMarkTabNonDiscardable(createdTabId);
            }
          } else if (openTargets.length > 0) {
            const first = openTargets.shift();
            const win = await chrome.windows.create({
              tabId: first.tab.id,
              type: 'normal',
              width: 980,
              height: 760,
              focused: false,
            });
            workerWindowId = win?.id ?? null;
            if (workerWindowId != null) {
              movedCount += 1;
              maybeMarkTabNonDiscardable(first.tab);
            }
          }
        }

        if (workerWindowId != null) {
          for (const item of openTargets) {
            if (item.tab.windowId !== workerWindowId && typeof chrome.tabs?.move === 'function') {
              const moved = await chrome.tabs.move(item.tab.id, { windowId: workerWindowId, index: -1 }).catch(() => null);
              if (moved) movedCount += 1;
            }
            maybeMarkTabNonDiscardable(item.tab);
          }
          for (const item of closedTargets) {
            if (typeof chrome.tabs?.create === 'function') {
              const created = await chrome.tabs
                .create({ windowId: workerWindowId, url: item.url, active: false })
                .catch(() => null);
              if (created) {
                openedCount += 1;
                if (created.id) maybeMarkTabNonDiscardable(created);
              }
            }
          }
        }

        await withStoreLock(async () => {
          const s = await readStore();
          s.backgroundPolicy = {
            ...Logic.DEFAULT_BACKGROUND_POLICY,
            ...(s.backgroundPolicy || {}),
            useWorkerWindow: workerWindowId != null,
            workerWindowId,
          };
          return writeStore(s);
        });
        await appendLog({
          level: 'info',
          code: 'WORKER_WINDOW_READY',
          message: `Janela Worker pronta (windowId=${workerWindowId ?? 'none'}, movidas=${movedCount}, abertas=${openedCount})`,
        });
        return {
          ok: workerWindowId != null,
          movedCount,
          openedCount,
          windowId: workerWindowId,
          snapshot: await buildPopupSnapshot(msg.activeTabId || null),
        };
      });
    }

    if (type === 'POPUP_REOPEN_CLOSED_NOW') {
      const store = await readStore();
      const health = await queryBridgeHealth(store.bridgeUrl, { light: true });
      const tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] }).catch(() => []);
      const reopenedCount = await ensureMonitoredChatsOpen(store, health, tabs, { bypassCooldown: true });
      return {
        ok: true,
        reopenedCount,
        snapshot: await buildPopupSnapshot(msg.activeTabId || null),
      };
    }

    if (type === 'POPUP_OPEN_SAVED_CHAT') {
      const store = await readStore();
      const chatId = msg.chatId;
      const cfg = getChatConfigFromStore(store, chatId);
      const url = Logic.buildGeminiChatUrl(chatId, cfg.lastUrl || '');
      if (!url) {
        return { ok: false, message: 'ChatId inválido para abertura.', snapshot: await buildPopupSnapshot(msg.activeTabId || null) };
      }
      const tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] }).catch(() => []);
      const existing = tabs.find((t) => getTabChatId(t) === chatId);
      if (existing?.id) {
        if (existing.windowId != null) {
          await chrome.windows?.update?.(existing.windowId, { focused: true }).catch(() => {});
        }
        await chrome.tabs.update(existing.id, { active: true }).catch(() => {});
      } else if (typeof chrome.tabs?.create === 'function') {
        const created = await chrome.tabs.create({ url, active: true }).catch(() => null);
        if (created?.id) maybeMarkTabNonDiscardable(created);
      }
      return { ok: true, snapshot: await buildPopupSnapshot(msg.activeTabId || null) };
    }

    if (type === 'POPUP_DELETE_CHAT') {
      const chatId = msg.chatId;
      if (chatId) {
        reopenCooldownMap.delete(chatId);
        swTurnObservation.delete(chatId);
        await withStoreLock(async () => {
          const s = await readStore();
          delete s.chats[chatId];
          return writeStore(s);
        });
        await withRuntimeLock(async () => {
          const runtimes = await readRuntimes();
          if (Object.hasOwn(runtimes, chatId)) {
            delete runtimes[chatId];
            await writeRuntimes(runtimes);
          }
        });
      }
      return await buildPopupSnapshot(msg.activeTabId || null);
    }

    if (type === 'POPUP_SAVE_SETTINGS') {
      let urlError = '';
      const updatedStore = await withStoreLock(async () => {
        const s = await readStore();
        if (msg.bridgeUrl !== undefined) {
          const sanitized = Logic.sanitizeBridgeUrl(msg.bridgeUrl);
          if (!sanitized) {
            urlError = 'URL inválida: use apenas loopback http://127.0.0.1, http://localhost ou http://[::1].';
          } else {
            s.bridgeUrl = sanitized;
            resolvedBridgeBases.clear();
          }
        }
        if (msg.theme === 'dark' || msg.theme === 'light') {
          s.theme = msg.theme;
        }
        if (msg.customSelectors && typeof msg.customSelectors === 'object') {
          s.customSelectors = { ...s.customSelectors, ...msg.customSelectors };
        }
        return writeStore(s);
      });
      const snap = await buildPopupSnapshot(msg.activeTabId || null);
      if (snap.activeChatId) {
        await syncTabsForChat(snap.activeChatId, updatedStore, snap.bridgeStatus, snap.activeTabRuntime);
      }
      return urlError ? { ...snap, ok: false, message: urlError } : snap;
    }

    if (type === 'POPUP_SAVE_BRIDGE_CONFIG') {
      const store = await readStore();
      let res;
      try {
        res = await fetchBridge(store.bridgeUrl, '/bridge/config', {
          method: 'POST',
          body: msg.configPatch || {},
        });
      } catch (err) {
        res = { ok: false, status: 0, data: null, message: err?.message || 'Bridge offline' };
        await appendLog({ level: 'error', code: 'ERR_BRIDGE_OFFLINE', message: res.message });
      }
      if (res.ok && res.data?.config) {
        await syncBackupAlarm(res.data.config.backupScheduleMinutes);
      }
      const snap = await buildPopupSnapshot(msg.activeTabId || null);
      return { ...snap, saveConfigResult: res };
    }

    if (type === 'POPUP_RUN_GIT_PIPELINE') {
      const store = await readStore();
      let res;
      try {
        res = await fetchBridge(store.bridgeUrl, '/bridge/git-pipeline', {
          method: 'POST',
          timeoutMs: 60000,
          body: msg.payload || {},
        });
      } catch (err) {
        await appendLog({ level: 'error', code: 'ERR_BRIDGE_OFFLINE', chatId: msg.chatId || '', message: err?.message || 'Bridge offline' });
        if (msg.chatId) {
          await updateTabRuntime(msg.chatId, (prev) => ({ ...prev, lastPipelineErrorCode: 'ERR_BRIDGE_OFFLINE' }));
        }
        return { ok: false, status: 0, message: err?.message || 'Bridge offline', snapshot: await buildPopupSnapshot(msg.activeTabId || null) };
      }
      const errCode = res.ok && res.data?.ok ? '' : mapPipelineErrorCode('git', res.status, res.data);
      await appendLog({
        level: res.ok && res.data?.ok ? 'info' : 'error',
        code: res.ok && res.data?.ok ? 'GIT_PIPELINE_OK' : errCode,
        chatId: msg.chatId || '',
        message: res.ok && res.data?.ok ? `Git OK (${res.data.repoName})` : res.data?.message || 'Git falhou',
        detail: res.data?.stderr || '',
      });
      if (msg.chatId) {
        await updateTabRuntime(msg.chatId, (prev) => ({ ...prev, lastPipelineErrorCode: errCode }));
      }
      return { ok: Boolean(res.ok && res.data?.ok), status: res.status, data: res.data, snapshot: await buildPopupSnapshot(msg.activeTabId || null) };
    }

    if (type === 'POPUP_RUN_DRIVE_BACKUP') {
      const store = await readStore();
      let res;
      try {
        res = await fetchBridge(store.bridgeUrl, '/bridge/drive-backup', {
          method: 'POST',
          timeoutMs: 120000,
          body: msg.payload || {},
        });
      } catch (err) {
        await appendLog({ level: 'error', code: 'ERR_BRIDGE_OFFLINE', chatId: msg.chatId || '', message: err?.message || 'Bridge offline' });
        if (msg.chatId) {
          await updateTabRuntime(msg.chatId, (prev) => ({ ...prev, lastPipelineErrorCode: 'ERR_BRIDGE_OFFLINE' }));
        }
        return { ok: false, status: 0, message: err?.message || 'Bridge offline', snapshot: await buildPopupSnapshot(msg.activeTabId || null) };
      }
      const errCode = res.ok && res.data?.ok ? '' : 'ERR_DRIVE_BACKUP';
      await appendLog({
        level: res.ok && res.data?.ok ? 'info' : 'error',
        code: res.ok && res.data?.ok ? 'DRIVE_BACKUP_OK' : errCode,
        chatId: msg.chatId || '',
        message: res.ok && res.data?.ok
          ? `Drive Backup OK (${res.data.copiedCount} copiados)`
          : res.data?.message || 'Drive Backup falhou',
      });
      if (msg.chatId) {
        await updateTabRuntime(msg.chatId, (prev) => ({ ...prev, lastPipelineErrorCode: errCode }));
      }
      return { ok: Boolean(res.ok && res.data?.ok), status: res.status, data: res.data, snapshot: await buildPopupSnapshot(msg.activeTabId || null) };
    }

    if (type === 'POPUP_RUN_PHASE_PIPELINE') {
      const store = await readStore();
      const chatId = msg.chatId;
      const chatConfig = getChatConfigFromStore(store, chatId);
      const pipeRes = await executeGitAndDriveForChat({ store, chatId, chatConfig, phaseLabel: msg.phaseLabel || 'Execução manual' });
      if (chatId) {
        await updateTabRuntime(chatId, (prev) => ({
          ...prev,
          lastPipelineErrorCode: pipeRes.ok ? '' : pipeRes.errorCode || '',
        }));
      }
      return { ...pipeRes, snapshot: await buildPopupSnapshot(msg.activeTabId || null) };
    }

    if (type === 'POPUP_TRIGGER_RECONNECT') {
      const store = await readStore();
      const health = await queryBridgeHealth(store.bridgeUrl);
      const runtimes = await readRuntimes();
      const curRt = msg.chatId && Object.hasOwn(runtimes, msg.chatId) ? runtimes[msg.chatId] : null;
      const foundCycle = Logic.findRelevantCycle(health.bridgeStatus, getChatConfigFromStore(store, msg.chatId), {
        allowUnboundSingle: true,
        tabRuntime: curRt,
        includeRecentTerminal: true,
      });
      const cycle =
        foundCycle && foundCycle.status !== 'approved' && foundCycle.status !== 'stopped' ? foundCycle : null;
      const prompt = Logic.buildRecoveryPrompt({ reason: 'manual_reconnect', cycle });
      const sent = msg.tabId ? await injectPromptIntoTab(msg.tabId, prompt, 'manual_reconnect', { force: true }) : { ok: false, reason: 'no_tab' };
      if (sent?.ok && sent?.sent && msg.chatId) {
        const sentAt = Date.now();
        await updateTabRuntime(msg.chatId, (prev) => ({
          ...prev,
          lastPromptSentAt: sentAt,
          lastPromptBaseTurnHash: prev.lastTurnHash || '',
        }));
      }
      return { ...sent, snapshot: await buildPopupSnapshot(msg.activeTabId || msg.tabId || null) };
    }

    if (type === 'POPUP_TEST_SELECTORS') {
      if (!msg.tabId) return { ok: false, message: 'Nenhuma aba do Gemini ativa.' };
      try {
        const res = await chrome.tabs.sendMessage(msg.tabId, { type: 'RUN_SELECTOR_AUDIT' });
        if (res?.selectorAudit && msg.chatId) {
          await updateTabRuntime(msg.chatId, (prev) => ({ ...prev, selectorAudit: res.selectorAudit }));
        }
        return { ok: true, selectorAudit: res?.selectorAudit || null, snapshot: await buildPopupSnapshot(msg.tabId) };
      } catch (err) {
        return { ok: false, message: err?.message || 'Content script inacessível nesta aba.' };
      }
    }

    if (type === 'POPUP_OPEN_SIDE_PANEL') {
      if (chrome.sidePanel?.open && msg.windowId) {
        await chrome.sidePanel.open({ windowId: msg.windowId });
        return { ok: true };
      }
      return { ok: false, message: 'Side Panel API indisponível.' };
    }

    if (type === 'POPUP_CLEAR_LOGS') {
      await withStoreLock(async () => {
        const s = await readStore();
        s.logs = [];
        return writeStore(s);
      });
      return await buildPopupSnapshot(msg.activeTabId || null);
    }

    return { ok: false, message: `Unknown message type: ${type}` };
  })()
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ ok: false, message: err?.message || String(err) }));

  return true;
});

globalThis.__AGY_BG_TEST__ = {
  CLIENT_INSTANCE_ID,
  pushExtensionTabState,
  acquireExtensionDispatchLease,
  evaluateAndMaybeRecover,
  maybeRetryPendingNextPhase,
  processSettledTurn,
  pollAllMonitoredTabs,
  resetCoordinationState() {
    lastTabStatePushAt = 0;
    lastTabStateFingerprint = '';
  },
};
