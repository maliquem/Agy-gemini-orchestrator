import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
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
    doc,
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
  assert.equal(ui.isBgHibernatable(ui.S.tabs[1]), true, 'waiting_question tab is allowed to hibernate while question remains live in Central AGY');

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
  assert.equal(
    ui.fmtTelSub({
      kind: 'gemini',
      hibernated: false,
      liveTelemetry: { activity: 'calling_tool', activeToolLabel: 'Tool', streamingElapsedMs: 7000 },
    }),
    'MCP · 7s',
  );
  assert.equal(
    ui.fmtTelSub({
      kind: 'gemini',
      hibernated: false,
      liveTelemetry: { activity: 'calling_tool', activeToolLabel: null, streamingElapsedMs: 7000 },
    }),
    'MCP · 7s',
  );
  assert.equal(
    ui.fmtTelSub({
      kind: 'gemini',
      hibernated: false,
      liveTelemetry: { activity: 'calling_tool', activeToolLabel: 'MCP', streamingElapsedMs: 7000 },
    }),
    'MCP · 7s',
  );
  assert.equal(
    ui.fmtTelSub({
      kind: 'gemini',
      hibernated: false,
      liveTelemetry: { activity: 'calling_tool', activeToolLabel: 'Ferramenta', streamingElapsedMs: 7000 },
    }),
    'MCP · 7s',
  );
  assert.equal(
    ui.fmtTelSub({
      kind: 'gemini',
      hibernated: false,
      liveTelemetry: { activity: 'calling_tool', activeToolLabel: 'Agy Gemini Orchestrator', streamingElapsedMs: 7000 },
    }),
    'MCP: Agy Gemini Orchest · 7s',
  );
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

  // 3. Real numeric values render properly (matching Antigravity rounded tok/s + remaining %) and trigger warn/crit thresholds
  ui.S.um = { installed: true, tokensPerSec: 44.9, ttftSec: 2.4, quota5hPct: 86, quotaWeeklyPct: 38 };
  ui.rCap();
  assert.match(cap.innerHTML, /45 t\/s/);
  assert.match(cap.innerHTML, /G5h 14%/);
  assert.match(cap.innerHTML, /w 62%/);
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
  const postedVis = [];
  let frameKeydown = null;
  let winMessage = null;
  let winVisListener = null;
  let attachCalls = 0;
  const frameContentWindow = {
    addEventListener(ev, fn, cap) {
      if (ev === 'keydown' && cap === true) {
        attachCalls += 1;
        frameKeydown = fn;
      }
    },
    postMessage(msg, origin) {
      if (msg?.type === 'agy-desktop-visibility') {
        postedVis.push(`${msg.visible}:${origin}`);
      } else if (msg?.jsonrpc === '2.0') {
        postedBack.push(`${msg?.id}:${msg?.error?.code ?? msg?.result?.hostContext?.sseToken ?? 'ok'}:${origin}`);
      }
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
      __AGY_DESKTOP_VISIBLE__: false,
      __TAURI_INTERNALS__: {
        invoke: (cmd, args) => {
          invoked.push(`${cmd}:${args?.action}`);
          return Promise.resolve();
        },
      },
      addEventListener(ev, fn) {
        if (ev === 'message') winMessage = fn;
        if (ev === 'agy-desktop-visibility') winVisListener = fn;
      },
    },
    document: { getElementById: () => frameEl },
    encodeURIComponent,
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
  // Initial visibility seeded from __AGY_DESKTOP_VISIBLE__=false and relayed on event changes
  assert.equal(typeof winVisListener, 'function');
  assert.equal(postedVis[0], 'false:http://127.0.0.1:4878');
  winVisListener({ detail: { visible: true } });
  winVisListener({ detail: { visible: false } });
  assert.equal(postedVis.at(-2), 'true:http://127.0.0.1:4878');
  assert.equal(postedVis.at(-1), 'false:http://127.0.0.1:4878');
  assert.equal(frameContentWindow.__AGY_TOOLKIT_TOKEN__, '0123456789abcdef0123456789abcdef');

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

  // ui/initialize returns sseToken + sseUrl in hostContext, and 403 backfills reply.id = msg.id
  assert.equal(typeof winMessage, 'function');
  winMessage({
    source: frameContentWindow,
    origin: 'http://127.0.0.1:4878',
    data: { jsonrpc: '2.0', id: 7, method: 'ui/initialize', params: { protocolVersion: '2026-01-26' } },
  });
  winMessage({
    source: frameContentWindow,
    origin: 'http://127.0.0.1:4878',
    data: { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'monitor_snapshot' } },
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(postedBack, [
    '7:0123456789abcdef0123456789abcdef:http://127.0.0.1:4878',
    '42:-32003:http://127.0.0.1:4878',
  ]);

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

test('toolkit_host_server.mjs: /api/events enforces timing-safe token+origin and pushes debounced dirty SSE events', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tk-sse-'));
  const mockTkDir = path.join(tmp, 'mock-toolkit');
  const watchCacheDir = path.join(tmp, 'cache');
  const watchFilaDir = path.join(tmp, 'fila-created-after-boot');
  const watchCfgDir = path.join(tmp, 'cfg');
  fs.mkdirSync(path.join(mockTkDir, 'modules', 'dashboard', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(mockTkDir, 'modules', 'dashboard', 'ui'), { recursive: true });
  fs.mkdirSync(watchCacheDir, { recursive: true });
  // Intentionally do NOT create watchFilaDir before boot to test lazy watcher re-arming!
  fs.mkdirSync(watchCfgDir, { recursive: true });

  fs.writeFileSync(
    path.join(mockTkDir, 'modules', 'dashboard', 'lib', 'monitor.mjs'),
    `export async function getDashboardSnapshot() { return { ok: true, modules: [] }; }
export function setToggleState() { return {}; }
export async function runDashboardAction() { return { ok: true }; }\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(mockTkDir, 'modules', 'dashboard', 'ui', 'monitor.html'),
    '<!doctype html><html><head><title>Mock</title></head><body>ok</body></html>',
    'utf8',
  );

  const hostScript = path.resolve(__dirname, '..', 'desktop', 'shared', 'toolkit_host_server.mjs');
  const child = spawn(process.execPath, [hostScript, '--port', '0', '--toolkit-dir', mockTkDir], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGY_TOOLKIT_CACHE_DIR: watchCacheDir,
      FILA_BUILD_DIR: watchFilaDir,
      AGY_TOOLKIT_CONFIG_DIR: watchCfgDir,
    },
  });

  try {
    const baseUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('toolkit_host_server did not start in 5s')), 5000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const m = buf.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (m) {
          clearTimeout(timer);
          resolve(m[0]);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`toolkit_host_server exited early (${code})`));
      });
    });

    // Extract CSRF token from injected /monitor.html bootstrap script
    const monResp = await fetch(`${baseUrl}/monitor.html`);
    assert.equal(monResp.status, 200);
    const monHtml = await monResp.text();
    const tokMatch = monHtml.match(/window\.__AGY_TOOLKIT_TOKEN__="([0-9a-f]{32})"/);
    assert.ok(tokMatch, 'monitor.html must receive injected __AGY_TOOLKIT_TOKEN__');
    const token = tokMatch[1];

    // 1) Missing token, invalid token, and cross-origin requests are rejected with 403
    assert.equal((await fetch(`${baseUrl}/api/events`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/events?token=${'0'.repeat(32)}`)).status, 403);
    assert.equal(
      (await fetch(`${baseUrl}/api/events?token=${token}`, { headers: { Origin: 'https://evil.example' } })).status,
      403,
    );

    // 2) Valid token opens SSE stream and receives debounced dirty event upon fs write
    const ac = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/events?token=${token}`, {
      headers: { Origin: baseUrl },
      signal: ac.signal,
    });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get('content-type') || '', /text\/event-stream/i);

    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let sseText = '';
    const readUntil = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(sseText)) return true;
        const chunk = await Promise.race([
          reader.read(),
          new Promise((r) => setTimeout(() => r({ timeout: true }), Math.max(20, deadline - Date.now()))),
        ]);
        if (chunk?.timeout) break;
        if (chunk?.done) break;
        sseText += decoder.decode(chunk.value, { stream: true });
      }
      return predicate(sseText);
    };

    assert.equal(await readUntil((t) => t.includes(': connected')), true);

    // Mutate activity.jsonl inside watched cache dir -> should emit debounced event: dirty
    fs.writeFileSync(path.join(watchCacheDir, 'activity.jsonl'), '{"title":"ping"}\n', 'utf8');
    assert.equal(
      await readUntil((t) => t.includes('event: dirty') && t.includes('"activity"')),
      true,
      `Expected debounced dirty SSE event, got: ${sseText}`,
    );
    ac.abort();

    // 3) Lazy watcher re-arming: watchFilaDir did not exist at boot; create it now,
    // reconnect /api/events (which invokes ensureStateWatchers()), write a queue file, and verify dirty event arrives.
    fs.mkdirSync(watchFilaDir, { recursive: true });
    const ac2 = new AbortController();
    const sseResp2 = await fetch(`${baseUrl}/api/events?token=${token}`, {
      headers: { Origin: baseUrl },
      signal: ac2.signal,
    });
    assert.equal(sseResp2.status, 200);
    const reader2 = sseResp2.body.getReader();
    let sseText2 = '';
    const readUntil2 = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(sseText2)) return true;
        const chunk = await Promise.race([
          reader2.read(),
          new Promise((r) => setTimeout(() => r({ timeout: true }), Math.max(20, deadline - Date.now()))),
        ]);
        if (chunk?.timeout || chunk?.done) break;
        sseText2 += decoder.decode(chunk.value, { stream: true });
      }
      return predicate(sseText2);
    };
    assert.equal(await readUntil2((t) => t.includes(': connected')), true);
    fs.writeFileSync(path.join(watchFilaDir, 'fila-state.json'), '{"running":1}\n', 'utf8');
    assert.equal(
      await readUntil2((t) => t.includes('event: dirty') && t.includes('"fila-build"')),
      true,
      `Expected lazily re-armed fila-build dirty SSE event, got: ${sseText2}`,
    );
    ac2.abort();

    // 4) Static hardening guards: backpressure uses clientRes.destroy() & webview_manager.rs never bakes overlay_open into initialization_script
    const hostSrc = fs.readFileSync(hostScript, 'utf8');
    assert.match(hostSrc, /clientRes\.destroy\(\)/);
    assert.match(hostSrc, /const ensureStateWatchers\s*=\s*\(\)\s*=>/);
    const wvMgrSrc = fs.readFileSync(
      path.resolve(__dirname, '..', 'desktop', 'src-tauri', 'src', 'webview_manager.rs'),
      'utf8',
    );
    assert.doesNotMatch(wvMgrSrc, /initialization_script[^\n;]*build_desktop_visibility_script/);
    assert.match(wvMgrSrc, /wv\.eval\(build_desktop_visibility_script\(false\)\)/);
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('desktop UI: 2-tier topbar structure, 70px total height, and Windows titlebar controls', async () => {
  const htmlSrc = fs.readFileSync(path.resolve(__dirname, '..', 'desktop', 'ui', 'index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.resolve(__dirname, '..', 'desktop', 'ui', 'styles.css'), 'utf8');

  // Verify exact 2-tier header split & CSS tokens matching Rust TOP_BAR_HEIGHT = 70.0
  assert.match(cssSrc, /--tb-top-h:36px/);
  assert.match(cssSrc, /--tb-tabs-h:34px/);
  assert.match(cssSrc, /--tb-h:calc\(var\(--tb-top-h\) \+ var\(--tb-tabs-h\)\)/);
  assert.match(cssSrc, /\.tb-tabs\{flex:1 1 0;height:calc\(var\(--tb-tabs-h\) - 1px\)/);

  const tbTopStart = htmlSrc.indexOf('id="tb-top"');
  const tbTabsStart = htmlSrc.indexOf('id="tb-tabs"');
  const headerEnd = htmlSrc.indexOf('</header>');
  assert.ok(tbTopStart > 0 && tbTabsStart > tbTopStart && headerEnd > tbTabsStart);
  const tbTopHtml = htmlSrc.slice(tbTopStart, tbTabsStart);
  const tbTabsHtml = htmlSrc.slice(tbTabsStart, headerEnd);

  // Row 1 holds command/app/status controls + Windows window controls
  for (const needle of ['Antigravity', 'Remoto', 'Toolkit', 'Colab', 'Dividir', 'Ctrl+K', 'usage-capsule', 'b-drv', 'b-nb3', 'Plugins', 'Local 24/7', 'win-ctrls', 'b-wmin', 'b-wmax', 'b-wcls']) {
    assert.ok(tbTopHtml.includes(needle), `#tb-top must include ${needle}`);
  }
  assert.equal(tbTopHtml.includes('id="tab-strip"'), false, '#tab-strip must NOT be inside #tb-top');
  assert.equal(tbTopHtml.includes('id="gem-grp"'), false, '#gem-grp must NOT be inside #tb-top');
  assert.equal(htmlSrc.includes('data-tauri-drag-region'), false, 'must NOT combine data-tauri-drag-region with JS window_* drag/maximize handlers');
  assert.match(cssSrc, /\.mb-top\{align-items:flex-start;padding-top:calc\(var\(--tb-h\) \+ 6px\)\}/);
  assert.match(APP_JS_SOURCE, /e\.preventDefault\(\);inv\('window_start_dragging'\)/);

  // Row 2 holds dedicated Gemini button & open tabs strip
  assert.ok(tbTabsHtml.includes('id="gem-grp"'), '#tb-tabs must include #gem-grp');
  assert.ok(tbTabsHtml.includes('id="tab-strip"'), '#tb-tabs must include #tab-strip');
  assert.ok(htmlSrc.includes('id="gp-repo-q"'), '#gem-pop must include searchable #gp-repo-q');
  assert.ok(htmlSrc.includes('id="gp-repo-list"'), '#gem-pop must include scrollable #gp-repo-list');
  assert.ok(htmlSrc.includes('id="dm-files"'), '#diff-modal must include #dm-files');

  // Runtime window state sync & DEMO mocks
  const listeners = new Map();
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async () => ({ ok: true }),
    listenImpl: async (ev, fn) => {
      listeners.set(ev, fn);
      return () => {};
    },
  });
  await ui.bindTauri();
  assert.ok(listeners.has('agy:window-state'), 'bindTauri must subscribe to agy:window-state');
  listeners.get('agy:window-state')({ payload: { maximized: true } });
  assert.equal(ui.U.winMax, true);
  assert.equal(getEl('b-wmax').getAttribute('aria-label'), 'Restaurar');
  listeners.get('agy:window-state')({ payload: { maximized: false } });
  assert.equal(ui.U.winMax, false);
  assert.equal(getEl('b-wmax').getAttribute('aria-label'), 'Maximizar');

  assert.equal(ui.DEMO.window_minimize().ok, true);
  assert.equal(ui.DEMO.window_toggle_maximize(), true);
  assert.equal(ui.DEMO.window_is_maximized(), true);
  assert.equal(ui.DEMO.window_start_dragging().ok, true);
  assert.equal(ui.DEMO.window_close().ok, true);

  // oPop anchors directly below Row 2 (#tb-tabs, >= 70px)
  getEl('gem-grp').getBoundingClientRect = () => ({ left: 12, top: 36, bottom: 66, width: 200, height: 30 });
  await ui.oPop();
  assert.equal(getEl('gem-pop').style.top, '70px');
  assert.equal(getEl('gem-pop').style.left, '12px');
});

test('desktop UI: searchable repository list in #gem-pop filters 35 repos cleanly with empty state', () => {
  const { ui, getEl } = loadDesktopUi();
  ui.S.repos = Array.from({ length: 35 }, (_, i) => {
    const idx = i + 1;
    if (idx === 12) return { name: 'Prisma', path: 'C:\\src\\Prisma', branch: 'hdr-144', dirty: true };
    if (idx === 24) return { name: 'Agy-gemini-orchestrator', path: 'C:\\src\\Agy-gemini-orchestrator', branch: 'main', dirty: false };
    return { name: `Projeto-${String(idx).padStart(2, '0')}`, path: `C:\\src\\Projeto-${idx}`, branch: 'main', dirty: idx % 5 === 0 };
  });

  // 1. Unfiltered shows count 35 and compact rows with Dividir button
  ui.U.repoQ = '';
  const allMatches = ui.rGemRepos();
  assert.equal(allMatches.length, 35);
  assert.equal(getEl('gem-proj').hidden, false);
  assert.equal(getEl('gp-repo-cnt').textContent, '35');
  assert.equal(getEl('gp-repo-clr').hidden, true);
  const allHtml = getEl('gp-repo-list').innerHTML;
  assert.equal((allHtml.match(/class="gp-repo-row"/g) || []).length, 35);
  assert.match(allHtml, /data-a="pw" data-repo="Prisma"/);
  assert.match(allHtml, /data-a="pws" data-repo="Prisma"/);
  assert.match(allHtml, />Dividir</);

  // 2. Case-insensitive live filter narrows list down cleanly
  ui.U.repoQ = 'PRIS';
  const filtMatches = ui.rGemRepos();
  assert.equal(filtMatches.length, 1);
  assert.equal(filtMatches[0].name, 'Prisma');
  assert.equal(getEl('gp-repo-cnt').textContent, '1/35');
  assert.equal(getEl('gp-repo-clr').hidden, false);
  assert.match(getEl('gp-repo-list').innerHTML, /Prisma/);
  assert.doesNotMatch(getEl('gp-repo-list').innerHTML, /Projeto-01/);

  // 3. Empty state renders when nothing matches
  ui.U.repoQ = 'nao-existe-xyz';
  const emptyMatches = ui.rGemRepos();
  assert.equal(emptyMatches.length, 0);
  assert.equal(getEl('gp-repo-cnt').textContent, '0/35');
  assert.match(getEl('gp-repo-list').innerHTML, /Nenhum repositório encontrado\./);
});

test('desktop UI: open_local_path wiring across NB3 modal, Diff modal, notices, and DEMO mock', async () => {
  const calls = [];
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async (cmd, args) => {
      calls.push([cmd, args]);
      return { ok: true, mode: args?.action || 'auto', target: args?.path };
    },
  });

  ui.S.repos = [{ name: 'Agy-gemini-orchestrator', path: 'C:\\src\\Agy-gemini-orchestrator', branch: 'main', dirty: true }];

  // 1. Helper classification, resolution, diff file parsing & safe linkification
  assert.equal(ui.isHtmlPath('C:\\out\\report.html'), true);
  assert.equal(ui.isHtmlPath('file:///C:/out/preview.HTM?v=1'), true);
  assert.equal(ui.isHtmlPath('C:\\out\\atlas.png'), false);
  assert.equal(
    ui.resolveRepoLocalPath('work/ampliadas/logo.png', 'Agy-gemini-orchestrator'),
    'C:\\src\\Agy-gemini-orchestrator\\work\\ampliadas\\logo.png',
  );
  assert.equal(ui.resolveRepoLocalPath('file:///C:/tmp/a.html', 'Agy-gemini-orchestrator'), 'file:///C:/tmp/a.html');

  const diffFiles = ui.extractDiffFiles(
    ' M desktop/ui/index.html\n?? work/preview.html\nR  old.js -> new.js',
    'diff --git a/desktop/ui/index.html b/desktop/ui/index.html\ndiff --git a/src/a.rs b/src/a.rs',
  );
  assert.deepEqual([...diffFiles], ['desktop/ui/index.html', 'work/preview.html', 'new.js', 'src/a.rs']);

  const linked = ui.linkifyLocalPaths('Veja C:\\out\\relatorio.html e https://example.com/a.html e <script>x</script>');
  assert.match(linked, /data-a="open-path" data-path="C:\\out\\relatorio\.html" data-op-act="browser"/);
  assert.doesNotMatch(linked, /data-path="https:\/\/example\.com/);
  assert.doesNotMatch(linked, /<script>x<\/script>/);
  assert.match(linked, /&lt;script&gt;x&lt;\/script&gt;/);

  // 2. openLocalPath routes .html -> browser and general file -> null (smart auto)
  await ui.openLocalPath('C:\\out\\relatorio.html');
  await ui.openLocalPath('C:\\out\\logo.png');
  assert.deepEqual(
    calls.map(([c, a]) => [c, { ...a }]),
    [
      ['open_local_path', { path: 'C:\\out\\relatorio.html', action: 'browser' }],
      ['open_local_path', { path: 'C:\\out\\logo.png', action: null }],
    ],
  );

  // 3. #nb3-modal makes output paths, destDir, and manifestPath clickable
  ui.S.nb3 = {
    running: true,
    paused: false,
    counts: { queued: 0, running: 0, validating: 0, completed: 1, failed: 0, cancelled: 0, paused: 0, total: 1 },
    activeItems: [],
    recentItems: [
      { id: 'done-1', repo: 'Agy-gemini-orchestrator', inputPath: 'work/in/hero.png', deliveredPath: 'work/ampliadas/hero.png', status: 'completed', attempts: 1, maxAttempts: 3 },
    ],
    batches: [
      { id: 'b-1', label: 'Batch 1', repo: 'Agy-gemini-orchestrator', status: 'completed', completed: 1, total: 1, destDir: 'work/ampliadas', manifestPath: 'C:\\src\\Agy-gemini-orchestrator\\work\\ampliadas\\manifest.json' },
    ],
  };
  ui.U.mod = 'nb3-modal';
  ui.U.nb3Tab = 'done';
  ui.rNb3Modal(true);
  const doneHtml = getEl('nb3-list').innerHTML;
  assert.match(doneHtml, /data-a="open-path" data-path="C:\\src\\Agy-gemini-orchestrator\\work\\ampliadas\\hero\.png"/);
  ui.U.nb3Tab = 'batches';
  ui.rNb3Modal(true);
  const batchHtml = getEl('nb3-list').innerHTML;
  assert.match(batchHtml, /data-a="open-path" data-path="C:\\src\\Agy-gemini-orchestrator\\work\\ampliadas" data-op-act="explorer"/);
  assert.match(batchHtml, /data-a="open-path" data-path="C:\\src\\Agy-gemini-orchestrator\\work\\ampliadas\\manifest\.json"/);

  // 4. #diff-modal surfaces clickable changed files & visual artifact actions
  ui.S.cycles = [
    {
      id: 'c-links',
      repoName: 'Agy-gemini-orchestrator',
      repoPath: 'C:\\src\\Agy-gemini-orchestrator',
      title: 'Links test',
      status: 'awaiting_review',
      iteration: 1,
      visualArtifacts: [{ index: 0, fileName: 'qa.png', path: 'C:\\src\\Agy-gemini-orchestrator\\work\\qa.png', label: 'QA Frame' }],
    },
  ];
  ui.U.dmId = 'c-links';
  ui.U.dmVisIdx = 0;
  ui.U.dmData = {
    title: 'Links test',
    repoName: 'Agy-gemini-orchestrator',
    status: 'awaiting_review',
    iteration: 1,
    gitStatus: ' M work/report.html\n M desktop/ui/app.js',
    diffPreview: '+ok',
  };
  ui.rDiffModal(true);
  assert.equal(getEl('dm-files').hidden, false);
  const dmFilesHtml = getEl('dm-files').innerHTML;
  assert.match(dmFilesHtml, /data-a="open-path" data-path="C:\\src\\Agy-gemini-orchestrator\\work\\report\.html" data-op-act="browser"/);
  assert.match(dmFilesHtml, /Navegador/);
  assert.match(dmFilesHtml, /data-a="open-path" data-path="C:\\src\\Agy-gemini-orchestrator\\desktop\\ui\\app\.js"/);
  assert.equal(getEl('dm-vacts').hidden, false);
  assert.match(getEl('dm-vacts').innerHTML, /data-a="open-path" data-path="C:\\src\\Agy-gemini-orchestrator\\work\\qa\.png" data-op-act="explorer"/);
  assert.doesNotMatch(getEl('dm-vacts').innerHTML, />Abrir</, 'non-HTML artifact must render only a single Pasta button');

  // Visual artifact with bare fileName only (no real path) must hide #dm-vacts instead of fabricating a fake path
  ui.S.cycles[0].visualArtifacts = [{ index: 0, fileName: 'qa.png', label: 'QA Frame' }];
  ui.rDiffModal(true);
  assert.equal(getEl('dm-vacts').hidden, true);
  assert.equal(getEl('dm-vacts').innerHTML, '');

  // HTML visual artifact with real path renders both Abrir HTML and Pasta
  ui.S.cycles[0].visualArtifacts = [{ index: 0, fileName: 'report.html', path: 'C:\\src\\Agy-gemini-orchestrator\\work\\report.html', label: 'HTML Report' }];
  ui.rDiffModal(true);
  assert.equal(getEl('dm-vacts').hidden, false);
  assert.match(getEl('dm-vacts').innerHTML, />Abrir HTML</);
  assert.match(getEl('dm-vacts').innerHTML, />Pasta</);

  // 5. Notices linkify local paths & expose explicit path button
  ui.S.notices = [
    { id: 'n-path', ts: Date.now(), category: 'system', severity: 'ok', title: 'Relatório pronto', detail: 'Salvo em C:\\out\\index.html', filePath: 'C:\\out\\index.html' },
  ];
  ui.U.f = 'all';
  ui.rNotices();
  const notHtml = getEl('not-slot').innerHTML;
  assert.match(notHtml, /data-a="open-path" data-path="C:\\out\\index\.html" data-op-act="browser"/);
  assert.match(notHtml, /Abrir HTML/);

  // 6. DEMO.open_local_path mock works
  const demoHtmlRes = ui.DEMO.open_local_path({ path: 'C:\\out\\page.html' });
  assert.deepEqual({ ...demoHtmlRes }, { ok: true, path: 'C:\\out\\page.html', action: 'browser' });
  const demoFileRes = ui.DEMO.open_local_path({ path: 'C:\\out\\shot.png' });
  assert.deepEqual({ ...demoFileRes }, { ok: true, path: 'C:\\out\\shot.png', action: 'explorer' });
});

test('desktop UI: dock tab switcher toggles cleanly between Central AGY and Toolkit', () => {
  const { ui, getEl } = loadDesktopUi();
  ui.hydrateDemo();
  assert.equal(ui.S.dockTab, 'central');
  assert.equal(getEl('dk-central-pane').hidden, false);
  assert.equal(getEl('dk-toolkit-pane').hidden, true);
  assert.equal(getEl('dk-tab-central').getAttribute('aria-selected'), 'true');
  assert.equal(getEl('dk-tab-toolkit').getAttribute('aria-selected'), 'false');

  ui.patch({ dockTab: 'toolkit' });
  assert.equal(ui.S.dockTab, 'toolkit');
  assert.equal(getEl('dk-central-pane').hidden, true);
  assert.equal(getEl('dk-toolkit-pane').hidden, false);
  assert.equal(getEl('dk-tab-central').getAttribute('aria-selected'), 'false');
  assert.equal(getEl('dk-tab-toolkit').getAttribute('aria-selected'), 'true');
  assert.match(getEl('dk-toolkit-pane').innerHTML, /Host ao vivo e fila-build/);

  // Ignore invalid dockTab values
  ui.patch({ dockTab: 'bogus' });
  assert.equal(ui.S.dockTab, 'toolkit');

  // Switch back to central via DEMO command
  assert.equal(ui.DEMO.set_dock_tab({ tab: 'central' }), 'central');
  assert.equal(ui.S.dockTab, 'central');
  assert.equal(getEl('dk-central-pane').hidden, false);
  assert.equal(getEl('dk-toolkit-pane').hidden, true);
});

test('desktop UI: promotes and demotes Gemini conversations as first-class tabs in #tab-strip', () => {
  const { ui, getEl } = loadDesktopUi();
  ui.hydrateDemo();
  const target = ui.S.tabs.find((t) => t.label === 'gemini-prisma');
  assert.ok(target);
  assert.equal(ui.isGemPinned(target), false);
  assert.equal(ui.tTabs().some((t) => t.label === 'gemini-prisma'), false);

  // Command palette offers "Fixar ... como aba" before pinning
  let cmdItems = ui.buildCmdItems('fixar pipeline');
  assert.ok(cmdItems.some((it) => it.id === 'pin:gemini-prisma' && it.t.includes('Fixar')));

  // Promote Gemini conversation to tab strip
  ui.DEMO.set_gemini_tab_pinned({ label: 'gemini-prisma', pinned: true });
  assert.equal(ui.isGemPinned(target), true);
  assert.equal(ui.tTabs().some((t) => t.label === 'gemini-prisma'), true);
  // Still stays listed in gTabs() for #gem-pop & composer selector
  assert.equal(ui.gTabs().some((t) => t.label === 'gemini-prisma'), true);

  const stripHtml = getEl('tab-strip').innerHTML;
  assert.match(stripHtml, /gem-pin/);
  assert.match(stripHtml, /data-a="sw" data-l="gemini-prisma"/);
  assert.match(stripHtml, /data-a="gpin" data-l="gemini-prisma" aria-label="Recolher para menu Gemini"/);
  assert.match(stripHtml, /bcnt qask(?:\s+pulse)? num">\?</);

  // Dropdown row shows "Aba" indicator and unpin button
  ui.rGemPop();
  const popHtml = getEl('gem-list').innerHTML;
  assert.match(popHtml, /data-a="gpin" data-l="gemini-prisma" aria-pressed="true"/);
  assert.match(popHtml, />Aba</);

  // Command palette switches to "Recolher ... para menu Gemini"
  cmdItems = ui.buildCmdItems('recolher pipeline');
  assert.ok(cmdItems.some((it) => it.id === 'pin:gemini-prisma' && it.t.includes('Recolher')));

  // Demote back to dropdown
  ui.DEMO.set_gemini_tab_pinned({ label: 'gemini-prisma', pinned: false });
  assert.equal(ui.tTabs().some((t) => t.label === 'gemini-prisma'), false);
  assert.equal(ui.gTabs().some((t) => t.label === 'gemini-prisma'), true);
});

test('usage monitor capsule renders exact Antigravity parity honoring shared config', () => {
  const { ui, getEl } = loadDesktopUi();
  ui.S.um = {
    installed: true,
    activeSessions: 2,
    tokensPerSec: 144.9,
    ttftSec: 4.4,
    contextUsedPct: 34.9,
    sessionTokens: 1425119,
    sessionCostUsd: 1.07,
    quota5hPct: 14.9,
    quota5hRemainingPct: 85.1,
    quotaWeeklyPct: 63.5,
    quotaWeeklyRemainingPct: 36.5,
    activePool: 'Gemini',
    quotaIsStale: false,
    config: {
      showTopbarMultiSession: true,
      topbarMultiSessionMode: 'show',
      topbarCapsuleSlots: ['tps', 'session_tokens', 'context', 'session_cost', 'gemini_quota'],
      quotaDisplayMode: 'remaining',
    },
  };
  ui.rCap();
  const html = getEl('usage-capsule').innerHTML;
  assert.match(html, /cap-dot/);
  assert.match(html, /2 active/);
  assert.match(html, /145 t\/s/);
  assert.match(html, /1\.4M/);
  assert.match(html, /cap-ring/);
  assert.match(html, /35%/);
  assert.match(html, /\$1\.07/);
  assert.match(html, /G5h 85%/);
  assert.match(html, /w 37%/);

  // Topbar capsule ALWAYS shows remaining % matching Antigravity (even when quotaDisplayMode === 'used'),
  // while respecting hidden multi-session badge & slot filtering.
  ui.S.um.config = {
    showTopbarMultiSession: false,
    topbarCapsuleSlots: ['tps', 'gemini_quota'],
    quotaDisplayMode: 'used',
  };
  ui.rCap();
  const usedHtml = getEl('usage-capsule').innerHTML;
  assert.doesNotMatch(usedHtml, /2 active/);
  assert.doesNotMatch(usedHtml, /1\.4M/);
  assert.doesNotMatch(usedHtml, /\$1\.07/);
  assert.match(usedHtml, /G5h 85%/);
  assert.match(usedHtml, /w 37%/);
});

test('usage monitor popup clamps rect and toggles without opening a full-screen tab', async () => {
  const calls = [];
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'open_usage_popup') {
        return { ok: true, installed: true, panelUrl: 'http://127.0.0.1:8787', bounds: { x: 640, y: 42, width: 540, height: 620 } };
      }
      return { ok: true };
    },
  });

  // 1. Clamping helper (base 540px md, 564px lg)
  const normal = ui.computeUsagePopupRect(1440, 900, { right: 1180, bottom: 36 }, { popoverWidthMode: 'auto', popoverWidth: 580, fontScale: 'md' });
  assert.deepEqual({ ...normal }, { x: 640, y: 42, width: 540, height: 620 });

  const lgAuto = ui.computeUsagePopupRect(1440, 900, { right: 1180, bottom: 36 }, { popoverWidthMode: 'auto', fontScale: 'lg' });
  assert.equal(lgAuto.width, 564);

  const fixed = ui.computeUsagePopupRect(1440, 900, { right: 1200, bottom: 36 }, { popoverWidthMode: 'fixed', popoverWidth: 580 });
  assert.equal(fixed.width, 580);
  assert.equal(fixed.x, 620);

  const narrow = ui.computeUsagePopupRect(460, 500, { right: 455, bottom: 36 }, { popoverWidthMode: 'fixed', popoverWidth: 700 });
  assert.equal(narrow.width, 436);
  assert.equal(narrow.x, 12);
  assert.ok(narrow.y + narrow.height <= 488);

  // 2. Toggle open -> uses floating open_usage_popup (never open_usage_panel_tab and never set_overlay_open)
  ui.S.um = { installed: true, activeSessions: 1, tokensPerSec: 120, quota5hPct: 20, quotaWeeklyPct: 40, config: { popoverWidthMode: 'auto' } };
  await ui.toggleUsagePopup();
  assert.equal(ui.U.uo, true);
  assert.equal(getEl('usage-pop-bg').hidden, true);
  assert.equal(getEl('usage-capsule').getAttribute('aria-expanded'), 'true');
  assert.ok(calls.some((c) => c.cmd === 'open_usage_popup'));
  assert.ok(!calls.some((c) => c.cmd === 'open_usage_panel_tab'));
  assert.ok(!calls.some((c) => c.cmd === 'set_overlay_open'));
  assert.equal(ui.S.tabs.length, 0);

  // 3. Toggle closed -> calls close_usage_popup and hides backdrop
  await ui.toggleUsagePopup();
  assert.equal(ui.U.uo, false);
  assert.equal(getEl('usage-pop-bg').hidden, true);
  assert.equal(getEl('usage-capsule').getAttribute('aria-expanded'), 'false');
  assert.ok(calls.some((c) => c.cmd === 'close_usage_popup'));

  // 4. Blur/move/resize agy:state-sync { usagePopupOpen: false } resets U.uo so next click opens immediately
  await ui.toggleUsagePopup();
  assert.equal(ui.U.uo, true);
  ui.patch({ usagePopupOpen: false });
  assert.equal(ui.U.uo, false);
  assert.equal(getEl('usage-capsule').getAttribute('aria-expanded'), 'false');
});

test('desktop UI: Feature 3 permission alerts, pulsing badges, off-filter banner, mute-aware chimes, and clearing', async () => {
  const listeners = new Map();
  const { ui, getEl, doc } = loadDesktopUi({
    invokeImpl: async () => ({ ok: true }),
    listenImpl: async (ev, fn) => {
      listeners.set(ev, fn);
    },
  });

  // Enable dynamic #alert-banner mounting via #live-stream.parentNode (compatible with dock-tabs #dk-central-pane)
  const centralPane = getEl('dk-central-pane');
  const stream = getEl('live-stream');
  stream.parentNode = centralPane;
  let insertedParent = null;
  let bannerMounted = false;
  const origGetById = doc.getElementById;
  doc.getElementById = (id) => (id === 'alert-banner' && !bannerMounted ? null : origGetById(id));
  doc.createElement = (tag) => ({ ...createMockElement(''), tagName: String(tag).toUpperCase() });
  centralPane.insertBefore = (node, ref) => {
    insertedParent = centralPane;
    assert.equal(ref, stream);
    bannerMounted = true;
    Object.assign(origGetById(node.id), node);
  };
  await ui.bindTauri();

  ui.U.hydrated = true;
  ui.patch({
    activeTabLabel: 'agy-hub',
    muted: false,
    tabs: [
      { label: 'agy-hub', kind: 'agy-hub', title: 'Antigravity Hub', status: 'idle', hibernated: false },
      {
        label: 'g-perm',
        kind: 'gemini',
        title: 'MCP Auth Chat',
        boundRepo: 'Agy-gemini-orchestrator',
        status: 'waiting_permission',
        hibernated: false,
        activeDecisionCard: {
          reason: 'decision_custom_card',
          questionText: 'Permitir execução da ferramenta MCP poll_cycle?',
          options: [{ index: 0, label: 'Permitir uma vez', kind: 'button', checked: false }],
          hasFreeTextInput: false,
          submitLabel: '',
        },
        pendingPermission: {
          kind: 'permission_request',
          promptText: 'Permitir execução da ferramenta MCP poll_cycle?',
          actionButtons: ['Permitir uma vez', 'Sempre permitir', 'Negar'],
          source: 'dialog',
          permissionHash: 'perm_1',
        },
      },
      {
        label: 'g-q',
        kind: 'gemini',
        title: 'Design Chat',
        boundRepo: 'Prisma',
        status: 'waiting_question',
        hibernated: false,
        pendingQuestion: {
          kind: 'clarification',
          questionText: 'Qual opção você prefere?',
          confidence: 'high',
          turnHash: 'q_1',
        },
      },
    ],
  });

  // 1. Status helpers & RAM guard protection
  const permTab = ui.S.tabs[1];
  assert.equal(ui.dTab(permTab), 'd-perm');
  assert.equal(ui.lTab(permTab), 'Permissão necessária');
  assert.equal(ui.isBgHibernatable(permTab), false);
  assert.equal(ui.getPermissions().length, 1);
  // confirmation-card overlapping permission + decision must NOT duplicate in getDecs() / #dec-slot
  assert.equal(ui.getDecs().length, 0);
  assert.equal(insertedParent, centralPane);

  // 2. Topbar #gem-q shows pulsing combined badge and distinct tooltip
  assert.equal(getEl('gem-q').hidden, false);
  assert.equal(getEl('gem-q').textContent, '1! · 1?');
  assert.match(getEl('gem-q').className, /\bperm\b/);
  assert.match(getEl('gem-q').className, /\bpulse\b/);
  assert.match(getEl('gem-q').title, /1 permissão pendente/);
  assert.match(getEl('gem-q').title, /1 pergunta pendente/);

  // 3. #dec-slot renders permission card FIRST with chips and prominent Ir para conversa button
  const decHtml = getEl('dec-slot').innerHTML;
  assert.equal(getEl('d-cnt').textContent, '2');
  assert.equal((decHtml.match(/<article /g) || []).length, 2, 'must render exactly 2 cards (no duplicate confirmation card)');
  assert.ok(decHtml.indexOf('Permissão necessária') < decHtml.indexOf('Pergunta do Gemini'));
  assert.match(decHtml, /Permitir uma vez/);
  assert.match(decHtml, /Sempre permitir/);
  assert.match(decHtml, /Ir para conversa/);
  assert.match(decHtml, /Abrir aba e responder/);

  // 4. Non-duplicate chime recorded when unmuted; muted suppresses chime; tab-linked agy:notice must NOT double-chime
  assert.equal(ui.U.lastChime?.kind, 'permission');
  assert.equal(ui.U.chimeCount, 1);
  const firstChimeTs = ui.U.lastChime.ts;
  ui.patch({ tabs: [...ui.S.tabs] });
  assert.equal(ui.U.lastChime.ts, firstChimeTs, 'duplicate patch must not re-chime');
  assert.equal(ui.U.chimeCount, 1);
  await listeners.get('agy:notice')?.({
    payload: {
      id: 'ntc_perm_dup',
      ts: Date.now(),
      category: 'decision',
      severity: 'warn',
      alertKind: 'permission_request',
      title: 'Permissão necessária · MCP Auth Chat',
      detail: 'Allow tool?',
      tabLabel: 'g-perm',
      resolved: false,
    },
  });
  assert.equal(ui.U.chimeCount, 1, 'tab-linked agy:notice must not double-chime when tab alert is already active');
  ui.S.muted = true;
  assert.equal(ui.playAlertChime('permission'), false, 'muted must suppress chime');
  ui.S.muted = false;

  // 5. #alert-banner stays visible even when Central AGY filter is set to "system"
  ui.U.f = 'system';
  ui.rDecs();
  assert.equal(getEl('dec-slot').innerHTML, '');
  assert.equal(getEl('alert-banner').hidden, false);
  assert.match(getEl('alert-banner').className, /\bperm\b/);
  assert.match(getEl('alert-banner').innerHTML, /MCP Auth Chat/);

  // 6. Dismissing banner hides it without clearing #dec-slot card
  const permKey = ui.getPermissions()[0].k;
  ui.U.dismissedAlertBanners.add(permKey);
  ui.U.dismissedAlertBanners.add('g-q::q_1');
  ui.rAlertBanner();
  assert.equal(getEl('alert-banner').hidden, true);
  assert.equal(ui.getPermissions().length, 1);

  // 7. Clearing permission resets badge, dot, and alertedKeys so future prompt alerts again
  ui.U.f = 'all';
  ui.patch({
    tabs: [
      ui.S.tabs[0],
      { ...permTab, status: 'idle', pendingPermission: null, activeDecisionCard: null },
      { ...ui.S.tabs[2], status: 'idle', pendingQuestion: null },
    ],
  });
  assert.equal(getEl('gem-q').hidden, true);
  assert.equal(getEl('d-cnt').hidden, true);
  assert.equal(ui.U.alertedKeys.size, 0);

  // 8. Incoming standalone agy:notice with alertKind triggers chime once (not double-chimed)
  const beforeStandalone = ui.U.chimeCount;
  await listeners.get('agy:notice')?.({
    payload: {
      id: 'ntc_perm_99',
      ts: Date.now(),
      category: 'decision',
      severity: 'warn',
      alertKind: 'permission_request',
      title: 'Permissão necessária · MCP Auth Chat',
      detail: 'Allow tool?',
      tabLabel: 'g-perm',
      resolved: false,
    },
  });
  assert.equal(ui.U.lastChime?.kind, 'permission');
  assert.equal(ui.U.chimeCount, beforeStandalone + 1);
  await listeners.get('agy:notice')?.({
    payload: {
      id: 'ntc_perm_99',
      ts: Date.now(),
      category: 'decision',
      severity: 'warn',
      alertKind: 'permission_request',
      title: 'Permissão necessária · MCP Auth Chat',
      detail: 'Allow tool?',
      tabLabel: 'g-perm',
      resolved: false,
    },
  });
  assert.equal(ui.U.chimeCount, beforeStandalone + 1, 'duplicate notice id must not re-chime');
});

test('desktop UI: cross-feature integration (promoted Gemini permission tab + Central AGY alert badge while viewing Toolkit)', () => {
  const { ui, getEl } = loadDesktopUi();
  ui.hydrateDemo();
  ui.U.hydrated = true;

  // (a) Promoted Gemini tab with pending permission shows BOTH unpin action and pulsing `!` alert badge
  ui.patch({
    dockTab: 'toolkit',
    activeTabLabel: 'agy-hub',
    tabs: [
      { label: 'agy-hub', kind: 'agy-hub', title: 'Antigravity Hub', status: 'idle', hibernated: false },
      {
        label: 'gemini-perm-pin',
        kind: 'gemini',
        title: 'MCP Permission Chat',
        boundRepo: 'Agy-gemini-orchestrator',
        pinnedAsTab: true,
        status: 'waiting_permission',
        hibernated: false,
        pendingPermission: {
          kind: 'permission_request',
          promptText: 'Permitir execução de ferramenta MCP?',
          actionButtons: ['Permitir uma vez', 'Sempre permitir', 'Negar'],
          source: 'dialog',
          permissionHash: 'perm_int_1',
        },
      },
      {
        label: 'gemini-q-pin',
        kind: 'gemini',
        title: 'Question Chat',
        pinnedAsTab: true,
        status: 'waiting_question',
        hibernated: false,
        pendingQuestion: {
          kind: 'clarification',
          questionText: 'Posso aplicar o patch?',
          confidence: 'high',
          turnHash: 'q_int_1',
        },
      },
    ],
  });

  const stripHtml = getEl('tab-strip').innerHTML;
  assert.match(stripHtml, /tab gem-pin has-perm has-alert"[^>]*data-l="gemini-perm-pin"/);
  assert.match(stripHtml, /data-a="sw" data-l="gemini-perm-pin" title="MCP Permission Chat — Permissão pendente"/);
  assert.match(stripHtml, /bcnt qask perm pulse num">!</);
  assert.match(stripHtml, /data-a="gpin" data-l="gemini-perm-pin" aria-label="Recolher para menu Gemini"/);

  assert.match(stripHtml, /tab gem-pin has-alert"[^>]*data-l="gemini-q-pin"/);
  assert.match(stripHtml, /bcnt qask pulse num">\?</);
  assert.match(stripHtml, /data-a="gpin" data-l="gemini-q-pin" aria-label="Recolher para menu Gemini"/);

  // (b) #dk-tab-central shows pulsing alert count badge when dockTab === 'toolkit' and alerts are pending
  const centralTab = getEl('dk-tab-central');
  const centralBadge = getEl('dk-c-alrt');
  assert.equal(ui.S.dockTab, 'toolkit');
  assert.equal(centralBadge.hidden, false);
  assert.equal(centralBadge.textContent, '2!');
  assert.match(centralBadge.className, /\bdk-alrt\b/);
  assert.match(centralBadge.className, /\bperm\b/);
  assert.match(centralBadge.className, /\bpulse\b/);
  assert.equal(centralTab.classList.contains('has-alert'), true);
  assert.equal(centralTab.classList.contains('has-perm'), true);
  assert.match(centralTab.title, /1 permissão/);
  assert.match(centralTab.title, /1 pergunta/);

  // Removing permission leaves question-only pulsing badge without '!' or 'perm'
  ui.patch({
    tabs: [
      ui.S.tabs[0],
      { ...ui.S.tabs[1], status: 'idle', pendingPermission: null },
      ui.S.tabs[2],
    ],
  });
  assert.equal(centralBadge.hidden, false);
  assert.equal(centralBadge.textContent, '1');
  assert.doesNotMatch(centralBadge.className, /\bperm\b/);
  assert.match(centralBadge.className, /\bqask\b/);
  assert.match(centralBadge.className, /\bpulse\b/);
  assert.equal(centralTab.classList.contains('has-alert'), true);
  assert.equal(centralTab.classList.contains('has-perm'), false);

  // Switching back to Central AGY hides the badge
  ui.patch({ dockTab: 'central' });
  assert.equal(centralBadge.hidden, true);
  assert.equal(centralBadge.textContent, '');
  assert.equal(centralTab.classList.contains('has-alert'), false);

  // Switching back to Toolkit with no pending alerts keeps badge hidden
  ui.patch({
    dockTab: 'toolkit',
    tabs: [
      ui.S.tabs[0],
      { ...ui.S.tabs[1], status: 'idle', pendingPermission: null },
      { ...ui.S.tabs[2], status: 'idle', pendingQuestion: null },
    ],
  });
  assert.equal(centralBadge.hidden, true);
});

test('desktop UI: #gem-grp locks width aligned to left dock so #tab-strip never shifts horizontally', () => {
  const stylesPath = path.resolve(__dirname, '..', 'desktop', 'ui', 'styles.css');
  const css = fs.readFileSync(stylesPath, 'utf8');

  assert.match(
    css,
    /\.ggrp\{[^}]*width:calc\(var\(--dock-width\) - 19px\);[^}]*min-width:301px;[^}]*max-width:501px;[^}]*flex:0 0 calc\(var\(--dock-width\) - 19px\)/,
  );
  assert.match(css, /\.gbtn\{[^}]*flex:1 1 0;[^}]*min-width:0;[^}]*max-width:none/);
  assert.match(css, /\.gbtn \.tab-t\{[^}]*flex:1 1 auto;[^}]*min-width:36px;[^}]*max-width:none/);
  assert.match(css, /\.gbtn:has\(\.gsub:not\(\[hidden\]\)\) \.tab-t\{[^}]*flex:0 1 auto;[^}]*max-width:118px/);
  assert.match(css, /\.gsub\{[^}]*flex:1 1 auto;[^}]*min-width:0;[^}]*max-width:none/);
  assert.match(css, /\.gadd\{[^}]*flex:0 0 26px;[^}]*width:26px/);
});

test('desktop UI Phase 2: RAM Guard 10m default, memoized zero-rewrite rAll(), and in-place #tab-strip selection', () => {
  const { ui, getEl } = loadDesktopUi();
  assert.equal(ui.S.rg, 10, 'default RAM Guard must be 10 min');

  const rgIds = [...ui.buildCmdItems('guardiao de ram').map((it) => it.id)];
  assert.deepEqual(rgIds, ['act:rg0', 'act:rg5', 'act:rg10', 'act:rg20']);

  ui.hydrateDemo();
  ui.U.go = true;
  ui.rGemPop();

  const trackedIds = ['tab-strip', 'gem-list', 'gp-repo-list', 'repo-dl', 'dec-slot', 'not-slot', 'usage-capsule', 'c-tgt', 'mcp-p', 'stage'];
  const before = Object.fromEntries(trackedIds.map((id) => [id, getEl(id).innerHTMLWrites]));
  for (const id of trackedIds) {
    assert.ok(before[id] >= 1, `${id} should have rendered initially`);
  }

  // Steady-state rAll() calls must do ZERO innerHTML writes across all memoized containers
  ui.patch({ tabs: [...ui.S.tabs] });
  ui.rTop();
  ui.rGemPop();
  ui.rDecs();
  ui.rNotices();
  ui.rCap();
  ui.rComp();
  ui.rStage();
  for (const id of trackedIds) {
    assert.equal(getEl(id).innerHTMLWrites, before[id], `Steady-state re-render must not rewrite #${id} innerHTML`);
  }

  // Wire mock child .tab nodes on #tab-strip to verify in-place selection switching with 0 innerHTML writes
  const strip = getEl('tab-strip');
  const topTabs = ui.tTabs();
  assert.ok(topTabs.length >= 2);
  const mockTabNodes = topTabs.map((t) => {
    const selBtn = createMockElement('');
    selBtn.dataset = { a: 'sw', l: t.label };
    selBtn.setAttribute('aria-selected', String(t.label === ui.S.act));
    const tabNode = createMockElement('');
    tabNode.dataset = { l: t.label };
    if (t.label === ui.S.act) tabNode.classList.add('on');
    tabNode.querySelector = (sel) => (sel === '.tab-sel' ? selBtn : null);
    return { tabNode, selBtn, label: t.label };
  });
  strip.querySelectorAll = (sel) => (sel === '.tab[data-l]' ? mockTabNodes.map((x) => x.tabNode) : []);

  const targetLabel = topTabs.find((t) => t.label !== ui.S.act).label;
  const writesBeforeSwitch = strip.innerHTMLWrites;
  ui.S.act = targetLabel;
  ui.rTop();
  assert.equal(strip.innerHTMLWrites, writesBeforeSwitch, 'Active tab switch must patch .on/aria-selected in-place without rewriting #tab-strip innerHTML');
  for (const { tabNode, selBtn, label } of mockTabNodes) {
    assert.equal(tabNode.classList.contains('on'), label === targetLabel);
    assert.equal(selBtn.getAttribute('aria-selected'), String(label === targetLabel));
  }
});

test('desktop UI Phase 2: O(1) agy:tab-telemetry updates #gem-btn and open #gem-list row without rAll() or #tab-strip rewrites', async () => {
  const listeners = new Map();
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: async () => ({ ok: true }),
    listenImpl: async (ev, fn) => {
      listeners.set(ev, fn);
      return () => {};
    },
  });

  await ui.bindTauri();
  assert.ok(listeners.has('agy:tab-telemetry'), 'bindTauri must subscribe to agy:tab-telemetry');

  ui.patch({
    activeTabLabel: 'gemini-1',
    tabs: [
      { label: 'agy-hub', kind: 'agy-hub', title: 'Antigravity Hub', status: 'idle', hibernated: false },
      {
        label: 'gemini-1',
        kind: 'gemini',
        title: 'Carbon Loop',
        status: 'streaming',
        hibernated: false,
        liveTelemetry: { activity: 'thinking', streamingElapsedMs: 3000, detectedModel: 'Gemini 2.5 Pro' },
      },
    ],
  });

  ui.U.go = true;
  ui.rGemPop();

  const rowDot = createMockElement('');
  const rowTel = createMockElement('');
  const mockRow = createMockElement('');
  mockRow.querySelector = (sel) => (sel === '.dot' ? rowDot : sel === '.tel-tag' ? rowTel : null);
  getEl('gem-list').querySelector = (sel) => (sel.includes('gemini-1') ? mockRow : null);

  const stripWrites = getEl('tab-strip').innerHTMLWrites;
  const gemListWrites = getEl('gem-list').innerHTMLWrites;
  const decWrites = getEl('dec-slot').innerHTMLWrites;
  const notWrites = getEl('not-slot').innerHTMLWrites;

  listeners.get('agy:tab-telemetry')({
    payload: {
      label: 'gemini-1',
      status: 'streaming',
      liveTelemetry: { activity: 'generating', charsPerSec: 185, streamingElapsedMs: 9000, detectedModel: 'Gemini 2.5 Pro' },
    },
  });

  assert.equal(getEl('gem-sub').hidden, false);
  assert.match(getEl('gem-sub').textContent, /Gerando · 185 ch\/s · 9s/);
  assert.equal(rowTel.textContent, 'Gerando · 185 ch/s · 9s');
  assert.equal(rowDot.className, 'dot d-info');
  assert.equal(getEl('tab-strip').innerHTMLWrites, stripWrites, 'agy:tab-telemetry must not rewrite #tab-strip innerHTML');
  assert.equal(getEl('gem-list').innerHTMLWrites, gemListWrites, 'agy:tab-telemetry must patch matching #gem-list row in O(1)');
  assert.equal(getEl('dec-slot').innerHTMLWrites, decWrites, 'agy:tab-telemetry must not trigger rDecs');
  assert.equal(getEl('not-slot').innerHTMLWrites, notWrites, 'agy:tab-telemetry must not trigger rNotices');
});

test('desktop UI Phase 2: instant pointerdown tab switch suppresses duplicate mouseup click while preserving keyboard click', async () => {
  const switchCalls = [];
  const docListeners = new Map();
  const stripListeners = new Map();
  const { ui, getEl, doc, advanceNow } = loadDesktopUi({
    invokeImpl: async (cmd, args) => {
      if (cmd === 'switch_tab') switchCalls.push(args.label);
      return { ok: true };
    },
  });

  doc.addEventListener = (ev, fn) => {
    if (!docListeners.has(ev)) docListeners.set(ev, []);
    docListeners.get(ev).push(fn);
  };
  const strip = getEl('tab-strip');
  strip.addEventListener = (ev, fn) => {
    if (!stripListeners.has(ev)) stripListeners.set(ev, []);
    stripListeners.get(ev).push(fn);
  };

  ui.bindEvents();
  ui.patch({
    activeTabLabel: 'agy-hub',
    tabs: [
      { label: 'agy-hub', kind: 'agy-hub', title: 'Antigravity Hub', status: 'idle', hibernated: false },
      { label: 'agy-rem', kind: 'agy-remote', title: 'Antigravity Remoto', status: 'idle', hibernated: false },
    ],
  });

  const makeTabNode = (label, active) => {
    const selBtn = createMockElement('');
    selBtn.dataset = { a: 'sw', l: label };
    selBtn.setAttribute('aria-selected', String(active));
    selBtn.closest = (sel) => {
      if (sel === '.ta') return null;
      if (sel === '[data-a="sw"]' || sel === '[data-a],[data-x]') return selBtn;
      if (sel === '#tab-strip') return strip;
      return null;
    };
    const node = createMockElement('');
    node.dataset = { l: label };
    if (active) node.classList.add('on');
    node.querySelector = (sel) => (sel === '.tab-sel' ? selBtn : null);
    return { node, selBtn };
  };

  const t1 = makeTabNode('agy-hub', true);
  const t2 = makeTabNode('agy-rem', false);
  strip.querySelectorAll = (sel) => (sel === '.tab[data-l]' ? [t1.node, t2.node] : []);
  const stripWrites = strip.innerHTMLWrites;

  // 1. Left-button pointerdown immediately highlights and invokes switch_tab
  for (const fn of stripListeners.get('pointerdown') || []) {
    fn({ button: 0, clientX: 100, clientY: 50, target: t2.selBtn });
  }
  assert.equal(ui.S.act, 'agy-rem', 'pointerdown must optimistically update S.act');
  assert.equal(t2.node.classList.contains('on'), true);
  assert.equal(t1.node.classList.contains('on'), false);
  assert.equal(t2.selBtn.getAttribute('aria-selected'), 'true');
  assert.equal(strip.innerHTMLWrites, stripWrites, 'optimistic highlight must be in-place');

  await Promise.resolve();
  assert.deepEqual(switchCalls, ['agy-rem'], 'pointerdown must invoke switch_tab immediately');

  // 2. Follow-up mouseup click (detail: 1) on same tab must NOT double-invoke switch_tab
  advanceNow(40);
  for (const fn of docListeners.get('click') || []) {
    fn({ detail: 1, target: t2.selBtn, preventDefault() {}, stopPropagation() {} });
  }
  await Promise.resolve();
  assert.deepEqual(switchCalls, ['agy-rem'], 'follow-up mouseup click must be suppressed');

  // 3. Action button (.ta) inside tab must be ignored by pointerdown switcher
  const closeBtn = createMockElement('');
  closeBtn.dataset = { a: 'cl', l: 'agy-hub' };
  closeBtn.closest = (sel) => (sel === '.ta' ? closeBtn : null);
  for (const fn of stripListeners.get('pointerdown') || []) {
    fn({ button: 0, clientX: 80, clientY: 50, target: closeBtn });
  }
  await Promise.resolve();
  assert.deepEqual(switchCalls, ['agy-rem'], '.ta button must not trigger pointerdown tab switch');

  // 4. Keyboard click (detail: 0) still invokes switch_tab cleanly
  for (const fn of docListeners.get('click') || []) {
    fn({ detail: 0, target: t1.selBtn, preventDefault() {}, stopPropagation() {} });
  }
  await Promise.resolve();
  assert.deepEqual(switchCalls, ['agy-rem', 'agy-hub'], 'keyboard activation (detail===0) must continue working');
});

test('desktop UI Phase 2: set_overlay_open forwards cutoutRects, refreshes after unhide, and preserves oMod/cMod cancellation', async () => {
  const overlayPayloads = [];
  let holdFirst = true;
  let resolveFirst;
  const { ui, getEl } = loadDesktopUi({
    invokeImpl: (cmd, args) => {
      if (cmd === 'set_overlay_open') {
        overlayPayloads.push({ open: args?.open, cutoutRects: args?.cutoutRects });
        if (holdFirst) {
          holdFirst = false;
          return new Promise((r) => { resolveFirst = () => r({ ok: true }); });
        }
      }
      return Promise.resolve({ ok: true });
    },
  });

  // 1. Cancellation while in flight still serializes [true, false] with empty cutouts on close and keeps modal hidden
  const hostMod = getEl('host-modal');
  hostMod.hidden = true;
  const pOpen = ui.oMod('host-modal');
  await Promise.resolve();
  await Promise.resolve();
  const pClose = ui.cMod();
  assert.equal(overlayPayloads.length, 1);
  assert.equal(overlayPayloads[0].open, true);
  assert.equal(overlayPayloads[0].cutoutRects.length, 1);
  assert.ok(overlayPayloads[0].cutoutRects[0].width > 0 && overlayPayloads[0].cutoutRects[0].height > 0);
  resolveFirst();
  await Promise.all([pOpen, pClose]);
  assert.equal(overlayPayloads.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(overlayPayloads[1])), { open: false, cutoutRects: [] });
  assert.equal(hostMod.hidden, true);

  // 2. Opening a modal with a live .md card that measures differently after unhide refreshes cutoutRects
  overlayPayloads.length = 0;
  const liveCard = createMockElement('');
  liveCard.getBoundingClientRect = () => ({ left: 360, top: 120, width: 612, height: 500 });
  hostMod.querySelector = (sel) => (sel === '.md' ? liveCard : null);
  await ui.oMod('host-modal');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(hostMod.hidden, false);
  assert.equal(overlayPayloads.length, 2, 'must refresh cutoutRects when live rect differs from pre-open fallback');
  assert.deepEqual(JSON.parse(JSON.stringify(overlayPayloads[1])), {
    open: true,
    cutoutRects: [{ x: 360, y: 120, width: 612, height: 500 }],
  });

  await ui.cMod();
  assert.deepEqual(JSON.parse(JSON.stringify(overlayPayloads[overlayPayloads.length - 1])), { open: false, cutoutRects: [] });
});

test('desktop UI Phase 2 /analise regressions: hibernated question stays live, async coalescer dedupes chimes & telemetry, key sync, pointerdown rollback, negative clamp', async () => {
  // 1. Hibernating a waiting_question tab preserves live question across #dec-slot, #d-cnt, #alert-banner, #gem-q, #gem-list
  {
    const { ui, getEl } = loadDesktopUi();
    ui.patch({
      activeTabLabel: 'agy-hub',
      tabs: [
        { label: 'agy-hub', kind: 'agy-hub', title: 'Antigravity Hub', status: 'idle', hibernated: false },
        {
          label: 'g-q-hib',
          kind: 'gemini',
          title: 'std::sync::Mutex Chat',
          boundRepo: 'psxrecomp',
          status: 'hibernated',
          hibernated: true,
          pendingQuestion: {
            kind: 'clarification',
            questionText: 'Posso continuar com 10 min de RAM Guard?',
            confidence: 'high',
            turnHash: 'q-hib-1',
          },
        },
      ],
    });
    ui.U.go = true;
    ui.rGemPop();
    assert.equal(getEl('d-cnt').textContent, '1');
    assert.match(getEl('dec-slot').innerHTML, /Posso continuar com 10 min de RAM Guard\?/);
    assert.equal(getEl('alert-banner').hidden, false);
    assert.match(getEl('alert-banner').innerHTML, /Posso continuar com 10 min de RAM Guard\?/);
    assert.equal(getEl('gem-q').hidden, false);
    assert.equal(getEl('gem-q').textContent, '1?');
    assert.match(getEl('gem-list').innerHTML, /Pergunta/);
    assert.match(getEl('gem-list').innerHTML, /Hibernada/);

    // Negative overhang clampCutoutRect trims far edge properly
    const clamped = ui.clampCutoutRect({ x: -20, y: -10, width: 100, height: 60 }, 1366, 768);
    assert.deepEqual(JSON.parse(JSON.stringify(clamped)), { x: 0, y: 0, width: 80, height: 50 });

    // hydrateDemo defaults S.rg to 10; fmtTelSub trims trailing space after slice(0,18)
    ui.hydrateDemo();
    assert.equal(ui.S.rg, 10);
    const sub = ui.fmtTelSub({
      hibernated: false,
      liveTelemetry: { activity: 'calling_tool', activeToolLabel: '12345678901234567 extra', streamingElapsedMs: 4000 },
    });
    assert.equal(sub, 'MCP: 12345678901234567 · 4s');
  }

  // 2. Async coalescer flushes pending tabs-updated before notice (no double chime) & before tab-telemetry (no stale clobber)
  {
    const listeners = new Map();
    const { ui } = loadDesktopUi({
      invokeImpl: async () => ({ ok: true }),
      listenImpl: async (ev, fn) => {
        listeners.set(ev, fn);
        return () => {};
      },
    });
    await ui.bindTauri();
    ui.U.hydrated = true;
    ui.U.forceAsyncCoalesce = true;

    listeners.get('agy:tabs-updated')({
      payload: {
        activeTabLabel: 'agy-hub',
        tabs: [
          { label: 'agy-hub', kind: 'agy-hub', title: 'Antigravity Hub', status: 'idle', hibernated: false },
          {
            label: 'g-live',
            kind: 'gemini',
            title: 'Live Chat',
            status: 'waiting_permission',
            hibernated: false,
            liveTelemetry: { activity: 'thinking', streamingElapsedMs: 1000, detectedModel: '2.5 Pro' },
            pendingPermission: {
              kind: 'permission_request',
              promptText: 'Allow MCP?',
              actionButtons: ['Allow'],
              source: 'dialog',
              permissionHash: 'p_coalesce_1',
            },
          },
        ],
      },
    });
    listeners.get('agy:notice')({
      payload: {
        id: 'n_coalesce_1',
        ts: Date.now(),
        category: 'decision',
        severity: 'warn',
        alertKind: 'permission_request',
        title: 'Permissão necessária',
        detail: 'Allow MCP?',
        tabLabel: 'g-live',
        resolved: false,
      },
    });
    assert.equal(ui.U.chimeCount, 1, 'tabs-updated + notice in same frame must chime exactly once');

    listeners.get('agy:tabs-updated')({
      payload: {
        tabs: [
          ui.S.tabs[0],
          { ...ui.S.tabs[1], status: 'streaming', pendingPermission: null, liveTelemetry: { activity: 'thinking', streamingElapsedMs: 2000 } },
        ],
      },
    });
    listeners.get('agy:tab-telemetry')({
      payload: {
        label: 'g-live',
        status: 'streaming',
        liveTelemetry: { activity: 'generating', charsPerSec: 220, streamingElapsedMs: 5000 },
      },
    });
    ui.flushPendingPatch();
    assert.equal(ui.S.tabs[1].liveTelemetry.charsPerSec, 220, 'tab-telemetry must not be clobbered by queued tabs-updated');
  }

  // 3. Pinned tab with :: in title keeps O(1) selection fast-path, and failed pointerdown switch rolls back S.act
  {
    const stripListeners = new Map();
    const { ui, getEl } = loadDesktopUi({
      invokeImpl: async (cmd) => (cmd === 'switch_tab' ? { ok: false, error: 'Tab dead' } : { ok: true }),
    });
    const strip = getEl('tab-strip');
    strip.addEventListener = (ev, fn) => {
      if (!stripListeners.has(ev)) stripListeners.set(ev, []);
      stripListeners.get(ev).push(fn);
    };
    ui.bindEvents();
    ui.patch({
      activeTabLabel: 'agy-hub',
      tabs: [
        { label: 'agy-hub', kind: 'agy-hub', title: 'Antigravity Hub', status: 'idle', hibernated: false },
        { label: 'g-cpp', kind: 'gemini', title: 'std::sync::Mutex', pinnedAsTab: true, status: 'idle', hibernated: false },
      ],
    });
    const makeNode = (label, active) => {
      const btn = createMockElement('');
      btn.dataset = { a: 'sw', l: label };
      btn.closest = (s) => (s === '.ta' ? null : s === '[data-a="sw"]' ? btn : null);
      const n = createMockElement('');
      n.dataset = { l: label };
      if (active) n.classList.add('on');
      n.querySelector = (s) => (s === '.tab-sel' ? btn : null);
      return { n, btn };
    };
    const a = makeNode('agy-hub', true);
    const b = makeNode('g-cpp', false);
    strip.querySelectorAll = (s) => (s === '.tab[data-l]' ? [a.n, b.n] : []);

    for (const fn of stripListeners.get('pointerdown') || []) {
      fn({ button: 0, clientX: 50, clientY: 50, target: b.btn });
    }
    assert.equal(ui.S.act, 'g-cpp');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ui.S.act, 'agy-hub', 'failed switch_tab must roll back optimistic S.act');
    assert.equal(a.n.classList.contains('on'), true);
    assert.equal(b.n.classList.contains('on'), false);
  }
});

test('desktop UI: syncStreamScrollClip clips offscreen/straddling #live-stream nodes and clears on scroll back', () => {
  const streamListeners = [];
  const { ui, getEl } = loadDesktopUi();

  // 1. Default 0x0 / missing rect must be a safe no-op
  const stream = getEl('live-stream');
  stream.getBoundingClientRect = () => ({ top: 0, bottom: 0, width: 0, height: 0 });
  const dummyCard = createMockElement('');
  dummyCard.classList.add('dcard');
  stream.querySelectorAll = (sel) => (sel.includes('.dcard') ? [dummyCard] : []);
  ui.syncStreamScrollClip();
  assert.equal(dummyCard.classList.contains('sc-hide'), false);

  // 2. Real scrollport clipping: top-straddling, bottom-straddling, and fully below + read-before-write batching
  let writes = 0;
  let readsAfterWrite = 0;
  const makeNode = (cls, rect, kids = []) => {
    const n = createMockElement('');
    cls.split(/\s+/).filter(Boolean).forEach((c) => n.classList.add(c));
    const origAdd = n.classList.add;
    const origRem = n.classList.remove;
    n.classList.add = (...cs) => { writes += 1; return origAdd(...cs); };
    n.classList.remove = (...cs) => { writes += 1; return origRem(...cs); };
    n.getBoundingClientRect = () => {
      if (writes > 0) readsAfterWrite += 1;
      return rect;
    };
    n.querySelectorAll = () => kids;
    n.contains = (other) => kids.includes(other);
    return n;
  };
  const childAbove = makeNode('sub', { top: 80, bottom: 96, width: 60, height: 16 });
  const childTopStraddle = makeNode('ntitle', { top: 94, bottom: 112, width: 200, height: 18 });
  const childInView = makeNode('dq', { top: 150, bottom: 170, width: 200, height: 20 });
  const childStraddle = makeNode('btn', { top: 390, bottom: 416, width: 80, height: 26 });
  const childBelow = makeNode('sub', { top: 418, bottom: 434, width: 90, height: 16 });

  const cardAbove = makeNode('dcard', { top: 10, bottom: 98, width: 350, height: 88 });
  const cardTopStraddle = makeNode('nrow', { top: 75, bottom: 145, width: 350, height: 70 }, [
    childAbove,
    childTopStraddle,
  ]);
  const cardBottomStraddle = makeNode('crow', { top: 320, bottom: 440, width: 350, height: 120 }, [
    childInView,
    childStraddle,
    childBelow,
  ]);
  const cardBelow = makeNode('empty', { top: 444, bottom: 520, width: 350, height: 76 });
  const tagged = [cardAbove, cardTopStraddle, cardBottomStraddle, cardBelow, childAbove, childTopStraddle, childInView, childStraddle, childBelow];

  stream.getBoundingClientRect = () => ({ top: 100, bottom: 400, width: 360, height: 300 });
  stream.querySelectorAll = (sel) => {
    if (sel === '.sc-hide,.sc-pe') return tagged.filter((el) => el.classList.contains('sc-hide') || el.classList.contains('sc-pe'));
    if (sel.includes('.dcard')) return [cardAbove, cardTopStraddle, cardBottomStraddle, cardBelow];
    return [];
  };
  stream.contains = (other) => tagged.includes(other);

  ui.syncStreamScrollClip();
  assert.equal(readsAfterWrite, 0, 'all getBoundingClientRect reads must finish before any classList writes');
  assert.ok(writes > 0);
  assert.equal(cardAbove.classList.contains('sc-hide'), true, 'card fully above scrollport should get .sc-hide');
  assert.equal(cardTopStraddle.classList.contains('sc-hide'), false, 'top-straddling card must stay visible');
  assert.equal(childAbove.classList.contains('sc-hide'), true, 'child above scrollport inside top-straddling card gets .sc-hide');
  assert.equal(childTopStraddle.classList.contains('sc-pe'), true, 'top-edge-straddling child gets .sc-pe');
  assert.equal(cardBottomStraddle.classList.contains('sc-hide'), false, 'bottom-straddling card must stay visible');
  assert.equal(childInView.classList.contains('sc-hide'), false);
  assert.equal(childInView.classList.contains('sc-pe'), false);
  assert.equal(childStraddle.classList.contains('sc-pe'), true, 'bottom-edge-straddling child gets .sc-pe');
  assert.equal(childBelow.classList.contains('sc-hide'), true, 'child below scrollport inside straddling card gets .sc-hide');
  assert.equal(cardBelow.classList.contains('sc-hide'), true, '.empty placeholder fully below scrollport gets .sc-hide');

  // Re-running with identical rects must perform 0 DOM writes
  const writesBeforeNoop = writes;
  ui.syncStreamScrollClip();
  assert.equal(writes, writesBeforeNoop, 'identical geometry must produce zero classList mutations');

  // 3. Scrolling back into view clears stale .sc-hide and .sc-pe classes
  cardBelow.getBoundingClientRect = () => ({ top: 200, bottom: 280, width: 350, height: 80 });
  childStraddle.getBoundingClientRect = () => ({ top: 290, bottom: 316, width: 80, height: 26 });
  childBelow.getBoundingClientRect = () => ({ top: 320, bottom: 336, width: 90, height: 16 });
  cardBottomStraddle.getBoundingClientRect = () => ({ top: 180, bottom: 340, width: 350, height: 160 });

  ui.syncStreamScrollClip();
  assert.equal(cardBelow.classList.contains('sc-hide'), false);
  assert.equal(childStraddle.classList.contains('sc-pe'), false);
  assert.equal(childBelow.classList.contains('sc-hide'), false);

  // 4. bindEvents attaches passive scroll listener on #live-stream
  stream.addEventListener = (ev, fn, opts) => streamListeners.push({ ev, fn, opts });
  ui.bindEvents();
  const scrollReg = streamListeners.find((x) => x.ev === 'scroll');
  assert.ok(scrollReg, 'bindEvents must register scroll listener on #live-stream');
  assert.equal(scrollReg.opts?.passive, true);
});

test('desktop UI: fmtPaneUrl compacts long split-pane URLs while preserving full title tooltip', () => {
  const { ui, getEl } = loadDesktopUi({ search: '?demo=split' });
  assert.equal(ui.fmtPaneUrl('http://127.0.0.1:64612/'), '127.0.0.1:64612');
  const shortHostPath = ui.fmtPaneUrl('https://github.com/maliquem/Agy-gemini-orchestrator');
  assert.ok(shortHostPath.length <= 18, `expected <= 18 chars, got ${shortHostPath.length}: ${shortHostPath}`);
  assert.ok(shortHostPath.startsWith('github.com/…'));
  const colabShort = ui.fmtPaneUrl('https://colab.research.google.com/drive/1AbC_upscale4xNb01');
  assert.ok(colabShort.length <= 18, `expected <= 18 chars, got ${colabShort.length}: ${colabShort}`);
  assert.ok(colabShort.includes('…'));

  ui.hydrateDemo();
  const stageHtml = getEl('stage').innerHTML;
  assert.match(stageHtml, /title="colab\.research\.google\.com\/drive\/1AbC_upscale4xNb01"/);
  assert.ok(stageHtml.includes(colabShort), 'split pane header should render compacted URL');
});

