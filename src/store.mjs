import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getActivityLogPath, getOrchestratorDataDir, normalizeAutoCleanPolicy, stripBom } from './config.mjs';
import { redactSecrets } from './workspace.mjs';

const MAX_CYCLES = 30;
const MAX_CLEANED_HISTORY = 25;
const MAX_LIVE_STEPS = 14;
const LIVE_STEP_FLUSH_MS = 400;
export const TERMINAL_STATUSES = new Set(['approved', 'stopped', 'failed', 'superseded']);
const IDLE_SUPERSEDABLE_STATUSES = new Set(['awaiting_review', 'planned', 'paused', 'changes_requested']);

function normalizeRepoKey(repoPath) {
  const raw = String(repoPath || '').trim();
  if (!raw) return '';
  const resolved = path.resolve(raw);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeTextAtomic(filePath, text, { mode } = {}) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, mode ? { encoding: 'utf8', mode } : 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
      try {
        fs.copyFileSync(tmp, filePath);
        if (mode) {
          try {
            fs.chmodSync(filePath, mode);
          } catch {
            // ignore chmod errors on platforms that do not support POSIX modes
          }
        }
        return;
      } finally {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // ignore
        }
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export function writeJsonAtomic(filePath, data, opts = {}) {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2) + '\n', opts);
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return fallback;
  }
}

export function appendToolkitActivity({ action, status = 'ok', title, detail = '', durationMs = null, meta = {} }) {
  try {
    const logPath = getActivityLogPath();
    ensureDir(path.dirname(logPath));
    const entry = {
      ts: new Date().toISOString(),
      module: 'carbon-loop',
      action: String(action || 'event'),
      status: String(status || 'ok'),
      title: redactSecrets(String(title || 'Carbon Loop')).slice(0, 120),
      detail: redactSecrets(String(detail || '')).slice(0, 220),
      ...(durationMs != null ? { durationMs: Math.round(Number(durationMs)) } : {}),
      ...(meta && Object.keys(meta).length ? { meta } : {}),
    };
    fs.appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // non-fatal if toolkit activity log is unavailable
  }
}

function sanitizeAnalise(analise) {
  if (!analise || typeof analise !== 'object') return null;
  return {
    ran: Boolean(analise.ran),
    ...(analise.mode ? { mode: String(analise.mode) } : {}),
    ...(analise.model ? { model: String(analise.model) } : {}),
    ...(analise.skippedReason ? { skippedReason: String(analise.skippedReason) } : {}),
    ...(analise.status ? { status: String(analise.status) } : {}),
    ...(analise.passed !== undefined ? { passed: Boolean(analise.passed) } : {}),
    ...(analise.verdict ? { verdict: String(analise.verdict) } : {}),
    ...(analise.report !== undefined ? { report: redactSecrets(String(analise.report || '').trim()) } : {}),
    ...(analise.fixApplied !== undefined ? { fixApplied: Boolean(analise.fixApplied) } : {}),
    ...(analise.fixSummary !== undefined ? { fixSummary: redactSecrets(String(analise.fixSummary || '').trim()) } : {}),
    ...(analise.conversationId ? { conversationId: String(analise.conversationId) } : {}),
    ...(analise.subagentConversationId !== undefined
      ? { subagentConversationId: analise.subagentConversationId ? String(analise.subagentConversationId) : null }
      : {}),
    ...(analise.fixConversationId ? { fixConversationId: String(analise.fixConversationId) } : {}),
    ...(analise.durationMs != null ? { durationMs: Math.max(0, Math.round(Number(analise.durationMs) || 0)) } : {}),
    ...(analise.error ? { error: redactSecrets(String(analise.error)) } : {}),
  };
}

function sanitizeStringList(arr, maxItems, maxLen = 240) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((s) => redactSecrets(String(s ?? '').trim()).slice(0, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function sanitizeVerification(v) {
  if (!v || typeof v !== 'object') return null;
  return {
    ...(v.profile ? { profile: String(v.profile).slice(0, 40) } : {}),
    ...(v.promptProfile ? { promptProfile: String(v.promptProfile).slice(0, 40) } : {}),
    enforced: Boolean(v.enforced),
    passed: Boolean(v.passed),
    filesTouched: Boolean(v.filesTouched),
    testsRan: Boolean(v.testsRan),
    testsAfterLastEdit: Boolean(v.testsAfterLastEdit),
    agyVisionRan: Boolean(v.agyVisionRan),
    multimodalVisualInspected: Boolean(v.multimodalVisualInspected),
    visualSubagentId: v.visualSubagentId ? String(v.visualSubagentId).slice(0, 120) : null,
    immutableViolations: sanitizeStringList(v.immutableViolations, 30, 300),
    missingEvidence: sanitizeStringList(v.missingEvidence, 20, 400),
    autoGateTriggered: Boolean(v.autoGateTriggered),
    ...(v.summary !== undefined ? { summary: redactSecrets(String(v.summary || '').trim()).slice(0, 1200) } : {}),
  };
}

export class OrchestratorStore {
  constructor(dataDir = getOrchestratorDataDir(), { onEvent = null } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.statePath = path.join(this.dataDir, 'state.json');
    this.controlPath = path.join(this.dataDir, 'control.json');
    this.controlsDir = path.join(this.dataDir, 'controls');
    this.serverPath = path.join(this.dataDir, 'server.json');
    this.cyclesDir = path.join(this.dataDir, 'cycles');
    this._stateMtimeMs = 0;
    this._stateSize = -1;
    this._stateIno = 0;
    this._deletedCycles = new Map();
    this._lastStepFlushAt = 0;
    this._eventListeners = new Set();
    if (typeof onEvent === 'function') {
      this._eventListeners.add(onEvent);
    }
    ensureDir(this.cyclesDir);
    ensureDir(this.controlsDir);
    this.state = this._loadState();
    this.reconcileSupersededCycles({ persist: true });
  }

  addEventListener(fn) {
    if (typeof fn !== 'function') return () => false;
    this._eventListeners.add(fn);
    return () => this._eventListeners.delete(fn);
  }

  removeEventListener(fn) {
    return this._eventListeners.delete(fn);
  }

  _emitEvent(type, data) {
    if (!this._eventListeners || this._eventListeners.size === 0) return;
    const event = { type, data, ts: new Date().toISOString() };
    for (const fn of [...this._eventListeners]) {
      try {
        fn(event);
      } catch {
        // non-fatal listener error
      }
    }
  }

  _buildCycleEventPayload(cycle, action) {
    const latestRound =
      Array.isArray(cycle?.rounds) && cycle.rounds.length > 0 ? cycle.rounds[cycle.rounds.length - 1] : null;
    return {
      cycleId: cycle.id,
      title: cycle.title,
      repoName: cycle.repoName,
      repoPath: cycle.repo,
      ...(cycle.baseRepo ? { baseRepo: cycle.baseRepo } : {}),
      ...(cycle.worktreePath ? { worktreePath: cycle.worktreePath } : {}),
      ...(cycle.worktreeBranch ? { worktreeBranch: cycle.worktreeBranch } : {}),
      ...(cycle.worktreeGroup ? { worktreeGroup: cycle.worktreeGroup } : {}),
      ...(cycle.planQueueId ? { planQueueId: cycle.planQueueId } : {}),
      ...(Number.isInteger(cycle.planQueueIndex) ? { planQueueIndex: cycle.planQueueIndex } : {}),
      ...(Number.isInteger(cycle.planQueueTotal) ? { planQueueTotal: cycle.planQueueTotal } : {}),
      status: cycle.status,
      iteration: cycle.iteration,
      maxIterations: cycle.maxIterations,
      executorModel: cycle.executorModel,
      conversationId: cycle.conversationId || latestRound?.conversationId || null,
      action,
      ...(cycle?.supersededBy ? { supersededBy: cycle.supersededBy } : {}),
      verificationPassed: latestRound?.verification?.passed ?? null,
      analiseVerdict: latestRound?.analise?.verdict || null,
      updatedAt: cycle.updatedAt,
    };
  }

  _normalizeState(raw) {
    const rawTotal = Number(raw.cleanedTotal);
    raw.cleanedTotal = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.trunc(rawTotal) : 0;
    raw.cleanedHistory = Array.isArray(raw.cleanedHistory)
      ? raw.cleanedHistory.filter((e) => e && typeof e === 'object').slice(0, MAX_CLEANED_HISTORY)
      : [];
    for (const c of raw.cycles) {
      if (!c || typeof c !== 'object') continue;
      const seen = new Set();
      const ids = [];
      const addId = (val) => {
        if (!val) return;
        const s = String(val);
        if (!seen.has(s)) {
          seen.add(s);
          ids.push(s);
        }
      };
      if (Array.isArray(c.conversationIds)) {
        for (const id of c.conversationIds) addId(id);
      }
      if (Array.isArray(c.rounds)) {
        for (const r of c.rounds) {
          if (!r || typeof r !== 'object') continue;
          r.conversationId = r.conversationId ? String(r.conversationId) : null;
          addId(r.conversationId);
        }
      }
      addId(c.conversationId);
      c.conversationIds = ids;
    }
    return raw;
  }

  _loadState() {
    try {
      if (fs.existsSync(this.statePath)) {
        const st = fs.statSync(this.statePath);
        const raw = JSON.parse(stripBom(fs.readFileSync(this.statePath, 'utf8')));
        if (raw && typeof raw === 'object' && Array.isArray(raw.cycles)) {
          this._stateMtimeMs = st.mtimeMs;
          this._stateSize = st.size;
          this._stateIno = st.ino || 0;
          return this._normalizeState(raw);
        }
      }
    } catch {
      // fall back to fresh state if file missing/unreadable
    }
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      cycles: [],
      cleanedTotal: 0,
      cleanedHistory: [],
    };
  }

  _markCycleDeleted(cycleId, deletedAtMs = Date.now()) {
    const id = String(cycleId || '').trim();
    if (!id) return;
    const ts = Number.isFinite(deletedAtMs) ? deletedAtMs : Date.now();
    const prev = this._deletedCycles.get(id) || 0;
    this._deletedCycles.delete(id);
    this._deletedCycles.set(id, Math.max(prev, ts));
    while (this._deletedCycles.size > 200) {
      const oldestKey = this._deletedCycles.keys().next().value;
      if (oldestKey === undefined) break;
      this._deletedCycles.delete(oldestKey);
    }
  }

  _cycleFreshness(cycle) {
    const updatedMs = Date.parse(cycle?.updatedAt || cycle?.createdAt || '') || 0;
    const rounds = Array.isArray(cycle?.rounds) ? cycle.rounds : [];
    const roundsLen = rounds.length;
    const latestRound = roundsLen > 0 ? rounds[roundsLen - 1] : null;
    const latestRoundTotalSteps = latestRound
      ? Math.max(
          Array.isArray(latestRound.liveSteps) ? latestRound.liveSteps.length : 0,
          Number(latestRound.totalSteps) || 0,
        )
      : 0;
    const roundPhase = latestRound?.review ? 2 : latestRound?.finishedAt ? 1 : 0;
    const terminalRank = TERMINAL_STATUSES.has(cycle?.status) ? 1 : 0;
    return [updatedMs, roundsLen, latestRoundTotalSteps, roundPhase, terminalRank];
  }

  _compareCycleFreshness(a, b) {
    const fa = this._cycleFreshness(a);
    const fb = this._cycleFreshness(b);
    for (let i = 0; i < fa.length; i++) {
      if (fa[i] !== fb[i]) return fa[i] - fb[i];
    }
    return 0;
  }

  _mergeStates(inMemory, onDisk, { preferMemoryOnTie = true, maxCycles = MAX_CYCLES } = {}) {
    const memCycles = Array.isArray(inMemory?.cycles) ? inMemory.cycles : [];
    const diskCycles = Array.isArray(onDisk?.cycles) ? onDisk.cycles : [];
    const memHistory = Array.isArray(inMemory?.cleanedHistory) ? inMemory.cleanedHistory : [];
    const diskHistory = Array.isArray(onDisk?.cleanedHistory) ? onDisk.cleanedHistory : [];

    const memMap = new Map();
    const memOrder = new Map();
    memCycles.forEach((c, idx) => {
      if (c && typeof c === 'object' && c.id && !memMap.has(c.id)) {
        memMap.set(c.id, c);
        memOrder.set(c.id, idx);
      }
    });

    const diskMap = new Map();
    const diskOrder = new Map();
    diskCycles.forEach((c, idx) => {
      if (c && typeof c === 'object' && c.id && !diskMap.has(c.id)) {
        diskMap.set(c.id, c);
        diskOrder.set(c.id, idx);
      }
    });

    const memCleanedTs = new Map();
    for (const e of memHistory) {
      if (!e || typeof e !== 'object' || !e.id) continue;
      const ts = Date.parse(e.cleanedAt || e.completedAt || '') || 0;
      const prev = memCleanedTs.get(e.id);
      if (prev === undefined || ts > prev) memCleanedTs.set(e.id, ts);
    }

    const diskCleanedTs = new Map();
    for (const e of diskHistory) {
      if (!e || typeof e !== 'object' || !e.id) continue;
      const ts = Date.parse(e.cleanedAt || e.completedAt || '') || 0;
      const prev = diskCleanedTs.get(e.id);
      if (prev === undefined || ts > prev) diskCleanedTs.set(e.id, ts);
    }

    const mergedById = new Map();
    const allIds = new Set([...memMap.keys(), ...diskMap.keys()]);

    for (const id of allIds) {
      const memCycle = memMap.get(id) || null;
      const diskCycle = diskMap.get(id) || null;

      let effectiveMem = memCycle;
      let effectiveDisk = diskCycle;

      if (effectiveDisk && this._deletedCycles.has(id)) {
        const delTs = this._deletedCycles.get(id);
        const diskTs = Date.parse(effectiveDisk.updatedAt || effectiveDisk.createdAt || '') || 0;
        if (diskTs <= delTs) {
          effectiveDisk = null;
        } else {
          this._deletedCycles.delete(id);
        }
      }

      if (effectiveDisk && !effectiveMem && memCleanedTs.has(id)) {
        const diskTs = Date.parse(effectiveDisk.updatedAt || effectiveDisk.createdAt || '') || 0;
        if (diskTs <= memCleanedTs.get(id)) {
          effectiveDisk = null;
        }
      }

      if (effectiveMem && !effectiveDisk && diskCleanedTs.has(id)) {
        const memTs = Date.parse(effectiveMem.updatedAt || effectiveMem.createdAt || '') || 0;
        if (memTs <= diskCleanedTs.get(id)) {
          effectiveMem = null;
        }
      }

      if (effectiveMem && effectiveDisk) {
        const cmp = this._compareCycleFreshness(effectiveMem, effectiveDisk);
        if (cmp > 0) mergedById.set(id, effectiveMem);
        else if (cmp < 0) mergedById.set(id, effectiveDisk);
        else mergedById.set(id, preferMemoryOnTie ? effectiveMem : effectiveDisk);
      } else if (effectiveMem) {
        mergedById.set(id, effectiveMem);
      } else if (effectiveDisk) {
        mergedById.set(id, effectiveDisk);
      }
    }

    const primaryOrder = preferMemoryOnTie ? memOrder : diskOrder;
    const secondaryOrder = preferMemoryOnTie ? diskOrder : memOrder;

    const mergedCycles = [...mergedById.values()].sort((a, b) => {
      const ca = Date.parse(a.createdAt || a.updatedAt || '') || 0;
      const cb = Date.parse(b.createdAt || b.updatedAt || '') || 0;
      if (cb !== ca) return cb - ca;
      const ua = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const ub = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      if (ub !== ua) return ub - ua;
      const pa = primaryOrder.has(a.id) ? primaryOrder.get(a.id) : Number.MAX_SAFE_INTEGER;
      const pb = primaryOrder.has(b.id) ? primaryOrder.get(b.id) : Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      const sa = secondaryOrder.has(a.id) ? secondaryOrder.get(a.id) : Number.MAX_SAFE_INTEGER;
      const sb = secondaryOrder.has(b.id) ? secondaryOrder.get(b.id) : Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
      return String(a.id).localeCompare(String(b.id));
    });

    const cappedCycles = Number.isFinite(maxCycles) ? mergedCycles.slice(0, maxCycles) : mergedCycles;

    const historyById = new Map();
    const upsertHistory = (entry) => {
      if (!entry || typeof entry !== 'object' || !entry.id) return;
      const existing = historyById.get(entry.id);
      if (!existing) {
        historyById.set(entry.id, { ...entry });
        return;
      }
      const existingTs = Date.parse(existing.cleanedAt || existing.completedAt || '') || 0;
      const nextTs = Date.parse(entry.cleanedAt || entry.completedAt || '') || 0;
      const winner = nextTs > existingTs ? { ...entry } : { ...existing };
      if (existing.ideConversationsDeleted || entry.ideConversationsDeleted) {
        winner.ideConversationsDeleted = true;
        const maxDel = Math.max(Number(existing.deletedCount) || 0, Number(entry.deletedCount) || 0);
        if (maxDel > 0) winner.deletedCount = maxDel;
      }
      historyById.set(entry.id, winner);
    };
    for (const e of preferMemoryOnTie ? diskHistory : memHistory) upsertHistory(e);
    for (const e of preferMemoryOnTie ? memHistory : diskHistory) upsertHistory(e);

    const mergedCleanedHistory = [...historyById.values()]
      .sort((a, b) => {
        const ta = Date.parse(a.cleanedAt || a.completedAt || '') || 0;
        const tb = Date.parse(b.cleanedAt || b.completedAt || '') || 0;
        if (tb !== ta) return tb - ta;
        const ca = Date.parse(a.completedAt || a.cleanedAt || '') || 0;
        const cb = Date.parse(b.completedAt || b.cleanedAt || '') || 0;
        return cb - ca;
      })
      .slice(0, MAX_CLEANED_HISTORY);

    const memTotal = Number(inMemory?.cleanedTotal) || 0;
    const diskTotal = Number(onDisk?.cleanedTotal) || 0;
    const cleanedTotal = Math.max(memTotal, diskTotal, mergedCleanedHistory.length);

    const memUpdatedMs = Date.parse(inMemory?.updatedAt || '') || 0;
    const diskUpdatedMs = Date.parse(onDisk?.updatedAt || '') || 0;
    const updatedAt =
      diskUpdatedMs > memUpdatedMs
        ? onDisk.updatedAt
        : inMemory?.updatedAt || onDisk?.updatedAt || new Date().toISOString();

    return this._normalizeState({
      version: Number(inMemory?.version || onDisk?.version) || 1,
      updatedAt,
      cycles: cappedCycles,
      cleanedTotal,
      cleanedHistory: mergedCleanedHistory,
    });
  }

  _mergeFromDiskIfChanged({ preferMemoryOnTie = false, maxCycles = MAX_CYCLES, retries = 0 } = {}) {
    const maxAttempts = Math.max(1, (Number(retries) || 0) + 1);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        if (!fs.existsSync(this.statePath)) return false;
        const st = fs.statSync(this.statePath);
        const changed =
          st.mtimeMs !== this._stateMtimeMs ||
          st.size !== this._stateSize ||
          (Boolean(st.ino) && st.ino !== this._stateIno);
        if (!changed) return false;
        const raw = JSON.parse(stripBom(fs.readFileSync(this.statePath, 'utf8')));
        if (raw && typeof raw === 'object' && Array.isArray(raw.cycles)) {
          const onDisk = this._normalizeState(raw);
          this.state = this._mergeStates(this.state, onDisk, { preferMemoryOnTie, maxCycles });
          this._stateMtimeMs = st.mtimeMs;
          this._stateSize = st.size;
          this._stateIno = st.ino || 0;
          return true;
        }
        return false;
      } catch (err) {
        const code = err?.code || '';
        const retryable =
          err instanceof SyntaxError ||
          code === 'EBUSY' ||
          code === 'EPERM' ||
          code === 'EACCES' ||
          code === 'ENOENT';
        if (retryable && attempt + 1 < maxAttempts) {
          continue;
        }
        // keep current in-memory state on persistent read failure
        return false;
      }
    }
    return false;
  }

  reloadIfChanged() {
    this._mergeFromDiskIfChanged({ preferMemoryOnTie: false, maxCycles: MAX_CYCLES, retries: 1 });
  }

  _removeCycleArtifacts(cycleId) {
    try {
      fs.rmSync(path.join(this.cyclesDir, `${cycleId}.md`), { force: true });
      if (fs.existsSync(this.cyclesDir)) {
        const prefix = `${cycleId}-r`;
        for (const name of fs.readdirSync(this.cyclesDir)) {
          if (name.startsWith(prefix) && name.endsWith('-analise.patch')) {
            fs.rmSync(path.join(this.cyclesDir, name), { force: true });
          }
        }
      }
    } catch {
      // ignore
    }
  }

  _persist() {
    this._mergeFromDiskIfChanged({ preferMemoryOnTie: true, maxCycles: Infinity, retries: 3 });
    this.state.updatedAt = new Date().toISOString();
    if (this.state.cycles.length > MAX_CYCLES) {
      const removed = this.state.cycles.slice(MAX_CYCLES);
      this.state.cycles = this.state.cycles.slice(0, MAX_CYCLES);
      const nowMs = Date.now();
      for (const old of removed) {
        this._markCycleDeleted(old.id, Math.max(nowMs, Date.parse(old.updatedAt || old.createdAt || '') || 0));
        this._removeCycleArtifacts(old.id);
      }
    }
    writeJsonAtomic(this.statePath, this.state);
    try {
      const st = fs.statSync(this.statePath);
      this._stateMtimeMs = st.mtimeMs;
      this._stateSize = st.size;
      this._stateIno = st.ino || 0;
    } catch {
      // ignore
    }
  }

  writeServerInfo(info) {
    writeJsonAtomic(this.serverPath, {
      pid: process.pid,
      startedAt: info.startedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      host: info.host,
      port: info.port,
      publicUrl: info.publicUrl || '',
      pairingCode: info.pairingCode || '',
      allowedRepos: info.allowedRepos || [],
      noAuth: Boolean(info.noAuth),
      execBackend: info.execBackend || 'cli',
      orchestratorDir: info.orchestratorDir || process.cwd(),
    });
  }

  clearServerInfo() {
    try {
      fs.rmSync(this.serverPath, { force: true });
    } catch {
      // ignore
    }
  }

  enqueueControlCommand({ cycleId = '', action }) {
    ensureDir(this.controlsDir);
    const fname = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`;
    writeJsonAtomic(path.join(this.controlsDir, fname), {
      cycleId: String(cycleId || ''),
      action: String(action || '').trim().toLowerCase(),
      ts: new Date().toISOString(),
    });
  }

  getCycle(cycleId, { fresh = true } = {}) {
    if (fresh) this.reloadIfChanged();
    let found = this.state.cycles.find((c) => c.id === cycleId) || null;
    if (!found && !fresh) {
      this.reloadIfChanged();
      found = this.state.cycles.find((c) => c.id === cycleId) || null;
    }
    return found;
  }

  listCycles(limit = 15, { fresh = false } = {}) {
    if (fresh) this.reloadIfChanged();
    const n = Math.max(1, Math.min(MAX_CYCLES, Number(limit) || 15));
    return this.state.cycles.slice(0, n);
  }

  listCleanedHistory(limit = 30, { fresh = false } = {}) {
    if (fresh) this.reloadIfChanged();
    const history = Array.isArray(this.state.cleanedHistory) ? this.state.cleanedHistory : [];
    const n = Math.max(1, Math.trunc(Number(limit) || 30));
    return history.slice(0, n);
  }

  _buildCleanedHistoryEntry(cycle, { nowIso = new Date().toISOString(), reason = 'auto' } = {}) {
    const latestRound = Array.isArray(cycle?.rounds) && cycle.rounds.length > 0 ? cycle.rounds[cycle.rounds.length - 1] : null;
    return {
      id: cycle.id,
      title: cycle.title,
      repo: cycle.repo || '',
      repoName: cycle.repoName,
      executorModel: cycle.executorModel,
      status: cycle.status,
      iteration: cycle.iteration,
      maxIterations: cycle.maxIterations,
      completedAt: cycle.updatedAt || nowIso,
      cleanedAt: nowIso,
      reason: String(reason || 'auto'),
      conversationId: cycle?.conversationId || latestRound?.conversationId || null,
      conversationIds: Array.isArray(cycle?.conversationIds) ? cycle.conversationIds.slice(-6) : [],
      ideConversationsDeleted: false,
      summary: redactSecrets(
        String(latestRound?.review?.summary || cycle.carbonNotes || latestRound?.diffStat || ''),
      ).slice(0, 220),
    };
  }

  _recordCleanedCycles(removed, { nowIso = new Date().toISOString(), reason = 'auto' } = {}) {
    if (!Array.isArray(removed) || removed.length === 0) return;
    const entries = removed
      .map((c) => this._buildCleanedHistoryEntry(c, { nowIso, reason }))
      .sort((a, b) => {
        const ta = Date.parse(a.completedAt || a.cleanedAt || '') || 0;
        const tb = Date.parse(b.completedAt || b.cleanedAt || '') || 0;
        if (tb !== ta) return tb - ta;
        if (a.status === 'approved' && b.status !== 'approved') return -1;
        if (b.status === 'approved' && a.status !== 'approved') return 1;
        return 0;
      });
    this.state.cleanedTotal = (Number(this.state.cleanedTotal) || 0) + removed.length;
    this.state.cleanedHistory = [...entries, ...(Array.isArray(this.state.cleanedHistory) ? this.state.cleanedHistory : [])].slice(
      0,
      MAX_CLEANED_HISTORY,
    );
    for (const old of removed) {
      const delTs = Math.max(
        Date.now(),
        Date.parse(nowIso) || 0,
        Date.parse(old.updatedAt || old.createdAt || '') || 0,
      );
      this._markCycleDeleted(old.id, delTs);
      this._removeCycleArtifacts(old.id);
    }
  }

  clearTerminalCycles({ reason = 'manual', excludeCycleIds = null } = {}) {
    this.reloadIfChanged();
    const excluded = excludeCycleIds instanceof Map || excludeCycleIds instanceof Set ? excludeCycleIds : null;
    const kept = [];
    const removed = [];
    for (const c of this.state.cycles) {
      if (TERMINAL_STATUSES.has(c.status) && !(excluded && excluded.has(c.id))) removed.push(c);
      else kept.push(c);
    }
    this.state.cycles = kept;
    if (removed.length > 0) {
      this._recordCleanedCycles(removed, { nowIso: new Date().toISOString(), reason });
      this._persist();
    }
    return { removed: removed.length, remaining: kept.length, removedCycles: removed };
  }

  pruneCompletedCycles({ policy = 'immediate', nowMs = Date.now(), approvedCycleId = '', excludeCycleIds = null } = {}) {
    const normPolicy = normalizeAutoCleanPolicy(policy);
    if (normPolicy === 'manual') {
      return { removed: 0, remaining: this.state.cycles.length, removedCycles: [] };
    }
    this.reloadIfChanged();

    const excluded = excludeCycleIds instanceof Map || excludeCycleIds instanceof Set ? excludeCycleIds : null;
    const activePlanQueueIds = new Set();
    for (const c of this.state.cycles) {
      if (c && c.planQueueId && !TERMINAL_STATUSES.has(c.status)) {
        activePlanQueueIds.add(c.planQueueId);
      }
    }
    let keepSet = null;
    if (normPolicy === 'keep3') {
      const terminals = [];
      for (let idx = 0; idx < this.state.cycles.length; idx++) {
        const c = this.state.cycles[idx];
        if (!TERMINAL_STATUSES.has(c.status) || (excluded && excluded.has(c.id))) continue;
        const ts = Date.parse(c.updatedAt || c.createdAt || '');
        terminals.push({ id: c.id, ts: Number.isFinite(ts) ? ts : 0, idx });
      }
      terminals.sort((a, b) => b.ts - a.ts || a.idx - b.idx);
      keepSet = new Set(terminals.slice(0, 3).map((t) => t.id));
    }

    let latestApprovedByRepo = null;
    let latestApprovedByRepoName = null;
    if (normPolicy === 'immediate') {
      latestApprovedByRepo = new Map();
      latestApprovedByRepoName = new Map();
      const recordApproved = (repoPath, repoName, ts) => {
        if (!Number.isFinite(ts)) return;
        const repoKey = normalizeRepoKey(repoPath);
        if (repoKey) {
          const prev = latestApprovedByRepo.get(repoKey);
          if (prev === undefined || ts > prev) latestApprovedByRepo.set(repoKey, ts);
        } else {
          const nameKey = String(repoName || '').trim().toLowerCase();
          if (nameKey) {
            const prev = latestApprovedByRepoName.get(nameKey);
            if (prev === undefined || ts > prev) latestApprovedByRepoName.set(nameKey, ts);
          }
        }
      };

      for (const c of this.state.cycles) {
        if (!c || (excluded && excluded.has(c.id))) continue;
        if (c.status === 'approved' || (Boolean(approvedCycleId) && c.id === approvedCycleId)) {
          const ts = Date.parse(c.updatedAt || c.createdAt || '');
          recordApproved(c.repo, c.repoName, ts);
        }
      }
      const history = Array.isArray(this.state.cleanedHistory) ? this.state.cleanedHistory : [];
      for (const e of history) {
        if (!e || e.status !== 'approved') continue;
        const ts = Date.parse(e.completedAt || e.cleanedAt || '');
        recordApproved(e.repo, e.repoName, ts);
      }
    }

    const kept = [];
    const removed = [];

    for (const c of this.state.cycles) {
      if (!TERMINAL_STATUSES.has(c.status) || (excluded && excluded.has(c.id))) {
        kept.push(c);
        continue;
      }
      if (c.planQueueId && activePlanQueueIds.has(c.planQueueId)) {
        kept.push(c);
        continue;
      }
      let shouldRemove = false;
      if (normPolicy === 'immediate') {
        if (c.status === 'approved' || (Boolean(approvedCycleId) && c.id === approvedCycleId)) {
          shouldRemove = true;
        } else if (c.status === 'failed' || c.status === 'stopped' || c.status === 'superseded') {
          const ts = Date.parse(c.updatedAt || c.createdAt || '');
          const repoKey = normalizeRepoKey(c.repo);
          const nameKey = String(c.repoName || (c.repo ? path.basename(path.resolve(c.repo)) : '')).trim().toLowerCase();
          const byRepo = repoKey ? latestApprovedByRepo.get(repoKey) : undefined;
          const byName = nameKey ? latestApprovedByRepoName.get(nameKey) : undefined;
          const approvedTs =
            byRepo !== undefined && byName !== undefined
              ? Math.max(byRepo, byName)
              : byRepo !== undefined
                ? byRepo
                : byName;
          shouldRemove = Number.isFinite(approvedTs) && Number.isFinite(ts) && ts <= approvedTs;
        }
      } else if (normPolicy === '15m') {
        const ts = Date.parse(c.updatedAt || c.createdAt || '');
        const ageMs = Number.isFinite(ts) ? nowMs - ts : 0;
        shouldRemove = ageMs >= 15 * 60 * 1000;
      } else if (normPolicy === 'keep3') {
        shouldRemove = !keepSet.has(c.id);
      }

      if (shouldRemove) removed.push(c);
      else kept.push(c);
    }

    if (removed.length > 0) {
      this.state.cycles = kept;
      const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
      this._recordCleanedCycles(removed, {
        nowIso: new Date(safeNowMs).toISOString(),
        reason: `auto_${normPolicy}`,
      });
      this._persist();
    }

    return { removed: removed.length, remaining: this.state.cycles.length, removedCycles: removed };
  }

  markCleanedHistoryConversationsDeleted(cycleIdsOrCounts = [], count = 0) {
    if (!Array.isArray(this.state.cleanedHistory)) return 0;
    let perCycleCounts = null;
    if (cycleIdsOrCounts instanceof Map) {
      perCycleCounts = cycleIdsOrCounts;
    } else if (cycleIdsOrCounts && typeof cycleIdsOrCounts === 'object' && !Array.isArray(cycleIdsOrCounts)) {
      perCycleCounts = new Map(Object.entries(cycleIdsOrCounts));
    } else {
      const n = Math.max(0, Math.trunc(Number(count) || 0));
      perCycleCounts = new Map(
        (Array.isArray(cycleIdsOrCounts) ? cycleIdsOrCounts : [])
          .map((id) => String(id || ''))
          .filter(Boolean)
          .map((id) => [id, n]),
      );
    }
    if (perCycleCounts.size === 0) return 0;

    let updated = 0;
    for (const entry of this.state.cleanedHistory) {
      if (!entry || !perCycleCounts.has(entry.id)) continue;
      const deletedForCycle = Math.max(0, Math.trunc(Number(perCycleCounts.get(entry.id)) || 0));
      if (deletedForCycle <= 0) continue;
      entry.ideConversationsDeleted = true;
      entry.deletedCount = deletedForCycle;
      updated += 1;
    }
    if (updated > 0) {
      this._persist();
    }
    return updated;
  }

  createCycle({
    title,
    repo,
    baseRepo = '',
    worktreePath = '',
    worktreeBranch = '',
    worktreeGroup = '',
    plan,
    acceptanceCriteria = [],
    executorModel,
    maxIterations = 3,
    carbonNotes = '',
    autoAnalise,
    goldQualityMode = undefined,
    verificationProfile = undefined,
    requestedVerificationProfile = undefined,
    promptProfile = 'strict_guided',
    visualTargets = [],
    immutableFiles = [],
    contextFiles = [],
    enforceEvidenceGate,
    initialStatus = 'planned',
    planQueueId = '',
    planQueueIndex = null,
    planQueueTotal = null,
  }) {
    const now = new Date().toISOString();
    const resolvedWorktree = worktreePath ? path.resolve(worktreePath) : '';
    const resolvedBaseRepo = baseRepo ? path.resolve(baseRepo) : path.resolve(repo);
    const effectiveRepo = resolvedWorktree || resolvedBaseRepo;
    const normalizedInitialStatus = initialStatus === 'queued' ? 'queued' : 'planned';
    const cleanPlanQueueId = String(planQueueId || '').trim();
    const parsedQueueIndex =
      planQueueIndex !== null && planQueueIndex !== undefined && planQueueIndex !== '' ? Number(planQueueIndex) : NaN;
    const parsedQueueTotal =
      planQueueTotal !== null && planQueueTotal !== undefined && planQueueTotal !== '' ? Number(planQueueTotal) : NaN;
    const cleanPlanQueueIndex = Number.isInteger(parsedQueueIndex) && parsedQueueIndex >= 0 ? parsedQueueIndex : null;
    const cleanPlanQueueTotal = Number.isInteger(parsedQueueTotal) && parsedQueueTotal >= 1 ? parsedQueueTotal : null;
    const cycle = {
      id: `cyc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      title: String(title || 'Carbon Task').trim().slice(0, 140),
      repo: effectiveRepo,
      repoName: path.basename(resolvedBaseRepo),
      ...(resolvedWorktree ? { baseRepo: resolvedBaseRepo, worktreePath: resolvedWorktree } : {}),
      ...(worktreeBranch ? { worktreeBranch: String(worktreeBranch).trim() } : {}),
      ...(worktreeGroup ? { worktreeGroup: String(worktreeGroup).trim() } : {}),
      ...(cleanPlanQueueId ? { planQueueId: cleanPlanQueueId } : {}),
      ...(cleanPlanQueueIndex !== null ? { planQueueIndex: cleanPlanQueueIndex } : {}),
      ...(cleanPlanQueueTotal !== null ? { planQueueTotal: cleanPlanQueueTotal } : {}),
      executorModel,
      ...(autoAnalise !== undefined ? { autoAnalise: Boolean(autoAnalise) } : {}),
      ...(goldQualityMode !== undefined ? { goldQualityMode: String(goldQualityMode) } : {}),
      verificationProfile: String(verificationProfile || 'headless_core').trim(),
      requestedVerificationProfile: String(requestedVerificationProfile ?? verificationProfile ?? 'auto').trim(),
      promptProfile: String(promptProfile || 'strict_guided').trim(),
      visualTargets: sanitizeStringList(visualTargets, 15, 240),
      immutableFiles: sanitizeStringList(immutableFiles, 30, 300),
      contextFiles: sanitizeStringList(contextFiles, 20, 300),
      ...(enforceEvidenceGate !== undefined ? { enforceEvidenceGate: Boolean(enforceEvidenceGate) } : {}),
      autoEvidenceRetries: 0,
      status: normalizedInitialStatus,
      iteration: 0,
      maxIterations: Math.max(1, Math.min(5, Number(maxIterations) || 3)),
      conversationId: null,
      conversationIds: [],
      plan: redactSecrets(String(plan || '').trim()),
      acceptanceCriteria: Array.isArray(acceptanceCriteria)
        ? acceptanceCriteria.map((s) => redactSecrets(String(s).trim())).filter(Boolean).slice(0, 20)
        : [],
      carbonNotes: redactSecrets(String(carbonNotes || '').trim()),
      rounds: [],
      createdAt: now,
      updatedAt: now,
    };
    this.state.cycles.unshift(cycle);
    this.supersedeIdleRepoCycles(cycle, { nowIso: now, persist: false });
    this._persist();
    this._writeCycleMarkdown(cycle);
    appendToolkitActivity({
      action: 'carbon_plan',
      status: 'ok',
      title: `Carbon Plan · ${cycle.title}`,
      detail: `${cycle.repoName} → ${cycle.executorModel} (max ${cycle.maxIterations}x)`,
      meta: { cycleId: cycle.id, repo: cycle.repoName, model: cycle.executorModel },
    });
    this._emitEvent('cycle_updated', this._buildCycleEventPayload(cycle, 'created'));
    return cycle;
  }

  deleteCycleById(cycleId) {
    const id = String(cycleId || '').trim();
    if (!id) return false;
    const before = this.state.cycles.length;
    this.state.cycles = this.state.cycles.filter((c) => c && c.id !== id);
    if (this.state.cycles.length === before) return false;
    this._markCycleDeleted(id, Date.now());
    this._removeCycleArtifacts(id);
    this._persist();
    return true;
  }

  beginRound(cycleId, { kind = 'implement', prompt, model }) {
    const cycle = this.getCycle(cycleId);
    if (!cycle) throw new Error(`Cycle not found: ${cycleId}`);
    const iteration = cycle.rounds.length + 1;
    const round = {
      iteration,
      kind,
      prompt: redactSecrets(String(prompt || '').trim()),
      model: model || cycle.executorModel,
      conversationId: null,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
      liveSteps: [],
      totalSteps: 0,
      response: '',
      diffStat: '',
      diffPreview: '',
      gitStatus: '',
      usage: null,
      error: null,
      analise: null,
      verification: null,
      review: null,
    };
    cycle.iteration = iteration;
    cycle.status = 'executing';
    cycle.updatedAt = round.startedAt;
    cycle.rounds.push(round);
    this._lastStepFlushAt = Date.now();
    this._persist();
    appendToolkitActivity({
      action: 'executor_start',
      status: 'ok',
      title: `${kind === 'fix' ? 'Fix' : 'Exec'} #${iteration} · ${cycle.title}`,
      detail: `${round.model} em ${cycle.repoName}`,
      meta: { cycleId: cycle.id, iteration, model: round.model },
    });
    this._emitEvent('cycle_updated', this._buildCycleEventPayload(cycle, 'round_started'));
    return round;
  }

  pushLiveStep(cycleId, iteration, text, { forceFlush = false } = {}) {
    const cycle = this.getCycle(cycleId, { fresh: false });
    if (!cycle) return;
    const round = cycle.rounds.find((r) => r.iteration === iteration);
    if (!round) return;
    const clean = redactSecrets(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, 180);
    if (!clean) return;
    if (round.liveSteps[round.liveSteps.length - 1] === clean) return;
    round.liveSteps.push(clean);
    round.totalSteps = (Number(round.totalSteps) || 0) + 1;
    if (round.liveSteps.length > MAX_LIVE_STEPS) {
      round.liveSteps = round.liveSteps.slice(-MAX_LIVE_STEPS);
    }
    cycle.updatedAt = new Date().toISOString();
    const now = Date.now();
    if (forceFlush || round.liveSteps.length === 1 || now - this._lastStepFlushAt >= LIVE_STEP_FLUSH_MS) {
      this._lastStepFlushAt = now;
      this._persist();
    }
    this._emitEvent('cycle_step', {
      cycleId: cycle.id,
      iteration: round.iteration,
      step: clean,
      totalSteps: round.totalSteps,
      isAnaliseTransition: /\/analise|\banalise\b|clean\s*code\s*reviewer/i.test(clean),
      updatedAt: cycle.updatedAt,
    });
  }

  setConversationId(cycleId, conversationId, iteration = null) {
    const cycle = this.getCycle(cycleId);
    if (!cycle || !conversationId) return;
    const next = String(conversationId);
    if (!Array.isArray(cycle.conversationIds)) cycle.conversationIds = [];
    const targetRound =
      iteration != null
        ? cycle.rounds.find((r) => r.iteration === iteration) || null
        : cycle.rounds[cycle.rounds.length - 1] || null;

    const cycleChanged = cycle.conversationId !== next;
    const listChanged = !cycle.conversationIds.includes(next);
    const roundChanged = Boolean(targetRound && targetRound.conversationId !== next);
    if (!cycleChanged && !listChanged && !roundChanged) return;

    cycle.conversationId = next;
    if (listChanged) cycle.conversationIds.push(next);
    if (targetRound) targetRound.conversationId = next;
    cycle.updatedAt = new Date().toISOString();
    this._persist();
    this._emitEvent('cycle_updated', this._buildCycleEventPayload(cycle, 'conversation_bound'));
  }

  setQueuedCycleReady(cycleId) {
    const cycle = this.getCycle(cycleId);
    if (!cycle) return null;
    if (cycle.status !== 'queued') return cycle;
    cycle.status = 'planned';
    cycle.updatedAt = new Date().toISOString();
    this._persist();
    this._emitEvent('cycle_updated', this._buildCycleEventPayload(cycle, 'ready'));
    return cycle;
  }

  emitCycleStallWarning(cycleId, payload = {}) {
    const id = String(cycleId || payload?.cycleId || '').trim();
    if (!id) return;
    this._emitEvent('cycle_stall_warning', {
      cycleId: id,
      ...payload,
    });
  }

  supersedeIdleRepoCycles(targetCycle, { excludeCycleIds = null, nowIso = new Date().toISOString(), persist = true } = {}) {
    const repoKey = normalizeRepoKey(targetCycle?.repo);
    if (!repoKey || !Array.isArray(this.state?.cycles)) return [];
    const excluded = excludeCycleIds instanceof Map || excludeCycleIds instanceof Set ? excludeCycleIds : null;
    const targetQueueId = String(targetCycle?.planQueueId || '').trim();
    const activePlanQueueIds = new Set();
    for (const c of this.state.cycles) {
      if (!c || !c.planQueueId) continue;
      if (c.status === 'executing' || (excluded && excluded.has(c.id))) {
        activePlanQueueIds.add(c.planQueueId);
      }
    }
    const superseded = [];
    for (const c of this.state.cycles) {
      if (!c || c.id === targetCycle.id) continue;
      if (normalizeRepoKey(c.repo) !== repoKey) continue;
      if (excluded && excluded.has(c.id)) continue;
      const cQueueId = String(c.planQueueId || '').trim();
      if (targetQueueId && cQueueId === targetQueueId) continue;
      if (c.status === 'queued') {
        if (cQueueId && activePlanQueueIds.has(cQueueId)) continue;
      } else if (!IDLE_SUPERSEDABLE_STATUSES.has(c.status)) {
        continue;
      }
      c.status = 'superseded';
      c.supersededBy = targetCycle.id;
      c.supersededAt = nowIso;
      c.updatedAt = nowIso;
      this._writeCycleMarkdown(c);
      superseded.push(c);
    }
    if (superseded.length > 0) {
      if (persist) this._persist();
      appendToolkitActivity({
        action: 'carbon_superseded',
        status: 'info',
        title: `Superseded ${superseded.length} idle cycle(s) · ${targetCycle.repoName || path.basename(repoKey)}`,
        detail: `${superseded.map((x) => x.id).join(', ')} -> ${targetCycle.id}`,
        meta: { supersededBy: targetCycle.id, cycleIds: superseded.map((x) => x.id) },
      });
      for (const c of superseded) {
        this._emitEvent('cycle_updated', this._buildCycleEventPayload(c, 'superseded'));
      }
    }
    return superseded;
  }

  reconcileSupersededCycles({ excludeCycleIds = null, persist = true } = {}) {
    if (!Array.isArray(this.state?.cycles) || this.state.cycles.length < 2) return [];
    const excluded = excludeCycleIds instanceof Map || excludeCycleIds instanceof Set ? excludeCycleIds : null;
    const byRepo = new Map();
    for (let idx = 0; idx < this.state.cycles.length; idx++) {
      const c = this.state.cycles[idx];
      if (!c || TERMINAL_STATUSES.has(c.status)) continue;
      const repoKey = normalizeRepoKey(c.repo);
      if (!repoKey) continue;
      let list = byRepo.get(repoKey);
      if (!list) {
        list = [];
        byRepo.set(repoKey, list);
      }
      list.push({ cycle: c, idx });
    }

    const nowIso = new Date().toISOString();
    const superseded = [];
    for (const entries of byRepo.values()) {
      if (entries.length < 2) continue;
      entries.sort((a, b) => {
        const ta = Date.parse(a.cycle.createdAt || a.cycle.updatedAt || '') || 0;
        const tb = Date.parse(b.cycle.createdAt || b.cycle.updatedAt || '') || 0;
        if (tb !== ta) return tb - ta;
        return a.idx - b.idx;
      });
      const newest = entries[0].cycle;
      const newestQueueId = String(newest?.planQueueId || '').trim();
      for (let i = 1; i < entries.length; i++) {
        const older = entries[i].cycle;
        if (!IDLE_SUPERSEDABLE_STATUSES.has(older.status)) continue;
        if (excluded && excluded.has(older.id)) continue;
        if (newestQueueId && String(older.planQueueId || '').trim() === newestQueueId) continue;
        older.status = 'superseded';
        older.supersededBy = newest.id;
        older.supersededAt = nowIso;
        older.updatedAt = nowIso;
        this._writeCycleMarkdown(older);
        superseded.push(older);
      }
    }

    if (superseded.length > 0) {
      if (persist) this._persist();
      appendToolkitActivity({
        action: 'carbon_superseded',
        status: 'info',
        title: `Reconciled ${superseded.length} duplicate idle cycle(s)`,
        detail: superseded.map((x) => `${x.id}->${x.supersededBy}`).join(', '),
        meta: { count: superseded.length, cycleIds: superseded.map((x) => x.id) },
      });
      for (const c of superseded) {
        this._emitEvent('cycle_updated', this._buildCycleEventPayload(c, 'superseded'));
      }
    }
    return superseded;
  }

  reconcileOrphanedCycles(reason = 'Server restarted while round was executing.', { excludeCycleIds = null } = {}) {
    const now = new Date().toISOString();
    const cleanReason = redactSecrets(String(reason || 'Server restarted while round was executing.'));
    const reconciled = [];
    const reconciledCycles = [];

    for (const cycle of this.state.cycles) {
      const runningRounds = Array.isArray(cycle.rounds) ? cycle.rounds.filter((r) => r.status === 'running') : [];
      if (cycle.status !== 'executing' && runningRounds.length === 0) continue;

      const convIds = new Set();
      if (cycle.conversationId) convIds.add(String(cycle.conversationId));
      if (Array.isArray(cycle.conversationIds)) {
        for (const id of cycle.conversationIds) if (id) convIds.add(String(id));
      }

      for (const r of runningRounds) {
        if (r.conversationId) convIds.add(String(r.conversationId));
        r.status = 'failed';
        r.finishedAt = now;
        const startedMs = Date.parse(r.startedAt || now);
        r.durationMs = Number.isFinite(startedMs) ? Math.max(0, Date.parse(now) - startedMs) : 0;
        r.error = r.error || cleanReason;
      }

      if (cycle.status === 'executing') {
        cycle.status = 'failed';
      }
      cycle.updatedAt = now;
      this._writeCycleMarkdown(cycle);
      reconciled.push({
        cycleId: cycle.id,
        repo: cycle.repo,
        conversationIds: [...convIds],
      });
      reconciledCycles.push(cycle);
    }

    if (reconciled.length > 0) {
      this._persist();
      appendToolkitActivity({
        action: 'startup_reconcile',
        status: 'warn',
        title: `Reconciled ${reconciled.length} orphaned cycle(s)`,
        detail: reconciled.map((x) => x.cycleId).join(', '),
        meta: { count: reconciled.length, cycleIds: reconciled.map((x) => x.cycleId) },
      });
      for (const cycle of reconciledCycles) {
        this._emitEvent('cycle_updated', this._buildCycleEventPayload(cycle, 'reconciled'));
      }
    }
    this.reconcileSupersededCycles({ excludeCycleIds, persist: true });
    return reconciled;
  }

  reconcileOrphans(reason = 'Server restarted while round was executing.', opts = {}) {
    return this.reconcileOrphanedCycles(reason, opts);
  }

  reconcileInterruptedCycles(reason = 'Server restarted while round was executing.') {
    return this.reconcileOrphanedCycles(reason);
  }

  incrementAutoEvidenceRetries(cycleId) {
    const cycle = this.getCycle(cycleId);
    if (!cycle) return 0;
    cycle.autoEvidenceRetries = Math.max(0, Number(cycle.autoEvidenceRetries) || 0) + 1;
    cycle.updatedAt = new Date().toISOString();
    this._persist();
    return cycle.autoEvidenceRetries;
  }

  finishRound(
    cycleId,
    iteration,
    {
      status,
      response = '',
      diffStat = '',
      diffPreview = '',
      gitStatus = '',
      usage = null,
      error = null,
      analise = null,
      verification = null,
      worktreeStatus = null,
    },
  ) {
    const cycle = this.getCycle(cycleId);
    if (!cycle) return null;
    const round = cycle.rounds.find((r) => r.iteration === iteration);
    if (!round) return null;

    const now = new Date().toISOString();
    round.status = status;
    round.finishedAt = now;
    round.durationMs = Math.max(0, Date.parse(now) - Date.parse(round.startedAt));
    round.response = redactSecrets(String(response || '').trim());
    round.diffStat = redactSecrets(String(diffStat || '').trim());
    round.diffPreview = redactSecrets(String(diffPreview || '').trim());
    round.gitStatus = redactSecrets(String(gitStatus || '').trim());
    round.usage = usage || null;
    round.error = error ? redactSecrets(String(error)) : null;
    round.analise = sanitizeAnalise(analise);
    round.verification = sanitizeVerification(verification);
    if (worktreeStatus && typeof worktreeStatus === 'object') {
      round.worktreeStatus = {
        exists: Boolean(worktreeStatus.exists),
        worktreePath: String(worktreeStatus.worktreePath || ''),
        branchName: worktreeStatus.branchName ? String(worktreeStatus.branchName) : null,
        detached: Boolean(worktreeStatus.detached),
        dirty: Boolean(worktreeStatus.dirty),
        dirtyCount: Math.max(0, Math.trunc(Number(worktreeStatus.dirtyCount) || 0)),
        dirtyFiles: sanitizeStringList(worktreeStatus.dirtyFiles, 30, 240),
        cleanWorkingTree: Boolean(worktreeStatus.cleanWorkingTree),
        commitsAhead: Math.max(0, Math.trunc(Number(worktreeStatus.commitsAhead) || 0)),
        branchMergeClean:
          worktreeStatus.branchMergeClean === null || worktreeStatus.branchMergeClean === undefined
            ? null
            : Boolean(worktreeStatus.branchMergeClean),
        mergeClean:
          worktreeStatus.mergeClean === null || worktreeStatus.mergeClean === undefined
            ? null
            : Boolean(worktreeStatus.mergeClean),
        conflicts: sanitizeStringList(worktreeStatus.conflicts, 20, 240),
      };
    }

    if (cycle.status !== 'stopped' && cycle.status !== 'paused') {
      if (status === 'completed') cycle.status = 'awaiting_review';
      else if (status === 'stopped') cycle.status = 'stopped';
      else cycle.status = 'failed';
    }
    cycle.updatedAt = now;
    this._persist();
    this._writeCycleMarkdown(cycle);

    appendToolkitActivity({
      action: 'executor_done',
      status: status === 'completed' ? 'ok' : status === 'stopped' ? 'warn' : 'error',
      title: `Exec #${iteration} ${status} · ${cycle.title}`,
      detail: round.diffStat ? round.diffStat.split('\n').pop() : (round.error || 'Ready for Carbon review'),
      durationMs: round.durationMs,
      meta: { cycleId: cycle.id, iteration, status },
    });
    this._emitEvent('cycle_updated', this._buildCycleEventPayload(cycle, 'round_finished'));
    return cycle;
  }

  recordReview(cycleId, { verdict, summary = '', feedback = '' }) {
    const cycle = this.getCycle(cycleId);
    if (!cycle) throw new Error(`Cycle not found: ${cycleId}`);
    if (!['awaiting_review', 'failed'].includes(cycle.status)) {
      throw new Error(`Cannot submit review when cycle status is "${cycle.status}".`);
    }
    const latest = cycle.rounds[cycle.rounds.length - 1];
    if (!latest) throw new Error('Cannot review a cycle before any execution round.');

    const normVerdict = String(verdict || '').trim().toLowerCase();
    if (!['approved', 'changes_requested', 'rejected'].includes(normVerdict)) {
      throw new Error('verdict must be "approved", "changes_requested", or "rejected".');
    }

    const now = new Date().toISOString();
    latest.review = {
      verdict: normVerdict,
      summary: redactSecrets(String(summary || '').trim()),
      feedback: redactSecrets(String(feedback || '').trim()),
      reviewedAt: now,
    };
    cycle.carbonNotes = latest.review.summary || latest.review.feedback || cycle.carbonNotes;

    if (normVerdict === 'approved') {
      cycle.status = 'approved';
    } else if (normVerdict === 'rejected') {
      cycle.status = 'stopped';
    } else {
      cycle.status = cycle.iteration >= cycle.maxIterations ? 'paused' : 'changes_requested';
    }
    cycle.updatedAt = now;
    this._persist();
    this._writeCycleMarkdown(cycle);

    appendToolkitActivity({
      action: 'carbon_review',
      status: normVerdict === 'approved' ? 'ok' : 'warn',
      title: `Carbon Review (${normVerdict}) · ${cycle.title}`,
      detail: latest.review.summary || latest.review.feedback || `Round #${latest.iteration}`,
      meta: { cycleId: cycle.id, iteration: latest.iteration, verdict: normVerdict },
    });
    this._emitEvent('cycle_updated', this._buildCycleEventPayload(cycle, 'reviewed'));
    return cycle;
  }

  setCycleStatus(cycleId, status) {
    const cycle = this.getCycle(cycleId);
    if (!cycle) return null;
    cycle.status = status;
    cycle.updatedAt = new Date().toISOString();
    this._persist();
    this._writeCycleMarkdown(cycle);
    this._emitEvent('cycle_updated', this._buildCycleEventPayload(cycle, 'status_changed'));
    return cycle;
  }

  drainControlCommands() {
    const commands = [];

    // 1. Atomic per-command files in controls/ (race-free)
    if (fs.existsSync(this.controlsDir)) {
      const files = fs
        .readdirSync(this.controlsDir)
        .filter((f) => f.endsWith('.json'))
        .sort();
      for (const f of files) {
        const full = path.join(this.controlsDir, f);
        try {
          const parsed = JSON.parse(stripBom(fs.readFileSync(full, 'utf8')));
          fs.rmSync(full, { force: true });
          if (parsed && typeof parsed === 'object' && parsed.action) {
            commands.push(parsed);
          }
        } catch {
          try {
            fs.rmSync(full, { force: true });
          } catch {
            // ignore
          }
        }
      }
    }

    // 2. Legacy single-file control.json fallback (drain via atomic rename-consume)
    if (fs.existsSync(this.controlPath)) {
      const claimPath = `${this.controlPath}.${process.pid}.${Date.now()}.drain`;
      try {
        fs.renameSync(this.controlPath, claimPath);
        const raw = readJsonSafe(claimPath, null);
        fs.rmSync(claimPath, { force: true });
        if (raw && Array.isArray(raw.commands)) {
          commands.push(...raw.commands);
        }
      } catch {
        // ignore transient lock or already-drained file
      }
    }

    return commands;
  }

  _writeCycleMarkdown(cycle) {
    try {
      const lines = [
        `# ${cycle.title}`,
        ``,
        `- **ID:** \`${cycle.id}\``,
        `- **Repo:** \`${cycle.repo}\``,
        `- **Executor:** \`${cycle.executorModel}\``,
        `- **Profile:** \`${cycle.verificationProfile || 'headless_core'}\` (Prompt: \`${cycle.promptProfile || 'default'}\`)`,
        `- **Status:** \`${cycle.status}\` (${cycle.iteration}/${cycle.maxIterations})`,
        cycle.conversationId ? `- **Antigravity Conversation:** \`${cycle.conversationId}\`` : null,
        ``,
        `## Plano (Carbon)`,
        cycle.plan || '_Sem plano._',
        ``,
      ].filter((x) => x !== null);

      if (cycle.acceptanceCriteria.length) {
        lines.push(`## Critérios de Aceite`, ...cycle.acceptanceCriteria.map((c) => `- ${c}`), ``);
      }
      for (const r of cycle.rounds) {
        lines.push(`## Rodada #${r.iteration} (${r.kind} · ${r.status})`);
        if (r.conversationId) lines.push(`- **Conversation:** \`${r.conversationId}\``);
        if (r.response) lines.push(`### Saída (${r.model})`, r.response.slice(0, 4000), ``);
        if (r.diffStat) lines.push(`### Diff Stat`, '```', r.diffStat, '```', ``);
        if (r.analise?.ran) {
          lines.push(`### /analise (${r.analise.verdict || r.analise.status})`);
          if (r.analise.conversationId) lines.push(`- **Review Conversation:** \`${r.analise.conversationId}\``);
          if (r.analise.fixConversationId) lines.push(`- **Fix Conversation:** \`${r.analise.fixConversationId}\``);
          if (r.analise.report) lines.push(r.analise.report.slice(0, 4000), ``);
          if (r.analise.fixApplied && r.analise.fixSummary) {
            lines.push(`#### /analise-fix`, r.analise.fixSummary.slice(0, 2000), ``);
          }
          if (r.analise.error) lines.push(`**Erro /analise:** ${r.analise.error}`, ``);
        }
        if (r.verification) {
          lines.push(`### Verification & QA (${r.verification.passed ? 'passed' : 'incomplete'})`);
          lines.push(
            `- **Profile:** \`${r.verification.profile || cycle.verificationProfile || 'headless_core'}\` | **Tests after edit:** ${r.verification.testsAfterLastEdit ? 'yes' : 'no'} | **agy-vision:** ${r.verification.agyVisionRan ? 'yes' : 'no'} | **Visual QA:** ${r.verification.multimodalVisualInspected ? 'yes' : 'no'}`,
          );
          if (r.verification.autoGateTriggered) lines.push(`- **Auto Evidence Gate:** retry dispatched`);
          if (r.verification.immutableViolations?.length) {
            lines.push(`- **Immutable Violations:** ${r.verification.immutableViolations.join(', ')}`);
          }
          if (r.verification.missingEvidence?.length) {
            lines.push(`- **Missing Evidence:**`, ...r.verification.missingEvidence.map((m) => `  - ${m}`));
          }
          if (r.verification.summary) lines.push(r.verification.summary);
          lines.push(``);
        }
        if (r.review) {
          lines.push(
            `### Revisão (Carbon — ${r.review.verdict})`,
            r.review.summary || '',
            r.review.feedback ? `\n**Feedback:**\n${r.review.feedback}` : '',
            ``,
          );
        }
      }
      const md = lines.join('\n');
      writeTextAtomic(path.join(this.cyclesDir, `${cycle.id}.md`), md);
      writeTextAtomic(path.join(this.dataDir, 'latest-cycle.md'), md);
    } catch {
      // non-fatal
    }
  }
}
