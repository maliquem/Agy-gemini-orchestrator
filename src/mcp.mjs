import path from 'node:path';
import {
  PARETO_EXECUTOR_ALIASES,
  TRANSLATION_EXECUTOR_ALIASES,
  VALID_VERIFICATION_PROFILES,
  VALID_WAIT_MODES,
  classifyCycleWithModelRouter,
  normalizeWaitMode,
  resolveCycleExecutorModel,
  resolveLiveAllowedRepos,
  resolveLiveCycleDefaults,
  resolvePromptProfile,
  resolveVerificationProfile,
} from './config.mjs';
import { isBuildQueueBlockedByOtherRepo, readBuildQueueSnapshot } from './executor.mjs';
import { createDriveService } from './gdrive.mjs';
import { createNb3QueueService } from './nb3_queue.mjs';
import { createPlanQueueService } from './plan_queue.mjs';
import { TERMINAL_STATUSES } from './store.mjs';
import {
  addRepoBrainNote,
  clearRepoBrainNotes,
  getRepoBrain,
  recordCycleLessonsInRepoBrain,
  removeRepoBrainNote,
} from './repo_brain.mjs';
import {
  createManagedWorktree,
  getGitSnapshot,
  inspectWorktreeMergeStatus,
  listAllowedReposInfo,
  listRepoFiles,
  readRepoFile,
  readRepoSlices,
  removeManagedWorktree,
  resolveAllowedRepo,
  sanitizeWorktreeSlug,
  searchRepoCode,
  validateGitRefName,
} from './workspace.mjs';

export const SERVER_INFO = Object.freeze({
  name: 'agy-gemini-orchestrator',
  version: '0.1.0',
});

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const MAX_JSON_POLL_WAIT_SEC = 25;
export const MAX_SSE_POLL_WAIT_SEC = 150;

export const TOOLS = [
  {
    name: 'orchestrator_guide',
    description:
      'Returns the working protocol, allowed repositories, available Antigravity executor models (Neon/Helium), prompt shaping (including literary_l10n parallel fan-out for /traducao and /revisar-traducao), and recent Carbon Loop cycles. Call this first in a new planning chat.',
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
    description:
      'Reads a UTF-8 file slice (up to 800 lines, with line numbers) or a batch of up to 16 multi-file slices from an allowed repository. Secret files (.env, keys) are blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repo name or full path.' },
        path: { type: 'string', description: 'Relative path inside the repo (required unless slices is provided).' },
        start_line: { type: 'integer', description: '1-based start line (default 1).' },
        end_line: { type: 'integer', description: '1-based end line (max 800 lines per call).' },
        slices: {
          type: 'array',
          description: 'Optional batch of up to 16 file slices to read in one MCP call.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative path inside the repo.' },
              start_line: { type: 'integer', description: '1-based start line (default 1).' },
              end_line: { type: 'integer', description: '1-based end line (max 800 lines per slice).' },
            },
            required: ['path'],
          },
        },
      },
      required: ['repo'],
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
      'Submits Carbon’s implementation plan and launches Antigravity to execute it. Leave executor="auto" (or omit executor) to delegate directly to agy-toolkit’s model-router, or choose among the 5 Pareto-optimal engineering tiers: helium-medium (Helium Mid: reads, searches, docs, simple CSS/UI, deterministic agy-vision QA, small 1-2 file fixes), hydrogen-high (Hydrogen High: primary engineering workhorse for multi-file features, parsers/codecs/algorithms, bug fixes, tests, VWF/ETE code, CLI/MCP tools, and ordinary checksum/compaction helpers), helium-xhigh (Helium XHigh: architecture/redesign, inserir-iso / pointer-table reinsertion, /watcher, and wide mechanical sweeps), neon-high (Neon High: first-class engineering Pareto tier for /desempenho, hot-path/algorithmic optimization, transactional MVCC/WAL/crash-recovery, subtle root-cause bug fixing, 1st retry escalation, and fallback /analise), or neon-xhigh (Neon XHigh: ONLY surgical XHigh ceiling — PS1/PS2 recomp, Vulkan/GS/SPU2/shaders, hard concurrency/memory safety like deadlocks/data-races/UB/segfaults, security/OAuth/crypto, /auditoria, and 2nd retry escalation after Helium XHigh or Neon High failure). Literary translation & legacy translation-revision (/traducao, /revisar-traducao, gametrans) cycles use helium-high (general ~88% volume: Steps 1-2, NPCs, UI, VWF shorten), neon-high (key scenes, cross-scene voice review, Stage 3A/3B, Blind A/B, Step 4 votes — routed to literary_l10n), or carbon-high (Localization Bible, Living Glossary, poetry, jokes & homophonic puns), with optional explicit Claude opt-in via opus-high or sonnet-high (cascading on quota exhaustion to neon-high -> helium-high), and authorize collision-free Parallel Subagent Fan-Out (4-8 concurrent shard/blind-judge subagents writing disjoint scratch/l10n_shards/ files with atomic master reduce). All outbound title, plan, acceptance_criteria, and carbon_notes fields sent to Antigravity MUST be written 100% in English (never mix Portuguese and English). When run_analise is enabled (default), the single worker session runs an in-session clean-context /analise subagent (Model="inherit" on non-Carbon workers; model-router routes Carbon/Orchestrator parent /analise to Helium XHigh / Neon High / Neon XHigh), fixing findings inside the session without spawning extra sessions (this single end-of-session /analise limit never restricts mid-session parallel shard/judge subagents during /traducao or /revisar-traducao). When the user’s request or plan has multiple phases or tasks, Carbon MUST execute the entire plan end-to-end in a continuous Plan -> start_cycle -> poll_cycle -> Verify -> submit_review loop in the same turn without stopping after each task to ask permission to continue.',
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
          description: `Executor chosen by Carbon (default "auto" delegates to agy-toolkit model-router). Engineering tasks use ${Object.keys(PARETO_EXECUTOR_ALIASES).join(', ')} (auto, helium-medium, hydrogen-high, helium-xhigh, neon-high, or neon-xhigh). Literary translation / gametrans cycles use helium-high (~88% general scenes/VWF), neon-high (key scenes/cross-scene/Stage 3A-3B/Step 4), carbon-high (Bible/Glossary/poetry/puns), or explicit Claude opt-in (${Object.keys(TRANSLATION_EXECUTOR_ALIASES).join(', ')}; Opus/Sonnet are rejected on non-translation cycles).`,
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Optional reasoning effort combined with executor family and normalized onto Pareto tiers (helium/hydrogen+low/medium -> helium-medium; hydrogen+high/xhigh -> hydrogen-high; helium+high -> helium-high; helium+xhigh -> helium-xhigh; neon+low -> helium-medium; neon+medium -> hydrogen-high; neon+high -> neon-high; neon+xhigh -> neon-xhigh).',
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
        verification_profile: {
          type: 'string',
          enum: [...VALID_VERIFICATION_PROFILES],
          description: 'Closed-loop QA & verification profile: "auto" (default), "recomp_gfx", "game_l10n", "desktop_ui", or "headless_core".',
        },
        visual_targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional specific scenes, menus, dialogs, or UI states that must be captured and visually verified.',
        },
        immutable_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional paths/files locked against modification (Blast-Radius Lock, especially for Neon).',
        },
        context_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional repo-relative files to pre-index in the Pre-Flight Context Pack.',
        },
        enforce_evidence_gate: {
          type: 'boolean',
          description: 'Automatically enforce post-session Evidence Gate (tests after last edit + agy-vision + multimodal visual inspection for visual/L10N profiles) before yielding awaiting_review.',
        },
        use_worktree: {
          type: 'boolean',
          description: 'Create an isolated managed git worktree for this cycle so multiple cycles can execute concurrently on the same repository without locking each other (never auto-deleted before approval).',
        },
        worktree_group: {
          type: 'string',
          description: 'Optional group name for parallel worktree cycles (implicitly enables use_worktree=true).',
        },
        worktree_branch: {
          type: 'string',
          description: 'Optional branch name for the isolated git worktree.',
        },
        wait_mode: {
          type: 'string',
          enum: [...VALID_WAIT_MODES],
          description:
            'Execution wait mode: "detached" (default — Fire-and-Yield, returns immediately so Carbon ends the turn without poll_cycle loops and wakes via AGY Desktop / Bridge when awaiting_review) or "blocking" (classic poll_cycle guidance).',
        },
      },
      required: ['title', 'repo', 'plan'],
    },
  },
  {
    name: 'start_cycles_batch',
    description:
      'Launches 1 to 8 independent Carbon Loop cycles in parallel against isolated managed git worktrees of the same repository (sharing build caches via SCCACHE_DIR/CARGO_TARGET_DIR when applicable). Worktrees are preserved for verification and review and expose merge/conflict status via poll_cycle.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Target repo name or full path from list_repos.' },
        worktree_group: { type: 'string', description: 'Optional batch group identifier (auto-generated if omitted).' },
        auto_start: { type: 'boolean', description: 'Start execution immediately for all batch cycles (default true).' },
        wait_mode: {
          type: 'string',
          enum: [...VALID_WAIT_MODES],
          description:
            'Execution wait mode: "detached" (default — Fire-and-Yield, include all cycle_ids and end turn immediately without polling) or "blocking".',
        },
        tasks: {
          type: 'array',
          description: 'Array of 1..8 independent task specs to execute concurrently in isolated git worktrees.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              plan: { type: 'string' },
              acceptance_criteria: { type: 'array', items: { type: 'string' } },
              executor: { type: 'string' },
              effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
              model_reason: { type: 'string' },
              max_iterations: { type: 'integer' },
              carbon_notes: { type: 'string' },
              run_analise: { type: 'boolean' },
              verification_profile: { type: 'string', enum: [...VALID_VERIFICATION_PROFILES] },
              visual_targets: { type: 'array', items: { type: 'string' } },
              immutable_files: { type: 'array', items: { type: 'string' } },
              context_files: { type: 'array', items: { type: 'string' } },
              enforce_evidence_gate: { type: 'boolean' },
              branch_name: { type: 'string' },
            },
            required: ['title', 'plan'],
          },
        },
      },
      required: ['repo', 'tasks'],
    },
  },
  {
    name: 'poll_cycle',
    description:
      'Waits up to wait_seconds (max 150s over SSE, 25s over JSON) for an active execution round and returns current status, live steps, worktree merge/conflict status (if applicable), and (when complete) Neon/Helium’s summary plus git diff ready for Carbon’s review.',
    inputSchema: {
      type: 'object',
      properties: {
        cycle_id: { type: 'string', description: 'Cycle ID returned by start_cycle or start_cycles_batch.' },
        wait_seconds: { type: 'integer', description: 'Seconds to wait before returning (0-150 on SSE / 0-25 on JSON, default 90 on SSE / 25 on JSON).' },
        since_step: { type: 'integer', description: 'Optional 0-based slice start (pass previous total_steps to receive only new steps).' },
        response_offset: { type: 'integer', description: 'Optional character offset for latest_round.response pagination.' },
        response_max_chars: { type: 'integer', description: 'Optional maximum characters of latest_round.response to return.' },
      },
      required: ['cycle_id'],
    },
  },
  {
    name: 'submit_review',
    description:
      'Submits Carbon’s review of the latest execution round. Displayed live in AGY Toolkit. If verdict="changes_requested" (or alias "fix"/"changes") and auto_fix=true (default), automatically resumes Neon/Helium to fix the issues. `summary` is optional and defaults cleanly by verdict. All outbound summary and feedback fields sent to Antigravity MUST be written 100% in English (never mix Portuguese and English). When verdict="approved" (or alias "ok"/"pass"/"approve") and the user’s plan has remaining tasks/phases, immediately continue the Plan -> start_cycle -> poll_cycle -> Verify -> submit_review loop in the same turn without asking permission to continue.',
    inputSchema: {
      type: 'object',
      properties: {
        cycle_id: { type: 'string', description: 'Cycle ID being reviewed.' },
        verdict: {
          type: 'string',
          enum: ['approved', 'changes_requested', 'rejected', 'ok', 'pass', 'approve', 'fix', 'changes', 'reject'],
          description:
            'Carbon review verdict (canonical: "approved", "changes_requested", "rejected"; compact aliases: "ok"/"pass"/"approve" -> "approved", "fix"/"changes" -> "changes_requested", "reject" -> "rejected").',
        },
        summary: { type: 'string', description: 'Optional short review summary shown in AGY Toolkit (defaults cleanly by verdict).' },
        feedback: { type: 'string', description: 'Detailed required fixes when verdict is changes_requested.' },
        auto_fix: {
          type: 'boolean',
          description: 'Automatically trigger Neon/Helium fix round when changes_requested (default true).',
        },
        wait_mode: {
          type: 'string',
          enum: [...VALID_WAIT_MODES],
          description:
            'Wait mode for follow-up fix/phase launches: "detached" (default — Fire-and-Yield without poll_cycle loops) or "blocking".',
        },
      },
      required: ['cycle_id', 'verdict'],
    },
  },
  {
    name: 'plan_queue',
    description:
      'Manages the autonomous local multi-phase Plan Queue on :4877. Enqueues 1..12 sequential phases in Turn 1 (pre-allocating all cycle_ids upfront, executing Phase 1 immediately with Phases 2..N queued), auto-approving intermediate green phases (Evidence Gate + /analise passed) locally without waking Gemini, and pausing/waking Carbon only on final phase, stop_for_review, failure, or gate gap.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['enqueue', 'status', 'list', 'pause', 'resume', 'cancel'],
          description: 'Action to perform on the local Plan Queue.',
        },
        queue_id: { type: 'string', description: 'Plan Queue ID (pq_...) for status, pause, resume, or cancel.' },
        repo: { type: 'string', description: 'Target repository name or path (required for enqueue; optional filter for list).' },
        title: { type: 'string', description: 'Optional overall title for the multi-phase plan queue.' },
        auto_advance: {
          type: 'boolean',
          description: 'Automatically approve green intermediate phases and launch the next phase locally (default true).',
        },
        use_worktree: {
          type: 'boolean',
          description: 'Execute all sequential phases incrementally on a single shared managed git worktree.',
        },
        worktree_group: { type: 'string', description: 'Optional worktree group name (implicitly enables use_worktree).' },
        worktree_branch: { type: 'string', description: 'Optional branch name for the shared managed worktree.' },
        limit: { type: 'integer', description: 'Maximum queues to return for action="list" (default 25).' },
        phases: {
          type: 'array',
          description: 'Sequential phases (1..12) to execute in order for action="enqueue".',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              plan: { type: 'string' },
              acceptance_criteria: { type: 'array', items: { type: 'string' } },
              executor: { type: 'string' },
              effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
              model_reason: { type: 'string' },
              max_iterations: { type: 'integer' },
              carbon_notes: { type: 'string' },
              run_analise: { type: 'boolean' },
              verification_profile: { type: 'string', enum: [...VALID_VERIFICATION_PROFILES] },
              visual_targets: { type: 'array', items: { type: 'string' } },
              immutable_files: { type: 'array', items: { type: 'string' } },
              context_files: { type: 'array', items: { type: 'string' } },
              enforce_evidence_gate: { type: 'boolean' },
              stop_for_review: {
                type: 'boolean',
                description: 'Pause the queue after this phase completes so Carbon can review before advancing.',
              },
            },
            required: ['title', 'plan'],
          },
        },
      },
      required: ['action'],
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
    description: 'Lists recent Carbon Loop cycles with their plans, statuses, worktree info, and latest Carbon reviews.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Number of cycles to return (default 10, max 30).' },
        cycle_id: { type: 'string', description: 'Optional single cycle_id to return full details for.' },
        worktree_group: { type: 'string', description: 'Optional filter for cycles belonging to a parallel worktree group.' },
        response_offset: { type: 'integer', description: 'Optional character offset for round responses when cycle_id is provided.' },
        response_max_chars: { type: 'integer', description: 'Optional max characters for round responses when cycle_id is provided.' },
      },
    },
  },
  {
    name: 'repo_brain',
    description:
      'Reads, refreshes, or manages persistent per-repository structural & pitfall memory (Repo Brain: stack, toolchain, entrypoints, build/test commands, and learned pitfalls/invariants).',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repo name or full path from list_repos.' },
        action: {
          type: 'string',
          enum: ['get', 'refresh', 'add_note', 'remove_note', 'clear_notes'],
          description: 'Action to perform (default "get").',
        },
        note: { type: 'string', description: 'Concise pitfall, invariant, quality_bar, or command note (for add_note).' },
        kind: {
          type: 'string',
          enum: ['pitfall', 'invariant', 'quality_bar', 'command', 'note'],
          description: 'Note category (default "pitfall").',
        },
        note_id: { type: 'string', description: 'Note ID to remove (for remove_note).' },
      },
      required: ['repo'],
    },
  },
  {
    name: 'drive_status',
    description:
      'Returns Google Drive connection status, active backend (api/local_fs/rclone), account email, storage quota, default folder, active transfers, and watched Colab jobs.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'drive_list',
    description:
      'Lists files and folders in Google Drive (annotating .ipynb and Colab files with isNotebook=true and colabUrl).',
    inputSchema: {
      type: 'object',
      properties: {
        drive_path: { type: 'string', description: 'Optional Drive folder path (e.g. "AGY-Colab/MyGame"). Omit for root or global search with query.' },
        query: { type: 'string', description: 'Optional filename substring filter.' },
        page_size: { type: 'integer', description: 'Max items to return (1-200, default 50).' },
      },
    },
  },
  {
    name: 'drive_upload',
    description:
      'Uploads a file from an allowed repository to Google Drive (chunked 8 MiB resumable upload with in-place PATCH update when overwrite is true). Secret files and symlink escapes are blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Allowed repository name or path.' },
        local_path: { type: 'string', description: 'Relative path of the file inside the repository.' },
        drive_path: { type: 'string', description: 'Optional destination path in Drive (defaults to <defaultFolder>/<repoName>/<fileName>).' },
        overwrite: { type: 'boolean', description: 'Update existing file in place to keep Drive File ID stable for Colab (default true).' },
      },
      required: ['repo', 'local_path'],
    },
  },
  {
    name: 'drive_download',
    description:
      'Downloads a file from Google Drive into an allowed repository with streaming MD5 verification and atomic rename. Optional wait_timeout_sec (0-20s) polls briefly before suggesting colab_watch_job.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Allowed repository name or path.' },
        local_path: { type: 'string', description: 'Relative destination path inside the repository.' },
        file_id: { type: 'string', description: 'Google Drive file ID (provide file_id or drive_path).' },
        drive_path: { type: 'string', description: 'Google Drive file path (provide drive_path or file_id).' },
        wait_timeout_sec: { type: 'integer', description: 'Optional inline poll wait in seconds (clamped 0..20) if file is not ready yet.' },
      },
      required: ['repo', 'local_path'],
    },
  },
  {
    name: 'colab_watch_job',
    description:
      'Registers, lists, or cancels background Colab output watch jobs that automatically download finished Colab archives from Google Drive into an allowed repository.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['watch', 'list', 'cancel'], description: 'Action to perform (default "list").' },
        repo: { type: 'string', description: 'Allowed repository name or path (required for action="watch").' },
        drive_path: { type: 'string', description: 'Drive path of expected Colab output file (for action="watch").' },
        file_id: { type: 'string', description: 'Optional Drive file ID to watch instead of drive_path.' },
        local_path: { type: 'string', description: 'Relative destination path inside the repository (required for action="watch").' },
        notebook_url: { type: 'string', description: 'Optional Colab notebook URL for tracking.' },
        cycle_id: { type: 'string', description: 'Optional associated Carbon Loop cycle ID.' },
        job_id: { type: 'string', description: 'Job ID to cancel (required for action="cancel").' },
        only_newer: { type: 'boolean', description: 'If true, only ingest file updates with modifiedTime >= watch start time.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'nb3_queue_status',
    description:
      'Returns native NB3 (Nano Banana 3) image generation queue status, active items, quota/pause window, legacy RODAR.bat lock status, and recent batches.',
    inputSchema: {
      type: 'object',
      properties: {
        batch_id: { type: 'string', description: 'Optional batch ID filter for listed items.' },
        status: { type: 'string', description: 'Optional item status filter (queued|running|validating|completed|failed|cancelled|paused).' },
        repo: { type: 'string', description: 'Optional repository filter.' },
        limit: { type: 'integer', description: 'Max items to include when filtering (default 50).' },
      },
    },
  },
  {
    name: 'nb3_queue_add',
    description:
      'Dynamically enqueues one image or a batch of images to the native NB3 (Nano Banana 3) queue without opening RODAR.bat, delivering verified outputs and waking the originating session on completion.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Allowed repository name or path.' },
        input_path: { type: 'string', description: 'Relative path of reference input image inside the repo (for single-item enqueue).' },
        dest_path: { type: 'string', description: 'Relative destination path inside the repo (optional; defaults to work/nb3_output/<file>).' },
        dest_dir: { type: 'string', description: 'Optional relative destination directory for batch delivery & manifest.' },
        prompt: { type: 'string', description: 'NB3 generation/edit prompt (required for single-item enqueue).' },
        aspect_ratio: { type: 'string', description: 'Output aspect ratio (auto|1:1|16:9|4:3|3:2|2:3|9:16|21:9).' },
        resolution: { type: 'string', description: 'Target resolution (1K|2K|4K|highest).' },
        model: { type: 'string', description: 'Executor model (default gemini-helium-low).' },
        mode: { type: 'string', description: 'Prompt/processing mode (generic|retrato|titulo|pedaco|cena|lateral|icones).' },
        priority: { type: 'integer', description: 'Priority 0..10 (higher runs first, default 5).' },
        batch_id: { type: 'string', description: 'Optional existing or custom batch ID to append items to.' },
        label: { type: 'string', description: 'Human-readable label for the batch or item.' },
        notify_on: { type: 'string', enum: ['batch', 'item', 'both'], description: 'When to emit delivery wakeups (default "batch").' },
        source_tab_label: { type: 'string', description: 'Optional AGY Desktop Gemini tab label to wake upon delivery.' },
        source_chat_id: { type: 'string', description: 'Optional Gemini Web chat ID for session wakeup matching.' },
        source_conversation_id: { type: 'string', description: 'Optional Antigravity conversation ID to wake/resume.' },
        wake_mode: { type: 'string', enum: ['inbox', 'resume_session', 'none'], description: 'Session wakeup strategy (default "resume_session" if source_conversation_id is set, else "inbox").' },
        items: {
          type: 'array',
          description: 'Optional array of item specs for batch enqueueing (each with input_path, prompt, optional dest_path, aspect_ratio, resolution, priority, label).',
          items: { type: 'object' },
        },
      },
    },
  },
  {
    name: 'nb3_queue_manage',
    description:
      'Dynamically manages the native NB3 queue: list, remove, cancel, reorder, pause, resume, retry, set_concurrency, import_legacy (read-only sync from _gemini/fila.json), or supersede_legacy (requires confirm=true to stop RODAR.bat/rodar.py).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'remove', 'cancel', 'reorder', 'pause', 'resume', 'retry', 'set_concurrency', 'import_legacy', 'supersede_legacy'],
          description: 'Management action to perform.',
        },
        item_id: { type: 'string', description: 'Target NB3 queue item ID.' },
        batch_id: { type: 'string', description: 'Target NB3 batch ID.' },
        new_index: { type: 'integer', description: 'Target 0-based queue index for action="reorder".' },
        ordered_ids: { type: 'array', items: { type: 'string' }, description: 'Explicit item ID order for action="reorder".' },
        direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'], description: 'Relative move direction for action="reorder".' },
        concurrency: { type: 'integer', description: 'Worker concurrency 1..8 for action="set_concurrency".' },
        reason: { type: 'string', description: 'Optional reason for action="pause".' },
        confirm: { type: 'boolean', description: 'Must be true for action="supersede_legacy".' },
        legacy_dir: { type: 'string', description: 'Optional legacy _gemini directory override.' },
        status: { type: 'string', description: 'Optional status filter for action="list".' },
        repo: { type: 'string', description: 'Optional repo filter for action="list".' },
        limit: { type: 'integer', description: 'Max items for action="list".' },
      },
      required: ['action'],
    },
  },
];

function okJson(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj) }],
    structuredContent: obj,
  };
}

function sliceResponseText(text, responseOffset, responseMaxChars) {
  const raw = String(text ?? '');
  const hasOffset = responseOffset !== undefined && responseOffset !== null && Number.isFinite(Number(responseOffset));
  const hasMax = responseMaxChars !== undefined && responseMaxChars !== null && Number.isFinite(Number(responseMaxChars));
  if (!hasOffset && !hasMax) {
    return { response: raw, sliced: false, totalChars: raw.length, offset: 0, nextOffset: null };
  }
  const start = hasOffset ? Math.max(0, Math.trunc(Number(responseOffset))) : 0;
  const maxLen = hasMax ? Math.max(0, Math.trunc(Number(responseMaxChars))) : Math.max(0, raw.length - start);
  const sliced = raw.slice(start, start + maxLen);
  const end = start + sliced.length;
  return {
    response: sliced,
    sliced: true,
    totalChars: raw.length,
    offset: start,
    nextOffset: sliced.length > 0 && end < raw.length ? end : null,
  };
}

function errText(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: String(message) }],
  };
}

const VERDICT_ALIAS_MAP = Object.freeze(
  Object.assign(Object.create(null), {
    approved: 'approved',
    ok: 'approved',
    pass: 'approved',
    approve: 'approved',
    changes_requested: 'changes_requested',
    fix: 'changes_requested',
    changes: 'changes_requested',
    rejected: 'rejected',
    reject: 'rejected',
  }),
);

export function normalizeReviewVerdict(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return Object.hasOwn(VERDICT_ALIAS_MAP, key) ? VERDICT_ALIAS_MAP[key] : key;
}

export function defaultReviewSummary(verdict) {
  switch (verdict) {
    case 'approved':
      return 'Approved.';
    case 'changes_requested':
      return 'Changes requested.';
    case 'rejected':
      return 'Rejected.';
    default:
      return '';
  }
}

const APPROVED_CYCLE_NEXT_ACTION =
  'Cycle approved and complete. If the user plan or roadmap has remaining tasks/phases, dispatch the next phase via start_cycle(wait_mode="detached") (or enqueue remaining sequential phases via plan_queue(action="enqueue", ...)) and yield immediately without polling so AGY Desktop / AGY Carbon Bridge wakes you when ready; yield your final summary once the entire plan is finished, and ensure your final user-facing reply follows user_response_style_policy (humanized, natural, well-detailed, low-jargon in the user\'s language, explicitly covering what was done, what was fixed, what was not done/fixed and why, what needs another session to inspect, and all modified/created files; dense technical report only on explicit demand).';

export function summarizeCycleForPoll(
  cycle,
  running,
  {
    blockedStreak = 0,
    acceptsSse = false,
    buildQueue = undefined,
    worktreeStatus = null,
    sinceStep = undefined,
    responseOffset = undefined,
    responseMaxChars = undefined,
  } = {},
) {
  const latest = cycle.rounds[cycle.rounds.length - 1] || null;
  const isExecuting = Boolean(running) && (!cycle.status || cycle.status === 'executing');
  const queueSnap = buildQueue === undefined ? readBuildQueueSnapshot() : buildQueue;
  const queueBlocked = isExecuting && isBuildQueueBlockedByOtherRepo(queueSnap, cycle, running);
  const consecutiveBlocked = queueBlocked ? Math.max(0, Number(blockedStreak) || 0) : 0;

  let nextAction = running
    ? `Execution still running. Call poll_cycle again (wait_seconds=${acceptsSse ? 90 : MAX_JSON_POLL_WAIT_SEC}) until status becomes "awaiting_review".`
    : cycle.status === 'awaiting_review'
      ? 'Review the executor response and git diff below, then call submit_review(verdict="approved"|"changes_requested", summary=..., feedback=...).'
      : cycle.status === 'approved'
        ? APPROVED_CYCLE_NEXT_ACTION
        : cycle.status === 'paused'
          ? 'Cycle is paused (user paused or reached max_iterations). Inform the user.'
          : cycle.status === 'stopped'
            ? 'Cycle was stopped.'
            : 'Inspect error and decide next step.';

  if (isExecuting && queueBlocked && consecutiveBlocked >= 3) {
    nextAction =
      'Build queue has been blocked by another repository for multiple consecutive polls. Stop polling in this turn and notify the user before burning the 120 tool-call budget.';
  } else if (cycle.status === 'awaiting_review' && latest?.verification && !latest.verification.passed) {
    const missing =
      Array.isArray(latest.verification.missingEvidence) && latest.verification.missingEvidence.length
        ? latest.verification.missingEvidence.join(' | ')
        : 'verification incomplete';
    nextAction = `[EVIDENCE GAP (${latest.verification.profile || cycle.verificationProfile || 'unknown'}): ${missing}] ${nextAction}`;
  }

  return {
    cycle_id: cycle.id,
    title: cycle.title,
    repo: cycle.repoName,
    ...(cycle.worktreePath
      ? {
          worktree_path: cycle.worktreePath,
          worktree_branch: cycle.worktreeBranch || null,
          worktree_group: cycle.worktreeGroup || null,
          ...(worktreeStatus || latest?.worktreeStatus
            ? { worktree_status: worktreeStatus || latest?.worktreeStatus }
            : {}),
        }
      : {}),
    ...(cycle.planQueueId
      ? {
          plan_queue_id: cycle.planQueueId,
          plan_queue_index: cycle.planQueueIndex ?? null,
          plan_queue_total: cycle.planQueueTotal ?? null,
        }
      : {}),
    status: cycle.status,
    running,
    iteration: cycle.iteration,
    max_iterations: cycle.maxIterations,
    executor_model: cycle.executorModel,
    verification_profile: cycle.verificationProfile || null,
    prompt_profile: cycle.promptProfile || null,
    conversation_id: cycle.conversationId,
    next_action: nextAction,
    queue_blocked_by_other_repo: queueBlocked,
    queue_blocked_consecutive_polls: consecutiveBlocked,
    ...(queueSnap ? { build_queue: queueSnap } : {}),
    latest_round: latest
      ? (() => {
          const allSteps = Array.isArray(latest.liveSteps) ? latest.liveSteps : [];
          const totalSteps = Math.max(allSteps.length, Number(latest.totalSteps) || 0);
          const evicted = totalSteps - allSteps.length;
          const hasSinceStep = sinceStep !== undefined && sinceStep !== null && Number.isFinite(Number(sinceStep));
          const sinceIdx = hasSinceStep ? Math.max(0, Math.trunc(Number(sinceStep))) : 0;
          const liveSteps = hasSinceStep ? allSteps.slice(Math.max(0, sinceIdx - evicted)) : allSteps;
          const resp = sliceResponseText(latest.response, responseOffset, responseMaxChars);
          return {
            iteration: latest.iteration,
            kind: latest.kind,
            conversation_id: latest.conversationId || null,
            status: latest.status,
            duration_ms: latest.durationMs,
            live_steps: liveSteps,
            total_steps: totalSteps,
            ...(hasSinceStep ? { since_step: sinceIdx } : {}),
            response: resp.response,
            ...(resp.sliced
              ? {
                  response_offset: resp.offset,
                  response_total_chars: resp.totalChars,
                  response_next_offset: resp.nextOffset,
                }
              : {}),
            git_status: latest.gitStatus,
            diff_stat: latest.diffStat,
            diff_preview: latest.diffPreview,
            usage: latest.usage || null,
            error: latest.error,
            analise: latest.analise || null,
            verification: latest.verification || null,
            review: latest.review,
          };
        })()
      : null,
  };
}

export function createMcpDispatcher({
  config,
  store,
  executor,
  readOnly = false,
  allowDrive = false,
  driveService = null,
  nb3Service = null,
  planQueueService = null,
}) {
  const blockedPollStreaks = new Map(); // cycleId -> consecutive poll count
  let ownedDriveService = null;
  let ownedNb3Service = null;
  let ownedPlanQueueService = null;
  const getDriveService = () => {
    if (driveService) return driveService;
    if (!ownedDriveService) {
      ownedDriveService = createDriveService({
        dataDir: store?.dataDir,
        config,
      });
    }
    return ownedDriveService;
  };
  const getNb3Service = () => {
    if (nb3Service) return nb3Service;
    if (!ownedNb3Service) {
      ownedNb3Service = createNb3QueueService({
        dataDir: store?.dataDir,
        config,
        getAllowedRepos: () => resolveLiveAllowedRepos(config),
      });
    }
    return ownedNb3Service;
  };
  const getPlanQueueService = () => {
    if (planQueueService) return planQueueService;
    if (!ownedPlanQueueService) {
      ownedPlanQueueService = createPlanQueueService({
        dataDir: store?.dataDir,
        config,
        store,
        executor,
      });
      if (!readOnly) {
        ownedPlanQueueService.start();
      }
    }
    return ownedPlanQueueService;
  };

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
          const recentQueues = getPlanQueueService()
            .listQueues({ limit: 5 })
            .map((q) => ({
              queue_id: q.id,
              title: q.title,
              repo: q.repoName,
              status: q.status,
              progress: `${q.completedPhases}/${q.totalPhases}`,
              active_cycle_id: q.activeCycleId,
            }));
          return okJson({
            workflow: [
              '1. Inspect the codebase using repo_brain (cached stack/entrypoints/build-test commands/learned pitfalls), list_files, read_file, search_code, and git_diff.',
              '2. Leave executor="auto" (recommended — delegates directly to agy-toolkit model-router) or pick from the 5 engineering Pareto tiers: helium-medium (Helium Mid + agy-vision QA), hydrogen-high (Hydrogen High main coding workhorse), helium-xhigh (Helium XHigh architecture/inserir-iso/watcher), neon-high (Neon High /desempenho/MVCC-WAL/root-cause/1st retry), or neon-xhigh (Neon XHigh surgical ceiling + 2nd retry). Literary translation / gametrans cycles use helium-high (~88% general scenes), neon-high (key scenes/cross-scene/Stage 3A-3B/Step 4), carbon-high (Bible/Glossary/poetry/puns), or explicit Claude opt-in opus-high / sonnet-high.',
              '3. Formulate a crisp implementation plan: batch >=2 independent changes or minor fixes on the same repository into unified-build cycles/phases sharing 1 unified build & test loop (never dispatch N separate full-build cycles per minor fix). For multi-phase plans/roadmaps (2..12 sequential phases), prefer plan_queue(action="enqueue", repo, title, phases=[...]) in Turn 1 so the local :4877 daemon executes and gates all phases autonomously; for single or unified multi-item tasks, call start_cycle(title, repo, plan, acceptance_criteria, executor, model_reason, wait_mode="detached").',
              '4. DETACHED FIRE-AND-YIELD: After start_cycle, start_cycles_batch, or plan_queue(action="enqueue"), do NOT loop on poll_cycle in the same turn. Include all returned cycle_ids in your reply and end your turn immediately — Antigravity executes asynchronously with no wall-clock limit and AGY Desktop / AGY Carbon Bridge wakes you in a fresh turn once status reaches "awaiting_review" (or call poll_cycle with wait_seconds=0 only for an instant non-blocking snapshot).',
              '5. When woken for review, inspect the executor summary, latest_round.analise report, and git diff carefully, then call submit_review(cycle_id, verdict="approved"|"changes_requested", summary, feedback).',
              '6. If verdict="changes_requested", auto_fix dispatches the fix round in detached mode; include cycle_id and end your turn immediately so Bridge/Desktop wakes you when the fix completes.',
              '7. AUTONOMOUS FULL-PLAN LOOP (DETACHED & LOCAL QUEUE): Prefer plan_queue(action="enqueue", ...) so intermediate green phases (Evidence Gate + /analise passed) auto-approve and advance locally on :4877 with zero Gemini turn overhead, waking Carbon only on final review, stop_for_review, failure, or gate gap. When advancing manually after approval, dispatch the next phase via start_cycle(wait_mode="detached") and yield immediately without polling.',
              '8. HUMANIZED FINAL USER REPORT: When reporting back to the user (in the user\'s language), write in a humanized, accessible, well-detailed tone without heavy technical jargon, explicitly covering: what was done, what was fixed, what was not done/fixed, what needs another session to inspect, and all modified/created files (provide a dense technical report only if requested on demand).',
            ],
            detached_execution_policy:
              'Decoupled Fire-and-Yield Planning & Unbounded Antigravity Execution: Carbon stays strictly in Planning & Final Audit mode with zero poll_cycle busy-wait loops inside Gemini turns. Default wait_mode is "detached" (override with wait_mode="blocking" only when explicitly required). Antigravity sessions run with no wall-clock limit (maxWallTimeoutSec=0) and no inactivity kill while RUN_STATE_RUNNING (idleTimeoutSec=0), guarded by multi-signal liveness (transcript.jsonl + transcript_full.jsonl + child subagents + fila-build + Colab watch + NB3 queue) and non-destructive stall notices (stallWarnSec=900s). For multi-phase roadmaps (2..12 sequential phases), enqueue all phases upfront via plan_queue(action="enqueue", ...) so the local :4877 daemon auto-advances green phases without burning Gemini turns and wakes Carbon only on final review or blockers.',
            analise_policy:
              'Single worker session policy: when auto_analise is enabled (default true), the worker session invokes ONE clean-context research subagent via invoke_subagent(TypeName="research", Model="inherit", Role="Clean Code Reviewer") — while agy-toolkit model-router automatically routes any Carbon/Orchestrator parent /analise to Helium XHigh / Neon High / Neon XHigh so Carbon quota is never burned reading diffs, and fallback ANALISE_MODEL uses Neon High (gemini-4-neon-high) — enforcing the Craft, SOTA & Optimization Bar ("Would the user have to ask to redo this?", rejecting low-craft shortcut:/ponytail: excuses without proven limits), fixing all confirmed findings inside that same session (single anti-loop pass), and re-running tests synchronously (1 CreateConversation per round). This single end-of-session /analise subagent rule applies strictly to the final code/diff review and never restricts parallel shard or blind-judge subagents during /traducao or /revisar-traducao execution.',
            outbound_prompt_language_policy:
              'All outbound prompts, titles, plans, acceptance_criteria, carbon_notes, and review feedback sent to Antigravity MUST be written 100% in English — never mix Portuguese and English.',
            user_response_style_policy:
              'Two-layer communication contract: (1) Machine-to-machine (Orchestrator <-> Antigravity worker) is strictly 100% technical English for maximum engineering precision. (2) User-facing replies (Carbon -> User, written in the user\'s language once the plan finishes or hits a real blocker) MUST be humanized, natural, well-detailed, and free of unnecessary technical jargon — explicitly covering: (a) what was done, (b) what was fixed, (c) what was NOT done or could not be fixed (and why), (d) what needs another dedicated session to inspect, and (e) every modified/created file explicitly marked/listed. Emit a dense low-level technical report to the user ONLY when explicitly requested on demand (e.g., to hand off to another agent/session).',
            prompt_shaping_policy:
              'Model-tailored prompt shaping across 4 distinct profiles plus the implicit Max-Quality & Optimization Contract (Anti-MVP, buildMaxQualityDirectiveBlock, injected into all implementation and fix prompts): Helium engineering workers (helium-medium, helium-xhigh) receive strict_guided directives (deterministic sequential execution, 1-to-1 acceptance mapping, mandatory edge-case matrix, zero stubs/TODOs); Hydrogen workers receive structured_workhorse directives (pre-edit cross-file contract/caller/export check, complete end-to-end wiring with zero orphan helpers, convention discipline, unit + cross-module integration tests); Neon workers on non-translation engineering cycles receive goal_guardrailed directives (invariant preservation, Blast-Radius Lock, immutable_files enforcement, no speculative refactors, equivalence-proved optimizations); helium-high, neon-high (when translation/revision or game_l10n), Claude (opus/sonnet), and Carbon translation/revision cycles (/traducao and /revisar-traducao) receive literary_l10n directives (Bible/Glossary voice, natural prose, VWF width limits, zero untranslated residue, Blast-Radius Lock, and authorized collision-free Parallel Subagent Fan-Out across 4-8 concurrent shard/blind-judge subagents writing disjoint scratch/l10n_shards/ outputs with atomic master reduce).',
            verification_profiles_policy:
              'Generalist closed-loop QA profiles (auto-detected or explicitly set via verification_profile): recomp_gfx (up to 4 internal visual passes: build/test -> --qa-dump/game_smoke -> agy-vision VIS_*/AUD_* -> Helium Medium Visual QA Inspector), game_l10n (up to 4 internal passes: build/pack -> capture -> agy-vision/insert_qa_vision 7 L10N_* rules -> Visual QA Inspector for box overflow/untranslated .SF2/.TSF/alpha), desktop_ui (real UI state captures -> img_inspect/contact sheet -> Visual QA Inspector), headless_core (edge-case regression tests + synchronous build/test strictly after last edit).',
            fast_unified_build_policy:
              'Mandatory Fast & Unified Build Discipline across all code/build repositories: (1) Warm cache & fast test builds — NEVER wipe precompiled dependency caches (deps) between rounds; when a clean repo tree is required, point CARGO_TARGET_DIR (or external build dir) to %TEMP%\\<repo>_cargo_target; keep external crate debug symbols disabled ([profile.dev.package."*"] debug = false, [profile.dev] debug = "line-tables-only"), use lld-link with multi-core jobs (-j 6..8), skip unchanged nested build.rs sub-crates via source-hash stamps, and use a fast-release profile (lto = false, codegen-units = 32, incremental = true) for intermediate/test builds, reserving full lto = "fat"/"thin" + codegen-units = 1 strictly for final release packaging. (2) Unified multi-change batching — Carbon MUST batch >=2 changes/fixes on the same repository into unified-build cycles or parallel edit phases sharing 1 unified build (N edits -> 1 unified build & test -> 1 unified fix pass for test + /analise findings -> 1 final unified verification build) rather than dispatching separate full builds per item.',
            evidence_gate_policy:
              'Post-session Evidence Gate (auto_evidence_gate_default / enforce_evidence_gate): checks immutable_files violations, build/test execution after the last non-scratch repository edit, agy-vision audit (recomp_gfx & game_l10n), and multimodal visual inspection (recomp_gfx, game_l10n & desktop_ui). When enforced and incomplete (with retries and max_iterations remaining), automatically dispatches one fix round before yielding awaiting_review.',
            repo_brain_policy:
              'Incremental Repo Brain (repo_brain tool): caches per-repo stack, toolchain, modules/crates, entrypoints, canonical build/test commands, and learned quality_bar/pitfalls/invariants (quality_bar shares priority rank 2 with invariant and is automatically harvested from anti-shortcut/quality lessons in changes_requested reviews and /analise fixes), injected at Turn 0 into start_cycle prompts.',
            autonomous_loop_policy:
              'Decoupled Fire-and-Yield & Local Plan Queue autonomous execution: for multi-phase roadmaps (2..12 sequential phases), enqueue all phases upfront in Turn 1 via plan_queue(action="enqueue", ...) so the local :4877 daemon executes, verifies, auto-approves green intermediate phases, and advances sequentially without burning Gemini turns, waking Carbon only on final review, stop_for_review, failure, or gate gap. For single tasks or manual next-phase dispatch after submit_review(verdict="approved"), call start_cycle(wait_mode="detached"), include cycle_id in your reply, and end the turn immediately without polling.',
            model_selection_policy: {
              auto:
                'Model Router (default) — automatically classifies the cycle title + plan using agy-toolkit/model-router empirical rules (AGY-EVAL-2026 + CJK-BENCH-12).',
              'helium-medium':
                'Helium Mid — reads, searches, docs, log summaries, simple CSS/UI, screenshot visual QA, deterministic agy-vision QA, and trivial fixes (1-2 files).',
              'hydrogen-high':
                'Hydrogen High — primary engineering workhorse: multi-file features, algorithms/parsers/codecs, bug fixes, unit/integration tests, VWF/ETE code, CLI/MCP tools, refactors, and ordinary checksum/compaction/atomic-write helpers.',
              'helium-xhigh':
                'Helium XHigh — high parallel tool throughput for architecture/redesign blueprints, inserir-iso / pointer-table reinsertion, /watcher objective checklist verification, and wide mechanical sweeps.',
              'neon-high':
                'Neon High — first-class engineering Pareto tier (#1 perf/algorithmic speedup, concise MVCC/WAL, blind bug detection at high effort): /desempenho, hot-path optimization, transactional MVCC/WAL/crash-recovery, subtle root-cause debugging, 1st retry escalation, and fallback /analise (also literary key scenes/cross-scene voice review/Stage 3A-3B/Step 4).',
              'neon-xhigh':
                'Neon XHigh — ONLY surgical XHigh ceiling (PS1/PS2 recomp, Vulkan/SPIR-V/GLSL/HLSL/WGSL shaders, hard concurrency/memory safety like deadlocks/data-races/lock-free/UB/segfaults, security/OAuth/JWT/crypto, full-repo /auditoria, and 2nd retry escalation after Helium XHigh or Neon High failure).',
            },
            recommended_executors: {
              auto: PARETO_EXECUTOR_ALIASES.auto,
              'helium-medium': PARETO_EXECUTOR_ALIASES['helium-medium'],
              'hydrogen-high': PARETO_EXECUTOR_ALIASES['hydrogen-high'],
              'helium-xhigh': PARETO_EXECUTOR_ALIASES['helium-xhigh'],
              'neon-high': PARETO_EXECUTOR_ALIASES['neon-high'],
              'neon-xhigh': PARETO_EXECUTOR_ALIASES['neon-xhigh'],
            },
            translation_executors: {
              policy:
                'Benchmarked 3-tier Gemini literary translation & legacy revision (/traducao, /revisar-traducao) ladder by default: helium-high (~88% general scenes & VWF shorten at half cost), neon-high (key scenes, cross-scene voice review, Stage 3A/3B, Blind A/B, Step 4 votes — routed to literary_l10n), and carbon-high (Localization Bible, Living Glossary, poetry, jokes & homophonic puns). Opus and Sonnet remain explicit opt-ins exclusively for translation cycles (rejected on non-translation tasks).',
              parallel_fan_out_policy:
                'AUTHORIZED & RECOMMENDED for /traducao and /revisar-traducao batches (>= 4 scenes or >= 40 lines): spawn 4-8 concurrent subagents per wave via Map (TypeName="self", Workspace="share" writing disjoint scratch/l10n_shards/shard_<NN>.json files) -> Parallel Blind Stage 3A/3B & Monotonic A/B Judge (TypeName="research", clean context) -> Atomic Master Reduce (master merges winning shards and runs 1 unified deterministic verification). Code compilation tasks remain single-writer.',
              'helium-high': `${TRANSLATION_EXECUTOR_ALIASES['helium-high']} — General literary translation (~88%: Steps 1-2, NPCs, sidequests, UI, vwf_shorten_overflows).`,
              'neon-high': `${TRANSLATION_EXECUTOR_ALIASES['neon-high']} — Key scenes, global cross-scene voice review, Stage 3A/3B, Blind A/B, and Step 4 votes.`,
              'carbon-high': `${TRANSLATION_EXECUTOR_ALIASES['carbon-high']} — Localization Bible, Living Glossary (1x high-impact bootstrap), poetry, jokes, and homophonic puns/wordplay.`,
              'opus-high': `${TRANSLATION_EXECUTOR_ALIASES['opus-high']} — Explicit Claude opt-in for Bible, Glossary, and key literary scenes.`,
              'sonnet-high': `${TRANSLATION_EXECUTOR_ALIASES['sonnet-high']} — Explicit Claude opt-in for batch scene translation.`,
              quota_fallback_chain:
                'claude-opus-5-5-* -> claude-sonnet-5-5-high -> gemini-4-neon-high -> gemini-helium-high (in-session /analise inherits active worker session model/effort via Model="inherit").',
              aliases: TRANSLATION_EXECUTOR_ALIASES,
            },
            default_executor: liveDefaults.defaultExecutor,
            executor_aliases: PARETO_EXECUTOR_ALIASES,
            auto_analise_default: liveDefaults.autoAnalise,
            auto_evidence_gate_default: liveDefaults.autoEvidenceGate,
            gold_quality_mode_default: liveDefaults.goldQualityMode,
            auto_clean_policy_default: liveDefaults.autoCleanPolicy,
            max_iterations_default: liveDefaults.maxIterations,
            default_wait_mode: liveDefaults.defaultWaitMode,
            allowed_repos: repos,
            recent_cycles: recent,
            recent_plan_queues: recentQueues,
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
          if (Array.isArray(args.slices)) {
            return okJson(readRepoSlices(repo, args.slices));
          }
          if (!args.path) {
            return errText('Either "path" or "slices" is required.');
          }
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
          const baseRepo = resolveAllowedRepo(args.repo, resolveLiveAllowedRepos(config));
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

          const requestedWtGroup = String(args.worktree_group || '').trim();
          const wantWorktree = Boolean(args.use_worktree) || Boolean(requestedWtGroup);
          let wtInfo = null;
          if (wantWorktree) {
            wtInfo = await createManagedWorktree(baseRepo, {
              dataDir: store?.dataDir,
              worktreeGroup: requestedWtGroup,
              branchName: args.worktree_branch || '',
            });
          }
          const targetRepo = wtInfo ? wtInfo.worktreePath : baseRepo;

          if (args.auto_start !== false) {
            const busyOwner = executor.getRepoLockOwner(baseRepo, wtInfo?.worktreePath || '');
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
          const requestedVerificationProfile = args.verification_profile || 'auto';
          let verificationProfile = resolveVerificationProfile({
            verificationProfile: requestedVerificationProfile,
            repo: targetRepo,
            repoName: path.basename(baseRepo),
            title,
            plan,
            acceptanceCriteria: args.acceptance_criteria,
          });
          if (
            !liveDefaults.enableVisualQaLoop &&
            String(requestedVerificationProfile).trim().toLowerCase() === 'auto' &&
            verificationProfile !== 'headless_core'
          ) {
            verificationProfile = 'headless_core';
          }
          const promptProfile = resolvePromptProfile(executorModel, { title, plan, verificationProfile }).mode;
          const enforceEvidenceGate =
            args.enforce_evidence_gate === undefined
              ? liveDefaults.autoEvidenceGate
              : Boolean(args.enforce_evidence_gate);
          const cycle = store.createCycle({
            title,
            repo: targetRepo,
            baseRepo,
            worktreePath: wtInfo?.worktreePath || '',
            worktreeBranch: wtInfo?.branchName || '',
            worktreeGroup: wtInfo?.worktreeGroup || '',
            plan,
            acceptanceCriteria: args.acceptance_criteria,
            executorModel,
            maxIterations,
            carbonNotes: combinedNotes,
            autoAnalise,
            verificationProfile,
            requestedVerificationProfile,
            promptProfile,
            visualTargets: args.visual_targets,
            immutableFiles: args.immutable_files,
            contextFiles: args.context_files,
            enforceEvidenceGate,
          });

          let launch = { started: false };
          if (args.auto_start !== false) {
            launch = executor.startImplementation(cycle.id);
          }

          const waitMode = normalizeWaitMode(args.wait_mode || liveDefaults.defaultWaitMode, 'detached');
          const startNextAction = !launch.started
            ? 'Cycle saved as planned.'
            : waitMode === 'detached'
              ? `DETACHED FIRE-AND-YIELD MODE: Antigravity is executing cycle ${cycle.id} asynchronously with no wall-clock limit. Do NOT loop on poll_cycle in this turn — include cycle_id ${cycle.id} in your reply to the user and end your turn immediately; AGY Desktop / AGY Carbon Bridge will wake you in a fresh turn once status reaches "awaiting_review" (or call poll_cycle with wait_seconds=0 only for an instant non-blocking snapshot).`
              : 'Call poll_cycle(cycle_id, wait_seconds=90) to track Neon/Helium execution.';

          return okJson({
            cycle_id: cycle.id,
            status: store.getCycle(cycle.id).status,
            executor_model: executorModel,
            verification_profile: verificationProfile,
            prompt_profile: promptProfile,
            enforce_evidence_gate: enforceEvidenceGate,
            auto_analise: autoAnalise,
            max_iterations: maxIterations,
            wait_mode: waitMode,
            ...(wtInfo
              ? {
                  worktree_path: wtInfo.worktreePath,
                  worktree_branch: wtInfo.branchName,
                  worktree_group: wtInfo.worktreeGroup,
                }
              : {}),
            started: launch.started,
            next_action: startNextAction,
          });
        }

        case 'start_cycles_batch': {
          if (readOnly) {
            return errText('start_cycles_batch is only available on the running HTTP server (`node src/cli.mjs serve`), not in local stdio inspection mode.');
          }
          const tasks = Array.isArray(args.tasks) ? args.tasks : [];
          if (tasks.length === 0) return errText('tasks must be a non-empty array of 1..8 items.');
          if (tasks.length > 8) return errText(`Too many batch tasks (${tasks.length}); maximum is 8.`);
          const liveDefaults = resolveLiveCycleDefaults(config);
          const baseRepo = resolveAllowedRepo(args.repo, resolveLiveAllowedRepos(config));
          const groupId = String(args.worktree_group || `wtg_${Date.now().toString(36)}`).trim();
          const autoStart = args.auto_start !== false;

          // Pre-validate all task payloads, model routing, and explicit branch names before creating any worktree
          const validatedTasks = [];
          const seenBranches = new Set();
          for (let i = 0; i < tasks.length; i++) {
            const t = tasks[i];
            if (!t || typeof t !== 'object') return errText(`tasks[${i}] must be an object.`);
            const title = String(t.title || '').trim();
            if (!title) return errText(`tasks[${i}].title is required.`);
            const plan = String(t.plan || '').trim();
            if (!plan) return errText(`tasks[${i}].plan is required.`);
            const explicitBranch = String(t.branch_name || '').trim();
            if (explicitBranch) {
              validateGitRefName(explicitBranch, 'branchName');
              const bKey = explicitBranch.toLowerCase();
              if (seenBranches.has(bKey)) {
                return errText(`Duplicate branch_name "${explicitBranch}" in start_cycles_batch.`);
              }
              seenBranches.add(bKey);
            }
            const effectiveExecArg = t.executor || liveDefaults.defaultExecutor || 'auto';
            const autoRouted =
              !t.effort && ['auto', 'model-router', 'router'].includes(String(effectiveExecArg).trim().toLowerCase())
                ? classifyCycleWithModelRouter({ title, plan })
                : null;
            const executorModel = autoRouted
              ? autoRouted.modelId
              : resolveCycleExecutorModel({
                  executor: t.executor,
                  effort: t.effort || '',
                  defaultExecutor: liveDefaults.defaultExecutor,
                  title,
                  plan,
                });
            validatedTasks.push({ t, title, plan, explicitBranch, autoRouted, executorModel });
          }

          // Create worktrees sequentially to avoid .git admin index lock races; roll back cleanly on mid-batch failure
          const prepared = [];
          const createdWorktrees = [];
          try {
            for (const item of validatedTasks) {
              const { t, title, plan, explicitBranch, autoRouted, executorModel } = item;
              const maxIterations = Math.max(
                1,
                Math.min(5, Number(t.max_iterations ?? liveDefaults.maxIterations) || liveDefaults.maxIterations),
              );
              const wtInfo = await createManagedWorktree(baseRepo, {
                dataDir: store?.dataDir,
                worktreeGroup: groupId,
                branchName: explicitBranch,
              });
              createdWorktrees.push(wtInfo);
              const modelReason =
                String(t.model_reason || '').trim() ||
                (autoRouted?.reasons?.length ? `model-router: ${autoRouted.reasons.join('; ')}` : '');
              const combinedNotes = [
                modelReason ? `Model choice (${executorModel}): ${modelReason}` : '',
                String(t.carbon_notes || '').trim(),
              ]
                .filter(Boolean)
                .join('\n');
              const autoAnalise = t.run_analise === undefined ? liveDefaults.autoAnalise : Boolean(t.run_analise);
              const requestedVerificationProfile = t.verification_profile || 'auto';
              let verificationProfile = resolveVerificationProfile({
                verificationProfile: requestedVerificationProfile,
                repo: wtInfo.worktreePath,
                repoName: path.basename(baseRepo),
                title,
                plan,
                acceptanceCriteria: t.acceptance_criteria,
              });
              if (
                !liveDefaults.enableVisualQaLoop &&
                String(requestedVerificationProfile).trim().toLowerCase() === 'auto' &&
                verificationProfile !== 'headless_core'
              ) {
                verificationProfile = 'headless_core';
              }
              const promptProfile = resolvePromptProfile(executorModel, { title, plan, verificationProfile }).mode;
              const enforceEvidenceGate =
                t.enforce_evidence_gate === undefined
                  ? liveDefaults.autoEvidenceGate
                  : Boolean(t.enforce_evidence_gate);
              const cycle = store.createCycle({
                title,
                repo: wtInfo.worktreePath,
                baseRepo,
                worktreePath: wtInfo.worktreePath,
                worktreeBranch: wtInfo.branchName,
                worktreeGroup: wtInfo.worktreeGroup,
                plan,
                acceptanceCriteria: t.acceptance_criteria,
                executorModel,
                maxIterations,
                carbonNotes: combinedNotes,
                autoAnalise,
                verificationProfile,
                requestedVerificationProfile,
                promptProfile,
                visualTargets: t.visual_targets,
                immutableFiles: t.immutable_files,
                contextFiles: t.context_files,
                enforceEvidenceGate,
              });
              prepared.push({ cycle, wtInfo, executorModel, verificationProfile, promptProfile });
            }
          } catch (batchErr) {
            for (const { cycle } of prepared) {
              try {
                store.deleteCycleById?.(cycle.id);
              } catch {
                // best-effort rollback
              }
            }
            for (const wt of createdWorktrees) {
              await removeManagedWorktree(baseRepo, wt.worktreePath, wt.branchName, { dataDir: store?.dataDir }).catch(
                () => {},
              );
            }
            throw batchErr;
          }

          const results = prepared.map(({ cycle, wtInfo, executorModel, verificationProfile, promptProfile }) => {
            let launch = { started: false };
            if (autoStart) {
              launch = executor.startImplementation(cycle.id);
            }
            return {
              cycle_id: cycle.id,
              title: cycle.title,
              status: store.getCycle(cycle.id).status,
              executor_model: executorModel,
              verification_profile: verificationProfile,
              prompt_profile: promptProfile,
              worktree_path: wtInfo.worktreePath,
              worktree_branch: wtInfo.branchName,
              worktree_group: wtInfo.worktreeGroup,
              started: launch.started,
            };
          });

          const waitMode = normalizeWaitMode(args.wait_mode || liveDefaults.defaultWaitMode, 'detached');
          const batchCycleIds = results.map((r) => r.cycle_id);
          const batchNextAction = !autoStart
            ? 'All worktree cycles created as planned.'
            : waitMode === 'detached'
              ? `DETACHED FIRE-AND-YIELD MODE: All ${results.length} worktree cycles (${batchCycleIds.join(', ')}) are executing asynchronously with no wall-clock limit. Do NOT loop on poll_cycle in this turn — include all launched cycle_ids in your reply to the user and end your turn immediately; AGY Desktop / AGY Carbon Bridge will wake you in a fresh turn as cycles reach "awaiting_review" (or call poll_cycle with wait_seconds=0 only for an instant non-blocking snapshot).`
              : 'All worktree cycles launched in parallel. Call poll_cycle(cycle_id, wait_seconds=90) to monitor completion and inspect worktree_status before merging.';

          return okJson({
            ok: true,
            worktree_group: results[0]?.worktree_group || groupId,
            repo: path.basename(baseRepo),
            count: results.length,
            wait_mode: waitMode,
            cycle_ids: batchCycleIds,
            cycles: results,
            next_action: batchNextAction,
          });
        }

        case 'poll_cycle': {
          const cycleId = String(args.cycle_id || '').trim();
          if (!cycleId) return errText('cycle_id is required.');
          const existing = store.getCycle(cycleId, { fresh: readOnly });
          if (!existing) return errText(`Cycle not found: ${cycleId}`);
          const acceptsSse = Boolean(rpcCtx?.acceptsSse);
          const pollSliceOpts = {
            sinceStep: args.since_step,
            responseOffset: args.response_offset,
            responseMaxChars: args.response_max_chars,
          };
          if (readOnly) {
            const running = existing.status === 'executing';
            const buildQueue = readBuildQueueSnapshot();
            const blockedStreak = updateBlockedStreak(existing, running, buildQueue);
            const worktreeStatus =
              !running && existing.worktreePath
                ? await inspectWorktreeMergeStatus(
                    existing.baseRepo || existing.repo,
                    existing.worktreePath,
                    existing.worktreeBranch || '',
                  ).catch(() => null)
                : null;
            return okJson(
              summarizeCycleForPoll(existing, running, {
                blockedStreak,
                acceptsSse,
                buildQueue,
                worktreeStatus,
                ...pollSliceOpts,
              }),
            );
          }
          const maxWaitSeconds = acceptsSse ? MAX_SSE_POLL_WAIT_SEC : MAX_JSON_POLL_WAIT_SEC;
          const rawWait = args.wait_seconds === undefined ? (acceptsSse ? 90 : MAX_JSON_POLL_WAIT_SEC) : Number(args.wait_seconds);
          const waitSec = Number.isFinite(rawWait)
            ? Math.max(0, Math.min(maxWaitSeconds, rawWait))
            : Math.min(90, maxWaitSeconds);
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
                ...pollSliceOpts,
              }),
            );
          }
          const buildQueue = readBuildQueueSnapshot();
          const blockedStreak = updateBlockedStreak(updated, running, buildQueue);
          const worktreeStatus =
            !running && updated.worktreePath
              ? await inspectWorktreeMergeStatus(
                  updated.baseRepo || updated.repo,
                  updated.worktreePath,
                  updated.worktreeBranch || '',
                ).catch(() => null)
              : null;
          return okJson(
            summarizeCycleForPoll(updated, running, {
              blockedStreak,
              acceptsSse,
              buildQueue,
              worktreeStatus,
              ...pollSliceOpts,
            }),
          );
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
          const normVerdict = normalizeReviewVerdict(args.verdict);
          const rawSummary = String(args.summary ?? '').trim();
          const summary = rawSummary || defaultReviewSummary(normVerdict);
          const updated = store.recordReview(cycleId, {
            verdict: normVerdict,
            summary,
            feedback: args.feedback,
          });
          if (normVerdict === 'changes_requested') {
            try {
              recordCycleLessonsInRepoBrain({
                repo: updated.baseRepo || updated.repo,
                cycleId,
                review: {
                  verdict: normVerdict,
                  summary,
                  feedback: args.feedback,
                },
                dataDir: store?.dataDir || null,
              });
            } catch {
              // non-fatal
            }
          }

          let fixLaunch = null;
          if (normVerdict === 'changes_requested' && args.auto_fix !== false) {
            const latest = updated.rounds[updated.rounds.length - 1];
            fixLaunch = executor.startFix(cycleId, latest.review);
          }

          const liveDefaults = resolveLiveCycleDefaults(config);
          const waitMode = normalizeWaitMode(args.wait_mode || liveDefaults.defaultWaitMode, 'detached');
          const queueResult = getPlanQueueService().onCycleReviewed(cycleId, normVerdict, {
            fixStarted: Boolean(fixLaunch?.started),
          });

          const finalCycle = { ...store.getCycle(cycleId) };
          if (finalCycle.status === 'approved') {
            try {
              await executor.autoCleanCompletedCycles({ approvedCycleId: cycleId });
            } catch {
              // best-effort auto-clean
            }
          }

          let reviewNextAction;
          if (fixLaunch?.started) {
            reviewNextAction =
              waitMode === 'detached'
                ? `DETACHED FIRE-AND-YIELD MODE: Fix round dispatched for cycle ${cycleId}. Do NOT loop on poll_cycle in this turn — include cycle_id ${cycleId} in your reply to the user and end your turn immediately; AGY Desktop / AGY Carbon Bridge will wake you in a fresh turn once the fix round reaches "awaiting_review".`
                : 'Fix round dispatched to Neon/Helium. Call poll_cycle(cycle_id, wait_seconds=20) to wait for the fix.';
          } else if (queueResult?.advanced && queueResult?.nextCycleId) {
            reviewNextAction =
              waitMode === 'detached'
                ? `DETACHED FIRE-AND-YIELD MODE: Plan Queue ${queueResult.queueId} advanced to Phase ${queueResult.nextPhaseIndex + 1}/${queueResult.totalPhases} (cycle_id ${queueResult.nextCycleId}). Do NOT loop on poll_cycle in this turn — include cycle_id ${queueResult.nextCycleId} in your reply to the user and end your turn immediately; AGY Desktop / AGY Carbon Bridge will wake you once the queue completes or needs review.`
                : `Plan Queue ${queueResult.queueId} advanced to Phase ${queueResult.nextPhaseIndex + 1}/${queueResult.totalPhases} (${queueResult.nextCycleId}). Call poll_cycle(cycle_id="${queueResult.nextCycleId}", wait_seconds=90) to monitor it.`;
          } else if (queueResult?.error) {
            reviewNextAction = `Plan Queue ${queueResult.queueId} is blocked because launching the next phase failed: ${queueResult.error}`;
          } else if (finalCycle.status === 'approved') {
            reviewNextAction = APPROVED_CYCLE_NEXT_ACTION;
          } else {
            reviewNextAction = `Cycle is now "${finalCycle.status}".`;
          }

          return okJson({
            cycle_id: cycleId,
            status: finalCycle.status,
            iteration: finalCycle.iteration,
            max_iterations: finalCycle.maxIterations,
            wait_mode: waitMode,
            fix_dispatched: Boolean(fixLaunch?.started),
            fix_reason: fixLaunch && !fixLaunch.started ? fixLaunch.reason : undefined,
            ...(queueResult?.queueId ? { plan_queue_id: queueResult.queueId } : {}),
            ...(queueResult?.advanced && queueResult?.nextCycleId
              ? {
                  plan_queue_next_cycle_id: queueResult.nextCycleId,
                  plan_queue_next_phase_index: queueResult.nextPhaseIndex,
                }
              : {}),
            ...(queueResult?.error ? { plan_queue_error: queueResult.error } : {}),
            auto_cleaned: finalCycle.status === 'approved' ? Boolean(!store.getCycle(cycleId)) : false,
            next_action: reviewNextAction,
          });
        }

        case 'plan_queue': {
          const action = String(args.action || '').trim().toLowerCase();
          const pq = getPlanQueueService();
          if (action === 'list') {
            const queues = pq.listQueues({
              limit: args.limit,
              repo: args.repo || '',
            });
            return okJson({ ok: true, count: queues.length, queues });
          }
          if (action === 'status') {
            const qid = String(args.queue_id || '').trim();
            if (!qid) return errText('queue_id is required for action="status".');
            const queue = pq.getQueue(qid);
            if (!queue) return errText(`Plan queue not found: ${qid}`);
            return okJson({ ok: true, queue });
          }
          if (readOnly) {
            return errText(
              `plan_queue(action="${action}") is only available on the running HTTP server (\`node src/cli.mjs serve\`), not in local stdio inspection mode.`,
            );
          }
          if (action === 'enqueue') {
            const res = await pq.enqueue({
              repo: args.repo,
              title: args.title || '',
              phases: args.phases,
              autoAdvance: args.auto_advance !== false,
              useWorktree: Boolean(args.use_worktree),
              worktreeGroup: args.worktree_group || '',
              worktreeBranch: args.worktree_branch || '',
            });
            return okJson({
              ...res,
              wait_mode: 'detached',
              next_action: `DETACHED FIRE-AND-YIELD MODE: Plan Queue ${res.queue_id} (${res.phases.length} phases) started on ${res.repo}. All cycle_ids: ${res.cycle_ids.join(', ')} (active: ${res.active_cycle_id}). Intermediate green phases auto-advance locally on :4877 without Gemini turns. Do NOT loop on poll_cycle — include all cycle_ids in your reply to the user and end your turn immediately; AGY Desktop / AGY Carbon Bridge will wake you on final review or if any phase blocks.`,
            });
          }
          if (action === 'pause') {
            const qid = String(args.queue_id || '').trim();
            if (!qid) return errText('queue_id is required for action="pause".');
            const res = pq.pauseQueue(qid);
            return res.ok ? okJson(res) : errText(res.error);
          }
          if (action === 'resume') {
            const qid = String(args.queue_id || '').trim();
            if (!qid) return errText('queue_id is required for action="resume".');
            const res = pq.resumeQueue(qid);
            return res.ok ? okJson(res) : errText(res.error);
          }
          if (action === 'cancel') {
            const qid = String(args.queue_id || '').trim();
            if (!qid) return errText('queue_id is required for action="cancel".');
            const res = pq.cancelQueue(qid);
            return res.ok ? okJson(res) : errText(res.error);
          }
          return errText(`Unknown plan_queue action: ${args.action}`);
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
            const hasPagination =
              (args.response_offset !== undefined && args.response_offset !== null) ||
              (args.response_max_chars !== undefined && args.response_max_chars !== null);
            if (!hasPagination || !Array.isArray(c.rounds)) return okJson(c);
            return okJson({
              ...c,
              rounds: c.rounds.map((r) => {
                const resp = sliceResponseText(r.response, args.response_offset, args.response_max_chars);
                return {
                  ...r,
                  response: resp.response,
                  response_offset: resp.offset,
                  response_total_chars: resp.totalChars,
                  response_next_offset: resp.nextOffset,
                };
              }),
            });
          }
          const wtGroupFilter = String(args.worktree_group || '').trim();
          const wtGroupSlug = wtGroupFilter ? sanitizeWorktreeSlug(wtGroupFilter, '') : '';
          const requestedLimit = Math.max(1, Math.min(30, Number(args.limit) || 10));
          const allCycles = store.listCycles(wtGroupFilter ? Number.MAX_SAFE_INTEGER : requestedLimit, { fresh: readOnly });
          const filteredCycles = wtGroupFilter
            ? allCycles.filter((c) => {
                const g = String(c.worktreeGroup || '').trim();
                if (!g) return false;
                return g === wtGroupFilter || (wtGroupSlug && sanitizeWorktreeSlug(g, '') === wtGroupSlug);
              })
            : allCycles;
          const cycles = filteredCycles.slice(0, requestedLimit).map((c) => {
              const latest = c.rounds[c.rounds.length - 1] || null;
              return {
                cycle_id: c.id,
                title: c.title,
                repo: c.repoName,
                ...(c.worktreePath
                  ? {
                      worktree_path: c.worktreePath,
                      worktree_branch: c.worktreeBranch || null,
                      worktree_group: c.worktreeGroup || null,
                    }
                  : {}),
                ...(c.planQueueId
                  ? {
                      plan_queue_id: c.planQueueId,
                      plan_queue_index: c.planQueueIndex ?? null,
                      plan_queue_total: c.planQueueTotal ?? null,
                    }
                  : {}),
                status: c.status,
                executor_model: c.executorModel,
                verification_profile: c.verificationProfile || null,
                prompt_profile: c.promptProfile || null,
                iteration: `${c.iteration}/${c.maxIterations}`,
                plan_preview: c.plan.slice(0, 260),
                latest_verification: latest?.verification || null,
                latest_review: latest?.review || null,
                updated_at: c.updatedAt,
              };
            });
          return okJson({ count: cycles.length, cycles });
        }

        case 'repo_brain': {
          const repo = resolveAllowedRepo(args.repo, resolveLiveAllowedRepos(config));
          const dataDir = store?.dataDir || null;
          const action = String(args.action || 'get').trim().toLowerCase();
          if (action === 'get') {
            return okJson(getRepoBrain(repo, { dataDir }));
          }
          if (action === 'refresh') {
            return okJson(getRepoBrain(repo, { dataDir, forceRefresh: true }));
          }
          if (action === 'add_note') {
            const noteText = String(args.note || '').trim();
            if (!noteText) return errText('note is required for action="add_note".');
            return okJson(
              addRepoBrainNote(repo, {
                text: noteText,
                kind: args.kind || 'pitfall',
                source: 'mcp',
                dataDir,
              }),
            );
          }
          if (action === 'remove_note') {
            const noteId = String(args.note_id || '').trim();
            if (!noteId) return errText('note_id is required for action="remove_note".');
            return okJson(removeRepoBrainNote(repo, { noteId, dataDir }));
          }
          if (action === 'clear_notes') {
            return okJson(clearRepoBrainNotes(repo, { dataDir }));
          }
          return errText(`Unknown repo_brain action: ${args.action}`);
        }

        case 'drive_status': {
          const drive = getDriveService();
          return okJson(await drive.getStatus());
        }

        case 'drive_list': {
          const drive = getDriveService();
          return okJson(
            await drive.listDriveFiles({
              drivePath: args.drive_path || '',
              query: args.query || '',
              pageSize: args.page_size,
            }),
          );
        }

        case 'drive_upload': {
          if (readOnly && !allowDrive) {
            return errText(
              'drive_upload is disabled in read-only stdio mode. Run the HTTP server or pass --allow-drive to stdio.',
            );
          }
          const drive = getDriveService();
          return okJson(
            await drive.uploadToDrive({
              repo: args.repo,
              localPath: args.local_path,
              drivePath: args.drive_path || '',
              overwrite: args.overwrite !== false,
            }),
          );
        }

        case 'drive_download': {
          if (readOnly && !allowDrive) {
            return errText(
              'drive_download is disabled in read-only stdio mode. Run the HTTP server or pass --allow-drive to stdio.',
            );
          }
          const drive = getDriveService();
          const rawWait = Number(args.wait_timeout_sec ?? 0);
          const waitSec = Number.isFinite(rawWait) ? Math.max(0, Math.min(20, rawWait)) : 0;
          const fileId = String(args.file_id || '').trim();
          const drivePath = String(args.drive_path || '').trim();
          if (!fileId && !drivePath) {
            return errText('Either "file_id" or "drive_path" is required.');
          }
          if (waitSec > 0) {
            const deadline = Date.now() + waitSec * 1000;
            const sig = rpcCtx?.signal || null;
            while (Date.now() < deadline) {
              if (sig?.aborted) break;
              const meta = await drive.getDriveItemMeta({ fileId, drivePath });
              if (meta && !meta.isFolder && Number(meta.size) > 0) break;
              const remainingMs = deadline - Date.now();
              if (remainingMs <= 0) break;
              await new Promise((resolve) => {
                let done = false;
                const finish = () => {
                  if (done) return;
                  done = true;
                  clearTimeout(timer);
                  sig?.removeEventListener?.('abort', finish);
                  resolve();
                };
                const timer = setTimeout(finish, Math.min(1500, remainingMs));
                timer.unref?.();
                if (sig?.aborted) finish();
                else sig?.addEventListener?.('abort', finish, { once: true });
              });
            }
            if (sig?.aborted) {
              return okJson({
                ok: false,
                ready: false,
                aborted: true,
                message: 'drive_download wait cancelled by caller.',
              });
            }
            const finalMeta = await drive.getDriveItemMeta({ fileId, drivePath });
            if (!finalMeta || finalMeta.isFolder) {
              return okJson({
                ok: false,
                ready: false,
                waited_sec: waitSec,
                message: `Drive file "${drivePath || fileId}" is not available yet after waiting ${waitSec}s. Register a background watcher with colab_watch_job(action="watch", repo=..., drive_path=..., local_path=...) to auto-download it when Colab finishes.`,
              });
            }
          }
          return okJson(
            await drive.downloadFromDrive({
              repo: args.repo,
              localPath: args.local_path,
              fileId,
              drivePath,
            }),
          );
        }

        case 'colab_watch_job': {
          const drive = getDriveService();
          const action = String(args.action || 'list').trim().toLowerCase();
          if (action === 'list') {
            const jobs = drive.listColabJobs();
            return okJson({ ok: true, count: jobs.length, jobs });
          }
          if (readOnly && !allowDrive) {
            return errText(
              `colab_watch_job(action="${action}") is disabled in read-only stdio mode. Run the HTTP server or pass --allow-drive to stdio.`,
            );
          }
          if (action === 'watch') {
            const job = drive.watchColabJob({
              repo: args.repo,
              drivePath: args.drive_path || '',
              fileId: args.file_id || '',
              localPath: args.local_path,
              notebookUrl: args.notebook_url || '',
              cycleId: args.cycle_id || '',
              onlyNewer: Boolean(args.only_newer),
            });
            return okJson({ ok: true, job });
          }
          if (action === 'cancel') {
            if (!args.job_id) return errText('job_id is required for action="cancel".');
            const job = drive.cancelColabJob(args.job_id);
            return okJson({ ok: true, job });
          }
          return errText(`Unknown colab_watch_job action: ${args.action}`);
        }

        case 'nb3_queue_status': {
          const nb3 = getNb3Service();
          const status = nb3.getStatus();
          const hasFilter = Boolean(args.batch_id || args.status || args.repo);
          const items = hasFilter
            ? nb3.listItems({
                batchId: args.batch_id || '',
                status: args.status || '',
                repo: args.repo || '',
                limit: args.limit || 50,
              })
            : undefined;
          return okJson({ ok: true, ...status, ...(items ? { items } : {}) });
        }

        case 'nb3_queue_add': {
          if (readOnly && !nb3Service) {
            return errText(
              'nb3_queue_add requires the running HTTP server (`node src/cli.mjs serve`) so the background NB3 worker executes.',
            );
          }
          const nb3 = getNb3Service();
          const notifyOn = String(args.notify_on || 'batch').trim().toLowerCase();
          const res = nb3.enqueue({
            repo: args.repo,
            inputPath: args.input_path,
            destPath: args.dest_path,
            destDir: args.dest_dir,
            prompt: args.prompt,
            aspectRatio: args.aspect_ratio,
            resolution: args.resolution,
            model: args.model,
            mode: args.mode,
            priority: args.priority,
            batchId: args.batch_id,
            label: args.label,
            delivery: {
              ...(args.dest_dir ? { destDir: args.dest_dir } : {}),
              onItemComplete: notifyOn === 'item' || notifyOn === 'both',
              onBatchComplete: notifyOn === 'batch' || notifyOn === 'both',
            },
            sourceSession: {
              tabLabel: args.source_tab_label,
              chatId: args.source_chat_id,
              conversationId: args.source_conversation_id,
              wakeMode: args.wake_mode,
            },
            ...(Array.isArray(args.items) ? { items: args.items } : {}),
          });
          return okJson(res);
        }

        case 'nb3_queue_manage': {
          const nb3 = getNb3Service();
          const action = String(args.action || '').trim().toLowerCase();
          if (action === 'list') {
            const items = nb3.listItems({
              batchId: args.batch_id || '',
              status: args.status || '',
              repo: args.repo || '',
              limit: args.limit || 100,
            });
            return okJson({ ok: true, count: items.length, items });
          }
          if (readOnly && !nb3Service) {
            return errText(
              `nb3_queue_manage(action="${action}") requires the running HTTP server (\`node src/cli.mjs serve\`).`,
            );
          }
          return okJson(
            await nb3.control({
              action,
              itemId: args.item_id,
              batchId: args.batch_id,
              newIndex: args.new_index,
              orderedIds: args.ordered_ids,
              direction: args.direction,
              concurrency: args.concurrency,
              reason: args.reason,
              confirm: args.confirm,
              legacyDir: args.legacy_dir,
            }),
          );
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
