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
  if (part === '[role="radio"]' && el.getAttribute('role') === 'radio') return true;
  if (part === '[role="menuitem"]' && el.getAttribute('role') === 'menuitem') return true;
  if (part === '[role="progressbar"]' && el.getAttribute('role') === 'progressbar') return true;
  if (part === '[role="alert"]' && el.getAttribute('role') === 'alert') return true;
  if (part === '[role="dialog"]' && el.getAttribute('role') === 'dialog') return true;
  if (part === '[role="alertdialog"]' && el.getAttribute('role') === 'alertdialog') return true;
  if (part === 'tool-call-indicator mat-progress-bar' && tag === 'mat-progress-bar' && el._ancestors?.some((a) => a.tagName === 'TOOL-CALL-INDICATOR')) return true;
  if (part === 'tool-call-indicator mat-spinner' && tag === 'mat-spinner' && el._ancestors?.some((a) => a.tagName === 'TOOL-CALL-INDICATOR')) return true;
  if (part === 'tool-call-indicator [aria-busy="true"]' && el.getAttribute('aria-busy') === 'true' && el._ancestors?.some((a) => a.tagName === 'TOOL-CALL-INDICATOR')) return true;
  if (part === '[aria-busy="true"]' && el.getAttribute('aria-busy') === 'true') return true;
  if (part === '[data-test-id*="tool" i]' && /tool/i.test(el.getAttribute('data-test-id') || '')) return true;
  if (part === '[data-test-id*="extension" i]' && /extension/i.test(el.getAttribute('data-test-id') || '')) return true;
  if (part === '[data-test-id*="quota" i]' && /quota/i.test(el.getAttribute('data-test-id') || '')) return true;
  if (part === '[data-test-id*="storage" i]' && /storage/i.test(el.getAttribute('data-test-id') || '')) return true;
  if (part === '[class*="quota" i]' && /quota/i.test(el.getAttribute('class') || '')) return true;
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
  const observerCallbacks = [];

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
      constructor(cb) {
        this._cb = cb;
      }
      observe() {
        observerCallbacks.push(this._cb);
      }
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
    triggerMutation() {
      for (const cb of observerCallbacks) cb([]);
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
    assert.equal(snapTool.liveTelemetry.activeToolLabel, 'Agy Orchestrator');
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

test('9. Completed tool-call-indicator, unrelated Cancelar button, and historical spinner do NOT keep isStreamingNow stuck', () => {
  const comp = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });
  const cancelBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Cancelar' },
    text: 'Cancelar',
    order: 501,
  });
  const dialog = makeDomEl({ tagName: 'DIV', attrs: { role: 'dialog' }, order: 502 });
  const dialogStopBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Stop recording' },
    text: 'Stop',
    order: 503,
    ancestors: [dialog],
  });
  dialog.children.push(dialogStopBtn);

  // Earlier turn (historical) still contains an old spinner
  const oldResp = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 10 });
  const oldSpinner = makeDomEl({
    tagName: 'MAT-PROGRESS-BAR',
    attrs: { role: 'progressbar' },
    order: 11,
    ancestors: [oldResp],
  });
  const oldMsg = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    text: 'Earlier turn text',
    order: 12,
    ancestors: [oldResp],
  });
  oldResp.children.push(oldSpinner, oldMsg);

  // Latest turn has a COMPLETED bare <tool-call-indicator> ("Agy Gemini Orchestrator") with no active spinner
  const latestResp = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 100 });
  const completedToolCard = makeDomEl({
    tagName: 'TOOL-CALL-INDICATOR',
    text: 'Agy Gemini Orchestrator',
    order: 101,
    ancestors: [latestResp],
  });
  const latestMsg = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    text: 'Dispatched cyc_my5w1tfy_022f83 and waiting for Antigravity.',
    order: 102,
    ancestors: [latestResp],
  });
  latestResp.appendChild(completedToolCard);
  latestResp.appendChild(latestMsg);

  const harness = createBridge10xHarness({
    initialNodes: [oldResp, oldSpinner, oldMsg, latestResp, completedToolCard, latestMsg, comp, cancelBtn, dialog, dialogStopBtn],
    initialUrl: 'https://gemini.google.com/app/chat_stuck_check',
  });

  try {
    const idleSnap = harness.bridge.pullSnapshot();
    assert.equal(idleSnap.isStreaming, false, 'Completed tool-call-indicator + Cancelar + dialog stop + historical spinner must NOT keep isStreaming true');
    assert.equal(idleSnap.liveTelemetry.activity, 'idle');
    assert.equal(idleSnap.selectorAudit.stopButton.found, false);
    assert.equal(idleSnap.selectorAudit.toolSpinner.found, false);
    assert.deepEqual(Array.from(idleSnap.mentionedCycleIds), ['cyc_my5w1tfy_022f83']);

    // Now add an active mat-progress-bar inside the latest turn's tool-call-indicator -> MUST detect active streaming
    const activeBar = makeDomEl({
      tagName: 'MAT-PROGRESS-BAR',
      attrs: { role: 'progressbar' },
      order: 103,
      ancestors: [completedToolCard, latestResp],
    });
    completedToolCard.children.push(activeBar);
    harness.setNodes([
      oldResp,
      oldSpinner,
      oldMsg,
      latestResp,
      completedToolCard,
      activeBar,
      latestMsg,
      comp,
      cancelBtn,
      dialog,
      dialogStopBtn,
    ]);

    const activeSnap = harness.bridge.pullSnapshot();
    assert.equal(activeSnap.isStreaming, true, 'Active spinner inside latest turn tool-call-indicator must report isStreaming === true');
    assert.equal(activeSnap.liveTelemetry.activity, 'calling_tool');
    assert.equal(activeSnap.selectorAudit.toolSpinner.found, true);
  } finally {
    harness.cleanup();
  }
});

test('10. gemini_dom_bridge.js short-circuits cleanly in subframes and /_/ utility paths while running in top-level frames', () => {
  const bridgeSrc = fs.readFileSync(BRIDGE_PATH, 'utf8');

  function runWithFrameSetup(setupFn) {
    const emitted = [];
    let intervalCount = 0;
    let observerCount = 0;
    let listenerCount = 0;
    const doc = {
      readyState: 'complete',
      documentElement: { nodeType: 1 },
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
      Number,
      Boolean,
      Array,
      Object,
      Map,
      Set,
      RegExp,
      Promise,
      Error,
      Date,
      Math,
      Node: NodeConst,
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
      document: doc,
      location: {
        href: 'https://gemini.google.com/app/chat_top_1',
        pathname: '/app/chat_top_1',
        hostname: 'gemini.google.com',
      },
      __AGY_WEBVIEW_LABEL__: 'gemini-1',
      __AGY_DESKTOP_EMIT__: (event, payload) => emitted.push({ event, payload }),
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    setupFn(sandbox, ctx);
    vm.runInContext(bridgeSrc, ctx);
    return { sandbox, emitted, intervalCount, observerCount, listenerCount };
  }

  // 1. Subframe (self !== top)
  const sub = runWithFrameSetup((s) => {
    s.top = { name: 'top' };
    s.self = s;
  });
  assert.equal(sub.sandbox.__AGY_GEMINI_BRIDGE__, undefined);
  assert.equal(sub.intervalCount, 0);
  assert.equal(sub.observerCount, 0);
  assert.equal(sub.listenerCount, 0);
  assert.equal(sub.emitted.length, 0);

  // 2. Cross-origin top getter throwing
  const cross = runWithFrameSetup((s, ctx) => {
    s.self = s;
    vm.runInContext(
      "Object.defineProperty(globalThis, 'top', { get() { throw new Error('Blocked cross-origin frame access'); } });",
      ctx,
    );
  });
  assert.equal(cross.sandbox.__AGY_GEMINI_BRIDGE__, undefined);
  assert.equal(cross.intervalCount, 0);
  assert.equal(cross.observerCount, 0);
  assert.equal(cross.listenerCount, 0);
  assert.equal(cross.emitted.length, 0);

  // 3. Utility path (/_/bscframe) with explicit pathname even when self === top
  const bscPath = runWithFrameSetup((s) => {
    s.top = s;
    s.self = s;
    s.location = {
      href: 'https://gemini.google.com/_/bscframe',
      pathname: '/_/bscframe',
      hostname: 'gemini.google.com',
    };
  });
  assert.equal(bscPath.sandbox.__AGY_GEMINI_BRIDGE__, undefined);
  assert.equal(bscPath.intervalCount, 0);
  assert.equal(bscPath.observerCount, 0);
  assert.equal(bscPath.listenerCount, 0);
  assert.equal(bscPath.emitted.length, 0);

  // 4. Utility path (/_/bscframe) when only location.href is provided
  const bscHrefOnly = runWithFrameSetup((s) => {
    s.location = {
      href: 'https://gemini.google.com/_/bscframe?origin=https%3A%2F%2Fgemini.google.com',
    };
  });
  assert.equal(bscHrefOnly.sandbox.__AGY_GEMINI_BRIDGE__, undefined);
  assert.equal(bscHrefOnly.intervalCount, 0);
  assert.equal(bscHrefOnly.emitted.length, 0);

  // 5. Top-level frame (self === top) on normal /app/<chatId> runs normally
  const topFrame = runWithFrameSetup((s) => {
    s.top = s;
    s.self = s;
  });
  assert.ok(topFrame.sandbox.__AGY_GEMINI_BRIDGE__);
  assert.ok(topFrame.intervalCount >= 1);
  assert.ok(topFrame.observerCount >= 1);
  assert.ok(topFrame.emitted.some((e) => e.event === 'bridge_ready'));
  topFrame.sandbox.__AGY_GEMINI_BRIDGE__.teardown();
});

test('14. sendHeartbeat preserves pendingQuestion across transient empty assistant DOM extract', () => {
  const bridgeSrc = fs.readFileSync(BRIDGE_PATH, 'utf8');
  const emitted = [];
  let heartbeatFn = null;

  const userTurn = makeDomEl({
    tagName: 'USER-QUERY',
    attrs: { 'data-message-author-role': 'user' },
    text: 'Execute the plan',
    order: 1,
  });
  const modelWrap = makeDomEl({
    tagName: 'MODEL-RESPONSE',
    attrs: { 'data-message-author-role': 'model' },
    order: 2,
  });
  const modelMsg = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    text: 'Você quer que eu aplique essa migração agora?',
    order: 3,
    ancestors: [modelWrap],
  });
  modelWrap.appendChild(modelMsg);

  let activeNodes = [userTurn, modelWrap, modelMsg];
  const doc = {
    hidden: false,
    title: 'Gemini',
    hasFocus: () => false,
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    body: makeDomEl({ tagName: 'BODY' }),
    querySelectorAll(sel) {
      return activeNodes.filter((n) => matchesSel(n, sel));
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const sandbox = {
    console,
    Date,
    URL,
    Node: NodeConst,
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn, ms) => {
      if (ms >= 3000) heartbeatFn = fn;
      return 1;
    },
    clearInterval: () => {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document: doc,
    location: {
      href: 'https://gemini.google.com/app/chat_hb_flap',
      pathname: '/app/chat_hb_flap',
      hostname: 'gemini.google.com',
    },
    __AGY_WEBVIEW_LABEL__: 'gemini-hb',
    __AGY_DESKTOP_EMIT__: (event, payload) => emitted.push({ event, payload }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(bridgeSrc, ctx);
  assert.equal(typeof heartbeatFn, 'function');

  // 1. Initial heartbeat detects the assistant question
  heartbeatFn();
  const hb1 = [...emitted].reverse().find((e) => e.event === 'heartbeat');
  assert.ok(hb1?.payload?.pendingQuestion, 'Initial heartbeat should detect pendingQuestion');
  const qEventsBefore = emitted.filter((e) => e.event === 'question_state_changed').length;

  // 2. Simulate transient empty text during minimized DOM re-layout/virtualization
  modelMsg.textContent = '';
  heartbeatFn();
  const hb2 = [...emitted].reverse().find((e) => e.event === 'heartbeat');
  assert.ok(
    hb2?.payload?.pendingQuestion,
    'Heartbeat with transient empty assistant extract must preserve state.lastPendingQuestion',
  );
  assert.equal(
    hb2.payload.pendingQuestion.questionText,
    hb1.payload.pendingQuestion.questionText,
  );
  const qEventsAfter = emitted.filter((e) => e.event === 'question_state_changed').length;
  assert.equal(
    qEventsAfter,
    qEventsBefore,
    'Transient empty assistant extract must not emit question_state_changed(null)',
  );

  sandbox.__AGY_GEMINI_BRIDGE__.teardown();
});

test('15. isElementEffectivelyVisible allows 0x0 rects only when minimized/0x0 viewport and still enforces CSS hiding', () => {
  const stopBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Stop response' },
    rect: { width: 0, height: 0, bottom: 0 },
    order: 1,
  });
  const hiddenStopBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Stop response', 'aria-hidden': 'true' },
    rect: { width: 0, height: 0, bottom: 0 },
    order: 2,
  });

  const h = createBridge10xHarness({ initialNodes: [stopBtn, hiddenStopBtn] });
  try {
    // 1. Visible desktop viewport (doc.hidden=false, 1280x800): 0x0 rect MUST be rejected
    h.sandbox.document.hidden = false;
    h.sandbox.innerWidth = 1280;
    h.sandbox.innerHeight = 800;
    h.sandbox.document.documentElement = { clientWidth: 1280, clientHeight: 800 };
    assert.equal(h.bridge.logic.auditSelectors().stopButton.found, false);

    // 2. Minimized host with CalculateNativeWinOcclusion disabled (doc.hidden=false, viewport 0x0):
    // non-CSS-hidden control MUST be treated as visible so actuation succeeds
    h.sandbox.innerWidth = 0;
    h.sandbox.innerHeight = 0;
    h.sandbox.document.documentElement = { clientWidth: 0, clientHeight: 0 };
    assert.equal(h.bridge.logic.auditSelectors().stopButton.found, true);

    // 3. Even with 0x0 viewport, explicit aria-hidden/hidden/display:none is still rejected
    h.setNodes([hiddenStopBtn]);
    assert.equal(h.bridge.logic.auditSelectors().stopButton.found, false);
  } finally {
    h.cleanup();
  }
});

test('16. toolSpinner rejects determinate/quota progress bars & static post-turn chips, resolves ancestor label, and holds inter-tool gaps without delaying turn_settled', async () => {
  let fakeNow = 10_000;
  const userQ = makeDomEl({ tagName: 'USER-QUERY', text: 'Run Agy check', order: 10 });
  const latestResp = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 20 });
  const completedCard = makeDomEl({
    tagName: 'TOOL-CALL-INDICATOR',
    order: 21,
    ancestors: [latestResp],
  });
  const staticChip = makeDomEl({
    tagName: 'SPAN',
    text: 'Usando Agy Gemini Orchestrator',
    order: 22,
    ancestors: [completedCard, latestResp],
  });
  completedCard.children.push(staticChip);

  const detMatBar = makeDomEl({
    tagName: 'MAT-PROGRESS-BAR',
    attrs: { mode: 'determinate', role: 'progressbar' },
    order: 23,
    ancestors: [completedCard, latestResp],
  });
  const detAriaBar = makeDomEl({
    tagName: 'DIV',
    attrs: { role: 'progressbar', 'aria-valuenow': '80' },
    order: 24,
    ancestors: [latestResp],
  });
  const footerEl = makeDomEl({ tagName: 'FOOTER', order: 50 });
  const quotaProgress = makeDomEl({
    tagName: 'DIV',
    attrs: { role: 'progressbar' },
    order: 51,
    ancestors: [footerEl],
  });
  footerEl.children.push(quotaProgress);

  const latestMsg = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    text: 'All checks passed.',
    order: 30,
    ancestors: [latestResp],
  });
  latestResp.children.push(completedCard, detMatBar, detAriaBar, latestMsg);
  const comp = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });

  const h = createBridge10xHarness({
    initialNodes: [
      userQ,
      latestResp,
      completedCard,
      staticChip,
      detMatBar,
      detAriaBar,
      latestMsg,
      footerEl,
      quotaProgress,
      comp,
    ],
    nowFn: () => fakeNow,
  });

  try {
    // 1. Determinate progress bars, footer quota bar, and static "Usando Agy..." chip must NOT trigger calling_tool
    const idleSnap = h.bridge.pullSnapshot();
    assert.equal(idleSnap.selectorAudit.toolSpinner.found, false);
    assert.equal(idleSnap.isStreaming, false);
    assert.equal(idleSnap.liveTelemetry.activity, 'idle');

    // 2. When latest turn is user-query, footer/user-query progress bars must NOT trigger calling_tool
    const newUserQ = makeDomEl({ tagName: 'USER-QUERY', text: 'Next request', order: 40 });
    const userScopedSpinner = makeDomEl({
      tagName: 'MAT-PROGRESS-BAR',
      attrs: { role: 'progressbar' },
      order: 41,
      ancestors: [newUserQ],
    });
    newUserQ.children.push(userScopedSpinner);
    h.setNodes([newUserQ, userScopedSpinner, footerEl, quotaProgress, comp]);
    const userTurnSnap = h.bridge.pullSnapshot();
    assert.equal(userTurnSnap.selectorAudit.toolSpinner.found, false);
    assert.equal(userTurnSnap.liveTelemetry.activity, 'idle');

    // 3. Active <tool-call-indicator> with inner empty <mat-spinner aria-label="Loading response"> resolves label from ancestor indicator
    const activeCard = makeDomEl({
      tagName: 'TOOL-CALL-INDICATOR',
      text: 'Using Agy Gemini Orchestrator',
      order: 61,
      ancestors: [latestResp],
    });
    const innerSpinner = makeDomEl({
      tagName: 'MAT-SPINNER',
      attrs: { role: 'progressbar', 'aria-label': 'Loading response' },
      text: '',
      order: 62,
      ancestors: [activeCard, latestResp],
    });
    activeCard.children.push(innerSpinner);
    latestResp.children = [activeCard, latestMsg];
    h.setNodes([userQ, latestResp, activeCard, innerSpinner, latestMsg, comp]);

    const activeSnap = h.bridge.pullSnapshot();
    assert.equal(activeSnap.selectorAudit.toolSpinner.found, true);
    assert.equal(activeSnap.liveTelemetry.activity, 'calling_tool');
    assert.equal(activeSnap.liveTelemetry.activeToolLabel, 'Agy Orchestrator');

    // 3b. aria-valuenow with aria-busy="true" and non-numeric aria-valuenow="indeterminate" stay active, and icon-only container aria-label resolves
    const busyBar = makeDomEl({
      tagName: 'MAT-PROGRESS-BAR',
      attrs: { role: 'progressbar', 'aria-valuenow': '80', 'aria-busy': 'true' },
      order: 62,
      ancestors: [latestResp],
    });
    const iconOnlyCard = makeDomEl({
      tagName: 'TOOL-CALL-INDICATOR',
      attrs: { 'aria-label': 'Drive Search' },
      text: '',
      order: 61,
      ancestors: [latestResp],
    });
    const indetSpinner = makeDomEl({
      tagName: 'MAT-SPINNER',
      attrs: { role: 'progressbar', 'aria-valuenow': 'indeterminate' },
      text: '',
      order: 62,
      ancestors: [iconOnlyCard, latestResp],
    });
    iconOnlyCard.children.push(indetSpinner);
    latestResp.children = [busyBar];
    h.setNodes([userQ, latestResp, busyBar, latestMsg, comp]);
    assert.equal(h.bridge.logic.auditSelectors().toolSpinner.found, true);

    latestResp.children = [iconOnlyCard];
    h.setNodes([userQ, latestResp, iconOnlyCard, indetSpinner, latestMsg, comp]);
    const iconSnap = h.bridge.pullSnapshot();
    assert.equal(iconSnap.selectorAudit.toolSpinner.found, true);
    assert.equal(iconSnap.liveTelemetry.activeToolLabel, 'Drive Search');

    // 4. Generic spinner without named container resolves activeToolLabel = null (so UI renders "MCP · Ns")
    const genericSpinner = makeDomEl({
      tagName: 'MAT-SPINNER',
      attrs: { role: 'progressbar', 'aria-label': 'Progress bar' },
      text: '',
      order: 63,
      ancestors: [latestResp],
    });
    latestResp.children = [genericSpinner, latestMsg];
    h.setNodes([userQ, latestResp, genericSpinner, latestMsg, comp]);
    const genericSnap = h.bridge.pullSnapshot();
    assert.equal(genericSnap.liveTelemetry.activity, 'calling_tool');
    assert.equal(genericSnap.liveTelemetry.activeToolLabel, null);

    // 5a. Back-to-back tool gap with UNCHANGED prose (> quiescenceMs old) must still hold calling_tool via refreshed lastObservedChangedAt
    // First establish lastObservedText = 'Checking workspace...' before tool starts
    latestResp.children = [latestMsg];
    latestMsg.textContent = 'Checking workspace...';
    h.setNodes([userQ, latestResp, latestMsg, comp]);
    h.bridge.setConfig({ quiescenceMs: 500, heartbeatMs: 500, telemetryTickMs: 120 });
    h.triggerMutation();
    await new Promise((r) => setTimeout(r, 650));

    // Now start active tool while prose stays unchanged, and advance fakeNow > quiescenceMs (2000ms)
    latestResp.children = [activeCard, latestMsg];
    h.setNodes([userQ, latestResp, activeCard, innerSpinner, latestMsg, comp]);
    h.triggerMutation();
    await new Promise((r) => setTimeout(r, 650));
    fakeNow += 2000;
    h.bridge.pullSnapshot();

    // Drop spinner while prose stays unchanged -> streaming->idle transition refreshes lastObservedChangedAt and holds calling_tool
    latestResp.children = [latestMsg];
    h.setNodes([userQ, latestResp, latestMsg, comp]);
    fakeNow += 300;
    h.triggerMutation();
    await new Promise((r) => setTimeout(r, 650));
    const unchangedProseGap = h.bridge.pullSnapshot();
    assert.equal(unchangedProseGap.liveTelemetry.activity, 'calling_tool');
    assert.equal(unchangedProseGap.liveTelemetry.activeToolLabel, 'Agy Orchestrator');

    // Let turn settle -> must emit turn_settled with activity === 'idle'
    const beforeSettledCount = h.emittedEvents.length;
    fakeNow += 700;
    await new Promise((r) => setTimeout(r, 650));
    const settledEv = h.emittedEvents.slice(beforeSettledCount).find((e) => e.ev === 'turn_settled');
    assert.ok(settledEv, 'turn_settled must fire after quiescence');
    assert.equal(settledEv.payload.liveTelemetry.activity, 'idle');
    assert.equal(h.bridge.pullSnapshot().liveTelemetry.activity, 'idle');

    // 5b. Question arriving immediately clears tool hold (including telemetry_tick)
    latestResp.children = [activeCard, latestMsg];
    latestMsg.textContent = 'Running next check';
    h.setNodes([userQ, latestResp, activeCard, innerSpinner, latestMsg, comp]);
    h.triggerMutation();
    await new Promise((r) => setTimeout(r, 650));
    const tickStart = h.emittedEvents.length;
    latestResp.children = [latestMsg];
    latestMsg.textContent = 'Qual porta devo usar para iniciar o servidor?';
    h.setNodes([userQ, latestResp, latestMsg, comp]);
    fakeNow += 200;
    h.triggerMutation();
    await new Promise((r) => setTimeout(r, 650));
    const qTicks = h.emittedEvents.slice(tickStart).filter((e) => e.ev === 'telemetry_tick');
    assert.ok(
      qTicks.every((e) => e.payload.liveTelemetry.activity !== 'calling_tool'),
      'telemetry_tick must not report calling_tool once pendingQuestion is detected',
    );
    assert.equal(h.bridge.pullSnapshot().liveTelemetry.activity, 'awaiting_question');

    // 5c. Error banner and decision card immediately clear hold; empty-text hold expiry emits terminal idle telemetry_tick
    latestResp.children = [activeCard];
    latestMsg.textContent = '';
    h.setNodes([userQ, latestResp, activeCard, innerSpinner, comp]);
    h.triggerMutation();
    await new Promise((r) => setTimeout(r, 650));
    const emptyGapStart = h.emittedEvents.length;
    latestResp.children = [];
    h.setNodes([userQ, latestResp, comp]);
    fakeNow += 2200;
    h.triggerMutation();
    await new Promise((r) => setTimeout(r, 650));
    const terminalTick = h.emittedEvents
      .slice(emptyGapStart)
      .reverse()
      .find((e) => e.ev === 'telemetry_tick' && e.payload.isStreaming === false);
    assert.ok(terminalTick, 'Empty-text hold expiry must emit terminal idle telemetry_tick');
    assert.equal(terminalTick.payload.liveTelemetry.activity, 'idle');

    // Error banner and decision card clear hold immediately
    latestResp.children = [activeCard];
    h.setNodes([userQ, latestResp, activeCard, innerSpinner, comp]);
    h.bridge.pullSnapshot();
    const decisionCardEl = makeDomEl({
      tagName: 'CONFIRMATION-CARD',
      text: 'Choose an option',
      order: 200,
      ancestors: [latestResp],
    });
    const decisionOpt1 = makeDomEl({
      tagName: 'BUTTON',
      attrs: { role: 'radio' },
      text: 'Option A',
      order: 201,
      ancestors: [decisionCardEl, latestResp],
    });
    const decisionOpt2 = makeDomEl({
      tagName: 'BUTTON',
      attrs: { role: 'radio' },
      text: 'Option B',
      order: 202,
      ancestors: [decisionCardEl, latestResp],
    });
    decisionCardEl.children.push(decisionOpt1, decisionOpt2);
    latestResp.children = [decisionCardEl];
    h.setNodes([userQ, latestResp, decisionCardEl, decisionOpt1, decisionOpt2, comp]);
    assert.equal(h.bridge.pullSnapshot().liveTelemetry.activity, 'awaiting_decision');

    latestResp.children = [activeCard];
    h.setNodes([userQ, latestResp, activeCard, innerSpinner, comp]);
    h.bridge.pullSnapshot();
    const errBanner = makeDomEl({
      tagName: 'DIV',
      attrs: { role: 'alert' },
      text: 'Something went wrong. Rate limit exceeded.',
      order: 400,
    });
    latestResp.children = [];
    h.setNodes([userQ, latestResp, errBanner, comp]);
    assert.equal(h.bridge.pullSnapshot().liveTelemetry.activity, 'error');
  } finally {
    h.cleanup();
  }
});

test('17. Phase 1 CPU diet: shadowRootCache 10s TTL + TreeWalker + smart MutationObserver invalidation + adaptive idle heartbeat + checkVisibility fast-path', () => {
  const bridgeSrc = fs.readFileSync(BRIDGE_PATH, 'utf8');
  let fakeNow = 100_000;
  const DateProxy = class extends Date {
    static now() {
      return fakeNow;
    }
  };

  let walkerCalls = 0;
  let wildcardQueries = 0;
  let computedStyleCalls = 0;
  let checkVisibilityCalls = 0;
  const intervalCalls = [];
  let currentHeartbeatFn = null;
  const observerCbs = [];
  const emitted = [];

  const comp = makeDomEl({
    tagName: 'DIV',
    attrs: { contenteditable: 'true', role: 'textbox', class: 'ql-editor' },
    order: 10,
  });
  comp.checkVisibility = () => {
    checkVisibilityCalls += 1;
    return true;
  };
  const sendBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Send message' },
    order: 11,
  });
  sendBtn.checkVisibility = () => {
    checkVisibilityCalls += 1;
    return true;
  };
  const customHost = makeDomEl({ tagName: 'CUSTOM-PANEL', order: 20 });
  makeShadowRoot(customHost, []);

  const bodyEl = makeDomEl({ tagName: 'BODY', children: [comp, sendBtn, customHost], order: 1 });
  const docEl = makeDomEl({ tagName: 'HTML', children: [bodyEl], order: 0 });
  docEl.clientWidth = 1280;
  docEl.clientHeight = 800;

  const allDomNodes = [comp, sendBtn, customHost];
  const doc = {
    hidden: false,
    title: 'Gemini',
    hasFocus: () => true,
    documentElement: docEl,
    body: bodyEl,
    createTreeWalker(rootNode) {
      walkerCalls += 1;
      const list = rootNode === bodyEl ? [comp, sendBtn, customHost] : [];
      let idx = 0;
      return {
        nextNode() {
          return idx < list.length ? list[idx++] : null;
        },
      };
    },
    querySelectorAll(sel) {
      if (sel === '*') wildcardQueries += 1;
      return allDomNodes.filter((n) => matchesSel(n, sel));
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const sandbox = {
    console,
    Date: DateProxy,
    URL,
    Node: NodeConst,
    NodeFilter: { SHOW_ELEMENT: 1 },
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => {
      computedStyleCalls += 1;
      return { display: 'block', visibility: 'visible' };
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn, ms) => {
      intervalCalls.push(ms);
      currentHeartbeatFn = fn;
      return intervalCalls.length;
    },
    clearInterval: () => {},
    addEventListener() {},
    removeEventListener() {},
    MutationObserver: class {
      constructor(cb) {
        this._cb = cb;
      }
      observe() {
        observerCbs.push(this._cb);
      }
      disconnect() {}
    },
    document: doc,
    location: {
      href: 'https://gemini.google.com/app/chat_cpu_diet',
      pathname: '/app/chat_cpu_diet',
      hostname: 'gemini.google.com',
    },
    __AGY_WEBVIEW_LABEL__: 'gemini-cpu',
    __AGY_DESKTOP_EMIT__: (event, payload) => emitted.push({ event, payload }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;

  vm.runInContext(bridgeSrc, vm.createContext(sandbox));
  const bridge = sandbox.__AGY_GEMINI_BRIDGE__;

  // 1. TreeWalker used (never querySelectorAll('*')) and checkVisibility fast-path avoided getComputedStyle
  assert.equal(wildcardQueries, 0, 'collectOpenShadowRoots must use TreeWalker, never querySelectorAll("*")');
  assert.ok(walkerCalls >= 1, 'TreeWalker should run on initial snapshot');
  assert.ok(checkVisibilityCalls > 0, 'el.checkVisibility fast-path should be exercised');
  assert.equal(computedStyleCalls, 0, 'getComputedStyle must not be called when checkVisibility is available');
  assert.equal(intervalCalls[0], 5000, 'initial heartbeat interval must be 5000ms');

  // 2. Idle heartbeats preserve shadowRootCache within 10s TTL (no extra TreeWalker scans!)
  const walkersAfterBoot = walkerCalls;
  fakeNow += 5000;
  currentHeartbeatFn();
  assert.equal(walkerCalls, walkersAfterBoot, 'idle heartbeat within 10s must reuse shadowRootCache');
  const hbCount1 = emitted.filter((e) => e.event === 'heartbeat').length;
  assert.equal(hbCount1, 1, 'first idle heartbeat emits once');

  // Second consecutive identical idle heartbeat adapts interval to 20000ms and suppresses duplicate IPC
  fakeNow += 4000;
  currentHeartbeatFn();
  assert.equal(walkerCalls, walkersAfterBoot, 'second idle heartbeat within 10s must still reuse shadowRootCache');
  assert.equal(intervalCalls[intervalCalls.length - 1], 20000, 'adaptive heartbeat must slow to 20000ms after 2 idle ticks');
  assert.equal(
    emitted.filter((e) => e.event === 'heartbeat').length,
    1,
    'identical consecutive idle heartbeat within 60s must be suppressed',
  );

  // 3. Keepalive emits again after 60s even if unchanged
  fakeNow += 61000;
  currentHeartbeatFn();
  assert.equal(
    emitted.filter((e) => e.event === 'heartbeat').length,
    2,
    'keepalive heartbeat must emit after 60s',
  );

  // 4. Plain non-custom-element MutationRecord snaps heartbeat back to 5000ms WITHOUT invalidating shadowRootCache
  const walkersBeforePlainMut = walkerCalls;
  const plainSpan = makeDomEl({ tagName: 'SPAN', text: 'hi' });
  for (const cb of observerCbs) {
    cb([{ type: 'childList', addedNodes: [plainSpan], removedNodes: [] }]);
  }
  assert.equal(intervalCalls[intervalCalls.length - 1], 5000, 'DOM mutation must snap heartbeat back to 5000ms');
  fakeNow += 1000;
  currentHeartbeatFn();
  assert.equal(walkerCalls, walkersBeforePlainMut, 'plain <span> mutation must NOT invalidate shadowRootCache');

  // 5. Custom element mutation invalidates shadowRootCache immediately
  const customAdded = makeDomEl({ tagName: 'X-NEW-WIDGET' });
  for (const cb of observerCbs) {
    cb([{ type: 'childList', addedNodes: [customAdded], removedNodes: [] }]);
  }
  fakeNow += 1000;
  currentHeartbeatFn();
  assert.ok(walkerCalls > walkersBeforePlainMut, 'custom-element mutation must invalidate shadowRootCache');

  // 6. Explicit setConfig({ heartbeatMs }) override is honored and never overridden by adaptive slowdown
  bridge.setConfig({ heartbeatMs: 1200 });
  assert.equal(intervalCalls[intervalCalls.length - 1], 1200);
  fakeNow += 1200;
  currentHeartbeatFn();
  fakeNow += 1200;
  currentHeartbeatFn();
  assert.equal(
    intervalCalls[intervalCalls.length - 1],
    1200,
    'explicit setConfig({ heartbeatMs }) must never be overridden by adaptive 20000ms',
  );

  // 7. Budget overflow (>32 plain children wrapping a deep custom element) fails safe and invalidates shadowRootCache
  const walkersBeforeDeep = walkerCalls;
  const bigContainer = makeDomEl({ tagName: 'DIV' });
  for (let i = 0; i < 40; i++) {
    bigContainer.children.push(makeDomEl({ tagName: 'SPAN', text: `n${i}` }));
  }
  for (const cb of observerCbs) {
    cb([{ type: 'childList', addedNodes: [bigContainer], removedNodes: [] }]);
  }
  fakeNow += 500;
  currentHeartbeatFn();
  assert.ok(
    walkerCalls > walkersBeforeDeep,
    'subtree exceeding 32-node inspection budget must fail-safe invalidate shadowRootCache',
  );

  // 8. checkVisibility fast-path still rejects 0x0 collapsed boxes in positive viewports
  const zeroBoxStop = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Stop response' },
    rect: { width: 0, height: 0, bottom: 0 },
    order: 99,
  });
  zeroBoxStop.checkVisibility = () => true;
  allDomNodes.push(zeroBoxStop);
  assert.equal(
    bridge.logic.auditSelectors().stopButton.found,
    false,
    'checkVisibility fast-path must reject 0x0 collapsed buttons in positive viewport',
  );

  bridge.teardown();
});

test('18. colab_dom_bridge.js Phase 1 CPU diet: TreeWalker + 10s shadowRootCache + checkVisibility 0x0 rejection', () => {
  const colabPath = path.resolve(import.meta.dirname, '..', 'desktop', 'shared', 'colab_dom_bridge.js');
  const colabSrc = fs.readFileSync(colabPath, 'utf8');
  let fakeNow = 50_000;
  const DateProxy = class extends Date {
    static now() {
      return fakeNow;
    }
  };
  let walkerCalls = 0;
  let wildcardQueries = 0;
  let checkVisCalls = 0;
  let computedStyleCalls = 0;
  const obsCbs = [];

  const collapsedRunBtn = makeDomEl({
    tagName: 'COLAB-RUN-BUTTON',
    attrs: { executing: '' },
    rect: { width: 0, height: 0, bottom: 0 },
  });
  collapsedRunBtn.checkVisibility = () => {
    checkVisCalls += 1;
    return true;
  };
  const visibleRunBtn = makeDomEl({
    tagName: 'COLAB-RUN-BUTTON',
    attrs: { executing: '' },
    rect: { width: 24, height: 24, bottom: 100 },
  });
  visibleRunBtn.checkVisibility = () => {
    checkVisCalls += 1;
    return true;
  };
  let activeShadowBtn = collapsedRunBtn;
  const hostEl = makeDomEl({ tagName: 'COLAB-CELL' });
  hostEl.shadowRoot = {
    querySelectorAll(sel) {
      if (sel === 'colab-run-button[executing]') return [activeShadowBtn];
      return [];
    },
    querySelector() {
      return null;
    },
  };
  const bodyEl = makeDomEl({ tagName: 'BODY', children: [hostEl] });
  const docEl = makeDomEl({ tagName: 'HTML', children: [bodyEl] });
  docEl.clientWidth = 1280;
  docEl.clientHeight = 800;

  const doc = {
    title: 'Train.ipynb - Colab',
    readyState: 'complete',
    hidden: false,
    documentElement: docEl,
    body: bodyEl,
    createTreeWalker(rootNode) {
      walkerCalls += 1;
      const list = rootNode === bodyEl ? [hostEl] : [];
      let i = 0;
      return {
        nextNode() {
          return i < list.length ? list[i++] : null;
        },
      };
    },
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === '*') wildcardQueries += 1;
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const sandbox = {
    URL,
    JSON,
    String,
    Array,
    Set,
    RegExp,
    Promise,
    Date: DateProxy,
    NodeFilter: { SHOW_ELEMENT: 1 },
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => {
      computedStyleCalls += 1;
      return { display: 'block', visibility: 'visible' };
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: class {
      constructor(cb) {
        this._cb = cb;
      }
      observe() {
        obsCbs.push(this._cb);
      }
      disconnect() {}
    },
    location: {
      href: 'https://colab.research.google.com/drive/1AbCdEfGhIjKlMnOpQr',
      hostname: 'colab.research.google.com',
    },
    document: doc,
    __AGY_WEBVIEW_LABEL__: 'colab-diet',
    __AGY_DESKTOP_EMIT__: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInContext(colabSrc, vm.createContext(sandbox));
  const bridge = sandbox.__AGY_COLAB_BRIDGE__;

  // 1. Collapsed 0x0 button rejected even when checkVisibility returns true, without getComputedStyle or querySelectorAll('*')
  assert.equal(wildcardQueries, 0);
  const initialWalkers = walkerCalls;
  assert.ok(initialWalkers >= 1, 'TreeWalker must scan document and discovered shadow roots');
  assert.ok(checkVisCalls > 0);
  assert.equal(computedStyleCalls, 0);
  assert.equal(bridge.inspectColabDomState().isExecuting, false);

  // 2. Second inspection within 10s TTL reuses shadowRootCache (no extra TreeWalker scan)
  activeShadowBtn = visibleRunBtn;
  fakeNow += 5000;
  assert.equal(bridge.inspectColabDomState().isExecuting, true);
  assert.equal(walkerCalls, initialWalkers, 'colab shadowRootCache must persist within 10s TTL');

  // 3. Plain non-custom element mutation does not bust cache; custom element mutation does
  for (const cb of obsCbs) {
    cb([{ type: 'childList', addedNodes: [makeDomEl({ tagName: 'DIV' })], removedNodes: [] }]);
  }
  bridge.inspectColabDomState();
  assert.equal(walkerCalls, initialWalkers);

  for (const cb of obsCbs) {
    cb([{ type: 'childList', addedNodes: [makeDomEl({ tagName: 'COLAB-NEW-CELL' })], removedNodes: [] }]);
  }
  bridge.inspectColabDomState();
  assert.ok(walkerCalls > initialWalkers, 'custom-element mutation must invalidate colab shadowRootCache');

  bridge.teardown();
});



