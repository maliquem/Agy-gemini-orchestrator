import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isClaudeTranslationModel,
  isPidAlive,
  readLsBridge,
  resolveLiveCycleDefaults,
  resolveProjectIdForRepo,
  stripBom,
} from './config.mjs';
import { getAnaliseSnapshot, getGitSnapshot, redactSecrets } from './workspace.mjs';
import { appendToolkitActivity, writeJsonAtomic } from './store.mjs';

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

const MAX_PROMPT_CHARS = 24_000;
const ANALISE_MODEL = 'gemini-4-neon-high';
const ANALISE_APPROVED_RE = /APROVADO\s*(?:—|–|-|:)?\s*0\s*pontos/i;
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

export function buildAnalisePrompt({ cycle, branch, patchPath, diffStat, guides, uiTouched }) {
  const criteria = cycle.acceptanceCriteria?.length
    ? `\n\nCritérios de aceite:\n${cycle.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
    : '';
  const guidesText = guides.length ? guides.join(', ') : 'nenhum guia específico além de AVISOS.md';
  const boundedStat = clipSection(diffStat || '(sem diffStat)', 4_000, 'diffStat truncated');
  const boundedPlan = clipSection(`${cycle.plan || ''}${criteria}`, 15_000, 'plan truncated');
  return (
    `/analise — worktree review pós-sessão pré-avaliação (ponytail-review).\n` +
      `Repositório: ${cycle.repo} | Branch: ${branch || 'unknown'} | Modo: worktree (pós-sessão pré-avaliação) | UI tocada: ${uiTouched ? 'sim' : 'não'}\n` +
      `Diff salvo em: ${patchPath}\n` +
      `Resumo de arquivos (--stat):\n${boundedStat}\n\n` +
      `Pedido original literal:\n${boundedPlan}\n\n` +
      `Instruções:\n` +
      `1. Leia antes ~/.gemini/config/plugins/agy-toolkit/skills/analise/references/guias/AVISOS.md e os guias das linguagens tocadas (${guidesText} em ~/.gemini/config/plugins/agy-toolkit/skills/analise/references/guias/). Se ~/.claude/pacotes/guias-revisao/ existir na máquina, leia-o também como complemento.\n` +
      `2. Siga a skill ponytail-review (~/.gemini/config/plugins/ponytail/skills/ponytail-review/SKILL.md; fallback se ausente: ~/.gemini/config/plugins/agy-toolkit/skills/analise/references/ponytail-review.md) sobre o patch salvo e o código conectado (leia arquivos ao redor, callers e testes — não só as linhas +/- do diff).\n` +
      `3. Modo estritamente só-leitura: NÃO altere arquivos nem git, NÃO rode build/testes, NÃO abra subagentes nem chame /analise. Todo achado exige arquivo:linha (ou arquivo::função), severidade (Must/Should/Nice) e caso concreto de falha — sem gosto pessoal nem preocupações vagas.\n` +
      `4. Saída:\n` +
      `   - Se 0 pontos nas duas partes: responda apenas \`APROVADO — 0 pontos\` + 1 linha com o que foi conferido.\n` +
      `   - Senão, devolva as seções "Fez o que ela pediu", "Qualidade" (Must/Should/Nice com arquivo:linha) e "Não julgado".`
  );
}

export function buildAnaliseFixPrompt({ cycle, analiseReport }) {
  const boundedReport = clipSection(analiseReport, 19_000, 'analise report truncated');
  return (
    `Você está executando a única passagem de correção pós-/analise na worktree do repositório "${cycle.repoName}" (${cycle.repo}).\n` +
      `Tarefa: ${cycle.title}\n\n` +
      `Relatório /analise:\n${boundedReport}\n\n` +
      `Instruções:\n` +
      `- Confira cada ponto do relatório acima no código real em "${cycle.repo}".\n` +
      `- Corrija TODOS os pontos confirmados na worktree (não apenas os Must; exceção apenas para refactor especulativo fora de escopo que arrisque regressão).\n` +
      `- Re-rode os builds/testes relevantes para confirmar que tudo passa.\n` +
      `- Execute de forma autônoma: NÃO faça git commit nem git push e evite comandos interativos.\n` +
      `- Responda 1 linha por ponto com o status (\`corrigido\`, \`falso (<motivo>)\` ou \`não corrigido (<motivo>)\`) e o resultado dos testes.`
  );
}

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
      `- Execute autonomously: avoid interactive terminal commands or run_command calls that block waiting for manual UI approval (such as git commit unless explicitly requested); prefer non-interactive MCP tools.\n` +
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
      `- Execute autonomously: avoid interactive terminal commands or run_command calls that block waiting for manual UI approval (such as git commit unless explicitly requested); prefer non-interactive MCP tools.\n` +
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
  if (usedPoints >= capacity) return true;

  const waitingItems = Array.isArray(buildQueue.waiting) ? buildQueue.waiting : null;
  if (waitingItems && waitingItems.length > 0) {
    const hasOwnOrUnattributedWaiting = waitingItems.some((item) => {
      if (queueItemBelongsToCycleRepo(item, cycle)) return true;
      const wCwd = String(item?.cwd || '').trim();
      return !(wCwd && path.isAbsolute(wCwd));
    });
    if (hasOwnOrUnattributedWaiting) return true;
  } else if (!waitingItems && (Number(buildQueue.waiting_count) || 0) > 0) {
    return true;
  }

  const latest = Array.isArray(cycle.rounds) ? cycle.rounds[cycle.rounds.length - 1] : null;
  const lastStep = Array.isArray(latest?.liveSteps) ? latest.liveSteps[latest.liveSteps.length - 1] || '' : '';
  if (isQueueWaitStep(lastStep)) return true;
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
  if (typeof obj.content === 'string' && obj.content.trim()) {
    state.lastText = obj.content.trim();
    if (!hasTools) {
      state.finalResponse = state.lastText;
      state.hasFinalPlanner = true;
    }
  }
  if (obj.input_tokens != null || obj.output_tokens != null) {
    state.usage = {
      input_tokens: Number(obj.input_tokens) || 0,
      output_tokens: Number(obj.output_tokens) || 0,
      cache_read_tokens: Number(obj.cache_read_tokens) || 0,
    };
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
        return {
          steps: [...cache.steps],
          finalResponse: cache.finalResponse || cache.lastText,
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
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
    const state = { steps: [], finalResponse: '', lastText: '', transcriptError: '', usage: null, hasFinalPlanner: false };
    for (const line of lines) {
      processTranscriptLine(line, state);
    }
    return {
      steps: state.steps,
      finalResponse: state.finalResponse || state.lastText,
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
    const fallbackPrompt = resume ? buildFixPrompt(cycle, review, false) : prompt;
    return this._launchRound(cycle, { kind: 'fix', prompt, fallbackPrompt, resume });
  }

  _launchRound(cycle, { kind, prompt, fallbackPrompt = prompt, resume }) {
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
      return this._launchViaConversationService(cycle, round, { kind, prompt, fallbackPrompt, rKey, resume });
    }
    if (this.config.executionBackend === 'conversation') {
      this.store.finishRound(cycle.id, round.iteration, {
        status: 'failed',
        error: 'executionBackend="conversation" requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN.',
      });
      throw new Error('executionBackend="conversation" requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN.');
    }
    return this._launchViaCli(cycle, round, { prompt, fallbackPrompt, resume, rKey });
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

  async _callConversationApi(method, body) {
    return this._callWithLsRetry(async () => {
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

  _launchViaConversationService(cycle, round, { kind, prompt, fallbackPrompt = prompt, rKey, resume }) {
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
      lastWaitingState: '',
      consecutivePollErrors: 0,
      lastStepCount: 0,
      transcriptCache: {},
      subTracker: { lastChildBusyAtMs: 0, parentBytesAtChildBusy: 0, childBytes: new Map() },
      pollTimer: null,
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
      runState.cancelAttempt = null;
      runState.cancelSubSession = null;
      let finalStatus = status;
      try {
        const git =
          gitOverride ||
          (await getGitSnapshot(cycle.repo).catch(() => ({
            status: '',
            diffStat: '',
            diff: '',
          })));
        this.store.finishRound(cycle.id, round.iteration, {
          status: finalStatus,
          response,
          diffStat: git.diffStat,
          diffPreview: git.diff,
          gitStatus: git.status,
          usage,
          error,
          analise,
        });
        if (this.pausedCycles.has(cycle.id) && finalStatus === 'completed') {
          this.store.setCycleStatus(cycle.id, 'paused');
        }
      } catch (err) {
        console.error('[executor] finalize (conversation) failed:', err?.message || err);
        finalStatus = 'failed';
        try {
          this.store.setCycleStatus(cycle.id, 'failed');
        } catch {
          // non-fatal
        }
      } finally {
        this.pausedCycles.delete(cycle.id);
        this.activeRuns.delete(cycle.id);
        if (this.repoLocks.get(rKey) === cycle.id) this.repoLocks.delete(rKey);
        this.emit('round_finished', { cycleId: cycle.id, iteration: round.iteration, status: finalStatus });
      }
    };

    runState.stopNow = () => {
      if (runState.stopping || runState.finalizing) return;
      runState.stopping = true;
      if (runState.pollTimer) {
        clearInterval(runState.pollTimer);
        runState.pollTimer = null;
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
        const guard = await this._ensureRepoConversationsIdle(cycle, rKey);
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
          runState.lastWaitingState = '';
          runState.consecutivePollErrors = 0;
          runState.lastStepCount = 0;
          runState.transcriptCache = {};
          runState.subTracker = { lastChildBusyAtMs: 0, parentBytesAtChildBusy: 0, childBytes: new Map() };
          runState.inFlightPoll = false;

          let created;
          try {
            created = await this._callConversationApi('CreateConversation', { ...baseBody, model: activeModel });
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

          const idleTimeoutSec = this.config.idleTimeoutSec || this.config.printTimeoutSec || 600;
          const maxWallTimeoutSec = this.config.maxWallTimeoutSec || Math.max(idleTimeoutSec, 2400);
          const idleTimeoutMs = idleTimeoutSec * 1000;
          const maxWallTimeoutMs = maxWallTimeoutSec * 1000;

          const attemptResult = await new Promise((resolveAttempt) => {
            let attemptSettled = false;
            const settleAttempt = (result) => {
              if (attemptSettled) return;
              attemptSettled = true;
              if (runState.pollTimer) {
                clearInterval(runState.pollTimer);
                runState.pollTimer = null;
              }
              runState.cancelAttempt = null;
              resolveAttempt(result);
            };
            runState.cancelAttempt = () => settleAttempt({ done: true });

            const pollOnce = async () => {
              if (attemptSettled || runState.finalizing || runState.stopped || runState.stopping || runState.inFlightPoll) {
                return;
              }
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
                if (hasNewSteps) {
                  for (const s of progress.steps.slice(runState.lastStepCount)) {
                    this.store.pushLiveStep(cycle.id, round.iteration, s);
                  }
                  runState.lastStepCount = progress.steps.length;
                }
                if (hasNewSteps || hasMoreBytes) {
                  runState.lastActivityAtMs = Date.now();
                  runState.lastTranscriptBytes = progress.byteLength;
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
                const minInitialIdleMs = Math.min(12_000, Math.max(6000, idleTimeoutMs / 2));
                const childWakeGraceMs = Math.min(4000, Math.max(150, (this.config.pollIntervalMs || 2000) * 3));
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
                  const summary = outcome.response || 'Antigravity session completed.';
                  this.store.pushLiveStep(cycle.id, round.iteration, 'Antigravity session finished', { forceFlush: true });
                  const post = await this._runPostSessionAnalise(cycle, round, runState);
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
                const isWaitingOnQueueTool = rs === 'RUN_STATE_RUNNING' && isQueueWaitStep(lastStep);
                const wallTimedOut = now - runState.pollStartedAtMs > maxWallTimeoutMs;
                const idleTimedOut = !isWaitingOnQueueTool && now - runState.lastActivityAtMs > idleTimeoutMs;

                if (wallTimedOut || idleTimedOut) {
                  runState.stopping = true;
                  if (runState.pollTimer) {
                    clearInterval(runState.pollTimer);
                    runState.pollTimer = null;
                  }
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
                  Date.now() - runState.pollStartedAtMs > maxWallTimeoutMs ||
                  Date.now() - runState.lastActivityAtMs > idleTimeoutMs;
                if (fatalHttp || runState.consecutivePollErrors >= 5 || timedOut) {
                  runState.stopping = true;
                  if (runState.pollTimer) {
                    clearInterval(runState.pollTimer);
                    runState.pollTimer = null;
                  }
                  if (!fatalHttp) {
                    const cancelRes = await this._cancelRemoteConversation(convId);
                    if (!cancelRes.stopped) this._markLingering(rKey, convId);
                  }
                  await finalize({ status: 'failed', error: err?.message || String(err) });
                  settleAttempt({ done: true });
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
            this._launchViaCli(cycle, round, { prompt, fallbackPrompt, resume, rKey });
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

  _launchViaCli(cycle, round, { prompt, fallbackPrompt = prompt, resume, rKey }) {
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

    let child;
    try {
      child = spawn(exe, buildCliArgs(activeModel, resume, prompt), {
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
      mainCompleted: false,
      startedAsClaude,
      stdoutBuf: '',
      stderrChunks: [],
      textParts: [],
      resultObj: null,
      stepCount: 0,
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
      try {
        if (runState.stdoutBuf.trim()) {
          handleLine(runState.stdoutBuf);
          runState.stdoutBuf = '';
        }

        const git =
          gitOverride ||
          (await getGitSnapshot(cycle.repo).catch(() => ({
            status: '',
            diffStat: '',
            diff: '',
          })));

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

        this.store.finishRound(cycle.id, round.iteration, {
          status,
          response,
          diffStat: git.diffStat,
          diffPreview: git.diff,
          gitStatus: git.status,
          usage: res?.usage || null,
          error,
          analise,
        });

        if (this.pausedCycles.has(cycle.id) && status === 'completed') {
          this.store.setCycleStatus(cycle.id, 'paused');
        }
      } catch (err) {
        console.error('[executor] finalize (cli) failed:', err?.message || err);
        status = 'failed';
        try {
          this.store.setCycleStatus(cycle.id, 'failed');
        } catch {
          // non-fatal
        }
      } finally {
        this.pausedCycles.delete(cycle.id);
        this.activeRuns.delete(cycle.id);
        if (this.repoLocks.get(rKey) === cycle.id) this.repoLocks.delete(rKey);
        this.emit('round_finished', { cycleId: cycle.id, iteration: round.iteration, status });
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
        const post = await this._runPostSessionAnalise(cycle, round, runState);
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
          try {
            // Start a fresh non-resumed CLI session with full context when falling back to another model
            const nextChild = spawn(exe, buildCliArgs(nextModel, false, fallbackPrompt || prompt), {
              cwd: cycle.repo,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
              env: { ...process.env },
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

    attachChild(child);

    return {
      started: true,
      backend: 'cli',
      cycleId: cycle.id,
      iteration: round.iteration,
      model: round.model,
    };
  }

  async _runConversationSubSession({
    cycle,
    round,
    runState,
    title,
    model,
    prompt,
    tags,
    startedAsClaude: startedAsClaudeOpt = false,
  }) {
    let activeModel = model;
    const startedAsClaude = Boolean(startedAsClaudeOpt || isClaudeTranslationModel(activeModel));
    const triedModels = new Set([activeModel]);

    while (true) {
      if (runState.stopped || runState.stopping) {
        return { ok: false, cancelled: true, conversationId: null, response: '', error: 'Stopped.' };
      }
      const res = await this._runSingleConversationSubAttempt({
        cycle,
        round,
        runState,
        title,
        model: activeModel,
        prompt,
        tags,
        startedAsClaude,
        triedModels,
      });
      if (res?.retryModel) {
        activeModel = res.retryModel;
        continue;
      }
      return res;
    }
  }

  async _runSingleConversationSubAttempt({
    cycle,
    round,
    runState,
    title,
    model,
    prompt,
    tags,
    startedAsClaude,
    triedModels,
  }) {
    if (runState.stopped || runState.stopping) {
      return { ok: false, cancelled: true, conversationId: null, response: '', error: 'Stopped.' };
    }
    const projectId = resolveProjectIdForRepo(cycle.repo, this.config.projectMap, this.config.homeDir);
    const body = {
      title: String(title || '').slice(0, 140),
      model,
      tags,
      prompt: [{ text: prompt }],
      ...(projectId ? { projectId } : {}),
    };

    let created;
    try {
      created = await this._callConversationApi('CreateConversation', body);
    } catch (err) {
      if (!runState.stopped && !runState.stopping) {
        const nextModel = this._tryAdvanceQuotaFallback(cycle, round, {
          activeModel: model,
          startedAsClaude,
          triedModels,
          errorText: err?.message || String(err),
          stepCount: 0,
        });
        if (nextModel) return { retryModel: nextModel };
      }
      return { ok: false, cancelled: Boolean(runState.stopped || runState.stopping), conversationId: null, response: '', error: err?.message || String(err) };
    }

    const convId = created?.conversation?.id;
    if (!convId) {
      return { ok: false, cancelled: false, conversationId: null, response: '', error: 'CreateConversation returned no conversation.id' };
    }

    if (runState.stopped || runState.stopping) {
      this.store.setConversationId(cycle.id, convId, round.iteration);
      void this._cancelRemoteConversation(convId).then((res) => {
        if (!res.stopped) this._markLingering(runState.rKey, convId);
      });
      return { ok: false, cancelled: true, conversationId: convId, response: '', error: 'Stopped.' };
    }

    runState.conversationId = convId;
    this.store.setConversationId(cycle.id, convId, round.iteration);

    const idleTimeoutSec = this.config.idleTimeoutSec || this.config.printTimeoutSec || 600;
    const maxWallTimeoutSec = this.config.maxWallTimeoutSec || Math.max(idleTimeoutSec, 2400);
    const idleTimeoutMs = idleTimeoutSec * 1000;
    const maxWallTimeoutMs = maxWallTimeoutSec * 1000;
    const minInitialIdleMs = Math.min(12_000, Math.max(6000, idleTimeoutMs / 2));

    const sub = {
      sawRunning: created?.conversation?.state?.runState === 'RUN_STATE_RUNNING',
      sawCancelling: false,
      pollStartedAtMs: Date.now(),
      lastActivityAtMs: Date.now(),
      lastTranscriptBytes: 0,
      lastStepCount: 0,
      consecutivePollErrors: 0,
      transcriptCache: {},
      subTracker: { lastChildBusyAtMs: 0, parentBytesAtChildBusy: 0, childBytes: new Map() },
      inFlight: false,
      done: false,
    };

    return await new Promise((resolve) => {
      const finish = (result) => {
        if (sub.done) return;
        sub.done = true;
        if (runState.pollTimer) {
          clearInterval(runState.pollTimer);
          runState.pollTimer = null;
        }
        runState.cancelSubSession = null;
        resolve(result);
      };

      runState.cancelSubSession = () => finish({ ok: false, cancelled: true, conversationId: convId, response: '', error: 'Stopped.' });

      const pollOnce = async () => {
        if (sub.done || runState.stopped || runState.stopping || runState.finalizing || sub.inFlight) return;
        sub.inFlight = true;
        try {
          const conv = await this._callConversationApi('GetConversation', { conversationId: convId });
          if (sub.done || runState.stopped || runState.stopping || runState.finalizing) return;

          sub.consecutivePollErrors = 0;
          const st = conv?.state || conv?.conversation?.state || {};
          const rs = String(st.runState || '');
          const progress = readTranscriptProgress(this.config.brainDir, convId, sub.transcriptCache);

          if (progress.steps.length > sub.lastStepCount || progress.byteLength > sub.lastTranscriptBytes) {
            sub.lastStepCount = progress.steps.length;
            sub.lastTranscriptBytes = progress.byteLength;
            sub.lastActivityAtMs = Date.now();
          }

          const notFullyIdle = Boolean(st.notFullyIdle);
          const { hasRunningChild, childProgressed } = await this._inspectChildSubagents(
            convId,
            sub.subTracker,
            progress.byteLength,
          );
          if (sub.done || runState.stopped || runState.stopping || runState.finalizing) return;
          if (notFullyIdle || hasRunningChild || childProgressed) {
            sub.lastActivityAtMs = Date.now();
          }
          if (notFullyIdle || hasRunningChild) {
            sub.sawRunning = true;
          }

          const now = Date.now();
          const elapsed = now - sub.pollStartedAtMs;
          const childWakeGraceMs = Math.min(4000, Math.max(150, (this.config.pollIntervalMs || 2000) * 3));
          const inChildWakeGrace =
            sub.subTracker.lastChildBusyAtMs > 0 &&
            now - sub.subTracker.lastChildBusyAtMs < childWakeGraceMs &&
            progress.byteLength <= sub.subTracker.parentBytesAtChildBusy;
          const childBlocked = notFullyIdle || hasRunningChild || inChildWakeGrace;
          const effectiveError = extractStateError(st.error) || progress.transcriptError || '';
          const settledIdle =
            rs === 'RUN_STATE_IDLE' &&
            !childBlocked &&
            (sub.sawRunning || progress.hasFinalPlanner || Boolean(effectiveError) || elapsed >= minInitialIdleMs);

          if (settledIdle) {
            const outcome = evaluateConversationIdle({
              activeModel: model,
              st,
              progress,
              stepCount: sub.lastStepCount,
              sawCancelling: sub.sawCancelling,
            });
            if (outcome.kind === 'error') {
              const nextModel = this._tryAdvanceQuotaFallback(cycle, round, {
                activeModel: model,
                startedAsClaude,
                triedModels,
                errorText: outcome.error,
                stepCount: sub.lastStepCount,
                silentEmpty: outcome.silentEmpty,
              });
              if (nextModel) {
                finish({ retryModel: nextModel });
                return;
              }
              finish({ ok: false, cancelled: false, conversationId: convId, response: outcome.response, error: outcome.error });
              return;
            }
            if (outcome.kind === 'cancelled') {
              finish({ ok: false, cancelled: true, conversationId: convId, response: outcome.response, error: outcome.error });
              return;
            }
            finish({ ok: true, cancelled: false, conversationId: convId, response: outcome.response, error: null });
            return;
          }

          if (rs === 'RUN_STATE_RUNNING') {
            sub.sawRunning = true;
          } else if (rs === 'RUN_STATE_CANCELLING') {
            sub.sawRunning = true;
            sub.sawCancelling = true;
          }

          const lastStep = progress.steps[progress.steps.length - 1] || '';
          const isWaitingOnQueueTool = rs === 'RUN_STATE_RUNNING' && isQueueWaitStep(lastStep);
          const wallTimedOut = now - sub.pollStartedAtMs > maxWallTimeoutMs;
          const idleTimedOut = !isWaitingOnQueueTool && now - sub.lastActivityAtMs > idleTimeoutMs;
          if (wallTimedOut || idleTimedOut) {
            const cancelRes = await this._cancelRemoteConversation(convId);
            if (!cancelRes.stopped) this._markLingering(runState.rKey, convId);
            const reason = wallTimedOut
              ? `/analise timed out after max wall limit (${maxWallTimeoutSec}s).`
              : `/analise timed out after ${idleTimeoutSec}s of inactivity.`;
            finish({ ok: false, cancelled: false, conversationId: convId, response: progress.finalResponse, error: reason });
            return;
          }
        } catch (err) {
          if (sub.done || runState.stopped || runState.stopping || runState.finalizing) return;
          sub.consecutivePollErrors += 1;
          const httpStatus = Number(err?.status) || 0;
          const fatalHttp = [400, 401, 403, 404].includes(httpStatus);
          const timedOut =
            Date.now() - sub.pollStartedAtMs > maxWallTimeoutMs ||
            Date.now() - sub.lastActivityAtMs > idleTimeoutMs;
          if (fatalHttp || sub.consecutivePollErrors >= 5 || timedOut) {
            if (!fatalHttp) {
              const cancelRes = await this._cancelRemoteConversation(convId);
              if (!cancelRes.stopped) this._markLingering(runState.rKey, convId);
            }
            finish({ ok: false, cancelled: false, conversationId: convId, response: '', error: err?.message || String(err) });
          }
        } finally {
          sub.inFlight = false;
        }
      };

      runState.pollTimer = setInterval(() => {
        void pollOnce();
      }, this.config.pollIntervalMs || 2000);
      runState.pollTimer.unref?.();
      void pollOnce();
    });
  }

  async _runCliSubSession({ cycle, round, runState, model, prompt, startedAsClaude: startedAsClaudeOpt = false }) {
    let activeModel = model;
    const startedAsClaude = Boolean(startedAsClaudeOpt || isClaudeTranslationModel(activeModel));
    const triedModels = new Set([activeModel]);

    while (true) {
      if (runState.stopped) {
        return { ok: false, cancelled: true, conversationId: null, response: '', error: 'Stopped.' };
      }
      const res = await this._runSingleCliSubAttempt({ cycle, round, runState, model: activeModel, prompt });
      if (!res.ok && !res.cancelled) {
        const nextModel = this._tryAdvanceQuotaFallback(cycle, round, {
          activeModel,
          startedAsClaude,
          triedModels,
          errorText: res.error,
          stepCount: res.stepCount || 0,
          silentEmpty: Boolean(res.silentEmpty),
        });
        if (nextModel) {
          activeModel = nextModel;
          continue;
        }
      }
      return res;
    }
  }

  async _runSingleCliSubAttempt({ cycle, round, runState, model, prompt }) {
    if (runState.stopped) {
      return { ok: false, cancelled: true, conversationId: null, response: '', error: 'Stopped.' };
    }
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
      '-p',
      prompt,
    ];
    const binSpec = this.config.agyBin || 'agy';
    const [exe, ...prefixArgs] = Array.isArray(binSpec) ? binSpec : [binSpec];
    const finalArgs = [...prefixArgs, ...args];

    return await new Promise((resolve) => {
      let child;
      try {
        child = spawn(exe, finalArgs, {
          cwd: cycle.repo,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env },
        });
      } catch (err) {
        resolve({ ok: false, cancelled: false, conversationId: null, response: '', error: err?.message || String(err), stepCount: 0 });
        return;
      }

      runState.child = child;
      let stdoutBuf = '';
      const stderrChunks = [];
      const textParts = [];
      let resultObj = null;
      let convId = null;
      let stepCount = 0;
      let settled = false;

      const parseLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          return;
        }
        const cid = ev.conversation_id || ev.init?.conversation_id || ev.step_update?.conversation_id || ev.result?.conversation_id;
        if (cid && cid !== convId) {
          convId = String(cid);
          this.store.setConversationId(cycle.id, convId, round.iteration);
        }
        if (ev.event === 'step_update') {
          if (ev.step_update?.step_type && ev.step_update.step_type !== 'system_message' && ev.step_update.step_type !== 'user_input') {
            stepCount += 1;
          }
          if (ev.step_update?.text_delta) {
            textParts.push(String(ev.step_update.text_delta));
          }
        }
        if (ev.event === 'result' && ev.result) {
          resultObj = ev.result;
        }
      };

      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const l of lines) parseLine(l);
      });
      child.stderr.on('data', (chunk) => {
        if (stderrChunks.length < 20) stderrChunks.push(chunk.toString('utf8'));
      });

      const done = (exitCode, spawnErr = null) => {
        if (settled) return;
        settled = true;
        if (stdoutBuf.trim()) parseLine(stdoutBuf);
        const response = (resultObj?.response || textParts.join('')).trim();
        if (runState.stopped) {
          resolve({ ok: false, cancelled: true, conversationId: convId, response, error: 'Stopped by user.', stepCount });
          return;
        }
        if (spawnErr) {
          resolve({ ok: false, cancelled: false, conversationId: convId, response, error: spawnErr.message, stepCount });
          return;
        }
        if (resultObj && resultObj.status && resultObj.status !== 'SUCCESS') {
          resolve({ ok: false, cancelled: false, conversationId: convId, response, error: resultObj.error || `agy exited with ${resultObj.status}`, stepCount });
          return;
        }
        if (exitCode !== 0 && !resultObj) {
          const stderrText = stderrChunks.join('').trim();
          const silentEmpty = isClaudeTranslationModel(model) && stepCount === 0 && !response && !stderrText;
          resolve({
            ok: false,
            cancelled: false,
            conversationId: convId,
            response,
            error: silentEmpty
              ? `Claude CLI (${model}) exited with 0 steps and empty response.`
              : redactSecrets(stderrText || `agy exited with code ${exitCode}`).slice(0, 600),
            stepCount,
            silentEmpty,
          });
          return;
        }
        if (isClaudeTranslationModel(model) && stepCount === 0 && !response) {
          resolve({
            ok: false,
            cancelled: false,
            conversationId: convId,
            response,
            error: `Claude CLI (${model}) exited with 0 steps and empty response.`,
            stepCount,
            silentEmpty: true,
          });
          return;
        }
        resolve({ ok: true, cancelled: false, conversationId: convId, response, error: null, stepCount });
      };

      child.on('error', (err) => done(1, err));
      child.on('close', (code) => done(code ?? 1, null));
    });
  }

  async _runPostSessionAnalise(cycle, round, runState) {
    const enabled =
      (cycle.autoAnalise !== undefined ? cycle.autoAnalise : resolveLiveCycleDefaults(this.config).autoAnalise) !== false;
    if (!enabled) {
      return { cancelled: false, analise: null, git: null };
    }

    let git = await getGitSnapshot(cycle.repo).catch(() => ({
      isGit: false,
      branch: null,
      status: '',
      diffStat: '',
      diff: '',
    }));
    if (!git.status && !git.diff) {
      return {
        cancelled: false,
        git,
        analise: { ran: false, skippedReason: 'empty_diff' },
      };
    }

    const startedAt = Date.now();
    const primaryConvId = round.conversationId || cycle.conversationId || null;
    const restorePrimaryConv = (nextId = primaryConvId) => {
      if (nextId) {
        this.store.setConversationId(cycle.id, nextId, round.iteration);
      }
    };
    const snap = await getAnaliseSnapshot(cycle.repo, { maxBytes: 128 * 1024 }).catch(() => ({
      branch: git.branch,
      status: git.status,
      diffStat: git.diffStat,
      touchedFiles: [],
      patchText: [git.status, git.diffStat, git.diff].filter(Boolean).join('\n\n'),
    }));

    const patchPath = path.join(this.store.cyclesDir, `${cycle.id}-r${round.iteration}-analise.patch`);
    try {
      fs.mkdirSync(this.store.cyclesDir, { recursive: true });
      fs.writeFileSync(patchPath, snap.patchText || '', 'utf8');
    } catch {
      // non-fatal if patch file cannot be written; diffStat still included in prompt
    }

    const { guides, uiTouched } = detectAnaliseGuides(snap.touchedFiles);
    this.store.pushLiveStep(cycle.id, round.iteration, 'Running /analise clean-context review (Neon High)…', {
      forceFlush: true,
    });

    if (runState.stopped || runState.stopping) {
      return { cancelled: true, analise: null, git };
    }

    const analisePrompt = buildAnalisePrompt({
      cycle,
      branch: snap.branch || git.branch,
      patchPath,
      diffStat: snap.diffStat || git.diffStat,
      guides,
      uiTouched,
    });
    const analiseTitle = `[Carbon /analise #${round.iteration}] ${cycle.title}`.slice(0, 140);
    const reviewRes =
      runState.backend === 'conversation'
        ? await this._runConversationSubSession({
            cycle,
            round,
            runState,
            title: analiseTitle,
            model: ANALISE_MODEL,
            prompt: analisePrompt,
            tags: ['carbon-loop', 'analise', cycle.id],
          })
        : await this._runCliSubSession({
            cycle,
            round,
            runState,
            model: ANALISE_MODEL,
            prompt: analisePrompt,
          });

    if (runState.stopped || runState.stopping || reviewRes.cancelled) {
      return { cancelled: true, analise: null, git };
    }

    if (!reviewRes.ok) {
      restorePrimaryConv();
      this.store.pushLiveStep(cycle.id, round.iteration, `/analise failed: ${reviewRes.error || 'unknown error'}`, {
        forceFlush: true,
      });
      return {
        cancelled: false,
        git,
        analise: {
          ran: true,
          status: 'failed',
          passed: false,
          verdict: 'error',
          report: reviewRes.response || '',
          fixApplied: false,
          fixSummary: '',
          conversationId: reviewRes.conversationId || null,
          durationMs: Date.now() - startedAt,
          error: reviewRes.error || '/analise failed',
        },
      };
    }

    const analiseReport = String(reviewRes.response || '').trim();
    const passed = ANALISE_APPROVED_RE.test(analiseReport);
    if (passed) {
      restorePrimaryConv();
      this.store.pushLiveStep(cycle.id, round.iteration, '/analise approved (0 findings)', { forceFlush: true });
      return {
        cancelled: false,
        git,
        analise: {
          ran: true,
          status: 'completed',
          passed: true,
          verdict: 'approved',
          report: analiseReport,
          fixApplied: false,
          fixSummary: '',
          conversationId: reviewRes.conversationId || null,
          durationMs: Date.now() - startedAt,
        },
      };
    }

    this.store.pushLiveStep(cycle.id, round.iteration, '/analise found issues — running single /analise-fix pass…', {
      forceFlush: true,
    });
    const fixPrompt = buildAnaliseFixPrompt({ cycle, analiseReport });
    const fixTitle = `[Carbon /analise-fix #${round.iteration}] ${cycle.title}`.slice(0, 140);
    const fixModel = round.model || cycle.executorModel || ANALISE_MODEL;
    const fixRes =
      runState.backend === 'conversation'
        ? await this._runConversationSubSession({
            cycle,
            round,
            runState,
            title: fixTitle,
            model: fixModel,
            prompt: fixPrompt,
            tags: ['carbon-loop', 'analise-fix', cycle.id],
            startedAsClaude: Boolean(runState.startedAsClaude),
          })
        : await this._runCliSubSession({
            cycle,
            round,
            runState,
            model: fixModel,
            prompt: fixPrompt,
            startedAsClaude: Boolean(runState.startedAsClaude),
          });

    if (runState.stopped || runState.stopping || fixRes.cancelled) {
      return { cancelled: true, analise: null, git };
    }

    git = await getGitSnapshot(cycle.repo).catch(() => git);

    if (!fixRes.ok) {
      restorePrimaryConv();
      this.store.pushLiveStep(cycle.id, round.iteration, `/analise-fix failed: ${fixRes.error || 'unknown error'}`, {
        forceFlush: true,
      });
      return {
        cancelled: false,
        git,
        analise: {
          ran: true,
          status: 'failed',
          passed: false,
          verdict: 'fix_failed',
          report: analiseReport,
          fixApplied: false,
          fixSummary: fixRes.response || '',
          conversationId: reviewRes.conversationId || null,
          fixConversationId: fixRes.conversationId || null,
          durationMs: Date.now() - startedAt,
          error: fixRes.error || '/analise-fix failed',
        },
      };
    }

    restorePrimaryConv(fixRes.conversationId || primaryConvId);
    this.store.pushLiveStep(cycle.id, round.iteration, '/analise-fix completed', { forceFlush: true });
    return {
      cancelled: false,
      git,
      analise: {
        ran: true,
        status: 'completed',
        passed: false,
        verdict: 'fixed',
        report: analiseReport,
        fixApplied: true,
        fixSummary: String(fixRes.response || '').trim(),
        conversationId: reviewRes.conversationId || null,
        fixConversationId: fixRes.conversationId || null,
        durationMs: Date.now() - startedAt,
      },
    };
  }

  applyControl(cycleId, action) {
    const norm = String(action || '').trim().toLowerCase();
    if (norm === 'clear') {
      const res = this.store.clearTerminalCycles();
      for (const cid of [...this.pausedCycles]) {
        if (!this.store.getCycle(cid)) this.pausedCycles.delete(cid);
      }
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

  async waitForCycle(cycleId, waitSeconds = 20, { maxWaitSeconds = 45, signal = null } = {}) {
    const rawMax = Number(maxWaitSeconds);
    const cap = Number.isFinite(rawMax) && rawMax >= 0 ? Math.min(45, rawMax) : 45;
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
