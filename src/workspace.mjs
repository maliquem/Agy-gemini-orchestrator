import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'build-dev',
  'build-pgogen',
  'target',
  '.venv',
  '__pycache__',
  '.next',
  '.cache',
  'out',
  'coverage',
  '.vs',
  'bin',
  'obj',
  '.turbo',
  '.pytest_cache',
]);

export const SECRET_FILE_RE = /(?:^|[\\/])(?:\.env(?:\..+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|credentials\.json|service[-_]?account.*\.json|.*\.pem|.*\.key|.*\.p12|.*\.pfx|cookie\.txt|session_state\.json)$/i;
const LOCKFILE_RE = /(?:^|[\\/])(?:package-lock\.json|Cargo\.lock|pnpm-lock\.yaml|yarn\.lock)$/i;
const ANALISE_NOISE_DIR_RE = /(?:^|[\\/])(?:build[^\\/]*|target|_deps|vendor|third_party|dist|node_modules|out|\.next|coverage)[\\/]/i;

const MAX_READ_BYTES = 32 * 1024;
export const MAX_READ_LINES = 800;
const MAX_BATCH_SLICES = 16;
const MAX_BATCH_READ_BYTES = 96 * 1024;
const MAX_DIFF_BYTES = 24 * 1024;
const MAX_BASELINE_HASH_FILES = 200;
const MAX_BASELINE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PREFLIGHT_FILES = 6;
const MAX_PREFLIGHT_FILE_CHARS = 900;
const MAX_PREFLIGHT_TOTAL_CHARS = 5500;
const MAX_PREFLIGHT_SOURCE_BYTES = 2 * 1024 * 1024;

export function redactSecrets(raw) {
  let s = String(raw ?? '');
  if (!s) return '';
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  s = s.replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED]');
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, '$1[REDACTED]$3');
  s = s.replace(
    /((?:api[_-]?key|secret(?:[_-]?[a-z0-9_]+)?|(?:access|auth|csrf|github|gh|bearer|oauth|refresh|session|private)[_-]?token|password|passwd)\b\s*[:=]\s*["']?)([^\s"'&;,]+)/gi,
    '$1[REDACTED]',
  );
  return s;
}

function normForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(targetPath, rootPath) {
  const t = normForCompare(targetPath);
  const r = normForCompare(rootPath);
  if (t === r) return true;
  const sep = path.sep;
  return t.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function resolveAllowedRepo(repoInput, allowedRepos) {
  if (!Array.isArray(allowedRepos) || allowedRepos.length === 0) {
    throw new Error('No repositories are allowed. Pass --repos or configure allowedRepos.');
  }
  const raw = String(repoInput || '').trim();
  if (!raw) {
    if (allowedRepos.length === 1) return fs.realpathSync(allowedRepos[0]);
    throw new Error(`Specify "repo". Allowed: ${allowedRepos.map((r) => path.basename(r)).join(', ')}`);
  }

  // Match by exact path or unique basename (ignore missing/moved repos safely)
  const realAllowed = allowedRepos
    .filter((r) => fs.existsSync(r))
    .map((r) => ({ orig: r, real: fs.realpathSync(r) }));
  if (realAllowed.length === 0) {
    throw new Error('None of the configured allowedRepos currently exist on disk.');
  }
  const targetNorm = normForCompare(raw);
  let targetRealNorm = targetNorm;
  try {
    if (fs.existsSync(raw)) targetRealNorm = normForCompare(fs.realpathSync(raw));
  } catch {
    // keep resolved comparison
  }
  const exact = realAllowed.find((x) => {
    const origNorm = normForCompare(x.orig);
    const realNorm = normForCompare(x.real);
    return origNorm === targetNorm || realNorm === targetNorm || realNorm === targetRealNorm;
  });
  if (exact) return exact.real;

  // Deduplicate symlink/junction aliases pointing to the same physical repo before short-name matching
  const uniqueReal = [];
  const seenReal = new Set();
  for (const x of realAllowed) {
    const k = normForCompare(x.real);
    if (seenReal.has(k)) continue;
    seenReal.add(k);
    uniqueReal.push(x);
  }
  const byName = uniqueReal.filter((x) => path.basename(x.real).toLowerCase() === raw.toLowerCase());
  if (byName.length === 1) return byName[0].real;
  if (byName.length > 1) {
    throw new Error(`Ambiguous repo name "${raw}". Pass the full path.`);
  }
  throw new Error(`Repository "${raw}" is not in allowedRepos.`);
}

export function resolveSafeFile(repoRoot, relPath) {
  const raw = String(relPath || '').trim();
  if (!raw || raw.includes('\0')) throw new Error('Invalid file path.');
  const realRoot = fs.realpathSync(repoRoot);
  const candidate = path.resolve(realRoot, raw);
  if (!isInsideRoot(candidate, realRoot)) {
    throw new Error('Path traversal outside allowed repository is forbidden.');
  }
  if (!fs.existsSync(candidate)) {
    throw new Error(`Path not found: ${relPath}`);
  }
  const realTarget = fs.realpathSync(candidate);
  if (!isInsideRoot(realTarget, realRoot)) {
    throw new Error('Symlink escape outside allowed repository is forbidden.');
  }
  if (SECRET_FILE_RE.test(realTarget)) {
    throw new Error(`Reading sensitive file "${path.basename(realTarget)}" is blocked.`);
  }
  return realTarget;
}

async function runGit(repoRoot, args, opts = {}) {
  const normalized = typeof opts === 'number' ? { maxBuffer: opts } : opts || {};
  const timeoutMs = Number(normalized.timeoutMs) > 0 ? Number(normalized.timeoutMs) : 5_000;
  const maxBuffer = Number(normalized.maxBuffer) > 0 ? Number(normalized.maxBuffer) : 2 * 1024 * 1024;
  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd: repoRoot,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer,
    });
    return stdout;
  } catch {
    return null;
  }
}

function hasGitMarker(startDir) {
  let cur = startDir;
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function parsePorcelainV2BranchStatus(stdout) {
  let branch = null;
  let dirtyCount = 0;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.head ')) {
      const head = line.slice(14).trim();
      if (head === '(detached)') branch = 'HEAD';
      else if (head && head !== '(unknown)') branch = head;
    } else if (!line.startsWith('# ')) {
      dirtyCount += 1;
    }
  }
  return { branch, dirtyCount };
}

async function inspectAllowedRepoInfo(repoPath) {
  if (!fs.existsSync(repoPath)) return null;
  let real;
  try {
    real = fs.realpathSync(repoPath);
  } catch {
    return null;
  }
  const name = path.basename(real);
  if (!hasGitMarker(real)) {
    return { name, path: real, isGit: false, branch: null, dirtyCount: 0 };
  }
  const statusOut = await runGit(real, ['status', '--porcelain=v2', '--branch'], { timeoutMs: 8_000 });
  if (statusOut !== null) {
    const { branch, dirtyCount } = parsePorcelainV2BranchStatus(statusOut);
    return {
      name,
      path: real,
      isGit: branch !== null,
      branch,
      dirtyCount,
    };
  }
  // Fallback for repos with broken submodules where `git status` fails but HEAD is still valid
  const branchRaw = await runGit(real, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 2_500 });
  const branch = branchRaw?.trim() || null;
  return {
    name,
    path: real,
    isGit: branch !== null,
    branch,
    dirtyCount: 0,
  };
}

export async function listAllowedReposInfo(allowedRepos) {
  const list = Array.isArray(allowedRepos) ? allowedRepos : [];
  if (list.length === 0) return [];
  const concurrency = Math.min(6, list.length);
  const entries = new Array(list.length);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIdx < list.length) {
        const idx = nextIdx++;
        entries[idx] = await inspectAllowedRepoInfo(list[idx]);
      }
    }),
  );
  return entries.filter(Boolean);
}

export function listRepoFiles(repoRoot, subpath = '', maxEntries = 200) {
  const limit = Math.max(1, Math.min(500, Number(maxEntries) || 200));
  const startDir = subpath ? resolveSafeFile(repoRoot, subpath) : fs.realpathSync(repoRoot);
  const st = fs.statSync(startDir);
  if (!st.isDirectory()) throw new Error('Target path is not a directory.');

  const realRoot = fs.realpathSync(repoRoot);
  const files = [];
  let truncated = false;

  const walk = (dir) => {
    if (files.length >= limit) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (files.length >= limit) {
        truncated = true;
        return;
      }
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        const full = path.join(dir, ent.name);
        if (SECRET_FILE_RE.test(full)) continue;
        files.push(path.relative(realRoot, full).replace(/\\/g, '/'));
      }
    }
  };

  walk(startDir);
  return { root: realRoot, count: files.length, truncated, files };
}

export function readRepoFile(repoRoot, relPath, startLine = 1, endLine = null) {
  const full = resolveSafeFile(repoRoot, relPath);
  const st = fs.statSync(full);
  if (!st.isFile()) throw new Error('Target path is not a file.');
  if (st.size > 4 * 1024 * 1024) {
    throw new Error(`File too large (${st.size} bytes) to read via MCP.`);
  }

  const buf = fs.readFileSync(full);
  if (buf.subarray(0, 4096).includes(0)) {
    throw new Error('Binary file cannot be read as UTF-8 text.');
  }

  const allLines = buf.toString('utf8').split(/\r?\n/);
  const totalLines = allLines.length;
  const start = startLine == null ? 1 : Number(startLine);
  if (!Number.isInteger(start) || start < 1) {
    throw new Error(`Invalid start_line "${startLine}". Expected positive integer.`);
  }
  const requestedEnd = endLine == null ? start + MAX_READ_LINES - 1 : Number(endLine);
  if (!Number.isInteger(requestedEnd) || requestedEnd < start) {
    throw new Error(`Invalid end_line "${endLine}". Expected integer >= start_line.`);
  }
  const end = Math.min(totalLines, Math.min(requestedEnd, start + MAX_READ_LINES - 1));

  let outLines = [];
  let bytes = 0;
  let truncatedByBytes = false;
  for (let i = start; i <= end; i++) {
    const line = `${i}: ${allLines[i - 1]}`;
    const len = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + len > MAX_READ_BYTES && outLines.length > 0) {
      truncatedByBytes = true;
      break;
    }
    outLines.push(line);
    bytes += len;
  }

  return {
    path: path.relative(fs.realpathSync(repoRoot), full).replace(/\\/g, '/'),
    totalLines,
    startLine: start,
    endLine: start + outLines.length - 1,
    truncated: truncatedByBytes || start + outLines.length - 1 < totalLines,
    content: redactSecrets(outLines.join('\n')),
  };
}

export function readRepoSlices(repoRoot, slices) {
  if (!Array.isArray(slices) || slices.length === 0) {
    throw new Error('slices must be a non-empty array.');
  }
  if (slices.length > MAX_BATCH_SLICES) {
    throw new Error(`Too many slices (${slices.length}). Maximum is ${MAX_BATCH_SLICES}.`);
  }
  const results = [];
  let usedBytes = 0;
  let batchTruncated = false;
  for (const item of slices) {
    if (!item || typeof item !== 'object' || !item.path) {
      throw new Error('Each slice must be an object with a "path" field.');
    }
    const fullCheck = resolveSafeFile(repoRoot, item.path);
    const relPath = path.relative(fs.realpathSync(repoRoot), fullCheck).replace(/\\/g, '/');
    if (usedBytes >= MAX_BATCH_READ_BYTES) {
      batchTruncated = true;
      results.push({
        path: relPath,
        startLine: item.start_line ?? 1,
        endLine: item.end_line ?? null,
        truncated: true,
        omitted: 'batch_budget_exceeded',
        content: '',
      });
      continue;
    }
    const slice = readRepoFile(repoRoot, item.path, item.start_line, item.end_line);
    const sliceBytes = Buffer.byteLength(slice.content, 'utf8');
    if (usedBytes + sliceBytes > MAX_BATCH_READ_BYTES && results.length > 0) {
      const remaining = Math.max(0, MAX_BATCH_READ_BYTES - usedBytes);
      const cut = truncateUtf8Bytes(slice.content, remaining);
      slice.content = cut.text;
      slice.truncated = true;
      batchTruncated = true;
    }
    usedBytes += Buffer.byteLength(slice.content, 'utf8');
    results.push(slice);
  }
  return { count: results.length, totalBytes: usedBytes, batchTruncated, slices: results };
}

function getRgCandidates() {
  const candidates = ['rg'];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const wingetRg = path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'rg.exe');
    if (fs.existsSync(wingetRg)) candidates.push(wingetRg);
  }
  return candidates;
}

export async function searchRepoCode(repoRoot, query, maxMatches = 60) {
  const q = String(query || '').trim();
  if (!q) throw new Error('Search query cannot be empty.');
  const limit = Math.max(1, Math.min(150, Number(maxMatches) || 60));
  const realRoot = fs.realpathSync(repoRoot);

  // Prefer ripgrep if available (PATH or WinGet link on Windows); fall back to bounded JS scan
  const rgArgs = [
    '--no-heading',
    '--line-number',
    '--color',
    'never',
    '--max-count',
    '10',
    '--glob',
    '!.git/**',
    '--glob',
    '!node_modules/**',
    '--glob',
    '!.env*',
    '--glob',
    '!*.pem',
    '--glob',
    '!*.key',
    '--glob',
    '!*.p12',
    '--glob',
    '!*.pfx',
    '--glob',
    '!credentials.json',
    '--glob',
    '!*service*account*.json',
    '--glob',
    '!id_rsa*',
    '--glob',
    '!id_ed25519*',
    '--glob',
    '!cookie.txt',
    '--glob',
    '!session_state.json',
    '--',
    q,
    realRoot,
  ];
  for (const rgBin of getRgCandidates()) {
    try {
      const { stdout } = await execFileAsync(rgBin, rgArgs, {
        cwd: realRoot,
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      });
      const lines = stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const rel = line.startsWith(realRoot) ? line.slice(realRoot.length + 1) : line;
          return rel.replace(/\\/g, '/');
        })
        .filter((relLine) => {
          const colonIdx = relLine.indexOf(':');
          const relFile = colonIdx > 0 ? relLine.slice(0, colonIdx) : relLine;
          return !SECRET_FILE_RE.test(relFile);
        });
      const matches = lines.slice(0, limit).map((line) => redactSecrets(line));
      return { query: q, count: matches.length, truncated: lines.length > limit, matches };
    } catch (err) {
      if (err?.code === 1) {
        return { query: q, count: 0, truncated: false, matches: [] };
      }
      if (err?.code === 'ENOENT') continue;
      break;
    }
  }

  // Fallback JS search when rg is not installed
  const { files } = listRepoFiles(realRoot, '', 400);
  const needle = q.toLowerCase();
  const matches = [];
  for (const rel of files) {
    if (matches.length >= limit) break;
    try {
      const full = path.join(realRoot, rel);
      const st = fs.statSync(full);
      if (st.size > 512 * 1024) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (text.includes('\0')) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < limit; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          matches.push(`${rel}:${i + 1}:${redactSecrets(lines[i].trim().slice(0, 180))}`);
        }
      }
    } catch {
      // skip unreadable file
    }
  }
  return { query: q, count: matches.length, truncated: matches.length >= limit, matches };
}

function sanitizeGitPaths(realRoot, rawPaths) {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) return [];
  const clean = [];
  for (const item of rawPaths) {
    const s = String(item ?? '').trim();
    if (!s || s.includes('\0') || s.startsWith('-') || path.isAbsolute(s)) {
      throw new Error(`Invalid git_diff path: "${item}"`);
    }
    const resolved = path.resolve(realRoot, s);
    if (!isInsideRoot(resolved, realRoot)) {
      throw new Error(`Path traversal outside allowed repository is forbidden: "${item}"`);
    }
    if (SECRET_FILE_RE.test(resolved)) {
      throw new Error(`Inspecting sensitive file "${path.basename(resolved)}" is blocked.`);
    }
    clean.push(path.relative(realRoot, resolved).replace(/\\/g, '/') || '.');
  }
  return clean;
}

function truncateUtf8Bytes(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return { text: str, truncated: false };
  let cut = maxBytes;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) {
    cut -= 1;
  }
  if (cut > 0) {
    const nl = buf.lastIndexOf(0x0a, cut - 1);
    if (nl > 0 && cut - nl <= 1024) {
      cut = nl;
    }
  }
  return { text: buf.subarray(0, cut).toString('utf8'), truncated: true };
}

export async function getGitSnapshot(repoRoot, { stagedOnly = false, paths = [] } = {}) {
  const realRoot = fs.realpathSync(repoRoot);
  const cleanPaths = sanitizeGitPaths(realRoot, paths);
  const pathArgs = cleanPaths.length ? ['--', ...cleanPaths] : [];
  const diffArgs = stagedOnly ? ['diff', '--cached'] : ['diff'];

  // Overlap independent read-only git inspections concurrently to cut wall latency ~3x
  const [branchRaw, statusRaw, diffStatRaw, fourthRaw] = await Promise.all([
    runGit(realRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(realRoot, ['-c', 'core.quotepath=false', 'status', '--short', '-uall', ...pathArgs]),
    runGit(realRoot, [...diffArgs, '--stat', ...pathArgs]),
    cleanPaths.length > 0
      ? runGit(realRoot, [...diffArgs, ...pathArgs], { timeoutMs: 8_000 })
      : runGit(realRoot, ['-c', 'core.quotepath=false', ...diffArgs, '--name-only']),
  ]);

  const branch = branchRaw?.trim() || null;
  if (branch === null) {
    return { isGit: false, branch: null, status: '', diffStat: '', diff: '', truncated: false };
  }
  const status = statusRaw || '';
  let diffStat = diffStatRaw || '';
  let diff = '';
  let truncated = false;
  let deferredLockFiles = [];

  if (cleanPaths.length > 0) {
    diff = fourthRaw || '';
  } else {
    const nameOnlyRaw = fourthRaw || '';
    const changedFiles = nameOnlyRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const normalFiles = [];
    for (const f of changedFiles) {
      if (LOCKFILE_RE.test(f)) deferredLockFiles.push(f);
      else normalFiles.push(f);
    }
    if (deferredLockFiles.length === 0) {
      diff = (await runGit(realRoot, diffArgs, { timeoutMs: 8_000 })) || '';
    } else if (normalFiles.length > 0) {
      diff = (await runGit(realRoot, [...diffArgs, '--', ...normalFiles], { timeoutMs: 8_000 })) || '';
    }
  }

  // Include bounded preview of untracked new files when inspecting working tree
  if (!stagedOnly && status) {
    const untracked = status
      .split(/\r?\n/)
      .filter((l) => l.startsWith('?? '))
      .map((l) => l.slice(3).trim().replace(/^"|"$/g, ''))
      .filter((rel) => rel && !rel.endsWith('/') && !SECRET_FILE_RE.test(rel));

    const untrackedNotes = [];
    for (const rel of untracked.slice(0, 12)) {
      const full = path.resolve(realRoot, rel);
      if (!isInsideRoot(full, realRoot) || !fs.existsSync(full)) continue;
      try {
        const lst = fs.lstatSync(full);
        if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 64 * 1024) continue;
        const realFile = fs.realpathSync(full);
        if (!isInsideRoot(realFile, realRoot)) continue;
        const buf = fs.readFileSync(realFile);
        if (buf.subarray(0, 2048).includes(0)) continue;
        const text = buf.toString('utf8');
        const lines = text.split(/\r?\n/);
        untrackedNotes.push(` ${rel} (new file, ${lines.length} lines)`);
        const header = `\ndiff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n`;
        const body = lines.slice(0, 80).map((l) => `+${l}`).join('\n');
        if (Buffer.byteLength(diff, 'utf8') + Buffer.byteLength(header + body, 'utf8') <= MAX_DIFF_BYTES) {
          diff += header + body + (lines.length > 80 ? '\n+... [new file truncated]' : '') + '\n';
        } else {
          truncated = true;
        }
      } catch {
        // skip unreadable untracked file
      }
    }
    if (untrackedNotes.length) {
      diffStat = [diffStat.trim(), ...untrackedNotes].filter(Boolean).join('\n');
    }
  }

  // Append lockfile diffs only if combined diff stays within MAX_DIFF_BYTES; otherwise keep them in diffStat only
  if (deferredLockFiles.length > 0) {
    const currentBytes = Buffer.byteLength(diff, 'utf8');
    if (currentBytes < MAX_DIFF_BYTES) {
      const lockDiff = await runGit(realRoot, [...diffArgs, '--', ...deferredLockFiles], { timeoutMs: 8_000 });
      if (lockDiff === null) {
        truncated = true;
      } else if (lockDiff && currentBytes + Buffer.byteLength(lockDiff, 'utf8') <= MAX_DIFF_BYTES) {
        diff = diff ? `${diff.trimEnd()}\n${lockDiff}` : lockDiff;
      } else if (lockDiff) {
        truncated = true;
      }
    } else {
      truncated = true;
    }
  }

  if (Buffer.byteLength(diff, 'utf8') > MAX_DIFF_BYTES) {
    const cut = truncateUtf8Bytes(diff, MAX_DIFF_BYTES);
    diff = cut.text + '\n... [diff truncated at 24 KB]';
    truncated = true;
  }
  return {
    isGit: true,
    branch,
    status: redactSecrets(status.trim()),
    diffStat: redactSecrets(diffStat.trim()),
    diff: redactSecrets(diff.trim()),
    truncated,
  };
}

function parseStatusTouchedFiles(statusText, { includeRenameSources = false } = {}) {
  const files = [];
  const seen = new Set();
  const push = (val) => {
    const clean = String(val || '').trim().replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean || clean.endsWith('/') || seen.has(clean)) return;
    seen.add(clean);
    files.push(clean);
  };
  for (const rawLine of String(statusText || '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const rel =
      rawLine.length >= 4 && /^[ MADRCU?!]{2}\s/.test(rawLine)
        ? rawLine.slice(3).trim()
        : rawLine.length >= 3 && /^[MADRCU?!]\s/.test(rawLine)
          ? rawLine.slice(2).trim()
          : '';
    if (!rel) continue;
    const arrowIdx = rel.indexOf(' -> ');
    if (arrowIdx >= 0) {
      if (includeRenameSources) push(rel.slice(0, arrowIdx));
      push(rel.slice(arrowIdx + 4));
    } else {
      push(rel);
    }
  }
  return files;
}

export function fingerprintRepoFile(repoRoot, relPath, { hash = true } = {}) {
  if (!repoRoot || !relPath) return { exists: false, size: 0, mtimeMs: 0, sha1: null };
  try {
    const realRoot = fs.realpathSync(repoRoot);
    const full = path.resolve(realRoot, relPath);
    if (!isInsideRoot(full, realRoot)) return { exists: false, size: 0, mtimeMs: 0, sha1: null };
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { exists: true, size: lst.size || 0, mtimeMs: lst.mtimeMs || 0, sha1: null };
    }
    const realFile = fs.realpathSync(full);
    if (!isInsideRoot(realFile, realRoot)) return { exists: false, size: 0, mtimeMs: 0, sha1: null };
    let sha1 = null;
    if (hash && lst.size <= MAX_BASELINE_FILE_BYTES) {
      sha1 = crypto.createHash('sha1').update(fs.readFileSync(realFile)).digest('hex');
    }
    return { exists: true, size: lst.size, mtimeMs: lst.mtimeMs, sha1 };
  } catch {
    return { exists: false, size: 0, mtimeMs: 0, sha1: null };
  }
}

export function snapshotDirtyFingerprints(repoRoot, statusText, { preferPaths = null } = {}) {
  const dirtyFiles = {};
  if (!repoRoot || !statusText) return dirtyFiles;
  const rels = parseStatusTouchedFiles(statusText, { includeRenameSources: true });
  const preferred = new Set(Array.isArray(preferPaths) ? preferPaths : []);
  const ordered = preferred.size > 0
    ? [...rels.filter((r) => preferred.has(r)), ...rels.filter((r) => !preferred.has(r))]
    : rels;
  for (let i = 0; i < ordered.length; i++) {
    dirtyFiles[ordered[i]] = fingerprintRepoFile(repoRoot, ordered[i], { hash: i < MAX_BASELINE_HASH_FILES });
  }
  return dirtyFiles;
}

export async function captureBaselineSnapshot(repoRoot) {
  if (!repoRoot) return { isGit: false, status: '', dirtyFiles: {} };
  let realRoot;
  try {
    realRoot = fs.realpathSync(repoRoot);
  } catch {
    return { isGit: false, status: '', dirtyFiles: {} };
  }
  const branch = (await runGit(realRoot, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || null;
  if (branch === null) {
    return { isGit: false, status: '', dirtyFiles: {} };
  }
  const rawStatus = (await runGit(realRoot, ['-c', 'core.quotepath=false', 'status', '--short', '-uall'])) ?? '';
  const status = String(rawStatus).trimEnd();
  return {
    isGit: true,
    status,
    dirtyFiles: snapshotDirtyFingerprints(realRoot, status),
  };
}

const PLAN_PATH_CANDIDATE_RE =
  /(?:^|[\s`"'(\[{,])((?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:mjs|cjs|js|jsx|ts|tsx|rs|py|c|h|cc|cpp|hpp|go|ps1|psm1|json|toml|yaml|yml|md|html|css|sql|glsl|hlsl|wgsl))(?=$|[\s`"'.,:;)\]}>#])/g;
const CONTROL_KW_RE = /^(?:if|for|while|switch|catch|return|else|do|new|throw|case|try|finally|with|async|await|function)$/;

function extractFileOutlineEntries(ext, lines) {
  const entries = [];
  const push = (lineNo, label) => {
    const clean = String(label || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    entries.push(`L${lineNo} ${clean.length > 72 ? `${clean.slice(0, 69)}...` : clean}`);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    const trimmed = line.trim();
    let m;
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.jsx' || ext === '.ts' || ext === '.tsx') {
      if ((m = line.match(/^(?:export\s+(?:default\s+)?(?:async\s+)?)?(function\*?|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/))) {
        push(i + 1, `${m[1] === 'function' || m[1] === 'function*' ? 'fn' : m[1]} ${m[2]}`);
      } else if ((m = line.match(/^export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/))) {
        push(i + 1, `const ${m[1]}`);
      } else if ((m = line.match(/^const\s+([A-Z][A-Z0-9_]{2,})\s*=/))) {
        push(i + 1, `const ${m[1]}`);
      } else if ((m = line.match(/^  (?:async\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*\)\s*\{$/)) && !CONTROL_KW_RE.test(m[1])) {
        push(i + 1, `method ${m[1]}`);
      }
    } else if (ext === '.rs') {
      if ((m = line.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+)?(fn|struct|enum|trait|type|const|static|mod|impl(?:<[^>]*>)?)\s+([A-Za-z_][A-Za-z0-9_:<>]*)/))) {
        push(i + 1, `${m[1]} ${m[2]}`);
      }
    } else if (ext === '.py') {
      if ((m = line.match(/^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/))) {
        push(i + 1, `${m[1]} ${m[2]}`);
      } else if ((m = line.match(/^([A-Z][A-Z0-9_]{2,})\s*=/))) {
        push(i + 1, `const ${m[1]}`);
      }
    } else if (ext === '.ps1' || ext === '.psm1') {
      if ((m = trimmed.match(/^(function|filter|class)\s+([A-Za-z_][A-Za-z0-9_-]*)/i))) {
        push(i + 1, `${m[1]} ${m[2]}`);
      }
    } else if (ext === '.go') {
      if ((m = line.match(/^(func(?:\s+\([^)]*\))?\s+[A-Za-z_][A-Za-z0-9_]*|type\s+[A-Za-z_][A-Za-z0-9_]*)/))) {
        push(i + 1, m[1]);
      }
    } else if (ext === '.c' || ext === '.h' || ext === '.cc' || ext === '.cpp' || ext === '.hpp' || ext === '.glsl' || ext === '.hlsl' || ext === '.wgsl') {
      if ((m = line.match(/^(struct|class|enum|namespace|typedef|fn)\s+([A-Za-z_][A-Za-z0-9_]*)/))) {
        push(i + 1, `${m[1]} ${m[2]}`);
      } else if (
        (m = line.match(/^(?:(?:static|inline|const|virtual|extern|constexpr)\s+)*[A-Za-z_][A-Za-z0-9_:*&<>]*\s+([A-Za-z_][A-Za-z0-9_:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:\{|$)/)) &&
        !CONTROL_KW_RE.test(m[1])
      ) {
        push(i + 1, `fn ${m[1]}`);
      }
    } else if (ext === '.md') {
      if (/^#{1,3}\s+/.test(trimmed)) push(i + 1, trimmed);
    } else if (ext === '.json') {
      if ((m = line.match(/^  "([^"]+)"\s*:/))) push(i + 1, `"${m[1]}"`);
    } else if (ext === '.toml') {
      if (/^\[[^\]]+\]\s*$/.test(trimmed)) push(i + 1, trimmed);
    } else if (ext === '.yaml' || ext === '.yml') {
      if ((m = line.match(/^([A-Za-z0-9_-]+):/))) push(i + 1, m[1]);
    }
    if (entries.length >= 60) break;
  }
  if (entries.length === 0) {
    for (let i = 0; i < lines.length && entries.length < 8; i++) {
      const t = lines[i].trim();
      if (t) push(i + 1, t);
    }
  }
  return entries;
}

function extractPreFlightTargetFiles(realRoot, plan = '', contextFiles = []) {
  const candidates = [];
  if (Array.isArray(contextFiles)) {
    for (const f of contextFiles) {
      const clean = String(f || '').trim();
      if (clean) candidates.push(clean);
    }
  }
  const planText = String(plan || '');
  PLAN_PATH_CANDIDATE_RE.lastIndex = 0;
  let match;
  while ((match = PLAN_PATH_CANDIDATE_RE.exec(planText)) !== null) {
    const startIdx = match.index + match[0].length - match[1].length;
    const prefixSlice = planText.slice(Math.max(0, startIdx - 12), startIdx);
    if (/:\/\/\S*$/.test(prefixSlice) || /(?:^|[\s"'`])https?:$/i.test(prefixSlice)) continue;
    const rawRel = match[1].replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rawRel || rawRel.startsWith('/') || rawRel.includes('..')) continue;
    candidates.push(rawRel);
  }
  const seen = new Set();
  const resolvedTargets = [];
  for (const raw of candidates) {
    if (resolvedTargets.length >= MAX_PREFLIGHT_FILES) break;
    const normCand = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normCand || SECRET_FILE_RE.test(normCand) || LOCKFILE_RE.test(normCand)) continue;
    let full;
    try {
      full = resolveSafeFile(realRoot, normCand);
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, full).replace(/\\/g, '/');
    const dedupeKey = process.platform === 'win32' ? rel.toLowerCase() : rel;
    if (seen.has(dedupeKey) || SECRET_FILE_RE.test(rel) || LOCKFILE_RE.test(rel)) continue;
    seen.add(dedupeKey);
    resolvedTargets.push({ rel, full });
  }
  return resolvedTargets;
}

export function locateAgyEngineBin(explicitBin = '') {
  if (explicitBin === null || explicitBin === false) return null;
  const trimmedExplicit = typeof explicitBin === 'string' ? explicitBin.trim() : '';
  if (trimmedExplicit) {
    try {
      if (fs.existsSync(trimmedExplicit) && fs.statSync(trimmedExplicit).isFile()) {
        return path.resolve(trimmedExplicit);
      }
    } catch {
      // ignore inaccessible explicit candidate
    }
    return null;
  }
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [
    String(process.env.AGY_ENGINE_BIN || '').trim(),
    process.platform === 'win32'
      ? path.join(localAppData, 'Programs', 'agy-engine', 'agy-engine.exe')
      : path.join(home, '.local', 'bin', 'agy-engine'),
    path.join(home, '.cargo', 'bin', process.platform === 'win32' ? 'agy-engine.exe' : 'agy-engine'),
    ...(process.platform === 'win32'
      ? ['C:\\src\\agy-toolkit\\native\\agy-engine\\target\\release\\agy-engine.exe']
      : []),
  ].filter(Boolean);

  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return path.resolve(cand);
      }
    } catch {
      // ignore inaccessible candidate
    }
  }
  return null;
}

function execFileWithStdin(exe, args, stdinText, { cwd, timeoutMs = 2000, maxBuffer = 512 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(exe, args, {
        cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(Object.assign(new Error(`Process timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > maxBuffer) {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(new Error('Process stdout exceeded maxBuffer'));
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (errChunks.length < 16) errChunks.push(chunk);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) {
        finish(null, { stdout, stderr });
      } else {
        finish(Object.assign(new Error(stderr.trim() || `Process exited with code ${code}`), { code, stdout, stderr }));
      }
    });
    child.stdin.on('error', () => {
      // ignore EPIPE if child exits early
    });
    child.stdin.end(String(stdinText ?? ''), 'utf8');
  });
}

function formatOutlineEntry(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  const file = item.file || item.path || '';
  const linesTag = Number.isFinite(Number(item.lines)) ? ` (${item.lines} lines)` : '';
  const syms = Array.isArray(item.symbols)
    ? item.symbols
        .slice(0, 24)
        .map((s) => {
          if (typeof s === 'string') return s.trim();
          if (!s || typeof s !== 'object') return '';
          const ln = s.startLine ?? s.line ?? '?';
          const kind = s.kind || '';
          const name = s.name || s.symbol || '';
          const sig = s.signature && s.signature !== name ? ` — ${String(s.signature).trim()}` : '';
          return `L${ln} ${kind} ${name}${sig}`.replace(/\s+/g, ' ').trim();
        })
        .filter(Boolean)
        .join('\n')
    : '';
  if (file && syms) return `### ${file}${linesTag}\n${syms}`;
  if (file) return `### ${file}${linesTag}`;
  return syms;
}

function formatCallerEntry(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  const sym = item.symbol || item.name || '';
  const loc = item.file ? `${item.file}${item.line != null ? `:${item.line}` : ''}` : '';
  const count = Number.isFinite(Number(item.callerCount)) ? ` (${item.callerCount} callers)` : '';
  const header = sym ? `${sym}${loc ? ` @ ${loc}` : ''}${count}` : loc;
  const rows = Array.isArray(item.directCallers)
    ? item.directCallers
        .slice(0, 12)
        .map((c) => {
          if (typeof c === 'string') return `  - ${c.trim()}`;
          if (!c || typeof c !== 'object') return '';
          const cf = c.file || c.path || '';
          const cl = c.line != null ? `:${c.line}` : '';
          const enc = c.enclosing ? ` in ${c.enclosing}` : '';
          const rk = c.refKind ? ` [${c.refKind}]` : '';
          return `  - ${cf}${cl}${enc}${rk}`.trimEnd();
        })
        .filter(Boolean)
        .join('\n')
    : '';
  if (header && rows) return `${header}\n${rows}`;
  return header || rows;
}

function formatSliceEntry(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  const file = item.file || item.path || '';
  const startLine = item.startLine ?? item.line;
  const endLine = item.endLine;
  const range =
    startLine != null ? (endLine != null && endLine !== startLine ? `:${startLine}-${endLine}` : `:${startLine}`) : '';
  const sym = item.symbol ? ` (${item.symbol})` : '';
  const body = String(item.body ?? item.content ?? item.snippet ?? '').trim();
  if (file && body) return `### ${file}${range}${sym}\n${body}`;
  if (file) return `### ${file}${range}${sym}`;
  return body;
}

function formatMemoryEntry(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  if (item.kind === 'checkpoint' && item.line) {
    return `[checkpoint] ${String(item.line).trim()}`;
  }
  const tag = item.repo ? `[${item.repo}] ` : item.kind ? `[${item.kind}] ` : '';
  const title = item.title ? `${String(item.title).trim()}: ` : '';
  const body = String(
    item.summary ?? item.snippet ?? item.excerpt ?? item.line ?? item.text ?? item.content ?? item.detail ?? '',
  ).trim();
  return `${tag}${title}${body}`.trim();
}

function formatVaccineEntry(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  const repoTag = item.repo ? `[${item.repo}] ` : '';
  const sig = String(item.signature || item.id || '').trim();
  const cause = String(item.cause || '').trim();
  const fix = String(item.fix || '').trim();
  const parts = [];
  if (cause) parts.push(`cause: ${cause}`);
  if (fix) parts.push(`fix: ${fix}`);
  if (sig && parts.length) return `${repoTag}${sig} — ${parts.join(' | ')}`;
  if (parts.length) return `${repoTag}${parts.join(' | ')}`;
  return `${repoTag}${sig}`.trim();
}

export function formatEngineContextPack(pack, maxChars = MAX_PREFLIGHT_TOTAL_CHARS) {
  const budget = Math.max(0, Number(maxChars) || 0);
  if (!pack || typeof pack !== 'object' || pack.ok !== true || budget < 80) return '';
  const sections = [];
  const pushSection = (heading, raw, formatter) => {
    if (!raw) return;
    const list = Array.isArray(raw) ? raw : [raw];
    const items = list.map(formatter).filter(Boolean);
    if (items.length === 0) return;
    sections.push(`## ${heading}\n${items.join('\n')}`);
  };
  pushSection('Outlines', pack.outlines, formatOutlineEntry);
  pushSection('Callers', pack.callers, formatCallerEntry);
  pushSection('Slices', pack.slices, formatSliceEntry);
  pushSection('Memory', pack.memory, formatMemoryEntry);
  pushSection('Vaccines', pack.vaccines, formatVaccineEntry);
  if (sections.length === 0) return '';
  const combined = redactSecrets(sections.join('\n\n'));
  if (combined.length <= budget) return combined;
  return `${combined.slice(0, Math.max(0, budget - 24)).trimEnd()}\n... [context_pack clipped]`;
}

export async function buildPreFlightContextPackAsync({
  repo,
  title = '',
  plan = '',
  contextFiles = [],
  maxChars = MAX_PREFLIGHT_TOTAL_CHARS,
  maxBytes = 8192,
  agyEngineBin = '',
  timeoutMs = 2000,
} = {}) {
  const budget = Math.max(0, Number(maxChars) || 0);
  if (!repo || budget < 80 || !fs.existsSync(repo)) return '';
  let realRoot;
  try {
    realRoot = fs.realpathSync(repo);
  } catch {
    return '';
  }

  let engineExe = null;
  let enginePrefixArgs = [];
  if (Array.isArray(agyEngineBin) && agyEngineBin.length > 0 && agyEngineBin[0]) {
    engineExe = String(agyEngineBin[0]);
    enginePrefixArgs = agyEngineBin.slice(1).map((a) => String(a));
  } else {
    engineExe = locateAgyEngineBin(agyEngineBin);
  }
  if (engineExe) {
    const targets = extractPreFlightTargetFiles(realRoot, plan, contextFiles).map((t) => t.rel);
    const query = [String(title || '').trim(), String(plan || '').trim().slice(0, 600)]
      .filter(Boolean)
      .join('\n')
      .trim();
    const inputPayload = {
      repo: realRoot,
      query,
      targets,
      maxBytes: Math.max(512, Math.min(8192, Number(maxBytes) || 8192)),
    };
    try {
      // Pass JSON payload via stdin (avoids Windows argv length limits and process cmdline exposure)
      const { stdout } = await execFileWithStdin(
        engineExe,
        [...enginePrefixArgs, 'exec', '--op', 'context_pack'],
        JSON.stringify(inputPayload),
        {
          cwd: realRoot,
          timeoutMs: Math.max(200, Math.min(10_000, Number(timeoutMs) || 2000)),
          maxBuffer: 512 * 1024,
        },
      );
      const parsed = JSON.parse(String(stdout || '').trim());
      const formatted = formatEngineContextPack(parsed, budget);
      if (formatted) return formatted;
    } catch {
      // fall back cleanly to JS outline scanner when agy-engine is unavailable or op unsupported
    }
  }

  return buildPreFlightContextPack({ repo: realRoot, plan, contextFiles, maxChars: budget });
}

export function buildPreFlightContextPack({
  repo,
  plan = '',
  contextFiles = [],
  maxChars = MAX_PREFLIGHT_TOTAL_CHARS,
} = {}) {
  const budget = Math.max(0, Number(maxChars) || 0);
  if (!repo || budget < 80 || !fs.existsSync(repo)) return '';
  let realRoot;
  try {
    realRoot = fs.realpathSync(repo);
  } catch {
    return '';
  }

  const resolvedTargets = extractPreFlightTargetFiles(realRoot, plan, contextFiles);
  const blocks = [];
  let totalChars = 0;
  for (const { rel, full } of resolvedTargets) {
    let buf;
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > MAX_PREFLIGHT_SOURCE_BYTES) continue;
      buf = fs.readFileSync(full);
      if (buf.subarray(0, 4096).includes(0)) continue;
    } catch {
      continue;
    }
    const lines = buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    const ext = path.extname(rel).toLowerCase();
    const syms = extractFileOutlineEntries(ext, lines);
    const header = `### ${rel} (${lines.length} lines)`;
    const perFileLimit = Math.min(MAX_PREFLIGHT_FILE_CHARS, Math.max(120, budget - totalChars));
    const chosen = [header];
    let fileChars = header.length;
    let omitted = 0;
    for (let i = 0; i < syms.length; i++) {
      const next = syms[i];
      if (fileChars + 1 + next.length > perFileLimit - 24) {
        omitted = syms.length - i;
        break;
      }
      chosen.push(next);
      fileChars += 1 + next.length;
    }
    if (omitted > 0) chosen.push(`... (+${omitted} more symbols)`);
    const block = redactSecrets(chosen.join('\n'));
    const sep = blocks.length > 0 ? 2 : 0;
    if (totalChars + sep + block.length > budget) {
      if (blocks.length === 0) {
        blocks.push(block.slice(0, budget));
      }
      break;
    }
    blocks.push(block);
    totalChars += sep + block.length;
  }

  return blocks.join('\n\n');
}

export function sanitizeWorktreeSlug(raw, fallback = 'wt') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40);
  return clean || fallback;
}

export function validateGitRefName(raw, label = 'ref') {
  const s = String(raw || '').trim();
  if (
    !s ||
    s.length > 120 ||
    s.startsWith('-') ||
    s.startsWith('/') ||
    s.endsWith('/') ||
    s.startsWith('.') ||
    s.endsWith('.') ||
    s.endsWith('.lock') ||
    s.includes('..') ||
    s.includes('//') ||
    s.includes('/.') ||
    s.includes('.lock/') ||
    s.includes('@{') ||
    /[\x00-\x20\x7f~^:?*[\]\\]/.test(s)
  ) {
    throw new Error(`Invalid Git ${label}: "${raw}"`);
  }
  return s;
}

export async function createManagedWorktree(
  baseRepo,
  { dataDir, worktreeGroup = '', branchName = '', baseRef = 'HEAD' } = {},
) {
  const realBase = fs.realpathSync(baseRepo);
  const safeBaseRef = validateGitRefName(baseRef, 'baseRef');
  const headOk = await runGit(realBase, ['rev-parse', '--verify', `${safeBaseRef}^{commit}`], { timeoutMs: 5_000 });
  if (!headOk) {
    throw new Error(`Repository "${path.basename(realBase)}" does not have a valid Git ref "${safeBaseRef}" for worktree creation.`);
  }
  const repoSlug = sanitizeWorktreeSlug(path.basename(realBase), 'repo');
  const groupSlug = sanitizeWorktreeSlug(worktreeGroup || `wtg-${Date.now().toString(36)}`, 'wtg');
  const suffix = crypto.randomBytes(3).toString('hex');
  const rawBranch = String(branchName || '').trim();
  const finalBranch = rawBranch
    ? validateGitRefName(rawBranch, 'branchName')
    : validateGitRefName(`carbon/${groupSlug}/task-${suffix}`, 'branchName');
  const branchLeaf = sanitizeWorktreeSlug(rawBranch || `task-${suffix}`, `task-${suffix}`);

  const rootDir = path.resolve(dataDir || path.join(os.tmpdir(), 'agy-worktrees'), 'worktrees');
  fs.mkdirSync(rootDir, { recursive: true });
  const realRoot = fs.realpathSync(rootDir);
  const worktreeDir = path.resolve(realRoot, repoSlug, groupSlug, `${branchLeaf}-${suffix}`);
  if (!isInsideRoot(worktreeDir, realRoot)) {
    throw new Error('Managed worktree path escapes worktree root.');
  }
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });

  await execFileAsync(
    'git',
    ['--no-optional-locks', 'worktree', 'add', '-b', finalBranch, '--', worktreeDir, safeBaseRef],
    {
      cwd: realBase,
      windowsHide: true,
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  const realWorktree = fs.realpathSync(worktreeDir);
  return {
    baseRepo: realBase,
    worktreePath: realWorktree,
    branchName: finalBranch,
    worktreeGroup: groupSlug,
    baseRef: safeBaseRef,
  };
}

export async function removeManagedWorktree(baseRepo, worktreePath, branchName = '', { dataDir = null } = {}) {
  if (!baseRepo || !worktreePath) return;
  const realBase = fs.existsSync(baseRepo) ? fs.realpathSync(baseRepo) : path.resolve(baseRepo);
  if (dataDir) {
    const wtRoot = path.resolve(dataDir, 'worktrees');
    if (fs.existsSync(wtRoot) && !isInsideRoot(path.resolve(worktreePath), fs.realpathSync(wtRoot))) {
      return;
    }
  }
  try {
    await execFileAsync(
      'git',
      ['--no-optional-locks', 'worktree', 'remove', '--force', '--', worktreePath],
      { cwd: realBase, windowsHide: true, timeout: 10_000 },
    );
  } catch {
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore
    }
    try {
      await execFileAsync('git', ['--no-optional-locks', 'worktree', 'prune'], {
        cwd: realBase,
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // ignore
    }
  }
  if (branchName) {
    try {
      const safeBranch = validateGitRefName(branchName, 'branchName');
      await execFileAsync('git', ['--no-optional-locks', 'branch', '-D', '--', safeBranch], {
        cwd: realBase,
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // ignore if branch was not created or already removed
    }
  }
}

export async function inspectWorktreeMergeStatus(baseRepo, worktreePath, branchName = '') {
  const exists = Boolean(worktreePath && fs.existsSync(worktreePath));
  if (!exists) {
    return {
      exists: false,
      worktreePath: worktreePath || '',
      branchName: branchName || null,
      detached: false,
      dirty: false,
      dirtyCount: 0,
      dirtyFiles: [],
      cleanWorkingTree: true,
      commitsAhead: 0,
      branchMergeClean: null,
      mergeClean: null,
      conflicts: [],
    };
  }
  const realWt = fs.realpathSync(worktreePath);
  const realBase = baseRepo && fs.existsSync(baseRepo) ? fs.realpathSync(baseRepo) : realWt;

  const rawExplicitBranch = String(branchName || '').trim();
  let safeBranch = '';
  if (rawExplicitBranch) {
    try {
      safeBranch = validateGitRefName(rawExplicitBranch, 'branchName');
    } catch {
      safeBranch = '';
    }
  }
  const detectedBranch = safeBranch || (await runGit(realWt, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || '';
  const detached = detectedBranch === 'HEAD' || !detectedBranch;
  let targetRef = '';
  if (detached) {
    const wtSha = (await runGit(realWt, ['rev-parse', '--verify', 'HEAD']))?.trim() || '';
    if (/^[0-9a-f]{7,64}$/i.test(wtSha)) targetRef = wtSha;
  } else {
    try {
      targetRef = validateGitRefName(detectedBranch, 'branchName');
    } catch {
      targetRef = '';
    }
  }

  const [statusRaw, aheadRaw, mergeRes] = await Promise.all([
    runGit(realWt, ['-c', 'core.quotepath=false', 'status', '--short', '-uall']),
    targetRef ? runGit(realBase, ['rev-list', '--count', `HEAD..${targetRef}`]) : Promise.resolve('0'),
    targetRef
      ? execFileAsync('git', ['--no-optional-locks', 'merge-tree', '--write-tree', 'HEAD', targetRef], {
          cwd: realBase,
          windowsHide: true,
          timeout: 8_000,
          maxBuffer: 1024 * 1024,
        })
          .then(() => ({ clean: true, conflicts: [] }))
          .catch((err) => {
            const out = `${String(err?.stdout || '')}\n${String(err?.stderr || '')}`;
            const conflicts = out
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter((l) => /^CONFLICT\b/i.test(l))
              .slice(0, 20);
            return {
              clean: err?.code === 1 ? false : null,
              conflicts,
            };
          })
      : Promise.resolve({ clean: null, conflicts: [] }),
  ]);

  const dirtyLines = String(statusRaw || '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const dirtyFiles = parseStatusTouchedFiles(statusRaw || '').slice(0, 30);
  const dirty = dirtyLines.length > 0;
  const commitsAhead = Math.max(0, Number.parseInt(String(aheadRaw || '0').trim(), 10) || 0);
  return {
    exists: true,
    worktreePath: realWt,
    branchName: detached ? null : targetRef || null,
    detached,
    dirty,
    dirtyCount: dirtyLines.length,
    dirtyFiles,
    cleanWorkingTree: !dirty,
    commitsAhead,
    branchMergeClean: mergeRes.clean,
    // Uncommitted worktree changes mean the worktree is NOT cleanly merge-ready yet
    mergeClean: dirty ? false : mergeRes.clean,
    conflicts: mergeRes.conflicts,
  };
}

function isAnaliseNoisePath(relPath) {
  return (
    LOCKFILE_RE.test(relPath) ||
    /\.lock$/i.test(relPath) ||
    ANALISE_NOISE_DIR_RE.test(relPath) ||
    SECRET_FILE_RE.test(relPath)
  );
}

export async function getAnaliseSnapshot(repoRoot, { maxBytes = 128 * 1024 } = {}) {
  const realRoot = fs.realpathSync(repoRoot);
  const branch = (await runGit(realRoot, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || null;
  if (branch === null) {
    return { isGit: false, branch: null, status: '', diffStat: '', touchedFiles: [], patchText: '', truncated: false };
  }

  const status = (await runGit(realRoot, ['-c', 'core.quotepath=false', 'status', '--short', '-uall'])) || '';
  const touchedFiles = parseStatusTouchedFiles(status);
  const hasHead = (await runGit(realRoot, ['rev-parse', '--verify', 'HEAD'])) !== null;
  const diffBaseArgs = hasHead ? ['diff', 'HEAD'] : ['diff'];
  let diffStat = (await runGit(realRoot, [...diffBaseArgs, '--stat'])) || '';

  const nameOnlyRaw = (await runGit(realRoot, ['-c', 'core.quotepath=false', ...diffBaseArgs, '--name-only'])) || '';
  const trackedFiles = nameOnlyRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((f) => f && !isAnaliseNoisePath(f));

  let diff = '';
  if (trackedFiles.length > 0) {
    diff = (await runGit(realRoot, [...diffBaseArgs, '--', ...trackedFiles], { timeoutMs: 8_000, maxBuffer: 4 * 1024 * 1024 })) || '';
  }

  const untracked = status
    .split(/\r?\n/)
    .filter((l) => l.startsWith('?? '))
    .map((l) => l.slice(3).trim().replace(/^"|"$/g, '').replace(/\\/g, '/'))
    .filter((rel) => rel && !rel.endsWith('/') && !isAnaliseNoisePath(rel));

  const untrackedNotes = [];
  for (const rel of untracked.slice(0, 30)) {
    const full = path.resolve(realRoot, rel);
    if (!isInsideRoot(full, realRoot) || !fs.existsSync(full)) continue;
    try {
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 128 * 1024) continue;
      const realFile = fs.realpathSync(full);
      if (!isInsideRoot(realFile, realRoot)) continue;
      const buf = fs.readFileSync(realFile);
      if (buf.subarray(0, 2048).includes(0)) continue;
      const lines = buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
      untrackedNotes.push(` ${rel} (new file, ${lines.length} lines)`);
      const header = `\ndiff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n`;
      const body = lines.slice(0, 200).map((l) => `+${l}`).join('\n');
      if (Buffer.byteLength(diff, 'utf8') + Buffer.byteLength(header + body, 'utf8') <= maxBytes) {
        diff += header + body + (lines.length > 200 ? '\n+... [new file truncated]' : '') + '\n';
      }
    } catch {
      // skip unreadable untracked file
    }
  }
  if (untrackedNotes.length) {
    diffStat = [diffStat.trim(), ...untrackedNotes].filter(Boolean).join('\n');
  }

  const cleanStatus = redactSecrets(status.trim());
  const cleanStat = redactSecrets(diffStat.trim());
  let patchText = redactSecrets(
    [
      cleanStatus ? `# git status --short -uall\n${cleanStatus}` : '',
      cleanStat ? `# diff --stat\n${cleanStat}` : '',
      diff.trim() ? `# unified diff\n${diff.trim()}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
  );

  let truncated = false;
  if (Buffer.byteLength(patchText, 'utf8') > maxBytes) {
    const cut = truncateUtf8Bytes(patchText, maxBytes);
    patchText = `${cut.text}\n... [patch truncated at ${Math.round(maxBytes / 1024)} KB]`;
    truncated = true;
  }

  return {
    isGit: true,
    branch,
    status: cleanStatus,
    diffStat: cleanStat,
    touchedFiles,
    patchText,
    truncated,
  };
}
