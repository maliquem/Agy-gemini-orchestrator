import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PARETO_EXECUTOR_ALIASES = Object.freeze({
  'helium-mid': 'gemini-helium-medium',
  'helium-medium': 'gemini-helium-medium',
  'helium-high': 'gemini-helium-high',
  'neon-high': 'gemini-4-neon-high',
});

export const TRANSLATION_EXECUTOR_ALIASES = Object.freeze({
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
  // 3 Pareto-optimal combinations (Helium Mid, Helium High, Neon High)
  'helium-mid': 'gemini-helium-medium',
  'helium-med': 'gemini-helium-medium',
  'helium-medium': 'gemini-helium-medium',
  'helium-low': 'gemini-helium-medium',
  'neon-low': 'gemini-helium-medium',
  helium: 'gemini-helium-high',
  'helium-high': 'gemini-helium-high',
  'helium-xhigh': 'gemini-helium-high',
  'neon-mid': 'gemini-helium-high',
  'neon-medium': 'gemini-helium-high',
  neon: 'gemini-4-neon-high',
  'neon-high': 'gemini-4-neon-high',
  'neon-xhigh': 'gemini-4-neon-high',
  // Legacy Hydrogen aliases normalized transparently onto Helium Mid/High
  'hydrogen-mid': 'gemini-helium-medium',
  'hydrogen-med': 'gemini-helium-medium',
  'hydrogen-medium': 'gemini-helium-medium',
  'hydrogen-low': 'gemini-helium-medium',
  hydrogen: 'gemini-helium-high',
  'hydrogen-high': 'gemini-helium-high',
  'hydrogen-xhigh': 'gemini-helium-high',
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
export const ALLOWED_EXECUTOR_MODELS = new Set(Object.values(MODEL_ALIASES));
export const ALLOWED_TRANSLATION_MODELS = new Set(Object.values(TRANSLATION_EXECUTOR_ALIASES));

const TRANSLATION_EXCLUSIVITY_ERR =
  'Opus and Sonnet executors ("claude-opus-5-5-*", "claude-sonnet-5-5-*") are reserved exclusively for translation/localization cycles. Use helium-medium, helium-high, or neon-high for non-translation tasks.';

const TRANSLATION_CYCLE_RE =
  /\b(gametrans|scene_submit_step|biblia\s+de\s+localizacao|localization\s+bible|biblia_serie|glossario|glossary|traduc(?:ao|oes)|traduzir|traduza|localizacao\s+literaria|literary\s+(?:translation|localization)|translate\s+(?:scenes?|dialog(?:ue)?s?|lines?|script|strings)|passo\s*[123]\b[\s\S]{0,80}\b(?:fidelidade|localizador|revisao|editorial|gametrans)|(?:zh|jp|ja|ko|cjk)\s*(?:->|→)\s*(?:en|pt(?:-br)?)|en\s*(?:->|→)\s*pt(?:-br)?)\b/;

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

export function readLsBridge(dataDir = getOrchestratorDataDir()) {
  const bridgePath = getLsBridgePath(dataDir);
  if (!fs.existsSync(bridgePath)) return null;
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(bridgePath, 'utf8')));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const lsAddress = typeof parsed.lsAddress === 'string' ? parsed.lsAddress.trim() : '';
    const csrfToken = typeof parsed.csrfToken === 'string' ? parsed.csrfToken.trim() : '';
    if (!lsAddress || !csrfToken) return null;
    return {
      lsAddress,
      csrfToken,
      projectId: String(parsed.projectId || ''),
      pid: Number(parsed.pid) || null,
      updatedAt: String(parsed.updatedAt || ''),
    };
  } catch {
    return null;
  }
}

export function getActivityLogPath() {
  if (process.env.AGY_TOOLKIT_ACTIVITY_LOG) return path.resolve(process.env.AGY_TOOLKIT_ACTIVITY_LOG);
  return path.join(getToolkitDataDir(), 'activity.jsonl');
}

export function resolveExecutorModel(input, effort = '', { allowTranslationModels = false } = {}) {
  const raw = String(input || 'neon').trim().toLowerCase();
  const eff = String(effort || '').trim().toLowerCase();
  if (eff && !VALID_EFFORTS.has(eff)) {
    throw new Error(`Unsupported effort "${effort}". Use one of: ${[...VALID_EFFORTS].join(', ')}`);
  }
  const ownAlias = (map, key) => (Object.hasOwn(map, key) ? map[key] : null);

  const claudeFamilyMatch = raw.match(/^(?:claude-)?(opus|sonnet)(?:-(?:5-5-)?(?:low|med|mid|medium|high|xhigh))?$/);
  const directTranslationModel =
    ownAlias(TRANSLATION_EXECUTOR_ALIASES, raw) || (ALLOWED_TRANSLATION_MODELS.has(raw) ? raw : null);
  if (claudeFamilyMatch || directTranslationModel || isClaudeTranslationModel(raw)) {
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
    const familyMatch = raw.match(/^(?:gemini-(?:4-)?)?(neon|helium|hydrogen|carbon)(?:-(?:low|med|mid|medium|high|xhigh))?$/);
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
  return resolveExecutorModel(executor || defaultExecutor, effort, { allowTranslationModels: translationCycle });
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

export function discoverAntigravityProjects(homeDir = os.homedir()) {
  const map = discoverAntigravityProjectMap(homeDir);
  const seen = new Set();
  const out = [];
  for (const x of map.values()) {
    const k = normComparePath(tryRealpath(x.folderPath));
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x.folderPath);
  }
  const homeKey = normComparePath(homeDir);
  const entries = out.map((dir) => ({ dir, resolved: path.resolve(dir), key: normComparePath(dir) }));
  return entries
    .filter(({ resolved, key }) => {
      if (normComparePath(path.parse(resolved).root) === key || key === homeKey) return false;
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
  const tmpKey = normComparePath(os.tmpdir());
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
    if (parentKey === fsRootKey || parentKey === homeKey || parentKey === tmpKey) continue;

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
  const configured = Array.isArray(fileCfg.allowedRepos) ? fileCfg.allowedRepos : [];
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

export function loadConfig(overrides = {}) {
  const homeDir = overrides.homeDir ? path.resolve(overrides.homeDir) : os.homedir();
  const repoRoots = parsePathList(overrides.repoRoots);
  const fileCfg = readConfigFile(overrides.ignoreConfigFile === true);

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
    allowedRepos = filterExcludedRepos(dedupeExistingPaths(fileCfg.allowedRepos), excludedRepos);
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
  const defaultExecutor = resolveExecutorModel(overrides.defaultExecutor || fileCfg.defaultExecutor || 'neon');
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
  const hasOverrideTimeout = overrides.idleTimeoutSec !== undefined || overrides.printTimeoutSec !== undefined;
  const rawIdleTimeout =
    overrides.idleTimeoutSec ??
    overrides.printTimeoutSec ??
    process.env.AGY_ORCHESTRATOR_IDLE_TIMEOUT_SEC ??
    process.env.AGY_ORCHESTRATOR_PRINT_TIMEOUT_SEC ??
    fileCfg.idleTimeoutSec ??
    fileCfg.printTimeoutSec ??
    600;
  const parsedIdleTimeout = Number(rawIdleTimeout);
  const validIdleTimeout = Number.isFinite(parsedIdleTimeout) && parsedIdleTimeout > 0 ? parsedIdleTimeout : 600;
  const printTimeoutSec = hasOverrideTimeout
    ? Math.max(0.05, Math.min(3600, validIdleTimeout))
    : Math.max(30, Math.min(3600, validIdleTimeout));
  const idleTimeoutSec = printTimeoutSec;

  const rawMaxWall =
    overrides.maxWallTimeoutSec ??
    process.env.AGY_ORCHESTRATOR_MAX_WALL_TIMEOUT_SEC ??
    fileCfg.maxWallTimeoutSec;
  const defaultMaxWall = Math.max(printTimeoutSec, 2400);
  const parsedMaxWall = rawMaxWall !== undefined ? Number(rawMaxWall) : defaultMaxWall;
  const maxWallTimeoutSec = Math.max(
    printTimeoutSec,
    Math.min(14_400, Number.isFinite(parsedMaxWall) && parsedMaxWall > 0 ? parsedMaxWall : defaultMaxWall),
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
  const projectMap = overrides.projectMap || null;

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
    cancelDrainMs,
    noAuth,
    trustProxy,
    autoAnalise,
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
    projectMap,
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

  if (
    Array.isArray(fileCfg.allowedRepos) &&
    fileCfg.allowedRepos.length > 0 &&
    parseBoolOption(fileCfg.dynamicDiscovery) === false
  ) {
    const staticList = filterExcludedRepos(dedupeExistingPaths(fileCfg.allowedRepos), excludedRepos);
    config.allowedRepos = staticList;
    return staticList;
  }

  const homeDir = config.homeDir || os.homedir();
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
  let defaultExecutor = config.defaultExecutor || resolveExecutorModel('neon');
  let autoAnalise = config.autoAnalise !== undefined ? Boolean(config.autoAnalise) : true;
  let maxIterations = Number.isInteger(config.maxIterations) ? config.maxIterations : 3;

  const fileCfg = readConfigFile(config.ignoreConfigFile === true);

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

  if (!config.explicitMaxIterations && fileCfg.maxIterations !== undefined) {
    const n = Number(fileCfg.maxIterations);
    if (Number.isInteger(n) && n >= 1 && n <= 5) {
      maxIterations = n;
    }
  }

  return { defaultExecutor, autoAnalise, maxIterations };
}
