import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PARETO_EXECUTOR_ALIASES = Object.freeze({
  auto: 'auto',
  'helium-mid': 'gemini-helium-medium',
  'helium-medium': 'gemini-helium-medium',
  'hydrogen-high': 'gemini-4-hydrogen-high',
  'helium-xhigh': 'gemini-helium-xhigh',
  'neon-high': 'gemini-4-neon-high',
  'neon-xhigh': 'gemini-4-neon-xhigh',
});

export const TRANSLATION_EXECUTOR_ALIASES = Object.freeze({
  'helium-high': 'gemini-helium-high',
  'neon-high': 'gemini-4-neon-high',
  'carbon-high': 'gemini-4-carbon-high',
  opus: 'claude-opus-5-5-high',
  'opus-high': 'claude-opus-5-5-high',
  'opus-medium': 'claude-opus-5-5-medium',
  'opus-mid': 'claude-opus-5-5-medium',
  'opus-low': 'claude-opus-5-5-low',
  sonnet: 'claude-sonnet-5-5-high',
  'sonnet-high': 'claude-sonnet-5-5-high',
  'sonnet-medium': 'claude-sonnet-5-5-medium',
  'sonnet-mid': 'claude-sonnet-5-5-medium',
  'sonnet-low': 'claude-sonnet-5-5-low',
});

export const MODEL_ALIASES = Object.freeze({
  auto: 'auto',
  'model-router': 'auto',
  router: 'auto',
  // 5 Engineering Pareto-optimal tiers (Helium Medium, Hydrogen High, Helium XHigh, Neon High, Neon XHigh)
  'helium-mid': 'gemini-helium-medium',
  'helium-med': 'gemini-helium-medium',
  'helium-medium': 'gemini-helium-medium',
  'helium-low': 'gemini-helium-medium',
  'neon-low': 'gemini-helium-medium',
  'hydrogen-mid': 'gemini-helium-medium',
  'hydrogen-med': 'gemini-helium-medium',
  'hydrogen-medium': 'gemini-helium-medium',
  'hydrogen-low': 'gemini-helium-medium',
  hydrogen: 'gemini-4-hydrogen-high',
  'hydrogen-high': 'gemini-4-hydrogen-high',
  'hydrogen-xhigh': 'gemini-4-hydrogen-high',
  'neon-mid': 'gemini-4-hydrogen-high',
  'neon-medium': 'gemini-4-hydrogen-high',
  'helium-xhigh': 'gemini-helium-xhigh',
  'helium-x-high': 'gemini-helium-xhigh',
  neon: 'gemini-4-neon-xhigh',
  'neon-xhigh': 'gemini-4-neon-xhigh',
  'neon-x-high': 'gemini-4-neon-xhigh',
  // Benchmarked Gemini Literary Translation tiers (also usable when explicitly requested)
  helium: 'gemini-helium-high',
  'helium-high': 'gemini-helium-high',
  'neon-high': 'gemini-4-neon-high',
  // Explicit-only non-default aliases
  carbon: 'gemini-4-carbon-high',
  'carbon-low': 'gemini-4-carbon-low',
  'carbon-medium': 'gemini-4-carbon-medium',
  'carbon-high': 'gemini-4-carbon-high',
  'orchestrator-neon': 'gemini-pro-orchestrator-neon',
  'orchestrator-argon': 'gemini-pro-orchestrator-argon',
  'orchestrator-carbon': 'gemini-pro-orchestrator',
});

export const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
export const ALLOWED_EXECUTOR_MODELS = new Set(Object.values(MODEL_ALIASES).filter((m) => m !== 'auto'));
export const ALLOWED_TRANSLATION_MODELS = new Set(Object.values(TRANSLATION_EXECUTOR_ALIASES));
export const VALID_VERIFICATION_PROFILES = Object.freeze([
  'auto',
  'recomp_gfx',
  'game_l10n',
  'desktop_ui',
  'headless_core',
]);
export const VALID_WAIT_MODES = Object.freeze(['detached', 'blocking']);

export function normalizeWaitMode(raw, fallback = 'detached') {
  const norm = String(raw || '').trim().toLowerCase();
  if (norm === 'detached' || norm === 'blocking') return norm;
  return fallback === 'blocking' ? 'blocking' : 'detached';
}

function firstDefinedNonEmpty(...vals) {
  for (const v of vals) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    return v;
  }
  return undefined;
}
export const PROMPT_PROFILE_MODES = Object.freeze({
  HELIUM: 'strict_guided',
  HYDROGEN: 'structured_workhorse',
  NEON: 'goal_guardrailed',
  L10N: 'literary_l10n',
});

const TRANSLATION_EXCLUSIVITY_ERR =
  'Opus and Sonnet executors ("claude-opus-5-5-*", "claude-sonnet-5-5-*") are reserved exclusively for translation/localization cycles. Use auto, helium-medium, hydrogen-high, helium-xhigh, neon-high, or neon-xhigh for non-translation tasks.';

const TRANSLATION_CYCLE_RE =
  /\b(gametrans|scene_submit_step|biblia\s+de\s+localizacao|localization\s+bible|biblia_serie|glossario|glossary|traduc(?:ao|oes)|traduzir|traduza|revisar-traducao|revisao\s+de\s+traduc(?:ao|oes)|revisar\s+traduc(?:ao|oes)|translation\s+revision|legacy\s+(?:translation|localization|script)|align_legacy|triage_legacy|polish_existing|voice_blind_audit|wrap_syntactic_dp|blind\s+a\/b|(?:blind\s+)?(?:spoken\s+)?table-?read|(?:stage|etapa)\s*3[ab]|abertura\s+literaria|cross-?scene\s+(?:voice|localization|translation)|localizacao\s+literaria|literary\s+(?:translation|localization)|translate\s+(?:(?:the|all|these|those|key)\s+)?(?:scenes?|dialog(?:ue)?s?|lines?|script|strings|poems?|poetry|jokes?|puns?|wordplay|cutscenes?)|passo\s*[123]\b[\s\S]{0,80}\b(?:fidelidade|localizador|revisao|editorial|gametrans)|(?:zh|jp|ja|ko|cjk)\s*(?:->|→)\s*(?:en|pt(?:-br)?)|en\s*(?:->|→)\s*pt(?:-br)?)\b/;

export function isClaudeTranslationModel(modelId) {
  return /^claude-(?:opus|sonnet)-/i.test(String(modelId || '').trim());
}

export function isTranslationCycle({ title = '', plan = '' } = {}) {
  const normalized = `${String(title || '')}\n${String(plan || '')}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return TRANSLATION_CYCLE_RE.test(normalized);
}

export function resolvePromptProfile(modelId, { title = '', plan = '', verificationProfile = '' } = {}) {
  const norm = String(modelId || '').trim().toLowerCase();
  const normVp = String(verificationProfile || '').trim().toLowerCase();
  const translationTask = isTranslationCycle({ title, plan });
  const l10nContext = translationTask || normVp === 'game_l10n';

  if (/^claude-(?:opus|sonnet)-/i.test(norm)) {
    return { family: 'literary_l10n', mode: PROMPT_PROFILE_MODES.L10N };
  }
  if (/^gemini-(?:4-)?helium-high$/i.test(norm)) {
    return { family: 'literary_l10n', mode: PROMPT_PROFILE_MODES.L10N };
  }
  if (/^gemini-(?:4-)?hydrogen/i.test(norm)) {
    return { family: 'hydrogen_family', mode: PROMPT_PROFILE_MODES.HYDROGEN };
  }
  if (/^gemini-(?:4-|pro-orchestrator-)?neon-high$/i.test(norm)) {
    return l10nContext
      ? { family: 'literary_l10n', mode: PROMPT_PROFILE_MODES.L10N }
      : { family: 'neon_family', mode: PROMPT_PROFILE_MODES.NEON };
  }
  if (/^gemini-(?:4-|pro-orchestrator-)?neon/i.test(norm)) {
    return translationTask
      ? { family: 'literary_l10n', mode: PROMPT_PROFILE_MODES.L10N }
      : { family: 'neon_family', mode: PROMPT_PROFILE_MODES.NEON };
  }
  if (/^gemini-(?:4-)?carbon/i.test(norm)) {
    return l10nContext
      ? { family: 'literary_l10n', mode: PROMPT_PROFILE_MODES.L10N }
      : { family: 'neon_family', mode: PROMPT_PROFILE_MODES.NEON };
  }
  return { family: 'helium_family', mode: PROMPT_PROFILE_MODES.HELIUM };
}

export function detectVerificationProfile({ repo = '', repoName = '', title = '', plan = '', acceptanceCriteria = [] } = {}) {
  const rName = String(repoName || (repo ? path.basename(String(repo)) : '')).trim().toLowerCase();
  const text = [title, plan, ...(Array.isArray(acceptanceCriteria) ? acceptanceCriteria : [])]
    .join('\n')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (/^(?:agy-gemini-orchestrator|performancehelper|agy-vision)$/.test(rName)) {
    if (/(?:\.(?:html|css)\b|\b(?:monitor\.html|app\.html)\b)/.test(text)) {
      return 'desktop_ui';
    }
    return 'headless_core';
  }
  if (
    /gametranslation|gametrans|gujian-translation/.test(rName) ||
    (!/^agy-/.test(rName) &&
      /(?:\b(?:av_check_l10n|av_plan_l10n|insert_qa_vision|l10n_[a-z0-9_]+|untranslated|nao\s+traduzid\w*|sem\s+traduzir|box[_\s-]*overflow|texto\s+(?:saindo|cortado|vazando)|vwf|mojibake|biblia\s+de\s+localizacao|localization\s+bible|scene_submit_step|disc_pack|subtitle[_\s-]*undub)\b|\.(?:sf2|tsf)\b)/.test(
        text,
      ))
  ) {
    return 'game_l10n';
  }
  if (
    /psxrecomp|ps2recomp|busin|wildarms|tiandi\s*jie|recomp/.test(rName) ||
    (!/^agy-/.test(rName) &&
      /(?:--qa-dump\b|\b(?:rqabuf|game_smoke|av_check_dump|av_run_scene|av_run_batch|vis_[a-z0-9_]+|crt-lottes|walkmesh|vulkan|spu2|gs\s+render|fmv|sprite\s+clip|clones?\s+do\s+cursor|tela\s+titulo\s+preta)\b)/.test(
        text,
      ))
  ) {
    return 'recomp_gfx';
  }
  if (/^prisma(?:-player)?$/.test(rName)) {
    if (
      /(?:\b(?:hud|osd|ui|janela|window|direct2d|directwrite|gpui|miniatura|timeline|screenshot|ambilight|crop|stats\s+for\s+nerds|release|overlay|layout|agent-desktop)\b|\.(?:html|css|tsx|jsx)\b)/.test(
        text,
      )
    ) {
      return 'desktop_ui';
    }
    return 'headless_core';
  }
  if (
    /(?:\b(?:ui|hud|osd|overlay|css|html|jsx|tsx|gpui|direct2d|directwrite|layout|screenshot|monitor\.html|app\.html|agent-desktop)\b)/.test(
      text,
    )
  ) {
    return 'desktop_ui';
  }
  return 'headless_core';
}

export function resolveVerificationProfile({
  verificationProfile = 'auto',
  repo = '',
  repoName = '',
  title = '',
  plan = '',
  acceptanceCriteria = [],
} = {}) {
  const requested = String(verificationProfile || 'auto').trim().toLowerCase();
  if (!VALID_VERIFICATION_PROFILES.includes(requested)) {
    throw new Error(
      `Unsupported verification_profile "${verificationProfile}". Use one of: ${VALID_VERIFICATION_PROFILES.join(', ')}`,
    );
  }
  if (requested !== 'auto') return requested;
  return detectVerificationProfile({ repo, repoName, title, plan, acceptanceCriteria });
}

export function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function getToolkitDataDir() {
  if (process.env.AGY_TOOLKIT_DATA_DIR) return path.resolve(process.env.AGY_TOOLKIT_DATA_DIR);
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-toolkit');
}

export function getOrchestratorDataDir() {
  if (process.env.AGY_ORCHESTRATOR_DATA_DIR) return path.resolve(process.env.AGY_ORCHESTRATOR_DATA_DIR);
  return path.join(getToolkitDataDir(), 'carbon-loop');
}

export function getConfigPath() {
  if (process.env.AGY_ORCHESTRATOR_CONFIG) return path.resolve(process.env.AGY_ORCHESTRATOR_CONFIG);
  return path.join(getOrchestratorDataDir(), 'config.json');
}

export function getLsBridgePath(dataDir = getOrchestratorDataDir()) {
  return path.join(path.resolve(dataDir), 'ls-bridge.json');
}

export function readLivePrimaryDaemonHub(homeDir = os.homedir()) {
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  let entries;
  try {
    entries = fs.readdirSync(daemonDir);
  } catch {
    return null;
  }
  const candidates = [];
  for (const name of entries) {
    if (!name.startsWith('hub_') || !name.endsWith('.json')) continue;
    const fullPath = path.join(daemonDir, name);
    try {
      const stat = fs.statSync(fullPath);
      candidates.push({ fullPath, mtimeMs: stat.mtimeMs || 0 });
    } catch {
      // ignore vanished files
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const { fullPath, mtimeMs } of candidates) {
    try {
      const parsed = JSON.parse(stripBom(fs.readFileSync(fullPath, 'utf8')));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const pid = Number(parsed.pid);
      const httpPort = Number(parsed.httpPort);
      const csrfToken = typeof parsed.csrfToken === 'string' ? parsed.csrfToken.trim() : '';
      if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) continue;
      if (!Number.isInteger(httpPort) || httpPort <= 0 || httpPort > 65535) continue;
      if (!csrfToken) continue;
      return {
        lsAddress: `127.0.0.1:${httpPort}`,
        csrfToken,
        projectId: '',
        pid,
        updatedAt: new Date(mtimeMs || Date.now()).toISOString(),
      };
    } catch {
      // ignore malformed hub_*.json
    }
  }
  return null;
}

function isPortDaemonDeadInHome(lsAddress, homeDir) {
  const m = /:(\d+)$/.exec(String(lsAddress || '').trim());
  if (!m) return false;
  const port = Number(m[1]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  const hubPath = path.join(homeDir, '.gemini', 'antigravity', 'daemon', `hub_${port}.json`);
  if (!fs.existsSync(hubPath)) return false;
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(hubPath, 'utf8')));
    const hubPid = Number(parsed?.pid);
    return Number.isInteger(hubPid) && hubPid > 0 && !isPidAlive(hubPid);
  } catch {
    return false;
  }
}

export function readLsBridge(dataDir = getOrchestratorDataDir(), { homeDir = os.homedir() } = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const defaultDataDir = path.resolve(getOrchestratorDataDir());
  const isDefaultDataDir =
    process.platform === 'win32'
      ? resolvedDataDir.toLowerCase() === defaultDataDir.toLowerCase()
      : resolvedDataDir === defaultDataDir;
  const bridgePath = getLsBridgePath(resolvedDataDir);

  if (fs.existsSync(bridgePath)) {
    try {
      const parsed = JSON.parse(stripBom(fs.readFileSync(bridgePath, 'utf8')));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const lsAddress = typeof parsed.lsAddress === 'string' ? parsed.lsAddress.trim() : '';
        const csrfToken = typeof parsed.csrfToken === 'string' ? parsed.csrfToken.trim() : '';
        if (lsAddress && csrfToken) {
          const rawPid = Number(parsed.pid);
          const pid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
          const alive = pid ? isPidAlive(pid) : !isPortDaemonDeadInHome(lsAddress, homeDir);
          if (!isDefaultDataDir || alive) {
            return {
              lsAddress,
              csrfToken,
              projectId: String(parsed.projectId || ''),
              pid,
              updatedAt: String(parsed.updatedAt || ''),
            };
          }
        }
      }
    } catch {
      if (!isDefaultDataDir) return null;
    }
  } else if (!isDefaultDataDir) {
    return null;
  }

  if (isDefaultDataDir) {
    return readLivePrimaryDaemonHub(homeDir);
  }
  return null;
}

export function getActivityLogPath() {
  if (process.env.AGY_TOOLKIT_ACTIVITY_LOG) return path.resolve(process.env.AGY_TOOLKIT_ACTIVITY_LOG);
  return path.join(getToolkitDataDir(), 'activity.jsonl');
}

let externalClassifyTask = null;
for (const candidate of [
  process.env.AGY_MODEL_ROUTER_CLASSIFIER,
  path.resolve(import.meta.dirname, '..', '..', 'agy-toolkit', 'modules', 'model-router', 'lib', 'classifier.mjs'),
  path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-toolkit', 'modules', 'model-router', 'lib', 'classifier.mjs'),
].filter(Boolean)) {
  try {
    if (fs.existsSync(candidate)) {
      const mod = await import(pathToFileURL(path.resolve(candidate)).href);
      if (typeof mod?.classifyTask === 'function') {
        externalClassifyTask = mod.classifyTask;
        break;
      }
    }
  } catch {
    // try next candidate or fall back to built-in Pareto classifier
  }
}

export function fallbackClassifyCycle(promptText) {
  const norm = String(promptText || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const codeSignal =
    /\b(?:[\w-]+\.(?:cpp|cc|c|h|hpp|rs|py|mjs|js|ts|ps1|glsl|hlsl|wgsl)|cargo|rustc|cmake|ninja|pytest|node\s+--test|npm\s+test|unit\s+tests?)\b/.test(
      norm,
    );
  const visualQa =
    /\b(?:av_check_dump|av_check_l10n|av_plan_l10n|av_ocr_status|av_run_scene|av_run_batch|av_suite_status|av_diff_golden|av_promote_golden|av_build_gallery|insert_qa_vision|fotografar|take\s+screenshots?|qa\s+visual)\b/.test(
      norm,
    );
  if (!codeSignal && visualQa) {
    return { modelId: 'gemini-helium-medium', isTranslation: false, reasons: ['agy-vision / visual QA (Helium Medium)'] };
  }

  const criticalSurgical =
    /\b(?:psxrecomp|ps2recomp|recomp|spu2|vulkan|spir-?v|glsl|hlsl|wgsl|shader|deadlocks?|race\s+conditions?|data\s+races?|lock-?free|memory\s+corruption|use-?after-?free|undefined\s+behavior|segfaults?|oauth|jwt\b|crypto|criptografia|auditoria|ponytail-audit)\b/.test(
      norm,
    ) ||
    /\b(?:(?:helium[\s_-]*x[\s_-]*high|neon[\s_-]*high)[\s\S]{0,40}(?:falh\w*|fail(?:ed|ure|ing|s)?)|(?:falh\w*|fail(?:ed|ure|ing|s)?)[\s\S]{0,40}\b(?:helium[\s_-]*x[\s_-]*high|neon[\s_-]*high))\b/.test(
      norm,
    );
  const perfOrStoragePrecision =
    /\b(?:desempenho|performance\s+(?:optimization|study|profiling)|hot-?path|frametime|frame\s+pacing|profiling|bottleneck|branch-and-bound|mvcc|wal\b|write-?ahead|snapshot\s+isolation|crash\s+recovery)\b/.test(
      norm,
    );
  const debugRootCause = /\b(?:root\s+cause|causa\s+raiz|subtle\s+bugs?|heisenbugs?)\b/.test(norm);
  const rootCauseOrRetry = debugRootCause || /\b(?:retry|segunda\s+tentativa)\b/.test(norm);
  const archIsoWatcher =
    /\b(?:arquitetura|architecture|redesign|inserir-iso|pointer\s+table|watcher)\b/.test(norm);

  const translationExcluded = criticalSurgical || perfOrStoragePrecision || debugRootCause || archIsoWatcher;
  const hasLiteraryDomainContext =
    TRANSLATION_CYCLE_RE.test(norm) ||
    /\b(?:traduz\w*|traduc\w*|tradui\w*|translat\w*|localiz\w*|literari[ao]s?|literary|editorial|prosa|prose|versoes\s+literarias|scene_submit_step|scene_next|vwf_shorten_overflows|biblia\.md)\b/.test(
      norm,
    );
  const isStep1Only = /\b(?:passo|step)\s*1\b/.test(norm) && !/\b(?:passo|step)\s*[234]\b/.test(norm);
  const hasPoetryJokeOrPun =
    !isStep1Only &&
    hasLiteraryDomainContext &&
    /\b(?:poemas?|poesia|poetry|piadas?|jokes?|trocadilhos?|puns?|word-?\s?play|kakekotoba|shuangguan|dajare|duilian|comedia|comedy|gags?)\b/.test(
      norm,
    );
  const isKeySceneOrStep4 =
    /\b(?:abertura\s+literaria|(?:stage|etapa)\s*3[ab]|(?:blind\s+)?(?:spoken\s+)?table-?read|blind\s+a\/b|voice_blind_audit|desempate\s+cego)\b/.test(
      norm,
    ) ||
    (hasLiteraryDomainContext &&
      /\b(?:cenas?-chave|key\s+scenes?|climax|opening\s+cutscene|cross-?scene|passo\s*4|step\s*4)\b/.test(norm));

  if (
    !codeSignal &&
    !translationExcluded &&
    (TRANSLATION_CYCLE_RE.test(norm) ||
      hasPoetryJokeOrPun ||
      isKeySceneOrStep4 ||
      /\b(?:vwf_shorten_overflows|biblia\.md|kakekotoba|shuangguan|dajare|duilian)\b/.test(norm))
  ) {
    const hasExplicitGlossaryAuthoring =
      /\b(?:biblia\s+de\s+localizacao|localization\s+bible|biblia_serie|biblia\.md|biblia\s+da\s+serie|series\s+bible|bible_sync|glossary_upsert|glossary_promote_to_series|glossario_serie)\b/.test(
        norm,
      );
    const hasGlossaryTerm = /\b(?:glossario|glossary)\b/.test(norm);
    const isGlossaryReferenceOnly =
      !hasExplicitGlossaryAuthoring &&
      hasGlossaryTerm &&
      /\b(?:(?:following|using|per|with|respecting|against|according\s+to|check(?:ing)?|consult(?:ing)?|match(?:ing)?|adher(?:e|ing)\s+to)\s+(?:the\s+|our\s+|this\s+|existing\s+|locked\s+|series\s+|project\s+){0,3}glossary|(?:seguindo|usando|utilizando|conforme|respeitando|consultando|mantendo|com\s+base\s+no|de\s+acordo\s+com)\s+(?:o\s+|a\s+|nosso\s+|este\s+|existente\s+|atual\s+|travado\s+){0,3}glossario)\b/.test(
        norm,
      ) &&
      !/\b(?:create|build|author|write|draft|update|edit|expand|add|sync|promote|establish|lock|bootstrap|gerar|gere|criar|crie|construir|construa|montar|monte|atualizar|atualize|editar|edite|expandir|expanda|adicionar|adicione|sincronizar|sincronize|promover|promova|travar|trave|definir|defina)\s+(?:the\s+|a\s+|o\s+|an\s+|new\s+|living\s+|localization\s+|series\s+|novo\s+|vivo\s+){0,3}(?:glossary|glossario|bible|biblia)\b/.test(
        norm,
      );
    const isStep123 = /\b(?:(?:passo|step)\s*[123]|(?:stage|etapa)\s*3[ab]?)\b/.test(norm);

    if (
      /\b(?:glossary_upsert|glossary_promote_to_series|bible_sync)\b/.test(norm) ||
      (!isStep123 &&
        !isKeySceneOrStep4 &&
        (hasExplicitGlossaryAuthoring || (!hasPoetryJokeOrPun && hasGlossaryTerm && !isGlossaryReferenceOnly)))
    ) {
      return { modelId: 'gemini-4-carbon-high', isTranslation: true, reasons: ['Localization Bible / Glossary (Carbon High)'] };
    }
    if (hasPoetryJokeOrPun) {
      return { modelId: 'gemini-4-carbon-high', isTranslation: true, reasons: ['Poetry / jokes / puns / wordplay (Carbon High)'] };
    }
    if (isKeySceneOrStep4) {
      return {
        modelId: 'gemini-4-neon-high',
        isTranslation: true,
        reasons: ['Key scenes / cross-scene review / Stage 3A-3B / Step 4 (Neon High)'],
      };
    }
    return { modelId: 'gemini-helium-high', isTranslation: true, reasons: ['General literary translation (Helium High)'] };
  }
  if (criticalSurgical) {
    return {
      modelId: 'gemini-4-neon-xhigh',
      isTranslation: false,
      reasons: ['Critical systems / security / audit / 2nd retry (Neon XHigh)'],
    };
  }
  if (perfOrStoragePrecision || rootCauseOrRetry) {
    return {
      modelId: 'gemini-4-neon-high',
      isTranslation: false,
      reasons: ['Performance / MVCC-WAL / root-cause / 1st retry (Neon High)'],
    };
  }
  if (archIsoWatcher) {
    return {
      modelId: 'gemini-helium-xhigh',
      isTranslation: false,
      reasons: ['Architecture / inserir-iso / watcher (Helium XHigh)'],
    };
  }
  if (
    !codeSignal &&
    /\b(?:listar|list\s+files|resumir|summarize|typo|erro\s+de\s+digitacao|rename\s+variable)\b/.test(norm)
  ) {
    return { modelId: 'gemini-helium-medium', isTranslation: false, reasons: ['Read-only lookup / trivial edit (Helium Medium)'] };
  }
  return { modelId: 'gemini-4-hydrogen-high', isTranslation: false, reasons: ['Engineering workhorse (Hydrogen High)'] };
}

export function classifyCycleWithModelRouter({ title = '', plan = '', config = null } = {}) {
  const prompt = `${String(title || '').trim()}\n${String(plan || '').trim()}`.trim();
  if (externalClassifyTask) {
    const res = externalClassifyTask({
      prompt,
      kind: 'session',
      ...(config ? { config } : {}),
    });
    if (res?.skipped) {
      return {
        modelId: res.modelId || 'gemini-4-hydrogen-high',
        isTranslation: false,
        reasons: Array.isArray(res.reasons) ? res.reasons : ['skipped'],
        skipped: true,
        source: 'agy-toolkit/model-router',
      };
    }
    if (res && res.modelId) {
      return {
        modelId: res.modelId,
        isTranslation: Boolean(res.isTranslation),
        reasons: Array.isArray(res.reasons) ? res.reasons : [],
        skipped: false,
        source: 'agy-toolkit/model-router',
      };
    }
  }
  return { ...fallbackClassifyCycle(prompt), skipped: false, source: 'fallback' };
}

export function resolveExecutorModel(input, effort = '', { allowTranslationModels = false } = {}) {
  const raw = String(input || 'auto').trim().toLowerCase();
  const eff = String(effort || '').trim().toLowerCase();
  if (eff && !VALID_EFFORTS.has(eff)) {
    throw new Error(`Unsupported effort "${effort}". Use one of: ${[...VALID_EFFORTS].join(', ')}`);
  }
  const ownAlias = (map, key) => (Object.hasOwn(map, key) ? map[key] : null);

  if (raw === 'auto' || raw === 'model-router' || raw === 'router') {
    return 'auto';
  }

  const claudeFamilyMatch = raw.match(/^(?:claude-)?(opus|sonnet)(?:-(?:5-5-)?(?:low|med|mid|medium|high|xhigh))?$/);
  const directTranslationModel =
    ownAlias(TRANSLATION_EXECUTOR_ALIASES, raw) || (ALLOWED_TRANSLATION_MODELS.has(raw) ? raw : null);
  const isClaudeRequest =
    Boolean(claudeFamilyMatch) || isClaudeTranslationModel(raw) || isClaudeTranslationModel(directTranslationModel);
  if (isClaudeRequest) {
    if (!allowTranslationModels) {
      throw new Error(TRANSLATION_EXCLUSIVITY_ERR);
    }
    if (eff && claudeFamilyMatch) {
      const combined = `${claudeFamilyMatch[1]}-${eff}`;
      const resolved = ownAlias(TRANSLATION_EXECUTOR_ALIASES, combined);
      if (resolved) return resolved;
      throw new Error(`Model family "${claudeFamilyMatch[1]}" does not support effort "${eff}".`);
    }
    if (directTranslationModel) return directTranslationModel;
  }

  if (eff) {
    // Combine base family (neon/helium/hydrogen/carbon or full model ID) with explicit effort onto Pareto tiers
    const familyMatch = raw.match(/^(?:gemini-(?:4-)?)?(neon|helium|hydrogen|carbon)(?:-(?:low|med|mid|medium|high|xhigh|x-high))?$/);
    if (familyMatch) {
      const combined = `${familyMatch[1]}-${eff}`;
      const resolved = ownAlias(MODEL_ALIASES, combined);
      if (resolved) return resolved;
      throw new Error(`Model family "${familyMatch[1]}" does not support effort "${eff}".`);
    }
  }
  const directAlias = ownAlias(MODEL_ALIASES, raw);
  if (directAlias) return directAlias;
  if (raw.startsWith('gemini-4-')) {
    const prefixedAlias = ownAlias(MODEL_ALIASES, raw.slice('gemini-4-'.length));
    if (prefixedAlias) return prefixedAlias;
  } else if (raw.startsWith('gemini-')) {
    const prefixedAlias = ownAlias(MODEL_ALIASES, raw.slice('gemini-'.length));
    if (prefixedAlias) return prefixedAlias;
  }
  if (ALLOWED_EXECUTOR_MODELS.has(raw)) return raw;
  throw new Error(
    `Unsupported executor model "${input}". Use one of: ${Object.keys(PARETO_EXECUTOR_ALIASES).join(', ')}`,
  );
}

export function resolveCycleExecutorModel({ executor, effort = '', defaultExecutor, title = '', plan = '' } = {}) {
  const translationCycle = isTranslationCycle({ title, plan });
  const resolved = resolveExecutorModel(executor || defaultExecutor || 'auto', effort, {
    allowTranslationModels: translationCycle,
  });
  if (resolved === 'auto') {
    return classifyCycleWithModelRouter({ title, plan }).modelId;
  }
  return resolved;
}

export const resolveExecutorModelForCycle = resolveCycleExecutorModel;

export function discoverAntigravityProjectMap(homeDir = os.homedir()) {
  const dir = path.join(homeDir, '.gemini', 'config', 'projects');
  const map = new Map();
  if (!fs.existsSync(dir)) return map;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(stripBom(fs.readFileSync(path.join(dir, name), 'utf8')));
      const id = String(data?.id || '').trim();
      const projName = String(data?.name || '').trim();
      const resources = data?.projectResources?.resources;
      if (!id || !Array.isArray(resources)) continue;
      for (const res of resources) {
        const uri = res?.folderUri || res?.gitFolder?.folderUri;
        if (!uri || typeof uri !== 'string') continue;
        const p = folderUriToPath(uri);
        if (!p || !fs.existsSync(p)) continue;
        const entry = { id, name: projName || path.basename(p), folderPath: p };
        const key = process.platform === 'win32' ? p.toLowerCase() : p;
        if (!map.has(key)) map.set(key, entry);
        try {
          const real = fs.realpathSync(p);
          const realKey = process.platform === 'win32' ? real.toLowerCase() : real;
          if (!map.has(realKey)) map.set(realKey, { ...entry, folderPath: real });
        } catch {
          // keep resolved path entry
        }
      }
    } catch {
      // ignore malformed project files
    }
  }
  return map;
}

function normComparePath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function tryRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isPathInsideDir(targetKey, baseKey) {
  if (!targetKey || !baseKey) return false;
  if (targetKey === baseKey) return true;
  const prefix = baseKey.endsWith(path.sep) ? baseKey : baseKey + path.sep;
  return targetKey.startsWith(prefix);
}

function createTmpPathChecker(homeDir = os.homedir(), tmpDir = os.tmpdir()) {
  const rawTmp = String(tmpDir ?? '').trim();
  if (!rawTmp) {
    return { homeInsideTmp: true, isInTmp: () => false, tmpKey: '', tmpRealKey: '' };
  }
  const tmpKey = normComparePath(rawTmp);
  const tmpRealKey = normComparePath(tryRealpath(rawTmp));
  const isInTmp = (p, knownRealKey = null) => {
    const raw = String(p ?? '').trim();
    if (!raw) return false;
    const k = normComparePath(raw);
    const rk = knownRealKey ?? normComparePath(tryRealpath(raw));
    return (
      isPathInsideDir(k, tmpKey) ||
      isPathInsideDir(k, tmpRealKey) ||
      isPathInsideDir(rk, tmpKey) ||
      isPathInsideDir(rk, tmpRealKey)
    );
  };
  const homeInsideTmp = isInTmp(homeDir);
  return { homeInsideTmp, isInTmp, tmpKey, tmpRealKey };
}

function filterNonHomeTmpPaths(paths, homeDir = os.homedir(), tmpDir = os.tmpdir()) {
  const list = Array.isArray(paths) ? paths : [];
  if (list.length === 0) return [];
  const { homeInsideTmp, isInTmp } = createTmpPathChecker(homeDir, tmpDir);
  if (homeInsideTmp) return list;
  return list.filter((p) => {
    const raw = String(p ?? '').trim();
    return Boolean(raw) && !isInTmp(raw);
  });
}

export function discoverAntigravityProjects(homeDir = os.homedir(), tmpDir = os.tmpdir()) {
  const map = discoverAntigravityProjectMap(homeDir);
  const seen = new Set();
  const entries = [];
  for (const x of map.values()) {
    const resolved = path.resolve(x.folderPath);
    const realKey = normComparePath(tryRealpath(resolved));
    if (seen.has(realKey)) continue;
    seen.add(realKey);
    entries.push({
      dir: x.folderPath,
      resolved,
      key: normComparePath(resolved),
      realKey,
    });
  }
  const homeKey = normComparePath(homeDir);
  const { homeInsideTmp, isInTmp } = createTmpPathChecker(homeDir, tmpDir);
  return entries
    .filter(({ resolved, key, realKey }) => {
      if (normComparePath(path.parse(resolved).root) === key || key === homeKey) return false;
      if (!homeInsideTmp && isInTmp(resolved, realKey)) return false;
      if (!fs.existsSync(path.join(resolved, '.git'))) {
        const prefix = key.endsWith(path.sep) ? key : key + path.sep;
        const isStrictAncestor = entries.some((other) => other.key !== key && other.key.startsWith(prefix));
        if (isStrictAncestor) return false;
      }
      return true;
    })
    .map((x) => x.dir)
    .sort();
}

export function resolveProjectIdForRepo(repoPath, projectMap = null, homeDir = os.homedir()) {
  const map = projectMap || discoverAntigravityProjectMap(homeDir);
  if (!repoPath || map.size === 0) return null;
  let resolved;
  try {
    resolved = fs.realpathSync(repoPath);
  } catch {
    resolved = path.resolve(repoPath);
  }
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  if (map.has(key)) return map.get(key).id;
  // Also try path.resolve without realpath in case of junction/case difference
  const rawKey = process.platform === 'win32' ? path.resolve(repoPath).toLowerCase() : path.resolve(repoPath);
  if (map.has(rawKey)) return map.get(rawKey).id;
  return null;
}

export function folderUriToPath(rawUri) {
  try {
    const u = new URL(rawUri);
    if (u.protocol !== 'file:') return null;
    let p = decodeURIComponent(u.pathname);
    if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(p)) {
      p = p.slice(1);
    }
    return path.resolve(p);
  } catch {
    return null;
  }
}

function dedupeExistingPaths(paths) {
  const out = [];
  const seen = new Set();
  for (const raw of paths) {
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved)) continue;
    const key = normComparePath(tryRealpath(resolved));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

const WORKSPACE_ROOT_BASENAMES = new Set(['src', 'repos', 'projects', 'workspaces']);

export function parsePathList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s ?? '').trim()).filter(Boolean);
  }
  return String(raw)
    .split(path.delimiter)
    .flatMap((part) => part.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function discoverSiblingGitRepos(seedRepos = [], extraRoots = [], { homeDir = os.homedir() } = {}) {
  const candidateRoots = new Map();
  for (const raw of parsePathList(extraRoots)) {
    const resolved = path.resolve(raw);
    candidateRoots.set(normComparePath(resolved), resolved);
  }

  const homeKey = normComparePath(homeDir);
  const { homeInsideTmp, isInTmp, tmpKey, tmpRealKey } = createTmpPathChecker(homeDir);
  const seenSeeds = new Set();
  const parentCounts = new Map();

  for (const rawSeed of Array.isArray(seedRepos) ? seedRepos : []) {
    const s = String(rawSeed ?? '').trim();
    if (!s) continue;
    const resolvedSeed = path.resolve(s);
    const seedKey = normComparePath(tryRealpath(resolvedSeed));
    if (seenSeeds.has(seedKey)) continue;
    seenSeeds.add(seedKey);

    const parent = path.dirname(resolvedSeed);
    const parentKey = normComparePath(parent);
    const fsRootKey = normComparePath(path.parse(parent).root);
    if (
      parentKey === fsRootKey ||
      parentKey === homeKey ||
      parentKey === tmpKey ||
      parentKey === tmpRealKey ||
      (!homeInsideTmp && isInTmp(parent))
    ) {
      continue;
    }

    const existing = parentCounts.get(parentKey);
    parentCounts.set(parentKey, { dir: parent, count: (existing?.count || 0) + 1 });
  }

  for (const [parentKey, { dir: parent, count }] of parentCounts.entries()) {
    if (fs.existsSync(path.join(parent, '.git'))) continue;
    if (count >= 2 || WORKSPACE_ROOT_BASENAMES.has(path.basename(parent).toLowerCase())) {
      candidateRoots.set(parentKey, parent);
    }
  }

  const found = [];
  for (const rootDir of candidateRoots.values()) {
    let entries;
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name.toLowerCase() === 'node_modules') continue;
      const childPath = path.join(rootDir, ent.name);
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) {
        try {
          isDir = fs.statSync(childPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      try {
        if (fs.existsSync(path.join(childPath, '.git'))) {
          found.push(childPath);
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }

  return dedupeExistingPaths(found).sort((a, b) => a.localeCompare(b));
}

function filterExcludedRepos(repos, excludedRepos) {
  if (!excludedRepos.length) return repos;
  const exPathKeys = new Set();
  const exBaseNames = new Set();
  for (const item of excludedRepos) {
    exPathKeys.add(normComparePath(item));
    if (fs.existsSync(item)) exPathKeys.add(normComparePath(tryRealpath(item)));
    if (!item.includes('/') && !item.includes('\\')) {
      exBaseNames.add(process.platform === 'win32' ? item.toLowerCase() : item);
    }
  }
  return repos.filter((repoPath) => {
    const key = normComparePath(repoPath);
    if (exPathKeys.has(key)) return false;
    const realPath = tryRealpath(repoPath);
    if (exPathKeys.has(normComparePath(realPath))) return false;
    for (const candidate of [repoPath, realPath]) {
      const base = path.basename(candidate);
      const baseKey = process.platform === 'win32' ? base.toLowerCase() : base;
      if (exBaseNames.has(baseKey)) return false;
    }
    return true;
  });
}

function parseBoolOption(val) {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  const s = String(val).trim().toLowerCase();
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  return undefined;
}

function readConfigFile(ignoreConfigFile = false) {
  if (ignoreConfigFile === true) return {};
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) return {};
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(cfgPath, 'utf8')));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // keep defaults if unreadable
  }
  return {};
}

function resolveDynamicRepos({ fileCfg, homeDir, configRepoRoots, excludedRepos }) {
  const configured = filterNonHomeTmpPaths(
    Array.isArray(fileCfg.allowedRepos) ? fileCfg.allowedRepos : [],
    homeDir,
  );
  const agyProjects = discoverAntigravityProjects(homeDir);
  const extraRoots = [
    ...parsePathList(fileCfg.repoRoots),
    ...parsePathList(process.env.AGY_ORCHESTRATOR_REPO_ROOTS),
    ...parsePathList(configRepoRoots),
  ];
  const seeds = dedupeExistingPaths([...configured, ...agyProjects]);
  const siblings = discoverSiblingGitRepos(seeds, extraRoots, { homeDir });
  return filterExcludedRepos(dedupeExistingPaths([...seeds, ...siblings]), excludedRepos).sort((a, b) =>
    a.localeCompare(b),
  );
}

export function normalizeGoldQualityMode(raw, { goldQuality = true } = {}) {
  if (goldQuality === false) return 'prototype';
  const s = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  if (s === 'gold' || s === 'ouro' || s === 'sota' || s === 'max') return 'gold';
  if (s === 'balanced' || s === 'equilibrado' || s === 'standard') return 'balanced';
  if (s === 'prototype' || s === 'prototipo' || s === 'fast' || s === 'off') return 'prototype';
  return 'gold';
}

export function normalizeAutoCleanPolicy(raw, { autoCleanCompleted = true } = {}) {
  if (autoCleanCompleted === false) return 'manual';
  const s = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  if (s === 'immediate' || s === 'imediato' || s === 'on_approve') return 'immediate';
  if (s === '15m' || s === '15min' || s === 'delayed') return '15m';
  if (s === 'keep3' || s === 'last3') return 'keep3';
  if (s === 'manual' || s === 'off') return 'manual';
  return 'immediate';
}

export function getToolkitConfigPath(homeDir = os.homedir()) {
  if (process.env.AGY_TOOLKIT_CONFIG_DIR) {
    return path.join(path.resolve(process.env.AGY_TOOLKIT_CONFIG_DIR), 'agy-toolkit.json');
  }
  return path.join(path.resolve(homeDir || os.homedir()), '.gemini', 'config', 'agy-toolkit.json');
}

function readToolkitConfigFile(ignoreConfigFile = false, homeDir = os.homedir()) {
  if (ignoreConfigFile === true) return {};
  const cfgPath = getToolkitConfigPath(homeDir);
  if (!fs.existsSync(cfgPath)) return {};
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(cfgPath, 'utf8')));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // keep defaults if unreadable
  }
  return {};
}

function hasNonEmptyString(val) {
  return val !== undefined && val !== null && String(val).trim() !== '';
}

function resolveGoldQualitySettings({ overrides = {}, fileCfg = {}, toolkitCfg = {}, ignoreConfigFile = false } = {}) {
  const envBool = parseBoolOption(process.env.AGY_ORCHESTRATOR_GOLD_QUALITY);
  const envMode = process.env.AGY_ORCHESTRATOR_GOLD_QUALITY_MODE;
  const ovrBool = parseBoolOption(overrides.goldQuality);
  const ovrMode = hasNonEmptyString(overrides.goldQualityMode) ? overrides.goldQualityMode : undefined;
  const fileBool = parseBoolOption(fileCfg.goldQuality);
  const fileMode = hasNonEmptyString(fileCfg.goldQualityMode) ? fileCfg.goldQualityMode : undefined;
  const tkBool = ignoreConfigFile === true ? undefined : parseBoolOption(toolkitCfg.goldQuality);
  const tkMode = ignoreConfigFile === true || !hasNonEmptyString(toolkitCfg.goldQualityMode) ? undefined : toolkitCfg.goldQualityMode;

  const explicitGoldQuality = ovrBool !== undefined || envBool !== undefined;
  const explicitGoldQualityMode = ovrMode !== undefined || hasNonEmptyString(envMode);

  let goldQuality;
  if (ovrBool !== undefined) goldQuality = ovrBool;
  else if (envBool !== undefined) goldQuality = envBool;
  else if (ovrMode !== undefined || hasNonEmptyString(envMode)) goldQuality = true;
  else if (fileBool !== undefined) goldQuality = fileBool;
  else if (fileMode !== undefined) goldQuality = true;
  else if (tkBool !== undefined) goldQuality = tkBool;
  else goldQuality = true;

  let rawMode;
  if (ovrMode !== undefined) rawMode = ovrMode;
  else if (hasNonEmptyString(envMode)) rawMode = envMode;
  else if (explicitGoldQuality) rawMode = undefined;
  else if (fileMode !== undefined) rawMode = fileMode;
  else if (fileBool === undefined && tkMode !== undefined) rawMode = tkMode;
  else rawMode = undefined;

  const goldQualityMode = normalizeGoldQualityMode(rawMode, { goldQuality });
  return { goldQuality, goldQualityMode, explicitGoldQuality, explicitGoldQualityMode };
}

export function loadConfig(overrides = {}) {
  const homeDir = overrides.homeDir ? path.resolve(overrides.homeDir) : os.homedir();
  const repoRoots = parsePathList(overrides.repoRoots);
  const ignoreConfigFile = overrides.ignoreConfigFile === true;
  const fileCfg = readConfigFile(ignoreConfigFile);
  const toolkitCfg = readToolkitConfigFile(ignoreConfigFile, homeDir);

  const envRepos = parsePathList(process.env.AGY_ORCHESTRATOR_REPOS);

  const explicitRepos = Array.isArray(overrides.allowedRepos) && overrides.allowedRepos.length > 0;
  const explicitAllowedRepos = Boolean(explicitRepos || envRepos.length > 0);
  const excludedOverrides = parsePathList(overrides.excludedRepos);
  const excludedRepos = [
    ...parsePathList(fileCfg.excludedRepos),
    ...parsePathList(process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS),
    ...excludedOverrides,
  ];

  let allowedRepos;
  if (explicitAllowedRepos) {
    const rawRepos = explicitRepos ? overrides.allowedRepos : envRepos;
    const deduped = dedupeExistingPaths(rawRepos);
    if (explicitRepos && deduped.length === 0) {
      throw new Error(`None of the specified --repos paths exist: ${overrides.allowedRepos.join(', ')}`);
    }
    allowedRepos = filterExcludedRepos(deduped, excludedRepos);
  } else if (
    Array.isArray(fileCfg.allowedRepos) &&
    fileCfg.allowedRepos.length > 0 &&
    parseBoolOption(fileCfg.dynamicDiscovery) === false
  ) {
    allowedRepos = filterExcludedRepos(
      dedupeExistingPaths(filterNonHomeTmpPaths(fileCfg.allowedRepos, homeDir)),
      excludedRepos,
    );
  } else {
    allowedRepos = resolveDynamicRepos({ fileCfg, homeDir, configRepoRoots: repoRoots, excludedRepos });
  }

  const host = String(overrides.host || process.env.AGY_ORCHESTRATOR_HOST || fileCfg.host || '127.0.0.1');
  const rawPort = overrides.port ?? process.env.AGY_ORCHESTRATOR_PORT ?? fileCfg.port ?? 4877;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${rawPort}". Expected integer 0-65535.`);
  }

  const publicUrl = String(overrides.publicUrl || process.env.AGY_ORCHESTRATOR_PUBLIC_URL || fileCfg.publicUrl || '').replace(/\/+$/, '');
  const explicitDefaultExecutor = overrides.defaultExecutor !== undefined;
  const defaultExecutor = resolveExecutorModel(overrides.defaultExecutor || fileCfg.defaultExecutor || 'auto');
  const explicitMaxIterations = overrides.maxIterations !== undefined;
  const rawMaxIter = overrides.maxIterations ?? fileCfg.maxIterations ?? 3;
  const maxIterNum = Number(rawMaxIter);
  if (!Number.isInteger(maxIterNum) || maxIterNum < 1 || maxIterNum > 5) {
    throw new Error(`Invalid maxIterations "${rawMaxIter}". Expected integer 1-5.`);
  }
  const maxIterations = maxIterNum;
  const rawAgyBin = overrides.agyBin ?? process.env.AGY_BIN ?? fileCfg.agyBin ?? 'agy';
  const agyBin = Array.isArray(rawAgyBin) ? rawAgyBin.map(String) : String(rawAgyBin);
  const agyMode = String(overrides.agyMode || fileCfg.agyMode || 'accept-edits');
  const hasOverrideTimeout = firstDefinedNonEmpty(overrides.idleTimeoutSec, overrides.printTimeoutSec) !== undefined;
  const rawIdleTimeout = firstDefinedNonEmpty(
    overrides.idleTimeoutSec,
    overrides.printTimeoutSec,
    process.env.AGY_ORCHESTRATOR_IDLE_TIMEOUT_SEC,
    process.env.AGY_ORCHESTRATOR_PRINT_TIMEOUT_SEC,
    fileCfg.idleTimeoutSec,
    fileCfg.printTimeoutSec,
  );
  let idleTimeoutSec = 0;
  let printTimeoutSec = 86_400;
  if (rawIdleTimeout !== undefined) {
    const parsedIdleTimeout = Number(rawIdleTimeout);
    if (Number.isFinite(parsedIdleTimeout) && parsedIdleTimeout > 0) {
      printTimeoutSec = hasOverrideTimeout
        ? Math.max(0.05, Math.min(86_400, parsedIdleTimeout))
        : Math.max(30, Math.min(86_400, parsedIdleTimeout));
      idleTimeoutSec = printTimeoutSec;
    }
  }

  const hasOverrideWall = firstDefinedNonEmpty(overrides.maxWallTimeoutSec) !== undefined;
  const rawMaxWall = firstDefinedNonEmpty(
    overrides.maxWallTimeoutSec,
    process.env.AGY_ORCHESTRATOR_MAX_WALL_TIMEOUT_SEC,
    fileCfg.maxWallTimeoutSec,
  );
  let maxWallTimeoutSec = 0;
  if (rawMaxWall !== undefined) {
    const parsedMaxWall = Number(rawMaxWall);
    if (Number.isFinite(parsedMaxWall) && parsedMaxWall > 0) {
      const minWall = hasOverrideTimeout || hasOverrideWall ? 0.05 : Math.max(30, idleTimeoutSec);
      maxWallTimeoutSec = Math.max(minWall, Math.min(86_400, parsedMaxWall));
    }
  }

  const rawStallWarn = firstDefinedNonEmpty(
    overrides.stallWarnSec,
    process.env.AGY_ORCHESTRATOR_STALL_WARN_SEC,
    fileCfg.stallWarnSec,
  );
  let stallWarnSec = 900;
  if (rawStallWarn !== undefined) {
    const parsedStallWarn = Number(rawStallWarn);
    if (Number.isFinite(parsedStallWarn)) {
      if (parsedStallWarn <= 0) {
        stallWarnSec = 0;
      } else {
        const minStallWarn = firstDefinedNonEmpty(overrides.stallWarnSec) !== undefined ? 0.05 : 30;
        stallWarnSec = Math.max(minStallWarn, Math.min(86_400, parsedStallWarn));
      }
    }
  }

  const explicitDefaultWaitMode =
    hasNonEmptyString(overrides.defaultWaitMode) ||
    hasNonEmptyString(process.env.AGY_ORCHESTRATOR_WAIT_MODE);
  const defaultWaitMode = normalizeWaitMode(
    overrides.defaultWaitMode ?? process.env.AGY_ORCHESTRATOR_WAIT_MODE ?? fileCfg.defaultWaitMode,
    'detached',
  );

  const rawCancelDrain =
    overrides.cancelDrainMs ??
    process.env.AGY_ORCHESTRATOR_CANCEL_DRAIN_MS ??
    fileCfg.cancelDrainMs ??
    8000;
  const parsedCancelDrain = Number(rawCancelDrain);
  const cancelDrainMs = Math.max(
    50,
    Math.min(60_000, Number.isFinite(parsedCancelDrain) && parsedCancelDrain > 0 ? parsedCancelDrain : 8000),
  );
  const noAuth = Boolean(overrides.noAuth ?? false);

  const rawBackend = String(
    overrides.executionBackend ?? process.env.AGY_ORCHESTRATOR_BACKEND ?? fileCfg.executionBackend ?? 'auto',
  )
    .trim()
    .toLowerCase();
  if (!['auto', 'conversation', 'cli'].includes(rawBackend)) {
    throw new Error(`Invalid executionBackend "${rawBackend}". Use auto, conversation, or cli.`);
  }
  const explicitLsAddress = overrides.lsAddress !== undefined;
  let lsAddress = String(overrides.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? fileCfg.lsAddress ?? '').trim();
  let csrfToken = String(overrides.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? fileCfg.csrfToken ?? '').trim();
  if ((!lsAddress || !csrfToken) && !explicitLsAddress && !overrides.ignoreLsBridge) {
    const bridge = readLsBridge(overrides.dataDir);
    if (bridge) {
      if (!lsAddress) lsAddress = bridge.lsAddress;
      if (!csrfToken) csrfToken = bridge.csrfToken;
    }
  }
  const trustProxy = Boolean(overrides.trustProxy ?? fileCfg.trustProxy ?? false);
  const explicitAutoAnalise =
    parseBoolOption(overrides.autoAnalise) !== undefined ||
    parseBoolOption(process.env.AGY_ORCHESTRATOR_AUTO_ANALISE) !== undefined;
  const autoAnalise =
    parseBoolOption(overrides.autoAnalise) ??
    parseBoolOption(process.env.AGY_ORCHESTRATOR_AUTO_ANALISE) ??
    parseBoolOption(fileCfg.autoAnalise) ??
    true;
  const explicitAutoEvidenceGate =
    parseBoolOption(overrides.autoEvidenceGate) !== undefined ||
    parseBoolOption(process.env.AGY_ORCHESTRATOR_AUTO_EVIDENCE_GATE) !== undefined;
  const autoEvidenceGate =
    parseBoolOption(overrides.autoEvidenceGate) ??
    parseBoolOption(process.env.AGY_ORCHESTRATOR_AUTO_EVIDENCE_GATE) ??
    parseBoolOption(fileCfg.autoEvidenceGate) ??
    (ignoreConfigFile ? false : true);
  const {
    goldQuality,
    goldQualityMode,
    explicitGoldQuality,
    explicitGoldQualityMode,
  } = resolveGoldQualitySettings({ overrides, fileCfg, toolkitCfg, ignoreConfigFile });
  const explicitEnableRepoBrain =
    parseBoolOption(overrides.enableRepoBrain) !== undefined ||
    parseBoolOption(process.env.AGY_ORCHESTRATOR_ENABLE_REPO_BRAIN) !== undefined;
  const enableRepoBrain =
    parseBoolOption(overrides.enableRepoBrain) ??
    parseBoolOption(process.env.AGY_ORCHESTRATOR_ENABLE_REPO_BRAIN) ??
    parseBoolOption(fileCfg.enableRepoBrain) ??
    true;
  const explicitEnablePreFlightPack =
    parseBoolOption(overrides.enablePreFlightPack) !== undefined ||
    parseBoolOption(process.env.AGY_ORCHESTRATOR_ENABLE_PREFLIGHT_PACK) !== undefined;
  const enablePreFlightPack =
    parseBoolOption(overrides.enablePreFlightPack) ??
    parseBoolOption(process.env.AGY_ORCHESTRATOR_ENABLE_PREFLIGHT_PACK) ??
    parseBoolOption(fileCfg.enablePreFlightPack) ??
    true;
  const explicitEnableVisualQaLoop =
    parseBoolOption(overrides.enableVisualQaLoop) !== undefined ||
    parseBoolOption(process.env.AGY_ORCHESTRATOR_ENABLE_VISUAL_QA) !== undefined;
  const enableVisualQaLoop =
    parseBoolOption(overrides.enableVisualQaLoop) ??
    parseBoolOption(process.env.AGY_ORCHESTRATOR_ENABLE_VISUAL_QA) ??
    parseBoolOption(fileCfg.enableVisualQaLoop) ??
    true;
  const explicitAutoCleanCompleted =
    parseBoolOption(overrides.autoCleanCompleted) !== undefined ||
    parseBoolOption(process.env.AGY_ORCHESTRATOR_AUTO_CLEAN) !== undefined;
  const autoCleanCompleted =
    parseBoolOption(overrides.autoCleanCompleted) ??
    parseBoolOption(process.env.AGY_ORCHESTRATOR_AUTO_CLEAN) ??
    parseBoolOption(fileCfg.autoCleanCompleted) ??
    (ignoreConfigFile ? false : true);
  const explicitAutoCleanPolicy =
    hasNonEmptyString(overrides.autoCleanPolicy) ||
    hasNonEmptyString(process.env.AGY_ORCHESTRATOR_AUTO_CLEAN_POLICY);
  const autoCleanPolicy = normalizeAutoCleanPolicy(
    overrides.autoCleanPolicy ??
      process.env.AGY_ORCHESTRATOR_AUTO_CLEAN_POLICY ??
      fileCfg.autoCleanPolicy,
    { autoCleanCompleted },
  );
  const explicitDeleteCompletedConversations =
    parseBoolOption(overrides.deleteCompletedConversations) !== undefined ||
    parseBoolOption(process.env.AGY_ORCHESTRATOR_DELETE_CONVERSATIONS) !== undefined;
  const deleteCompletedConversations =
    parseBoolOption(overrides.deleteCompletedConversations) ??
    parseBoolOption(process.env.AGY_ORCHESTRATOR_DELETE_CONVERSATIONS) ??
    parseBoolOption(fileCfg.deleteCompletedConversations) ??
    true;
  const syncModelRouter =
    parseBoolOption(overrides.syncModelRouter) ??
    parseBoolOption(process.env.AGY_ORCHESTRATOR_SYNC_MODEL_ROUTER) ??
    parseBoolOption(fileCfg.syncModelRouter) ??
    true;
  const rawModelRouterPath =
    overrides.modelRouterConfigPath ??
    process.env.AGY_ORCHESTRATOR_MODEL_ROUTER_PATH ??
    fileCfg.modelRouterConfigPath;
  const modelRouterConfigPath =
    typeof rawModelRouterPath === 'string' && rawModelRouterPath.trim()
      ? path.resolve(rawModelRouterPath.trim())
      : null;
  const brainDir = path.resolve(
    String(overrides.brainDir ?? process.env.AGY_BRAIN_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity', 'brain')),
  );
  const pollIntervalMs = Math.max(50, Math.min(10_000, Number(overrides.pollIntervalMs ?? 2000) || 2000));
  const rawSseKeepalive =
    overrides.sseKeepaliveMs ??
    process.env.AGY_ORCHESTRATOR_SSE_KEEPALIVE_MS ??
    fileCfg.sseKeepaliveMs ??
    8_000;
  const parsedSseKeepalive = Number(rawSseKeepalive);
  const sseKeepaliveMs = Math.max(
    25,
    Number.isFinite(parsedSseKeepalive) && parsedSseKeepalive > 0 ? Math.floor(parsedSseKeepalive) : 8_000,
  );
  const rawSelfKeepalive =
    overrides.selfKeepaliveMs ??
    process.env.AGY_ORCHESTRATOR_SELF_KEEPALIVE_MS ??
    fileCfg.selfKeepaliveMs;
  const defaultSelfKeepaliveMs = publicUrl ? 25_000 : 0;
  let selfKeepaliveMs;
  if (rawSelfKeepalive === undefined || rawSelfKeepalive === null || rawSelfKeepalive === '') {
    selfKeepaliveMs = defaultSelfKeepaliveMs;
  } else {
    const parsedSelfKeepalive = Number(rawSelfKeepalive);
    selfKeepaliveMs =
      Number.isFinite(parsedSelfKeepalive) && parsedSelfKeepalive >= 0
        ? parsedSelfKeepalive === 0
          ? 0
          : Math.max(25, Math.floor(parsedSelfKeepalive))
        : defaultSelfKeepaliveMs;
  }
  const rawSlowMcp =
    overrides.slowMcpMs ??
    process.env.AGY_ORCHESTRATOR_SLOW_MCP_MS ??
    fileCfg.slowMcpMs ??
    500;
  const parsedSlowMcp = Number(rawSlowMcp);
  const slowMcpMs = Number.isFinite(parsedSlowMcp) && parsedSlowMcp > 0 ? Math.floor(parsedSlowMcp) : 500;
  const allowRemoteBridge =
    parseBoolOption(overrides.allowRemoteBridge) ??
    parseBoolOption(process.env.AGY_BRIDGE_ALLOW_REMOTE) ??
    parseBoolOption(fileCfg.allowRemoteBridge) ??
    false;
  const remoteBridgeToken = String(
    overrides.remoteBridgeToken ??
      process.env.AGY_BRIDGE_REMOTE_TOKEN ??
      fileCfg.remoteBridgeToken ??
      '',
  )
    .trim()
    .slice(0, 256);
  const rawBridgeHeartbeat =
    overrides.bridgeHeartbeatMs ??
    process.env.AGY_BRIDGE_HEARTBEAT_MS ??
    fileCfg.bridgeHeartbeatMs ??
    15_000;
  const parsedBridgeHeartbeat = Number(rawBridgeHeartbeat);
  const bridgeHeartbeatMs = Math.max(
    25,
    Number.isFinite(parsedBridgeHeartbeat) && parsedBridgeHeartbeat > 0
      ? Math.floor(parsedBridgeHeartbeat)
      : 15_000,
  );
  const rawNb3Concurrency =
    overrides.nb3Concurrency ??
    process.env.AGY_NB3_CONCURRENCY ??
    fileCfg.nb3Concurrency ??
    4;
  const parsedNb3Concurrency = Number(rawNb3Concurrency);
  const nb3Concurrency = Math.max(
    1,
    Math.min(8, Number.isFinite(parsedNb3Concurrency) ? Math.trunc(parsedNb3Concurrency) : 4),
  );
  const rawNb3Reserve =
    overrides.nb3WeeklyReservePct ??
    process.env.AGY_NB3_WEEKLY_RESERVE_PCT ??
    fileCfg.nb3WeeklyReservePct ??
    10;
  const parsedNb3Reserve = Number(rawNb3Reserve);
  const nb3WeeklyReservePct = Math.max(
    0,
    Math.min(50, Number.isFinite(parsedNb3Reserve) ? Math.trunc(parsedNb3Reserve) : 10),
  );
  const nb3LegacyDir = String(
    overrides.nb3LegacyDir ??
      process.env.AGY_NB3_LEGACY_DIR ??
      fileCfg.nb3LegacyDir ??
      'C:\\src\\Arte 2D para upscale\\_gemini',
  ).trim();
  const nb3AutoWake =
    parseBoolOption(overrides.nb3AutoWake) ??
    parseBoolOption(process.env.AGY_NB3_AUTO_WAKE) ??
    parseBoolOption(fileCfg.nb3AutoWake) ??
    true;
  const projectMap = overrides.projectMap || null;
  const agyEngineBin =
    overrides.agyEngineBin !== undefined
      ? overrides.agyEngineBin
      : process.env.AGY_ENGINE_BIN ?? fileCfg.agyEngineBin ?? '';
  const parsedContextPackTimeout = Number(overrides.contextPackTimeoutMs ?? fileCfg.contextPackTimeoutMs);
  const contextPackTimeoutMs =
    Number.isFinite(parsedContextPackTimeout) && parsedContextPackTimeout > 0
      ? Math.trunc(parsedContextPackTimeout)
      : 2000;
  const parsedChildWakeGraceFast = Number(overrides.childWakeGraceFastMs ?? fileCfg.childWakeGraceFastMs);
  const childWakeGraceFastMs =
    Number.isFinite(parsedChildWakeGraceFast) && parsedChildWakeGraceFast > 0
      ? Math.trunc(parsedChildWakeGraceFast)
      : 200;
  const evidenceChecks = Array.isArray(overrides.evidenceChecks) ? overrides.evidenceChecks : [];

  if (noAuth && (publicUrl || (host !== '127.0.0.1' && host !== 'localhost'))) {
    throw new Error('Refusing --no-auth when publicUrl is set or host is non-loopback.');
  }

  return {
    host,
    port,
    publicUrl,
    homeDir,
    explicitAllowedRepos,
    repoRoots,
    allowedRepos,
    excludedRepos,
    explicitExcludedRepos: excludedOverrides,
    defaultExecutor,
    maxIterations,
    agyBin,
    agyMode,
    printTimeoutSec,
    idleTimeoutSec,
    maxWallTimeoutSec,
    stallWarnSec,
    defaultWaitMode,
    explicitDefaultWaitMode,
    cancelDrainMs,
    noAuth,
    trustProxy,
    autoAnalise,
    autoEvidenceGate,
    explicitAutoEvidenceGate,
    goldQuality,
    goldQualityMode,
    explicitGoldQuality,
    explicitGoldQualityMode,
    enableRepoBrain,
    explicitEnableRepoBrain,
    enablePreFlightPack,
    explicitEnablePreFlightPack,
    enableVisualQaLoop,
    explicitEnableVisualQaLoop,
    autoCleanCompleted,
    explicitAutoCleanCompleted,
    autoCleanPolicy,
    explicitAutoCleanPolicy,
    deleteCompletedConversations,
    explicitDeleteCompletedConversations,
    syncModelRouter,
    modelRouterConfigPath,
    ignoreConfigFile: overrides.ignoreConfigFile === true,
    explicitDefaultExecutor,
    explicitAutoAnalise,
    explicitMaxIterations,
    executionBackend: rawBackend,
    lsAddress,
    csrfToken,
    explicitLsAddress,
    brainDir,
    pollIntervalMs,
    sseKeepaliveMs,
    selfKeepaliveMs,
    slowMcpMs,
    allowRemoteBridge,
    remoteBridgeToken,
    bridgeHeartbeatMs,
    nb3Concurrency,
    nb3WeeklyReservePct,
    nb3LegacyDir,
    nb3AutoWake,
    projectMap,
    agyEngineBin,
    contextPackTimeoutMs,
    childWakeGraceFastMs,
    evidenceChecks,
  };
}

export function resolveLiveAllowedRepos(config = {}) {
  const fileCfg = readConfigFile(config.ignoreConfigFile === true);
  const cfgExcluded = Array.isArray(config.explicitExcludedRepos) ? config.explicitExcludedRepos : config.excludedRepos;
  const excludedRepos = [
    ...parsePathList(fileCfg.excludedRepos),
    ...parsePathList(process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS),
    ...parsePathList(cfgExcluded),
  ];

  // Treat explicit configs and plain mock objects ({ allowedRepos: [...] }) as hermetic
  if (config.explicitAllowedRepos !== false) {
    return filterExcludedRepos(dedupeExistingPaths(config.allowedRepos || []), excludedRepos);
  }

  const homeDir = config.homeDir || os.homedir();
  if (
    Array.isArray(fileCfg.allowedRepos) &&
    fileCfg.allowedRepos.length > 0 &&
    parseBoolOption(fileCfg.dynamicDiscovery) === false
  ) {
    const staticList = filterExcludedRepos(
      dedupeExistingPaths(filterNonHomeTmpPaths(fileCfg.allowedRepos, homeDir)),
      excludedRepos,
    );
    config.allowedRepos = staticList;
    return staticList;
  }

  const live = resolveDynamicRepos({
    fileCfg,
    homeDir,
    configRepoRoots: config.repoRoots,
    excludedRepos,
  });
  config.allowedRepos = live;
  return live;
}

export function resolveLiveCycleDefaults(config = {}) {
  const ignoreConfigFile = config.ignoreConfigFile === true;
  const fromLoadConfig = Object.prototype.hasOwnProperty.call(config, 'explicitGoldQuality');
  let defaultExecutor = config.defaultExecutor || 'auto';
  let autoAnalise = config.autoAnalise !== undefined ? Boolean(config.autoAnalise) : true;
  let maxIterations = Number.isInteger(config.maxIterations) ? config.maxIterations : 3;
  let autoEvidenceGate =
    config.autoEvidenceGate !== undefined
      ? Boolean(config.autoEvidenceGate)
      : ignoreConfigFile
        ? false
        : true;
  let goldQuality =
    !ignoreConfigFile && fromLoadConfig && !config.explicitGoldQuality
      ? true
      : config.goldQuality !== undefined
        ? Boolean(config.goldQuality)
        : true;
  let rawGoldMode =
    !ignoreConfigFile && fromLoadConfig && !config.explicitGoldQualityMode
      ? undefined
      : hasNonEmptyString(config.goldQualityMode)
        ? config.goldQualityMode
        : undefined;
  let enableRepoBrain =
    !ignoreConfigFile && fromLoadConfig && !config.explicitEnableRepoBrain
      ? true
      : config.enableRepoBrain !== undefined
        ? Boolean(config.enableRepoBrain)
        : true;
  let enablePreFlightPack =
    !ignoreConfigFile && fromLoadConfig && !config.explicitEnablePreFlightPack
      ? true
      : config.enablePreFlightPack !== undefined
        ? Boolean(config.enablePreFlightPack)
        : true;
  let enableVisualQaLoop =
    !ignoreConfigFile && fromLoadConfig && !config.explicitEnableVisualQaLoop
      ? true
      : config.enableVisualQaLoop !== undefined
        ? Boolean(config.enableVisualQaLoop)
        : true;
  let autoCleanCompleted =
    !ignoreConfigFile && fromLoadConfig && !config.explicitAutoCleanCompleted
      ? true
      : config.autoCleanCompleted !== undefined
        ? Boolean(config.autoCleanCompleted)
        : ignoreConfigFile
          ? false
          : true;
  let rawAutoCleanPolicy =
    !ignoreConfigFile && fromLoadConfig && !config.explicitAutoCleanPolicy
      ? undefined
      : hasNonEmptyString(config.autoCleanPolicy)
        ? config.autoCleanPolicy
        : undefined;
  let deleteCompletedConversations =
    !ignoreConfigFile && fromLoadConfig && !config.explicitDeleteCompletedConversations
      ? true
      : config.deleteCompletedConversations !== undefined
        ? Boolean(config.deleteCompletedConversations)
        : true;
  let defaultWaitMode =
    !ignoreConfigFile && fromLoadConfig && !config.explicitDefaultWaitMode
      ? 'detached'
      : normalizeWaitMode(config.defaultWaitMode, 'detached');

  const fileCfg = readConfigFile(ignoreConfigFile);
  const toolkitCfg = readToolkitConfigFile(ignoreConfigFile, config.homeDir || os.homedir());

  if (!config.explicitDefaultExecutor && fileCfg.defaultExecutor) {
    try {
      defaultExecutor = resolveExecutorModel(fileCfg.defaultExecutor);
    } catch {
      // ignore invalid defaultExecutor in config.json
    }
  }

  if (!config.explicitAutoAnalise) {
    const parsedAuto = parseBoolOption(fileCfg.autoAnalise);
    if (parsedAuto !== undefined) {
      autoAnalise = parsedAuto;
    }
  }

  if (!config.explicitAutoEvidenceGate) {
    const parsedGate = parseBoolOption(fileCfg.autoEvidenceGate);
    if (parsedGate !== undefined) {
      autoEvidenceGate = parsedGate;
    }
  }

  if (!config.explicitMaxIterations && fileCfg.maxIterations !== undefined) {
    const n = Number(fileCfg.maxIterations);
    if (Number.isInteger(n) && n >= 1 && n <= 5) {
      maxIterations = n;
    }
  }

  const fileGoldBool = parseBoolOption(fileCfg.goldQuality);
  const fileGoldMode = hasNonEmptyString(fileCfg.goldQualityMode) ? fileCfg.goldQualityMode : undefined;
  const tkGoldBool = parseBoolOption(toolkitCfg.goldQuality);
  const tkGoldMode = hasNonEmptyString(toolkitCfg.goldQualityMode) ? toolkitCfg.goldQualityMode : undefined;

  if (!config.explicitGoldQuality) {
    if (fileGoldBool !== undefined) goldQuality = fileGoldBool;
    else if (fileGoldMode !== undefined) goldQuality = true;
    else if (tkGoldBool !== undefined) goldQuality = tkGoldBool;
    else if (tkGoldMode !== undefined) goldQuality = true;
  }

  if (!config.explicitGoldQualityMode && !config.explicitGoldQuality) {
    if (fileGoldMode !== undefined) rawGoldMode = fileGoldMode;
    else if (fileGoldBool === undefined && tkGoldMode !== undefined) rawGoldMode = tkGoldMode;
  }

  const goldQualityMode = normalizeGoldQualityMode(rawGoldMode, { goldQuality });

  if (!config.explicitEnableRepoBrain) {
    const parsed = parseBoolOption(fileCfg.enableRepoBrain);
    if (parsed !== undefined) enableRepoBrain = parsed;
  }

  if (!config.explicitEnablePreFlightPack) {
    const parsed = parseBoolOption(fileCfg.enablePreFlightPack);
    if (parsed !== undefined) enablePreFlightPack = parsed;
  }

  if (!config.explicitEnableVisualQaLoop) {
    const parsed = parseBoolOption(fileCfg.enableVisualQaLoop);
    if (parsed !== undefined) enableVisualQaLoop = parsed;
  }

  if (!config.explicitAutoCleanCompleted) {
    const parsed = parseBoolOption(fileCfg.autoCleanCompleted);
    if (parsed !== undefined) autoCleanCompleted = parsed;
  }

  if (!config.explicitAutoCleanPolicy && hasNonEmptyString(fileCfg.autoCleanPolicy)) {
    rawAutoCleanPolicy = fileCfg.autoCleanPolicy;
  }

  const autoCleanPolicy = normalizeAutoCleanPolicy(rawAutoCleanPolicy, { autoCleanCompleted });

  if (!config.explicitDeleteCompletedConversations) {
    const parsed = parseBoolOption(fileCfg.deleteCompletedConversations);
    if (parsed !== undefined) deleteCompletedConversations = parsed;
  }

  if (!config.explicitDefaultWaitMode && hasNonEmptyString(fileCfg.defaultWaitMode)) {
    defaultWaitMode = normalizeWaitMode(fileCfg.defaultWaitMode, defaultWaitMode);
  }

  return {
    defaultExecutor,
    autoAnalise,
    maxIterations,
    autoEvidenceGate,
    goldQuality,
    goldQualityMode,
    enableRepoBrain,
    enablePreFlightPack,
    enableVisualQaLoop,
    autoCleanCompleted,
    autoCleanPolicy,
    deleteCompletedConversations,
    defaultWaitMode,
  };
}
