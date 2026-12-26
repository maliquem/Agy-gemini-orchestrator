import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getOrchestratorDataDir, resolveLiveAllowedRepos, stripBom } from './config.mjs';
import { readJsonSafe, writeJsonAtomic } from './store.mjs';
import { SECRET_FILE_RE, redactSecrets, resolveAllowedRepo } from './workspace.mjs';

const execFileAsync = promisify(execFile);

export const DRIVE_AUTH_FILENAME = 'gdrive-auth.json';
export const COLAB_JOBS_FILENAME = 'gdrive-colab-jobs.json';
export const DEFAULT_DRIVE_FOLDER = 'AGY-Colab';
export const DEFAULT_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
export const DEFAULT_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB (multiple of 256 KiB)
const DRIVE_CHUNK_GRANULARITY = 256 * 1024;
const TOKEN_REFRESH_SKEW_MS = 60_000;
const FOLDER_CACHE_TTL_MS = 5 * 60_000;
const FOLDER_CACHE_MAX = 512;
const DEFAULT_OAUTH_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_WATCH_POLL_MS = 15_000;
const MAX_UPLOAD_RETRIES = 3;
const MAX_ACTIVE_TRANSFERS = 24;
const MAX_COLAB_JOBS = 60;
const TRANSFER_PROGRESS_MIN_INTERVAL_MS = 180;

const DEFAULT_OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_API_BASE_URL = 'https://www.googleapis.com/drive/v3';
const DEFAULT_UPLOAD_BASE_URL = 'https://www.googleapis.com/upload/drive/v3';

const VALID_BACKENDS = new Set(['auto', 'api', 'local_fs', 'rclone']);
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const COLAB_MIME = 'application/vnd.google.colaboratory';
const EXTRA_SECRET_FILE_RE =
  /(?:^|[\\/])(?:[^\\/]*secret[^\\/]*|[^\\/]*credentials[^\\/]*\.json|gdrive-auth\.json|rclone\.conf)$/i;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/|\\\\\?\\|\\\\\.\\)/;
const SAFE_RCLONE_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FETCH_JSON_TIMEOUT_MS = 30_000;
const FETCH_TRANSFER_TIMEOUT_MS = 120_000;

let dlPartSeq = 0;

export function isSensitiveFilename(targetPath) {
  const raw = String(targetPath || '');
  if (!raw) return false;
  return SECRET_FILE_RE.test(raw) || EXTRA_SECRET_FILE_RE.test(raw);
}

export function redactDriveText(raw, extraSecrets = []) {
  let out = redactSecrets(String(raw ?? ''));
  out = out.replace(/\bya29\.[A-Za-z0-9._~+/-]{12,}/g, '[REDACTED]');
  out = out.replace(/\b1\/\/[A-Za-z0-9._~+/-]{12,}/g, '[REDACTED]');
  out = out.replace(/\bGOCSPX-[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  for (const secret of extraSecrets) {
    const s = String(secret || '').trim();
    if (s.length >= 6) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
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

function assertNotUncOrInvalidPath(rawPath) {
  const raw = String(rawPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Invalid local file path.');
  }
  if (UNC_OR_DEVICE_PATH_RE.test(raw)) {
    throw new Error('UNC and device paths are forbidden.');
  }
  return raw;
}

function checkAllSegmentsNotSecret(targetPath, repoRoot) {
  const rel = path.relative(repoRoot, targetPath);
  if (!rel || rel.startsWith('..')) {
    throw new Error('Path escaped allowed repository.');
  }
  if (isSensitiveFilename(rel)) {
    throw new Error(`Access to sensitive file "${path.basename(rel)}" is blocked.`);
  }
  for (const part of rel.split(/[\\/]+/).filter(Boolean)) {
    if (isSensitiveFilename(part)) {
      throw new Error(`Access to sensitive path segment "${part}" is blocked.`);
    }
  }
}

export function resolveSafeRepoReadPath(repoInput, localPath, allowedRepos) {
  const repoRoot = resolveAllowedRepo(repoInput, allowedRepos);
  const realRoot = fs.realpathSync(repoRoot);
  const raw = assertNotUncOrInvalidPath(localPath);
  const candidate = path.resolve(realRoot, raw);
  if (!isInsideRoot(candidate, realRoot)) {
    throw new Error('Path traversal outside allowed repository is forbidden.');
  }
  if (!fs.existsSync(candidate)) {
    throw new Error(`Local file not found: ${raw}`);
  }
  const lstat = fs.lstatSync(candidate);
  if (lstat.isSymbolicLink()) {
    throw new Error('Symbolic links are forbidden for Drive upload sources.');
  }
  const realTarget = fs.realpathSync(candidate);
  if (!isInsideRoot(realTarget, realRoot)) {
    throw new Error('Symlink escape outside allowed repository is forbidden.');
  }
  const st = fs.statSync(realTarget);
  if (!st.isFile()) {
    throw new Error(`Upload source is not a regular file: ${raw}`);
  }
  checkAllSegmentsNotSecret(realTarget, realRoot);
  return {
    repoRoot: realRoot,
    repoName: path.basename(realRoot),
    fullPath: realTarget,
    relPath: path.relative(realRoot, realTarget).replace(/\\/g, '/'),
    size: st.size,
  };
}

export function resolveSafeRepoWritePath(repoInput, localPath, allowedRepos) {
  const repoRoot = resolveAllowedRepo(repoInput, allowedRepos);
  const realRoot = fs.realpathSync(repoRoot);
  const raw = assertNotUncOrInvalidPath(localPath);
  const candidate = path.resolve(realRoot, raw);
  if (!isInsideRoot(candidate, realRoot)) {
    throw new Error('Path traversal outside allowed repository is forbidden.');
  }
  if (normForCompare(candidate) === normForCompare(realRoot)) {
    throw new Error('Destination path must point to a file inside the repository, not the repository root.');
  }
  checkAllSegmentsNotSecret(candidate, realRoot);

  // Walk up to the nearest existing ancestor and verify realpath confinement (blocks symlink parent escapes)
  let ancestor = path.dirname(candidate);
  while (ancestor && !fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!ancestor || !fs.existsSync(ancestor)) {
    throw new Error('Destination parent directory could not be verified.');
  }
  const realAncestor = fs.realpathSync(ancestor);
  if (!isInsideRoot(realAncestor, realRoot)) {
    throw new Error('Symlink ancestor escape outside allowed repository is forbidden.');
  }

  // If the target already exists, reject symbolic links and directories
  if (fs.existsSync(candidate)) {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      throw new Error('Symbolic links are forbidden as Drive download destinations.');
    }
    if (lstat.isDirectory()) {
      throw new Error(`Download destination is a directory, not a file: ${raw}`);
    }
    const realTarget = fs.realpathSync(candidate);
    if (!isInsideRoot(realTarget, realRoot)) {
      throw new Error('Symlink escape outside allowed repository is forbidden.');
    }
  }

  const relFromAncestor = path.relative(ancestor, candidate);
  const confinedDest = path.resolve(realAncestor, relFromAncestor);
  if (!isInsideRoot(confinedDest, realRoot)) {
    throw new Error('Confined destination escaped repository root.');
  }
  checkAllSegmentsNotSecret(confinedDest, realRoot);
  return {
    repoRoot: realRoot,
    repoName: path.basename(realRoot),
    fullPath: confinedDest,
    relPath: path.relative(realRoot, confinedDest).replace(/\\/g, '/'),
  };
}

export function normalizeDrivePath(rawPath) {
  const s = String(rawPath ?? '').trim().replace(/\\/g, '/');
  if (!s || s === '/') return '';
  const parts = s.split('/').filter((seg) => seg && seg !== '.');
  for (const seg of parts) {
    if (seg === '..' || seg.includes('\0')) {
      throw new Error(`Invalid Google Drive path: "${rawPath}"`);
    }
  }
  return parts.join('/');
}

export function escapeDriveQueryValue(val) {
  return String(val ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");
}

export function isNotebookItem(item) {
  if (!item || typeof item !== 'object') return false;
  const name = String(item.name || '').toLowerCase();
  const mime = String(item.mimeType || '').toLowerCase();
  return name.endsWith('.ipynb') || mime === COLAB_MIME;
}

export function annotateDriveItem(item) {
  const isNotebook = isNotebookItem(item);
  const id = item?.id ? String(item.id) : null;
  const isDriveId = Boolean(id && !id.includes('/') && !id.includes('\\'));
  return {
    id,
    name: String(item?.name || ''),
    mimeType: String(item?.mimeType || 'application/octet-stream'),
    size: item?.size !== undefined && item?.size !== null && item.size !== '' ? Number(item.size) : null,
    md5Checksum: item?.md5Checksum ? String(item.md5Checksum) : null,
    modifiedTime: item?.modifiedTime ? String(item.modifiedTime) : null,
    webViewLink: item?.webViewLink ? String(item.webViewLink) : null,
    isFolder: String(item?.mimeType || '') === DRIVE_FOLDER_MIME,
    isNotebook,
    ...(isNotebook && isDriveId ? { colabUrl: `https://colab.research.google.com/drive/${encodeURIComponent(id)}` } : {}),
  };
}

export function parseGoogleClientJson(clientJson) {
  if (!clientJson) return null;
  let obj = clientJson;
  if (typeof clientJson === 'string') {
    const trimmed = stripBom(clientJson).trim();
    if (!trimmed) return null;
    obj = JSON.parse(trimmed);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('clientJson must be a Google OAuth JSON object.');
  }
  const inner = obj.installed || obj.web || obj;
  const clientId = String(inner.client_id || inner.clientId || '').trim();
  const clientSecret = String(inner.client_secret || inner.clientSecret || '').trim();
  if (!clientId) {
    throw new Error('clientJson does not contain a valid client_id.');
  }
  return { clientId, clientSecret };
}

function getDefaultRcloneConfigPaths() {
  const out = [];
  if (process.env.RCLONE_CONFIG) out.push(path.resolve(process.env.RCLONE_CONFIG));
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    out.push(path.join(appData, 'rclone', 'rclone.conf'));
  }
  out.push(path.join(os.homedir(), '.config', 'rclone', 'rclone.conf'));
  return out;
}

export function parseRcloneIniForDrive(iniText) {
  const sections = [];
  let current = null;
  for (const rawLine of String(iniText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      current = { name: secMatch[1].trim(), kv: {} };
      sections.push(current);
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().toLowerCase();
    const v = line.slice(eq + 1).trim();
    current.kv[k] = v;
  }

  const driveSections = sections.filter((s) => String(s.kv.type || '').toLowerCase() === 'drive');
  if (driveSections.length === 0) return null;
  const chosen =
    driveSections.find((s) => s.name.toLowerCase() === 'gdrive') ||
    driveSections.find((s) => s.name.toLowerCase().includes('drive')) ||
    driveSections[0];

  let parsedToken = null;
  if (chosen.kv.token) {
    try {
      const t = JSON.parse(chosen.kv.token);
      if (t && typeof t === 'object') {
        const expMs = t.expiry ? Date.parse(t.expiry) : NaN;
        parsedToken = {
          accessToken: String(t.access_token || '').trim(),
          refreshToken: String(t.refresh_token || '').trim(),
          expiresAt: Number.isFinite(expMs) ? expMs : 0,
          tokenType: String(t.token_type || 'Bearer'),
        };
      }
    } catch {
      // ignore malformed token JSON
    }
  }

  return {
    remoteName: chosen.name,
    clientId: String(chosen.kv.client_id || '').trim(),
    clientSecret: String(chosen.kv.client_secret || '').trim(),
    tokens: parsedToken && (parsedToken.accessToken || parsedToken.refreshToken) ? parsedToken : null,
  };
}

export function discoverRcloneDriveConfig(candidatePaths = getDefaultRcloneConfigPaths()) {
  for (const p of candidatePaths) {
    try {
      if (!p || !fs.existsSync(p)) continue;
      const text = fs.readFileSync(p, 'utf8');
      const parsed = parseRcloneIniForDrive(text);
      if (parsed) return { ...parsed, configPath: p };
    } catch {
      // skip unreadable config
    }
  }
  return null;
}

async function defaultDetectLocalDriveCandidates() {
  const candidates = [];
  const home = os.homedir();
  const raw = [];
  if (process.platform === 'win32') {
    raw.push('G:\\Meu Drive', 'G:\\My Drive');
  }
  if (home) {
    raw.push(path.join(home, 'Meu Drive'), path.join(home, 'Google Drive'));
  }
  if (process.platform === 'win32') {
    for (let code = 68; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      if (letter === 'G') continue;
      raw.push(`${letter}:\\Meu Drive`, `${letter}:\\My Drive`);
    }
  }
  const seen = new Set();
  for (const p of raw) {
    const resolved = path.resolve(p);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await fs.promises.access(resolved, fs.constants.F_OK);
      candidates.push(resolved);
    } catch {
      // missing
    }
  }
  return candidates;
}

async function copyFileWithMd5Atomic(srcPath, destPath, { onProgress = null } = {}) {
  const st = await fs.promises.stat(srcPath);
  const totalBytes = st.size;
  const destDir = path.dirname(destPath);
  await fs.promises.mkdir(destDir, { recursive: true });
  const partPath = `${destPath}.agy-dl-${process.pid}-${++dlPartSeq}.part`;
  const hash = crypto.createHash('md5');
  const startMs = Date.now();
  let transferredBytes = 0;

  let readHandle = null;
  let writeHandle = null;
  try {
    readHandle = await fs.promises.open(srcPath, 'r');
    writeHandle = await fs.promises.open(partPath, 'w');
    const buf = Buffer.allocUnsafe(Math.min(Math.max(totalBytes, 1), 1024 * 1024));
    let lastEmit = 0;
    while (true) {
      const { bytesRead } = await readHandle.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      hash.update(slice);
      await writeHandle.write(slice);
      transferredBytes += bytesRead;
      const now = Date.now();
      if (onProgress && (now - lastEmit >= TRANSFER_PROGRESS_MIN_INTERVAL_MS || transferredBytes >= totalBytes)) {
        lastEmit = now;
        const elapsedSec = Math.max(0.001, (now - startMs) / 1000);
        onProgress({
          transferredBytes,
          totalBytes,
          pct: totalBytes > 0 ? Math.min(100, Math.round((transferredBytes / totalBytes) * 1000) / 10) : 100,
          bytesPerSec: Math.round(transferredBytes / elapsedSec),
        });
      }
    }
    await writeHandle.sync().catch(() => {});
    await writeHandle.close();
    writeHandle = null;
    await readHandle.close();
    readHandle = null;

    await atomicRenameFile(partPath, destPath);
    return {
      bytes: transferredBytes,
      md5Checksum: hash.digest('hex'),
    };
  } catch (err) {
    if (writeHandle) await writeHandle.close().catch(() => {});
    if (readHandle) await readHandle.close().catch(() => {});
    await fs.promises.rm(partPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function atomicRenameFile(srcPart, destPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.promises.rename(srcPart, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
          continue;
        }
        await fs.promises.copyFile(srcPart, destPath);
        await fs.promises.rm(srcPart, { force: true }).catch(() => {});
        return;
      }
      throw err;
    }
  }
  throw lastErr;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function base64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function normalizeChunkSize(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_UPLOAD_CHUNK_BYTES;
  const snapped = Math.floor(n / DRIVE_CHUNK_GRANULARITY) * DRIVE_CHUNK_GRANULARITY;
  return Math.max(DRIVE_CHUNK_GRANULARITY, snapped);
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function inferMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  switch (ext) {
    case '.zip':
      return 'application/zip';
    case '.json':
      return 'application/json';
    case '.ipynb':
      return COLAB_MIME;
    case '.txt':
    case '.md':
    case '.log':
      return 'text/plain';
    case '.csv':
      return 'text/csv';
    case '.tsv':
      return 'text/tab-separated-values';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.tar':
      return 'application/x-tar';
    case '.gz':
      return 'application/gzip';
    default:
      return 'application/octet-stream';
  }
}

function defaultAuthRecord() {
  return {
    version: 1,
    backend: 'auto',
    clientId: '',
    clientSecret: '',
    defaultFolder: DEFAULT_DRIVE_FOLDER,
    localDriveRoot: '',
    rcloneRemote: '',
    explicitlyDisconnected: false,
    tokens: null,
    account: null,
    storageQuota: null,
    updatedAt: null,
  };
}

function readFileStatKey(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return null;
  }
}

function parseOptionalNonNegNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function validateRcloneRemoteName(raw) {
  const clean = String(raw || '').trim().replace(/:+$/, '');
  if (!clean) return '';
  if (!SAFE_RCLONE_REMOTE_RE.test(clean)) {
    throw new Error(`Invalid rclone remote name "${raw}". Use alphanumeric, dot, underscore, or hyphen characters.`);
  }
  return clean;
}

export class ColabJobWatcher {
  constructor({
    dataDir = getOrchestratorDataDir(),
    driveService,
    pollIntervalMs = DEFAULT_WATCH_POLL_MS,
    onEvent = null,
  }) {
    this.dataDir = path.resolve(dataDir);
    this.jobsPath = path.join(this.dataDir, COLAB_JOBS_FILENAME);
    this.driveService = driveService;
    this.pollIntervalMs = Math.max(50, Number(pollIntervalMs) || DEFAULT_WATCH_POLL_MS);
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this._jobs = [];
    this._jobsStatKey = null;
    this._stability = new Map(); // jobId -> { size, modifiedTime, count }
    this._timer = null;
    this._pollInFlight = null;
    this._load();
    this._syncTimer();
  }

  _load() {
    this._jobsStatKey = readFileStatKey(this.jobsPath);
    const saved = readJsonSafe(this.jobsPath, null);
    if (saved && Array.isArray(saved.jobs)) {
      this._jobs = saved.jobs.slice(0, MAX_COLAB_JOBS).map((j) => ({
        ...j,
        status: j.status === 'downloading' ? 'watching' : j.status,
      }));
    } else {
      this._jobs = [];
    }
  }

  _reloadIfChanged() {
    const curKey = readFileStatKey(this.jobsPath);
    if (curKey === this._jobsStatKey) return false;
    this._load();
    this._syncTimer();
    return true;
  }

  _persist() {
    if (this._jobs.length > MAX_COLAB_JOBS) {
      this._jobs = this._jobs.slice(0, MAX_COLAB_JOBS);
    }
    writeJsonAtomic(this.jobsPath, { version: 1, jobs: this._jobs });
    this._jobsStatKey = readFileStatKey(this.jobsPath);
  }

  _emit(job, action = 'updated') {
    if (!this.onEvent) return;
    try {
      this.onEvent('colab_job', {
        action,
        job: { ...job },
        watchedJobs: this.listJobs(),
      });
    } catch {
      // non-fatal listener error
    }
  }

  hasActiveTimer() {
    return this._timer !== null;
  }

  _syncTimer() {
    const hasWatching = this._jobs.some((j) => j.status === 'watching');
    if (hasWatching && !this._timer) {
      this._timer = setInterval(() => {
        void this.pollOnce().catch(() => {});
      }, this.pollIntervalMs);
      this._timer.unref?.();
    } else if (!hasWatching && this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  listJobs() {
    this._reloadIfChanged();
    return this._jobs.map((j) => ({ ...j }));
  }

  getJob(jobId) {
    this._reloadIfChanged();
    const found = this._jobs.find((j) => j.id === jobId);
    return found ? { ...found } : null;
  }

  watchJob({
    repo,
    drivePath = '',
    fileId = '',
    localPath,
    notebookUrl = '',
    cycleId = '',
    minModifiedAfter = null,
    onlyNewer = false,
    autoDownload = true,
  }) {
    this._reloadIfChanged();
    const allowedRepos = this.driveService.getAllowedRepos();
    const dest = resolveSafeRepoWritePath(repo, localPath, allowedRepos);
    const cleanDrivePath = drivePath ? normalizeDrivePath(drivePath) : '';
    const cleanFileId = String(fileId || '').trim();
    if (!cleanDrivePath && !cleanFileId) {
      throw new Error('Either drive_path or file_id is required to watch a Colab job.');
    }

    const nowIso = new Date().toISOString();
    const effectiveMinModified = minModifiedAfter
      ? String(minModifiedAfter)
      : onlyNewer
        ? nowIso
        : null;

    const job = {
      id: `colab_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      repoName: dest.repoName,
      repoPath: dest.repoRoot,
      drivePath: cleanDrivePath,
      fileId: cleanFileId || null,
      localDestPath: dest.relPath,
      notebookUrl: String(notebookUrl || '').trim() || null,
      cycleId: String(cycleId || '').trim() || null,
      minModifiedAfter: effectiveMinModified,
      autoDownload: autoDownload !== false,
      status: 'watching',
      lastCheckedAt: null,
      completedAt: null,
      bytes: null,
      md5Checksum: null,
      error: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this._jobs.unshift(job);
    this._persist();
    this._syncTimer();
    this._emit(job, 'watching');
    return { ...job };
  }

  cancelJob(jobId) {
    this._reloadIfChanged();
    const id = String(jobId || '').trim();
    const job = this._jobs.find((j) => j.id === id);
    if (!job) {
      throw new Error(`Colab watch job not found: ${id}`);
    }
    if (job.status === 'completed' || job.status === 'cancelled') {
      return { ...job };
    }
    job.status = 'cancelled';
    job.updatedAt = new Date().toISOString();
    this._stability.delete(job.id);
    this._persist();
    this._syncTimer();
    this._emit(job, 'cancelled');
    return { ...job };
  }

  async pollOnce() {
    if (this._pollInFlight) return this._pollInFlight;
    this._pollInFlight = this._pollOnceInternal().finally(() => {
      this._pollInFlight = null;
      this._syncTimer();
    });
    return this._pollInFlight;
  }

  async _pollOnceInternal() {
    this._reloadIfChanged();
    const watching = this._jobs.filter((j) => j.status === 'watching');
    if (watching.length === 0) return [];
    const results = [];

    for (const job of watching) {
      if (job.status !== 'watching') continue;
      const checkedAt = new Date().toISOString();
      job.lastCheckedAt = checkedAt;
      job.updatedAt = checkedAt;

      let meta = null;
      try {
        meta = await this.driveService.getDriveItemMeta({
          fileId: job.fileId,
          drivePath: job.drivePath,
        });
      } catch (err) {
        job.error = this.driveService.redactError(err);
        this._persist();
        results.push({ id: job.id, status: job.status, ready: false, error: job.error });
        continue;
      }

      if (!meta || meta.isFolder || !Number.isFinite(Number(meta.size)) || Number(meta.size) <= 0) {
        this._stability.delete(job.id);
        this._persist();
        results.push({ id: job.id, status: job.status, ready: false });
        continue;
      }

      if (job.minModifiedAfter) {
        const minMs = Date.parse(job.minModifiedAfter);
        const modMs = Date.parse(meta.modifiedTime || '');
        if (Number.isFinite(minMs) && (!Number.isFinite(modMs) || modMs < minMs)) {
          this._stability.delete(job.id);
          this._persist();
          results.push({ id: job.id, status: job.status, ready: false, waitingForNewer: true });
          continue;
        }
      }

      // Stability check: Drive v3 provides md5Checksum once upload commits; for local_fs/other backends without md5Checksum,
      // require two consecutive matching (size, modifiedTime) observations before ingesting.
      let stable = Boolean(meta.md5Checksum && String(meta.md5Checksum).trim().length >= 16);
      if (!stable) {
        const prev = this._stability.get(job.id);
        if (prev && prev.size === Number(meta.size) && prev.modifiedTime === String(meta.modifiedTime || '')) {
          prev.count += 1;
          stable = prev.count >= 2;
        } else {
          this._stability.set(job.id, {
            size: Number(meta.size),
            modifiedTime: String(meta.modifiedTime || ''),
            count: 1,
          });
          stable = false;
        }
      }

      if (!stable) {
        this._persist();
        results.push({ id: job.id, status: job.status, ready: false, stabilizing: true });
        continue;
      }

      this._stability.delete(job.id);
      if (!job.autoDownload) {
        job.status = 'completed';
        job.fileId = meta.id || job.fileId;
        job.bytes = Number(meta.size);
        job.md5Checksum = meta.md5Checksum || null;
        job.completedAt = new Date().toISOString();
        job.updatedAt = job.completedAt;
        job.error = null;
        this._persist();
        this._emit(job, 'completed');
        results.push({ id: job.id, status: job.status, ready: true, downloaded: false });
        continue;
      }

      job.status = 'downloading';
      job.fileId = meta.id || job.fileId;
      job.error = null;
      job.updatedAt = new Date().toISOString();
      this._persist();
      this._emit(job, 'downloading');

      try {
        const dl = await this.driveService.downloadFromDrive({
          repo: job.repoPath || job.repoName,
          localPath: job.localDestPath,
          fileId: meta.id || job.fileId,
          drivePath: job.drivePath,
        });
        if (job.status === 'cancelled') {
          results.push({ id: job.id, status: 'cancelled', ready: true, downloaded: false });
          continue;
        }
        job.status = 'completed';
        job.fileId = dl.fileId || meta.id || job.fileId;
        job.bytes = dl.bytes;
        job.md5Checksum = dl.md5Checksum || null;
        job.completedAt = new Date().toISOString();
        job.updatedAt = job.completedAt;
        job.error = null;
        this._persist();
        this._emit(job, 'completed');
        results.push({ id: job.id, status: job.status, ready: true, downloaded: true, bytes: dl.bytes });
      } catch (err) {
        if (job.status !== 'cancelled') {
          job.status = 'failed';
          job.error = this.driveService.redactError(err);
          job.updatedAt = new Date().toISOString();
          this._persist();
          this._emit(job, 'failed');
        }
        results.push({ id: job.id, status: job.status, ready: true, error: job.error });
      }
    }

    return results;
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

export class DriveService {
  constructor({
    dataDir = getOrchestratorDataDir(),
    config = null,
    onEvent = null,
    fetchFn = globalThis.fetch,
    detectDriveCandidatesFn = defaultDetectLocalDriveCandidates,
    rcloneConfigPaths = null,
    execFileFn = execFileAsync,
    oauthAuthUrl = process.env.AGY_GDRIVE_OAUTH_AUTH_URL || DEFAULT_OAUTH_AUTH_URL,
    oauthTokenUrl = process.env.AGY_GDRIVE_OAUTH_TOKEN_URL || DEFAULT_OAUTH_TOKEN_URL,
    apiBaseUrl = process.env.AGY_GDRIVE_API_BASE_URL || DEFAULT_API_BASE_URL,
    uploadBaseUrl = process.env.AGY_GDRIVE_UPLOAD_BASE_URL || DEFAULT_UPLOAD_BASE_URL,
    uploadChunkBytes = DEFAULT_UPLOAD_CHUNK_BYTES,
    retryBaseDelayMs = 250,
    watchPollIntervalMs = DEFAULT_WATCH_POLL_MS,
    allowEnvFallback = true,
  } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.authPath = path.join(this.dataDir, DRIVE_AUTH_FILENAME);
    this.config = config;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.fetchFn = fetchFn;
    this.detectDriveCandidatesFn = detectDriveCandidatesFn;
    this.rcloneConfigPaths = rcloneConfigPaths;
    this.execFileFn = execFileFn;
    this.oauthAuthUrl = String(oauthAuthUrl).replace(/\/+$/, '');
    this.oauthTokenUrl = String(oauthTokenUrl).replace(/\/+$/, '');
    this.apiBaseUrl = String(apiBaseUrl).replace(/\/+$/, '');
    this.uploadBaseUrl = String(uploadBaseUrl).replace(/\/+$/, '');
    this.uploadChunkBytes = normalizeChunkSize(uploadChunkBytes);
    this.retryBaseDelayMs = Math.max(1, Number(retryBaseDelayMs) || 250);
    this.allowEnvFallback = allowEnvFallback !== false;

    this._folderCache = new Map(); // `${parentId}\0${name}` -> { id, expiresAt }
    this._folderCreateLocks = new Map(); // `${parentId}\0${name}` -> Promise<string>
    this._refreshInFlight = null;
    this._pendingOAuth = null; // { server, timer, cancel }
    this._activeTransfers = new Map(); // transferId -> transferInfo
    this._cachedLocalDriveRoot = null;
    this._localDriveRootVerified = false;
    this._cachedRcloneAvailable = null;
    this._authStatKey = null;

    this._auth = this._loadAuth();
    this.watcher = new ColabJobWatcher({
      dataDir: this.dataDir,
      driveService: this,
      pollIntervalMs: watchPollIntervalMs,
      onEvent: (type, data) => this._emitEvent(type, data),
    });
  }

  getAllowedRepos() {
    return resolveLiveAllowedRepos(this.config || {});
  }

  _secretValues() {
    const vals = [];
    if (this._auth?.clientSecret) vals.push(this._auth.clientSecret);
    if (this._auth?.tokens?.accessToken) vals.push(this._auth.tokens.accessToken);
    if (this._auth?.tokens?.refreshToken) vals.push(this._auth.tokens.refreshToken);
    if (this.allowEnvFallback && process.env.AGY_GDRIVE_CLIENT_SECRET) {
      vals.push(process.env.AGY_GDRIVE_CLIENT_SECRET);
    }
    return vals;
  }

  redactError(err) {
    const msg = err instanceof Error ? err.message : String(err ?? 'Unknown Drive error');
    return redactDriveText(msg, this._secretValues());
  }

  _emitEvent(type, data) {
    if (!this.onEvent) return;
    try {
      this.onEvent(type, data);
    } catch {
      // non-fatal event listener error
    }
  }

  _loadAuth() {
    const base = defaultAuthRecord();
    this._authStatKey = readFileStatKey(this.authPath);
    const saved = readJsonSafe(this.authPath, null);
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      const merged = {
        ...base,
        ...saved,
        backend: VALID_BACKENDS.has(saved.backend) ? saved.backend : 'auto',
        defaultFolder: normalizeDrivePath(saved.defaultFolder || DEFAULT_DRIVE_FOLDER) || DEFAULT_DRIVE_FOLDER,
      };
      if (merged.rcloneRemote) {
        try {
          merged.rcloneRemote = validateRcloneRemoteName(merged.rcloneRemote);
        } catch {
          merged.rcloneRemote = '';
        }
      }
      return merged;
    }

    // Opportunistically import rclone.conf drive section when no explicit gdrive-auth.json exists
    const rclonePaths = this.rcloneConfigPaths ?? getDefaultRcloneConfigPaths();
    const rclone = discoverRcloneDriveConfig(rclonePaths);
    if (rclone) {
      try {
        base.rcloneRemote = validateRcloneRemoteName(rclone.remoteName || '');
      } catch {
        base.rcloneRemote = '';
      }
      if (rclone.clientId) base.clientId = rclone.clientId;
      if (rclone.clientSecret) base.clientSecret = rclone.clientSecret;
      if (rclone.tokens) base.tokens = rclone.tokens;
    }
    return base;
  }

  _reloadAuthIfChanged() {
    const curKey = readFileStatKey(this.authPath);
    if (curKey === this._authStatKey) return false;
    this._auth = this._loadAuth();
    this._cachedLocalDriveRoot = null;
    this._localDriveRootVerified = false;
    this._clearFolderCache();
    return true;
  }

  _saveAuth() {
    this._auth.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.authPath, this._auth, { mode: 0o600 });
    this._authStatKey = readFileStatKey(this.authPath);
  }

  async _fetchWithTimeout(url, init = {}, timeoutMs = FETCH_JSON_TIMEOUT_MS) {
    const ms = Math.max(500, Number(timeoutMs) || FETCH_JSON_TIMEOUT_MS);
    const timeoutSig = AbortSignal.timeout(ms);
    const signal =
      init?.signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([init.signal, timeoutSig])
        : init?.signal || timeoutSig;
    return this.fetchFn(url, { ...init, signal });
  }

  _getEffectiveClientCredentials() {
    const envId = this.allowEnvFallback ? String(process.env.AGY_GDRIVE_CLIENT_ID || '').trim() : '';
    const envSecret = this.allowEnvFallback ? String(process.env.AGY_GDRIVE_CLIENT_SECRET || '').trim() : '';
    const clientId = String(this._auth.clientId || envId || '').trim();
    const clientSecret = String(this._auth.clientSecret || envSecret || '').trim();
    return { clientId, clientSecret };
  }

  _hasApiTokens() {
    return Boolean(this._auth?.tokens?.accessToken || this._auth?.tokens?.refreshToken);
  }

  _clearFolderCache() {
    this._folderCache.clear();
  }

  configureDrive({
    clientId,
    clientSecret,
    clientJson,
    defaultFolder,
    localDriveRoot,
    rcloneRemote,
    backend,
  } = {}) {
    this._reloadAuthIfChanged();
    if (clientJson !== undefined && clientJson !== null && String(clientJson).trim() !== '') {
      const parsed = parseGoogleClientJson(clientJson);
      if (parsed) {
        this._auth.clientId = parsed.clientId;
        if (parsed.clientSecret) this._auth.clientSecret = parsed.clientSecret;
      }
    }
    if (clientId !== undefined) {
      this._auth.clientId = String(clientId || '').trim();
    }
    if (clientSecret !== undefined) {
      this._auth.clientSecret = String(clientSecret || '').trim();
    }
    if (defaultFolder !== undefined) {
      const norm = normalizeDrivePath(defaultFolder);
      this._auth.defaultFolder = norm || DEFAULT_DRIVE_FOLDER;
    }
    if (localDriveRoot !== undefined) {
      const rawRoot = String(localDriveRoot || '').trim();
      if (rawRoot) {
        if (UNC_OR_DEVICE_PATH_RE.test(rawRoot) || rawRoot.includes('\0')) {
          throw new Error('Invalid localDriveRoot path.');
        }
        this._auth.localDriveRoot = path.resolve(rawRoot);
        this._localDriveRootVerified = true;
      } else {
        this._auth.localDriveRoot = '';
        this._localDriveRootVerified = false;
      }
      this._cachedLocalDriveRoot = null;
    }
    if (rcloneRemote !== undefined) {
      this._auth.rcloneRemote = validateRcloneRemoteName(rcloneRemote);
    }
    if (backend !== undefined) {
      const normBackend = String(backend || 'auto').trim().toLowerCase();
      if (!VALID_BACKENDS.has(normBackend)) {
        throw new Error(`Invalid Drive backend "${backend}". Use auto, api, local_fs, or rclone.`);
      }
      this._auth.backend = normBackend;
    }
    this._auth.explicitlyDisconnected = false;
    this._clearFolderCache();
    this._saveAuth();
    this._emitEvent('drive_auth', {
      event: 'configured',
      driveStatus: this.getStatusSummary(),
    });
    return this.getStatusSummary();
  }

  disconnectDrive() {
    this._reloadAuthIfChanged();
    this.cancelPendingOAuth();
    this._auth.tokens = null;
    this._auth.account = null;
    this._auth.storageQuota = null;
    this._auth.explicitlyDisconnected = true;
    this._clearFolderCache();
    this._saveAuth();
    const summary = this.getStatusSummary();
    this._emitEvent('drive_auth', {
      event: 'disconnected',
      driveStatus: summary,
    });
    return summary;
  }

  cancelPendingOAuth() {
    if (!this._pendingOAuth) return;
    const pending = this._pendingOAuth;
    this._pendingOAuth = null;
    try {
      pending.cancel();
    } catch {
      // ignore cleanup errors
    }
  }

  async _resolveLocalDriveRoot() {
    if (this._auth.localDriveRoot) {
      try {
        await fs.promises.access(this._auth.localDriveRoot, fs.constants.F_OK);
        this._cachedLocalDriveRoot = this._auth.localDriveRoot;
        this._localDriveRootVerified = true;
        return this._auth.localDriveRoot;
      } catch {
        this._localDriveRootVerified = false;
        return null;
      }
    }
    try {
      let timer;
      const candidates = await Promise.race([
        Promise.resolve().then(() => this.detectDriveCandidatesFn()),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve([]), 1500);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
      if (Array.isArray(candidates) && candidates.length > 0) {
        this._cachedLocalDriveRoot = path.resolve(candidates[0]);
        this._localDriveRootVerified = true;
        return this._cachedLocalDriveRoot;
      }
    } catch {
      // ignore detection error
    }
    this._cachedLocalDriveRoot = null;
    this._localDriveRootVerified = false;
    return null;
  }

  async _resolveRcloneRemote() {
    let remote = '';
    try {
      remote = validateRcloneRemoteName(this._auth.rcloneRemote || '');
    } catch {
      remote = '';
    }
    if (!remote) {
      const rclonePaths = this.rcloneConfigPaths ?? getDefaultRcloneConfigPaths();
      const found = discoverRcloneDriveConfig(rclonePaths);
      if (found?.remoteName) {
        try {
          remote = validateRcloneRemoteName(found.remoteName);
        } catch {
          remote = '';
        }
      }
    }
    if (!remote) return null;
    if (this._cachedRcloneAvailable === null) {
      try {
        await this.execFileFn('rclone', ['version'], { windowsHide: true, timeout: 4_000 });
        this._cachedRcloneAvailable = true;
      } catch {
        this._cachedRcloneAvailable = false;
      }
    }
    return this._cachedRcloneAvailable ? remote : null;
  }

  async resolveActiveBackend() {
    this._reloadAuthIfChanged();
    if (this._auth.explicitlyDisconnected && !this._hasApiTokens()) {
      return { backend: 'api', connected: false };
    }
    const requested = this._auth.backend || 'auto';
    if (requested === 'api') {
      return { backend: 'api', connected: this._hasApiTokens() };
    }
    if (requested === 'local_fs') {
      const localRoot = await this._resolveLocalDriveRoot();
      return { backend: 'local_fs', connected: Boolean(localRoot), localDriveRoot: localRoot };
    }
    if (requested === 'rclone') {
      const remote = await this._resolveRcloneRemote();
      return { backend: 'rclone', connected: Boolean(remote), rcloneRemote: remote };
    }

    // auto resolution: API -> local_fs -> rclone -> api (disconnected)
    if (this._hasApiTokens()) {
      return { backend: 'api', connected: true };
    }
    const localRoot = await this._resolveLocalDriveRoot();
    if (localRoot) {
      return { backend: 'local_fs', connected: true, localDriveRoot: localRoot };
    }
    const remote = await this._resolveRcloneRemote();
    if (remote) {
      return { backend: 'rclone', connected: true, rcloneRemote: remote };
    }
    return { backend: 'api', connected: false };
  }

  getStatusSummary({ detectedLocalDriveRoot = null } = {}) {
    this._reloadAuthIfChanged();
    const creds = this._getEffectiveClientCredentials();
    const hasApi = this._hasApiTokens();
    if (detectedLocalDriveRoot && !this._auth.localDriveRoot) {
      this._cachedLocalDriveRoot = path.resolve(detectedLocalDriveRoot);
      this._localDriveRootVerified = true;
    }
    const localRoot = this._auth.localDriveRoot || this._cachedLocalDriveRoot || null;
    const localRootReady = Boolean(localRoot && (this._localDriveRootVerified || Boolean(this._auth.localDriveRoot)));
    const requested = this._auth.backend || 'auto';
    let backend = requested;
    let connected = false;

    if (this._auth.explicitlyDisconnected && !hasApi) {
      backend = 'api';
      connected = false;
    } else if (requested === 'api') {
      backend = 'api';
      connected = hasApi;
    } else if (requested === 'local_fs') {
      backend = 'local_fs';
      connected = localRootReady;
    } else if (requested === 'rclone') {
      backend = 'rclone';
      connected = Boolean(this._auth.rcloneRemote && this._cachedRcloneAvailable !== false);
    } else {
      if (hasApi) {
        backend = 'api';
        connected = true;
      } else if (localRootReady) {
        backend = 'local_fs';
        connected = true;
      } else if (this._auth.rcloneRemote && this._cachedRcloneAvailable === true) {
        backend = 'rclone';
        connected = true;
      } else {
        backend = 'api';
        connected = false;
      }
    }

    const quota = this._auth.storageQuota || {};
    return {
      connected,
      backend,
      configuredBackend: requested,
      accountEmail: this._auth.account?.email || null,
      accountDisplayName: this._auth.account?.displayName || null,
      defaultFolder: this._auth.defaultFolder || DEFAULT_DRIVE_FOLDER,
      storageUsedBytes: parseOptionalNonNegNumber(quota.usage),
      storageLimitBytes: parseOptionalNonNegNumber(quota.limit),
      oauthConfigured: Boolean(creds.clientId),
      localDriveRoot: localRoot,
      rcloneRemote: this._auth.rcloneRemote || null,
      activeTransfers: [...this._activeTransfers.values()],
      watchedJobs: this.watcher.listJobs(),
    };
  }

  async getStatus() {
    const resolved = await this.resolveActiveBackend();
    const summary = this.getStatusSummary();
    return {
      ...summary,
      connected: resolved.connected,
      backend: resolved.backend,
      localDriveRoot: resolved.localDriveRoot || summary.localDriveRoot,
      rcloneRemote: resolved.rcloneRemote || summary.rcloneRemote,
    };
  }

  async startDriveOAuthFlow({ timeoutMs = DEFAULT_OAUTH_TIMEOUT_MS } = {}) {
    this._reloadAuthIfChanged();
    const { clientId, clientSecret } = this._getEffectiveClientCredentials();
    if (!clientId) {
      throw new Error(
        'Google Drive OAuth Client ID is not configured. Configure clientId/clientJson first or set AGY_GDRIVE_CLIENT_ID.',
      );
    }

    this.cancelPendingOAuth();

    const codeVerifier = base64Url(crypto.randomBytes(32));
    const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
    const state = base64Url(crypto.randomBytes(24));
    const effectiveTimeoutMs = Math.max(1_000, Number(timeoutMs) || DEFAULT_OAUTH_TIMEOUT_MS);

    let settled = false;
    let exchangeStarted = false;
    let resolveCompletion;
    let rejectCompletion;
    const completionPromise = new Promise((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });

    let redirectUri = '';
    const finish = (err, value, { forceCloseNow = false } = {}) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (this._pendingOAuth?.server === callbackServer) {
        this._pendingOAuth = null;
      }
      try {
        callbackServer.close();
        callbackServer.closeIdleConnections?.();
        if (forceCloseNow) {
          callbackServer.closeAllConnections?.();
        } else {
          const closeTimer = setTimeout(() => {
            try {
              callbackServer.closeAllConnections?.();
            } catch {
              // ignore
            }
          }, 500);
          closeTimer.unref?.();
        }
      } catch {
        // ignore close errors
      }
      if (err) {
        const cleanErr = new Error(this.redactError(err));
        this._emitEvent('drive_auth', {
          event: 'error',
          error: cleanErr.message,
          driveStatus: this.getStatusSummary(),
        });
        rejectCompletion(cleanErr);
      } else {
        this._emitEvent('drive_auth', {
          event: 'connected',
          driveStatus: value,
        });
        resolveCompletion(value);
      }
    };

    const callbackServer = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method !== 'GET' || reqUrl.pathname !== '/oauth2callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
          res.end('Not found');
          return;
        }

        if (exchangeStarted || settled) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
          res.end('<!doctype html><html><body><h2>Authorization already received.</h2><p>You may close this tab.</p></body></html>');
          return;
        }

        const returnedState = String(reqUrl.searchParams.get('state') || '');
        const returnedError = String(reqUrl.searchParams.get('error') || '');
        const code = String(reqUrl.searchParams.get('code') || '');

        if (!returnedState || !timingSafeEqualStr(returnedState, state)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
          res.end(
            '<!doctype html><html><body><h2>OAuth state mismatch.</h2><p>You may close this tab.</p></body></html>',
            () => finish(new Error('Google OAuth callback state mismatch.')),
          );
          return;
        }
        if (returnedError) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
          res.end(
            `<!doctype html><html><body><h2>Google Drive authorization denied</h2><p>${escapeHtml(returnedError)}</p></body></html>`,
            () => finish(new Error(`Google OAuth authorization failed: ${returnedError}`)),
          );
          return;
        }
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
          res.end('<!doctype html><html><body><h2>Missing authorization code.</h2></body></html>', () =>
            finish(new Error('Google OAuth callback missing authorization code.')),
          );
          return;
        }

        exchangeStarted = true;

        const tokenParams = new URLSearchParams({
          code,
          client_id: clientId,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          code_verifier: codeVerifier,
        });
        if (clientSecret) {
          tokenParams.set('client_secret', clientSecret);
        }

        const tokenResp = await this._fetchWithTimeout(
          this.oauthTokenUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: tokenParams.toString(),
          },
          FETCH_JSON_TIMEOUT_MS,
        );
        const tokenData = await tokenResp.json().catch(() => ({}));
        if (!tokenResp.ok || !tokenData.access_token) {
          const detail = tokenData.error_description || tokenData.error || `HTTP ${tokenResp.status}`;
          res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
          res.end(
            '<!doctype html><html><body><h2>Token exchange failed.</h2><p>Return to AGY Desktop.</p></body></html>',
            () => finish(new Error(`Google OAuth token exchange failed: ${detail}`)),
          );
          return;
        }

        const expiresIn = Math.max(60, Number(tokenData.expires_in) || 3600);
        this._reloadAuthIfChanged();
        this._auth.tokens = {
          accessToken: String(tokenData.access_token),
          refreshToken: String(tokenData.refresh_token || this._auth.tokens?.refreshToken || ''),
          expiresAt: Date.now() + expiresIn * 1000,
          tokenType: String(tokenData.token_type || 'Bearer'),
          scope: String(tokenData.scope || DEFAULT_DRIVE_SCOPE),
        };
        this._auth.explicitlyDisconnected = false;

        // Fetch account email & quota
        try {
          const aboutResp = await this._fetchWithTimeout(
            `${this.apiBaseUrl}/about?fields=user(emailAddress,displayName),storageQuota(limit,usage)`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${this._auth.tokens.accessToken}` },
            },
            FETCH_JSON_TIMEOUT_MS,
          );
          if (aboutResp.ok) {
            const about = await aboutResp.json().catch(() => ({}));
            this._auth.account = {
              email: about?.user?.emailAddress ? String(about.user.emailAddress) : null,
              displayName: about?.user?.displayName ? String(about.user.displayName) : null,
            };
            this._auth.storageQuota = {
              limit: parseOptionalNonNegNumber(about?.storageQuota?.limit),
              usage: parseOptionalNonNegNumber(about?.storageQuota?.usage),
            };
          }
        } catch {
          // non-fatal; tokens are still valid
        }

        this._clearFolderCache();
        this._saveAuth();

        const summary = this.getStatusSummary();
        const emailDisplay = escapeHtml(this._auth.account?.email || 'Google Drive');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'close',
        });
        res.end(
          `<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:24px;"><h2>Google Drive conectado!</h2><p>Conta: ${emailDisplay}</p><p>Você pode fechar esta aba e voltar ao AGY Desktop.</p><script>try{window.close();}catch(e){}</script></body></html>`,
          () => finish(null, summary),
        );
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
          res.end('Internal OAuth callback error', () => finish(err));
        } else {
          finish(err);
        }
      }
    });

    await new Promise((resolve, reject) => {
      callbackServer.once('error', reject);
      callbackServer.listen(0, '127.0.0.1', resolve);
    });
    callbackServer.unref();

    const addr = callbackServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    redirectUri = `http://127.0.0.1:${port}/oauth2callback`;

    const authParams = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: DEFAULT_DRIVE_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
    });
    const authUrl = `${this.oauthAuthUrl}?${authParams.toString()}`;

    let timer = setTimeout(() => {
      finish(new Error('Google Drive OAuth timed out waiting for browser authorization.'), undefined, {
        forceCloseNow: true,
      });
    }, effectiveTimeoutMs);
    timer.unref?.();

    const cancel = () => {
      finish(new Error('Google Drive OAuth flow cancelled.'), undefined, { forceCloseNow: true });
    };

    this._pendingOAuth = { server: callbackServer, timer, cancel };

    return {
      ok: true,
      authUrl,
      redirectUri,
      state,
      expiresInSec: Math.round(effectiveTimeoutMs / 1000),
      completionPromise,
      cancel,
    };
  }

  async getValidAccessToken({ forceRefresh = false } = {}) {
    this._reloadAuthIfChanged();
    const tokens = this._auth.tokens;
    if (!tokens || (!tokens.accessToken && !tokens.refreshToken)) {
      throw new Error('Google Drive is not authenticated. Run OAuth authentication first.');
    }
    const expiresAt = Number(tokens.expiresAt) || 0;
    const needsRefresh =
      forceRefresh ||
      !tokens.accessToken ||
      (expiresAt > 0 && expiresAt - Date.now() <= TOKEN_REFRESH_SKEW_MS);

    if (!needsRefresh) {
      return tokens.accessToken;
    }
    if (!tokens.refreshToken) {
      if (tokens.accessToken && !forceRefresh) return tokens.accessToken;
      throw new Error('Google Drive access token expired and no refresh_token is available. Re-authenticate.');
    }

    if (this._refreshInFlight) {
      return this._refreshInFlight;
    }

    this._refreshInFlight = (async () => {
      const { clientId, clientSecret } = this._getEffectiveClientCredentials();
      if (!clientId) {
        throw new Error('Cannot refresh Google Drive token without clientId.');
      }
      const params = new URLSearchParams({
        client_id: clientId,
        refresh_token: tokens.refreshToken,
        grant_type: 'refresh_token',
      });
      if (clientSecret) {
        params.set('client_secret', clientSecret);
      }
      const resp = await this._fetchWithTimeout(
        this.oauthTokenUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
        },
        FETCH_JSON_TIMEOUT_MS,
      );
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.access_token) {
        const detail = data.error_description || data.error || `HTTP ${resp.status}`;
        throw new Error(this.redactError(`Google Drive token refresh failed: ${detail}`));
      }
      const expiresIn = Math.max(60, Number(data.expires_in) || 3600);
      this._auth.tokens = {
        ...this._auth.tokens,
        accessToken: String(data.access_token),
        refreshToken: String(data.refresh_token || tokens.refreshToken),
        expiresAt: Date.now() + expiresIn * 1000,
        tokenType: String(data.token_type || tokens.tokenType || 'Bearer'),
      };
      this._saveAuth();
      return this._auth.tokens.accessToken;
    })().finally(() => {
      this._refreshInFlight = null;
    });

    return this._refreshInFlight;
  }

  async _apiFetch(url, init = {}, { retryOn401 = true, timeoutMs = FETCH_JSON_TIMEOUT_MS } = {}) {
    const token = await this.getValidAccessToken();
    const headers = {
      ...(init.headers || {}),
      Authorization: `Bearer ${token}`,
    };
    const resp = await this._fetchWithTimeout(url, { ...init, headers }, timeoutMs);
    if (resp.status === 401 && retryOn401 && this._auth.tokens?.refreshToken) {
      await resp.body?.cancel?.().catch(() => {});
      const freshToken = await this.getValidAccessToken({ forceRefresh: true });
      return this._fetchWithTimeout(
        url,
        {
          ...init,
          headers: {
            ...(init.headers || {}),
            Authorization: `Bearer ${freshToken}`,
          },
        },
        timeoutMs,
      );
    }
    return resp;
  }

  async _readApiError(resp, prefix) {
    const text = await resp.text().catch(() => '');
    let msg = text;
    try {
      const parsed = JSON.parse(text);
      msg = parsed?.error?.message || parsed?.error_description || parsed?.error || text;
    } catch {
      // keep raw text
    }
    return new Error(this.redactError(`${prefix} (HTTP ${resp.status}): ${String(msg || '').slice(0, 260)}`));
  }

  _cacheFolderId(parentId, segmentName, folderId) {
    const key = `${parentId}\0${segmentName}`;
    if (this._folderCache.size >= FOLDER_CACHE_MAX && !this._folderCache.has(key)) {
      const oldest = this._folderCache.keys().next().value;
      if (oldest !== undefined) this._folderCache.delete(oldest);
    }
    this._folderCache.set(key, { id: folderId, expiresAt: Date.now() + FOLDER_CACHE_TTL_MS });
  }

  _getCachedFolderId(parentId, segmentName) {
    const key = `${parentId}\0${segmentName}`;
    const entry = this._folderCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this._folderCache.delete(key);
      return null;
    }
    return entry.id;
  }

  async _findOrCreateSingleFolder(parentId, segmentName, { createIfMissing = false } = {}) {
    const cached = this._getCachedFolderId(parentId, segmentName);
    if (cached) return cached;

    const lockKey = `${parentId}\0${segmentName}`;
    if (this._folderCreateLocks.has(lockKey)) {
      const lockedId = await this._folderCreateLocks.get(lockKey);
      if (lockedId || !createIfMissing) return lockedId;
    }

    const work = (async () => {
      const again = this._getCachedFolderId(parentId, segmentName);
      if (again) return again;

      const q = `name = '${escapeDriveQueryValue(segmentName)}' and '${escapeDriveQueryValue(parentId)}' in parents and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`;
      const params = new URLSearchParams({
        q,
        fields: 'files(id,name)',
        pageSize: '2',
        spaces: 'drive',
      });
      const resp = await this._apiFetch(`${this.apiBaseUrl}/files?${params.toString()}`, { method: 'GET' });
      if (!resp.ok) {
        throw await this._readApiError(resp, 'Drive folder lookup failed');
      }
      const data = await resp.json();
      const existing = Array.isArray(data?.files) && data.files.length > 0 ? data.files[0] : null;
      if (existing?.id) {
        this._cacheFolderId(parentId, segmentName, existing.id);
        return existing.id;
      }

      if (!createIfMissing) return null;

      const createResp = await this._apiFetch(`${this.apiBaseUrl}/files?fields=id,name`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          name: segmentName,
          mimeType: DRIVE_FOLDER_MIME,
          parents: [parentId],
        }),
      });
      if (!createResp.ok) {
        throw await this._readApiError(createResp, `Failed creating Drive folder "${segmentName}"`);
      }
      const created = await createResp.json();
      if (!created?.id) {
        throw new Error(`Drive API did not return an ID for folder "${segmentName}".`);
      }
      this._cacheFolderId(parentId, segmentName, created.id);
      return created.id;
    })();

    this._folderCreateLocks.set(lockKey, work);
    try {
      return await work;
    } finally {
      if (this._folderCreateLocks.get(lockKey) === work) {
        this._folderCreateLocks.delete(lockKey);
      }
    }
  }

  async resolveDriveFolderPath(folderPath, { createIfMissing = false } = {}) {
    const norm = normalizeDrivePath(folderPath);
    if (!norm) return 'root';
    const segments = norm.split('/');
    let parentId = 'root';
    for (const seg of segments) {
      const nextId = await this._findOrCreateSingleFolder(parentId, seg, { createIfMissing });
      if (!nextId) return null;
      parentId = nextId;
    }
    return parentId;
  }

  async resolveDriveItemByPath(drivePath) {
    const norm = normalizeDrivePath(drivePath);
    if (!norm) return null;
    const segments = norm.split('/');
    const fileName = segments.pop();
    const folderPath = segments.join('/');
    const parentId = await this.resolveDriveFolderPath(folderPath, { createIfMissing: false });
    if (!parentId) return null;

    const q = `name = '${escapeDriveQueryValue(fileName)}' and '${escapeDriveQueryValue(parentId)}' in parents and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: 'files(id,name,size,md5Checksum,modifiedTime,mimeType,webViewLink)',
      orderBy: 'modifiedTime desc',
      pageSize: '5',
      spaces: 'drive',
    });
    const resp = await this._apiFetch(`${this.apiBaseUrl}/files?${params.toString()}`, { method: 'GET' });
    if (!resp.ok) {
      throw await this._readApiError(resp, 'Drive item lookup failed');
    }
    const data = await resp.json();
    const files = Array.isArray(data?.files) ? data.files : [];
    const exact = files.find((f) => f.mimeType !== DRIVE_FOLDER_MIME) || files[0] || null;
    return exact ? annotateDriveItem(exact) : null;
  }

  _trackTransferStart(info) {
    const transferId = `tr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const entry = {
      transferId,
      direction: info.direction,
      fileName: info.fileName,
      repoName: info.repoName,
      drivePath: info.drivePath,
      transferredBytes: 0,
      totalBytes: Number(info.totalBytes) || 0,
      pct: 0,
      bytesPerSec: 0,
      status: 'running',
      error: null,
      updatedAt: new Date().toISOString(),
    };
    while (this._activeTransfers.size >= MAX_ACTIVE_TRANSFERS) {
      const oldest = this._activeTransfers.keys().next().value;
      if (oldest === undefined) break;
      this._activeTransfers.delete(oldest);
    }
    this._activeTransfers.set(transferId, entry);
    this._emitEvent('drive_transfer', { ...entry });
    return entry;
  }

  _trackTransferUpdate(entry, patch, { onProgress = null } = {}) {
    Object.assign(entry, patch, { updatedAt: new Date().toISOString() });
    const snapshot = { ...entry };
    if (onProgress) {
      try {
        onProgress(snapshot);
      } catch {
        // ignore progress callback error
      }
    }
    this._emitEvent('drive_transfer', snapshot);
  }

  _resolveLocalFsTarget(localDriveRoot, drivePath) {
    const norm = normalizeDrivePath(drivePath);
    const rootReal = fs.realpathSync(localDriveRoot);
    const target = norm ? path.resolve(rootReal, norm) : rootReal;
    if (!isInsideRoot(target, rootReal)) {
      throw new Error('Drive path traversal outside localDriveRoot is forbidden.');
    }
    return { rootReal, target, norm };
  }

  async getDriveItemMeta({ fileId = '', drivePath = '' } = {}) {
    const active = await this.resolveActiveBackend();
    if (!active.connected) {
      throw new Error('Google Drive is not connected.');
    }
    if (active.backend === 'api') {
      const cleanId = String(fileId || '').trim();
      if (cleanId) {
        const resp = await this._apiFetch(
          `${this.apiBaseUrl}/files/${encodeURIComponent(cleanId)}?fields=id,name,size,md5Checksum,modifiedTime,mimeType,webViewLink,trashed`,
          { method: 'GET' },
        );
        if (resp.status === 404) return null;
        if (!resp.ok) throw await this._readApiError(resp, 'Drive metadata fetch failed');
        const item = await resp.json();
        if (item?.trashed) return null;
        return annotateDriveItem(item);
      }
      return this.resolveDriveItemByPath(drivePath);
    }
    if (active.backend === 'local_fs') {
      const rel = drivePath || fileId;
      const { target, norm } = this._resolveLocalFsTarget(active.localDriveRoot, rel);
      try {
        const st = await fs.promises.stat(target);
        return annotateDriveItem({
          id: norm || path.basename(target),
          name: path.basename(target),
          mimeType: st.isDirectory() ? DRIVE_FOLDER_MIME : inferMimeType(target),
          size: st.isDirectory() ? null : st.size,
          md5Checksum: null,
          modifiedTime: st.mtime.toISOString(),
          webViewLink: null,
        });
      } catch {
        return null;
      }
    }
    if (active.backend === 'rclone') {
      const norm = normalizeDrivePath(drivePath || fileId);
      const spec = norm ? `${active.rcloneRemote}:${norm}` : `${active.rcloneRemote}:`;
      try {
        const { stdout } = await this.execFileFn('rclone', ['lsjson', '--stat', '--', spec], {
          windowsHide: true,
          timeout: 20_000,
          maxBuffer: 2 * 1024 * 1024,
        });
        const item = JSON.parse(stdout);
        return annotateDriveItem({
          id: item.ID || norm,
          name: item.Name || path.basename(norm),
          mimeType: item.IsDir ? DRIVE_FOLDER_MIME : item.MimeType || inferMimeType(norm),
          size: item.IsDir ? null : Number(item.Size ?? 0),
          md5Checksum: item.Hashes?.md5 || null,
          modifiedTime: item.ModTime || null,
          webViewLink: null,
        });
      } catch {
        return null;
      }
    }
    return null;
  }

  async listDriveFiles({ drivePath = '', query = '', pageSize = 50 } = {}) {
    const active = await this.resolveActiveBackend();
    if (!active.connected) {
      throw new Error('Google Drive is not connected. Authenticate with Google OAuth or configure a local Drive folder.');
    }
    const limit = Math.max(1, Math.min(200, Number(pageSize) || 50));
    const normPath = normalizeDrivePath(drivePath);
    const cleanQuery = String(query || '').trim();

    if (active.backend === 'api') {
      const clauses = ['trashed = false'];
      let folderId = null;
      if (normPath) {
        folderId = await this.resolveDriveFolderPath(normPath, { createIfMissing: false });
        if (!folderId) {
          return {
            ok: true,
            backend: 'api',
            drivePath: normPath,
            folderExists: false,
            items: [],
          };
        }
        clauses.push(`'${escapeDriveQueryValue(folderId)}' in parents`);
      } else if (!cleanQuery) {
        clauses.push(`'root' in parents`);
      }
      if (cleanQuery) {
        clauses.push(`name contains '${escapeDriveQueryValue(cleanQuery)}'`);
      }
      const params = new URLSearchParams({
        q: clauses.join(' and '),
        fields: 'files(id,name,size,md5Checksum,modifiedTime,mimeType,webViewLink)',
        orderBy: 'folder,modifiedTime desc',
        pageSize: String(limit),
        spaces: 'drive',
      });
      const resp = await this._apiFetch(`${this.apiBaseUrl}/files?${params.toString()}`, { method: 'GET' });
      if (!resp.ok) {
        throw await this._readApiError(resp, 'Drive list failed');
      }
      const data = await resp.json();
      const items = (Array.isArray(data?.files) ? data.files : []).map(annotateDriveItem);
      return {
        ok: true,
        backend: 'api',
        drivePath: normPath || '/',
        folderId: folderId || 'root',
        folderExists: true,
        count: items.length,
        items,
      };
    }

    if (active.backend === 'local_fs') {
      const { target } = this._resolveLocalFsTarget(active.localDriveRoot, normPath);
      if (!fs.existsSync(target)) {
        return {
          ok: true,
          backend: 'local_fs',
          drivePath: normPath || '/',
          folderExists: false,
          count: 0,
          items: [],
        };
      }
      const entries = await fs.promises.readdir(target, { withFileTypes: true });
      const needle = cleanQuery.toLowerCase();
      const items = [];
      for (const ent of entries) {
        if (needle && !ent.name.toLowerCase().includes(needle)) continue;
        const full = path.join(target, ent.name);
        let st;
        try {
          st = await fs.promises.stat(full);
        } catch {
          continue;
        }
        const rel = normPath ? `${normPath}/${ent.name}` : ent.name;
        items.push(
          annotateDriveItem({
            id: rel,
            name: ent.name,
            mimeType: st.isDirectory() ? DRIVE_FOLDER_MIME : inferMimeType(full),
            size: st.isDirectory() ? null : st.size,
            md5Checksum: null,
            modifiedTime: st.mtime.toISOString(),
            webViewLink: null,
          }),
        );
        if (items.length >= limit) break;
      }
      items.sort((a, b) => Number(b.isFolder) - Number(a.isFolder) || a.name.localeCompare(b.name));
      return {
        ok: true,
        backend: 'local_fs',
        drivePath: normPath || '/',
        folderExists: true,
        count: items.length,
        items,
      };
    }

    if (active.backend === 'rclone') {
      const spec = normPath ? `${active.rcloneRemote}:${normPath}` : `${active.rcloneRemote}:`;
      const { stdout } = await this.execFileFn('rclone', ['lsjson', '--', spec], {
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const rawList = JSON.parse(stdout || '[]');
      const needle = cleanQuery.toLowerCase();
      const items = (Array.isArray(rawList) ? rawList : [])
        .filter((x) => !needle || String(x.Name || '').toLowerCase().includes(needle))
        .slice(0, limit)
        .map((x) =>
          annotateDriveItem({
            id: x.ID || (normPath ? `${normPath}/${x.Name}` : x.Name),
            name: x.Name,
            mimeType: x.IsDir ? DRIVE_FOLDER_MIME : x.MimeType || inferMimeType(x.Name),
            size: x.IsDir ? null : Number(x.Size ?? 0),
            md5Checksum: x.Hashes?.md5 || null,
            modifiedTime: x.ModTime || null,
            webViewLink: null,
          }),
        );
      return {
        ok: true,
        backend: 'rclone',
        drivePath: normPath || '/',
        folderExists: true,
        count: items.length,
        items,
      };
    }

    throw new Error('No Drive backend available.');
  }

  async _queryResumableUploadOffset(sessionUri, totalBytes) {
    const resp = await this._fetchWithTimeout(
      sessionUri,
      {
        method: 'PUT',
        headers: {
          'Content-Length': '0',
          'Content-Range': `bytes */${totalBytes}`,
        },
      },
      FETCH_JSON_TIMEOUT_MS,
    );
    if (resp.status === 200 || resp.status === 201) {
      return { done: true, file: await resp.json() };
    }
    if (resp.status === 308) {
      await resp.body?.cancel?.().catch(() => {});
      const range = resp.headers.get('range');
      if (range) {
        const m = /^bytes=0-(\d+)$/i.exec(range.trim());
        if (m) return { done: false, nextOffset: Number(m[1]) + 1 };
      }
      return { done: false, nextOffset: 0 };
    }
    throw await this._readApiError(resp, 'Failed querying resumable upload status');
  }

  async uploadToDrive({
    repo,
    localPath,
    drivePath = '',
    overwrite = true,
    chunkSize = this.uploadChunkBytes,
    onProgress = null,
  } = {}) {
    const allowedRepos = this.getAllowedRepos();
    const src = resolveSafeRepoReadPath(repo, localPath, allowedRepos);
    const active = await this.resolveActiveBackend();
    if (!active.connected) {
      throw new Error('Google Drive is not connected. Authenticate with Google OAuth or configure a local Drive folder.');
    }

    const rawDest = String(drivePath || '').trim();
    const defaultFolder = this._auth.defaultFolder || DEFAULT_DRIVE_FOLDER;
    let targetDrivePath;
    if (!rawDest) {
      targetDrivePath = normalizeDrivePath(`${defaultFolder}/${src.repoName}/${path.basename(src.fullPath)}`);
    } else if (rawDest.endsWith('/') || rawDest.endsWith('\\')) {
      targetDrivePath = normalizeDrivePath(`${rawDest}${path.basename(src.fullPath)}`);
    } else {
      targetDrivePath = normalizeDrivePath(rawDest);
      if (!targetDrivePath) {
        targetDrivePath = normalizeDrivePath(`${defaultFolder}/${src.repoName}/${path.basename(src.fullPath)}`);
      }
    }

    const fileName = targetDrivePath.split('/').pop();
    if (!fileName) {
      throw new Error(`Invalid Drive destination path: "${drivePath}"`);
    }
    const transfer = this._trackTransferStart({
      direction: 'upload',
      fileName,
      repoName: src.repoName,
      drivePath: targetDrivePath,
      totalBytes: src.size,
    });

    try {
      if (active.backend === 'local_fs') {
        const { target } = this._resolveLocalFsTarget(active.localDriveRoot, targetDrivePath);
        if (overwrite === false && fs.existsSync(target)) {
          throw new Error(`Destination file already exists in local Drive: ${targetDrivePath}`);
        }
        const copied = await copyFileWithMd5Atomic(src.fullPath, target, {
          onProgress: (p) => this._trackTransferUpdate(transfer, p, { onProgress }),
        });
        this._trackTransferUpdate(
          transfer,
          { transferredBytes: copied.bytes, totalBytes: src.size, pct: 100, status: 'completed' },
          { onProgress },
        );
        return {
          ok: true,
          backend: 'local_fs',
          transferId: transfer.transferId,
          fileId: targetDrivePath,
          name: fileName,
          drivePath: targetDrivePath,
          localPath: src.relPath,
          repoName: src.repoName,
          bytes: copied.bytes,
          md5Checksum: copied.md5Checksum,
          webViewLink: null,
          updatedInPlace: false,
        };
      }

      if (active.backend === 'rclone') {
        const spec = `${active.rcloneRemote}:${targetDrivePath}`;
        await this.execFileFn('rclone', ['copyto', '--', src.fullPath, spec], {
          windowsHide: true,
          timeout: 10 * 60_000,
        });
        const meta = await this.getDriveItemMeta({ drivePath: targetDrivePath }).catch(() => null);
        this._trackTransferUpdate(
          transfer,
          { transferredBytes: src.size, totalBytes: src.size, pct: 100, status: 'completed' },
          { onProgress },
        );
        return {
          ok: true,
          backend: 'rclone',
          transferId: transfer.transferId,
          fileId: meta?.id || targetDrivePath,
          name: fileName,
          drivePath: targetDrivePath,
          localPath: src.relPath,
          repoName: src.repoName,
          bytes: src.size,
          md5Checksum: meta?.md5Checksum || null,
          webViewLink: null,
          updatedInPlace: false,
        };
      }

      // Official Google Drive REST API v3 Resumable Upload
      const segments = targetDrivePath.split('/');
      const destFileName = segments.pop();
      const folderPath = segments.join('/');
      const parentId = await this.resolveDriveFolderPath(folderPath, { createIfMissing: true });
      const mimeType = inferMimeType(src.fullPath);

      let existingFileId = null;
      if (overwrite !== false) {
        const q = `name = '${escapeDriveQueryValue(destFileName)}' and '${escapeDriveQueryValue(parentId)}' in parents and mimeType != '${DRIVE_FOLDER_MIME}' and trashed = false`;
        const lookupParams = new URLSearchParams({
          q,
          fields: 'files(id,name)',
          pageSize: '2',
          spaces: 'drive',
        });
        const lookupResp = await this._apiFetch(`${this.apiBaseUrl}/files?${lookupParams.toString()}`, {
          method: 'GET',
        });
        if (!lookupResp.ok) {
          throw await this._readApiError(lookupResp, 'Drive existing file lookup failed');
        }
        const lookupData = await lookupResp.json();
        if (Array.isArray(lookupData?.files) && lookupData.files.length > 0) {
          existingFileId = lookupData.files[0].id;
        }
      }

      const fieldsParam = 'id,name,size,md5Checksum,modifiedTime,mimeType,webViewLink';
      const initUrl = existingFileId
        ? `${this.uploadBaseUrl}/files/${encodeURIComponent(existingFileId)}?uploadType=resumable&fields=${encodeURIComponent(fieldsParam)}`
        : `${this.uploadBaseUrl}/files?uploadType=resumable&fields=${encodeURIComponent(fieldsParam)}`;
      const initBody = existingFileId
        ? { name: destFileName }
        : { name: destFileName, parents: [parentId] };

      const initResp = await this._apiFetch(initUrl, {
        method: existingFileId ? 'PATCH' : 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Upload-Content-Type': mimeType,
          'X-Upload-Content-Length': String(src.size),
        },
        body: JSON.stringify(initBody),
      });
      if (!initResp.ok) {
        throw await this._readApiError(initResp, 'Failed initiating Drive resumable upload');
      }
      const sessionUri = initResp.headers.get('location');
      if (!sessionUri) {
        throw new Error('Drive resumable upload initiation did not return a Location header.');
      }

      const startMs = Date.now();
      let uploadedFile = null;

      if (src.size === 0) {
        let attempt = 0;
        while (true) {
          const putResp = await this._fetchWithTimeout(
            sessionUri,
            {
              method: 'PUT',
              headers: {
                'Content-Length': '0',
                'Content-Range': 'bytes */0',
                'Content-Type': mimeType,
              },
              body: Buffer.alloc(0),
            },
            FETCH_JSON_TIMEOUT_MS,
          );
          if (putResp.status === 200 || putResp.status === 201) {
            uploadedFile = await putResp.json();
            break;
          }
          if ([429, 500, 502, 503, 504].includes(putResp.status) && attempt < MAX_UPLOAD_RETRIES) {
            await putResp.body?.cancel?.().catch(() => {});
            attempt += 1;
            await sleepMs(this.retryBaseDelayMs * attempt);
            continue;
          }
          throw await this._readApiError(putResp, 'Failed uploading 0-byte file to Drive');
        }
      } else {
        const effChunkSize = normalizeChunkSize(chunkSize);
        const fh = await fs.promises.open(src.fullPath, 'r');
        const chunkBuf = Buffer.allocUnsafe(Math.min(effChunkSize, src.size));
        let offset = 0;
        let retries = 0;
        let lastEmit = 0;

        try {
          while (offset < src.size) {
            const toRead = Math.min(chunkBuf.length, src.size - offset);
            let filled = 0;
            while (filled < toRead) {
              const { bytesRead } = await fh.read(chunkBuf, filled, toRead - filled, offset + filled);
              if (bytesRead <= 0) break;
              filled += bytesRead;
            }
            if (filled <= 0) {
              throw new Error(`Unexpected EOF reading "${src.relPath}" at offset ${offset}.`);
            }
            const end = offset + filled - 1;
            const payload = chunkBuf.subarray(0, filled);

            let putResp;
            try {
              putResp = await this._fetchWithTimeout(
                sessionUri,
                {
                  method: 'PUT',
                  headers: {
                    'Content-Type': mimeType,
                    'Content-Length': String(filled),
                    'Content-Range': `bytes ${offset}-${end}/${src.size}`,
                  },
                  body: payload,
                },
                FETCH_TRANSFER_TIMEOUT_MS,
              );
            } catch (netErr) {
              if (retries < MAX_UPLOAD_RETRIES) {
                retries += 1;
                await sleepMs(this.retryBaseDelayMs * retries);
                try {
                  const probe = await this._queryResumableUploadOffset(sessionUri, src.size);
                  if (probe.done) {
                    uploadedFile = probe.file;
                    offset = src.size;
                    break;
                  }
                  offset = probe.nextOffset;
                } catch {
                  // probe failed transiently; retry chunk at current offset on next iteration
                }
                continue;
              }
              throw netErr;
            }

            if (putResp.status === 200 || putResp.status === 201) {
              uploadedFile = await putResp.json();
              offset = src.size;
              retries = 0;
              break;
            }

            if (putResp.status === 308) {
              await putResp.body?.cancel?.().catch(() => {});
              const range = putResp.headers.get('range');
              let nextOffset = null;
              if (range) {
                const m = /^bytes=0-(\d+)$/i.exec(range.trim());
                if (m) nextOffset = Number(m[1]) + 1;
              }
              if (nextOffset === null) {
                if (retries < MAX_UPLOAD_RETRIES) {
                  retries += 1;
                  await sleepMs(this.retryBaseDelayMs * retries);
                  offset = 0;
                  continue;
                }
                throw new Error('Drive resumable upload received HTTP 308 without Range header repeatedly.');
              }
              if (nextOffset <= offset) {
                if (retries >= MAX_UPLOAD_RETRIES) {
                  throw new Error(`Drive resumable upload stalled at offset ${nextOffset}.`);
                }
                retries += 1;
              } else {
                retries = 0;
              }
              offset = nextOffset;
              const now = Date.now();
              if (now - lastEmit >= TRANSFER_PROGRESS_MIN_INTERVAL_MS || offset >= src.size) {
                lastEmit = now;
                const elapsedSec = Math.max(0.001, (now - startMs) / 1000);
                this._trackTransferUpdate(
                  transfer,
                  {
                    transferredBytes: offset,
                    totalBytes: src.size,
                    pct: Math.min(99.9, Math.round((offset / src.size) * 1000) / 10),
                    bytesPerSec: Math.round(offset / elapsedSec),
                  },
                  { onProgress },
                );
              }
              continue;
            }

            if ([429, 500, 502, 503, 504].includes(putResp.status) && retries < MAX_UPLOAD_RETRIES) {
              await putResp.body?.cancel?.().catch(() => {});
              retries += 1;
              const retryAfter = Number(putResp.headers.get('retry-after'));
              const delay =
                Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 5
                  ? retryAfter * 1000
                  : this.retryBaseDelayMs * retries;
              await sleepMs(delay);
              try {
                const probe = await this._queryResumableUploadOffset(sessionUri, src.size);
                if (probe.done) {
                  uploadedFile = probe.file;
                  offset = src.size;
                  break;
                }
                offset = probe.nextOffset;
              } catch {
                // probe failed transiently; retry at current offset
              }
              continue;
            }

            throw await this._readApiError(putResp, 'Drive resumable chunk upload failed');
          }
        } finally {
          await fh.close().catch(() => {});
        }
      }

      if (!uploadedFile?.id) {
        throw new Error('Drive upload completed without returning file metadata.');
      }
      const annotated = annotateDriveItem(uploadedFile);
      const elapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000);
      this._trackTransferUpdate(
        transfer,
        {
          transferredBytes: src.size,
          totalBytes: src.size,
          pct: 100,
          bytesPerSec: Math.round(src.size / elapsedSec),
          status: 'completed',
        },
        { onProgress },
      );

      return {
        ok: true,
        backend: 'api',
        transferId: transfer.transferId,
        fileId: annotated.id,
        name: annotated.name,
        drivePath: targetDrivePath,
        localPath: src.relPath,
        repoName: src.repoName,
        bytes: annotated.size ?? src.size,
        md5Checksum: annotated.md5Checksum,
        modifiedTime: annotated.modifiedTime,
        webViewLink: annotated.webViewLink,
        ...(annotated.colabUrl ? { colabUrl: annotated.colabUrl } : {}),
        updatedInPlace: Boolean(existingFileId),
      };
    } catch (err) {
      const cleanMsg = this.redactError(err);
      this._trackTransferUpdate(transfer, { status: 'failed', error: cleanMsg }, { onProgress });
      throw new Error(cleanMsg);
    }
  }

  async downloadFromDrive({
    repo,
    localPath,
    fileId = '',
    drivePath = '',
    onProgress = null,
  } = {}) {
    const allowedRepos = this.getAllowedRepos();
    const dest = resolveSafeRepoWritePath(repo, localPath, allowedRepos);
    const active = await this.resolveActiveBackend();
    if (!active.connected) {
      throw new Error('Google Drive is not connected. Authenticate with Google OAuth or configure a local Drive folder.');
    }

    const cleanFileId = String(fileId || '').trim();
    const cleanDrivePath = drivePath ? normalizeDrivePath(drivePath) : '';
    if (!cleanFileId && !cleanDrivePath) {
      throw new Error('Either file_id or drive_path is required to download from Drive.');
    }

    const meta = await this.getDriveItemMeta({ fileId: cleanFileId, drivePath: cleanDrivePath });
    if (!meta) {
      throw new Error(`Drive file not found: ${cleanFileId || cleanDrivePath}`);
    }
    if (meta.isFolder) {
      throw new Error(`Drive target is a folder, not a file: ${cleanFileId || cleanDrivePath}`);
    }

    const transfer = this._trackTransferStart({
      direction: 'download',
      fileName: meta.name || path.basename(dest.fullPath),
      repoName: dest.repoName,
      drivePath: cleanDrivePath || meta.name || cleanFileId,
      totalBytes: meta.size ?? 0,
    });

    try {
      const destDir = path.dirname(dest.fullPath);
      await fs.promises.mkdir(destDir, { recursive: true });
      const realParent = fs.realpathSync(destDir);
      if (!isInsideRoot(realParent, dest.repoRoot)) {
        throw new Error('Destination parent escaped repository root after directory creation.');
      }

      if (active.backend === 'local_fs') {
        const { target } = this._resolveLocalFsTarget(active.localDriveRoot, cleanDrivePath || cleanFileId);
        const copied = await copyFileWithMd5Atomic(target, dest.fullPath, {
          onProgress: (p) => this._trackTransferUpdate(transfer, p, { onProgress }),
        });
        this._trackTransferUpdate(
          transfer,
          { transferredBytes: copied.bytes, totalBytes: copied.bytes, pct: 100, status: 'completed' },
          { onProgress },
        );
        return {
          ok: true,
          backend: 'local_fs',
          transferId: transfer.transferId,
          fileId: meta.id,
          name: meta.name,
          drivePath: cleanDrivePath || meta.id,
          localPath: dest.relPath,
          repoName: dest.repoName,
          bytes: copied.bytes,
          md5Checksum: copied.md5Checksum,
          verified: true,
        };
      }

      if (active.backend === 'rclone') {
        const partPath = `${dest.fullPath}.agy-dl-${process.pid}-${++dlPartSeq}.part`;
        const spec = `${active.rcloneRemote}:${cleanDrivePath || cleanFileId}`;
        try {
          await this.execFileFn('rclone', ['copyto', '--', spec, partPath], {
            windowsHide: true,
            timeout: 10 * 60_000,
          });
          const hash = crypto.createHash('md5');
          let bytes = 0;
          await new Promise((resolve, reject) => {
            const rs = fs.createReadStream(partPath);
            rs.on('data', (chunk) => {
              bytes += chunk.length;
              hash.update(chunk);
            });
            rs.on('end', resolve);
            rs.on('error', reject);
          });
          const digest = hash.digest('hex');
          if (meta.md5Checksum && digest !== meta.md5Checksum.toLowerCase()) {
            throw new Error(`MD5 checksum mismatch on rclone download (expected ${meta.md5Checksum}, got ${digest}).`);
          }
          await atomicRenameFile(partPath, dest.fullPath);
          this._trackTransferUpdate(
            transfer,
            { transferredBytes: bytes, totalBytes: bytes, pct: 100, status: 'completed' },
            { onProgress },
          );
          return {
            ok: true,
            backend: 'rclone',
            transferId: transfer.transferId,
            fileId: meta.id,
            name: meta.name,
            drivePath: cleanDrivePath || meta.name,
            localPath: dest.relPath,
            repoName: dest.repoName,
            bytes,
            md5Checksum: digest,
            verified: true,
          };
        } catch (err) {
          await fs.promises.rm(partPath, { force: true }).catch(() => {});
          throw err;
        }
      }

      // Official Google Drive REST API v3 Streaming Verified Download
      const dlResp = await this._apiFetch(
        `${this.apiBaseUrl}/files/${encodeURIComponent(meta.id)}?alt=media`,
        { method: 'GET' },
        { timeoutMs: FETCH_TRANSFER_TIMEOUT_MS },
      );
      if (!dlResp.ok) {
        throw await this._readApiError(dlResp, 'Drive file download failed');
      }

      const partPath = `${dest.fullPath}.agy-dl-${process.pid}-${++dlPartSeq}.part`;
      const hash = crypto.createHash('md5');
      const startMs = Date.now();
      let bytesWritten = 0;
      let fh = null;

      try {
        fh = await fs.promises.open(partPath, 'w');
        let lastEmit = 0;
        if (dlResp.body) {
          for await (const chunk of dlResp.body) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (buf.length === 0) continue;
            hash.update(buf);
            await fh.write(buf);
            bytesWritten += buf.length;
            const now = Date.now();
            if (now - lastEmit >= TRANSFER_PROGRESS_MIN_INTERVAL_MS) {
              lastEmit = now;
              const elapsedSec = Math.max(0.001, (now - startMs) / 1000);
              const total = meta.size && meta.size > 0 ? meta.size : bytesWritten;
              this._trackTransferUpdate(
                transfer,
                {
                  transferredBytes: bytesWritten,
                  totalBytes: total,
                  pct: total > 0 ? Math.min(99.9, Math.round((bytesWritten / total) * 1000) / 10) : 0,
                  bytesPerSec: Math.round(bytesWritten / elapsedSec),
                },
                { onProgress },
              );
            }
          }
        }
        await fh.sync().catch(() => {});
        await fh.close();
        fh = null;

        const computedMd5 = hash.digest('hex');
        if (meta.size !== null && Number.isFinite(meta.size) && bytesWritten !== meta.size) {
          throw new Error(`Downloaded byte size mismatch: expected ${meta.size} bytes, got ${bytesWritten} bytes.`);
        }
        if (meta.md5Checksum && computedMd5 !== meta.md5Checksum.toLowerCase()) {
          throw new Error(`Downloaded MD5 checksum mismatch: expected ${meta.md5Checksum}, got ${computedMd5}.`);
        }

        await atomicRenameFile(partPath, dest.fullPath);

        const elapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000);
        this._trackTransferUpdate(
          transfer,
          {
            transferredBytes: bytesWritten,
            totalBytes: bytesWritten,
            pct: 100,
            bytesPerSec: Math.round(bytesWritten / elapsedSec),
            status: 'completed',
          },
          { onProgress },
        );

        return {
          ok: true,
          backend: 'api',
          transferId: transfer.transferId,
          fileId: meta.id,
          name: meta.name,
          drivePath: cleanDrivePath || meta.name,
          localPath: dest.relPath,
          repoName: dest.repoName,
          bytes: bytesWritten,
          md5Checksum: computedMd5,
          modifiedTime: meta.modifiedTime,
          verified: true,
        };
      } catch (err) {
        if (fh) await fh.close().catch(() => {});
        await fs.promises.rm(partPath, { force: true }).catch(() => {});
        throw err;
      }
    } catch (err) {
      const cleanMsg = this.redactError(err);
      this._trackTransferUpdate(transfer, { status: 'failed', error: cleanMsg }, { onProgress });
      throw new Error(cleanMsg);
    }
  }

  watchColabJob(params) {
    return this.watcher.watchJob(params);
  }

  listColabJobs() {
    return this.watcher.listJobs();
  }

  cancelColabJob(jobId) {
    return this.watcher.cancelJob(jobId);
  }

  pollColabJobsOnce() {
    return this.watcher.pollOnce();
  }

  shutdown() {
    this.watcher.stop();
    this.cancelPendingOAuth();
  }
}

export function createDriveService(opts = {}) {
  return new DriveService(opts);
}
