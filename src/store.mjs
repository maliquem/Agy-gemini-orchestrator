import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getActivityLogPath, getOrchestratorDataDir, stripBom } from './config.mjs';
import { redactSecrets } from './workspace.mjs';

const MAX_CYCLES = 30;
const MAX_LIVE_STEPS = 14;
const LIVE_STEP_FLUSH_MS = 400;
export const TERMINAL_STATUSES = new Set(['approved', 'stopped', 'failed']);

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      if (attempt === 4 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES')) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // ignore
        }
        throw err;
      }
      const until = Date.now() + 15 * (attempt + 1);
      while (Date.now() < until) {
        // bounded Windows rename backoff
      }
    }
  }
}

function readJsonSafe(filePath, fallback) {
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

export class OrchestratorStore {
  constructor(dataDir = getOrchestratorDataDir()) {
    this.dataDir = path.resolve(dataDir);
    this.statePath = path.join(this.dataDir, 'state.json');
    this.controlPath = path.join(this.dataDir, 'control.json');
    this.controlsDir = path.join(this.dataDir, 'controls');
    this.serverPath = path.join(this.dataDir, 'server.json');
    this.cyclesDir = path.join(this.dataDir, 'cycles');
    this._stateMtimeMs = 0;
    this._stateSize = -1;
    this._lastStepFlushAt = 0;
    ensureDir(this.cyclesDir);
    ensureDir(this.controlsDir);
    this.state = this._loadState();
  }

  _loadState() {
    try {
      if (fs.existsSync(this.statePath)) {
        const st = fs.statSync(this.statePath);
        const raw = JSON.parse(stripBom(fs.readFileSync(this.statePath, 'utf8')));
        if (raw && typeof raw === 'object' && Array.isArray(raw.cycles)) {
          this._stateMtimeMs = st.mtimeMs;
          this._stateSize = st.size;
          return raw;
        }
      }
    } catch {
      // fall back to fresh state if file missing/unreadable
    }
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      cycles: [],
    };
  }

  reloadIfChanged() {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const st = fs.statSync(this.statePath);
      if (st.mtimeMs === this._stateMtimeMs && st.size === this._stateSize) return;
      const raw = JSON.parse(stripBom(fs.readFileSync(this.statePath, 'utf8')));
      if (raw && typeof raw === 'object' && Array.isArray(raw.cycles)) {
        this.state = raw;
        this._stateMtimeMs = st.mtimeMs;
        this._stateSize = st.size;
      }
    } catch {
      // keep current in-memory state on transient read failure
    }
  }

  _persist() {
    this.state.updatedAt = new Date().toISOString();
    if (this.state.cycles.length > MAX_CYCLES) {
      const removed = this.state.cycles.slice(MAX_CYCLES);
      this.state.cycles = this.state.cycles.slice(0, MAX_CYCLES);
      for (const old of removed) {
        try {
          fs.rmSync(path.join(this.cyclesDir, `${old.id}.md`), { force: true });
        } catch {
          // ignore
        }
      }
    }
    writeJsonAtomic(this.statePath, this.state);
    try {
      const st = fs.statSync(this.statePath);
      this._stateMtimeMs = st.mtimeMs;
      this._stateSize = st.size;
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

  getCycle(cycleId, { fresh = false } = {}) {
    if (fresh) this.reloadIfChanged();
    return this.state.cycles.find((c) => c.id === cycleId) || null;
  }

  listCycles(limit = 15, { fresh = false } = {}) {
    if (fresh) this.reloadIfChanged();
    const n = Math.max(1, Math.min(MAX_CYCLES, Number(limit) || 15));
    return this.state.cycles.slice(0, n);
  }

  clearTerminalCycles() {
    const kept = [];
    const removed = [];
    for (const c of this.state.cycles) {
      if (TERMINAL_STATUSES.has(c.status)) removed.push(c);
      else kept.push(c);
    }
    this.state.cycles = kept;
    for (const old of removed) {
      try {
        fs.rmSync(path.join(this.cyclesDir, `${old.id}.md`), { force: true });
      } catch {
        // ignore
      }
    }
    this._persist();
    return { removed: removed.length, remaining: kept.length };
  }

  createCycle({ title, repo, plan, acceptanceCriteria = [], executorModel, maxIterations = 3, carbonNotes = '' }) {
    const now = new Date().toISOString();
    const cycle = {
      id: `cyc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      title: String(title || 'Carbon Task').trim().slice(0, 140),
      repo: path.resolve(repo),
      repoName: path.basename(path.resolve(repo)),
      executorModel,
      status: 'planned',
      iteration: 0,
      maxIterations: Math.max(1, Math.min(5, Number(maxIterations) || 3)),
      conversationId: null,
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
    this._persist();
    this._writeCycleMarkdown(cycle);
    appendToolkitActivity({
      action: 'carbon_plan',
      status: 'ok',
      title: `Carbon Plan · ${cycle.title}`,
      detail: `${cycle.repoName} → ${cycle.executorModel} (max ${cycle.maxIterations}x)`,
      meta: { cycleId: cycle.id, repo: cycle.repoName, model: cycle.executorModel },
    });
    return cycle;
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
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
      liveSteps: [],
      response: '',
      diffStat: '',
      diffPreview: '',
      gitStatus: '',
      usage: null,
      error: null,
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
    return round;
  }

  pushLiveStep(cycleId, iteration, text, { forceFlush = false } = {}) {
    const cycle = this.getCycle(cycleId);
    if (!cycle) return;
    const round = cycle.rounds.find((r) => r.iteration === iteration);
    if (!round) return;
    const clean = redactSecrets(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, 180);
    if (!clean) return;
    if (round.liveSteps[round.liveSteps.length - 1] === clean) return;
    round.liveSteps.push(clean);
    if (round.liveSteps.length > MAX_LIVE_STEPS) {
      round.liveSteps = round.liveSteps.slice(-MAX_LIVE_STEPS);
    }
    cycle.updatedAt = new Date().toISOString();
    const now = Date.now();
    if (forceFlush || round.liveSteps.length === 1 || now - this._lastStepFlushAt >= LIVE_STEP_FLUSH_MS) {
      this._lastStepFlushAt = now;
      this._persist();
    }
  }

  setConversationId(cycleId, conversationId) {
    const cycle = this.getCycle(cycleId);
    if (!cycle || !conversationId) return;
    const next = String(conversationId);
    if (cycle.conversationId === next) return;
    cycle.conversationId = next;
    cycle.updatedAt = new Date().toISOString();
    this._persist();
  }

  finishRound(cycleId, iteration, { status, response = '', diffStat = '', diffPreview = '', gitStatus = '', usage = null, error = null }) {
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
      detail: round.diffStat ? round.diffStat.split('\n').pop() : (round.error || 'Pronto para revisão do Carbon'),
      durationMs: round.durationMs,
      meta: { cycleId: cycle.id, iteration, status },
    });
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
      detail: latest.review.summary || latest.review.feedback || `Rodada #${latest.iteration}`,
      meta: { cycleId: cycle.id, iteration: latest.iteration, verdict: normVerdict },
    });
    return cycle;
  }

  setCycleStatus(cycleId, status) {
    const cycle = this.getCycle(cycleId);
    if (!cycle) return null;
    cycle.status = status;
    cycle.updatedAt = new Date().toISOString();
    this._persist();
    this._writeCycleMarkdown(cycle);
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
        if (r.response) lines.push(`### Saída (${r.model})`, r.response.slice(0, 4000), ``);
        if (r.diffStat) lines.push(`### Diff Stat`, '```', r.diffStat, '```', ``);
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
      fs.writeFileSync(path.join(this.cyclesDir, `${cycle.id}.md`), md, 'utf8');
      fs.writeFileSync(path.join(this.dataDir, 'latest-cycle.md'), md, 'utf8');
    } catch {
      // non-fatal
    }
  }
}
