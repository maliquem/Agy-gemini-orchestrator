import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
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
]);

const SECRET_FILE_RE = /(?:^|[\\/])(?:\.env(?:\..+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|credentials\.json|service[-_]?account.*\.json|.*\.pem|.*\.key|.*\.p12|.*\.pfx|cookie\.txt|session_state\.json)$/i;

const MAX_READ_BYTES = 32 * 1024;
const MAX_READ_LINES = 400;
const MAX_DIFF_BYTES = 24 * 1024;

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
  const exact = realAllowed.find(
    (x) => normForCompare(x.orig) === targetNorm || normForCompare(x.real) === targetNorm,
  );
  if (exact) return exact.real;

  const byName = realAllowed.filter((x) => path.basename(x.real).toLowerCase() === raw.toLowerCase());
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

async function runGit(repoRoot, args, maxBuffer = 2 * 1024 * 1024) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: repoRoot,
      windowsHide: true,
      timeout: 15_000,
      maxBuffer,
    });
    return stdout;
  } catch (err) {
    return null;
  }
}

export async function listAllowedReposInfo(allowedRepos) {
  const out = [];
  for (const r of allowedRepos) {
    if (!fs.existsSync(r)) continue;
    const real = fs.realpathSync(r);
    const branch = (await runGit(real, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || null;
    const status = await runGit(real, ['status', '--porcelain']);
    const dirtyCount = status ? status.split(/\r?\n/).filter(Boolean).length : 0;
    out.push({
      name: path.basename(real),
      path: real,
      isGit: branch !== null,
      branch,
      dirtyCount,
    });
  }
  return out;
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

export async function searchRepoCode(repoRoot, query, maxMatches = 60) {
  const q = String(query || '').trim();
  if (!q) throw new Error('Search query cannot be empty.');
  const limit = Math.max(1, Math.min(150, Number(maxMatches) || 60));
  const realRoot = fs.realpathSync(repoRoot);

  // Prefer ripgrep if available; fall back to bounded JS scan
  try {
    const { stdout } = await execFileAsync(
      'rg',
      [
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
      ],
      { cwd: realRoot, windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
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
}

export async function getGitSnapshot(repoRoot, { stagedOnly = false } = {}) {
  const realRoot = fs.realpathSync(repoRoot);
  const branch = (await runGit(realRoot, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || null;
  if (branch === null) {
    return { isGit: false, branch: null, status: '', diffStat: '', diff: '', truncated: false };
  }
  const status = (await runGit(realRoot, ['status', '--short'])) || '';
  const diffArgs = stagedOnly ? ['diff', '--cached'] : ['diff'];
  let diffStat = (await runGit(realRoot, [...diffArgs, '--stat'])) || '';
  let diff = (await runGit(realRoot, diffArgs)) || '';
  let truncated = false;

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
        const st = fs.statSync(full);
        if (!st.isFile() || st.size > 64 * 1024) continue;
        const buf = fs.readFileSync(full);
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

  if (Buffer.byteLength(diff, 'utf8') > MAX_DIFF_BYTES) {
    diff = diff.slice(0, MAX_DIFF_BYTES) + '\n... [diff truncated at 24 KB]';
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
