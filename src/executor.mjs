import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROMPT_PROFILE_MODES,
  isClaudeTranslationModel,
  isPidAlive,
  isTranslationCycle,
  normalizeGoldQualityMode,
  readLsBridge,
  resolveCycleExecutorModel,
  resolveLiveCycleDefaults,
  resolveProjectIdForRepo,
  resolvePromptProfile,
  resolveVerificationProfile,
  stripBom,
} from './config.mjs';
import {
  buildPreFlightContextPack,
  buildPreFlightContextPackAsync,
  captureBaselineSnapshot,
  fingerprintRepoFile,
  getGitSnapshot,
  inspectWorktreeMergeStatus,
  redactSecrets,
  snapshotDirtyFingerprints,
} from './workspace.mjs';
import { TERMINAL_STATUSES, appendToolkitActivity, readJsonSafe, writeJsonAtomic } from './store.mjs';
import { buildRepoBrainPromptBlock, recordCycleLessonsInRepoBrain } from './repo_brain.mjs';

export const CLAUDE_QUOTA_ERROR_RE =
  /(?:^|[^a-z0-9])(quota(?:[\s_-]+exceeded)?|insufficient[\s_-]+quota|rate[ _-]?limit(?:ed|[\s_-]+exceeded)?|resource[ _-]?exhausted|too[\s_-]+many[\s_-]+requests|429|credits?[\s_-]+(?:exhausted|insufficient)|insufficient[\s_-]+credits?|out[\s_-]+of[\s_-]+(?:quota|credits|capacity)|model(?:[\s_-]+is)?[\s_-]+(?:unavailable|overloaded)|overloaded[\s_-]+error)(?=$|[^a-z0-9])/i;

export function nextQuotaFallbackModel(modelId, { fromClaudeFallback = false } = {}) {
  const norm = String(modelId || '').trim().toLowerCase();
  if (/^claude-opus-/.test(norm)) {
    return 'claude-sonnet-5-5-high';
  }
  if (/^claude-sonnet-/.test(norm)) {
    return 'gemini-4-neon-high';
  }
  if (fromClaudeFallback && norm === 'gemini-4-neon-high') {
    return 'gemini-helium-high';
  }
  return null;
}

const MAX_PROMPT_CHARS = 28_000;
const ANALISE_MODEL = 'gemini-4-neon-high';
const ANALISE_APPROVED_RE = /(?:APPROVED\s*(?:—|–|-|:)?\s*0\s*(?:findings|issues|points)|APROVADO\s*(?:—|–|-|:)?\s*0\s*pontos)/i;
const LANG_GUIDE_RULES = [
  [/\.rs$/i, 'rust.md'],
  [/\.(?:c|h)$/i, 'c.md'],
  [/\.(?:cpp|hpp|cc|cxx)$/i, 'cpp.md'],
  [/\.(?:js|mjs|cjs|ts|tsx)$/i, 'js-ts.md'],
  [/\.py$/i, 'python.md'],
  [/\.(?:ps1|psm1)$/i, 'powershell.md'],
];
const UI_FILE_RE = /\.(?:html|css|tsx|jsx|vue|svelte)$/i;

export function detectAnaliseGuides(touchedFiles) {
  const guides = new Set();
  let uiTouched = false;
  for (const rel of Array.isArray(touchedFiles) ? touchedFiles : []) {
    const p = String(rel || '');
    for (const [re, guide] of LANG_GUIDE_RULES) {
      if (re.test(p)) guides.add(guide);
    }
    if (UI_FILE_RE.test(p)) uiTouched = true;
  }
  return { guides: [...guides].sort(), uiTouched };
}

function clipSection(text, maxChars, label = 'truncated') {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}\n... [${label} at ${maxChars} chars]`;
}

function extractStateError(err) {
  if (!err) return '';
  if (typeof err === 'string') return err.trim();
  if (typeof err === 'object') {
    const msg = err.message ?? err.error ?? '';
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
    if (Object.keys(err).length === 0) return '';
    return JSON.stringify(err).trim();
  }
  return '';
}

export function resolveModelRouterConfigPath(config = {}) {
  if (config?.modelRouterConfigPath) {
    return path.resolve(config.modelRouterConfigPath);
  }
  if (config?.ignoreConfigFile === true) {
    return null;
  }
  if (process.env.AGY_TOOLKIT_CONFIG_DIR) {
    return path.join(path.resolve(process.env.AGY_TOOLKIT_CONFIG_DIR), 'model-router.json');
  }
  const home = config?.homeDir ? path.resolve(config.homeDir) : os.homedir();
  return path.join(home, '.gemini', 'config', 'model-router.json');
}

export function markRouterClaudeQuotaExhausted({ config = {}, routerConfigPath = null } = {}) {
  if (config?.syncModelRouter === false) {
    return { updated: false, skipped: true, path: null };
  }
  const targetPath = routerConfigPath ? path.resolve(routerConfigPath) : resolveModelRouterConfigPath(config);
  if (!targetPath) {
    return { updated: false, skipped: true, path: null };
  }
  let current = {};
  if (fs.existsSync(targetPath)) {
    try {
      const parsed = JSON.parse(stripBom(fs.readFileSync(targetPath, 'utf8')));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { updated: false, skipped: true, path: targetPath };
      }
      current = parsed;
    } catch {
      return { updated: false, skipped: true, path: targetPath };
    }
  }
  if (current.claudeQuotaExhausted === true) {
    return { updated: false, alreadySet: true, path: targetPath };
  }
  writeJsonAtomic(targetPath, { ...current, claudeQuotaExhausted: true });
  return { updated: true, alreadySet: false, path: targetPath };
}

export function buildAnalisePrompt({ cycle, branch, patchPath, diffStat, guides, uiTouched, goldMode = undefined }) {
  const criteria = cycle.acceptanceCriteria?.length
    ? `\n\nAcceptance criteria:\n${cycle.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
    : '';
  const guidesText = guides.length ? guides.join(', ') : 'no specific language guide beyond AVISOS.md';
  const boundedStat = clipSection(diffStat || '(no diffStat)', 4_000, 'diffStat truncated');
  const boundedPlan = clipSection(`${cycle.plan || ''}${criteria}`, 15_000, 'plan truncated');
  const normGold = normalizeGoldQualityMode(goldMode ?? cycle?.goldQualityMode ?? 'gold');
  const craftStep =
    normGold === 'gold'
      ? `4. Craft, SOTA & Optimization Bar: ask "Would the user have to ask to redo this?" — flag naive MVP shortcuts, avoidable hot-path bottlenecks, unnecessary allocations, silent quality degradation, or unverified worst-case motion/edges as findings. Note that \`shortcut:\` / \`ponytail:\` comments do NOT excuse low-craft shortcuts without proven hardware/API limits.\n`
      : `4. Pragmatic Correctness & Regression Check: focus strictly on real bugs, spec gaps, crashes, resource leaks, or security/data-loss issues — do NOT raise speculative SOTA or style findings on fast prototypes.\n`;
  return (
    `/analise — post-session pre-evaluation worktree review (ponytail-review).\n` +
      `Repository: ${cycle.repo} | Branch: ${branch || 'unknown'} | Mode: worktree (post-session pre-evaluation) | UI touched: ${uiTouched ? 'yes' : 'no'}\n` +
      `Diff saved at: ${patchPath}\n` +
      `File summary (--stat):\n${boundedStat}\n\n` +
      `Literal original request:\n${boundedPlan}\n\n` +
      `Instructions:\n` +
      `1. Read ~/.gemini/config/plugins/agy-toolkit/skills/analise/references/guias/AVISOS.md first, then the guides for touched languages (${guidesText} in ~/.gemini/config/plugins/agy-toolkit/skills/analise/references/guias/). If ~/.claude/pacotes/guias-revisao/ exists on this machine, read it as a supplement.\n` +
      `2. Follow the ponytail-review skill (~/.gemini/config/plugins/ponytail/skills/ponytail-review/SKILL.md; fallback if missing: ~/.gemini/config/plugins/agy-toolkit/skills/analise/references/ponytail-review.md) over the saved patch and connected code (read surrounding files, callers, and tests — not only the +/- diff lines).\n` +
      `3. Strictly read-only mode: do NOT modify files or git state, do NOT run builds/tests, do NOT spawn subagents or invoke /analise. Every finding requires file:line (or file::function), severity (Must/Should/Nice), and a concrete failure case — no personal preference or vague concerns.\n` +
      craftStep +
      `5. Output:\n` +
      `   - If 0 findings across both parts: respond only with \`APPROVED — 0 findings\` + 1 line stating what was checked.\n` +
      `   - Otherwise, return the sections "Spec Compliance", "Code Quality" (Must/Should/Nice with file:line), and "Not Evaluated".`
  );
}

export function buildAnaliseFixPrompt({ cycle, analiseReport }) {
  const boundedReport = clipSection(analiseReport, 19_000, 'analise report truncated');
  return (
    `You are running the single post-/analise fix pass in the worktree of repository "${cycle.repoName}" (${cycle.repo}).\n` +
      `Task: ${cycle.title}\n\n` +
      `/analise Report:\n${boundedReport}\n\n` +
      `Instructions:\n` +
      `- Verify every finding in the report above against the real code in "${cycle.repo}".\n` +
      `- Fix ALL confirmed findings in the worktree (not only Must items; skip only speculative out-of-scope refactors that risk regression).\n` +
      `- Re-run the relevant builds/tests to confirm everything passes.\n` +
      `- Run autonomously: Do NOT run git commit or git push, and avoid interactive commands.\n` +
      `- Reply with 1 line per finding using status (\`fixed\`, \`false_positive (<reason>)\`, or \`not_fixed (<reason>)\`) and the test results.`
  );
}

function clipPrompt(text) {
  const s = String(text || '').trim();
  if (s.length <= MAX_PROMPT_CHARS) return s;
  return s.slice(0, MAX_PROMPT_CHARS) + '\n\n[Prompt truncated at 28,000 chars]';
}

export function resolveCycleAutoAnalise(cycle, config) {
  return (cycle?.autoAnalise !== undefined ? cycle.autoAnalise : resolveLiveCycleDefaults(config).autoAnalise) !== false;
}

export function resolveCycleEvidenceGate(cycle, config) {
  if (cycle?.enforceEvidenceGate !== undefined) return Boolean(cycle.enforceEvidenceGate);
  return Boolean(resolveLiveCycleDefaults(config).autoEvidenceGate);
}

function buildL10nParallelFanOutBlock() {
  return (
    `\n- Parallel Subagent Fan-Out (Map -> Blind Judge -> Atomic Master Reduce — AUTHORIZED & RECOMMENDED for /traducao and /revisar-traducao):\n` +
    `  * For translation or legacy revision batches spanning >= 4 scenes or >= 40 lines, spawn 4 to 8 concurrent subagents per wave via \`invoke_subagent\` instead of translating or polishing sequentially in one thread:\n` +
    `    1. Shard Map (\`TypeName: "self"\`, \`Workspace: "share"\`): split target scenes into disjoint scene-ID shards and assign each subagent its own temporary output file under \`<Artifact Directory Path>/scratch/l10n_shards/shard_<NN>.json\` (or remove temporary repo shard files before finishing; subagents MUST NEVER edit shared live output files like \`traducao_final.jsonl\`, \`.tsv\`, or \`.po\` concurrently, and code/tooling compilation edits remain single-writer).\n` +
    `    2. Parallel Blind Audit (\`TypeName: "research"\`, clean context): run parallel clean-context subagents for Stage 3A Blind Spoken Table-Read (without source CJK), Stage 3B Source/Bible/Glossary confrontation, and Monotonic Blind A/B judging (Legacy vs. Candidate in randomized order).\n` +
    `    3. Atomic Master Reduce: only the master session merges winning shards atomically into the live output files, removes any temporary shard files from the working tree, and runs 1 unified deterministic VWF / tag / binary-fit verification command strictly after the final file edit.`
  );
}

export function buildModelDirectiveBlock(modelId, cycle = {}) {
  const verificationProfile = String(cycle?.verificationProfile || '').trim();
  const isL10nContext =
    isTranslationCycle({ title: cycle?.title || '', plan: cycle?.plan || '' }) ||
    verificationProfile.toLowerCase() === 'game_l10n';
  const { mode } = resolvePromptProfile(modelId || cycle?.executorModel || '', {
    title: cycle?.title || '',
    plan: cycle?.plan || '',
    verificationProfile,
  });
  const immutableLines =
    Array.isArray(cycle?.immutableFiles) && cycle.immutableFiles.length
      ? `\n- Immutable / Untouchable Paths (DO NOT MODIFY): ${cycle.immutableFiles.join(', ')}.`
      : '';
  if (mode === PROMPT_PROFILE_MODES.NEON) {
    return (
      `\n\nModel Execution Profile — Neon Surgical Precision & Guardrails (goal_guardrailed):\n` +
      `- Goal-first invariant preservation: satisfy all architectural, memory/ABI, concurrency, zero-alloc hot-path, and rendering invariants before and after edits.\n` +
      `- BLAST-RADIUS LOCK: modify ONLY files and functions strictly required by the plan. Do NOT opportunistically refactor adjacent modules, rename public APIs, reorganize unrelated imports, or add speculative abstractions.` +
      immutableLines +
      `\n- Evidence-backed optimization: any optimization beyond literal bugfix/feature requirements must preserve exact functional equivalence and prove measurable benefit without regression.` +
      (isL10nContext ? buildL10nParallelFanOutBlock() : '')
    );
  }
  if (mode === PROMPT_PROFILE_MODES.L10N) {
    return (
      `\n\nModel Execution Profile — Literary Localization (literary_l10n):\n` +
      `- Follow the Localization Bible & Living Glossary strictly for character voice, register, locked terms, and honorifics.\n` +
      `- Keep target-language prose natural and idiomatic (avoid literal translationese) and preserve control tags/placeholders verbatim.\n` +
      `- Enforce strict VWF pixel/character width limits so no dialog or menu line overflows its box.\n` +
      `- Leave zero untranslated source CJK/EN residue in strings or graphical UI text.\n` +
      `- BLAST-RADIUS LOCK: modify ONLY target localization files, scene scripts, or paths strictly required by the plan. Do NOT opportunistically refactor unrelated pipeline/engine modules.` +
      immutableLines +
      buildL10nParallelFanOutBlock()
    );
  }
  const l10nAddendum = isL10nContext
    ? `\n- BLAST-RADIUS LOCK (Translation / Revision Scope): modify ONLY target translation/localization files or pipeline code strictly required by the plan; keep code compilation edits single-writer.` +
      buildL10nParallelFanOutBlock()
    : '';
  if (mode === PROMPT_PROFILE_MODES.HYDROGEN) {
    return (
      `\n\nModel Execution Profile — Hydrogen Multi-File Engineering Workhorse (structured_workhorse):\n` +
      `1. Pre-edit cross-file contract check: inspect contracts, direct callers, shared types, and exports across all touched modules before editing.\n` +
      `2. Complete end-to-end wiring: connect every new helper, option, export, and call path cleanly with zero orphan helpers or disconnected plumbing.\n` +
      `3. Convention discipline: strictly follow existing repository patterns and structure without unrelated churn or speculative refactors.\n` +
      `4. Thorough verification: add focused unit and cross-module integration tests covering boundary conditions and failure paths.` +
      immutableLines +
      l10nAddendum
    );
  }
  return (
    `\n\nModel Execution Profile — Helium Deterministic Guided Engineering (strict_guided):\n` +
    `1. Deterministic sequential execution: follow every plan step literally in exact order and keep changes tightly scoped to each step.\n` +
    `2. 1-to-1 acceptance mapping: explicitly map every acceptance criterion to a concrete automated test or visual capture.\n` +
    `3. Mandatory edge-case matrix: test bounds/overflow limits, empty or truncated inputs, encoding/CJK/diacritics, state transitions, and error/cleanup paths.\n` +
    `4. Zero stubs/TODOs/placeholders: never leave partial implementations or hardcoded bypasses.` +
    immutableLines +
    l10nAddendum
  );
}

/**
 * Compact implicit Max-Quality & Optimization contract injected into implementation and fix prompts.
 */
export function buildMaxQualityDirectiveBlock({ mode = 'gold' } = {}) {
  const norm = !mode ? 'gold' : normalizeGoldQualityMode(mode);
  if (norm === 'prototype') return '';
  if (norm === 'balanced') {
    return (
      `\n\nBalanced Engineering Quality Mode (Clean Code & Pragmatic Efficiency):\n` +
      `- Deliver clean, well-structured, maintainable code that satisfies all acceptance criteria and edge cases without requiring speculative SOTA re-architecture.\n` +
      `- Avoid obvious O(n^2) traps, resource leaks, or unhandled error paths, and verify changes with targeted tests.`
    );
  }
  return (
    `\n\nMax-Quality & Optimization Contract (Anti-MVP — implicit default):\n` +
    `- SOTA vs. naive check: before editing non-trivial features, algorithms, graphics, audio, UI, or hot paths, compare the naive approach against the best feasible SOTA approach within real CPU/GPU/memory/latency budgets.\n` +
    `- Anti-shortcut blacklist: NEVER ship naive MVP shortcuts (e.g., linear frame blending with ghosting instead of motion-compensated interpolation, slow polling over events, silent quality-degrading fallbacks, or unmeasured hot-path code) when a clearly superior feasible option exists.\n` +
    `- Measurable targets & worst-case verification: define concrete quality/efficiency targets and verify worst-case scenarios (fast motion/transitions, edge inputs, boundary sizes, allocations, and tail latency).`
  );
}

/**
 * Compact implicit Fast & Unified Build Discipline directive injected into implementation and fix prompts.
 */
export function buildFastUnifiedBuildDirectiveBlock() {
  return (
    `\n\nFast & Unified Build Discipline (mandatory across all code/build tasks):\n` +
    `- Warm Cache & Fast Test Builds: NEVER wipe precompiled dependency caches (\`deps\`) between rounds; if a clean working tree is required, point \`CARGO_TARGET_DIR\` (or external build dir) to \`%TEMP%\\<repo>_cargo_target\`. For Rust/C++, disable external crate debug symbols (\`[profile.dev.package."*"] debug = false\`, \`[profile.dev] debug = "line-tables-only"\`), use \`lld-link\` with multi-core jobs (\`-j 6..8\`), skip unchanged nested \`build.rs\` sub-crates via source-hash stamps, and use a \`fast-release\` profile (\`lto = false\`, \`codegen-units = 32\`, \`incremental = true\`) for intermediate/test builds — reserving full \`lto = "fat"/"thin"\` + \`codegen-units = 1\` strictly for final release packaging.\n` +
    `- Unified Multi-Change Build Loop (N edits -> 1 build -> test -> fix -> 1 build): When executing >=2 changes, bugfixes, or features in the same repository, NEVER run a separate full build per item. Apply all independent edits first, run 1 unified build & test pass, fix all test + \`/analise\` findings together in 1 unified pass, and run 1 final unified verification build.`
  );
}

export function buildVerificationLoopBlock(cycle = {}, { enableVisualQaLoop = true } = {}) {
  const requested = String(cycle?.requestedVerificationProfile || 'auto').trim().toLowerCase();
  const forceHeadless = enableVisualQaLoop === false && (!requested || requested === 'auto');
  const profile = forceHeadless
    ? 'headless_core'
    : cycle?.verificationProfile ||
      resolveVerificationProfile({
        verificationProfile: cycle?.requestedVerificationProfile || 'auto',
        repo: cycle?.repo || '',
        repoName: cycle?.repoName || '',
        title: cycle?.title || '',
        plan: cycle?.plan || '',
        acceptanceCriteria: cycle?.acceptanceCriteria || [],
      });
  const targetsLine =
    Array.isArray(cycle?.visualTargets) && cycle.visualTargets.length
      ? `\n- Mandatory Visual Targets / Scenes to Capture & Verify: ${cycle.visualTargets.join('; ')}.`
      : '';
  const footerLine = `\n- Include a \`Verification:\` line/section in your final response summarizing tests run after the last edit, \`agy-vision\` status, and visual frames inspected.`;

  if (profile === 'recomp_gfx') {
    return (
      `\n\nGeneralist Closed-Loop QA & Visual Verification (profile: recomp_gfx):\n` +
      `- Run up to 4 internal visual passes before finishing: Build/Test -> Capture frames/audio via \`--qa-dump\` or \`agy-toolkit_lab/game_smoke\` -> Run \`agy-vision\` deterministic audit (\`av_check_dump\` / \`av_run_scene\` / \`av_run_batch\` / \`av_diff_golden\` for \`VIS_*\` and \`AUD_*\`) -> Delegate multimodal PNG / \`diag_<RULE_ID>.png\` visual inspection to a Helium Medium (\`flash\`) subagent (\`Role: "Visual QA Inspector"\`, using \`img_contact_sheet\` / \`img_inspect\` / \`view_file\` so raw images never bloat the master KV cache) checking for black screens, cursor/sprite clones, NaN/clipped geometry, CRT/post-FX bleed over HUD, and aspect ratio/UV glitches -> Fix root cause & re-capture until 0 technical + 0 visual defects.` +
      targetsLine +
      footerLine
    );
  }
  if (profile === 'game_l10n') {
    return (
      `\n\nGeneralist Closed-Loop QA & Visual Verification (profile: game_l10n):\n` +
      `- Run up to 4 internal visual passes before finishing: Build/Pack/Test -> Capture target scenes/menus/dialogs -> Run \`agy-vision\` localization audit (\`av_check_l10n\` / \`av_plan_l10n\` / \`gametrans insert_qa_vision\` checking all 7 \`L10N_*\` rules: \`L10N_BOX_OVERFLOW_CLIP\`, \`L10N_UNTRANSLATED_SOURCE\`, \`L10N_EXPECTED_TEXT_MISMATCH\`, \`L10N_MOJIBAKE_GARBLED_GLYPH\`, \`L10N_LINE_OVERLAP_EMPTY\`, \`L10N_TEXTURE_ALPHA_HALO\`, \`L10N_SUBTITLE_UNDUB_SYNC\`) -> Delegate multimodal PNG / contact-sheet inspection to a Helium Medium (\`flash\`) subagent (\`Role: "Visual QA Inspector"\`) verifying zero text touching/overflowing dialog or menu boxes, zero untranslated original-language text or UI button textures (\`.SF2\`/\`.TSF\`/sprites), clean diacritics/kerning, and clean alpha edges -> Fix translation/VWF/texture & re-capture until 100% clean.` +
      targetsLine +
      footerLine
    );
  }
  if (profile === 'desktop_ui') {
    return (
      `\n\nGeneralist Closed-Loop QA & Visual Verification (profile: desktop_ui):\n` +
      `- Run up to 4 internal visual passes before finishing: Build/Test -> Capture real UI states in hidden window / screenshot mode / \`agent-desktop\` (empty, populated, long text, resize/DPI, overlays/HUD) -> Run \`agy-vision\` / \`img_inspect\` / \`img_contact_sheet\` -> Delegate multimodal PNG inspection to a Helium Medium (\`flash\`) subagent (\`Role: "Visual QA Inspector"\`) verifying alignment, zero overlap, zero unintended text truncation, readable contrast, and artifact-free thumbnails/HUD -> Fix & re-shoot until clean.` +
      targetsLine +
      footerLine
    );
  }
  return (
    `\n\nGeneralist Verification Gate (profile: headless_core):\n` +
    `- Add or update unit & boundary regression tests covering edge cases, keep warnings clean, and execute \`build_and_test\` / test runner synchronously **strictly after** the final repository file edit (plus \`av-audio\` \`AUD_*\` checks if audio DSP buffers are modified).` +
    targetsLine +
    footerLine
  );
}

const FILE_EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'multi_edit',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'delete_file',
  'apply_patch',
  'notebook_edit',
]);
const TEST_TOOL_NAMES = new Set(['build_and_test', 'game_smoke', 'av_run_scene', 'av_run_batch', 'run_tests', 'test']);
const SHELL_TOOL_NAMES = new Set(['run_command', 'execute_command', 'bash', 'shell', 'powershell']);
const IMAGE_TOOL_NAMES = new Set(['view_file', 'read_media', 'img_inspect', 'img_contact_sheet', 'view_image', 'read_file']);
const TEST_CMD_RE =
  /\b(?:cargo\s+(?:test|check|clippy|nextest)|ctest|ninja|cmake\s+--build|node\s+[^\n]*--test|npm\s+test|pnpm\s+test|pytest|run-tests\.mjs|go\s+test)\b/i;
const AGY_VISION_RE =
  /\b(?:av_check_dump|av_run_scene|av_run_batch|av_suite_status|av_diff_golden|av_check_l10n|av_plan_l10n|insert_qa_vision|agy-vision|game_smoke|audit_trilogy_l10n)\b|--qa-dump\b/i;
const IMAGE_REF_RE = /(?:\.(?:png|jpe?g|webp|bmp)(?=$|[\s"'`,;:)\]}])|\bdiag_[a-z0-9_]+)/i;
const VISUAL_SUBAGENT_RE = /visual\s*qa|visual\s*inspector|ui\s*qa|screenshot|fotograf|conferencia\s*visual/i;
const ANALISE_SUBAGENT_RE = /clean\s*code\s*reviewer|\/analise|\banalise\b|ponytail-review/i;
const SCRATCH_OR_PATCH_RE = /(?:^|[\\/])scratch[\\/]|analise-diff\.patch(?:$|[\\/])/i;
const EDIT_PATH_KEYS = ['TargetFile', 'targetFile', 'Path', 'AbsolutePath', 'file_path', 'FilePath', 'path', 'filePath', 'file'];
const TEST_OR_MD_PATH_RE = /(?:(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:^|\/)test_[^/]+\.py$|\.(?:test|spec)\.[a-z0-9]+$|\.md$)/i;
const DOC_TXT_PATH_RE = /^(?:docs?\/|(?:readme|changelog|license|todo|notes)\.txt$)/i;
const isDocOnlyPath = (relPath, profile) =>
  /\.md$/i.test(relPath) || (/\.txt$/i.test(relPath) && (profile === 'headless_core' || DOC_TXT_PATH_RE.test(relPath)));
const isTestOrDocPath = (relPath, profile) => TEST_OR_MD_PATH_RE.test(relPath) || isDocOnlyPath(relPath, profile);
const PREMATURE_WAIT_MSG_RE = /^\s*(?:waiting\s+for\s+|aguardando\s+|still\s+waiting\s+for\s+)/i;
const TRUNCATED_MARKER_RE = /<truncated\s+\d+\s+bytes>/i;

const ALL_KNOWN_TOOL_NAMES = [
  ...FILE_EDIT_TOOL_NAMES,
  ...TEST_TOOL_NAMES,
  ...SHELL_TOOL_NAMES,
  ...IMAGE_TOOL_NAMES,
];

function normalizeToolBaseName(tool) {
  const raw = String(tool || '').trim().toLowerCase();
  if (!raw) return '';
  const afterColon = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw;
  const afterSlash = afterColon.includes('/') ? afterColon.slice(afterColon.lastIndexOf('/') + 1) : afterColon;
  for (const name of ALL_KNOWN_TOOL_NAMES) {
    if (afterSlash === name) return name;
  }
  for (const name of ALL_KNOWN_TOOL_NAMES) {
    if (name !== 'test' && afterSlash.endsWith(`_${name}`)) return name;
  }
  return afterSlash;
}

function isScratchOnlyEdit(argsText) {
  const raw = String(argsText || '').trim();
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const paths = [];
      for (const key of EDIT_PATH_KEYS) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) {
          paths.push(parsed[key].trim());
        }
      }
      if (paths.length > 0) {
        return paths.every((p) => SCRATCH_OR_PATCH_RE.test(p));
      }
    }
  } catch {
    // fall back to text check below
  }
  return SCRATCH_OR_PATCH_RE.test(raw) && !/[\\/](?:src|test|lib|include|crates|app)[\\/]/i.test(raw);
}

function isFileEditEvent(ev) {
  const base = normalizeToolBaseName(ev?.tool);
  if (!FILE_EDIT_TOOL_NAMES.has(base)) return false;
  return !isScratchOnlyEdit(ev?.argsText);
}

function isTestOrBuildEvent(ev) {
  const base = normalizeToolBaseName(ev?.tool);
  if (TEST_TOOL_NAMES.has(base)) return true;
  if (SHELL_TOOL_NAMES.has(base)) {
    return TEST_CMD_RE.test(String(ev?.argsText || ''));
  }
  return TEST_CMD_RE.test(String(ev?.tool || ''));
}

function isAgyVisionEvent(ev) {
  const base = normalizeToolBaseName(ev?.tool);
  if (SHELL_TOOL_NAMES.has(base)) {
    return AGY_VISION_RE.test(String(ev?.argsText || ''));
  }
  return AGY_VISION_RE.test(String(ev?.tool || ''));
}

function isMultimodalVisualEvent(ev) {
  const base = normalizeToolBaseName(ev?.tool);
  return IMAGE_TOOL_NAMES.has(base) && IMAGE_REF_RE.test(String(ev?.argsText || ''));
}

function parseGitStatusPaths(gitStatus) {
  const out = [];
  for (const rawLine of String(gitStatus || '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const body =
      rawLine.length >= 4 && /^[ MADRCU?!]{2}\s/.test(rawLine)
        ? rawLine.slice(3).trim()
        : rawLine.length >= 3 && /^[MADRCU?!]\s/.test(rawLine)
          ? rawLine.slice(2).trim()
          : rawLine.trim();
    const parts = body.includes(' -> ') ? body.split(' -> ') : [body];
    for (const part of parts) {
      const clean = part.trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/').replace(/^\.\//, '');
      if (clean) out.push(clean);
    }
  }
  return [...new Set(out)];
}

function matchesImmutablePattern(relPath, pattern) {
  const normPath = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const normPat = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  if (!normPath || !normPat) return false;
  if (normPat.includes('*') || normPat.includes('?')) {
    const regexStr =
      '^' +
      normPat.replace(/\*\*\/|\*\*|\*|\?|./g, (tok) => {
        if (tok === '**/') return '(?:.*/)?';
        if (tok === '**') return '.*';
        if (tok === '*') return '[^/]*';
        if (tok === '?') return '.';
        return escapeRegExp(tok);
      }) +
      '$';
    return new RegExp(regexStr, 'i').test(normPath);
  }
  if (normPath === normPat || normPath.startsWith(`${normPat}/`)) return true;
  if (!normPat.includes('/') && path.posix.basename(normPath) === normPat) return true;
  return false;
}

function extractMainVerificationSummary(mainResponse) {
  const raw = String(mainResponse || '').trim();
  if (!raw) return '';
  const headingMatch = raw.match(/(?:^|\n)[ \t]*#{1,4}[ \t]+(?:verification|verificação)\b[^\n]*\n([\s\S]*?)(?=\n#{1,4}[ \t]+|$)/i);
  if (headingMatch?.[1]) return headingMatch[1].trim().slice(0, 1000);
  const lineMatch = raw.match(/(?:^|\n)[ \t]*(?:[-*][ \t]+)?(?:\*\*|`)?(?:verification|verificação)(?::(?:\*\*|`)|(?:\*\*|`)?[ \t]*:)[ \t]*([^\n]+(?:\n(?![ \t]*#{1,4}[ \t]+|[ \t]*(?:[-*][ \t]+)?(?:\*\*|`)?(?:\/analise|arquivos|files|riscos|risks)(?::|\*\*))[^\n]+)*)/i);
  return lineMatch?.[1]?.trim().slice(0, 1000) || '';
}

function normRepoPathForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getRepoRootsForCompare(repoRoot) {
  const raw = String(repoRoot || '').trim();
  if (!raw) return [];
  const roots = [path.resolve(raw)];
  try {
    if (fs.existsSync(raw)) {
      const real = fs.realpathSync(raw);
      if (normRepoPathForCompare(real) !== normRepoPathForCompare(roots[0])) {
        roots.push(real);
      }
    }
  } catch {
    // ignore realpath failures on synthetic paths
  }
  return roots;
}

function toRepoRelativePath(rawPath, repoRoot) {
  const clean = String(rawPath || '').trim();
  if (!clean || clean.includes('\0') || SCRATCH_OR_PATCH_RE.test(clean)) return null;
  if (!repoRoot) {
    if (path.isAbsolute(clean) || /^[a-zA-Z]:[\\/]/.test(clean)) return null;
    const norm = clean.replace(/\\/g, '/').replace(/^\.\//, '');
    return norm.startsWith('..') ? null : norm;
  }
  const roots = getRepoRootsForCompare(repoRoot);
  for (const root of roots) {
    const abs = path.isAbsolute(clean) || /^[a-zA-Z]:[\\/]/.test(clean) ? path.resolve(clean) : path.resolve(root, clean);
    const absCmp = normRepoPathForCompare(abs);
    const rootCmp = normRepoPathForCompare(root);
    const sep = path.sep;
    const inside = absCmp === rootCmp || absCmp.startsWith(rootCmp.endsWith(sep) ? rootCmp : rootCmp + sep);
    if (!inside) continue;
    const rel = path.relative(root, abs).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel.startsWith('..') || SCRATCH_OR_PATCH_RE.test(rel)) return null;
    return rel;
  }
  return null;
}

function collectRawEditPathValues(ev) {
  if (Array.isArray(ev?.editPaths) && ev.editPaths.length > 0) {
    return ev.editPaths.map((p) => String(p ?? '').trim()).filter(Boolean);
  }
  const raw = String(ev?.argsText || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const vals = [];
      for (const key of EDIT_PATH_KEYS) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) {
          vals.push(parsed[key].trim());
        }
      }
      return vals;
    }
  } catch {
    // ignore malformed args JSON
  }
  return [];
}

export function extractRepoEditPathsFromEvent(ev, repoRoot = '') {
  if (!FILE_EDIT_TOOL_NAMES.has(normalizeToolBaseName(ev?.tool))) return { hasPathArg: false, paths: [] };
  const rawVals = collectRawEditPathValues(ev);
  if (rawVals.length === 0) return { hasPathArg: false, paths: [] };
  const out = [];
  const seen = new Set();
  for (const raw of rawVals) {
    const rel = toRepoRelativePath(raw, repoRoot);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return { hasPathArg: true, paths: out };
}

function hasFileChangedSinceBaseline(repoRoot, relPath, baseEntry, currentEntry) {
  if (!baseEntry) return true;
  const cur =
    currentEntry !== undefined
      ? currentEntry
      : repoRoot && fs.existsSync(repoRoot)
        ? fingerprintRepoFile(repoRoot, relPath)
        : null;
  if (!cur) return false;
  if (Boolean(cur.exists) !== Boolean(baseEntry.exists)) return true;
  if (!cur.exists && !baseEntry.exists) return false;
  if (cur.sha1 && baseEntry.sha1) {
    return cur.sha1 !== baseEntry.sha1 || cur.size !== baseEntry.size;
  }
  return cur.size !== baseEntry.size || cur.mtimeMs !== baseEntry.mtimeMs;
}

function isWaitToolEvent(ev) {
  const base = normalizeToolBaseName(ev?.tool);
  if (base === 'schedule' || base === 'command_status') return true;
  if (base === 'manage_task') {
    const args = String(ev?.argsText || '');
    return !/"action"\s*:\s*"kill"/i.test(args);
  }
  return false;
}

function accumulateUsage(prev, obj) {
  if (!obj || (obj.input_tokens == null && obj.output_tokens == null && obj.cache_read_tokens == null)) {
    return prev || null;
  }
  const turnIn = Math.max(0, Number(obj.input_tokens) || 0);
  const turnOut = Math.max(0, Number(obj.output_tokens) || 0);
  const turnCache = Math.max(0, Number(obj.cache_read_tokens) || 0);
  const base = prev || {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    peak_context_tokens: 0,
    planner_turns: 0,
    last_turn: null,
  };
  return {
    input_tokens: base.input_tokens + turnIn,
    output_tokens: base.output_tokens + turnOut,
    cache_read_tokens: base.cache_read_tokens + turnCache,
    peak_context_tokens: Math.max(base.peak_context_tokens || 0, turnIn + turnCache),
    planner_turns: (base.planner_turns || 0) + 1,
    last_turn: {
      input_tokens: turnIn,
      output_tokens: turnOut,
      cache_read_tokens: turnCache,
    },
  };
}

function mergeUsageWithSubagents(baseUsage, subagentTokens) {
  const sub = subagentTokens || { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, count: 0 };
  if (!baseUsage && sub.count === 0) return null;
  const master = baseUsage || {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    peak_context_tokens: 0,
    planner_turns: 0,
    last_turn: null,
  };
  const combined_total_tokens =
    (master.input_tokens || 0) +
    (master.output_tokens || 0) +
    (master.cache_read_tokens || 0) +
    (sub.input_tokens || 0) +
    (sub.output_tokens || 0) +
    (sub.cache_read_tokens || 0);
  return {
    ...master,
    subagent_tokens: {
      input_tokens: sub.input_tokens || 0,
      output_tokens: sub.output_tokens || 0,
      cache_read_tokens: sub.cache_read_tokens || 0,
      count: sub.count || 0,
    },
    combined_total_tokens,
  };
}

export function recoverFullFinalResponse(brainDir, conversationId) {
  if (!brainDir || !conversationId) return '';
  const fullPath = path.join(brainDir, String(conversationId), '.system_generated', 'logs', 'transcript_full.jsonl');
  if (!fs.existsSync(fullPath)) return '';
  let lastText = '';
  let finalResponse = '';
  try {
    const lines = stripBom(fs.readFileSync(fullPath, 'utf8')).split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type !== 'PLANNER_RESPONSE') continue;
      const statusUpper = String(obj.status || '').toUpperCase();
      if (statusUpper === 'ERROR' || statusUpper === 'FAILED') continue;
      const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      if (typeof obj.content === 'string' && obj.content.trim()) {
        lastText = obj.content.trim();
        if (!hasTools) finalResponse = lastText;
      }
    }
  } catch {
    return '';
  }
  return finalResponse || lastText;
}

function collectTranscriptEventsFromFile(filePath, { source = 'master', role = 'master', fixedSeq = null, subId = null } = {}) {
  const events = [];
  const subagentLaunches = [];
  let usage = null;
  if (!filePath || !fs.existsSync(filePath)) return { events, subagentLaunches, lastSeq: 0, usage: null };
  let seq = 0;
  try {
    const lines = stripBom(fs.readFileSync(filePath, 'utf8')).split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type !== 'PLANNER_RESPONSE') continue;
      const statusUpper = String(obj.status || '').toUpperCase();
      if (statusUpper === 'ERROR' || statusUpper === 'FAILED') continue;
      usage = accumulateUsage(usage, obj);
      const tcs = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      for (const tc of tcs) {
        seq += 1;
        const baseName = String(tc?.name || tc?.tool_name || 'tool');
        const innerName = baseName === 'call_mcp_tool' ? unwrapMcpToolName(tc) : '';
        const tool = innerName ? `call_mcp_tool:${innerName}` : baseName;
        const rawArgs = tc?.arguments ?? tc?.args ?? tc?.input ?? '';
        const argsText = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
        events.push({
          seq: fixedSeq !== null ? fixedSeq : seq,
          tool,
          argsText,
          source,
          role,
          ...(subId ? { subId } : {}),
        });
        if (baseName === 'invoke_subagent') {
          let parsed = null;
          if (typeof rawArgs === 'string') {
            try {
              parsed = JSON.parse(rawArgs);
            } catch {
              parsed = null;
            }
          } else if (rawArgs && typeof rawArgs === 'object') {
            parsed = rawArgs;
          }
          subagentLaunches.push({
            seq,
            role: String(parsed?.Role || parsed?.role || ''),
            prompt: String(parsed?.Prompt || parsed?.prompt || ''),
            used: false,
          });
        }
      }
    }
  } catch {
    return { events: [], subagentLaunches: [], lastSeq: 0, usage: null };
  }
  return { events, subagentLaunches, lastSeq: seq, usage };
}

function listSubagentDescriptors(brainDir, primaryConvId) {
  if (!brainDir || !primaryConvId) return [];
  const subDir = path.join(brainDir, String(primaryConvId), '.system_generated', 'subagents');
  if (!fs.existsSync(subDir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(subDir).sort();
  } catch {
    return [];
  }
  const descriptors = [];
  const seenSubIds = new Set();
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(stripBom(fs.readFileSync(path.join(subDir, name), 'utf8')));
      if (!parsed || typeof parsed !== 'object') continue;
      const subId = String(parsed.conversationId || name.slice(0, -5)).trim();
      if (!subId || seenSubIds.has(subId) || subId === String(primaryConvId) || subId.includes('/') || subId.includes('\\') || subId === '..') {
        continue;
      }
      seenSubIds.add(subId);
      const desc =
        parsed.subagentDescriptor && typeof parsed.subagentDescriptor === 'object' ? parsed.subagentDescriptor : {};
      const role = [
        desc.role,
        desc.title,
        desc.agentName,
        desc.name,
        desc.typeName,
        desc.type,
        parsed.role,
        parsed.title,
        parsed.agentName,
        parsed.name,
        parsed.typeName,
        parsed.type,
      ]
        .filter(Boolean)
        .join(' ');
      descriptors.push({
        subId,
        role,
        prompt: String(desc.prompt || parsed.prompt || ''),
        state: String(parsed.state || ''),
      });
    } catch {
      // ignore malformed subagent descriptor
    }
  }
  return descriptors;
}

export function collectConversationTelemetry(brainDir, primaryConvId) {
  if (!brainDir || !primaryConvId) {
    return {
      events: [],
      subagents: [],
      usage: null,
      subagentTokens: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, count: 0 },
      combinedUsage: null,
    };
  }
  const masterLogs = path.join(brainDir, String(primaryConvId), '.system_generated', 'logs');
  const masterFull = path.join(masterLogs, 'transcript_full.jsonl');
  const masterCompact = path.join(masterLogs, 'transcript.jsonl');
  const masterFullParsed = fs.existsSync(masterFull)
    ? collectTranscriptEventsFromFile(masterFull, { source: 'master', role: 'master' })
    : null;
  const masterCompactParsed =
    fs.existsSync(masterCompact) && (!masterFullParsed || (masterFullParsed.events.length === 0 && !masterFullParsed.usage))
      ? collectTranscriptEventsFromFile(masterCompact, { source: 'master', role: 'master' })
      : null;
  let master = masterFullParsed || masterCompactParsed || { events: [], subagentLaunches: [], lastSeq: 0, usage: null };
  if (masterFullParsed && masterCompactParsed) {
    if (masterFullParsed.events.length === 0 && masterCompactParsed.events.length > 0) {
      master = { ...masterCompactParsed, usage: masterFullParsed.usage || masterCompactParsed.usage };
    } else if (!masterFullParsed.usage && masterCompactParsed.usage) {
      master = { ...masterFullParsed, usage: masterCompactParsed.usage };
    }
  }
  const events = [...master.events];
  const subagents = [];
  const subagentTokens = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, count: 0 };

  for (const desc of listSubagentDescriptors(brainDir, primaryConvId)) {
    const normRole = desc.role.toLowerCase();
    const launch =
      (normRole
        ? master.subagentLaunches.find(
            (l) => !l.used && l.role && (normRole.includes(l.role.toLowerCase()) || l.role.toLowerCase().includes(normRole)),
          )
        : null) || master.subagentLaunches.find((l) => !l.used);
    if (launch) launch.used = true;
    const launchSeq = launch ? launch.seq : -1;
    subagents.push({
      subId: desc.subId,
      role: desc.role,
      prompt: launch?.prompt || desc.prompt,
      state: desc.state,
      launchSeq,
    });
    const cLogs = path.join(brainDir, desc.subId, '.system_generated', 'logs');
    const cFull = path.join(cLogs, 'transcript_full.jsonl');
    const cCompact = path.join(cLogs, 'transcript.jsonl');
    const cPath = fs.existsSync(cFull) ? cFull : cCompact;
    const child = collectTranscriptEventsFromFile(cPath, {
      source: 'subagent',
      role: desc.role,
      fixedSeq: launchSeq,
      subId: desc.subId,
    });
    events.push(...child.events);
    if (child.usage) {
      subagentTokens.input_tokens += child.usage.input_tokens || 0;
      subagentTokens.output_tokens += child.usage.output_tokens || 0;
      subagentTokens.cache_read_tokens += child.usage.cache_read_tokens || 0;
      subagentTokens.count += 1;
    }
  }
  const combinedUsage = mergeUsageWithSubagents(master.usage, subagentTokens);
  return { events, subagents, usage: master.usage, subagentTokens, combinedUsage };
}

export function evaluateRoundVerification({
  cycle = {},
  git = {},
  baselineGit = null,
  events = [],
  subagents = [],
  mainResponse = '',
  enforced = false,
} = {}) {
  const profile =
    cycle?.verificationProfile ||
    resolveVerificationProfile({
      verificationProfile: cycle?.requestedVerificationProfile || 'auto',
      repo: cycle?.repo || '',
      repoName: cycle?.repoName || '',
      title: cycle?.title || '',
      plan: cycle?.plan || '',
      acceptanceCriteria: cycle?.acceptanceCriteria || [],
    });
  const promptProfile =
    cycle?.promptProfile ||
    resolvePromptProfile(cycle?.executorModel || '', {
      title: cycle?.title || '',
      plan: cycle?.plan || '',
      verificationProfile: profile || cycle?.verificationProfile || '',
    }).mode;

  const repoRoot = String(cycle?.repo || '').trim();
  const isNonGit = git?.isGit === false;
  const hasBaselineGit = Boolean(baselineGit && baselineGit.isGit === true && !isNonGit);
  const baseDirtyMap =
    hasBaselineGit && baselineGit.dirtyFiles && typeof baselineGit.dirtyFiles === 'object' ? baselineGit.dirtyFiles : {};
  const curDirtyMap =
    git?.dirtyFiles && typeof git.dirtyFiles === 'object'
      ? git.dirtyFiles
      : git?.fileFingerprints && typeof git.fileFingerprints === 'object'
        ? git.fileFingerprints
        : {};

  const gitPaths = isNonGit ? [] : parseGitStatusPaths(git?.status);
  const roundGitPaths = hasBaselineGit
    ? gitPaths.filter((rel) => hasFileChangedSinceBaseline(repoRoot, rel, baseDirtyMap[rel], curDirtyMap[rel]))
    : gitPaths;

  const orderedEvents = [...(Array.isArray(events) ? events : [])].sort((a, b) => (a?.seq || 0) - (b?.seq || 0));
  const transcriptEditPaths = [];
  const transcriptEditSet = new Set();
  let lastEditSeq = -1;
  let lastVisualCodeEditSeq = -1;
  let testsRan = false;
  let lastTestSeq = -1;
  let lastAgyVisionSeq = -1;
  let lastVisualSeq = -1;
  let visualSubagentId = null;
  let lastMasterEvent = null;

  const subRoleById = new Map();
  for (const sub of Array.isArray(subagents) ? subagents : []) {
    if (sub?.subId) subRoleById.set(String(sub.subId), String(sub?.role || ''));
  }

  for (const ev of orderedEvents) {
    const seq = Number(ev?.seq) || 0;
    if (ev?.source !== 'subagent') {
      lastMasterEvent = ev;
    }
    if (isFileEditEvent(ev)) {
      const extracted = extractRepoEditPathsFromEvent(ev, repoRoot);
      const allPathsFilteredOut = Boolean(repoRoot && extracted.hasPathArg && extracted.paths.length === 0);
      if (!allPathsFilteredOut) {
        for (const p of extracted.paths) {
          if (!transcriptEditSet.has(p)) {
            transcriptEditSet.add(p);
            transcriptEditPaths.push(p);
          }
        }
        if (seq > lastEditSeq) lastEditSeq = seq;
        const explicitPaths =
          extracted.paths.length > 0
            ? extracted.paths
            : Array.isArray(ev?.editPaths) && ev.editPaths.length > 0
              ? ev.editPaths.map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, ''))
              : [];
        const touchesVisualCode =
          explicitPaths.length === 0 || explicitPaths.some((p) => !isTestOrDocPath(p, profile));
        if (touchesVisualCode && seq > lastVisualCodeEditSeq) {
          lastVisualCodeEditSeq = seq;
        }
      }
    }
    if (isTestOrBuildEvent(ev)) {
      testsRan = true;
      if (seq > lastTestSeq) lastTestSeq = seq;
    }
    if (isAgyVisionEvent(ev)) {
      if (seq > lastAgyVisionSeq) lastAgyVisionSeq = seq;
    }
    if (isMultimodalVisualEvent(ev)) {
      const evRole = String(ev?.role || (ev?.subId ? subRoleById.get(String(ev.subId)) : '') || '');
      if (ev?.source === 'subagent' && ANALISE_SUBAGENT_RE.test(evRole)) continue;
      if (seq >= lastVisualSeq) {
        lastVisualSeq = seq;
        if (ev?.source === 'subagent' && ev?.subId) visualSubagentId = String(ev.subId);
      }
    }
  }

  const touchedPaths = [...new Set([...roundGitPaths, ...transcriptEditPaths])];
  const filesTouched =
    hasBaselineGit || isNonGit
      ? touchedPaths.length > 0
      : Boolean(
          touchedPaths.length > 0 ||
            (git?.status && git.status.trim()) ||
            (git?.diff && git.diff.trim()) ||
            (git?.diffStat && git.diffStat.trim()),
        );
  const onlyDocsTouched = touchedPaths.length > 0 && touchedPaths.every((p) => isDocOnlyPath(p, profile));

  const immutableViolations = [];
  const immutablePatterns = Array.isArray(cycle?.immutableFiles) ? cycle.immutableFiles : [];
  for (const tp of touchedPaths) {
    if (immutablePatterns.some((pat) => matchesImmutablePattern(tp, pat))) {
      immutableViolations.push(tp);
    }
  }

  const afterLastEdit = (seq) => (seq >= 0 ? (lastEditSeq < 0 ? true : seq > lastEditSeq) : false);
  const afterLastVisualEdit = (seq) =>
    seq >= 0 ? (lastVisualCodeEditSeq < 0 ? true : seq > lastVisualCodeEditSeq) : false;
  const testsAfterLastEdit = testsRan && afterLastEdit(lastTestSeq);
  const agyVisionRan = afterLastVisualEdit(lastAgyVisionSeq);
  const multimodalVisualInspected = afterLastVisualEdit(lastVisualSeq);

  const missingEvidence = [];
  const trimmedResponse = String(mainResponse || '').trim();
  const prematureWaitExit = Boolean(
    lastMasterEvent &&
      isWaitToolEvent(lastMasterEvent) &&
      trimmedResponse.length > 0 &&
      trimmedResponse.length < 280 &&
      PREMATURE_WAIT_MSG_RE.test(trimmedResponse),
  );
  if (prematureWaitExit) {
    missingEvidence.push('Session exited prematurely while waiting for a background task to complete.');
  }
  if (immutableViolations.length > 0) {
    missingEvidence.push(`Immutable path(s) modified: ${immutableViolations.join(', ')}`);
  }
  if (filesTouched && !onlyDocsTouched) {
    if (!testsRan) {
      missingEvidence.push('No build/test execution detected in session telemetry.');
    } else if (!testsAfterLastEdit) {
      missingEvidence.push('Build/tests were not re-run after the last repository file edit.');
    }
    if (profile === 'recomp_gfx' || profile === 'game_l10n') {
      if (!agyVisionRan) {
        missingEvidence.push(`\`agy-vision\` / QA dump audit was not executed after edits for profile "${profile}".`);
      }
      if (!multimodalVisualInspected) {
        missingEvidence.push(
          `Multimodal visual inspection of captured PNG frames (via Visual QA Inspector subagent or image tools) was not performed after edits for profile "${profile}".`,
        );
      }
    } else if (profile === 'desktop_ui') {
      if (!multimodalVisualInspected) {
        missingEvidence.push(
          'Multimodal visual inspection of captured UI states (via Visual QA Inspector subagent or image tools) was not performed after edits for profile "desktop_ui".',
        );
      }
    }
  }

  return {
    profile,
    promptProfile,
    enforced: Boolean(enforced),
    passed: missingEvidence.length === 0,
    filesTouched,
    testsRan,
    testsAfterLastEdit,
    agyVisionRan,
    multimodalVisualInspected,
    visualSubagentId,
    immutableViolations,
    missingEvidence,
    autoGateTriggered: false,
    summary: extractMainVerificationSummary(mainResponse),
  };
}

/**
 * Overlap independent read-only Evidence Gate inspections concurrently via Promise.all
 * (git snapshot, baseline resolution, transcript telemetry + full response recovery,
 * optional worktree merge status, and any extra deterministic read-only checks).
 */
export async function runOverlappedEvidenceGate({
  cycle = {},
  gitOverride = null,
  baselineGit = null,
  brainDir = null,
  convId = null,
  response = '',
  needsFullResponseRecovery = false,
  cliToolEvents = null,
  usage = null,
  enforced = false,
  extraChecks = [],
} = {}) {
  const gitPromise = gitOverride
    ? Promise.resolve(gitOverride)
    : getGitSnapshot(cycle.repo).catch(() => ({
        isGit: false,
        status: '',
        diffStat: '',
        diff: '',
      }));
  const baselinePromise = Promise.resolve(baselineGit).catch(() => null);
  const telemetryPromise = Promise.resolve().then(() => {
    let finalResponse = response;
    if (needsFullResponseRecovery || TRUNCATED_MARKER_RE.test(String(finalResponse || ''))) {
      const recovered = recoverFullFinalResponse(brainDir, convId);
      if (recovered) finalResponse = recovered;
    }
    const telemetry =
      brainDir && convId
        ? collectConversationTelemetry(brainDir, convId)
        : {
            events: [],
            subagents: [],
            usage: null,
            subagentTokens: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, count: 0 },
            combinedUsage: null,
          };
    return { finalResponse, telemetry };
  });
  const worktreePromise = cycle?.worktreePath
    ? inspectWorktreeMergeStatus(cycle.baseRepo || cycle.repo, cycle.worktreePath, cycle.worktreeBranch || '').catch(
        () => null,
      )
    : Promise.resolve(null);
  const checksList = Array.isArray(extraChecks) ? extraChecks.filter((fn) => typeof fn === 'function') : [];
  const extraResultsPromise = checksList.length
    ? Promise.all(
        checksList.map((fn) =>
          Promise.resolve()
            .then(() => fn({ cycle, convId }))
            .catch((err) => ({ ok: false, error: err?.message || String(err) })),
        ),
      )
    : Promise.resolve([]);

  const [git, resolvedBaselineGit, { finalResponse, telemetry }, worktreeStatus, extraCheckResults] = await Promise.all([
    gitPromise,
    baselinePromise,
    telemetryPromise,
    worktreePromise,
    extraResultsPromise,
  ]);

  const pollUsageTotal = usage
    ? (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0) + (Number(usage.cache_read_tokens) || 0)
    : 0;
  const telUsageTotal = telemetry.usage
    ? (Number(telemetry.usage.input_tokens) || 0) +
      (Number(telemetry.usage.output_tokens) || 0) +
      (Number(telemetry.usage.cache_read_tokens) || 0)
    : 0;
  const masterUsage = telUsageTotal >= pollUsageTotal && telemetry.usage ? telemetry.usage : usage || telemetry.usage;
  const finalUsage = mergeUsageWithSubagents(masterUsage, telemetry.subagentTokens) || masterUsage;

  let eventsForEval = telemetry.events;
  if (Array.isArray(cliToolEvents)) {
    const hasMasterInBrain = telemetry.events.some((e) => e.source === 'master');
    eventsForEval = hasMasterInBrain
      ? telemetry.events
      : [...cliToolEvents, ...telemetry.events.filter((e) => e.source === 'subagent')];
  }

  const gitForEval =
    resolvedBaselineGit?.isGit && git?.isGit !== false && git?.status
      ? {
          ...git,
          dirtyFiles: snapshotDirtyFingerprints(cycle.repo, git.status, {
            preferPaths: Object.keys(resolvedBaselineGit.dirtyFiles || {}),
          }),
        }
      : git;

  const verification = evaluateRoundVerification({
    cycle,
    git: gitForEval,
    baselineGit: resolvedBaselineGit,
    events: eventsForEval,
    subagents: telemetry.subagents,
    mainResponse: finalResponse,
    enforced,
  });

  for (const chk of extraCheckResults) {
    if (chk && chk.ok === false) {
      const msg = String(chk.message || chk.error || 'Deterministic check failed').trim();
      if (msg) {
        verification.missingEvidence.push(msg);
        verification.passed = false;
      }
    }
  }

  return {
    git,
    finalResponse,
    finalUsage,
    verification,
    worktreeStatus,
    extraCheckResults,
  };
}

function buildInSessionAnaliseBlock({ goldMode = 'gold' } = {}) {
  const normGold = normalizeGoldQualityMode(goldMode);
  const craftClause =
    normGold === 'gold'
      ? `Craft, SOTA & Optimization Bar check: ask "Would the user have to ask to redo this?" and flag naive MVP shortcuts, avoidable hot-path bottlenecks, unnecessary allocations, silent quality degradation, or unverified worst-case motion/edges without excusing \`shortcut:\`/\`ponytail:\` comments lacking proven hardware/API limits`
      : `pragmatic correctness & regression check (flag only real bugs, spec gaps, crashes, resource leaks, or security/data-loss issues — do not raise speculative SOTA or style findings on fast prototypes)`;
  return (
    `\n\nMandatory In-Session /analise Subagent Gate (Single-Session Policy — Same Model & Effort):\n` +
    `After implementing and running initial build/tests, whenever files were modified or created in the repository, before finishing this master session:\n` +
    `1. Materialize the clean diff (\`git diff HEAD\` plus relevant untracked new files, excluding lockfiles/\`target\`/\`build\`/\`dist\`/\`node_modules\`) to \`<Artifact Directory Path>/scratch/analise-diff.patch\`.\n` +
    `2. Call \`invoke_subagent\` exactly ONCE with \`TypeName: "research"\`, \`Model: "inherit"\` (exact same model and effort as this master session), and \`Role: "Clean Code Reviewer"\`, sending ONLY the clean \`/analise\` brief (\`AVISOS.md\` + guides for touched languages in \`~/.gemini/config/plugins/agy-toolkit/skills/analise/references/guias/\` + \`ponytail-review\` + ${craftClause} + literal original plan/acceptance criteria + patch path and \`--stat\`, WITHOUT any implementation summary or justification).\n` +
    `3. Receive the subagent findings back inside THIS master session: if it returns \`APPROVED — 0 findings\`, proceed to the final summary; otherwise inspect and fix ALL confirmed findings directly in this master session (single anti-loop pass — do NOT re-run \`/analise\` on the fix) and re-run builds/tests synchronously after the last edit.\n` +
    `4. Include in the final summary a \`/analise:\` line/section with \`APPROVED — 0 findings\` or 1 line per finding (\`fixed\`, \`false_positive (<reason>)\`, \`not_fixed (<reason>)\`).\n` +
    `- Scope note: this single-subagent limit applies strictly to the final end-of-session \`/analise\` code/diff review and never restricts parallel shard or blind-judge subagents during \`/traducao\` or \`/revisar-traducao\` execution.`
  );
}

function readSubagentReport(brainDir, subId) {
  const logsDir = path.join(brainDir, String(subId), '.system_generated', 'logs');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  const targetPath = fs.existsSync(fullPath) ? fullPath : compactPath;
  if (!fs.existsSync(targetPath)) return { report: '', mtimeMs: 0 };
  let lastSentMessage = '';
  let lastText = '';
  let finalResponse = '';
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(targetPath).mtimeMs || 0;
    const lines = fs.readFileSync(targetPath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type !== 'PLANNER_RESPONSE') continue;
      const statusUpper = String(obj.status || '').toUpperCase();
      if (statusUpper === 'ERROR' || statusUpper === 'FAILED') continue;
      const tcs = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      for (const tc of tcs) {
        if ((tc?.name || tc?.tool_name) !== 'send_message') continue;
        let args = tc?.args ?? tc?.arguments ?? tc?.input;
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args);
          } catch {
            args = null;
          }
        }
        const msg = args?.Message ?? args?.message;
        if (typeof msg === 'string' && msg.trim()) {
          lastSentMessage = msg.trim();
        }
      }
      if (typeof obj.content === 'string' && obj.content.trim()) {
        lastText = obj.content.trim();
        if (tcs.length === 0) finalResponse = lastText;
      }
    }
  } catch {
    return { report: '', mtimeMs: 0 };
  }
  return { report: lastSentMessage || finalResponse || lastText, mtimeMs };
}

function extractMainAnaliseSection(mainResponse) {
  const raw = String(mainResponse || '').trim();
  if (!raw) return { section: '', fixSummary: '' };
  const headingRe = /(?:^|\n)[ \t]*#{1,4}[ \t]+\/?analise\b[^\n]*\n([\s\S]*?)(?=\n#{1,4}[ \t]+|$)/i;
  const lineRe =
    /(?:^|\n)[ \t]*(?:[-*][ \t]+)?(?:\*\*|`)?\/analise(?::(?:\*\*|`)|(?:\*\*|`)?[ \t]*:)[ \t]*([\s\S]*?)(?=\n#{1,4}[ \t]+|\n[ \t]*(?:[-*][ \t]+)?(?:\*\*|`)?(?:arquivos|files|testes|tests|riscos|risks|resumo|summary|verificação|verification)(?::(?:\*\*|`)|(?:\*\*|`)?[ \t]*:)|$)/i;
  const headingMatch = raw.match(headingRe);
  const lineMatch = headingMatch ? null : raw.match(lineRe);
  const section = (headingMatch?.[0] || lineMatch?.[0] || '').trim();
  const body = (headingMatch?.[1] || lineMatch?.[1] || '').trim();
  return { section, fixSummary: body || section };
}

const NEGATED_REMOTE_PUSH_RE =
  /\b(?:do\s+not|don't|never|not|avoid|without|no)\b(?:[^.;!?\n]|\.(?!\s|$)){0,96}\b(?:git\s+)?push(?:ing)?\b/i;
const EXPLICIT_REMOTE_PUSH_RE =
  /(?:^|[\s,;:\-*(`"'])(?:git\s+push\b|push(?:ing)?\s+(?:(?:the|all|local|new|current|release|feature)\s+)?(?:(?:commits?|changes?|branch(?:es)?|tags?|head)\s+)?(?:to|onto)\s+(?:the\s+)?(?:remote\b|origin\b|upstream\b|github\b|gitlab\b|bitbucket\b|main\b|master\b|[a-z0-9._-]+\/[a-z0-9._-]+))/i;

export function planInstructsRemotePush(cycle) {
  const combined = `${String(cycle?.title || '')}\n${String(cycle?.plan || '')}`;
  for (const line of combined.split(/\r?\n/)) {
    if (!line.trim()) continue;
    for (const clause of line.split(/(?:\.(?=\s|$)|[;!?]+)/)) {
      if (!clause.trim()) continue;
      const match = EXPLICIT_REMOTE_PUSH_RE.exec(clause);
      if (!match) continue;
      const uptoMatch = clause.slice(0, match.index + match[0].length);
      if (!NEGATED_REMOTE_PUSH_RE.test(uptoMatch)) {
        return true;
      }
    }
  }
  return false;
}

const ORCHESTRATOR_ROOT_DIR = path.resolve(import.meta.dirname, '..');

function buildDriveCliHint() {
  const cliPath = path.join(ORCHESTRATOR_ROOT_DIR, 'src', 'cli.mjs');
  return (
    `- Google Drive & Colab transfers: run \`node "${cliPath}" drive status\` before asking the user to upload/download Colab archives manually;\n` +
    `  when Drive is connected, transfer packs automatically via \`node "${cliPath}" drive <list|upload|download|watch>\`.\n`
  );
}

function buildWorkerReportingInstruction(focus) {
  return `- Machine-to-machine reporting rule (Orchestrator <-> Worker): this session reports directly to Carbon/Orchestrator (NOT directly to the end user), so override interactive user-chat mode and reply strictly in precise technical English listing: (a) all modified/created files, (b) ${focus}, (c) anything not fixed/out-of-scope and items needing a separate follow-up session, plus \`Verification:\` and \`/analise:\` sections so Carbon can audit rigorously and translate into a humanized report for the user.`;
}

export function buildImplementPrompt(
  cycle,
  {
    autoAnalise = true,
    goldMode = undefined,
    enableRepoBrain = true,
    enablePreFlightPack = true,
    enableVisualQaLoop = true,
    modelId = '',
    dataDir = null,
    preflightPackOverride = undefined,
  } = {},
) {
  const effectiveModel = modelId || cycle.executorModel || 'auto';
  const effectiveGoldMode = normalizeGoldQualityMode(goldMode ?? cycle?.goldQualityMode ?? 'gold');
  const criteria = cycle.acceptanceCriteria.length
    ? `\n\nAcceptance Criteria:\n${cycle.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
    : '';
  const tail =
    buildModelDirectiveBlock(effectiveModel, cycle) +
    buildMaxQualityDirectiveBlock({ mode: effectiveGoldMode }) +
    buildFastUnifiedBuildDirectiveBlock() +
    buildVerificationLoopBlock(cycle, { enableVisualQaLoop }) +
    (autoAnalise ? buildInSessionAnaliseBlock({ goldMode: effectiveGoldMode }) : '');
  const prefix =
    `You are executing an implementation plan authored by Carbon (architect/reviewer) in repository "${cycle.repoName}" (${cycle.repo}).\n` +
    `Task: ${cycle.title}\n\n` +
    `Plan:\n`;
  const allowRemotePush = planInstructsRemotePush(cycle);
  const mid =
    `${criteria}\n\n` +
    `Instructions:\n` +
    `- Implement the plan cleanly in "${cycle.repo}".\n` +
    `- Run relevant build/tests to verify your changes.\n` +
    `- Never emit an intermediate text-only message while a command is still running (emitting text without a tool call terminates the session immediately); prefer synchronous agy-toolkit_lab/build_and_test or poll command_status until completion.\n` +
    `- Execute autonomously: avoid interactive terminal commands or run_command calls that block waiting for manual UI approval (such as git commit unless explicitly requested); prefer non-interactive MCP tools.\n` +
    buildDriveCliHint() +
    (allowRemotePush ? '' : `- Do NOT push to remote.\n`) +
    buildWorkerReportingInstruction('what was implemented, exact root causes fixed, and test results');
  const repoBrainPack = enableRepoBrain
    ? buildRepoBrainPromptBlock({
        repo: cycle.baseRepo || cycle.repo,
        dataDir,
        maxChars: 1800,
        persist: Boolean(dataDir),
      })
    : '';
  const repoBrainBlock = repoBrainPack
    ? `\n\nRepo Brain Snapshot (cached architecture, build/test commands & learned pitfalls):\n${repoBrainPack}`
    : '';
  const availForPack = Math.min(
    5500,
    Math.max(
      0,
      MAX_PROMPT_CHARS -
        prefix.length -
        mid.length -
        tail.length -
        repoBrainBlock.length -
        Math.min(String(cycle.plan || '').length, 4000) -
        128,
    ),
  );
  const preflightPack = !enablePreFlightPack
    ? ''
    : preflightPackOverride !== undefined
      ? String(preflightPackOverride || '').slice(0, availForPack)
      : buildPreFlightContextPack({
          repo: cycle.repo,
          plan: cycle.plan,
          contextFiles: cycle.contextFiles || [],
          maxChars: availForPack,
        });
  const preflightBlock = preflightPack
    ? `\n\nPre-Flight Repository Context (auto-indexed outlines — jump directly to target line ranges without redundant whole-file reads):\n${preflightPack}`
    : '';
  const planBudget = Math.max(
    400,
    MAX_PROMPT_CHARS - prefix.length - mid.length - tail.length - repoBrainBlock.length - preflightBlock.length - 64,
  );
  const boundedPlan = clipSection(cycle.plan, planBudget, 'plan truncated');
  return clipPrompt(`${prefix}${boundedPlan}${mid}${tail}${repoBrainBlock}${preflightBlock}`);
}

export function buildFixPrompt(
  cycle,
  review,
  isResume,
  {
    autoAnalise = true,
    goldMode = undefined,
    enableRepoBrain = true,
    enablePreFlightPack = true,
    enableVisualQaLoop = true,
    modelId = '',
    dataDir = null,
  } = {},
) {
  const effectiveModel = modelId || cycle.executorModel || 'auto';
  const effectiveGoldMode = normalizeGoldQualityMode(goldMode ?? cycle?.goldQualityMode ?? 'gold');
  const latestRound = cycle.rounds[cycle.rounds.length - 1];
  const tail =
    buildModelDirectiveBlock(effectiveModel, cycle) +
    buildMaxQualityDirectiveBlock({ mode: effectiveGoldMode }) +
    buildFastUnifiedBuildDirectiveBlock() +
    buildVerificationLoopBlock(cycle, { enableVisualQaLoop }) +
    (autoAnalise ? buildInSessionAnaliseBlock({ goldMode: effectiveGoldMode }) : '');
  const header = isResume
    ? `Carbon reviewed your previous round (#${cycle.iteration}) and requested fixes.`
    : `You are continuing task "${cycle.title}" in repository "${cycle.repoName}" (${cycle.repo}). Carbon reviewed round #${cycle.iteration} and requested fixes.`;
  const allowRemotePush = planInstructsRemotePush(cycle);
  const instructions =
    `\n\nInstructions:\n` +
    `- Fix every confirmed issue above cleanly in "${cycle.repo}".\n` +
    `- Re-run relevant build/tests to verify.\n` +
    `- Never emit an intermediate text-only message while a command is still running (emitting text without a tool call terminates the session immediately); prefer synchronous agy-toolkit_lab/build_and_test or poll command_status until completion.\n` +
    `- Execute autonomously: avoid interactive terminal commands or run_command calls that block waiting for manual UI approval (such as git commit unless explicitly requested); prefer non-interactive MCP tools.\n` +
    buildDriveCliHint() +
    (allowRemotePush ? '' : `- Do NOT push to remote.\n`) +
    buildWorkerReportingInstruction('exact root causes fixed and verification/test results');
  const rawSummary = review.summary ? clipSection(review.summary, 2_000, 'summary truncated') : '';
  const rawFeedback = review.feedback ? clipSection(review.feedback, 14_000, 'feedback truncated') : '';
  const reviewBlock =
    `\n\nReview Verdict: ${review.verdict}` +
    (rawSummary ? `\nReview Summary:\n${rawSummary}` : '') +
    (rawFeedback ? `\n\nRequired Fixes:\n${rawFeedback}` : '');
  let contextBlock = '';
  if (!isResume) {
    const remaining = MAX_PROMPT_CHARS - header.length - reviewBlock.length - instructions.length - tail.length - 160;
    if (remaining > 120) {
      const brainBudget = enableRepoBrain && remaining > 500 ? Math.min(1800, Math.floor(remaining * 0.35)) : 0;
      const repoBrainPack =
        brainBudget >= 160
          ? buildRepoBrainPromptBlock({
              repo: cycle.baseRepo || cycle.repo,
              dataDir,
              maxChars: brainBudget,
              persist: Boolean(dataDir),
            })
          : '';
      const repoBrainBlock = repoBrainPack
        ? `\n\nRepo Brain Snapshot (cached architecture, build/test commands & learned pitfalls):\n${repoBrainPack}`
        : '';
      const afterBrain = Math.max(0, remaining - repoBrainBlock.length);
      const workerSummaryRaw = String(latestRound?.response || '').trim();
      const workerSummaryBudget = workerSummaryRaw ? Math.min(2600, Math.floor(afterBrain * 0.28)) : 0;
      const workerSummaryBlock =
        workerSummaryBudget > 80
          ? `\n\nPrevious Round Worker Summary:\n${clipSection(workerSummaryRaw, workerSummaryBudget, 'worker summary truncated')}`
          : '';
      const diffBudget = latestRound?.diffStat ? Math.min(3_000, Math.floor(afterBrain * 0.25)) : 0;
      const diffBlock =
        diffBudget > 80
          ? `\n\nPrevious Round Diff Stat:\n${clipSection(latestRound.diffStat, diffBudget, 'diffStat truncated')}`
          : '';
      const planBudget = Math.max(0, afterBrain - workerSummaryBlock.length - diffBlock.length - 32);
      const planBlock =
        planBudget > 80 ? `\n\nOriginal Plan:\n${clipSection(cycle.plan, planBudget, 'plan truncated')}` : '';
      contextBlock = `${planBlock}${workerSummaryBlock}${diffBlock}${repoBrainBlock}`;
    }
  }
  return clipPrompt(`${header}${reviewBlock}${contextBlock}${instructions}${tail}`);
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

const QUEUE_WAIT_TOOLS = new Set([
  'build_and_test',
  'perf_profile',
  'perf_compare',
  'perf_sweep',
  'perf_validate',
  'perf_run',
  'game_smoke',
  'queue_status',
]);

export function isQueueWaitStep(stepLabel) {
  const raw = String(stepLabel || '').split(' (')[0].trim().toLowerCase();
  if (!raw) return false;
  for (const name of QUEUE_WAIT_TOOLS) {
    if (raw === name || raw.endsWith(`_${name}`) || raw.endsWith(`/${name}`) || raw.endsWith(`:${name}`)) return true;
  }
  return false;
}

function unwrapMcpToolName(tc) {
  const rawArgs = tc?.arguments ?? tc?.args ?? tc?.input;
  if (!rawArgs) return '';
  let parsed = rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      parsed = JSON.parse(rawArgs);
    } catch {
      return '';
    }
  }
  if (!parsed || typeof parsed !== 'object') return '';
  const inner = parsed.tool_name || parsed.toolName || parsed.ToolName || parsed.name || parsed.tool;
  return typeof inner === 'string' ? inner.trim() : '';
}

function readTextAutoBom(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le').replace(/^\uFEFF/, '');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return swapped.toString('utf16le').replace(/^\uFEFF/, '');
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

export function readBuildQueueSnapshot() {
  const dir =
    process.env.FILA_BUILD_DIR ||
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'fila-build');
  if (!dir || !fs.existsSync(dir)) return null;

  const paused = fs.existsSync(path.join(dir, 'pausa'));
  const fichasDir = path.join(dir, 'fichas');
  const running = [];
  const waiting = [];
  let usedPoints = 0;

  if (fs.existsSync(fichasDir)) {
    let files = [];
    try {
      files = fs.readdirSync(fichasDir);
    } catch {
      files = [];
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      let raw;
      try {
        raw = JSON.parse(readTextAutoBom(path.join(fichasDir, f)));
      } catch {
        continue;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const pid = Number(raw.pid ?? raw.Pid ?? raw.PID ?? raw.processId);
      if (!isPidAlive(pid)) continue;
      const estado = String(raw.estado ?? raw.Estado ?? raw.status ?? raw.state ?? 'espera').trim().toLowerCase();
      const isRunning = estado === 'rodando' || estado === 'running' || estado === 'executando' || estado === 'active';
      const pesoNum = Number(raw.peso ?? raw.Peso ?? raw.weight ?? 1);
      const peso = Number.isFinite(pesoNum) && pesoNum >= 1 ? Math.min(4, Math.trunc(pesoNum)) : 1;
      const item = {
        id: String(raw.id ?? raw.Id ?? f.replace(/\.json$/i, '')),
        nome: String(raw.nome ?? raw.Nome ?? raw.name ?? 'job'),
        tipo: String(raw.tipo ?? raw.Tipo ?? raw.type ?? ''),
        peso,
        pid,
        cwd: String(raw.cwd ?? raw.Cwd ?? raw.repo ?? raw.Repo ?? raw.workdir ?? raw.dir ?? '').slice(0, 260),
        cmd: String(raw.cmd ?? raw.Cmd ?? raw.command ?? '').slice(0, 120),
        inicio: raw.inicio ?? raw.Inicio ?? raw.startedAt ?? raw.criado ?? raw.Criado ?? null,
      };
      if (isRunning) {
        usedPoints += peso;
        running.push(item);
      } else {
        waiting.push(item);
      }
    }
  }

  if (usedPoints === 0 && waiting.length === 0 && !paused) {
    return null;
  }

  return {
    paused,
    used_points: usedPoints,
    capacity: 4,
    running_count: running.length,
    waiting_count: waiting.length,
    running,
    waiting,
  };
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normQueuePath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInsidePath(candidatePath, rootPath) {
  const cand = normQueuePath(candidatePath);
  const root = normQueuePath(rootPath);
  if (cand === root) return true;
  const sep = path.sep;
  return cand.startsWith(root.endsWith(sep) ? root : root + sep);
}

function queueItemBelongsToCycleRepo(item, cycle) {
  if (!item || !cycle) return false;
  const cycleRepo = String(cycle.repo || '').trim();
  const cycleRepoName = String(cycle.repoName || (cycleRepo ? path.basename(cycleRepo) : '')).trim();
  const itemCwd = String(item.cwd || '').trim();
  const itemCmd = String(item.cmd || '').trim();
  const itemNome = String(item.nome || '').trim();

  const hasAbsoluteCwd = Boolean(itemCwd && path.isAbsolute(itemCwd));
  if (hasAbsoluteCwd && cycleRepo) {
    try {
      return isSameOrInsidePath(itemCwd, cycleRepo);
    } catch {
      return false;
    }
  }

  if (cycleRepo) {
    const resolvedRepo = path.resolve(cycleRepo);
    const repoVariants = new Set([
      cycleRepo,
      resolvedRepo,
      resolvedRepo.replace(/\\/g, '/'),
      resolvedRepo.replace(/\//g, '\\'),
    ]);
    for (const variant of repoVariants) {
      if (!variant) continue;
      const cleanVariant = variant.replace(/[\\/]+$/, '');
      if (!cleanVariant) continue;
      const pathRe = new RegExp(`(?:^|[\\s"'=:])${escapeRegExp(cleanVariant)}(?:$|[\\\\/\\s"'=,:;)])`, 'i');
      for (const hay of [itemCwd, itemCmd, itemNome]) {
        if (hay && pathRe.test(hay)) return true;
      }
    }
  }

  if (cycleRepoName) {
    const nameRe = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(cycleRepoName)}(?:$|[^a-z0-9_-])`, 'i');
    for (const hay of [itemCwd, itemCmd, itemNome]) {
      if (hay && nameRe.test(hay)) return true;
    }
  }

  return false;
}

export function isBuildQueueBlockedByOtherRepo(buildQueue, cycle, running = false) {
  if (
    !running ||
    !buildQueue ||
    !cycle ||
    (cycle.status && cycle.status !== 'executing') ||
    !Array.isArray(buildQueue.running) ||
    buildQueue.running.length === 0
  ) {
    return false;
  }
  const ownRunning = [];
  const otherRunning = [];
  for (const item of buildQueue.running) {
    if (queueItemBelongsToCycleRepo(item, cycle)) ownRunning.push(item);
    else otherRunning.push(item);
  }
  if (otherRunning.length === 0 || ownRunning.length > 0) {
    return false;
  }

  const capacity = Number(buildQueue.capacity) || 4;
  const usedPoints = Number(buildQueue.used_points) || 0;
  if (!(usedPoints >= capacity || Boolean(buildQueue.paused))) {
    return false;
  }

  const waitingItems = Array.isArray(buildQueue.waiting) ? buildQueue.waiting : null;
  let hasOwnOrUnattributedWaiting = false;
  if (waitingItems && waitingItems.length > 0) {
    hasOwnOrUnattributedWaiting = waitingItems.some((item) => {
      if (queueItemBelongsToCycleRepo(item, cycle)) return true;
      const wCwd = String(item?.cwd || '').trim();
      return !(wCwd && path.isAbsolute(wCwd));
    });
  } else if (!waitingItems && (Number(buildQueue.waiting_count) || 0) > 0) {
    hasOwnOrUnattributedWaiting = true;
  }

  const latest = Array.isArray(cycle.rounds) ? cycle.rounds[cycle.rounds.length - 1] : null;
  const lastStep = Array.isArray(latest?.liveSteps) ? latest.liveSteps[latest.liveSteps.length - 1] || '' : '';
  return hasOwnOrUnattributedWaiting || isQueueWaitStep(lastStep);
}

function matchesCycleRepoOrName(candidatePath, candidateName, cycle) {
  if (!cycle) return false;
  const cycleRepos = [cycle.repo, cycle.baseRepo].map((r) => String(r || '').trim()).filter(Boolean);
  const cycleRepoName = String(cycle.repoName || (cycleRepos[0] ? path.basename(cycleRepos[0]) : ''))
    .trim()
    .toLowerCase();
  const cPath = String(candidatePath || '').trim();
  const cName = String(candidateName || '').trim().toLowerCase();

  if (cPath && path.isAbsolute(cPath) && cycleRepos.length > 0) {
    for (const r of cycleRepos) {
      try {
        if (isSameOrInsidePath(cPath, r) || isSameOrInsidePath(r, cPath)) return true;
      } catch {
        // ignore path resolution errors
      }
    }
  }
  if (cycleRepoName) {
    if (cName && cName === cycleRepoName) return true;
    if (cPath) {
      const base = path.basename(cPath).trim().toLowerCase();
      if (base && base === cycleRepoName) return true;
    }
  }
  return false;
}

const externalWorkFileCache = new Map(); // filePath -> { statKey, activeEntries }

function readCachedActiveEntries(filePath, extractActiveFn) {
  let statKey = null;
  try {
    const st = fs.statSync(filePath);
    statKey = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    externalWorkFileCache.delete(filePath);
    return [];
  }
  const cached = externalWorkFileCache.get(filePath);
  if (cached && cached.statKey === statKey) {
    return cached.activeEntries;
  }
  const parsed = readJsonSafe(filePath, null);
  const activeEntries = extractActiveFn(parsed);
  if (externalWorkFileCache.size >= 32 && !externalWorkFileCache.has(filePath)) {
    const oldest = externalWorkFileCache.keys().next().value;
    if (oldest !== undefined) externalWorkFileCache.delete(oldest);
  }
  externalWorkFileCache.set(filePath, { statKey, activeEntries });
  return activeEntries;
}

export function hasActiveExternalWorkForCycle(cycle, convId = '', dataDir = '') {
  if (!cycle) return false;

  // 1. Active or waiting fila-build queue jobs belonging to this cycle's repo
  try {
    const queueSnap = readBuildQueueSnapshot();
    if (queueSnap) {
      const running = Array.isArray(queueSnap.running) ? queueSnap.running : [];
      const waiting = Array.isArray(queueSnap.waiting) ? queueSnap.waiting : [];
      for (const item of [...running, ...waiting]) {
        if (queueItemBelongsToCycleRepo(item, cycle)) return true;
      }
    }
  } catch {
    // non-fatal
  }

  const resolvedDataDir = String(dataDir || '').trim();
  if (!resolvedDataDir) return false;

  // 2. Active Google Drive / Colab output watch jobs for this cycle or repo (stat-cached)
  try {
    const colabPath = path.join(resolvedDataDir, 'gdrive-colab-jobs.json');
    const activeJobs = readCachedActiveEntries(colabPath, (raw) => {
      const jobs = Array.isArray(raw?.jobs) ? raw.jobs : [];
      return jobs.filter((job) => {
        if (!job || typeof job !== 'object') return false;
        const st = String(job.status || '').trim().toLowerCase();
        return st === 'watching' || st === 'downloading';
      });
    });
    for (const job of activeJobs) {
      if (job.cycleId && cycle.id && String(job.cycleId).trim() === String(cycle.id).trim()) return true;
      if (matchesCycleRepoOrName(job.repoPath, job.repoName, cycle)) return true;
    }
  } catch {
    // non-fatal
  }

  // 3. Active NB3 image queue items for this repo or conversation (stat-cached)
  try {
    const nb3Path = path.join(resolvedDataDir, 'nb3-queue.json');
    const activeItems = readCachedActiveEntries(nb3Path, (raw) => {
      const items = Array.isArray(raw?.items) ? raw.items : [];
      return items.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const st = String(item.status || '').trim().toLowerCase();
        return st === 'queued' || st === 'running' || st === 'validating';
      });
    });
    const normConvId = String(convId || '').trim();
    for (const item of activeItems) {
      const itemConv = String(item?.sourceSession?.conversationId || '').trim();
      if (normConvId && itemConv && itemConv === normConvId) return true;
      if (matchesCycleRepoOrName(item.repoPath, item.repo, cycle)) return true;
    }
  } catch {
    // non-fatal
  }

  return false;
}

const NON_ERROR_TRANSCRIPT_TYPES = new Set(['USER_INPUT', 'SYSTEM_MESSAGE', 'GENERIC']);

function extractTranscriptErrorMessage(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (NON_ERROR_TRANSCRIPT_TYPES.has(obj.type)) return '';
  const explicitErr = extractStateError(obj.error);
  if (explicitErr) return explicitErr;
  const typeStr = String(obj.type || '');
  const eventStr = String(obj.event || '');
  const statusStr = String(obj.status || '');
  const isErrorEvent =
    /error|fail/i.test(typeStr) ||
    eventStr.toLowerCase() === 'error' ||
    statusStr === 'ERROR' ||
    statusStr === 'FAILED';
  if (!isErrorEvent) return '';
  const msg =
    extractStateError(obj.message) ||
    extractStateError(obj.reason) ||
    extractStateError(obj.detail);
  if (msg) return msg;
  if (typeof obj.content === 'string' && obj.content.trim()) return obj.content.trim();
  if (/error|fail/i.test(typeStr) || eventStr.toLowerCase() === 'error') {
    return typeStr || eventStr;
  }
  return '';
}

function evaluateConversationIdle({ activeModel, st, progress, stepCount, sawCancelling }) {
  const effectiveError = extractStateError(st?.error) || progress.transcriptError || '';
  if (effectiveError) {
    return { kind: 'error', error: effectiveError, silentEmpty: false, response: progress.finalResponse };
  }
  if (sawCancelling && !progress.hasFinalPlanner) {
    return { kind: 'cancelled', error: 'Cancelled inside Antigravity session.', response: progress.finalResponse };
  }
  const silentEmpty =
    isClaudeTranslationModel(activeModel) &&
    stepCount === 0 &&
    progress.steps.length === 0 &&
    !progress.hasFinalPlanner &&
    !String(progress.finalResponse || '').trim();
  if (silentEmpty) {
    return {
      kind: 'error',
      error: `Antigravity Claude session (${activeModel}) exited idle with 0 steps and no response.`,
      silentEmpty: true,
      response: '',
    };
  }
  const response =
    progress.finalResponse ||
    (progress.hasFinalPlanner || progress.steps.length > 0 ? String(st?.summary || '').trim() : '');
  return { kind: 'completed', response, error: null };
}

function processTranscriptLine(line, state) {
  if (!line) return;
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== '{') return;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return;
  }
  const errMsg = extractTranscriptErrorMessage(obj);
  if (errMsg) {
    state.transcriptError = errMsg;
    return;
  }
  if (obj?.type !== 'PLANNER_RESPONSE') return;
  const statusUpper = String(obj.status || '').toUpperCase();
  if (statusUpper === 'ERROR' || statusUpper === 'FAILED') return;
  // A subsequent healthy PLANNER_RESPONSE indicates the session continued past any earlier transient error.
  state.transcriptError = '';
  const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
  if (hasTools) {
    for (const tc of obj.tool_calls) {
      const baseName = tc?.name || tc?.tool_name || 'tool';
      const innerName = baseName === 'call_mcp_tool' ? unwrapMcpToolName(tc) : '';
      const name = innerName ? `call_mcp_tool:${innerName}` : baseName;
      state.steps.push(`${name} (${obj.status || 'DONE'})`);
    }
  }
  const truncatedFields = Array.isArray(obj.truncated_fields) ? obj.truncated_fields : [];
  const contentTruncated = truncatedFields.includes('content');
  if (typeof obj.content === 'string' && obj.content.trim()) {
    state.lastText = obj.content.trim();
    state.lastTextTruncated = contentTruncated;
    if (!hasTools) {
      state.finalResponse = state.lastText;
      state.hasFinalPlanner = true;
      state.finalResponseTruncated = contentTruncated;
    }
  }
  const nextUsage = accumulateUsage(state.usage, obj);
  if (nextUsage) {
    state.usage = nextUsage;
  }
}

export function readTranscriptProgress(brainDir, conversationId, cache = null) {
  const empty = {
    steps: [],
    finalResponse: '',
    transcriptError: '',
    usage: null,
    hasFinalPlanner: false,
    mtimeMs: 0,
    byteLength: 0,
  };
  if (!brainDir || !conversationId) return empty;
  const filePath = path.join(brainDir, String(conversationId), '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(filePath)) return empty;
  try {
    if (cache && typeof cache === 'object') {
      const fd = fs.openSync(filePath, 'r');
      try {
        const stat = fs.fstatSync(fd);
        const needReset =
          cache.filePath !== filePath ||
          typeof cache.offset !== 'number' ||
          stat.size < cache.offset ||
          !Array.isArray(cache.steps);
        if (needReset) {
          cache.filePath = filePath;
          cache.offset = 0;
          cache.pendingBytes = Buffer.alloc(0);
          cache.steps = [];
          cache.finalResponse = '';
          cache.lastText = '';
          cache.finalResponseTruncated = false;
          cache.lastTextTruncated = false;
          cache.transcriptError = '';
          cache.usage = null;
          cache.hasFinalPlanner = false;
        }
        const toRead = stat.size - cache.offset;
        if (toRead > 0) {
          const buf = Buffer.allocUnsafe(toRead);
          let totalRead = 0;
          while (totalRead < toRead) {
            const n = fs.readSync(fd, buf, totalRead, toRead - totalRead, cache.offset + totalRead);
            if (n <= 0) break;
            totalRead += n;
          }
          cache.offset += totalRead;
          const chunk = totalRead === toRead ? buf : buf.subarray(0, totalRead);
          const combined = cache.pendingBytes?.length ? Buffer.concat([cache.pendingBytes, chunk]) : chunk;
          const lastNl = combined.lastIndexOf(0x0a);
          if (lastNl >= 0) {
            const completeText = combined.subarray(0, lastNl).toString('utf8');
            for (const line of completeText.split(/\r?\n/)) {
              processTranscriptLine(line, cache);
            }
            const tail = combined.subarray(lastNl + 1);
            cache.pendingBytes = tail.length ? Buffer.from(tail) : Buffer.alloc(0);
          } else {
            cache.pendingBytes = Buffer.from(combined);
          }
          if (cache.pendingBytes.length > 0) {
            const tailStr = cache.pendingBytes.toString('utf8').trim();
            if (tailStr) {
              try {
                JSON.parse(tailStr);
                processTranscriptLine(tailStr, cache);
                cache.pendingBytes = Buffer.alloc(0);
              } catch {
                // incomplete trailing JSON line; wait for next chunk
              }
            } else {
              cache.pendingBytes = Buffer.alloc(0);
            }
          }
        }
        let finalResp = cache.finalResponse || cache.lastText;
        const needsFull =
          Boolean(cache.finalResponse ? cache.finalResponseTruncated : cache.lastTextTruncated) ||
          TRUNCATED_MARKER_RE.test(finalResp);
        if (needsFull) {
          const recovered = recoverFullFinalResponse(brainDir, conversationId);
          if (recovered) finalResp = recovered;
        }
        return {
          steps: [...cache.steps],
          finalResponse: finalResp,
          transcriptError: cache.transcriptError || '',
          usage: cache.usage,
          hasFinalPlanner: cache.hasFinalPlanner,
          mtimeMs: stat.mtimeMs || 0,
          byteLength: stat.size || 0,
        };
      } finally {
        fs.closeSync(fd);
      }
    }

    const stat = fs.statSync(filePath);
    const lines = stripBom(fs.readFileSync(filePath, 'utf8')).split(/\r?\n/).filter(Boolean);
    const state = {
      steps: [],
      finalResponse: '',
      lastText: '',
      finalResponseTruncated: false,
      lastTextTruncated: false,
      transcriptError: '',
      usage: null,
      hasFinalPlanner: false,
    };
    for (const line of lines) {
      processTranscriptLine(line, state);
    }
    let finalResp = state.finalResponse || state.lastText;
    const needsFull =
      Boolean(state.finalResponse ? state.finalResponseTruncated : state.lastTextTruncated) ||
      TRUNCATED_MARKER_RE.test(finalResp);
    if (needsFull) {
      const recovered = recoverFullFinalResponse(brainDir, conversationId);
      if (recovered) finalResp = recovered;
    }
    return {
      steps: state.steps,
      finalResponse: finalResp,
      transcriptError: state.transcriptError || '',
      usage: state.usage,
      hasFinalPlanner: state.hasFinalPlanner,
      mtimeMs: stat.mtimeMs || 0,
      byteLength: stat.size || 0,
    };
  } catch {
    return empty;
  }
}

export function collectCycleConversationIds(cycle, brainDir = null) {
  if (!cycle || typeof cycle !== 'object') return [];
  const seen = new Set();
  const ids = [];
  const parentIds = [];
  const addId = (val, isParent = false) => {
    if (!val) return;
    const s = String(val).trim();
    if (!s || s === '.' || s === '..' || s.includes('/') || s.includes('\\')) return;
    if (!seen.has(s)) {
      seen.add(s);
      ids.push(s);
    }
    if (isParent && !parentIds.includes(s)) {
      parentIds.push(s);
    }
  };

  addId(cycle.conversationId, true);
  if (Array.isArray(cycle.conversationIds)) {
    for (const cid of cycle.conversationIds) addId(cid, true);
  }
  if (Array.isArray(cycle.rounds)) {
    for (const r of cycle.rounds) {
      if (!r || typeof r !== 'object') continue;
      addId(r.conversationId, true);
      addId(r.analise?.conversationId, true);
      addId(r.analise?.subagentConversationId, true);
      addId(r.analise?.fixConversationId, true);
      addId(r.verification?.visualSubagentId, false);
    }
  }

  if (brainDir) {
    for (const parentConvId of parentIds) {
      for (const desc of listSubagentDescriptors(brainDir, parentConvId)) {
        addId(desc.subId, false);
      }
    }
  }

  return ids;
}

export class LoopExecutor extends EventEmitter {
  constructor({ store, config }) {
    super();
    this.store = store;
    this.config = config;
    this.activeRuns = new Map(); // cycleId -> { kind, child?, pollTimer?, repo, rKey, iteration, stopped, finalizing }
    this.repoLocks = new Map(); // normalized repo -> cycleId
    this.lingeringConversations = new Map(); // normalized repo -> Set<convId>
    this.pausedCycles = new Set();
    this._controlTimer = null;
    this._lastBridgeCheckAt = 0;
    this._lastBridgeUpdatedAt = '';
  }

  refreshLsFromBridge({ force = false } = {}) {
    if (this.config.explicitLsAddress) return false;
    const now = Date.now();
    if (!force && now - this._lastBridgeCheckAt < 1000) return false;
    this._lastBridgeCheckAt = now;
    const bridge = readLsBridge(this.store?.dataDir);
    if (!bridge || !bridge.lsAddress || !bridge.csrfToken) return false;
    if (!this.config.lsAddress || !this.config.csrfToken || force || bridge.updatedAt !== this._lastBridgeUpdatedAt) {
      const changed =
        this.config.lsAddress !== bridge.lsAddress ||
        this.config.csrfToken !== bridge.csrfToken;
      this.config.lsAddress = bridge.lsAddress;
      this.config.csrfToken = bridge.csrfToken;
      this._lastBridgeUpdatedAt = bridge.updatedAt;
      return changed;
    }
    return false;
  }

  hasConversationService() {
    const mode = this.config.executionBackend || 'auto';
    if (mode === 'cli') return false;
    this.refreshLsFromBridge();
    return Boolean(this.config.lsAddress && this.config.csrfToken);
  }

  startControlWatcher(intervalMs = 1000) {
    if (this._controlTimer) return;
    let lastSweepAt = 0;
    this._controlTimer = setInterval(() => {
      try {
        const cmds = this.store.drainControlCommands();
        for (const cmd of cmds) {
          this.applyControl(cmd.cycleId, cmd.action);
        }
      } catch {
        // non-fatal
      }
      const now = Date.now();
      if (now - lastSweepAt >= 30_000) {
        lastSweepAt = now;
        try {
          const ld = resolveLiveCycleDefaults(this.config);
          if (ld.autoCleanCompleted && (ld.autoCleanPolicy === '15m' || ld.autoCleanPolicy === 'keep3')) {
            void this.autoCleanCompletedCycles({ nowMs: now }).catch(() => {});
          }
        } catch {
          // non-fatal
        }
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
    const resolved = repo ? path.resolve(String(repo)) : '';
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  _lockKeyForCycle(cycle) {
    return this._repoKey(cycle?.worktreePath || cycle?.repo || '');
  }

  _buildWorktreeSpawnEnv(cycle) {
    const env = { ...process.env, AGY_TOOLKIT_DISABLE_LS_BRIDGE: '1' };
    if (cycle?.worktreePath) {
      const baseDir = cycle.baseRepo || cycle.repo;
      if (!env.SCCACHE_DIR) {
        const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        env.SCCACHE_DIR = path.join(localAppData, 'agy-toolkit', 'sccache');
      }
      if (!env.CARGO_TARGET_DIR && baseDir && fs.existsSync(path.join(baseDir, 'Cargo.toml'))) {
        env.CARGO_TARGET_DIR = path.join(baseDir, 'target');
      }
    }
    return env;
  }

  isRunning(cycleId) {
    return this.activeRuns.has(cycleId);
  }

  getRepoLockOwner(repo, worktreePath = '') {
    return this.repoLocks.get(this._repoKey(worktreePath || repo)) || null;
  }

  _ensureCycleModelAndProfiles(cycle) {
    if (!cycle.executorModel || cycle.executorModel === 'auto') {
      cycle.executorModel = resolveCycleExecutorModel({
        executor: 'auto',
        title: cycle.title,
        plan: cycle.plan,
      });
    }
    const requestedProfile = String(cycle.requestedVerificationProfile || cycle.verificationProfile || 'auto')
      .trim()
      .toLowerCase();
    const liveDefaults = resolveLiveCycleDefaults(this.config);
    let resolvedProfile = resolveVerificationProfile({
      verificationProfile: requestedProfile || 'auto',
      repo: cycle.repo,
      repoName: cycle.repoName,
      title: cycle.title,
      plan: cycle.plan,
      acceptanceCriteria: cycle.acceptanceCriteria,
    });
    if (!liveDefaults.enableVisualQaLoop && (!requestedProfile || requestedProfile === 'auto') && resolvedProfile !== 'headless_core') {
      resolvedProfile = 'headless_core';
    }
    cycle.verificationProfile = resolvedProfile;
    cycle.promptProfile = resolvePromptProfile(cycle.executorModel, {
      title: cycle.title,
      plan: cycle.plan,
      verificationProfile: resolvedProfile,
    }).mode;
    return cycle;
  }

  _maybeAutoDispatchEvidenceFix(cycle, round, verification) {
    if (
      !verification ||
      !verification.enforced ||
      verification.passed ||
      this.pausedCycles.has(cycle.id) ||
      cycle.status === 'paused' ||
      cycle.status === 'stopped' ||
      (cycle.autoEvidenceRetries || 0) >= 1 ||
      cycle.iteration >= cycle.maxIterations
    ) {
      return false;
    }
    this.store.incrementAutoEvidenceRetries(cycle.id);
    const feedbackLines = [
      `Automatic Evidence Gate blocked round #${round.iteration} (profile: ${verification.profile}).`,
      ...verification.missingEvidence.map((m, i) => `${i + 1}. ${m}`),
      '',
      'Complete ALL missing verification steps now (do not skip them):',
      '- Revert any unintended edits to immutable/locked paths immediately.',
      '- Run build/tests synchronously AFTER your final repository edit.',
      ...(verification.profile === 'recomp_gfx' || verification.profile === 'game_l10n'
        ? [
            '- Execute agy-vision deterministic checks (av_check_dump / av_check_l10n / av_run_scene / insert_qa_vision) after edits.',
            '- Delegate multimodal visual inspection of captured PNG frames to a Helium Medium (flash) subagent (Role: "Visual QA Inspector").',
          ]
        : verification.profile === 'desktop_ui'
          ? [
              '- Capture real UI states and delegate multimodal PNG inspection to a Helium Medium (flash) subagent (Role: "Visual QA Inspector").',
            ]
          : []),
    ];
    this.store.recordReview(cycle.id, {
      verdict: 'changes_requested',
      summary: `[Evidence Gate] Missing verification evidence (${verification.profile})`,
      feedback: feedbackLines.join('\n'),
    });
    const latestCycle = this.store.getCycle(cycle.id);
    const latestRound = latestCycle?.rounds?.[latestCycle.rounds.length - 1];
    const launched = latestRound?.review ? this.startFix(cycle.id, latestRound.review) : { started: false };
    if (launched.started) {
      this.emit('evidence_gate_retry', {
        cycleId: cycle.id,
        fromIteration: round.iteration,
        toIteration: launched.iteration,
        profile: verification.profile,
      });
      return true;
    }
    return false;
  }

  startImplementation(cycleId) {
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) throw new Error(`Cycle not found: ${cycleId}`);
    this.store.supersedeIdleRepoCycles?.(cycle, { excludeCycleIds: this.activeRuns });
    this._ensureCycleModelAndProfiles(cycle);
    const liveDefaults = resolveLiveCycleDefaults(this.config);
    const autoAnalise = resolveCycleAutoAnalise(cycle, this.config);
    const goldMode = cycle.goldQualityMode || liveDefaults.goldQualityMode;
    const dataDir = this.store?.dataDir || null;
    const promptBuilder = (modelId, preflightPackOverride = undefined) =>
      buildImplementPrompt(cycle, {
        autoAnalise,
        goldMode,
        enableRepoBrain: liveDefaults.enableRepoBrain,
        enablePreFlightPack: liveDefaults.enablePreFlightPack,
        enableVisualQaLoop: liveDefaults.enableVisualQaLoop,
        modelId,
        dataDir,
        preflightPackOverride,
      });
    // Build initial placeholder prompt without running the sync preflight scan twice when async preflight is enabled
    const prompt = promptBuilder(cycle.executorModel, liveDefaults.enablePreFlightPack ? '' : undefined);
    const preflightPromise = liveDefaults.enablePreFlightPack
      ? buildPreFlightContextPackAsync({
          repo: cycle.repo,
          title: cycle.title,
          plan: cycle.plan,
          contextFiles: cycle.contextFiles || [],
          agyEngineBin: this.config.agyEngineBin,
          timeoutMs: this.config.contextPackTimeoutMs || 2000,
        }).catch(() => undefined)
      : Promise.resolve(undefined);
    return this._launchRound(cycle, {
      kind: 'implement',
      prompt,
      fallbackPrompt: prompt,
      promptBuilder,
      fallbackPromptBuilder: promptBuilder,
      preflightPromise,
      resume: false,
    });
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
    this._ensureCycleModelAndProfiles(cycle);
    const liveDefaults = resolveLiveCycleDefaults(this.config);
    const useConversationApi = this.hasConversationService();
    const resume = !useConversationApi && Boolean(cycle.conversationId);
    const autoAnalise = resolveCycleAutoAnalise(cycle, this.config);
    const goldMode = cycle.goldQualityMode || liveDefaults.goldQualityMode;
    const dataDir = this.store?.dataDir || null;
    const promptOpts = {
      autoAnalise,
      goldMode,
      enableRepoBrain: liveDefaults.enableRepoBrain,
      enablePreFlightPack: liveDefaults.enablePreFlightPack,
      enableVisualQaLoop: liveDefaults.enableVisualQaLoop,
      dataDir,
    };
    const promptBuilder = (modelId) => buildFixPrompt(cycle, review, resume, { ...promptOpts, modelId });
    const fallbackPromptBuilder = resume
      ? (modelId) => buildFixPrompt(cycle, review, false, { ...promptOpts, modelId })
      : promptBuilder;
    const prompt = promptBuilder(cycle.executorModel);
    const fallbackPrompt = fallbackPromptBuilder(cycle.executorModel);
    return this._launchRound(cycle, {
      kind: 'fix',
      prompt,
      fallbackPrompt,
      promptBuilder,
      fallbackPromptBuilder,
      resume,
    });
  }

  _launchRound(
    cycle,
    {
      kind,
      prompt,
      fallbackPrompt = prompt,
      promptBuilder = null,
      fallbackPromptBuilder = null,
      preflightPromise = null,
      resume,
    },
  ) {
    const rKey = this._lockKeyForCycle(cycle);
    const lockOwner = this.repoLocks.get(rKey);
    if (lockOwner && lockOwner !== cycle.id) {
      throw new Error(`Repository "${cycle.repoName}" is busy with active cycle ${lockOwner}.`);
    }
    if (this.activeRuns.has(cycle.id)) {
      throw new Error(`Cycle ${cycle.id} is already running.`);
    }

    this._ensureCycleModelAndProfiles(cycle);
    const baselineGitPromise = captureBaselineSnapshot(cycle.repo).catch(() => ({
      isGit: false,
      status: '',
      dirtyFiles: {},
    }));
    const round = this.store.beginRound(cycle.id, {
      kind,
      prompt,
      model: cycle.executorModel,
    });

    if (this.hasConversationService()) {
      return this._launchViaConversationService(cycle, round, {
        kind,
        prompt,
        fallbackPrompt,
        promptBuilder,
        fallbackPromptBuilder,
        preflightPromise,
        rKey,
        resume,
        baselineGit: baselineGitPromise,
      });
    }
    if (this.config.executionBackend === 'conversation') {
      this.store.finishRound(cycle.id, round.iteration, {
        status: 'failed',
        error: 'executionBackend="conversation" requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN.',
      });
      throw new Error('executionBackend="conversation" requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN.');
    }
    return this._launchViaCli(cycle, round, {
      prompt,
      fallbackPrompt,
      promptBuilder,
      fallbackPromptBuilder,
      preflightPromise,
      resume,
      rKey,
      baselineGit: baselineGitPromise,
    });
  }

  _markLingering(rKey, convId) {
    if (!rKey || !convId) return;
    let set = this.lingeringConversations.get(rKey);
    if (!set) {
      set = new Set();
      this.lingeringConversations.set(rKey, set);
    }
    set.add(String(convId));
  }

  _clearLingering(rKey, convId) {
    const set = this.lingeringConversations.get(rKey);
    if (!set) return;
    set.delete(String(convId));
    if (set.size === 0) this.lingeringConversations.delete(rKey);
  }

  async _callWithLsRetry(requestFn) {
    try {
      return await requestFn();
    } catch (err) {
      const status = Number(err?.status) || 0;
      const retryable = !status || status === 401 || status === 403;
      if (!retryable) throw err;
      const prevAddr = this.config.lsAddress;
      const prevToken = this.config.csrfToken;
      this.refreshLsFromBridge({ force: true });
      if (
        this.config.lsAddress &&
        this.config.csrfToken &&
        (this.config.lsAddress !== prevAddr || this.config.csrfToken !== prevToken)
      ) {
        return await requestFn();
      }
      throw err;
    }
  }

  async _callConversationApi(method, body, { timeoutMs = 15_000 } = {}) {
    return this._callWithLsRetry(async () => {
      const res = await fetch(`http://${this.config.lsAddress}/product.v1.ConversationService/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': this.config.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`${method} HTTP ${res.status}: ${text.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      return text ? JSON.parse(text) : {};
    });
  }

  async _callLanguageServerApi(method, body) {
    return this._callWithLsRetry(async () => {
      const res = await fetch(`http://${this.config.lsAddress}/exa.language_server_pb.LanguageServerService/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': this.config.csrfToken,
          'x-antigravity-csrf-token': this.config.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`${method} HTTP ${res.status}: ${text.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      return text ? JSON.parse(text) : {};
    });
  }

  async _cancelRemoteConversation(convId, { drainMs } = {}) {
    if (!convId || !this.hasConversationService()) {
      return { stopped: true, runState: 'UNKNOWN' };
    }
    // product.v1.ConversationService has no cancel RPC (only Create/List/Get/Update/Delete);
    // non-destructive cancellation is exposed on LanguageServerService on the same LS address.
    try {
      await this._callLanguageServerApi('CancelCascadeInvocation', {
        cascadeId: String(convId),
        killBackgroundTasks: true,
      });
    } catch {
      try {
        await this._callLanguageServerApi('ForceStopCascadeTree', {
          conversationId: String(convId),
        });
      } catch {
        // graceful fallback on mock/older servers or unreachable LS
      }
    }

    const maxDrain = Math.max(0, Number(drainMs ?? this.config.cancelDrainMs ?? 8000));
    const deadline = Date.now() + maxDrain;
    const stepMs = Math.min(250, Math.max(25, this.config.pollIntervalMs || 250));
    let lastRunState = 'UNKNOWN';
    let networkErrors = 0;

    while (true) {
      try {
        const conv = await this._callConversationApi('GetConversation', { conversationId: String(convId) });
        networkErrors = 0;
        const st = conv?.state || conv?.conversation?.state || {};
        const rs = String(st.runState || '');
        lastRunState = rs || 'RUN_STATE_IDLE';
        if (rs !== 'RUN_STATE_RUNNING' && rs !== 'RUN_STATE_CANCELLING') {
          return { stopped: true, runState: lastRunState };
        }
      } catch (err) {
        const httpStatus = Number(err?.status) || 0;
        if (httpStatus === 404) {
          return { stopped: true, runState: 'NOT_FOUND' };
        }
        if (!httpStatus) {
          networkErrors += 1;
          if (networkErrors >= 2 || err?.cause?.code === 'ECONNREFUSED') {
            return { stopped: false, runState: lastRunState === 'UNKNOWN' ? 'UNREACHABLE' : lastRunState };
          }
        }
        if (Date.now() >= deadline) {
          return { stopped: false, runState: lastRunState };
        }
      }
      if (Date.now() >= deadline) {
        return { stopped: false, runState: lastRunState };
      }
      await new Promise((r) => setTimeout(r, Math.min(stepMs, Math.max(10, deadline - Date.now()))));
    }
  }

  async reconcileStartupState(reason = 'Server restarted while round was executing.') {
    const reconciled = this.store.reconcileOrphanedCycles(reason);
    if (!this.hasConversationService() || reconciled.length === 0) return reconciled;

    const seen = new Set();
    for (const entry of reconciled) {
      const rKey = this._repoKey(entry.repo);
      for (const cid of entry.conversationIds || []) {
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        const res = await this._cancelRemoteConversation(cid);
        if (!res.stopped) {
          this._markLingering(rKey, cid);
        }
      }
    }
    return reconciled;
  }

  async _ensureRepoConversationsIdle(cycle, rKey) {
    const candidates = new Set();
    const lingering = this.lingeringConversations.get(rKey);
    if (lingering) {
      for (const cid of lingering) candidates.add(cid);
    }
    let checkedLatestPrev = false;
    for (const c of this.store.listCycles(30)) {
      if (this._repoKey(c.repo) !== rKey) continue;
      const hasRunningRound = Array.isArray(c.rounds) && c.rounds.some((r) => r?.status === 'running');
      if (c.status === 'executing' || hasRunningRound) {
        if (c.conversationId) candidates.add(String(c.conversationId));
        if (Array.isArray(c.conversationIds)) {
          for (const cid of c.conversationIds) if (cid) candidates.add(String(cid));
        }
        if (Array.isArray(c.rounds)) {
          for (const r of c.rounds) if (r?.conversationId) candidates.add(String(r.conversationId));
        }
      }
      if (!checkedLatestPrev && c.id !== cycle.id) {
        checkedLatestPrev = true;
        if (c.status === 'stopped' || c.status === 'failed') {
          let latestCid = c.conversationId ? String(c.conversationId) : '';
          if (!latestCid && Array.isArray(c.rounds)) {
            for (let i = c.rounds.length - 1; i >= 0; i--) {
              if (c.rounds[i]?.conversationId) {
                latestCid = String(c.rounds[i].conversationId);
                break;
              }
            }
          }
          if (latestCid) candidates.add(latestCid);
        }
      }
    }

    for (const cid of candidates) {
      let conv;
      try {
        conv = await this._callConversationApi('GetConversation', { conversationId: cid });
      } catch (err) {
        const httpStatus = Number(err?.status) || 0;
        if (httpStatus === 404) {
          this._clearLingering(rKey, cid);
          continue;
        }
        // Network / connection failure (LS unreachable): rethrow so auto mode can fall back to CLI.
        if (!httpStatus) throw err;
        continue;
      }

      const st = conv?.state || conv?.conversation?.state || {};
      const rs = String(st.runState || '');
      if (rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING') {
        const cancelRes = await this._cancelRemoteConversation(cid);
        if (cancelRes.stopped) {
          this._clearLingering(rKey, cid);
          continue;
        }
        this._markLingering(rKey, cid);
        return {
          ok: false,
          conversationId: cid,
          runState: cancelRes.runState,
          error: `Repository "${cycle.repoName}" still has active Antigravity conversation ${cid} (${cancelRes.runState}); stop it in Antigravity before launching a new round.`,
        };
      }
      this._clearLingering(rKey, cid);
    }

    return { ok: true };
  }

  async _inspectChildSubagents(convId, subTracker, currentParentTranscriptBytes = 0) {
    if (!this.config.brainDir || !convId) {
      return { hasRunningChild: false, childProgressed: false };
    }
    const subDir = path.join(this.config.brainDir, String(convId), '.system_generated', 'subagents');
    if (!fs.existsSync(subDir)) {
      return { hasRunningChild: false, childProgressed: false };
    }
    let entries;
    try {
      entries = fs.readdirSync(subDir);
    } catch {
      return { hasRunningChild: false, childProgressed: false };
    }
    const tracker = subTracker && typeof subTracker === 'object' ? subTracker : {};
    if (!(tracker.childBytes instanceof Map)) {
      tracker.childBytes = new Map();
    }
    const activeSubIds = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(stripBom(fs.readFileSync(path.join(subDir, name), 'utf8')));
        if (!parsed || typeof parsed !== 'object') continue;
        if (String(parsed.state || '') === 'SUBAGENT_STATE_KILLED') continue;
        const subId = String(parsed.conversationId || name.slice(0, -5)).trim();
        if (!subId || subId === String(convId) || subId.includes('/') || subId.includes('\\') || subId === '..') {
          continue;
        }
        activeSubIds.push(subId);
      } catch {
        // ignore unreadable/partial descriptor
      }
    }
    if (activeSubIds.length === 0) {
      return { hasRunningChild: false, childProgressed: false };
    }

    let hasRunningChild = false;
    let childProgressed = false;
    await Promise.all(
      activeSubIds.map(async (subId) => {
        const childTranscript = path.join(this.config.brainDir, subId, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = fs.statSync(childTranscript);
          const size = st.size || 0;
          const prev = tracker.childBytes.get(subId) ?? 0;
          if (size > prev) {
            tracker.childBytes.set(subId, size);
            childProgressed = true;
          }
        } catch {
          // child transcript may not exist yet
        }
        try {
          const childConv = await this._callConversationApi('GetConversation', { conversationId: subId });
          const childState = childConv?.state || childConv?.conversation?.state || {};
          const childRs = String(childState.runState || '');
          if ((childRs && childRs !== 'RUN_STATE_IDLE') || childState.notFullyIdle === true) {
            hasRunningChild = true;
          }
        } catch {
          // ignore 404 or transient errors on child conversation
        }
      }),
    );

    if (hasRunningChild) {
      tracker.lastChildBusyAtMs = Date.now();
      tracker.parentBytesAtChildBusy = Number(currentParentTranscriptBytes) || 0;
    }
    return { hasRunningChild, childProgressed };
  }

  _tryAdvanceQuotaFallback(
    cycle,
    round,
    { activeModel, startedAsClaude, triedModels, errorText = '', stepCount = 0, silentEmpty = false },
  ) {
    if (stepCount > 1) return null;
    if (!isClaudeTranslationModel(activeModel) && !startedAsClaude) return null;
    const isSilentClaude = Boolean(silentEmpty && stepCount === 0 && isClaudeTranslationModel(activeModel));
    if (!isSilentClaude) {
      if (!errorText || !CLAUDE_QUOTA_ERROR_RE.test(String(errorText))) return null;
    }
    const nextModel = nextQuotaFallbackModel(activeModel, { fromClaudeFallback: startedAsClaude });
    if (!nextModel || triedModels.has(nextModel)) return null;
    triedModels.add(nextModel);
    round.model = nextModel;
    cycle.executorModel = nextModel;
    cycle.promptProfile = resolvePromptProfile(nextModel, {
      title: cycle.title,
      plan: cycle.plan,
      verificationProfile: cycle.verificationProfile || '',
    }).mode;
    if (isClaudeTranslationModel(activeModel) && !isClaudeTranslationModel(nextModel)) {
      try {
        markRouterClaudeQuotaExhausted({ config: this.config });
      } catch {
        // best-effort sync with model-router.json
      }
    }
    const reasonLabel = isSilentClaude ? 'Silent 0-step exit' : 'Quota/limit';
    this.store.pushLiveStep(
      cycle.id,
      round.iteration,
      `${reasonLabel} on ${activeModel} — falling back to ${nextModel}`,
      { forceFlush: true },
    );
    return nextModel;
  }

  _launchViaConversationService(
    cycle,
    round,
    {
      kind,
      prompt,
      fallbackPrompt = prompt,
      promptBuilder = null,
      fallbackPromptBuilder = null,
      preflightPromise = null,
      rKey,
      resume,
      baselineGit = null,
    },
  ) {
    this.repoLocks.set(rKey, cycle.id);

    const runState = {
      backend: 'conversation',
      repo: cycle.repo,
      rKey,
      iteration: round.iteration,
      stopped: false,
      stopping: false,
      finalizing: false,
      mainCompleted: false,
      startedAsClaude: isClaudeTranslationModel(round.model),
      conversationId: null,
      sawRunning: false,
      sawCancelling: false,
      startedAtMs: Date.now(),
      pollStartedAtMs: 0,
      lastActivityAtMs: Date.now(),
      lastTranscriptBytes: 0,
      lastFullTranscriptBytes: 0,
      stallWarned: false,
      lastExternalWorkCheckAtMs: 0,
      lastExternalWorkResult: false,
      lastWaitingState: '',
      consecutivePollErrors: 0,
      lastStepCount: 0,
      transcriptCache: {},
      subTracker: { lastChildBusyAtMs: 0, parentBytesAtChildBusy: 0, childBytes: new Map() },
      pollTimer: null,
      cleanupWatchers: null,
      cancelAttempt: null,
      cancelSubSession: null,
      inFlightPoll: false,
    };
    this.activeRuns.set(cycle.id, runState);

    const finalize = async ({ status, response = '', usage = null, error = null, analise = null, gitOverride = null }) => {
      if (runState.finalizing) return;
      runState.finalizing = true;
      if (runState.pollTimer) {
        clearInterval(runState.pollTimer);
        runState.pollTimer = null;
      }
      if (typeof runState.cleanupWatchers === 'function') {
        const clean = runState.cleanupWatchers;
        runState.cleanupWatchers = null;
        clean();
      }
      runState.cancelAttempt = null;
      runState.cancelSubSession = null;
      let finalStatus = status;
      let willAutoRetry = false;
      let pausedNow = false;
      let verification = null;
      try {
        pausedNow = this.pausedCycles.has(cycle.id);
        let git;
        let finalResponse = response;
        let finalUsage = usage;
        let worktreeStatus = null;
        if (finalStatus === 'completed') {
          const enforced = resolveCycleEvidenceGate(cycle, this.config);
          const convId = runState.conversationId || round.conversationId || cycle.conversationId || null;
          const cacheTrunc = Boolean(
            runState.transcriptCache?.finalResponse
              ? runState.transcriptCache.finalResponseTruncated
              : runState.transcriptCache?.lastTextTruncated,
          );
          const gateRes = await runOverlappedEvidenceGate({
            cycle,
            gitOverride,
            baselineGit,
            brainDir: this.config.brainDir,
            convId,
            response,
            needsFullResponseRecovery: cacheTrunc,
            usage,
            enforced,
            extraChecks: this.config.evidenceChecks,
          });
          git = gateRes.git;
          finalResponse = gateRes.finalResponse;
          finalUsage = gateRes.finalUsage;
          verification = gateRes.verification;
          worktreeStatus = gateRes.worktreeStatus;
          willAutoRetry =
            enforced &&
            !verification.passed &&
            !pausedNow &&
            !runState.stopped &&
            cycle.status !== 'stopped' &&
            (cycle.autoEvidenceRetries || 0) < 1 &&
            cycle.iteration < cycle.maxIterations;
          if (willAutoRetry) {
            verification.autoGateTriggered = true;
          }
        } else {
          git =
            gitOverride ||
            (await getGitSnapshot(cycle.repo).catch(() => ({
              status: '',
              diffStat: '',
              diff: '',
            })));
        }
        this.store.finishRound(cycle.id, round.iteration, {
          status: finalStatus,
          response: finalResponse,
          diffStat: git.diffStat,
          diffPreview: git.diff,
          gitStatus: git.status,
          usage: finalUsage,
          error,
          analise,
          verification,
          worktreeStatus,
        });
        if (analise?.fixApplied && analise?.fixSummary) {
          try {
            recordCycleLessonsInRepoBrain({
              repo: cycle.baseRepo || cycle.repo,
              cycleId: cycle.id,
              analise,
              dataDir: this.store?.dataDir || null,
            });
          } catch {
            // non-fatal
          }
        }
        if (pausedNow && finalStatus === 'completed') {
          this.store.setCycleStatus(cycle.id, 'paused');
        }
      } catch (err) {
        console.error('[executor] finalize (conversation) failed:', err?.message || err);
        finalStatus = 'failed';
        willAutoRetry = false;
        try {
          this.store.setCycleStatus(cycle.id, 'failed');
        } catch {
          // non-fatal
        }
      } finally {
        this.pausedCycles.delete(cycle.id);
        this.activeRuns.delete(cycle.id);
        if (this.repoLocks.get(rKey) === cycle.id) this.repoLocks.delete(rKey);
        let autoRestarted = false;
        if (willAutoRetry && !pausedNow && !runState.stopped && finalStatus === 'completed') {
          try {
            autoRestarted = this._maybeAutoDispatchEvidenceFix(cycle, round, verification);
          } catch (gateErr) {
            console.error('[executor] evidence gate auto-retry failed:', gateErr?.message || gateErr);
            autoRestarted = false;
          }
        }
        if (!autoRestarted) {
          this.emit('round_finished', { cycleId: cycle.id, iteration: round.iteration, status: finalStatus });
        }
      }
    };

    runState.stopNow = () => {
      if (runState.stopping || runState.finalizing) return;
      runState.stopping = true;
      if (runState.pollTimer) {
        clearInterval(runState.pollTimer);
        runState.pollTimer = null;
      }
      if (typeof runState.cleanupWatchers === 'function') {
        const clean = runState.cleanupWatchers;
        runState.cleanupWatchers = null;
        clean();
      }
      if (typeof runState.cancelSubSession === 'function') {
        const wake = runState.cancelSubSession;
        runState.cancelSubSession = null;
        wake();
      }
      if (typeof runState.cancelAttempt === 'function') {
        const wake = runState.cancelAttempt;
        runState.cancelAttempt = null;
        wake();
      }
      void (async () => {
        const cid = runState.conversationId;
        if (cid) {
          const cancelRes = await this._cancelRemoteConversation(cid);
          if (!cancelRes.stopped) {
            this._markLingering(rKey, cid);
          }
          this.store.pushLiveStep(
            cycle.id,
            round.iteration,
            cancelRes.stopped
              ? 'Antigravity session stopped'
              : `Antigravity session stop timed out (${cancelRes.runState})`,
            { forceFlush: true },
          );
          await finalize({
            status: 'stopped',
            error: cancelRes.stopped
              ? 'Stopped in Carbon Loop.'
              : `Stopped in Carbon Loop (remote conversation ${cid} still ${cancelRes.runState}; stop it in Antigravity).`,
          });
        } else {
          await finalize({
            status: 'stopped',
            error: 'Stopped in Carbon Loop before Antigravity session started.',
          });
        }
      })();
    };

    // Never fall back to baseRepo's projectId when running in an isolated worktree (would collide on shared checkout).
    const projectId = resolveProjectIdForRepo(cycle.repo, this.config.projectMap, this.config.homeDir);
    const titlePrefix = kind === 'fix' ? `[Carbon Fix #${round.iteration}]` : `[Carbon #${round.iteration}]`;
    const baseBody = {
      title: `${titlePrefix} ${cycle.title}`.slice(0, 140),
      tags: ['carbon-loop', cycle.id],
      prompt: [{ text: prompt }],
      ...(projectId ? { projectId } : {}),
    };

    void (async () => {
      try {
        if (cycle.worktreePath && !projectId) {
          throw new Error(
            `Worktree "${cycle.worktreePath}" is not registered in Antigravity projectMap; refusing to collide on baseRepo projectId.`,
          );
        }
        const [guard, , resolvedPreflight] = await Promise.all([
          this._ensureRepoConversationsIdle(cycle, rKey),
          Promise.resolve(baselineGit).catch(() => null),
          preflightPromise ? Promise.resolve(preflightPromise).catch(() => undefined) : Promise.resolve(undefined),
        ]);
        if (runState.stopped || runState.finalizing) return;
        if (!guard.ok) {
          this.store.pushLiveStep(cycle.id, round.iteration, guard.error, { forceFlush: true });
          await finalize({ status: 'failed', error: guard.error });
          return;
        }

        let activeModel = round.model;
        const startedAsClaude = isClaudeTranslationModel(activeModel);
        const triedModels = new Set([activeModel]);

        while (true) {
          if (runState.stopped || runState.stopping || runState.finalizing) return;

          runState.conversationId = null;
          runState.sawRunning = false;
          runState.sawCancelling = false;
          runState.mainCompleted = false;
          runState.lastTranscriptBytes = 0;
          runState.lastFullTranscriptBytes = 0;
          runState.stallWarned = false;
          runState.lastExternalWorkCheckAtMs = 0;
          runState.lastExternalWorkResult = false;
          runState.lastWaitingState = '';
          runState.consecutivePollErrors = 0;
          runState.lastStepCount = 0;
          runState.transcriptCache = {};
          runState.subTracker = { lastChildBusyAtMs: 0, parentBytesAtChildBusy: 0, childBytes: new Map() };
          runState.inFlightPoll = false;

          let created;
          try {
            const activePrompt = promptBuilder ? promptBuilder(activeModel, resolvedPreflight) : prompt;
            round.prompt = redactSecrets(String(activePrompt || '').trim());
            created = await this._callConversationApi('CreateConversation', {
              ...baseBody,
              prompt: [{ text: activePrompt }],
              model: activeModel,
            });
          } catch (err) {
            if (runState.stopped || runState.stopping || runState.finalizing) return;
            const nextModel = this._tryAdvanceQuotaFallback(cycle, round, {
              activeModel,
              startedAsClaude,
              triedModels,
              errorText: err?.message || String(err),
              stepCount: 0,
            });
            if (nextModel) {
              activeModel = nextModel;
              continue;
            }
            throw err;
          }

          const convId = created?.conversation?.id;
          if (!convId) {
            throw new Error('CreateConversation returned no conversation.id');
          }
          if (runState.stopped || runState.finalizing) {
            this.store.setConversationId(cycle.id, convId, round.iteration);
            void this._cancelRemoteConversation(convId).then((res) => {
              if (!res.stopped) this._markLingering(rKey, convId);
            });
            return;
          }

          const nowMs = Date.now();
          runState.conversationId = convId;
          runState.pollStartedAtMs = nowMs;
          runState.lastActivityAtMs = nowMs;
          if (created?.conversation?.state?.runState === 'RUN_STATE_RUNNING') {
            runState.sawRunning = true;
          }
          this.store.setConversationId(cycle.id, convId, round.iteration);
          this.store.pushLiveStep(
            cycle.id,
            round.iteration,
            `Antigravity session opened (${convId.slice(0, 8)})`,
            { forceFlush: true },
          );

          const idleTimeoutSec = Math.max(0, Number(this.config.idleTimeoutSec ?? 0) || 0);
          const maxWallTimeoutSec = Math.max(0, Number(this.config.maxWallTimeoutSec ?? 0) || 0);
          const stallWarnSec = Math.max(0, Number(this.config.stallWarnSec ?? 900) || 0);
          const idleTimeoutMs = idleTimeoutSec * 1000;
          const maxWallTimeoutMs = maxWallTimeoutSec * 1000;
          const stallWarnMs = stallWarnSec * 1000;

          const attemptResult = await new Promise((resolveAttempt) => {
            let attemptSettled = false;
            let wakeDebounceTimer = null;
            let pendingFastPoll = false;
            let lastPollFinishedAtMs = 0;
            const watchedDirs = new Map(); // dir -> FSWatcher
            const logsDir = this.config.brainDir
              ? path.join(this.config.brainDir, String(convId), '.system_generated', 'logs')
              : '';
            const convDir = this.config.brainDir ? path.join(this.config.brainDir, String(convId)) : '';

            const cleanupWatchers = () => {
              if (wakeDebounceTimer) {
                clearTimeout(wakeDebounceTimer);
                wakeDebounceTimer = null;
              }
              pendingFastPoll = false;
              for (const watcher of watchedDirs.values()) {
                try {
                  watcher.close();
                } catch {
                  // ignore
                }
              }
              watchedDirs.clear();
            };
            runState.cleanupWatchers = cleanupWatchers;

            const scheduleFastPoll = () => {
              if (attemptSettled || runState.mainCompleted || runState.finalizing || runState.stopped || runState.stopping) {
                return;
              }
              if (runState.inFlightPoll) {
                pendingFastPoll = true;
                return;
              }
              if (wakeDebounceTimer) return;
              const sinceLast = Date.now() - lastPollFinishedAtMs;
              const delayMs = Math.max(45, sinceLast < 50 ? 50 - sinceLast : 45);
              wakeDebounceTimer = setTimeout(() => {
                wakeDebounceTimer = null;
                if (
                  !attemptSettled &&
                  !runState.mainCompleted &&
                  !runState.finalizing &&
                  !runState.stopped &&
                  !runState.stopping
                ) {
                  void pollOnce();
                }
              }, delayMs);
              wakeDebounceTimer.unref?.();
            };

            const ensureTranscriptWatchers = () => {
              if (!this.config.brainDir || attemptSettled || runState.mainCompleted || runState.stopping) return;
              const tryWatchDir = (dir) => {
                if (!dir) return false;
                if (watchedDirs.has(dir)) return true;
                try {
                  if (!fs.existsSync(dir)) return false;
                  const watcher = fs.watch(dir, { persistent: false }, (_evType, fname) => {
                    const nameStr = String(fname || '');
                    if (!nameStr || /transcript/i.test(nameStr) || nameStr === '.system_generated' || nameStr === 'logs') {
                      scheduleFastPoll();
                    }
                  });
                  watcher.on('error', () => {
                    watchedDirs.delete(dir);
                    try {
                      watcher.close();
                    } catch {
                      // ignore
                    }
                  });
                  watchedDirs.set(dir, watcher);
                  return true;
                } catch {
                  return false;
                }
              };
              if (tryWatchDir(logsDir)) {
                // Close parent convDir fallback watcher once logsDir watcher is active
                const parentWatcher = watchedDirs.get(convDir);
                if (parentWatcher) {
                  watchedDirs.delete(convDir);
                  try {
                    parentWatcher.close();
                  } catch {
                    // ignore
                  }
                }
              } else {
                tryWatchDir(convDir);
              }
            };

            const settleAttempt = (result) => {
              if (attemptSettled) return;
              attemptSettled = true;
              if (runState.pollTimer) {
                clearInterval(runState.pollTimer);
                runState.pollTimer = null;
              }
              cleanupWatchers();
              runState.cleanupWatchers = null;
              runState.cancelAttempt = null;
              resolveAttempt(result);
            };
            runState.cancelAttempt = () => settleAttempt({ done: true });

            const pollOnce = async () => {
              if (attemptSettled || runState.finalizing || runState.stopped || runState.stopping || runState.inFlightPoll) {
                return;
              }
              ensureTranscriptWatchers();
              runState.inFlightPoll = true;
              try {
                const conv = await this._callConversationApi('GetConversation', { conversationId: convId });
                if (attemptSettled || runState.finalizing || runState.stopped || runState.stopping) return;

                runState.consecutivePollErrors = 0;
                const st = conv?.state || conv?.conversation?.state || {};
                const rs = String(st.runState || '');
                const progress = readTranscriptProgress(this.config.brainDir, convId, runState.transcriptCache);

                const hasNewSteps = progress.steps.length > runState.lastStepCount;
                const hasMoreBytes = progress.byteLength > runState.lastTranscriptBytes;
                let fullTranscriptBytes = 0;
                if (this.config.brainDir) {
                  const fullPath = path.join(
                    this.config.brainDir,
                    String(convId),
                    '.system_generated',
                    'logs',
                    'transcript_full.jsonl',
                  );
                  try {
                    fullTranscriptBytes = fs.statSync(fullPath).size;
                  } catch {
                    fullTranscriptBytes = 0;
                  }
                }
                const hasMoreFullBytes = fullTranscriptBytes > runState.lastFullTranscriptBytes;
                if (hasNewSteps) {
                  for (const s of progress.steps.slice(runState.lastStepCount)) {
                    this.store.pushLiveStep(cycle.id, round.iteration, s);
                  }
                  runState.lastStepCount = progress.steps.length;
                }
                if (hasNewSteps || hasMoreBytes || hasMoreFullBytes) {
                  runState.lastActivityAtMs = Date.now();
                  runState.lastTranscriptBytes = progress.byteLength;
                  if (hasMoreFullBytes) runState.lastFullTranscriptBytes = fullTranscriptBytes;
                  if (runState.stallWarned) runState.stallWarned = false;
                }

                const notFullyIdle = Boolean(st.notFullyIdle);
                const { hasRunningChild, childProgressed } = await this._inspectChildSubagents(
                  convId,
                  runState.subTracker,
                  progress.byteLength,
                );
                if (attemptSettled || runState.finalizing || runState.stopped || runState.stopping) return;
                if (notFullyIdle || hasRunningChild || childProgressed) {
                  runState.lastActivityAtMs = Date.now();
                  if (runState.stallWarned) runState.stallWarned = false;
                }
                if (notFullyIdle || hasRunningChild) {
                  runState.sawRunning = true;
                }

                if (rs && !['RUN_STATE_RUNNING', 'RUN_STATE_CANCELLING', 'RUN_STATE_IDLE'].includes(rs)) {
                  if (runState.lastWaitingState !== rs) {
                    runState.lastWaitingState = rs;
                    this.store.pushLiveStep(cycle.id, round.iteration, `Antigravity state: ${rs}`, { forceFlush: true });
                  }
                }

                const now = Date.now();
                const elapsed = now - runState.pollStartedAtMs;
                const minInitialIdleMs = idleTimeoutMs > 0 ? Math.min(12_000, Math.max(6000, idleTimeoutMs / 2)) : 8_000;
                const childWakeGraceMs = progress.hasFinalPlanner
                  ? Math.min(250, Math.max(50, Number(this.config.childWakeGraceFastMs) || 200))
                  : Math.min(4000, Math.max(150, (this.config.pollIntervalMs || 2000) * 3));
                const inChildWakeGrace =
                  runState.subTracker.lastChildBusyAtMs > 0 &&
                  now - runState.subTracker.lastChildBusyAtMs < childWakeGraceMs &&
                  progress.byteLength <= runState.subTracker.parentBytesAtChildBusy;
                const childBlocked = notFullyIdle || hasRunningChild || inChildWakeGrace;
                const effectiveError = extractStateError(st.error) || progress.transcriptError || '';
                const settledIdle =
                  rs === 'RUN_STATE_IDLE' &&
                  !childBlocked &&
                  (runState.sawRunning || progress.hasFinalPlanner || Boolean(effectiveError) || elapsed >= minInitialIdleMs);

                if (settledIdle) {
                  const outcome = evaluateConversationIdle({
                    activeModel,
                    st,
                    progress,
                    stepCount: runState.lastStepCount,
                    sawCancelling: runState.sawCancelling,
                  });
                  if (outcome.kind === 'error') {
                    const nextModel = this._tryAdvanceQuotaFallback(cycle, round, {
                      activeModel,
                      startedAsClaude,
                      triedModels,
                      errorText: outcome.error,
                      stepCount: runState.lastStepCount,
                      silentEmpty: outcome.silentEmpty,
                    });
                    if (nextModel) {
                      settleAttempt({ retryModel: nextModel });
                      return;
                    }
                    this.store.pushLiveStep(cycle.id, round.iteration, `Antigravity session error: ${outcome.error}`, {
                      forceFlush: true,
                    });
                    await finalize({
                      status: 'failed',
                      response: outcome.response,
                      usage: progress.usage,
                      error: outcome.error,
                    });
                    settleAttempt({ done: true });
                    return;
                  }
                  if (outcome.kind === 'cancelled') {
                    this.store.pushLiveStep(cycle.id, round.iteration, 'Antigravity session cancelled', { forceFlush: true });
                    await finalize({
                      status: 'stopped',
                      response: outcome.response,
                      usage: progress.usage,
                      error: outcome.error,
                    });
                    settleAttempt({ done: true });
                    return;
                  }
                  if (runState.mainCompleted) return;
                  runState.mainCompleted = true;
                  if (runState.pollTimer) {
                    clearInterval(runState.pollTimer);
                    runState.pollTimer = null;
                  }
                  cleanupWatchers();
                  const summary = outcome.response || 'Antigravity session completed.';
                  this.store.pushLiveStep(cycle.id, round.iteration, 'Antigravity session finished', { forceFlush: true });
                  const post = await this._runPostSessionAnalise(cycle, round, runState, summary);
                  if (post.cancelled || runState.stopped || runState.stopping || runState.finalizing) {
                    settleAttempt({ done: true });
                    return;
                  }
                  await finalize({
                    status: 'completed',
                    response: summary,
                    usage: progress.usage,
                    analise: post.analise,
                    gitOverride: post.git,
                  });
                  settleAttempt({ done: true });
                  return;
                }

                if (rs === 'RUN_STATE_RUNNING') {
                  runState.sawRunning = true;
                } else if (rs === 'RUN_STATE_CANCELLING') {
                  runState.sawRunning = true;
                  runState.sawCancelling = true;
                }

                const lastStep = progress.steps[progress.steps.length - 1] || '';
                let isWaitingOnExternalWork = false;
                if (rs === 'RUN_STATE_RUNNING') {
                  if (isQueueWaitStep(lastStep)) {
                    isWaitingOnExternalWork = true;
                  } else {
                    const checkThrottleMs = idleTimeoutMs > 0 && idleTimeoutMs < 2000 ? 0 : 1500;
                    if (checkThrottleMs === 0 || now - runState.lastExternalWorkCheckAtMs >= checkThrottleMs) {
                      runState.lastExternalWorkCheckAtMs = now;
                      runState.lastExternalWorkResult = hasActiveExternalWorkForCycle(
                        cycle,
                        convId,
                        this.store?.dataDir || '',
                      );
                    }
                    isWaitingOnExternalWork = runState.lastExternalWorkResult;
                  }
                } else {
                  runState.lastExternalWorkResult = false;
                }
                if (isWaitingOnExternalWork) {
                  runState.lastActivityAtMs = now;
                  runState.stallWarned = false;
                }

                const wallTimedOut = maxWallTimeoutMs > 0 && now - runState.pollStartedAtMs > maxWallTimeoutMs;
                const idleTimedOut =
                  idleTimeoutMs > 0 && !isWaitingOnExternalWork && now - runState.lastActivityAtMs > idleTimeoutMs;

                if (
                  rs === 'RUN_STATE_RUNNING' &&
                  stallWarnMs > 0 &&
                  !isWaitingOnExternalWork &&
                  !wallTimedOut &&
                  !idleTimedOut &&
                  !runState.stallWarned &&
                  now - runState.lastActivityAtMs >= stallWarnMs
                ) {
                  runState.stallWarned = true;
                  const quietMs = now - runState.lastActivityAtMs;
                  this.store.pushLiveStep(
                    cycle.id,
                    round.iteration,
                    `Stall notice: no transcript/build activity for ${Math.round(quietMs / 1000)}s (Antigravity session still RUN_STATE_RUNNING — left running without timeout)`,
                    { forceFlush: true },
                  );
                  this.store.emitCycleStallWarning?.(cycle.id, {
                    cycleId: cycle.id,
                    iteration: round.iteration,
                    conversationId: convId,
                    quietMs,
                  });
                }

                if (wallTimedOut || idleTimedOut) {
                  runState.stopping = true;
                  if (runState.pollTimer) {
                    clearInterval(runState.pollTimer);
                    runState.pollTimer = null;
                  }
                  cleanupWatchers();
                  const cancelRes = await this._cancelRemoteConversation(convId);
                  if (!cancelRes.stopped) {
                    this._markLingering(rKey, convId);
                  }
                  this.store.pushLiveStep(cycle.id, round.iteration, 'Antigravity session cancelled (timeout)', {
                    forceFlush: true,
                  });
                  const reason = wallTimedOut
                    ? `Timed out after max wall limit (${maxWallTimeoutSec}s).`
                    : `Timed out after ${idleTimeoutSec}s of inactivity.`;
                  await finalize({
                    status: 'failed',
                    response: progress.finalResponse,
                    usage: progress.usage,
                    error: cancelRes.stopped
                      ? reason
                      : `${reason} Remote conversation ${convId} still ${cancelRes.runState}.`,
                  });
                  settleAttempt({ done: true });
                  return;
                }
              } catch (err) {
                if (attemptSettled || runState.finalizing || runState.stopped || runState.stopping) return;
                runState.consecutivePollErrors += 1;
                const httpStatus = Number(err?.status) || 0;
                const fatalHttp = [400, 401, 403, 404].includes(httpStatus);
                const timedOut =
                  (maxWallTimeoutMs > 0 && Date.now() - runState.pollStartedAtMs > maxWallTimeoutMs) ||
                  (idleTimeoutMs > 0 && Date.now() - runState.lastActivityAtMs > idleTimeoutMs);
                if (fatalHttp || runState.consecutivePollErrors >= 5 || timedOut) {
                  runState.stopping = true;
                  if (runState.pollTimer) {
                    clearInterval(runState.pollTimer);
                    runState.pollTimer = null;
                  }
                  cleanupWatchers();
                  if (!fatalHttp) {
                    const cancelRes = await this._cancelRemoteConversation(convId);
                    if (!cancelRes.stopped) this._markLingering(rKey, convId);
                  }
                  await finalize({ status: 'failed', error: err?.message || String(err) });
                  settleAttempt({ done: true });
                }
              } finally {
                runState.inFlightPoll = false;
                lastPollFinishedAtMs = Date.now();
                if (
                  pendingFastPoll &&
                  !attemptSettled &&
                  !runState.mainCompleted &&
                  !runState.finalizing &&
                  !runState.stopped &&
                  !runState.stopping
                ) {
                  pendingFastPoll = false;
                  scheduleFastPoll();
                } else {
                  pendingFastPoll = false;
                }
              }
            };

            ensureTranscriptWatchers();
            runState.pollTimer = setInterval(() => {
              void pollOnce();
            }, this.config.pollIntervalMs || 2000);
            runState.pollTimer.unref?.();
            void pollOnce();
          });

          if (attemptResult?.retryModel) {
            activeModel = attemptResult.retryModel;
            continue;
          }
          return;
        }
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
            this._launchViaCli(cycle, round, {
              prompt,
              fallbackPrompt,
              promptBuilder,
              fallbackPromptBuilder,
              preflightPromise,
              resume,
              rKey,
              baselineGit,
            });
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

  _launchViaCli(
    cycle,
    round,
    {
      prompt,
      fallbackPrompt = prompt,
      promptBuilder = null,
      fallbackPromptBuilder = null,
      preflightPromise = null,
      resume,
      rKey,
      baselineGit = null,
    },
  ) {
    const binSpec = this.config.agyBin || 'agy';
    const [exe, ...prefixArgs] = Array.isArray(binSpec) ? binSpec : [binSpec];
    let activeModel = round.model;
    const startedAsClaude = isClaudeTranslationModel(activeModel);
    const triedModels = new Set([activeModel]);
    const resumeConvId = resume && cycle.conversationId ? String(cycle.conversationId) : '';

    const buildCliArgs = (model, useResume, activePrompt = prompt) => {
      const args = [
        '--model',
        model,
        '--mode',
        this.config.agyMode || 'accept-edits',
        '--disable-slash-commands',
        '--output-format',
        'stream-json',
        '--print-timeout',
        `${Math.max(1, Math.round(this.config.printTimeoutSec || 600))}s`,
      ];
      if (useResume && resumeConvId) {
        args.push('--conversation', resumeConvId);
      }
      args.push('-p', activePrompt);
      return [...prefixArgs, ...args];
    };

    this.repoLocks.set(rKey, cycle.id);

    const runState = {
      backend: 'cli',
      child: null,
      repo: cycle.repo,
      rKey,
      iteration: round.iteration,
      stopped: false,
      finalizing: false,
      mainCompleted: false,
      startedAsClaude,
      stdoutBuf: '',
      stderrChunks: [],
      textParts: [],
      resultObj: null,
      stepCount: 0,
      toolSeq: 0,
      toolEvents: [],
      seenToolStepIds: new Set(),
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
        if (cid) this.store.setConversationId(cycle.id, cid, round.iteration);
        this.store.pushLiveStep(cycle.id, round.iteration, `Started ${ev.init?.model || activeModel}`);
        return;
      }

      if (ev.event === 'step_update' && ev.step_update) {
        const su = ev.step_update;
        if (su.conversation_id) this.store.setConversationId(cycle.id, su.conversation_id, round.iteration);
        if (su.text_delta) runState.textParts.push(String(su.text_delta));
        if (su.step_type && su.step_type !== 'system_message' && su.step_type !== 'user_input') {
          runState.stepCount += 1;
          const label = su.tool_name || su.step_type;
          const stateTag = su.state ? ` (${su.state})` : '';
          this.store.pushLiveStep(cycle.id, round.iteration, `${label}${stateTag}`);
        }
        if (su.tool_name || (su.step_type && su.step_type !== 'system_message' && su.step_type !== 'user_input')) {
          const tool = String(su.tool_name || su.step_type || '').trim();
          const stateUpper = String(su.state || '').trim().toUpperCase();
          if (!['RUNNING', 'PENDING', 'ERROR', 'FAILED'].includes(stateUpper)) {
            const stepKey = su.step_id ? String(su.step_id) : '';
            if (!stepKey || !runState.seenToolStepIds.has(stepKey)) {
              if (stepKey) runState.seenToolStepIds.add(stepKey);
              const structuredArgs = su.tool_args ?? su.args ?? su.arguments ?? su.input;
              const rawArgs =
                structuredArgs !== undefined
                  ? structuredArgs
                  : su.path || su.file_path
                    ? { path: su.path || su.file_path }
                    : su.command ?? su.detail ?? '';
              const argsText = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
              runState.toolSeq += 1;
              runState.toolEvents.push({
                seq: runState.toolSeq,
                tool,
                argsText,
                source: 'master',
                role: 'master',
              });
            }
          }
        }
        return;
      }

      if (ev.event === 'result' && ev.result) {
        runState.resultObj = ev.result;
        if (ev.result.conversation_id) this.store.setConversationId(cycle.id, ev.result.conversation_id, round.iteration);
        this.store.pushLiveStep(cycle.id, round.iteration, `Result: ${ev.result.status || 'DONE'}`);
      }
    };

    const finalize = async (exitCode, spawnError = null, { analise = null, gitOverride = null, forcedError = null } = {}) => {
      if (runState.finalizing) return;
      runState.finalizing = true;
      let status = 'completed';
      let willAutoRetry = false;
      let pausedNow = false;
      let verification = null;
      try {
        if (runState.stdoutBuf.trim()) {
          handleLine(runState.stdoutBuf);
          runState.stdoutBuf = '';
        }

        pausedNow = this.pausedCycles.has(cycle.id);

        const res = runState.resultObj;
        let response = (res?.response || runState.textParts.join('')).trim();
        let finalUsage = res?.usage || null;
        const stderrText = runState.stderrChunks.join('').trim();

        let error = null;
        if (runState.stopped) {
          status = 'stopped';
          error = 'Stopped by user.';
        } else if (spawnError) {
          status = 'failed';
          error = spawnError.message;
        } else if (forcedError) {
          status = 'failed';
          error = forcedError;
        } else if (res && res.status && res.status !== 'SUCCESS') {
          status = 'failed';
          error = res.error || `agy exited with status ${res.status}`;
        } else if (exitCode !== 0 && !res) {
          status = 'failed';
          error = redactSecrets(stderrText || `agy exited with code ${exitCode}`).slice(0, 600);
        }

        let git;
        let worktreeStatus = null;
        if (status === 'completed') {
          const enforced = resolveCycleEvidenceGate(cycle, this.config);
          const convId = round.conversationId || res?.conversation_id || cycle.conversationId || null;
          const gateRes = await runOverlappedEvidenceGate({
            cycle,
            gitOverride,
            baselineGit,
            brainDir: this.config.brainDir,
            convId,
            response,
            cliToolEvents: runState.toolEvents,
            usage: res?.usage || null,
            enforced,
            extraChecks: this.config.evidenceChecks,
          });
          git = gateRes.git;
          response = gateRes.finalResponse;
          finalUsage = gateRes.finalUsage;
          verification = gateRes.verification;
          worktreeStatus = gateRes.worktreeStatus;
          willAutoRetry =
            enforced &&
            !verification.passed &&
            !pausedNow &&
            !runState.stopped &&
            cycle.status !== 'stopped' &&
            (cycle.autoEvidenceRetries || 0) < 1 &&
            cycle.iteration < cycle.maxIterations;
          if (willAutoRetry) {
            verification.autoGateTriggered = true;
          }
        } else {
          git =
            gitOverride ||
            (await getGitSnapshot(cycle.repo).catch(() => ({
              status: '',
              diffStat: '',
              diff: '',
            })));
        }

        this.store.finishRound(cycle.id, round.iteration, {
          status,
          response,
          diffStat: git.diffStat,
          diffPreview: git.diff,
          gitStatus: git.status,
          usage: finalUsage,
          error,
          analise,
          verification,
          worktreeStatus,
        });
        if (analise?.fixApplied && analise?.fixSummary) {
          try {
            recordCycleLessonsInRepoBrain({
              repo: cycle.baseRepo || cycle.repo,
              cycleId: cycle.id,
              analise,
              dataDir: this.store?.dataDir || null,
            });
          } catch {
            // non-fatal
          }
        }

        if (pausedNow && status === 'completed') {
          this.store.setCycleStatus(cycle.id, 'paused');
        }
      } catch (err) {
        console.error('[executor] finalize (cli) failed:', err?.message || err);
        status = 'failed';
        willAutoRetry = false;
        try {
          this.store.setCycleStatus(cycle.id, 'failed');
        } catch {
          // non-fatal
        }
      } finally {
        this.pausedCycles.delete(cycle.id);
        this.activeRuns.delete(cycle.id);
        if (this.repoLocks.get(rKey) === cycle.id) this.repoLocks.delete(rKey);
        let autoRestarted = false;
        if (willAutoRetry && !pausedNow && !runState.stopped && status === 'completed') {
          try {
            autoRestarted = this._maybeAutoDispatchEvidenceFix(cycle, round, verification);
          } catch (gateErr) {
            console.error('[executor] evidence gate auto-retry failed:', gateErr?.message || gateErr);
            autoRestarted = false;
          }
        }
        if (!autoRestarted) {
          this.emit('round_finished', { cycleId: cycle.id, iteration: round.iteration, status });
        }
      }
    };

    const handleMainExit = async (exitCode, spawnError = null, sourceChild = null) => {
      if (sourceChild && sourceChild !== runState.child) return;
      if (runState.mainCompleted || runState.finalizing) return;
      runState.mainCompleted = true;
      if (runState.stdoutBuf.trim()) {
        handleLine(runState.stdoutBuf);
        runState.stdoutBuf = '';
      }
      const res = runState.resultObj;
      const stderrText = runState.stderrChunks.join('').trim();
      const responseText = (res?.response || runState.textParts.join('')).trim();
      const hasExplicitCliErr = Boolean(
        (res && res.status && res.status !== 'SUCCESS') || (exitCode !== 0 && !res && stderrText),
      );
      const silentClaudeEmptyTurn =
        !runState.stopped &&
        !spawnError &&
        !hasExplicitCliErr &&
        isClaudeTranslationModel(activeModel) &&
        runState.stepCount === 0 &&
        !responseText;
      const mainSucceeded =
        !runState.stopped &&
        !spawnError &&
        !(res && res.status && res.status !== 'SUCCESS') &&
        !(exitCode !== 0 && !res) &&
        !silentClaudeEmptyTurn;
      if (mainSucceeded) {
        const post = await this._runPostSessionAnalise(cycle, round, runState, responseText);
        if (post.cancelled || runState.stopped) {
          await finalize(exitCode, spawnError);
          return;
        }
        await finalize(exitCode, spawnError, { analise: post.analise, gitOverride: post.git });
        return;
      }

      if (!runState.stopped && !spawnError) {
        const cliErrMsg =
          res && res.status && res.status !== 'SUCCESS'
            ? res.error || `agy exited with status ${res.status}`
            : stderrText
              ? redactSecrets(stderrText).slice(0, 600)
              : silentClaudeEmptyTurn
                ? `Claude CLI (${activeModel}) exited with 0 steps and empty response.`
                : `agy exited with code ${exitCode}`;
        const nextModel = this._tryAdvanceQuotaFallback(cycle, round, {
          activeModel,
          startedAsClaude,
          triedModels,
          errorText: cliErrMsg,
          stepCount: runState.stepCount,
          silentEmpty: silentClaudeEmptyTurn,
        });
        if (nextModel) {
          activeModel = nextModel;
          runState.mainCompleted = false;
          runState.stdoutBuf = '';
          runState.stderrChunks = [];
          runState.textParts = [];
          runState.resultObj = null;
          runState.stepCount = 0;
          runState.toolSeq = 0;
          runState.toolEvents = [];
          runState.seenToolStepIds.clear();
          try {
            // Start a fresh non-resumed CLI session with full context & model-tailored prompt when falling back
            const nextPrompt = fallbackPromptBuilder
              ? fallbackPromptBuilder(nextModel, runState.resolvedPreflight)
              : promptBuilder
                ? promptBuilder(nextModel, runState.resolvedPreflight)
                : fallbackPrompt || prompt;
            const nextChild = spawn(exe, buildCliArgs(nextModel, false, nextPrompt), {
              cwd: cycle.repo,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
              env: this._buildWorktreeSpawnEnv(cycle),
            });
            attachChild(nextChild);
            return;
          } catch (respawnErr) {
            await finalize(1, respawnErr);
            return;
          }
        }
        if (silentClaudeEmptyTurn) {
          await finalize(exitCode, spawnError, { forcedError: cliErrMsg });
          return;
        }
      }
      await finalize(exitCode, spawnError);
    };

    const attachChild = (targetChild) => {
      runState.child = targetChild;
      targetChild.stdout.on('data', (chunk) => {
        if (targetChild !== runState.child) return;
        runState.stdoutBuf += chunk.toString('utf8');
        const lines = runState.stdoutBuf.split(/\r?\n/);
        runState.stdoutBuf = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });

      targetChild.stderr.on('data', (chunk) => {
        if (targetChild !== runState.child) return;
        const text = chunk.toString('utf8');
        if (runState.stderrChunks.length < 30) runState.stderrChunks.push(text);
      });

      targetChild.on('error', (err) => {
        void handleMainExit(1, err, targetChild);
      });
      targetChild.on('close', (code) => {
        void handleMainExit(code ?? 1, null, targetChild);
      });
    };

    const startInitialCli = (resolvedPreflight = undefined) => {
      if (runState.stopped || runState.finalizing) {
        void finalize(1, null);
        return;
      }
      runState.resolvedPreflight = resolvedPreflight;
      try {
        const launchPrompt =
          resolvedPreflight !== undefined && promptBuilder ? promptBuilder(activeModel, resolvedPreflight) : prompt;
        round.prompt = redactSecrets(String(launchPrompt || '').trim());
        const child = spawn(exe, buildCliArgs(activeModel, resume, launchPrompt), {
          cwd: cycle.repo,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: this._buildWorktreeSpawnEnv(cycle),
        });
        attachChild(child);
      } catch (spawnErr) {
        void finalize(1, spawnErr);
      }
    };
    const hasAsyncPreLaunch =
      (baselineGit && typeof baselineGit.then === 'function') ||
      (preflightPromise && typeof preflightPromise.then === 'function');
    if (hasAsyncPreLaunch) {
      void Promise.all([
        Promise.resolve(baselineGit).catch(() => null),
        preflightPromise ? Promise.resolve(preflightPromise).catch(() => undefined) : Promise.resolve(undefined),
      ]).then(([, pf]) => startInitialCli(pf));
    } else {
      startInitialCli();
    }

    return {
      started: true,
      backend: 'cli',
      cycleId: cycle.id,
      iteration: round.iteration,
      model: round.model,
    };
  }

  async _runPostSessionAnalise(cycle, round, runState, mainResponse = '') {
    if (!resolveCycleAutoAnalise(cycle, this.config)) {
      return { cancelled: false, analise: null, git: null };
    }

    const startedAt = Date.now();
    const primaryConvId = round.conversationId || cycle.conversationId || null;
    const activeModel = round.model || cycle.executorModel || ANALISE_MODEL;
    const git = await getGitSnapshot(cycle.repo).catch(() => ({
      isGit: false,
      branch: null,
      status: '',
      diffStat: '',
      diff: '',
    }));

    // Single-session policy: inspect child subagents spawned by this master session (never open extra CreateConversation/CLI runs)
    let analiseSub = null;
    const rawDescriptors = listSubagentDescriptors(this.config.brainDir, primaryConvId);
    if (rawDescriptors.length > 0) {
      const descriptors = rawDescriptors.map((d) => ({
        subId: d.subId,
        state: d.state,
        metaMatch: ANALISE_SUBAGENT_RE.test(d.role),
      }));
      const nonKilled = descriptors.filter((d) => d.state !== 'SUBAGENT_STATE_KILLED');
      const candidates = nonKilled.length > 0 ? nonKilled : descriptors;
      const matches = [];
      for (const cand of candidates) {
        const { report: subText, mtimeMs } = readSubagentReport(this.config.brainDir, cand.subId);
        const contentMatch =
          ANALISE_APPROVED_RE.test(subText) ||
          /ponytail-review|spec compliance|code quality|fez o que ela pediu|##\s*qualidade|\/analise/i.test(subText);
        if (cand.metaMatch || contentMatch) {
          matches.push({ subId: cand.subId, report: subText, mtimeMs, metaMatch: cand.metaMatch });
        }
      }
      matches.sort((a, b) => (Number(b.metaMatch) - Number(a.metaMatch)) || (b.mtimeMs - a.mtimeMs));
      if (matches.length > 0) {
        analiseSub = matches[0];
      }
    }

    const { section: extractedMainAnalise, fixSummary: extractedMainFixSummary } = extractMainAnaliseSection(mainResponse);
    const subReport = String(analiseSub?.report || '').trim();
    const analiseSubId = analiseSub?.subId || null;

    if (!git.status && !git.diff && !analiseSub && !extractedMainAnalise) {
      return {
        cancelled: false,
        git,
        analise: { ran: false, mode: 'in_session_subagent', model: activeModel, skippedReason: 'empty_diff' },
      };
    }

    if (subReport || extractedMainAnalise) {
      const report = subReport || extractedMainAnalise;
      const passed = subReport ? ANALISE_APPROVED_RE.test(subReport) : ANALISE_APPROVED_RE.test(extractedMainAnalise);
      const strippedFixText = extractedMainFixSummary.replace(/not[\s_-]+fixed|n[ãa]o\s+corrigido/gi, '');
      const fixApplied = !passed && Boolean(extractedMainAnalise) && /\b(?:fixed|corrigido)\b/i.test(strippedFixText);
      const verdict = passed ? 'approved' : fixApplied ? 'fixed' : 'findings';
      this.store.pushLiveStep(
        cycle.id,
        round.iteration,
        passed
          ? `/analise subagent (${activeModel}): approved (0 findings)`
          : fixApplied
            ? `/analise subagent (${activeModel}): findings fixed in master session`
            : `/analise subagent (${activeModel}): findings reported`,
        { forceFlush: true },
      );
      return {
        cancelled: false,
        git,
        analise: {
          ran: true,
          mode: 'in_session_subagent',
          model: activeModel,
          status: 'completed',
          passed,
          verdict,
          report,
          fixApplied,
          fixSummary: fixApplied ? extractedMainFixSummary : '',
          conversationId: analiseSubId || primaryConvId,
          subagentConversationId: analiseSubId,
          durationMs: Date.now() - startedAt,
        },
      };
    }

    return {
      cancelled: false,
      git,
      analise: {
        ran: false,
        mode: 'in_session_subagent',
        model: activeModel,
        skippedReason: 'not_reported_by_master',
      },
    };
  }

  async deleteCycleConversations(cycles = []) {
    const targetCycles = Array.isArray(cycles) ? cycles.filter(Boolean) : cycles ? [cycles] : [];
    const protectedIds = new Set();
    const brainDir = this.config?.brainDir || null;

    for (const c of this.store?.state?.cycles || []) {
      if (!c) continue;
      if (!TERMINAL_STATUSES.has(c.status) || this.activeRuns.has(c.id)) {
        for (const cid of collectCycleConversationIds(c, brainDir)) {
          protectedIds.add(cid);
        }
      }
    }
    for (const run of this.activeRuns.values()) {
      if (!run?.conversationId) continue;
      const runCid = String(run.conversationId);
      protectedIds.add(runCid);
      if (brainDir) {
        for (const desc of listSubagentDescriptors(brainDir, runCid)) {
          protectedIds.add(desc.subId);
        }
      }
    }

    const candidates = new Map(); // cid -> { repos: Set<rKey>, cycleIds: Set<cycleId> }
    for (const c of targetCycles) {
      if (c?.id && this.activeRuns.has(c.id)) continue;
      const rKey = c?.repo ? this._repoKey(c.repo) : '';
      for (const cid of collectCycleConversationIds(c, brainDir)) {
        if (protectedIds.has(cid)) continue;
        let entry = candidates.get(cid);
        if (!entry) {
          entry = { repos: new Set(), cycleIds: new Set() };
          candidates.set(cid, entry);
        }
        if (rKey) entry.repos.add(rKey);
        if (c?.id) entry.cycleIds.add(c.id);
      }
    }

    const clearLingeringFor = (cid, repos) => {
      if (repos && repos.size > 0) {
        for (const rKey of repos) this._clearLingering(rKey, cid);
      } else {
        for (const rKey of [...this.lingeringConversations.keys()]) {
          this._clearLingering(rKey, cid);
        }
      }
    };

    if (!this.hasConversationService()) {
      return { attempted: 0, deleted: 0, conversationIds: [], deletedByCycle: {} };
    }

    let attempted = 0;
    let deleted = 0;
    const deletedIds = [];
    const deletedByCycle = {};
    let lsUnreachable = false;

    const queue = [...candidates.entries()];
    let cursor = 0;
    const workerCount = Math.min(4, queue.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < queue.length && !lsUnreachable) {
          const [cid, entry] = queue[cursor++];
          attempted += 1;
          let confirmedGone = false;
          try {
            await this._callConversationApi('DeleteConversation', { conversationId: cid }, { timeoutMs: 5_000 });
            confirmedGone = true;
          } catch (err) {
            const status = Number(err?.status) || 0;
            if (status === 404) {
              confirmedGone = true;
            } else if (!status) {
              lsUnreachable = true;
            }
          }
          if (confirmedGone) {
            deleted += 1;
            deletedIds.push(cid);
            for (const cycId of entry.cycleIds) {
              deletedByCycle[cycId] = (deletedByCycle[cycId] || 0) + 1;
            }
            clearLingeringFor(cid, entry.repos);
          }
        }
      }),
    );

    return { attempted, deleted, conversationIds: deletedIds, deletedByCycle };
  }

  async autoCleanCompletedCycles({ approvedCycleId = '', nowMs = Date.now() } = {}) {
    const liveDefaults = resolveLiveCycleDefaults(this.config);
    if (!liveDefaults.autoCleanCompleted || liveDefaults.autoCleanPolicy === 'manual') {
      return { removed: 0, deletedConversations: 0 };
    }
    const pruneRes = this.store.pruneCompletedCycles({
      policy: liveDefaults.autoCleanPolicy,
      nowMs,
      approvedCycleId,
      excludeCycleIds: this.activeRuns,
    });
    const removedCycles = pruneRes.removedCycles || [];
    let deletedConversations = 0;
    if (removedCycles.length > 0) {
      if (liveDefaults.deleteCompletedConversations !== false) {
        const delRes = await this.deleteCycleConversations(removedCycles);
        deletedConversations = delRes.deleted || 0;
        if (deletedConversations > 0) {
          this.store.markCleanedHistoryConversationsDeleted(delRes.deletedByCycle);
        }
      }
      appendToolkitActivity({
        action: 'carbon_auto_clean',
        status: 'ok',
        title: `Auto-clean (${liveDefaults.autoCleanPolicy}) · ${removedCycles.length} cycle(s)`,
        detail: `Removed ${removedCycles.length} completed cycle(s), deleted ${deletedConversations} IDE conversation(s)`,
        meta: {
          policy: liveDefaults.autoCleanPolicy,
          removed: pruneRes.removed,
          deletedConversations,
          cycleIds: removedCycles.map((c) => c.id),
        },
      });
    }
    return { removed: pruneRes.removed, remaining: pruneRes.remaining, deletedConversations };
  }

  applyControl(cycleId, action) {
    const norm = String(action || '').trim().toLowerCase();
    if (norm === 'clear') {
      const res = this.store.clearTerminalCycles({ reason: 'manual', excludeCycleIds: this.activeRuns });
      for (const cid of [...this.pausedCycles]) {
        if (!this.store.getCycle(cid)) this.pausedCycles.delete(cid);
      }
      const removedCycles = res.removedCycles || [];
      if (removedCycles.length > 0 && resolveLiveCycleDefaults(this.config).deleteCompletedConversations !== false) {
        void this.deleteCycleConversations(removedCycles)
          .then((delRes) => {
            if (delRes?.deleted > 0) {
              this.store.markCleanedHistoryConversationsDeleted(delRes.deletedByCycle);
            }
          })
          .catch(() => {});
      }
      return { ok: true, action: 'clear', removed: res.removed, remaining: res.remaining };
    }
    const cycle = this.store.getCycle(cycleId);
    if (!cycle) return { ok: false, error: `Cycle not found: ${cycleId}` };

    if (norm === 'pause') {
      this.pausedCycles.add(cycleId);
      if (!this.activeRuns.has(cycleId) && !['approved', 'stopped', 'failed', 'superseded'].includes(cycle.status)) {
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

    if (norm === 'continue') {
      if (cycle.status === 'approved') {
        return { ok: false, error: 'Cycle is already approved', status: 'approved' };
      }
      if (cycle.status === 'superseded') {
        return {
          ok: false,
          error: cycle.supersededBy
            ? `Cycle was superseded by ${cycle.supersededBy}`
            : 'Cycle was superseded by a newer cycle',
          status: 'superseded',
        };
      }

      this.pausedCycles.delete(cycleId);
      const isRunning = this.activeRuns.has(cycleId);

      if (cycle.status === 'executing' && isRunning) {
        return {
          ok: true,
          action: 'continue',
          cycleId,
          status: 'executing',
          resumedExecution: false,
          needsGeminiWake: false,
          alreadyRunning: true,
        };
      }

      const latest = cycle.rounds[cycle.rounds.length - 1];

      if ((cycle.status === 'paused' || cycle.status === 'changes_requested') && !isRunning) {
        if (latest?.review?.verdict === 'changes_requested' && cycle.iteration < cycle.maxIterations) {
          if (cycle.status === 'paused') {
            this.store.setCycleStatus(cycleId, 'changes_requested');
          }
          let launched;
          try {
            launched = this.startFix(cycleId, latest.review);
          } catch (err) {
            return {
              ok: false,
              error: err?.message || String(err),
              status: this.store.getCycle(cycleId)?.status || cycle.status,
            };
          }
          if (!launched?.started) {
            return {
              ok: false,
              error: launched?.reason || 'Failed to dispatch fix round.',
              status: this.store.getCycle(cycleId)?.status || cycle.status,
            };
          }
          appendToolkitActivity({
            action: 'loop_continued',
            status: 'ok',
            title: `Continuado · ${cycle.title}`,
            detail: `Fix round #${this.store.getCycle(cycleId).iteration} dispatched`,
            meta: { cycleId, resumedExecution: true },
          });
          return {
            ok: true,
            action: 'continue',
            cycleId,
            status: 'executing',
            resumedExecution: true,
            needsGeminiWake: false,
          };
        }

        const nextStatus = latest ? 'awaiting_review' : 'planned';
        this.store.setCycleStatus(cycleId, nextStatus);
        appendToolkitActivity({
          action: 'loop_continued',
          status: 'ok',
          title: `Continuado · ${cycle.title}`,
          detail: `Status: ${nextStatus} (aguardando Gemini)`,
          meta: { cycleId, needsGeminiWake: true },
        });
        return {
          ok: true,
          action: 'continue',
          cycleId,
          status: nextStatus,
          resumedExecution: false,
          needsGeminiWake: true,
        };
      }

      if (cycle.status === 'executing' && !isRunning) {
        if (latest?.status === 'completed') {
          this.store.setCycleStatus(cycleId, 'awaiting_review');
        } else if (latest?.status === 'running') {
          this.store.finishRound(cycleId, latest.iteration, {
            status: 'failed',
            error: 'Stale execution reconciled on continue.',
          });
        } else {
          this.store.setCycleStatus(cycleId, 'failed');
        }
        const reconciledStatus = this.store.getCycle(cycleId).status;
        appendToolkitActivity({
          action: 'loop_continued',
          status: 'warn',
          title: `Reconciliado · ${cycle.title}`,
          detail: `Stale executing -> ${reconciledStatus}`,
          meta: { cycleId, needsGeminiWake: true },
        });
        return {
          ok: true,
          action: 'continue',
          cycleId,
          status: reconciledStatus,
          resumedExecution: false,
          needsGeminiWake: true,
        };
      }

      if (['awaiting_review', 'failed', 'stopped', 'planned'].includes(cycle.status)) {
        appendToolkitActivity({
          action: 'loop_continued',
          status: 'ok',
          title: `Continuado · ${cycle.title}`,
          detail: `Status: ${cycle.status} (acordando Gemini)`,
          meta: { cycleId, needsGeminiWake: true },
        });
        return {
          ok: true,
          action: 'continue',
          cycleId,
          status: cycle.status,
          resumedExecution: false,
          needsGeminiWake: true,
        };
      }

      return {
        ok: false,
        error: `Cannot continue cycle in status "${cycle.status}"`,
        status: cycle.status,
      };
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
        if (this.hasConversationService()) {
          const rKey = this._repoKey(cycle.repo);
          const convIds = new Set();
          if (cycle.conversationId) convIds.add(String(cycle.conversationId));
          if (Array.isArray(cycle.conversationIds)) {
            for (const cid of cycle.conversationIds) if (cid) convIds.add(String(cid));
          }
          if (Array.isArray(cycle.rounds)) {
            for (const r of cycle.rounds) if (r?.conversationId) convIds.add(String(r.conversationId));
          }
          if (convIds.size > 0) {
            void Promise.allSettled(
              [...convIds].map(async (cid) => {
                const res = await this._cancelRemoteConversation(cid);
                if (res.stopped) this._clearLingering(rKey, cid);
              }),
            );
          }
        }
        this.emit('round_finished', { cycleId, status: 'stopped' });
      }
      return { ok: true, cycleId, action: 'stop', status: 'stopped' };
    }

    return { ok: false, error: `Unknown control action: ${action}` };
  }

  async waitForCycle(cycleId, waitSeconds = 20, { maxWaitSeconds = 150, signal = null } = {}) {
    const rawMax = Number(maxWaitSeconds);
    const cap = Number.isFinite(rawMax) && rawMax >= 0 ? Math.min(150, rawMax) : 150;
    const num = Number(waitSeconds);
    const fallback = Math.min(20, cap);
    const clamped = Number.isFinite(num) ? Math.max(0, Math.min(cap, num)) : fallback;
    if (clamped === 0 || !this.activeRuns.has(cycleId) || signal?.aborted) {
      return this.store.getCycle(cycleId);
    }

    await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.off('round_finished', onDone);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onDone = (ev) => {
        if (ev.cycleId === cycleId) cleanup();
      };
      const onAbort = () => cleanup();
      timer = setTimeout(cleanup, clamped * 1000);
      timer.unref?.();
      this.on('round_finished', onDone);
      if (signal) {
        if (signal.aborted) {
          cleanup();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    return this.store.getCycle(cycleId);
  }

  shutdown() {
    this.stopControlWatcher();
    const drainTasks = [];
    for (const [cycleId, run] of [...this.activeRuns.entries()]) {
      run.stopped = true;
      run.stopping = true;
      run.finalizing = true;
      if (run.pollTimer) {
        clearInterval(run.pollTimer);
        run.pollTimer = null;
      }
      if (typeof run.cleanupWatchers === 'function') {
        const clean = run.cleanupWatchers;
        run.cleanupWatchers = null;
        clean();
      }
      if (typeof run.cancelSubSession === 'function') {
        const wake = run.cancelSubSession;
        run.cancelSubSession = null;
        wake();
      }
      if (typeof run.cancelAttempt === 'function') {
        const wake = run.cancelAttempt;
        run.cancelAttempt = null;
        wake();
      }
      if (run.child) killProcessTree(run.child);
      this.store.finishRound(cycleId, run.iteration, {
        status: 'stopped',
        error: 'Server shut down.',
      });

      if (run.backend === 'conversation' && run.conversationId && this.hasConversationService()) {
        const cid = run.conversationId;
        const rKey = run.rKey;
        const task = this._cancelRemoteConversation(cid)
          .then((res) => {
            if (!res.stopped) this._markLingering(rKey, cid);
          })
          .catch(() => {})
          .finally(() => {
            this.activeRuns.delete(cycleId);
            if (this.repoLocks.get(rKey) === cycleId) this.repoLocks.delete(rKey);
          });
        drainTasks.push(task);
      } else {
        this.activeRuns.delete(cycleId);
        if (this.repoLocks.get(run.rKey) === cycleId) this.repoLocks.delete(run.rKey);
      }
    }
    return drainTasks.length ? Promise.allSettled(drainTasks) : Promise.resolve();
  }
}
