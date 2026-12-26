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

function loadDesktopUi({ invokeImpl } = {}) {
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
    __TAURI__: invokeImpl ? { core: { invoke: invokeImpl } } : undefined,
    addEventListener() {},
  };
  const ctx = {
    window: win,
    document: doc,
    location: { search: '' },
    performance: { now: () => fakeNow },
    CSS: { escape: (s) => String(s) },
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
