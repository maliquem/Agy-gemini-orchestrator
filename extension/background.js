import './logic.js';

const Logic = globalThis.AgyBridgeLogic;
const STORE_KEY = 'agy_bridge_store_v1';
const RUNTIME_KEY = 'agy_bridge_runtime_v1';
const MAX_LOGS = 80;
const MAX_RUNTIMES = 50;
const PENDING_NEXT_PHASE_TTL_MS = 5 * 60_000;
const POLL_ALARM_NAME = 'agy_bridge_poll';
const BACKUP_ALARM_NAME = 'agy_drive_backup_schedule';

const DEFAULT_STORE = {
  bridgeUrl: Logic.DEFAULT_BRIDGE_URL,
  theme: 'dark',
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
const activePipelines = new Set();
const activeRecoveries = new Set();
const activePendingDispatches = new Set();
const inFlightHealth = new Map();
const resolvedBridgeBases = new Map();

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
    chats: raw.chats && typeof raw.chats === 'object' ? raw.chats : {},
    customSelectors: { ...DEFAULT_STORE.customSelectors, ...(raw.customSelectors || {}) },
    logs: Array.isArray(raw.logs) ? raw.logs.slice(-MAX_LOGS) : [],
  };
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

async function syncTabsForChat(chatId, store, bridgeStatus, runtime) {
  if (!chatId) return;
  try {
    const tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
    const chatConfig = getChatConfigFromStore(store, chatId);
    const customSelectors = parseCustomSelectors(store.customSelectors);
    for (const tab of tabs) {
      if (!tab.id) continue;
      if (Logic.extractGeminiChatId(tab.url || '') !== chatId) continue;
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
                repos: bridgeStatus.repos || [],
                server: bridgeStatus.server || null,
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
      if (Logic.extractGeminiChatId(tab.url || '') !== chatId) continue;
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

async function ensureWatchdogAndOpenTabs({ injectContent = false } = {}) {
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
      chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
      if (injectContent && chrome.scripting?.executeScript) {
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['logic.js', 'content.js'] });
          const cid = Logic.extractGeminiChatId(tab.url || '');
          if (cid && store && getChatConfigFromStore(store, cid).continuousMode) {
            setTimeout(() => {
              Promise.resolve(chrome.tabs.sendMessage(tab.id, { type: 'RECHECK_LATEST_TURN' })).catch(() => {});
            }, 300);
          }
        } catch {
          // ignore per-tab injection errors
        }
      }
    }
  } catch {
    // ignore tab query/injection errors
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

async function injectPromptIntoTab(tabId, prompt, reason, { force = false } = {}) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      type: 'INJECT_AND_SEND',
      prompt,
      reason,
      force,
    });
    return res || { ok: false, reason: 'no_response' };
  } catch (err) {
    return { ok: false, reason: err?.message || 'tab_unreachable' };
  }
}

async function updateTabRuntime(chatId, updater) {
  if (!chatId) return null;
  return withRuntimeLock(async () => {
    const runtimes = await readRuntimes();
    const existing = Object.hasOwn(runtimes, chatId) ? runtimes[chatId] : null;
    const prev = existing || {
      chatId,
      isStreaming: false,
      userTypingActive: false,
      lastTurnHash: '',
      lastAutoDispatchedTurnHash: '',
      lastTurnClassification: null,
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
    };
    const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
    runtimes[chatId] = next;
    const keys = Object.keys(runtimes);
    if (keys.length > MAX_RUNTIMES) {
      keys.sort((a, b) => {
        const ra = runtimes[a] || {};
        const rb = runtimes[b] || {};
        const ta = Math.max(ra.lastTurnSettledAt || 0, ra.lastStreamEndAt || 0, ra.lastAutoRecoveryAt || 0);
        const tb = Math.max(rb.lastTurnSettledAt || 0, rb.lastStreamEndAt || 0, rb.lastAutoRecoveryAt || 0);
        return ta - tb;
      });
      for (const oldKey of keys.slice(0, keys.length - MAX_RUNTIMES)) {
        if (oldKey !== chatId) delete runtimes[oldKey];
      }
    }
    await writeRuntimes(runtimes);
    return next;
  });
}

async function evaluateAndMaybeRecover({ chatId, tabId, store, health, runtime }) {
  if (!chatId || !tabId || !health.bridgeReachable || !health.bridgeStatus) return;
  if (activeRecoveries.has(chatId)) return;
  activeRecoveries.add(chatId);
  try {
    const latestRuntime = (await readRuntimes())[chatId] || runtime;
    const chatConfig = getChatConfigFromStore(store, chatId);
    const decision = Logic.evaluateStallAndRecovery({
      bridgeStatus: health.bridgeStatus,
      chatConfig,
      tabRuntime: latestRuntime,
      nowMs: Date.now(),
    });
    if (!decision.shouldRecover) return;

    const prompt = Logic.buildRecoveryPrompt({ reason: decision.reason, cycle: decision.cycle });
    const sent = await injectPromptIntoTab(tabId, prompt, decision.reason);
    if (sent?.ok && sent?.sent) {
      const nextRt = await updateTabRuntime(chatId, (prev) => ({
        ...prev,
        consecutiveAutoRecoveries: (prev.consecutiveAutoRecoveries || 0) + 1,
        lastAutoRecoveryAt: Date.now(),
        lastRecoveredCycleStamp: decision.cycle
          ? `${decision.cycle.id}@${decision.cycle.updatedAt || ''}`
          : (prev.lastRecoveredCycleStamp || ''),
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
    }
  } finally {
    activeRecoveries.delete(chatId);
  }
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

  const activeChatId = activeTab?.url ? Logic.extractGeminiChatId(activeTab.url) : null;
  const activeChatConfig = getChatConfigFromStore(store, activeChatId);
  const activeTabRuntime = activeChatId && Object.hasOwn(runtimes, activeChatId) ? runtimes[activeChatId] : null;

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
    activeChatConfig,
    activeTabRuntime,
    diagnosticReport,
  };
}

chrome.runtime.onInstalled.addListener(() => {
  ensureWatchdogAndOpenTabs({ injectContent: true });
});

chrome.runtime.onStartup.addListener(() => {
  ensureWatchdogAndOpenTabs({ injectContent: true });
});

ensureWatchdogAndOpenTabs({ injectContent: false });

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === POLL_ALARM_NAME) {
    const store = await readStore();
    const health = await queryBridgeHealth(store.bridgeUrl, { light: true });
    if (!health.bridgeReachable) return;
    const runtimes = await readRuntimes();
    const tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
    for (const tab of tabs) {
      if (!tab.id) continue;
      const chatId = Logic.extractGeminiChatId(tab.url || '');
      if (!chatId) continue;
      const rt = Object.hasOwn(runtimes, chatId) ? runtimes[chatId] : null;
      if (!rt) continue;
      await evaluateAndMaybeRecover({ chatId, tabId: tab.id, store, health, runtime: rt });
    }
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
        chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
      }
      const store = await readStore();
      const chatId = resolveMessageChatId(msg, sender);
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

    if (type === 'CONTENT_HEARTBEAT' || type === 'DISCONNECT_DETECTED') {
      const store = await readStore();
      const chatId = resolveMessageChatId(msg, sender);
      const tabId = sender?.tab?.id || null;
      if (tabId) {
        chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
      }
      const health = await queryBridgeHealth(store.bridgeUrl, { light: true });

      let rt = await updateTabRuntime(chatId, (prev) => {
        const wasStreaming = Boolean(prev.isStreaming);
        const nowStreaming = Boolean(msg.isStreaming);
        const streamEnded = wasStreaming && !nowStreaming;
        const trackedCycle = health.bridgeReachable && health.bridgeStatus
          ? Logic.findRelevantCycle(health.bridgeStatus, getChatConfigFromStore(store, chatId))
          : null;
        return {
          ...prev,
          tabId,
          isStreaming: nowStreaming,
          userTypingActive: Boolean(msg.userTypingActive),
          selectorAudit: msg.selectorAudit || prev.selectorAudit,
          disconnectSignal: msg.disconnectSignal?.detected ? msg.disconnectSignal : null,
          lastStreamEndAt: streamEnded ? Date.now() : prev.lastStreamEndAt,
          trackedCycleId: health.bridgeReachable && health.bridgeStatus ? (trackedCycle?.id || null) : prev.trackedCycleId,
        };
      });

      if (type === 'DISCONNECT_DETECTED' && msg.disconnectSignal?.detected) {
        await appendLog({
          level: 'warn',
          code: 'GEMINI_DISCONNECT_SIGNAL',
          chatId,
          message: `Queda detectada (${msg.disconnectSignal.reason}: "${msg.disconnectSignal.matchedPhrase}")`,
        });
      }

      if (
        chatId &&
        tabId &&
        rt?.pendingNextPhasePrompt &&
        !msg.isStreaming &&
        !msg.userTypingActive &&
        !activePendingDispatches.has(chatId)
      ) {
        const pending = rt.pendingNextPhasePrompt;
        const isExpired = Date.now() - (pending.createdAt || 0) > PENDING_NEXT_PHASE_TTL_MS;
        const isStaleTurn = Boolean(pending.turnHash && rt.lastTurnHash && pending.turnHash !== rt.lastTurnHash);
        if (isExpired || isStaleTurn) {
          rt = await updateTabRuntime(chatId, (prev) => ({ ...prev, pendingNextPhasePrompt: null }));
        } else {
          activePendingDispatches.add(chatId);
          try {
            const retried = await injectPromptIntoTab(tabId, pending.prompt, 'phase_handoff_retry');
            if (retried?.ok && retried?.sent) {
              rt = await updateTabRuntime(chatId, (prev) => ({
                ...prev,
                pendingNextPhasePrompt: null,
                lastAutoDispatchedTurnHash: pending.turnHash || prev.lastTurnHash || prev.lastAutoDispatchedTurnHash || '',
              }));
              await appendLog({
                level: 'info',
                code: 'NEXT_PHASE_DISPATCHED',
                chatId,
                message: `Avanço automático reenviado (${pending.phaseLabel || 'Fase'} -> Fase ${pending.nextPhase || 'próxima'})`,
              });
            }
          } finally {
            activePendingDispatches.delete(chatId);
          }
        }
      }

      if (chatId && tabId) {
        await evaluateAndMaybeRecover({ chatId, tabId, store, health, runtime: rt });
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
      const store = await readStore();
      const chatId = resolveMessageChatId(msg, sender);
      const tabId = sender?.tab?.id || null;
      if (!chatId) return { ok: false, reason: 'missing_chat_id' };

      const classification = Logic.classifyAssistantTurn(msg.text || '');
      const forceRecheck = Boolean(msg.forceRecheck);
      let deduplicated = false;
      let rt = await updateTabRuntime(chatId, (prev) => {
        const alreadyAutoDispatched = Boolean(
          (prev.lastAutoDispatchedTurnHash && prev.lastAutoDispatchedTurnHash === msg.turnHash) ||
            (prev.pendingNextPhasePrompt?.turnHash && prev.pendingNextPhasePrompt.turnHash === msg.turnHash),
        );
        if (prev.lastTurnHash === msg.turnHash && !(forceRecheck && !alreadyAutoDispatched)) {
          deduplicated = true;
          return prev;
        }
        return {
          ...prev,
          tabId,
          isStreaming: false,
          lastTurnHash: msg.turnHash,
          lastTurnClassification: classification,
          lastTurnSettledAt: Date.now(),
          disconnectSignal: null,
          consecutiveAutoRecoveries: 0,
          lastRecoveredCycleStamp: prev.lastRecoveredCycleStamp || '',
          selectorAudit: msg.selectorAudit || prev.selectorAudit,
        };
      });
      if (deduplicated) {
        return { ok: true, deduplicated: true };
      }

      const chatConfig = getChatConfigFromStore(store, chatId);
      const health = await queryBridgeHealth(store.bridgeUrl, { light: true });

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
          const pipeRes = await executeGitAndDriveForChat({ store, chatId, chatConfig, phaseLabel, isAutoHandoff: true });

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
            await syncTabsForChat(chatId, store, health.bridgeStatus, rt);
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
            const injected = await injectPromptIntoTab(tabId, prompt, 'phase_handoff');
            if (injected.ok) {
              rt = await updateTabRuntime(chatId, (prev) => ({
                ...prev,
                pendingNextPhasePrompt: null,
                lastAutoDispatchedTurnHash: msg.turnHash,
              }));
            } else {
              rt = await updateTabRuntime(chatId, (prev) => ({
                ...prev,
                pendingNextPhasePrompt: {
                  prompt,
                  phaseLabel,
                  nextPhase: classification.nextPhase || null,
                  turnHash: msg.turnHash,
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
          } else if (classification.kind === 'ALL_COMPLETE') {
            rt = await updateTabRuntime(chatId, (prev) => ({
              ...prev,
              lastAutoDispatchedTurnHash: msg.turnHash,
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

      await syncTabsForChat(chatId, store, health.bridgeStatus, rt);
      return { ok: true, classification };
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
        const chatRt = runtimes[chatId] || null;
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
        const cycle = Logic.findRelevantCycle(health.bridgeStatus, getChatConfigFromStore(store, chatId), {
          allowUnboundSingle: true,
        });
        const prompt = Logic.buildRecoveryPrompt({ reason: 'manual_reconnect', cycle });
        return await injectPromptIntoTab(tabId, prompt, 'manual_reconnect', { force: true });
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
      let turnedOn = false;
      const updatedStore = await withStoreLock(async () => {
        const s = await readStore();
        const isNewChat = !s.chats || !Object.hasOwn(s.chats, chatId);
        const cur = getChatConfigFromStore(s, chatId);
        const patch = msg.patch || {};
        const merged = {
          ...cur,
          ...patch,
          updatedAt: new Date().toISOString(),
        };
        turnedOn = !cur.continuousMode && Boolean(merged.continuousMode);
        const isEnabling = Boolean(merged.continuousMode) || Boolean(String(merged.boundRepo || '').trim());
        if (isNewChat && isEnabling && patch.autoReconnect !== false) {
          merged.autoReconnect = true;
        }
        s.chats[chatId] = merged;
        return writeStore(s);
      });
      const snap = await buildPopupSnapshot(msg.activeTabId || null);
      await syncTabsForChat(chatId, updatedStore, snap.bridgeStatus, snap.activeTabRuntime);
      if (turnedOn) {
        await triggerContinuousCatchUp(chatId);
      }
      return snap;
    }

    if (type === 'POPUP_DELETE_CHAT') {
      const chatId = msg.chatId;
      if (chatId) {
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
      const cycle = Logic.findRelevantCycle(health.bridgeStatus, getChatConfigFromStore(store, msg.chatId), {
        allowUnboundSingle: true,
      });
      const prompt = Logic.buildRecoveryPrompt({ reason: 'manual_reconnect', cycle });
      const sent = msg.tabId ? await injectPromptIntoTab(msg.tabId, prompt, 'manual_reconnect', { force: true }) : { ok: false, reason: 'no_tab' };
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
