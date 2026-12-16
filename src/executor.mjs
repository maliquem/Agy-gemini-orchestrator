import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveProjectIdForRepo } from './config.mjs';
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
    `You are executing an implementation plan authored by Carbon (architect/reviewer) in repository "${cycle.repoName}" (${cycle.repo}).\n` +
      `Task: ${cycle.title}\n\n` +
      `Plan:\n${cycle.plan}${criteria}\n\n` +
      `Instructions:\n` +
      `- Implement the plan cleanly in "${cycle.repo}".\n` +
      `- Run relevant build/tests to verify your changes.\n` +
      `- Do NOT push to remote.\n` +
      `- End with a concise summary of changed files, test results, and any remaining risk so Carbon can review your work.`,
  );
}

function buildFixPrompt(cycle, review, isResume) {
  const latestRound = cycle.rounds[cycle.rounds.length - 1];
  const prevDiffBlock = !isResume && latestRound?.diffStat ? `\n\nPrevious Round Diff Stat:\n${latestRound.diffStat}` : '';
  const header = isResume
    ? `Carbon reviewed your previous round (#${cycle.iteration}) and requested fixes.`
    : `You are continuing task "${cycle.title}" in repository "${cycle.repoName}" (${cycle.repo}). Carbon reviewed round #${cycle.iteration} and requested fixes.\n\nOriginal Plan:\n${cycle.plan}${prevDiffBlock}`;
  return clipPrompt(
    `${header}\n\n` +
      `Review Verdict: ${review.verdict}\n` +
      (review.summary ? `Review Summary:\n${review.summary}\n\n` : '') +
      (review.feedback ? `Required Fixes:\n${review.feedback}\n\n` : '') +
      `Instructions:\n` +
      `- Fix every confirmed issue above cleanly in "${cycle.repo}".\n` +
      `- Re-run relevant build/tests to verify.\n` +
      `- Do NOT push to remote.\n` +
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

export function readTranscriptProgress(brainDir, conversationId) {
  if (!brainDir || !conversationId) return { steps: [], finalResponse: '', usage: null, hasFinalPlanner: false };
  const filePath = path.join(brainDir, String(conversationId), '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(filePath)) return { steps: [], finalResponse: '', usage: null, hasFinalPlanner: false };
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
    const steps = [];
    let finalResponse = '';
    let lastText = '';
    let usage = null;
    let hasFinalPlanner = false;
    for (const line of lines) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type === 'PLANNER_RESPONSE') {
        const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
        if (hasTools) {
          for (const tc of obj.tool_calls) {
            const name = tc?.name || tc?.tool_name || 'tool';
            steps.push(`${name} (${obj.status || 'DONE'})`);
          }
        }
        if (typeof obj.content === 'string' && obj.content.trim()) {
          lastText = obj.content.trim();
          if (!hasTools) {
            finalResponse = lastText;
            hasFinalPlanner = true;
          }
        }
        if (obj.input_tokens != null || obj.output_tokens != null) {
          usage = {
            input_tokens: Number(obj.input_tokens) || 0,
            output_tokens: Number(obj.output_tokens) || 0,
            cache_read_tokens: Number(obj.cache_read_tokens) || 0,
          };
        }
      }
    }
    return { steps, finalResponse: finalResponse || lastText, usage, hasFinalPlanner };
  } catch {
    return { steps: [], finalResponse: '', usage: null, hasFinalPlanner: false };
  }
}

export class LoopExecutor extends EventEmitter {
  constructor({ store, config }) {
    super();
    this.store = store;
    this.config = config;
    this.activeRuns = new Map(); // cycleId -> { kind, child?, pollTimer?, repo, rKey, iteration, stopped, finalizing }
    this.repoLocks = new Map(); // normalized repo -> cycleId
    this.pausedCycles = new Set();
    this._controlTimer = null;
  }

  hasConversationService() {
    const mode = this.config.executionBackend || 'auto';
    if (mode === 'cli') return false;
    return Boolean(this.config.lsAddress && this.config.csrfToken);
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
    const useConversationApi = this.hasConversationService();
    const resume = !useConversationApi && Boolean(cycle.conversationId);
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

    if (this.hasConversationService()) {
      return this._launchViaConversationService(cycle, round, { kind, prompt, rKey, resume });
    }
    if (this.config.executionBackend === 'conversation') {
      this.store.finishRound(cycle.id, round.iteration, {
        status: 'failed',
        error: 'executionBackend="conversation" requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN.',
      });
      throw new Error('executionBackend="conversation" requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN.');
    }
    return this._launchViaCli(cycle, round, { prompt, resume, rKey });
  }

  async _callConversationApi(method, body) {
    const res = await fetch(`http://${this.config.lsAddress}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': this.config.csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`${method} HTTP ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return text ? JSON.parse(text) : {};
  }

  _launchViaConversationService(cycle, round, { kind, prompt, rKey, resume }) {
    this.repoLocks.set(rKey, cycle.id);

    const runState = {
      backend: 'conversation',
      repo: cycle.repo,
      rKey,
      iteration: round.iteration,
      stopped: false,
      finalizing: false,
      conversationId: null,
      sawRunning: false,
      sawCancelling: false,
      startedAtMs: Date.now(),
      pollStartedAtMs: 0,
      consecutivePollErrors: 0,
      lastStepCount: 0,
      pollTimer: null,
      inFlightPoll: false,
    };
    this.activeRuns.set(cycle.id, runState);

    const finalize = async ({ status, response = '', usage = null, error = null }) => {
      if (runState.finalizing) return;
      runState.finalizing = true;
      if (runState.pollTimer) {
        clearInterval(runState.pollTimer);
        runState.pollTimer = null;
      }
      let finalStatus = status;
      try {
        const git = await getGitSnapshot(cycle.repo).catch(() => ({
          status: '',
          diffStat: '',
          diff: '',
        }));
        this.store.finishRound(cycle.id, round.iteration, {
          status: finalStatus,
          response,
          diffStat: git.diffStat,
          diffPreview: git.diff,
          gitStatus: git.status,
          usage,
          error,
        });
        if (this.pausedCycles.has(cycle.id) && finalStatus === 'completed') {
          this.store.setCycleStatus(cycle.id, 'paused');
        }
      } catch {
        finalStatus = 'failed';
        try {
          this.store.setCycleStatus(cycle.id, 'failed');
        } catch {
          // non-fatal
        }
      } finally {
        this.activeRuns.delete(cycle.id);
        if (this.repoLocks.get(rKey) === cycle.id) this.repoLocks.delete(rKey);
        this.emit('round_finished', { cycleId: cycle.id, iteration: round.iteration, status: finalStatus });
      }
    };

    runState.stopNow = () => {
      void finalize({
        status: 'stopped',
        error: 'Stopped in Carbon Loop (if the Antigravity tab is still executing, click Stop inside it).',
      });
    };

    const projectId = resolveProjectIdForRepo(cycle.repo, this.config.projectMap);
    const titlePrefix = kind === 'fix' ? `[Carbon Fix #${round.iteration}]` : `[Carbon #${round.iteration}]`;
    const body = {
      title: `${titlePrefix} ${cycle.title}`.slice(0, 140),
      model: round.model,
      tags: ['carbon-loop', cycle.id],
      prompt: [{ text: prompt }],
      ...(projectId ? { projectId } : {}),
    };

    void (async () => {
      try {
        const created = await this._callConversationApi('CreateConversation', body);
        const convId = created?.conversation?.id;
        if (!convId) {
          throw new Error('CreateConversation returned no conversation.id');
        }
        if (runState.stopped || runState.finalizing) return;

        runState.conversationId = convId;
        runState.pollStartedAtMs = Date.now();
        if (created?.conversation?.state?.runState === 'RUN_STATE_RUNNING') {
          runState.sawRunning = true;
        }
        this.store.setConversationId(cycle.id, convId);
        this.store.pushLiveStep(
          cycle.id,
          round.iteration,
          `Antigravity session opened (${convId.slice(0, 8)})`,
          { forceFlush: true },
        );

        const timeoutMs = (this.config.printTimeoutSec || 600) * 1000;
        const pollOnce = async () => {
          if (runState.finalizing || runState.stopped || runState.inFlightPoll) return;
          runState.inFlightPoll = true;
          try {
            if (Date.now() - runState.pollStartedAtMs > timeoutMs) {
              await finalize({ status: 'failed', error: `Timed out after ${this.config.printTimeoutSec || 600}s.` });
              return;
            }
            const conv = await this._callConversationApi('GetConversation', { conversationId: convId });
            runState.consecutivePollErrors = 0;
            const st = conv?.state || conv?.conversation?.state || {};
            const rs = String(st.runState || '');
            const progress = readTranscriptProgress(this.config.brainDir, convId);

            if (progress.steps.length > runState.lastStepCount) {
              for (const s of progress.steps.slice(runState.lastStepCount)) {
                this.store.pushLiveStep(cycle.id, round.iteration, s);
              }
              runState.lastStepCount = progress.steps.length;
            }

            if (rs === 'RUN_STATE_RUNNING') {
              runState.sawRunning = true;
              return;
            }
            if (rs === 'RUN_STATE_CANCELLING') {
              runState.sawRunning = true;
              runState.sawCancelling = true;
              return;
            }

            const elapsed = Date.now() - runState.pollStartedAtMs;
            const settledIdle =
              rs === 'RUN_STATE_IDLE' &&
              (runState.sawRunning || progress.hasFinalPlanner || elapsed >= Math.max(6000, (this.config.pollIntervalMs || 2000) * 3));

            if (settledIdle) {
              if (runState.sawCancelling && !progress.hasFinalPlanner) {
                this.store.pushLiveStep(cycle.id, round.iteration, 'Antigravity session cancelled', { forceFlush: true });
                await finalize({
                  status: 'stopped',
                  response: progress.finalResponse,
                  usage: progress.usage,
                  error: 'Cancelled inside Antigravity session.',
                });
                return;
              }
              const summary = progress.finalResponse || String(st.summary || '').trim() || 'Antigravity session completed.';
              this.store.pushLiveStep(cycle.id, round.iteration, 'Antigravity session finished', { forceFlush: true });
              await finalize({ status: 'completed', response: summary, usage: progress.usage });
            }
          } catch (err) {
            runState.consecutivePollErrors += 1;
            const httpStatus = Number(err?.status) || 0;
            const fatalHttp = [400, 401, 403, 404].includes(httpStatus);
            if (fatalHttp || runState.consecutivePollErrors >= 5 || Date.now() - runState.pollStartedAtMs > timeoutMs) {
              await finalize({ status: 'failed', error: err?.message || String(err) });
            }
          } finally {
            runState.inFlightPoll = false;
          }
        };

        runState.pollTimer = setInterval(() => {
          void pollOnce();
        }, this.config.pollIntervalMs || 2000);
        runState.pollTimer.unref?.();
        void pollOnce();
      } catch (err) {
        if (runState.stopped || runState.finalizing) return;
        // Auto-fallback to agy CLI if Antigravity LS is unreachable in auto mode
        if ((this.config.executionBackend || 'auto') === 'auto') {
          this.activeRuns.delete(cycle.id);
          if (this.repoLocks.get(rKey) === cycle.id) this.repoLocks.delete(rKey);
          this.store.pushLiveStep(
            cycle.id,
            round.iteration,
            `ConversationService unavailable (${err?.message || err}); falling back to agy CLI`,
            { forceFlush: true },
          );
          try {
            this._launchViaCli(cycle, round, { prompt, resume, rKey });
          } catch {
            // _launchViaCli already marked failed and emitted round_finished
          }
          return;
        }
        await finalize({ status: 'failed', error: err?.message || String(err) });
      }
    })();

    return {
      started: true,
      backend: 'conversation',
      cycleId: cycle.id,
      iteration: round.iteration,
      model: round.model,
    };
  }

  _launchViaCli(cycle, round, { prompt, resume, rKey }) {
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
      backend: 'cli',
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
      } catch {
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

    return {
      started: true,
      backend: 'cli',
      cycleId: cycle.id,
      iteration: round.iteration,
      model: round.model,
    };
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
        if (run.backend === 'conversation' && typeof run.stopNow === 'function') {
          run.stopNow();
        } else if (run.child) {
          killProcessTree(run.child);
        }
      }
      this.store.setCycleStatus(cycleId, 'stopped');
      appendToolkitActivity({
        action: 'loop_stopped',
        status: 'warn',
        title: `Parado · ${cycle.title}`,
        detail: run ? 'Execução encerrada' : 'Ciclo encerrado',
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
      if (run.pollTimer) clearInterval(run.pollTimer);
      if (run.child) killProcessTree(run.child);
      this.store.setCycleStatus(cycleId, 'stopped');
    }
    this.activeRuns.clear();
    this.repoLocks.clear();
  }
}
