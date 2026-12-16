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
});

export const ALLOWED_EXECUTOR_MODELS = new Set(Object.values(MODEL_ALIASES));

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

export function resolveExecutorModel(input) {
  const raw = String(input || 'neon').trim().toLowerCase();
  if (MODEL_ALIASES[raw]) return MODEL_ALIASES[raw];
  if (ALLOWED_EXECUTOR_MODELS.has(raw)) return raw;
  throw new Error(
    `Unsupported executor model "${input}". Use one of: ${Object.keys(MODEL_ALIASES).join(', ')}`,
  );
}

export function discoverAntigravityProjects(homeDir = os.homedir()) {
  const dir = path.join(homeDir, '.gemini', 'config', 'projects');
  if (!fs.existsSync(dir)) return [];
  const repos = [];
  const seen = new Set();
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const resources = data?.projectResources?.resources;
      if (!Array.isArray(resources)) continue;
      for (const res of resources) {
        const uri = res?.folderUri || res?.gitFolder?.folderUri;
        if (!uri || typeof uri !== 'string') continue;
        const p = folderUriToPath(uri);
        if (!p || !fs.existsSync(p)) continue;
        const key = process.platform === 'win32' ? p.toLowerCase() : p;
        if (seen.has(key)) continue;
        seen.add(key);
        repos.push(p);
      }
    } catch {
      // ignore malformed project files
    }
  }
  return repos.sort();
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

export function loadConfig(overrides = {}) {
  const cfgPath = getConfigPath();
  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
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

  let allowedRepos = overrides.allowedRepos || (envRepos.length ? envRepos : fileCfg.allowedRepos);
  if (!Array.isArray(allowedRepos) || allowedRepos.length === 0) {
    allowedRepos = discoverAntigravityProjects();
  }
  allowedRepos = [...new Set(allowedRepos.map((r) => path.resolve(r)).filter((r) => fs.existsSync(r)))];

  const host = String(overrides.host || process.env.AGY_ORCHESTRATOR_HOST || fileCfg.host || '127.0.0.1');
  const port = Number(overrides.port ?? process.env.AGY_ORCHESTRATOR_PORT ?? fileCfg.port ?? 4877);
  const publicUrl = String(overrides.publicUrl || process.env.AGY_ORCHESTRATOR_PUBLIC_URL || fileCfg.publicUrl || '').replace(/\/+$/, '');
  const defaultExecutor = resolveExecutorModel(overrides.defaultExecutor || fileCfg.defaultExecutor || 'neon');
  const maxIterations = Math.max(1, Math.min(5, Number(overrides.maxIterations ?? fileCfg.maxIterations ?? 3) || 3));
  const rawAgyBin = overrides.agyBin ?? process.env.AGY_BIN ?? fileCfg.agyBin ?? 'agy';
  const agyBin = Array.isArray(rawAgyBin) ? rawAgyBin.map(String) : String(rawAgyBin);
  const agyMode = String(overrides.agyMode || fileCfg.agyMode || 'accept-edits');
  const printTimeoutSec = Math.max(30, Math.min(1800, Number(overrides.printTimeoutSec ?? fileCfg.printTimeoutSec ?? 600) || 600));
  const noAuth = Boolean(overrides.noAuth ?? false);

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
    noAuth,
  };
}
