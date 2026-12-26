import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS_PATH = path.resolve(__dirname, '..', 'desktop', 'ui', 'app.js');
const APP_JS_SOURCE = fs.readFileSync(APP_JS_PATH, 'utf8');

function createMockElement(id = '') {
  const attrs = new Map();
  const classes = new Set();
  const el = {
    id,
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    _innerHTML: '',
    innerHTMLWrites: 0,
    style: { setProperty() {} },
    dataset: {},
    className: '',
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => attrs.delete(k),
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 40, top: 0, width: 800, height: 600 }),
    focus() {},
    scrollIntoView() {},
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) { el._innerHTML = String(v); el.innerHTMLWrites += 1; },
  });
  return el;
}

function loadDesktopUi({ invokeImpl, listenImpl, search = '' } = {}) {
  let fakeNow = 1000;
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };
  const doc = {
    documentElement: createMockElement('html'),
    activeElement: null,
    getElementById: getEl,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const win = {
    __AGY_UI_TEST__: true,
    __TAURI__: invokeImpl ? { core: { invoke: invokeImpl }, event: { listen: listenImpl } } : undefined,
    addEventListener() {},
  };
  const ctx = {
    window: win,
    document: doc,
    location: { search },
    performance: { now: () => fakeNow },
    CSS: { escape: (s) => String(s) },
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    cancelAnimationFrame() {},
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    Promise,
    Error,
    RegExp,
    encodeURIComponent,
    parseInt,
  };
  vm.runInNewContext(APP_JS_SOURCE, ctx, { filename: 'desktop/ui/app.js' });
  return {
    ui: win.__AGY_UI_EXPORTS__,
    getEl,
    advanceNow(ms) { fakeNow += ms; },
  };
}

test('desktop UI: safeImgUrl accepts strict raster base64 & clean SVG, rejects XSS breakout', () => {
  const { ui } = loadDesktopUi();
  assert.equal(ui.safeImgUrl('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(ui.safeImgUrl('data:image/webp;base64,UklGRh4AAABXRUJQ'), 'data:image/webp;base64,UklGRh4AAABXRUJQ');
  assert.equal(ui.safeImgUrl('data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E'), 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E');

  assert.equal(ui.safeImgUrl('data:image/png;base64," onerror="alert(1)'), '');
  assert.equal(ui.safeImgUrl('data:image/svg+xml;charset=utf-8,<svg onload="alert(1)">'), '');
  assert.equal(ui.safeImgUrl('data:image/svg+xml;charset=utf-8,foo"bar'), '');
  assert.equal(ui.safeImgUrl('javascript:alert(1)'), '');
  assert.equal(ui.safeImgUrl('https://picsum.photos/200'), '');
});

test('desktop UI: renderUnifiedDiff classifies lines, preserves leading context space, and avoids ---/+++ false headers', () => {
  const { ui } = loadDesktopUi();
  const html = ui.renderUnifiedDiff([
    ' unchanged first line',
    'diff --git a/a.css b/a.css',
    '--- a/a.css',
    '+++ b/a.css',
    '@@ -1,3 +1,3 @@',
    '---dock-width: 360px;',
    '----',
    '+++extra-add',
    '-const a = "<script>";',
    '+const a = "safe & ok";',
  ].join('\n'));
  assert.match(html, /class="dl"> unchanged first line<\/span>/);
  assert.match(html, /class="dl dl-f">diff --git a\/a\.css b\/a\.css<\/span>/);
  assert.match(html, /class="dl dl-f">--- a\/a\.css<\/span>/);
  assert.match(html, /class="dl dl-f">\+\+\+ b\/a\.css<\/span>/);
  assert.match(html, /class="dl dl-h">@@ -1,3 \+1,3 @@<\/span>/);
  assert.match(html, /class="dl dl-r">---dock-width: 360px;<\/span>/);
  assert.match(html, /class="dl dl-r">----<\/span>/);
  assert.match(html, /class="dl dl-a">\+\+\+extra-add<\/span>/);
  assert.match(html, /class="dl dl-r">-const a = &quot;&lt;script&gt;&quot;;<\/span>/);
  assert.match(html, /class="dl dl-a">\+const a = &quot;safe &amp; ok&quot;;<\/span>/);
});

test('desktop UI: buildCmdItems preserves contiguous groups on filter and protects active Gemini tabs', () => {
  const { ui } = loadDesktopUi();
  ui.S.repos = [
    { name: 'Agy-gemini-orchestrator', branch: 'main', dirty: true },
    { name: 'Prisma', branch: 'main', dirty: false },
  ];
  ui.S.tabs = [
    { label: 'g-act', kind: 'gemini', title: 'Active Tab', status: 'idle', hibernated: false, activeDecisionCard: null },
    { label: 'g-stream', kind: 'gemini', title: 'Streaming Tab', status: 'streaming', hibernated: false, activeDecisionCard: null },
    { label: 'g-dec', kind: 'gemini', title: 'Decision Tab', status: 'waiting_decision', hibernated: false, activeDecisionCard: { questionText: 'Q?' } },
    { label: 'g-type', kind: 'gemini', title: 'Typing Tab', status: 'idle', hibernated: false, userTypingActive: true },
    { label: 'g-idle', kind: 'gemini', title: 'Idle BG Tab', status: 'idle', hibernated: false, activeDecisionCard: null },
    { label: 'g-hib', kind: 'gemini', title: 'Hibernated Tab', status: 'hibernated', hibernated: true },
  ];
  ui.S.act = 'g-act';

  // Only g-idle is eligible for background hibernation
  const eligible = ui.S.tabs.filter(ui.isBgHibernatable).map((t) => t.label);
  assert.deepEqual(eligible, ['g-idle']);

  // Filtered Command Palette never repeats a group header
  const filtered = ui.buildCmdItems('agy');
  assert.ok(filtered.length > 0);
  const seenGroups = new Set();
  let lastG = '';
  for (const item of filtered) {
    if (item.g !== lastG) {
      assert.equal(seenGroups.has(item.g), false, `Group "${item.g}" was fragmented across results`);
      seenGroups.add(item.g);
      lastG = item.g;
    }
  }
});

test('desktop UI: patch ignores explicit null numeric fields and maps failed/stopped cycle statuses', () => {
  const { ui } = loadDesktopUi();
  ui.S.rg = 20;
  ui.S.sr = 0.54;
  ui.S.dw = 388;

  ui.patch({ ramGuardMinutes: null, splitRatio: null, dockWidth: null });
  assert.equal(ui.S.rg, 20);
  assert.equal(ui.S.sr, 0.54);
  assert.equal(ui.S.dw, 388);

  ui.patch({ ramGuardMinutes: 45, splitRatio: 0.65, dockWidth: 420 });
  assert.equal(ui.S.rg, 45);
  assert.equal(ui.S.sr, 0.65);
  assert.equal(ui.S.dw, 420);

  assert.equal(ui.dCycle('failed'), 'd-err');
  assert.equal(ui.dCycle('rejected'), 'd-err');
  assert.equal(ui.dCycle('stopped'), 'd-slp');
  assert.equal(ui.dCycle('approved'), 'd-ok');
  assert.equal(ui.fCycle('failed'), ' err');
  assert.equal(ui.fCycle('stopped'), ' stp');
  assert.equal(ui.lCycle('waiting_decision'), 'Aguardando decisão');
  assert.equal(ui.lCycle('awaiting_review'), 'Aguardando revisão');
  assert.equal(ui.lCycle('running'), 'Em execução');
  assert.equal(ui.lCycle('custom_state'), 'custom_state');
});

test('desktop UI: ensureArtifact backs off on errors without retry storms and enforces LRU byte cap', async () => {
  let calls = 0;
  const { ui, advanceNow } = loadDesktopUi({
    invokeImpl: async (cmd) => {
      if (cmd === 'fetch_cycle_visual_artifact') {
        calls += 1;
        throw new Error('HTTP 404');
      }
      return { ok: true };
    },
  });
  const cycle = { id: 'c-fail', iteration: 1, updatedAt: '2026-12-26T00:00:00Z' };
  const art = { index: 0, fileName: 'missing.png', label: 'Missing' };

  const r1 = await ui.ensureArtifact(cycle, art);
  assert.equal(r1, '');
  assert.equal(calls, 1);

  // Within 60s backoff window (even when cycle.updatedAt changes on live cycle_step), must NOT re-hit backend
  advanceNow(15000);
  cycle.updatedAt = '2026-12-26T00:00:15Z';
  const r2 = await ui.ensureArtifact(cycle, art);
  assert.equal(r2, '');
  assert.equal(calls, 1);

  // After 60s TTL expires, retry is allowed once
  advanceNow(50000);
  await ui.ensureArtifact(cycle, art);
  assert.equal(calls, 2);

  // Successful artifact survives cycle.updatedAt mutation without cache busting
  const okCycle = { id: 'c-ok', iteration: 1, updatedAt: '2026-12-26T00:00:00Z' };
  const okArt = { index: 0, fileName: 'frame.png', label: 'Frame' };
  const k1 = ui.vKey(okCycle, okArt);
  okCycle.updatedAt = '2026-12-26T00:05:00Z';
  assert.equal(ui.vKey(okCycle, okArt), k1, 'vKey must not bust on updatedAt heartbeats');
  okCycle.iteration = 2;
  assert.notEqual(ui.vKey(okCycle, okArt), k1, 'vKey must bust on new iteration');

  // Byte budget eviction: inserting two 15 MiB payloads keeps total <= 24 MiB
  const big1 = `data:image/png;base64,${'A'.repeat(15 * 1024 * 1024)}`;
  const big2 = `data:image/png;base64,${'B'.repeat(15 * 1024 * 1024)}`;
  ui.vCacheSet('k1', { url: big1, err: false, ts: 1 });
  ui.vCacheSet('k2', { url: big2, err: false, ts: 2 });
  assert.equal(ui.V_CACHE.has('k1'), false);
  assert.equal(ui.V_CACHE.has('k2'), true);
  assert.ok(ui.getCacheBytes() <= 24 * 1024 * 1024);
});

test('desktop UI: oMod/cMod serialize set_overlay_open IPC, preserve focus, and memoize rCycles/rCmd/rDiffModal', async () => {
  const overlayCalls = [];
  let resolveFirstOpen;
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: (cmd, args) => {
      if (cmd === 'set_overlay_open') {
        overlayCalls.push(args?.open);
        if (overlayCalls.length === 1 && args?.open === true) {
          return new Promise((r) => { resolveFirstOpen = () => r({ ok: true }); });
        }
      }
      if (cmd === 'repair_public_tunnel') {
        return Promise.reject(new Error('Tailscale offline'));
      }
      return Promise.resolve({ ok: true });
    },
  });

  const modalEl = getEl('cmd-modal');
  modalEl.hidden = true;
  const openPromise = ui.oMod('cmd-modal');
  // Flush microtasks so set_overlay_open(true) is in flight
  await Promise.resolve();
  await Promise.resolve();
  // User hits Escape while set_overlay_open(true) is still in flight
  const closePromise = ui.cMod();
  assert.deepEqual(overlayCalls, [true], 'set_overlay_open(false) must wait for in-flight true to settle');
  resolveFirstOpen();
  await Promise.all([openPromise, closePromise]);
  assert.deepEqual(overlayCalls, [true, false], 'set_overlay_open IPC calls must serialize strictly in order');
  assert.equal(ui.U.mod, null);
  assert.equal(modalEl.hidden, true, 'Cancelled modal must not unhide after cMod');

  // rCycles & rCmd memoization prevent heartbeat DOM thrash; .cmd-i has tabindex="-1"
  ui.S.cycles = [{ id: 'c1', repoName: 'Repo', title: 'T', status: 'running', iteration: 1, maxIterations: 3, visualArtifacts: [] }];
  const cycSlot = getEl('cyc-slot');
  ui.rCycles();
  const cycWrites = cycSlot.innerHTMLWrites;
  assert.equal(cycWrites, 1);
  ui.rCycles();
  assert.equal(cycSlot.innerHTMLWrites, cycWrites, 'Unchanged cycles must not rewrite #cyc-slot DOM');

  const cmdList = getEl('cmd-list');
  ui.rCmd(true);
  const cmdWrites = cmdList.innerHTMLWrites;
  assert.equal(cmdWrites, 1);
  assert.match(cmdList.innerHTML, /tabindex="-1"/);
  ui.rCmd();
  assert.equal(cmdList.innerHTMLWrites, cmdWrites, 'Unchanged command list must not rewrite #cmd-list DOM');

  // runTunnelRepair error updates feedback without pushing duplicate generic "Falha" notice
  const noticesBefore = ui.S.notices.length;
  const rtRes = await ui.runTunnelRepair();
  assert.equal(rtRes.ok, false);
  assert.equal(rtRes.handled, true);
  assert.equal(ui.S.notices.length, noticesBefore, 'runTunnelRepair must not emit duplicate generic notice');

  // rDiffModal memoization prevents background rAll from rewriting #dm-diff innerHTML
  ui.U.dmId = 'c1';
  ui.U.dmReq = 1;
  ui.U.dmBusy = false;
  ui.U.dmErr = '';
  ui.U.dmData = { title: 'T', repoName: 'R', status: 'running', iteration: 1, diffPreview: '+hello' };
  const diffEl = getEl('dm-diff');
  ui.rDiffModal();
  const writesAfterFirst = diffEl.innerHTMLWrites;
  assert.equal(writesAfterFirst, 1);
  ui.rDiffModal();
  ui.rDiffModal();
  assert.equal(diffEl.innerHTMLWrites, writesAfterFirst, 'Unchanged diff payload must not rewrite #dm-diff DOM');
});

test('desktop UI: Drive & Colab state sync, unlimited null storageLimitBytes, and Colab hibernation immunity', async () => {
  const listeners = new Map();
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async () => ({ ok: true }),
    listenImpl: async (ev, fn) => {
      listeners.set(ev, fn);
      return () => {};
    },
  });

  // Colab tabs must NEVER be eligible for background hibernation
  assert.equal(ui.isBgHibernatable({ label: 'colab-1', kind: 'colab', status: 'idle', hibernated: false }), false);
  assert.equal(ui.isBgHibernatable({ label: 'g-idle', kind: 'gemini', status: 'idle', hibernated: false }), true);

  // Storage formatting preserves null limit for unlimited Workspace accounts without "0 B"
  assert.equal(ui.fmtStorage(4820000000, 16106127360), '4.49 GB / 15.00 GB');
  assert.equal(ui.fmtStorage(4820000000, null), '4.49 GB usados');
  assert.doesNotMatch(ui.fmtStorage(4820000000, null), /0\s*B/);

  // patch synchronizes driveStatus from both top-level and bridgeStatus payloads and preserves null limit
  ui.patch({
    bridgeStatus: {
      connected: true,
      driveStatus: {
        connected: true,
        backend: 'api',
        accountEmail: 'workspace@example.com',
        storageUsedBytes: 2147483648,
        storageLimitBytes: 16106127360,
        oauthConfigured: true,
      },
    },
  });
  assert.equal(ui.S.ds.connected, true);
  assert.equal(ui.S.ds.accountEmail, 'workspace@example.com');
  assert.equal(ui.S.ds.storageLimitBytes, 16106127360);

  ui.patch({
    driveStatus: {
      storageUsedBytes: 3221225472,
      storageLimitBytes: null,
    },
  });
  assert.equal(ui.S.ds.storageLimitBytes, null, 'Explicit null storageLimitBytes must be preserved');
  assert.equal(ui.fmtStorage(ui.S.ds.storageUsedBytes, ui.S.ds.storageLimitBytes), '3.00 GB usados');

  // bindTauri subscribes to agy:drive-updated and updates topbar dot/count and #drv-slot
  await ui.bindTauri();
  assert.ok(listeners.has('agy:drive-updated'), 'bindTauri must subscribe to agy:drive-updated');
  listeners.get('agy:drive-updated')({
    payload: {
      connected: true,
      backend: 'api',
      activeTransfers: [
        {
          transferId: 'tx-1',
          direction: 'upload',
          fileName: 'wave1.zip',
          repoName: 'Prisma',
          transferredBytes: 5242880,
          totalBytes: 10485760,
          pct: 50,
          bytesPerSec: 10485760,
          status: 'running',
        },
      ],
      watchedJobs: [
        {
          id: 'cw-1',
          repoName: 'Prisma',
          drivePath: 'AGY-Colab/out.zip',
          localDestPath: 'work/colab/out.zip',
          notebookUrl: 'https://colab.research.google.com/drive/1abc',
          status: 'watching',
        },
      ],
    },
  });
  assert.equal(getEl('drv-dot').className, 'dot d-info');
  assert.equal(getEl('drv-cnt').textContent, '2');
  assert.equal(getEl('drv-cnt').hidden, false);
});

test('desktop UI: rDriveSlot memoization, XSS escaping, safeColabUrl, and Command Palette Drive/Colab integration', () => {
  const { ui, getEl } = loadDesktopUi();
  ui.S.ds = {
    connected: true,
    backend: 'api',
    defaultFolder: 'AGY-Colab',
    activeTransfers: [
      {
        transferId: 'tx-xss',
        direction: 'upload',
        fileName: '<img src=x onerror=alert(1)>.zip',
        repoName: 'Repo<b>1</b>',
        transferredBytes: 1048576,
        totalBytes: 2097152,
        pct: 50,
        bytesPerSec: 2097152,
        status: 'running',
      },
    ],
    watchedJobs: [
      {
        id: 'cw-xss',
        repoName: 'Repo<script>x</script>',
        drivePath: 'AGY-Colab/"quoted".zip',
        localDestPath: 'work/colab/<out>.zip',
        notebookUrl: 'javascript:alert(1)',
        status: 'watching',
      },
      {
        id: 'cw-ok',
        repoName: 'Prisma',
        drivePath: 'AGY-Colab/valid.zip',
        localDestPath: 'work/colab/valid.zip',
        notebookUrl: 'https://colab.research.google.com/drive/1ValidId',
        status: 'watching',
      },
    ],
  };

  // safeColabUrl allows only https Colab/Drive URLs
  assert.equal(ui.safeColabUrl('https://colab.research.google.com/drive/1abc'), 'https://colab.research.google.com/drive/1abc');
  assert.equal(ui.safeColabUrl('javascript:alert(1)'), '');
  assert.equal(ui.safeColabUrl('https://evil.example/drive/1abc'), '');

  const slot = getEl('drv-slot');
  ui.rDriveSlot();
  const writes1 = slot.innerHTMLWrites;
  assert.equal(writes1, 1);
  // XSS payloads must be HTML-escaped and javascript: URL must NOT render a Colab button
  assert.doesNotMatch(slot.innerHTML, /<img src=x/);
  assert.doesNotMatch(slot.innerHTML, /<script>x<\/script>/);
  assert.doesNotMatch(slot.innerHTML, /javascript:alert/);
  assert.match(slot.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;\.zip/);
  assert.match(slot.innerHTML, /https:\/\/colab\.research\.google\.com\/drive\/1ValidId/);
  assert.match(slot.innerHTML, /Enviando/);
  assert.match(slot.innerHTML, /Vigiando/);

  // Heartbeat with unchanged Drive state must NOT rewrite #drv-slot DOM
  ui.rDriveSlot();
  ui.rDriveSlot();
  assert.equal(slot.innerHTMLWrites, writes1, 'Unchanged Drive state must not rewrite #drv-slot DOM');

  // Filter hiding: 'cycles' hides #drv-slot; 'system' shows it again
  ui.U.f = 'cycles';
  ui.rDriveSlot();
  assert.equal(slot.innerHTML, '');
  ui.U.f = 'system';
  ui.rDriveSlot();
  assert.match(slot.innerHTML, /Vigiando/);

  // Command Palette includes Colab & Drive actions and colab tab icon
  ui.S.tabs = [
    { label: 'colab-1', kind: 'colab', title: 'Colab · upscale_sdxl_4x', status: 'running', hibernated: false },
  ];
  const allCmds = ui.buildCmdItems('');
  const ids = new Set(allCmds.map((c) => c.id));
  assert.ok(ids.has('act:oc'), 'Command Palette must include Abrir Google Colab');
  assert.ok(ids.has('act:ocr'), 'Command Palette must include Abrir Colab na direita');
  assert.ok(ids.has('act:md'), 'Command Palette must include Google Drive e lotes Colab');
  const colabTabCmd = allCmds.find((c) => c.id === 'tab:colab-1');
  assert.equal(colabTabCmd?.ic, 'col', 'Colab tab in Command Palette must use col icon');

  // Drive & Colab categories are routed into system filter in rNotices
  ui.S.notices = [
    { id: 'nd', ts: Date.now(), category: 'drive', severity: 'ok', title: 'Drive OK', detail: '' },
    { id: 'nc', ts: Date.now(), category: 'colab', severity: 'info', title: 'Colab OK', detail: '' },
    { id: 'ny', ts: Date.now(), category: 'cycle', severity: 'info', title: 'Cycle Only', detail: '' },
  ];
  ui.U.f = 'system';
  ui.rNotices();
  const notHtml = getEl('not-slot').innerHTML;
  assert.match(notHtml, /Drive OK/);
  assert.match(notHtml, /Colab OK/);
  assert.doesNotMatch(notHtml, /Cycle Only/);
});

test('desktop UI: DEMO commands and hydrateDemo support ?demo=drive and ?demo=split', () => {
  const { ui } = loadDesktopUi({ search: '?demo=drive' });
  ui.hydrateDemo();
  assert.equal(ui.S.ds.connected, true);
  assert.equal(ui.S.ds.backend, 'api');
  assert.ok(ui.S.ds.activeTransfers.length > 0);
  assert.ok(ui.S.ds.watchedJobs.length > 0);
  const listed = ui.DEMO.list_drive_files({ drivePath: 'AGY-Colab' });
  assert.ok(listed.items.some((i) => i.isNotebook && i.colabUrl));
  const splitUi = loadDesktopUi({ search: '?demo=split' }).ui;
  splitUi.hydrateDemo();
  assert.equal(splitUi.S.sp, true);
  assert.equal(splitUi.S.act, 'agy-hub');
  assert.equal(splitUi.S.sec, 'colab-1');
});

test('desktop UI: oldest-first activeTransfers (>4), downloading watched jobs, OAuth connect auto-list, and prototype-key safety', async () => {
  const listeners = new Map();
  const calls = [];
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'get_drive_status') return { ok: true, connected: false, oauthConfigured: false, defaultFolder: 'AGY-Colab' };
      if (cmd === 'list_drive_files') {
        return {
          ok: true,
          items: [
            { id: '1NbOk01', name: 'train_4x.ipynb', isFolder: false, isNotebook: true, size: 10240, colabUrl: 'https://colab.research.google.com/drive/1NbOk01' },
            { id: '1Xss02', name: '<script>x</script>.zip', isFolder: false, isNotebook: false, size: 2048 },
          ],
        };
      }
      if (cmd === 'fail_msg_cmd') return { ok: false, message: 'Quota exceeded' };
      return { ok: true };
    },
    listenImpl: async (ev, fn) => {
      listeners.set(ev, fn);
      return () => {};
    },
  });

  // 1. Oldest-first >4 completed transfers + 1 running at the end must still surface running transfer in #drv-slot
  ui.S.ds = {
    connected: true,
    backend: 'api',
    defaultFolder: 'AGY-Colab',
    activeTransfers: [
      { transferId: 't1', direction: 'upload', fileName: 'old1.zip', status: 'completed', pct: 100, updatedAt: '2026-12-26T08:00:00Z' },
      { transferId: 't2', direction: 'upload', fileName: 'old2.zip', status: 'completed', pct: 100, updatedAt: '2026-12-26T08:01:00Z' },
      { transferId: 't3', direction: 'upload', fileName: 'old3.zip', status: 'completed', pct: 100, updatedAt: '2026-12-26T08:02:00Z' },
      { transferId: 't4', direction: 'upload', fileName: 'old4.zip', status: 'completed', pct: 100, updatedAt: '2026-12-26T08:03:00Z' },
      { transferId: 't5', direction: 'download', fileName: 'live_now.zip', status: 'running', pct: 42, bytesPerSec: 10485760, transferredBytes: 4200000, totalBytes: 10000000, updatedAt: '2026-12-26T08:05:00Z' },
    ],
    watchedJobs: [
      { id: 'cw-dl', repoName: 'Prisma', drivePath: 'AGY-Colab/out.zip', localDestPath: 'work/out.zip', status: 'downloading' },
    ],
  };
  ui.rTop();
  ui.rDriveSlot();
  assert.match(getEl('drv-slot').innerHTML, /live_now\.zip/);
  assert.match(getEl('drv-slot').innerHTML, /Baixando/);
  assert.equal(getEl('drv-cnt').textContent, '2', 'Both running transfer and downloading watched job count as active');
  assert.equal(ui.lWatchJob('downloading'), 'Baixando');
  assert.equal(ui.dWatchJob('downloading'), 'd-info');

  // 2. Prototype-key safety (never leak Object.prototype methods into class or labels)
  assert.equal(ui.dXfer('constructor'), 'd-info');
  assert.equal(ui.fXfer('toString'), ' run');
  assert.equal(ui.lWatchJob('constructor'), 'constructor');
  assert.equal(ui.dWatchJob('__proto__'), 'd-slp');

  // 3. safeColabUrl accepts bare https://colab.research.google.com and rejects backslashes/control chars
  assert.equal(ui.safeColabUrl('https://colab.research.google.com'), 'https://colab.research.google.com/');
  assert.equal(ui.safeColabUrl('https://colab.research.google.com\\evil'), '');
  assert.equal(ui.safeColabUrl('https://colab.research.google.com/drive/1\nabc'), '');

  // 4. runFb surfaces r.message and marks failure as handled (prevents duplicate generic error notices)
  const fbRes = await ui.runFb('d-msg', null, () => ui.S && Promise.resolve({ ok: false, message: 'Quota exceeded' }));
  assert.equal(fbRes.ok, false);
  assert.equal(fbRes.handled, true);
  assert.equal(getEl('d-msg').textContent, 'Quota exceeded');

  // 5. Open #drive-modal while disconnected -> drive-updated transitions to connected -> auto-lists files & collapses config
  ui.S.ds = { connected: false, backend: 'api', oauthConfigured: false, defaultFolder: 'AGY-Colab', activeTransfers: [], watchedJobs: [] };
  await ui.bindTauri();
  await ui.oMod('drive-modal');
  assert.equal(ui.U.drvCfgOpen, true);
  listeners.get('agy:drive-updated')({
    payload: { connected: true, backend: 'api', oauthConfigured: true, accountEmail: 'u@example.com', defaultFolder: 'AGY-Colab' },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ui.U.drvCfgOpen, false, 'Config drawer must auto-collapse after OAuth connects');
  assert.ok(calls.some(([c]) => c === 'list_drive_files'), 'Connecting via drive-updated inside modal must auto-list files');
  const filesHtml = getEl('d-files').innerHTML;
  assert.match(filesHtml, /Abrir no Colab/);
  assert.match(filesHtml, /Na direita/);
  assert.doesNotMatch(filesHtml, /<script>x<\/script>/);
  assert.match(filesHtml, /&lt;script&gt;x&lt;\/script&gt;\.zip/);
});

test('desktop UI: Cycles [Continuar] matrix, awaiting_review subtitle, stage-based progress, and superseded filtering', async () => {
  const calls = [];
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'continue_cycle' && args?.cycleId === 'c-nolink') {
        return { ok: false, reason: 'no_linked_gemini_tab', message: 'Nenhuma aba Gemini vinculada.' };
      }
      return { ok: true, status: 'awaiting_review', needsGeminiWake: true };
    },
  });

  // 1. canContinueCycle state matrix
  assert.equal(ui.canContinueCycle({ id: '1', status: 'awaiting_review' }), true);
  assert.equal(ui.canContinueCycle({ id: '2', status: 'paused' }), true);
  assert.equal(ui.canContinueCycle({ id: '3', status: 'changes_requested' }), true);
  assert.equal(ui.canContinueCycle({ id: '4', status: 'failed' }), true);
  assert.equal(ui.canContinueCycle({ id: '5', status: 'stopped' }), true);
  assert.equal(ui.canContinueCycle({ id: '6', status: 'planned' }), true);
  assert.equal(ui.canContinueCycle({ id: '7', status: 'executing', antigravityRunning: false }), true);
  assert.equal(ui.canContinueCycle({ id: '8', status: 'executing', antigravityRunning: true, linkedTabHibernated: true }), true);
  assert.equal(ui.canContinueCycle({ id: '9', status: 'executing', antigravityRunning: true, linkedTabHibernated: false }), false);
  assert.equal(ui.canContinueCycle({ id: '10', status: 'approved' }), false);
  assert.equal(ui.canContinueCycle({ id: '11', status: 'superseded' }), false);

  // 2. Stage-based progress NEVER divides iteration / maxIterations (Round 1 of 2 is not 50%)
  const execR1 = { id: 'e1', status: 'executing', antigravityRunning: true, iteration: 1, maxIterations: 2, latestStep: 'Lendo arquivos' };
  assert.equal(ui.cPc(execR1), 25);
  assert.equal(ui.cStageMeta(execR1), 'Executando 25%');

  const revR1 = { id: 'r1', status: 'awaiting_review', antigravityRunning: false, iteration: 1, maxIterations: 2, latestStep: 'Antigravity session finished' };
  assert.equal(ui.cPc(revR1), 90);
  assert.equal(ui.cStageMeta(revR1), 'Revisão 90%');

  assert.equal(ui.cPc({ id: 'f1', status: 'failed', iteration: 1, maxIterations: 2 }), null);
  assert.equal(ui.cStageMeta({ id: 'f1', status: 'failed', iteration: 1, maxIterations: 2 }), 'Falhou');
  assert.equal(ui.cPc({ id: 's1', status: 'superseded', iteration: 1, maxIterations: 2 }), null);
  assert.equal(ui.cStageMeta({ id: 's1', status: 'superseded', iteration: 1, maxIterations: 2 }), 'Substituído');

  // 3. rCycles: awaiting_review replaces raw noise, shows [Continuar], hides [Pausar], shows Hibernada + Pergunta chips, filters superseded & repo dupes
  ui.S.cycles = [
    {
      id: 'c-rev',
      repoName: 'Agy-gemini-orchestrator',
      title: 'Fase 4',
      status: 'awaiting_review',
      antigravityRunning: false,
      iteration: 1,
      maxIterations: 2,
      updatedAt: '2026-12-26T10:10:00Z',
      latestStep: 'Antigravity session finished',
      linkedTabLabel: 'gemini-1',
      linkedTabTitle: 'AGY Chat',
      linkedTabHibernated: true,
      linkedTabQuestion: null,
      visualArtifacts: [],
    },
    {
      id: 'c-run-hib',
      repoName: 'Prisma',
      title: 'HDR Pass',
      status: 'executing',
      antigravityRunning: true,
      iteration: 1,
      maxIterations: 3,
      updatedAt: '2026-12-26T10:12:00Z',
      latestStep: 'Cargo check',
      linkedTabLabel: 'gemini-2',
      linkedTabTitle: 'Prisma Chat',
      linkedTabHibernated: true,
      linkedTabQuestion: { kind: 'confirmation', questionText: 'Posso aplicar <patch>?', turnHash: 'th1' },
      visualArtifacts: [],
    },
    {
      id: 'c-old-prisma',
      repoName: 'Prisma',
      title: 'Stale Prisma',
      status: 'awaiting_review',
      antigravityRunning: false,
      iteration: 1,
      maxIterations: 2,
      updatedAt: '2026-12-26T09:00:00Z',
      visualArtifacts: [],
    },
    {
      id: 'c-sup',
      repoName: 'Other',
      title: 'Superseded Cycle',
      status: 'superseded',
      iteration: 1,
      maxIterations: 2,
      updatedAt: '2026-12-26T08:00:00Z',
      visualArtifacts: [],
    },
  ];

  ui.rCycles();
  const html = getEl('cyc-slot').innerHTML;
  assert.match(html, /Aguardando revisão Gemini/);
  assert.doesNotMatch(html, /Antigravity session finished/);
  assert.match(html, /R1\/2 · Revisão 90%/);
  assert.doesNotMatch(html, /R1\/2 · 50%/);
  assert.match(html, /data-a="cc" data-c="c-rev"[^>]*>Continuar</);
  assert.match(html, /data-a="cc" data-c="c-run-hib"[^>]*>Acordar</);
  assert.match(html, /data-a="cy" data-c="c-run-hib" data-m="pause"[^>]*>Pausar</);
  assert.match(html, /data-a="wk" data-l="gemini-1"/);
  assert.match(html, /Hibernada/);
  assert.match(html, /Pergunta/);
  assert.match(html, /Posso aplicar &lt;patch&gt;\?/);
  assert.doesNotMatch(html, /Stale Prisma/, 'Older duplicate cycle for same repo must be suppressed');
  assert.doesNotMatch(html, /Superseded Cycle/, 'Superseded cycles must not render in live cycles list');

  // 4. continueCycleAct handles ok === false cleanly with feedback and notice
  const resErr = await ui.continueCycleAct('c-nolink');
  assert.equal(resErr.ok, false);
  assert.equal(getEl('c-msg').textContent, 'Nenhuma aba Gemini vinculada.');
  assert.equal(ui.U.ccBusy.has('c-nolink'), false);
  const resOk = await ui.continueCycleAct('c-rev');
  assert.equal(resOk.ok, true);
  assert.ok(calls.some(([c, a]) => c === 'continue_cycle' && a.cycleId === 'c-rev' && a.focusTab === false));
});

test('desktop UI: Gemini waiting_question, hibernation breakdown, wake_tab without focus steal, and quick-reply', async () => {
  const calls = [];
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async (cmd, args) => {
      calls.push([cmd, args]);
      return { ok: true };
    },
  });

  ui.S.tabs = [
    { label: 'g-active', kind: 'gemini', title: 'Main Chat', boundRepo: 'RepoA', status: 'idle', hibernated: false },
    {
      label: 'g-ask',
      kind: 'gemini',
      title: 'Question Chat',
      boundRepo: 'Prisma',
      status: 'waiting_question',
      hibernated: false,
      pendingQuestion: {
        kind: 'clarification',
        questionText: 'Qual resolução alvo usar para os ícones?',
        confidence: 'high',
        turnHash: 'hash-q1',
      },
    },
    { label: 'g-hib', kind: 'gemini', title: 'Sleepy Chat', boundRepo: 'psxrecomp', status: 'hibernated', hibernated: true },
  ];
  ui.S.act = 'g-active';

  assert.equal(ui.dTab(ui.S.tabs[1]), 'd-acc');
  assert.equal(ui.lTab(ui.S.tabs[1]), 'Fez uma pergunta');
  assert.equal(ui.isBgHibernatable(ui.S.tabs[1]), false, 'waiting_question tab must be protected from hibernation');

  ui.rGemBtn();
  assert.equal(getEl('gem-hib').hidden, false);
  assert.match(getEl('gem-hib').innerHTML, /1/);
  assert.equal(getEl('gem-q').hidden, false);
  assert.equal(getEl('gem-q').textContent, '1?');

  ui.rGemPop();
  assert.equal(getEl('gp-cnt').textContent, '2 ativa(s) · 1 hibernada(s) · 1 pergunta');
  const popHtml = getEl('gem-list').innerHTML;
  assert.match(popHtml, /Hibernada/);
  assert.match(popHtml, /data-a="wk" data-l="g-hib"[^>]*>Acordar</);
  assert.match(popHtml, /Pergunta/);
  assert.match(popHtml, /Qual resolução alvo usar para os ícones\?/);

  // DEMO.wake_tab with focus: false wakes without stealing S.act
  ui.DEMO.wake_tab({ label: 'g-hib', focus: false });
  assert.equal(ui.S.tabs[2].hibernated, false);
  assert.equal(ui.S.act, 'g-active', 'wake_tab(focus:false) must NOT steal active tab focus');

  // rDecs renders pendingQuestion quick-reply card and subQReply dispatches composer_prompt
  ui.rDecs();
  assert.equal(getEl('d-cnt').textContent, '1');
  const decHtml = getEl('dec-slot').innerHTML;
  assert.match(decHtml, /Pergunta do Gemini/);
  assert.match(decHtml, /Qual resolução alvo usar para os ícones\?/);
  assert.match(decHtml, /data-a="qr"/);
  assert.match(decHtml, /Abrir aba/);

  const qKey = 'g-ask::hash-q1';
  ui.U.qr.set(qKey, { txt: 'Usar 1024x1024', busy: false, err: '' });
  await ui.subQReply(qKey, 'g-ask');
  const actCall = calls.find(([c]) => c === 'actuate_gemini_decision');
  assert.ok(actCall);
  assert.equal(actCall[1].label, 'g-ask');
  assert.equal(actCall[1].request.mode, 'composer_prompt');
  assert.equal(actCall[1].request.promptText, 'Usar 1024x1024');
  assert.equal(ui.S.tabs[1].pendingQuestion, null);
});

test('desktop UI: NB3 Queue pill, agy:nb3-updated SSE, modal tabs, legacy lock, and DEMO operations', async () => {
  const listeners = new Map();
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async () => ({ ok: true }),
    listenImpl: async (ev, fn) => {
      listeners.set(ev, fn);
      return () => {};
    },
  });

  await ui.bindTauri();
  assert.ok(listeners.has('agy:nb3-updated'), 'bindTauri must subscribe to agy:nb3-updated');

  listeners.get('agy:nb3-updated')({
    payload: {
      running: true,
      paused: false,
      concurrency: 4,
      weeklyReservePct: 10,
      legacyLockHeld: false,
      legacyPendingCount: 0,
      counts: { queued: 2, running: 1, validating: 0, completed: 2, failed: 0, cancelled: 0, paused: 0, total: 12 },
      quota: { weeklyRemainingPct: 70, fiveHourRemainingPct: 85 },
      activeItems: [
        { id: 'n1', repo: 'Prisma', inputPath: 'work/a.png', prompt: '4x', aspectRatio: '16:9', priority: 10, status: 'queued', attempts: 0, maxAttempts: 3 },
      ],
      recentItems: [
        { id: 'n2', repo: 'Prisma', inputPath: 'work/b.png', prompt: '4x', aspectRatio: '1:1', priority: 5, status: 'failed', attempts: 3, maxAttempts: 3, lastError: '429 timeout' },
      ],
      batches: [{ batchId: 'b1', label: 'Lote UI', repo: 'Prisma', status: 'running', completed: 2, total: 12, destDir: 'work/ampliadas' }],
    },
  });
  assert.equal(getEl('nb3-lbl').textContent, 'NB3');
  assert.equal(getEl('nb3-cnt').textContent, '2/12');
  assert.equal(getEl('nb3-cnt').hidden, false);

  ui.U.mod = 'nb3-modal';
  ui.rNb3Modal(true);
  assert.equal(getEl('nb3-leg-pill').hidden, true);
  assert.equal(getEl('b-n3-sup').hidden, true);
  const qHtml = getEl('nb3-list').innerHTML;
  assert.match(qHtml, /a\.png/);
  assert.match(qHtml, /data-op="reorder" data-dir="up"/);
  assert.match(qHtml, /data-op="cancel"/);

  ui.U.nb3Tab = 'done';
  ui.rNb3Modal(true);
  assert.match(getEl('nb3-list').innerHTML, /Retentar/);
  assert.match(getEl('nb3-list').innerHTML, /429 timeout/);

  ui.U.nb3Tab = 'batches';
  ui.rNb3Modal(true);
  assert.match(getEl('nb3-list').innerHTML, /Lote UI/);

  // Legacy lock & paused states in topbar pill and modal
  listeners.get('agy:nb3-updated')({ payload: { paused: true, pauseReason: '429' } });
  assert.equal(getEl('nb3-lbl').textContent, 'NB3 ⏸');

  listeners.get('agy:nb3-updated')({ payload: { paused: false, legacyLockHeld: true, legacyPendingCount: 189 } });
  assert.equal(getEl('nb3-lbl').textContent, 'NB3 legado');
  assert.equal(getEl('nb3-cnt').textContent, '189');
  ui.rNb3Modal(true);
  assert.equal(getEl('nb3-leg-pill').hidden, false);
  assert.equal(getEl('b-n3-sup').hidden, false);

  // DEMO NB3 end-to-end
  const demoUi = loadDesktopUi({ search: '?demo=nb3-legacy' }).ui;
  demoUi.hydrateDemo();
  assert.equal(demoUi.S.nb3.legacyLockHeld, true);
  const enq = demoUi.DEMO.enqueue_nb3_item({ repo: 'Prisma', inputPath: 'work/new.png', prompt: 'Upscale', aspectRatio: '4:3', priority: 9 });
  assert.equal(enq.ok, true);
  assert.ok(demoUi.S.nb3.activeItems.some((x) => x.inputPath === 'work/new.png'));
  demoUi.DEMO.manage_nb3_queue({ action: 'supersede_legacy', confirm: true });
  assert.equal(demoUi.S.nb3.legacyLockHeld, false);
});

test('desktop UI: NB3 M1/M2/M3 wire contracts (queued/paused in Fila, {id, delivery} batches, and control status unwrap)', () => {
  const { ui, getEl } = loadDesktopUi();

  // M3: mergeNb3Status unwraps { ok: true, action: 'pause', status: { counts, ... } } without polluting S.nb3
  ui.mergeNb3Status({
    ok: true,
    action: 'pause',
    status: {
      running: true,
      paused: true,
      pauseReason: 'Pausa manual',
      counts: { queued: 1, running: 0, validating: 0, completed: 2, failed: 0, cancelled: 0, paused: 1, total: 4 },
      activeItems: [
        { id: 'q1', repo: 'Prisma', inputPath: 'work/q1.png', status: 'queued', priority: 5, attempts: 0, maxAttempts: 3 },
        { id: 'p1', repo: 'Prisma', inputPath: 'work/p1.png', status: 'paused', priority: 3, attempts: 0, maxAttempts: 3 },
      ],
      recentItems: [
        { id: 'c1', repo: 'Prisma', inputPath: 'work/c1.png', status: 'completed', deliveredPath: 'work/ampliadas/c1.png', attempts: 1, maxAttempts: 3 },
      ],
      batches: [
        { id: 'batch-real', label: 'Lote Real', repo: 'Prisma', status: 'running', delivery: { destDir: 'work/ampliadas' }, itemIds: ['q1', 'p1', 'c1'], completed: 2, total: 3 },
      ],
    },
  });
  assert.equal('action' in ui.S.nb3, false, 'mergeNb3Status must not pollute S.nb3 with wrapper action field');
  assert.equal(ui.S.nb3.paused, true);
  assert.equal(ui.S.nb3.counts.total, 4);

  // M1: queued & paused items appear in Fila with Up/Down reorder controls; completed only in Concluídos
  ui.U.mod = 'nb3-modal';
  ui.U.nb3Tab = 'queue';
  ui.rNb3Modal(true);
  const filaHtml = getEl('nb3-list').innerHTML;
  assert.match(filaHtml, /q1\.png/);
  assert.match(filaHtml, /p1\.png/);
  assert.doesNotMatch(filaHtml, /c1\.png/);
  assert.match(filaHtml, /data-op="reorder" data-dir="up" data-id="q1"/);
  assert.match(filaHtml, /data-op="reorder" data-dir="down" data-id="p1"/);

  ui.U.nb3Tab = 'done';
  ui.rNb3Modal(true);
  const doneHtml = getEl('nb3-list').innerHTML;
  assert.match(doneHtml, /c1\.png/);
  assert.doesNotMatch(doneHtml, /q1\.png/);

  // M2: batches with { id, delivery: { destDir }, completed, total } render accurately
  ui.U.nb3Tab = 'batches';
  ui.rNb3Modal(true);
  const batchHtml = getEl('nb3-list').innerHTML;
  assert.match(batchHtml, /Lote Real/);
  assert.match(batchHtml, /2\/3/);
  assert.match(batchHtml, /work\/ampliadas/);
});

test('desktop UI: Wave 2 live telemetry (thinking/MCP/generating/error/hung/model/heavy), Quick Actions, and Command Palette', async () => {
  const calls = [];
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'gemini_quick_action' && args?.action === 'toggle_auto_continue') {
        return { ok: true, label: args.label, autoContinue: true };
      }
      return { ok: true, verified: true };
    },
  });

  ui.S.tabs = [
    {
      label: 'g-think',
      kind: 'gemini',
      title: 'Think Chat',
      boundRepo: 'Prisma',
      status: 'streaming',
      hibernated: false,
      autoContinue: false,
      liveTelemetry: {
        activity: 'thinking',
        detectedModel: '2.5 Pro',
        streamingElapsedMs: 12000,
        thoughtExcerpt: 'Analisando pipeline...',
        turnCount: 8,
        contextHeavy: false,
      },
    },
    {
      label: 'g-mcp',
      kind: 'gemini',
      title: 'MCP Chat',
      boundRepo: 'Agy',
      status: 'streaming',
      hibernated: false,
      liveTelemetry: { activity: 'calling_tool', activeToolLabel: 'Agy Orchestrator', detectedModel: 'Flash', streamingElapsedMs: 7000 },
    },
    {
      label: 'g-gen',
      kind: 'gemini',
      title: 'Gen Chat',
      status: 'streaming',
      hibernated: false,
      liveTelemetry: { activity: 'generating', charsPerSec: 129, streamingElapsedMs: 14000, turnCount: 42, contextHeavy: true },
    },
    {
      label: 'g-err',
      kind: 'gemini',
      title: 'Err Chat',
      status: 'error',
      hibernated: false,
      liveTelemetry: { activity: 'error', errorBanner: { detected: true, category: 'rate_limit' } },
    },
    {
      label: 'g-hung',
      kind: 'gemini',
      title: 'Hung Chat',
      status: 'streaming',
      hibernated: false,
      liveTelemetry: { activity: 'generating', streamHung: true, silentStreamMs: 47000 },
    },
  ];
  ui.S.act = 'g-think';

  assert.equal(ui.fmtTelSub(ui.S.tabs[0]), 'Pensando · 12s');
  assert.equal(ui.fmtTelSub(ui.S.tabs[1]), 'MCP: Agy Orchestrator · 7s');
  assert.equal(ui.fmtTelSub(ui.S.tabs[2]), 'Gerando · 129 ch/s · 14s');
  assert.equal(ui.fmtTelSub(ui.S.tabs[3]), 'Limite atingido');
  assert.equal(ui.fmtTelSub(ui.S.tabs[4]), 'Stream travado · 47s');
  assert.equal(ui.dTab(ui.S.tabs[3]), 'd-err');
  assert.equal(ui.dTab(ui.S.tabs[4]), 'd-err');
  assert.equal(ui.isBgHibernatable(ui.S.tabs[1]), false);

  ui.rGemBtn();
  assert.equal(getEl('gem-sub').hidden, false);
  assert.equal(getEl('gem-sub').textContent, 'Pensando · 12s');

  ui.rGemPop();
  const popHtml = getEl('gem-list').innerHTML;
  assert.match(popHtml, /2\.5 Pro/);
  assert.match(popHtml, /Pensando · 12s/);
  assert.match(popHtml, /MCP: Agy Orchestrator · 7s/);
  assert.match(popHtml, /Gerando · 129 ch\/s · 14s/);
  assert.match(popHtml, /42 turnos · Novo chat/);
  assert.match(popHtml, /Limite atingido/);
  assert.match(popHtml, /data-qa="retry_turn" data-l="g-err"[^>]*>Regenerar</);
  assert.match(popHtml, /data-qa="retry_turn" data-l="g-hung"[^>]*>Parar e Regenerar</);

  // Quick Actions strip & Command Palette
  ui.rComp();
  const qaHtml = getEl('qa-strip').innerHTML;
  assert.equal(getEl('qa-strip').hidden, false);
  assert.match(qaHtml, /Revisar/);
  assert.match(qaHtml, /Contexto/);
  assert.match(qaHtml, /Continuar/);
  assert.match(qaHtml, /Regenerar/);
  assert.match(qaHtml, /Novo chat c\/ resumo/);
  assert.match(qaHtml, /data-qa="toggle_auto_continue"/);

  await ui.runGeminiQuickAction('g-think', 'toggle_auto_continue');
  assert.equal(ui.S.tabs[0].autoContinue, true);
  assert.ok(calls.some(([c, a]) => c === 'gemini_quick_action' && a.action === 'toggle_auto_continue'));

  await ui.runGeminiQuickAction('g-think', 'handoff_fresh_chat');
  assert.ok(calls.some(([c, a]) => c === 'spawn_handoff_gemini_tab' && a.sourceLabel === 'g-think' && a.hibernateSource === true));

  const cmds = ui.buildCmdItems('');
  const gqaIds = [...cmds.filter((c) => c.g === 'Ações Gemini 10x').map((c) => String(c.id))];
  assert.deepEqual(gqaIds, [
    'gqa:review_now',
    'gqa:send_repo_context',
    'gqa:continue_plan',
    'gqa:retry_turn',
    'gqa:handoff_fresh_chat',
    'gqa:toggle_auto_continue',
  ]);
});

test('desktop UI: Wave 2 #diff-modal Gemini send buttons, truthful queued/failed delivery feedback, and DEMO handlers', async () => {
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async (cmd) => {
      if (cmd === 'actuate_gemini_decision') {
        return { ok: false, queued: true, errorReason: 'streaming_active' };
      }
      if (cmd === 'gemini_quick_action') {
        return { ok: false, errorReason: 'composer_not_found' };
      }
      return { ok: true };
    },
  });

  ui.S.tabs = [
    {
      label: 'g-1',
      kind: 'gemini',
      title: 'AGY Chat',
      boundRepo: 'Prisma',
      status: 'waiting_decision',
      hibernated: false,
      activeDecisionCard: {
        questionText: 'Escolher opção?',
        options: [{ index: 0, label: 'Sim', kind: 'radio', checked: true }],
        hasFreeTextInput: false,
        submitLabel: 'Enviar',
      },
    },
    {
      label: 'g-2',
      kind: 'gemini',
      title: 'Question Chat',
      boundRepo: 'Prisma',
      status: 'waiting_question',
      hibernated: false,
      pendingQuestion: { kind: 'confirmation', questionText: 'Confirmar?', turnHash: 'th-9' },
    },
  ];
  ui.S.cycles = [
    {
      id: 'c-vis',
      repoName: 'Prisma',
      title: 'Shader QA',
      status: 'awaiting_review',
      linkedTabLabel: 'g-1',
      visualArtifacts: [{ index: 0, fileName: 'qa.png', label: 'QA' }],
    },
  ];

  // 1. #diff-modal shows both Enviar Diff p/ Gemini and Enviar Captura p/ Gemini when visualArtifacts exist
  ui.U.dmId = 'c-vis';
  ui.U.dmVisIdx = 0;
  ui.U.dmData = { title: 'Shader QA', repoName: 'Prisma', status: 'awaiting_review', iteration: 1, diffPreview: '+ok' };
  ui.rDiffModal(true);
  assert.equal(getEl('b-dm-diff').disabled, false);
  assert.equal(getEl('b-dm-vis').hidden, false);
  assert.equal(getEl('b-dm-vis').disabled, false);

  // 2. Queued actuate_gemini_decision does NOT falsely clear decision card or pendingQuestion
  const decKey = 'g-1::Escolher opção?::Sim';
  await ui.subDec(decKey, 'g-1');
  assert.ok(ui.S.tabs[0].activeDecisionCard, 'Queued decision must NOT clear activeDecisionCard');
  assert.equal(getEl('c-msg').textContent, 'Na fila para envio assim que terminar.');

  const qKey = 'g-2::th-9';
  ui.U.qr.set(qKey, { txt: 'Sim, pode aplicar', busy: false, err: '', info: '' });
  await ui.subQReply(qKey, 'g-2');
  assert.ok(ui.S.tabs[1].pendingQuestion, 'Queued reply must NOT clear pendingQuestion');
  assert.equal(ui.U.qr.get(qKey).info, 'Na fila para envio assim que terminar.');

  // 3. Failed gemini_quick_action emits a retryable notice with [Reenviar]
  const failRes = await ui.runGeminiQuickAction('g-1', 'send_diff', { cycleId: 'c-vis' }, 'dm-msg');
  assert.equal(failRes.ok, false);
  assert.equal(getEl('dm-msg').textContent, 'composer_not_found');
  ui.rNotices();
  assert.match(getEl('not-slot').innerHTML, /data-a="rdel"/);
  assert.match(getEl('not-slot').innerHTML, /Reenviar/);

  // 4. DEMO quick actions & handoff spawn work out of the box
  const demo = loadDesktopUi({ search: '?demo=heavy' }).ui;
  demo.hydrateDemo();
  assert.equal(demo.S.tabs[1].liveTelemetry.contextHeavy, true);
  const qaRes = demo.DEMO.gemini_quick_action({ label: 'gemini-prisma', action: 'send_diff', params: { cycleId: 'c2' } });
  assert.equal(qaRes.ok, true);
  const handoffRes = demo.DEMO.spawn_handoff_gemini_tab({ sourceLabel: 'gemini-prisma', hibernateSource: true });
  assert.equal(handoffRes.ok, true);
  assert.equal(demo.S.tabs.find((t) => t.label === 'gemini-prisma').hibernated, true);
  assert.equal(demo.S.act, handoffRes.tabLabel);
});

test('desktop UI: Usage Monitor uses port 8787 and avoids fake zeroes when telemetry fields are null', () => {
  const { ui, getEl } = loadDesktopUi();
  assert.equal(ui.UM, 'http://127.0.0.1:8787');

  // 1. Initializing state shows Carregando... instead of Instalar
  ui.S.um = { installed: false, source: 'initializing' };
  ui.rCap();
  assert.match(getEl('usage-capsule').innerHTML, /Carregando\.\.\./);
  assert.doesNotMatch(getEl('usage-capsule').innerHTML, /Instalar/);

  // 2. Installed with null numeric metrics renders '-- t/s' and '--%', never '0.0 t/s' or '0%'
  ui.S.um = {
    installed: true,
    tokensPerSec: null,
    ttftSec: null,
    quota5hPct: null,
    quotaWeeklyPct: null,
    activePool: 'Gemini',
    activeModel: 'gemini-2.5-pro',
    quota5hResetAt: '2026-12-26T15:30:00Z',
    quotaIsStale: true,
  };
  ui.rCap();
  const cap = getEl('usage-capsule');
  assert.match(cap.innerHTML, /-- t\/s/);
  assert.match(cap.innerHTML, /--%/);
  assert.doesNotMatch(cap.innerHTML, /0\.0 t\/s/);
  assert.doesNotMatch(cap.innerHTML, /5h<\/span> 0%/);
  assert.equal(cap.classList.contains('warn'), false);
  assert.equal(cap.classList.contains('crit'), false);
  assert.match(cap.title, /gemini-2\.5-pro/);
  assert.match(cap.title, /Pool Gemini/);
  assert.match(cap.title, /TTFT --/);
  assert.match(cap.title, /Reset /);
  assert.match(cap.title, /cota em cache/);

  // Stage also shows -- t/s and -- instead of 0.0 t/s / 0.0s
  ui.rStage();
  assert.match(getEl('stage').innerHTML, /-- t\/s/);
  assert.doesNotMatch(getEl('stage').innerHTML, /0\.0 t\/s/);

  // 3. Real numeric values render properly and trigger warn/crit thresholds
  ui.S.um = { installed: true, tokensPerSec: 44.9, ttftSec: 2.4, quota5hPct: 86, quotaWeeklyPct: 38 };
  ui.rCap();
  assert.match(cap.innerHTML, /44\.9 t\/s/);
  assert.match(cap.innerHTML, /86%/);
  assert.equal(cap.classList.contains('warn'), true);
  assert.equal(cap.classList.contains('crit'), false);
});

test('desktop UI & toolkit host: iframe hotkey relay, CSRF 403 id backfill, pu BUSY guard, and queuePaused', async () => {
  // 1. toolkit_host_server.mjs wrapper relays Ctrl+K / Ctrl+\ / Ctrl+Shift+\ from same-origin iframe
  //    AND backfills reply.id = msg.id when /api/rpc rejects CSRF 403 with id: null
  const hostPath = path.resolve(__dirname, '..', 'desktop', 'shared', 'toolkit_host_server.mjs');
  const hostSrc = fs.readFileSync(hostPath, 'utf8');
  const startIdx = hostSrc.indexOf('function buildWrapperHtml(csrfToken)');
  const endIdx = hostSrc.indexOf('function readJsonBody(');
  assert.ok(startIdx >= 0 && endIdx > startIdx);
  const buildWrapperHtml = vm.runInNewContext(`${hostSrc.slice(startIdx, endIdx)}\nbuildWrapperHtml;`, { JSON });
  const html = buildWrapperHtml('0123456789abcdef0123456789abcdef');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);

  const invoked = [];
  const postedBack = [];
  let frameKeydown = null;
  let winMessage = null;
  let attachCalls = 0;
  const frameContentWindow = {
    addEventListener(ev, fn, cap) {
      if (ev === 'keydown' && cap === true) {
        attachCalls += 1;
        frameKeydown = fn;
      }
    },
    postMessage(msg, origin) {
      postedBack.push(`${msg?.id}:${msg?.error?.code}:${origin}`);
    },
  };
  let loadHandler = null;
  const frameEl = {
    contentWindow: frameContentWindow,
    addEventListener(ev, fn) { if (ev === 'load') loadHandler = fn; },
  };
  vm.runInNewContext(scriptMatch[1], {
    window: {
      location: { origin: 'http://127.0.0.1:4878' },
      __TAURI_INTERNALS__: {
        invoke: (cmd, args) => {
          invoked.push(`${cmd}:${args?.action}`);
          return Promise.resolve();
        },
      },
      addEventListener(ev, fn) {
        if (ev === 'message') winMessage = fn;
      },
    },
    document: { getElementById: () => frameEl },
    fetch: () => Promise.resolve({
      json: () => Promise.resolve({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32003, message: 'Forbidden: invalid CSRF or Origin' },
      }),
    }),
    JSON,
    Promise,
    String,
  });
  assert.equal(attachCalls, 1);
  // Second load event must NOT double-attach because __AGY_HOTKEY_RELAY_INSTALLED__ guards it
  loadHandler?.();
  assert.equal(attachCalls, 1);

  const fire = (opts) => {
    let prevented = false;
    let stopped = false;
    frameKeydown({
      repeat: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      code: '',
      key: '',
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      stopImmediatePropagation() { stopped = true; },
      ...opts,
    });
    return { prevented, stopped };
  };

  assert.deepEqual(fire({ ctrlKey: true, code: 'KeyK', key: 'k' }), { prevented: true, stopped: true });
  assert.deepEqual(fire({ ctrlKey: true, code: 'Backslash', key: '\\' }), { prevented: true, stopped: true });
  assert.deepEqual(fire({ ctrlKey: true, code: 'IntlBackslash', key: '\\' }), { prevented: true, stopped: true });
  assert.deepEqual(fire({ ctrlKey: true, shiftKey: true, code: 'Backslash', key: '|' }), { prevented: true, stopped: true });
  // Monitor.html native shortcuts must pass through untouched
  for (const k of ['1', '2', '3', '4', '5', '6', '/', 'r', 'p', 'Escape']) {
    assert.deepEqual(fire({ key: k, code: k }), { prevented: false, stopped: false }, `must not block ${k}`);
  }
  assert.deepEqual(invoked, [
    'child_hotkey_event:command_palette',
    'child_hotkey_event:toggle_split',
    'child_hotkey_event:toggle_split',
    'child_hotkey_event:swap_split',
  ]);

  // Wrapper backfills reply.id = msg.id when /api/rpc immediately returns 403 with id: null
  assert.equal(typeof winMessage, 'function');
  winMessage({
    source: frameContentWindow,
    origin: 'http://127.0.0.1:4878',
    data: { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'monitor_snapshot' } },
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(postedBack, ['42:-32003:http://127.0.0.1:4878']);

  // 2. rDockHd surfaces queuePaused state in #q-p pill class and tooltip, and app.js guards 'pu' in BUSY
  const appJsSrc = fs.readFileSync(path.resolve(__dirname, '..', 'desktop', 'ui', 'app.js'), 'utf8');
  assert.match(appJsSrc, /const BUSY=new Set\(\[[^\]]*'pu'/);

  const { ui, getEl } = loadDesktopUi();
  ui.patch({ toolkit: { queueRunning: 2, queuePending: 1, queuePaused: true } });
  assert.equal(getEl('q-c').textContent, '2');
  assert.equal(getEl('q-p').className, 'pill num cold');
  assert.match(getEl('q-p').title, /\(pausada\)/);

  ui.patch({ toolkit: { queueRunning: 1, queuePending: 0, queuePaused: false } });
  assert.equal(getEl('q-p').className, 'pill num q');
  assert.doesNotMatch(getEl('q-p').title, /\(pausada\)/);
});
