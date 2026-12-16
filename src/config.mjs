import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODEL_ALIASES = Object.freeze({
  neon: 'gemini-4-neon-high',
  'neon-low': 'gemini-4-neon-low',
  'neon-medium': 'gemini-4-neon-medium',
  'neon-high': 'gemini-4-neon-high',
  'neon-xhigh': 'gemini-4-neon-xhigh',
  hydrogen: 'gemini-4-hydrogen-high',
  'hydrogen-low': 'gemini-4-hydrogen-low',
  'hydrogen-medium': 'gemini-4-hydrogen-medium',
  'hydrogen-high': 'gemini-4-hydrogen-high',
  'hydrogen-xhigh': 'gemini-4-hydrogen-xhigh',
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

export function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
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

export function getActivityLogPath() {
  if (process.env.AGY_TOOLKIT_ACTIVITY_LOG) return path.resolve(process.env.AGY_TOOLKIT_ACTIVITY_LOG);
  return path.join(getToolkitDataDir(), 'activity.jsonl');
}

export function resolveExecutorModel(input, effort = '') {
  const raw = String(input || 'neon').trim().toLowerCase();
  const eff = String(effort || '').trim().toLowerCase();
  if (eff && !VALID_EFFORTS.has(eff)) {
    throw new Error(`Unsupported effort "${effort}". Use one of: ${[...VALID_EFFORTS].join(', ')}`);
  }
  if (eff) {
    // Allow combining base family (neon/hydrogen/carbon or full model ID) with explicit effort
    const familyMatch = raw.match(/^(?:gemini-4-)?(neon|hydrogen|carbon)(?:-(?:low|medium|high|xhigh))?$/);
    if (familyMatch) {
      const combined = `${familyMatch[1]}-${eff}`;
      if (MODEL_ALIASES[combined]) return MODEL_ALIASES[combined];
      throw new Error(`Model family "${familyMatch[1]}" does not support effort "${eff}".`);
    }
  }
  if (MODEL_ALIASES[raw]) return MODEL_ALIASES[raw];
  if (ALLOWED_EXECUTOR_MODELS.has(raw)) return raw;
  throw new Error(
    `Unsupported executor model "${input}". Use one of: ${Object.keys(MODEL_ALIASES).join(', ')}`,
  );
}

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

export function discoverAntigravityProjects(homeDir = os.homedir()) {
  const map = discoverAntigravityProjectMap(homeDir);
  const seen = new Set();
  const out = [];
  for (const x of map.values()) {
    const k = process.platform === 'win32' ? x.folderPath.toLowerCase() : x.folderPath;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x.folderPath);
  }
  return out.sort();
}

export function resolveProjectIdForRepo(repoPath, projectMap = null) {
  const map = projectMap || discoverAntigravityProjectMap();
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
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

export function loadConfig(overrides = {}) {
  const cfgPath = getConfigPath();
  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(stripBom(fs.readFileSync(cfgPath, 'utf8')));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        fileCfg = parsed;
      }
    } catch {
      // keep defaults if unreadable
    }
  }

  const envRepos = (process.env.AGY_ORCHESTRATOR_REPOS || '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);

  const explicitRepos = Array.isArray(overrides.allowedRepos) && overrides.allowedRepos.length > 0;
  let allowedRepos = explicitRepos ? overrides.allowedRepos : (envRepos.length ? envRepos : fileCfg.allowedRepos);
  if (!Array.isArray(allowedRepos) || allowedRepos.length === 0) {
    allowedRepos = discoverAntigravityProjects();
  }
  const deduped = dedupeExistingPaths(allowedRepos);
  if (explicitRepos && deduped.length === 0) {
    throw new Error(`None of the specified --repos paths exist: ${overrides.allowedRepos.join(', ')}`);
  }
  allowedRepos = deduped;

  const host = String(overrides.host || process.env.AGY_ORCHESTRATOR_HOST || fileCfg.host || '127.0.0.1');
  const rawPort = overrides.port ?? process.env.AGY_ORCHESTRATOR_PORT ?? fileCfg.port ?? 4877;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${rawPort}". Expected integer 0-65535.`);
  }

  const publicUrl = String(overrides.publicUrl || process.env.AGY_ORCHESTRATOR_PUBLIC_URL || fileCfg.publicUrl || '').replace(/\/+$/, '');
  const defaultExecutor = resolveExecutorModel(overrides.defaultExecutor || fileCfg.defaultExecutor || 'neon');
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
  const lsAddress = String(overrides.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const csrfToken = String(overrides.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  const brainDir = path.resolve(
    String(overrides.brainDir ?? process.env.AGY_BRAIN_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity', 'brain')),
  );
  const pollIntervalMs = Math.max(50, Math.min(10_000, Number(overrides.pollIntervalMs ?? 2000) || 2000));
  const projectMap = overrides.projectMap || null;

  if (noAuth && (publicUrl || (host !== '127.0.0.1' && host !== 'localhost'))) {
    throw new Error('Refusing --no-auth when publicUrl is set or host is non-loopback.');
  }

  return {
    host,
    port,
    publicUrl,
    allowedRepos,
    defaultExecutor,
    maxIterations,
    agyBin,
    agyMode,
    printTimeoutSec,
    idleTimeoutSec,
    maxWallTimeoutSec,
    cancelDrainMs,
    noAuth,
    executionBackend: rawBackend,
    lsAddress,
    csrfToken,
    brainDir,
    pollIntervalMs,
    projectMap,
  };
}
