import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_LEGACY_NB3_DIR,
  Nb3QueueService,
  parseImageDimensions,
  parseQuotaUsageOutput,
  parseRetryAfterSeconds,
  probeLegacyLockSync,
} from '../src/nb3_queue.mjs';
import { createMcpDispatcher, TOOLS } from '../src/mcp.mjs';
import { OrchestratorStore } from '../src/store.mjs';
import { LoopExecutor } from '../src/executor.mjs';
import { loadConfig } from '../src/config.mjs';
import { parseArgs, runNb3Cli } from '../src/cli.mjs';

function makeTmpDir(prefix = 'agy-nb3-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMinimalPngBuffer(width = 16, height = 24) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

function makeMinimalJpegBuffer(width = 1344, height = 756) {
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x11, // length = 17
    0x08, // precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, // components
    0x01, 0x22, 0x00,
    0x02, 0x11, 0x01,
    0x03, 0x11, 0x01,
    0xff, 0xd9, // EOI
  ]);
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test('parses PNG and JPEG dimensions, quota usage, and 429 retry intervals', () => {
  const pngDims = parseImageDimensions(makeMinimalPngBuffer(512, 384));
  assert.deepEqual(pngDims, { width: 512, height: 384, format: 'png' });

  const jpgDims = parseImageDimensions(makeMinimalJpegBuffer(1344, 756));
  assert.deepEqual(jpgDims, { width: 1344, height: 756, format: 'jpeg' });

  const nowMs = Date.parse('2026-12-26T12:00:00Z');
  const okUsage = parseQuotaUsageOutput(
    `Gemini Models\tWeekly Limit Remaining\t46%\t2026-12-26T21:52:02Z\nGemini Models\tFive Hour Limit Remaining\t93%\t2026-12-26T15:44:07Z\n`,
    { weeklyReservePct: 10, nowMs },
  );
  assert.equal(okUsage.weeklyRemainingPct, 46);
  assert.equal(okUsage.fiveHourRemainingPct, 93);
  assert.equal(okUsage.shouldPause, false);

  const lowUsage = parseQuotaUsageOutput(
    `Gemini Models\tWeekly Limit Remaining\t9%\t2026-12-26T21:52:02Z\nGemini Models\tFive Hour Limit Remaining\t80%\t2026-12-26T15:44:07Z\n`,
    { weeklyReservePct: 10, nowMs },
  );
  assert.equal(lowUsage.shouldPause, true);
  assert.match(lowUsage.pauseReason, /Weekly at 9%/i);
  assert.ok(Date.parse(lowUsage.resetAt) > nowMs);

  assert.equal(parseRetryAfterSeconds('429 RESOURCE_EXHAUSTED, retry after 2h 15m 30s'), 2 * 3600 + 15 * 60 + 30);
  assert.equal(parseRetryAfterSeconds('RESOURCE_EXHAUSTED without duration'), 3600);
  assert.equal(parseRetryAfterSeconds('all good'), 0);
  assert.equal(DEFAULT_LEGACY_NB3_DIR, 'C:\\src\\Arte 2D para upscale\\_gemini');
});

test('enforces path confinement and blocks traversal, UNC, and secret files', () => {
  const tmp = makeTmpDir();
  const dataDir = path.join(tmp, 'data');
  const repoDir = path.join(tmp, 'repo');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(repoDir, 'art'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'art', 'hero.png'), makeMinimalPngBuffer(32, 32));
  fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=123');
  fs.writeFileSync(path.join(outsideDir, 'secret.png'), makeMinimalPngBuffer(16, 16));

  const svc = new Nb3QueueService({ dataDir, allowedRepos: [repoDir] });

  assert.throws(
    () => svc.enqueue({ repo: repoDir, inputPath: '../outside/secret.png', prompt: 'upscale' }),
    /traversal/i,
  );
  assert.throws(
    () => svc.enqueue({ repo: repoDir, inputPath: '\\\\server\\share\\img.png', prompt: 'upscale' }),
    /UNC/i,
  );
  assert.throws(
    () => svc.enqueue({ repo: repoDir, inputPath: '.env', prompt: 'upscale' }),
    /sensitive/i,
  );
  assert.throws(
    () =>
      svc.enqueue({
        repo: repoDir,
        inputPath: 'art/hero.png',
        destPath: '../outside/out.png',
        prompt: 'upscale',
      }),
    /traversal/i,
  );
  assert.throws(
    () =>
      svc.enqueue({
        repo: repoDir,
        inputPath: 'art/hero.png',
        destPath: 'secrets.pem',
        prompt: 'upscale',
      }),
    /sensitive/i,
  );
});

test('executes batch, delivers verified SHA-256 files + manifest, and fires all 3 wakeup paths', async () => {
  const tmp = makeTmpDir();
  const dataDir = path.join(tmp, 'data');
  const repoDir = path.join(tmp, 'MyGame');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(path.join(repoDir, 'originais'), { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'originais', 'portrait.png'), makeMinimalPngBuffer(64, 64));
  fs.writeFileSync(path.join(repoDir, 'originais', 'title.png'), makeMinimalPngBuffer(160, 90));

  const out1 = path.join(brainDir, 'gen1.png');
  const out2 = path.join(brainDir, 'gen2.jpg');
  const buf1 = makeMinimalPngBuffer(1024, 1024);
  const buf2 = makeMinimalJpegBuffer(1344, 756);
  fs.writeFileSync(out1, buf1);
  fs.writeFileSync(out2, buf2);

  const events = [];
  const resumed = [];
  const memoryMessages = [];
  let missingFieldOnce = true;

  const svc = new Nb3QueueService({
    dataDir,
    allowedRepos: [repoDir],
    workerTickMs: 20,
    usageCheckIntervalMs: 10,
    checkUsage: async () => ({
      weeklyRemainingPct: 80,
      fiveHourRemainingPct: 90,
      shouldPause: false,
      checkedAt: new Date().toISOString(),
    }),
    runAgy: async ({ item }) => {
      if (item.label === 'portrait.png' && missingFieldOnce) {
        missingFieldOnce = false;
        return { ok: false, outputText: 'missing field in plugin gametrans' };
      }
      return {
        ok: true,
        outputPath: item.label === 'portrait.png' ? out1 : out2,
        conversationId: `conv_${item.id}`,
      };
    },
    resumeSession: async (ctx) => {
      resumed.push(ctx);
      return { resumed: true };
    },
    memorySend: async (msg) => {
      memoryMessages.push(msg);
      return { used: true, ok: true };
    },
    onEvent: (type, data) => events.push({ type, data }),
  });

  svc.start();
  const enq = svc.enqueue({
    repo: repoDir,
    label: 'Hero Batch',
    delivery: { destDir: 'ampliadas', onItemComplete: true, onBatchComplete: true },
    sourceSession: {
      kind: 'gemini_tab',
      tabLabel: 'gemini-2',
      chatId: 'chat_xyz',
      conversationId: 'conv_origin_123',
      wakeMode: 'resume_session',
    },
    items: [
      { inputPath: 'originais/portrait.png', destPath: 'ampliadas/portrait.png', prompt: 'Restore portrait', aspectRatio: '1:1' },
      { inputPath: 'originais/title.png', destPath: 'ampliadas/title.jpg', prompt: 'Restore title', aspectRatio: '16:9' },
    ],
  });

  assert.equal(enq.ok, true);
  assert.equal(enq.items.length, 2);

  await waitFor(() => svc.getStatus().counts.completed === 2);
  await waitFor(() => events.some((e) => e.type === 'nb3_batch_ready'));
  await svc.stop();

  const status = svc.getStatus();
  assert.equal(status.counts.completed, 2);
  assert.equal(status.counts.failed, 0);
  assert.equal(status.batches[0].status, 'completed');

  const delivered1 = path.join(repoDir, 'ampliadas', 'portrait.png');
  const delivered2 = path.join(repoDir, 'ampliadas', 'title.jpg');
  assert.equal(fs.existsSync(delivered1), true);
  assert.equal(fs.existsSync(delivered2), true);
  assert.equal(
    crypto.createHash('sha256').update(fs.readFileSync(delivered1)).digest('hex'),
    crypto.createHash('sha256').update(buf1).digest('hex'),
  );

  const manifestPath = path.join(repoDir, 'ampliadas', 'nb3-delivery-manifest.json');
  assert.equal(fs.existsSync(manifestPath), true);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.counts.completed, 2);
  assert.equal(manifest.items[0].width, 1024);
  assert.equal(manifest.items[0].height, 1024);
  assert.equal(manifest.items[1].width, 1344);
  assert.equal(manifest.items[1].height, 756);

  const itemReadyEvents = events.filter((e) => e.type === 'nb3_item_ready');
  assert.equal(itemReadyEvents.length, 2);
  const batchReady = events.find((e) => e.type === 'nb3_batch_ready');
  assert.ok(batchReady);
  assert.equal(batchReady.data.sourceSession.tabLabel, 'gemini-2');
  assert.equal(batchReady.data.manifestPath, manifestPath);

  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].conversationId, 'conv_origin_123');
  assert.equal(resumed[0].manifestPath, manifestPath);

  assert.equal(memoryMessages.length, 1);
  assert.equal(memoryMessages[0].repoPath, fs.realpathSync(repoDir));
  assert.match(memoryMessages[0].subject, /2 ok, 0 failed/);
});

test('supports dynamic remove, cancel, reorder, pause, resume, retry, and persistence', async () => {
  const tmp = makeTmpDir();
  const dataDir = path.join(tmp, 'data');
  const repoDir = path.join(tmp, 'RepoDyn');
  fs.mkdirSync(repoDir, { recursive: true });
  for (const name of ['a.png', 'b.png', 'c.png']) {
    fs.writeFileSync(path.join(repoDir, name), makeMinimalPngBuffer(16, 16));
  }

  const processedOrder = [];
  const svc = new Nb3QueueService({
    dataDir,
    allowedRepos: [repoDir],
    workerTickMs: 20,
    checkUsage: async () => ({ weeklyRemainingPct: 90, fiveHourRemainingPct: 90, shouldPause: false }),
    runAgy: async ({ item }) => {
      processedOrder.push(item.label);
      if (item.label === 'b.png') {
        return { ok: false, error: 'model failed deliberately' };
      }
      const out = path.join(tmp, `out_${item.label}`);
      fs.writeFileSync(out, makeMinimalPngBuffer(64, 64));
      return { ok: true, outputPath: out };
    },
    memorySend: async () => ({ used: false }),
  });

  // Pause before enqueue so we can test reorder/remove/cancel safely
  await svc.control({ action: 'pause', reason: 'staging' });
  const r = svc.enqueue({
    repo: repoDir,
    items: [
      { inputPath: 'a.png', prompt: 'p1', label: 'a.png', maxAttempts: 1 },
      { inputPath: 'b.png', prompt: 'p2', label: 'b.png', maxAttempts: 1 },
      { inputPath: 'c.png', prompt: 'p3', label: 'c.png', maxAttempts: 1 },
    ],
  });
  const [itemA, itemB, itemC] = r.items;

  // Reorder c.png to top, then remove a.png
  await svc.control({ action: 'reorder', itemId: itemC.id, direction: 'top' });
  let listed = svc.listItems();
  assert.deepEqual(listed.map((x) => x.label), ['c.png', 'a.png', 'b.png']);

  await svc.control({ action: 'remove', itemId: itemA.id });
  listed = svc.listItems();
  assert.deepEqual(listed.map((x) => x.label), ['c.png', 'b.png']);

  // Reload from disk into a fresh instance to verify atomic persistence
  const svc2 = new Nb3QueueService({
    dataDir,
    allowedRepos: [repoDir],
    workerTickMs: 20,
    checkUsage: async () => ({ weeklyRemainingPct: 90, fiveHourRemainingPct: 90, shouldPause: false }),
    runAgy: async ({ item }) => {
      processedOrder.push(item.label);
      if (item.label === 'b.png' && processedOrder.filter((x) => x === 'b.png').length === 1) {
        return { ok: false, error: 'model failed first time' };
      }
      const out = path.join(tmp, `out_${item.label}`);
      fs.writeFileSync(out, makeMinimalPngBuffer(64, 64));
      return { ok: true, outputPath: out };
    },
    memorySend: async () => ({ used: false }),
  });

  assert.equal(svc2.getStatus().paused, true);
  svc2.start();
  await svc2.control({ action: 'resume' });

  await waitFor(() => svc2.getStatus().counts.completed === 1 && svc2.getStatus().counts.failed === 1);
  assert.deepEqual(processedOrder, ['c.png', 'b.png']);

  // Retry failed b.png
  await svc2.control({ action: 'retry', itemId: itemB.id });
  await waitFor(() => svc2.getStatus().counts.completed === 2);
  await svc2.stop();
});

test('handles 429 rate-limit pause, legacy import, and rodar.py lock guard', async () => {
  const tmp = makeTmpDir();
  const dataDir = path.join(tmp, 'data');
  const legacyDir = path.join(tmp, '_gemini');
  fs.mkdirSync(path.join(legacyDir, 'fontes'), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'fontes', 'Game__hero.png'), makeMinimalPngBuffer(32, 32));
  fs.writeFileSync(path.join(legacyDir, 'fontes', 'Game__done.png'), makeMinimalPngBuffer(32, 32));
  fs.writeFileSync(path.join(legacyDir, 'rodando.trava'), '');
  fs.writeFileSync(
    path.join(legacyDir, 'fila.json'),
    JSON.stringify({
      trabalhos: [
        { id: 'Game__done', fase: 1, tipo: 'retrato', jogo: 'Game', tela: [1024, 1024], grade: [1, 1], pecas: [['Game__done', 0, 0, 64, 64]] },
        { id: 'Game__hero', fase: 1, tipo: 'retrato', jogo: 'Game', tela: [1024, 1024], grade: [1, 1], pecas: [['Game__hero', 0, 0, 64, 64]] },
      ],
      saidas: [],
    }),
  );
  fs.writeFileSync(
    path.join(legacyDir, 'estado.json'),
    JSON.stringify({ Game__done: { situacao: 'feita', tentativas: 1 } }),
  );

  // Real unlocked lock probe returns lockHeld: false
  assert.equal(probeLegacyLockSync(legacyDir).lockHeld, false);

  let legacyLocked = true;
  let stopLegacyCalls = 0;
  let hit429Once = true;

  const svc = new Nb3QueueService({
    dataDir,
    legacyDir,
    allowedRepos: [],
    workerTickMs: 20,
    probeLegacyFn: () => ({ lockHeld: legacyLocked, active: legacyLocked, pids: legacyLocked ? [99999] : [] }),
    stopLegacyFn: async () => {
      stopLegacyCalls += 1;
      legacyLocked = false;
      return { stopped: true, pids: [99999] };
    },
    checkUsage: async () => ({ weeklyRemainingPct: 50, fiveHourRemainingPct: 80, shouldPause: false }),
    runAgy: async ({ item }) => {
      if (hit429Once) {
        hit429Once = false;
        return { ok: false, outputText: '429 RESOURCE_EXHAUSTED retry after 1h' };
      }
      const out = path.join(tmp, 'legacy_out.jpg');
      fs.writeFileSync(out, makeMinimalJpegBuffer(1024, 1024));
      return { ok: true, outputPath: out };
    },
    memorySend: async () => ({ used: false }),
  });

  const imp = await svc.control({ action: 'import_legacy' });
  assert.equal(imp.imported, 1);
  assert.equal(imp.skippedDone, 1);
  assert.equal(imp.legacyActive, true);
  assert.equal(imp.legacyLockHeld, true);

  // While legacyLockHeld is true, native worker MUST NOT run legacy items
  svc.start();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(svc.getStatus().counts.queued, 1);
  assert.equal(svc.getStatus().counts.completed, 0);

  // supersede_legacy requires confirm=true
  await assert.rejects(() => svc.control({ action: 'supersede_legacy' }), /confirm=true/i);
  const sup = await svc.control({ action: 'supersede_legacy', confirm: true });
  assert.equal(stopLegacyCalls, 1);
  assert.equal(sup.status.legacyLockHeld, false);

  // First run triggers 429 pause
  await waitFor(() => svc.getStatus().paused && svc.getStatus().pauseReason === 'rate_limit_429');
  assert.ok(svc.getStatus().resumeAt);

  // Resume manually -> completes legacy item into _gemini/saida/Game__hero.jpg
  await svc.control({ action: 'resume' });
  await waitFor(() => svc.getStatus().counts.completed === 1);
  await svc.stop();
  assert.equal(fs.existsSync(path.join(legacyDir, 'saida', 'Game__hero.jpg')), true);
});

test('exposes NB3 MCP tools, config defaults, and CLI subcommands', async () => {
  const tmp = makeTmpDir();
  const dataDir = path.join(tmp, 'data');
  const repoDir = path.join(tmp, 'CliRepo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'sprite.png'), makeMinimalPngBuffer(24, 24));

  const cfg = loadConfig({ ignoreConfigFile: true, dataDir, allowedRepos: [repoDir] });
  assert.equal(cfg.nb3Concurrency, 4);
  assert.equal(cfg.nb3WeeklyReservePct, 10);
  assert.equal(cfg.nb3LegacyDir, DEFAULT_LEGACY_NB3_DIR);
  assert.equal(cfg.nb3AutoWake, true);

  assert.ok(TOOLS.some((t) => t.name === 'nb3_queue_status'));
  assert.ok(TOOLS.some((t) => t.name === 'nb3_queue_add'));
  assert.ok(TOOLS.some((t) => t.name === 'nb3_queue_manage'));

  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config: cfg });
  const nb3Service = new Nb3QueueService({
    dataDir,
    config: cfg,
    allowedRepos: [repoDir],
    memorySend: async () => ({ used: false }),
  });

  const mcp = createMcpDispatcher({ config: cfg, store, executor, nb3Service });
  const addRes = await mcp.callTool('nb3_queue_add', {
    repo: 'CliRepo',
    input_path: 'sprite.png',
    dest_path: 'out/sprite_4x.png',
    prompt: 'Restore crisp sprite',
    aspect_ratio: '1:1',
    source_conversation_id: 'conv_mcp_1',
  });
  assert.equal(addRes.isError, undefined);
  assert.equal(addRes.structuredContent.ok, true);
  const itemId = addRes.structuredContent.item.id;

  const statusRes = await mcp.callTool('nb3_queue_status', { status: 'queued' });
  assert.equal(statusRes.structuredContent.counts.queued, 1);
  assert.equal(statusRes.structuredContent.items.length, 1);

  const pauseRes = await mcp.callTool('nb3_queue_manage', { action: 'pause', reason: 'mcp pause' });
  assert.equal(pauseRes.structuredContent.status.paused, true);

  const parsed = parseArgs([
    'node',
    'cli.mjs',
    'nb3',
    'add',
    '--repo',
    repoDir,
    '--input',
    'sprite.png',
    '--prompt',
    'Upscale',
    '--aspect',
    '1:1',
    '--source-conv',
    'conv_cli_1',
  ]);
  assert.equal(parsed.cmd, 'nb3');
  assert.equal(parsed.opts.nb3Subcommand, 'add');
  assert.equal(parsed.opts.sourceConversationId, 'conv_cli_1');

  const cliStatus = await runNb3Cli({ nb3Subcommand: 'status', allowedRepos: [repoDir] }, { dataDir, nb3Service });
  assert.equal(cliStatus.ok, true);
  assert.equal(cliStatus.counts.queued, 1);

  const cliCancel = await runNb3Cli({ nb3Subcommand: 'cancel', itemId, allowedRepos: [repoDir] }, { dataDir, nb3Service });
  assert.equal(cliCancel.ok, true);
  assert.equal(cliCancel.status.counts.cancelled, 1);
});

test('M1/M2/M3/M5/M6/M8 regressions: activeItems queued/paused, batch stats, enqueue status, legacy confinement, array agyBin, estado.json sync, and format guard', async () => {
  const tmp = makeTmpDir();
  const dataDir = path.join(tmp, 'data');
  const repoDir = path.join(tmp, 'RepoReg');
  const legacyDir = path.join(tmp, '_gemini');
  const outsideLegacyDir = path.join(tmp, 'outside_evil');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.join(legacyDir, 'fontes'), { recursive: true });
  fs.mkdirSync(outsideLegacyDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'a.png'), makeMinimalPngBuffer(32, 32));
  fs.writeFileSync(path.join(repoDir, 'b.png'), makeMinimalPngBuffer(32, 32));
  fs.writeFileSync(path.join(legacyDir, 'fontes', 'PieceA.png'), makeMinimalPngBuffer(64, 64));
  fs.writeFileSync(
    path.join(legacyDir, 'fila.json'),
    JSON.stringify({
      trabalhos: [
        { id: 'Job__PngOut', fase: 1, tipo: 'retrato', jogo: 'Jogo', tela: [1024, 1024], grade: [1, 1], pecas: [['PieceA', 0, 0, 64, 64]] },
      ],
      saidas: [],
    }),
  );
  fs.writeFileSync(
    path.join(outsideLegacyDir, 'fila.json'),
    JSON.stringify({ trabalhos: [{ id: 'EvilJob', fase: 1, tipo: 'cena', tela: [1024, 1024], grade: [1, 1], pecas: [] }] }),
  );

  // M6: mock agyBin as an array command to verify _defaultRunAgy & _defaultCheckUsage parse arrays properly
  const mockAgyBinScript = path.join(tmp, 'mock-agy-array.mjs');
  const mockOutImg = path.join(tmp, 'brain_out', 'gen_out.png');
  fs.mkdirSync(path.dirname(mockOutImg), { recursive: true });
  fs.writeFileSync(mockOutImg, makeMinimalPngBuffer(128, 128));
  fs.writeFileSync(
    mockAgyBinScript,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'usage') {
  console.log('Gemini Models Weekly Limit Remaining 85% 2026-12-30T00:00:00Z');
  process.exit(0);
}
console.log(${JSON.stringify(mockOutImg)});`,
    'utf8',
  );

  const svc = new Nb3QueueService({
    dataDir,
    legacyDir,
    allowedRepos: [repoDir],
    config: { agyBin: [process.execPath, mockAgyBinScript], brainDir: path.join(tmp, 'brain_out') },
    workerTickMs: 25,
    memorySend: async () => ({ used: false }),
  });

  // Pause first to test M1/M2/M3 and reorder
  await svc.control({ action: 'pause', reason: 'inspect' });
  const enq = svc.enqueue({
    repo: repoDir,
    label: 'M1 Batch',
    sourceSession: { tabLabel: 'gemini-1', wakeMode: 'wake_tab' },
    items: [
      { inputPath: 'a.png', destPath: 'out/a.png', prompt: 'Upscale A', priority: 3 },
      { inputPath: 'b.png', destPath: 'out/b.png', prompt: 'Upscale B', priority: 8 },
    ],
  });
  // M3: enqueue returns status
  assert.ok(enq.status);
  assert.equal(enq.status.counts.queued, 2);
  // M1: queued items are present in activeItems sorted by priority DESC (b before a), recentItems only holds terminal items
  assert.equal(enq.status.activeItems.length, 2);
  assert.equal(enq.status.activeItems[0].id, enq.items[1].id);
  assert.equal(enq.status.activeItems[1].id, enq.items[0].id);
  assert.equal(enq.status.recentItems.length, 0);
  assert.equal(enq.items[0].sourceSession.wakeMode, 'wake_tab');
  // M2: batch includes batchId, destDir, total, completed, queued, counts
  assert.equal(enq.status.batches[0].batchId, enq.batch.id);
  assert.equal(enq.status.batches[0].total, 2);
  assert.equal(enq.status.batches[0].queued, 2);
  assert.equal(enq.status.batches[0].completed, 0);
  assert.equal(enq.status.batches[0].counts.total, 2);
  assert.ok(enq.status.batches[0].destDir);

  // Reorder lower-priority item 'a' up -> visibly swaps to index 0 even across differing priorities
  await svc.control({ action: 'reorder', itemId: enq.items[0].id, direction: 'up' });
  assert.equal(svc.getStatus().activeItems[0].id, enq.items[0].id);

  // M5: Reject unconfined outside legacyDir on import_legacy and supersede_legacy
  await assert.rejects(
    () => svc.control({ action: 'import_legacy', legacyDir: outsideLegacyDir }),
    /forbidden|outside/i,
  );
  await assert.rejects(
    () => svc.control({ action: 'supersede_legacy', confirm: true, legacyDir: outsideLegacyDir }),
    /forbidden|outside/i,
  );

  // M5: Reject traversal in legacy praca id / pecas[0][0]
  fs.writeFileSync(
    path.join(legacyDir, 'fila.json'),
    JSON.stringify({
      trabalhos: [{ id: '..\\..\\escape', fase: 1, tipo: 'retrato', tela: [1024, 1024], grade: [1, 1], pecas: [['PieceA', 0, 0, 64, 64]] }],
    }),
  );
  await assert.rejects(() => svc.control({ action: 'import_legacy' }), /Unsafe|forbidden/i);

  // Restore clean legacy job and import + run via array agyBin (M6 + M8)
  fs.writeFileSync(
    path.join(legacyDir, 'fila.json'),
    JSON.stringify({
      trabalhos: [
        { id: 'Job__PngOut', fase: 1, tipo: 'retrato', jogo: 'Jogo', tela: [1024, 1024], grade: [1, 1], pecas: [['PieceA', 0, 0, 64, 64]] },
      ],
    }),
  );
  await svc.control({ action: 'import_legacy' });
  svc.start();
  await svc.control({ action: 'resume' });
  await waitFor(() => svc.getStatus().counts.completed === 3, 8000);
  await svc.stop();

  const finalStatus = svc.getStatus();
  assert.equal(finalStatus.activeItems.length, 0);
  assert.equal(finalStatus.recentItems.length, 3);
  const completedBatch = finalStatus.batches.find((b) => b.batchId === enq.batch.id);
  assert.equal(completedBatch.completed, 2);
  assert.equal(completedBatch.total, 2);

  // M8: Legacy job wrote real format matching header (either valid JPEG via PIL or .png — NEVER raw PNG bytes in a .jpg!)
  const legItem = finalStatus.recentItems.find((it) => it.legacyId === 'Job__PngOut');
  assert.ok(legItem?.deliveredPath);
  const legBuf = fs.readFileSync(legItem.deliveredPath);
  const legDim = parseImageDimensions(legBuf);
  if (/\.jpe?g$/i.test(legItem.deliveredPath)) {
    assert.equal(legDim.format, 'jpeg', 'Must not write PNG bytes into .jpg file');
  } else {
    assert.equal(legDim.format, 'png');
    assert.ok(legItem.deliveredPath.endsWith('.png'));
  }

  // M8: estado.json was atomically synced with situacao='feita'
  const estado = JSON.parse(fs.readFileSync(path.join(legacyDir, 'estado.json'), 'utf8'));
  assert.equal(estado.Job__PngOut.situacao, 'feita');
  assert.equal(estado.Job__PngOut.vista, false);
});
