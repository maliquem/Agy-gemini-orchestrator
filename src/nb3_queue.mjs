import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { getOrchestratorDataDir, readLsBridge, resolveLiveAllowedRepos, stripBom } from './config.mjs';
import { readJsonSafe, writeJsonAtomic } from './store.mjs';
import { SECRET_FILE_RE, redactSecrets, resolveAllowedRepo } from './workspace.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_LEGACY_NB3_DIR = 'C:\\src\\Arte 2D para upscale\\_gemini';
export const NB3_QUEUE_FILENAME = 'nb3-queue.json';
export const NB3_MANIFEST_FILENAME = 'nb3-delivery-manifest.json';

const VALID_ASPECT_RATIOS = new Set(['auto', '1:1', '16:9', '4:3', '3:2', '2:3', '9:16', '21:9']);
const VALID_RESOLUTIONS = new Set(['1K', '2K', '4K', 'highest']);
const VALID_MODES = new Set(['generic', 'retrato', 'titulo', 'pedaco', 'cena', 'lateral', 'icones']);
const TERMINAL_ITEM_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const TERMINAL_BATCH_STATUSES = new Set(['completed', 'partial', 'failed', 'cancelled']);
const MAX_TERMINAL_ITEMS_HISTORY = 500;
const MAX_TERMINAL_BATCHES_HISTORY = 100;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/|\\\\\?\\|\\\\\.\\)/;
const RATE_LIMIT_RE = /(?:429|RESOURCE_EXHAUSTED|quota(?:\s+exceeded)?|rate[_\s-]*limit)/i;
const RESET_AFTER_RE = /(?:reset|resets|retry|available)\s*(?:after|in)\s*[`"']?((?:\d+\s*[dhms]\w*\s*)+)/i;
const NETWORK_ERR_RE = /(?:network|connection|ECONN|ENOTFOUND|ETIMEDOUT|503|UNAVAILABLE|not logged in|login|tempo esgotado|timed out)/i;

let cachedEngineClient = undefined;
async function loadAgyEngineClient() {
  if (cachedEngineClient !== undefined) return cachedEngineClient;
  const candidates = [
    process.env.AGY_ENGINE_CLIENT_PATH,
    path.resolve(import.meta.dirname, '..', '..', 'agy-toolkit', 'modules', 'shared', 'agy-engine-client.mjs'),
    path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-toolkit', 'modules', 'shared', 'agy-engine-client.mjs'),
  ].filter(Boolean);
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) {
        const mod = await import(pathToFileURL(path.resolve(cand)).href);
        if (typeof mod?.tryCallEngineSync === 'function') {
          cachedEngineClient = mod;
          return mod;
        }
      }
    } catch {
      // try next candidate
    }
  }
  cachedEngineClient = null;
  return null;
}

function normCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(targetPath, rootPath) {
  const t = normCompare(targetPath);
  const r = normCompare(rootPath);
  if (t === r) return true;
  const sep = path.sep;
  return t.startsWith(r.endsWith(sep) ? r : r + sep);
}

function assertCleanPathInput(rawPath, label = 'path') {
  const raw = String(rawPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error(`Invalid ${label}.`);
  }
  if (UNC_OR_DEVICE_PATH_RE.test(raw)) {
    throw new Error(`UNC and device paths are forbidden for ${label}.`);
  }
  return raw;
}

function checkNoSecretSegments(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  if (!rel || rel.startsWith('..')) {
    throw new Error('Path escaped allowed root.');
  }
  if (SECRET_FILE_RE.test(rel)) {
    throw new Error(`Access to sensitive file "${path.basename(rel)}" is blocked.`);
  }
  for (const part of rel.split(/[\\/]+/).filter(Boolean)) {
    if (SECRET_FILE_RE.test(part)) {
      throw new Error(`Access to sensitive path segment "${part}" is blocked.`);
    }
  }
}

export function resolveConfinedReadPath(rawInput, { repoRoot = '', legacyDir = '', allowLegacy = false } = {}) {
  const raw = assertCleanPathInput(rawInput, 'inputPath');
  const roots = [];
  if (repoRoot && fs.existsSync(repoRoot)) {
    roots.push(fs.realpathSync(repoRoot));
  }
  if (allowLegacy && legacyDir && fs.existsSync(legacyDir)) {
    roots.push(fs.realpathSync(legacyDir));
  }
  if (roots.length === 0) {
    throw new Error('No valid repository or legacy root available to resolve inputPath.');
  }

  for (const root of roots) {
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    if (!isInsideRoot(candidate, root)) continue;
    if (!fs.existsSync(candidate)) continue;
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      throw new Error('Symbolic links are forbidden for NB3 input paths.');
    }
    const realTarget = fs.realpathSync(candidate);
    if (!isInsideRoot(realTarget, root)) {
      throw new Error('Symlink escape outside allowed root is forbidden.');
    }
    if (!fs.statSync(realTarget).isFile()) {
      throw new Error(`Input path is not a regular file: ${raw}`);
    }
    checkNoSecretSegments(realTarget, root);
    return {
      root,
      fullPath: realTarget,
      relPath: path.relative(root, realTarget).replace(/\\/g, '/'),
    };
  }

  const baseRoot = roots[0];
  const probeCandidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseRoot, raw);
  if (!roots.some((r) => isInsideRoot(probeCandidate, r))) {
    throw new Error('Path traversal outside allowed repository is forbidden.');
  }
  throw new Error(`Input file not found: ${raw}`);
}

export function resolveConfinedWritePath(rawDest, { repoRoot = '', legacyDir = '', allowLegacy = false, allowDir = false } = {}) {
  const raw = assertCleanPathInput(rawDest, 'destPath');
  const roots = [];
  if (repoRoot && fs.existsSync(repoRoot)) {
    roots.push(fs.realpathSync(repoRoot));
  }
  if (allowLegacy && legacyDir && fs.existsSync(legacyDir)) {
    roots.push(fs.realpathSync(legacyDir));
  }
  if (roots.length === 0) {
    throw new Error('No valid repository root available to resolve destination path.');
  }

  let matchedRoot = null;
  let candidate = null;
  for (const root of roots) {
    const cand = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    if (isInsideRoot(cand, root)) {
      matchedRoot = root;
      candidate = cand;
      break;
    }
  }
  if (!matchedRoot || !candidate) {
    throw new Error('Path traversal outside allowed repository is forbidden.');
  }
  if (!allowDir && normCompare(candidate) === normCompare(matchedRoot)) {
    throw new Error('Destination path must point to a file inside the repository, not the root.');
  }
  if (!allowDir || normCompare(candidate) !== normCompare(matchedRoot)) {
    checkNoSecretSegments(candidate, matchedRoot);
  }

  let ancestor = allowDir && fs.existsSync(candidate) ? candidate : path.dirname(candidate);
  while (ancestor && !fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!ancestor || !fs.existsSync(ancestor)) {
    throw new Error('Destination parent directory could not be verified.');
  }
  const realAncestor = fs.realpathSync(ancestor);
  if (!isInsideRoot(realAncestor, matchedRoot)) {
    throw new Error('Symlink ancestor escape outside allowed repository is forbidden.');
  }

  if (fs.existsSync(candidate)) {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      throw new Error('Symbolic links are forbidden as NB3 destination paths.');
    }
    if (!allowDir && lstat.isDirectory()) {
      throw new Error(`Destination is a directory, not a file: ${raw}`);
    }
    const realTarget = fs.realpathSync(candidate);
    if (!isInsideRoot(realTarget, matchedRoot)) {
      throw new Error('Symlink escape outside allowed repository is forbidden.');
    }
  }

  const relFromAncestor = path.relative(ancestor, candidate);
  const confinedDest = path.resolve(realAncestor, relFromAncestor);
  if (!isInsideRoot(confinedDest, matchedRoot)) {
    throw new Error('Confined destination escaped allowed root.');
  }
  if (!allowDir || normCompare(confinedDest) !== normCompare(matchedRoot)) {
    checkNoSecretSegments(confinedDest, matchedRoot);
  }
  return {
    root: matchedRoot,
    fullPath: confinedDest,
    relPath: path.relative(matchedRoot, confinedDest).replace(/\\/g, '/'),
  };
}

export function parseDurationToSeconds(text) {
  let total = 0;
  const re = /(\d+)\s*([dhms])/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const n = Number(m[1]) || 0;
    const unit = m[2].toLowerCase();
    const mult = unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1;
    total += n * mult;
  }
  return total;
}

export function parseQuotaUsageOutput(stdout, { weeklyReservePct = 10, fiveHourReservePct = 2, nowMs = Date.now() } = {}) {
  const text = String(stdout || '');
  let weeklyRemainingPct = null;
  let fiveHourRemainingPct = null;
  let resetAt = null;
  let shouldPause = false;
  let pauseReason = null;
  let waitMs = 0;

  const re = /Gemini Models\s+(.+?)\s+Limit Remaining\s+(\d+)%\s*(\S*)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const label = String(m[1] || '').trim();
    const pct = Number(m[2]);
    const resetRaw = String(m[3] || '').trim();
    if (!Number.isFinite(pct)) continue;
    const isWeekly = /weekly/i.test(label);
    const isFiveHour = /five\s*hour|5\s*h/i.test(label);
    if (isWeekly) weeklyRemainingPct = pct;
    else if (isFiveHour) fiveHourRemainingPct = pct;

    const threshold = isWeekly ? weeklyReservePct : fiveHourReservePct;
    if (pct <= threshold) {
      shouldPause = true;
      pauseReason = `quota ${label} at ${pct}% (reserve ${threshold}%)`;
      const parsedResetMs = resetRaw ? Date.parse(resetRaw) : NaN;
      if (Number.isFinite(parsedResetMs) && parsedResetMs > nowMs) {
        const candidateMs = parsedResetMs - nowMs + 120_000;
        if (candidateMs > waitMs) {
          waitMs = candidateMs;
          resetAt = new Date(parsedResetMs + 120_000).toISOString();
        }
      } else if (waitMs === 0) {
        waitMs = 3600_000;
        resetAt = new Date(nowMs + waitMs).toISOString();
      }
    }
  }

  return {
    weeklyRemainingPct,
    fiveHourRemainingPct,
    shouldPause,
    pauseReason,
    waitMs,
    resetAt,
    checkedAt: new Date(nowMs).toISOString(),
  };
}

export function parseRetryAfterSeconds(outputText) {
  const text = String(outputText || '');
  const m = RESET_AFTER_RE.exec(text);
  if (m && m[1]) {
    const secs = parseDurationToSeconds(m[1]);
    if (secs > 0) return secs;
  }
  return RATE_LIMIT_RE.test(text) ? 3600 : 0;
}

export function parseImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return { width: null, height: null, format: null };

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..24
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
      format: 'png',
    };
  }

  // JPEG: FF D8 ... SOF0..SOF3/SOF5..SOF7/SOF9..SOF11/SOF13..SOF15
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        return {
          height: buf.readUInt16BE(offset + 3),
          width: buf.readUInt16BE(offset + 5),
          format: 'jpeg',
        };
      }
      offset += segLen;
    }
    return { width: null, height: null, format: 'jpeg' };
  }

  // BMP: 'BM'
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return {
      width: Math.abs(buf.readInt32LE(18)),
      height: Math.abs(buf.readInt32LE(22)),
      format: 'bmp',
    };
  }

  // WEBP: RIFF....WEBP
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width: w, height: h, format: 'webp' };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const w = 1 + (b0 | ((b1 & 0x3f) << 8));
      const h = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      return { width: w, height: h, format: 'webp' };
    }
  }

  return { width: null, height: null, format: null };
}

export function computeSha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
    dimensions: parseImageDimensions(buf),
  };
}

function writeFileAtomicSync(destPath, dataBuffer) {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${destPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, dataBuffer);
  try {
    fs.renameSync(tmp, destPath);
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
      try {
        fs.copyFileSync(tmp, destPath);
        return;
      } finally {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // ignore
        }
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export function buildLegacyPrompt(trabalho, recado = '') {
  const c = Array.isArray(trabalho?.grade) ? trabalho.grade[0] ?? 1 : 1;
  const r = Array.isArray(trabalho?.grade) ? trabalho.grade[1] ?? 1 : 1;
  const pecas = Array.isArray(trabalho?.pecas) ? trabalho.pecas : [];
  const tela = Array.isArray(trabalho?.tela) ? trabalho.tela : [1024, 1024];
  const asp = tela[0] === tela[1] ? '1:1' : '16:9';
  const fundo = pecas.length > 1 || trabalho?.modo === 'RGBA' ? 'green (#00FF00)' : 'magenta (#FF00FF)';
  const itens = Array.isArray(trabalho?.nomes)
    ? trabalho.nomes.map((x, idx) => `${idx + 1}. ${x}`).join('\n')
    : '';
  const base = `Edit the attached picture. Output aspect ratio ${asp}, highest resolution available. The input is a soft, low-resolution scan of crisp hand-drawn artwork from an old fantasy RPG.\n`;
  const rules =
    `- Keep the same faces, expressions, eyes, hair, hands, poses, outfits, objects and colors. Do not beautify, modernize or change the art style. Do not change age or body shape, and do not remove or reduce any clothing.\n` +
    `- No pixels, stair-stepped edges, dithering dots, noise or blur. Clean ink lines and smooth painted shading.\n`;

  let body;
  switch (trabalho?.tipo) {
    case 'retrato':
      body =
        base +
        `It is a ${c}x${r} grid with ${pecas.length} character portrait(s).\n` +
        `Task: restore EVERY portrait as the crisp original artwork.\n` +
        `- Keep each portrait in exactly the same position, scale and silhouette inside its own cell. Never move, merge, crop, add or remove a portrait. A figure that is cut at an edge stays cut at the same place.\n` +
        rules +
        `- Keep the background and all gutters solid pure ${fundo}, with no color spill or shadow on the figures.\n` +
        `- NO title, NO text, no frames, no new elements.`;
      break;
    case 'titulo':
      body =
        base +
        `It is a title artwork of the game.\n` +
        `Task: restore it as the crisp original artwork.\n` +
        `- Keep everything in exactly the same position, scale and shape. Do not shift, zoom, crop, add or remove anything.\n` +
        rules +
        `- Keep every letter exactly as drawn: same words, same shapes, same place. Do not translate, correct or add text.\n` +
        `- Keep the background and empty margins solid pure ${fundo}, with no color spill on the artwork.`;
      break;
    case 'pedaco':
      body =
        base +
        `It is a ${c}x${r} grid with ${pecas.length} small crops, each one a part of a character portrait or painting (usually the face).\n` +
        `Task: restore EVERY crop as the crisp original artwork.\n` +
        `- Keep each crop in exactly the same position, scale and shape inside its own cell. Every crop is cut by a rectangle: keep that cut, never complete the figure outside it. Never move, merge, add or remove a crop.\n` +
        `- The expression is what matters: eyes open, half-closed or closed, eyebrows, mouth and tears stay exactly as in the input.\n` +
        rules +
        `- Keep the gutters solid pure ${fundo}, with no color spill on the crops.\n` +
        `- NO title, NO text, no frames, no new elements.`;
      break;
    case 'lateral':
      body =
        base +
        `It is a painted illustration; the solid magenta area, if any, is empty.\n` +
        `The central area is the original picture; the solid magenta bars at the sides are empty.\n` +
        `Task: restore the artwork as the crisp original illustration AND naturally continue it over the magenta area.\n` +
        `- Same level of detail and same painted brushwork everywhere.\n` +
        `- Keep every element in exactly the same position, scale, shape and color. Do not shift, zoom, crop, add or remove anything.\n` +
        rules +
        `- Replace 100% of the magenta. No black bars, borders, frames or visible seam.\n` +
        `- Do not invent characters, animals, objects, text or UI in the new areas. Any lettering in the picture stays exactly as drawn.`;
      break;
    case 'icones':
      body =
        `Edit the attached picture. Output aspect ratio ${asp}, highest resolution available. It is a ${c}x${r} grid with ${pecas.length} tiny inventory item icons of an old fantasy RPG. Each one is only about 40 pixels wide in the game, so most of the detail was never there.\n` +
        `Task: REPAINT every icon as a new, high-resolution, hand-painted RPG inventory icon of the same item. You have artistic freedom: invent the fine detail the tiny icon could not show (metal shine, engraving, wood grain, stitching, glass, gems, folds) and draw clear, believable shapes. Do not just sharpen the blur.\n` +
        `What must stay the same, so that players recognize each item:\n` +
        `- the kind of object, its main colors and materials, its viewing angle and the direction it points;\n` +
        `- its place in the grid: one icon per cell, same center, same overall size (it may differ by a few pixels). Never swap, merge, crop, add or remove icons;\n` +
        `- symbols drawn on an item (runes, emblems) keep their shape.\n` +
        `Style: one consistent set, late-1990s painted fantasy RPG art, clean dark outline, light from the upper left, readable when shown small.\n` +
        `Background and gutters: solid pure green (#00FF00), also visible through holes such as rings and necklaces. No shadow, glow or green spill, no text, numbers or frames that are not in the input. Lettering in the input keeps the same words.\n` +
        `The items, left to right, row by row:\n${itens}`;
      break;
    case 'cena':
    default:
      body =
        base +
        `It is a painted illustration; the solid magenta area, if any, is empty.\n` +
        `Task: restore the artwork as the crisp original illustration AND naturally continue it over the magenta area.\n` +
        `- Same level of detail and same painted brushwork everywhere.\n` +
        `- Keep every element in exactly the same position, scale, shape and color. Do not shift, zoom, crop, add or remove anything.\n` +
        rules +
        `- Replace 100% of the magenta. No black bars, borders, frames or visible seam.\n` +
        `- Do not invent characters, animals, objects, text or UI in the new areas. Any lettering in the picture stays exactly as drawn.`;
      break;
  }
  return recado ? `${body}\nIMPORTANT, a previous attempt got this wrong: ${recado}` : body;
}

function resolveAgyCommand(rawBin) {
  if (Array.isArray(rawBin) && rawBin.length > 0) {
    const parts = rawBin.map((p) => String(p || '').trim()).filter(Boolean);
    if (parts.length > 0) return [parts[0], ...parts.slice(1)];
  }
  const single = String(rawBin || 'agy').trim() || 'agy';
  return [single];
}

function sanitizeLegacySegment(rawSeg, label = 'legacyId') {
  const seg = String(rawSeg ?? '').trim();
  if (
    !seg ||
    seg.includes('\0') ||
    seg === '.' ||
    seg === '..' ||
    seg.includes('..') ||
    /[\\/:]/.test(seg) ||
    UNC_OR_DEVICE_PATH_RE.test(seg) ||
    SECRET_FILE_RE.test(seg)
  ) {
    const err = new Error(`Unsafe ${label} path segment: "${seg}"`);
    err.statusCode = 403;
    throw err;
  }
  return seg;
}

function resolveConfinedLegacyDir(requestedDir, { configuredLegacyDir, allowedRepos = [] } = {}) {
  const baseLegacy = path.resolve(String(configuredLegacyDir || DEFAULT_LEGACY_NB3_DIR));
  if (!requestedDir || !String(requestedDir).trim()) {
    if (fs.existsSync(baseLegacy)) {
      if (fs.lstatSync(baseLegacy).isSymbolicLink()) {
        const err = new Error('Symbolic links are forbidden for NB3 legacyDir.');
        err.statusCode = 403;
        throw err;
      }
      return fs.realpathSync(baseLegacy);
    }
    return baseLegacy;
  }
  const clean = assertCleanPathInput(requestedDir, 'legacyDir');
  const candidate = path.resolve(clean);
  if (normCompare(candidate) === normCompare(baseLegacy)) {
    if (fs.existsSync(candidate)) {
      if (fs.lstatSync(candidate).isSymbolicLink()) {
        const err = new Error('Symbolic links are forbidden for NB3 legacyDir.');
        err.statusCode = 403;
        throw err;
      }
      return fs.realpathSync(candidate);
    }
    return candidate;
  }
  const roots = [];
  if (fs.existsSync(baseLegacy)) {
    roots.push(fs.realpathSync(baseLegacy));
  }
  for (const r of allowedRepos || []) {
    if (r && fs.existsSync(r)) {
      roots.push(fs.realpathSync(r));
    }
  }
  for (const root of roots) {
    if (!isInsideRoot(candidate, root)) continue;
    if (fs.existsSync(candidate)) {
      if (fs.lstatSync(candidate).isSymbolicLink()) {
        const err = new Error('Symbolic links are forbidden for NB3 legacyDir.');
        err.statusCode = 403;
        throw err;
      }
      const realTarget = fs.realpathSync(candidate);
      if (!isInsideRoot(realTarget, root)) {
        const err = new Error('Symlink escape outside allowed root for NB3 legacyDir.');
        err.statusCode = 403;
        throw err;
      }
      return realTarget;
    }
    return candidate;
  }
  const err = new Error('Access to legacyDir outside configured directory or allowedRepos is forbidden.');
  err.statusCode = 403;
  throw err;
}

function normalizeSourceSession(raw = {}, fallbackRepo = '') {
  const src = raw && typeof raw === 'object' ? raw : {};
  const kind = String(src.kind || (src.tabLabel ? 'gemini_tab' : src.conversationId ? 'antigravity' : 'mcp')).trim();
  const wakeModeRaw = String(src.wakeMode || src.wake_mode || '').trim().toLowerCase();
  const wakeMode =
    wakeModeRaw === 'resume_session' ||
    wakeModeRaw === 'inbox' ||
    wakeModeRaw === 'none' ||
    wakeModeRaw === 'wake_tab'
      ? wakeModeRaw
      : src.conversationId
        ? 'resume_session'
        : src.tabLabel || src.chatId
          ? 'wake_tab'
          : 'inbox';
  return {
    kind,
    tabLabel: src.tabLabel || src.tab_label ? String(src.tabLabel || src.tab_label).trim() : null,
    chatId: src.chatId || src.chat_id ? String(src.chatId || src.chat_id).trim() : null,
    conversationId:
      src.conversationId || src.conversation_id ? String(src.conversationId || src.conversation_id).trim() : null,
    repoPath: src.repoPath || src.repo_path ? String(src.repoPath || src.repo_path).trim() : fallbackRepo || null,
    wakeMode,
  };
}

export function normalizeNb3ItemInput(
  raw,
  { defaultRepo = '', defaultBatchId = '', defaultDestDir = '', defaultSourceSession = null, allowedRepos = [], legacyDir = '' } = {},
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('NB3 queue item must be an object.');
  }
  const kind = String(raw.kind || 'generic').trim().toLowerCase() === 'legacy' ? 'legacy' : 'generic';
  const allowLegacy = kind === 'legacy';

  const rawRepo = String(raw.repo || defaultRepo || '').trim();
  let repoRoot = '';
  if (rawRepo) {
    repoRoot = resolveAllowedRepo(rawRepo, allowedRepos);
  } else if (!allowLegacy) {
    repoRoot = resolveAllowedRepo('', allowedRepos);
  } else if (legacyDir && fs.existsSync(legacyDir)) {
    repoRoot = fs.realpathSync(legacyDir);
  }

  const rawInput = raw.inputPath ?? raw.input_path ?? '';
  const inputResolved = rawInput
    ? resolveConfinedReadPath(rawInput, { repoRoot, legacyDir, allowLegacy })
    : null;
  if (!inputResolved && kind !== 'legacy') {
    throw new Error('inputPath (input_path) is required.');
  }

  const prompt = String(raw.prompt || '').trim();
  if (!prompt) {
    throw new Error('prompt is required for NB3 queue item.');
  }

  const aspectRatioRaw = String(raw.aspectRatio ?? raw.aspect_ratio ?? 'auto').trim();
  const aspectRatio = VALID_ASPECT_RATIOS.has(aspectRatioRaw) ? aspectRatioRaw : 'auto';

  const resRaw = String(raw.resolution || 'highest').trim();
  const resolution = VALID_RESOLUTIONS.has(resRaw) ? resRaw : 'highest';

  const modeRaw = String(raw.mode || 'generic').trim().toLowerCase();
  const mode = VALID_MODES.has(modeRaw) ? modeRaw : 'generic';

  const rawPriority = Number(raw.priority ?? 5);
  const priority = Number.isFinite(rawPriority) ? Math.max(0, Math.min(10, Math.trunc(rawPriority))) : 5;

  const rawMaxAttempts = Number(raw.maxAttempts ?? raw.max_attempts ?? 3);
  const maxAttempts = Number.isFinite(rawMaxAttempts) ? Math.max(1, Math.min(5, Math.trunc(rawMaxAttempts))) : 3;

  const rawDest = String(raw.destPath ?? raw.dest_path ?? '').trim();
  const baseName = inputResolved ? path.basename(inputResolved.fullPath) : `${String(raw.legacyId || 'item')}.png`;
  const effectiveDestRaw = rawDest
    ? rawDest
    : defaultDestDir
      ? path.posix.join(String(defaultDestDir).replace(/\\/g, '/'), baseName)
      : inputResolved
        ? path.posix.join('work/nb3_output', baseName)
        : `saida/${String(raw.legacyId || 'item')}.jpg`;

  const destResolved = resolveConfinedWritePath(effectiveDestRaw, {
    repoRoot,
    legacyDir,
    allowLegacy,
    allowDir: false,
  });

  const model = String(raw.model || 'gemini-helium-low').trim() || 'gemini-helium-low';
  const sourceSession = normalizeSourceSession(raw.sourceSession || defaultSourceSession || {}, repoRoot);

  return {
    id: raw.id ? String(raw.id).trim() : `nb3_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    batchId: String(raw.batchId ?? raw.batch_id ?? defaultBatchId ?? '').trim() || null,
    legacyId: raw.legacyId ? String(raw.legacyId).trim() : null,
    label: String(raw.label || path.basename(inputResolved ? inputResolved.relPath : destResolved.relPath)).trim().slice(0, 140),
    kind,
    priority,
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : 0,
    repo: repoRoot ? path.basename(repoRoot) : String(raw.game || 'legacy'),
    repoPath: repoRoot || legacyDir || '',
    inputPath: inputResolved ? inputResolved.fullPath : null,
    inputRelPath: inputResolved ? inputResolved.relPath : null,
    destPath: destResolved.fullPath,
    destRelPath: destResolved.relPath,
    prompt,
    aspectRatio,
    resolution,
    model,
    mode,
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    maxAttempts,
    notifyOnItem: Boolean(raw.notifyOnItem ?? raw.notify_on_item),
    sourceSession,
  };
}

function killChildTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
}

export function probeFileLockSync(lockPath) {
  const target = String(lockPath || '').trim();
  if (!target) return { exists: false, lockHeld: false };
  if (!fs.existsSync(target)) {
    return { exists: false, lockHeld: false, lockPath: target };
  }
  let fd = null;
  try {
    fd = fs.openSync(target, 'r');
    const buf = Buffer.alloc(1);
    fs.readSync(fd, buf, 0, 1, 0);
    // If readSync succeeded without lock violation, OS lock is NOT held.
    return { exists: true, lockHeld: false, lockPath: target };
  } catch (err) {
    const code = err?.code || '';
    if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' || code === 'UNKNOWN') {
      return { exists: true, lockHeld: true, lockPath: target };
    }
    return { exists: true, lockHeld: false, lockPath: target };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function probeLegacyLockSync(legacyDir = DEFAULT_LEGACY_NB3_DIR) {
  const dir = String(legacyDir || '').trim();
  if (!dir) return { exists: false, lockHeld: false };
  return probeFileLockSync(path.join(dir, 'rodando.trava'));
}

function findGeneratedImageInOutput(outputText, brainDir, startedAtMs) {
  const candidates = [];
  const re = /[A-Za-z]:[\\/][^\n`"*<>|]*?\.(?:jpg|jpeg|png|webp)/gi;
  let m;
  while ((m = re.exec(String(outputText || ''))) !== null) {
    candidates.push(m[0]);
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    const rawPath = candidates[i];
    if (!/brain/i.test(rawPath) || /tempmedia/i.test(rawPath)) continue;
    const direct = path.resolve(rawPath);
    const searchList = [];
    if (fs.existsSync(direct)) {
      searchList.push(direct);
    } else if (brainDir && fs.existsSync(brainDir)) {
      const targetName = path.basename(rawPath.replace(/\\/g, '/'));
      try {
        for (const sub of fs.readdirSync(brainDir)) {
          const p = path.join(brainDir, sub, targetName);
          if (fs.existsSync(p)) searchList.push(p);
        }
      } catch {
        // ignore
      }
    }
    for (const found of searchList) {
      try {
        const st = fs.statSync(found);
        if (st.isFile() && st.mtimeMs >= startedAtMs - 5_000) {
          return found;
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

export class Nb3QueueService extends EventEmitter {
  constructor({
    dataDir = getOrchestratorDataDir(),
    config = {},
    allowedRepos = null,
    getAllowedRepos = null,
    runAgy = null,
    checkUsage = null,
    memorySend = null,
    resumeSession = null,
    onEvent = null,
    legacyDir = null,
    probeLegacyFn = null,
    stopLegacyFn = null,
    workerTickMs = 250,
    usageCheckIntervalMs = 60_000,
    retryBackoffBaseMs = 5 * 60_000,
    agyTimeoutMs = 330_000,
  } = {}) {
    super();
    this.dataDir = path.resolve(dataDir);
    this.queuePath = path.join(this.dataDir, NB3_QUEUE_FILENAME);
    this.config = config && typeof config === 'object' ? config : {};
    this._explicitAllowedRepos = Array.isArray(allowedRepos) ? allowedRepos : null;
    this._getAllowedReposFn = typeof getAllowedRepos === 'function' ? getAllowedRepos : null;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.legacyDir = path.resolve(String(legacyDir || this.config.nb3LegacyDir || DEFAULT_LEGACY_NB3_DIR));
    this.workerTickMs = Math.max(20, Number(workerTickMs) || 250);
    this.usageCheckIntervalMs = Math.max(100, Number(usageCheckIntervalMs) || 60_000);
    this.retryBackoffBaseMs = Math.max(10, Number(retryBackoffBaseMs) || 5 * 60_000);
    this.agyTimeoutMs = Math.max(1000, Number(agyTimeoutMs) || 330_000);

    this._runAgyFn = typeof runAgy === 'function' ? runAgy : (ctx) => this._defaultRunAgy(ctx);
    this._checkUsageFn = typeof checkUsage === 'function' ? checkUsage : () => this._defaultCheckUsage();
    this._memorySendFn = typeof memorySend === 'function' ? memorySend : (msg) => this._defaultMemorySend(msg);
    this._resumeSessionFn =
      typeof resumeSession === 'function' ? resumeSession : (ctx) => this._defaultResumeSession(ctx);
    this._probeLegacyFn = typeof probeLegacyFn === 'function' ? probeLegacyFn : () => this._defaultProbeLegacy();
    this._stopLegacyFn = typeof stopLegacyFn === 'function' ? stopLegacyFn : () => this._defaultStopLegacy();

    this._activeChildren = new Map(); // itemId -> { child, cancelled, removed }
    this._activeRuns = new Set(); // itemId
    this._timer = null;
    this._pumpScheduled = false;
    this._pumpInFlight = false;
    this._started = false;
    this._stopped = false;
    this._lastUsageCheckAtMs = 0;
    this._quota = {
      weeklyRemainingPct: null,
      fiveHourRemainingPct: null,
      checkedAt: null,
      resetAt: null,
    };
    this._legacyProbeCache = { ts: 0, value: { lockHeld: false, active: false, pids: [] } };

    this._state = this._loadState();
    this._reconcileOnLoad();
  }

  _getAllowedRepos() {
    if (this._getAllowedReposFn) return this._getAllowedReposFn();
    if (this._explicitAllowedRepos) return this._explicitAllowedRepos;
    return resolveLiveAllowedRepos(this.config);
  }

  _defaultState() {
    const conc = Number(this.config.nb3Concurrency ?? 4);
    const reserve = Number(this.config.nb3WeeklyReservePct ?? 10);
    return {
      version: 1,
      paused: false,
      pauseReason: null,
      resumeAt: null,
      concurrency: Math.max(1, Math.min(8, Number.isFinite(conc) ? Math.trunc(conc) : 4)),
      weeklyReservePct: Math.max(0, Math.min(50, Number.isFinite(reserve) ? Math.trunc(reserve) : 10)),
      updatedAt: new Date().toISOString(),
      items: [],
      batches: [],
    };
  }

  _loadState() {
    const base = this._defaultState();
    const saved = readJsonSafe(this.queuePath, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      return base;
    }
    return {
      ...base,
      paused: Boolean(saved.paused),
      pauseReason: saved.pauseReason ? String(saved.pauseReason) : null,
      resumeAt: saved.resumeAt ? String(saved.resumeAt) : null,
      concurrency: Math.max(1, Math.min(8, Number(saved.concurrency) || base.concurrency)),
      weeklyReservePct: Math.max(0, Math.min(50, Number(saved.weeklyReservePct ?? base.weeklyReservePct))),
      updatedAt: saved.updatedAt ? String(saved.updatedAt) : base.updatedAt,
      items: Array.isArray(saved.items) ? saved.items : [],
      batches: Array.isArray(saved.batches) ? saved.batches : [],
    };
  }

  _reconcileOnLoad() {
    let changed = false;
    for (const item of this._state.items) {
      if (item && (item.status === 'running' || item.status === 'validating')) {
        item.status = 'queued';
        item.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    for (const batch of this._state.batches) {
      if (batch && batch.status === 'running') {
        this._refreshBatchStatus(batch);
        changed = true;
      }
    }
    if (changed) this._persist();
  }

  _pruneTerminalHistory() {
    const activeBatches = [];
    const terminalBatches = [];
    for (const b of this._state.batches) {
      if (b && TERMINAL_BATCH_STATUSES.has(b.status)) terminalBatches.push(b);
      else if (b) activeBatches.push(b);
    }
    if (terminalBatches.length > MAX_TERMINAL_BATCHES_HISTORY) {
      terminalBatches.sort(
        (a, b) =>
          (Date.parse(b.completedAt || b.updatedAt || b.createdAt || '') || 0) -
          (Date.parse(a.completedAt || a.updatedAt || a.createdAt || '') || 0),
      );
      terminalBatches.length = MAX_TERMINAL_BATCHES_HISTORY;
      const keepBatchIds = new Set([...activeBatches, ...terminalBatches].map((b) => b.id));
      this._state.batches = this._state.batches.filter((b) => keepBatchIds.has(b.id));
    }

    const activeBatchItemIds = new Set();
    for (const b of activeBatches) {
      for (const id of b.itemIds || []) activeBatchItemIds.add(id);
    }

    const nonPrunable = [];
    const prunableTerminal = [];
    for (const it of this._state.items) {
      if (!it) continue;
      if (!TERMINAL_ITEM_STATUSES.has(it.status) || activeBatchItemIds.has(it.id)) {
        nonPrunable.push(it);
      } else {
        prunableTerminal.push(it);
      }
    }
    if (prunableTerminal.length > MAX_TERMINAL_ITEMS_HISTORY) {
      prunableTerminal.sort(
        (a, b) =>
          (Date.parse(b.completedAt || b.updatedAt || b.createdAt || '') || 0) -
          (Date.parse(a.completedAt || a.updatedAt || a.createdAt || '') || 0),
      );
      const keepIds = new Set([
        ...nonPrunable.map((x) => x.id),
        ...prunableTerminal.slice(0, MAX_TERMINAL_ITEMS_HISTORY).map((x) => x.id),
      ]);
      this._state.items = this._state.items.filter((it) => keepIds.has(it.id));
      for (const b of this._state.batches) {
        if (Array.isArray(b.itemIds)) {
          b.itemIds = b.itemIds.filter((id) => keepIds.has(id));
        }
      }
      this._reindexOrder();
    }
  }

  _persist() {
    this._pruneTerminalHistory();
    this._state.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.queuePath, this._state);
  }

  _emit(type, data = {}) {
    const payload = data && typeof data === 'object' ? data : {};
    this.emit(type, payload);
    if (this.onEvent) {
      try {
        this.onEvent(type, payload);
      } catch {
        // non-fatal listener error
      }
    }
  }

  _defaultProbeLegacy() {
    const probe = probeLegacyLockSync(this.legacyDir);
    return {
      lockHeld: Boolean(probe.lockHeld),
      active: Boolean(probe.lockHeld),
      pids: [],
    };
  }

  async _defaultStopLegacy() {
    if (process.platform !== 'win32') {
      return { stopped: true, pids: [] };
    }
    const psCmd =
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'rodar\\.py|RODAR\\.bat' } | Select-Object -ExpandProperty ProcessId";
    let pids = [];
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        { windowsHide: true, timeout: 8000 },
      );
      pids = String(stdout || '')
        .split(/\r?\n/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
    } catch {
      pids = [];
    }
    for (const pid of pids) {
      try {
        await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      } catch {
        // process may have exited already
      }
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (!probeLegacyLockSync(this.legacyDir).lockHeld) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return { stopped: !probeLegacyLockSync(this.legacyDir).lockHeld, pids };
  }

  _getLegacyStatus() {
    const now = Date.now();
    if (now - this._legacyProbeCache.ts > 2000) {
      let res;
      try {
        res = this._probeLegacyFn();
      } catch {
        res = { lockHeld: false, active: false, pids: [] };
      }
      this._legacyProbeCache = {
        ts: now,
        value: {
          lockHeld: Boolean(res?.lockHeld),
          active: Boolean(res?.active ?? res?.lockHeld),
          pids: Array.isArray(res?.pids) ? res.pids : [],
        },
      };
    }
    const legacyPendingCount = this._state.items.filter(
      (it) => it.kind === 'legacy' && !TERMINAL_ITEM_STATUSES.has(it.status),
    ).length;
    return {
      legacyDir: this.legacyDir,
      legacyActive: this._legacyProbeCache.value.active,
      legacyLockHeld: this._legacyProbeCache.value.lockHeld,
      legacyPendingCount,
    };
  }

  _counts() {
    const c = {
      queued: 0,
      running: 0,
      validating: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      paused: 0,
      total: this._state.items.length,
    };
    for (const item of this._state.items) {
      if (Object.hasOwn(c, item.status)) c[item.status] += 1;
    }
    return c;
  }

  _compareActiveQueueOrder(a, b) {
    const rank = (it) => (it.status === 'running' || it.status === 'validating' ? 0 : 1);
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if ((b.priority ?? 5) !== (a.priority ?? 5)) return (b.priority ?? 5) - (a.priority ?? 5);
    if ((a.order ?? 0) !== (b.order ?? 0)) return (a.order ?? 0) - (b.order ?? 0);
    return (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0);
  }

  getStatus() {
    const legacy = this._getLegacyStatus();
    const counts = this._counts();
    const activeItems = this._state.items
      .filter((it) => !TERMINAL_ITEM_STATUSES.has(it.status))
      .sort((a, b) => this._compareActiveQueueOrder(a, b))
      .map((it) => ({ ...it }));
    const recentItems = this._state.items
      .filter((it) => TERMINAL_ITEM_STATUSES.has(it.status))
      .sort(
        (a, b) =>
          (Date.parse(b.completedAt || b.updatedAt || b.createdAt || '') || 0) -
          (Date.parse(a.completedAt || a.updatedAt || a.createdAt || '') || 0),
      )
      .slice(0, 30)
      .map((it) => ({ ...it }));

    const itemMap = new Map(this._state.items.map((it) => [it.id, it]));
    const batches = this._state.batches.slice(0, 20).map((b) => {
      const bItems = (Array.isArray(b.itemIds) ? b.itemIds : []).map((id) => itemMap.get(id)).filter(Boolean);
      const total = bItems.length;
      const completed = bItems.filter((it) => it.status === 'completed').length;
      const failed = bItems.filter((it) => it.status === 'failed').length;
      const cancelled = bItems.filter((it) => it.status === 'cancelled').length;
      const queued = bItems.filter((it) => it.status === 'queued').length;
      const running = bItems.filter((it) => it.status === 'running' || it.status === 'validating').length;
      const paused = bItems.filter((it) => it.status === 'paused').length;
      return {
        ...b,
        batchId: b.id,
        destDir: b.delivery?.destDir || null,
        total,
        completed,
        failed,
        queued,
        running,
        counts: { total, completed, failed, cancelled, queued, running, paused },
      };
    });

    return {
      running: this._activeRuns.size > 0 || (this._started && !this._state.paused && counts.queued > 0 && !legacy.legacyLockHeld),
      paused: Boolean(this._state.paused),
      pauseReason: this._state.pauseReason || null,
      resumeAt: this._state.resumeAt || null,
      concurrency: this._state.concurrency,
      weeklyReservePct: this._state.weeklyReservePct,
      ...legacy,
      counts,
      quota: { ...this._quota },
      activeItems,
      recentItems,
      batches,
      updatedAt: this._state.updatedAt,
    };
  }

  listItems({ batchId = '', status = '', repo = '', limit = 100 } = {}) {
    let list = [...this._state.items];
    const cleanBatch = String(batchId || '').trim();
    const cleanStatus = String(status || '').trim().toLowerCase();
    const cleanRepo = String(repo || '').trim().toLowerCase();
    if (cleanBatch) list = list.filter((it) => it.batchId === cleanBatch);
    if (cleanStatus) list = list.filter((it) => String(it.status || '').toLowerCase() === cleanStatus);
    if (cleanRepo) {
      list = list.filter(
        (it) =>
          String(it.repo || '').toLowerCase() === cleanRepo ||
          normCompare(it.repoPath || '') === normCompare(cleanRepo),
      );
    }
    list.sort((a, b) => {
      if ((b.priority ?? 5) !== (a.priority ?? 5)) return (b.priority ?? 5) - (a.priority ?? 5);
      if ((a.order ?? 0) !== (b.order ?? 0)) return (a.order ?? 0) - (b.order ?? 0);
      return (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0);
    });
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));
    return list.slice(0, cap).map((it) => ({ ...it }));
  }

  _reindexOrder() {
    this._state.items.forEach((it, idx) => {
      it.order = idx;
    });
  }

  enqueue(payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('NB3 enqueue payload must be an object.');
    }
    const allowedRepos = this._getAllowedRepos();
    const rawItems = Array.isArray(payload.items) && payload.items.length > 0 ? payload.items : [payload];
    const defaultRepo = String(payload.repo || '').trim();
    const delivery = payload.delivery && typeof payload.delivery === 'object' ? payload.delivery : {};
    const defaultDestDir = String(delivery.destDir || payload.destDir || payload.dest_dir || '').trim();
    const onItemComplete = Boolean(delivery.onItemComplete ?? payload.notifyOnItem ?? payload.notify_on_item);
    const onBatchComplete = delivery.onBatchComplete !== false;

    const existingBatchId = String(payload.batchId || payload.batch_id || '').trim();
    let batch = existingBatchId ? this._state.batches.find((b) => b.id === existingBatchId) : null;
    if (batch && batch.status === 'cancelled') {
      throw new Error(`Batch ${existingBatchId} was cancelled.`);
    }
    const batchId = batch
      ? batch.id
      : existingBatchId || `nb3b_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

    const defaultSourceSession = normalizeSourceSession(payload.sourceSession || {
      tabLabel: payload.sourceTabLabel || payload.source_tab_label,
      chatId: payload.sourceChatId || payload.source_chat_id,
      conversationId: payload.sourceConversationId || payload.source_conversation_id,
      repoPath: payload.sourceRepoPath || payload.source_repo_path,
      wakeMode: payload.wakeMode || payload.wake_mode,
    });

    let nextOrder = this._state.items.reduce((mx, it) => Math.max(mx, Number(it.order) || 0), -1) + 1;
    const normalizedItems = [];
    for (const rawItem of rawItems) {
      const norm = normalizeNb3ItemInput(
        {
          ...rawItem,
          notifyOnItem: rawItem.notifyOnItem ?? rawItem.notify_on_item ?? onItemComplete,
        },
        {
          defaultRepo: rawItem.repo || defaultRepo,
          defaultBatchId: batchId,
          defaultDestDir,
          defaultSourceSession,
          allowedRepos,
          legacyDir: this.legacyDir,
        },
      );
      const nowIso = new Date().toISOString();
      normalizedItems.push({
        ...norm,
        order: nextOrder++,
        status: 'queued',
        attempts: 0,
        networkFailures: 0,
        nextRetryAt: null,
        lastError: null,
        workerConvId: null,
        rawOutputPath: null,
        deliveredPath: null,
        sha256: null,
        width: null,
        height: null,
        bytes: null,
        deliveryNotifiedAt: null,
        wakeupDispatchedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });
    }

    const first = normalizedItems[0];
    const resolvedDestDir = defaultDestDir
      ? resolveConfinedWritePath(defaultDestDir, {
          repoRoot: first.repoPath,
          legacyDir: this.legacyDir,
          allowLegacy: first.kind === 'legacy',
          allowDir: true,
        }).fullPath
      : path.dirname(first.destPath);
    const manifestPath = path.join(resolvedDestDir, NB3_MANIFEST_FILENAME);
    const nowIso = new Date().toISOString();

    if (!batch) {
      batch = {
        id: batchId,
        label: String(payload.label || first.label || `NB3 Batch (${normalizedItems.length})`).trim().slice(0, 140),
        repo: first.repo,
        repoPath: first.repoPath,
        delivery: {
          destDir: resolvedDestDir,
          manifestPath,
          onItemComplete,
          onBatchComplete,
        },
        sourceSession: first.sourceSession,
        status: 'queued',
        itemIds: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };
      this._state.batches.unshift(batch);
    }

    for (const item of normalizedItems) {
      this._state.items.push(item);
      batch.itemIds.push(item.id);
    }
    this._refreshBatchStatus(batch);
    this._persist();

    for (const item of normalizedItems) {
      this._emit('nb3_job', { action: 'queued', item: { ...item }, status: this.getStatus() });
    }
    this._emit('nb3_batch', { action: 'queued', batch: { ...batch }, status: this.getStatus() });
    this._schedulePump();

    return {
      ok: true,
      batch: { ...batch },
      items: normalizedItems.map((it) => ({ ...it })),
      ...(normalizedItems.length === 1 ? { item: { ...normalizedItems[0] } } : {}),
      status: this.getStatus(),
    };
  }

  _refreshBatchStatus(batch) {
    if (!batch) return;
    const itemMap = new Map(this._state.items.map((it) => [it.id, it]));
    const items = batch.itemIds.map((id) => itemMap.get(id)).filter(Boolean);
    if (items.length === 0) {
      batch.status = 'cancelled';
      batch.completedAt = batch.completedAt || new Date().toISOString();
      batch.updatedAt = new Date().toISOString();
      return;
    }
    const anyRunning = items.some((it) => it.status === 'running' || it.status === 'validating');
    const anyQueued = items.some((it) => it.status === 'queued' || it.status === 'paused');
    if (anyRunning) {
      batch.status = 'running';
      batch.completedAt = null;
    } else if (anyQueued) {
      batch.status = items.some((it) => it.status === 'completed') ? 'running' : 'queued';
      batch.completedAt = null;
    } else {
      const completedCount = items.filter((it) => it.status === 'completed').length;
      const cancelledCount = items.filter((it) => it.status === 'cancelled').length;
      if (completedCount === items.length) batch.status = 'completed';
      else if (cancelledCount === items.length) batch.status = 'cancelled';
      else if (completedCount > 0) batch.status = 'partial';
      else batch.status = 'failed';
      batch.completedAt = batch.completedAt || new Date().toISOString();
    }
    batch.updatedAt = new Date().toISOString();
  }

  async control(payload = {}) {
    const action = String(payload?.action || '').trim().toLowerCase();
    const itemId = String(payload?.itemId ?? payload?.item_id ?? '').trim();
    const batchId = String(payload?.batchId ?? payload?.batch_id ?? '').trim();

    switch (action) {
      case 'pause': {
        this._state.paused = true;
        this._state.pauseReason = String(payload?.reason || 'Paused by user').trim();
        this._state.resumeAt = payload?.resumeAt ? String(payload.resumeAt) : null;
        this._persist();
        this._emit('nb3_quota', {
          action: 'paused',
          paused: true,
          pauseReason: this._state.pauseReason,
          resumeAt: this._state.resumeAt,
          status: this.getStatus(),
        });
        return { ok: true, action: 'pause', status: this.getStatus() };
      }

      case 'resume': {
        this._state.paused = false;
        this._state.pauseReason = null;
        this._state.resumeAt = null;
        for (const it of this._state.items) {
          if (it.status === 'paused') {
            it.status = 'queued';
            it.nextRetryAt = null;
            it.updatedAt = new Date().toISOString();
          }
        }
        this._persist();
        this._emit('nb3_quota', {
          action: 'resumed',
          paused: false,
          status: this.getStatus(),
        });
        this._schedulePump();
        return { ok: true, action: 'resume', status: this.getStatus() };
      }

      case 'set_concurrency': {
        const val = Number(payload?.concurrency);
        if (!Number.isFinite(val)) {
          throw new Error('concurrency must be an integer between 1 and 8.');
        }
        this._state.concurrency = Math.max(1, Math.min(8, Math.trunc(val)));
        this._persist();
        this._schedulePump();
        return { ok: true, action: 'set_concurrency', concurrency: this._state.concurrency, status: this.getStatus() };
      }

      case 'cancel': {
        const targets = itemId
          ? this._state.items.filter((it) => it.id === itemId)
          : batchId
            ? this._state.items.filter((it) => it.batchId === batchId)
            : [];
        if (targets.length === 0) {
          throw new Error(`No matching NB3 items found to cancel (${itemId || batchId || 'missing id'}).`);
        }
        const affectedBatches = new Set();
        for (const it of targets) {
          if (TERMINAL_ITEM_STATUSES.has(it.status)) continue;
          const active = this._activeChildren.get(it.id);
          if (active) {
            active.cancelled = true;
            killChildTree(active.child);
          }
          it.status = 'cancelled';
          it.lastError = 'Cancelled';
          it.completedAt = new Date().toISOString();
          it.updatedAt = it.completedAt;
          if (it.batchId) affectedBatches.add(it.batchId);
          this._emit('nb3_job', { action: 'cancelled', item: { ...it } });
        }
        for (const bid of affectedBatches) {
          const b = this._state.batches.find((x) => x.id === bid);
          this._refreshBatchStatus(b);
          if (b) this._emit('nb3_batch', { action: 'updated', batch: { ...b } });
        }
        this._persist();
        return { ok: true, action: 'cancel', affected: targets.length, status: this.getStatus() };
      }

      case 'remove': {
        if (!itemId && !batchId) {
          throw new Error('itemId or batchId is required for action="remove".');
        }
        const toRemove = this._state.items.filter((it) => (itemId ? it.id === itemId : it.batchId === batchId));
        if (toRemove.length === 0) {
          throw new Error(`No matching NB3 items found to remove (${itemId || batchId}).`);
        }
        const removeIds = new Set(toRemove.map((it) => it.id));
        const affectedBatches = new Set();
        for (const it of toRemove) {
          const active = this._activeChildren.get(it.id);
          if (active) {
            active.removed = true;
            active.cancelled = true;
            killChildTree(active.child);
          }
          this._activeRuns.delete(it.id);
          if (it.batchId) affectedBatches.add(it.batchId);
        }
        this._state.items = this._state.items.filter((it) => !removeIds.has(it.id));
        for (const b of this._state.batches) {
          b.itemIds = b.itemIds.filter((id) => !removeIds.has(id));
          if (affectedBatches.has(b.id)) this._refreshBatchStatus(b);
        }
        if (batchId) {
          this._state.batches = this._state.batches.filter((b) => b.id !== batchId);
        }
        this._reindexOrder();
        this._persist();
        for (const it of toRemove) {
          this._emit('nb3_job', { action: 'removed', itemId: it.id, batchId: it.batchId });
        }
        return { ok: true, action: 'remove', removed: toRemove.length, status: this.getStatus() };
      }

      case 'reorder': {
        const orderedIds = Array.isArray(payload?.orderedIds ?? payload?.ordered_ids)
          ? (payload.orderedIds ?? payload.ordered_ids).map(String)
          : null;
        if (orderedIds && orderedIds.length > 0) {
          const map = new Map(this._state.items.map((it) => [it.id, it]));
          const next = [];
          const seen = new Set();
          for (const id of orderedIds) {
            const found = map.get(id);
            if (found && !seen.has(id)) {
              seen.add(id);
              next.push(found);
            }
          }
          for (const it of this._state.items) {
            if (!seen.has(it.id)) next.push(it);
          }
          this._state.items = next;
          this._reindexOrder();
          this._persist();
          return { ok: true, action: 'reorder', items: this.listItems(), status: this.getStatus() };
        }

        if (!itemId) {
          throw new Error('reorder requires orderedIds or itemId + (newIndex | direction).');
        }
        const activeItems = this._state.items
          .filter((it) => !TERMINAL_ITEM_STATUSES.has(it.status))
          .sort((a, b) => this._compareActiveQueueOrder(a, b));
        const terminalItems = this._state.items.filter((it) => TERMINAL_ITEM_STATUSES.has(it.status));

        const curIdx = activeItems.findIndex((it) => it.id === itemId);
        if (curIdx === -1) {
          const exists = this._state.items.find((it) => it.id === itemId);
          if (!exists) throw new Error(`NB3 item not found: ${itemId}`);
          throw new Error(`Cannot reorder terminal NB3 item (${exists.status}): ${itemId}`);
        }

        const minMovableIdx = activeItems.filter((it) => it.status === 'running' || it.status === 'validating').length;
        let targetIdx = curIdx;
        if (payload?.newIndex !== undefined || payload?.new_index !== undefined) {
          const rawIdx = Number(payload.newIndex ?? payload.new_index);
          if (!Number.isFinite(rawIdx)) throw new Error('newIndex must be a number.');
          targetIdx = Math.max(minMovableIdx, Math.min(activeItems.length - 1, Math.trunc(rawIdx)));
        } else {
          const dir = String(payload?.direction || '').trim().toLowerCase();
          if (dir === 'up') targetIdx = Math.max(minMovableIdx, curIdx - 1);
          else if (dir === 'down') targetIdx = Math.min(activeItems.length - 1, curIdx + 1);
          else if (dir === 'top') targetIdx = minMovableIdx;
          else if (dir === 'bottom') targetIdx = activeItems.length - 1;
          else throw new Error('reorder direction must be up, down, top, or bottom.');
        }

        if (targetIdx !== curIdx) {
          const [moved] = activeItems.splice(curIdx, 1);
          const neighbor = activeItems[Math.min(targetIdx, activeItems.length - 1)];
          if (neighbor) {
            moved.priority = Number.isFinite(Number(neighbor.priority)) ? Number(neighbor.priority) : moved.priority;
          }
          activeItems.splice(targetIdx, 0, moved);
          this._state.items = [...activeItems, ...terminalItems];
          this._reindexOrder();
          this._persist();
        }
        return { ok: true, action: 'reorder', itemId, newIndex: targetIdx, status: this.getStatus() };
      }

      case 'retry': {
        const targets = itemId
          ? this._state.items.filter((it) => it.id === itemId)
          : batchId
            ? this._state.items.filter((it) => it.batchId === batchId && (it.status === 'failed' || it.status === 'cancelled'))
            : [];
        if (targets.length === 0) {
          throw new Error(`No retryable NB3 items found (${itemId || batchId || 'missing id'}).`);
        }
        const affectedBatches = new Set();
        for (const it of targets) {
          if (it.status === 'running' || it.status === 'validating') continue;
          it.status = 'queued';
          it.attempts = 0;
          it.networkFailures = 0;
          it.nextRetryAt = null;
          it.lastError = null;
          it.completedAt = null;
          it.updatedAt = new Date().toISOString();
          if (it.batchId) affectedBatches.add(it.batchId);
          this._emit('nb3_job', { action: 'requeued', item: { ...it } });
        }
        for (const bid of affectedBatches) {
          const b = this._state.batches.find((x) => x.id === bid);
          this._refreshBatchStatus(b);
        }
        this._persist();
        this._schedulePump();
        return { ok: true, action: 'retry', retried: targets.length, status: this.getStatus() };
      }

      case 'import_legacy': {
        return this.importLegacyQueue({ legacyDir: payload?.legacyDir || payload?.dir || '' });
      }

      case 'supersede_legacy': {
        if (payload?.confirm !== true) {
          throw new Error('Confirmation required: pass confirm=true to stop legacy rodar.py and take over the queue.');
        }
        const confinedLegacyDir = resolveConfinedLegacyDir(payload?.legacyDir || payload?.dir || '', {
          configuredLegacyDir: this.legacyDir,
          allowedRepos: this._getAllowedRepos(),
        });
        const stopRes = await this._stopLegacyFn();
        this._legacyProbeCache = { ts: 0, value: { lockHeld: false, active: false, pids: [] } };
        const postProbe = this._getLegacyStatus();
        if (postProbe.legacyLockHeld) {
          throw new Error('Failed to release legacy rodando.trava lock while stopping rodar.py.');
        }
        const imp = this.importLegacyQueue({ legacyDir: confinedLegacyDir });
        this._schedulePump();
        return {
          ok: true,
          action: 'supersede_legacy',
          stoppedPids: stopRes?.pids || [],
          imported: imp.imported,
          updated: imp.updated,
          status: this.getStatus(),
        };
      }

      default:
        throw new Error(
          `Unknown NB3 control action "${action}". Use remove, cancel, reorder, pause, resume, retry, set_concurrency, import_legacy, or supersede_legacy.`,
        );
    }
  }

  importLegacyQueue({ legacyDir = '' } = {}) {
    const dir = resolveConfinedLegacyDir(legacyDir, {
      configuredLegacyDir: this.legacyDir,
      allowedRepos: this._getAllowedRepos(),
    });
    const filaPath = path.join(dir, 'fila.json');
    const estadoPath = path.join(dir, 'estado.json');
    if (!fs.existsSync(filaPath)) {
      throw new Error(`Legacy fila.json not found at ${filaPath}`);
    }
    const fila = JSON.parse(stripBom(fs.readFileSync(filaPath, 'utf8')));
    const estado = fs.existsSync(estadoPath) ? JSON.parse(stripBom(fs.readFileSync(estadoPath, 'utf8'))) : {};
    const trabalhos = Array.isArray(fila?.trabalhos) ? fila.trabalhos : [];

    const legacyStatus = this._getLegacyStatus();
    const existingByLegacyId = new Map();
    for (const it of this._state.items) {
      if (it.kind === 'legacy' && it.legacyId) {
        existingByLegacyId.set(it.legacyId, it);
      }
    }

    const batchId = 'nb3b_legacy_fila';
    let batch = this._state.batches.find((b) => b.id === batchId);
    const nowIso = new Date().toISOString();
    const realLegacyDir = fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
    if (!batch) {
      batch = {
        id: batchId,
        label: 'Legacy NB3 Queue (fila.json)',
        repo: 'legacy',
        repoPath: realLegacyDir,
        delivery: {
          destDir: path.join(realLegacyDir, 'saida'),
          manifestPath: path.join(realLegacyDir, 'saida', NB3_MANIFEST_FILENAME),
          onItemComplete: false,
          onBatchComplete: true,
        },
        sourceSession: { kind: 'legacy', tabLabel: null, chatId: null, conversationId: null, repoPath: realLegacyDir, wakeMode: 'inbox' },
        status: 'queued',
        itemIds: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };
      this._state.batches.push(batch);
    }

    let imported = 0;
    let updated = 0;
    let skippedDone = 0;
    let nextOrder = this._state.items.reduce((mx, it) => Math.max(mx, Number(it.order) || 0), -1) + 1;

    for (const t of trabalhos) {
      if (!t || !t.id) continue;
      const safeId = sanitizeLegacySegment(t.id, 'trabalho.id');
      const est = estado[safeId] || {};
      const isDone = est.situacao === 'feita' || est.situacao === 'janai';
      const existing = existingByLegacyId.get(safeId);
      if (existing) {
        if (isDone && existing.status !== 'completed') {
          existing.status = 'completed';
          existing.completedAt = existing.completedAt || nowIso;
          existing.updatedAt = nowIso;
          updated += 1;
        }
        continue;
      }
      if (isDone) {
        skippedDone += 1;
        continue;
      }

      const tela = Array.isArray(t.tela) && t.tela.length === 2 ? t.tela : [1024, 1024];
      const aspectRatio = tela[0] === tela[1] ? '1:1' : '16:9';
      const rawFirstPiece = Array.isArray(t.pecas) && t.pecas[0] ? t.pecas[0][0] : null;
      let inputPath = null;
      if (rawFirstPiece !== null && rawFirstPiece !== undefined && String(rawFirstPiece).trim() !== '') {
        const safePiece = sanitizeLegacySegment(rawFirstPiece, 'pecas[0][0]');
        const candidateRel = path.posix.join('fontes', `${safePiece}.png`);
        try {
          const confined = resolveConfinedReadPath(candidateRel, {
            repoRoot: realLegacyDir,
            legacyDir: realLegacyDir,
            allowLegacy: true,
          });
          inputPath = confined.fullPath;
        } catch (err) {
          if (/forbidden|traversal|symlink|sensitive|escaped/i.test(err?.message || '')) {
            err.statusCode = 403;
            throw err;
          }
          inputPath = null;
        }
      }
      const destConfined = resolveConfinedWritePath(path.posix.join('saida', `${safeId}.jpg`), {
        repoRoot: realLegacyDir,
        legacyDir: realLegacyDir,
        allowLegacy: true,
        allowDir: false,
      });

      const item = {
        id: `nb3_leg_${safeId}`,
        batchId,
        legacyId: safeId,
        label: safeId,
        kind: 'legacy',
        priority: Math.max(0, 10 - (Number(t.fase) || 0)),
        order: nextOrder++,
        repo: String(t.jogo || 'legacy'),
        repoPath: realLegacyDir,
        inputPath,
        inputRelPath: inputPath ? path.relative(realLegacyDir, inputPath).replace(/\\/g, '/') : null,
        destPath: destConfined.fullPath,
        destRelPath: destConfined.relPath,
        prompt: buildLegacyPrompt(t, est.recado || ''),
        aspectRatio,
        resolution: 'highest',
        model: 'gemini-helium-low',
        mode: VALID_MODES.has(t.tipo) ? t.tipo : 'generic',
        metadata: { trabalho: t, sourceType: 'legacy_fila', legacyFase: t.fase, recado: est.recado || '' },
        status: 'queued',
        attempts: Number(est.tentativas) || 0,
        maxAttempts: 3,
        networkFailures: Number(est.falhas) || 0,
        nextRetryAt: null,
        lastError: est.nota || null,
        workerConvId: null,
        rawOutputPath: null,
        deliveredPath: null,
        sha256: null,
        width: null,
        height: null,
        bytes: null,
        notifyOnItem: false,
        deliveryNotifiedAt: null,
        wakeupDispatchedAt: null,
        sourceSession: batch.sourceSession,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };
      this._state.items.push(item);
      batch.itemIds.push(item.id);
      imported += 1;
    }

    this._refreshBatchStatus(batch);
    this._persist();
    this._emit('nb3_batch', { action: 'legacy_imported', batch: { ...batch }, imported, updated, legacyLockHeld: legacyStatus.legacyLockHeld });

    return {
      ok: true,
      action: 'import_legacy',
      imported,
      updated,
      skippedDone,
      legacyActive: legacyStatus.legacyActive,
      legacyLockHeld: legacyStatus.legacyLockHeld,
      status: this.getStatus(),
    };
  }

  start() {
    if (this._started) return;
    this._started = true;
    this._stopped = false;
    this._timer = setInterval(() => {
      void this._pump();
    }, this.workerTickMs);
    this._timer.unref?.();
    this._schedulePump();
  }

  async stop() {
    this._stopped = true;
    this._started = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    for (const active of this._activeChildren.values()) {
      active.cancelled = true;
      killChildTree(active.child);
    }
    this._activeChildren.clear();
  }

  _schedulePump() {
    if (!this._started || this._stopped) return;
    if (this._pumpScheduled) return;
    this._pumpScheduled = true;
    setImmediate(() => {
      this._pumpScheduled = false;
      void this._pump();
    });
  }

  async _pump() {
    if (!this._started || this._stopped || this._pumpInFlight) return;
    this._pumpInFlight = true;
    try {
      const nowMs = Date.now();
      if (this._state.paused) {
        const resumeMs = this._state.resumeAt ? Date.parse(this._state.resumeAt) : NaN;
        if (Number.isFinite(resumeMs) && nowMs >= resumeMs && /quota|429/i.test(String(this._state.pauseReason || ''))) {
          this._state.paused = false;
          this._state.pauseReason = null;
          this._state.resumeAt = null;
          this._persist();
          this._emit('nb3_quota', { action: 'resumed', paused: false, status: this.getStatus() });
        } else {
          return;
        }
      }

      const slots = Math.max(0, this._state.concurrency - this._activeRuns.size);
      if (slots <= 0) return;

      const legacy = this._getLegacyStatus();
      const candidates = this._state.items
        .filter((it) => {
          if (it.status !== 'queued') return false;
          if (this._activeRuns.has(it.id)) return false;
          if (it.kind === 'legacy' && legacy.legacyLockHeld) return false;
          if (it.nextRetryAt) {
            const retryMs = Date.parse(it.nextRetryAt);
            if (Number.isFinite(retryMs) && nowMs < retryMs) return false;
          }
          return true;
        })
        .sort((a, b) => {
          if ((b.priority ?? 5) !== (a.priority ?? 5)) return (b.priority ?? 5) - (a.priority ?? 5);
          if ((a.order ?? 0) !== (b.order ?? 0)) return (a.order ?? 0) - (b.order ?? 0);
          return (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0);
        });

      if (candidates.length === 0) return;

      if (nowMs - this._lastUsageCheckAtMs >= this.usageCheckIntervalMs) {
        this._lastUsageCheckAtMs = nowMs;
        try {
          const usage = await this._checkUsageFn();
          if (usage) {
            this._quota = {
              weeklyRemainingPct: usage.weeklyRemainingPct ?? null,
              fiveHourRemainingPct: usage.fiveHourRemainingPct ?? null,
              checkedAt: usage.checkedAt || new Date(nowMs).toISOString(),
              resetAt: usage.resetAt || null,
            };
            if (usage.shouldPause) {
              this._state.paused = true;
              this._state.pauseReason = usage.pauseReason || 'quota_reserve';
              this._state.resumeAt = usage.resetAt || new Date(nowMs + (usage.waitMs || 3600_000)).toISOString();
              this._persist();
              this._emit('nb3_quota', {
                action: 'paused',
                paused: true,
                pauseReason: this._state.pauseReason,
                resumeAt: this._state.resumeAt,
                quota: { ...this._quota },
                status: this.getStatus(),
              });
              return;
            }
          }
        } catch {
          // non-fatal usage check failure
        }
      }

      for (const item of candidates.slice(0, slots)) {
        if (this._state.paused || this._stopped) break;
        this._launchItem(item);
      }
    } finally {
      this._pumpInFlight = false;
    }
  }

  _launchItem(item) {
    this._activeRuns.add(item.id);
    item.status = 'running';
    item.nextRetryAt = null;
    item.updatedAt = new Date().toISOString();
    const batch = item.batchId ? this._state.batches.find((b) => b.id === item.batchId) : null;
    this._refreshBatchStatus(batch);
    this._persist();
    this._emit('nb3_job', { action: 'started', item: { ...item } });

    void this._processItem(item).finally(() => {
      this._activeRuns.delete(item.id);
      this._activeChildren.delete(item.id);
      if (!this._stopped) this._schedulePump();
    });
  }

  _isItemAborted(item) {
    if (!item || this._stopped || item.status === 'cancelled') return true;
    const stillPresent = this._state.items.some((it) => it.id === item.id);
    if (!stillPresent) return true;
    const activeMeta = this._activeChildren.get(item.id);
    return Boolean(activeMeta?.removed || activeMeta?.cancelled);
  }

  async _processItem(item) {
    let runRes = null;
    for (let mfAttempt = 0; mfAttempt < 6; mfAttempt++) {
      if (this._isItemAborted(item)) return;
      try {
        runRes = await this._runAgyFn({
          item: { ...item },
          registerChild: (child) => {
            if (this._isItemAborted(item)) {
              killChildTree(child);
              return;
            }
            this._activeChildren.set(item.id, { child, cancelled: false, removed: false });
          },
        });
      } catch (err) {
        runRes = { ok: false, error: err?.message || String(err), outputText: '' };
      }

      if (this._isItemAborted(item)) {
        return;
      }

      const combinedText = `${runRes?.outputText || ''}\n${runRes?.error || ''}`;
      if (runRes?.outputPath || !/missing field/i.test(combinedText)) {
        break;
      }
    }

    if (this._isItemAborted(item)) return;

    const outputPath = runRes?.outputPath ? path.resolve(String(runRes.outputPath)) : null;
    if (!outputPath || !fs.existsSync(outputPath)) {
      const errText = redactSecrets(`${runRes?.error || ''} ${runRes?.outputText || ''}`.trim()).slice(0, 400);
      const resetSecs = parseRetryAfterSeconds(errText);
      if (resetSecs > 0) {
        const resumeAt = new Date(Date.now() + (resetSecs + 120) * 1000).toISOString();
        item.status = 'queued';
        item.updatedAt = new Date().toISOString();
        this._state.paused = true;
        this._state.pauseReason = 'rate_limit_429';
        this._state.resumeAt = resumeAt;
        const batch = item.batchId ? this._state.batches.find((b) => b.id === item.batchId) : null;
        this._refreshBatchStatus(batch);
        this._persist();
        this._emit('nb3_quota', {
          action: 'paused',
          paused: true,
          pauseReason: this._state.pauseReason,
          resumeAt,
          status: this.getStatus(),
        });
        return;
      }

      if (NETWORK_ERR_RE.test(errText) || /missing field/i.test(errText)) {
        item.networkFailures = (Number(item.networkFailures) || 0) + 1;
        const delayMs = this.retryBackoffBaseMs * Math.min(item.networkFailures, 12);
        item.status = 'queued';
        item.nextRetryAt = new Date(Date.now() + delayMs).toISOString();
        item.lastError = errText || 'Transient network/service error';
        item.updatedAt = new Date().toISOString();
        this._persist();
        this._emit('nb3_job', { action: 'retry_scheduled', item: { ...item } });
        return;
      }

      item.attempts = (Number(item.attempts) || 0) + 1;
      item.lastError = errText || 'NB3 did not produce an output image.';
      item.updatedAt = new Date().toISOString();
      if (item.attempts < (item.maxAttempts || 3)) {
        item.status = 'queued';
        this._persist();
        this._emit('nb3_job', { action: 'retrying', item: { ...item } });
        return;
      }

      item.status = 'failed';
      item.completedAt = new Date().toISOString();
      await this._finalizeItemLifecycle(item);
      return;
    }

    // Deliver and verify output file
    try {
      if (this._isItemAborted(item)) return;
      item.status = 'validating';
      item.rawOutputPath = outputPath;
      item.workerConvId = runRes?.conversationId ? String(runRes.conversationId) : null;
      item.updatedAt = new Date().toISOString();
      this._persist();

      if (this._isItemAborted(item)) return;
      const delivered = await this._deliverAndVerifyItem(item, outputPath);
      if (this._isItemAborted(item)) return;

      item.attempts = (Number(item.attempts) || 0) + 1;
      item.deliveredPath = delivered.deliveredPath;
      item.destPath = delivered.deliveredPath;
      if (item.repoPath && isInsideRoot(delivered.deliveredPath, item.repoPath)) {
        item.destRelPath = path.relative(item.repoPath, delivered.deliveredPath).replace(/\\/g, '/');
      }
      item.sha256 = delivered.sha256;
      item.bytes = delivered.bytes;
      item.width = delivered.dimensions.width;
      item.height = delivered.dimensions.height;
      item.lastError = null;
      item.status = 'completed';
      item.completedAt = new Date().toISOString();
      item.updatedAt = item.completedAt;
      await this._finalizeItemLifecycle(item);
    } catch (err) {
      if (this._isItemAborted(item)) return;
      item.attempts = (Number(item.attempts) || 0) + 1;
      item.lastError = redactSecrets(err?.message || String(err));
      item.updatedAt = new Date().toISOString();
      if (item.attempts < (item.maxAttempts || 3)) {
        item.status = 'queued';
        this._persist();
        this._emit('nb3_job', { action: 'retrying', item: { ...item } });
      } else {
        item.status = 'failed';
        item.completedAt = new Date().toISOString();
        await this._finalizeItemLifecycle(item);
      }
    }
  }

  async _runPythonScript(args, { cwd = process.cwd(), timeout = 30_000 } = {}) {
    const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
    let lastErr = null;
    for (const exe of candidates) {
      try {
        return await execFileAsync(exe, args, { cwd, windowsHide: true, timeout });
      } catch (err) {
        lastErr = err;
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
    }
    throw lastErr || new Error('Python interpreter not found');
  }

  async _composeLegacyInput(item, stagedPath) {
    const legacyDir = item.repoPath || this.legacyDir;
    const rodarPath = legacyDir ? path.join(legacyDir, 'rodar.py') : '';
    const trabalho = item.metadata?.trabalho;
    if (item.kind === 'legacy' && trabalho && legacyDir && fs.existsSync(rodarPath)) {
      const pyCode = [
        'import importlib.util, json, sys',
        'from pathlib import Path',
        'g = Path(sys.argv[1])',
        "spec = importlib.util.spec_from_file_location('nb3_rodar_mod', str(g / 'rodar.py'))",
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        't = mod.TR.get(sys.argv[2]) or json.loads(sys.argv[3])',
        "mod.entrada(t).save(sys.argv[4], 'PNG')",
      ].join('\n');
      try {
        await this._runPythonScript(
          ['-c', pyCode, legacyDir, String(item.legacyId || trabalho.id || ''), JSON.stringify(trabalho), stagedPath],
          { cwd: legacyDir, timeout: 30_000 },
        );
        if (fs.existsSync(stagedPath) && fs.statSync(stagedPath).size > 0) {
          return stagedPath;
        }
      } catch {
        // fallback below if rodar.py dependencies are absent in test/minimal environments
      }
    }
    if (item.inputPath && fs.existsSync(item.inputPath)) {
      fs.copyFileSync(item.inputPath, stagedPath);
      return stagedPath;
    }
    return '';
  }

  async _convertImageToJpeg(srcPath, tmpOutPath) {
    const pyCode = [
      'import sys',
      'from PIL import Image',
      "im = Image.open(sys.argv[1]).convert('RGB')",
      "im.save(sys.argv[2], 'JPEG', quality=96, subsampling=0)",
    ].join('\n');
    await this._runPythonScript(['-c', pyCode, srcPath, tmpOutPath], { timeout: 20_000 });
    return fs.readFileSync(tmpOutPath);
  }

  async _deliverAndVerifyItem(item, outputPath) {
    let targetDestRaw = item.destPath;
    let srcBuf = fs.readFileSync(outputPath);
    if (srcBuf.length === 0) {
      throw new Error('Generated output image is empty.');
    }

    const srcInfo = parseImageDimensions(srcBuf);
    const wantsJpeg = /\.(?:jpe?g)$/i.test(targetDestRaw);
    if (item.kind === 'legacy' && wantsJpeg && srcInfo.format && srcInfo.format !== 'jpeg') {
      const tmpConvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nb3-jpg-'));
      try {
        const tmpJpg = path.join(tmpConvDir, 'converted.jpg');
        const converted = await this._convertImageToJpeg(outputPath, tmpJpg);
        if (converted.length > 0 && parseImageDimensions(converted).format === 'jpeg') {
          srcBuf = converted;
        } else {
          targetDestRaw = targetDestRaw.replace(/\.[^.]+$/, `.${srcInfo.format}`);
        }
      } catch {
        // Never write raw PNG/WebP bytes into a .jpg file when conversion isn't available
        targetDestRaw = targetDestRaw.replace(/\.[^.]+$/, `.${srcInfo.format}`);
      } finally {
        try {
          fs.rmSync(tmpConvDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    const destResolved = resolveConfinedWritePath(targetDestRaw, {
      repoRoot: item.repoPath,
      legacyDir: this.legacyDir,
      allowLegacy: item.kind === 'legacy',
      allowDir: false,
    });
    const expectedSha = crypto.createHash('sha256').update(srcBuf).digest('hex');
    writeFileAtomicSync(destResolved.fullPath, srcBuf);

    if (!fs.existsSync(destResolved.fullPath)) {
      throw new Error(`Delivered file missing after write: ${destResolved.fullPath}`);
    }
    const verified = computeSha256File(destResolved.fullPath);
    if (verified.sha256 !== expectedSha) {
      throw new Error(`Delivered file SHA-256 mismatch for ${destResolved.fullPath}`);
    }
    return {
      deliveredPath: destResolved.fullPath,
      sha256: verified.sha256,
      bytes: verified.bytes,
      dimensions: verified.dimensions,
    };
  }

  async _syncLegacyEstado(item) {
    if (!item || item.kind !== 'legacy' || !item.legacyId) return;
    const legacyDir = item.repoPath || this.legacyDir;
    if (!legacyDir || !fs.existsSync(legacyDir)) return;
    const estadoPath = path.join(legacyDir, 'estado.json');
    const lockPath = path.join(legacyDir, 'estado.trava');
    const deadline = Date.now() + 3000;
    while (probeFileLockSync(lockPath).lockHeld && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (probeFileLockSync(lockPath).lockHeld) {
      return;
    }
    const cur = fs.existsSync(estadoPath) ? readJsonSafe(estadoPath, {}) : {};
    const prev = cur && typeof cur[item.legacyId] === 'object' ? cur[item.legacyId] : {};
    cur[item.legacyId] = {
      ...prev,
      tentativas: Number(item.attempts) || 1,
      ...(item.status === 'completed'
        ? { situacao: 'feita', nota: '', vista: false }
        : { situacao: 'janai', nota: String(item.lastError || '').slice(0, 300) }),
    };
    writeJsonAtomic(estadoPath, cur);
  }

  _writeBatchManifest(batch) {
    if (!batch?.delivery?.manifestPath) return null;
    const itemMap = new Map(this._state.items.map((it) => [it.id, it]));
    const items = batch.itemIds.map((id) => itemMap.get(id)).filter(Boolean);
    const manifest = {
      version: 1,
      batchId: batch.id,
      label: batch.label,
      repo: batch.repo,
      repoPath: batch.repoPath,
      status: batch.status,
      generatedAt: new Date().toISOString(),
      counts: {
        total: items.length,
        completed: items.filter((it) => it.status === 'completed').length,
        failed: items.filter((it) => it.status === 'failed').length,
        cancelled: items.filter((it) => it.status === 'cancelled').length,
      },
      items: items.map((it) => ({
        id: it.id,
        label: it.label,
        status: it.status,
        inputPath: it.inputPath,
        deliveredPath: it.deliveredPath,
        destRelPath: it.destRelPath,
        sha256: it.sha256,
        bytes: it.bytes,
        width: it.width,
        height: it.height,
        error: it.lastError,
        completedAt: it.completedAt,
      })),
    };
    writeJsonAtomic(batch.delivery.manifestPath, manifest);
    return batch.delivery.manifestPath;
  }

  async _finalizeItemLifecycle(item) {
    if (item.kind === 'legacy' && item.status !== 'cancelled') {
      try {
        await this._syncLegacyEstado(item);
      } catch {
        // non-fatal estado sync failure
      }
    }
    const batch = item.batchId ? this._state.batches.find((b) => b.id === item.batchId) : null;
    if (batch) {
      this._refreshBatchStatus(batch);
      this._writeBatchManifest(batch);
    }
    this._persist();

    this._emit('nb3_job', {
      action: item.status === 'completed' ? 'completed' : 'failed',
      item: { ...item },
    });

    if (item.notifyOnItem || batch?.delivery?.onItemComplete) {
      item.deliveryNotifiedAt = new Date().toISOString();
      this._persist();
      const itemPayload = {
        batchId: batch?.id || item.batchId,
        itemId: item.id,
        label: item.label,
        repo: item.repo,
        repoPath: item.repoPath,
        status: item.status,
        deliveredPath: item.deliveredPath,
        sha256: item.sha256,
        width: item.width,
        height: item.height,
        manifestPath: batch?.delivery?.manifestPath || null,
        sourceSession: item.sourceSession,
        autoWake: this.config.nb3AutoWake !== false,
      };
      this._emit('nb3_item_ready', itemPayload);
    }

    if (batch && TERMINAL_BATCH_STATUSES.has(batch.status) && batch.delivery?.onBatchComplete !== false) {
      await this._dispatchBatchCompletionWakeup(batch);
    }
  }

  async _dispatchBatchCompletionWakeup(batch) {
    const itemMap = new Map(this._state.items.map((it) => [it.id, it]));
    const items = batch.itemIds.map((id) => itemMap.get(id)).filter(Boolean);
    const completedItems = items.filter((it) => it.status === 'completed');
    const failedItems = items.filter((it) => it.status === 'failed');

    // Re-verify all delivered files exist and match sha256 before waking session
    for (const it of completedItems) {
      if (!it.deliveredPath || !fs.existsSync(it.deliveredPath)) {
        it.status = 'failed';
        it.lastError = 'Delivered output missing during final batch verification.';
      } else if (it.sha256) {
        const check = computeSha256File(it.deliveredPath);
        if (check.sha256 !== it.sha256) {
          it.status = 'failed';
          it.lastError = 'Delivered output sha256 mismatch during final batch verification.';
        }
      }
    }
    this._refreshBatchStatus(batch);
    const manifestPath = this._writeBatchManifest(batch);
    const nowIso = new Date().toISOString();
    for (const it of items) {
      it.wakeupDispatchedAt = nowIso;
    }
    this._persist();

    const finalCompleted = items.filter((it) => it.status === 'completed');
    const finalFailed = items.filter((it) => it.status === 'failed');
    const summary =
      `NB3 batch "${batch.label}" (${batch.id}) finished: ` +
      `${finalCompleted.length} completed, ${finalFailed.length} failed` +
      (manifestPath ? `. Manifest: ${manifestPath}` : '.');

    const batchPayload = {
      batchId: batch.id,
      label: batch.label,
      repo: batch.repo,
      repoPath: batch.repoPath,
      status: batch.status,
      manifestPath,
      summary,
      completedCount: finalCompleted.length,
      failedCount: finalFailed.length,
      deliveredFiles: finalCompleted.map((it) => it.deliveredPath),
      sourceSession: batch.sourceSession,
      autoWake: this.config.nb3AutoWake !== false,
    };

    // 1. SSE / EventEmitter (consumed by BridgeEventHub -> Tauri wakes Gemini Web tab + Desktop toast)
    this._emit('nb3_batch', { action: batch.status, batch: { ...batch }, summary });
    this._emit('nb3_batch_ready', batchPayload);

    // 2. Direct Antigravity session resume if requested and conversationId provided
    const src = batch.sourceSession || {};
    if (src.conversationId && src.wakeMode === 'resume_session' && this.config.nb3AutoWake !== false) {
      try {
        await this._resumeSessionFn({
          conversationId: src.conversationId,
          repoPath: src.repoPath || batch.repoPath,
          batch: { ...batch },
          manifestPath,
          summary,
          deliveredFiles: batchPayload.deliveredFiles,
        });
      } catch {
        // non-fatal; inbox fallback below still delivers notification
      }
    }

    // 3. Always write agy-memory inbox fallback for the originating repo
    const targetRepoPath = src.repoPath || batch.repoPath;
    if (targetRepoPath) {
      try {
        await this._memorySendFn({
          workspace: 'default',
          project: path.basename(targetRepoPath),
          repoPath: targetRepoPath,
          kind: 'handoff',
          fromAgent: 'nb3-queue',
          subject: `NB3 batch ${batch.id} ready (${finalCompleted.length} ok, ${finalFailed.length} failed)`,
          body: JSON.stringify({
            batchId: batch.id,
            status: batch.status,
            summary,
            manifestPath,
            deliveredFiles: batchPayload.deliveredFiles,
            failedItems: finalFailed.map((it) => ({ id: it.id, label: it.label, error: it.lastError })),
          }),
        });
      } catch {
        // non-fatal if agy-engine is unavailable
      }
    }
  }

  async _defaultCheckUsage() {
    const [exe, ...prefix] = resolveAgyCommand(this.config.agyBin);
    const { stdout } = await execFileAsync(exe, [...prefix, 'usage'], {
      windowsHide: true,
      timeout: 60_000,
    });
    return parseQuotaUsageOutput(stdout, {
      weeklyReservePct: this._state.weeklyReservePct,
    });
  }

  async _defaultRunAgy({ item, registerChild }) {
    const [exe, ...prefix] = resolveAgyCommand(this.config.agyBin);
    const brainDir =
      this.config.brainDir || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
    const cliBrainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nb3-'));

    try {
      let promptRef = item.inputPath || '';
      const ext = item.inputPath ? path.extname(item.inputPath) || '.png' : '.png';
      const stagedInput = path.join(tmpDir, `entrada${ext}`);
      const composed = await this._composeLegacyInput(item, stagedInput);
      if (composed) {
        promptRef = composed.replace(/\\/g, '/');
      }

      const aspectHint =
        item.aspectRatio && item.aspectRatio !== 'auto' ? ` Output aspect ratio ${item.aspectRatio}.` : '';
      const resHint =
        item.resolution && item.resolution !== 'highest' ? ` Target resolution ${item.resolution}.` : '';
      const fullPrompt =
        `Call the image generation tool (Nano Banana 3) EXACTLY ONCE, using ${promptRef} as the reference image. ` +
        `Never generate a second version, never clean up, convert, copy or move the result: just leave it where the tool saves it. ` +
        `WAIT until the image is finished before ending your turn. Then reply only with the full path of the generated file and the image model name.\n` +
        `${item.prompt}${aspectHint}${resHint}`;

      const args = [
        ...prefix,
        '--new-project',
        '--model',
        item.model || 'gemini-helium-low',
        '--mode',
        'accept-edits',
        '--print-timeout',
        '270s',
        '-p',
        fullPrompt,
      ];

      const startedAtMs = Date.now();
      return await new Promise((resolve) => {
        const child = spawn(exe, args, {
          cwd: tmpDir,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, AGY_TOOLKIT_DISABLE_LS_BRIDGE: '1' },
        });
        registerChild?.(child);

        const chunks = [];
        let settled = false;
        const finish = (err = null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const outputText = Buffer.concat(chunks).toString('utf8');
          const found =
            findGeneratedImageInOutput(outputText, cliBrainDir, startedAtMs) ||
            findGeneratedImageInOutput(outputText, brainDir, startedAtMs);
          resolve({
            ok: Boolean(found),
            outputPath: found,
            outputText,
            error: err ? err.message : found ? null : outputText.slice(-300),
          });
        };

        const timer = setTimeout(() => {
          killChildTree(child);
          finish(new Error('tempo esgotado'));
        }, this.agyTimeoutMs);
        timer.unref?.();

        child.stdout.on('data', (d) => chunks.push(d));
        child.stderr.on('data', (d) => chunks.push(d));
        child.on('error', (err) => finish(err));
        child.on('close', () => finish(null));
      });
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }

  async _defaultResumeSession({ conversationId, repoPath, summary }) {
    const bridge = readLsBridge(this.dataDir);
    if (bridge?.lsAddress && bridge?.csrfToken) {
      try {
        const res = await fetch(`http://${bridge.lsAddress}/product.v1.ConversationService/GetConversation`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': bridge.csrfToken,
          },
          body: JSON.stringify({ conversationId }),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          const rs = String(data?.state?.runState || data?.conversation?.state?.runState || '');
          if (rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING') {
            return { skipped: true, reason: `conversation_${rs}` };
          }
        }
      } catch {
        // proceed with CLI resume if GetConversation fails
      }
    }

    const [exe, ...prefix] = resolveAgyCommand(this.config.agyBin);
    const prompt = `${summary}\nPlease inspect and verify the delivered outputs listed in the manifest.`;
    await execFileAsync(
      exe,
      [...prefix, '--conversation', conversationId, '--mode', 'accept-edits', '--print-timeout', '120s', '-p', prompt],
      {
        cwd: repoPath && fs.existsSync(repoPath) ? repoPath : process.cwd(),
        windowsHide: true,
        timeout: 130_000,
        env: { ...process.env, AGY_TOOLKIT_DISABLE_LS_BRIDGE: '1' },
      },
    );
    return { resumed: true, conversationId };
  }

  async _defaultMemorySend(message) {
    const client = await loadAgyEngineClient();
    if (!client?.tryCallEngineSync) {
      return { used: false };
    }
    return client.tryCallEngineSync(
      'memory_op',
      {
        tool: 'memory_message_send',
        arguments: {
          workspace: message.workspace || 'default',
          project: message.project || 'default',
          repoPath: message.repoPath || '',
          kind: message.kind || 'handoff',
          fromAgent: message.fromAgent || 'nb3-queue',
          subject: String(message.subject || '').slice(0, 140),
          body: String(message.body || ''),
        },
      },
      2500,
    );
  }
}

export function createNb3QueueService(opts = {}) {
  return new Nb3QueueService(opts);
}
