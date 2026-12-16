import { MODEL_ALIASES, resolveExecutorModel } from './config.mjs';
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

export const TOOLS = [
  {
    name: 'orchestrator_guide',
    description:
      'Returns the working protocol, allowed repositories, available Antigravity executor models (Neon/Hydrogen), and recent Carbon Loop cycles. Call this first in a new planning chat.',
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
      },
      required: ['repo'],
    },
  },
  {
    name: 'start_cycle',
    description:
      'Submits Carbon’s implementation plan and launches Antigravity to execute it. Carbon MUST choose the optimal executor model and effort per task complexity (hydrogen low/medium/high for simple/UI/docs/small fixes; neon medium/high/xhigh for multi-file features, debugging, systems/Vulkan/concurrency; orchestrator-neon/argon for broad multi-module orchestration; reserve carbon for rare deep local architecture). Carbon’s plan is immediately shown live in the AGY Toolkit monitor.',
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
          description: `Executor model alias chosen by Carbon (${Object.keys(MODEL_ALIASES).join(', ')}). Choose based on task difficulty.`,
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Optional reasoning effort level combined with executor family (e.g. executor="neon", effort="xhigh" -> gemini-4-neon-xhigh).',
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
      },
      required: ['title', 'repo', 'plan'],
    },
  },
  {
    name: 'poll_cycle',
    description:
      'Waits up to wait_seconds (max 25s) for an active execution round and returns current status, live steps, and (when complete) Neon/Hydrogen’s summary plus git diff ready for Carbon’s review.',
    inputSchema: {
      type: 'object',
      properties: {
        cycle_id: { type: 'string', description: 'Cycle ID returned by start_cycle.' },
        wait_seconds: { type: 'integer', description: 'Seconds to wait before returning (0-25, default 20).' },
      },
      required: ['cycle_id'],
    },
  },
  {
    name: 'submit_review',
    description:
      'Submits Carbon’s review of the latest execution round. Displayed live in AGY Toolkit. If verdict="changes_requested" and auto_fix=true (default), automatically resumes Neon/Hydrogen to fix the issues.',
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
          description: 'Automatically trigger Neon/Hydrogen fix round when changes_requested (default true).',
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

function summarizeCycleForPoll(cycle, running) {
  const latest = cycle.rounds[cycle.rounds.length - 1] || null;
  const nextAction = running
    ? 'Execution still running. Call poll_cycle again (wait_seconds=20) until status becomes "awaiting_review".'
    : cycle.status === 'awaiting_review'
      ? 'Review the executor response and git diff below, then call submit_review(verdict="approved"|"changes_requested", summary=..., feedback=...).'
      : cycle.status === 'approved'
        ? 'Cycle approved and complete.'
        : cycle.status === 'paused'
          ? 'Cycle is paused (user paused or reached max_iterations). Inform the user.'
          : cycle.status === 'stopped'
            ? 'Cycle was stopped.'
            : 'Inspect error and decide next step.';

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
          review: latest.review,
        }
      : null,
  };
}

export function createMcpDispatcher({ config, store, executor, readOnly = false }) {
  async function callTool(name, args = {}) {
    try {
      switch (name) {
        case 'orchestrator_guide': {
          const repos = await listAllowedReposInfo(config.allowedRepos);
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
              '2. Decide the best executor model + effort for the task complexity (e.g. hydrogen + low/medium for small fixes/docs/UI, neon + high/xhigh for multi-file features/systems/bugs, orchestrator-neon/argon for broad refactors).',
              '3. Formulate a crisp implementation plan and call start_cycle(title, repo, plan, acceptance_criteria, executor, effort, model_reason).',
              '4. Call poll_cycle(cycle_id, wait_seconds=20) repeatedly until running=false and status="awaiting_review".',
              '5. Review the executor summary and git diff carefully, then call submit_review(cycle_id, verdict="approved"|"changes_requested", summary, feedback).',
              '6. If verdict="changes_requested", auto_fix dispatches the next round; keep polling with poll_cycle until approved or max_iterations reached.',
            ],
            model_selection_policy: {
              'hydrogen (low|medium|high|xhigh)': 'Fast & economical: docs, CSS/UI tweaks, simple fixes, small unit tests.',
              'neon (low|medium|high|xhigh)': 'Strong coding & debugging: multi-file features, bug fixes, Vulkan/C++/Rust/concurrency.',
              'orchestrator-neon / orchestrator-argon': 'Broad multi-module orchestration tasks.',
              'carbon (low|medium|high)': 'Reserve only for rare heavy local architecture tasks (prefer hydrogen/neon to conserve Antigravity Carbon quota).',
            },
            default_executor: config.defaultExecutor,
            executor_aliases: MODEL_ALIASES,
            max_iterations_default: config.maxIterations,
            allowed_repos: repos,
            recent_cycles: recent,
          });
        }

        case 'list_repos': {
          return okJson({ repos: await listAllowedReposInfo(config.allowedRepos) });
        }

        case 'list_files': {
          const repo = resolveAllowedRepo(args.repo, config.allowedRepos);
          return okJson(listRepoFiles(repo, args.subpath || '', args.max_entries));
        }

        case 'read_file': {
          const repo = resolveAllowedRepo(args.repo, config.allowedRepos);
          return okJson(readRepoFile(repo, args.path, args.start_line, args.end_line));
        }

        case 'search_code': {
          const repo = resolveAllowedRepo(args.repo, config.allowedRepos);
          return okJson(await searchRepoCode(repo, args.query, args.max_matches));
        }

        case 'git_diff': {
          const repo = resolveAllowedRepo(args.repo, config.allowedRepos);
          return okJson(await getGitSnapshot(repo, { stagedOnly: Boolean(args.staged_only) }));
        }

        case 'start_cycle': {
          if (readOnly) {
            return errText('start_cycle is only available on the running HTTP server (`node src/cli.mjs serve`), not in local stdio inspection mode.');
          }
          const repo = resolveAllowedRepo(args.repo, config.allowedRepos);
          const executorModel = resolveExecutorModel(args.executor || config.defaultExecutor, args.effort || '');
          const maxIterations = Math.max(
            1,
            Math.min(5, Number(args.max_iterations ?? config.maxIterations) || config.maxIterations),
          );
          const plan = String(args.plan || '').trim();
          if (!plan) return errText('plan is required.');

          if (args.auto_start !== false) {
            const busyOwner = executor.getRepoLockOwner(repo);
            if (busyOwner) {
              return errText(`Repository is busy with active cycle ${busyOwner}.`);
            }
          }

          const modelReason = String(args.model_reason || '').trim();
          const combinedNotes = [
            modelReason ? `Model choice (${executorModel}): ${modelReason}` : '',
            String(args.carbon_notes || '').trim(),
          ]
            .filter(Boolean)
            .join('\n');

          const cycle = store.createCycle({
            title: args.title,
            repo,
            plan,
            acceptanceCriteria: args.acceptance_criteria,
            executorModel,
            maxIterations,
            carbonNotes: combinedNotes,
          });

          let launch = { started: false };
          if (args.auto_start !== false) {
            launch = executor.startImplementation(cycle.id);
          }

          return okJson({
            cycle_id: cycle.id,
            status: store.getCycle(cycle.id).status,
            executor_model: executorModel,
            max_iterations: maxIterations,
            started: launch.started,
            next_action: launch.started
              ? 'Call poll_cycle(cycle_id, wait_seconds=20) to track Neon/Hydrogen execution.'
              : 'Cycle saved as planned.',
          });
        }

        case 'poll_cycle': {
          const cycleId = String(args.cycle_id || '').trim();
          if (!cycleId) return errText('cycle_id is required.');
          const existing = store.getCycle(cycleId, { fresh: readOnly });
          if (!existing) return errText(`Cycle not found: ${cycleId}`);
          if (readOnly) {
            return okJson(summarizeCycleForPoll(existing, existing.status === 'executing'));
          }
          const waitSec = args.wait_seconds === undefined ? 20 : Number(args.wait_seconds);
          const updated = await executor.waitForCycle(cycleId, waitSec);
          return okJson(summarizeCycleForPoll(updated, executor.isRunning(cycleId)));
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
              ? 'Fix round dispatched to Neon/Hydrogen. Call poll_cycle(cycle_id, wait_seconds=20) to wait for the fix.'
              : finalCycle.status === 'approved'
                ? 'Cycle approved and complete.'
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

  async function handleJsonRpc(msg) {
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
      const toolResult = await callTool(params?.name, params?.arguments || {});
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
