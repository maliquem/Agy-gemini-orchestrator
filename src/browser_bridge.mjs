import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveLiveAllowedRepos } from './config.mjs';
import { TERMINAL_STATUSES, appendToolkitActivity, readJsonSafe, writeJsonAtomic } from './store.mjs';
import { SECRET_FILE_RE, SKIP_DIRS, listAllowedReposInfo, redactSecrets, resolveAllowedRepo } from './workspace.mjs';

const execFileAsync = promisify(execFile);

export const BRIDGE_VERSION = '1.0.0';

const PROXY_FORBIDDEN_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'cf-connecting-ip',
  'true-client-ip',
  'x-real-ip',
];

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const CHROME_EXT_ORIGIN_RE = /^(?:chrome-extension|edge-extension):\/\/[a-p0-9-]{16,64}$/i;
const SAFE_GIT_REF_RE = /^(?!-)(?!.*\.\.)(?!.*[\x00-\x1f\x7f ~^:?*\[\\])[^\s]+$/;
const SMALL_HASH_THRESHOLD_BYTES = 64 * 1024 * 1024;
const PARTIAL_HASH_CHUNK_BYTES = 64 * 1024;
const activeGitPipelines = new Set();
const activeDriveBackups = new Set();
const DRIVE_CANDIDATES_TTL_MS = 300_000;
const REPOS_INFO_TTL_MS = 30_000;
const driveCandidatesCache = { key: 'drive', ts: 0, value: [], inFlight: null, epoch: 0 };
const reposInfoCache = { key: '', ts: 0, value: [], inFlight: null, epoch: 0 };

export function invalidateReposInfoCache() {
  reposInfoCache.ts = 0;
  reposInfoCache.inFlight = null;
  reposInfoCache.epoch += 1;
}

export function resetBridgeStatusCaches() {
  driveCandidatesCache.ts = 0;
  driveCandidatesCache.value = [];
  driveCandidatesCache.inFlight = null;
  driveCandidatesCache.epoch += 1;
  reposInfoCache.key = '';
  reposInfoCache.ts = 0;
  reposInfoCache.value = [];
  reposInfoCache.inFlight = null;
  reposInfoCache.epoch += 1;
}

function buildFallbackReposInfo(allowedRepos) {
  const out = [];
  for (const raw of Array.isArray(allowedRepos) ? allowedRepos : []) {
    const resolved = path.resolve(raw);
    let isGit = false;
    try {
      isGit = fs.existsSync(path.join(resolved, '.git'));
    } catch {
      isGit = false;
    }
    out.push({
      name: path.basename(resolved),
      path: resolved,
      isGit,
      branch: null,
      dirtyCount: 0,
      warming: true,
    });
  }
  return out;
}

function raceWithBudget(promise, budgetMs, fallbackValue) {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    return Promise.resolve(fallbackValue);
  }
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), budgetMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function startCacheRefresh(cache, key, fn) {
  if (cache.inFlight && cache.inFlight.key === key) {
    return cache.inFlight.promise;
  }
  cache.epoch = (cache.epoch || 0) + 1;
  const startEpoch = cache.epoch;
  const promise = Promise.resolve()
    .then(fn)
    .then((value) => {
      const normalized = Array.isArray(value) ? value : [];
      if ((cache.epoch || 0) === startEpoch) {
        cache.key = key;
        cache.ts = Date.now();
        cache.value = normalized;
      }
      return normalized;
    })
    .finally(() => {
      if (cache.inFlight?.promise === promise) {
        cache.inFlight = null;
      }
    });
  cache.inFlight = { key, promise };
  return promise;
}

export async function getCachedDriveCandidatesAsync({ budgetMs = 150, detectDriveFn = detectDriveCandidatesAsync } = {}) {
  if (driveCandidatesCache.ts > 0) {
    if (Date.now() - driveCandidatesCache.ts >= DRIVE_CANDIDATES_TTL_MS) {
      void startCacheRefresh(driveCandidatesCache, 'drive', () => detectDriveFn()).catch(() => {});
    }
    return driveCandidatesCache.value;
  }
  const inflight = startCacheRefresh(driveCandidatesCache, 'drive', () => detectDriveFn()).catch(() => []);
  return raceWithBudget(inflight, budgetMs, []);
}

export async function getCachedReposInfo(allowedRepos, { budgetMs = 250, listReposFn = listAllowedReposInfo } = {}) {
  const list = Array.isArray(allowedRepos) ? allowedRepos : [];
  if (list.length === 0) return [];
  const key = list.join('\0');
  if (reposInfoCache.key === key && reposInfoCache.ts > 0) {
    if (Date.now() - reposInfoCache.ts >= REPOS_INFO_TTL_MS) {
      void startCacheRefresh(reposInfoCache, key, () => listReposFn(list)).catch(() => {});
    }
    return reposInfoCache.value;
  }
  const fallback = buildFallbackReposInfo(list);
  const inflight = startCacheRefresh(reposInfoCache, key, () => listReposFn(list)).catch(() => fallback);
  return raceWithBudget(inflight, budgetMs, fallback);
}

export const DEFAULT_BRIDGE_CONFIG = Object.freeze({
  driveBackupRoot: '',
  artifactExtensions: [
    '.dds',
    '.ktx2',
    '.png',
    '.tga',
    '.webp',
    '.bmp',
    '.psd',
    '.xdelta',
    '.bps',
    '.ips',
    '.patch',
    '.pak',
    '.sf2',
    '.tsf',
    '.iso',
    '.bin',
    '.7z',
    '.zip',
    '.wav',
    '.flac',
    '.mp4',
  ],
  artifactFolders: ['textures', 'hd_textures', 'patches', 'assets', 'dumps'],
  defaultMergeBranch: 'auto',
  defaultPushRemote: 'origin',
  stallTimeoutSec: 35,
  backupScheduleMinutes: 0,
});

export function isLoopbackRemote(addr) {
  const a = String(addr || '').trim();
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function normCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(targetPath, rootPath) {
  const t = normCompare(targetPath);
  const r = normCompare(rootPath);
  if (t === r) return true;
  return t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

export function verifyBridgeAccess(req) {
  if (!isLoopbackRemote(req.socket?.remoteAddress)) {
    return {
      ok: false,
      status: 403,
      code: 'NON_LOOPBACK_REMOTE',
      message: 'Bridge API accepts loopback connections only.',
    };
  }

  for (const h of PROXY_FORBIDDEN_HEADERS) {
    if (Object.prototype.hasOwnProperty.call(req.headers || {}, h)) {
      return {
        ok: false,
        status: 403,
        code: 'PROXY_HEADER_FORBIDDEN',
        message: `Proxy/forwarding header "${h}" is forbidden on Bridge API.`,
      };
    }
  }

  const host = String(req.headers?.host || '').trim();
  if (!LOOPBACK_HOST_RE.test(host)) {
    return {
      ok: false,
      status: 403,
      code: 'INVALID_HOST',
      message: 'Host header must be a loopback address (127.0.0.1, localhost, or [::1]).',
    };
  }

  const hasOriginHeader = Object.prototype.hasOwnProperty.call(req.headers || {}, 'origin');
  const origin = hasOriginHeader ? String(req.headers.origin || '').trim() : '';
  const corsHeaders = {};

  if (hasOriginHeader) {
    if (!CHROME_EXT_ORIGIN_RE.test(origin)) {
      return {
        ok: false,
        status: 403,
        code: 'INVALID_ORIGIN',
        message: 'Web/non-extension Origin is forbidden on Bridge API.',
      };
    }
    corsHeaders['Access-Control-Allow-Origin'] = origin;
    corsHeaders['Vary'] = 'Origin';
    corsHeaders['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    corsHeaders['Access-Control-Allow-Headers'] = 'Content-Type, X-Agy-Bridge-Client, X-Agy-Bridge-Token';
    corsHeaders['Access-Control-Allow-Private-Network'] = 'true';
  }

  if (req.method === 'OPTIONS') {
    return { ok: true, isPreflight: true, corsHeaders, origin, client: '' };
  }

  const client = String(req.headers?.['x-agy-bridge-client'] || '').trim();
  if (req.method === 'POST') {
    if (client !== 'agy-chrome-ext') {
      return {
        ok: false,
        status: 403,
        code: 'MISSING_BRIDGE_CLIENT',
        message: 'POST /bridge/* requires X-Agy-Bridge-Client: agy-chrome-ext.',
      };
    }
  } else if (!hasOriginHeader) {
    if (client !== 'agy-chrome-ext' && client !== 'agy-local-test') {
      return {
        ok: false,
        status: 403,
        code: 'MISSING_BRIDGE_CLIENT',
        message: 'Requests without Origin require X-Agy-Bridge-Client: agy-chrome-ext or agy-local-test.',
      };
    }
  }

  return { ok: true, isPreflight: false, corsHeaders, origin, client };
}

function buildDriveCandidatePaths(extraHomeDir = os.homedir()) {
  const raw = [];
  if (process.platform === 'win32') {
    raw.push('G:\\Meu Drive', 'G:\\My Drive');
  }
  if (extraHomeDir) {
    raw.push(path.join(extraHomeDir, 'Meu Drive'), path.join(extraHomeDir, 'Google Drive'));
  }
  if (process.platform === 'win32') {
    for (let code = 68; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      if (letter === 'G') continue;
      raw.push(`${letter}:\\Meu Drive`, `${letter}:\\My Drive`);
    }
  }
  const out = [];
  const seen = new Set();
  for (const dirPath of raw) {
    if (!dirPath) continue;
    const resolved = path.resolve(dirPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

export function detectDriveCandidates({ extraHomeDir = os.homedir(), checkExists = fs.existsSync } = {}) {
  const candidates = [];
  for (const resolved of buildDriveCandidatePaths(extraHomeDir)) {
    try {
      if (checkExists(resolved)) {
        candidates.push(resolved);
      }
    } catch {
      // ignore inaccessible drive letter
    }
  }
  return candidates;
}

export async function detectDriveCandidatesAsync({
  extraHomeDir = os.homedir(),
  checkExistsAsync = null,
  perProbeTimeoutMs = 300,
} = {}) {
  const paths = buildDriveCandidatePaths(extraHomeDir);
  if (paths.length === 0) return [];

  const probeExists =
    typeof checkExistsAsync === 'function'
      ? checkExistsAsync
      : async (p) => {
          try {
            await fs.promises.access(p, fs.constants.F_OK);
            return true;
          } catch {
            return false;
          }
        };

  const parsedTimeout = Number(perProbeTimeoutMs);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 300;

  const probeWithTimeout = (dirPath) =>
    new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, timeoutMs);
      timer.unref?.();
      Promise.resolve()
        .then(() => probeExists(dirPath))
        .then(
          (exists) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(Boolean(exists));
            }
          },
          () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(false);
            }
          },
        );
    });

  const results = new Array(paths.length).fill(false);
  const concurrency = Math.min(6, paths.length);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIdx < paths.length) {
        const idx = nextIdx++;
        results[idx] = await probeWithTimeout(paths[idx]);
      }
    }),
  );
  return paths.filter((_, idx) => results[idx]);
}

export function normalizeBridgeConfig(raw = {}, base = DEFAULT_BRIDGE_CONFIG) {
  const merged = { ...DEFAULT_BRIDGE_CONFIG, ...(base && typeof base === 'object' ? base : {}) };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return merged;

  const driveBackupRoot =
    raw.driveBackupRoot !== undefined ? String(raw.driveBackupRoot || '').trim() : merged.driveBackupRoot;

  const normalizeExtList = (list, fallback) => {
    if (!Array.isArray(list)) return [...fallback];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      let s = String(item || '').trim().toLowerCase();
      if (!s) continue;
      if (!s.startsWith('.')) s = `.${s}`;
      if (!/^\.[a-z0-9._-]+$/i.test(s) || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out;
  };

  const normalizeFolderList = (list, fallback) => {
    if (!Array.isArray(list)) return [...fallback];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      const s = String(item || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      if (!s || s.includes('..') || seen.has(s.toLowerCase())) continue;
      seen.add(s.toLowerCase());
      out.push(s);
    }
    return out;
  };

  const defaultMergeBranch =
    raw.defaultMergeBranch !== undefined
      ? String(raw.defaultMergeBranch || '').trim() || 'auto'
      : merged.defaultMergeBranch;

  const defaultPushRemote =
    raw.defaultPushRemote !== undefined
      ? String(raw.defaultPushRemote || '').trim() || 'origin'
      : merged.defaultPushRemote;

  const rawStall = raw.stallTimeoutSec !== undefined ? Number(raw.stallTimeoutSec) : Number(merged.stallTimeoutSec);
  const stallTimeoutSec = Number.isFinite(rawStall) ? Math.max(10, Math.min(600, Math.round(rawStall))) : 35;

  const rawSchedule =
    raw.backupScheduleMinutes !== undefined ? Number(raw.backupScheduleMinutes) : Number(merged.backupScheduleMinutes);
  const backupScheduleMinutes = Number.isFinite(rawSchedule)
    ? Math.max(0, Math.min(1440, Math.round(rawSchedule)))
    : 0;

  return {
    driveBackupRoot,
    artifactExtensions: normalizeExtList(raw.artifactExtensions, merged.artifactExtensions),
    artifactFolders: normalizeFolderList(raw.artifactFolders, merged.artifactFolders),
    defaultMergeBranch,
    defaultPushRemote,
    stallTimeoutSec,
    backupScheduleMinutes,
  };
}

export function getBridgeConfigPath(dataDir) {
  return path.join(path.resolve(dataDir), 'bridge-config.json');
}

export function loadBridgeConfig(dataDir) {
  const cfgPath = getBridgeConfigPath(dataDir);
  const raw = readJsonSafe(cfgPath, null);
  return normalizeBridgeConfig(raw, DEFAULT_BRIDGE_CONFIG);
}

export function saveBridgeConfig(dataDir, patch) {
  const current = loadBridgeConfig(dataDir);
  const next = normalizeBridgeConfig(patch, current);
  writeJsonAtomic(getBridgeConfigPath(dataDir), next);
  return next;
}

async function execGit(cwd, args, { timeoutMs = 15_000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer,
    });
    return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code: 0 };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? ''),
      stderr: redactSecrets(String(err?.stderr || err?.message || 'git failed')),
      code: Number.isInteger(err?.code) ? err.code : 1,
    };
  }
}

function hasNonSecretDirtyChanges(porcelainStdout) {
  return String(porcelainStdout || '')
    .split(/\r?\n/)
    .some((line) => {
      if (!line.trim()) return false;
      if (line.startsWith('?? ')) {
        const p = line.slice(3).trim().replace(/^"|"$/g, '');
        if (SECRET_FILE_RE.test(p)) return false;
      }
      return true;
    });
}

function parseWorktreeList(porcelainText) {
  const entries = [];
  let cur = null;
  for (const rawLine of String(porcelainText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (cur?.worktree) entries.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur?.worktree) entries.push(cur);
      cur = { worktree: line.slice('worktree '.length).trim(), branch: '' };
    } else if (cur && line.startsWith('branch refs/heads/')) {
      cur.branch = line.slice('branch refs/heads/'.length).trim();
    }
  }
  if (cur?.worktree) entries.push(cur);
  return entries;
}

function isRepoCycleActive(repoRoot, store, executor) {
  const targetKey = normCompare(repoRoot);
  if (executor?.activeRuns) {
    for (const run of executor.activeRuns.values()) {
      if (run?.repo && normCompare(run.repo) === targetKey) return true;
    }
  }
  if (typeof executor?.getRepoLockOwner === 'function') {
    const lockOwner = executor.getRepoLockOwner(repoRoot);
    if (lockOwner) return true;
  }
  const cycles = store.listCycles(30, { fresh: true });
  return cycles.some((c) => c?.repo && normCompare(c.repo) === targetKey && c.status === 'executing');
}

function checkTestGate(repoRoot, store) {
  const targetKey = normCompare(repoRoot);
  const targetBase = path.basename(path.resolve(repoRoot)).toLowerCase();
  const cycles = store.listCycles(30, { fresh: true });
  let latestCycle = null;
  let latestCycleTs = NaN;
  for (const c of cycles) {
    if (!c?.repo || normCompare(c.repo) !== targetKey) continue;
    const ts = Date.parse(c.updatedAt || c.createdAt || '');
    const isBetterCycle =
      !latestCycle ||
      (Number.isFinite(ts) &&
        (!Number.isFinite(latestCycleTs) ||
          ts > latestCycleTs ||
          (ts === latestCycleTs && c.status === 'approved' && latestCycle.status !== 'approved')));
    if (isBetterCycle) {
      latestCycle = c;
      latestCycleTs = ts;
    }
  }

  const cleaned =
    typeof store.listCleanedHistory === 'function'
      ? store.listCleanedHistory(60)
      : Array.isArray(store.state?.cleanedHistory)
        ? store.state.cleanedHistory
        : [];
  let latestCleaned = null;
  let latestCleanedTs = NaN;
  for (const e of cleaned) {
    if (!e || typeof e !== 'object') continue;
    if (e.status === 'failed' && e.reason === 'manual') continue;
    const matchesRepo = e.repo
      ? normCompare(e.repo) === targetKey
      : String(e.repoName || '').trim().toLowerCase() === targetBase;
    if (!matchesRepo) continue;
    const ts = Date.parse(e.completedAt || e.cleanedAt || '');
    const isBetterCleaned =
      !latestCleaned ||
      (Number.isFinite(ts) &&
        (!Number.isFinite(latestCleanedTs) ||
          ts > latestCleanedTs ||
          (ts === latestCleanedTs && e.status === 'approved' && latestCleaned.status !== 'approved')));
    if (isBetterCleaned) {
      latestCleaned = e;
      latestCleanedTs = ts;
    }
  }

  if (
    latestCleaned &&
    (!latestCycle ||
      (Number.isFinite(latestCleanedTs) &&
        (!Number.isFinite(latestCycleTs) ||
          latestCleanedTs > latestCycleTs ||
          (latestCleanedTs === latestCycleTs &&
            !(latestCleaned.status === 'failed' && latestCycle.status === 'approved')))))
  ) {
    if (latestCleaned.status === 'failed') {
      return {
        ok: false,
        cycle: latestCleaned,
        message: `Latest Orchestrator cycle (${latestCleaned.id}) ended with status "failed".`,
      };
    }
    return { ok: true, cycle: latestCleaned };
  }

  if (!latestCycle) return { ok: true, cycle: null };
  const latestRound =
    Array.isArray(latestCycle.rounds) && latestCycle.rounds.length > 0
      ? latestCycle.rounds[latestCycle.rounds.length - 1]
      : null;
  if (latestCycle.status === 'failed') {
    return {
      ok: false,
      cycle: latestCycle,
      message: `Latest Orchestrator cycle (${latestCycle.id}) ended with status "failed".`,
    };
  }
  if (latestCycle.status === 'approved') {
    return { ok: true, cycle: latestCycle };
  }
  if (latestRound?.verification?.enforced && latestRound?.verification?.passed === false) {
    return {
      ok: false,
      cycle: latestCycle,
      message: `Latest Orchestrator cycle (${latestCycle.id}) failed verification/Evidence Gate.`,
    };
  }
  return { ok: true, cycle: latestCycle };
}

export async function runBridgeGitPipeline(input = {}, { config, store, executor }) {
  const startedMs = Date.now();
  const {
    repo,
    phaseLabel = 'Fase concluída',
    commitMessage = '',
    requireCleanTests = true,
    doCommit = true,
    doMerge = false,
    mergeTargetBranch = 'auto',
    doPush = false,
    pushRemote = 'origin',
  } = input || {};

  let repoRoot;
  try {
    repoRoot = resolveAllowedRepo(repo, resolveLiveAllowedRepos(config));
  } catch (err) {
    return {
      statusCode: 400,
      body: { ok: false, code: 'INVALID_REPO', message: err?.message || 'Invalid repository.' },
    };
  }

  const repoLockKey = normCompare(repoRoot);
  if (activeGitPipelines.has(repoLockKey)) {
    return {
      statusCode: 409,
      body: {
        ok: false,
        code: 'GIT_PIPELINE_BUSY',
        message: 'A Git pipeline is already running for this repository.',
      },
    };
  }
  activeGitPipelines.add(repoLockKey);
  const heldLocks = [repoLockKey];

  try {
    if (isRepoCycleActive(repoRoot, store, executor)) {
    return {
      statusCode: 409,
      body: {
        ok: false,
        code: 'REPO_CYCLE_EXECUTING',
        message: 'An active Orchestrator cycle is still executing on this repository.',
      },
    };
  }

  if (requireCleanTests) {
    const gate = checkTestGate(repoRoot, store);
    if (!gate.ok) {
      return {
        statusCode: 412,
        body: { ok: false, code: 'TEST_GATE_FAILED', message: gate.message, cycleId: gate.cycle?.id || null },
      };
    }
  }

  const branchRes = await execGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branchRes.ok) {
    return {
      statusCode: 400,
      body: { ok: false, code: 'NOT_A_GIT_REPO', message: 'Selected repository is not a valid Git repository.' },
    };
  }
  let currentBranch = branchRes.stdout.trim();
  const hasHeadRes = await execGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  let hasHead = hasHeadRes.ok;
  let headSha = hasHead ? hasHeadRes.stdout.trim() : null;

  const steps = {
    commit: { status: 'skipped' },
    merge: { status: 'skipped' },
    push: { status: 'skipped' },
  };

  if (doCommit) {
    const statusRes = await execGit(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall']);
    if (!statusRes.ok) {
      return {
        statusCode: 500,
        body: { ok: false, code: 'GIT_STATUS_FAILED', message: statusRes.stderr },
      };
    }

    if (statusRes.stdout.trim()) {
      const addRes = await execGit(repoRoot, ['add', '-A']);
      if (!addRes.ok) {
        return {
          statusCode: 500,
          body: { ok: false, code: 'GIT_ADD_FAILED', message: addRes.stderr },
        };
      }

      const stagedRes = await execGit(repoRoot, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only']);
      if (!stagedRes.ok) {
        return {
          statusCode: 500,
          body: { ok: false, code: 'GIT_STATUS_FAILED', message: stagedRes.stderr || 'git diff --cached failed.' },
        };
      }
      const stagedFiles = stagedRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const secretFiles = stagedFiles.filter((f) => SECRET_FILE_RE.test(f));

      if (secretFiles.length > 0) {
        const unstageArgs = hasHead ? ['reset', 'HEAD', '--', ...secretFiles] : ['rm', '--cached', '-f', '--', ...secretFiles];
        const unstageRes = await execGit(repoRoot, unstageArgs);
        if (!unstageRes.ok) {
          return {
            statusCode: 500,
            body: { ok: false, code: 'GIT_UNSTAGE_FAILED', message: unstageRes.stderr || 'Failed to unstage secret files.' },
          };
        }
      }

      const finalStagedRes = await execGit(repoRoot, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only']);
      if (!finalStagedRes.ok) {
        return {
          statusCode: 500,
          body: { ok: false, code: 'GIT_STATUS_FAILED', message: finalStagedRes.stderr || 'git diff --cached verification failed.' },
        };
      }
      const finalStaged = finalStagedRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (finalStaged.some((f) => SECRET_FILE_RE.test(f))) {
        return {
          statusCode: 500,
          body: { ok: false, code: 'SECRET_FILE_STAGED', message: 'Refusing commit: secret file remained staged after unstage.' },
        };
      }

      if (finalStaged.length > 0) {
        const msg = String(commitMessage || '').trim() || `chore(carbon): ${String(phaseLabel || 'Fase concluída').trim()}`;
        const commitRes = await execGit(repoRoot, ['commit', '-m', msg], { timeoutMs: 30_000 });
        if (!commitRes.ok) {
          return {
            statusCode: 422,
            body: { ok: false, code: 'GIT_COMMIT_FAILED', message: 'git commit failed.', stderr: commitRes.stderr },
          };
        }
        hasHead = true;
        headSha = (await execGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim() || headSha;
        steps.commit = {
          status: 'committed',
          message: msg,
          filesCount: finalStaged.length,
          ...(secretFiles.length > 0 ? { unstagedSecrets: secretFiles } : {}),
          headSha,
        };
      } else {
        steps.commit = {
          status: 'clean_noop',
          ...(secretFiles.length > 0 ? { unstagedSecrets: secretFiles } : {}),
          headSha,
        };
      }
    } else {
      steps.commit = { status: 'clean_noop', headSha };
    }
  }

  let activeWorkdir = repoRoot;
  let activeBranch = currentBranch;

  if (doMerge) {
    let targetBranch = String(mergeTargetBranch || '').trim();
    if (!targetBranch || targetBranch === 'auto') {
      const hasMain = (await execGit(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/main'])).ok;
      if (hasMain) {
        targetBranch = 'main';
      } else {
        const hasMaster = (await execGit(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/master'])).ok;
        targetBranch = hasMaster ? 'master' : '';
      }
    }

    if (targetBranch && !SAFE_GIT_REF_RE.test(targetBranch)) {
      return {
        statusCode: 400,
        body: { ok: false, code: 'INVALID_BRANCH_NAME', message: `Unsafe target branch name: "${targetBranch}".` },
      };
    }

    if (!targetBranch || currentBranch === targetBranch || currentBranch === 'HEAD') {
      steps.merge = { status: 'already_on_target', branch: currentBranch };
    } else {
      const wtRes = await execGit(repoRoot, ['worktree', 'list', '--porcelain']);
      const worktrees = wtRes.ok ? parseWorktreeList(wtRes.stdout) : [];
      const targetWt = worktrees.find((w) => w.branch === targetBranch && normCompare(w.worktree) !== normCompare(repoRoot));

      if (targetWt) {
        if (isRepoCycleActive(targetWt.worktree, store, executor)) {
          return {
            statusCode: 409,
            body: {
              ok: false,
              code: 'REPO_CYCLE_EXECUTING',
              message: `An active Orchestrator cycle is still executing on target worktree: ${targetWt.worktree}`,
            },
          };
        }
        const targetWtLockKey = normCompare(targetWt.worktree);
        if (activeGitPipelines.has(targetWtLockKey)) {
          return {
            statusCode: 409,
            body: {
              ok: false,
              code: 'GIT_PIPELINE_BUSY',
              message: `A Git pipeline is already running for target worktree: ${targetWt.worktree}`,
            },
          };
        }
        activeGitPipelines.add(targetWtLockKey);
        heldLocks.push(targetWtLockKey);
        const wtStatus = await execGit(targetWt.worktree, ['-c', 'core.quotepath=false', 'status', '--porcelain']);
        if (!wtStatus.ok || hasNonSecretDirtyChanges(wtStatus.stdout)) {
          return {
            statusCode: 409,
            body: {
              ok: false,
              code: 'TARGET_WORKTREE_DIRTY',
              message: `Target branch "${targetBranch}" worktree is dirty: ${targetWt.worktree}`,
            },
          };
        }
        const mergeRes = await execGit(targetWt.worktree, ['merge', '--no-edit', currentBranch], { timeoutMs: 30_000 });
        if (!mergeRes.ok) {
          await execGit(targetWt.worktree, ['merge', '--abort']);
          return {
            statusCode: 409,
            body: { ok: false, code: 'MERGE_CONFLICT', message: 'Merge failed with conflict.', stderr: mergeRes.stderr },
          };
        }
        activeWorkdir = targetWt.worktree;
        activeBranch = targetBranch;
        headSha = (await execGit(activeWorkdir, ['rev-parse', 'HEAD'])).stdout.trim() || headSha;
        steps.merge = {
          status: 'merged',
          from: currentBranch,
          into: targetBranch,
          worktree: activeWorkdir,
          headSha,
        };
      } else {
        const dirtyBeforeCheckout = await execGit(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain']);
        if (!dirtyBeforeCheckout.ok || hasNonSecretDirtyChanges(dirtyBeforeCheckout.stdout)) {
          return {
            statusCode: 409,
            body: {
              ok: false,
              code: 'REPO_DIRTY_FOR_MERGE',
              message: 'Working tree has uncommitted changes; commit or stash before merging into target branch.',
            },
          };
        }
        const coRes = await execGit(repoRoot, ['checkout', targetBranch]);
        if (!coRes.ok) {
          return {
            statusCode: 422,
            body: { ok: false, code: 'GIT_CHECKOUT_FAILED', message: `Failed to checkout "${targetBranch}".`, stderr: coRes.stderr },
          };
        }
        const mergeRes = await execGit(repoRoot, ['merge', '--no-edit', currentBranch], { timeoutMs: 30_000 });
        if (!mergeRes.ok) {
          await execGit(repoRoot, ['merge', '--abort']);
          await execGit(repoRoot, ['checkout', currentBranch]);
          return {
            statusCode: 409,
            body: { ok: false, code: 'MERGE_CONFLICT', message: 'Merge failed with conflict.', stderr: mergeRes.stderr },
          };
        }
        activeWorkdir = repoRoot;
        activeBranch = targetBranch;
        headSha = (await execGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim() || headSha;
        steps.merge = { status: 'merged', from: currentBranch, into: targetBranch, headSha };
      }
    }
  }

  if (doPush) {
    const remote = String(pushRemote || 'origin').trim() || 'origin';
    if (!SAFE_GIT_REF_RE.test(remote)) {
      return {
        statusCode: 400,
        body: { ok: false, code: 'INVALID_REMOTE_NAME', message: `Unsafe remote name: "${remote}".` },
      };
    }
    const pushRes = await execGit(activeWorkdir, ['push', remote, activeBranch], { timeoutMs: 45_000 });
    if (!pushRes.ok) {
      return {
        statusCode: 422,
        body: { ok: false, code: 'GIT_PUSH_FAILED', message: 'git push failed.', stderr: pushRes.stderr },
      };
    }
    steps.push = { status: 'pushed', remote, branch: activeBranch };
  }

  const durationMs = Date.now() - startedMs;
  const repoName = path.basename(repoRoot);
  appendToolkitActivity({
    action: 'bridge_git_pipeline',
    status: 'ok',
    title: `Git Pipeline · ${repoName}`,
    detail: `${activeBranch} · commit=${steps.commit.status} merge=${steps.merge.status} push=${steps.push.status}`,
    durationMs,
    meta: { repo: repoName, branch: activeBranch, headSha },
  });

  return {
    statusCode: 200,
    body: {
      ok: true,
      repoName,
      branch: activeBranch,
      headSha,
      steps,
      durationMs,
    },
  };
  } finally {
    for (const k of heldLocks) activeGitPipelines.delete(k);
    invalidateReposInfoCache();
  }
}

function shouldSkipWalkDir(dirName, relSubpath, targetFoldersLower) {
  const nameLower = dirName.toLowerCase();
  const relNorm = relSubpath.replace(/\\/g, '/').toLowerCase();
  const isTargetedFolder = targetFoldersLower.some(
    (f) => relNorm === f || relNorm.startsWith(`${f}/`) || f.startsWith(`${relNorm}/`),
  );
  if (isTargetedFolder) return false;
  if (nameLower === '.git') return true;
  if (SKIP_DIRS.has(nameLower) || SKIP_DIRS.has(dirName)) return true;
  if (/^build/i.test(dirName)) return true;
  return false;
}

function isInsideNoisePath(relPath, targetFoldersLower) {
  const parts = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  let accum = '';
  for (let i = 0; i < parts.length - 1; i++) {
    accum = accum ? `${accum}/${parts[i]}` : parts[i];
    if (shouldSkipWalkDir(parts[i], accum, targetFoldersLower)) {
      return true;
    }
  }
  return false;
}

function matchesTargetFolder(relPath, targetFoldersLower) {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  return targetFoldersLower.some((f) => norm.startsWith(`${f}/`) || norm.includes(`/${f}/`));
}

async function computeFileFingerprint(fullPath, size, mtimeMs) {
  if (size <= SMALL_HASH_THRESHOLD_BYTES) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(fullPath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(`sha256:${hash.digest('hex')}`));
    });
  }
  const fh = await fs.promises.open(fullPath, 'r');
  try {
    const headLen = Math.min(PARTIAL_HASH_CHUNK_BYTES, size);
    const tailLen = Math.min(PARTIAL_HASH_CHUNK_BYTES, Math.max(0, size - headLen));
    const headBuf = Buffer.alloc(headLen);
    const headRead = await fh.read(headBuf, 0, headLen, 0);
    const hash = crypto.createHash('sha256');
    hash.update(String(size));
    hash.update(':');
    hash.update(String(Math.trunc(mtimeMs)));
    hash.update(':');
    hash.update(headBuf.subarray(0, headRead.bytesRead));
    if (tailLen > 0) {
      const tailBuf = Buffer.alloc(tailLen);
      const tailRead = await fh.read(tailBuf, 0, tailLen, size - tailLen);
      hash.update(tailBuf.subarray(0, tailRead.bytesRead));
    }
    return `fast64:${hash.digest('hex')}`;
  } finally {
    await fh.close();
  }
}

function buildGitExcludePathspecs(targetFoldersLower) {
  const specs = ['--', '.'];
  for (const dir of SKIP_DIRS) {
    const lower = dir.toLowerCase();
    const targeted = targetFoldersLower.some((f) => f === lower || f.startsWith(`${lower}/`));
    if (!targeted) {
      specs.push(`:(exclude,glob)**/${dir}/**`, `:(exclude)${dir}`);
    }
  }
  const buildTargeted = targetFoldersLower.some((f) => /^build/i.test(f));
  if (!buildTargeted) {
    specs.push(':(exclude,glob)**/build*/**', ':(exclude,glob)build*');
  }
  return specs;
}

async function streamGitNullLines(cwd, args, onEntry, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let remainder = Buffer.alloc(0);
    let stderr = '';
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore kill error
      }
      finish(new Error(`git ${args[0]} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      const combined = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
      let start = 0;
      let idx;
      while ((idx = combined.indexOf(0, start)) !== -1) {
        const entry = combined.subarray(start, idx).toString('utf8');
        if (entry) onEntry(entry);
        start = idx + 1;
      }
      remainder = start < combined.length ? combined.subarray(start) : Buffer.alloc(0);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (remainder.length > 0) {
        const entry = remainder.toString('utf8');
        if (entry) onEntry(entry);
      }
      if (code === 0) finish(null);
      else finish(new Error(stderr.trim() || `git ${args[0]} exited with code ${code}`));
    });
  });
}

export async function runBridgeDriveBackup(input = {}, { config, store }) {
  const startedMs = Date.now();
  const bridgeConfig = loadBridgeConfig(store.dataDir);
  const {
    repo,
    phaseLabel = 'phase-backup',
    destinationRoot = '',
    extensions,
    folders,
    maxFileSizeMb = 2048,
    incrementalOnly = true,
  } = input || {};

  let repoRoot;
  try {
    repoRoot = resolveAllowedRepo(repo, resolveLiveAllowedRepos(config));
  } catch (err) {
    return {
      statusCode: 400,
      body: { ok: false, code: 'INVALID_REPO', message: err?.message || 'Invalid repository.' },
    };
  }

  const explicitDest = String(destinationRoot || bridgeConfig.driveBackupRoot || '').trim();
  const candidates = explicitDest ? [] : await getCachedDriveCandidatesAsync({ budgetMs: 1000 });
  const rawDest = explicitDest || String(candidates[0] || '').trim();
  if (!rawDest) {
    return {
      statusCode: 400,
      body: {
        ok: false,
        code: 'NO_DRIVE_DESTINATION',
        message: 'No Google Drive backup destination configured or detected on this machine.',
      },
    };
  }
  if (!path.isAbsolute(rawDest)) {
    return {
      statusCode: 400,
      body: {
        ok: false,
        code: 'INVALID_DRIVE_DESTINATION',
        message: 'Backup destinationRoot must be an absolute path.',
      },
    };
  }

  let resolvedDest = path.resolve(rawDest);
  const baseLower = path.basename(resolvedDest).toLowerCase();
  if (baseLower === 'meu drive' || baseLower === 'my drive' || baseLower === 'google drive') {
    resolvedDest = path.join(resolvedDest, 'AGY-Carbon-Backups');
  }

  const repoName = path.basename(repoRoot);
  const repoBackupRoot = path.join(resolvedDest, repoName);

  if (isInsideRoot(resolvedDest, repoRoot) || isInsideRoot(repoBackupRoot, repoRoot)) {
    return {
      statusCode: 400,
      body: {
        ok: false,
        code: 'INVALID_DRIVE_DESTINATION',
        message: 'Backup destination cannot overlap with the source repository.',
      },
    };
  }

  const backupLockKey = normCompare(repoRoot);
  if (activeDriveBackups.has(backupLockKey)) {
    return {
      statusCode: 409,
      body: {
        ok: false,
        code: 'DRIVE_BACKUP_BUSY',
        message: 'A Drive backup is already running for this repository.',
      },
    };
  }
  activeDriveBackups.add(backupLockKey);

  try {

  const targetExts = new Set(
    (Array.isArray(extensions) ? extensions : bridgeConfig.artifactExtensions)
      .map((e) => {
        const s = String(e || '').trim().toLowerCase();
        return s ? (s.startsWith('.') ? s : `.${s}`) : '';
      })
      .filter(Boolean),
  );
  const targetFoldersLower = (Array.isArray(folders) ? folders : bridgeConfig.artifactFolders)
    .map((f) => String(f || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase())
    .filter(Boolean);
  const maxBytes = Math.max(1, Number(maxFileSizeMb) || 2048) * 1024 * 1024;

  const isGitRes = await execGit(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  const isGitRepo = isGitRes.ok && isGitRes.stdout.trim() === 'true';

  const candidateMap = new Map(); // relPath -> { relPath, fullPath, size, mtimeMs }
  const tryRegisterFile = (relPathRaw, fullPath) => {
    const relPath = relPathRaw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!relPath || SECRET_FILE_RE.test(relPath) || isInsideNoisePath(relPath, targetFoldersLower)) return;
    try {
      const lst = fs.lstatSync(fullPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return;
      const realFile = fs.realpathSync(fullPath);
      if (!isInsideRoot(realFile, repoRoot)) return;
      if (lst.size > maxBytes) return;
      candidateMap.set(relPath, { relPath, fullPath: realFile, size: lst.size, mtimeMs: lst.mtimeMs });
    } catch {
      // skip inaccessible file
    }
  };

  if (isGitRepo) {
    const pathspecs = buildGitExcludePathspecs(targetFoldersLower);
    try {
      await Promise.all([
        streamGitNullLines(
          repoRoot,
          ['-c', 'core.quotepath=false', 'ls-files', '--others', '-i', '--exclude-standard', '-z', ...pathspecs],
          (entry) => tryRegisterFile(entry, path.join(repoRoot, entry)),
        ),
        streamGitNullLines(
          repoRoot,
          ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z', ...pathspecs],
          (entry) => tryRegisterFile(entry, path.join(repoRoot, entry)),
        ),
      ]);
    } catch (err) {
      return {
        statusCode: 500,
        body: {
          ok: false,
          code: 'GIT_LS_FILES_FAILED',
          message: err?.message || 'Failed to enumerate repository files for backup.',
        },
      };
    }
  }

  const walkRepo = (dir, relBase = '') => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (shouldSkipWalkDir(ent.name, rel, targetFoldersLower)) continue;
        walkRepo(full, rel);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        const inFolder = matchesTargetFolder(rel, targetFoldersLower);
        const matchesExt = targetExts.has(ext);
        if (isGitRepo) {
          if (inFolder && matchesExt) tryRegisterFile(rel, full);
        } else if (inFolder || matchesExt) {
          tryRegisterFile(rel, full);
        }
      }
    }
  };
  walkRepo(repoRoot);

  const latestIndexPath = path.join(repoBackupRoot, '_latest_index.json');
  const prevIndexRaw = readJsonSafe(latestIndexPath, { files: {} });
  const prevFiles = prevIndexRaw && typeof prevIndexRaw.files === 'object' && prevIndexRaw.files ? prevIndexRaw.files : {};

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const cleanLabel =
    String(phaseLabel || 'phase-backup')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'phase-backup';
  const destinationDir = path.join(repoBackupRoot, `${stamp}_${cleanLabel}`);

  const nextFiles = { ...prevFiles };
  const copiedFiles = [];
  let copiedCount = 0;
  let skippedUnchangedCount = 0;
  let totalBytes = 0;
  const backupNowMs = Date.now();

  const sortedCandidates = [...candidateMap.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
  try {
    for (const item of sortedCandidates) {
      const prev = Object.hasOwn(prevFiles, item.relPath) ? prevFiles[item.relPath] : null;
      // Racy-clean fast-path: skip full SHA-256 disk reads when size & mtime match outside the 2s mtime window
      if (
        incrementalOnly &&
        prev &&
        prev.fingerprint &&
        Number(prev.size) === item.size &&
        Number(prev.mtimeMs) === item.mtimeMs &&
        backupNowMs - item.mtimeMs > 2000
      ) {
        skippedUnchangedCount += 1;
        continue;
      }

      const fingerprint = await computeFileFingerprint(item.fullPath, item.size, item.mtimeMs);
      if (
        incrementalOnly &&
        prev &&
        Number(prev.size) === item.size &&
        String(prev.fingerprint || '') === fingerprint
      ) {
        skippedUnchangedCount += 1;
        nextFiles[item.relPath] = { ...prev, mtimeMs: item.mtimeMs };
        continue;
      }

      const destFile = path.join(destinationDir, item.relPath);
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      await fs.promises.copyFile(item.fullPath, destFile);
      copiedCount += 1;
      totalBytes += item.size;
      copiedFiles.push({ relPath: item.relPath, size: item.size, fingerprint });
      nextFiles[item.relPath] = {
        size: item.size,
        mtimeMs: item.mtimeMs,
        fingerprint,
        lastBackedUpAt: new Date().toISOString(),
      };
    }

    let finalDestinationDir = null;
    if (copiedCount > 0) {
      fs.mkdirSync(destinationDir, { recursive: true });
      writeJsonAtomic(path.join(destinationDir, 'backup-manifest.json'), {
        bridgeVersion: BRIDGE_VERSION,
        repoName,
        repoPath: repoRoot,
        phaseLabel: String(phaseLabel || 'phase-backup'),
        createdAt: new Date().toISOString(),
        incrementalOnly: Boolean(incrementalOnly),
        copiedCount,
        skippedUnchangedCount,
        totalBytes,
        files: copiedFiles,
      });
      writeJsonAtomic(latestIndexPath, {
        repoName,
        updatedAt: new Date().toISOString(),
        files: nextFiles,
      });
      finalDestinationDir = destinationDir;
    }

    const durationMs = Date.now() - startedMs;
    appendToolkitActivity({
      action: 'bridge_drive_backup',
      status: 'ok',
      title: `Drive Backup · ${repoName}`,
      detail: `copied=${copiedCount}, skipped=${skippedUnchangedCount}, bytes=${totalBytes}`,
      durationMs,
      meta: { repo: repoName, destinationDir: finalDestinationDir, copiedCount, skippedUnchangedCount },
    });

    return {
      statusCode: 200,
      body: {
        ok: true,
        repoName,
        destinationDir: finalDestinationDir,
        copiedCount,
        skippedUnchangedCount,
        totalBytes,
        files: copiedFiles,
        durationMs,
      },
    };
  } catch (err) {
    return {
      statusCode: 500,
      body: {
        ok: false,
        code: 'DRIVE_BACKUP_FAILED',
        message: err?.message || 'Drive backup I/O failed.',
      },
    };
  }
  } finally {
    activeDriveBackups.delete(backupLockKey);
  }
}

export async function handleBridgeRequest(
  req,
  res,
  { pathname, searchParams = null, config, store, executor, readBody, sendJson, listReposFn, detectDriveFn },
) {
  const access = verifyBridgeAccess(req);
  if (!access.ok) {
    return sendJson(res, access.status, { ok: false, code: access.code, message: access.message });
  }

  if (access.isPreflight) {
    res.writeHead(204, {
      Allow: 'GET, POST, OPTIONS',
      'Cache-Control': 'no-store',
      ...access.corsHeaders,
    });
    return res.end();
  }

  const respond = (status, data) => sendJson(res, status, data, access.corsHeaders);

  if (req.method === 'GET' && pathname === '/bridge/status') {
    store.reloadIfChanged();
    const isLight =
      searchParams?.get('light') === '1' ||
      String(req.url || '').includes('light=1');
    const allowedRepos = isLight ? [] : resolveLiveAllowedRepos(config);
    const [repos, driveCandidates] = isLight
      ? [[], []]
      : await Promise.all([
          getCachedReposInfo(allowedRepos, { budgetMs: 250, listReposFn }),
          getCachedDriveCandidatesAsync({ budgetMs: 150, detectDriveFn }),
        ]);
    const allCycles = store.listCycles(30);
    const activeCycles = allCycles
      .filter((c) => !TERMINAL_STATUSES.has(c.status))
      .map((c) => {
        const latestRound = Array.isArray(c.rounds) && c.rounds.length > 0 ? c.rounds[c.rounds.length - 1] : null;
        return {
          id: c.id,
          title: c.title,
          repoName: c.repoName,
          repoPath: c.repo,
          status: c.status,
          iteration: c.iteration,
          maxIterations: c.maxIterations,
          executorModel: c.executorModel,
          updatedAt: c.updatedAt,
          createdAt: c.createdAt,
          conversationId: c.conversationId || latestRound?.conversationId || null,
          conversationIds: Array.isArray(c.conversationIds) ? c.conversationIds.slice(-6) : [],
          antigravityRunning: Boolean(executor?.activeRuns?.has?.(c.id) || c.status === 'executing'),
          latestStep: latestRound?.liveSteps?.at(-1) || null,
          verificationPassed: latestRound?.verification?.passed ?? null,
          testsAfterLastEdit: latestRound?.verification?.testsAfterLastEdit ?? null,
        };
      });
    const seenIds = new Set();
    const merged = [];
    for (const c of allCycles) {
      if (!c?.id || seenIds.has(c.id)) continue;
      seenIds.add(c.id);
      const latestRound = Array.isArray(c.rounds) && c.rounds.length > 0 ? c.rounds[c.rounds.length - 1] : null;
      merged.push({
        id: c.id,
        title: c.title,
        repoName: c.repoName,
        repoPath: c.repo,
        status: c.status,
        iteration: c.iteration,
        maxIterations: c.maxIterations,
        executorModel: c.executorModel,
        updatedAt: c.updatedAt,
        conversationId: c.conversationId || latestRound?.conversationId || null,
        conversationIds: Array.isArray(c.conversationIds) ? c.conversationIds.slice(-6) : [],
        verdict: latestRound?.review?.verdict || null,
        verificationPassed: latestRound?.verification?.passed ?? null,
      });
    }
    const cleanedHistory =
      typeof store.listCleanedHistory === 'function'
        ? store.listCleanedHistory(30)
        : Array.isArray(store.state?.cleanedHistory)
          ? store.state.cleanedHistory.slice(0, 30)
          : [];
    for (const e of cleanedHistory) {
      if (!e?.id || seenIds.has(e.id)) continue;
      if (e.status === 'failed' && e.reason === 'manual') continue;
      seenIds.add(e.id);
      merged.push({
        id: e.id,
        title: e.title,
        repoName: e.repoName,
        repoPath: e.repo || '',
        status: e.status,
        iteration: e.iteration,
        maxIterations: e.maxIterations,
        executorModel: e.executorModel,
        updatedAt: e.completedAt || e.cleanedAt,
        conversationId: e.conversationId || null,
        conversationIds: Array.isArray(e.conversationIds) ? e.conversationIds.slice(-6) : [],
        verdict: e.status === 'approved' ? 'approved' : null,
        verificationPassed: e.status === 'approved' ? true : null,
      });
    }
    merged.sort((a, b) => {
      const diff = (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
      if (diff !== 0) return diff;
      return (b.status === 'approved' ? 1 : 0) - (a.status === 'approved' ? 1 : 0);
    });
    const recentCycles = isLight ? [] : merged.slice(0, 12);
    const recentTerminalCycles = merged.filter((item) => TERMINAL_STATUSES.has(item.status)).slice(0, 12);

    const lsConnected = executor.hasConversationService();
    return respond(200, {
      ok: true,
      light: isLight,
      bridgeVersion: BRIDGE_VERSION,
      service: 'agy-gemini-orchestrator',
      now: new Date().toISOString(),
      server: {
        host: config.host,
        port: config.port,
        execBackend: lsConnected ? 'conversation' : 'cli',
        lsConnected,
        activeRuns: executor.activeRuns.size,
        autoAnalise: Boolean(config.autoAnalise),
      },
      repos,
      activeCycles,
      recentCycles,
      recentTerminalCycles,
      driveCandidates,
      bridgeConfig: loadBridgeConfig(store.dataDir),
    });
  }

  if (req.method === 'GET' && pathname === '/bridge/config') {
    return respond(200, { ok: true, config: loadBridgeConfig(store.dataDir) });
  }

  if (req.method === 'POST' && (pathname === '/bridge/config' || pathname === '/bridge/git-pipeline' || pathname === '/bridge/drive-backup')) {
    const raw = await readBody(req);
    let body = {};
    if (raw && raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {
        return respond(400, { ok: false, code: 'INVALID_JSON', message: 'Invalid JSON request body.' });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return respond(400, { ok: false, code: 'INVALID_JSON', message: 'Request body must be a JSON object.' });
      }
    }

    if (pathname === '/bridge/config') {
      const saved = saveBridgeConfig(store.dataDir, body);
      return respond(200, { ok: true, config: saved });
    }
    if (pathname === '/bridge/git-pipeline') {
      const result = await runBridgeGitPipeline(body, { config, store, executor });
      return respond(result.statusCode, result.body);
    }
    if (pathname === '/bridge/drive-backup') {
      const result = await runBridgeDriveBackup(body, { config, store });
      return respond(result.statusCode, result.body);
    }
  }

  if (pathname.startsWith('/bridge/')) {
    const knownRoutes = new Set(['/bridge/status', '/bridge/config', '/bridge/git-pipeline', '/bridge/drive-backup']);
    if (knownRoutes.has(pathname)) {
      return respond(405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: `Method ${req.method} not allowed for ${pathname}.` });
    }
  }

  return respond(404, { ok: false, code: 'NOT_FOUND', message: 'Unknown Bridge endpoint.' });
}
