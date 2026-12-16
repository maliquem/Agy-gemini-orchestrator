import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { getGitSnapshot, redactSecrets } from './workspace.mjs';
import { appendToolkitActivity } from './store.mjs';

const MAX_PROMPT_CHARS = 24_000;

function clipPrompt(text) {
  const s = String(text || '').trim();
  if (s.length <= MAX_PROMPT_CHARS) return s;
  return s.slice(0, MAX_PROMPT_CHARS) + '\n\n[Prompt truncated at 24,000 chars]';
}

function buildImplementPrompt(cycle) {
  const criteria = cycle.acceptanceCriteria.length
    ? `\n\nAcceptance Criteria:\n${cycle.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
    : '';
  return clipPrompt(
    `You are executing an implementation plan authored by Carbon (architect/reviewer) in repository "${cycle.repoName}".\n` +
      `Task: ${cycle.title}\n\n` +
      `Plan:\n${cycle.plan}${criteria}\n\n` +
      `Instructions:\n` +
      `- Implement the plan cleanly in the current workspace.\n` +
      `- Run relevant build/tests to verify your changes.\n` +
      `- Do NOT push to remote.\n` +
      `- End with a concise summary of changed files, test results, and any remaining risk so Carbon can review your work.`,
  );
}

function buildFixPrompt(cycle, review, isResume) {
  const header = isResume
    ? `Carbon reviewed your previous round (#${cycle.iteration}) and requested fixes.`
    : `You are continuing task "${cycle.title}" in "${cycle.repoName}". Carbon reviewed round #${cycle.iteration} and requested fixes.\n\nOriginal Plan:\n${cycle.plan}`;
  return clipPrompt(
    `${header}\n\n` +
      `Review Verdict: ${review.verdict}\n` +
      (review.summary ? `Review Summary:\n${review.summary}\n\n` : '') +
      (review.feedback ? `Required Fixes:\n${review.feedback}\n\n` : '') +
      `Instructions:\n` +
      `- Fix every confirmed issue above cleanly.\n` +
      `- Re-run relevant build/tests to verify.\n` +
      `- End with a concise summary of fixes and verification results.`,
  );
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
        // best-effort tree kill
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
}

export class LoopExecutor extends EventEmitter {
  constructor({ store, config }) {
    super();
    this.store = store;
    this.config = config;
    this.activeRuns = new Map(); // cycleId -> { child, repo, iteration, stopped }
    this.repoLocks = new Map(); // normalized repo -> cycleId
    this.pausedCycles = new Set();
    this._controlTimer = null;
  }

  startControlWatcher(intervalMs = 1000) {
    if (this._controlTimer) return;
    this._controlTimer = setInterval(() => {
      try {
        const cmds = this.store.drainControlCommands();
        for (const cmd of cmds) {
          this.applyControl(cmd.cycleId, cmd.action);
        }
      } catch {
        // non-fatal
      }
    }, intervalMs);
    this._controlTimer.unref?.();
  }

  stopControlWatcher() {
    if (this._controlTimer) {
      clearInterval(this._controlTimer);
      this._controlTimer = null;
    }
  }

  _repoKey(repo) {
    return process.platform === 'win32' ? repo.toLowerCase() : repo;
  }

  isRunning(cycleId) {
    return this.activeRuns.has(cycleId);
  }

  getRepoLockOwner(repo) {
    return this.repoLocks.get(this._repoKey(repo)) || null;
  }

  startImplementation(cycleId) {
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) throw new Error(`Cycle not found: ${cycleId}`);
    const prompt = buildImplementPrompt(cycle);
    return this._launchRound(cycle, { kind: 'implement', prompt, resume: false });
  }

  startFix(cycleId, review) {
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) throw new Error(`Cycle not found: ${cycleId}`);
    if (cycle.iteration >= cycle.maxIterations) {
      this.store.setCycleStatus(cycleId, 'paused');
      return { started: false, reason: `Reached max_iterations (${cycle.maxIterations}).` };
    }
    if (this.pausedCycles.has(cycleId) || cycle.status === 'paused' || cycle.status === 'stopped') {
      return { started: false, reason: `Cycle is ${cycle.status}.` };
    }
    const resume = Boolean(cycle.conversationId);
    const prompt = buildFixPrompt(cycle, review, resume);
    return this._launchRound(cycle, { kind: 'fix', prompt, resume });
  }

  _launchRound(cycle, { kind, prompt, resume }) {
    const rKey = this._repoKey(cycle.repo);
    const lockOwner = this.repoLocks.get(rKey);
    if (lockOwner && lockOwner !== cycle.id) {
      throw new Error(`Repository "${cycle.repoName}" is busy with active cycle ${lockOwner}.`);
    }
    if (this.activeRuns.has(cycle.id)) {
      throw new Error(`Cycle ${cycle.id} is already running.`);
    }

    const round = this.store.beginRound(cycle.id, {
      kind,
      prompt,
      model: cycle.executorModel,
    });

    const args = [
      '--model',
      round.model,
      '--mode',
      this.config.agyMode || 'accept-edits',
      '--disable-slash-commands',
      '--output-format',
      'stream-json',
      '--print-timeout',
      `${this.config.printTimeoutSec || 600}s`,
    ];
    if (resume && cycle.conversationId) {
      args.push('--conversation', cycle.conversationId);
    }
    args.push('-p', prompt);

    const binSpec = this.config.agyBin || 'agy';
    const [exe, ...prefixArgs] = Array.isArray(binSpec) ? binSpec : [binSpec];
    const finalArgs = [...prefixArgs, ...args];

    this.repoLocks.set(rKey, cycle.id);

    let child;
    try {
      child = spawn(exe, finalArgs, {
        cwd: cycle.repo,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });
    } catch (spawnErr) {
      if (this.repoLocks.get(rKey) === cycle.id) this.repoLocks.delete(rKey);
      this.store.finishRound(cycle.id, round.iteration, {
        status: 'failed',
        error: spawnErr?.message || String(spawnErr),
      });
      this.emit('round_finished', { cycleId: cycle.id, iteration: round.iteration, status: 'failed' });
      throw spawnErr;
    }

    const runState = {
      child,
      repo: cycle.repo,
      rKey,
      iteration: round.iteration,
      stopped: false,
      finalizing: false,
      stdoutBuf: '',
      stderrChunks: [],
      textParts: [],
      resultObj: null,
    };
    this.activeRuns.set(cycle.id, runState);

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        this.store.pushLiveStep(cycle.id, round.iteration, trimmed);
        return;
      }

      if (ev.event === 'init') {
        const cid = ev.conversation_id || ev.init?.conversation_id;
        if (cid) this.store.setConversationId(cycle.id, cid);
        this.store.pushLiveStep(cycle.id, round.iteration, `Started ${ev.init?.model || round.model}`);
        return;
      }

      if (ev.event === 'step_update' && ev.step_update) {
        const su = ev.step_update;
        if (su.conversation_id) this.store.setConversationId(cycle.id, su.conversation_id);
        if (su.text_delta) runState.textParts.push(String(su.text_delta));
        if (su.step_type && su.step_type !== 'system_message' && su.step_type !== 'user_input') {
          const label = su.tool_name || su.step_type;
          const stateTag = su.state ? ` (${su.state})` : '';
          this.store.pushLiveStep(cycle.id, round.iteration, `${label}${stateTag}`);
        }
        return;
      }

      if (ev.event === 'result' && ev.result) {
        runState.resultObj = ev.result;
        if (ev.result.conversation_id) this.store.setConversationId(cycle.id, ev.result.conversation_id);
        this.store.pushLiveStep(cycle.id, round.iteration, `Result: ${ev.result.status || 'DONE'}`);
      }
    };

    child.stdout.on('data', (chunk) => {
      runState.stdoutBuf += chunk.toString('utf8');
      const lines = runState.stdoutBuf.split(/\r?\n/);
      runState.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (runState.stderrChunks.length < 30) runState.stderrChunks.push(text);
    });

    const finalize = async (exitCode, spawnError = null) => {
      if (runState.finalizing) return;
      runState.finalizing = true;
      let status = 'completed';
      try {
        if (runState.stdoutBuf.trim()) handleLine(runState.stdoutBuf);

        const git = await getGitSnapshot(cycle.repo).catch(() => ({
          status: '',
          diffStat: '',
          diff: '',
        }));

        const res = runState.resultObj;
        const response = (res?.response || runState.textParts.join('')).trim();
        const stderrText = runState.stderrChunks.join('').trim();

        let error = null;
        if (runState.stopped) {
          status = 'stopped';
          error = 'Stopped by user.';
        } else if (spawnError) {
          status = 'failed';
          error = spawnError.message;
        } else if (res && res.status && res.status !== 'SUCCESS') {
          status = 'failed';
          error = res.error || `agy exited with status ${res.status}`;
        } else if (exitCode !== 0 && !res) {
          status = 'failed';
          error = redactSecrets(stderrText || `agy exited with code ${exitCode}`).slice(0, 600);
        }

        this.store.finishRound(cycle.id, round.iteration, {
          status,
          response,
          diffStat: git.diffStat,
          diffPreview: git.diff,
          gitStatus: git.status,
          usage: res?.usage || null,
          error,
        });

        if (this.pausedCycles.has(cycle.id) && status === 'completed') {
          this.store.setCycleStatus(cycle.id, 'paused');
        }
      } catch (err) {
        status = 'failed';
        try {
          this.store.setCycleStatus(cycle.id, 'failed');
        } catch {
          // non-fatal
        }
      } finally {
        this.activeRuns.delete(cycle.id);
        if (this.repoLocks.get(rKey) === cycle.id) this.repoLocks.delete(rKey);
        this.emit('round_finished', { cycleId: cycle.id, iteration: round.iteration, status });
      }
    };

    child.on('error', (err) => {
      void finalize(1, err);
    });
    child.on('close', (code) => {
      void finalize(code ?? 1, null);
    });

    return { started: true, cycleId: cycle.id, iteration: round.iteration, model: round.model };
  }

  applyControl(cycleId, action) {
    const norm = String(action || '').trim().toLowerCase();
    if (norm === 'clear') {
      const res = this.store.clearTerminalCycles();
      return { ok: true, action: 'clear', ...res };
    }
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) return { ok: false, error: `Cycle not found: ${cycleId}` };

    if (norm === 'pause') {
      this.pausedCycles.add(cycleId);
      if (!this.activeRuns.has(cycleId) && !['approved', 'stopped', 'failed'].includes(cycle.status)) {
        this.store.setCycleStatus(cycleId, 'paused');
      }
      appendToolkitActivity({
        action: 'loop_paused',
        status: 'warn',
        title: `Pausado · ${cycle.title}`,
        detail: this.activeRuns.has(cycleId) ? 'Pausará ao fim da rodada atual' : 'Aguardando retomada',
        meta: { cycleId },
      });
      return { ok: true, cycleId, action: 'pause', status: this.store.getCycle(cycleId).status };
    }

    if (norm === 'resume') {
      this.pausedCycles.delete(cycleId);
      const latest = cycle.rounds[cycle.rounds.length - 1];
      if (!this.activeRuns.has(cycleId) && cycle.status === 'paused') {
        if (latest?.review?.verdict === 'changes_requested') {
          if (cycle.iteration >= cycle.maxIterations) {
            return { ok: false, error: `Reached max_iterations (${cycle.maxIterations}); start a new cycle to continue.` };
          }
          this.store.setCycleStatus(cycleId, 'changes_requested');
          const launched = this.startFix(cycleId, latest.review);
          return { ok: true, cycleId, action: 'resume', resumedExecution: launched.started };
        }
        if (latest?.status === 'failed') {
          this.store.setCycleStatus(cycleId, 'failed');
        } else {
          this.store.setCycleStatus(cycleId, latest ? 'awaiting_review' : 'planned');
        }
      }
      appendToolkitActivity({
        action: 'loop_resumed',
        status: 'ok',
        title: `Retomado · ${cycle.title}`,
        detail: `Status: ${this.store.getCycle(cycleId).status}`,
        meta: { cycleId },
      });
      return { ok: true, cycleId, action: 'resume', status: this.store.getCycle(cycleId).status };
    }

    if (norm === 'stop') {
      this.pausedCycles.delete(cycleId);
      const run = this.activeRuns.get(cycleId);
      if (run) {
        run.stopped = true;
        killProcessTree(run.child);
      }
      this.store.setCycleStatus(cycleId, 'stopped');
      appendToolkitActivity({
        action: 'loop_stopped',
        status: 'warn',
        title: `Parado · ${cycle.title}`,
        detail: run ? 'Processo agy encerrado' : 'Ciclo encerrado',
        meta: { cycleId },
      });
      if (!run) {
        this.emit('round_finished', { cycleId, status: 'stopped' });
      }
      return { ok: true, cycleId, action: 'stop', status: 'stopped' };
    }

    return { ok: false, error: `Unknown control action: ${action}` };
  }

  async waitForCycle(cycleId, waitSeconds = 20) {
    const clamped = Math.max(0, Math.min(25, Number(waitSeconds) || 0));
    if (clamped === 0 || !this.activeRuns.has(cycleId)) {
      return this.store.getCycle(cycleId);
    }

    await new Promise((resolve) => {
      const onDone = (ev) => {
        if (ev.cycleId === cycleId) {
          clearTimeout(timer);
          this.off('round_finished', onDone);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        this.off('round_finished', onDone);
        resolve();
      }, clamped * 1000);
      timer.unref?.();
      this.on('round_finished', onDone);
    });

    return this.store.getCycle(cycleId);
  }

  shutdown() {
    this.stopControlWatcher();
    for (const [cycleId, run] of this.activeRuns.entries()) {
      run.stopped = true;
      killProcessTree(run.child);
      this.store.setCycleStatus(cycleId, 'stopped');
    }
    this.activeRuns.clear();
    this.repoLocks.clear();
  }
}
