import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getOrchestratorDataDir, stripBom } from './config.mjs';
import { readJsonSafe, writeJsonAtomic } from './store.mjs';
import { SECRET_FILE_RE, SKIP_DIRS, redactSecrets } from './workspace.mjs';

export const MAX_BRAIN_NOTES = 12;
export const MAX_NOTE_CHARS = 220;
export const VALID_NOTE_KINDS = new Set(['pitfall', 'invariant', 'quality_bar', 'command', 'note']);

const QUALITY_BAR_LESSON_RE =
  /(?:\b(?:quality[_\s-]*bar|gold[_\s-]*standard|anti[_\s-]*mvp|naive\s+(?:shortcut|fallback|blend)|linear\s+(?:frame\s+)?blend(?:ing)?|ghosting|smearing|optical[_\s-]*flow|motion[_\s-]*comp(?:ensation|ensated)?|hot[_\s-]*path|sota|low[_\s-]*craft|frame\s+interpolation)\b|\b(?:shortcut|ponytail):)/i;

const TRANSIENT_NOISE_RE =
  /\b(?:429|quota[\s_-]+exceeded|rate[\s_-]+limit|etimedout|timed?\s*out\s+(?:waiting|after)|build[\s_-]+queue[\s_-]+blocked|econnrefused)\b/i;

const ROOT_MANIFESTS = [
  'Cargo.toml',
  '.cargo/config.toml',
  'package.json',
  'tsconfig.json',
  'CMakeLists.txt',
  'pyproject.toml',
  'requirements.txt',
  'mcp_config.json',
  'CLAUDE.md',
  'AGENTS.md',
];

const KEY_SUBDIRS = ['src', 'runtime', 'include', 'tools', 'crates', 'modules'];

const CANONICAL_ENTRYPOINTS = [
  'src/main.rs',
  'src/lib.rs',
  'src/cli.mjs',
  'src/mcp.mjs',
  'src/executor.mjs',
  'src/store.mjs',
  'src/config.mjs',
  'src/workspace.mjs',
  'src/index.ts',
  'src/main.ts',
  'src/index.mjs',
  'src/index.js',
  'src/main.py',
  'index.mjs',
  'index.js',
  'mcp_config.json',
  'scripts/run-tests.mjs',
  'CMakeLists.txt',
  'Cargo.toml',
  'package.json',
  'CLAUDE.md',
  'AGENTS.md',
];

const NOTE_KIND_RANK = Object.freeze({
  invariant: 2,
  quality_bar: 2,
  pitfall: 1,
  command: 0,
  note: 0,
});

export function resolveBrainDataDir(dataDir = null) {
  if (dataDir && String(dataDir).trim()) {
    return path.resolve(String(dataDir));
  }
  return getOrchestratorDataDir();
}

function normalizeRepoRoot(repoRoot) {
  const resolved = path.resolve(String(repoRoot || ''));
  try {
    return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  } catch {
    return resolved;
  }
}

export function getRepoBrainPath(repoRoot, { dataDir = null } = {}) {
  const realRoot = normalizeRepoRoot(repoRoot);
  const normRepoPath = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const hash8 = crypto.createHash('sha1').update(normRepoPath).digest('hex').slice(0, 8);
  const rawSlug = path
    .basename(realRoot)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = (rawSlug || 'repo').slice(0, 48);
  return {
    realRoot,
    slug,
    hash8,
    brainPath: path.join(resolveBrainDataDir(dataDir), 'repo-brain', `${slug}-${hash8}.json`),
  };
}

function readTextSafe(filePath, maxBytes = 256 * 1024) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return stripBom(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveGitDirSync(realRoot) {
  const dotGit = path.join(realRoot, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      return { gitDir: dotGit, commonDir: dotGit };
    }
    if (st.isFile()) {
      const content = readTextSafe(dotGit, 16 * 1024);
      const match = content?.match(/^gitdir:\s*(.+)$/im);
      if (!match) return null;
      const rawTarget = match[1].trim();
      const gitDir = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(realRoot, rawTarget);
      if (!fs.existsSync(gitDir)) return null;
      let commonDir = gitDir;
      const commonRaw = readTextSafe(path.join(gitDir, 'commondir'), 4096);
      if (commonRaw && commonRaw.trim()) {
        const cand = path.resolve(gitDir, commonRaw.trim());
        if (fs.existsSync(cand)) commonDir = cand;
      }
      return { gitDir, commonDir };
    }
  } catch {
    return null;
  }
  return null;
}

function resolvePackedRefSync(dir, refName) {
  const packed = readTextSafe(path.join(dir, 'packed-refs'), 2 * 1024 * 1024);
  if (!packed) return null;
  for (const line of packed.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && parts[1] === refName && /^[0-9a-f]{40}$/i.test(parts[0])) {
      return parts[0].toLowerCase();
    }
  }
  return null;
}

function readGitHeadSync(realRoot) {
  const dirs = resolveGitDirSync(realRoot);
  if (!dirs) {
    return { isGit: false, headSha: null, branch: null };
  }
  const headRaw = readTextSafe(path.join(dirs.gitDir, 'HEAD'), 4096);
  if (!headRaw) {
    return { isGit: true, headSha: null, branch: null };
  }
  const headText = headRaw.trim();
  if (/^[0-9a-f]{40}$/i.test(headText)) {
    return { isGit: true, headSha: headText.toLowerCase(), branch: 'HEAD' };
  }
  const refMatch = headText.match(/^ref:\s*(.+)$/i);
  if (!refMatch) {
    return { isGit: true, headSha: null, branch: null };
  }
  const refName = refMatch[1].trim().replace(/\\/g, '/');
  const branch = refName.startsWith('refs/heads/')
    ? refName.slice('refs/heads/'.length)
    : refName.replace(/^refs\//, '');
  if (!refName || refName.startsWith('/') || refName.includes('..')) {
    return { isGit: true, headSha: null, branch };
  }

  let headSha = null;
  const loosePaths = [path.join(dirs.gitDir, refName)];
  if (dirs.commonDir !== dirs.gitDir) {
    loosePaths.push(path.join(dirs.commonDir, refName));
  }
  for (const p of loosePaths) {
    const sha = readTextSafe(p, 512)?.trim();
    if (sha && /^[0-9a-f]{40}$/i.test(sha)) {
      headSha = sha.toLowerCase();
      break;
    }
  }
  if (!headSha) {
    headSha = resolvePackedRefSync(dirs.gitDir, refName);
    if (!headSha && dirs.commonDir !== dirs.gitDir) {
      headSha = resolvePackedRefSync(dirs.commonDir, refName);
    }
  }
  return { isGit: true, headSha, branch };
}

/**
 * Computes a synchronous zero-subprocess SHA-1 fingerprint of git HEAD/branch,
 * top-level directory names, and root manifest file sizes/mtimes.
 */
export function computeRepoStructureFingerprint(repoRoot) {
  const realRoot = normalizeRepoRoot(repoRoot);
  const { isGit, headSha, branch } = readGitHeadSync(realRoot);

  let topDirs = [];
  try {
    topDirs = fs
      .readdirSync(realRoot, { withFileTypes: true })
      .filter((ent) => ent.isDirectory() && ent.name !== '.git')
      .map((ent) => ent.name)
      .sort();
  } catch {
    topDirs = [];
  }

  const manifestStats = [];
  for (const rel of ROOT_MANIFESTS) {
    try {
      const st = fs.statSync(path.join(realRoot, rel));
      if (st.isFile()) {
        manifestStats.push(`${rel}:${st.size}:${st.mtimeMs}`);
      }
    } catch {
      // missing manifest
    }
  }

  const payload = JSON.stringify({
    isGit,
    headSha,
    branch,
    topDirs,
    manifestStats,
  });
  const structureFingerprint = crypto.createHash('sha1').update(payload).digest('hex');
  return { structureFingerprint, isGit, headSha, branch };
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inDouble && ch === '#') return line.slice(0, i);
  }
  return line;
}

function extractTomlQuotedStrings(raw) {
  const out = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const val = (m[1] ?? m[2] ?? '').trim();
    if (val) out.push(val);
  }
  return out;
}

function parseCargoToml(realRoot) {
  const text = readTextSafe(path.join(realRoot, 'Cargo.toml'));
  if (!text) return null;

  let section = '';
  let packageName = null;
  let isWorkspace = false;
  const workspaceMembers = [];
  const bins = [];
  let inMembersArray = false;
  let membersBuf = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (inMembersArray) {
      membersBuf += ' ' + line;
      if (line.includes(']')) {
        inMembersArray = false;
        workspaceMembers.push(...extractTomlQuotedStrings(membersBuf));
        membersBuf = '';
      }
      continue;
    }

    const secMatch = line.match(/^(\[\[?[^\]]+\]\]?)$/);
    if (secMatch) {
      section = secMatch[1].replace(/\s+/g, '').toLowerCase();
      if (section === '[workspace]') isWorkspace = true;
      continue;
    }

    if (section === '[workspace]' && /^members\s*=/.test(line)) {
      const rhs = line.slice(line.indexOf('=') + 1).trim();
      if (rhs.includes('[') && !rhs.includes(']')) {
        inMembersArray = true;
        membersBuf = rhs;
      } else {
        workspaceMembers.push(...extractTomlQuotedStrings(rhs));
      }
    } else if (section === '[package]' && /^name\s*=/.test(line)) {
      const vals = extractTomlQuotedStrings(line.slice(line.indexOf('=') + 1));
      if (vals[0]) packageName = vals[0];
    } else if (section === '[[bin]]' && /^name\s*=/.test(line)) {
      const vals = extractTomlQuotedStrings(line.slice(line.indexOf('=') + 1));
      if (vals[0]) bins.push(vals[0]);
    }
  }

  const expandedMembers = [];
  for (const member of workspaceMembers) {
    const norm = member.replace(/\\/g, '/').replace(/\/+$/, '');
    if (norm.endsWith('/*')) {
      const parentRel = norm.slice(0, -2);
      const parentFull = path.join(realRoot, parentRel);
      try {
        for (const ent of fs.readdirSync(parentFull, { withFileTypes: true })) {
          if (!ent.isDirectory() || SKIP_DIRS.has(ent.name)) continue;
          expandedMembers.push(`${parentRel}/${ent.name}`);
        }
      } catch {
        // missing glob parent
      }
    } else {
      expandedMembers.push(norm);
    }
  }

  return {
    isWorkspace,
    packageName,
    workspaceMembers: [...new Set(expandedMembers)],
    bins: [...new Set(bins)],
  };
}

function parseCargoConfigToml(realRoot) {
  const text = readTextSafe(path.join(realRoot, '.cargo', 'config.toml'));
  if (!text) return [];
  const toolchain = [];
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1].trim().toLowerCase();
      continue;
    }
    const kv = line.match(/^(target|linker)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = extractTomlQuotedStrings(kv[2])[0];
    if (!val) continue;
    if (key === 'target' && (!section || section === 'build')) {
      toolchain.push(`target:${val}`);
    } else if (key === 'linker' && section.startsWith('target')) {
      toolchain.push(`linker:${val}`);
    }
  }
  return [...new Set(toolchain)];
}

function parseCMakeLists(realRoot) {
  const text = readTextSafe(path.join(realRoot, 'CMakeLists.txt'));
  if (!text) return null;
  const targets = [];
  const projMatch = text.match(/\bproject\s*\(\s*([A-Za-z0-9_.-]+)/i);
  if (projMatch && !projMatch[1].startsWith('$')) {
    targets.push(projMatch[1]);
  }
  const targetRe = /\b(?:add_executable|add_library)\s*\(\s*([A-Za-z0-9_.-]+)/gi;
  let m;
  while ((m = targetRe.exec(text)) !== null) {
    if (targets.length >= 10) break;
    const name = m[1];
    if (name && !name.startsWith('$') && !targets.includes(name)) {
      targets.push(name);
    }
  }
  return { targets };
}

function listImmediateDirEntries(dirPath, { onlyDirs = false, onlyFiles = false } = {}) {
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((ent) => {
        if (SKIP_DIRS.has(ent.name) || SECRET_FILE_RE.test(ent.name)) return false;
        if (onlyDirs) return ent.isDirectory();
        if (onlyFiles) return ent.isFile();
        return true;
      })
      .map((ent) => ent.name)
      .sort();
  } catch {
    return [];
  }
}

function fileExistsSync(fullPath) {
  try {
    return fs.statSync(fullPath).isFile();
  } catch {
    return false;
  }
}

function dirExistsSync(fullPath) {
  try {
    return fs.statSync(fullPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Synchronously indexes repository stack, toolchain, modules/crates,
 * canonical entrypoints, and build/test commands using shallow inspection.
 */
export function indexRepoStructure(repoRoot) {
  const realRoot = normalizeRepoRoot(repoRoot);
  const stack = [];
  const toolchain = [];
  const modules = [];
  const crates = [];
  const buildCommands = [];
  const testCommands = [];

  const pushUnique = (arr, val, limit = 24) => {
    const s = String(val || '').trim();
    if (!s || arr.includes(s) || arr.length >= limit) return;
    arr.push(s);
  };

  const rootFiles = listImmediateDirEntries(realRoot, { onlyFiles: true });
  const rootDirs = listImmediateDirEntries(realRoot, { onlyDirs: true });

  // Rust
  const cargo = parseCargoToml(realRoot);
  if (cargo) {
    pushUnique(stack, 'rust');
    for (const tc of parseCargoConfigToml(realRoot)) pushUnique(toolchain, tc, 10);
    if (cargo.packageName) {
      pushUnique(crates, cargo.packageName);
      pushUnique(modules, cargo.packageName);
    }
    for (const m of cargo.workspaceMembers) {
      pushUnique(crates, path.basename(m));
      pushUnique(modules, m);
    }
    for (const b of cargo.bins) {
      pushUnique(crates, b);
      pushUnique(modules, b);
    }
    pushUnique(testCommands, cargo.isWorkspace ? 'cargo test --workspace -j 2' : 'cargo test -j 2');
    pushUnique(buildCommands, 'cargo build --release -j 2');
  }

  // Node / TypeScript
  const pkg = readJsonSafe(path.join(realRoot, 'package.json'), null);
  if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
    pushUnique(stack, pkg.type === 'module' ? 'node-esm' : 'node-cjs');
    if (pkg.engines?.node) pushUnique(toolchain, `node:${String(pkg.engines.node)}`, 10);
    if (pkg.name) pushUnique(modules, String(pkg.name));
    if (typeof pkg.bin === 'string') {
      pushUnique(modules, path.basename(pkg.bin));
    } else if (pkg.bin && typeof pkg.bin === 'object') {
      for (const binName of Object.keys(pkg.bin)) pushUnique(modules, binName);
    }
    for (const modName of listImmediateDirEntries(path.join(realRoot, 'modules'), { onlyDirs: true })) {
      pushUnique(modules, `modules/${modName}`);
    }

    const hasRunTestsScript = fileExistsSync(path.join(realRoot, 'scripts', 'run-tests.mjs'));
    const testDirFiles = listImmediateDirEntries(path.join(realRoot, 'test'), { onlyFiles: true });
    const hasNodeTestFiles = testDirFiles.some((f) => /\.test\.(?:mjs|js|cjs)$/i.test(f));
    const scriptTest = typeof pkg.scripts?.test === 'string' ? pkg.scripts.test.trim() : '';
    const scriptBuild = typeof pkg.scripts?.build === 'string' ? pkg.scripts.build.trim() : '';
    if (hasRunTestsScript) pushUnique(testCommands, 'node scripts/run-tests.mjs');
    if (hasNodeTestFiles) pushUnique(testCommands, 'node --test');
    if (scriptTest && !/no test specified/i.test(scriptTest) && !hasRunTestsScript && !hasNodeTestFiles) {
      pushUnique(testCommands, 'npm test');
    }
    if (scriptBuild) pushUnique(buildCommands, 'npm run build');
  }
  if (fileExistsSync(path.join(realRoot, 'tsconfig.json'))) {
    pushUnique(stack, 'typescript');
  }

  // C++ / CMake
  const cmake = parseCMakeLists(realRoot);
  if (cmake) {
    pushUnique(stack, 'cpp-cmake');
    for (const t of cmake.targets) pushUnique(modules, t);
    for (const sub of KEY_SUBDIRS) {
      if (rootDirs.includes(sub)) pushUnique(modules, sub);
    }
    pushUnique(buildCommands, 'cmake --build build --config Release');
  }

  // Python
  const toolsFiles = listImmediateDirEntries(path.join(realRoot, 'tools'), { onlyFiles: true });
  const srcFiles = listImmediateDirEntries(path.join(realRoot, 'src'), { onlyFiles: true });
  const hasPyFiles =
    fileExistsSync(path.join(realRoot, 'pyproject.toml')) ||
    fileExistsSync(path.join(realRoot, 'requirements.txt')) ||
    rootFiles.some((f) => f.endsWith('.py')) ||
    toolsFiles.some((f) => f.endsWith('.py')) ||
    srcFiles.some((f) => f.endsWith('.py'));
  if (hasPyFiles) {
    pushUnique(stack, 'python');
    const testsPyFiles = listImmediateDirEntries(path.join(realRoot, 'tests'), { onlyFiles: true });
    const hasPyTests =
      dirExistsSync(path.join(realRoot, 'tests')) ||
      rootFiles.some((f) => /^test_.*\.py$/i.test(f)) ||
      testsPyFiles.some((f) => /^test_.*\.py$/i.test(f));
    if (hasPyTests) {
      const pyProj = readTextSafe(path.join(realRoot, 'pyproject.toml')) || '';
      const usePytest =
        /pytest/i.test(pyProj) ||
        fileExistsSync(path.join(realRoot, 'pytest.ini')) ||
        fileExistsSync(path.join(realRoot, 'conftest.py')) ||
        dirExistsSync(path.join(realRoot, 'tests'));
      pushUnique(testCommands, usePytest ? 'pytest' : 'python -m unittest');
    }
  }

  // PowerShell
  const scriptFiles = listImmediateDirEntries(path.join(realRoot, 'scripts'), { onlyFiles: true });
  if (rootFiles.some((f) => f.endsWith('.ps1')) || scriptFiles.some((f) => f.endsWith('.ps1'))) {
    pushUnique(stack, 'powershell');
  }

  // MCP Plugin
  if (fileExistsSync(path.join(realRoot, 'mcp_config.json'))) {
    pushUnique(stack, 'mcp-plugin');
  }

  // Key Entrypoints (up to 12)
  const entrypoints = [];
  const addEntrypoint = (relPath) => {
    const norm = relPath.replace(/\\/g, '/');
    if (entrypoints.length >= 12 || entrypoints.includes(norm) || SECRET_FILE_RE.test(norm)) return;
    if (fileExistsSync(path.join(realRoot, norm))) {
      entrypoints.push(norm);
    }
  };
  for (const cand of CANONICAL_ENTRYPOINTS) addEntrypoint(cand);
  for (const crateName of listImmediateDirEntries(path.join(realRoot, 'crates'), { onlyDirs: true })) {
    addEntrypoint(`crates/${crateName}/src/lib.rs`);
    addEntrypoint(`crates/${crateName}/src/main.rs`);
  }
  for (const modName of listImmediateDirEntries(path.join(realRoot, 'modules'), { onlyDirs: true })) {
    addEntrypoint(`modules/${modName}/index.mjs`);
    addEntrypoint(`modules/${modName}/index.js`);
  }
  for (const rtFile of listImmediateDirEntries(path.join(realRoot, 'runtime', 'common'), { onlyFiles: true })) {
    addEntrypoint(`runtime/common/${rtFile}`);
  }
  if (entrypoints.length < 6) {
    for (const sf of srcFiles) addEntrypoint(`src/${sf}`);
  }

  return {
    stack,
    toolchain,
    modules,
    crates,
    entrypoints,
    buildCommands,
    testCommands,
  };
}

function normalizeNoteRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = redactSecrets(String(raw.text || '').replace(/\s+/g, ' ').trim()).slice(0, MAX_NOTE_CHARS);
  if (!text) return null;
  const kind = VALID_NOTE_KINDS.has(raw.kind) ? raw.kind : 'pitfall';
  const normKey = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!normKey) return null;
  return {
    id: String(raw.id || `n_${crypto.createHash('sha1').update(normKey).digest('hex').slice(0, 8)}`),
    kind,
    text,
    normKey,
    source: String(raw.source || 'manual').slice(0, 80),
    hits: Math.max(1, Number(raw.hits) || 1),
    createdAt: String(raw.createdAt || new Date().toISOString()),
    updatedAt: String(raw.updatedAt || raw.createdAt || new Date().toISOString()),
  };
}

function sortNotesForDisplay(notes) {
  return [...notes].sort((a, b) => {
    const kindDiff = (NOTE_KIND_RANK[b.kind] || 0) - (NOTE_KIND_RANK[a.kind] || 0);
    if (kindDiff !== 0) return kindDiff;
    if ((b.hits || 1) !== (a.hits || 1)) return (b.hits || 1) - (a.hits || 1);
    return Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0);
  });
}

function evictOverflowNotes(notes, protectedId = null) {
  if (notes.length <= MAX_BRAIN_NOTES) return notes;
  const indexed = notes.map((note, idx) => ({ note, idx }));
  indexed.sort((a, b) => {
    if (protectedId) {
      const aProt = a.note.id === protectedId ? 1 : 0;
      const bProt = b.note.id === protectedId ? 1 : 0;
      if (aProt !== bProt) return bProt - aProt;
    }
    const kindDiff = (NOTE_KIND_RANK[b.note.kind] || 0) - (NOTE_KIND_RANK[a.note.kind] || 0);
    if (kindDiff !== 0) return kindDiff;
    if ((b.note.hits || 1) !== (a.note.hits || 1)) return (b.note.hits || 1) - (a.note.hits || 1);
    const timeDiff =
      Date.parse(b.note.updatedAt || b.note.createdAt || 0) - Date.parse(a.note.updatedAt || a.note.createdAt || 0);
    if (timeDiff !== 0) return timeDiff;
    return b.idx - a.idx;
  });
  return indexed.slice(0, MAX_BRAIN_NOTES).map((entry) => entry.note);
}

/**
 * Loads cached Repo Brain or refreshes structural index when fingerprint changes,
 * preserving learned pitfall/invariant notes across re-indexes.
 */
export function getRepoBrain(repoRoot, { dataDir = null, forceRefresh = false, persist = true } = {}) {
  const { realRoot, slug, hash8, brainPath } = getRepoBrainPath(repoRoot, { dataDir });
  if (!fs.existsSync(realRoot)) {
    throw new Error(`Repository path does not exist: ${realRoot}`);
  }

  const fp = computeRepoStructureFingerprint(realRoot);
  const existing = readJsonSafe(brainPath, null);
  const existingNotes = Array.isArray(existing?.notes)
    ? existing.notes.map(normalizeNoteRecord).filter(Boolean)
    : [];

  if (existing && typeof existing === 'object' && existing.structureFingerprint === fp.structureFingerprint && !forceRefresh) {
    return {
      ...existing,
      notes: existingNotes,
      cacheHit: true,
    };
  }

  const indexed = indexRepoStructure(realRoot);
  const now = new Date().toISOString();
  const brain = {
    version: 1,
    repo: realRoot,
    repoName: path.basename(realRoot),
    slug,
    hash8,
    isGit: fp.isGit,
    branch: fp.branch,
    headSha: fp.headSha,
    structureFingerprint: fp.structureFingerprint,
    ...indexed,
    notes: evictOverflowNotes(existingNotes),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  if (persist !== false) {
    writeJsonAtomic(brainPath, brain);
  }
  return {
    ...brain,
    cacheHit: false,
  };
}

function sanitizeNoteText(rawText) {
  const collapsed = String(rawText || '').replace(/\s+/g, ' ').trim();
  const redacted = redactSecrets(collapsed);
  if (redacted.length <= MAX_NOTE_CHARS) return redacted;
  return `${redacted.slice(0, MAX_NOTE_CHARS - 3).trimEnd()}...`;
}

/**
 * Adds a secret-redacted, deduplicated, length-capped note to Repo Brain,
 * ignoring transient infrastructure errors and enforcing MAX_BRAIN_NOTES.
 */
export function addRepoBrainNote(repoRoot, { text, kind = 'pitfall', source = 'manual', dataDir = null } = {}) {
  const normKind = String(kind || 'pitfall').trim().toLowerCase();
  if (!VALID_NOTE_KINDS.has(normKind)) {
    throw new Error(`Invalid Repo Brain note kind "${kind}". Expected one of: ${[...VALID_NOTE_KINDS].join(', ')}`);
  }

  const { brainPath } = getRepoBrainPath(repoRoot, { dataDir });
  const brain = getRepoBrain(repoRoot, { dataDir, persist: true });
  const { cacheHit: _ignored, ...persistedBrain } = brain;

  const cleanText = sanitizeNoteText(text);
  if (!cleanText || cleanText.length < 8) {
    return { added: false, skipped: true, reason: 'too_short', brain: persistedBrain };
  }
  if (TRANSIENT_NOISE_RE.test(cleanText)) {
    return { added: false, skipped: true, reason: 'transient_noise', brain: persistedBrain };
  }

  const normKey = cleanText.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!normKey || normKey.length < 4) {
    return { added: false, skipped: true, reason: 'too_short', brain: persistedBrain };
  }

  const now = new Date().toISOString();
  const notes = [...(persistedBrain.notes || [])];
  const dupIdx = notes.findIndex((n) => n.normKey === normKey);

  if (dupIdx >= 0) {
    const prev = notes[dupIdx];
    const updatedNote = {
      ...prev,
      kind: (NOTE_KIND_RANK[normKind] || 0) >= (NOTE_KIND_RANK[prev.kind] || 0) ? normKind : prev.kind,
      text: cleanText,
      source: String(source || prev.source || 'manual').slice(0, 80),
      hits: (prev.hits || 1) + 1,
      updatedAt: now,
    };
    notes[dupIdx] = updatedNote;
    const nextBrain = { ...persistedBrain, notes, updatedAt: now };
    writeJsonAtomic(brainPath, nextBrain);
    return { added: true, deduplicated: true, note: updatedNote, brain: nextBrain };
  }

  const newNote = {
    id: `n_${crypto.createHash('sha1').update(`${normKey}:${now}:${Math.random()}`).digest('hex').slice(0, 8)}`,
    kind: normKind,
    text: cleanText,
    normKey,
    source: String(source || 'manual').slice(0, 80),
    hits: 1,
    createdAt: now,
    updatedAt: now,
  };
  const nextNotes = evictOverflowNotes([...notes, newNote], newNote.id);
  const nextBrain = { ...persistedBrain, notes: nextNotes, updatedAt: now };
  writeJsonAtomic(brainPath, nextBrain);
  return {
    added: true,
    deduplicated: false,
    evicted: notes.length + 1 > nextNotes.length,
    note: newNote,
    brain: nextBrain,
  };
}

export function removeRepoBrainNote(repoRoot, { noteId, dataDir = null } = {}) {
  const targetId = String(noteId || '').trim();
  if (!targetId) throw new Error('noteId is required.');
  const { brainPath } = getRepoBrainPath(repoRoot, { dataDir });
  const brain = getRepoBrain(repoRoot, { dataDir, persist: true });
  const { cacheHit: _ignored, ...persistedBrain } = brain;
  const before = persistedBrain.notes.length;
  const nextNotes = persistedBrain.notes.filter((n) => n.id !== targetId);
  if (nextNotes.length === before) {
    return { removed: false, brain: persistedBrain };
  }
  const nextBrain = { ...persistedBrain, notes: nextNotes, updatedAt: new Date().toISOString() };
  writeJsonAtomic(brainPath, nextBrain);
  return { removed: true, brain: nextBrain };
}

export function clearRepoBrainNotes(repoRoot, { dataDir = null } = {}) {
  const { brainPath } = getRepoBrainPath(repoRoot, { dataDir });
  const brain = getRepoBrain(repoRoot, { dataDir, persist: true });
  const { cacheHit: _ignored, ...persistedBrain } = brain;
  const cleared = persistedBrain.notes.length;
  const nextBrain = { ...persistedBrain, notes: [], updatedAt: new Date().toISOString() };
  writeJsonAtomic(brainPath, nextBrain);
  return { cleared, brain: nextBrain };
}

function stripMarkdownPrefix(line) {
  return String(line || '')
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
    .replace(/^\s*\*\*(?:Must|Should|Nice|Finding|Issue|Fixed|Bug)\*\*\s*:\s*/i, '')
    .trim();
}

function extractReviewPitfall(review) {
  const raw = String(review?.feedback || review?.summary || '').trim();
  if (!raw) return null;
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s+/.test(l) && !/^```/.test(l));

  const bullet = lines.find((l) => /^(?:[-*+]|\d+\.)\s+/.test(l) && stripMarkdownPrefix(l).length >= 12);
  const candidate = bullet ? stripMarkdownPrefix(bullet) : stripMarkdownPrefix(lines[0] || '');
  if (!candidate || candidate.length < 8) return null;
  const firstSentence = candidate.split(/(?<=[.!?])\s+(?=[A-Z0-9`])/)[0] || candidate;
  return firstSentence;
}

function extractAnaliseFixes(fixSummary) {
  const raw = String(fixSummary || '').trim();
  if (!raw) return [];
  const out = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    if (out.length >= 2) break;
    const cleaned = stripMarkdownPrefix(rawLine);
    if (!cleaned || cleaned.length < 12) continue;
    if (/\b(?:not[\s_-]+fixed|n[ãa]o\s+corrigido|all\s+tests\s+passed|0\s+findings)\b/i.test(cleaned)) {
      continue;
    }
    if (!/\b(?:fixed|corrigido)\b/i.test(cleaned)) continue;
    const mentionsConcreteTarget = /(?:[./\\_`():]|src|test|line\s+\d+)/i.test(cleaned);
    if (!mentionsConcreteTarget) continue;
    out.push(cleaned);
  }
  return out;
}

function classifyHarvestedLessonKind(text) {
  return QUALITY_BAR_LESSON_RE.test(String(text || '')) ? 'quality_bar' : 'pitfall';
}

/**
 * Automatically harvests concise, non-transient pitfall and quality_bar lessons from
 * `changes_requested` reviews and `/analise` `fixApplied` summaries.
 */
export function recordCycleLessonsInRepoBrain({ repo, cycleId = '', analise = null, review = null, dataDir = null } = {}) {
  if (!repo || !fs.existsSync(repo)) return { recorded: 0, notes: [] };
  const recordedNotes = [];

  if (review?.verdict === 'changes_requested') {
    const lesson = extractReviewPitfall(review);
    if (lesson) {
      const res = addRepoBrainNote(repo, {
        text: lesson,
        kind: classifyHarvestedLessonKind(lesson),
        source: cycleId || 'review',
        dataDir,
      });
      if (res.added && res.note) recordedNotes.push(res.note);
    }
  }

  if (analise?.fixApplied === true && analise?.fixSummary) {
    const fixes = extractAnaliseFixes(analise.fixSummary);
    const src = cycleId ? `${cycleId}:analise` : 'analise';
    for (const fixText of fixes) {
      const res = addRepoBrainNote(repo, {
        text: fixText,
        kind: classifyHarvestedLessonKind(fixText),
        source: src,
        dataDir,
      });
      if (res.added && res.note) recordedNotes.push(res.note);
    }
  }

  return { recorded: recordedNotes.length, notes: recordedNotes };
}

/**
 * Formats a compact, secret-redacted Repo Brain snapshot for Turn-0 prompt injection.
 */
export function buildRepoBrainPromptBlock({ repo, dataDir = null, maxChars = 1800, persist = Boolean(dataDir) } = {}) {
  if (!repo || maxChars < 160 || !fs.existsSync(repo)) return '';
  let brain;
  try {
    brain = getRepoBrain(repo, { dataDir, persist });
  } catch {
    return '';
  }

  const stackText = brain.stack?.length ? brain.stack.join(', ') : 'unknown';
  const gitText = brain.isGit ? brain.branch || (brain.headSha ? brain.headSha.slice(0, 7) : 'yes') : 'no';
  const tcText = brain.toolchain?.length ? ` | Toolchain: ${brain.toolchain.join(', ')}` : '';
  const lines = [`- Stack: ${stackText} | Git: ${gitText}${tcText}`];

  if (brain.modules?.length) {
    lines.push(`- Modules/Targets: ${brain.modules.join(', ')}`);
  }
  if (brain.entrypoints?.length) {
    lines.push(`- Key Entrypoints: ${brain.entrypoints.join(', ')}`);
  }
  const cmds = [...new Set([...(brain.testCommands || []), ...(brain.buildCommands || [])])];
  if (cmds.length) {
    lines.push(`- Build/Test: ${cmds.join(' ; ')}`);
  }

  const pitfallHeader = '- Known Repo Quality Bars, Pitfalls & Invariants:';
  const sortedNotes = sortNotesForDisplay(brain.notes || []);
  if (sortedNotes.length) {
    lines.push(pitfallHeader);
    for (const n of sortedNotes) {
      lines.push(`  - [${n.kind}] ${n.text}`);
    }
  }

  const raw = redactSecrets(lines.join('\n'));
  if (raw.length <= maxChars) return raw;

  const kept = [];
  let len = 0;
  for (const line of raw.split('\n')) {
    const add = (kept.length ? 1 : 0) + line.length;
    if (len + add > maxChars) {
      if (kept.length === 0) return raw.slice(0, maxChars);
      break;
    }
    kept.push(line);
    len += add;
  }
  if (kept[kept.length - 1] === pitfallHeader) {
    kept.pop();
  }
  return kept.join('\n');
}

/**
 * Formats a compact, secret-redacted Repo Brain summary suitable for Gemini Web
 * quick context injection and handoff packs.
 */
export function formatRepoBrainCompactSnippet(repoRoot, { dataDir = null, maxChars = 1400 } = {}) {
  const cap = Math.max(160, Math.min(4000, Number(maxChars) || 1400));
  return buildRepoBrainPromptBlock({ repo: repoRoot, dataDir, maxChars: cap, persist: Boolean(dataDir) });
}
