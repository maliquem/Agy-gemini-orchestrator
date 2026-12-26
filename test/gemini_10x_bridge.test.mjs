import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const BRIDGE_PATH = path.resolve(import.meta.dirname, '..', 'desktop', 'shared', 'gemini_dom_bridge.js');

const NodeConst = {
  ELEMENT_NODE: 1,
  TEXT_NODE: 3,
  DOCUMENT_POSITION_DISCONNECTED: 1,
  DOCUMENT_POSITION_PRECEDING: 2,
  DOCUMENT_POSITION_FOLLOWING: 4,
  DOCUMENT_POSITION_CONTAINS: 8,
  DOCUMENT_POSITION_CONTAINED_BY: 16,
};

function makeTextNode(val) {
  return { nodeType: 3, nodeValue: val, textContent: val };
}

function matchesSingleSelector(el, part) {
  if (!part || !el || el.nodeType !== 1) return false;
  const tag = el.tagName.toLowerCase();
  if (part === '*') return true;
  if (part === tag) return true;
  if (part.startsWith('.') && el.classList?.contains(part.slice(1))) return true;
  if (part === 'div[contenteditable="true"][role="textbox"]' && tag === 'div' && el.getAttribute('contenteditable') === 'true' && el.getAttribute('role') === 'textbox') return true;
  if (part === '[contenteditable="true"]' && el.getAttribute('contenteditable') === 'true') return true;
  if (part === 'div[contenteditable="true"]' && tag === 'div' && el.getAttribute('contenteditable') === 'true') return true;
  if (part === 'rich-textarea [contenteditable="true"]' && el.getAttribute('contenteditable') === 'true' && el._ancestors?.some((a) => a.tagName === 'RICH-TEXTAREA')) return true;
  if (part === 'rich-textarea div[contenteditable="true"]' && tag === 'div' && el.getAttribute('contenteditable') === 'true' && el._ancestors?.some((a) => a.tagName === 'RICH-TEXTAREA')) return true;
  if (part === 'button[aria-label*="enviar" i]' && tag === 'button' && /enviar/i.test(el.getAttribute('aria-label') || '')) return true;
  if (part === 'button[aria-label*="send" i]' && tag === 'button' && /send/i.test(el.getAttribute('aria-label') || '')) return true;
  if (part === 'button[aria-label*="stop" i]' && tag === 'button' && /stop/i.test(el.getAttribute('aria-label') || '')) return true;
  if (part === 'button[aria-label*="more" i]' && tag === 'button' && /more/i.test(el.getAttribute('aria-label') || '')) return true;
  if (part === 'button[aria-label*="mais" i]' && tag === 'button' && /mais/i.test(el.getAttribute('aria-label') || '')) return true;
  if (part === 'button[aria-label*="try again" i]' && tag === 'button' && /try again/i.test(el.getAttribute('aria-label') || '')) return true;
  if (part === 'button[aria-label*="regenerate" i]' && tag === 'button' && /regenerate/i.test(el.getAttribute('aria-label') || '')) return true;
  if (part === 'button[aria-label*="continue generating" i]' && tag === 'button' && /continue generating/i.test(el.getAttribute('aria-label') || '')) return true;
  if (part === 'model-response message-content' && tag === 'message-content' && el._ancestors?.some((a) => a.tagName === 'MODEL-RESPONSE')) return true;
  if (part === '[data-message-author-role="user"]' && el.getAttribute('data-message-author-role') === 'user') return true;
  if (part === '[data-message-author-role="model"]' && el.getAttribute('data-message-author-role') === 'model') return true;
  if (part === '[role="button"]' && el.getAttribute('role') === 'button') return true;
  if (part === '[role="option"]' && el.getAttribute('role') === 'option') return true;
  if (part === '[role="menuitem"]' && el.getAttribute('role') === 'menuitem') return true;
  if (part === '[role="progressbar"]' && el.getAttribute('role') === 'progressbar') return true;
  if (part === '[aria-busy="true"]' && el.getAttribute('aria-busy') === 'true') return true;
  if (part === '[data-test-id="bard-mode-menu-button"]' && el.getAttribute('data-test-id') === 'bard-mode-menu-button') return true;
  if (part === '[data-test-id="gem-title"]' && el.getAttribute('data-test-id') === 'gem-title') return true;
  if (part === '.cdk-overlay-container [role="option"]' && el.getAttribute('role') === 'option') return true;
  if (part === '.cdk-overlay-container [role="menuitem"]' && el.getAttribute('role') === 'menuitem') return true;
  if (part === 'extension-mention-menu button' && tag === 'button' && el._ancestors?.some((a) => a.tagName === 'EXTENSION-MENTION-MENU')) return true;
  if (part === 'input[type="file"]' && tag === 'input' && el.type === 'file') return true;
  if (part === 'img[src^="blob:"]' && tag === 'img' && String(el.getAttribute('src') || '').startsWith('blob:')) return true;
  if (part === 'img[src^="data:"]' && tag === 'img' && String(el.getAttribute('src') || '').startsWith('data:')) return true;
  if (part === '[data-test-id*="image-preview" i]' && /image-preview/i.test(el.getAttribute('data-test-id') || '')) return true;
  if (part === '[data-mention]' && el.getAttribute('data-mention') !== null) return true;
  if (part === '[contenteditable="false"]' && el.getAttribute('contenteditable') === 'false') return true;
  if (part === 'svg rect' && tag === 'rect' && el._ancestors?.some((a) => a.tagName === 'SVG')) return true;
  return false;
}

function matchesSel(el, sel) {
  return sel.split(',').some((raw) => matchesSingleSelector(el, raw.trim().toLowerCase()));
}

function makeDomEl({
  tagName = 'DIV',
  attrs = {},
  text = '',
  order = 0,
  disabled = false,
  hidden = false,
  rect = { width: 220, height: 36, bottom: 700 },
  children = [],
  ancestors = [],
  onClick = null,
  onDispatch = null,
} = {}) {
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    attrs: { ...attrs },
    id: attrs.id || '',
    type: attrs.type || '',
    disabled,
    readOnly: false,
    hidden,
    value: attrs.value || '',
    _text: text,
    childNodes: text ? [makeTextNode(text)] : [],
    children: [...children],
    parentElement: ancestors[0] || null,
    _order: order,
    _ancestors: [...ancestors],
    _clicked: 0,
    _dispatched: [],
    _onClick: onClick,
    _onDispatch: onDispatch,
    shadowRoot: null,
    isConnected: true,
    classList: {
      _set: new Set(String(attrs.class || '').split(/\s+/).filter(Boolean)),
      contains(c) {
        return this._set.has(c);
      },
      add(c) {
        this._set.add(c);
      },
      remove(c) {
        this._set.delete(c);
      },
    },
    get textContent() {
      if (this.childNodes.length > 0) {
        return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? '').join('');
      }
      return this._text;
    },
    set textContent(v) {
      this._text = String(v || '');
      this.childNodes = this._text ? [makeTextNode(this._text)] : [];
      this.children = [];
    },
    get innerText() {
      return this.textContent;
    },
    appendChild(ch) {
      this.childNodes.push(ch);
      if (ch.nodeType === 1) {
        this.children.push(ch);
        ch.parentElement = this;
        ch._ancestors = [this, ...this._ancestors];
      }
      return ch;
    },
    focus() {},
    click() {
      this._clicked += 1;
      if (typeof this._onClick === 'function') this._onClick(this);
    },
    dispatchEvent(ev) {
      this._dispatched.push(ev);
      if (typeof this._onDispatch === 'function') this._onDispatch(ev, this);
      return true;
    },
    getAttribute(k) {
      return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
    },
    getBoundingClientRect() {
      return rect;
    },
    matches(sel) {
      return matchesSel(this, sel);
    },
    closest(sel) {
      for (const node of [this, ...this._ancestors]) {
        if (matchesSel(node, sel)) return node;
      }
      return null;
    },
    contains(other) {
      if (!other) return false;
      if (this === other) return true;
      if (other._ancestors?.includes(this)) return true;
      return this.children.some((c) => c === other || c.contains?.(other));
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (matchesSel(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    compareDocumentPosition(other) {
      if (!other || !other.isConnected) return NodeConst.DOCUMENT_POSITION_DISCONNECTED;
      if (this === other) return 0;
      if (this.contains(other)) return NodeConst.DOCUMENT_POSITION_CONTAINED_BY;
      return other._order > this._order ? NodeConst.DOCUMENT_POSITION_FOLLOWING : NodeConst.DOCUMENT_POSITION_PRECEDING;
    },
  };
  return el;
}

function makeShadowRoot(hostEl, initialChildren = []) {
  const sr = {
    host: hostEl,
    children: [...initialChildren],
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (matchesSel(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  hostEl.shadowRoot = sr;
  return sr;
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    Object.assign(this, init);
  }
}

class FakeClipboardEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, init);
  }
}

class FakeDataTransfer {
  constructor() {
    this._map = new Map();
    this._files = [];
    this.items = {
      add: (file) => {
        this._files.push(file);
      },
    };
  }
  get files() {
    return this._files;
  }
  setData(type, val) {
    this._map.set(type, val);
  }
  getData(type) {
    return this._map.get(type) || '';
  }
}

class FakeFile {
  constructor(parts, name, opts = {}) {
    this.parts = parts;
    this.name = name;
    this.type = opts.type || 'application/octet-stream';
    this.size = parts?.[0]?.length || 0;
  }
}

function createBridge10xHarness({
  initialNodes = [],
  initialUrl = 'https://gemini.google.com/app/chat_10x',
  execCommandImpl = null,
  nowFn = null,
} = {}) {
  const bridgeSrc = fs.readFileSync(BRIDGE_PATH, 'utf8');
  let activeNodes = [...initialNodes];
  const emittedEvents = [];
  const intervals = [];
  const timeouts = [];

  const DateProxy = nowFn
    ? class extends Date {
        static now() {
          return nowFn();
        }
      }
    : Date;

  const sandbox = {
    console,
    Date: DateProxy,
    URL,
    Buffer,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    ClipboardEvent: FakeClipboardEvent,
    DataTransfer: FakeDataTransfer,
    File: FakeFile,
    Node: NodeConst,
    innerHeight: 800,
    setTimeout: (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      timeouts.push(t);
      return t;
    },
    clearTimeout,
    setInterval: (fn, ms, ...args) => {
      const t = setInterval(fn, ms, ...args);
      intervals.push(t);
      return t;
    },
    clearInterval,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    location: { href: initialUrl },
    __AGY_DESKTOP_EMIT__: (ev, payload) => emittedEvents.push({ ev, payload }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document: {
      hidden: true,
      hasFocus: () => false,
      documentElement: {},
      body: null,
      execCommand: execCommandImpl || (() => false),
      createElement: (tag) => makeDomEl({ tagName: tag }),
      createTextNode: (t) => makeTextNode(t),
      querySelectorAll(sel) {
        return activeNodes.filter((n) => matchesSel(n, sel));
      },
      addEventListener() {},
      removeEventListener() {},
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInContext(bridgeSrc, vm.createContext(sandbox));
  const bridge = sandbox.__AGY_GEMINI_BRIDGE__;

  return {
    bridge,
    sandbox,
    emittedEvents,
    setNodes(nodes) {
      activeNodes = [...nodes];
    },
    setUrl(url) {
      sandbox.location.href = url;
    },
    cleanup() {
      bridge?.teardown?.();
      for (const id of intervals) clearInterval(id);
      for (const id of timeouts) clearTimeout(id);
    },
  };
}

test('1. Bounded Shadow DOM traversal, structural fallback locators, and selector_health_changed', () => {
  // Put composer and sendButton inside an open ShadowRoot (depth 2) using custom non-standard tags
  const shadowHost = makeDomEl({ tagName: 'CUSTOM-INPUT-SHELL', order: 500 });
  const formWrap = makeDomEl({ tagName: 'FORM', order: 501 });
  const heuristicComposer = makeDomEl({
    tagName: 'SECTION',
    attrs: { contenteditable: 'true' },
    rect: { width: 420, height: 48, bottom: 720 },
    order: 502,
    ancestors: [formWrap],
  });
  const sendIcon = makeDomEl({ tagName: 'MAT-ICON', text: 'send', order: 503 });
  const heuristicSend = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Dispatch message' },
    children: [sendIcon],
    order: 504,
    ancestors: [formWrap],
  });
  sendIcon._ancestors = [heuristicSend, formWrap];
  formWrap.children.push(heuristicComposer, heuristicSend);
  const innerShadowHost = makeDomEl({ tagName: 'INNER-SHADOW-WRAP', order: 501 });
  makeShadowRoot(innerShadowHost, [formWrap]);
  makeShadowRoot(shadowHost, [innerShadowHost]);

  // Also test primary selector in shadow DOM
  const respShadowHost = makeDomEl({ tagName: 'RESPONSE-SHELL', order: 100 });
  const modelResp = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 101 });
  const msgContent = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    text: 'Resposta dentro de Shadow DOM.',
    order: 102,
    ancestors: [modelResp],
  });
  modelResp.children.push(msgContent);
  makeShadowRoot(respShadowHost, [modelResp, msgContent]);

  const harness = createBridge10xHarness({
    initialNodes: [respShadowHost, shadowHost],
  });

  try {
    const snap = harness.bridge.pullSnapshot();
    assert.equal(snap.assistantText, 'Resposta dentro de Shadow DOM.');
    assert.equal(snap.selectorAudit.composer.found, true);
    assert.equal(snap.selectorAudit.composer.mode, 'heuristic');
    assert.equal(snap.selectorAudit.sendButton.found, true);
    assert.equal(snap.selectorAudit.sendButton.mode, 'heuristic');
    assert.equal(snap.selectorHealth.overall, 'degraded_heuristic');
    assert.ok(
      harness.emittedEvents.some(
        (e) => e.ev === 'selector_health_changed' && e.payload.overall === 'degraded_heuristic',
      ),
      'selector_health_changed should emit when degrading from healthy to degraded_heuristic',
    );

    // Removing composer degrades selectorHealth to broken
    harness.setNodes([respShadowHost]);
    const brokenSnap = harness.bridge.pullSnapshot();
    assert.equal(brokenSnap.selectorHealth.overall, 'broken');
    assert.ok(
      harness.emittedEvents.some(
        (e) => e.ev === 'selector_health_changed' && e.payload.overall === 'broken',
      ),
    );
  } finally {
    harness.cleanup();
  }
});

test('2. 3-Tier composer insertion (execCommand unconditional -> paste -> DOM) and Two-Phase @Agy mention handshake', async () => {
  // 2a. Tier A: Unconditional execCommand works even when document.hidden === true & hasFocus() === false!
  let execCalls = [];
  let mentionOptionVisible = false;
  let mentionClicked = false;

  const composerEl = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });
  const composerRoot = makeDomEl({ tagName: 'RICH-TEXTAREA', order: 499, children: [composerEl] });
  composerEl._ancestors = [composerRoot];

  const userTurns = [];
  const sendBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Enviar' },
    order: 501,
    ancestors: [composerRoot],
    onClick: () => {
      const sentTxt = composerEl.textContent;
      composerEl.textContent = '';
      userTurns.push(makeDomEl({ tagName: 'USER-QUERY', text: sentTxt, order: 600 + userTurns.length }));
      harnessA.setNodes([composerRoot, composerEl, sendBtn, ...userTurns]);
    },
  });

  const mentionOpt = makeDomEl({
    tagName: 'MAT-OPTION',
    attrs: { role: 'option' },
    text: '@Agy Gemini Orchestrator',
    order: 700,
    onClick: () => {
      mentionClicked = true;
      composerEl.textContent = '';
      composerEl.appendChild(makeDomEl({ tagName: 'SPAN', attrs: { class: 'mention' }, text: '@Agy Gemini Orchestrator' }));
    },
  });

  const harnessA = createBridge10xHarness({
    initialNodes: [composerRoot, composerEl, sendBtn],
    execCommandImpl: (cmd, _ui, val) => {
      execCalls.push({ cmd, val });
      if (val === '@Agy Gemini Orchestrator') {
        composerEl.textContent = val;
        mentionOptionVisible = true;
        harnessA.setNodes([composerRoot, composerEl, sendBtn, mentionOpt]);
      } else {
        // Append preserving inline mention child!
        composerEl.appendChild(makeTextNode(val));
      }
      return true;
    },
  });

  try {
    const resA = await harnessA.bridge.actuateDecision({
      mode: 'composer_prompt',
      deliveryId: 'dlv_tier_a',
      promptText: 'Aplicar a fase 2 agora',
      ensureMention: true,
      stepDelayMs: 100,
      verifyTimeoutMs: 600,
    });

    assert.equal(resA.ok, true);
    assert.equal(resA.verified, true);
    assert.equal(resA.deliveryId, 'dlv_tier_a');
    assert.equal(resA.insertionTier, 'execCommand');
    assert.equal(resA.mentionChipResolved, true);
    assert.equal(resA.verificationSignal, 'user_turn_added');
    assert.equal(resA.preUserCount, 0);
    assert.equal(resA.postUserCount, 1);
    assert.equal(mentionClicked, true);
    // Two-phase: Phase 1 inserted ONLY '@Agy Gemini Orchestrator', Phase 3 inserted body!
    assert.equal(execCalls[0].val, '@Agy Gemini Orchestrator');
    assert.equal(execCalls[1].val, ' Aplicar a fase 2 agora');
    assert.ok(
      harnessA.emittedEvents.some((e) => e.ev === 'delivery_result' && e.payload.deliveryId === 'dlv_tier_a' && e.payload.ok === true),
    );
  } finally {
    harnessA.cleanup();
  }

  // 2b. Tier B: ClipboardEvent('paste') fallback when execCommand returns false
  let pasteCount = 0;
  const pasteComposer = makeDomEl({
    tagName: 'DIV',
    attrs: { contenteditable: 'true', role: 'textbox' },
    order: 500,
    onDispatch: (ev, el) => {
      if (ev.type === 'paste') {
        pasteCount += 1;
        el.textContent = ev.clipboardData.getData('text/plain');
      }
    },
  });
  const pasteSend = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Send' },
    order: 501,
    onClick: () => {
      const txt = pasteComposer.textContent;
      pasteComposer.textContent = '';
      harnessB.setNodes([
        pasteComposer,
        pasteSend,
        makeDomEl({ tagName: 'USER-QUERY', text: txt, order: 601 }),
      ]);
    },
  });
  const harnessB = createBridge10xHarness({
    initialNodes: [pasteComposer, pasteSend],
    execCommandImpl: () => false,
  });
  try {
    const resB = await harnessB.bridge.actuateDecision({
      mode: 'composer_prompt',
      deliveryId: 'dlv_tier_b',
      promptText: 'Continue without mention',
      ensureMention: false,
      stepDelayMs: 5,
      verifyTimeoutMs: 100,
    });
    assert.equal(resB.ok, true);
    assert.equal(resB.insertionTier, 'paste');
    assert.equal(pasteCount, 1);
  } finally {
    harnessB.cleanup();
  }

  // 2c. Tier C: DOM <p> fallback when both execCommand and paste fail to mutate composer
  const domComposer = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });
  const domSend = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Send' },
    order: 501,
    onClick: () => {
      const txt = domComposer.textContent;
      domComposer.textContent = '';
      harnessC.setNodes([
        domComposer,
        domSend,
        makeDomEl({ tagName: 'USER-QUERY', text: txt, order: 601 }),
      ]);
    },
  });
  const harnessC = createBridge10xHarness({
    initialNodes: [domComposer, domSend],
    execCommandImpl: () => false,
  });
  try {
    const resC = await harnessC.bridge.actuateDecision({
      mode: 'composer_prompt',
      deliveryId: 'dlv_tier_c',
      promptText: 'Fallback DOM line',
      ensureMention: false,
      stepDelayMs: 5,
      verifyTimeoutMs: 100,
    });
    assert.equal(resC.ok, true);
    assert.equal(resC.insertionTier, 'dom');
    assert.ok(domComposer._dispatched.some((e) => e.type === 'keyup' && e.key === ' '));
  } finally {
    harnessC.cleanup();
  }
});

test('3. Multi-signal send verification handles streaming_started, Enter retry at 1000ms, and send_unverified failure', async () => {
  // 3a. Stuck sendButton click triggers Enter fallback at 1000ms -> streaming_started!
  const stopBtn = makeDomEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Stop' }, order: 502 });
  const comp = makeDomEl({
    tagName: 'DIV',
    attrs: { contenteditable: 'true', role: 'textbox' },
    order: 500,
    onDispatch: (ev, el) => {
      if (ev.type === 'keydown' && ev.key === 'Enter') {
        el.textContent = '';
        harness.setNodes([comp, brokenSendBtn, stopBtn]);
      }
    },
  });
  const brokenSendBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Enviar' },
    order: 501,
    onClick: () => {
      // Simulate swallowed button click on first attempt
    },
  });

  const harness = createBridge10xHarness({
    initialNodes: [comp, brokenSendBtn],
    execCommandImpl: () => false,
  });

  try {
    const res = await harness.bridge.actuateDecision({
      mode: 'composer_prompt',
      deliveryId: 'dlv_retry_enter',
      promptText: 'Retry via Enter',
      ensureMention: false,
      stepDelayMs: 5,
      verifyTimeoutMs: 1500,
    });
    assert.equal(res.ok, true);
    assert.equal(res.verified, true);
    assert.equal(res.verificationSignal, 'streaming_started');
    assert.equal(brokenSendBtn._clicked, 1);

    // 3b. Complete send failure -> send_unverified
    const stuckComp = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });
    const deadSend = makeDomEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Enviar' }, order: 501 });
    harness.setNodes([stuckComp, deadSend]);
    const failRes = await harness.bridge.actuateDecision({
      mode: 'composer_prompt',
      deliveryId: 'dlv_fail',
      promptText: 'Will not send',
      ensureMention: false,
      stepDelayMs: 5,
      verifyTimeoutMs: 120,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.verified, false);
    assert.equal(failRes.errorReason, 'send_unverified');
    assert.ok(
      harness.emittedEvents.some(
        (e) => e.ev === 'delivery_result' && e.payload.deliveryId === 'dlv_fail' && e.payload.ok === false,
      ),
    );
  } finally {
    harness.cleanup();
  }
});

test('4. classifyErrorBanner, detectMcpToolFailure, and retryLastTurn (direct button + More menu fallback)', async () => {
  const harness = createBridge10xHarness();
  try {
    const { classifyErrorBanner, detectMcpToolFailure } = harness.bridge.logic;

    const rateLimit = classifyErrorBanner({ bannerText: 'You have reached your limit. Try again later.' });
    assert.equal(rateLimit.detected, true);
    assert.equal(rateLimit.category, 'rate_limit');
    assert.equal(rateLimit.retryable, true);
    assert.equal(rateLimit.suggestedBackoffMs, 60000);

    const authExpired = classifyErrorBanner({ bannerText: 'Your session expired. Please sign in again.' });
    assert.equal(authExpired.detected, true);
    assert.equal(authExpired.category, 'auth_expired');
    assert.equal(authExpired.retryable, false);

    const mcpErr = classifyErrorBanner({ bannerText: "Couldn't connect to Agy Gemini Orchestrator extension." });
    assert.equal(mcpErr.detected, true);
    assert.equal(mcpErr.category, 'mcp_disconnected');
    assert.equal(mcpErr.retryable, true);

    const netErr = classifyErrorBanner({ alertText: 'Connection lost during response.' });
    assert.equal(netErr.detected, true);
    assert.equal(netErr.category, 'network_drop');

    const proseFail = detectMcpToolFailure(
      'Desculpe, não consegui acessar a ferramenta Agy Gemini Orchestrator neste momento.',
      null,
    );
    assert.equal(proseFail.detected, true);
    assert.equal(proseFail.reason, 'mcp_tool_failure_prose');

    const bannerFail = detectMcpToolFailure('Ok', mcpErr);
    assert.equal(bannerFail.detected, true);
    assert.equal(bannerFail.reason, 'mcp_connect_failed');

    // 4a-M4: Normal assistant prose mentioning "connector", "try again", "rate limit", "something went wrong" must NOT false-trigger!
    const normalTechnicalProse =
      'Implemented the MCP connector module with rate limit backoff and try again retries when something went wrong in upstream calls.';
    const proseBannerRes = classifyErrorBanner({ lastTurnText: normalTechnicalProse });
    assert.equal(proseBannerRes.detected, false, 'Normal technical prose mentioning connector/try again/rate limit must not trigger errorBanner');
    assert.equal(detectMcpToolFailure(normalTechnicalProse, proseBannerRes).detected, false);

    // Live pullSnapshot on normal prose mentioning "connector", "try again", and "rate limit"
    const proseResp = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 50 });
    const proseMsg = makeDomEl({
      tagName: 'MESSAGE-CONTENT',
      text: normalTechnicalProse,
      order: 51,
      ancestors: [proseResp],
    });
    proseResp.children.push(proseMsg);
    const proseComp = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 55 });
    harness.setNodes([proseResp, proseMsg, proseComp]);
    const proseSnap = harness.bridge.pullSnapshot();
    assert.equal(proseSnap.errorBanner, null);
    assert.equal(proseSnap.mcpToolFailure, null);
    assert.equal(proseSnap.liveTelemetry.activity, 'idle');

    // Standalone short system error turn IS still detected cleanly
    const standaloneErr = classifyErrorBanner({ lastTurnText: 'You have reached your limit. Please wait before sending more messages.' });
    assert.equal(standaloneErr.detected, true);
    assert.equal(standaloneErr.category, 'rate_limit');

    // 4b. retryLastTurn via direct Retry button (S3 fields: verified, verificationSignal, errorReason)
    const stopBtn = makeDomEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Stop' }, order: 502 });
    const retryBtn = makeDomEl({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Try again' },
      text: 'Try again',
      order: 200,
      onClick: () => {
        harness.setNodes([retryBtn, stopBtn]);
      },
    });
    harness.setNodes([retryBtn]);
    const r1 = await harness.bridge.retryLastTurn({ deliveryId: 'dlv_r1', verifyTimeoutMs: 200 });
    assert.equal(r1.ok, true);
    assert.equal(r1.verified, true);
    assert.equal(r1.verificationSignal, 'retry_button_clicked');
    assert.equal(r1.deliveryId, 'dlv_r1');
    assert.equal(r1.method, 'retry_button');
    assert.equal(r1.streamingStarted, true);
    assert.equal(r1.errorReason, null);

    // 4c. retryLastTurn via More menu -> Regenerate
    const resp = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 100 });
    const msg = makeDomEl({ tagName: 'MESSAGE-CONTENT', text: 'Partial output', order: 101, ancestors: [resp] });
    const regenMenuItem = makeDomEl({
      tagName: 'BUTTON',
      attrs: { role: 'menuitem' },
      text: 'Regenerate',
      order: 300,
      onClick: () => {
        harness.setNodes([resp, msg, stopBtn]);
      },
    });
    const moreBtn = makeDomEl({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'More' },
      order: 102,
      ancestors: [resp],
      onClick: () => {
        harness.setNodes([resp, msg, moreBtn, regenMenuItem]);
      },
    });
    resp.children.push(msg, moreBtn);
    harness.setNodes([resp, msg, moreBtn]);

    const r2 = await harness.bridge.retryLastTurn({ verifyTimeoutMs: 200 });
    assert.equal(r2.ok, true);
    assert.equal(r2.verified, true);
    assert.equal(r2.verificationSignal, 'more_menu_regenerate_clicked');
    assert.equal(r2.method, 'more_menu_regenerate');
    assert.equal(r2.streamingStarted, true);

    // 4d. retryLastTurn failure returns verified: false + errorReason (S3)
    resp.children = [msg];
    harness.setNodes([resp, msg]);
    const rFail = await harness.bridge.retryLastTurn({ deliveryId: 'dlv_r_fail', verifyTimeoutMs: 60 });
    assert.equal(rFail.ok, false);
    assert.equal(rFail.verified, false);
    assert.equal(rFail.errorReason, 'retry_button_not_found');
    assert.equal(rFail.reason, 'retry_button_not_found');
    assert.equal(rFail.deliveryId, 'dlv_r_fail');
  } finally {
    harness.cleanup();
  }
});

test('5. detectResponseTruncation and clickContinueGenerating', () => {
  const contBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Continue generating' },
    text: 'Continue generating',
    order: 200,
  });
  const harness = createBridge10xHarness({ initialNodes: [contBtn] });

  try {
    const { detectResponseTruncation } = harness.bridge.logic;

    const byBtn = detectResponseTruncation('Short text');
    assert.equal(byBtn.truncated, true);
    assert.equal(byBtn.reason, 'continue_button_present');
    assert.equal(byBtn.continueButtonFound, true);

    const clickRes = harness.bridge.clickContinueGenerating({ deliveryId: 'dlv_cont_1' });
    assert.equal(clickRes.ok, true);
    assert.equal(clickRes.verified, true);
    assert.equal(clickRes.verificationSignal, 'continue_button_clicked');
    assert.equal(clickRes.deliveryId, 'dlv_cont_1');
    assert.equal(clickRes.clicked, true);
    assert.equal(clickRes.errorReason, null);
    assert.equal(contBtn._clicked, 1);

    // Without continue button: failure shape + unclosed code fence and mid-sentence cutoff
    harness.setNodes([]);
    const clickFail = harness.bridge.clickContinueGenerating({ deliveryId: 'dlv_cont_fail' });
    assert.equal(clickFail.ok, false);
    assert.equal(clickFail.verified, false);
    assert.equal(clickFail.clicked, false);
    assert.equal(clickFail.errorReason, 'continue_button_not_found');
    assert.equal(clickFail.deliveryId, 'dlv_cont_fail');
    const unclosedFence = `Explicação inicial detalhada.\n\n\`\`\`js\n${'const item = computeValue(x);\n'.repeat(20)}`;
    const byFence = detectResponseTruncation(unclosedFence);
    assert.equal(byFence.truncated, true);
    assert.equal(byFence.reason, 'unclosed_code_fence');

    const longIncomplete = `${'Implementei a validação do fluxo assíncrono com suporte a reconexão automática e telemetria detalhada para os módulos principais. '.repeat(22)}Além disso, precisamos verificar o arquivo`;
    const byCutoff = detectResponseTruncation(longIncomplete);
    assert.equal(byCutoff.truncated, true);
    assert.equal(byCutoff.reason, 'mid_sentence_cutoff');

    const cleanComplete = `${'Implementei a validação completa e todos os testes passaram. '.repeat(45)}Tudo pronto.`;
    const notTruncated = detectResponseTruncation(cleanComplete);
    assert.equal(notTruncated.truncated, false);
  } finally {
    harness.cleanup();
  }
});

test('6. liveTelemetry, streaming-only telemetry_tick, stream_hung_detected (45s), and mentionedRepoHints', async () => {
  let fakeNow = 1_000_000;
  const gemBadge = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'data-test-id': 'bard-mode-menu-button' },
    text: '2.5 Pro',
    order: 10,
  });
  const thoughtEl = makeDomEl({
    tagName: 'MODEL-THOUGHTS',
    text: 'Checking Rust delivery_queue.rs backoff schedule',
    order: 101,
  });
  const toolSpinner = makeDomEl({
    tagName: 'EXTENSION-RESPONSE-LOADING',
    text: 'Calling Agy Gemini Orchestrator',
    order: 102,
  });
  const userQ = makeDomEl({
    tagName: 'USER-QUERY',
    text: 'Inspect c:\\src\\Agy-gemini-orchestrator and MyCoolRepo',
    order: 90,
  });
  const resp = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 100 });
  const msg = makeDomEl({ tagName: 'MESSAGE-CONTENT', text: '', order: 103, ancestors: [resp] });
  resp.children.push(thoughtEl, toolSpinner, msg);
  const comp = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });

  const harness = createBridge10xHarness({
    initialNodes: [gemBadge, userQ, resp, thoughtEl, toolSpinner, msg, comp],
    initialUrl: 'https://gemini.google.com/gem/my_custom_gem_99/conv_abc123',
    nowFn: () => fakeNow,
  });

  try {
    harness.bridge.setConfig({
      telemetryTickMs: 120,
      knownRepoNames: ['MyCoolRepo'],
    });

    const snapTool = harness.bridge.pullSnapshot();
    assert.equal(snapTool.liveTelemetry.activity, 'calling_tool');
    assert.equal(snapTool.liveTelemetry.activeToolLabel, 'Agy Gemini Orchestrator');
    assert.equal(snapTool.liveTelemetry.detectedModel, '2.5 Pro');
    assert.equal(snapTool.liveTelemetry.isGem, true);
    assert.equal(snapTool.liveTelemetry.gemId, 'my_custom_gem_99');
    assert.equal(snapTool.liveTelemetry.thoughtExcerpt, 'Checking Rust delivery_queue.rs backoff schedule');
    assert.deepEqual(Array.from(snapTool.mentionedRepoHints), ['Agy-gemini-orchestrator', 'MyCoolRepo']);

    // Switch from toolSpinner to stopButton -> generating + telemetry_tick + stream_hung_detected at 45s
    const stopBtn = makeDomEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Stop' }, order: 501 });
    msg.textContent = 'Here is the analysis of the delivery queue';
    harness.setNodes([gemBadge, userQ, resp, thoughtEl, msg, comp, stopBtn]);

    const tickStartCount = harness.emittedEvents.length;
    await new Promise((r) => setTimeout(r, 200));
    const ticks = harness.emittedEvents.slice(tickStartCount).filter((e) => e.ev === 'telemetry_tick');
    assert.ok(ticks.length >= 1, 'telemetry_tick should emit while streaming');
    assert.equal(ticks[0].payload.liveTelemetry.activity, 'generating');

    // Advance fakeNow by 46s with zero response growth -> stream_hung_detected
    fakeNow += 46_000;
    const hungSnap = harness.bridge.pullSnapshot();
    assert.equal(hungSnap.liveTelemetry.streamHung, true);
    assert.ok(
      harness.emittedEvents.some((e) => e.ev === 'stream_hung_detected' && e.payload.silentStreamMs >= 45000),
      'stream_hung_detected must emit at >= 45s silent stream',
    );

    // Stop streaming -> ticker stops and activity becomes idle
    harness.setNodes([gemBadge, userQ, resp, msg, comp]);
    const idleSnap = harness.bridge.pullSnapshot();
    assert.equal(idleSnap.liveTelemetry.activity, 'idle');
    const afterIdleCount = harness.emittedEvents.length;
    await new Promise((r) => setTimeout(r, 200));
    const strayTicks = harness.emittedEvents.slice(afterIdleCount).filter((e) => e.ev === 'telemetry_tick');
    assert.equal(strayTicks.length, 0, 'telemetry_tick must stop when idle');
  } finally {
    harness.cleanup();
  }
});

test('7. exportRecentTurns and attachImageAndPrompt (Tier A paste & Tier B file input fallback)', async () => {
  const u1 = makeDomEl({ tagName: 'USER-QUERY', text: 'First question', order: 10 });
  const a1 = makeDomEl({ tagName: 'MODEL-RESPONSE', text: 'First answer', order: 20 });
  const u2 = makeDomEl({ tagName: 'USER-QUERY', text: 'Second question', order: 30 });
  const a2 = makeDomEl({ tagName: 'MODEL-RESPONSE', text: 'Second answer', order: 40 });
  const comp = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });
  const compWrap = makeDomEl({ tagName: 'FORM', order: 499, children: [comp] });
  comp._ancestors = [compWrap];

  const harness = createBridge10xHarness({
    initialNodes: [u1, a1, u2, a2, compWrap, comp],
  });

  try {
    // 7a. exportRecentTurns (with requestId correlation)
    const exported = harness.bridge.exportRecentTurns(3, { requestId: 'req_export_99' });
    assert.equal(exported.ok, true);
    assert.equal(exported.requestId, 'req_export_99');
    assert.equal(exported.turns.length, 3);
    assert.deepEqual(
      Array.from(exported.turns, (t) => t.role),
      ['assistant', 'user', 'assistant'],
    );
    assert.ok(
      harness.emittedEvents.some(
        (e) =>
          e.ev === 'export_turns_result' &&
          e.payload.requestId === 'req_export_99' &&
          e.payload.turns.length === 3,
      ),
    );

    // 7b. attachImageAndPrompt Tier A (paste creates preview) + prompt submission
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const previewImg = makeDomEl({
      tagName: 'IMG',
      attrs: { src: 'blob:https://gemini.google.com/img1' },
      order: 498,
      ancestors: [compWrap],
    });
    const sendBtn = makeDomEl({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Send' },
      order: 501,
      ancestors: [compWrap],
      onClick: () => {
        const txt = comp.textContent;
        comp.textContent = '';
        harness.setNodes([
          u1, a1, u2, a2, compWrap, comp, sendBtn,
          makeDomEl({ tagName: 'USER-QUERY', text: txt, order: 600 }),
        ]);
      },
    });
    compWrap.children.push(sendBtn);
    comp._onDispatch = (ev) => {
      if (ev.type === 'paste' && ev.clipboardData?.files?.length > 0) {
        compWrap.children.push(previewImg);
      }
    };

    const imgResA = await harness.bridge.attachImageAndPrompt({
      dataUrl: `data:image/png;base64,${pngBase64}`,
      fileName: 'ui_check.png',
      promptText: 'Review this screenshot',
      ensureMention: false,
      deliveryId: 'dlv_img_a',
      stepDelayMs: 5,
      verifyTimeoutMs: 100,
      previewWaitMs: 60,
      uploadWaitMs: 60,
    });
    assert.equal(imgResA.ok, true);
    assert.equal(imgResA.verified, true);
    assert.equal(imgResA.attachedMethod, 'paste');
    assert.equal(imgResA.previewFound, true);
    assert.equal(imgResA.verificationSignal, 'user_turn_added');

    // 7c. attachImageAndPrompt Tier B (file input fallback when paste produces no preview)
    compWrap.children = [comp, sendBtn];
    comp._onDispatch = null;
    const previewImgB = makeDomEl({
      tagName: 'IMG',
      attrs: { src: 'blob:https://gemini.google.com/img2' },
      order: 498,
      ancestors: [compWrap],
    });
    const hiddenFileInput = makeDomEl({
      tagName: 'INPUT',
      attrs: { type: 'file' },
      order: 495,
      onDispatch: (ev) => {
        if (ev.type === 'change') {
          compWrap.children.push(previewImgB);
        }
      },
    });
    harness.setNodes([u1, a1, u2, a2, compWrap, comp, sendBtn, hiddenFileInput]);

    const imgResB = await harness.bridge.attachImageAndPrompt({
      dataUrl: `data:image/png;base64,${pngBase64}`,
      fileName: 'ui_check_b.png',
      promptText: 'Analyze capture B',
      ensureMention: false,
      stepDelayMs: 5,
      verifyTimeoutMs: 100,
      previewWaitMs: 40,
      uploadWaitMs: 80,
    });
    assert.equal(imgResB.ok, true);
    assert.equal(imgResB.attachedMethod, 'file_input');
    assert.equal(imgResB.previewFound, true);
    assert.ok(hiddenFileInput.files?.length === 1);

    // 7d. _emitResult: false suppresses internal delivery_result emit (when Rust wrapper emits it)
    const beforeSuppressCount = harness.emittedEvents.length;
    const suppressedAct = await harness.bridge.actuateDecision({
      mode: 'composer_prompt',
      deliveryId: 'dlv_suppressed',
      _emitResult: false,
      promptText: 'Suppressed internal emit',
      ensureMention: false,
      stepDelayMs: 5,
      verifyTimeoutMs: 100,
    });
    assert.equal(suppressedAct.ok, true);
    assert.equal(suppressedAct.deliveryId, 'dlv_suppressed');
    const strayDlvEmits = harness.emittedEvents
      .slice(beforeSuppressCount)
      .filter((e) => e.ev === 'delivery_result' && e.payload.deliveryId === 'dlv_suppressed');
    assert.equal(strayDlvEmits.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('8. Trusted-Types static check on upgraded gemini_dom_bridge.js', () => {
  execFileSync(process.execPath, ['--check', BRIDGE_PATH], { windowsHide: true });
  const src = fs.readFileSync(BRIDGE_PATH, 'utf8');
  assert.equal(/\binnerHTML\b/i.test(src), false);
  assert.equal(/\bouterHTML\b/i.test(src), false);
  assert.equal(/\binsertAdjacentHTML\b/i.test(src), false);
  assert.equal(/\bdocument\.write\b/i.test(src), false);
  assert.equal(/\bchrome\.runtime\b/i.test(src), false);
});
