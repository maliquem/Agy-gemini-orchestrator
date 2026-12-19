import {
  PARETO_EXECUTOR_ALIASES,
  TRANSLATION_EXECUTOR_ALIASES,
  classifyCycleWithModelRouter,
  resolveCycleExecutorModel,
  resolveLiveAllowedRepos,
  resolveLiveCycleDefaults,
} from './config.mjs';
import { isBuildQueueBlockedByOtherRepo, readBuildQueueSnapshot } from './executor.mjs';
import { TERMINAL_STATUSES } from './store.mjs';
import {
  getGitSnapshot,
  listAllowedReposInfo,
  listRepoFiles,
  readRepoFile,
  resolveAllowedRepo,
  searchRepoCode,
} from './workspace.mjs';

export const SERVER_INFO = Object.freeze({
  name: 'agy-gemini-orchestrator',
  version: '0.1.0',
});

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const MAX_JSON_POLL_WAIT_SEC = 14;
export const MAX_SSE_POLL_WAIT_SEC = 45;

export const TOOLS = [
  {
    name: 'orchestrator_guide',
    description:
      'Returns the working protocol, allowed repositories, available Antigravity executor models (Neon/Helium), and recent Carbon Loop cycles. Call this first in a new planning chat.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_repos',
    description: 'Lists repositories allowed for planning and execution, with git branch and dirty file count.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_files',
    description: 'Lists source files inside an allowed repository (read-only, skips .git/node_modules/build and secret files).',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repo name or full path from list_repos.' },
        subpath: { type: 'string', description: 'Optional relative subfolder.' },
        max_entries: { type: 'integer', description: 'Maximum files to return (default 200, max 500).' },
      },
      required: ['repo'],
    },
  },
  {
    name: 'read_file',
    description: 'Reads a UTF-8 file slice (with line numbers) from an allowed repository. Secret files (.env, keys) are blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repo name or full path.' },
        path: { type: 'string', description: 'Relative path inside the repo.' },
        start_line: { type: 'integer', description: '1-based start line (default 1).' },
        end_line: { type: 'integer', description: '1-based end line (max 400 lines per call).' },
      },
      required: ['repo', 'path'],
    },
  },
  {
    name: 'search_code',
    description: 'Searches for text or regex inside an allowed repository (bounded output).',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repo name or full path.' },
        query: { type: 'string', description: 'Search pattern.' },
        max_matches: { type: 'integer', description: 'Maximum matches (default 60, max 150).' },
      },
      required: ['repo', 'query'],
    },
  },
  {
    name: 'git_diff',
    description: 'Returns git branch, short status, diff --stat, and bounded unified diff for an allowed repository.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repo name or full path.' },
        staged_only: { type: 'boolean', description: 'If true, inspect staged diff only.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative file or directory paths to scope git status and diff.',
        },
      },
      required: ['repo'],
    },
  },
  {
    name: 'start_cycle',
    description:
      'Submits Carbon’s implementation plan and launches Antigravity to execute it. Leave executor="auto" (or omit executor) to delegate directly to agy-toolkit’s model-router, or choose among the 4 Pareto-optimal engineering tiers: helium-medium (Helium Mid: reads, searches, docs, simple CSS/UI, deterministic agy-vision QA, small 1-2 file fixes), hydrogen-high (Hydrogen High: main engineering workhorse for multi-file features, parsers/algorithms, bug fixes, tests, VWF/ETE code, CLI/MCP tools), helium-xhigh (Helium XHigh: large-repo sweeps, architecture/redesign, inserir-iso, /watcher, /desempenho, root-cause/edge-case debugging, 1st retry), or neon-xhigh (Neon XHigh: ONLY surgical high-precision cases — PS1/PS2 recomp, Vulkan/GS/SPU2, concurrent C++/Rust, WAL/MVCC, memory corruption/UB, OAuth/security/crypto, /auditoria, and escalation after Helium XHigh failure). Literary translation / gametrans cycles use helium-high (general ~88% volume: Passo 1-2, NPCs, UI, VWF shorten), neon-high (key scenes, poems, homophonic wordplay, cross-scene voice review, Step 4 votes), or carbon-high (Localization Bible & Glossary), with optional explicit Claude opt-in via opus-high or sonnet-high (cascading on quota exhaustion to neon-high -> helium-high). When run_analise is enabled (default), the single worker session runs an in-session clean-context /analise subagent (Model="inherit" on non-Carbon workers; model-router routes Carbon/Orchestrator parent /analise to Helium XHigh / Neon XHigh), fixing findings inside the session without spawning extra sessions. When the user’s request or plan has multiple phases or tasks, Carbon MUST execute the entire plan end-to-end in a continuous Plan -> start_cycle -> poll_cycle -> Verify -> submit_review loop in the same turn without stopping after each task to ask permission to continue.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short task title.' },
        repo: { type: 'string', description: 'Target repo name or full path.' },
        plan: { type: 'string', description: 'Full implementation plan from Carbon.' },
        acceptance_criteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'Concrete acceptance criteria to verify.',
        },
        executor: {
          type: 'string',
          description: `Executor chosen by Carbon (default "auto" delegates to agy-toolkit model-router). Engineering tasks use ${Object.keys(PARETO_EXECUTOR_ALIASES).join(', ')} (auto, helium-medium, hydrogen-high, helium-xhigh, or neon-xhigh). Literary translation / gametrans cycles use helium-high (~88% general scenes/VWF), neon-high (key scenes/poetry/puns/Step 4), carbon-high (Bible/Glossary), or explicit Claude opt-in (${Object.keys(TRANSLATION_EXECUTOR_ALIASES).join(', ')}; Opus/Sonnet are rejected on non-translation cycles).`,
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Optional reasoning effort combined with executor family and normalized onto Pareto tiers (helium/hydrogen+low/medium -> helium-medium; hydrogen+high -> hydrogen-high; helium+high -> helium-high; helium+xhigh -> helium-xhigh; neon+high -> neon-high; neon+xhigh -> neon-xhigh).',
        },
        model_reason: {
          type: 'string',
          description: 'Optional 1-line justification for the chosen executor model & effort (shown in AGY Toolkit).',
        },
        max_iterations: {
          type: 'integer',
          description: 'Maximum execute/fix rounds (1-5, default 3).',
        },
        carbon_notes: {
          type: 'string',
          description: 'Optional concise architectural notes from Carbon to display in AGY Toolkit.',
        },
        auto_start: {
          type: 'boolean',
          description: 'Start execution immediately (default true).',
        },
        run_analise: {
          type: 'boolean',
          description: 'Run mandatory in-session clean-context /analise subagent of the exact same model and effort (Model="inherit") inside the single master session before Carbon review, fixing findings in-session without spawning extra sessions (default: server autoAnalise setting, true).',
        },
      },
      required: ['title', 'repo', 'plan'],
    },
  },
  {
    name: 'poll_cycle',
    description:
      'Waits up to wait_seconds (max 45s) for an active execution round and returns current status, live steps, and (when complete) Neon/Helium’s summary plus git diff ready for Carbon’s review.',
    inputSchema: {
      type: 'object',
      properties: {
        cycle_id: { type: 'string', description: 'Cycle ID returned by start_cycle.' },
        wait_seconds: { type: 'integer', description: 'Seconds to wait before returning (0-45, default 20).' },
      },
      required: ['cycle_id'],
    },
  },
  {
    name: 'submit_review',
    description:
      'Submits Carbon’s review of the latest execution round. Displayed live in AGY Toolkit. If verdict="changes_requested" and auto_fix=true (default), automatically resumes Neon/Helium to fix the issues. When verdict="approved" and the user’s plan has remaining tasks/phases, immediately continue the Plan -> start_cycle -> poll_cycle -> Verify -> submit_review loop in the same turn without asking permission to continue.',
    inputSchema: {
      type: 'object',
      properties: {
        cycle_id: { type: 'string', description: 'Cycle ID being reviewed.' },
        verdict: {
          type: 'string',
          enum: ['approved', 'changes_requested', 'rejected'],
          description: 'Carbon review verdict.',
        },
        summary: { type: 'string', description: 'Short review summary shown in AGY Toolkit.' },
        feedback: { type: 'string', description: 'Detailed required fixes when verdict is changes_requested.' },
        auto_fix: {
          type: 'boolean',
          description: 'Automatically trigger Neon/Helium fix round when changes_requested (default true).',
        },
      },
      required: ['cycle_id', 'verdict', 'summary'],
    },
  },
  {
    name: 'control_cycle',
    description: 'Pauses, resumes, or stops a Carbon Loop cycle.',
    inputSchema: {
      type: 'object',
      properties: {
        cycle_id: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'resume', 'stop'] },
      },
      required: ['cycle_id', 'action'],
    },
  },
  {
    name: 'list_cycles',
    description: 'Lists recent Carbon Loop cycles with their plans, statuses, and latest Carbon reviews.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Number of cycles to return (default 10, max 30).' },
        cycle_id: { type: 'string', description: 'Optional single cycle_id to return full details for.' },
      },
    },
  },
];

function okJson(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
    structuredContent: obj,
  };
}

function errText(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: String(message) }],
  };
}

export function summarizeCycleForPoll(
  cycle,
  running,
  { blockedStreak = 0, acceptsSse = false, buildQueue = undefined } = {},
) {
  const latest = cycle.rounds[cycle.rounds.length - 1] || null;
  const isExecuting = Boolean(running) && (!cycle.status || cycle.status === 'executing');
  const queueSnap = buildQueue === undefined ? readBuildQueueSnapshot() : buildQueue;
  const queueBlocked = isExecuting && isBuildQueueBlockedByOtherRepo(queueSnap, cycle, running);
  const consecutiveBlocked = queueBlocked ? Math.max(0, Number(blockedStreak) || 0) : 0;

  let nextAction = running
    ? `Execution still running. Call poll_cycle again (wait_seconds=${acceptsSse ? 20 : MAX_JSON_POLL_WAIT_SEC}) until status becomes "awaiting_review".`
    : cycle.status === 'awaiting_review'
      ? 'Review the executor response and git diff below, then call submit_review(verdict="approved"|"changes_requested", summary=..., feedback=...).'
      : cycle.status === 'approved'
        ? 'Cycle approved and complete. If the user plan or roadmap has remaining tasks/phases, immediately continue the Plan -> start_cycle -> poll_cycle -> submit_review loop in this turn without asking permission; yield only once the entire plan is finished.'
        : cycle.status === 'paused'
          ? 'Cycle is paused (user paused or reached max_iterations). Inform the user.'
          : cycle.status === 'stopped'
            ? 'Cycle was stopped.'
            : 'Inspect error and decide next step.';

  if (isExecuting && queueBlocked && consecutiveBlocked >= 3) {
    nextAction =
      'Build queue has been blocked by another repository for multiple consecutive polls. Stop polling in this turn and notify the user before burning the 120 tool-call budget.';
  }

  return {
    cycle_id: cycle.id,
    title: cycle.title,
    repo: cycle.repoName,
    status: cycle.status,
    running,
    iteration: cycle.iteration,
    max_iterations: cycle.maxIterations,
    executor_model: cycle.executorModel,
    conversation_id: cycle.conversationId,
    next_action: nextAction,
    queue_blocked_by_other_repo: queueBlocked,
    queue_blocked_consecutive_polls: consecutiveBlocked,
    ...(queueSnap ? { build_queue: queueSnap } : {}),
    latest_round: latest
      ? {
          iteration: latest.iteration,
          kind: latest.kind,
          conversation_id: latest.conversationId || null,
          status: latest.status,
          duration_ms: latest.durationMs,
          live_steps: latest.liveSteps,
          response: latest.response,
          git_status: latest.gitStatus,
          diff_stat: latest.diffStat,
          diff_preview: latest.diffPreview,
          error: latest.error,
          analise: latest.analise || null,
          review: latest.review,
        }
      : null,
  };
}

export function createMcpDispatcher({ config, store, executor, readOnly = false }) {
  const blockedPollStreaks = new Map(); // cycleId -> consecutive poll count

  const updateBlockedStreak = (cycle, running, buildQueue) => {
    const blocked = isBuildQueueBlockedByOtherRepo(buildQueue, cycle, running);
    if (!running || !blocked || TERMINAL_STATUSES.has(cycle.status) || (cycle.status && cycle.status !== 'executing')) {
      blockedPollStreaks.delete(cycle.id);
      return 0;
    }
    const next = (blockedPollStreaks.get(cycle.id) || 0) + 1;
    if (blockedPollStreaks.size >= 64 && !blockedPollStreaks.has(cycle.id)) {
      const oldest = blockedPollStreaks.keys().next().value;
      if (oldest !== undefined) blockedPollStreaks.delete(oldest);
    }
    blockedPollStreaks.set(cycle.id, next);
    return next;
  };

  async function callTool(name, args = {}, rpcCtx = {}) {
    try {
      switch (name) {
        case 'orchestrator_guide': {
          const liveDefaults = resolveLiveCycleDefaults(config);
          const repos = await listAllowedReposInfo(resolveLiveAllowedRepos(config));
          const recent = store.listCycles(5, { fresh: readOnly }).map((c) => ({
            cycle_id: c.id,
            title: c.title,
            repo: c.repoName,
            status: c.status,
            iteration: `${c.iteration}/${c.maxIterations}`,
          }));
          return okJson({
            workflow: [
              '1. Inspect the codebase using list_files, read_file, search_code, and git_diff.',
              '2. Leave executor="auto" (recommended — delegates directly to agy-toolkit model-router) or pick from the 4 engineering Pareto tiers: helium-medium (Helium Mid + agy-vision QA), hydrogen-high (Hydrogen High main coding workhorse), helium-xhigh (Helium XHigh architecture/inserir-iso/watcher/perf/root-cause), or neon-xhigh (Neon XHigh surgical ceiling). Literary translation / gametrans cycles use helium-high (~88% general scenes), neon-high (key scenes/poetry/puns/Step 4), carbon-high (Bible/Glossary), or explicit Claude opt-in opus-high / sonnet-high.',
              '3. Formulate a crisp implementation plan and call start_cycle(title, repo, plan, acceptance_criteria, executor, model_reason).',
              '4. Call poll_cycle(cycle_id, wait_seconds=20) repeatedly until running=false and status="awaiting_review" (when auto_analise is enabled, the single worker session runs a clean-context /analise subagent via Model="inherit" — protected against Carbon inheritance by model-router — and fixes findings in-session without spawning extra sessions).',
              '5. Review the executor summary, latest_round.analise report, and git diff carefully, then call submit_review(cycle_id, verdict="approved"|"changes_requested", summary, feedback).',
              '6. If verdict="changes_requested", auto_fix dispatches the next round; keep polling with poll_cycle until approved or max_iterations reached.',
              '7. AUTONOMOUS FULL-PLAN LOOP: Execute the user’s entire multi-task plan or roadmap end-to-end in a continuous Plan -> start_cycle -> poll_cycle -> Verify -> submit_review loop without stopping between tasks to ask permission to continue. Yield to the user ONLY when 100% of the plan is complete, when blocked by another repo on the build queue (queue_blocked_consecutive_polls >= 3), or on a genuine external decision blocker.',
            ],
            analise_policy:
              'Single worker session policy: when auto_analise is enabled (default true), the worker session invokes ONE clean-context research subagent via invoke_subagent(TypeName="research", Model="inherit", Role="Clean Code Reviewer") — while agy-toolkit model-router automatically routes any Carbon/Orchestrator parent /analise to Helium XHigh (or Neon XHigh on critical systems) so Carbon quota is never burned reading diffs — fixes all confirmed findings inside that same session (single anti-loop pass), and re-runs tests synchronously (1 CreateConversation per round).',
            autonomous_loop_policy:
              'Continuous Plan -> Execute -> Verify loop: Carbon must execute the user’s entire multi-task plan or roadmap end-to-end in the same turn (start_cycle -> poll_cycle -> Verify -> submit_review -> next task) without stopping after each approved task to ask permission to continue. Yield ONLY when 100% of the plan is complete, when blocked by another repo on the build queue (queue_blocked_consecutive_polls >= 3), or on a genuine external decision blocker.',
            model_selection_policy: {
              auto:
                'Model Router (default) — classifica automaticamente o título + plano do ciclo pelas regras empíricas do agy-toolkit/model-router (APEX-9 + CJK-BENCH-12).',
              'helium-medium':
                'Helium Mid — leituras, buscas, docs, CSS/UI simples, QA visual de screenshots, QA determinístico agy-vision e ajustes triviais (1–2 arquivos).',
              'hydrogen-high':
                'Hydrogen High — executor principal de engenharia: features multi-arquivo, algoritmos/parsers, correções de bugs, testes, código VWF/ETE e CLI/MCP.',
              'helium-xhigh':
                'Helium XHigh — varredura de bugs em repo grande, arquitetura/redesign, inserir-iso, /watcher, /desempenho, causa raiz/edge cases e 1º retry.',
              'neon-xhigh':
                'Neon XHigh — APENAS teto cirúrgico de alta precisão (PS1/PS2 recomp, Vulkan/GS/SPU2, C++/Rust concorrente, WAL/MVCC, corrupção de memória/UB, segurança/OAuth/cripto, /auditoria e escalonamento após falha em Helium XHigh).',
            },
            recommended_executors: {
              auto: PARETO_EXECUTOR_ALIASES.auto,
              'helium-medium': PARETO_EXECUTOR_ALIASES['helium-medium'],
              'hydrogen-high': PARETO_EXECUTOR_ALIASES['hydrogen-high'],
              'helium-xhigh': PARETO_EXECUTOR_ALIASES['helium-xhigh'],
              'neon-xhigh': PARETO_EXECUTOR_ALIASES['neon-xhigh'],
            },
            translation_executors: {
              policy:
                'Benchmarked 3-tier Gemini literary translation ladder by default: helium-high (~88% general scenes & VWF shorten at half cost), neon-high (key scenes, poetry, homophonic puns, cross-scene voice review, Step 4 votes), and carbon-high (Localization Bible & Glossary). Opus and Sonnet remain explicit opt-ins exclusively for translation cycles (rejected on non-translation tasks).',
              'helium-high': `${TRANSLATION_EXECUTOR_ALIASES['helium-high']} — General literary translation (~88%: Steps 1-2, NPCs, sidequests, UI, vwf_shorten_overflows).`,
              'neon-high': `${TRANSLATION_EXECUTOR_ALIASES['neon-high']} — Key scenes, poetry, homophonic puns/wordplay, global cross-scene voice review, and Step 4 votes.`,
              'carbon-high': `${TRANSLATION_EXECUTOR_ALIASES['carbon-high']} — Localization Bible and Living Glossary (1x high-impact bootstrap).`,
              'opus-high': `${TRANSLATION_EXECUTOR_ALIASES['opus-high']} — Explicit Claude opt-in for Bible, Glossary, and key literary scenes.`,
              'sonnet-high': `${TRANSLATION_EXECUTOR_ALIASES['sonnet-high']} — Explicit Claude opt-in for batch scene translation.`,
              quota_fallback_chain:
                'claude-opus-5-5-* -> claude-sonnet-5-5-high -> gemini-4-neon-high -> gemini-helium-high (in-session /analise inherits active worker session model/effort via Model="inherit").',
              aliases: TRANSLATION_EXECUTOR_ALIASES,
            },
            default_executor: liveDefaults.defaultExecutor,
            executor_aliases: PARETO_EXECUTOR_ALIASES,
            auto_analise_default: liveDefaults.autoAnalise,
            max_iterations_default: liveDefaults.maxIterations,
            allowed_repos: repos,
            recent_cycles: recent,
          });
        }

        case 'list_repos': {
          return okJson({ repos: await listAllowedReposInfo(resolveLiveAllowedRepos(config)) });
        }

        case 'list_files': {
          const repo = resolveAllowedRepo(args.repo, resolveLiveAllowedRepos(config));
          return okJson(listRepoFiles(repo, args.subpath || '', args.max_entries));
        }

        case 'read_file': {
          const repo = resolveAllowedRepo(args.repo, resolveLiveAllowedRepos(config));
          return okJson(readRepoFile(repo, args.path, args.start_line, args.end_line));
        }

        case 'search_code': {
          const repo = resolveAllowedRepo(args.repo, resolveLiveAllowedRepos(config));
          return okJson(await searchRepoCode(repo, args.query, args.max_matches));
        }

        case 'git_diff': {
          const repo = resolveAllowedRepo(args.repo, resolveLiveAllowedRepos(config));
          return okJson(
            await getGitSnapshot(repo, {
              stagedOnly: Boolean(args.staged_only),
              paths: Array.isArray(args.paths) ? args.paths : [],
            }),
          );
        }

        case 'start_cycle': {
          if (readOnly) {
            return errText('start_cycle is only available on the running HTTP server (`node src/cli.mjs serve`), not in local stdio inspection mode.');
          }
          const liveDefaults = resolveLiveCycleDefaults(config);
          const repo = resolveAllowedRepo(args.repo, resolveLiveAllowedRepos(config));
          const title = String(args.title || '').trim();
          if (!title) return errText('title is required.');
          const plan = String(args.plan || '').trim();
          if (!plan) return errText('plan is required.');
          const effectiveExecArg = args.executor || liveDefaults.defaultExecutor || 'auto';
          const autoRouted =
            !args.effort && ['auto', 'model-router', 'router'].includes(String(effectiveExecArg).trim().toLowerCase())
              ? classifyCycleWithModelRouter({ title, plan })
              : null;
          const executorModel = autoRouted
            ? autoRouted.modelId
            : resolveCycleExecutorModel({
                executor: args.executor,
                effort: args.effort || '',
                defaultExecutor: liveDefaults.defaultExecutor,
                title,
                plan,
              });
          const maxIterations = Math.max(
            1,
            Math.min(5, Number(args.max_iterations ?? liveDefaults.maxIterations) || liveDefaults.maxIterations),
          );

          if (args.auto_start !== false) {
            const busyOwner = executor.getRepoLockOwner(repo);
            if (busyOwner) {
              return errText(`Repository is busy with active cycle ${busyOwner}.`);
            }
          }

          const modelReason =
            String(args.model_reason || '').trim() ||
            (autoRouted?.reasons?.length ? `model-router: ${autoRouted.reasons.join('; ')}` : '');
          const combinedNotes = [
            modelReason ? `Model choice (${executorModel}): ${modelReason}` : '',
            String(args.carbon_notes || '').trim(),
          ]
            .filter(Boolean)
            .join('\n');

          const autoAnalise = args.run_analise === undefined ? liveDefaults.autoAnalise : Boolean(args.run_analise);
          const cycle = store.createCycle({
            title,
            repo,
            plan,
            acceptanceCriteria: args.acceptance_criteria,
            executorModel,
            maxIterations,
            carbonNotes: combinedNotes,
            autoAnalise,
          });

          let launch = { started: false };
          if (args.auto_start !== false) {
            launch = executor.startImplementation(cycle.id);
          }

          return okJson({
            cycle_id: cycle.id,
            status: store.getCycle(cycle.id).status,
            executor_model: executorModel,
            auto_analise: autoAnalise,
            max_iterations: maxIterations,
            started: launch.started,
            next_action: launch.started
              ? 'Call poll_cycle(cycle_id, wait_seconds=20) to track Neon/Helium execution.'
              : 'Cycle saved as planned.',
          });
        }

        case 'poll_cycle': {
          const cycleId = String(args.cycle_id || '').trim();
          if (!cycleId) return errText('cycle_id is required.');
          const existing = store.getCycle(cycleId, { fresh: readOnly });
          if (!existing) return errText(`Cycle not found: ${cycleId}`);
          const acceptsSse = Boolean(rpcCtx?.acceptsSse);
          if (readOnly) {
            const running = existing.status === 'executing';
            const buildQueue = readBuildQueueSnapshot();
            const blockedStreak = updateBlockedStreak(existing, running, buildQueue);
            return okJson(summarizeCycleForPoll(existing, running, { blockedStreak, acceptsSse, buildQueue }));
          }
          const maxWaitSeconds = acceptsSse ? MAX_SSE_POLL_WAIT_SEC : MAX_JSON_POLL_WAIT_SEC;
          const rawWait = args.wait_seconds === undefined ? (acceptsSse ? 20 : MAX_JSON_POLL_WAIT_SEC) : Number(args.wait_seconds);
          const waitSec = Number.isFinite(rawWait)
            ? Math.max(0, Math.min(maxWaitSeconds, rawWait))
            : Math.min(20, maxWaitSeconds);
          const updated = await executor.waitForCycle(cycleId, waitSec, {
            maxWaitSeconds,
            signal: rpcCtx?.signal || null,
          });
          const running = executor.isRunning(cycleId);
          if (rpcCtx?.signal?.aborted) {
            return okJson(
              summarizeCycleForPoll(updated, running, {
                blockedStreak: blockedPollStreaks.get(cycleId) || 0,
                acceptsSse,
                buildQueue: null,
              }),
            );
          }
          const buildQueue = readBuildQueueSnapshot();
          const blockedStreak = updateBlockedStreak(updated, running, buildQueue);
          return okJson(summarizeCycleForPoll(updated, running, { blockedStreak, acceptsSse, buildQueue }));
        }

        case 'submit_review': {
          if (readOnly) {
            return errText('submit_review is only available on the running HTTP server (`node src/cli.mjs serve`), not in local stdio inspection mode.');
          }
          const cycleId = String(args.cycle_id || '').trim();
          if (!cycleId) return errText('cycle_id is required.');
          if (executor.isRunning(cycleId)) {
            return errText('Cannot submit review while an execution round is still running.');
          }
          const updated = store.recordReview(cycleId, {
            verdict: args.verdict,
            summary: args.summary,
            feedback: args.feedback,
          });

          let fixLaunch = null;
          if (args.verdict === 'changes_requested' && args.auto_fix !== false) {
            const latest = updated.rounds[updated.rounds.length - 1];
            fixLaunch = executor.startFix(cycleId, latest.review);
          }

          const finalCycle = store.getCycle(cycleId);
          return okJson({
            cycle_id: cycleId,
            status: finalCycle.status,
            iteration: finalCycle.iteration,
            max_iterations: finalCycle.maxIterations,
            fix_dispatched: Boolean(fixLaunch?.started),
            fix_reason: fixLaunch && !fixLaunch.started ? fixLaunch.reason : undefined,
            next_action: fixLaunch?.started
              ? 'Fix round dispatched to Neon/Helium. Call poll_cycle(cycle_id, wait_seconds=20) to wait for the fix.'
              : finalCycle.status === 'approved'
                ? 'Cycle approved and complete. If the user plan or roadmap has remaining tasks/phases, immediately continue the Plan -> start_cycle -> poll_cycle -> submit_review loop in this turn without asking permission; yield only once the entire plan is finished.'
                : `Cycle is now "${finalCycle.status}".`,
          });
        }

        case 'control_cycle': {
          if (readOnly) {
            const action = String(args.action || '').trim().toLowerCase();
            if (!['pause', 'resume', 'stop'].includes(action)) {
              return errText(`Unknown control action: ${args.action}`);
            }
            store.enqueueControlCommand({ cycleId: args.cycle_id, action });
            return okJson({ ok: true, queued: true, cycleId: args.cycle_id, action });
          }
          const res = executor.applyControl(args.cycle_id, args.action);
          return res.ok ? okJson(res) : errText(res.error);
        }

        case 'list_cycles': {
          if (args.cycle_id) {
            const c = store.getCycle(String(args.cycle_id), { fresh: readOnly });
            if (!c) return errText(`Cycle not found: ${args.cycle_id}`);
            return okJson(c);
          }
          const cycles = store.listCycles(args.limit || 10, { fresh: readOnly }).map((c) => {
            const latest = c.rounds[c.rounds.length - 1] || null;
            return {
              cycle_id: c.id,
              title: c.title,
              repo: c.repoName,
              status: c.status,
              executor_model: c.executorModel,
              iteration: `${c.iteration}/${c.maxIterations}`,
              plan_preview: c.plan.slice(0, 260),
              latest_review: latest?.review || null,
              updated_at: c.updatedAt,
            };
          });
          return okJson({ count: cycles.length, cycles });
        }

        default:
          return errText(`Unknown tool: ${name}`);
      }
    } catch (err) {
      return errText(err?.message || String(err));
    }
  }

  async function handleJsonRpc(msg, rpcCtx = {}) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const version = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      const toolResult = await callTool(params?.name, params?.arguments || {}, rpcCtx);
      return isNotification ? null : { jsonrpc: '2.0', id, result: toolResult };
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return { callTool, handleJsonRpc };
}
