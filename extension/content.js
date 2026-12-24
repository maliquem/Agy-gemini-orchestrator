(function () {
  if (typeof globalThis.__AGY_CARBON_BRIDGE_TEARDOWN__ === 'function') {
    try {
      globalThis.__AGY_CARBON_BRIDGE_TEARDOWN__();
    } catch {
      // ignore stale teardown errors on hot-swap reload
    }
  }

  const Logic = globalThis.AgyBridgeLogic;
  if (!Logic) return;

  const HOST_ID = 'agy-carbon-bridge-host';
  const MUTATION_DEBOUNCE_MS = 600;
  const QUIESCENCE_MS = 2500;
  const TYPING_COOLDOWN_MS = 3000;
  const HEARTBEAT_MS = 5000;

  const state = {
    chatId: Logic.extractGeminiChatId(location.href),
    lastUrl: location.href,
    theme: 'dark',
    expanded: false,
    chatConfig: { ...Logic.DEFAULT_CHAT_CONFIG },
    customSelectors: Logic.DEFAULT_SELECTORS,
    bridgeSummary: { ok: false },
    tabRuntime: null,
    userTypingActive: false,
    lastTypingAt: 0,
    typingTimer: null,
    mutationTimer: null,
    quiescenceTimer: null,
    lastObservedText: '',
    lastObservedRawTextContent: '',
    lastObservedChangedAt: 0,
    lastSettledHash: '',
    pendingForceRecheck: false,
    lastDisconnectSignature: '',
    toastText: '',
    toastTimer: null,
  };

  const ACTION_CHIP_EXCLUDE_RE =
    /^(?:copiar|copy|gostei|like|dislike|compartilhar|share|ouvir|listen|mais|more|editar|edit|regenerar|regenerate|tentar novamente|try again)\b/i;

  const SKIP_DOM_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
  const BLOCK_DOM_TAGS = new Set([
    'P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'PRE', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'TABLE', 'TR', 'HR', 'HEADER', 'FOOTER',
  ]);
  const KEEPALIVE_PING_MS = 20_000;
  const KEEPALIVE_RECONNECT_MS = 3000;

  let observer = null;
  let heartbeatTimer = null;
  let keepAlivePort = null;
  let keepAliveTimer = null;
  let keepAliveReconnectTimer = null;
  let hostEl = null;
  let shadowRoot = null;
  let lastHudRenderKey = '';
  let typingHandler = null;
  let messageHandler = null;
  let isTornDown = false;

  function teardown() {
    if (isTornDown) return;
    isTornDown = true;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
    clearTimeout(keepAliveReconnectTimer);
    keepAliveReconnectTimer = null;
    if (keepAlivePort) {
      try {
        keepAlivePort.disconnect?.();
      } catch {
        // ignore disconnect errors on teardown
      }
      keepAlivePort = null;
    }
    clearTimeout(state.mutationTimer);
    state.mutationTimer = null;
    clearTimeout(state.quiescenceTimer);
    state.quiescenceTimer = null;
    clearTimeout(state.typingTimer);
    state.typingTimer = null;
    clearTimeout(state.toastTimer);
    state.toastTimer = null;
    observer?.disconnect();
    observer = null;
    if (typingHandler) {
      document.removeEventListener('keydown', typingHandler, true);
      document.removeEventListener('input', typingHandler, true);
      document.removeEventListener('compositionstart', typingHandler, true);
      typingHandler = null;
    }
    if (messageHandler) {
      try {
        chrome.runtime?.onMessage?.removeListener?.(messageHandler);
      } catch {
        // ignore if extension context is already invalidated
      }
      messageHandler = null;
    }
    hostEl?.remove();
    hostEl = null;
    shadowRoot = null;
    state.pendingForceRecheck = false;
    state.lastObservedRawTextContent = '';
    if (globalThis.__AGY_CARBON_BRIDGE_TEARDOWN__ === teardown) {
      delete globalThis.__AGY_CARBON_BRIDGE_TEARDOWN__;
    }
  }

  globalThis.__AGY_CARBON_BRIDGE_TEARDOWN__ = teardown;

  function cleanupIfContextInvalidated() {
    if (isTornDown) return true;
    if (chrome.runtime?.id) return false;
    teardown();
    return true;
  }

  function syncChatUrl() {
    if (location.href === state.lastUrl) return false;
    state.lastUrl = location.href;
    state.chatId = Logic.extractGeminiChatId(location.href);
    state.lastSettledHash = '';
    state.pendingForceRecheck = false;
    state.lastObservedText = '';
    state.lastObservedRawTextContent = '';
    state.lastObservedChangedAt = 0;
    state.lastDisconnectSignature = '';
    state.tabRuntime = null;
    return true;
  }

  function isElementEffectivelyVisible(el) {
    if (!el) return false;
    for (let cur = el; cur; cur = cur.parentElement) {
      if (cur.hidden === true || cur.getAttribute?.('aria-hidden') === 'true') return false;
      const style = typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(cur) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    }
    if (!document.hidden && typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width <= 0 && rect.height <= 0) return false;
    }
    return true;
  }

  function extractStructuredDomText(rootEl) {
    if (!rootEl) return '';
    const rootChildren = rootEl.childNodes;
    if (!rootChildren || !rootChildren.length) return '';
    const textNodeType = globalThis.Node?.TEXT_NODE || 3;
    const elemNodeType = globalThis.Node?.ELEMENT_NODE || 1;
    const chunks = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === textNodeType) {
        chunks.push(String(node.nodeValue ?? node.textContent ?? ''));
        return;
      }
      if (node.nodeType !== elemNodeType) return;
      const tag = String(node.tagName || '').toUpperCase();
      if (node.id === HOST_ID || SKIP_DOM_TAGS.has(tag)) return;
      if (node.hidden === true || node.getAttribute?.('aria-hidden') === 'true') return;
      if (tag === 'BR') {
        chunks.push('\n');
        return;
      }
      const isBlock = BLOCK_DOM_TAGS.has(tag);
      if (isBlock) chunks.push('\n\n');
      const children = node.childNodes;
      if (children && children.length) {
        for (let i = 0; i < children.length; i++) {
          walk(children[i]);
        }
      }
      if (isBlock) chunks.push('\n\n');
      else if (tag === 'TD' || tag === 'TH') chunks.push(' ');
    };
    for (let i = 0; i < rootChildren.length; i++) {
      walk(rootChildren[i]);
    }
    return chunks
      .join('')
      .replace(/\r\n/g, '\n')
      .replace(/\u200B/g, '')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function queryFirstMatching(selectors, { enabledOnly = false, visibleOnly = false } = {}) {
    for (const sel of selectors || []) {
      if (!sel) continue;
      let list;
      try {
        list = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of list) {
        if (!el || el.closest(`#${HOST_ID}`)) continue;
        if (visibleOnly && !isElementEffectivelyVisible(el)) continue;
        if (enabledOnly) {
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        }
        return { el, selector: sel };
      }
    }
    return { el: null, selector: null };
  }

  function queryLastMatching(selectors) {
    for (const sel of selectors || []) {
      if (!sel) continue;
      let list;
      try {
        list = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      if (list.length > 0) {
        const filtered = Array.from(list).filter((n) => !n.closest(`#${HOST_ID}`));
        if (filtered.length > 0) {
          return { el: filtered[filtered.length - 1], selector: sel, count: filtered.length };
        }
      }
    }
    return { el: null, selector: null, count: 0 };
  }

  function auditSelectors(customSelectors = state.customSelectors) {
    const sel = customSelectors || Logic.DEFAULT_SELECTORS;
    const composer = queryFirstMatching(sel.composer, { visibleOnly: false });
    const composerEmpty = isComposerEmpty(composer.el);
    const sendButton = queryFirstMatching(sel.sendButton);
    const stopButton = queryFirstMatching(sel.stopButton, { visibleOnly: true });
    const assistantMessage = queryLastMatching(sel.assistantMessage);
    const errorBanner = queryFirstMatching(sel.errorBanner, { visibleOnly: true });
    const retryButton = queryFirstMatching(sel.retryButton, { visibleOnly: true });

    return {
      composer: { found: Boolean(composer.el), selector: composer.selector, empty: composerEmpty },
      sendButton: {
        found: Boolean(sendButton.el),
        selector: sendButton.selector,
        disabled: Boolean(sendButton.el && (sendButton.el.disabled || sendButton.el.getAttribute('aria-disabled') === 'true')),
        idleHidden: !sendButton.el && Boolean(composer.el) && composerEmpty,
      },
      stopButton: { found: Boolean(stopButton.el), selector: stopButton.selector },
      assistantMessage: { found: Boolean(assistantMessage.el), selector: assistantMessage.selector, count: assistantMessage.count },
      errorBanner: { found: Boolean(errorBanner.el), selector: errorBanner.selector },
      retryButton: { found: Boolean(retryButton.el), selector: retryButton.selector },
    };
  }

  function isComposerEmpty(el) {
    if (!el) return true;
    const raw = 'value' in el && el.tagName === 'TEXTAREA' ? el.value : el.textContent;
    return String(raw || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim() === '';
  }

  function isStreamingNow(audit) {
    if (audit?.stopButton?.found) return true;
    const stopMatch = queryFirstMatching(state.customSelectors.stopButton, { visibleOnly: true });
    return Boolean(stopMatch.el);
  }

  function collectDisconnectSignal() {
    const errMatch = queryFirstMatching(state.customSelectors.errorBanner, { visibleOnly: true });
    if (!errMatch.el) {
      return { detected: false, reason: null, matchedPhrase: null, source: null };
    }
    const snackbarText = errMatch.el.textContent?.trim() || '';
    let retryButtonLabel = '';
    for (const sel of state.customSelectors.retryButton || []) {
      if (!sel) continue;
      try {
        const btn = errMatch.el.querySelector(sel);
        if (btn && isElementEffectivelyVisible(btn)) {
          retryButtonLabel = btn.getAttribute('aria-label') || btn.textContent?.trim() || '';
          break;
        }
      } catch {
        // ignore invalid custom selector
      }
    }
    return Logic.detectDisconnectSignal({
      snackbarText,
      alertText: snackbarText,
      retryButtonLabel,
      lastTurnErrorText: '',
    });
  }

  function isLatestTurnFromAssistant(assistantEl) {
    if (!assistantEl) return false;
    const turnContainer = assistantEl.closest('model-response, [data-message-author-role="model"]') || assistantEl;
    const allTurns = Array.from(
      document.querySelectorAll('user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]'),
    ).filter((el) => el && !el.closest(`#${HOST_ID}`));

    for (const u of allTurns) {
      const isUser =
        u.tagName?.toLowerCase() === 'user-query' ||
        u.getAttribute?.('data-message-author-role') === 'user';
      if (!isUser) continue;
      const pos = turnContainer.compareDocumentPosition(u);
      if ((pos & Node.DOCUMENT_POSITION_DISCONNECTED) === 0 && (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && !turnContainer.contains(u)) {
        return false;
      }
    }
    return true;
  }

  function extractLatestAssistantText({ skipIfIdleUnchanged = false } = {}) {
    const msgMatch = queryLastMatching(state.customSelectors.assistantMessage);
    if (!msgMatch.el || !isLatestTurnFromAssistant(msgMatch.el)) {
      return { text: '', rawTextContent: '', skipped: false };
    }

    const rawTextContent = String(msgMatch.el.textContent || '');
    if (
      skipIfIdleUnchanged &&
      state.lastSettledHash &&
      state.lastObservedText &&
      rawTextContent === state.lastObservedRawTextContent
    ) {
      return { text: state.lastObservedText, rawTextContent, skipped: true };
    }

    const structured = extractStructuredDomText(msgMatch.el);
    const baseText = (structured || String(msgMatch.el.innerText || rawTextContent)).replace(/\u200B/g, '').trim();
    if (!baseText) return { text: '', rawTextContent, skipped: false };

    const outerTurn = msgMatch.el.closest('model-response, [data-message-author-role="model"]');
    const turnContainer = outerTurn || msgMatch.el;
    const chipSelector = '.follow-up-chip, followup-suggestion button, [data-test-id*="followup" i], suggestion-chip button';

    const normBase = Logic.normalizeTextForMatch(baseText);
    const seenChips = new Set();
    const chipLabels = [];
    for (const el of document.querySelectorAll(chipSelector)) {
      if (!el || el.closest(`#${HOST_ID}`)) continue;
      if (outerTurn && outerTurn.contains(el)) {
        // belongs to the latest outer turn
      } else if (turnContainer.contains(el)) {
        // belongs to the latest matched message element
      } else {
        const elOuter = el.closest?.('model-response, [data-message-author-role="model"]');
        if (elOuter && elOuter !== outerTurn) continue;
        const pos = turnContainer.compareDocumentPosition(el);
        if ((pos & Node.DOCUMENT_POSITION_DISCONNECTED) !== 0 || (pos & Node.DOCUMENT_POSITION_FOLLOWING) === 0) {
          continue;
        }
      }
      if (el.tagName !== 'BUTTON' && el.querySelector('button, .follow-up-chip')) continue;
      if (!isElementEffectivelyVisible(el)) continue;
      const label = String(extractStructuredDomText(el) || el.innerText || el.textContent || el.getAttribute?.('aria-label') || '')
        .replace(/\u200B/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!label || label.length > 200) continue;
      const normLabel = Logic.normalizeTextForMatch(label);
      if (!normLabel || ACTION_CHIP_EXCLUDE_RE.test(normLabel)) continue;
      if (seenChips.has(normLabel) || normBase.includes(normLabel)) continue;
      seenChips.add(normLabel);
      chipLabels.push(label);
    }

    const text = chipLabels.length > 0 ? `${baseText}\n\n${chipLabels.join('\n')}` : baseText;
    return { text, rawTextContent, skipped: false };
  }

  function checkTurnQuiescence({ forceRecheck = false, audit: providedAudit = null, fromHeartbeat = false } = {}) {
    if (forceRecheck) {
      state.pendingForceRecheck = true;
    }
    clearTimeout(state.quiescenceTimer);
    if (cleanupIfContextInvalidated()) return;
    if (syncChatUrl()) {
      initAndHeartbeat();
      return;
    }
    const effectiveForceRecheck = state.pendingForceRecheck;
    const audit = providedAudit || auditSelectors();
    if (isStreamingNow(audit)) {
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), 1000);
      return;
    }
    const extracted = extractLatestAssistantText({
      skipIfIdleUnchanged: Boolean(fromHeartbeat && !effectiveForceRecheck),
    });
    const text = extracted.text;
    if (!text) {
      state.pendingForceRecheck = false;
      return;
    }
    if (extracted.skipped) return;

    const now = Date.now();
    if (text !== state.lastObservedText) {
      state.lastObservedText = text;
      state.lastObservedRawTextContent = extracted.rawTextContent;
      state.lastObservedChangedAt = now;
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), QUIESCENCE_MS);
      return;
    }
    state.lastObservedRawTextContent = extracted.rawTextContent;

    if (now - state.lastObservedChangedAt < QUIESCENCE_MS - 120) {
      const waitMs = Math.max(200, QUIESCENCE_MS - (now - state.lastObservedChangedAt));
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), waitMs);
      return;
    }

    const turnHash = Logic.fnv1aHash(`${state.chatId || ''}:${text}`);
    if (!effectiveForceRecheck && turnHash === state.lastSettledHash) return;
    state.lastSettledHash = turnHash;
    state.pendingForceRecheck = false;

    chrome.runtime
      .sendMessage({
        type: 'TURN_SETTLED',
        chatId: state.chatId,
        url: location.href,
        text,
        turnHash,
        forceRecheck: Boolean(effectiveForceRecheck),
        selectorAudit: audit,
      })
      .then((res) => {
        if (isTornDown) return;
        if (res?.classification?.kind === 'PHASE_HANDOFF' && state.chatConfig?.continuousMode) {
          showToast(res.ok ? 'Fase confirmada · avançando...' : `Esteira bloqueada (${res.pipeline?.errorCode || 'erro'})`);
        }
      })
      .catch(() => {});
  }

  function scheduleDomInspection() {
    clearTimeout(state.mutationTimer);
    state.mutationTimer = setTimeout(() => {
      if (cleanupIfContextInvalidated()) return;
      if (syncChatUrl()) {
        initAndHeartbeat();
        return;
      }
      const sig = collectDisconnectSignal();
      if (sig.detected) {
        const key = `${sig.reason}:${sig.matchedPhrase}`;
        if (key !== state.lastDisconnectSignature) {
          state.lastDisconnectSignature = key;
          chrome.runtime
            .sendMessage({
              type: 'DISCONNECT_DETECTED',
              chatId: state.chatId,
              url: location.href,
              disconnectSignal: sig,
              selectorAudit: auditSelectors(),
            })
            .catch(() => {});
        }
      } else {
        state.lastDisconnectSignature = '';
      }
      checkTurnQuiescence();
    }, MUTATION_DEBOUNCE_MS);
  }

  function dispatchInputEvents(composer, text) {
    const targets = [composer];
    const richTa = composer?.closest?.('rich-textarea');
    if (richTa && richTa !== composer) targets.push(richTa);
    const InputEv = globalThis.InputEvent || globalThis.Event;
    const Ev = globalThis.Event;
    for (const target of targets) {
      if (!target || typeof target.dispatchEvent !== 'function') continue;
      if (InputEv) {
        target.dispatchEvent(new InputEv('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
        target.dispatchEvent(new InputEv('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
      }
      if (Ev) {
        target.dispatchEvent(new Ev('change', { bubbles: true }));
      }
    }
  }

  function populateContentEditableLines(composer, text) {
    if (typeof document.createElement === 'function' && typeof composer.appendChild === 'function') {
      composer.textContent = '';
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const p = document.createElement('p');
        if (line) {
          p.textContent = line;
        } else {
          p.appendChild(document.createElement('br'));
        }
        composer.appendChild(p);
      }
      if (isComposerEmpty(composer)) {
        composer.textContent = text;
      }
      return;
    }
    composer.textContent = text;
  }

  function isUserTypingActive() {
    if (!state.userTypingActive) return false;
    if (Date.now() - state.lastTypingAt >= TYPING_COOLDOWN_MS) {
      state.userTypingActive = false;
      return false;
    }
    return true;
  }

  function stepInsertPrompt(promptText, { force = false } = {}) {
    const text = String(promptText || '').trim();
    if (!text) return { ok: false, inserted: false, reason: 'empty_prompt' };

    const audit = auditSelectors();
    if (!force && isStreamingNow(audit)) {
      return { ok: false, inserted: false, reason: 'streaming_active' };
    }
    if (!force && isUserTypingActive()) {
      return { ok: false, inserted: false, reason: 'user_typing' };
    }

    const compMatch = queryFirstMatching(state.customSelectors.composer);
    const composer = compMatch.el;
    if (!composer) {
      return { ok: false, inserted: false, reason: 'composer_not_found' };
    }
    if (!force && !isComposerEmpty(composer)) {
      return { ok: false, inserted: false, reason: 'composer_not_empty' };
    }

    composer.focus?.();
    if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      const proto = composer.tagName === 'TEXTAREA' ? globalThis.HTMLTextAreaElement?.prototype : globalThis.HTMLInputElement?.prototype;
      const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      if (desc?.set) desc.set.call(composer, text);
      else composer.value = text;
      dispatchInputEvents(composer, text);
    } else {
      let inserted = false;
      if (!document.hidden && document.hasFocus?.()) {
        try {
          const sel = globalThis.getSelection?.();
          if (sel && typeof document.createRange === 'function') {
            const range = document.createRange();
            range.selectNodeContents(composer);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          inserted = Boolean(document.execCommand?.('insertText', false, text));
        } catch {
          inserted = false;
        }
      }
      if (!inserted || isComposerEmpty(composer)) {
        composer.classList?.remove?.('ql-blank');
        populateContentEditableLines(composer, text);
        dispatchInputEvents(composer, text);
      }
    }

    const ok = !isComposerEmpty(composer);
    return { ok, inserted: ok, ...(ok ? {} : { reason: 'insert_failed' }) };
  }

  function stepSubmitPrompt() {
    const compMatch = queryFirstMatching(state.customSelectors.composer);
    const composer = compMatch.el;
    const sendMatch = queryFirstMatching(state.customSelectors.sendButton, { enabledOnly: true });
    if (sendMatch.el) {
      sendMatch.el.click?.();
    } else if (composer && typeof composer.dispatchEvent === 'function') {
      const KbEvent = globalThis.KeyboardEvent || globalThis.Event;
      if (KbEvent) {
        for (const evType of ['keydown', 'keypress', 'keyup']) {
          composer.dispatchEvent(
            new KbEvent(evType, {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            }),
          );
        }
      }
    }
    const immediateVerified = (Boolean(composer) && isComposerEmpty(composer)) || isStreamingNow(auditSelectors());
    return { ok: true, clickedButton: Boolean(sendMatch.el), immediateVerified };
  }

  function stepVerifyPrompt() {
    const comp = queryFirstMatching(state.customSelectors.composer).el;
    const postAudit = auditSelectors();
    const verified = (Boolean(comp) && isComposerEmpty(comp)) || isStreamingNow(postAudit);
    return { ok: verified, sent: verified, verified, ...(verified ? {} : { reason: 'send_unverified' }) };
  }

  function pullTabSnapshot() {
    syncChatUrl();
    const audit = auditSelectors();
    const streaming = isStreamingNow(audit);
    const disconnectSignal = collectDisconnectSignal();
    const extracted = streaming ? { text: '' } : extractLatestAssistantText({ skipIfIdleUnchanged: false });
    const assistantText = extracted.text || '';
    return {
      ok: true,
      chatId: state.chatId,
      url: location.href,
      hidden: Boolean(document.hidden),
      isStreaming: streaming,
      userTypingActive: isUserTypingActive(),
      selectorAudit: audit,
      disconnectSignal,
      assistantText,
      turnHash: assistantText ? Logic.fnv1aHash(`${state.chatId || ''}:${assistantText}`) : '',
    };
  }

  async function injectAndSendPrompt(promptText, { force = false } = {}) {
    const ins = stepInsertPrompt(promptText, { force });
    if (!ins.ok) {
      return { ok: false, sent: false, reason: ins.reason || 'insert_failed' };
    }
    await new Promise((r) => setTimeout(r, 180));
    stepSubmitPrompt();
    await new Promise((r) => setTimeout(r, 900));
    return stepVerifyPrompt();
  }

  // --- Isolated Shadow DOM Mini-HUD ---
  function showToast(text) {
    if (isTornDown) return;
    state.toastText = String(text || '');
    clearTimeout(state.toastTimer);
    renderHud();
    if (state.toastText) {
      state.toastTimer = setTimeout(() => {
        if (isTornDown) return;
        state.toastText = '';
        renderHud();
      }, 4000);
    }
  }

  function ensureHud() {
    if (isTornDown || !document.body) return null;
    if (shadowRoot && hostEl) {
      if (!hostEl.isConnected) {
        document.body.appendChild(hostEl);
      }
      return shadowRoot;
    }
    document.getElementById(HOST_ID)?.remove();
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;bottom:18px;right:18px;z-index:2147483000;font-family:Inter,system-ui,-apple-system,sans-serif;';
    hostEl = host;
    shadowRoot = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    shadowRoot.addEventListener('click', async (ev) => {
      if (cleanupIfContextInvalidated()) return;
      const btn = ev.target?.closest?.('[data-action]');
      if (!btn) return;
      if (syncChatUrl()) {
        await initAndHeartbeat();
      }
      const action = btn.getAttribute('data-action');
      if (action === 'toggleExpand') {
        state.expanded = !state.expanded;
        renderHud();
        return;
      }
      if (action === 'copyDiagnostic') {
        const res = await chrome.runtime.sendMessage({ type: 'HUD_ACTION', chatId: state.chatId, action });
        if (res?.diagnosticReport) {
          try {
            await navigator.clipboard.writeText(res.diagnosticReport);
            showToast('Diagnóstico copiado');
          } catch {
            showToast('Falha ao copiar (permissão)');
          }
        }
        return;
      }
      const res = await chrome.runtime.sendMessage({ type: 'HUD_ACTION', chatId: state.chatId, action });
      if (action === 'toggleContinuous' && res?.chatConfig) {
        state.chatConfig = res.chatConfig;
        showToast(res.chatConfig.continuousMode ? 'Modo Contínuo ON' : 'Modo Contínuo OFF');
      } else if (res?.ok) {
        showToast(`${action} OK`);
      } else {
        showToast(res?.message || res?.reason || `${action} falhou`);
      }
      renderHud();
    });
    return shadowRoot;
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderHud() {
    const root = ensureHud();
    if (!root) return;
    const isLight = state.theme === 'light';
    const online = Boolean(state.bridgeSummary?.ok);
    const continuous = Boolean(state.chatConfig?.continuousMode);
    const hasErr = Boolean(state.tabRuntime?.lastPipelineErrorCode);
    const pillDot = !online ? '#64748b' : hasErr ? '#ef4444' : continuous ? '#3b82f6' : '#22c55e';
    const pillLabel = !online
      ? 'AGY · Offline'
      : hasErr
        ? `AGY · ${state.tabRuntime.lastPipelineErrorCode}`
        : continuous
          ? 'AGY · Contínuo ON'
          : 'AGY · Online';
    const repoLabel = state.chatConfig?.boundRepo ? state.chatConfig.boundRepo.split(/[\\/]/).pop() : 'Sem repo';
    const activeCount = Array.isArray(state.bridgeSummary?.activeCycles) ? state.bridgeSummary.activeCycles.length : 0;
    const renderKey = JSON.stringify([
      state.expanded,
      isLight,
      online,
      continuous,
      hasErr ? state.tabRuntime.lastPipelineErrorCode : '',
      state.chatId || 'draft',
      repoLabel,
      activeCount,
      state.toastText || '',
    ]);
    if (renderKey === lastHudRenderKey && root.innerHTML) return;
    lastHudRenderKey = renderKey;

    root.innerHTML = `
      <style>
        :host { all: initial; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        .wrap { color: ${isLight ? '#111827' : '#eef1f7'}; font-size: 12px; line-height: 1.35; }
        .pill {
          display: inline-flex; align-items: center; gap: 8px;
          padding: 7px 12px; border-radius: 999px; cursor: pointer;
          background: ${isLight ? 'rgba(255,255,255,0.95)' : 'rgba(15,19,28,0.9)'};
          border: 1px solid ${isLight ? '#d1d9e6' : '#252d3d'};
          color: inherit; font: inherit; font-weight: 600;
          box-shadow: 0 6px 20px rgba(0,0,0,${isLight ? '0.1' : '0.38'});
          backdrop-filter: blur(10px);
        }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: ${pillDot}; flex-shrink: 0; }
        .drawer {
          width: 268px; padding: 12px; border-radius: 12px;
          background: ${isLight ? 'rgba(255,255,255,0.97)' : 'rgba(14,18,27,0.94)'};
          border: 1px solid ${isLight ? '#d1d9e6' : '#252d3d'};
          box-shadow: 0 12px 30px rgba(0,0,0,${isLight ? '0.14' : '0.5'});
          backdrop-filter: blur(14px);
        }
        .head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
        .title { display: flex; align-items: center; gap: 7px; font-weight: 600; font-size: 12px; }
        .close {
          background: transparent; border: 1px solid ${isLight ? '#dbe1ea' : '#283144'};
          color: ${isLight ? '#5b667a' : '#94a3b8'}; border-radius: 6px; padding: 2px 7px; cursor: pointer; font-size: 11px;
        }
        .meta {
          font-size: 11px; color: ${isLight ? '#5b667a' : '#94a3b8'};
          margin-bottom: 10px; font-variant-numeric: tabular-nums;
          white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
        .btn {
          padding: 6px 8px; border-radius: 8px; cursor: pointer; font-size: 11px; font-weight: 500;
          border: 1px solid ${isLight ? '#dbe1ea' : '#263042'};
          background: ${isLight ? '#f4f6f9' : '#161c29'};
          color: inherit; text-align: center;
        }
        .btn:hover { border-color: #3b82f6; }
        .btn-primary {
          grid-column: span 2;
          background: ${continuous ? '#2563eb' : isLight ? '#eef2f7' : '#1b2333'};
          color: ${continuous ? '#ffffff' : 'inherit'};
          border-color: ${continuous ? '#3b82f6' : isLight ? '#cbd5e1' : '#2d374c'};
          font-weight: 600;
        }
        .btn-wide { grid-column: span 2; }
        .toast {
          margin-top: 8px; padding: 5px 8px; border-radius: 6px; font-size: 11px;
          background: ${isLight ? '#eef2f7' : '#192131'};
          border: 1px solid ${isLight ? '#cbd5e1' : '#2a3548'};
        }
      </style>
      <div class="wrap">
        ${
          !state.expanded
            ? `<button class="pill" data-action="toggleExpand" title="Expandir AGY Carbon Bridge">
                <span class="dot"></span>
                <span>${escapeHtml(pillLabel)}</span>
               </button>`
            : `<div class="drawer">
                <div class="head">
                  <div class="title"><span class="dot"></span><span>AGY Carbon Bridge</span></div>
                  <button class="close" data-action="toggleExpand">Minimizar</button>
                </div>
                <div class="meta">Chat: ${escapeHtml(state.chatId || 'draft')} · ${escapeHtml(repoLabel)} · ${activeCount} ativo(s)</div>
                <div class="grid">
                  <button class="btn btn-primary" data-action="toggleContinuous">
                    Modo Contínuo: ${continuous ? 'ON' : 'OFF'}
                  </button>
                  <button class="btn" data-action="reconnect">Reconectar</button>
                  <button class="btn" data-action="commit">Commit</button>
                  <button class="btn" data-action="merge">Merge</button>
                  <button class="btn" data-action="push">Push</button>
                  <button class="btn btn-wide" data-action="drive">Backup Drive</button>
                  <button class="btn btn-wide" data-action="copyDiagnostic">Copiar Diagnóstico</button>
                </div>
                ${state.toastText ? `<div class="toast">${escapeHtml(state.toastText)}</div>` : ''}
              </div>`
        }
      </div>
    `;
  }

  function bindTypingTrackers() {
    const onInputActivity = (ev) => {
      if (ev.isTrusted === false) return;
      const target = ev.target;
      if (!target || target.closest?.(`#${HOST_ID}`)) return;
      const isEditable =
        target.isContentEditable ||
        target.tagName === 'TEXTAREA' ||
        target.getAttribute?.('role') === 'textbox';
      if (!isEditable) return;
      state.userTypingActive = true;
      state.lastTypingAt = Date.now();
      clearTimeout(state.typingTimer);
      state.typingTimer = setTimeout(() => {
        if (Date.now() - state.lastTypingAt >= TYPING_COOLDOWN_MS - 100) {
          state.userTypingActive = false;
        }
      }, TYPING_COOLDOWN_MS);
    };

    typingHandler = onInputActivity;
    document.addEventListener('keydown', onInputActivity, true);
    document.addEventListener('input', onInputActivity, true);
    document.addEventListener('compositionstart', onInputActivity, true);
  }

  async function initAndHeartbeat() {
    if (cleanupIfContextInvalidated()) return;
    try {
      const initRes = await chrome.runtime.sendMessage({
        type: 'CONTENT_INIT',
        chatId: state.chatId,
        url: location.href,
      });
      if (isTornDown) return;
      if (initRes?.ok) {
        if (initRes.chatId) state.chatId = initRes.chatId;
        if (initRes.chatConfig) state.chatConfig = initRes.chatConfig;
        if (initRes.theme) state.theme = initRes.theme;
        if (initRes.customSelectors) state.customSelectors = initRes.customSelectors;
        if (initRes.bridgeSummary) state.bridgeSummary = initRes.bridgeSummary;
        state.tabRuntime = initRes.tabRuntime || null;
      }
    } catch {
      // extension context may be reloading
    }
    if (!isTornDown) renderHud();
  }

  function sendHeartbeat() {
    if (cleanupIfContextInvalidated()) return;
    const urlChanged = syncChatUrl();
    if (urlChanged) {
      initAndHeartbeat();
    }
    const audit = auditSelectors();
    const streaming = isStreamingNow(audit);
    if (!streaming) {
      checkTurnQuiescence({ audit, fromHeartbeat: true });
    }
    const disconnectSignal = collectDisconnectSignal();
    chrome.runtime
      .sendMessage({
        type: 'CONTENT_HEARTBEAT',
        chatId: state.chatId,
        url: location.href,
        isStreaming: streaming,
        userTypingActive: isUserTypingActive(),
        selectorAudit: audit,
        disconnectSignal,
      })
      .then((res) => {
        if (isTornDown || !res?.ok) return;
        if (res.chatConfig) state.chatConfig = res.chatConfig;
        if (res.theme) state.theme = res.theme;
        if (res.bridgeSummary) state.bridgeSummary = res.bridgeSummary;
        if (res.tabRuntime) state.tabRuntime = res.tabRuntime;
        renderHud();
      })
      .catch(() => {});
  }

  messageHandler = (msg, _sender, sendResponse) => {
    if (isTornDown) return false;
    if (msg?.type === 'PULL_TAB_SNAPSHOT') {
      sendResponse(pullTabSnapshot());
      return false;
    }
    if (msg?.type === 'STEP_INSERT_PROMPT') {
      sendResponse(stepInsertPrompt(msg.prompt, { force: Boolean(msg.force) }));
      return false;
    }
    if (msg?.type === 'STEP_SUBMIT_PROMPT') {
      sendResponse(stepSubmitPrompt());
      return false;
    }
    if (msg?.type === 'STEP_VERIFY_PROMPT') {
      sendResponse(stepVerifyPrompt());
      return false;
    }
    if (msg?.type === 'INJECT_AND_SEND') {
      injectAndSendPrompt(msg.prompt, { force: Boolean(msg.force) })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, sent: false, reason: err?.message || String(err) }));
      return true;
    }
    if (msg?.type === 'RUN_SELECTOR_AUDIT') {
      sendResponse({ ok: true, selectorAudit: auditSelectors() });
      return false;
    }
    if (msg?.type === 'RECHECK_LATEST_TURN') {
      checkTurnQuiescence({ forceRecheck: true });
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'STATE_SYNC') {
      if (msg.chatConfig) state.chatConfig = msg.chatConfig;
      if (msg.theme) state.theme = msg.theme;
      if (msg.customSelectors) state.customSelectors = msg.customSelectors;
      if (msg.bridgeSummary) state.bridgeSummary = msg.bridgeSummary;
      if (msg.tabRuntime !== undefined) state.tabRuntime = msg.tabRuntime;
      renderHud();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  };
  chrome.runtime.onMessage.addListener(messageHandler);

  function sendKeepAlivePing() {
    if (isTornDown || !chrome.runtime?.id || !keepAlivePort) return;
    syncChatUrl();
    try {
      keepAlivePort.postMessage({
        type: 'KEEPALIVE_PING',
        chatId: state.chatId,
        hidden: Boolean(document.hidden),
      });
    } catch {
      try {
        keepAlivePort.disconnect?.();
      } catch {
        // ignore
      }
      keepAlivePort = null;
      scheduleKeepAliveReconnect();
    }
  }

  function scheduleKeepAliveReconnect() {
    if (isTornDown || !chrome.runtime?.id) return;
    clearTimeout(keepAliveReconnectTimer);
    keepAliveReconnectTimer = setTimeout(() => {
      keepAliveReconnectTimer = null;
      if (!isTornDown && chrome.runtime?.id) {
        connectKeepAlivePort();
      }
    }, KEEPALIVE_RECONNECT_MS);
    keepAliveReconnectTimer?.unref?.();
  }

  function connectKeepAlivePort() {
    if (isTornDown || !chrome.runtime?.id) return;
    if (typeof chrome.runtime?.connect !== 'function' || keepAlivePort) return;
    try {
      const port = chrome.runtime.connect({ name: 'agy-keepalive' });
      if (!port) return;
      keepAlivePort = port;
      port.onDisconnect?.addListener?.(() => {
        if (keepAlivePort === port) keepAlivePort = null;
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
        if (!isTornDown && chrome.runtime?.id) {
          scheduleKeepAliveReconnect();
        }
      });
      clearInterval(keepAliveTimer);
      keepAliveTimer = setInterval(sendKeepAlivePing, KEEPALIVE_PING_MS);
      keepAliveTimer?.unref?.();
    } catch {
      scheduleKeepAliveReconnect();
    }
  }

  bindTypingTrackers();
  initAndHeartbeat();
  connectKeepAlivePort();

  observer = new MutationObserver(() => {
    scheduleDomInspection();
  });
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
  heartbeatTimer?.unref?.();
})();
