import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  DriveService,
  createDriveService,
  escapeDriveQueryValue,
  parseGoogleClientJson,
  parseRcloneIniForDrive,
  redactDriveText,
} from '../src/gdrive.mjs';
import { createMcpDispatcher, TOOLS } from '../src/mcp.mjs';
import { createOrchestratorHttpServer } from '../src/http_server.mjs';
import { OrchestratorStore } from '../src/store.mjs';
import { LoopExecutor, buildFixPrompt, buildImplementPrompt } from '../src/executor.mjs';
import { parseArgs, runDriveCli } from '../src/cli.mjs';

function makeTmpDir(prefix = 'agy-gdrive-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function md5Hex(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

/**
 * Local in-process mock Google OAuth2 + Drive v3 REST + Resumable Upload (308 + 503 retry) server.
 */
async function startMockGoogleDriveServer() {
  let idSeq = 1;
  const folders = new Map(); // id -> { id, name, parents, mimeType, trashed }
  const files = new Map(); // id -> { id, name, parents, mimeType, data: Buffer, modifiedTime, webViewLink, trashed, corruptMd5 }
  const uploadSessions = new Map(); // sessionId -> { existingId, name, parents, mimeType, totalLength, chunks: Buffer[], received }
  const stats = {
    tokenExchanges: 0,
    tokenRefreshes: 0,
    folderCreates: 0,
    patchInits: 0,
    postInits: 0,
    chunk308Responses: 0,
    injected503Count: 0,
    lastCodeVerifier: null,
  };
  let failNextChunkPutWith503 = false;

  const parseQuery = (q) => {
    const out = {};
    const nameEq = /name\s*=\s*'((?:\\.|[^'])*)'/.exec(q);
    if (nameEq) out.name = nameEq[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    const nameContains = /name\s+contains\s+'((?:\\.|[^'])*)'/.exec(q);
    if (nameContains) out.nameContains = nameContains[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    const parentIn = /'([^']+)'\s+in\s+parents/.exec(q);
    if (parentIn) out.parent = parentIn[1];
    if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) out.onlyFolders = true;
    if (q.includes("mimeType != 'application/vnd.google-apps.folder'")) out.noFolders = true;
    return out;
  };

  const formatFileMeta = (f) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    size: f.data ? String(f.data.length) : undefined,
    md5Checksum: f.data ? (f.corruptMd5 ? '00000000000000000000000000000000' : md5Hex(f.data)) : undefined,
    modifiedTime: f.modifiedTime,
    webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`,
    trashed: Boolean(f.trashed),
  });

  const readBuf = (req) =>
    new Promise((resolve, reject) => {
      const parts = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => resolve(Buffer.concat(parts)));
      req.on('error', reject);
    });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${server.address().port}`);
    const p = url.pathname;

    // 1) OAuth Token endpoint
    if (req.method === 'POST' && p === '/oauth/token') {
      const raw = (await readBuf(req)).toString('utf8');
      const form = new URLSearchParams(raw);
      const grantType = form.get('grant_type');
      if (grantType === 'authorization_code') {
        stats.tokenExchanges += 1;
        stats.lastCodeVerifier = form.get('code_verifier');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'ya29.mock_initial_access_token_secret_12345',
            refresh_token: '1//mock_refresh_token_secret_67890',
            expires_in: 3600,
            token_type: 'Bearer',
            scope: 'https://www.googleapis.com/auth/drive',
          }),
        );
        return;
      }
      if (grantType === 'refresh_token') {
        stats.tokenRefreshes += 1;
        // Small delay so concurrent callers hit single-flight lock
        await new Promise((r) => setTimeout(r, 40));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `ya29.mock_refreshed_token_${stats.tokenRefreshes}_secret`,
            expires_in: 3600,
            token_type: 'Bearer',
          }),
        );
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      return;
    }

    // 2) Drive About
    if (req.method === 'GET' && p === '/drive/v3/about') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          user: { emailAddress: 'jael.test@example.com', displayName: 'Jael Test' },
          storageQuota: { limit: '16106127360', usage: '104857600' },
        }),
      );
      return;
    }

    // 3) Drive Files List / Query
    if (req.method === 'GET' && p === '/drive/v3/files') {
      const q = url.searchParams.get('q') || '';
      const parsed = parseQuery(q);
      const all = [...folders.values(), ...files.values()].filter((x) => !x.trashed);
      const matched = all.filter((item) => {
        if (parsed.onlyFolders && item.mimeType !== 'application/vnd.google-apps.folder') return false;
        if (parsed.noFolders && item.mimeType === 'application/vnd.google-apps.folder') return false;
        if (parsed.parent && !(item.parents || []).includes(parsed.parent)) return false;
        if (parsed.name && item.name !== parsed.name) return false;
        if (parsed.nameContains && !item.name.toLowerCase().includes(parsed.nameContains.toLowerCase())) return false;
        return true;
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: matched.map(formatFileMeta) }));
      return;
    }

    // 4) Drive Create Folder
    if (req.method === 'POST' && p === '/drive/v3/files') {
      const body = JSON.parse((await readBuf(req)).toString('utf8'));
      const id = `fld_${idSeq++}`;
      const folder = {
        id,
        name: body.name,
        parents: body.parents || ['root'],
        mimeType: body.mimeType || 'application/vnd.google-apps.folder',
        modifiedTime: new Date().toISOString(),
        trashed: false,
      };
      folders.set(id, folder);
      stats.folderCreates += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(formatFileMeta(folder)));
      return;
    }

    // 5) Drive File Metadata or Download
    const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
    if (req.method === 'GET' && fileMatch) {
      const id = decodeURIComponent(fileMatch[1]);
      const f = files.get(id);
      if (!f || f.trashed) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'File not found' } }));
        return;
      }
      if (url.searchParams.get('alt') === 'media') {
        res.writeHead(200, {
          'Content-Type': f.mimeType || 'application/octet-stream',
          'Content-Length': String(f.data.length),
        });
        res.end(f.data);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(formatFileMeta(f)));
      return;
    }

    // 6) Resumable Upload Initiation (POST new or PATCH existing)
    const uploadPatchMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(p);
    if ((req.method === 'POST' && p === '/upload/drive/v3/files') || (req.method === 'PATCH' && uploadPatchMatch)) {
      const existingId = uploadPatchMatch ? decodeURIComponent(uploadPatchMatch[1]) : null;
      const meta = JSON.parse((await readBuf(req)).toString('utf8') || '{}');
      const sid = `sess_${idSeq++}`;
      if (existingId) stats.patchInits += 1;
      else stats.postInits += 1;
      uploadSessions.set(sid, {
        existingId,
        name: meta.name,
        parents: meta.parents || (existingId && files.get(existingId)?.parents) || ['root'],
        mimeType: req.headers['x-upload-content-type'] || 'application/octet-stream',
        totalLength: Number(req.headers['x-upload-content-length'] || 0),
        buf: Buffer.alloc(0),
      });
      res.writeHead(200, {
        Location: `http://127.0.0.1:${server.address().port}/upload/session/${sid}`,
      });
      res.end();
      return;
    }

    // 7) Resumable Upload Chunk PUT
    const sessMatch = /^\/upload\/session\/([^/]+)$/.exec(p);
    if (req.method === 'PUT' && sessMatch) {
      const sid = sessMatch[1];
      const sess = uploadSessions.get(sid);
      if (!sess) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Session not found' } }));
        return;
      }
      const chunk = await readBuf(req);
      const rangeHeader = String(req.headers['content-range'] || '');

      // Status probe: bytes */total
      const probeMatch = /^bytes \*\/(\d+)$/.exec(rangeHeader);
      if (probeMatch) {
        const total = Number(probeMatch[1]);
        if (total === 0) {
          const id = sess.existingId || `fil_${idSeq++}`;
          const rec = {
            id,
            name: sess.name,
            parents: sess.parents,
            mimeType: sess.mimeType,
            data: Buffer.alloc(0),
            modifiedTime: new Date().toISOString(),
            trashed: false,
          };
          files.set(id, rec);
          uploadSessions.delete(sid);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(formatFileMeta(rec)));
          return;
        }
        const headers = sess.buf.length > 0 ? { Range: `bytes=0-${sess.buf.length - 1}` } : {};
        res.writeHead(308, headers);
        res.end();
        return;
      }

      if (failNextChunkPutWith503 && chunk.length > 0) {
        failNextChunkPutWith503 = false;
        stats.injected503Count += 1;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Transient backend error' } }));
        return;
      }

      const rangeMatch = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(rangeHeader);
      if (!rangeMatch) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Bad Content-Range: ${rangeHeader}` } }));
        return;
      }
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      const total = Number(rangeMatch[3]);
      if (start !== sess.buf.length) {
        res.writeHead(308, sess.buf.length > 0 ? { Range: `bytes=0-${sess.buf.length - 1}` } : {});
        res.end();
        return;
      }
      sess.buf = Buffer.concat([sess.buf, chunk]);
      if (end + 1 < total) {
        stats.chunk308Responses += 1;
        res.writeHead(308, { Range: `bytes=0-${sess.buf.length - 1}` });
        res.end();
        return;
      }

      const id = sess.existingId || `fil_${idSeq++}`;
      const rec = {
        id,
        name: sess.name,
        parents: sess.parents,
        mimeType: sess.mimeType,
        data: sess.buf,
        modifiedTime: new Date().toISOString(),
        trashed: false,
      };
      files.set(id, rec);
      uploadSessions.delete(sid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(formatFileMeta(rec)));
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    server,
    base,
    stats,
    folders,
    files,
    injectNextChunk503() {
      failNextChunkPutWith503 = true;
    },
    seedFile({ id, name, parentId = 'root', mimeType = 'application/octet-stream', data = Buffer.from('ok'), modifiedTime, corruptMd5 = false }) {
      const fid = id || `fil_${idSeq++}`;
      const rec = {
        id: fid,
        name,
        parents: [parentId],
        mimeType,
        data: Buffer.isBuffer(data) ? data : Buffer.from(data),
        modifiedTime: modifiedTime || new Date().toISOString(),
        trashed: false,
        corruptMd5,
      };
      files.set(fid, rec);
      return rec;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('Google Drive v3 OAuth PKCE S256, single-flight refresh, folder dedup, 308 chunked upload + 503 retry, PATCH in-place, 0-byte upload, MD5 download & ColabJobWatcher', async () => {
  const mock = await startMockGoogleDriveServer();
  const dataDir = makeTmpDir('agy-gdrive-data-');
  const repoDir = makeTmpDir('agy-gdrive-repo-');
  const events = [];

  try {
    const drive = createDriveService({
      dataDir,
      config: { allowedRepos: [repoDir] },
      oauthAuthUrl: `${mock.base}/oauth/auth`,
      oauthTokenUrl: `${mock.base}/oauth/token`,
      apiBaseUrl: `${mock.base}/drive/v3`,
      uploadBaseUrl: `${mock.base}/upload/drive/v3`,
      uploadChunkBytes: 256 * 1024, // 256 KiB chunks so 600 KiB exercises 3 chunks + 308
      retryBaseDelayMs: 5,
      watchPollIntervalMs: 60_000,
      allowEnvFallback: false,
      rcloneConfigPaths: [],
      detectDriveCandidatesFn: async () => [],
      onEvent: (type, data) => events.push({ type, data }),
    });

    assert.equal(drive.watcher.hasActiveTimer(), false, 'zero timers when no Colab jobs watching');

    // 1) Configure via Google Cloud OAuth installed clientJson
    const clientJson = JSON.stringify({
      installed: {
        client_id: 'mock-client-id.apps.googleusercontent.com',
        client_secret: 'GOCSPX-mock_secret_value_999',
      },
    });
    const cfgStatus = drive.configureDrive({ clientJson, defaultFolder: 'AGY-Colab' });
    assert.equal(cfgStatus.oauthConfigured, true);
    assert.equal(cfgStatus.connected, false);
    assert.equal(JSON.stringify(cfgStatus).includes('GOCSPX-'), false, 'clientSecret must never leak in status');

    // 2) OAuth 2.0 Loopback PKCE flow
    const flow = await drive.startDriveOAuthFlow({ timeoutMs: 10_000 });
    const parsedAuth = new URL(flow.authUrl);
    assert.equal(parsedAuth.searchParams.get('code_challenge_method'), 'S256');
    const stateParam = parsedAuth.searchParams.get('state');
    const challengeParam = parsedAuth.searchParams.get('code_challenge');
    const redirectUri = parsedAuth.searchParams.get('redirect_uri');
    assert.ok(redirectUri.startsWith('http://127.0.0.1:'));

    const cbResp = await fetch(`${redirectUri}?code=mock_auth_code_1&state=${encodeURIComponent(stateParam)}`);
    assert.equal(cbResp.status, 200);
    const connected = await flow.completionPromise;
    assert.equal(connected.connected, true);
    assert.equal(connected.backend, 'api');
    assert.equal(connected.accountEmail, 'jael.test@example.com');
    assert.equal(connected.storageLimitBytes, 16106127360);
    assert.equal(connected.storageUsedBytes, 104857600);

    // Verify PKCE S256 verifier matches challenge
    const expectedChallenge = crypto
      .createHash('sha256')
      .update(mock.stats.lastCodeVerifier)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    assert.equal(expectedChallenge, challengeParam);

    // Tokens persisted strictly in dataDir, not inside repo
    assert.ok(fs.existsSync(path.join(dataDir, 'gdrive-auth.json')));
    assert.equal(fs.existsSync(path.join(repoDir, 'gdrive-auth.json')), false);

    // 3) Single-flight token refresh when near expiry
    drive._auth.tokens.expiresAt = Date.now() + 10_000; // within 60s skew
    const [t1, t2, t3] = await Promise.all([
      drive.getValidAccessToken(),
      drive.getValidAccessToken(),
      drive.getValidAccessToken(),
    ]);
    assert.equal(t1, t2);
    assert.equal(t2, t3);
    assert.equal(mock.stats.tokenRefreshes, 1, 'concurrent refreshes must coalesce into 1 network call');

    // 4) Folder path resolution with special characters (escaped quotes) + concurrent serialized folder creation
    const [fId1, fId2, fId3] = await Promise.all([
      drive.resolveDriveFolderPath("AGY-Colab/Quo's Vadis/inbox", { createIfMissing: true }),
      drive.resolveDriveFolderPath("AGY-Colab/Quo's Vadis/inbox", { createIfMissing: true }),
      drive.resolveDriveFolderPath("AGY-Colab/Quo's Vadis/inbox", { createIfMissing: true }),
    ]);
    assert.equal(fId1, fId2);
    assert.equal(fId2, fId3);
    assert.equal(mock.stats.folderCreates, 3, 'concurrent folder creates must create each segment exactly once');
    assert.equal(escapeDriveQueryValue("a'b\\c"), "a\\'b\\\\c");

    // 5) Multi-chunk resumable upload (308 + injected 503 transient retry)
    const bigPayload = crypto.randomBytes(600 * 1024); // 600 KiB -> 3 chunks (256 + 256 + 88 KiB)
    const srcRel = 'packs/textures_in.zip';
    fs.mkdirSync(path.join(repoDir, 'packs'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, srcRel), bigPayload);

    mock.injectNextChunk503();
    const progressSamples = [];
    const up1 = await drive.uploadToDrive({
      repo: repoDir,
      localPath: srcRel,
      drivePath: "AGY-Colab/Quo's Vadis/inbox/textures_in.zip",
      onProgress: (p) => progressSamples.push(p),
    });
    assert.equal(up1.ok, true);
    assert.equal(up1.updatedInPlace, false);
    assert.equal(up1.bytes, bigPayload.length);
    assert.equal(up1.md5Checksum, md5Hex(bigPayload));
    assert.equal(mock.stats.injected503Count, 1);
    assert.ok(mock.stats.chunk308Responses >= 2);
    assert.ok(progressSamples.some((p) => p.status === 'completed' && p.pct === 100));

    // Re-upload same filename -> PATCH in place preserving File ID
    const updatedPayload = Buffer.from('updated-pack-v2-' + 'x'.repeat(1024));
    fs.writeFileSync(path.join(repoDir, srcRel), updatedPayload);
    const up2 = await drive.uploadToDrive({
      repo: repoDir,
      localPath: srcRel,
      drivePath: "AGY-Colab/Quo's Vadis/inbox/textures_in.zip",
      overwrite: true,
    });
    assert.equal(up2.fileId, up1.fileId, 'in-place PATCH must preserve Drive File ID for Colab');
    assert.equal(up2.updatedInPlace, true);
    assert.equal(mock.stats.patchInits, 1);
    assert.equal(up2.md5Checksum, md5Hex(updatedPayload));

    // Empty 0-byte file upload
    fs.writeFileSync(path.join(repoDir, 'packs/empty.marker'), Buffer.alloc(0));
    const upEmpty = await drive.uploadToDrive({
      repo: repoDir,
      localPath: 'packs/empty.marker',
      drivePath: "AGY-Colab/Quo's Vadis/inbox/empty.marker",
    });
    assert.equal(upEmpty.ok, true);
    assert.equal(upEmpty.bytes, 0);

    // 6) drive_list annotates .ipynb & Colab files with isNotebook + colabUrl
    mock.seedFile({
      id: '1NotebookFileIdAbc123',
      name: 'Upscale_HD.ipynb',
      parentId: fId1,
      mimeType: 'application/vnd.google.colaboratory',
      data: Buffer.from('{}'),
    });
    const listed = await drive.listDriveFiles({ drivePath: "AGY-Colab/Quo's Vadis/inbox" });
    const nb = listed.items.find((i) => i.name === 'Upscale_HD.ipynb');
    assert.ok(nb);
    assert.equal(nb.isNotebook, true);
    assert.equal(nb.colabUrl, 'https://colab.research.google.com/drive/1NotebookFileIdAbc123');

    // 7) Streaming verified download (MD5 match + atomic rename + corrupted MD5 rejection)
    const dl1 = await drive.downloadFromDrive({
      repo: repoDir,
      localPath: 'out/downloaded_v2.zip',
      fileId: up2.fileId,
    });
    assert.equal(dl1.ok, true);
    assert.equal(dl1.verified, true);
    assert.equal(dl1.md5Checksum, md5Hex(updatedPayload));
    assert.deepEqual(fs.readFileSync(path.join(repoDir, 'out/downloaded_v2.zip')), updatedPayload);
    const outFiles = fs.readdirSync(path.join(repoDir, 'out'));
    assert.equal(outFiles.some((f) => f.endsWith('.part')), false, 'no leftover .part files');

    // Corrupted MD5 must reject and clean up .part
    const badFile = mock.seedFile({
      id: 'fil_corrupt_md5',
      name: 'corrupt.bin',
      parentId: fId1,
      data: Buffer.from('corrupt-payload'),
      corruptMd5: true,
    });
    await assert.rejects(
      () => drive.downloadFromDrive({ repo: repoDir, localPath: 'out/corrupt.bin', fileId: badFile.id }),
      /MD5 checksum mismatch/i,
    );
    assert.equal(fs.existsSync(path.join(repoDir, 'out/corrupt.bin')), false);
    assert.equal(fs.readdirSync(path.join(repoDir, 'out')).some((f) => f.endsWith('.part')), false);

    // 8) ColabJobWatcher: watches, ignores older file when onlyNewer, auto-downloads new output, stops timer
    const oldTs = new Date(Date.now() - 60_000).toISOString();
    const outFolderId = await drive.resolveDriveFolderPath('AGY-Colab/Quo/outbox', { createIfMissing: true });
    mock.seedFile({
      id: 'fil_colab_out_1',
      name: 'upscaled.zip',
      parentId: outFolderId,
      data: Buffer.from('stale-old-run'),
      modifiedTime: oldTs,
    });

    const job = drive.watchColabJob({
      repo: repoDir,
      drivePath: 'AGY-Colab/Quo/outbox/upscaled.zip',
      localPath: 'out/colab_result.zip',
      notebookUrl: 'https://colab.research.google.com/drive/1NotebookFileIdAbc123',
      onlyNewer: true,
    });
    assert.equal(job.status, 'watching');
    assert.equal(drive.watcher.hasActiveTimer(), true, 'timer activates when job is watching');

    // Poll while file is older than minModifiedAfter -> stays watching
    const poll1 = await drive.pollColabJobsOnce();
    assert.equal(poll1[0].waitingForNewer, true);
    assert.equal(drive.watcher.getJob(job.id).status, 'watching');

    // Colab writes newer output file -> poll auto-downloads and stops timer!
    const freshColabBytes = Buffer.from('fresh-colab-hd-textures-archive-zip');
    mock.files.set('fil_colab_out_1', {
      id: 'fil_colab_out_1',
      name: 'upscaled.zip',
      parents: [outFolderId],
      mimeType: 'application/zip',
      data: freshColabBytes,
      modifiedTime: new Date(Date.now() + 5_000).toISOString(),
      trashed: false,
    });

    const poll2 = await drive.pollColabJobsOnce();
    assert.equal(poll2[0].status, 'completed');
    assert.equal(poll2[0].downloaded, true);
    assert.deepEqual(fs.readFileSync(path.join(repoDir, 'out/colab_result.zip')), freshColabBytes);
    assert.equal(drive.watcher.hasActiveTimer(), false, 'timer stops once no watching jobs remain');
    assert.ok(events.some((e) => e.type === 'colab_job' && e.data?.job?.status === 'completed'));

    // Token redaction check
    const redacted = redactDriveText(
      'Authorization: Bearer ya29.secret_token_abcdefg refresh_token=1//secret_refresh_12345 GOCSPX-secret999',
      ['my-extra-secret'],
    );
    assert.equal(redacted.includes('ya29.'), false);
    assert.equal(redacted.includes('1//secret'), false);
    assert.equal(redacted.includes('GOCSPX-'), false);

    drive.shutdown();
  } finally {
    await mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Drive path confinement blocks traversal, UNC paths, secret files, and symlink escapes; local_fs & rclone fallbacks work', async () => {
  const dataDir = makeTmpDir('agy-gdrive-sec-data-');
  const repoDir = makeTmpDir('agy-gdrive-sec-repo-');
  const outsideDir = makeTmpDir('agy-gdrive-sec-out-');
  const localDriveDir = makeTmpDir('agy-gdrive-localfs-');

  try {
    fs.writeFileSync(path.join(repoDir, '.env'), 'API_KEY=123');
    fs.writeFileSync(path.join(repoDir, 'my-secret-file.txt'), 'secret');
    fs.writeFileSync(path.join(repoDir, 'google_credentials.json'), '{}');
    fs.writeFileSync(path.join(repoDir, 'gdrive-auth.json'), '{}');
    fs.writeFileSync(path.join(repoDir, 'id_rsa'), 'PRIVATE');
    fs.writeFileSync(path.join(repoDir, 'cert.pem'), 'PEM');
    fs.writeFileSync(path.join(repoDir, 'priv.key'), 'KEY');
    fs.writeFileSync(path.join(repoDir, 'ok.bin'), Buffer.from('hello-local-fs'));
    fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'escape');

    const drive = createDriveService({
      dataDir,
      config: { allowedRepos: [repoDir] },
      allowEnvFallback: false,
      rcloneConfigPaths: [],
      detectDriveCandidatesFn: async () => [localDriveDir],
    });

    // Auto backend falls back cleanly to local_fs
    const status = await drive.getStatus();
    assert.equal(status.connected, true);
    assert.equal(status.backend, 'local_fs');

    // Secret filenames blocked on upload & download
    for (const bad of ['.env', 'my-secret-file.txt', 'google_credentials.json', 'gdrive-auth.json', 'id_rsa', 'cert.pem', 'priv.key']) {
      await assert.rejects(() => drive.uploadToDrive({ repo: repoDir, localPath: bad }), /sensitive|blocked/i);
      await assert.rejects(
        () => drive.downloadFromDrive({ repo: repoDir, localPath: bad, drivePath: 'x.bin' }),
        /sensitive|blocked/i,
      );
    }

    // Path traversal & UNC paths blocked
    await assert.rejects(
      () => drive.uploadToDrive({ repo: repoDir, localPath: '../outside.txt' }),
      /traversal|forbidden/i,
    );
    await assert.rejects(
      () => drive.uploadToDrive({ repo: repoDir, localPath: '\\\\server\\share\\file.zip' }),
      /UNC|forbidden/i,
    );
    await assert.rejects(
      () => drive.downloadFromDrive({ repo: repoDir, localPath: '../escape.zip', drivePath: 'x.bin' }),
      /traversal|forbidden/i,
    );
    await assert.rejects(
      () => drive.downloadFromDrive({ repo: repoDir, localPath: '\\\\server\\share\\out.zip', drivePath: 'x.bin' }),
      /UNC|forbidden/i,
    );

    // Symlink escape test (create symlink if OS permits)
    const symlinkPath = path.join(repoDir, 'escape-link.txt');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(outsideDir, 'outside.txt'), symlinkPath);
      symlinkCreated = true;
    } catch {
      // Windows without developer mode may disallow file symlinks; try directory junction
    }
    if (symlinkCreated) {
      await assert.rejects(
        () => drive.uploadToDrive({ repo: repoDir, localPath: 'escape-link.txt' }),
        /symbolic link|symlink|forbidden/i,
      );
    }
    const junctionDir = path.join(repoDir, 'linked-out');
    let junctionCreated = false;
    try {
      fs.symlinkSync(outsideDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
      junctionCreated = true;
    } catch {
      // ignore if restricted
    }
    if (junctionCreated) {
      await assert.rejects(
        () => drive.downloadFromDrive({ repo: repoDir, localPath: 'linked-out/pwn.bin', drivePath: 'x.bin' }),
        /symlink|escape|forbidden/i,
      );
    }

    // Valid local_fs upload, list, download
    const up = await drive.uploadToDrive({
      repo: repoDir,
      localPath: 'ok.bin',
      drivePath: 'AGY-Colab/test/ok.bin',
    });
    assert.equal(up.backend, 'local_fs');
    assert.equal(up.md5Checksum, md5Hex(Buffer.from('hello-local-fs')));

    const listed = await drive.listDriveFiles({ drivePath: 'AGY-Colab/test' });
    assert.equal(listed.backend, 'local_fs');
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].name, 'ok.bin');

    const dl = await drive.downloadFromDrive({
      repo: repoDir,
      localPath: 'dl/ok_copy.bin',
      drivePath: 'AGY-Colab/test/ok.bin',
    });
    assert.equal(dl.backend, 'local_fs');
    assert.equal(fs.readFileSync(path.join(repoDir, 'dl/ok_copy.bin'), 'utf8'), 'hello-local-fs');

    // rclone INI parsing & mocked rclone backend
    const parsedIni = parseRcloneIniForDrive(`
[other]
type = s3

[gdrive]
type = drive
client_id = rclone-cid
client_secret = rclone-csec
token = {"access_token":"ya29.rclone_tok","refresh_token":"1//rclone_ref","expiry":"2099-01-01T00:00:00Z"}
`);
    assert.equal(parsedIni.remoteName, 'gdrive');
    assert.equal(parsedIni.clientId, 'rclone-cid');
    assert.equal(parsedIni.tokens.refreshToken, '1//rclone_ref');

    // Repo path containing "secret" (e.g. SecretOfMana) must NOT be falsely blocked
    const secretRepoParent = makeTmpDir('agy-gdrive-parent-');
    const secretNamedRepo = path.join(secretRepoParent, 'SecretOfMana');
    fs.mkdirSync(secretNamedRepo, { recursive: true });
    fs.writeFileSync(path.join(secretNamedRepo, 'textures.zip'), Buffer.from('mana-pack'));
    const secretRepoDrive = createDriveService({
      dataDir: makeTmpDir('agy-gdrive-secrepo-data-'),
      config: { allowedRepos: [secretNamedRepo] },
      allowEnvFallback: false,
      rcloneConfigPaths: [],
      detectDriveCandidatesFn: async () => [localDriveDir],
    });
    const upMana = await secretRepoDrive.uploadToDrive({
      repo: secretNamedRepo,
      localPath: 'textures.zip',
      drivePath: '.', // normalized empty drivePath falls back safely to default folder + filename
    });
    assert.equal(upMana.ok, true);
    assert.equal(upMana.drivePath, 'AGY-Colab/SecretOfMana/textures.zip');
    secretRepoDrive.shutdown();
    fs.rmSync(secretRepoParent, { recursive: true, force: true });

    // disconnectDrive() must stay disconnected even when local_fs exists (explicitlyDisconnected)
    const discStatus = drive.disconnectDrive();
    assert.equal(discStatus.connected, false);
    assert.equal((await drive.getStatus()).connected, false);

    // Cross-process reload-if-changed picks up external auth & null storageQuota.limit stays null (not 0)
    const extAuthPath = path.join(dataDir, 'gdrive-auth.json');
    const extAuth = JSON.parse(fs.readFileSync(extAuthPath, 'utf8'));
    extAuth.explicitlyDisconnected = false;
    extAuth.tokens = { accessToken: 'ya29.external_proc_token', refreshToken: '1//ext_ref', expiresAt: Date.now() + 3600_000 };
    extAuth.account = { email: 'ext@example.com', displayName: 'Ext' };
    extAuth.storageQuota = { limit: null, usage: '2048' };
    fs.writeFileSync(extAuthPath, JSON.stringify(extAuth, null, 2));
    const reloadedSummary = drive.getStatusSummary();
    assert.equal(reloadedSummary.connected, true);
    assert.equal(reloadedSummary.accountEmail, 'ext@example.com');
    assert.equal(reloadedSummary.storageLimitBytes, null, 'null quota limit must stay null, not 0');
    assert.equal(reloadedSummary.storageUsedBytes, 2048);

    const rcloneCalls = [];
    const rcloneDrive = createDriveService({
      dataDir: makeTmpDir('agy-gdrive-rclone-'),
      config: { allowedRepos: [repoDir] },
      allowEnvFallback: false,
      rcloneConfigPaths: [],
      detectDriveCandidatesFn: async () => [],
      execFileFn: async (bin, args) => {
        rcloneCalls.push([bin, ...args]);
        if (args[0] === 'version') return { stdout: 'rclone v1.68.0' };
        if (args[0] === 'lsjson' && args[1] === '--stat') {
          return { stdout: JSON.stringify({ Name: 'ok.bin', ID: 'rc_1', Size: 14, IsDir: false }) };
        }
        if (args[0] === 'lsjson') {
          return { stdout: JSON.stringify([{ Name: 'nb.ipynb', ID: 'rc_nb_1', Size: 120, IsDir: false }]) };
        }
        if (args[0] === 'copyto') {
          if (args[args.length - 1].endsWith('.part')) fs.writeFileSync(args[args.length - 1], 'from-rclone');
          return { stdout: '' };
        }
        return { stdout: '' };
      },
    });
    assert.throws(() => rcloneDrive.configureDrive({ rcloneRemote: '--config=evil' }), /Invalid rclone remote/);
    rcloneDrive.configureDrive({ backend: 'rclone', rcloneRemote: 'gdrive' });
    const rcList = await rcloneDrive.listDriveFiles({ drivePath: 'AGY-Colab' });
    assert.equal(rcList.backend, 'rclone');
    assert.equal(rcList.items[0].isNotebook, true);
    assert.equal(rcList.items[0].colabUrl, 'https://colab.research.google.com/drive/rc_nb_1');
    assert.ok(rcloneCalls.some((c) => c.includes('--')), 'rclone calls must guard positional args with --');
    rcloneDrive.shutdown();
    drive.shutdown();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(localDriveDir, { recursive: true, force: true });
  }
});

test('MCP tools, Bridge HTTP /bridge/drive/* + /bridge/colab/jobs + SSE, CLI parseArgs/runDriveCli, and executor prompt hint', async () => {
  const dataDir = makeTmpDir('agy-gdrive-int-data-');
  const repoDir = makeTmpDir('agy-gdrive-int-repo-');
  const localDriveDir = makeTmpDir('agy-gdrive-int-local-');

  try {
    fs.writeFileSync(path.join(repoDir, 'pack.zip'), Buffer.from('zip-data-12345'));

    // Verify all 5 new MCP tools exist in TOOLS
    const toolNames = TOOLS.map((t) => t.name);
    for (const reqTool of ['drive_status', 'drive_list', 'drive_upload', 'drive_download', 'colab_watch_job']) {
      assert.ok(toolNames.includes(reqTool), `Missing MCP tool ${reqTool}`);
    }

    const config = {
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      allowedRepos: [repoDir],
      explicitAllowedRepos: true,
      defaultExecutor: 'hydrogen-high',
      maxIterations: 3,
      bridgeHeartbeatMs: 60_000,
    };
    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config });
    const driveService = createDriveService({
      dataDir,
      config,
      allowEnvFallback: false,
      rcloneConfigPaths: [],
      detectDriveCandidatesFn: async () => [localDriveDir],
    });
    driveService.configureDrive({ localDriveRoot: localDriveDir, backend: 'local_fs' });

    const { server, mcp, bridgeEvents } = createOrchestratorHttpServer({
      config,
      store,
      executor,
      driveService,
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      // 1) MCP tools via dispatcher
      const st = await mcp.callTool('drive_status', {});
      assert.equal(st.structuredContent.connected, true);
      assert.equal(st.structuredContent.backend, 'local_fs');

      const up = await mcp.callTool('drive_upload', {
        repo: repoDir,
        local_path: 'pack.zip',
        drive_path: 'AGY-Colab/int/pack.zip',
      });
      assert.equal(up.structuredContent.ok, true);

      const ls = await mcp.callTool('drive_list', { drive_path: 'AGY-Colab/int' });
      assert.equal(ls.structuredContent.count, 1);

      const dlMissing = await mcp.callTool('drive_download', {
        repo: repoDir,
        local_path: 'missing.zip',
        drive_path: 'AGY-Colab/int/not-yet.zip',
        wait_timeout_sec: 1,
      });
      assert.equal(dlMissing.structuredContent.ok, false);
      assert.match(dlMissing.structuredContent.message, /colab_watch_job/);

      const dlOk = await mcp.callTool('drive_download', {
        repo: repoDir,
        local_path: 'downloaded_pack.zip',
        drive_path: 'AGY-Colab/int/pack.zip',
      });
      assert.equal(dlOk.structuredContent.ok, true);
      assert.equal(fs.readFileSync(path.join(repoDir, 'downloaded_pack.zip'), 'utf8'), 'zip-data-12345');

      // Read-only stdio blocks write tools unless allowDrive=true
      const roMcp = createMcpDispatcher({ config, store, executor, driveService, readOnly: true, allowDrive: false });
      assert.equal((await roMcp.callTool('drive_status', {})).isError, undefined);
      assert.equal((await roMcp.callTool('drive_list', { drive_path: 'AGY-Colab/int' })).isError, undefined);
      assert.equal((await roMcp.callTool('drive_upload', { repo: repoDir, local_path: 'pack.zip' })).isError, true);
      const rwStdio = createMcpDispatcher({ config, store, executor, driveService, readOnly: true, allowDrive: true });
      assert.equal(
        (await rwStdio.callTool('drive_upload', { repo: repoDir, local_path: 'pack.zip', drive_path: 'AGY-Colab/int/pack2.zip' })).isError,
        undefined,
      );

      // 2) Bridge HTTP routes & /bridge/status driveStatus summary
      const headers = { 'X-Agy-Bridge-Client': 'agy-tauri-app', 'Content-Type': 'application/json' };
      const statusResp = await fetch(`${base}/bridge/status`, { headers });
      const statusJson = await statusResp.json();
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.driveStatus.connected, true);
      assert.equal(statusJson.driveStatus.backend, 'local_fs');

      const driveListResp = await fetch(`${base}/bridge/drive/list?path=AGY-Colab/int`, { headers });
      const driveListJson = await driveListResp.json();
      assert.equal(driveListJson.ok, true);
      assert.ok(driveListJson.count >= 2);

      const watchResp = await fetch(`${base}/bridge/colab/jobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'watch',
          repo: repoDir,
          drivePath: 'AGY-Colab/int/colab_future.zip',
          localPath: 'out/colab_future.zip',
        }),
      });
      const watchJson = await watchResp.json();
      assert.equal(watchJson.ok, true);
      assert.equal(watchJson.job.status, 'watching');

      const recentEvents = bridgeEvents.getRecent(20);
      assert.ok(recentEvents.some((e) => e.type === 'drive_transfer'));
      assert.ok(recentEvents.some((e) => e.type === 'colab_job'));

      // Cancel watch job via Bridge
      const cancelResp = await fetch(`${base}/bridge/colab/jobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'cancel', jobId: watchJson.job.id }),
      });
      const cancelJson = await cancelResp.json();
      assert.equal(cancelJson.ok, true);
      assert.equal(cancelJson.job.status, 'cancelled');

      // 3) CLI parseArgs + runDriveCli
      const pStdio = parseArgs(['node', 'cli.mjs', 'stdio', '--allow-drive']);
      assert.equal(pStdio.cmd, 'stdio');
      assert.equal(pStdio.opts.allowDrive, true);

      const pUp = parseArgs(['node', 'cli.mjs', 'drive', 'upload', '--repo', 'MyRepo', '--src', 'a.zip', '--dest', 'AGY-Colab/a.zip']);
      assert.equal(pUp.cmd, 'drive');
      assert.equal(pUp.opts.driveSubcommand, 'upload');
      assert.equal(pUp.opts.repo, 'MyRepo');
      assert.equal(pUp.opts.src, 'a.zip');
      assert.equal(pUp.opts.dest, 'AGY-Colab/a.zip');

      const cliRes = await runDriveCli({ driveSubcommand: 'status' }, { dataDir, driveService });
      assert.equal(cliRes.connected, true);

      // 4) Executor prompt hint
      const dummyCycle = {
        repoName: 'MyRepo',
        repo: repoDir,
        title: 'Test Task',
        plan: 'Do work',
        acceptanceCriteria: ['Pass tests'],
        executorModel: 'gemini-4-hydrogen-high',
        iteration: 1,
        rounds: [],
      };
      const implPrompt = buildImplementPrompt(dummyCycle, { enableRepoBrain: false, enablePreFlightPack: false });
      const fixPrompt = buildFixPrompt(dummyCycle, { verdict: 'changes_requested', summary: 'Fix', feedback: 'Fix it' }, false, {
        enableRepoBrain: false,
        enablePreFlightPack: false,
      });
      assert.match(implPrompt, /drive status/);
      assert.match(implPrompt, /drive <list\|upload\|download\|watch>/);
      assert.match(fixPrompt, /drive status/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      assert.equal(driveService.watcher.hasActiveTimer(), false, 'server.close stops ColabJobWatcher');
      executor.shutdown();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(localDriveDir, { recursive: true, force: true });
  }
});

test('desktop/shared/colab_dom_bridge.js is Trusted-Types-safe and classifies Colab DOM states accurately', () => {
  const bridgePath = path.resolve(import.meta.dirname, '..', 'desktop', 'shared', 'colab_dom_bridge.js');
  const src = fs.readFileSync(bridgePath, 'utf8');

  // Strict Trusted Types static audit
  assert.equal(/\binnerHTML\b/.test(src), false, 'colab_dom_bridge.js must not use innerHTML');
  assert.equal(/\bouterHTML\b/.test(src), false, 'colab_dom_bridge.js must not use outerHTML');
  assert.equal(/\binsertAdjacentHTML\b/.test(src), false, 'colab_dom_bridge.js must not use insertAdjacentHTML');
  assert.equal(/\beval\s*\(/.test(src), false, 'colab_dom_bridge.js must not call eval');

  const emitted = [];
  let running = true;
  let hasError = false;
  let showDisconnect = false;

  const mkEl = (props = {}) => ({
    hidden: false,
    disabled: false,
    parentElement: null,
    getAttribute: (k) => props.attrs?.[k] ?? null,
    getBoundingClientRect: () => ({ width: 100, height: 24 }),
    textContent: props.text || '',
    value: props.value,
  });

  const doc = {
    title: '▶ Upscale_Textures.ipynb - Colab',
    readyState: 'complete',
    hidden: false,
    documentElement: {},
    querySelector(sel) {
      if (sel === '#doc-name input') return mkEl({ value: 'Upscale_Textures.ipynb' });
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'colab-cell-execution-indicator[status="running"]' && running) return [mkEl()];
      if (sel === '.output_error' && hasError) return [mkEl({ text: 'Traceback' })];
      if (sel === 'colab-connect-button') return [mkEl({ text: 'Connected · T4 GPU · RAM 4.2/12.7 GB' })];
      if (sel === 'mwc-dialog[open]' && showDisconnect) return [mkEl({ text: 'Runtime disconnected due to inactivity' })];
      return [];
    },
  };

  const sandbox = {
    URL,
    JSON,
    String,
    Array,
    Set,
    RegExp,
    Promise,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
    location: {
      href: 'https://colab.research.google.com/drive/1AbCdEfGhIjKlMnOpQr',
      hostname: 'colab.research.google.com',
    },
    document: doc,
    __AGY_WEBVIEW_LABEL__: 'colab-1',
    __AGY_DESKTOP_EMIT__: (event, payload) => emitted.push({ event, payload }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(src, sandbox);
  const bridge = sandbox.__AGY_COLAB_BRIDGE__;
  assert.ok(bridge);
  assert.equal(bridge.extractColabFileId('https://colab.research.google.com/drive/1AbCdEfGhIjKlMnOpQr#scrollTo=abc'), '1AbCdEfGhIjKlMnOpQr');
  assert.equal(bridge.extractColabFileId('https://colab.research.google.com/github/foo/bar.ipynb'), null);
  assert.equal(bridge.sanitizeColabTitle('▶ MyNotebook.ipynb - Google Colaboratory'), 'MyNotebook.ipynb');

  // Initial bridge_ready emitted with running=true and T4 GPU hardware label
  assert.equal(emitted[0].event, 'bridge_ready');
  assert.equal(emitted[0].payload.notebookTitle, 'Upscale_Textures.ipynb');
  assert.equal(emitted[0].payload.fileId, '1AbCdEfGhIjKlMnOpQr');
  assert.equal(emitted[0].payload.isExecuting, true);
  assert.equal(emitted[0].payload.runtimeConnected, true);
  assert.match(emitted[0].payload.hardwareLabel, /T4/i);

  // Cell finishes -> execution_settled + state_changed
  running = false;
  doc.title = 'Upscale_Textures.ipynb - Colab';
  bridge.evaluateState('mutation');
  assert.ok(emitted.some((e) => e.event === 'execution_settled' && e.payload.isExecuting === false));

  // Runtime disconnect modal -> disconnect_alert
  showDisconnect = true;
  bridge.evaluateState('mutation');
  assert.ok(emitted.some((e) => e.event === 'disconnect_alert' && /Runtime disconnected/i.test(e.payload.disconnectModalText)));

  // Cell error detection + open Shadow DOM traversal
  hasError = true;
  const errSnap = bridge.inspectColabDomState();
  assert.equal(errSnap.hasCellError, true);

  const shadowBtn = mkEl({ text: 'Connected · A100 GPU · RAM 8/40 GB' });
  const shadowHost = {
    shadowRoot: {
      textContent: 'Connected · A100 GPU · RAM 8/40 GB',
      querySelectorAll(sel) {
        if (sel === 'colab-run-button[executing]') return [mkEl()];
        if (sel === 'colab-connect-button') return [shadowBtn];
        return [];
      },
      querySelector() {
        return null;
      },
    },
  };
  const shadowDoc = {
    title: 'ShadowNotebook.ipynb - Colab',
    readyState: 'complete',
    hidden: false,
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === '*') return [shadowHost];
      return [];
    },
  };
  const shadowSnap = bridge.inspectColabDomState(
    shadowDoc,
    'https://colab.research.google.com/drive/1ShadowId12345678',
  );
  assert.equal(shadowSnap.isExecuting, true, 'must detect running indicator inside open shadowRoot');
  assert.equal(shadowSnap.runtimeConnected, true);
  assert.match(shadowSnap.hardwareLabel, /A100/i);

  bridge.teardown();
});

test('desktop/shared/colab_dom_bridge.js short-circuits cleanly in subframes and /_/ utility paths while running in top-level frames', () => {
  const bridgePath = path.resolve(import.meta.dirname, '..', 'desktop', 'shared', 'colab_dom_bridge.js');
  const src = fs.readFileSync(bridgePath, 'utf8');

  function runWithFrameSetup(setupFn) {
    const emitted = [];
    let intervalCount = 0;
    let observerCount = 0;
    let listenerCount = 0;
    const doc = {
      title: 'Test.ipynb - Colab',
      readyState: 'complete',
      hidden: false,
      documentElement: {},
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {
        listenerCount += 1;
      },
      removeEventListener: () => {},
    };
    const sandbox = {
      URL,
      JSON,
      String,
      Array,
      Set,
      RegExp,
      Promise,
      Error,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => {
        intervalCount += 1;
        return intervalCount;
      },
      clearInterval: () => {},
      MutationObserver: class {
        constructor() {
          observerCount += 1;
        }
        observe() {}
        disconnect() {}
      },
      location: {
        href: 'https://colab.research.google.com/drive/1AbCdEfGhIjKlMnOpQr',
        pathname: '/drive/1AbCdEfGhIjKlMnOpQr',
        hostname: 'colab.research.google.com',
      },
      document: doc,
      __AGY_WEBVIEW_LABEL__: 'colab-1',
      __AGY_DESKTOP_EMIT__: (event, payload) => emitted.push({ event, payload }),
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    setupFn(sandbox, ctx);
    vm.runInContext(src, ctx);
    return { sandbox, emitted, intervalCount, observerCount, listenerCount };
  }

  // 1. Subframe (self !== top)
  const sub = runWithFrameSetup((s) => {
    s.top = { name: 'top' };
    s.self = s;
  });
  assert.equal(sub.sandbox.__AGY_COLAB_BRIDGE__, undefined);
  assert.equal(sub.intervalCount, 0);
  assert.equal(sub.observerCount, 0);
  assert.equal(sub.listenerCount, 0);
  assert.equal(sub.emitted.length, 0);

  // 2. Cross-origin top getter throwing
  const cross = runWithFrameSetup((s, ctx) => {
    s.self = s;
    vm.runInContext(
      "Object.defineProperty(globalThis, 'top', { get() { throw new Error('SecurityError'); } });",
      ctx,
    );
  });
  assert.equal(cross.sandbox.__AGY_COLAB_BRIDGE__, undefined);
  assert.equal(cross.intervalCount, 0);
  assert.equal(cross.observerCount, 0);
  assert.equal(cross.listenerCount, 0);
  assert.equal(cross.emitted.length, 0);

  // 3. Utility path (/_/bscframe) with explicit pathname
  const bscPath = runWithFrameSetup((s) => {
    s.top = s;
    s.self = s;
    s.location = {
      href: 'https://colab.research.google.com/_/bscframe',
      pathname: '/_/bscframe',
      hostname: 'colab.research.google.com',
    };
  });
  assert.equal(bscPath.sandbox.__AGY_COLAB_BRIDGE__, undefined);
  assert.equal(bscPath.intervalCount, 0);
  assert.equal(bscPath.observerCount, 0);
  assert.equal(bscPath.listenerCount, 0);
  assert.equal(bscPath.emitted.length, 0);

  // 4. Utility path (/_/bscframe) with href only
  const bscHrefOnly = runWithFrameSetup((s) => {
    s.location = {
      href: 'https://colab.research.google.com/_/bscframe',
      hostname: 'colab.research.google.com',
    };
  });
  assert.equal(bscHrefOnly.sandbox.__AGY_COLAB_BRIDGE__, undefined);
  assert.equal(bscHrefOnly.intervalCount, 0);
  assert.equal(bscHrefOnly.emitted.length, 0);

  // 5. Top-level frame (self === top) runs normally
  const topFrame = runWithFrameSetup((s) => {
    s.top = s;
    s.self = s;
  });
  assert.ok(topFrame.sandbox.__AGY_COLAB_BRIDGE__);
  assert.equal(topFrame.intervalCount, 1);
  assert.equal(topFrame.observerCount, 1);
  assert.equal(topFrame.listenerCount, 1);
  assert.equal(topFrame.emitted[0].event, 'bridge_ready');
  topFrame.sandbox.__AGY_COLAB_BRIDGE__.teardown();
});
