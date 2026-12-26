import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import '../extension/logic.js';

const Logic = globalThis.AgyBridgeLogic;

const BRIDGE_PATH = path.resolve(import.meta.dirname, '..', 'desktop', 'shared', 'gemini_dom_bridge.js');
const CONTENT_PATH = path.resolve(import.meta.dirname, '..', 'extension', 'content.js');
const LOGIC_PATH = path.resolve(import.meta.dirname, '..', 'extension', 'logic.js');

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

function matchesSel(el, sel) {
  const tag = el.tagName.toLowerCase();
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
    if (part === 'model-response message-content' && tag === 'message-content') return true;
    if (part === '.follow-up-chip' && el.classList.contains('follow-up-chip')) return true;
    if (part === 'followup-suggestion button' && tag === 'button' && el._ancestors?.some((a) => a.tagName === 'FOLLOWUP-SUGGESTION')) {
      return true;
    }
    if (part === 'suggestion-chip button' && tag === 'button' && el._ancestors?.some((a) => a.tagName === 'SUGGESTION-CHIP')) {
      return true;
    }
    if (part === '[data-test-id*="followup" i]' && /followup/i.test(el.getAttribute('data-test-id') || '')) {
      return true;
    }
    if (part === '[data-message-author-role="user"]' && el.getAttribute('data-message-author-role') === 'user') {
      return true;
    }
    if (part === '[data-message-author-role="model"]' && el.getAttribute('data-message-author-role') === 'model') {
      return true;
    }
    if (part === '[role="radio"]' && el.getAttribute('role') === 'radio') return true;
    if (part === '[role="checkbox"]' && el.getAttribute('role') === 'checkbox') return true;
    if (part === '[role="button"]' && el.getAttribute('role') === 'button') return true;
    if (part === '[role="option"]' && el.getAttribute('role') === 'option') return true;
    if (part === '[role="dialog"]' && el.getAttribute('role') === 'dialog') return true;
    if (part === '[role="alertdialog"]' && el.getAttribute('role') === 'alertdialog') return true;
    if (part === 'mat-radio-button' && tag === 'mat-radio-button') return true;
    if (part === 'mat-checkbox' && tag === 'mat-checkbox') return true;
    return false;
  });
}

function makeDomEl({
  tagName = 'DIV',
  attrs = {},
  text = '',
  order = 0,
  disabled = false,
  checked = false,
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
    placeholder: attrs.placeholder || '',
    disabled,
    readOnly: false,
    checked,
    hidden,
    value: attrs.value || '',
    _text: text,
    childNodes: text ? [makeTextNode(text)] : [],
    children: [...children],
    parentElement: ancestors[0] || null,
    _order: order,
    _ancestors: [...ancestors],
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
    click() {},
    dispatchEvent() {
      return true;
    },
    getAttribute(k) {
      return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
    },
    getBoundingClientRect() {
      return { width: 120, height: 30 };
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

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    Object.assign(this, init);
  }
}

function createBridgeHarness({ initialNodes = [], initialUrl = 'https://gemini.google.com/app/q_chat_1' } = {}) {
  const bridgeSrc = fs.readFileSync(BRIDGE_PATH, 'utf8');
  let activeNodes = [...initialNodes];
  const emittedEvents = [];
  const intervals = [];
  const timeouts = [];

  const sandbox = {
    console,
    Date,
    URL,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    Node: NodeConst,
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
      hidden: false,
      hasFocus: () => false,
      documentElement: {},
      body: null,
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
    emittedEvents,
    setNodes(nodes) {
      activeNodes = [...nodes];
    },
    cleanup() {
      bridge?.teardown?.();
      for (const id of intervals) clearInterval(id);
      for (const id of timeouts) clearTimeout(id);
    },
  };
}

function createContentHarness({ initialNodes = [], initialUrl = 'https://gemini.google.com/app/ext_q_1' } = {}) {
  const logicSrc = fs.readFileSync(LOGIC_PATH, 'utf8');
  const contentSrc = fs.readFileSync(CONTENT_PATH, 'utf8');
  let activeNodes = [...initialNodes];
  const sentMessages = [];
  const runtimeListeners = [];

  const sandbox = {
    console,
    Date,
    URL,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    Node: NodeConst,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    location: { href: initialUrl },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        id: 'ext-test-id',
        sendMessage: async (msg) => {
          sentMessages.push(msg);
          return { ok: true };
        },
        onMessage: {
          addListener: (fn) => runtimeListeners.push(fn),
          removeListener: () => {},
        },
        connect: () => ({
          postMessage() {},
          disconnect() {},
          onDisconnect: { addListener() {} },
        }),
      },
    },
    document: {
      hidden: false,
      hasFocus: () => false,
      documentElement: {},
      body: null,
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
  const ctx = vm.createContext(sandbox);
  vm.runInContext(logicSrc, ctx);
  vm.runInContext(contentSrc, ctx);

  function callContent(msg) {
    let resp;
    for (const fn of runtimeListeners) {
      fn(msg, {}, (r) => {
        resp = r;
      });
    }
    return resp;
  }

  return {
    sentMessages,
    callContent,
    setNodes(nodes) {
      activeNodes = [...nodes];
    },
    cleanup() {
      sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__?.();
    },
  };
}

test('1. Syntax check and Trusted-Types invariants for owned files', () => {
  execFileSync(process.execPath, ['--check', LOGIC_PATH], { windowsHide: true });
  execFileSync(process.execPath, ['--check', BRIDGE_PATH], { windowsHide: true });
  execFileSync(process.execPath, ['--check', CONTENT_PATH], { windowsHide: true });

  const bridgeSrc = fs.readFileSync(BRIDGE_PATH, 'utf8');
  assert.equal(/\binnerHTML\b/i.test(bridgeSrc), false);
  assert.equal(/\bouterHTML\b/i.test(bridgeSrc), false);
  assert.equal(/\binsertAdjacentHTML\b/i.test(bridgeSrc), false);
  assert.equal(/\bdocument\.write\b/i.test(bridgeSrc), false);
  assert.equal(/\bchrome\.runtime\b/i.test(bridgeSrc), false);
});

test('2. Parity check: both extension/logic.js and gemini_dom_bridge.js expose and agree on question detection helpers', () => {
  const harness = createBridgeHarness();
  try {
    const bridgeLogic = harness.bridge.logic;
    assert.equal(typeof Logic.detectAssistantQuestion, 'function');
    assert.equal(typeof Logic.extractQuestionExcerpt, 'function');
    assert.equal(typeof bridgeLogic.detectAssistantQuestion, 'function');
    assert.equal(typeof bridgeLogic.extractQuestionExcerpt, 'function');
    assert.equal(typeof bridgeLogic.extractLatestAssistantText, 'function');

    const cases = [
      ['Qual estratégia devo usar?', { latestTurnRole: 'assistant' }],
      ['[agy_question] Deseja reiniciar o serviço agora?', { latestTurnRole: 'assistant' }],
      ['Pode confirmar se devo manter a porta 8080?', { latestTurnRole: 'assistant' }],
      ['Could you clarify which environment variable to update?', { latestTurnRole: 'assistant' }],
      ['Should I delete the obsolete migration script?', { latestTurnRole: 'assistant' }],
      ['Precisa de mais alguma coisa?', { latestTurnRole: 'assistant' }],
      ['Por que isso acontece?\n\nPorque o token expira em 60 minutos.', { latestTurnRole: 'assistant' }],
      ['Qual a sua escolha?', { latestTurnRole: 'user' }],
    ];

    for (const [text, opts] of cases) {
      const fromExt = Logic.detectAssistantQuestion(text, opts);
      const fromBridge = bridgeLogic.detectAssistantQuestion(text, opts);
      assert.deepEqual(
        fromBridge ? { ...fromBridge } : null,
        fromExt ? { ...fromExt } : null,
        `Parity mismatch for: ${text}`,
      );
    }
  } finally {
    harness.cleanup();
  }
});

test('3. Positive rules across PT-BR and EN: decision_card, explicit tags, clarifications, confirmations, direct questions', () => {
  const harness = createBridgeHarness();
  const impls = [
    ['extension/logic.js', Logic],
    ['gemini_dom_bridge.js', harness.bridge.logic],
  ];

  try {
    for (const [name, api] of impls) {
      // 3a. Structured DOM decision card
      const cardRes = api.detectAssistantQuestion('Texto auxiliar', {
        latestTurnRole: 'assistant',
        hasDecisionCard: true,
        decisionCard: {
          reason: 'radio_or_checkbox_options',
          questionText: 'Qual banco de dados devemos configurar?',
        },
      });
      assert.equal(cardRes?.kind, 'decision_card', `${name}: decision_card kind`);
      assert.equal(cardRes?.confidence, 'high', `${name}: decision_card confidence`);
      assert.equal(cardRes?.questionText, 'Qual banco de dados devemos configurar?');
      assert.equal(cardRes?.matchedRule, 'radio_or_checkbox_options');

      // 3b. Explicit tags & WAITING_USER_DECISION
      const tagQ = api.detectAssistantQuestion(
        'Resumo longo da etapa.\n\n[agy_question] Qual porta HTTP devo expor no proxy?',
        { latestTurnRole: 'assistant' },
      );
      assert.equal(tagQ?.kind, 'decision_prompt', `${name}: [agy_question]`);
      assert.equal(tagQ?.confidence, 'high');
      assert.equal(tagQ?.questionText, 'Qual porta HTTP devo expor no proxy?');

      const tagWait = api.detectAssistantQuestion(
        'Fase 2 finalizada.\n\n[agy_wait_decision] Escolha entre Redis ou SQLite.',
        {
          latestTurnRole: 'assistant',
          classification: { kind: 'PHASE_HANDOFF', matchedRule: 'phase_done_and_offer' },
        },
      );
      assert.equal(tagWait?.kind, 'decision_prompt', `${name}: explicit wait tag overrides PHASE_HANDOFF`);
      assert.equal(tagWait?.confidence, 'high');

      const tagAwaiting = api.detectAssistantQuestion(
        '[agy_awaiting_decision] Confirm target deploy region?',
        { latestTurnRole: 'assistant' },
      );
      assert.equal(tagAwaiting?.kind, 'decision_prompt', `${name}: [agy_awaiting_decision]`);
      assert.equal(tagAwaiting?.confidence, 'high');

      const waitingClass = api.detectAssistantQuestion(
        'Temos duas alternativas.\n\nQual das opções você prefere seguir?',
        {
          latestTurnRole: 'assistant',
          classification: { kind: 'WAITING_USER_DECISION', matchedRule: 'user_decision_prompt' },
        },
      );
      assert.equal(waitingClass?.kind, 'decision_prompt', `${name}: WAITING_USER_DECISION`);
      assert.equal(waitingClass?.confidence, 'high');

      // 3c. Clarifications PT-BR & EN
      const ptClarifications = [
        'Você poderia confirmar qual bucket S3 devemos usar?',
        'Antes de prosseguir, informe o caminho do certificado TLS.',
        'Preciso saber qual versão do Node está instalada no servidor.',
        'Qual é o domínio de produção configurado para o webhook?',
      ];
      for (const txt of ptClarifications) {
        const res = api.detectAssistantQuestion(txt, { latestTurnRole: 'assistant' });
        assert.equal(res?.kind, 'clarification', `${name}: PT clarification failed for "${txt}"`);
        assert.equal(res?.confidence, 'high');
      }

      const enClarifications = [
        'Could you clarify which API key belongs to staging?',
        'Before I proceed, please confirm the target branch name.',
        'Which database driver should I install for this environment?',
      ];
      for (const txt of enClarifications) {
        const res = api.detectAssistantQuestion(txt, { latestTurnRole: 'assistant' });
        assert.equal(res?.kind, 'clarification', `${name}: EN clarification failed for "${txt}"`);
        assert.equal(res?.confidence, 'high');
      }

      // 3d. Confirmations PT-BR & EN
      const ptConfirmations = [
        'Posso apagar os arquivos temporários gerados no build?',
        'Deseja que eu aplique a migração no banco local agora?',
        'Quer que eu commite essas alterações na branch principal?',
        'Você confirma a remoção do endpoint legado?',
        'Devo manter a compatibilidade com a v1 da API?',
        'Prefere que eu utilize streaming SSE em vez de polling?',
      ];
      for (const txt of ptConfirmations) {
        const res = api.detectAssistantQuestion(txt, { latestTurnRole: 'assistant' });
        assert.equal(res?.kind, 'confirmation', `${name}: PT confirmation failed for "${txt}"`);
        assert.equal(res?.confidence, 'high');
      }

      const enConfirmations = [
        'Should I delete the deprecated config file?',
        'Do you want me to run the full integration suite now?',
        'Would you like me to overwrite the existing snapshot?',
        'Can I go ahead and apply these refactorings?',
        'Shall I update the lockfile as well?',
      ];
      for (const txt of enConfirmations) {
        const res = api.detectAssistantQuestion(txt, { latestTurnRole: 'assistant' });
        assert.equal(res?.kind, 'confirmation', `${name}: EN confirmation failed for "${txt}"`);
        assert.equal(res?.confidence, 'high');
      }

      // 3e. Direct single & multi-bullet questions
      const singlePt = api.detectAssistantQuestion(
        'Atualizei os componentes principais. Esse comportamento atende ao requisito de acessibilidade?',
        { latestTurnRole: 'assistant' },
      );
      assert.equal(singlePt?.kind, 'direct_question', `${name}: PT direct single`);
      assert.equal(singlePt?.confidence, 'medium');
      assert.equal(singlePt?.questionText, 'Esse comportamento atende ao requisito de acessibilidade?');

      const singleEn = api.detectAssistantQuestion(
        'The worker pool now caps concurrency at 4. Does this match your hardware budget?',
        { latestTurnRole: 'assistant' },
      );
      assert.equal(singleEn?.kind, 'direct_question', `${name}: EN direct single`);
      assert.equal(singleEn?.confidence, 'medium');
      assert.equal(singleEn?.questionText, 'Does this match your hardware budget?');

      const multiBullet = api.detectAssistantQuestion(
        'Para concluir a configuração, responda:\n- Qual região AWS será usada?\n- O bucket precisa de versionamento?\n- Devemos habilitar logs de acesso?\n- Há limite de retenção em dias?',
        { latestTurnRole: 'assistant' },
      );
      assert.equal(multiBullet?.kind, 'direct_question', `${name}: multi-bullet`);
      assert.equal(multiBullet?.confidence, 'medium');
      const bulletLines = multiBullet.questionText.split('\n');
      assert.equal(bulletLines.length, 3, `${name}: excerpt should cap at 3 trailing question bullets`);
      assert.deepEqual(bulletLines, [
        '- O bucket precisa de versionamento?',
        '- Devemos habilitar logs de acesso?',
        '- Há limite de retenção em dias?',
      ]);
    }
  } finally {
    harness.cleanup();
  }
});

test('4. extractQuestionExcerpt handles lead-in colons, multi-sentence lines, bullet caps, and 320-char trim', () => {
  const leadIn = Logic.extractQuestionExcerpt(
    'Análise concluída.\nAntes de aplicar as alterações:\nPosso remover o arquivo antigo?',
  );
  assert.equal(leadIn, 'Antes de aplicar as alterações:\nPosso remover o arquivo antigo?');

  const longQuestion = `${'Você confirma que devemos aplicar esta configuração personalizada para todos os ambientes de produção, homologação, staging, desenvolvimento local e testes automatizados de regressão em pipeline CI/CD sem manter fallback para o comportamento legado do conector anterior '.repeat(2)}agora?`;
  const trimmed = Logic.extractQuestionExcerpt(longQuestion);
  assert.ok(trimmed.length <= 320, `Expected <= 320 chars, got ${trimmed.length}`);
  assert.ok(trimmed.endsWith('...'));
});

test('5. Anti-false-positive safeguards reject noise, code, URLs, diffs, rhetorical/self-answered, courtesy, handoffs, user turns', () => {
  const harness = createBridgeHarness();
  const impls = [
    ['extension/logic.js', Logic],
    ['gemini_dom_bridge.js', harness.bridge.logic],
  ];

  const falsePositives = [
    ['user turn', 'Qual banco devemos usar?', { latestTurnRole: 'user' }],
    ['none turn', 'Qual banco devemos usar?', { latestTurnRole: 'none' }],
    [
      'ALL_COMPLETE',
      'Todas as fases foram concluídas com sucesso. Deseja revisar algo?',
      { latestTurnRole: 'assistant', classification: { kind: 'ALL_COMPLETE', matchedRule: 'all_complete' } },
    ],
    [
      'no_handoff_tag',
      '[agy_no_handoff] Posso continuar?',
      { latestTurnRole: 'assistant', classification: { kind: 'NORMAL', matchedRule: 'no_handoff_tag' } },
    ],
    [
      'PHASE_HANDOFF without explicit tag',
      'Fase 1 concluída. Posso avançar para a Fase 2?',
      { latestTurnRole: 'assistant', classification: { kind: 'PHASE_HANDOFF', matchedRule: 'phase_done_and_offer' } },
    ],
    [
      'fenced code block with ?',
      'Implementei a verificação:\n```js\nconst out = isValid ? "ok" : "err";\n// Should I delete this?\n```\nAlteração concluída.',
      { latestTurnRole: 'assistant' },
    ],
    [
      'inline code with ?',
      'Adicionei o operador ternário `ok ? a : b` e validei `which ?`.',
      { latestTurnRole: 'assistant' },
    ],
    [
      'URL with query string ?',
      'Consulte a documentação em https://example.com/search?q=should+i+delete&confirm=true para mais detalhes.',
      { latestTurnRole: 'assistant' },
    ],
    [
      'markdown blockquote with ?',
      '> Posso apagar os logs antigos?\n\nAcima estava sua mensagem anterior. Os logs foram preservados.',
      { latestTurnRole: 'assistant' },
    ],
    [
      'unified diff with +/- ?',
      '--- a/app.js\n+++ b/app.js\n@@ -1,2 +1,2 @@\n-const ready = ok ? true : false;\n+const ready = ok ? "yes" : "no";',
      { latestTurnRole: 'assistant' },
    ],
    [
      'unfenced diff +/- ?',
      '- Should I delete old cache?\n+ Removed old cache automatically.',
      { latestTurnRole: 'assistant' },
    ],
    [
      'rhetorical header PT',
      'Por que isso acontece?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'rhetorical header Como funciona',
      '## Como funciona?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'rhetorical header EN Why does this happen',
      '**Why does this happen?**',
      { latestTurnRole: 'assistant' },
    ],
    [
      'rhetorical header EN What does this mean',
      'What does this mean?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'self-answered paragraph-level',
      'O build falhou no Windows?\n\nIsso ocorreu porque o caminho excedeu o limite. Já apliquei a correção e os testes passaram.',
      { latestTurnRole: 'assistant' },
    ],
    [
      'self-answered inline',
      'Por que o cache não atualizou? Porque o TTL estava fixado em 3600 segundos.',
      { latestTurnRole: 'assistant' },
    ],
    [
      'courtesy PT Precisa de mais alguma coisa',
      'Implementação finalizada. Precisa de mais alguma coisa?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'courtesy PT Posso ajudar em algo mais',
      'Tudo verificado.\n\nPosso ajudar em algo mais?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'courtesy PT Algo mais',
      'Algo mais?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'courtesy PT Tem alguma dúvida',
      'Tem alguma dúvida?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'courtesy EN Anything else I can help with',
      'Patch applied successfully. Anything else I can help with?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'courtesy EN Let me know',
      'Done! Let me know if you need anything else.',
      { latestTurnRole: 'assistant' },
    ],
    [
      'courtesy EN Any other questions',
      'All checks passed. Any other questions?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'short fragment',
      'Ok?',
      { latestTurnRole: 'assistant' },
    ],
    [
      'buried question outside tail 2 paragraphs',
      'Você sabe se a porta 3000 estava livre?\n\nVerifiquei o arquivo de configuração.\n\nTudo foi atualizado e os testes passaram sem erros.',
      { latestTurnRole: 'assistant' },
    ],
  ];

  try {
    for (const [name, api] of impls) {
      for (const [label, text, opts] of falsePositives) {
        const res = api.detectAssistantQuestion(text, opts);
        assert.equal(res, null, `${name}: expected null for [${label}], got ${JSON.stringify(res)}`);
      }
    }
  } finally {
    harness.cleanup();
  }
});

test('6. gemini_dom_bridge.js separates baseText from follow-up chips and wires pendingQuestion + question_state_changed', async () => {
  // Build assistant response + follow-up suggestion chip containing a question
  const turn1 = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 10 });
  const msg1 = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    text: 'Alterações aplicadas com sucesso e todos os testes passaram.',
    order: 11,
    ancestors: [turn1],
  });
  const chipWrapper = makeDomEl({ tagName: 'FOLLOWUP-SUGGESTION', order: 12, ancestors: [turn1] });
  const chipBtn = makeDomEl({
    tagName: 'BUTTON',
    text: 'Quer que eu crie testes adicionais para essa rota?',
    order: 13,
    ancestors: [chipWrapper, turn1],
  });
  chipWrapper.children.push(chipBtn);
  turn1.children.push(msg1, chipWrapper);

  const composer = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });

  const harness = createBridgeHarness({
    initialNodes: [turn1, msg1, chipWrapper, chipBtn, composer],
  });

  try {
    harness.bridge.setConfig({ quiescenceMs: 250, heartbeatMs: 10000 });

    // 6a. extractLatestAssistantText separates baseText from follow-up chips
    const extracted = harness.bridge.logic.extractLatestAssistantText();
    assert.equal(extracted.baseText, 'Alterações aplicadas com sucesso e todos os testes passaram.');
    assert.ok(extracted.text.includes('Quer que eu crie testes adicionais para essa rota?'));

    // 6b. pullSnapshot must NOT trigger pendingQuestion from the follow-up chip
    const snapNoQ = harness.bridge.pullSnapshot();
    assert.equal(snapNoQ.pendingQuestion, null);

    // 6c. Assistant asks a real clarification question -> pullSnapshot, question_state_changed, turn_settled
    const turn2 = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 20 });
    const msg2 = makeDomEl({
      tagName: 'MESSAGE-CONTENT',
      text: 'Antes de prosseguir, pode confirmar qual porta HTTP devo usar?',
      order: 21,
      ancestors: [turn2],
    });
    turn2.children.push(msg2);
    harness.setNodes([turn1, msg1, turn2, msg2, composer]);

    const snapQ = harness.bridge.pullSnapshot();
    assert.equal(snapQ.pendingQuestion?.kind, 'clarification');
    assert.equal(snapQ.pendingQuestion?.confidence, 'high');
    assert.equal(snapQ.pendingQuestion?.questionText, 'Antes de prosseguir, pode confirmar qual porta HTTP devo usar?');
    assert.ok(snapQ.pendingQuestion?.turnHash);
    assert.ok(snapQ.pendingQuestion?.detectedAt);

    // Wait for quiescence to fire turn_settled + question_state_changed
    // Trigger check via setConfig + waiting
    const beforeCount = harness.emittedEvents.length;
    const stopBtn = makeDomEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Stop' }, order: 501 });
    // First test streaming clear: simulate streaming active during mutation/heartbeat
    harness.setNodes([turn1, msg1, turn2, msg2, stopBtn, composer]);
    const streamingSnap = harness.bridge.pullSnapshot();
    assert.equal(streamingSnap.isStreaming, true);
    assert.equal(streamingSnap.pendingQuestion, null);

    // Remove stop button so turn settles naturally via quiescence, then a heartbeat fires post-settlement
    harness.setNodes([turn1, msg1, turn2, msg2, composer]);
    harness.bridge.setConfig({ heartbeatMs: 500 });
    await new Promise((r) => setTimeout(r, 1200));

    const newEvents = harness.emittedEvents.slice(beforeCount);
    const settledEv = newEvents.find((e) => e.ev === 'turn_settled');
    assert.ok(settledEv, 'turn_settled should be emitted');
    assert.equal(settledEv.payload.pendingQuestion?.kind, 'clarification');

    const qChangedAppear = newEvents.find(
      (e) => e.ev === 'question_state_changed' && e.payload.pendingQuestion?.kind === 'clarification',
    );
    assert.ok(qChangedAppear, 'question_state_changed should be emitted when pendingQuestion appears');

    const hbWithQ = newEvents.find((e) => e.ev === 'heartbeat' && e.payload.pendingQuestion?.kind === 'clarification');
    assert.ok(hbWithQ, 'heartbeat should carry pendingQuestion');

    // 6d. User turn clears pendingQuestion to null and emits question_state_changed
    const userTurn = makeDomEl({ tagName: 'USER-QUERY', text: 'Use a porta 8080.', order: 30 });
    harness.setNodes([turn1, msg1, turn2, msg2, userTurn, composer]);
    const userSnap = harness.bridge.pullSnapshot();
    assert.equal(userSnap.latestTurnRole, 'user');
    assert.equal(userSnap.pendingQuestion, null);

    const beforeClearIdx = harness.emittedEvents.length;
    await new Promise((r) => setTimeout(r, 700));
    const clearEvents = harness.emittedEvents.slice(beforeClearIdx);
    const qCleared = clearEvents.find(
      (e) => e.ev === 'question_state_changed' && e.payload.pendingQuestion === null,
    );
    assert.ok(qCleared, 'question_state_changed with null should emit on user turn');

    // 6e. New settled assistant turn with no question keeps pendingQuestion null
    const turn3 = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 40 });
    const msg3 = makeDomEl({
      tagName: 'MESSAGE-CONTENT',
      text: 'Porta 8080 configurada e servidor validado.',
      order: 41,
      ancestors: [turn3],
    });
    turn3.children.push(msg3);
    harness.setNodes([turn1, msg1, turn2, msg2, userTurn, turn3, msg3, composer]);
    await new Promise((r) => setTimeout(r, 950));
    const finalSnap = harness.bridge.pullSnapshot();
    assert.equal(finalSnap.pendingQuestion, null);
  } finally {
    harness.cleanup();
  }
});

test('7. extension/content.js reports pendingQuestion on PULL_TAB_SNAPSHOT and ignores follow-up chips', () => {
  const turn = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 10 });
  const msg = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    text: 'Build concluído sem avisos.',
    order: 11,
    ancestors: [turn],
  });
  const chip = makeDomEl({
    tagName: 'BUTTON',
    attrs: { class: 'follow-up-chip' },
    text: 'Posso gerar o changelog?',
    order: 12,
    ancestors: [turn],
  });
  turn.children.push(msg, chip);
  const composer = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });

  const harness = createContentHarness({
    initialNodes: [turn, msg, chip, composer],
  });

  try {
    const snapChipOnly = harness.callContent({ type: 'PULL_TAB_SNAPSHOT' });
    assert.equal(snapChipOnly.ok, true);
    assert.equal(snapChipOnly.pendingQuestion, null, 'Follow-up chip must not trigger pendingQuestion in content.js');

    const turn2 = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 20 });
    const msg2 = makeDomEl({
      tagName: 'MESSAGE-CONTENT',
      text: 'Posso apagar os arquivos obsoletos agora?',
      order: 21,
      ancestors: [turn2],
    });
    turn2.children.push(msg2);
    harness.setNodes([turn, msg, turn2, msg2, composer]);

    const snapQ = harness.callContent({ type: 'PULL_TAB_SNAPSHOT' });
    assert.equal(snapQ.pendingQuestion?.kind, 'confirmation');
    assert.equal(snapQ.pendingQuestion?.confidence, 'high');
    assert.equal(snapQ.pendingQuestion?.questionText, 'Posso apagar os arquivos obsoletos agora?');
    assert.ok(snapQ.pendingQuestion?.turnHash);
    assert.ok(snapQ.pendingQuestion?.detectedAt);

    // User turn clears pendingQuestion
    const userTurn = makeDomEl({ tagName: 'USER-QUERY', text: 'Sim, pode apagar.', order: 30 });
    harness.setNodes([turn, msg, turn2, msg2, userTurn, composer]);
    const snapUser = harness.callContent({ type: 'PULL_TAB_SNAPSHOT' });
    assert.equal(snapUser.latestTurnRole, 'user');
    assert.equal(snapUser.pendingQuestion, null);
  } finally {
    harness.cleanup();
  }
});

test('8. Permission detection (EN + PT-BR): dialogs, consent cards, inline approvals, false-positive guards, and clearing', async () => {
  const harness = createBridgeHarness({ initialUrl: 'https://gemini.google.com/app/perm_chat_1' });
  const impls = [
    ['extension/logic.js', Logic],
    ['gemini_dom_bridge.js', harness.bridge.logic],
  ];
  try {
    for (const [name, api] of impls) {
      assert.equal(typeof api.evaluatePermissionCandidate, 'function', `${name}: exports evaluatePermissionCandidate`);

      // Positive EN dialog with Allow once / Always allow / Deny
      const enDlg = api.evaluatePermissionCandidate({
        text: 'Agy Gemini Orchestrator wants to use tool get_cycle_diff. Allow once Always allow Deny',
        buttonLabels: ['Allow once', 'Always allow', 'Deny'],
        source: 'dialog',
      });
      assert.equal(enDlg?.kind, 'permission_request', `${name}: EN dialog`);
      assert.equal(enDlg?.source, 'dialog');
      assert.deepEqual(Array.from(enDlg?.actionButtons || []), ['Allow once', 'Always allow', 'Deny']);
      assert.ok(enDlg?.promptText.includes('get_cycle_diff'));

      // Positive PT-BR permission card
      const ptCard = api.evaluatePermissionCandidate({
        text: 'Gemini deseja acessar o Google Drive para ler o arquivo manifest.json. Permitir uma vez Sempre permitir Negar',
        buttonLabels: ['Permitir uma vez', 'Sempre permitir', 'Negar'],
        source: 'permission_card',
      });
      assert.equal(ptCard?.kind, 'permission_request', `${name}: PT-BR card`);
      assert.equal(ptCard?.confidence, 'high');
      assert.deepEqual(Array.from(ptCard?.actionButtons || []), ['Permitir uma vez', 'Sempre permitir', 'Negar']);

      // Positive single strong button inside authorization dialog
      const singleAuth = api.evaluatePermissionCandidate({
        text: 'Grant access to your Workspace calendar?',
        buttonLabels: ['Grant access'],
        source: 'dialog',
      });
      assert.equal(singleAuth?.kind, 'permission_request', `${name}: single grant dialog`);

      // Positive conditional confirm paired with deny + context cue inline
      const inlineConfirm = api.evaluatePermissionCandidate({
        text: 'Confirmar execução desta ferramenta MCP no repositório atual?',
        buttonLabels: ['Executar', 'Cancelar'],
        source: 'inline_confirmation',
      });
      assert.equal(inlineConfirm?.kind, 'permission_request', `${name}: inline confirm+deny+cue`);

      // False-positive guards
      assert.equal(
        api.evaluatePermissionCandidate({
          text: 'Nós usamos cookies para melhorar sua experiência e política de privacidade.',
          buttonLabels: ['Aceitar', 'Recusar'],
          source: 'dialog',
        }),
        null,
        `${name}: cookie dialog must be ignored`,
      );
      assert.equal(
        api.evaluatePermissionCandidate({
          text: 'Resposta concluída com sucesso.',
          buttonLabels: ['Copiar', 'Compartilhar', 'Gostei', 'Ouvir', 'Mais'],
          source: 'inline_confirmation',
        }),
        null,
        `${name}: toolbar buttons must be ignored`,
      );
      assert.equal(
        api.evaluatePermissionCandidate({
          text: 'Continuar gerando a resposta anterior.',
          buttonLabels: ['Continuar gerando'],
          source: 'inline_confirmation',
        }),
        null,
        `${name}: continue generating must be ignored`,
      );
      assert.equal(
        api.evaluatePermissionCandidate({
          text: 'Renomear conversa',
          buttonLabels: ['Salvar', 'Cancelar'],
          source: 'dialog',
        }),
        null,
        `${name}: rename dialog must be ignored`,
      );
      assert.equal(
        api.evaluatePermissionCandidate({
          text: 'Veja o resumo abaixo.',
          buttonLabels: ['Continuar'],
          source: 'inline_confirmation',
        }),
        null,
        `${name}: standalone inline Continuar without deny/context must be ignored`,
      );
    }

    // Live DOM detection in gemini_dom_bridge.js:
    // MUST detect overlay [role="dialog"] EVEN WHILE streaming (stopButton visible) AND user turn is last!
    const userTurn = makeDomEl({ tagName: 'USER-QUERY', text: 'Rode o teste via MCP.', order: 10 });
    const stopBtn = makeDomEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Stop' }, order: 20 });
    const composer = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 30 });
    const dlg = makeDomEl({ tagName: 'DIV', attrs: { role: 'dialog' }, order: 900 });
    const dlgText = makeDomEl({
      tagName: 'P',
      text: 'Permitir que o Gemini chame a ferramenta MCP poll_cycle?',
      order: 901,
      ancestors: [dlg],
    });
    const allowBtn = makeDomEl({ tagName: 'BUTTON', text: 'Permitir uma vez', order: 902, ancestors: [dlg] });
    const denyBtn = makeDomEl({ tagName: 'BUTTON', text: 'Negar', order: 903, ancestors: [dlg] });
    dlg.children.push(dlgText, allowBtn, denyBtn);

    harness.setNodes([userTurn, stopBtn, composer, dlg, dlgText, allowBtn, denyBtn]);
    const snapMidStream = harness.bridge.pullSnapshot();
    assert.equal(snapMidStream.isStreaming, true);
    assert.equal(snapMidStream.pendingPermission?.kind, 'permission_request');
    assert.equal(snapMidStream.pendingPermission?.source, 'dialog');
    assert.ok(snapMidStream.pendingPermission?.permissionHash);
    assert.deepEqual(Array.from(snapMidStream.pendingPermission?.actionButtons || []), ['Permitir uma vez', 'Negar']);

    // Wait for heartbeat to emit permission_state_changed (appear) while still streaming
    const beforeAppearIdx = harness.emittedEvents.length;
    harness.bridge.setConfig({ heartbeatMs: 500 });
    await new Promise((r) => setTimeout(r, 700));
    const appearEvs = harness.emittedEvents.slice(beforeAppearIdx);
    assert.ok(
      appearEvs.some((e) => e.ev === 'permission_state_changed' && e.payload.pendingPermission?.kind === 'permission_request'),
      'permission_state_changed(perm) should emit on heartbeat while streaming',
    );

    // Once dialog closes / is hidden, pendingPermission clears to null and emits permission_state_changed
    const beforeClearIdx = harness.emittedEvents.length;
    harness.setNodes([userTurn, stopBtn, composer]);
    await new Promise((r) => setTimeout(r, 700));
    const clearedSnap = harness.bridge.pullSnapshot();
    assert.equal(clearedSnap.pendingPermission, null);
    const evs = harness.emittedEvents.slice(beforeClearIdx);
    assert.ok(
      evs.some((e) => e.ev === 'permission_state_changed' && e.payload.pendingPermission === null),
      'permission_state_changed(null) should emit once dialog closes',
    );
  } finally {
    harness.cleanup();
  }
});

test('9. Enhanced question detection catches PT-BR & EN phrasing and option/nudge tails', () => {
  const harness = createBridgeHarness();
  const impls = [
    ['extension/logic.js', Logic],
    ['gemini_dom_bridge.js', harness.bridge.logic],
  ];
  const positives = [
    ['Qual opção você prefere?', 'decision_prompt'],
    ['Qual das opções você prefere seguir?', 'decision_prompt'],
    ['Como você quer proceder?', 'clarification'],
    ['Podemos prosseguir com o build agora?', 'confirmation'],
    ['Posso ir adiante com a migração?', 'confirmation'],
    ['Me confirme qual bucket devo usar.', 'clarification'],
    ['Tudo bem se eu atualizar o arquivo de lock?', 'confirmation'],
    ['Which option do you prefer?', 'decision_prompt'],
    ['Should I proceed with the patch?', 'confirmation'],
    ['May I proceed with deleting the temp files?', 'confirmation'],
    ['OK to proceed?', 'confirmation'],
    ['Qual abordagem você prefere?\n- Opção A\n- Opção B\nResponda com o número.', 'decision_prompt'],
    ['Apliquei as mudanças.\n\nVocê prefere JSON ou YAML?\n\nAguardo sua resposta.', 'confirmation'],
  ];
  try {
    for (const [name, api] of impls) {
      for (const [txt, expectedKind] of positives) {
        const res = api.detectAssistantQuestion(txt, { latestTurnRole: 'assistant' });
        assert.ok(res, `${name}: expected question match for "${txt}"`);
        assert.equal(res.kind, expectedKind, `${name}: unexpected kind for "${txt}"`);
      }
    }
  } finally {
    harness.cleanup();
  }
});

test('10. extension/content.js detects pendingPermission on PULL_TAB_SNAPSHOT and clears on dialog close', () => {
  const dlg = makeDomEl({ tagName: 'DIV', attrs: { role: 'alertdialog' }, order: 900 });
  const msg = makeDomEl({
    tagName: 'P',
    text: 'Allow Gemini to run this MCP extension tool?',
    order: 901,
    ancestors: [dlg],
  });
  const btnAllow = makeDomEl({ tagName: 'BUTTON', text: 'Allow', order: 902, ancestors: [dlg] });
  const btnDeny = makeDomEl({ tagName: 'BUTTON', text: 'Deny', order: 903, ancestors: [dlg] });
  dlg.children.push(msg, btnAllow, btnDeny);
  const composer = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 100 });

  const harness = createContentHarness({ initialNodes: [composer, dlg, msg, btnAllow, btnDeny] });
  try {
    const snap = harness.callContent({ type: 'PULL_TAB_SNAPSHOT' });
    assert.equal(snap.pendingPermission?.kind, 'permission_request');
    assert.equal(snap.pendingPermission?.source, 'dialog');
    assert.deepEqual(Array.from(snap.pendingPermission?.actionButtons || []), ['Allow', 'Deny']);

    harness.setNodes([composer]);
    const cleared = harness.callContent({ type: 'PULL_TAB_SNAPSHOT' });
    assert.equal(cleared.pendingPermission, null);
  } finally {
    harness.cleanup();
  }
});

test('11. Scoped lastTurn fallback ignores unrelated buttons inside long coding replies mentioning MCP/permission', () => {
  // Long model-response mentions "permission" and "MCP" in prose, while an unrelated button sits separately
  const turn = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 10 });
  const msg = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    text: 'I updated the MCP server permission handler in auth.rs so unauthorized requests fail closed.',
    order: 11,
    ancestors: [turn],
  });
  const unrelatedWrap = makeDomEl({ tagName: 'DIV', order: 12, ancestors: [turn] });
  const unrelatedBtn = makeDomEl({ tagName: 'BUTTON', text: 'Continue', order: 13, ancestors: [unrelatedWrap, turn] });
  const dismissBtn = makeDomEl({ tagName: 'BUTTON', text: 'Dismiss', order: 14, ancestors: [unrelatedWrap, turn] });
  unrelatedWrap.children.push(unrelatedBtn, dismissBtn);
  turn.children.push(msg, unrelatedWrap);
  const composer = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });

  const bridgeHarness = createBridgeHarness({ initialNodes: [turn, msg, unrelatedWrap, unrelatedBtn, dismissBtn, composer] });
  const contentHarness = createContentHarness({ initialNodes: [turn, msg, unrelatedWrap, unrelatedBtn, dismissBtn, composer] });
  try {
    assert.equal(
      bridgeHarness.bridge.pullSnapshot().pendingPermission,
      null,
      'bridge must not combine distant prose cue with unrelated inline button group',
    );
    assert.equal(
      contentHarness.callContent({ type: 'PULL_TAB_SNAPSHOT' }).pendingPermission,
      null,
      'content.js must not combine distant prose cue with unrelated inline button group',
    );

    // Local permission group WITH both cue and Allow/Deny inside same block MUST trigger
    const permGroup = makeDomEl({ tagName: 'DIV', order: 20, ancestors: [turn] });
    const permLbl = makeDomEl({
      tagName: 'P',
      text: 'Permitir que a ferramenta MCP leia o arquivo local?',
      order: 21,
      ancestors: [permGroup, turn],
    });
    const allowBtn = makeDomEl({ tagName: 'BUTTON', text: 'Permitir uma vez', order: 22, ancestors: [permGroup, turn] });
    const denyBtn = makeDomEl({ tagName: 'BUTTON', text: 'Negar', order: 23, ancestors: [permGroup, turn] });
    permGroup.children.push(permLbl, allowBtn, denyBtn);
    turn.children.push(permGroup);

    bridgeHarness.setNodes([turn, msg, unrelatedWrap, unrelatedBtn, dismissBtn, permGroup, permLbl, allowBtn, denyBtn, composer]);
    contentHarness.setNodes([turn, msg, unrelatedWrap, unrelatedBtn, dismissBtn, permGroup, permLbl, allowBtn, denyBtn, composer]);

    assert.equal(bridgeHarness.bridge.pullSnapshot().pendingPermission?.kind, 'permission_request');
    assert.equal(contentHarness.callContent({ type: 'PULL_TAB_SNAPSHOT' }).pendingPermission?.kind, 'permission_request');
  } finally {
    bridgeHarness.cleanup();
    contentHarness.cleanup();
  }
});
