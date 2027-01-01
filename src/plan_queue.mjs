import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyCycleWithModelRouter,
  getOrchestratorDataDir,
  resolveCycleExecutorModel,
  resolveLiveAllowedRepos,
  resolveLiveCycleDefaults,
  resolvePromptProfile,
  resolveVerificationProfile,
} from './config.mjs';
import { readJsonSafe, TERMINAL_STATUSES, writeJsonAtomic } from './store.mjs';
import {
  createManagedWorktree,
  removeManagedWorktree,
  resolveAllowedRepo,
  validateGitRefName,
} from './workspace.mjs';

export const PLAN_QUEUES_FILENAME = 'plan-queues.json';
const MAX_PLAN_QUEUES = 25;
const MAX_PHASES_PER_QUEUE = 12;
const TERMINAL_QUEUE_STATUSES = new Set(['completed', 'cancelled', 'stopped']);

function readFileStatKey(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return null;
  }
}

export function evaluatePhaseQualityGate(cycle, latestRound) {
  const verificationOk = !cycle.enforceEvidenceGate || latestRound?.verification?.passed === true;
  const analise = latestRound?.analise;
  const analiseOk =
    !cycle.autoAnalise ||
    analise?.skippedReason === 'empty_diff' ||
    (analise?.ran === true && (analise.verdict === 'approved' || analise.verdict === 'fixed'));
  return { verificationOk, analiseOk, passed: verificationOk && analiseOk };
}

export class PlanQueueService {
  constructor({ dataDir = getOrchestratorDataDir(), config = {}, store, executor, onEvent = null } = {}) {
    this.dataDir = path.resolve(dataDir || getOrchestratorDataDir());
    this.queuesPath = path.join(this.dataDir, PLAN_QUEUES_FILENAME);
    this.config = config;
    this.store = store;
    this.executor = executor;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this._queues = [];
    this._statKey = null;
    this._started = false;
    this._onRoundFinished = (payload) => {
      try {
        this._handleRoundFinished(payload);
      } catch (err) {
        if (!process.env.NODE_TEST_CONTEXT) {
          console.error('[plan_queue] round_finished handler error:', err?.message || err);
        }
      }
    };
    this._load();
  }

  _load() {
    this._statKey = readFileStatKey(this.queuesPath);
    const saved = readJsonSafe(this.queuesPath, null);
    if (saved && Array.isArray(saved.queues)) {
      this._queues = saved.queues.filter((q) => q && typeof q === 'object' && q.id).slice(0, MAX_PLAN_QUEUES);
    } else {
      this._queues = [];
    }
  }

  _reloadIfChanged() {
    const curKey = readFileStatKey(this.queuesPath);
    if (curKey === this._statKey) return false;
    this._load();
    return true;
  }

  _persist() {
    if (this._queues.length > MAX_PLAN_QUEUES) {
      this._queues = this._queues.slice(0, MAX_PLAN_QUEUES);
    }
    writeJsonAtomic(this.queuesPath, { version: 1, queues: this._queues });
    this._statKey = readFileStatKey(this.queuesPath);
  }

  _emit(queue, action = 'updated') {
    if (!this.onEvent || !queue) return;
    try {
      this.onEvent('plan_queue_updated', {
        action,
        queueId: queue.id,
        status: queue.status,
        currentIndex: queue.currentIndex,
        totalPhases: Array.isArray(queue.phases) ? queue.phases.length : 0,
        awaitingCycleId: queue.awaitingCycleId || null,
        blockerCycleId: queue.blockerCycleId || null,
        blockerReason: queue.blockerReason || null,
        queue: this._serializeQueue(queue),
        updatedAt: queue.updatedAt,
      });
    } catch {
      // non-fatal listener error
    }
  }

  start() {
    if (this._started) return;
    this._started = true;
    this.reconcileQueues();
    if (this.executor && typeof this.executor.on === 'function') {
      this.executor.on('round_finished', this._onRoundFinished);
    }
  }

  reconcileQueues() {
    this._reloadIfChanged();
    this.store?.reloadIfChanged?.();
    let changed = false;
    const nowIso = new Date().toISOString();

    for (const queue of this._queues) {
      if (!queue || TERMINAL_QUEUE_STATUSES.has(queue.status)) continue;
      const curPhase = Array.isArray(queue.phases) ? queue.phases[queue.currentIndex] : null;
      if (!curPhase) continue;
      const curCycle = this.store?.getCycle?.(curPhase.cycleId, { fresh: false }) || null;
      if (!curCycle) continue;

      curPhase.lastKnownStatus = curCycle.status;
      if (curCycle.status === 'failed' && queue.status !== 'blocked') {
        queue.status = 'blocked';
        queue.blockerCycleId = curCycle.id;
        queue.blockerReason = 'cycle_failed';
        queue.awaitingCycleId = null;
        queue.updatedAt = nowIso;
        changed = true;
      } else if (curCycle.status === 'stopped' || curCycle.status === 'superseded') {
        queue.status = 'stopped';
        queue.awaitingCycleId = null;
        queue.updatedAt = nowIso;
        this._stopRemainingPhases(queue, queue.currentIndex + 1);
        changed = true;
      } else if (curCycle.status === 'paused' && queue.status === 'running') {
        queue.status = 'paused';
        queue.pausedAtPhase = queue.currentIndex;
        queue.awaitingCycleId = null;
        queue.updatedAt = nowIso;
        changed = true;
      } else if (curCycle.status === 'awaiting_review' && queue.status === 'running') {
        const isFinalPhase = queue.currentIndex >= queue.phases.length - 1;
        const latestRound =
          Array.isArray(curCycle.rounds) && curCycle.rounds.length > 0
            ? curCycle.rounds[curCycle.rounds.length - 1]
            : null;
        const gate = evaluatePhaseQualityGate(curCycle, latestRound);
        if (isFinalPhase) {
          queue.status = 'awaiting_review';
          queue.awaitingCycleId = curCycle.id;
        } else if (!gate.passed) {
          queue.status = 'blocked';
          queue.blockerCycleId = curCycle.id;
          queue.blockerReason = !gate.verificationOk ? 'evidence_gate_failed' : 'analise_findings_remaining';
          queue.awaitingCycleId = curCycle.id;
        } else {
          queue.status = 'paused_for_review';
          queue.awaitingCycleId = curCycle.id;
          queue.pausedAtPhase = queue.currentIndex;
        }
        queue.updatedAt = nowIso;
        changed = true;
      }
    }

    if (changed) {
      this._persist();
    }
    return changed;
  }

  _stopRemainingPhases(queue, startIndex) {
    if (!queue || !Array.isArray(queue.phases)) return;
    for (const p of queue.phases.slice(startIndex)) {
      const c = this.store?.getCycle?.(p.cycleId, { fresh: false });
      if (c && !TERMINAL_STATUSES.has(c.status)) {
        try {
          this.store.setCycleStatus(p.cycleId, 'stopped');
        } catch {
          // best-effort stop
        }
        p.lastKnownStatus = 'stopped';
      }
    }
  }

  stop() {
    if (!this._started) return;
    this._started = false;
    if (this.executor && typeof this.executor.off === 'function') {
      this.executor.off('round_finished', this._onRoundFinished);
    } else if (this.executor && typeof this.executor.removeListener === 'function') {
      this.executor.removeListener('round_finished', this._onRoundFinished);
    }
  }

  _serializeQueue(queue) {
    if (!queue) return null;
    const phases = Array.isArray(queue.phases)
      ? queue.phases.map((p) => {
          const cycle = this.store?.getCycle?.(p.cycleId, { fresh: false }) || null;
          const latestRound =
            cycle && Array.isArray(cycle.rounds) && cycle.rounds.length > 0
              ? cycle.rounds[cycle.rounds.length - 1]
              : null;
          return {
            index: p.index,
            cycle_id: p.cycleId,
            cycleId: p.cycleId,
            title: p.title,
            executorModel: cycle?.executorModel || p.executorModel,
            verificationProfile: cycle?.verificationProfile || p.verificationProfile || null,
            promptProfile: cycle?.promptProfile || p.promptProfile || null,
            stopForReview: Boolean(p.stopForReview),
            status: cycle?.status || p.lastKnownStatus || 'unknown',
            iteration: cycle?.iteration ?? 0,
            maxIterations: cycle?.maxIterations ?? 3,
            verificationPassed: latestRound?.verification?.passed ?? null,
            analiseVerdict: latestRound?.analise?.verdict || null,
          };
        })
      : [];
    const activePhase = phases[queue.currentIndex] || null;
    const completedCount = phases.filter((p) => p.status === 'approved').length;
    return {
      id: queue.id,
      queue_id: queue.id,
      title: queue.title,
      repo: queue.repo,
      baseRepo: queue.baseRepo,
      repoName: queue.repoName,
      ...(queue.worktreePath
        ? {
            worktreePath: queue.worktreePath,
            worktreeBranch: queue.worktreeBranch || null,
            worktreeGroup: queue.worktreeGroup || null,
          }
        : {}),
      status: queue.status,
      autoAdvance: Boolean(queue.autoAdvance),
      currentIndex: queue.currentIndex,
      totalPhases: phases.length,
      completedPhases: completedCount,
      activeCycleId: activePhase?.cycleId || null,
      awaitingCycleId: queue.awaitingCycleId || null,
      blockerCycleId: queue.blockerCycleId || null,
      blockerReason: queue.blockerReason || null,
      pausedAtPhase: queue.pausedAtPhase ?? null,
      cycleIds: phases.map((p) => p.cycleId),
      phases,
      createdAt: queue.createdAt,
      updatedAt: queue.updatedAt,
      completedAt: queue.completedAt || null,
    };
  }

  listQueues({ limit = MAX_PLAN_QUEUES, repo = '', status = '' } = {}) {
    this._reloadIfChanged();
    this.store?.reloadIfChanged?.();
    const repoFilter = String(repo || '').trim().toLowerCase();
    const statusFilter = String(status || '').trim().toLowerCase();
    const cap = Math.max(1, Math.min(MAX_PLAN_QUEUES, Number(limit) || MAX_PLAN_QUEUES));
    const out = [];
    for (const q of this._queues) {
      if (repoFilter) {
        const qName = String(q.repoName || '').toLowerCase();
        const qPath = String(q.repo || '').toLowerCase();
        if (qName !== repoFilter && qPath !== repoFilter && !qPath.endsWith(`\\${repoFilter}`) && !qPath.endsWith(`/${repoFilter}`)) {
          continue;
        }
      }
      if (statusFilter && String(q.status || '').toLowerCase() !== statusFilter) {
        continue;
      }
      out.push(this._serializeQueue(q));
      if (out.length >= cap) break;
    }
    return out;
  }

  getQueue(queueId) {
    this._reloadIfChanged();
    this.store?.reloadIfChanged?.();
    const id = String(queueId || '').trim();
    if (!id) return null;
    const found = this._queues.find((q) => q.id === id);
    return found ? this._serializeQueue(found) : null;
  }

  async enqueue({
    repo,
    title = '',
    phases,
    autoAdvance = true,
    useWorktree = false,
    worktreeGroup = '',
    worktreeBranch = '',
  } = {}) {
    this._reloadIfChanged();
    if (!this.store || !this.executor) {
      throw new Error('PlanQueueService requires store and executor.');
    }
    const phaseList = Array.isArray(phases) ? phases : [];
    if (phaseList.length === 0) {
      throw new Error('phases must be a non-empty array of 1..12 items.');
    }
    if (phaseList.length > MAX_PHASES_PER_QUEUE) {
      throw new Error(`Too many phases (${phaseList.length}); maximum is ${MAX_PHASES_PER_QUEUE}.`);
    }

    const liveDefaults = resolveLiveCycleDefaults(this.config);
    const baseRepo = resolveAllowedRepo(repo, resolveLiveAllowedRepos(this.config));
    const repoName = path.basename(baseRepo);
    const requestedWtGroup = String(worktreeGroup || '').trim();
    const explicitBranch = String(worktreeBranch || '').trim();
    if (explicitBranch) {
      validateGitRefName(explicitBranch, 'worktreeBranch');
    }
    const wantWorktree = Boolean(useWorktree) || Boolean(requestedWtGroup) || Boolean(explicitBranch);

    // Pre-validate all phases before mutating git or store
    const preparedSpecs = [];
    for (let i = 0; i < phaseList.length; i++) {
      const raw = phaseList[i];
      if (!raw || typeof raw !== 'object') {
        throw new Error(`phases[${i}] must be an object.`);
      }
      const pTitle = String(raw.title || '').trim();
      if (!pTitle) throw new Error(`phases[${i}].title is required.`);
      const pPlan = String(raw.plan || '').trim();
      if (!pPlan) throw new Error(`phases[${i}].plan is required.`);

      const effectiveExecArg = raw.executor || liveDefaults.defaultExecutor || 'auto';
      const autoRouted =
        !raw.effort && ['auto', 'model-router', 'router'].includes(String(effectiveExecArg).trim().toLowerCase())
          ? classifyCycleWithModelRouter({ title: pTitle, plan: pPlan })
          : null;
      const executorModel = autoRouted
        ? autoRouted.modelId
        : resolveCycleExecutorModel({
            executor: raw.executor,
            effort: raw.effort || '',
            defaultExecutor: liveDefaults.defaultExecutor,
            title: pTitle,
            plan: pPlan,
          });
      const maxIterations = Math.max(
        1,
        Math.min(5, Number(raw.max_iterations ?? raw.maxIterations ?? liveDefaults.maxIterations) || liveDefaults.maxIterations),
      );
      const modelReason =
        String(raw.model_reason ?? raw.modelReason ?? '').trim() ||
        (autoRouted?.reasons?.length ? `model-router: ${autoRouted.reasons.join('; ')}` : '');
      const combinedNotes = [
        modelReason ? `Model choice (${executorModel}): ${modelReason}` : '',
        String(raw.carbon_notes ?? raw.carbonNotes ?? '').trim(),
      ]
        .filter(Boolean)
        .join('\n');
      const runAnaliseRaw = raw.run_analise !== undefined ? raw.run_analise : raw.autoAnalise;
      const autoAnalise = runAnaliseRaw === undefined ? liveDefaults.autoAnalise : Boolean(runAnaliseRaw);
      const requestedVerificationProfile = raw.verification_profile ?? raw.verificationProfile ?? 'auto';
      const enforceGateRaw =
        raw.enforce_evidence_gate !== undefined ? raw.enforce_evidence_gate : raw.enforceEvidenceGate;
      const enforceEvidenceGate =
        enforceGateRaw === undefined ? liveDefaults.autoEvidenceGate : Boolean(enforceGateRaw);
      const stopForReview = Boolean(raw.stop_for_review ?? raw.stopForReview);

      preparedSpecs.push({
        index: i,
        title: pTitle,
        plan: pPlan,
        acceptanceCriteria: raw.acceptance_criteria ?? raw.acceptanceCriteria ?? [],
        executorModel,
        maxIterations,
        carbonNotes: combinedNotes,
        autoAnalise,
        requestedVerificationProfile,
        visualTargets: raw.visual_targets ?? raw.visualTargets ?? [],
        immutableFiles: raw.immutable_files ?? raw.immutableFiles ?? [],
        contextFiles: raw.context_files ?? raw.contextFiles ?? [],
        enforceEvidenceGate,
        stopForReview,
      });
    }

    // Check repo lock before creating worktree/cycles when targeting baseRepo directly
    if (!wantWorktree) {
      const busyOwner = this.executor.getRepoLockOwner(baseRepo, '');
      if (busyOwner) {
        throw new Error(`Repository "${repoName}" is busy with active cycle ${busyOwner}.`);
      }
    }

    const queueId = `pq_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    let wtInfo = null;
    const createdCycles = [];
    let insertedQueue = null;
    let phase0StartedId = null;

    try {
      if (wantWorktree) {
        wtInfo = await createManagedWorktree(baseRepo, {
          dataDir: this.store?.dataDir || this.dataDir,
          worktreeGroup: requestedWtGroup || queueId,
          branchName: explicitBranch,
        });
        const busyWtOwner = this.executor.getRepoLockOwner(baseRepo, wtInfo.worktreePath);
        if (busyWtOwner) {
          throw new Error(`Worktree is busy with active cycle ${busyWtOwner}.`);
        }
      }

      const targetRepo = wtInfo ? wtInfo.worktreePath : baseRepo;

      // Create cycles from last phase down to Phase 0 so store.state.cycles has Phase 0 at the top
      const cyclesByIndex = new Array(preparedSpecs.length);
      for (let i = preparedSpecs.length - 1; i >= 0; i--) {
        const spec = preparedSpecs[i];
        let verificationProfile = resolveVerificationProfile({
          verificationProfile: spec.requestedVerificationProfile,
          repo: targetRepo,
          repoName,
          title: spec.title,
          plan: spec.plan,
          acceptanceCriteria: spec.acceptanceCriteria,
        });
        if (
          !liveDefaults.enableVisualQaLoop &&
          String(spec.requestedVerificationProfile).trim().toLowerCase() === 'auto' &&
          verificationProfile !== 'headless_core'
        ) {
          verificationProfile = 'headless_core';
        }
        const promptProfile = resolvePromptProfile(spec.executorModel, {
          title: spec.title,
          plan: spec.plan,
          verificationProfile,
        }).mode;
        const cycle = this.store.createCycle({
          title: spec.title,
          repo: targetRepo,
          baseRepo,
          worktreePath: wtInfo?.worktreePath || '',
          worktreeBranch: wtInfo?.branchName || '',
          worktreeGroup: wtInfo?.worktreeGroup || '',
          plan: spec.plan,
          acceptanceCriteria: spec.acceptanceCriteria,
          executorModel: spec.executorModel,
          maxIterations: spec.maxIterations,
          carbonNotes: spec.carbonNotes,
          autoAnalise: spec.autoAnalise,
          verificationProfile,
          requestedVerificationProfile: spec.requestedVerificationProfile,
          promptProfile,
          visualTargets: spec.visualTargets,
          immutableFiles: spec.immutableFiles,
          contextFiles: spec.contextFiles,
          enforceEvidenceGate: spec.enforceEvidenceGate,
          initialStatus: i === 0 ? 'planned' : 'queued',
          planQueueId: queueId,
          planQueueIndex: i,
          planQueueTotal: preparedSpecs.length,
        });
        createdCycles.push(cycle);
        cyclesByIndex[i] = { cycle, spec, verificationProfile, promptProfile };
      }

      const nowIso = new Date().toISOString();
      const queue = {
        id: queueId,
        title: String(title || preparedSpecs[0].title || 'Multi-Phase Plan').trim().slice(0, 140),
        repo: targetRepo,
        baseRepo,
        repoName,
        ...(wtInfo
          ? {
              worktreePath: wtInfo.worktreePath,
              worktreeBranch: wtInfo.branchName,
              worktreeGroup: wtInfo.worktreeGroup,
            }
          : {}),
        status: 'running',
        autoAdvance: Boolean(autoAdvance),
        currentIndex: 0,
        awaitingCycleId: null,
        blockerCycleId: null,
        blockerReason: null,
        pausedAtPhase: null,
        phases: cyclesByIndex.map(({ cycle, spec, verificationProfile, promptProfile }) => ({
          index: spec.index,
          cycleId: cycle.id,
          title: cycle.title,
          executorModel: cycle.executorModel,
          verificationProfile,
          promptProfile,
          stopForReview: spec.stopForReview,
          lastKnownStatus: cycle.status,
        })),
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };

      // Persist queue BEFORE launching Phase 1 so synchronous round_finished sees it and disk errors never leak an active run
      const phase0Cycle = cyclesByIndex[0].cycle;
      this._queues.unshift(queue);
      insertedQueue = queue;
      this._persist();

      this.executor.startImplementation(phase0Cycle.id);
      phase0StartedId = phase0Cycle.id;
      this._emit(queue, 'enqueued');

      const cycleIds = queue.phases.map((p) => p.cycleId);
      return {
        ok: true,
        queue_id: queue.id,
        title: queue.title,
        repo: repoName,
        ...(wtInfo
          ? {
              worktree_path: wtInfo.worktreePath,
              worktree_branch: wtInfo.branchName,
              worktree_group: wtInfo.worktreeGroup,
            }
          : {}),
        status: queue.status,
        auto_advance: queue.autoAdvance,
        cycle_ids: cycleIds,
        active_cycle_id: phase0Cycle.id,
        phases: queue.phases.map((p) => ({
          index: p.index,
          cycle_id: p.cycleId,
          title: p.title,
          status: this.store.getCycle(p.cycleId)?.status || (p.index === 0 ? 'executing' : 'queued'),
          executor_model: p.executorModel,
          verification_profile: p.verificationProfile,
          stop_for_review: p.stopForReview,
        })),
      };
    } catch (err) {
      if (phase0StartedId) {
        try {
          this.executor.applyControl(phase0StartedId, 'stop');
        } catch {
          // best-effort stop
        }
      }
      if (insertedQueue) {
        this._queues = this._queues.filter((q) => q && q.id !== insertedQueue.id);
        try {
          this._persist();
        } catch {
          // best-effort rollback persist
        }
      }
      for (const c of createdCycles) {
        try {
          this.store.deleteCycleById?.(c.id);
        } catch {
          // best-effort rollback
        }
      }
      if (wtInfo) {
        await removeManagedWorktree(baseRepo, wtInfo.worktreePath, wtInfo.branchName, {
          dataDir: this.store?.dataDir || this.dataDir,
        }).catch(() => {});
      }
      throw err;
    }
  }

  _findQueueForCycle(cycleId, { includeTerminal = false } = {}) {
    const id = String(cycleId || '').trim();
    if (!id) return null;
    for (const q of this._queues) {
      if (!q || !Array.isArray(q.phases)) continue;
      if (!includeTerminal && TERMINAL_QUEUE_STATUSES.has(q.status)) continue;
      const phaseIdx = q.phases.findIndex((p) => p.cycleId === id);
      if (phaseIdx !== -1) {
        return { queue: q, phaseIdx, phaseEntry: q.phases[phaseIdx] };
      }
    }
    return null;
  }

  _launchPhase(queue, nextIdx) {
    const nextPhase = queue.phases[nextIdx];
    if (!nextPhase) return { started: false, error: 'No next phase found.' };
    const nextCycle = this.store?.getCycle?.(nextPhase.cycleId, { fresh: true });
    if (!nextCycle || !['queued', 'planned'].includes(nextCycle.status)) {
      const reason = !nextCycle
        ? `Next phase cycle not found: ${nextPhase.cycleId}`
        : `Next phase cycle ${nextPhase.cycleId} is "${nextCycle.status}" (expected queued or planned).`;
      queue.status = 'blocked';
      queue.blockerCycleId = nextPhase.cycleId;
      queue.blockerReason = reason;
      queue.updatedAt = new Date().toISOString();
      return { started: false, error: reason };
    }
    queue.currentIndex = nextIdx;
    queue.awaitingCycleId = null;
    queue.blockerCycleId = null;
    queue.blockerReason = null;
    queue.pausedAtPhase = null;
    queue.updatedAt = new Date().toISOString();
    try {
      this.store.setQueuedCycleReady?.(nextPhase.cycleId);
      this.executor.startImplementation(nextPhase.cycleId);
      queue.status = 'running';
      nextPhase.lastKnownStatus = 'executing';
      return { started: true, nextCycleId: nextPhase.cycleId, nextPhaseIndex: nextIdx };
    } catch (launchErr) {
      const msg = launchErr?.message || String(launchErr);
      queue.status = 'blocked';
      queue.blockerCycleId = nextPhase.cycleId;
      queue.blockerReason = `launch_failed: ${msg}`;
      return { started: false, error: msg };
    }
  }

  _handleRoundFinished({ cycleId } = {}) {
    this._reloadIfChanged();
    const match = this._findQueueForCycle(cycleId, { includeTerminal: false });
    if (!match) return;
    const { queue, phaseIdx, phaseEntry } = match;
    const cycle = this.store?.getCycle?.(cycleId, { fresh: true });
    if (!cycle) return;

    // Executor already auto-dispatched an internal retry (e.g. Evidence Gate auto-fix)
    if (cycle.status === 'executing') return;

    phaseEntry.lastKnownStatus = cycle.status;
    const nowIso = new Date().toISOString();

    if (cycle.status === 'stopped') {
      if (queue.status !== 'cancelled') {
        queue.status = 'stopped';
        queue.awaitingCycleId = null;
        queue.updatedAt = nowIso;
        this._stopRemainingPhases(queue, phaseIdx + 1);
        this._persist();
        this._emit(queue, 'stopped');
      }
      return;
    }

    if (cycle.status === 'paused') {
      queue.status = 'paused';
      queue.pausedAtPhase = phaseIdx;
      queue.awaitingCycleId = null;
      queue.updatedAt = nowIso;
      this._persist();
      this._emit(queue, 'paused');
      return;
    }

    if (cycle.status === 'failed') {
      queue.status = 'blocked';
      queue.blockerCycleId = cycleId;
      queue.blockerReason = 'cycle_failed';
      queue.awaitingCycleId = null;
      queue.updatedAt = nowIso;
      this._persist();
      this._emit(queue, 'blocked');
      return;
    }

    if (cycle.status !== 'awaiting_review') return;

    const latestRound =
      Array.isArray(cycle.rounds) && cycle.rounds.length > 0 ? cycle.rounds[cycle.rounds.length - 1] : null;
    const gate = evaluatePhaseQualityGate(cycle, latestRound);
    const isFinalPhase = phaseIdx >= queue.phases.length - 1;

    if (isFinalPhase) {
      queue.status = 'awaiting_review';
      queue.awaitingCycleId = cycleId;
      queue.blockerCycleId = null;
      queue.blockerReason = null;
      queue.updatedAt = nowIso;
      this._persist();
      this._emit(queue, 'awaiting_final_review');
      return;
    }

    if (queue.status === 'paused' || !queue.autoAdvance || phaseEntry.stopForReview) {
      queue.status = queue.status === 'paused' ? 'paused' : 'paused_for_review';
      queue.awaitingCycleId = cycleId;
      queue.pausedAtPhase = phaseIdx;
      queue.updatedAt = nowIso;
      this._persist();
      this._emit(queue, queue.status);
      return;
    }

    if (!gate.passed) {
      queue.status = 'blocked';
      queue.blockerCycleId = cycleId;
      queue.blockerReason = !gate.verificationOk ? 'evidence_gate_failed' : 'analise_findings_remaining';
      queue.awaitingCycleId = cycleId;
      queue.updatedAt = nowIso;
      this._persist();
      this._emit(queue, 'blocked');
      return;
    }

    // Intermediate phase passed deterministically: auto-approve and advance to next phase
    this.store.recordReview(cycleId, {
      verdict: 'approved',
      summary: `[Plan Queue ${phaseIdx + 1}/${queue.phases.length}] Auto-approved (Evidence Gate + /analise passed); advancing to Phase ${phaseIdx + 2}.`,
    });
    phaseEntry.lastKnownStatus = 'approved';

    const launch = this._launchPhase(queue, phaseIdx + 1);
    this._persist();
    this._emit(queue, launch.started ? 'phase_advanced' : 'blocked');
  }

  onCycleReviewed(cycleId, verdict, { fixStarted = false } = {}) {
    this._reloadIfChanged();
    const match = this._findQueueForCycle(cycleId, { includeTerminal: false });
    if (!match) return null;
    const { queue, phaseIdx, phaseEntry } = match;
    const nowIso = new Date().toISOString();

    if (verdict === 'approved') {
      phaseEntry.lastKnownStatus = 'approved';
      const hasRemainingQueued = queue.phases.slice(phaseIdx + 1).some((p) => {
        const c = this.store?.getCycle?.(p.cycleId, { fresh: false });
        return c && (c.status === 'queued' || c.status === 'planned');
      });

      if (phaseIdx >= queue.phases.length - 1 || !hasRemainingQueued) {
        queue.status = 'completed';
        queue.completedAt = nowIso;
        queue.awaitingCycleId = null;
        queue.blockerCycleId = null;
        queue.blockerReason = null;
        queue.pausedAtPhase = null;
        queue.updatedAt = nowIso;
        this._persist();
        this._emit(queue, 'completed');
        return { completed: true, advanced: false, queueId: queue.id };
      }

      if (queue.status !== 'cancelled' && queue.status !== 'stopped') {
        const nextPhase = queue.phases[phaseIdx + 1];
        const nextCycle = nextPhase ? this.store?.getCycle?.(nextPhase.cycleId, { fresh: true }) : null;
        if (nextCycle && (nextCycle.status === 'queued' || nextCycle.status === 'planned')) {
          const launch = this._launchPhase(queue, phaseIdx + 1);
          this._persist();
          this._emit(queue, launch.started ? 'phase_advanced' : 'blocked');
          if (launch.started) {
            return {
              advanced: true,
              completed: false,
              queueId: queue.id,
              nextCycleId: launch.nextCycleId,
              nextPhaseIndex: launch.nextPhaseIndex,
              totalPhases: queue.phases.length,
            };
          }
          return {
            advanced: false,
            completed: false,
            queueId: queue.id,
            error: launch.error,
          };
        }
      }
      return { completed: false, advanced: false, queueId: queue.id };
    }

    if (verdict === 'changes_requested') {
      if (fixStarted) {
        queue.status = 'running';
        queue.awaitingCycleId = null;
        queue.blockerCycleId = null;
        queue.blockerReason = null;
        queue.pausedAtPhase = null;
        queue.updatedAt = nowIso;
        this._persist();
        this._emit(queue, 'fix_started');
        return { advanced: false, running: true, queueId: queue.id };
      }
      return { advanced: false, running: false, queueId: queue.id };
    }

    if (verdict === 'rejected') {
      phaseEntry.lastKnownStatus = 'stopped';
      for (const p of queue.phases.slice(phaseIdx + 1)) {
        const c = this.store?.getCycle?.(p.cycleId, { fresh: false });
        if (c && !TERMINAL_STATUSES.has(c.status)) {
          this.store.setCycleStatus(p.cycleId, 'stopped');
          p.lastKnownStatus = 'stopped';
        }
      }
      queue.status = 'cancelled';
      queue.awaitingCycleId = null;
      queue.blockerCycleId = null;
      queue.blockerReason = 'rejected_by_review';
      queue.updatedAt = nowIso;
      this._persist();
      this._emit(queue, 'cancelled');
      return { cancelled: true, queueId: queue.id };
    }

    return null;
  }

  pauseQueue(queueId) {
    this._reloadIfChanged();
    const id = String(queueId || '').trim();
    const queue = this._queues.find((q) => q.id === id);
    if (!queue) return { ok: false, error: `Plan queue not found: ${id}` };
    if (TERMINAL_QUEUE_STATUSES.has(queue.status)) {
      return { ok: false, error: `Plan queue ${id} is already "${queue.status}".` };
    }
    queue.status = 'paused';
    queue.pausedAtPhase = queue.currentIndex;
    queue.updatedAt = new Date().toISOString();
    this._persist();
    this._emit(queue, 'paused');
    return { ok: true, queue: this._serializeQueue(queue) };
  }

  resumeQueue(queueId) {
    this._reloadIfChanged();
    const id = String(queueId || '').trim();
    const queue = this._queues.find((q) => q.id === id);
    if (!queue) return { ok: false, error: `Plan queue not found: ${id}` };
    if (queue.status === 'completed' || queue.status === 'cancelled') {
      return { ok: false, error: `Cannot resume plan queue ${id} in status "${queue.status}".` };
    }

    const curPhase = queue.phases[queue.currentIndex];
    const curCycle = curPhase ? this.store?.getCycle?.(curPhase.cycleId, { fresh: true }) : null;
    const nowIso = new Date().toISOString();

    if (!curCycle) {
      return { ok: false, error: `Active phase cycle missing for plan queue ${id}.` };
    }

    if (curCycle.status === 'executing') {
      queue.status = 'running';
      queue.pausedAtPhase = null;
      queue.updatedAt = nowIso;
      this._persist();
      this._emit(queue, 'resumed');
      return { ok: true, queue: this._serializeQueue(queue) };
    }

    if (curCycle.status === 'paused') {
      const ctrl = this.executor.applyControl(curCycle.id, 'resume');
      if (!ctrl?.ok) {
        return { ok: false, error: ctrl?.error || `Failed to resume cycle ${curCycle.id}.` };
      }
      queue.status = 'running';
      queue.pausedAtPhase = null;
      queue.blockerCycleId = null;
      queue.blockerReason = null;
      queue.updatedAt = nowIso;
      this._persist();
      this._emit(queue, 'resumed');
      return { ok: true, queue: this._serializeQueue(queue) };
    }

    if (curCycle.status === 'queued' || curCycle.status === 'planned') {
      const launch = this._launchPhase(queue, queue.currentIndex);
      this._persist();
      this._emit(queue, launch.started ? 'resumed' : 'blocked');
      return launch.started
        ? { ok: true, queue: this._serializeQueue(queue) }
        : { ok: false, error: launch.error, queue: this._serializeQueue(queue) };
    }

    if (curCycle.status === 'approved') {
      if (queue.currentIndex + 1 < queue.phases.length) {
        const launch = this._launchPhase(queue, queue.currentIndex + 1);
        this._persist();
        this._emit(queue, launch.started ? 'phase_advanced' : 'blocked');
        return launch.started
          ? { ok: true, queue: this._serializeQueue(queue) }
          : { ok: false, error: launch.error, queue: this._serializeQueue(queue) };
      }
      queue.status = 'completed';
      queue.completedAt = nowIso;
      queue.updatedAt = nowIso;
      this._persist();
      this._emit(queue, 'completed');
      return { ok: true, queue: this._serializeQueue(queue) };
    }

    if (curCycle.status === 'awaiting_review') {
      const isFinalPhase = queue.currentIndex >= queue.phases.length - 1;
      const latestRound =
        Array.isArray(curCycle.rounds) && curCycle.rounds.length > 0
          ? curCycle.rounds[curCycle.rounds.length - 1]
          : null;
      const gate = evaluatePhaseQualityGate(curCycle, latestRound);
      if (!isFinalPhase && queue.autoAdvance && !curPhase.stopForReview && gate.passed) {
        this.store.recordReview(curCycle.id, {
          verdict: 'approved',
          summary: `[Plan Queue ${queue.currentIndex + 1}/${queue.phases.length}] Auto-approved on resume; advancing to Phase ${queue.currentIndex + 2}.`,
        });
        curPhase.lastKnownStatus = 'approved';
        const launch = this._launchPhase(queue, queue.currentIndex + 1);
        this._persist();
        this._emit(queue, launch.started ? 'phase_advanced' : 'blocked');
        return launch.started
          ? { ok: true, queue: this._serializeQueue(queue) }
          : { ok: false, error: launch.error, queue: this._serializeQueue(queue) };
      }
      return {
        ok: true,
        awaiting_review: true,
        cycle_id: curCycle.id,
        message: `Phase ${queue.currentIndex + 1}/${queue.phases.length} (${curCycle.id}) is awaiting Carbon review via submit_review.`,
        queue: this._serializeQueue(queue),
      };
    }

    return {
      ok: false,
      error: `Current phase cycle ${curCycle.id} is "${curCycle.status}" and requires manual intervention or submit_review.`,
      queue: this._serializeQueue(queue),
    };
  }

  cancelQueue(queueId) {
    this._reloadIfChanged();
    const id = String(queueId || '').trim();
    const queue = this._queues.find((q) => q.id === id);
    if (!queue) return { ok: false, error: `Plan queue not found: ${id}` };
    if (queue.status === 'completed' || queue.status === 'cancelled') {
      return { ok: true, queue: this._serializeQueue(queue) };
    }

    const nowIso = new Date().toISOString();
    queue.status = 'cancelled';
    queue.awaitingCycleId = null;
    queue.pausedAtPhase = null;
    queue.updatedAt = nowIso;
    this._persist();

    for (const p of queue.phases) {
      const c = this.store?.getCycle?.(p.cycleId, { fresh: true });
      if (!c || TERMINAL_STATUSES.has(c.status)) continue;
      if (this.executor?.isRunning?.(c.id) || c.status === 'executing') {
        try {
          this.executor.applyControl(c.id, 'stop');
        } catch {
          // best-effort stop
        }
      } else {
        try {
          this.store.setCycleStatus(c.id, 'stopped');
        } catch {
          // best-effort stop
        }
      }
      p.lastKnownStatus = 'stopped';
    }

    queue.updatedAt = new Date().toISOString();
    this._persist();
    this._emit(queue, 'cancelled');
    return { ok: true, queue: this._serializeQueue(queue) };
  }
}

export function createPlanQueueService(opts = {}) {
  return new PlanQueueService(opts);
}
