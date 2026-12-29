import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveLiveAllowedRepos } from './config.mjs';
import { createDriveService } from './gdrive.mjs';
import { formatRepoBrainCompactSnippet } from './repo_brain.mjs';
import { TERMINAL_STATUSES, appendToolkitActivity, readJsonSafe, writeJsonAtomic } from './store.mjs';
import {
  SECRET_FILE_RE,
  SKIP_DIRS,
  getGitSnapshot,
  listAllowedReposInfo,
  redactSecrets,
  resolveAllowedRepo,
} from './workspace.mjs';

const execFileAsync = promisify(execFile);

export const BRIDGE_VERSION = '1.0.0';

const PROXY_FORBIDDEN_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'cf-connecting-ip',
  'true-client-ip',
  'x-real-ip',
];

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const CHROME_EXT_ORIGIN_RE = /^(?:chrome-extension|edge-extension):\/\/[a-p0-9-]{16,64}$/i;
const TAURI_ORIGIN_RE = /^(?:tauri:\/\/localhost|https?:\/\/tauri\.localhost)(?::\d+)?$/i;
const SAFE_REMOTE_HOST_RE = /^[a-z0-9.\-:\[\]]+$/i;
const SAFE_GIT_REF_RE = /^(?!-)(?!.*\.\.)(?!.*[\x00-\x1f\x7f ~^:?*\[\\])[^\s]+$/;
const SMALL_HASH_THRESHOLD_BYTES = 64 * 1024 * 1024;
const PARTIAL_HASH_CHUNK_BYTES = 64 * 1024;
const SSE_BACKPRESSURE_LIMIT_BYTES = 64 * 1024;
const MAX_VISUAL_ARTIFACTS = 4;
const MAX_VISUAL_ARTIFACT_BYTES = 16 * 1024 * 1024;
const VISUAL_ARTIFACT_STATUS_CACHE_TTL_MS = 5_000;
const VISUAL_ARTIFACT_STATUS_CACHE_MAX = 64;
const visualArtifactStatusCache = new Map();
const VISUAL_ARTIFACT_MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
});
const activeGitPipelines = new Set();
const activeDriveBackups = new Set();
const DRIVE_CANDIDATES_TTL_MS = 300_000;
const REPOS_INFO_TTL_MS = 30_000;
const MAX_TAB_STATE_DATA_DIRS = 32;
const MAX_TABS_PER_SOURCE = 64;
const CLIENT_COORDINATION_TTL_MS = 25_000;
const MAX_DISPATCH_LEASES = 256;
const driveCandidatesCache = { key: 'drive', ts: 0, value: [], inFlight: null, epoch: 0 };
const reposInfoCache = { key: '', ts: 0, value: [], inFlight: null, epoch: 0 };
const tabStateByDataDir = new Map(); // dataDirKey -> Map(source -> Map(tabKey -> tabEntry))
const activeClientsByDataDir = new Map(); // dataDirKey -> Map(clientKey -> clientRecord)
const dispatchLeasesByDataDir = new Map(); // dataDirKey -> Map(leaseKey -> leaseRecord)

export class BridgeEventHub {
  constructor({ maxEvents = 120, maxSubscribers = 64, heartbeatMs = 15_000, getHeartbeatPayload = null } = {}) {
    const parsedMaxEvents = Number(maxEvents);
    this.maxEvents =
      maxEvents !== undefined && maxEvents !== null && Number.isFinite(parsedMaxEvents)
        ? Math.max(1, Math.floor(parsedMaxEvents))
        : 120;

    const parsedMaxSubs = Number(maxSubscribers);
    this.maxSubscribers =
      maxSubscribers !== undefined && maxSubscribers !== null && Number.isFinite(parsedMaxSubs) && parsedMaxSubs > 0
        ? Math.max(1, Math.floor(parsedMaxSubs))
        : 64;

    const parsedHeartbeat = Number(heartbeatMs);
    this.heartbeatMs =
      heartbeatMs !== undefined && heartbeatMs !== null && Number.isFinite(parsedHeartbeat) && parsedHeartbeat >= 0
        ? parsedHeartbeat === 0
          ? 0
          : Math.max(10, Math.floor(parsedHeartbeat))
        : 15_000;

    this._getHeartbeatPayload = typeof getHeartbeatPayload === 'function' ? getHeartbeatPayload : null;
    this._buffer = new Array(this.maxEvents);
    this._head = 0;
    this._count = 0;
    this._seq = 0;
    this._subscribers = new Map(); // ServerResponse -> { cleanup, server }
    this._heartbeatTimer = null;
  }

  get latestSeq() {
    return this._seq;
  }

  get subscriberCount() {
    return this._subscribers.size;
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _ensureHeartbeat() {
    if (this._heartbeatTimer || this._subscribers.size === 0 || this.heartbeatMs <= 0) return;
    this._heartbeatTimer = setInterval(() => {
      if (this._subscribers.size === 0) {
        this._stopHeartbeat();
        return;
      }
      let pulse = {};
      if (this._getHeartbeatPayload) {
        try {
          const raw = this._getHeartbeatPayload();
          if (raw && typeof raw === 'object') pulse = raw;
        } catch {
          pulse = {};
        }
      }
      const frame = `: keepalive\n\nevent: heartbeat\ndata: ${JSON.stringify({
        seq: this._seq,
        type: 'heartbeat',
        ts: new Date().toISOString(),
        data: pulse,
      })}\n\n`;
      for (const subRes of [...this._subscribers.keys()]) {
        this._writeToSubscriber(subRes, frame);
      }
    }, this.heartbeatMs);
    this._heartbeatTimer.unref?.();
  }

  _removeSubscriber(res, { endResponse = false, closingServer = false, server = null } = {}) {
    const entry = this._subscribers.get(res);
    if (entry) {
      this._subscribers.delete(res);
      try {
        entry.cleanup();
      } catch {
        // non-fatal cleanup error
      }
    }
    if (this._subscribers.size === 0) {
      this._stopHeartbeat();
    }
    if (endResponse) {
      const targetServer = server || entry?.server || null;
      try {
        if (!res.writableEnded && !res.destroyed) {
          if (closingServer && targetServer) {
            res.once?.('finish', () => {
              setImmediate(() => {
                if (!targetServer.listening) {
                  targetServer.closeIdleConnections?.();
                }
              });
            });
          }
          res.end();
        }
      } catch {
        // socket already closed
      }
    }
  }

  _writeToSubscriber(res, frame) {
    if (!res || res.writableEnded || res.destroyed) {
      this._removeSubscriber(res, { endResponse: false });
      return false;
    }
    if (res.writableNeedDrain && res.writableLength > SSE_BACKPRESSURE_LIMIT_BYTES) {
      this._removeSubscriber(res, { endResponse: true });
      return false;
    }
    try {
      res.write(frame);
      return true;
    } catch {
      this._removeSubscriber(res, { endResponse: true });
      return false;
    }
  }

  emit(type, data = {}, { ts = new Date().toISOString() } = {}) {
    this._seq += 1;
    const safeType = String(type ?? '').replace(/[\r\n]+/g, ' ').trim() || 'event';
    const ev = {
      seq: this._seq,
      type: safeType,
      ts: typeof ts === 'string' && ts ? ts : new Date().toISOString(),
      data: data && typeof data === 'object' ? data : {},
    };
    this._buffer[this._head] = ev;
    this._head = (this._head + 1) % this.maxEvents;
    if (this._count < this.maxEvents) this._count += 1;

    if (this._subscribers.size > 0) {
      const frame = `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
      for (const subRes of [...this._subscribers.keys()]) {
        this._writeToSubscriber(subRes, frame);
      }
    }
    return ev;
  }

  publish(type, data = {}, opts = undefined) {
    return this.emit(type, data, opts);
  }

  getRecent(limit = 25) {
    if (this._count === 0) return [];
    const parsedLimit = Number(limit);
    const n = Math.max(0, Math.min(this._count, Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : 25));
    if (n === 0) return [];
    const start = this._count < this.maxEvents ? 0 : this._head;
    const offset = this._count - n;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = this._buffer[(start + offset + i) % this.maxEvents];
    }
    return out;
  }

  getEventsSince(sinceSeq = 0) {
    if (this._count === 0) return [];
    const parsed = Number(sinceSeq);
    const since = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
    if (since >= this._seq) return [];
    const start = this._count < this.maxEvents ? 0 : this._head;
    const oldestSeq = this._seq - this._count + 1;
    const offset = Math.max(0, since - oldestSeq + 1);
    const count = this._count - offset;
    if (count <= 0) return [];
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = this._buffer[(start + offset + i) % this.maxEvents];
    }
    return out;
  }

  attachSubscriber(req, res, { sinceSeq = 0, replay = false, helloPayload = null, corsHeaders = {}, server = null } = {}) {
    if (!res || res.writableEnded || res.destroyed) return;

    while (this._subscribers.size >= this.maxSubscribers) {
      const oldest = this._subscribers.keys().next().value;
      if (!oldest) break;
      this._removeSubscriber(oldest, { endResponse: true });
    }

    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...corsHeaders,
      });
      res.flushHeaders?.();
    } catch {
      return;
    }

    const onDisconnect = () => this._removeSubscriber(res, { endResponse: false });
    const cleanup = () => {
      req?.off?.('aborted', onDisconnect);
      res?.off?.('close', onDisconnect);
      res?.off?.('finish', onDisconnect);
      res?.off?.('error', onDisconnect);
    };

    this._subscribers.set(res, { cleanup, server });
    req?.on?.('aborted', onDisconnect);
    res?.on?.('close', onDisconnect);
    res?.on?.('finish', onDisconnect);
    res?.on?.('error', onDisconnect);

    const parsedSince = Number(sinceSeq);
    const effectiveSince = Number.isFinite(parsedSince) && parsedSince > 0 ? Math.floor(parsedSince) : 0;
    const missed = replay || effectiveSince > 0 ? this.getEventsSince(effectiveSince) : [];

    const helloIdLine = missed.length > 0 ? '' : `id: ${this._seq}\n`;
    const helloFrame = `${helloIdLine}event: bridge_hello\ndata: ${JSON.stringify({
      seq: this._seq,
      type: 'bridge_hello',
      ts: new Date().toISOString(),
      data: helloPayload && typeof helloPayload === 'object' ? helloPayload : {},
    })}\n\n`;
    if (!this._writeToSubscriber(res, helloFrame)) return;

    if (missed.length > 0) {
      for (const ev of missed) {
        if (!this._subscribers.has(res)) return;
        const frame = `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
        if (!this._writeToSubscriber(res, frame)) return;
      }
    }

    if (this._subscribers.has(res)) {
      this._ensureHeartbeat();
    }
  }

  closeAll({ closingServer = false, server = null } = {}) {
    this._stopHeartbeat();
    for (const subRes of [...this._subscribers.keys()]) {
      this._removeSubscriber(subRes, { endResponse: true, closingServer, server });
    }
    this._subscribers.clear();
  }
}

export function invalidateReposInfoCache() {
  reposInfoCache.ts = 0;
  reposInfoCache.inFlight = null;
  reposInfoCache.epoch += 1;
}

export function resetBridgeTabState(dataDir = null) {
  if (!dataDir) {
    tabStateByDataDir.clear();
    activeClientsByDataDir.clear();
    dispatchLeasesByDataDir.clear();
    return;
  }
  const key = normCompare(dataDir);
  tabStateByDataDir.delete(key);
  activeClientsByDataDir.delete(key);
  dispatchLeasesByDataDir.delete(key);
}

export function resetBridgeStatusCaches() {
  driveCandidatesCache.ts = 0;
  driveCandidatesCache.value = [];
  driveCandidatesCache.inFlight = null;
  driveCandidatesCache.epoch += 1;
  reposInfoCache.key = '';
  reposInfoCache.ts = 0;
  reposInfoCache.value = [];
  reposInfoCache.inFlight = null;
  reposInfoCache.epoch += 1;
  tabStateByDataDir.clear();
  activeClientsByDataDir.clear();
  dispatchLeasesByDataDir.clear();
}

function getTabStateDataDirKey(dataDir) {
  return dataDir ? normCompare(dataDir) : '__default__';
}

function extractGeminiChatIdFromUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (!/(?:^|\.)gemini\.google\.com$/i.test(u.hostname)) return '';
    const mGem = u.pathname.match(/^\/(?:u\/\d+\/)?gem\/[^/]+\/([^/?#]+)/i);
    if (mGem?.[1]) return mGem[1];
    const mApp = u.pathname.match(/^\/(?:u\/\d+\/)?app\/([^/?#]+)/i);
    if (mApp?.[1]) return mApp[1];
  } catch {
    // ignore invalid URL
  }
  return '';
}

function normalizeRepoToken(rawRepo) {
  const s = String(rawRepo || '').trim();
  if (!s) return '';
  if (/[\\/]/.test(s)) {
    return path.basename(s).toLowerCase();
  }
  return s.toLowerCase();
}

function normalizePendingQuestionPayload(raw, fallbackIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = String(raw.kind || 'direct_question').trim().slice(0, 48) || 'direct_question';
  const questionText = redactSecrets(String(raw.questionText ?? raw.question_text ?? '').trim()).slice(0, 1000);
  const turnHash = String(raw.turnHash ?? raw.turn_hash ?? '').trim().slice(0, 128);
  const matchedRule = raw.matchedRule ?? raw.matched_rule;
  const rawConf = raw.confidence;
  let confidence = null;
  if (typeof rawConf === 'string') {
    const cleanConf = rawConf.trim().toLowerCase();
    if (cleanConf === 'high' || cleanConf === 'medium' || cleanConf === 'low') {
      confidence = cleanConf;
    } else if (cleanConf && Number.isFinite(Number(cleanConf))) {
      confidence = Number(cleanConf);
    }
  } else if (typeof rawConf === 'number' && Number.isFinite(rawConf)) {
    confidence = rawConf;
  }
  const detectedAtRaw = raw.detectedAt ?? raw.detected_at;
  return {
    kind,
    questionText,
    confidence,
    matchedRule: matchedRule ? String(matchedRule).trim().slice(0, 80) : null,
    turnHash,
    detectedAt: typeof detectedAtRaw === 'string' && detectedAtRaw.trim() ? detectedAtRaw.trim().slice(0, 64) : fallbackIso,
  };
}

function normalizePendingPermissionPayload(raw, fallbackIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const promptText = redactSecrets(String(raw.promptText ?? raw.prompt_text ?? '').trim()).slice(0, 1000);
  if (!promptText) return null;
  const kind = String(raw.kind || 'permission_request').trim().slice(0, 48) || 'permission_request';
  const rawBtns = raw.actionButtons ?? raw.action_buttons;
  const actionButtons = Array.isArray(rawBtns)
    ? [...new Set(rawBtns.map((b) => redactSecrets(String(b || '').trim()).slice(0, 64)).filter(Boolean))].slice(0, 6)
    : [];
  const source = String(raw.source || 'inline_confirmation').trim().slice(0, 48) || 'inline_confirmation';
  const permissionHash = String(raw.permissionHash ?? raw.permission_hash ?? '').trim().slice(0, 128);
  const matchedRule = raw.matchedRule ?? raw.matched_rule;
  const rawConf = raw.confidence;
  const confidence =
    typeof rawConf === 'string' && rawConf.trim() ? rawConf.trim().toLowerCase().slice(0, 16) : 'high';
  const detectedAtRaw = raw.detectedAt ?? raw.detected_at;
  return {
    kind,
    promptText,
    actionButtons,
    source,
    confidence,
    matchedRule: matchedRule ? String(matchedRule).trim().slice(0, 80) : null,
    permissionHash,
    detectedAt: typeof detectedAtRaw === 'string' && detectedAtRaw.trim() ? detectedAtRaw.trim().slice(0, 64) : fallbackIso,
  };
}

function normalizeBridgeTabEntry(raw, source, fallbackIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const label = String(raw.label ?? raw.tabId ?? raw.id ?? '').trim().slice(0, 128);
  const title = redactSecrets(String(raw.title ?? '').trim()).slice(0, 256);
  const url = String(raw.url ?? '').trim().slice(0, 512);
  const chatId = String(raw.chatId ?? raw.chat_id ?? '').trim().slice(0, 128) || extractGeminiChatIdFromUrl(url);
  if (!label && !url && !chatId) return null;
  const status = String(raw.status ?? 'idle').trim().slice(0, 40) || 'idle';
  const hibernated = Boolean(raw.hibernated);
  const boundRepo = String(raw.boundRepo ?? raw.bound_repo ?? '').trim().slice(0, 512);
  const pendingQuestion = normalizePendingQuestionPayload(raw.pendingQuestion ?? raw.pending_question, fallbackIso);
  const pendingPermission = normalizePendingPermissionPayload(raw.pendingPermission ?? raw.pending_permission, fallbackIso);
  const rawMentioned = raw.mentionedCycleIds ?? raw.mentioned_cycle_ids;
  const mentionedCycleIds = Array.isArray(rawMentioned)
    ? [...new Set(rawMentioned.map((id) => String(id || '').trim()).filter(Boolean))].slice(0, 32)
    : [];
  const updatedAtRaw = raw.updatedAt ?? raw.updated_at;
  const updatedAt = typeof updatedAtRaw === 'string' && updatedAtRaw.trim() ? updatedAtRaw.trim().slice(0, 64) : fallbackIso;
  return {
    source,
    label,
    chatId,
    title,
    url,
    status,
    hibernated,
    boundRepo,
    pendingQuestion,
    pendingPermission,
    mentionedCycleIds,
    updatedAt,
  };
}

function getBridgeCoordinationSnapshot(dataDir, nowMs = Date.now()) {
  const dirKey = getTabStateDataDirKey(dataDir);
  const clientMap = activeClientsByDataDir.get(dirKey);
  const connectedClients = [];
  let desktopOnline = false;
  let extensionOnline = false;
  if (clientMap) {
    for (const [k, rec] of [...clientMap.entries()]) {
      if (!rec || nowMs - rec.lastSeenMs > CLIENT_COORDINATION_TTL_MS) {
        clientMap.delete(k);
        continue;
      }
      if (rec.source === 'desktop') desktopOnline = true;
      if (rec.source === 'extension') extensionOnline = true;
      connectedClients.push({
        source: rec.source,
        clientInstanceId: rec.clientInstanceId,
        lastSeenAt: rec.lastSeenAt,
        tabCount: rec.tabCount,
      });
    }
  }

  const desktopActiveChatIds = [];
  const desktopActiveRepos = [];
  const desktopMentionedCycleIds = [];
  const extensionMentionedCycleIds = [];
  const sourceMap = tabStateByDataDir.get(dirKey);
  if (desktopOnline) {
    const desktopTabs = sourceMap?.get('desktop');
    if (desktopTabs) {
      const seenChats = new Set();
      const seenRepos = new Set();
      const seenDesktopCycles = new Set();
      for (const tab of desktopTabs.values()) {
        if (!tab || tab.hibernated) continue;
        if (tab.chatId && !seenChats.has(tab.chatId)) {
          seenChats.add(tab.chatId);
          desktopActiveChatIds.push(tab.chatId);
        }
        if (tab.boundRepo) {
          const norm = normalizeRepoToken(tab.boundRepo);
          if (norm && !seenRepos.has(norm)) {
            seenRepos.add(norm);
            desktopActiveRepos.push(tab.boundRepo);
          }
        }
        if (Array.isArray(tab.mentionedCycleIds)) {
          for (const cid of tab.mentionedCycleIds) {
            const normCid = String(cid || '').trim().toLowerCase();
            if (normCid && !seenDesktopCycles.has(normCid)) {
              seenDesktopCycles.add(normCid);
              desktopMentionedCycleIds.push(normCid);
            }
          }
        }
      }
    }
  }
  if (extensionOnline) {
    const extensionTabs = sourceMap?.get('extension');
    if (extensionTabs) {
      const seenExtCycles = new Set();
      for (const tab of extensionTabs.values()) {
        if (!tab || tab.hibernated) continue;
        if (Array.isArray(tab.mentionedCycleIds)) {
          for (const cid of tab.mentionedCycleIds) {
            const normCid = String(cid || '').trim().toLowerCase();
            if (normCid && !seenExtCycles.has(normCid)) {
              seenExtCycles.add(normCid);
              extensionMentionedCycleIds.push(normCid);
            }
          }
        }
      }
    }
  }

  return {
    desktopOnline,
    desktopActiveChatIds,
    desktopActiveRepos,
    desktopMentionedCycleIds,
    extensionMentionedCycleIds,
    connectedClients,
  };
}

function recordActiveBridgeClient(dataDir, { source, clientInstanceId, tabCount, nowMs = Date.now() }) {
  const dirKey = getTabStateDataDirKey(dataDir);
  let clientMap = activeClientsByDataDir.get(dirKey);
  if (!clientMap) {
    while (activeClientsByDataDir.size >= MAX_TAB_STATE_DATA_DIRS) {
      const oldest = activeClientsByDataDir.keys().next().value;
      if (oldest === undefined) break;
      activeClientsByDataDir.delete(oldest);
    }
    clientMap = new Map();
    activeClientsByDataDir.set(dirKey, clientMap);
  }
  const instId = String(clientInstanceId || '').trim().slice(0, 128) || `${source}_default`;
  const clientKey = `${source}:${instId}`;
  clientMap.set(clientKey, {
    source,
    clientInstanceId: instId,
    tabCount: Number(tabCount) || 0,
    lastSeenMs: nowMs,
    lastSeenAt: new Date(nowMs).toISOString(),
  });
}

function acquireDispatchLease(
  dataDir,
  {
    key,
    source,
    clientInstanceId,
    chatId = '',
    cycleId = '',
    mentionedCycleIds = [],
    reason = '',
    ttlSec = 45,
    store = null,
  },
) {
  const nowMs = Date.now();
  const coordination = getBridgeCoordinationSnapshot(dataDir, nowMs);
  const normSource = String(source || '').trim().toLowerCase();
  const instId = String(clientInstanceId || '').trim().slice(0, 128) || `${normSource}_default`;
  const cleanCycleId = String(cycleId || '').trim();
  const normCycleId = cleanCycleId.toLowerCase();

  if (normSource === 'extension' && coordination.desktopOnline) {
    const cleanChatId = String(chatId || '').trim();
    if (cleanChatId && coordination.desktopActiveChatIds.includes(cleanChatId)) {
      return { ok: true, granted: false, reason: 'desktop_is_leader', heldBy: 'desktop' };
    }
    if (normCycleId && coordination.desktopMentionedCycleIds.includes(normCycleId)) {
      return { ok: true, granted: false, reason: 'desktop_is_leader', heldBy: 'desktop' };
    }
    const reqMentioned = Array.isArray(mentionedCycleIds)
      ? mentionedCycleIds.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
      : [];
    const extensionExclusivelyOwnsCycle = Boolean(
      normCycleId &&
        (coordination.extensionMentionedCycleIds.includes(normCycleId) || reqMentioned.includes(normCycleId)) &&
        !coordination.desktopMentionedCycleIds.includes(normCycleId),
    );
    if (cleanCycleId && store && !extensionExclusivelyOwnsCycle) {
      const cycle = store.getCycle(cleanCycleId, { fresh: false });
      const cycleRepoTok = normalizeRepoToken(cycle?.repo || cycle?.repoName || '');
      if (
        cycleRepoTok &&
        coordination.desktopActiveRepos.some((r) => normalizeRepoToken(r) === cycleRepoTok)
      ) {
        return { ok: true, granted: false, reason: 'desktop_is_leader', heldBy: 'desktop' };
      }
    }
  }

  const dirKey = getTabStateDataDirKey(dataDir);
  let leaseMap = dispatchLeasesByDataDir.get(dirKey);
  if (!leaseMap) {
    while (dispatchLeasesByDataDir.size >= MAX_TAB_STATE_DATA_DIRS) {
      const oldestDir = dispatchLeasesByDataDir.keys().next().value;
      if (oldestDir === undefined) break;
      dispatchLeasesByDataDir.delete(oldestDir);
    }
    leaseMap = new Map();
    dispatchLeasesByDataDir.set(dirKey, leaseMap);
  }

  for (const [k, rec] of [...leaseMap.entries()]) {
    if (!rec || rec.expiresAtMs <= nowMs) {
      leaseMap.delete(k);
    }
  }

  const existing = leaseMap.get(key);
  if (existing && existing.expiresAtMs > nowMs && existing.clientInstanceId !== instId) {
    return {
      ok: true,
      granted: false,
      reason: 'lease_held',
      heldBy: existing.clientInstanceId,
      heldBySource: existing.source,
      expiresInMs: Math.max(0, existing.expiresAtMs - nowMs),
    };
  }
  if (normCycleId) {
    for (const rec of leaseMap.values()) {
      if (
        rec &&
        rec.expiresAtMs > nowMs &&
        rec.clientInstanceId !== instId &&
        String(rec.cycleId || '').trim().toLowerCase() === normCycleId
      ) {
        return {
          ok: true,
          granted: false,
          reason: 'lease_held',
          heldBy: rec.clientInstanceId,
          heldBySource: rec.source,
          expiresInMs: Math.max(0, rec.expiresAtMs - nowMs),
        };
      }
    }
  }

  const parsedTtl = Number(ttlSec);
  const clampedTtlSec = Number.isFinite(parsedTtl) ? Math.max(5, Math.min(300, parsedTtl)) : 45;
  const leaseId = `lease_${crypto.randomBytes(6).toString('hex')}`;
  const expiresAtMs = nowMs + clampedTtlSec * 1000;
  const expiresAt = new Date(expiresAtMs).toISOString();

  leaseMap.delete(key);
  while (leaseMap.size >= MAX_DISPATCH_LEASES) {
    const oldestKey = leaseMap.keys().next().value;
    if (oldestKey === undefined) break;
    leaseMap.delete(oldestKey);
  }
  leaseMap.set(key, {
    key,
    leaseId,
    source: normSource,
    clientInstanceId: instId,
    chatId: String(chatId || '').trim(),
    cycleId: String(cycleId || '').trim(),
    reason: String(reason || '').trim().slice(0, 120),
    expiresAtMs,
    expiresAt,
  });

  return {
    ok: true,
    granted: true,
    leaseId,
    key,
    expiresAt,
  };
}

export function getBridgeTabSnapshot(dataDir) {
  const dirKey = getTabStateDataDirKey(dataDir);
  const sourceMap = tabStateByDataDir.get(dirKey);
  if (!sourceMap) {
    return { geminiTabs: [], pendingQuestions: [], pendingPermissions: [] };
  }
  const geminiTabs = [];
  for (const srcTabs of sourceMap.values()) {
    for (const tab of srcTabs.values()) {
      geminiTabs.push(tab);
    }
  }
  const pendingQuestions = geminiTabs.filter(
    (tab) => Boolean(tab.pendingQuestion) || tab.status === 'waiting_question',
  );
  const pendingPermissions = geminiTabs.filter(
    (tab) => Boolean(tab.pendingPermission) || tab.status === 'waiting_permission',
  );
  return { geminiTabs, pendingQuestions, pendingPermissions };
}

function updateBridgeTabState(dataDir, { source, clientInstanceId = '', tabs }) {
  const dirKey = getTabStateDataDirKey(dataDir);
  let sourceMap = tabStateByDataDir.get(dirKey);
  if (!sourceMap) {
    while (tabStateByDataDir.size >= MAX_TAB_STATE_DATA_DIRS) {
      const oldest = tabStateByDataDir.keys().next().value;
      if (oldest === undefined) break;
      tabStateByDataDir.delete(oldest);
    }
    sourceMap = new Map();
    tabStateByDataDir.set(dirKey, sourceMap);
  } else {
    // Refresh LRU order
    tabStateByDataDir.delete(dirKey);
    tabStateByDataDir.set(dirKey, sourceMap);
  }

  const prevTabs = sourceMap.get(source) || new Map();
  const nextTabs = new Map();
  const nowIso = new Date().toISOString();
  const boundedInput = Array.isArray(tabs) ? tabs.slice(0, MAX_TABS_PER_SOURCE) : [];

  for (let i = 0; i < boundedInput.length; i++) {
    const entry = normalizeBridgeTabEntry(boundedInput[i], source, nowIso);
    if (!entry) continue;
    const key = entry.label || entry.url || `idx:${i}`;
    nextTabs.set(key, entry);
  }

  const changes = [];
  for (const [key, next] of nextTabs.entries()) {
    const prev = prevTabs.get(key) || null;
    const prevHibernated = prev ? Boolean(prev.hibernated) : false;
    const nextHibernated = Boolean(next.hibernated);
    const hibernatedChanged = prevHibernated !== nextHibernated;

    const prevTurnHash = prev?.pendingQuestion?.turnHash || null;
    const nextTurnHash = next.pendingQuestion?.turnHash || null;
    const prevHasQ = Boolean(prev?.pendingQuestion || prev?.status === 'waiting_question');
    const nextHasQ = Boolean(next.pendingQuestion || next.status === 'waiting_question');
    const prevQText = prev?.pendingQuestion?.questionText || '';
    const nextQText = next.pendingQuestion?.questionText || '';
    const questionChanged =
      prevTurnHash !== nextTurnHash || prevHasQ !== nextHasQ || prevQText !== nextQText;

    const prevPermHash = prev?.pendingPermission?.permissionHash || null;
    const nextPermHash = next.pendingPermission?.permissionHash || null;
    const prevHasP = Boolean(prev?.pendingPermission || prev?.status === 'waiting_permission');
    const nextHasP = Boolean(next.pendingPermission || next.status === 'waiting_permission');
    const prevPText = prev?.pendingPermission?.promptText || '';
    const nextPText = next.pendingPermission?.promptText || '';
    const permissionChanged =
      prevPermHash !== nextPermHash || prevHasP !== nextHasP || prevPText !== nextPText;

    if (hibernatedChanged || questionChanged || permissionChanged) {
      changes.push({
        key,
        tab: next,
        hibernatedChanged,
        questionChanged,
        permissionChanged,
        removed: false,
      });
    }
  }

  for (const [key, prev] of prevTabs.entries()) {
    if (nextTabs.has(key)) continue;
    const hadHibernation = Boolean(prev.hibernated);
    const hadQuestion = Boolean(prev.pendingQuestion || prev.status === 'waiting_question');
    const hadPermission = Boolean(prev.pendingPermission || prev.status === 'waiting_permission');
    if (hadHibernation || hadQuestion || hadPermission) {
      changes.push({
        key,
        tab: {
          ...prev,
          hibernated: false,
          pendingQuestion: null,
          pendingPermission: null,
          status: 'closed',
          updatedAt: nowIso,
        },
        hibernatedChanged: hadHibernation,
        questionChanged: hadQuestion,
        permissionChanged: hadPermission,
        removed: true,
      });
    }
  }

  sourceMap.set(source, nextTabs);
  recordActiveBridgeClient(dataDir, { source, clientInstanceId, tabCount: nextTabs.size });
  const snapshot = getBridgeTabSnapshot(dataDir);
  const coordination = getBridgeCoordinationSnapshot(dataDir);
  return {
    ...snapshot,
    coordination,
    tabCount: nextTabs.size,
    changes,
  };
}

function buildFallbackReposInfo(allowedRepos) {
  const out = [];
  for (const raw of Array.isArray(allowedRepos) ? allowedRepos : []) {
    const resolved = path.resolve(raw);
    let isGit = false;
    try {
      isGit = fs.existsSync(path.join(resolved, '.git'));
    } catch {
      isGit = false;
    }
    out.push({
      name: path.basename(resolved),
      path: resolved,
      isGit,
      branch: null,
      dirtyCount: 0,
      warming: true,
    });
  }
  return out;
}

function raceWithBudget(promise, budgetMs, fallbackValue) {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    return Promise.resolve(fallbackValue);
  }
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), budgetMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function startCacheRefresh(cache, key, fn) {
  if (cache.inFlight && cache.inFlight.key === key) {
    return cache.inFlight.promise;
  }
  cache.epoch = (cache.epoch || 0) + 1;
  const startEpoch = cache.epoch;
  const promise = Promise.resolve()
    .then(fn)
    .then((value) => {
      const normalized = Array.isArray(value) ? value : [];
      if ((cache.epoch || 0) === startEpoch) {
        cache.key = key;
        cache.ts = Date.now();
        cache.value = normalized;
      }
      return normalized;
    })
    .finally(() => {
      if (cache.inFlight?.promise === promise) {
        cache.inFlight = null;
      }
    });
  cache.inFlight = { key, promise };
  return promise;
}

export async function getCachedDriveCandidatesAsync({ budgetMs = 150, detectDriveFn = detectDriveCandidatesAsync } = {}) {
  if (driveCandidatesCache.ts > 0) {
    if (Date.now() - driveCandidatesCache.ts >= DRIVE_CANDIDATES_TTL_MS) {
      void startCacheRefresh(driveCandidatesCache, 'drive', () => detectDriveFn()).catch(() => {});
    }
    return driveCandidatesCache.value;
  }
  const inflight = startCacheRefresh(driveCandidatesCache, 'drive', () => detectDriveFn()).catch(() => []);
  return raceWithBudget(inflight, budgetMs, []);
}

export async function getCachedReposInfo(allowedRepos, { budgetMs = 250, listReposFn = listAllowedReposInfo } = {}) {
  const list = Array.isArray(allowedRepos) ? allowedRepos : [];
  if (list.length === 0) return [];
  const key = list.join('\0');
  if (reposInfoCache.key === key && reposInfoCache.ts > 0) {
    if (Date.now() - reposInfoCache.ts >= REPOS_INFO_TTL_MS) {
      void startCacheRefresh(reposInfoCache, key, () => listReposFn(list)).catch(() => {});
    }
    return reposInfoCache.value;
  }
  const fallback = buildFallbackReposInfo(list);
  const inflight = startCacheRefresh(reposInfoCache, key, () => listReposFn(list)).catch(() => fallback);
  return raceWithBudget(inflight, budgetMs, fallback);
}

export const DEFAULT_BRIDGE_CONFIG = Object.freeze({
  driveBackupRoot: '',
  artifactExtensions: [
    '.dds',
    '.ktx2',
    '.png',
    '.tga',
    '.webp',
    '.bmp',
    '.psd',
    '.xdelta',
    '.bps',
    '.ips',
    '.patch',
    '.pak',
    '.sf2',
    '.tsf',
    '.iso',
    '.bin',
    '.7z',
    '.zip',
    '.wav',
    '.flac',
    '.mp4',
  ],
  artifactFolders: ['textures', 'hd_textures', 'patches', 'assets', 'dumps'],
  defaultMergeBranch: 'auto',
  defaultPushRemote: 'origin',
  stallTimeoutSec: 35,
  backupScheduleMinutes: 0,
  allowRemoteBridge: false,
  remoteBridgeToken: '',
  antigravityHubUrl: 'http://127.0.0.1:4400',
  antigravityRemoteUrl: 'https://antigravity.google.com',
});

export function generateRemoteBridgeToken() {
  return `agy_rt_${crypto.randomBytes(24).toString('hex')}`;
}

export function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  const hashA = crypto.createHash('sha256').update(bufA).digest();
  const hashB = crypto.createHash('sha256').update(bufB).digest();
  return crypto.timingSafeEqual(hashA, hashB) && bufA.length === bufB.length;
}

export function resolveEffectiveRemoteToken(bridgeConfig = null, config = null) {
  const envToken = String(process.env.AGY_BRIDGE_REMOTE_TOKEN || '').trim();
  if (envToken) return envToken;
  const cfgToken = String(config?.remoteBridgeToken || '').trim();
  if (cfgToken) return cfgToken;
  return String(bridgeConfig?.remoteBridgeToken || '').trim();
}

export function sanitizeBridgeConfigForResponse(
  bridgeConfig,
  { isLoopback = false, client = '', effectiveToken = '' } = {},
) {
  const base = bridgeConfig && typeof bridgeConfig === 'object' ? { ...bridgeConfig } : { ...DEFAULT_BRIDGE_CONFIG };
  const canExposeToken =
    Boolean(isLoopback) &&
    (client === 'agy-tauri-app' || client === 'agy-chrome-ext' || client === 'agy-local-test');
  const configured = Boolean(String(effectiveToken || base.remoteBridgeToken || '').trim());
  return {
    ...base,
    remoteBridgeToken: canExposeToken ? String(base.remoteBridgeToken || '') : '',
    remoteBridgeTokenConfigured: configured,
  };
}

export function isLoopbackRemote(addr) {
  const a = String(addr || '').trim();
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function normCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(targetPath, rootPath) {
  const t = normCompare(targetPath);
  const r = normCompare(rootPath);
  if (t === r) return true;
  return t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

export function summarizeDiffStat(diffStat) {
  const raw = String(diffStat || '').trim();
  if (!raw) return '';
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const mFiles = lines[i].match(/(\d+)\s+files?\s+changed/i);
    if (!mFiles) continue;
    const files = Number(mFiles[1]) || 0;
    const mIns = lines[i].match(/(\d+)\s+insertions?\(\+\)/i);
    const mDel = lines[i].match(/(\d+)\s+deletions?\(-\)/i);
    const ins = mIns ? Number(mIns[1]) || 0 : 0;
    const del = mDel ? Number(mDel[1]) || 0 : 0;
    return `${files} ${files === 1 ? 'file' : 'files'}, +${ins} / -${del}`;
  }
  return '';
}

export function computeCycleProgress(cycle, latestRound = null) {
  const status = String(cycle?.status || '').trim();
  const round =
    latestRound ??
    (Array.isArray(cycle?.rounds) && cycle.rounds.length > 0 ? cycle.rounds[cycle.rounds.length - 1] : null);
  const inferFromSteps = (steps) => {
    const list = Array.isArray(steps) ? steps : [];
    if (list.length === 0) return 20;
    let pct = 25;
    for (const rawStep of list) {
      const step = String(rawStep || '');
      if (/\/analise|\banalise\b|ponytail|review|verify|av_check|av_run/i.test(step)) {
        pct = Math.max(pct, 82);
      } else if (
        /build_and_test|cargo\s+test|node\s+[^\n]*--test|npm\s+test|pytest|ctest|\btest\b|run_command/i.test(step)
      ) {
        pct = Math.max(pct, 70);
      } else if (
        /edit_file|write_file|write_to_file|multi_edit|replace_file_content|create_file|apply_patch|\bedit\b|\bwrite\b/i.test(
          step,
        )
      ) {
        pct = Math.max(pct, 50);
      } else if (/read_file|view_file|grep|search|list_dir|started|init|calling/i.test(step)) {
        pct = Math.max(pct, 25);
      }
    }
    return Math.min(88, pct);
  };

  switch (status) {
    case 'queued':
      return { progressPct: 5, stageLabel: 'Na fila' };
    case 'planned':
      return { progressPct: 10, stageLabel: 'Planejado' };
    case 'executing':
      return { progressPct: inferFromSteps(round?.liveSteps), stageLabel: 'Executando' };
    case 'awaiting_review':
      return { progressPct: 90, stageLabel: 'Aguardando revisão' };
    case 'changes_requested':
      return { progressPct: 60, stageLabel: 'Ajustes solicitados' };
    case 'paused': {
      let pct = 10;
      if (round) {
        if (round.review?.verdict === 'changes_requested') pct = 60;
        else if (round.status === 'completed') pct = 90;
        else pct = Math.max(20, inferFromSteps(round.liveSteps));
      }
      return { progressPct: pct, stageLabel: 'Pausado' };
    }
    case 'approved':
      return { progressPct: 100, stageLabel: 'Aprovado' };
    case 'failed':
      return { progressPct: null, stageLabel: 'Falhou' };
    case 'stopped':
      return { progressPct: null, stageLabel: 'Parado' };
    case 'superseded':
      return { progressPct: null, stageLabel: 'Substituído' };
    default:
      return { progressPct: null, stageLabel: status || 'Desconhecido' };
  }
}

function extractRoundCombinedTokens(latestRound) {
  const usage = latestRound?.usage;
  if (!usage || typeof usage !== 'object') return null;
  if (usage.combined_total_tokens != null && Number.isFinite(Number(usage.combined_total_tokens))) {
    return Math.max(0, Math.round(Number(usage.combined_total_tokens)));
  }
  if (usage.combinedTotalTokens != null && Number.isFinite(Number(usage.combinedTotalTokens))) {
    return Math.max(0, Math.round(Number(usage.combinedTotalTokens)));
  }
  const hasAny =
    usage.input_tokens != null ||
    usage.output_tokens != null ||
    usage.cache_read_tokens != null ||
    usage.subagent_tokens != null;
  if (!hasAny) return null;
  const sub = usage.subagent_tokens || {};
  const total =
    (Number(usage.input_tokens) || 0) +
    (Number(usage.output_tokens) || 0) +
    (Number(usage.cache_read_tokens) || 0) +
    (Number(sub.input_tokens) || 0) +
    (Number(sub.output_tokens) || 0) +
    (Number(sub.cache_read_tokens) || 0);
  return Math.max(0, Math.round(total));
}

function extractRoundDurationMs(latestRound) {
  if (latestRound?.durationMs == null) return null;
  const n = Number(latestRound.durationMs);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function resolveTmpRealpath() {
  try {
    return fs.realpathSync(os.tmpdir()) || null;
  } catch {
    return null;
  }
}

function resolveAllowedCycleRepoForVisuals(cycleRepo, liveAllowedRepos) {
  if (!cycleRepo) return '';
  try {
    return resolveAllowedRepo(cycleRepo, liveAllowedRepos) || '';
  } catch {
    return '';
  }
}

function getAllowedVisualRoots(cycle, tmpReal = undefined, { allowedRepo = undefined } = {}) {
  const roots = [];
  const repoPath = allowedRepo !== undefined ? allowedRepo : cycle?.repo;
  if (repoPath) {
    try {
      const repoReal = fs.realpathSync(repoPath);
      if (repoReal) roots.push(repoReal);
    } catch {
      // repo missing or inaccessible
    }
  }
  const resolvedTmp = tmpReal === undefined ? resolveTmpRealpath() : tmpReal;
  if (resolvedTmp) roots.push(resolvedTmp);
  return roots;
}

function resolveCandidateImagePath(rawCandidate, cycleRepo) {
  const trimmed = String(rawCandidate || '')
    .trim()
    .replace(/^[<("'`\[]+/, '')
    .replace(/[>)"'`\],.;:!?]+$/, '');
  if (!trimmed) return null;
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = String(parsed.hostname || '').trim().toLowerCase();
      if (host && host !== 'localhost') {
        return null;
      }
      const localPath = fileURLToPath(parsed);
      if (/^(?:\\\\|\/\/)/.test(localPath)) return null;
      return localPath;
    } catch {
      return null;
    }
  }
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  if (cycleRepo) {
    const resolved = path.resolve(cycleRepo, trimmed);
    if (/^(?:\\\\|\/\/)/.test(resolved)) return null;
    return resolved;
  }
  return null;
}

function resolveCycleVisualArtifactsInternal(cycle, { tmpReal = undefined, allowedRepo = undefined } = {}) {
  const latestRound =
    Array.isArray(cycle?.rounds) && cycle.rounds.length > 0 ? cycle.rounds[cycle.rounds.length - 1] : null;
  if (!latestRound) return [];
  const texts = [
    typeof latestRound.response === 'string' ? latestRound.response : '',
    typeof latestRound.verification?.summary === 'string' ? latestRound.verification.summary : '',
  ].filter(Boolean);
  if (texts.length === 0) return [];

  const allowedRoots = getAllowedVisualRoots(cycle, tmpReal, { allowedRepo });
  if (allowedRoots.length === 0) return [];
  const repoForRelative = allowedRepo !== undefined ? allowedRepo : cycle?.repo || '';

  const candidates = [];
  const mdLinkRe = /!?\[([^\]\r\n]*)\]\(([^)\r\n]+?\.(?:png|jpe?g|webp))\)/gi;
  const fileUrlRe = /file:\/\/\/[^\s"'`<>)\]]+?\.(?:png|jpe?g|webp)/gi;
  const winPathRe = /[a-zA-Z]:[\\/][^\s"'`<>|)\]]+?\.(?:png|jpe?g|webp)/gi;
  const posixPathRe = /(?:^|[\s(`"'\[])(\/(?:[^\s"'`<>|)\]]+?\.(?:png|jpe?g|webp)))/gi;
  const relPathRe = /(?:^|[\s(`"'\[])((?:\.{1,2}[\\/])?[a-zA-Z0-9._-]+(?:[\\/][a-zA-Z0-9._-]+)*\.(?:png|jpe?g|webp))/gi;

  for (const text of texts) {
    let m;
    mdLinkRe.lastIndex = 0;
    while ((m = mdLinkRe.exec(text)) !== null) {
      candidates.push({ rawPath: m[2], label: String(m[1] || '').trim() });
    }
    fileUrlRe.lastIndex = 0;
    while ((m = fileUrlRe.exec(text)) !== null) {
      candidates.push({ rawPath: m[0], label: '' });
    }
    winPathRe.lastIndex = 0;
    while ((m = winPathRe.exec(text)) !== null) {
      candidates.push({ rawPath: m[0], label: '' });
    }
    posixPathRe.lastIndex = 0;
    while ((m = posixPathRe.exec(text)) !== null) {
      candidates.push({ rawPath: m[1], label: '' });
    }
    relPathRe.lastIndex = 0;
    while ((m = relPathRe.exec(text)) !== null) {
      candidates.push({ rawPath: m[1], label: '' });
    }
  }

  const seen = new Set();
  const artifacts = [];
  for (const cand of candidates) {
    if (artifacts.length >= MAX_VISUAL_ARTIFACTS) break;
    const resolvedInput = resolveCandidateImagePath(cand.rawPath, repoForRelative);
    if (!resolvedInput) continue;
    const ext = path.extname(resolvedInput).toLowerCase();
    const mimeType = VISUAL_ARTIFACT_MIME_BY_EXT[ext];
    if (!mimeType) continue;
    let realPath;
    let st;
    try {
      realPath = fs.realpathSync(resolvedInput);
      st = fs.statSync(realPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_VISUAL_ARTIFACT_BYTES) continue;
    if (!allowedRoots.some((root) => isInsideRoot(realPath, root))) continue;
    const dedupeKey = normCompare(realPath);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const fileName = path.basename(realPath);
    const rawLabel = cand.label && !/^file:\/\//i.test(cand.label) ? cand.label : fileName;
    const label = redactSecrets(rawLabel).slice(0, 80) || fileName;
    artifacts.push({
      index: artifacts.length,
      fileName,
      label,
      realPath,
      mimeType,
      size: st.size,
    });
  }

  return artifacts;
}

export function extractCycleVisualArtifacts(cycle, opts = {}) {
  return resolveCycleVisualArtifactsInternal(cycle, opts).map(({ index, fileName, label }) => ({
    index,
    fileName,
    label,
  }));
}

function getCachedCycleVisualArtifactsForStatus(cycle, tmpReal, allowedRepo = undefined) {
  const latestRound =
    Array.isArray(cycle?.rounds) && cycle.rounds.length > 0 ? cycle.rounds[cycle.rounds.length - 1] : null;
  if (!latestRound) return [];
  const resp = typeof latestRound.response === 'string' ? latestRound.response : '';
  const summary = typeof latestRound.verification?.summary === 'string' ? latestRound.verification.summary : '';
  if (!resp && !summary) return [];
  const repoKey = allowedRepo === undefined ? cycle.repo || '' : allowedRepo || '';
  const key = `${cycle.id || ''}|${repoKey}|${latestRound.iteration || 0}|${latestRound.finishedAt || ''}|${resp.length}|${summary.length}`;
  const now = Date.now();
  const cached = visualArtifactStatusCache.get(key);
  if (cached && now - cached.ts < VISUAL_ARTIFACT_STATUS_CACHE_TTL_MS) {
    return cached.value;
  }
  const value = extractCycleVisualArtifacts(cycle, { tmpReal, allowedRepo });
  visualArtifactStatusCache.delete(key);
  visualArtifactStatusCache.set(key, { ts: now, value });
  while (visualArtifactStatusCache.size > VISUAL_ARTIFACT_STATUS_CACHE_MAX) {
    const oldest = visualArtifactStatusCache.keys().next().value;
    if (oldest === undefined) break;
    visualArtifactStatusCache.delete(oldest);
  }
  return value;
}

export function verifyBridgeAccess(
  req,
  { bridgeConfig = null, config = null, pathname = '', searchParams = null } = {},
) {
  for (const h of PROXY_FORBIDDEN_HEADERS) {
    if (Object.prototype.hasOwnProperty.call(req.headers || {}, h)) {
      return {
        ok: false,
        status: 403,
        code: 'PROXY_HEADER_FORBIDDEN',
        message: `Proxy/forwarding header "${h}" is forbidden on Bridge API.`,
      };
    }
  }

  const isLoopback = isLoopbackRemote(req.socket?.remoteAddress);
  const allowRemote = Boolean(bridgeConfig?.allowRemoteBridge || config?.allowRemoteBridge);
  const expectedToken = resolveEffectiveRemoteToken(bridgeConfig, config);
  const reqPath = pathname || String(req.url || '').split('?')[0];
  const isSseEventsGet = req.method === 'GET' && reqPath === '/bridge/events';

  const headerToken = String(req.headers?.['x-agy-bridge-token'] || '').trim();
  let queryToken = '';
  if (isSseEventsGet) {
    if (searchParams && typeof searchParams.get === 'function') {
      queryToken = String(searchParams.get('token') || '').trim();
    } else {
      const rawUrl = String(req.url || '');
      const qIdx = rawUrl.indexOf('?');
      if (qIdx !== -1) {
        try {
          queryToken = String(new URLSearchParams(rawUrl.slice(qIdx + 1)).get('token') || '').trim();
        } catch {
          queryToken = '';
        }
      }
    }
  }
  const providedToken = headerToken || (isSseEventsGet ? queryToken : '');
  const hasValidRemoteToken = Boolean(
    allowRemote && expectedToken && providedToken && timingSafeEqualStr(providedToken, expectedToken),
  );

  const hasOriginHeader = Object.prototype.hasOwnProperty.call(req.headers || {}, 'origin');
  const origin = hasOriginHeader ? String(req.headers.origin || '').trim() : '';
  const isAllowedOrigin = hasOriginHeader && (CHROME_EXT_ORIGIN_RE.test(origin) || TAURI_ORIGIN_RE.test(origin));

  if (!isLoopback) {
    if (!allowRemote || !expectedToken) {
      return {
        ok: false,
        status: 403,
        code: 'NON_LOOPBACK_REMOTE',
        message: 'Bridge API accepts loopback connections only.',
      };
    }
    if (req.method === 'OPTIONS') {
      if (hasOriginHeader && !isAllowedOrigin) {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_ORIGIN',
          message: 'Web/non-extension Origin is forbidden on Bridge API.',
        };
      }
      if (!hasOriginHeader) {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_BRIDGE_TOKEN',
          message: 'Remote Bridge API preflight requires an allowed extension or Tauri Origin.',
        };
      }
    } else if (!hasValidRemoteToken) {
      return {
        ok: false,
        status: 403,
        code: 'INVALID_BRIDGE_TOKEN',
        message: 'Remote Bridge API requires a valid X-Agy-Bridge-Token.',
      };
    }
  }

  const host = String(req.headers?.host || '').trim();
  if (isLoopback && !hasValidRemoteToken) {
    if (!LOOPBACK_HOST_RE.test(host)) {
      return {
        ok: false,
        status: 403,
        code: 'INVALID_HOST',
        message: 'Host header must be a loopback address (127.0.0.1, localhost, or [::1]).',
      };
    }
  } else if (!host || !SAFE_REMOTE_HOST_RE.test(host)) {
    return {
      ok: false,
      status: 403,
      code: 'INVALID_HOST',
      message: 'Host header contains invalid characters for remote Bridge API.',
    };
  }

  const corsHeaders = {};
  if (hasOriginHeader) {
    if (!isAllowedOrigin) {
      return {
        ok: false,
        status: 403,
        code: 'INVALID_ORIGIN',
        message: 'Web/non-extension Origin is forbidden on Bridge API.',
      };
    }
    corsHeaders['Access-Control-Allow-Origin'] = origin;
    corsHeaders['Vary'] = 'Origin';
    corsHeaders['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    corsHeaders['Access-Control-Allow-Headers'] =
      'Content-Type, X-Agy-Bridge-Client, X-Agy-Bridge-Token, Last-Event-ID';
    corsHeaders['Access-Control-Allow-Private-Network'] = 'true';
  }

  if (req.method === 'OPTIONS') {
    return {
      ok: true,
      isPreflight: true,
      corsHeaders,
      origin,
      client: '',
      isLoopback,
      isRemoteAuthenticated: hasValidRemoteToken,
    };
  }

  const client = String(req.headers?.['x-agy-bridge-client'] || '').trim();
  if (req.method === 'POST') {
    if (client !== 'agy-chrome-ext' && client !== 'agy-tauri-app') {
      return {
        ok: false,
        status: 403,
        code: 'MISSING_BRIDGE_CLIENT',
        message: 'POST /bridge/* requires X-Agy-Bridge-Client: agy-chrome-ext or agy-tauri-app.',
      };
    }
  } else if (!hasOriginHeader) {
    const allowedGetClient =
      client === 'agy-chrome-ext' || client === 'agy-tauri-app' || client === 'agy-local-test';
    const allowedRemoteEventSource = isSseEventsGet && hasValidRemoteToken && !client;
    if (!allowedGetClient && !allowedRemoteEventSource) {
      return {
        ok: false,
        status: 403,
        code: 'MISSING_BRIDGE_CLIENT',
        message:
          'Requests without Origin require X-Agy-Bridge-Client: agy-chrome-ext, agy-tauri-app, or agy-local-test.',
      };
    }
  }

  return {
    ok: true,
    isPreflight: false,
    corsHeaders,
    origin,
    client,
    isLoopback,
    isRemoteAuthenticated: hasValidRemoteToken,
  };
}

function buildDriveCandidatePaths(extraHomeDir = os.homedir()) {
  const raw = [];
  if (process.platform === 'win32') {
    raw.push('G:\\Meu Drive', 'G:\\My Drive');
  }
  if (extraHomeDir) {
    raw.push(path.join(extraHomeDir, 'Meu Drive'), path.join(extraHomeDir, 'Google Drive'));
  }
  if (process.platform === 'win32') {
    for (let code = 68; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      if (letter === 'G') continue;
      raw.push(`${letter}:\\Meu Drive`, `${letter}:\\My Drive`);
    }
  }
  const out = [];
  const seen = new Set();
  for (const dirPath of raw) {
    if (!dirPath) continue;
    const resolved = path.resolve(dirPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

export function detectDriveCandidates({ extraHomeDir = os.homedir(), checkExists = fs.existsSync } = {}) {
  const candidates = [];
  for (const resolved of buildDriveCandidatePaths(extraHomeDir)) {
    try {
      if (checkExists(resolved)) {
        candidates.push(resolved);
      }
    } catch {
      // ignore inaccessible drive letter
    }
  }
  return candidates;
}

export async function detectDriveCandidatesAsync({
  extraHomeDir = os.homedir(),
  checkExistsAsync = null,
  perProbeTimeoutMs = 300,
} = {}) {
  const paths = buildDriveCandidatePaths(extraHomeDir);
  if (paths.length === 0) return [];

  const probeExists =
    typeof checkExistsAsync === 'function'
      ? checkExistsAsync
      : async (p) => {
          try {
            await fs.promises.access(p, fs.constants.F_OK);
            return true;
          } catch {
            return false;
          }
        };

  const parsedTimeout = Number(perProbeTimeoutMs);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 300;

  const probeWithTimeout = (dirPath) =>
    new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, timeoutMs);
      timer.unref?.();
      Promise.resolve()
        .then(() => probeExists(dirPath))
        .then(
          (exists) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(Boolean(exists));
            }
          },
          () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(false);
            }
          },
        );
    });

  const results = new Array(paths.length).fill(false);
  const concurrency = Math.min(6, paths.length);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIdx < paths.length) {
        const idx = nextIdx++;
        results[idx] = await probeWithTimeout(paths[idx]);
      }
    }),
  );
  return paths.filter((_, idx) => results[idx]);
}

export function normalizeBridgeConfig(raw = {}, base = DEFAULT_BRIDGE_CONFIG) {
  const merged = { ...DEFAULT_BRIDGE_CONFIG, ...(base && typeof base === 'object' ? base : {}) };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return merged;

  const driveBackupRoot =
    raw.driveBackupRoot !== undefined ? String(raw.driveBackupRoot || '').trim() : merged.driveBackupRoot;

  const normalizeExtList = (list, fallback) => {
    if (!Array.isArray(list)) return [...fallback];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      let s = String(item || '').trim().toLowerCase();
      if (!s) continue;
      if (!s.startsWith('.')) s = `.${s}`;
      if (!/^\.[a-z0-9._-]+$/i.test(s) || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out;
  };

  const normalizeFolderList = (list, fallback) => {
    if (!Array.isArray(list)) return [...fallback];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      const s = String(item || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      if (!s || s.includes('..') || seen.has(s.toLowerCase())) continue;
      seen.add(s.toLowerCase());
      out.push(s);
    }
    return out;
  };

  const defaultMergeBranch =
    raw.defaultMergeBranch !== undefined
      ? String(raw.defaultMergeBranch || '').trim() || 'auto'
      : merged.defaultMergeBranch;

  const defaultPushRemote =
    raw.defaultPushRemote !== undefined
      ? String(raw.defaultPushRemote || '').trim() || 'origin'
      : merged.defaultPushRemote;

  const rawStall = raw.stallTimeoutSec !== undefined ? Number(raw.stallTimeoutSec) : Number(merged.stallTimeoutSec);
  const stallTimeoutSec = Number.isFinite(rawStall) ? Math.max(10, Math.min(600, Math.round(rawStall))) : 35;

  const rawSchedule =
    raw.backupScheduleMinutes !== undefined ? Number(raw.backupScheduleMinutes) : Number(merged.backupScheduleMinutes);
  const backupScheduleMinutes = Number.isFinite(rawSchedule)
    ? Math.max(0, Math.min(1440, Math.round(rawSchedule)))
    : 0;

  const normalizeHttpUrl = (val, fallback) => {
    const trimmed = String(val ?? '').trim();
    if (!trimmed) return fallback;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString().replace(/\/+$/, '');
      }
    } catch {
      // invalid URL -> fallback
    }
    return fallback;
  };

  const allowRemoteBridge =
    raw.allowRemoteBridge !== undefined ? Boolean(raw.allowRemoteBridge) : Boolean(merged.allowRemoteBridge);

  const remoteBridgeToken = (
    raw.remoteBridgeToken !== undefined
      ? String(raw.remoteBridgeToken ?? '').trim()
      : String(merged.remoteBridgeToken ?? '').trim()
  ).slice(0, 256);

  const antigravityHubUrl = normalizeHttpUrl(
    raw.antigravityHubUrl !== undefined ? raw.antigravityHubUrl : merged.antigravityHubUrl,
    DEFAULT_BRIDGE_CONFIG.antigravityHubUrl,
  );

  const antigravityRemoteUrl = normalizeHttpUrl(
    raw.antigravityRemoteUrl !== undefined ? raw.antigravityRemoteUrl : merged.antigravityRemoteUrl,
    DEFAULT_BRIDGE_CONFIG.antigravityRemoteUrl,
  );

  return {
    driveBackupRoot,
    artifactExtensions: normalizeExtList(raw.artifactExtensions, merged.artifactExtensions),
    artifactFolders: normalizeFolderList(raw.artifactFolders, merged.artifactFolders),
    defaultMergeBranch,
    defaultPushRemote,
    stallTimeoutSec,
    backupScheduleMinutes,
    allowRemoteBridge,
    remoteBridgeToken,
    antigravityHubUrl,
    antigravityRemoteUrl,
  };
}

export function getBridgeConfigPath(dataDir) {
  return path.join(path.resolve(dataDir), 'bridge-config.json');
}

export function loadBridgeConfig(dataDir) {
  const cfgPath = getBridgeConfigPath(dataDir);
  const raw = readJsonSafe(cfgPath, null);
  return normalizeBridgeConfig(raw, DEFAULT_BRIDGE_CONFIG);
}

export function saveBridgeConfig(dataDir, patch) {
  const current = loadBridgeConfig(dataDir);
  const next = normalizeBridgeConfig(patch, current);
  const envToken = String(process.env.AGY_BRIDGE_REMOTE_TOKEN || '').trim();
  if (patch?.rotateRemoteBridgeToken === true) {
    next.remoteBridgeToken = generateRemoteBridgeToken();
  } else if (next.allowRemoteBridge === true && !next.remoteBridgeToken) {
    if (current.remoteBridgeToken) {
      next.remoteBridgeToken = current.remoteBridgeToken;
    } else if (!envToken) {
      next.remoteBridgeToken = generateRemoteBridgeToken();
    }
  }
  writeJsonAtomic(
    getBridgeConfigPath(dataDir),
    next,
    next.remoteBridgeToken ? { mode: 0o600 } : undefined,
  );
  return next;
}

async function execGit(cwd, args, { timeoutMs = 15_000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer,
    });
    return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code: 0 };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? ''),
      stderr: redactSecrets(String(err?.stderr || err?.message || 'git failed')),
      code: Number.isInteger(err?.code) ? err.code : 1,
    };
  }
}

function hasNonSecretDirtyChanges(porcelainStdout) {
  return String(porcelainStdout || '')
    .split(/\r?\n/)
    .some((line) => {
      if (!line.trim()) return false;
      if (line.startsWith('?? ')) {
        const p = line.slice(3).trim().replace(/^"|"$/g, '');
        if (SECRET_FILE_RE.test(p)) return false;
      }
      return true;
    });
}

function parseWorktreeList(porcelainText) {
  const entries = [];
  let cur = null;
  for (const rawLine of String(porcelainText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (cur?.worktree) entries.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur?.worktree) entries.push(cur);
      cur = { worktree: line.slice('worktree '.length).trim(), branch: '' };
    } else if (cur && line.startsWith('branch refs/heads/')) {
      cur.branch = line.slice('branch refs/heads/'.length).trim();
    }
  }
  if (cur?.worktree) entries.push(cur);
  return entries;
}

function isRepoCycleActive(repoRoot, store, executor) {
  const targetKey = normCompare(repoRoot);
  if (executor?.activeRuns) {
    for (const run of executor.activeRuns.values()) {
      if (run?.repo && normCompare(run.repo) === targetKey) return true;
    }
  }
  if (typeof executor?.getRepoLockOwner === 'function') {
    const lockOwner = executor.getRepoLockOwner(repoRoot);
    if (lockOwner) return true;
  }
  const cycles = store.listCycles(30, { fresh: true });
  return cycles.some((c) => c?.repo && normCompare(c.repo) === targetKey && c.status === 'executing');
}

function checkTestGate(repoRoot, store) {
  const targetKey = normCompare(repoRoot);
  const targetBase = path.basename(path.resolve(repoRoot)).toLowerCase();
  const cycles = store.listCycles(30, { fresh: true });
  let latestCycle = null;
  let latestCycleTs = NaN;
  for (const c of cycles) {
    if (!c?.repo || normCompare(c.repo) !== targetKey) continue;
    const ts = Date.parse(c.updatedAt || c.createdAt || '');
    const isBetterCycle =
      !latestCycle ||
      (Number.isFinite(ts) &&
        (!Number.isFinite(latestCycleTs) ||
          ts > latestCycleTs ||
          (ts === latestCycleTs && c.status === 'approved' && latestCycle.status !== 'approved')));
    if (isBetterCycle) {
      latestCycle = c;
      latestCycleTs = ts;
    }
  }

  const cleaned =
    typeof store.listCleanedHistory === 'function'
      ? store.listCleanedHistory(60)
      : Array.isArray(store.state?.cleanedHistory)
        ? store.state.cleanedHistory
        : [];
  let latestCleaned = null;
  let latestCleanedTs = NaN;
  for (const e of cleaned) {
    if (!e || typeof e !== 'object') continue;
    if (e.status === 'failed' && e.reason === 'manual') continue;
    const matchesRepo = e.repo
      ? normCompare(e.repo) === targetKey
      : String(e.repoName || '').trim().toLowerCase() === targetBase;
    if (!matchesRepo) continue;
    const ts = Date.parse(e.completedAt || e.cleanedAt || '');
    const isBetterCleaned =
      !latestCleaned ||
      (Number.isFinite(ts) &&
        (!Number.isFinite(latestCleanedTs) ||
          ts > latestCleanedTs ||
          (ts === latestCleanedTs && e.status === 'approved' && latestCleaned.status !== 'approved')));
    if (isBetterCleaned) {
      latestCleaned = e;
      latestCleanedTs = ts;
    }
  }

  if (
    latestCleaned &&
    (!latestCycle ||
      (Number.isFinite(latestCleanedTs) &&
        (!Number.isFinite(latestCycleTs) ||
          latestCleanedTs > latestCycleTs ||
          (latestCleanedTs === latestCycleTs &&
            !(latestCleaned.status === 'failed' && latestCycle.status === 'approved')))))
  ) {
    if (latestCleaned.status === 'failed') {
      return {
        ok: false,
        cycle: latestCleaned,
        message: `Latest Orchestrator cycle (${latestCleaned.id}) ended with status "failed".`,
      };
    }
    return { ok: true, cycle: latestCleaned };
  }

  if (!latestCycle) return { ok: true, cycle: null };
  const latestRound =
    Array.isArray(latestCycle.rounds) && latestCycle.rounds.length > 0
      ? latestCycle.rounds[latestCycle.rounds.length - 1]
      : null;
  if (latestCycle.status === 'failed') {
    return {
      ok: false,
      cycle: latestCycle,
      message: `Latest Orchestrator cycle (${latestCycle.id}) ended with status "failed".`,
    };
  }
  if (latestCycle.status === 'approved') {
    return { ok: true, cycle: latestCycle };
  }
  if (latestRound?.verification?.enforced && latestRound?.verification?.passed === false) {
    return {
      ok: false,
      cycle: latestCycle,
      message: `Latest Orchestrator cycle (${latestCycle.id}) failed verification/Evidence Gate.`,
    };
  }
  return { ok: true, cycle: latestCycle };
}

export async function runBridgeGitPipeline(input = {}, { config, store, executor }) {
  const startedMs = Date.now();
  const {
    repo,
    phaseLabel = 'Fase concluída',
    commitMessage = '',
    requireCleanTests = true,
    doCommit = true,
    doMerge = false,
    mergeTargetBranch = 'auto',
    doPush = false,
    pushRemote = 'origin',
  } = input || {};

  let repoRoot;
  try {
    repoRoot = resolveAllowedRepo(repo, resolveLiveAllowedRepos(config));
  } catch (err) {
    return {
      statusCode: 400,
      body: { ok: false, code: 'INVALID_REPO', message: err?.message || 'Invalid repository.' },
    };
  }

  const repoLockKey = normCompare(repoRoot);
  if (activeGitPipelines.has(repoLockKey)) {
    return {
      statusCode: 409,
      body: {
        ok: false,
        code: 'GIT_PIPELINE_BUSY',
        message: 'A Git pipeline is already running for this repository.',
      },
    };
  }
  activeGitPipelines.add(repoLockKey);
  const heldLocks = [repoLockKey];

  try {
    if (isRepoCycleActive(repoRoot, store, executor)) {
    return {
      statusCode: 409,
      body: {
        ok: false,
        code: 'REPO_CYCLE_EXECUTING',
        message: 'An active Orchestrator cycle is still executing on this repository.',
      },
    };
  }

  if (requireCleanTests) {
    const gate = checkTestGate(repoRoot, store);
    if (!gate.ok) {
      return {
        statusCode: 412,
        body: { ok: false, code: 'TEST_GATE_FAILED', message: gate.message, cycleId: gate.cycle?.id || null },
      };
    }
  }

  const branchRes = await execGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branchRes.ok) {
    return {
      statusCode: 400,
      body: { ok: false, code: 'NOT_A_GIT_REPO', message: 'Selected repository is not a valid Git repository.' },
    };
  }
  let currentBranch = branchRes.stdout.trim();
  const hasHeadRes = await execGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  let hasHead = hasHeadRes.ok;
  let headSha = hasHead ? hasHeadRes.stdout.trim() : null;

  const steps = {
    commit: { status: 'skipped' },
    merge: { status: 'skipped' },
    push: { status: 'skipped' },
  };

  if (doCommit) {
    const statusRes = await execGit(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall']);
    if (!statusRes.ok) {
      return {
        statusCode: 500,
        body: { ok: false, code: 'GIT_STATUS_FAILED', message: statusRes.stderr },
      };
    }

    if (statusRes.stdout.trim()) {
      const addRes = await execGit(repoRoot, ['add', '-A']);
      if (!addRes.ok) {
        return {
          statusCode: 500,
          body: { ok: false, code: 'GIT_ADD_FAILED', message: addRes.stderr },
        };
      }

      const stagedRes = await execGit(repoRoot, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only']);
      if (!stagedRes.ok) {
        return {
          statusCode: 500,
          body: { ok: false, code: 'GIT_STATUS_FAILED', message: stagedRes.stderr || 'git diff --cached failed.' },
        };
      }
      const stagedFiles = stagedRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const secretFiles = stagedFiles.filter((f) => SECRET_FILE_RE.test(f));

      if (secretFiles.length > 0) {
        const unstageArgs = hasHead ? ['reset', 'HEAD', '--', ...secretFiles] : ['rm', '--cached', '-f', '--', ...secretFiles];
        const unstageRes = await execGit(repoRoot, unstageArgs);
        if (!unstageRes.ok) {
          return {
            statusCode: 500,
            body: { ok: false, code: 'GIT_UNSTAGE_FAILED', message: unstageRes.stderr || 'Failed to unstage secret files.' },
          };
        }
      }

      const finalStagedRes = await execGit(repoRoot, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only']);
      if (!finalStagedRes.ok) {
        return {
          statusCode: 500,
          body: { ok: false, code: 'GIT_STATUS_FAILED', message: finalStagedRes.stderr || 'git diff --cached verification failed.' },
        };
      }
      const finalStaged = finalStagedRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (finalStaged.some((f) => SECRET_FILE_RE.test(f))) {
        return {
          statusCode: 500,
          body: { ok: false, code: 'SECRET_FILE_STAGED', message: 'Refusing commit: secret file remained staged after unstage.' },
        };
      }

      if (finalStaged.length > 0) {
        const msg = String(commitMessage || '').trim() || `chore(carbon): ${String(phaseLabel || 'Fase concluída').trim()}`;
        const commitRes = await execGit(repoRoot, ['commit', '-m', msg], { timeoutMs: 30_000 });
        if (!commitRes.ok) {
          return {
            statusCode: 422,
            body: { ok: false, code: 'GIT_COMMIT_FAILED', message: 'git commit failed.', stderr: commitRes.stderr },
          };
        }
        hasHead = true;
        headSha = (await execGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim() || headSha;
        steps.commit = {
          status: 'committed',
          message: msg,
          filesCount: finalStaged.length,
          ...(secretFiles.length > 0 ? { unstagedSecrets: secretFiles } : {}),
          headSha,
        };
      } else {
        steps.commit = {
          status: 'clean_noop',
          ...(secretFiles.length > 0 ? { unstagedSecrets: secretFiles } : {}),
          headSha,
        };
      }
    } else {
      steps.commit = { status: 'clean_noop', headSha };
    }
  }

  let activeWorkdir = repoRoot;
  let activeBranch = currentBranch;

  if (doMerge) {
    let targetBranch = String(mergeTargetBranch || '').trim();
    if (!targetBranch || targetBranch === 'auto') {
      const hasMain = (await execGit(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/main'])).ok;
      if (hasMain) {
        targetBranch = 'main';
      } else {
        const hasMaster = (await execGit(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/master'])).ok;
        targetBranch = hasMaster ? 'master' : '';
      }
    }

    if (targetBranch && !SAFE_GIT_REF_RE.test(targetBranch)) {
      return {
        statusCode: 400,
        body: { ok: false, code: 'INVALID_BRANCH_NAME', message: `Unsafe target branch name: "${targetBranch}".` },
      };
    }

    if (!targetBranch || currentBranch === targetBranch || currentBranch === 'HEAD') {
      steps.merge = { status: 'already_on_target', branch: currentBranch };
    } else {
      const wtRes = await execGit(repoRoot, ['worktree', 'list', '--porcelain']);
      const worktrees = wtRes.ok ? parseWorktreeList(wtRes.stdout) : [];
      const targetWt = worktrees.find((w) => w.branch === targetBranch && normCompare(w.worktree) !== normCompare(repoRoot));

      if (targetWt) {
        if (isRepoCycleActive(targetWt.worktree, store, executor)) {
          return {
            statusCode: 409,
            body: {
              ok: false,
              code: 'REPO_CYCLE_EXECUTING',
              message: `An active Orchestrator cycle is still executing on target worktree: ${targetWt.worktree}`,
            },
          };
        }
        const targetWtLockKey = normCompare(targetWt.worktree);
        if (activeGitPipelines.has(targetWtLockKey)) {
          return {
            statusCode: 409,
            body: {
              ok: false,
              code: 'GIT_PIPELINE_BUSY',
              message: `A Git pipeline is already running for target worktree: ${targetWt.worktree}`,
            },
          };
        }
        activeGitPipelines.add(targetWtLockKey);
        heldLocks.push(targetWtLockKey);
        const wtStatus = await execGit(targetWt.worktree, ['-c', 'core.quotepath=false', 'status', '--porcelain']);
        if (!wtStatus.ok || hasNonSecretDirtyChanges(wtStatus.stdout)) {
          return {
            statusCode: 409,
            body: {
              ok: false,
              code: 'TARGET_WORKTREE_DIRTY',
              message: `Target branch "${targetBranch}" worktree is dirty: ${targetWt.worktree}`,
            },
          };
        }
        const mergeRes = await execGit(targetWt.worktree, ['merge', '--no-edit', currentBranch], { timeoutMs: 30_000 });
        if (!mergeRes.ok) {
          await execGit(targetWt.worktree, ['merge', '--abort']);
          return {
            statusCode: 409,
            body: { ok: false, code: 'MERGE_CONFLICT', message: 'Merge failed with conflict.', stderr: mergeRes.stderr },
          };
        }
        activeWorkdir = targetWt.worktree;
        activeBranch = targetBranch;
        headSha = (await execGit(activeWorkdir, ['rev-parse', 'HEAD'])).stdout.trim() || headSha;
        steps.merge = {
          status: 'merged',
          from: currentBranch,
          into: targetBranch,
          worktree: activeWorkdir,
          headSha,
        };
      } else {
        const dirtyBeforeCheckout = await execGit(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain']);
        if (!dirtyBeforeCheckout.ok || hasNonSecretDirtyChanges(dirtyBeforeCheckout.stdout)) {
          return {
            statusCode: 409,
            body: {
              ok: false,
              code: 'REPO_DIRTY_FOR_MERGE',
              message: 'Working tree has uncommitted changes; commit or stash before merging into target branch.',
            },
          };
        }
        const coRes = await execGit(repoRoot, ['checkout', targetBranch]);
        if (!coRes.ok) {
          return {
            statusCode: 422,
            body: { ok: false, code: 'GIT_CHECKOUT_FAILED', message: `Failed to checkout "${targetBranch}".`, stderr: coRes.stderr },
          };
        }
        const mergeRes = await execGit(repoRoot, ['merge', '--no-edit', currentBranch], { timeoutMs: 30_000 });
        if (!mergeRes.ok) {
          await execGit(repoRoot, ['merge', '--abort']);
          await execGit(repoRoot, ['checkout', currentBranch]);
          return {
            statusCode: 409,
            body: { ok: false, code: 'MERGE_CONFLICT', message: 'Merge failed with conflict.', stderr: mergeRes.stderr },
          };
        }
        activeWorkdir = repoRoot;
        activeBranch = targetBranch;
        headSha = (await execGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim() || headSha;
        steps.merge = { status: 'merged', from: currentBranch, into: targetBranch, headSha };
      }
    }
  }

  if (doPush) {
    const remote = String(pushRemote || 'origin').trim() || 'origin';
    if (!SAFE_GIT_REF_RE.test(remote)) {
      return {
        statusCode: 400,
        body: { ok: false, code: 'INVALID_REMOTE_NAME', message: `Unsafe remote name: "${remote}".` },
      };
    }
    const pushRes = await execGit(activeWorkdir, ['push', remote, activeBranch], { timeoutMs: 45_000 });
    if (!pushRes.ok) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'GIT_PUSH_FAILED', message: 'git push failed.', stderr: pushRes.stderr },
      };
    }
    steps.push = { status: 'pushed', remote, branch: activeBranch };
  }

  const durationMs = Date.now() - startedMs;
  const repoName = path.basename(repoRoot);
  appendToolkitActivity({
    action: 'bridge_git_pipeline',
    status: 'ok',
    title: `Git Pipeline · ${repoName}`,
    detail: `${activeBranch} · commit=${steps.commit.status} merge=${steps.merge.status} push=${steps.push.status}`,
    durationMs,
    meta: { repo: repoName, branch: activeBranch, headSha },
  });

  return {
    statusCode: 200,
    body: {
      ok: true,
      repoName,
      branch: activeBranch,
      headSha,
      steps,
      durationMs,
    },
  };
  } finally {
    for (const k of heldLocks) activeGitPipelines.delete(k);
    invalidateReposInfoCache();
  }
}

function shouldSkipWalkDir(dirName, relSubpath, targetFoldersLower) {
  const nameLower = dirName.toLowerCase();
  const relNorm = relSubpath.replace(/\\/g, '/').toLowerCase();
  const isTargetedFolder = targetFoldersLower.some(
    (f) => relNorm === f || relNorm.startsWith(`${f}/`) || f.startsWith(`${relNorm}/`),
  );
  if (isTargetedFolder) return false;
  if (nameLower === '.git') return true;
  if (SKIP_DIRS.has(nameLower) || SKIP_DIRS.has(dirName)) return true;
  if (/^build/i.test(dirName)) return true;
  return false;
}

function isInsideNoisePath(relPath, targetFoldersLower) {
  const parts = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  let accum = '';
  for (let i = 0; i < parts.length - 1; i++) {
    accum = accum ? `${accum}/${parts[i]}` : parts[i];
    if (shouldSkipWalkDir(parts[i], accum, targetFoldersLower)) {
      return true;
    }
  }
  return false;
}

function matchesTargetFolder(relPath, targetFoldersLower) {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  return targetFoldersLower.some((f) => norm.startsWith(`${f}/`) || norm.includes(`/${f}/`));
}

async function computeFileFingerprint(fullPath, size, mtimeMs) {
  if (size <= SMALL_HASH_THRESHOLD_BYTES) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(fullPath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(`sha256:${hash.digest('hex')}`));
    });
  }
  const fh = await fs.promises.open(fullPath, 'r');
  try {
    const headLen = Math.min(PARTIAL_HASH_CHUNK_BYTES, size);
    const tailLen = Math.min(PARTIAL_HASH_CHUNK_BYTES, Math.max(0, size - headLen));
    const headBuf = Buffer.alloc(headLen);
    const headRead = await fh.read(headBuf, 0, headLen, 0);
    const hash = crypto.createHash('sha256');
    hash.update(String(size));
    hash.update(':');
    hash.update(String(Math.trunc(mtimeMs)));
    hash.update(':');
    hash.update(headBuf.subarray(0, headRead.bytesRead));
    if (tailLen > 0) {
      const tailBuf = Buffer.alloc(tailLen);
      const tailRead = await fh.read(tailBuf, 0, tailLen, size - tailLen);
      hash.update(tailBuf.subarray(0, tailRead.bytesRead));
    }
    return `fast64:${hash.digest('hex')}`;
  } finally {
    await fh.close();
  }
}

function buildGitExcludePathspecs(targetFoldersLower) {
  const specs = ['--', '.'];
  for (const dir of SKIP_DIRS) {
    const lower = dir.toLowerCase();
    const targeted = targetFoldersLower.some((f) => f === lower || f.startsWith(`${lower}/`));
    if (!targeted) {
      specs.push(`:(exclude,glob)**/${dir}/**`, `:(exclude)${dir}`);
    }
  }
  const buildTargeted = targetFoldersLower.some((f) => /^build/i.test(f));
  if (!buildTargeted) {
    specs.push(':(exclude,glob)**/build*/**', ':(exclude,glob)build*');
  }
  return specs;
}

async function streamGitNullLines(cwd, args, onEntry, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let remainder = Buffer.alloc(0);
    let stderr = '';
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore kill error
      }
      finish(new Error(`git ${args[0]} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      const combined = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
      let start = 0;
      let idx;
      while ((idx = combined.indexOf(0, start)) !== -1) {
        const entry = combined.subarray(start, idx).toString('utf8');
        if (entry) onEntry(entry);
        start = idx + 1;
      }
      remainder = start < combined.length ? combined.subarray(start) : Buffer.alloc(0);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (remainder.length > 0) {
        const entry = remainder.toString('utf8');
        if (entry) onEntry(entry);
      }
      if (code === 0) finish(null);
      else finish(new Error(stderr.trim() || `git ${args[0]} exited with code ${code}`));
    });
  });
}

export async function runBridgeDriveBackup(input = {}, { config, store }) {
  const startedMs = Date.now();
  const bridgeConfig = loadBridgeConfig(store.dataDir);
  const {
    repo,
    phaseLabel = 'phase-backup',
    destinationRoot = '',
    extensions,
    folders,
    maxFileSizeMb = 2048,
    incrementalOnly = true,
  } = input || {};

  let repoRoot;
  try {
    repoRoot = resolveAllowedRepo(repo, resolveLiveAllowedRepos(config));
  } catch (err) {
    return {
      statusCode: 400,
      body: { ok: false, code: 'INVALID_REPO', message: err?.message || 'Invalid repository.' },
    };
  }

  const explicitDest = String(destinationRoot || bridgeConfig.driveBackupRoot || '').trim();
  const candidates = explicitDest ? [] : await getCachedDriveCandidatesAsync({ budgetMs: 1000 });
  const rawDest = explicitDest || String(candidates[0] || '').trim();
  if (!rawDest) {
    return {
      statusCode: 400,
      body: {
        ok: false,
        code: 'NO_DRIVE_DESTINATION',
        message: 'No Google Drive backup destination configured or detected on this machine.',
      },
    };
  }
  if (!path.isAbsolute(rawDest)) {
    return {
      statusCode: 400,
      body: {
        ok: false,
        code: 'INVALID_DRIVE_DESTINATION',
        message: 'Backup destinationRoot must be an absolute path.',
      },
    };
  }

  let resolvedDest = path.resolve(rawDest);
  const baseLower = path.basename(resolvedDest).toLowerCase();
  if (baseLower === 'meu drive' || baseLower === 'my drive' || baseLower === 'google drive') {
    resolvedDest = path.join(resolvedDest, 'AGY-Carbon-Backups');
  }

  const repoName = path.basename(repoRoot);
  const repoBackupRoot = path.join(resolvedDest, repoName);

  if (isInsideRoot(resolvedDest, repoRoot) || isInsideRoot(repoBackupRoot, repoRoot)) {
    return {
      statusCode: 400,
      body: {
        ok: false,
        code: 'INVALID_DRIVE_DESTINATION',
        message: 'Backup destination cannot overlap with the source repository.',
      },
    };
  }

  const backupLockKey = normCompare(repoRoot);
  if (activeDriveBackups.has(backupLockKey)) {
    return {
      statusCode: 409,
      body: {
        ok: false,
        code: 'DRIVE_BACKUP_BUSY',
        message: 'A Drive backup is already running for this repository.',
      },
    };
  }
  activeDriveBackups.add(backupLockKey);

  try {

  const targetExts = new Set(
    (Array.isArray(extensions) ? extensions : bridgeConfig.artifactExtensions)
      .map((e) => {
        const s = String(e || '').trim().toLowerCase();
        return s ? (s.startsWith('.') ? s : `.${s}`) : '';
      })
      .filter(Boolean),
  );
  const targetFoldersLower = (Array.isArray(folders) ? folders : bridgeConfig.artifactFolders)
    .map((f) => String(f || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase())
    .filter(Boolean);
  const maxBytes = Math.max(1, Number(maxFileSizeMb) || 2048) * 1024 * 1024;

  const isGitRes = await execGit(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  const isGitRepo = isGitRes.ok && isGitRes.stdout.trim() === 'true';

  const candidateMap = new Map(); // relPath -> { relPath, fullPath, size, mtimeMs }
  const tryRegisterFile = (relPathRaw, fullPath) => {
    const relPath = relPathRaw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!relPath || SECRET_FILE_RE.test(relPath) || isInsideNoisePath(relPath, targetFoldersLower)) return;
    try {
      const lst = fs.lstatSync(fullPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return;
      const realFile = fs.realpathSync(fullPath);
      if (!isInsideRoot(realFile, repoRoot)) return;
      if (lst.size > maxBytes) return;
      candidateMap.set(relPath, { relPath, fullPath: realFile, size: lst.size, mtimeMs: lst.mtimeMs });
    } catch {
      // skip inaccessible file
    }
  };

  if (isGitRepo) {
    const pathspecs = buildGitExcludePathspecs(targetFoldersLower);
    try {
      await Promise.all([
        streamGitNullLines(
          repoRoot,
          ['-c', 'core.quotepath=false', 'ls-files', '--others', '-i', '--exclude-standard', '-z', ...pathspecs],
          (entry) => tryRegisterFile(entry, path.join(repoRoot, entry)),
        ),
        streamGitNullLines(
          repoRoot,
          ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z', ...pathspecs],
          (entry) => tryRegisterFile(entry, path.join(repoRoot, entry)),
        ),
      ]);
    } catch (err) {
      return {
        statusCode: 500,
        body: {
          ok: false,
          code: 'GIT_LS_FILES_FAILED',
          message: err?.message || 'Failed to enumerate repository files for backup.',
        },
      };
    }
  }

  const walkRepo = (dir, relBase = '') => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (shouldSkipWalkDir(ent.name, rel, targetFoldersLower)) continue;
        walkRepo(full, rel);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        const inFolder = matchesTargetFolder(rel, targetFoldersLower);
        const matchesExt = targetExts.has(ext);
        if (isGitRepo) {
          if (inFolder && matchesExt) tryRegisterFile(rel, full);
        } else if (inFolder || matchesExt) {
          tryRegisterFile(rel, full);
        }
      }
    }
  };
  walkRepo(repoRoot);

  const latestIndexPath = path.join(repoBackupRoot, '_latest_index.json');
  const prevIndexRaw = readJsonSafe(latestIndexPath, { files: {} });
  const prevFiles = prevIndexRaw && typeof prevIndexRaw.files === 'object' && prevIndexRaw.files ? prevIndexRaw.files : {};

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const cleanLabel =
    String(phaseLabel || 'phase-backup')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'phase-backup';
  const destinationDir = path.join(repoBackupRoot, `${stamp}_${cleanLabel}`);

  const nextFiles = { ...prevFiles };
  const copiedFiles = [];
  let copiedCount = 0;
  let skippedUnchangedCount = 0;
  let totalBytes = 0;
  const backupNowMs = Date.now();

  const sortedCandidates = [...candidateMap.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
  try {
    for (const item of sortedCandidates) {
      const prev = Object.hasOwn(prevFiles, item.relPath) ? prevFiles[item.relPath] : null;
      // Racy-clean fast-path: skip full SHA-256 disk reads when size & mtime match outside the 2s mtime window
      if (
        incrementalOnly &&
        prev &&
        prev.fingerprint &&
        Number(prev.size) === item.size &&
        Number(prev.mtimeMs) === item.mtimeMs &&
        backupNowMs - item.mtimeMs > 2000
      ) {
        skippedUnchangedCount += 1;
        continue;
      }

      const fingerprint = await computeFileFingerprint(item.fullPath, item.size, item.mtimeMs);
      if (
        incrementalOnly &&
        prev &&
        Number(prev.size) === item.size &&
        String(prev.fingerprint || '') === fingerprint
      ) {
        skippedUnchangedCount += 1;
        nextFiles[item.relPath] = { ...prev, mtimeMs: item.mtimeMs };
        continue;
      }

      const destFile = path.join(destinationDir, item.relPath);
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      await fs.promises.copyFile(item.fullPath, destFile);
      copiedCount += 1;
      totalBytes += item.size;
      copiedFiles.push({ relPath: item.relPath, size: item.size, fingerprint });
      nextFiles[item.relPath] = {
        size: item.size,
        mtimeMs: item.mtimeMs,
        fingerprint,
        lastBackedUpAt: new Date().toISOString(),
      };
    }

    let finalDestinationDir = null;
    if (copiedCount > 0) {
      fs.mkdirSync(destinationDir, { recursive: true });
      writeJsonAtomic(path.join(destinationDir, 'backup-manifest.json'), {
        bridgeVersion: BRIDGE_VERSION,
        repoName,
        repoPath: repoRoot,
        phaseLabel: String(phaseLabel || 'phase-backup'),
        createdAt: new Date().toISOString(),
        incrementalOnly: Boolean(incrementalOnly),
        copiedCount,
        skippedUnchangedCount,
        totalBytes,
        files: copiedFiles,
      });
      writeJsonAtomic(latestIndexPath, {
        repoName,
        updatedAt: new Date().toISOString(),
        files: nextFiles,
      });
      finalDestinationDir = destinationDir;
    }

    const durationMs = Date.now() - startedMs;
    appendToolkitActivity({
      action: 'bridge_drive_backup',
      status: 'ok',
      title: `Drive Backup · ${repoName}`,
      detail: `copied=${copiedCount}, skipped=${skippedUnchangedCount}, bytes=${totalBytes}`,
      durationMs,
      meta: { repo: repoName, destinationDir: finalDestinationDir, copiedCount, skippedUnchangedCount },
    });

    return {
      statusCode: 200,
      body: {
        ok: true,
        repoName,
        destinationDir: finalDestinationDir,
        copiedCount,
        skippedUnchangedCount,
        totalBytes,
        files: copiedFiles,
        durationMs,
      },
    };
  } catch (err) {
    return {
      statusCode: 500,
      body: {
        ok: false,
        code: 'DRIVE_BACKUP_FAILED',
        message: err?.message || 'Drive backup I/O failed.',
      },
    };
  }
  } finally {
    activeDriveBackups.delete(backupLockKey);
  }
}

export async function handleBridgeRequest(
  req,
  res,
  {
    pathname,
    searchParams = null,
    config,
    store,
    executor,
    driveService = null,
    nb3Service = null,
    planQueueService = null,
    readBody,
    sendJson,
    listReposFn,
    detectDriveFn,
    bridgeEvents = null,
    getMcpTelemetry = null,
    getPublicTunnelTelemetry = null,
    instanceId = null,
    server = null,
  },
) {
  const bridgeConfig = loadBridgeConfig(store.dataDir);
  const effectiveRemoteToken = resolveEffectiveRemoteToken(bridgeConfig, config);
  const access = verifyBridgeAccess(req, { bridgeConfig, config, pathname, searchParams });
  if (!access.ok) {
    return sendJson(res, access.status, { ok: false, code: access.code, message: access.message });
  }

  let fallbackDriveService = null;
  const getDrive = () => {
    if (driveService) return driveService;
    if (!fallbackDriveService) {
      fallbackDriveService = createDriveService({
        dataDir: store.dataDir,
        config,
        detectDriveCandidatesFn: detectDriveFn || detectDriveCandidatesAsync,
        onEvent: bridgeEvents ? (type, data) => bridgeEvents.emit(type, data) : null,
      });
    }
    return fallbackDriveService;
  };
  const cleanupFallbackDrive = () => {
    if (fallbackDriveService) {
      try {
        fallbackDriveService.shutdown();
      } catch {
        // ignore
      }
      fallbackDriveService = null;
    }
  };

  if (access.isPreflight) {
    res.writeHead(204, {
      Allow: 'GET, POST, OPTIONS',
      'Cache-Control': 'no-store',
      ...access.corsHeaders,
    });
    return res.end();
  }

  const respond = (status, data, extraHeaders = {}) =>
    sendJson(res, status, data, { ...access.corsHeaders, ...extraHeaders });

  const sanitizeConfig = (cfg) =>
    sanitizeBridgeConfigForResponse(cfg, {
      isLoopback: access.isLoopback,
      client: access.client,
      effectiveToken: resolveEffectiveRemoteToken(cfg, config),
    });

  const readMcpTelemetry = () => {
    const fallback = {
      lastMcpActivityAt: null,
      lastMcpMethod: null,
      lastMcpToolName: null,
      totalMcpCalls: 0,
      activeSseStreams: 0,
      connectorWarm: false,
    };
    if (typeof getMcpTelemetry !== 'function') return fallback;
    try {
      const raw = getMcpTelemetry();
      return raw && typeof raw === 'object' ? { ...fallback, ...raw } : fallback;
    } catch {
      return fallback;
    }
  };

  const readPublicTunnelTelemetry = () => {
    const publicUrl = String(config?.publicUrl || '').trim();
    const fallback = {
      configured: Boolean(publicUrl),
      publicUrl,
      healthy: Boolean(publicUrl),
      lastCheckedAt: null,
      consecutiveFailures: 0,
    };
    if (typeof getPublicTunnelTelemetry !== 'function') return fallback;
    try {
      const raw = getPublicTunnelTelemetry();
      return raw && typeof raw === 'object' ? { ...fallback, ...raw } : fallback;
    } catch {
      return fallback;
    }
  };

  const readNb3Status = () => {
    if (!nb3Service || typeof nb3Service.getStatus !== 'function') return null;
    try {
      return nb3Service.getStatus();
    } catch {
      return null;
    }
  };

  const readPlanQueues = () => {
    if (!planQueueService || typeof planQueueService.listQueues !== 'function') return [];
    try {
      return planQueueService.listQueues();
    } catch {
      return [];
    }
  };

  if (req.method === 'GET' && pathname === '/bridge/events') {
    if (server && server.listening === false) {
      return respond(
        503,
        { ok: false, code: 'SERVER_CLOSING', message: 'Server is shutting down.' },
        { Connection: 'close' },
      );
    }

    let queryParams = searchParams;
    if (!queryParams) {
      const rawUrl = String(req.url || '');
      const qIdx = rawUrl.indexOf('?');
      queryParams = qIdx !== -1 ? new URLSearchParams(rawUrl.slice(qIdx + 1)) : new URLSearchParams();
    }

    const rawSinceParam = queryParams.get('since');
    const rawLastEventId = req.headers?.['last-event-id'];
    const rawSince =
      rawSinceParam !== null && String(rawSinceParam).trim() !== ''
        ? String(rawSinceParam).trim()
        : rawLastEventId !== undefined && String(rawLastEventId).trim() !== ''
          ? String(rawLastEventId).trim()
          : '';
    const hasSince = rawSince !== '' && /^\d+$/.test(rawSince);
    const sinceSeq = hasSince ? Math.max(0, Number.parseInt(rawSince, 10) || 0) : 0;

    const accept = String(req.headers?.accept || '').trim();
    const forceStream = queryParams.get('stream') === '1';
    const rejectsEventStream = /\btext\/event-stream(?:[^,]*);\s*q=0(?:\.0+)?(?:\s*[,;]|$)/i.test(accept);
    const acceptsEventStream = /\btext\/event-stream\b(?![^,]*;\s*q=0(?:\.0+)?(?:\s*[,;]|$))/i.test(accept);
    const acceptsJson = /\bapplication\/json\b(?![^,]*;\s*q=0(?:\.0+)?(?:\s*[,;]|$))/i.test(accept);
    const acceptsWildcard = /\*\/\*(?![^,]*;\s*q=0(?:\.0+)?(?:\s*[,;]|$))/.test(accept);

    if (rejectsEventStream && (forceStream || !acceptsJson)) {
      return respond(406, {
        ok: false,
        code: 'NOT_ACCEPTABLE',
        message: 'Accept header rejects text/event-stream.',
      });
    }

    if (!forceStream && acceptsJson && !acceptsEventStream && !acceptsWildcard) {
      return respond(200, {
        ok: true,
        latestEventSeq: bridgeEvents ? bridgeEvents.latestSeq : 0,
        events: bridgeEvents
          ? hasSince
            ? bridgeEvents.getEventsSince(sinceSeq)
            : bridgeEvents.getRecent(50)
          : [],
      });
    }

    if (!bridgeEvents) {
      return respond(503, {
        ok: false,
        code: 'EVENT_HUB_UNAVAILABLE',
        message: 'Bridge event stream is unavailable.',
      });
    }

    store.reloadIfChanged();
    const activeCyclesCount = store.listCycles(30).filter((c) => !TERMINAL_STATUSES.has(c.status)).length;
    const tabSnapshot = getBridgeTabSnapshot(store.dataDir);
    const helloPayload = {
      bridgeVersion: BRIDGE_VERSION,
      now: new Date().toISOString(),
      activeCyclesCount,
      lsConnected: executor.hasConversationService(),
      mcpTelemetry: readMcpTelemetry(),
      publicTunnel: readPublicTunnelTelemetry(),
      driveStatus: driveService ? driveService.getStatusSummary() : null,
      nb3Status: readNb3Status(),
      planQueues: readPlanQueues(),
      geminiTabs: tabSnapshot.geminiTabs,
      pendingQuestions: tabSnapshot.pendingQuestions,
      pendingPermissions: tabSnapshot.pendingPermissions,
      coordination: getBridgeCoordinationSnapshot(store.dataDir),
      latestEventSeq: bridgeEvents.latestSeq,
    };

    bridgeEvents.attachSubscriber(req, res, {
      sinceSeq,
      replay: hasSince,
      corsHeaders: access.corsHeaders,
      server,
      helloPayload,
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/bridge/status') {
    store.reloadIfChanged();
    store.reconcileSupersededCycles?.({ excludeCycleIds: executor?.activeRuns });
    const isLight =
      searchParams?.get('light') === '1' ||
      String(req.url || '').includes('light=1');
    const liveAllowedRepos = resolveLiveAllowedRepos(config);
    const allowedRepos = isLight ? [] : liveAllowedRepos;
    const [repos, driveCandidates] = isLight
      ? [[], []]
      : await Promise.all([
          getCachedReposInfo(allowedRepos, { budgetMs: 250, listReposFn }),
          getCachedDriveCandidatesAsync({ budgetMs: 150, detectDriveFn }),
        ]);
    const allCycles = store.listCycles(30);
    const tmpRealForStatus = resolveTmpRealpath();
    const cycleById = new Map();
    const artifactsByCycleId = new Map();
    const getStatusArtifacts = (cycle) => {
      if (!cycle?.id) return [];
      if (artifactsByCycleId.has(cycle.id)) return artifactsByCycleId.get(cycle.id);
      const allowedRepo = resolveAllowedCycleRepoForVisuals(cycle.repo, liveAllowedRepos);
      const list = getCachedCycleVisualArtifactsForStatus(cycle, tmpRealForStatus, allowedRepo);
      artifactsByCycleId.set(cycle.id, list);
      return list;
    };

    const activeCycles = allCycles
      .filter((c) => !TERMINAL_STATUSES.has(c.status))
      .map((c) => {
        const latestRound = Array.isArray(c.rounds) && c.rounds.length > 0 ? c.rounds[c.rounds.length - 1] : null;
        const { progressPct, stageLabel } = computeCycleProgress(c, latestRound);
        return {
          id: c.id,
          title: c.title,
          repoName: c.repoName,
          repoPath: c.repo,
          ...(c.planQueueId
            ? {
                planQueueId: c.planQueueId,
                planQueueIndex: c.planQueueIndex ?? null,
                planQueueTotal: c.planQueueTotal ?? null,
              }
            : {}),
          status: c.status,
          iteration: c.iteration,
          maxIterations: c.maxIterations,
          executorModel: c.executorModel,
          updatedAt: c.updatedAt,
          createdAt: c.createdAt,
          conversationId: c.conversationId || latestRound?.conversationId || null,
          conversationIds: Array.isArray(c.conversationIds) ? c.conversationIds.slice(-6) : [],
          antigravityRunning: Boolean(executor?.activeRuns?.has?.(c.id) || c.status === 'executing'),
          latestStep: latestRound?.liveSteps?.at(-1) || null,
          progressPct,
          stageLabel,
          verificationPassed: latestRound?.verification?.passed ?? null,
          testsAfterLastEdit: latestRound?.verification?.testsAfterLastEdit ?? null,
          diffStatShort: summarizeDiffStat(latestRound?.diffStat),
          durationMs: extractRoundDurationMs(latestRound),
          combinedTotalTokens: extractRoundCombinedTokens(latestRound),
          visualArtifacts: getStatusArtifacts(c),
        };
      });
    const seenIds = new Set();
    const merged = [];
    for (const c of allCycles) {
      if (!c?.id || seenIds.has(c.id)) continue;
      if (isLight && !TERMINAL_STATUSES.has(c.status)) continue;
      seenIds.add(c.id);
      cycleById.set(c.id, c);
      const latestRound = Array.isArray(c.rounds) && c.rounds.length > 0 ? c.rounds[c.rounds.length - 1] : null;
      const { progressPct, stageLabel } = computeCycleProgress(c, latestRound);
      merged.push({
        id: c.id,
        title: c.title,
        repoName: c.repoName,
        repoPath: c.repo,
        ...(c.planQueueId
          ? {
              planQueueId: c.planQueueId,
              planQueueIndex: c.planQueueIndex ?? null,
              planQueueTotal: c.planQueueTotal ?? null,
            }
          : {}),
        status: c.status,
        iteration: c.iteration,
        maxIterations: c.maxIterations,
        executorModel: c.executorModel,
        updatedAt: c.updatedAt,
        conversationId: c.conversationId || latestRound?.conversationId || null,
        conversationIds: Array.isArray(c.conversationIds) ? c.conversationIds.slice(-6) : [],
        verdict: latestRound?.review?.verdict || null,
        progressPct,
        stageLabel,
        ...(c.supersededBy ? { supersededBy: c.supersededBy } : {}),
        verificationPassed: latestRound?.verification?.passed ?? null,
        diffStatShort: summarizeDiffStat(latestRound?.diffStat),
        durationMs: extractRoundDurationMs(latestRound),
        combinedTotalTokens: extractRoundCombinedTokens(latestRound),
        visualArtifacts: [],
      });
    }
    const cleanedHistory =
      typeof store.listCleanedHistory === 'function'
        ? store.listCleanedHistory(30)
        : Array.isArray(store.state?.cleanedHistory)
          ? store.state.cleanedHistory.slice(0, 30)
          : [];
    for (const e of cleanedHistory) {
      if (!e?.id || seenIds.has(e.id)) continue;
      if (e.status === 'failed' && e.reason === 'manual') continue;
      seenIds.add(e.id);
      const { progressPct, stageLabel } = computeCycleProgress(e, null);
      merged.push({
        id: e.id,
        title: e.title,
        repoName: e.repoName,
        repoPath: e.repo || '',
        status: e.status,
        iteration: e.iteration,
        maxIterations: e.maxIterations,
        executorModel: e.executorModel,
        updatedAt: e.completedAt || e.cleanedAt,
        conversationId: e.conversationId || null,
        conversationIds: Array.isArray(e.conversationIds) ? e.conversationIds.slice(-6) : [],
        verdict: e.status === 'approved' ? 'approved' : null,
        progressPct,
        stageLabel,
        verificationPassed: e.status === 'approved' ? true : null,
        diffStatShort: '',
        durationMs: null,
        combinedTotalTokens: null,
        visualArtifacts: [],
      });
    }
    merged.sort((a, b) => {
      const diff = (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
      if (diff !== 0) return diff;
      return (b.status === 'approved' ? 1 : 0) - (a.status === 'approved' ? 1 : 0);
    });
    const recentCycles = isLight ? [] : merged.slice(0, 12);
    const recentTerminalCycles = merged.filter((item) => TERMINAL_STATUSES.has(item.status)).slice(0, 12);
    for (const item of [...recentCycles, ...recentTerminalCycles]) {
      const srcCycle = cycleById.get(item.id);
      if (srcCycle) item.visualArtifacts = getStatusArtifacts(srcCycle);
    }

    const lsConnected = executor.hasConversationService();
    let driveStatusSummary = null;
    try {
      const detectedRoot = Array.isArray(driveCandidates) && driveCandidates.length > 0 ? driveCandidates[0] : null;
      if (driveService) {
        driveStatusSummary = driveService.getStatusSummary({ detectedLocalDriveRoot: detectedRoot });
      } else {
        const tmpDrive = getDrive();
        driveStatusSummary = tmpDrive.getStatusSummary({ detectedLocalDriveRoot: detectedRoot });
        cleanupFallbackDrive();
      }
    } catch {
      cleanupFallbackDrive();
      driveStatusSummary = null;
    }
    return respond(200, {
      ok: true,
      light: isLight,
      bridgeVersion: BRIDGE_VERSION,
      service: 'agy-gemini-orchestrator',
      now: new Date().toISOString(),
      server: {
        host: config.host,
        port: config.port,
        pid: process.pid,
        instanceId: instanceId || null,
        execBackend: lsConnected ? 'conversation' : 'cli',
        lsConnected,
        activeRuns: executor.activeRuns.size,
        autoAnalise: Boolean(config.autoAnalise),
      },
      antigravity: {
        lsConnected,
        execBackend: lsConnected ? 'conversation' : 'cli',
        hubUrl: bridgeConfig.antigravityHubUrl,
        remoteUrl: bridgeConfig.antigravityRemoteUrl,
      },
      mcpTelemetry: readMcpTelemetry(),
      publicTunnel: readPublicTunnelTelemetry(),
      driveStatus: driveStatusSummary,
      nb3Status: readNb3Status(),
      planQueues: readPlanQueues(),
      ...getBridgeTabSnapshot(store.dataDir),
      coordination: getBridgeCoordinationSnapshot(store.dataDir),
      latestEventSeq: bridgeEvents ? bridgeEvents.latestSeq : 0,
      recentEvents: isLight ? [] : bridgeEvents ? bridgeEvents.getRecent(25) : [],
      repos,
      activeCycles,
      recentCycles,
      recentTerminalCycles,
      driveCandidates,
      bridgeConfig: sanitizeBridgeConfigForResponse(bridgeConfig, {
        isLoopback: access.isLoopback,
        client: access.client,
        effectiveToken: effectiveRemoteToken,
      }),
    });
  }

  if (req.method === 'GET' && pathname === '/bridge/cycle-diff') {
    let queryParams = searchParams;
    if (!queryParams) {
      const rawUrl = String(req.url || '');
      const qIdx = rawUrl.indexOf('?');
      queryParams = qIdx !== -1 ? new URLSearchParams(rawUrl.slice(qIdx + 1)) : new URLSearchParams();
    }
    const cycleId = String(queryParams.get('cycleId') ?? queryParams.get('cycle_id') ?? '').trim();
    if (!cycleId) {
      return respond(400, { ok: false, code: 'INVALID_CYCLE_ID', message: 'cycleId is required.' });
    }
    const cycle = store.getCycle(cycleId, { fresh: true });
    if (!cycle) {
      return respond(404, { ok: false, code: 'CYCLE_NOT_FOUND', message: `Cycle not found: ${cycleId}` });
    }
    const latestRound = Array.isArray(cycle.rounds) && cycle.rounds.length > 0 ? cycle.rounds[cycle.rounds.length - 1] : null;
    let gitStatus = String(latestRound?.gitStatus || '');
    let diffStat = String(latestRound?.diffStat || '');
    let diffPreview = String(latestRound?.diffPreview || '');

    if (!diffPreview && cycle.repo) {
      try {
        const allowedRepo = resolveAllowedRepo(cycle.repo, resolveLiveAllowedRepos(config));
        const liveSnap = await getGitSnapshot(allowedRepo);
        if (liveSnap && liveSnap.isGit !== false) {
          if (!gitStatus && liveSnap.status) gitStatus = redactSecrets(String(liveSnap.status));
          if (!diffStat && liveSnap.diffStat) diffStat = redactSecrets(String(liveSnap.diffStat));
          const liveDiff = liveSnap.diff ?? liveSnap.diffPreview ?? '';
          if (!diffPreview && liveDiff) diffPreview = redactSecrets(String(liveDiff));
        }
      } catch {
        // non-fatal if repo is not allowed or git unavailable
      }
    }

    return respond(200, {
      ok: true,
      cycleId: cycle.id,
      title: cycle.title,
      repoName: cycle.repoName,
      status: cycle.status,
      iteration: cycle.iteration,
      gitStatus,
      diffStat,
      diffStatShort: summarizeDiffStat(diffStat),
      diffPreview,
    });
  }

  if (req.method === 'GET' && pathname === '/bridge/cycle-artifact') {
    let queryParams = searchParams;
    if (!queryParams) {
      const rawUrl = String(req.url || '');
      const qIdx = rawUrl.indexOf('?');
      queryParams = qIdx !== -1 ? new URLSearchParams(rawUrl.slice(qIdx + 1)) : new URLSearchParams();
    }
    const cycleId = String(queryParams.get('cycleId') ?? queryParams.get('cycle_id') ?? '').trim();
    if (!cycleId) {
      return respond(400, { ok: false, code: 'INVALID_CYCLE_ID', message: 'cycleId is required.' });
    }
    const rawIdx = String(queryParams.get('index') ?? '').trim();
    if (!/^\d+$/.test(rawIdx)) {
      return respond(400, { ok: false, code: 'INVALID_ARTIFACT_INDEX', message: 'index must be an integer 0..3.' });
    }
    const idx = Number.parseInt(rawIdx, 10);
    if (idx < 0 || idx >= MAX_VISUAL_ARTIFACTS) {
      return respond(400, { ok: false, code: 'INVALID_ARTIFACT_INDEX', message: 'index must be in range 0..3.' });
    }
    const cycle = store.getCycle(cycleId, { fresh: true });
    if (!cycle) {
      return respond(404, { ok: false, code: 'CYCLE_NOT_FOUND', message: `Cycle not found: ${cycleId}` });
    }
    const allowedRepo = resolveAllowedCycleRepoForVisuals(cycle.repo, resolveLiveAllowedRepos(config));
    const artifacts = resolveCycleVisualArtifactsInternal(cycle, { allowedRepo });
    const artifact = artifacts.find((a) => a.index === idx);
    if (!artifact) {
      return respond(404, { ok: false, code: 'ARTIFACT_NOT_FOUND', message: `Artifact index ${idx} not found for cycle ${cycleId}.` });
    }
    const allowedRoots = getAllowedVisualRoots(cycle, undefined, { allowedRepo });
    let verifiedPath;
    let st;
    try {
      verifiedPath = fs.realpathSync(artifact.realPath);
      st = fs.statSync(verifiedPath);
    } catch {
      return respond(404, { ok: false, code: 'ARTIFACT_NOT_FOUND', message: 'Artifact file is no longer available.' });
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_VISUAL_ARTIFACT_BYTES || !allowedRoots.some((root) => isInsideRoot(verifiedPath, root))) {
      return respond(403, { ok: false, code: 'ARTIFACT_FORBIDDEN', message: 'Artifact path failed confinement or size check.' });
    }

    res.writeHead(200, {
      'Content-Type': artifact.mimeType,
      'Content-Length': String(st.size),
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
      ...access.corsHeaders,
    });
    const stream = fs.createReadStream(verifiedPath, { start: 0, end: st.size - 1 });
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.on('error', () => {
      if (!res.headersSent) {
        respond(500, { ok: false, code: 'ARTIFACT_READ_ERROR', message: 'Failed reading artifact.' });
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
    return;
  }

  if (req.method === 'GET' && pathname === '/bridge/drive/status') {
    try {
      const status = await getDrive().getStatus();
      return respond(200, { ok: true, ...status });
    } catch (err) {
      return respond(500, { ok: false, code: 'DRIVE_STATUS_FAILED', message: err?.message || String(err) });
    } finally {
      cleanupFallbackDrive();
    }
  }

  if (req.method === 'GET' && pathname === '/bridge/drive/list') {
    let queryParams = searchParams;
    if (!queryParams) {
      const rawUrl = String(req.url || '');
      const qIdx = rawUrl.indexOf('?');
      queryParams = qIdx !== -1 ? new URLSearchParams(rawUrl.slice(qIdx + 1)) : new URLSearchParams();
    }
    const drivePath = String(queryParams.get('path') ?? queryParams.get('drive_path') ?? '').trim();
    const query = String(queryParams.get('query') ?? '').trim();
    const pageSize = queryParams.get('pageSize') ?? queryParams.get('page_size');
    try {
      const listed = await getDrive().listDriveFiles({ drivePath, query, pageSize });
      return respond(200, listed);
    } catch (err) {
      const msg = err?.message || String(err);
      const status = /not connected|not authenticated/i.test(msg) ? 409 : /invalid/i.test(msg) ? 400 : 500;
      return respond(status, { ok: false, code: 'DRIVE_LIST_FAILED', message: msg });
    } finally {
      cleanupFallbackDrive();
    }
  }

  if (req.method === 'GET' && pathname === '/bridge/colab/jobs') {
    try {
      const jobs = getDrive().listColabJobs();
      return respond(200, { ok: true, count: jobs.length, jobs });
    } finally {
      cleanupFallbackDrive();
    }
  }

  if (req.method === 'GET' && pathname === '/bridge/plan-queues') {
    let queryParams = searchParams;
    if (!queryParams) {
      const rawUrl = String(req.url || '');
      const qIdx = rawUrl.indexOf('?');
      queryParams = qIdx !== -1 ? new URLSearchParams(rawUrl.slice(qIdx + 1)) : new URLSearchParams();
    }
    const qid = String(queryParams.get('queueId') ?? queryParams.get('queue_id') ?? '').trim();
    if (qid) {
      const queue = planQueueService?.getQueue?.(qid) || null;
      if (!queue) {
        return respond(404, { ok: false, code: 'PLAN_QUEUE_NOT_FOUND', message: `Plan queue not found: ${qid}` });
      }
      return respond(200, { ok: true, queue });
    }
    const repo = String(queryParams.get('repo') ?? '').trim();
    const status = String(queryParams.get('status') ?? '').trim();
    const limit = queryParams.get('limit');
    const queues = planQueueService?.listQueues ? planQueueService.listQueues({ repo, status, limit }) : [];
    return respond(200, { ok: true, count: queues.length, queues });
  }

  if (req.method === 'GET' && pathname === '/bridge/mcp-health') {
    const mcp = readMcpTelemetry();
    const lastMs = mcp.lastMcpActivityAt ? Date.parse(mcp.lastMcpActivityAt) : NaN;
    const warmAgeSecs =
      mcp.warmAgeSecs !== undefined
        ? mcp.warmAgeSecs
        : Number.isFinite(lastMs)
          ? Math.max(0, Math.round((Date.now() - lastMs) / 1000))
          : null;
    return respond(200, {
      ok: true,
      connectorWarm: Boolean(mcp.connectorWarm),
      lastMcpActivityAt: mcp.lastMcpActivityAt || null,
      warmAgeSecs,
      activeSseStreams: Number(mcp.activeSseStreams) || 0,
      activeSessionCount: Number(mcp.activeSessionCount) || 0,
      lastMcpToolName: mcp.lastMcpToolName || null,
      lastMcpError: mcp.lastMcpError || null,
      publicTunnel: readPublicTunnelTelemetry(),
    });
  }

  if (req.method === 'GET' && pathname === '/bridge/context-snippet') {
    let queryParams = searchParams;
    if (!queryParams) {
      const rawUrl = String(req.url || '');
      const qIdx = rawUrl.indexOf('?');
      queryParams = qIdx !== -1 ? new URLSearchParams(rawUrl.slice(qIdx + 1)) : new URLSearchParams();
    }
    const rawRepo = String(queryParams.get('repo') ?? '').trim();
    if (!rawRepo) {
      return respond(400, { ok: false, code: 'INVALID_REPO', message: 'repo query parameter is required.' });
    }
    let allowedRepo;
    try {
      allowedRepo = resolveAllowedRepo(rawRepo, resolveLiveAllowedRepos(config));
    } catch (err) {
      const msg = err?.message || String(err);
      const status = /not in allowedRepos/i.test(msg) ? 403 : 400;
      return respond(status, { ok: false, code: 'REPO_NOT_ALLOWED', message: msg });
    }

    const rawMax = Number(queryParams.get('maxChars') ?? queryParams.get('max_chars') ?? 2500);
    const maxChars = Number.isFinite(rawMax) ? Math.max(400, Math.min(6000, Math.floor(rawMax))) : 2500;
    const repoName = path.basename(allowedRepo);
    const brainSnippet = formatRepoBrainCompactSnippet(allowedRepo, {
      dataDir: store.dataDir,
      maxChars: Math.min(1200, Math.floor(maxChars * 0.5)),
    });
    const gitSnap = await getGitSnapshot(allowedRepo).catch(() => ({ isGit: false, branch: null, status: '', diffStat: '' }));
    let recentCommits = [];
    if (gitSnap?.isGit) {
      try {
        const { stdout } = await execFileAsync('git', ['log', '--oneline', '-n', '6'], {
          cwd: allowedRepo,
          windowsHide: true,
          timeout: 5000,
        });
        recentCommits = String(stdout || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 6);
      } catch {
        recentCommits = [];
      }
    }
    store.reloadIfChanged();
    const repoKey = normCompare(allowedRepo);
    const repoCycles = store
      .listCycles(20)
      .filter((c) => c?.repo && normCompare(c.repo) === repoKey && c.status !== 'superseded')
      .slice(0, 3);

    const sections = [`Repository: ${repoName} (${allowedRepo})`];
    if (gitSnap?.isGit) {
      const dirtyLines = String(gitSnap.status || '').split(/\r?\n/).filter(Boolean).length;
      sections.push(`Git: branch=${gitSnap.branch || 'detached'}, dirtyFiles=${dirtyLines}${gitSnap.diffStat ? ` (${summarizeDiffStat(gitSnap.diffStat) || 'changes present'})` : ''}`);
    }
    if (recentCommits.length > 0) {
      sections.push(`Recent Commits:\n${recentCommits.map((c) => `- ${c}`).join('\n')}`);
    }
    if (repoCycles.length > 0) {
      sections.push(
        `Recent Cycles:\n${repoCycles.map((c) => `- ${c.id} [${c.status}] R${c.iteration}/${c.maxIterations}: ${c.title}`).join('\n')}`,
      );
    }
    if (brainSnippet) {
      sections.push(`Repo Brain:\n${brainSnippet}`);
    }
    const snippet = redactSecrets(sections.join('\n\n')).slice(0, maxChars);
    return respond(200, {
      ok: true,
      repoName,
      repoPath: allowedRepo,
      branch: gitSnap?.branch || null,
      dirtyCount: String(gitSnap?.status || '').split(/\r?\n/).filter(Boolean).length,
      snippet,
      stats: {
        chars: snippet.length,
        maxChars,
        cyclesIncluded: repoCycles.length,
        commitsIncluded: recentCommits.length,
      },
    });
  }

  if (req.method === 'GET' && pathname === '/bridge/nb3/status') {
    if (!nb3Service) {
      return respond(503, { ok: false, code: 'NB3_SERVICE_UNAVAILABLE', message: 'NB3 queue service is unavailable.' });
    }
    try {
      const status = await nb3Service.getStatus();
      return respond(200, status && typeof status === 'object' ? { ok: true, ...status } : { ok: true, status });
    } catch (err) {
      return respond(500, { ok: false, code: 'NB3_STATUS_FAILED', message: err?.message || String(err) });
    }
  }

  if (req.method === 'GET' && pathname === '/bridge/nb3/items') {
    if (!nb3Service) {
      return respond(503, { ok: false, code: 'NB3_SERVICE_UNAVAILABLE', message: 'NB3 queue service is unavailable.' });
    }
    let queryParams = searchParams;
    if (!queryParams) {
      const rawUrl = String(req.url || '');
      const qIdx = rawUrl.indexOf('?');
      queryParams = qIdx !== -1 ? new URLSearchParams(rawUrl.slice(qIdx + 1)) : new URLSearchParams();
    }
    const batchId = String(queryParams.get('batchId') ?? queryParams.get('batch_id') ?? '').trim() || undefined;
    const statusFilter = String(queryParams.get('status') ?? '').trim() || undefined;
    const repo = String(queryParams.get('repo') ?? '').trim() || undefined;
    const rawLimit = queryParams.get('limit');
    const limit = rawLimit !== null && rawLimit !== '' && Number.isFinite(Number(rawLimit)) ? Number(rawLimit) : undefined;
    try {
      const result = await nb3Service.listItems({ batchId, status: statusFilter, repo, limit });
      if (Array.isArray(result)) {
        return respond(200, { ok: true, count: result.length, items: result });
      }
      if (result && typeof result === 'object') {
        return respond(200, { ok: true, ...result });
      }
      return respond(200, { ok: true, count: 0, items: [] });
    } catch (err) {
      const msg = err?.message || String(err);
      const status = /invalid|must be/i.test(msg) ? 400 : 500;
      return respond(status, { ok: false, code: 'NB3_ITEMS_FAILED', message: msg });
    }
  }

  if (req.method === 'POST' && (pathname === '/bridge/nb3/enqueue' || pathname === '/bridge/nb3/control')) {
    if (!nb3Service) {
      return respond(503, { ok: false, code: 'NB3_SERVICE_UNAVAILABLE', message: 'NB3 queue service is unavailable.' });
    }
    const raw = await readBody(req);
    let body = {};
    if (raw && raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {
        return respond(400, { ok: false, code: 'INVALID_JSON', message: 'Invalid JSON request body.' });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return respond(400, { ok: false, code: 'INVALID_JSON', message: 'Request body must be a JSON object.' });
      }
    }
    try {
      const result =
        pathname === '/bridge/nb3/enqueue' ? await nb3Service.enqueue(body) : await nb3Service.control(body);
      if (result && typeof result === 'object') {
        if (result.ok === false) {
          const msg = String(result.error || result.message || 'NB3 operation rejected.');
          const status = result.statusCode || (/not found/i.test(msg) ? 404 : /confirm|lock|busy|cannot/i.test(msg) ? 409 : 400);
          return respond(status, { code: result.code || 'NB3_OPERATION_FAILED', ...result, ok: false });
        }
        return respond(200, 'ok' in result ? result : { ok: true, ...result });
      }
      return respond(200, { ok: true, result });
    } catch (err) {
      const msg = err?.message || String(err);
      const code = err?.code || 'NB3_OPERATION_FAILED';
      const status =
        err?.statusCode ||
        (/not found/i.test(msg)
          ? 404
          : /forbidden|blocked|traversal|symlink|sensitive|unc|outside|not in allowedRepos/i.test(msg)
            ? 403
            : /busy|lock|confirm|already|cannot|conflict|paused/i.test(msg)
              ? 409
              : /invalid|required|must be/i.test(msg)
                ? 400
                : 500);
      return respond(status, { ok: false, code, message: msg });
    }
  }

  if (
    req.method === 'POST' &&
    (pathname === '/bridge/drive/config' ||
      pathname === '/bridge/drive/auth-start' ||
      pathname === '/bridge/drive/disconnect' ||
      pathname === '/bridge/drive/upload' ||
      pathname === '/bridge/drive/download' ||
      pathname === '/bridge/colab/jobs')
  ) {
    const raw = await readBody(req);
    let body = {};
    if (raw && raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {
        return respond(400, { ok: false, code: 'INVALID_JSON', message: 'Invalid JSON request body.' });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return respond(400, { ok: false, code: 'INVALID_JSON', message: 'Request body must be a JSON object.' });
      }
    }

    const drive = getDrive();
    try {
      if (pathname === '/bridge/drive/config') {
        const status = drive.configureDrive({
          clientId: body.clientId ?? body.client_id,
          clientSecret: body.clientSecret ?? body.client_secret,
          clientJson: body.clientJson ?? body.client_json,
          defaultFolder: body.defaultFolder ?? body.default_folder,
          localDriveRoot: body.localDriveRoot ?? body.local_drive_root,
          rcloneRemote: body.rcloneRemote ?? body.rclone_remote,
          backend: body.backend,
        });
        return respond(200, { ok: true, driveStatus: status });
      }

      if (pathname === '/bridge/drive/auth-start') {
        const flow = await drive.startDriveOAuthFlow({
          timeoutMs: body.timeoutMs,
        });
        // Complete asynchronously; drive_auth SSE event notifies desktop/UI when connected or failed
        flow.completionPromise.catch(() => {});
        // Do NOT tear down fallbackDriveService here because callback server is active in background
        fallbackDriveService = null;
        return respond(200, {
          ok: true,
          authUrl: flow.authUrl,
          expiresInSec: flow.expiresInSec,
        });
      }

      if (pathname === '/bridge/drive/disconnect') {
        const status = drive.disconnectDrive();
        return respond(200, { ok: true, driveStatus: status });
      }

      if (pathname === '/bridge/drive/upload') {
        const uploaded = await drive.uploadToDrive({
          repo: body.repo,
          localPath: body.localPath ?? body.local_path,
          drivePath: body.drivePath ?? body.drive_path ?? '',
          overwrite: body.overwrite !== false,
        });
        return respond(200, uploaded);
      }

      if (pathname === '/bridge/drive/download') {
        const downloaded = await drive.downloadFromDrive({
          repo: body.repo,
          localPath: body.localPath ?? body.local_path,
          fileId: body.fileId ?? body.file_id ?? '',
          drivePath: body.drivePath ?? body.drive_path ?? '',
        });
        return respond(200, downloaded);
      }

      if (pathname === '/bridge/colab/jobs') {
        const action = String(
          body.action || (body.drivePath || body.drive_path || body.fileId || body.file_id ? 'watch' : 'list'),
        )
          .trim()
          .toLowerCase();
        if (action === 'list') {
          const jobs = drive.listColabJobs();
          return respond(200, { ok: true, count: jobs.length, jobs });
        }
        if (action === 'watch') {
          const job = drive.watchColabJob({
            repo: body.repo,
            drivePath: body.drivePath ?? body.drive_path ?? '',
            fileId: body.fileId ?? body.file_id ?? '',
            localPath: body.localPath ?? body.local_path,
            notebookUrl: body.notebookUrl ?? body.notebook_url ?? '',
            cycleId: body.cycleId ?? body.cycle_id ?? '',
            minModifiedAfter: body.minModifiedAfter ?? body.min_modified_after ?? null,
            onlyNewer: Boolean(body.onlyNewer ?? body.only_newer),
            autoDownload: body.autoDownload !== false,
          });
          // Keep watcher alive if fallback instance was used
          fallbackDriveService = null;
          return respond(200, { ok: true, job, jobs: drive.listColabJobs() });
        }
        if (action === 'cancel') {
          const jobId = String(body.jobId ?? body.job_id ?? '').trim();
          if (!jobId) {
            return respond(400, { ok: false, code: 'INVALID_JOB_ID', message: 'jobId is required.' });
          }
          const job = drive.cancelColabJob(jobId);
          return respond(200, { ok: true, job, jobs: drive.listColabJobs() });
        }
        if (action === 'poll') {
          const polled = await drive.pollColabJobsOnce();
          return respond(200, { ok: true, polled, jobs: drive.listColabJobs() });
        }
        return respond(400, {
          ok: false,
          code: 'INVALID_ACTION',
          message: `Unknown colab jobs action: ${action}. Use watch, list, cancel, or poll.`,
        });
      }
    } catch (err) {
      const msg = err?.message || String(err);
      const status = /not found/i.test(msg)
        ? 404
        : /forbidden|blocked|traversal|symlink|sensitive|unc|not in allowedRepos/i.test(msg)
          ? 403
          : /not connected|not authenticated|not configured/i.test(msg)
            ? 409
            : /invalid|required|must be/i.test(msg)
              ? 400
              : 500;
      return respond(status, { ok: false, code: 'DRIVE_OPERATION_FAILED', message: msg });
    } finally {
      cleanupFallbackDrive();
    }
  }

  if (req.method === 'GET' && pathname === '/bridge/config') {
    return respond(200, { ok: true, config: sanitizeConfig(bridgeConfig) });
  }

  if (
    req.method === 'POST' &&
    (pathname === '/bridge/config' ||
      pathname === '/bridge/git-pipeline' ||
      pathname === '/bridge/drive-backup' ||
      pathname === '/bridge/cycle-control' ||
      pathname === '/bridge/plan-queues' ||
      pathname === '/bridge/tab-state' ||
      pathname === '/bridge/dispatch-lease' ||
      pathname === '/bridge/handoff-pack')
  ) {
    const raw = await readBody(req);
    let body = {};
    if (raw && raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {
        return respond(400, { ok: false, code: 'INVALID_JSON', message: 'Invalid JSON request body.' });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return respond(400, { ok: false, code: 'INVALID_JSON', message: 'Request body must be a JSON object.' });
      }
    }

    if (pathname === '/bridge/dispatch-lease') {
      const key = String(body.key || '').trim().slice(0, 200);
      if (!key) {
        return respond(400, { ok: false, code: 'INVALID_LEASE_KEY', message: 'key is required.' });
      }
      const rawSource = String(
        body.source || (access.client === 'agy-chrome-ext' ? 'extension' : access.client === 'agy-tauri-app' ? 'desktop' : ''),
      )
        .trim()
        .toLowerCase();
      if (rawSource !== 'desktop' && rawSource !== 'extension') {
        return respond(400, {
          ok: false,
          code: 'INVALID_LEASE_SOURCE',
          message: 'source must be "desktop" or "extension".',
        });
      }
      const leaseRes = acquireDispatchLease(store.dataDir, {
        key,
        source: rawSource,
        clientInstanceId: body.clientInstanceId ?? body.client_instance_id ?? '',
        chatId: body.chatId ?? body.chat_id ?? '',
        cycleId: body.cycleId ?? body.cycle_id ?? '',
        mentionedCycleIds: body.mentionedCycleIds ?? body.mentioned_cycle_ids ?? [],
        reason: body.reason ?? '',
        ttlSec: body.ttlSec ?? body.ttl_sec ?? 45,
        store,
      });
      return respond(200, leaseRes);
    }

    if (pathname === '/bridge/handoff-pack') {
      store.reloadIfChanged();
      const targetCycleId = String(body.cycleId ?? body.cycle_id ?? '').trim();
      const linkedCycle = targetCycleId ? store.getCycle(targetCycleId, { fresh: false }) : null;
      const rawRepo = String(body.repo || linkedCycle?.repo || linkedCycle?.repoName || '').trim();
      if (!rawRepo) {
        return respond(400, { ok: false, code: 'INVALID_REPO', message: 'repo (or valid cycleId) is required.' });
      }
      let allowedRepo;
      try {
        allowedRepo = resolveAllowedRepo(rawRepo, resolveLiveAllowedRepos(config));
      } catch (err) {
        const msg = err?.message || String(err);
        const status = /not in allowedRepos/i.test(msg) ? 403 : 400;
        return respond(status, { ok: false, code: 'REPO_NOT_ALLOWED', message: msg });
      }

      const rawMax = Number(body.maxChars ?? body.max_chars ?? 4200);
      const maxChars = Number.isFinite(rawMax) ? Math.max(800, Math.min(12000, Math.floor(rawMax))) : 4200;
      const repoName = path.basename(allowedRepo);
      const repoKey = normCompare(allowedRepo);
      const gitSnap = await getGitSnapshot(allowedRepo).catch(() => ({ isGit: false, branch: null, status: '', diffStat: '' }));
      let recentCommits = [];
      if (gitSnap?.isGit) {
        try {
          const { stdout } = await execFileAsync('git', ['log', '--oneline', '-n', '6'], {
            cwd: allowedRepo,
            windowsHide: true,
            timeout: 5000,
          });
          recentCommits = String(stdout || '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, 6);
        } catch {
          recentCommits = [];
        }
      }

      const repoCycles = store
        .listCycles(20)
        .filter((c) => c?.repo && normCompare(c.repo) === repoKey && c.status !== 'superseded')
        .slice(0, 3);
      if (linkedCycle && !repoCycles.some((c) => c.id === linkedCycle.id)) {
        repoCycles.unshift(linkedCycle);
        if (repoCycles.length > 3) repoCycles.length = 3;
      }

      const brainSnippet = formatRepoBrainCompactSnippet(allowedRepo, {
        dataDir: store.dataDir,
        maxChars: Math.min(1400, Math.floor(maxChars * 0.35)),
      });

      const compressTurnText = (text) => {
        const cleaned = String(text || '').replace(/```[\s\S]*?```/g, (block) => {
          const lineCount = block.split(/\r?\n/).length;
          return lineCount > 20 ? '[code block omitted]' : block;
        });
        return redactSecrets(cleaned.replace(/\s+/g, ' ').trim()).slice(0, 600);
      };
      const rawTurns = Array.isArray(body.recentTurns ?? body.recent_turns)
        ? (body.recentTurns ?? body.recent_turns)
        : [];
      const compactTurns = rawTurns
        .slice(-4)
        .map((t) => {
          if (!t || typeof t !== 'object') return null;
          const role = String(t.role || 'assistant').trim().toLowerCase() === 'user' ? 'User' : 'Gemini';
          const text = compressTurnText(t.text ?? t.content ?? '');
          return text ? `- ${role}: ${text}` : null;
        })
        .filter(Boolean);

      const parts = [
        `@Agy Gemini Orchestrator Continuidade em novo chat para o repositório "${repoName}" (${allowedRepo}).`,
      ];
      if (gitSnap?.isGit) {
        const dirtyCount = String(gitSnap.status || '').split(/\r?\n/).filter(Boolean).length;
        parts.push(
          `Git atual: branch=${gitSnap.branch || 'detached'}, arquivos alterados=${dirtyCount}${gitSnap.diffStat ? ` (${summarizeDiffStat(gitSnap.diffStat) || 'diff ativo'})` : ''}.`,
        );
      }
      if (recentCommits.length > 0) {
        parts.push(`Commits recentes:\n${recentCommits.map((c) => `- ${c}`).join('\n')}`);
      }
      if (repoCycles.length > 0) {
        parts.push(
          `Ciclos recentes/ativos:\n${repoCycles
            .map((c) => `- ${c.id} [${c.status}] R${c.iteration}/${c.maxIterations} · ${c.title}`)
            .join('\n')}`,
        );
      }
      if (brainSnippet) {
        parts.push(`Repo Brain:\n${brainSnippet}`);
      }
      if (compactTurns.length > 0) {
        parts.push(`Resumo da conversa anterior:\n${compactTurns.join('\n')}`);
      }
      parts.push(
        `Próximo passo: use list_cycles / poll_cycle(cycle_id="...", wait_seconds=0) se houver ciclo ativo e continue o trabalho mantendo todas as invariantes acima.`,
      );

      let prompt = redactSecrets(parts.join('\n\n'));
      if (prompt.length > maxChars) {
        prompt = prompt.slice(0, Math.max(0, maxChars - 18)).trimEnd() + '\n... [truncated]';
      }

      return respond(200, {
        ok: true,
        prompt,
        stats: {
          chars: prompt.length,
          includedCycles: repoCycles.length,
          includedTurns: compactTurns.length,
          repoName,
          branch: gitSnap?.branch || null,
        },
      });
    }

    if (pathname === '/bridge/tab-state') {
      const rawSource = String(
        body.source || (access.client === 'agy-chrome-ext' ? 'extension' : access.client === 'agy-tauri-app' ? 'desktop' : ''),
      )
        .trim()
        .toLowerCase();
      if (rawSource !== 'desktop' && rawSource !== 'extension') {
        return respond(400, {
          ok: false,
          code: 'INVALID_TAB_SOURCE',
          message: 'source must be "desktop" or "extension".',
        });
      }
      if (!Array.isArray(body.tabs)) {
        return respond(400, {
          ok: false,
          code: 'INVALID_TABS_PAYLOAD',
          message: 'tabs must be an array.',
        });
      }
      const clientInstanceId = String(body.clientInstanceId ?? body.client_instance_id ?? '').trim();
      const updated = updateBridgeTabState(store.dataDir, {
        source: rawSource,
        clientInstanceId,
        tabs: body.tabs,
      });
      if (bridgeEvents && updated.changes.length > 0) {
        for (const ch of updated.changes) {
          bridgeEvents.emit('gemini_tab_updated', {
            source: rawSource,
            label: ch.tab.label,
            chatId: ch.tab.chatId,
            title: ch.tab.title,
            url: ch.tab.url,
            status: ch.tab.status,
            hibernated: ch.tab.hibernated,
            boundRepo: ch.tab.boundRepo,
            pendingQuestion: ch.tab.pendingQuestion,
            pendingPermission: ch.tab.pendingPermission,
            mentionedCycleIds: ch.tab.mentionedCycleIds,
            hibernatedChanged: ch.hibernatedChanged,
            questionChanged: ch.questionChanged,
            permissionChanged: ch.permissionChanged,
            removed: ch.removed,
            tab: ch.tab,
            geminiTabsCount: updated.geminiTabs.length,
            pendingQuestionsCount: updated.pendingQuestions.length,
            pendingPermissionsCount: updated.pendingPermissions.length,
            updatedAt: ch.tab.updatedAt,
          });
        }
      }
      return respond(200, {
        ok: true,
        source: rawSource,
        tabCount: updated.tabCount,
        emittedCount: updated.changes.length,
        geminiTabs: updated.geminiTabs,
        pendingQuestions: updated.pendingQuestions,
        pendingPermissions: updated.pendingPermissions,
        coordination: updated.coordination,
      });
    }

    if (pathname === '/bridge/config') {
      const effectivePatch = access.isLoopback
        ? body
        : (() => {
            const {
              allowRemoteBridge: _a,
              remoteBridgeToken: _t,
              rotateRemoteBridgeToken: _r,
              ...rest
            } = body;
            return rest;
          })();
      const saved = saveBridgeConfig(store.dataDir, effectivePatch);
      return respond(200, { ok: true, config: sanitizeConfig(saved) });
    }
    if (pathname === '/bridge/plan-queues') {
      if (!planQueueService) {
        return respond(503, {
          ok: false,
          code: 'PLAN_QUEUE_UNAVAILABLE',
          message: 'PlanQueueService is unavailable.',
        });
      }
      const action = String(body.action || (Array.isArray(body.phases) ? 'enqueue' : 'list'))
        .trim()
        .toLowerCase();
      try {
        if (action === 'list') {
          const queues = planQueueService.listQueues({
            repo: body.repo || '',
            status: body.status || '',
            limit: body.limit,
          });
          return respond(200, { ok: true, count: queues.length, queues });
        }
        if (action === 'status') {
          const qid = String(body.queueId ?? body.queue_id ?? '').trim();
          if (!qid) {
            return respond(400, { ok: false, code: 'INVALID_QUEUE_ID', message: 'queueId is required.' });
          }
          const queue = planQueueService.getQueue(qid);
          if (!queue) {
            return respond(404, { ok: false, code: 'PLAN_QUEUE_NOT_FOUND', message: `Plan queue not found: ${qid}` });
          }
          return respond(200, { ok: true, queue });
        }
        if (action === 'enqueue') {
          const res = await planQueueService.enqueue({
            repo: body.repo,
            title: body.title || '',
            phases: body.phases,
            autoAdvance: (body.autoAdvance ?? body.auto_advance) !== false,
            useWorktree: Boolean(body.useWorktree ?? body.use_worktree),
            worktreeGroup: body.worktreeGroup ?? body.worktree_group ?? '',
            worktreeBranch: body.worktreeBranch ?? body.worktree_branch ?? '',
          });
          return respond(200, res);
        }
        if (action === 'pause' || action === 'resume' || action === 'cancel' || action === 'stop') {
          const qid = String(body.queueId ?? body.queue_id ?? '').trim();
          if (!qid) {
            return respond(400, { ok: false, code: 'INVALID_QUEUE_ID', message: 'queueId is required.' });
          }
          const res =
            action === 'pause'
              ? planQueueService.pauseQueue(qid)
              : action === 'resume'
                ? planQueueService.resumeQueue(qid)
                : planQueueService.cancelQueue(qid);
          if (!res?.ok) {
            const statusCode = /not found/i.test(res?.error || '') ? 404 : 409;
            return respond(statusCode, {
              ok: false,
              code: 'PLAN_QUEUE_CONTROL_FAILED',
              message: res?.error || 'Plan queue control failed.',
              ...(res?.queue ? { queue: res.queue } : {}),
            });
          }
          return respond(200, res);
        }
        return respond(400, {
          ok: false,
          code: 'INVALID_ACTION',
          message: `Unknown plan-queues action: ${action}. Use enqueue, list, status, pause, resume, or cancel.`,
        });
      } catch (err) {
        const msg = err?.message || String(err);
        const statusCode = /not found/i.test(msg)
          ? 404
          : /not in allowedRepos|forbidden/i.test(msg)
            ? 403
            : /busy/i.test(msg)
              ? 409
              : /invalid|required|must be|too many/i.test(msg)
                ? 400
                : 500;
        return respond(statusCode, { ok: false, code: 'PLAN_QUEUE_OPERATION_FAILED', message: msg });
      }
    }

    if (pathname === '/bridge/cycle-control') {
      const cycleId = String(body.cycleId ?? body.cycle_id ?? '').trim();
      const action = String(body.action || '').trim().toLowerCase();
      if (!cycleId) {
        return respond(400, { ok: false, code: 'INVALID_CYCLE_ID', message: 'cycleId is required.' });
      }
      if (!['pause', 'resume', 'stop', 'continue'].includes(action)) {
        return respond(400, {
          ok: false,
          code: 'INVALID_ACTION',
          message: 'action must be one of: pause, resume, stop, continue.',
        });
      }
      const ctrl = executor.applyControl(cycleId, action);
      if (!ctrl?.ok) {
        const status = /not found/i.test(ctrl?.error || '') ? 404 : 409;
        return respond(status, {
          ok: false,
          code: 'CYCLE_CONTROL_FAILED',
          message: ctrl?.error || 'Control action failed.',
          ...(ctrl?.status ? { status: ctrl.status } : {}),
        });
      }
      const cycle = store.getCycle(cycleId);
      bridgeEvents?.emit('pipeline_event', {
        pipeline: 'cycle_control',
        phase: 'success',
        cycleId,
        action,
        status: cycle?.status || ctrl.status || null,
      });
      if ((action === 'pause' || action === 'resume') && cycle?.status === 'executing') {
        bridgeEvents?.emit('cycle_updated', {
          cycleId,
          title: cycle.title,
          repoName: cycle.repoName,
          repoPath: cycle.repo,
          status: cycle.status,
          pauseRequested: action === 'pause',
          action: action === 'pause' ? 'pause_requested' : 'pause_cleared',
          updatedAt: new Date().toISOString(),
        });
      }
      return respond(200, { ok: true, action, cycleId, result: ctrl, cycle });
    }
    if (pathname === '/bridge/git-pipeline') {
      bridgeEvents?.emit('pipeline_event', {
        pipeline: 'git',
        phase: 'start',
        repo: String(body.repo || ''),
      });
      const result = await runBridgeGitPipeline(body, { config, store, executor });
      bridgeEvents?.emit('pipeline_event', {
        pipeline: 'git',
        phase: result.body?.ok ? 'success' : 'error',
        statusCode: result.statusCode,
        code: result.body?.code || null,
        repo: result.body?.repoName || String(body.repo || ''),
        ...(result.body?.ok
          ? {
              ...(result.body.branch !== undefined ? { branch: result.body.branch } : {}),
              ...(result.body.headSha !== undefined ? { headSha: result.body.headSha } : {}),
            }
          : { message: result.body?.message }),
      });
      return respond(result.statusCode, result.body);
    }
    if (pathname === '/bridge/drive-backup') {
      bridgeEvents?.emit('pipeline_event', {
        pipeline: 'drive_backup',
        phase: 'start',
        repo: String(body.repo || ''),
      });
      const result = await runBridgeDriveBackup(body, { config, store });
      bridgeEvents?.emit('pipeline_event', {
        pipeline: 'drive_backup',
        phase: result.body?.ok ? 'success' : 'error',
        statusCode: result.statusCode,
        code: result.body?.code || null,
        repo: result.body?.repoName || String(body.repo || ''),
        ...(result.body?.ok
          ? {
              ...(result.body.copiedCount !== undefined ? { copiedCount: result.body.copiedCount } : {}),
            }
          : { message: result.body?.message }),
      });
      return respond(result.statusCode, result.body);
    }
  }

  if (pathname.startsWith('/bridge/')) {
    const knownRoutes = new Set([
      '/bridge/status',
      '/bridge/config',
      '/bridge/git-pipeline',
      '/bridge/drive-backup',
      '/bridge/events',
      '/bridge/cycle-control',
      '/bridge/cycle-diff',
      '/bridge/cycle-artifact',
      '/bridge/tab-state',
      '/bridge/drive/status',
      '/bridge/drive/config',
      '/bridge/drive/auth-start',
      '/bridge/drive/disconnect',
      '/bridge/drive/list',
      '/bridge/drive/upload',
      '/bridge/drive/download',
      '/bridge/colab/jobs',
      '/bridge/plan-queues',
      '/bridge/nb3/status',
      '/bridge/nb3/items',
      '/bridge/nb3/enqueue',
      '/bridge/nb3/control',
      '/bridge/mcp-health',
      '/bridge/dispatch-lease',
      '/bridge/context-snippet',
      '/bridge/handoff-pack',
    ]);
    if (knownRoutes.has(pathname)) {
      return respond(405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: `Method ${req.method} not allowed for ${pathname}.` });
    }
  }

  return respond(404, { ok: false, code: 'NOT_FOUND', message: 'Unknown Bridge endpoint.' });
}
