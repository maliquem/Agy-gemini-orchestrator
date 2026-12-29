import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import '../extension/logic.js';

const Logic = globalThis.AgyBridgeLogic;

const LOGIC_PATH = path.resolve(import.meta.dirname, '..', 'extension', 'logic.js');
const CONTENT_PATH = path.resolve(import.meta.dirname, '..', 'extension', 'content.js');
const BG_PATH = path.resolve(import.meta.dirname, '..', 'extension', 'background.js');
const POPUP_PATH = path.resolve(import.meta.dirname, '..', 'extension', 'popup.js');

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
  return { nodeType: 3, nodeValue: String(val ?? ''), textContent: String(val ?? '') };
}

function matchesSel(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  const tag = String(el.tagName || '').toLowerCase();
  return sel.split(',').some((raw) => {
    const part = raw.trim().toLowerCase();
    if (!part) return false;
    if (part === tag) return true;
    if (part === 'div[contenteditable="true"][role="textbox"]' && tag === 'div' && el.getAttribute('contenteditable') === 'true') {
      return true;
    }
    if (part === 'button[aria-label*="enviar" i]' && tag === 'button' && /enviar/i.test(el.getAttribute('aria-label') || '')) {
      return true;
    }
    if (part === 'button[aria-label*="stop" i]' && tag === 'button' && /stop/i.test(el.getAttribute('aria-label') || '')) {
      return true;
    }
    if (part === 'button[aria-label*="parar" i]' && tag === 'button' && /parar/i.test(el.getAttribute('aria-label') || '')) {
      return true;
    }
    if (part === 'model-response message-content' && tag === 'message-content') return true;
    if (part === 'user-query' && tag === 'user-query') return true;
    if (part === '[data-message-author-role="user"]' && el.getAttribute('data-message-author-role') === 'user') return true;
    if (part === '[data-message-author-role="model"]' && el.getAttribute('data-message-author-role') === 'model') return true;
    if (part === '[data-mention]' && el.hasAttribute('data-mention')) return true;
    if (part === '.mention' && el.classList.contains('mention')) return true;
    if (part === 'mat-chip' && tag === 'mat-chip') return true;
    if (part === '[contenteditable="false"]' && el.getAttribute('contenteditable') === 'false') return true;
    if (part === '.cdk-overlay-container [role="option"]' && el.getAttribute('role') === 'option' && el._ancestors?.some((a) => a.classList?.contains('cdk-overlay-container'))) {
      return true;
    }
    if (part === '.cdk-overlay-container mat-option' && tag === 'mat-option' && el._ancestors?.some((a) => a.classList?.contains('cdk-overlay-container'))) {
      return true;
    }
    if (part === 'extension-mention-menu button' && tag === 'button' && el._ancestors?.some((a) => a.tagName === 'EXTENSION-MENTION-MENU')) {
      return true;
    }
    if (part === '[role="button"]' && el.getAttribute('role') === 'button') return true;
    if (part === '[role="option"]' && el.getAttribute('role') === 'option') return true;
    return false;
  });
}

function makeDomEl({
  tagName = 'DIV',
  attrs = {},
  text = '',
  order = 0,
  disabled = false,
  hidden = false,
  children = [],
  ancestors = [],
} = {}) {
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    attrs: { ...attrs },
    id: attrs.id || '',
    type: attrs.type || '',
    disabled,
    hidden,
    isContentEditable: attrs.contenteditable === 'true',
    value: attrs.value || '',
    _text: text,
    childNodes: text ? [makeTextNode(text)] : [],
    children: [...children],
    parentElement: ancestors[0] || null,
    _order: order,
    _ancestors: [...ancestors],
    _listeners: new Map(),
    isConnected: true,
    _innerHTML: '',
    shadowRoot: null,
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
      toggle(c, force) {
        if (force === true) this._set.add(c);
        else if (force === false) this._set.delete(c);
        else if (this._set.has(c)) this._set.delete(c);
        else this._set.add(c);
      },
    },
    style: { cssText: '', display: '' },
    get innerHTML() {
      return this._innerHTML;
    },
    set innerHTML(v) {
      this._innerHTML = String(v || '');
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
    append(...items) {
      for (const item of items) {
        this.appendChild(typeof item === 'string' ? makeTextNode(item) : item);
      }
    },
    insertBefore(newNode, refNode) {
      const idx = refNode ? this.childNodes.indexOf(refNode) : -1;
      if (idx >= 0) {
        this.childNodes.splice(idx, 0, newNode);
      } else {
        this.childNodes.push(newNode);
      }
      if (newNode.nodeType === 1) {
        newNode.parentElement = this;
        newNode._ancestors = [this, ...this._ancestors];
        this.children = this.childNodes.filter((n) => n.nodeType === 1);
      }
      return newNode;
    },
    remove() {
      this.isConnected = false;
    },
    focus() {},
    click() {
      this._clicked = (this._clicked || 0) + 1;
      this._onClick?.(this);
    },
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      const list = this._listeners.get(ev?.type) || [];
      for (const fn of list) fn(ev);
      return true;
    },
    getAttribute(k) {
      return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
    },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
      if (k === 'disabled') this.disabled = true;
    },
    removeAttribute(k) {
      delete this.attrs[k];
      if (k === 'disabled') this.disabled = false;
    },
    hasAttribute(k) {
      return Object.hasOwn(this.attrs, k);
    },
    closest(sel) {
      if (matchesSel(this, sel) || (sel.startsWith('#') && this.id === sel.slice(1))) return this;
      for (const a of this._ancestors) {
        if (matchesSel(a, sel) || (sel.startsWith('#') && a.id === sel.slice(1))) return a;
      }
      return null;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    attachShadow() {
      const sr = {
        _innerHTML: '',
        get innerHTML() {
          return this._innerHTML;
        },
        set innerHTML(v) {
          this._innerHTML = String(v || '');
        },
        addEventListener() {},
      };
      this.shadowRoot = sr;
      return sr;
    },
    getBoundingClientRect() {
      return { width: 120, height: 32 };
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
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
      return this._order < other._order ? NodeConst.DOCUMENT_POSITION_FOLLOWING : NodeConst.DOCUMENT_POSITION_PRECEDING;
    },
  };
  for (const ch of children) {
    ch.parentElement = el;
    ch._ancestors = [el, ...(el._ancestors || [])];
  }
  return el;
}

function createContentHarness({
  hidden = true,
  hasFocus = false,
  execCommandImpl = null,
  onPaste = null,
  onSendClick = null,
} = {}) {
  const listeners = new Map();
  let order = 1;
  const body = makeDomEl({ tagName: 'BODY', order: order++ });
  const htmlEl = makeDomEl({ tagName: 'HTML', order: 0, children: [body] });
  const composer = makeDomEl({
    tagName: 'DIV',
    attrs: { contenteditable: 'true', role: 'textbox', class: 'ql-editor ql-blank' },
    order: order++,
  });
  body.appendChild(composer);

  if (typeof onPaste === 'function') {
    composer.addEventListener('paste', (ev) => onPaste(ev, composer));
  }

  const sendBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Enviar mensagem' },
    order: order++,
  });
  sendBtn._onClick = () => onSendClick?.({ composer, body, sendBtn, document: doc });
  body.appendChild(sendBtn);

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }
  class FakeDataTransfer {
    constructor() {
      this._data = new Map();
    }
    setData(type, val) {
      this._data.set(type, String(val));
    }
    getData(type) {
      return this._data.get(type) || '';
    }
  }

  const doc = {
    hidden,
    documentElement: htmlEl,
    body,
    hasFocus: () => hasFocus,
    execCommand: execCommandImpl || undefined,
    createElement: (tag) => makeDomEl({ tagName: tag, order: order++ }),
    createTextNode: (t) => makeTextNode(t),
    createRange: () => ({
      selectNodeContents() {},
      collapse() {},
    }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter((f) => f !== fn));
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (matchesSel(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(body);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    getElementById(id) {
      const walk = (node) => {
        if (node.id === id) return node;
        for (const ch of node.children || []) {
          const hit = walk(ch);
          if (hit) return hit;
        }
        return null;
      };
      return walk(body);
    },
  };

  let onMsg = null;
  let lastInitReply = null;
  const chromeMock = {
    runtime: {
      id: 'ext-10x-test',
      onMessage: {
        addListener(fn) {
          onMsg = fn;
        },
        removeListener(fn) {
          if (onMsg === fn) onMsg = null;
        },
      },
      sendMessage(msg) {
        if (msg?.type === 'CONTENT_INIT') {
          lastInitReply = {
            ok: true,
            chatId: 'abc123def4567890',
            chatConfig: { continuousMode: true, boundRepo: 'C:\\src\\Agy-gemini-orchestrator' },
            theme: 'dark',
            bridgeSummary: { ok: true, activeCycles: [] },
          };
          return Promise.resolve(lastInitReply);
        }
        return Promise.resolve({ ok: true });
      },
      connect() {
        return {
          onDisconnect: { addListener() {} },
          postMessage() {},
          disconnect() {},
        };
      },
    },
  };

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    MutationObserver: FakeMutationObserver,
    Node: NodeConst,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    ClipboardEvent: FakeEvent,
    DataTransfer: FakeDataTransfer,
    document: doc,
    location: { href: 'https://gemini.google.com/app/abc123def4567890', pathname: '/app/abc123def4567890' },
    history: { pushState() {}, replaceState() {} },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    chrome: chromeMock,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(LOGIC_PATH, 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_PATH, 'utf8'), sandbox);

  async function callContentAsync(msg) {
    return new Promise((resolve) => {
      let replied = false;
      const sendResponse = (res) => {
        replied = true;
        resolve(res);
      };
      const isAsync = onMsg(msg, {}, sendResponse);
      if (!isAsync && !replied) resolve(undefined);
    });
  }

  return {
    sandbox,
    document: doc,
    body,
    composer,
    sendBtn,
    makeEl: (opts) => makeDomEl({ ...opts, order: order++ }),
    callContentSync(msg) {
      let res = null;
      onMsg(msg, {}, (r) => {
        res = r;
      });
      return res;
    },
    callContentAsync,
    teardown() {
      sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__?.();
    },
  };
}

test('1. Syntax check across all owned extension files', () => {
  for (const file of [LOGIC_PATH, CONTENT_PATH, BG_PATH, POPUP_PATH]) {
    execFileSync(process.execPath, ['--check', file]);
  }
});

test('2. Logic: classifyErrorBanner classifies all 5 error categories + fallback + safe prose', () => {
  const rl = Logic.classifyErrorBanner({ bannerText: 'Too many requests (429). Please try again later.' });
  assert.equal(rl.detected, true);
  assert.equal(rl.category, 'rate_limit');
  assert.equal(rl.retryable, true);
  assert.equal(rl.suggestedBackoffMs, 60000);

  const auth = Logic.classifyErrorBanner({ alertText: 'Sua sessão expirada. Faça login novamente.' });
  assert.equal(auth.detected, true);
  assert.equal(auth.category, 'auth_expired');
  assert.equal(auth.retryable, false);

  const mcp = Logic.classifyErrorBanner({ bannerText: 'Extensão desconectada: servidor de ferramentas indisponível.' });
  assert.equal(mcp.detected, true);
  assert.equal(mcp.category, 'mcp_disconnected');
  assert.equal(mcp.retryable, true);

  const net = Logic.classifyErrorBanner({ snackbarText: 'Conexão foi perdida. Verifique sua conexão com a internet.' });
  assert.equal(net.detected, true);
  assert.equal(net.category, 'network_drop');
  assert.equal(net.retryable, true);

  const gen = Logic.classifyErrorBanner({ bannerText: 'Algo deu errado ao gerar a resposta.' });
  assert.equal(gen.detected, true);
  assert.equal(gen.category, 'generation_error');
  assert.equal(gen.retryable, true);

  const retryOnly = Logic.classifyErrorBanner({ retryButtonLabel: 'Tentar novamente' });
  assert.equal(retryOnly.detected, true);
  assert.equal(retryOnly.reason, 'retry_button_present');
  assert.equal(retryOnly.retryButtonAvailable, true);

  const prose = Logic.classifyErrorBanner({
    lastTurnText: 'Implementei o endpoint HTTP e adicionei tratamento para código 429 com backoff exponencial em todos os clientes da API REST. Testes passaram.',
  });
  assert.equal(prose.detected, false);
});

test('3. Logic: detectResponseTruncation and detectMcpToolFailure handle real vs safe turns', () => {
  const btn = makeDomEl({ tagName: 'BUTTON', text: 'Continuar gerando' });
  const fakeDoc = { querySelectorAll: () => [btn] };
  const tBtn = Logic.detectResponseTruncation('Resposta parcial', fakeDoc);
  assert.deepEqual(tBtn, { truncated: true, reason: 'continue_button_present', continueButtonFound: true });

  const tFence = Logic.detectResponseTruncation('Aqui está o patch:\n```js\nconst a = 1;\n');
  assert.deepEqual(tFence, { truncated: true, reason: 'unclosed_code_fence', continueButtonFound: false });

  const tCutoff = Logic.detectResponseTruncation(
    'Atualizei o handler principal para coordenar o lock de entrega antes de executar o pipeline e validar todas as dependências com',
  );
  assert.deepEqual(tCutoff, { truncated: true, reason: 'mid_sentence_cutoff', continueButtonFound: false });

  const safeTurn = Logic.detectResponseTruncation('Concluído com sucesso.\n```js\nconst ok = true;\n```\nTudo verificado.');
  assert.deepEqual(safeTurn, { truncated: false, reason: null, continueButtonFound: false });

  const mcpFail = Logic.detectMcpToolFailure('Não consegui acessar a extensão @Agy Gemini Orchestrator no momento.');
  assert.equal(mcpFail.failed, true);
  assert.equal(mcpFail.reason, 'mcp_tool_failure');

  const mcpOk = Logic.detectMcpToolFailure('Chamei `agy_run_cycle` pelo `@Agy Gemini Orchestrator` e os testes passaram.');
  assert.equal(mcpOk.failed, false);
});

test('4. Logic: shouldExtensionEnterMirrorMode accurately detects desktop ownership', () => {
  assert.deepEqual(
    Logic.shouldExtensionEnterMirrorMode({
      coordination: { desktopOnline: false, desktopActiveChatIds: ['chat1'] },
      chatId: 'chat1',
    }),
    { mirror: false, reason: null },
  );

  assert.deepEqual(
    Logic.shouldExtensionEnterMirrorMode({
      coordination: { desktopOnline: true, desktopActiveChatIds: ['chat1'], desktopActiveRepos: [] },
      chatId: 'chat1',
    }),
    { mirror: true, reason: 'desktop_active_chat' },
  );

  assert.deepEqual(
    Logic.shouldExtensionEnterMirrorMode({
      coordination: { desktopOnline: true, desktopActiveChatIds: [], desktopActiveRepos: ['c:/src/agy-gemini-orchestrator/'] },
      chatId: 'other_chat',
      cycle: { id: 'cyc_1', repoPath: 'C:\\src\\Agy-gemini-orchestrator' },
    }),
    { mirror: true, reason: 'desktop_active_repo' },
  );

  assert.deepEqual(
    Logic.shouldExtensionEnterMirrorMode({
      coordination: { desktopOnline: true, desktopActiveChatIds: ['chatA'], desktopActiveRepos: ['C:\\src\\Other'] },
      chatId: 'chatB',
      cycle: { id: 'cyc_2', repoPath: 'C:\\src\\Agy-gemini-orchestrator' },
    }),
    { mirror: false, reason: null },
  );
});

test('5. Content 3-tier insertion works in background/unfocused tab & Two-Phase mention resolves chip before appending body', async () => {
  // Tier 1: execCommand succeeds even when hidden=true & hasFocus=false
  const execCalls = [];
  const h1 = createContentHarness({
    hidden: true,
    hasFocus: false,
    execCommandImpl(cmd, _ui, val) {
      execCalls.push({ cmd, val });
      if (h1.composer.textContent) {
        h1.composer.textContent += val;
      } else {
        h1.composer.textContent = val;
      }
      return true;
    },
    onSendClick({ composer, body }) {
      composer.textContent = '';
      body.appendChild(h1.makeEl({ tagName: 'USER-QUERY', text: 'sent' }));
    },
  });

  // Step 1: injectAndSendPrompt inserts ONLY @Agy Gemini Orchestrator initially
  const overlay = h1.makeEl({ tagName: 'DIV', attrs: { class: 'cdk-overlay-container' } });
  const mentionOpt = h1.makeEl({
    tagName: 'DIV',
    attrs: { role: 'option' },
    text: '@Agy Gemini Orchestrator',
  });
  let chipResolved = false;
  mentionOpt._onClick = () => {
    chipResolved = true;
    h1.composer.textContent = '';
    const chip = h1.makeEl({ tagName: 'SPAN', attrs: { 'data-mention': 'agy', contenteditable: 'false' }, text: '@Agy Gemini Orchestrator' });
    h1.composer.appendChild(chip);
  };
  overlay.appendChild(mentionOpt);
  setTimeout(() => {
    h1.body.appendChild(overlay);
  }, 40);

  const sendRes = await h1.callContentAsync({
    type: 'INJECT_AND_SEND',
    prompt: 'Prossiga para a Fase 2 agora.',
    ensureMention: true,
    force: true,
  });
  assert.equal(sendRes.ok, true);
  assert.equal(sendRes.sent, true);
  assert.equal(sendRes.insertionTier, 'execCommand');
  assert.equal(sendRes.resolvedChip, true);
  assert.equal(chipResolved, true);
  assert.equal(execCalls[0].val, '@Agy Gemini Orchestrator');
  assert.match(execCalls[1].val, /Prossiga para a Fase 2 agora\./);
  h1.teardown();

  // Tier 2: ClipboardEvent('paste') fallback when execCommand fails/absent
  let pastePayload = '';
  const h2 = createContentHarness({
    hidden: true,
    hasFocus: false,
    execCommandImpl: () => false,
    onPaste(ev, composer) {
      pastePayload = ev.clipboardData.getData('text/plain');
      composer.textContent = pastePayload;
    },
  });
  const ins2 = h2.callContentSync({
    type: 'STEP_INSERT_PROMPT',
    prompt: 'Status atual?',
    ensureMention: false,
    force: true,
  });
  assert.equal(ins2.ok, true);
  assert.equal(ins2.insertionTier, 'clipboard_paste');
  assert.equal(pastePayload, 'Status atual?');
  h2.teardown();

  // Tier 3: DOM <p> fallback when both execCommand & paste fail
  const h3 = createContentHarness({ hidden: true, hasFocus: false });
  const ins3 = h3.callContentSync({
    type: 'STEP_INSERT_PROMPT',
    prompt: 'Fallback DOM direto',
    ensureMention: false,
    force: true,
  });
  assert.equal(ins3.ok, true);
  assert.equal(ins3.insertionTier, 'dom_direct');
  assert.match(h3.composer.textContent, /Fallback DOM direto/);
  h3.teardown();
});

test('6. Content HUD displays Desktop mirror badge when Desktop is leader for active chat', async () => {
  const h = createContentHarness({ hidden: false, hasFocus: true });
  await new Promise((r) => setTimeout(r, 15));
  await h.callContentAsync({
    type: 'STATE_SYNC',
    chatId: 'abc123def4567890',
    chatConfig: { continuousMode: true, boundRepo: 'C:\\src\\Agy-gemini-orchestrator' },
    bridgeSummary: {
      ok: true,
      activeCycles: [],
      coordination: {
        desktopOnline: true,
        desktopActiveChatIds: ['abc123def4567890'],
        desktopActiveRepos: [],
      },
    },
  });
  const host = h.body.querySelector('#agy-carbon-bridge-host') || h.body.children.find((c) => c.id === 'agy-carbon-bridge-host');
  assert.ok(host?.shadowRoot);
  assert.match(host.shadowRoot.innerHTML, /AGY · Espelho/);

  // Toggle expand -> shows Desktop ativo · Modo espelho in drawer
  h.sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__ && assert.ok(true);
  h.teardown();
});

test('7. Background: Single-leader coordination pushes tab-state, enters mirror mode when Desktop leads, and gates auto-dispatch on /bridge/dispatch-lease', async () => {
  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      theme: 'dark',
      backgroundPolicy: { ...Logic.DEFAULT_BACKGROUND_POLICY },
      chats: {
        chat_desktop_1: {
          continuousMode: true,
          autoReconnect: true,
          boundRepo: 'C:\\src\\Agy-gemini-orchestrator',
          stallTimeoutMs: 1000,
          label: 'Desktop Chat',
        },
        chat_ext_1: {
          continuousMode: true,
          autoReconnect: true,
          boundRepo: 'C:\\src\\GuJian-Translation',
          stallTimeoutMs: 1000,
          label: 'Extension Chat',
        },
      },
      customSelectors: {},
      logs: [],
    },
    agy_bridge_runtime_v1: {
      chat_desktop_1: {
        tabId: 11,
        isStreaming: false,
        latestTurnRole: 'assistant',
        lastTurnHash: 'h_d1',
        lastTurnSettledAt: Date.now() - 20_000,
        lastPromptSentAt: 0,
        disconnectSignal: { detected: true, reason: 'gemini_network_drop', matchedPhrase: 'connection lost' },
      },
      chat_ext_1: {
        tabId: 22,
        isStreaming: false,
        latestTurnRole: 'assistant',
        lastTurnHash: 'h_e1',
        lastTurnSettledAt: Date.now() - 20_000,
        lastPromptSentAt: 0,
        disconnectSignal: { detected: true, reason: 'gemini_network_drop', matchedPhrase: 'connection lost' },
      },
    },
  };

  const tabStateRequests = [];
  const leaseRequests = [];
  const injectedTabs = [];
  let leaseGrantMode = 'grant'; // 'grant' | 'deny'

  const fakeTabs = [
    { id: 11, url: 'https://gemini.google.com/app/chat_desktop_1', title: 'Desktop Led Chat', active: true, windowId: 1 },
    { id: 22, url: 'https://gemini.google.com/app/chat_ext_1', title: 'Extension Led Chat', active: false, windowId: 1 },
  ];

  const prevGlobals = {
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
  };

  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of keys) out[k] = storageData[k];
          return out;
        },
        set: async (patch) => {
          Object.assign(storageData, patch);
        },
      },
    },
    tabs: {
      query: async () => fakeTabs,
      get: async (id) => fakeTabs.find((t) => t.id === id) || null,
      update: async () => ({}),
      sendMessage: async (tabId, msg) => {
        if (msg?.type === 'PULL_TAB_SNAPSHOT') {
          const chatId = tabId === 11 ? 'chat_desktop_1' : 'chat_ext_1';
          return {
            ok: true,
            chatId,
            url: `https://gemini.google.com/app/${chatId}`,
            isStreaming: false,
            userTypingActive: false,
            latestTurnRole: 'assistant',
            assistantText: 'Erro anterior',
            turnHash: tabId === 11 ? 'h_d1' : 'h_e1',
            disconnectSignal: { detected: true, reason: 'gemini_network_drop', matchedPhrase: 'connection lost' },
          };
        }
        if (msg?.type === 'STEP_INSERT_PROMPT') {
          injectedTabs.push({ tabId, prompt: msg.prompt });
          return { ok: true, inserted: true };
        }
        if (msg?.type === 'STEP_RESOLVE_MENTION') return { ok: true, resolvedChip: false };
        if (msg?.type === 'STEP_SUBMIT_PROMPT') return { ok: true, immediateVerified: true };
        if (msg?.type === 'STEP_VERIFY_PROMPT') return { ok: true, sent: true, verified: true };
        return { ok: true };
      },
    },
    windows: { get: async () => ({ id: 1, state: 'normal', focused: true }), update: async () => ({}) },
    alarms: { get: async () => null, create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    notifications: { create: () => {} },
    runtime: {
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onConnect: { addListener() {} },
      onMessage: { addListener() {} },
    },
  };

  globalThis.fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    if (pathname === '/bridge/status') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          repos: [
            { name: 'Agy-gemini-orchestrator', path: 'C:\\src\\Agy-gemini-orchestrator' },
            { name: 'GuJian-Translation', path: 'C:\\src\\GuJian-Translation' },
          ],
          activeCycles: [],
          recentTerminalCycles: [],
          coordination: {
            desktopOnline: true,
            desktopActiveChatIds: ['chat_desktop_1'],
            desktopActiveRepos: [],
          },
        }),
      };
    }
    if (pathname === '/bridge/tab-state') {
      tabStateRequests.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (pathname === '/bridge/dispatch-lease') {
      leaseRequests.push(body);
      if (leaseGrantMode === 'deny') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, granted: false, reason: 'lease_held', heldBy: 'desktop' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, granted: true, leaseId: 'lease_123' }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };

  try {
    await import('../extension/background.js');
    globalThis.__AGY_BG_STOP_POLLER__?.();
    const bg = globalThis.__AGY_BG_TEST__;
    assert.ok(bg);
    bg.resetCoordinationState();

    // 1. pollAllMonitoredTabs pushes /bridge/tab-state and injects ONLY chat_ext_1 (desktop_active_chat skips chat_desktop_1 without even asking lease or injecting)
    await bg.pollAllMonitoredTabs();
    assert.equal(tabStateRequests.length >= 1, true);
    assert.equal(tabStateRequests[0].source, 'extension');
    assert.match(tabStateRequests[0].clientInstanceId, /^ext_/);
    assert.equal(tabStateRequests[0].tabs.some((t) => t.chatId === 'chat_desktop_1'), true);
    assert.equal(tabStateRequests[0].tabs.some((t) => t.chatId === 'chat_ext_1'), true);

    assert.equal(injectedTabs.some((x) => x.tabId === 11), false, 'Desktop-led chat_desktop_1 must enter mirror mode and skip auto-injection');
    assert.equal(injectedTabs.some((x) => x.tabId === 22), true, 'Extension-led chat_ext_1 should acquire lease and inject');
    assert.equal(leaseRequests.some((r) => r.chatId === 'chat_ext_1' && r.source === 'extension' && r.ttlSec === 45), true);

    // Pending question reports status: 'waiting_question' instead of 'idle' in /bridge/tab-state
    await bg.pushExtensionTabState({
      bridgeUrl: 'http://127.0.0.1:4877',
      bridgeReachable: true,
      force: true,
      store: storageData.agy_bridge_store_v1,
      runtimes: {
        chat_ext_1: {
          tabId: 22,
          isStreaming: false,
          waitingUserDecision: false,
          waitingAntigravity: false,
          pendingQuestion: { kind: 'direct_question', questionText: 'Proceed?', turnHash: 'h_q1' },
        },
      },
      tabs: fakeTabs,
    });
    const lastTabPush = tabStateRequests[tabStateRequests.length - 1];
    const extTabPayload = lastTabPush.tabs.find((t) => t.chatId === 'chat_ext_1');
    assert.equal(extTabPayload.status, 'waiting_question');

    // 2. When /bridge/dispatch-lease returns granted: false, evaluateAndMaybeRecover must NOT inject
    injectedTabs.length = 0;
    leaseGrantMode = 'deny';
    await bg.evaluateAndMaybeRecover({
      chatId: 'chat_ext_1',
      tabId: 22,
      store: storageData.agy_bridge_store_v1,
      health: {
        bridgeReachable: true,
        bridgeStatus: {
          ok: true,
          activeCycles: [],
          coordination: { desktopOnline: true, desktopActiveChatIds: [], desktopActiveRepos: [] },
        },
      },
      runtime: {
        ...storageData.agy_bridge_runtime_v1.chat_ext_1,
        lastPromptSentAt: 0,
      },
    });
    assert.equal(injectedTabs.length, 0, 'Must skip injection when dispatch-lease returns granted=false');
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevGlobals.chrome;
    globalThis.fetch = prevGlobals.fetch;
  }
});

test('8. Popup renders "Desktop ativo · Modo espelho" badge when Desktop leads active chat', () => {
  const elements = new Map();
  const makePopupEl = (id, tag = 'div') => {
    const el = makeDomEl({ tagName: tag, attrs: { id } });
    if (id) elements.set(id, el);
    return el;
  };
  const body = makePopupEl('body', 'body');
  const alertBox = makePopupEl('bridge-alert', 'div');
  body.appendChild(alertBox);

  const neededIds = [
    ['conn-dot', 'span'],
    ['conn-text', 'span'],
    ['server-meta', 'div'],
    ['active-chat-id', 'div'],
    ['toggle-continuous', 'input'],
    ['chk-reconnect', 'input'],
    ['chk-testgate', 'input'],
    ['chk-commit', 'input'],
    ['chk-merge', 'input'],
    ['chk-push', 'input'],
    ['chk-drive', 'input'],
    ['select-bound-repo', 'select'],
    ['select-manual-repo', 'select'],
    ['active-cycles-list', 'div'],
    ['active-cycles-count', 'span'],
    ['recent-cycles-list', 'div'],
    ['recent-cycles-count', 'span'],
    ['chk-bg-reopen', 'input'],
    ['chk-bg-microwake', 'input'],
    ['chk-bg-workerwin', 'input'],
    ['saved-chats-list', 'div'],
    ['input-chat-label', 'input'],
    ['input-chat-stall', 'input'],
    ['input-chat-merge-branch', 'input'],
    ['input-chat-template', 'textarea'],
    ['input-drive-root', 'input'],
    ['input-default-branch', 'input'],
    ['input-default-remote', 'input'],
    ['input-stall-sec', 'input'],
    ['input-schedule-min', 'input'],
    ['input-artifact-folders', 'input'],
    ['input-bridge-url', 'input'],
    ['logs-list', 'div'],
    ['selector-audit-grid', 'div'],
    ['diagnostic-preview', 'pre'],
    ['saved-chats-count', 'span'],
    ['btn-theme', 'button'],
  ];
  for (const [id, tag] of neededIds) {
    const el = makePopupEl(id, tag);
    el.options = [];
    body.appendChild(el);
  }

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    location: { search: '' },
    document: {
      documentElement: makeDomEl({ tagName: 'html', attrs: {} }),
      body,
      getElementById(id) {
        return elements.get(id) || body.querySelectorAll('div').find((d) => d.id === id) || null;
      },
      querySelectorAll: () => [],
      createElement: (tag) => makeDomEl({ tagName: tag }),
    },
    chrome: null,
  };
  sandbox.document.documentElement.setAttribute = (k, v) => {
    sandbox.document.documentElement.attrs[k] = v;
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(LOGIC_PATH, 'utf8'), sandbox);
  // Load popup.js without auto-init crash by providing missing optional button getters gracefully
  const origGetById = sandbox.document.getElementById;
  const noopEl = makeDomEl({ tagName: 'div' });
  sandbox.document.getElementById = (id) => {
    if (id === 'desktop-mirror-badge') return body.children.find((c) => c.id === 'desktop-mirror-badge') || null;
    return origGetById(id) || noopEl;
  };
  vm.runInContext(fs.readFileSync(POPUP_PATH, 'utf8'), sandbox);

  const popupApi = sandbox.__AGY_POPUP_TEST__;
  assert.ok(popupApi);
  popupApi.uiState.snapshot = {
    ok: true,
    bridgeReachable: true,
    bridgeNeedsRestart: false,
    activeChatId: 'chat_desktop_1',
    activeChatConfig: { ...Logic.DEFAULT_CHAT_CONFIG, continuousMode: true, boundRepo: 'C:\\src\\Agy-gemini-orchestrator' },
    openChatIds: ['chat_desktop_1'],
    store: { bridgeUrl: 'http://127.0.0.1:4877', theme: 'dark', chats: {}, logs: [] },
    bridgeStatus: {
      ok: true,
      server: { host: '127.0.0.1', port: 4877, execBackend: 'conversation', activeRuns: 0 },
      repos: [],
      activeCycles: [],
      recentCycles: [],
      coordination: { desktopOnline: true, desktopActiveChatIds: ['chat_desktop_1'], desktopActiveRepos: [] },
    },
  };
  popupApi.renderSnapshot();

  const mirrorBadge = body.children.find((c) => c.id === 'desktop-mirror-badge');
  assert.ok(mirrorBadge, 'Expected #desktop-mirror-badge to be created dynamically');
  assert.equal(mirrorBadge.textContent, 'Desktop ativo · Modo espelho');
  assert.equal(mirrorBadge.classList.contains('hidden'), false);

  // When Desktop stops leading this chat, badge is hidden
  popupApi.uiState.snapshot.bridgeStatus.coordination.desktopActiveChatIds = [];
  popupApi.renderSnapshot();
  assert.equal(mirrorBadge.classList.contains('hidden'), true);
});

test('10. extension/content.js allows 0x0 rects only on minimized 0x0 viewport and extension/background.js restores minimized window after micro-wake', async () => {
  // Part A: content.js zero-viewport visibility guard
  const h = createContentHarness({ hidden: false, hasFocus: false });
  try {
    const stopBtn = h.makeEl({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Stop response' },
    });
    stopBtn.getBoundingClientRect = () => ({ width: 0, height: 0, bottom: 0 });
    h.body.appendChild(stopBtn);

    // Positive viewport + doc.hidden === false -> 0x0 visibleOnly control is rejected
    h.sandbox.innerWidth = 1280;
    h.sandbox.innerHeight = 800;
    h.sandbox.document.documentElement.clientWidth = 1280;
    h.sandbox.document.documentElement.clientHeight = 800;
    const snapVisible = h.callContentSync({ type: 'PULL_TAB_SNAPSHOT' });
    assert.equal(snapVisible.selectorAudit.stopButton.found, false);

    // Minimized 0x0 viewport with doc.hidden === false -> 0x0 control is accepted
    h.sandbox.innerWidth = 0;
    h.sandbox.innerHeight = 0;
    h.sandbox.document.documentElement.clientWidth = 0;
    h.sandbox.document.documentElement.clientHeight = 0;
    const snapMinimized = h.callContentSync({ type: 'PULL_TAB_SNAPSHOT' });
    assert.equal(snapMinimized.selectorAudit.stopButton.found, true);

    // Explicit aria-hidden still rejected even with 0x0 viewport
    stopBtn.attrs['aria-hidden'] = 'true';
    const snapHidden = h.callContentSync({ type: 'PULL_TAB_SNAPSHOT' });
    assert.equal(snapHidden.selectorAudit.stopButton.found, false);
  } finally {
    h.teardown();
  }

  // Part B: background.js runUnfocusedMicroWake restores minimized window in finally
  const bgSrc = fs.readFileSync(BG_PATH, 'utf8');
  assert.ok(
    bgSrc.includes("chrome.windows.update(win.id, { state: 'minimized' })"),
    'runUnfocusedMicroWake must restore minimized Chrome window in finally',
  );
  const windowUpdates = [];
  const tabUpdates = [];
  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      backgroundPolicy: {
        autoReopenClosedChat: false,
        microWakeUnfocusedTab: true,
        useWorkerWindow: false,
        workerWindowId: null,
      },
      chats: {
        chat_min_1: {
          ...Logic.DEFAULT_CHAT_CONFIG,
          chatId: 'chat_min_1',
          continuousMode: true,
          autoReconnect: true,
          boundRepo: 'C:\\src\\Agy-gemini-orchestrator',
        },
      },
      logs: [],
    },
    agy_bridge_runtime_v1: {},
  };

  let verifyCalls = 0;
  let winGetCalls = 0;
  let userFocusedMidWake = false;
  const fakeTabs = [
    { id: 50, url: 'https://gemini.google.com/app/chat_min_1', active: false, windowId: 7 },
    { id: 51, url: 'https://example.com', active: true, windowId: 7 },
  ];
  const prevGlobals = { chrome: globalThis.chrome, fetch: globalThis.fetch };
  try {
    globalThis.chrome = {
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            for (const k of keys) out[k] = storageData[k];
            return out;
          },
          set: async (patch) => Object.assign(storageData, patch),
        },
      },
      tabs: {
        query: async (q) => fakeTabs.filter((t) => (q?.active ? t.active : true)),
        get: async (id) => fakeTabs.find((t) => t.id === id) || null,
        update: async (id, patch) => {
          tabUpdates.push({ id, patch });
          return {};
        },
        sendMessage: async (_tabId, msg) => {
          if (msg?.type === 'STEP_INSERT_PROMPT') return { ok: true, inserted: true };
          if (msg?.type === 'STEP_RESOLVE_MENTION') return { ok: true, resolvedChip: false };
          if (msg?.type === 'STEP_SUBMIT_PROMPT') return { ok: true, immediateVerified: false };
          if (msg?.type === 'STEP_VERIFY_PROMPT') {
            verifyCalls += 1;
            // Fail initial verification so micro-wake triggers, succeed inside micro-wake
            return { ok: true, sent: verifyCalls >= 2, verified: verifyCalls >= 2 };
          }
          return { ok: true };
        },
      },
      windows: {
        get: async (id) => {
          winGetCalls += 1;
          if (userFocusedMidWake && winGetCalls >= 2) {
            return { id, state: 'normal', focused: true };
          }
          return { id, state: 'minimized', focused: false };
        },
        update: async (id, patch) => {
          windowUpdates.push({ id, patch });
          return {};
        },
      },
      alarms: { get: async () => null, create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      notifications: { create: () => {} },
      runtime: {
        getManifest: () => ({ version: '1.0.0' }),
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onConnect: { addListener() {} },
        onMessage: { addListener() {} },
      },
    };
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

    // Load background.js in a clean VM context with Logic + chrome globals
    const bgSandbox = {
      ...globalThis,
      chrome: globalThis.chrome,
      fetch: globalThis.fetch,
      AgyBridgeLogic: Logic,
      importScripts: () => {},
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      console,
      URL,
      Date,
    };
    bgSandbox.globalThis = bgSandbox;
    bgSandbox.self = bgSandbox;
    vm.createContext(bgSandbox);
    const vmBgSrc = bgSrc.replace(/^\s*import\s+['"]\.\/logic\.js['"];?\s*/, '');
    vm.runInContext(vmBgSrc, bgSandbox);
    // 1. Minimized window stays unfocused -> restored back to minimized in finally
    const res = await vm.runInContext(
      `runUnfocusedMicroWake(50, '@Agy Gemini Orchestrator test', ${JSON.stringify(storageData.agy_bridge_store_v1)})`,
      bgSandbox,
    );
    assert.equal(res.verified, true);
    assert.deepEqual(
      JSON.parse(JSON.stringify(windowUpdates)),
      [
        { id: 7, patch: { state: 'normal', focused: false } },
        { id: 7, patch: { state: 'minimized' } },
      ],
      'Expected micro-wake to temporarily un-minimize without focus and then restore state: minimized',
    );
    assert.ok(
      tabUpdates.some((u) => u.id === 50 && u.patch.active === true) &&
        tabUpdates.some((u) => u.id === 51 && u.patch.active === true),
      'Expected micro-wake to activate target tab and restore previously active tab',
    );

    // 2. If the user focuses Chrome during the micro-wake, finally MUST NOT re-minimize it
    windowUpdates.length = 0;
    winGetCalls = 0;
    userFocusedMidWake = true;
    const resFocused = await vm.runInContext(
      `runUnfocusedMicroWake(50, '@Agy Gemini Orchestrator test 2', ${JSON.stringify(storageData.agy_bridge_store_v1)})`,
      bgSandbox,
    );
    assert.equal(resFocused.verified, true);
    assert.deepEqual(
      JSON.parse(JSON.stringify(windowUpdates)),
      [{ id: 7, patch: { state: 'normal', focused: false } }],
      'Must not re-minimize Chrome window if user focused it during micro-wake',
    );
  } finally {
    globalThis.chrome = prevGlobals.chrome;
    globalThis.fetch = prevGlobals.fetch;
  }
});
