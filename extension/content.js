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
    lastObservedBaseText: '',
    lastObservedRawTextContent: '',
    lastObservedChangedAt: 0,
    lastSettledHash: '',
    pendingForceRecheck: false,
    pendingMentionBody: '',
    lastDisconnectSignature: '',
    lastPendingQuestion: null,
    lastPendingPermission: null,
    lastPendingPermissionSig: '',
    toastText: '',
    toastTimer: null,
  };

  const ACTION_CHIP_EXCLUDE_RE =
    /^(?:copiar|copy|gostei|like|dislike|compartilhar|share|ouvir|listen|mais|more|editar|edit|regenerar|regenerate|tentar novamente|try again)\b/i;
  const CYCLE_ID_SCAN_RE = /\bcyc_[a-z0-9]{6,16}_[a-z0-9]{4,12}\b/gi;
  const CONV_UUID_SCAN_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
  const CONTINUE_CHIP_RE =
    /\b(?:continuar|continue|prosseguir|proceed|avancar|proxima fase|proxima etapa|next phase|next step|retomar|resume)\b/i;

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
  let decisionInteractionHandler = null;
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
    if (decisionInteractionHandler) {
      document.removeEventListener('pointerdown', decisionInteractionHandler, true);
      document.removeEventListener('change', decisionInteractionHandler, true);
      decisionInteractionHandler = null;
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
    state.pendingMentionBody = '';
    state.lastObservedBaseText = '';
    state.lastObservedRawTextContent = '';
    state.lastPendingQuestion = null;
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
    state.pendingMentionBody = '';
    state.lastObservedText = '';
    state.lastObservedBaseText = '';
    state.lastObservedRawTextContent = '';
    state.lastObservedChangedAt = 0;
    state.lastDisconnectSignature = '';
    state.lastPendingQuestion = null;
    state.lastPendingPermission = null;
    state.lastPendingPermissionSig = '';
    state.tabRuntime = null;
    return true;
  }

  function isElementEffectivelyVisible(el) {
    if (!el) return false;
    const doc = typeof document !== 'undefined' ? document : null;
    for (let cur = el; cur; cur = cur.parentElement) {
      if (cur.hidden === true || cur.getAttribute?.('aria-hidden') === 'true') return false;
      const style = typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(cur) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    }
    const viewportWidth = Number(globalThis.innerWidth ?? doc?.documentElement?.clientWidth ?? 1);
    const viewportHeight = Number(globalThis.innerHeight ?? doc?.documentElement?.clientHeight ?? 1);
    const hasPositiveViewport = viewportWidth > 0 && viewportHeight > 0;
    if (!doc?.hidden && hasPositiveViewport && typeof el.getBoundingClientRect === 'function') {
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
    const tag = String(el.tagName || '').toUpperCase();
    const raw = 'value' in el && (tag === 'TEXTAREA' || tag === 'INPUT') ? el.value : el.textContent;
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
    const baseSignal = Logic.detectDisconnectSignal({
      snackbarText,
      alertText: snackbarText,
      retryButtonLabel,
      lastTurnErrorText: '',
    });
    if (typeof Logic.classifyErrorBanner === 'function') {
      const classified = Logic.classifyErrorBanner({
        bannerText: snackbarText,
        alertText: snackbarText,
        retryButtonLabel,
        lastTurnText: '',
      });
      return {
        ...baseSignal,
        category: classified.category,
        retryable: classified.retryable,
        retryButtonAvailable: classified.retryButtonAvailable,
        suggestedBackoffMs: classified.suggestedBackoffMs,
      };
    }
    return baseSignal;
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

  const FOLLOWUP_CHIP_SELECTOR =
    '.follow-up-chip, followup-suggestion button, [data-test-id*="followup" i], suggestion-chip button';
  const DECISION_OPTION_SELECTOR =
    'mat-radio-button, mat-checkbox, input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]';
  const DECISION_CARD_SELECTOR =
    'clarification-card, ask-question, ask-question-card, question-card, elicitation-card, elicitations-group, structured-question, multiple-choice-card, confirmation-card, tool-confirmation, action-confirmation, [data-test-id*="clarification" i], [data-test-id*="ask-question" i], [data-test-id*="ask_question" i], [data-test-id*="elicitation" i], [data-test-id*="confirmation" i]';
  const CONFIRM_CARD_BTN_RE =
    /^(?:confirmar|confirm|permitir|allow|allow once|always allow|allow always|allow for this (?:chat|conversation)|allow access|permitir uma vez|permitir sempre|sempre permitir|permitir neste chat|permitir nesta conversa|permitir acesso|grant|grant access|grant permission|conceder|conceder acesso|conceder permissao|aprovar|approve|autorizar|authorize|aceitar|accept|executar|executar codigo|run|run code|execute|negar|deny|don'?t allow|do not allow|nao permitir|recusar|reject|decline|bloquear|block|pular|skip|enviar resposta|submit|continuar com selecao)$/i;
  const PERMISSION_DIALOG_SELECTOR =
    '[role="dialog"], [role="alertdialog"], mat-dialog-container, .cdk-overlay-pane [role="dialog"], .cdk-overlay-pane [role="alertdialog"], .cdk-overlay-pane mat-dialog-container';
  const PERMISSION_CARD_SELECTOR =
    'permission-card, permission-prompt, tool-confirmation, confirmation-card, action-confirmation, extension-confirmation, mcp-consent, oauth-consent, consent-card, approval-card, [data-test-id*="permission" i], [data-test-id*="approval" i], [data-test-id*="consent" i], [data-test-id*="tool-confirm" i], [data-test-id*="action-confirm" i], [data-test-id*="tool-auth" i], [data-test-id*="extension-auth" i], [data-test-id*="confirmation" i]';
  const PERMISSION_INLINE_CONTAINER_SELECTOR =
    '[class*="permission" i], [class*="consent" i], [class*="approval" i], [class*="tool-confirm" i], [class*="extension-confirm" i], [role="region"]';
  const NON_TEXT_INPUT_TYPES = new Set([
    'hidden', 'radio', 'checkbox', 'file', 'button', 'submit', 'reset', 'image', 'range', 'color',
  ]);

  function safeQuerySelectorAll(root, selector) {
    if (!root || !selector || typeof root.querySelectorAll !== 'function') return [];
    try {
      return Array.from(root.querySelectorAll(selector)).filter(Boolean);
    } catch {
      return [];
    }
  }

  function isControlDisabled(el) {
    if (!el) return true;
    if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') return true;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'MAT-RADIO-BUTTON' || tag === 'MAT-CHECKBOX') {
      if (
        el.classList?.contains?.('mat-mdc-radio-disabled') ||
        el.classList?.contains?.('mat-mdc-checkbox-disabled') ||
        el.classList?.contains?.('mat-radio-disabled') ||
        el.classList?.contains?.('mat-checkbox-disabled')
      ) {
        return true;
      }
      const innerInput = el.querySelector?.('input[type="radio"], input[type="checkbox"]');
      if (innerInput && (innerInput.disabled || innerInput.getAttribute?.('aria-disabled') === 'true')) {
        return true;
      }
    }
    return false;
  }

  function isEditableTextInput(el) {
    if (!el || el.readOnly) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag !== 'INPUT') return false;
    const inputType = String(el.type || el.getAttribute?.('type') || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }

  function isEnabledVisibleControl(el) {
    return Boolean(el && !isControlDisabled(el) && isElementEffectivelyVisible(el));
  }

  function deduplicateAncestors(elements) {
    const set = new Set(elements);
    return elements.filter((el) => {
      for (const other of set) {
        if (other !== el && other.contains?.(el)) return false;
      }
      return true;
    });
  }

  function getControlLabel(el) {
    if (!el) return '';
    const cleanText = (s) =>
      String(s || '')
        .replace(/\u200B/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    const direct = cleanText(extractStructuredDomText(el) || el.innerText || el.textContent);
    if (direct) return direct;

    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT') {
      const associatedLabel = el.labels?.[0] || el.closest?.('label') || null;
      if (associatedLabel) {
        const lblText = cleanText(
          extractStructuredDomText(associatedLabel) || associatedLabel.innerText || associatedLabel.textContent,
        );
        if (lblText) return lblText;
      }
      const labelledBy = String(el.getAttribute?.('aria-labelledby') || '').trim();
      if (labelledBy && typeof document.getElementById === 'function') {
        const parts = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id))
          .filter(Boolean)
          .map((node) => cleanText(extractStructuredDomText(node) || node.innerText || node.textContent))
          .filter(Boolean);
        if (parts.length > 0) return parts.join(' ');
      }
      const id = String(el.id || el.getAttribute?.('id') || '').trim();
      if (id && typeof document.querySelectorAll === 'function') {
        for (const lbl of safeQuerySelectorAll(document, 'label[for]')) {
          if (lbl.getAttribute?.('for') === id) {
            const forText = cleanText(extractStructuredDomText(lbl) || lbl.innerText || lbl.textContent);
            if (forText) return forText;
          }
        }
      }
    }

    return cleanText(el.getAttribute?.('aria-label') || el.getAttribute?.('value') || '');
  }

  function getOptionKind(el) {
    const tag = String(el?.tagName || '').toUpperCase();
    const role = String(el?.getAttribute?.('role') || '').toLowerCase();
    const inputType = String(el?.type || el?.getAttribute?.('type') || '').toLowerCase();
    if (tag === 'MAT-CHECKBOX' || role === 'checkbox' || (tag === 'INPUT' && inputType === 'checkbox')) {
      return 'checkbox';
    }
    if (tag === 'MAT-RADIO-BUTTON' || role === 'radio' || (tag === 'INPUT' && inputType === 'radio')) {
      return 'radio';
    }
    return 'button';
  }

  function isOptionChecked(el) {
    if (!el) return false;
    if (el.checked === true) return true;
    const ariaChecked = String(el.getAttribute?.('aria-checked') || '').toLowerCase();
    if (ariaChecked === 'true') return true;
    const inner = el.querySelector?.('input[type="radio"], input[type="checkbox"]');
    if (inner && (inner.checked === true || String(inner.getAttribute?.('aria-checked') || '').toLowerCase() === 'true')) {
      return true;
    }
    return Boolean(
      el.classList?.contains?.('mat-mdc-radio-checked') ||
        el.classList?.contains?.('mat-mdc-checkbox-checked') ||
        el.classList?.contains?.('mat-radio-checked') ||
        el.classList?.contains?.('mat-checkbox-checked'),
    );
  }

  function findDecisionQuestionText({ cardEl = null, outerTurn = null, msgEl = null, excludeLabels = [] } = {}) {
    const excludeNorm = new Set(
      (excludeLabels || []).map((l) => Logic.normalizeTextForMatch(l)).filter(Boolean),
    );
    if (cardEl) {
      const headerEls = safeQuerySelectorAll(
        cardEl,
        '[class*="question" i], [class*="prompt" i], [class*="title" i], [class*="header" i], h1, h2, h3, h4, p',
      );
      for (const h of headerEls) {
        if (!isElementEffectivelyVisible(h)) continue;
        const txt = getControlLabel(h);
        const norm = Logic.normalizeTextForMatch(txt);
        if (!norm || excludeNorm.has(norm) || CONFIRM_CARD_BTN_RE.test(norm)) continue;
        return txt.slice(0, 420);
      }
    }
    const sourceEl = msgEl || outerTurn;
    if (!sourceEl) return '';
    const raw = String(
      extractStructuredDomText(sourceEl) || sourceEl.innerText || sourceEl.textContent || '',
    )
      .replace(/\u200B/g, '')
      .trim();
    if (!raw) return '';
    const keptLines = raw.split(/\r?\n/).filter((line) => {
      const norm = Logic.normalizeTextForMatch(line);
      if (!norm) return true;
      return !excludeNorm.has(norm);
    });
    const paragraphs = keptLines
      .join('\n')
      .split(/\n{2,}/)
      .map((p) => p.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (paragraphs.length === 0) return '';
    for (let i = paragraphs.length - 1; i >= 0; i--) {
      if (/[?:]$/.test(paragraphs[i])) {
        return paragraphs[i].slice(0, 420);
      }
    }
    return paragraphs[paragraphs.length - 1].slice(0, 420);
  }

  function buildDecisionCardResult({
    reason,
    cardEl = null,
    outerTurn = null,
    msgEl = null,
    optionElements = [],
    freeTextInputEl = null,
    submitButtonEl = null,
  }) {
    const keptElements = [];
    const options = [];
    for (const el of optionElements || []) {
      if (options.length >= 12) break;
      const kind = getOptionKind(el);
      let label = getControlLabel(el);
      if (!label && (kind === 'radio' || kind === 'checkbox')) {
        label = `Option ${options.length + 1}`;
      }
      if (!label) continue;
      options.push({
        index: options.length,
        label,
        kind,
        checked: isOptionChecked(el),
      });
      keptElements.push(el);
    }
    const multiSelect = options.some((o) => o.kind === 'checkbox');
    const freeTextPlaceholder = freeTextInputEl
      ? String(
          freeTextInputEl.getAttribute?.('placeholder') ||
            freeTextInputEl.placeholder ||
            freeTextInputEl.getAttribute?.('aria-label') ||
            '',
        )
          .trim()
          .slice(0, 120)
      : '';
    const submitLabel = submitButtonEl ? getControlLabel(submitButtonEl).slice(0, 80) : '';
    const excludeLabels = options.map((o) => o.label);
    if (submitLabel) excludeLabels.push(submitLabel);
    const questionText = findDecisionQuestionText({ cardEl, outerTurn, msgEl, excludeLabels });
    const rawCard = {
      reason,
      questionText,
      promptExcerpt: questionText,
      multiSelect,
      options,
      hasFreeTextInput: Boolean(freeTextInputEl),
      freeTextPlaceholder,
      submitLabel,
      submitButtonLabel: submitLabel,
    };
    const decisionCard =
      typeof Logic?.normalizeDecisionCard === 'function' ? Logic.normalizeDecisionCard(rawCard) : rawCard;
    return {
      active: true,
      reason,
      decisionCard,
      _controls: {
        optionElements: keptElements,
        freeTextInputEl: freeTextInputEl || null,
        submitButtonEl: submitButtonEl || null,
      },
    };
  }

  function detectActiveDecisionWidget({ latestTurnRole = 'none', lastTurn = null, msgEl = null } = {}) {
    if (latestTurnRole !== 'assistant') {
      return { active: false, reason: '', decisionCard: null, _controls: null };
    }
    const outerTurn = msgEl?.closest?.('model-response, [data-message-author-role="model"]') || lastTurn || msgEl || null;
    const composerEl = queryFirstMatching(state.customSelectors.composer).el;
    const composerRoot =
      composerEl?.closest?.('rich-textarea, input-area-v2, .input-area-container, form') || composerEl || null;

    const DISCONNECTED = globalThis.Node?.DOCUMENT_POSITION_DISCONNECTED || 1;
    const FOLLOWING = globalThis.Node?.DOCUMENT_POSITION_FOLLOWING || 4;

    const isInsideLatestDecisionScope = (el) => {
      if (!el) return false;
      if (el.closest?.(`#${HOST_ID}`)) return false;
      if (el.closest?.('nav, aside, mat-sidenav, header')) return false;
      if (composerRoot && (composerRoot === el || composerRoot.contains?.(el) || el.contains?.(composerRoot))) {
        return false;
      }
      if (outerTurn) {
        if (outerTurn === el || outerTurn.contains?.(el)) return true;
        const elTurn = el.closest?.('model-response, user-query, [data-message-author-role]');
        if (elTurn && elTurn !== outerTurn) return false;
        if (typeof outerTurn.compareDocumentPosition === 'function') {
          const pos = outerTurn.compareDocumentPosition(el);
          if ((pos & DISCONNECTED) !== 0 || (pos & FOLLOWING) === 0) return false;
          if (composerRoot && typeof el.compareDocumentPosition === 'function') {
            const compPos = el.compareDocumentPosition(composerRoot);
            if ((compPos & DISCONNECTED) !== 0 || (compPos & FOLLOWING) === 0) return false;
          }
          return true;
        }
        return false;
      }
      return false;
    };

    const TEXT_INPUT_SELECTOR =
      'input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="image"]):not([type="range"]):not([type="color"]), textarea';

    const collectScopedButtons = (
      scopeRoot,
      { includeRoleOption = false, includeDisabledConfirm = false } = {},
    ) => {
      const sel = includeRoleOption ? 'button, [role="button"], [role="option"]' : 'button, [role="button"]';
      const items = [];
      for (const btn of safeQuerySelectorAll(scopeRoot, sel)) {
        if (scopeRoot === document && !isInsideLatestDecisionScope(btn)) continue;
        if (
          btn.matches?.('.follow-up-chip, followup-suggestion button, suggestion-chip button') ||
          btn.closest?.('.follow-up-chip, followup-suggestion, suggestion-chip, [data-test-id*="followup" i]')
        ) {
          continue;
        }
        if (!isElementEffectivelyVisible(btn)) continue;
        const label = getControlLabel(btn);
        const normLabel = Logic.normalizeTextForMatch(label);
        if (!normLabel || ACTION_CHIP_EXCLUDE_RE.test(normLabel)) continue;
        const disabled = isControlDisabled(btn);
        if (disabled && !(includeDisabledConfirm && CONFIRM_CARD_BTN_RE.test(normLabel))) continue;
        items.push({ btn, label, normLabel, disabled });
      }
      const surviving = new Set(items.map((x) => x.btn));
      return items.filter(({ btn }) => {
        for (const other of surviving) {
          if (other !== btn && other.contains?.(btn)) return false;
        }
        return true;
      });
    };

    const findSeparateSubmitButton = (buttons, optionEls) => {
      const optSet = new Set(optionEls || []);
      for (const item of buttons) {
        const btn = item.btn;
        if (optSet.has(btn)) continue;
        if ([...optSet].some((o) => o === btn || o.contains?.(btn) || btn.contains?.(o))) continue;
        if (CONFIRM_CARD_BTN_RE.test(item.normLabel)) {
          return btn;
        }
      }
      return null;
    };

    const inTurnInputs = safeQuerySelectorAll(document, TEXT_INPUT_SELECTOR).filter(
      (el) => isEditableTextInput(el) && isInsideLatestDecisionScope(el) && isEnabledVisibleControl(el),
    );

    // 1. Radio or checkbox option groups (ask_question single/multi-select cards)
    const radioCheckboxControls = deduplicateAncestors(
      safeQuerySelectorAll(document, DECISION_OPTION_SELECTOR).filter(
        (el) => isInsideLatestDecisionScope(el) && isEnabledVisibleControl(el),
      ),
    );
    if (radioCheckboxControls.length >= 2) {
      const scopedButtons = collectScopedButtons(document, {
        includeRoleOption: false,
        includeDisabledConfirm: true,
      });
      const submitButtonEl = findSeparateSubmitButton(scopedButtons, radioCheckboxControls);
      return buildDecisionCardResult({
        reason: 'radio_or_checkbox_options',
        outerTurn,
        msgEl,
        optionElements: radioCheckboxControls,
        freeTextInputEl: inTurnInputs[0] || null,
        submitButtonEl,
      });
    }

    // 2. Gemini clarification / ask_question / confirmation custom card containers
    const cards = safeQuerySelectorAll(document, DECISION_CARD_SELECTOR).filter(
      (card) => isInsideLatestDecisionScope(card) && isElementEffectivelyVisible(card),
    );
    for (const card of cards) {
      const cardRadioCheckbox = deduplicateAncestors(
        safeQuerySelectorAll(card, DECISION_OPTION_SELECTOR).filter((el) => isEnabledVisibleControl(el)),
      );
      const cardTextInputs = safeQuerySelectorAll(card, TEXT_INPUT_SELECTOR).filter(
        (el) => isEditableTextInput(el) && isEnabledVisibleControl(el),
      );
      const cardAllButtons = collectScopedButtons(card, {
        includeRoleOption: true,
        includeDisabledConfirm: true,
      }).filter(
        (item) =>
          !cardRadioCheckbox.some((rc) => rc === item.btn || rc.contains?.(item.btn) || item.btn.contains?.(rc)),
      );
      const cardEnabledButtons = cardAllButtons.filter((item) => !item.disabled);
      if (cardTextInputs.length > 0 || cardRadioCheckbox.length + cardEnabledButtons.length >= 2) {
        const freeTextInputEl = cardTextInputs[0] || null;
        let optionElements = [];
        let submitButtonEl = null;
        if (cardRadioCheckbox.length > 0) {
          optionElements = cardRadioCheckbox;
          submitButtonEl = findSeparateSubmitButton(cardAllButtons, optionElements);
        } else if (cardTextInputs.length > 0) {
          submitButtonEl = findSeparateSubmitButton(cardAllButtons, []);
          optionElements = cardEnabledButtons.filter((b) => b.btn !== submitButtonEl).map((b) => b.btn);
        } else {
          const nonConfirmButtons = cardEnabledButtons.filter((b) => !CONFIRM_CARD_BTN_RE.test(b.normLabel));
          const sepConfirm = findSeparateSubmitButton(
            cardAllButtons,
            nonConfirmButtons.map((b) => b.btn),
          );
          if (sepConfirm && nonConfirmButtons.length >= 2) {
            optionElements = nonConfirmButtons.map((b) => b.btn);
            submitButtonEl = sepConfirm;
          } else {
            optionElements = cardEnabledButtons.map((b) => b.btn);
            submitButtonEl = null;
          }
        }
        return buildDecisionCardResult({
          reason: 'decision_custom_card',
          cardEl: card,
          outerTurn,
          msgEl,
          optionElements,
          freeTextInputEl,
          submitButtonEl,
        });
      }
    }

    // 3. In-turn free-text input ("Outro / Other" input inside the response)
    if (inTurnInputs.length > 0) {
      const scopedButtons = collectScopedButtons(document, {
        includeRoleOption: false,
        includeDisabledConfirm: true,
      });
      const submitButtonEl = findSeparateSubmitButton(scopedButtons, radioCheckboxControls);
      return buildDecisionCardResult({
        reason: 'in_turn_text_input',
        outerTurn,
        msgEl,
        optionElements: radioCheckboxControls,
        freeTextInputEl: inTurnInputs[0],
        submitButtonEl,
      });
    }

    // 4. Tool/Action confirmation buttons or multi-choice card with Submit/Skip/Confirm/Allow
    const candidateButtons = collectScopedButtons(document, {
      includeRoleOption: false,
      includeDisabledConfirm: false,
    });
    if (candidateButtons.length >= 2 && candidateButtons.some((b) => CONFIRM_CARD_BTN_RE.test(b.normLabel))) {
      return buildDecisionCardResult({
        reason: 'confirm_or_choice_buttons',
        outerTurn,
        msgEl,
        optionElements: candidateButtons.map((b) => b.btn),
        freeTextInputEl: null,
        submitButtonEl: null,
      });
    }

    return { active: false, reason: '', decisionCard: null, _controls: null };
  }

  function collectLatestFollowUpChips({ msgEl = null, lastTurn = null, excludeNormText = '' } = {}) {
    const baseAnchor = msgEl || lastTurn;
    const outerTurn = baseAnchor?.closest?.('model-response, [data-message-author-role="model"]') || lastTurn;
    const turnContainer = outerTurn || baseAnchor;
    let chipEls = [];
    try {
      chipEls = Array.from(document.querySelectorAll(FOLLOWUP_CHIP_SELECTOR));
    } catch {
      chipEls = [];
    }
    const seenChips = new Set();
    const chipLabels = [];
    for (const el of chipEls) {
      if (!el || el.closest?.(`#${HOST_ID}`)) continue;
      if (turnContainer) {
        if (outerTurn && outerTurn.contains?.(el)) {
          // belongs to the latest outer turn
        } else if (turnContainer.contains?.(el)) {
          // belongs to the latest turn container
        } else {
          const elOuter = el.closest?.('model-response, [data-message-author-role="model"]');
          if (elOuter && elOuter !== outerTurn) continue;
          if (typeof turnContainer.compareDocumentPosition === 'function') {
            const pos = turnContainer.compareDocumentPosition(el);
            if ((pos & Node.DOCUMENT_POSITION_DISCONNECTED) !== 0 || (pos & Node.DOCUMENT_POSITION_FOLLOWING) === 0) {
              continue;
            }
          }
        }
      }
      if (el.tagName !== 'BUTTON' && el.querySelector?.('button, .follow-up-chip')) continue;
      if (!isElementEffectivelyVisible(el)) continue;
      const label = String(
        extractStructuredDomText(el) || el.innerText || el.textContent || el.getAttribute?.('aria-label') || '',
      )
        .replace(/\u200B/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!label || label.length > 200) continue;
      const normLabel = Logic.normalizeTextForMatch(label);
      if (!normLabel || ACTION_CHIP_EXCLUDE_RE.test(normLabel)) continue;
      if (seenChips.has(normLabel) || (excludeNormText && excludeNormText.includes(normLabel))) continue;
      seenChips.add(normLabel);
      chipLabels.push({ label, normLabel });
    }
    return chipLabels;
  }

  function extractLatestAssistantText({ skipIfIdleUnchanged = false, cachedChips = null } = {}) {
    const msgMatch = queryLastMatching(state.customSelectors.assistantMessage);
    if (!msgMatch.el || !isLatestTurnFromAssistant(msgMatch.el)) {
      return { text: '', baseText: '', rawTextContent: '', skipped: false };
    }

    const rawTextContent = String(msgMatch.el.textContent || '');
    if (
      skipIfIdleUnchanged &&
      state.lastSettledHash &&
      state.lastObservedText &&
      rawTextContent === state.lastObservedRawTextContent
    ) {
      return {
        text: state.lastObservedText,
        baseText: state.lastObservedBaseText || state.lastObservedText,
        rawTextContent,
        skipped: true,
      };
    }

    const structured = extractStructuredDomText(msgMatch.el);
    const baseText = (structured || String(msgMatch.el.innerText || rawTextContent)).replace(/\u200B/g, '').trim();
    if (!baseText) return { text: '', baseText: '', rawTextContent, skipped: false };

    const normBase = Logic.normalizeTextForMatch(baseText);
    const chips = Array.isArray(cachedChips)
      ? cachedChips.filter((c) => !normBase.includes(c.normLabel))
      : collectLatestFollowUpChips({ msgEl: msgMatch.el, excludeNormText: normBase });
    const chipLabels = chips.map((c) => c.label);

    const text = chipLabels.length > 0 ? `${baseText}\n\n${chipLabels.join('\n')}` : baseText;
    return { text, baseText, rawTextContent, skipped: false };
  }

  function collectPermissionBtnLabels(container) {
    const out = [];
    const seen = new Set();
    for (const btn of safeQuerySelectorAll(container, 'button, [role="button"]')) {
      if (!btn || seen.has(btn) || btn.closest?.(`#${HOST_ID}`)) continue;
      if (isControlDisabled(btn) || !isElementEffectivelyVisible(btn)) continue;
      seen.add(btn);
      const label = getControlLabel(btn) || String(btn.getAttribute?.('aria-label') || '').trim();
      if (label) out.push(label);
    }
    return out;
  }

  function detectPendingPermission() {
    if (typeof Logic.evaluatePermissionCandidate !== 'function') return null;
    const finalize = (candidate) => {
      if (!candidate) return null;
      const permissionHash = Logic.fnv1aHash(
        `${state.chatId || ''}:perm:${candidate.source}:${candidate.promptText}:${candidate.actionButtons.join('|')}`,
      );
      const prev = state.lastPendingPermission;
      const samePerm = prev && prev.permissionHash === permissionHash;
      return {
        ...candidate,
        permissionHash,
        detectedAt: samePerm && prev.detectedAt ? prev.detectedAt : new Date().toISOString(),
      };
    };

    const dialogs = safeQuerySelectorAll(document, PERMISSION_DIALOG_SELECTOR);
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const dlg = dialogs[i];
      if (!dlg || dlg.closest?.(`#${HOST_ID}`) || !isElementEffectivelyVisible(dlg)) continue;
      const btnLabels = collectPermissionBtnLabels(dlg);
      if (!btnLabels.length) continue;
      const text = extractStructuredDomText(dlg) || String(dlg.innerText || dlg.textContent || '');
      const hit = Logic.evaluatePermissionCandidate({ text, buttonLabels: btnLabels, source: 'dialog' });
      if (hit) return finalize(hit);
    }

    const turns = safeQuerySelectorAll(
      document,
      'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
    ).filter((el) => !el.closest?.(`#${HOST_ID}`));
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const isStaleTurnChild = (el) => {
      if (!lastTurn) return false;
      const elTurn = el.closest?.('user-query, model-response, [data-message-author-role]');
      return Boolean(elTurn && elTurn !== lastTurn);
    };

    const cards = safeQuerySelectorAll(document, PERMISSION_CARD_SELECTOR);
    for (let i = cards.length - 1; i >= 0; i--) {
      const card = cards[i];
      if (!card || card.closest?.(`#${HOST_ID}`) || card.closest?.('nav, aside, mat-sidenav, header')) continue;
      if (!isElementEffectivelyVisible(card) || isStaleTurnChild(card)) continue;
      const btnLabels = collectPermissionBtnLabels(card);
      if (!btnLabels.length) continue;
      const text = extractStructuredDomText(card) || String(card.innerText || card.textContent || '');
      const hit = Logic.evaluatePermissionCandidate({ text, buttonLabels: btnLabels, source: 'permission_card' });
      if (hit) return finalize(hit);
    }

    if (lastTurn) {
      const tag = String(lastTurn.tagName || '').toLowerCase();
      const roleAttr = String(lastTurn.getAttribute?.('data-message-author-role') || '').toLowerCase();
      if (tag === 'model-response' || roleAttr === 'model') {
        const inlineRegions = safeQuerySelectorAll(lastTurn, PERMISSION_INLINE_CONTAINER_SELECTOR);
        for (let i = inlineRegions.length - 1; i >= 0; i--) {
          const region = inlineRegions[i];
          if (!region || !isElementEffectivelyVisible(region)) continue;
          const btnLabels = collectPermissionBtnLabels(region);
          if (!btnLabels.length) continue;
          const text = extractStructuredDomText(region) || String(region.innerText || region.textContent || '');
          const hit = Logic.evaluatePermissionCandidate({ text, buttonLabels: btnLabels, source: 'inline_confirmation' });
          if (hit) return finalize(hit);
        }
        const scopedBtns = safeQuerySelectorAll(lastTurn, 'button, [role="button"]').filter(
          (b) => b && !b.closest?.(`#${HOST_ID}`) && !isControlDisabled(b) && isElementEffectivelyVisible(b),
        );
        const seenGroups = new Set();
        for (const btn of scopedBtns) {
          const bLbl = Logic.normalizeTextForMatch(getControlLabel(btn) || btn.getAttribute?.('aria-label') || '');
          if (!CONFIRM_CARD_BTN_RE.test(bLbl)) continue;
          const groupEl = btn.closest?.('form, [role="group"], [role="region"], [role="alert"], fieldset, section, article') || btn.parentElement;
          if (!groupEl || groupEl === lastTurn || seenGroups.has(groupEl)) continue;
          seenGroups.add(groupEl);
          if (groupEl.querySelector?.('message-content, .markdown')) continue;
          const grpBtns = collectPermissionBtnLabels(groupEl);
          if (!grpBtns.length) continue;
          const grpText = extractStructuredDomText(groupEl) || String(groupEl.innerText || groupEl.textContent || '');
          const hit = Logic.evaluatePermissionCandidate({
            text: grpText,
            buttonLabels: grpBtns,
            source: 'inline_confirmation',
          });
          if (hit) return finalize(hit);
        }
      }
    }
    return null;
  }

  function pushPermissionIfChanged(pendingPermission) {
    const normalized = pendingPermission || null;
    const sig = normalized ? `${normalized.permissionHash}:${normalized.promptText}` : '';
    if (sig === state.lastPendingPermissionSig) return;
    state.lastPendingPermissionSig = sig;
    state.lastPendingPermission = normalized;
    if (cleanupIfContextInvalidated()) return;
    chrome.runtime
      .sendMessage({
        type: 'PERMISSION_STATE_CHANGED',
        chatId: state.chatId,
        url: location.href,
        pendingPermission: normalized,
      })
      .catch(() => {});
  }

  function computePendingQuestion({ streaming, domMeta, baseText = '', turnHash = '', classification = null } = {}) {
    if (streaming || !domMeta || domMeta.latestTurnRole !== 'assistant' || typeof Logic.detectAssistantQuestion !== 'function') {
      return null;
    }
    const detected = Logic.detectAssistantQuestion(baseText, {
      classification,
      hasDecisionCard: Boolean(domMeta.awaitingUserDecisionCard),
      decisionCard: domMeta.decisionCard || null,
      latestTurnRole: domMeta.latestTurnRole,
    });
    if (!detected) return null;
    const effectiveTurnHash =
      turnHash ||
      (domMeta.decisionCard?.questionText
        ? Logic.fnv1aHash(`${state.chatId || ''}:card:${domMeta.decisionCard.questionText}`)
        : '');
    const prev = state.lastPendingQuestion;
    const sameQuestion =
      prev &&
      prev.kind === detected.kind &&
      prev.questionText === detected.questionText &&
      prev.matchedRule === detected.matchedRule &&
      prev.turnHash === effectiveTurnHash;
    return {
      kind: detected.kind,
      questionText: detected.questionText,
      confidence: detected.confidence,
      matchedRule: detected.matchedRule,
      turnHash: effectiveTurnHash,
      detectedAt: sameQuestion && prev.detectedAt ? prev.detectedAt : new Date().toISOString(),
    };
  }

  function checkTurnQuiescence({ forceRecheck = false, audit: providedAudit = null, fromHeartbeat = false } = {}) {
    if (forceRecheck) {
      state.pendingForceRecheck = true;
    }
    clearTimeout(state.quiescenceTimer);
    state.quiescenceTimer = null;
    if (cleanupIfContextInvalidated()) return;
    if (syncChatUrl()) {
      initAndHeartbeat();
      return;
    }
    const effectiveForceRecheck = state.pendingForceRecheck;
    const audit = providedAudit || auditSelectors();
    if (isStreamingNow(audit)) {
      state.lastPendingQuestion = null;
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), 1000);
      return;
    }
    const extracted = extractLatestAssistantText({
      skipIfIdleUnchanged: Boolean(fromHeartbeat && !effectiveForceRecheck),
    });
    const text = extracted.text;
    const baseText = extracted.baseText || '';
    if (!text) {
      state.pendingForceRecheck = false;
      const domMeta = inspectConversationDomMeta();
      state.lastPendingQuestion = computePendingQuestion({
        streaming: false,
        domMeta,
        baseText: '',
        turnHash: '',
        classification: null,
      });
      return;
    }
    if (extracted.skipped) return;

    const now = Date.now();
    if (text !== state.lastObservedText) {
      state.lastObservedText = text;
      state.lastObservedBaseText = baseText;
      state.lastObservedRawTextContent = extracted.rawTextContent;
      state.lastObservedChangedAt = now;
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), QUIESCENCE_MS);
      return;
    }
    state.lastObservedBaseText = baseText;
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
    const domMeta = inspectConversationDomMeta();
    const classification = Logic.classifyAssistantTurn(text, {
      hasDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
    });
    const pendingQuestion = computePendingQuestion({
      streaming: false,
      domMeta,
      baseText,
      turnHash,
      classification,
    });
    state.lastPendingQuestion = pendingQuestion;

    chrome.runtime
      .sendMessage({
        type: 'TURN_SETTLED',
        chatId: state.chatId,
        url: location.href,
        text,
        turnHash,
        forceRecheck: Boolean(effectiveForceRecheck),
        selectorAudit: audit,
        latestTurnRole: domMeta.latestTurnRole,
        mentionedCycleIds: domMeta.mentionedCycleIds,
        mentionedConversationIds: domMeta.mentionedConversationIds,
        continueChipLabel: domMeta.continueChipLabel,
        awaitingUserDecisionCard: domMeta.awaitingUserDecisionCard,
        decisionCardReason: domMeta.decisionCardReason,
        decisionCard: domMeta.decisionCard,
        pendingQuestion,
        pendingPermission: detectPendingPermission(),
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
      pushPermissionIfChanged(detectPendingPermission());
      const sig = collectDisconnectSignal();
      if (sig.detected) {
        const key = `${sig.reason}:${sig.matchedPhrase}`;
        if (key !== state.lastDisconnectSignature) {
          state.lastDisconnectSignature = key;
          const audit = auditSelectors();
          const streaming = isStreamingNow(audit);
          const domMeta = inspectConversationDomMeta();
          if (streaming || domMeta.latestTurnRole !== 'assistant') {
            state.lastPendingQuestion = null;
          } else if (domMeta.awaitingUserDecisionCard) {
            state.lastPendingQuestion = computePendingQuestion({
              streaming: false,
              domMeta,
              baseText: '',
              turnHash: '',
              classification: null,
            });
          }
          chrome.runtime
            .sendMessage({
              type: 'DISCONNECT_DETECTED',
              chatId: state.chatId,
              url: location.href,
              isStreaming: streaming,
              userTypingActive: isUserTypingActive(),
              disconnectSignal: sig,
              selectorAudit: audit,
              latestTurnRole: domMeta.latestTurnRole,
              mentionedCycleIds: domMeta.mentionedCycleIds,
              mentionedConversationIds: domMeta.mentionedConversationIds,
              continueChipLabel: domMeta.continueChipLabel,
              awaitingUserDecisionCard: domMeta.awaitingUserDecisionCard,
              decisionCardReason: domMeta.decisionCardReason,
              decisionCard: domMeta.decisionCard,
              pendingQuestion: state.lastPendingQuestion,
              pendingPermission: detectPendingPermission(),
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

  const MENTION_OPTION_SELECTOR =
    '.cdk-overlay-container [role="option"], .cdk-overlay-container mat-option, [role="listbox"] [role="option"], [role="listbox"] mat-option, extension-mention-menu button';
  const MENTION_OPTION_TEXT_RE = /^@?agy gemini orchestrator(?:\b|$)/;
  const INLINE_MENTION_NODE_SELECTOR = '[data-mention], .mention, mat-chip, [contenteditable="false"]';

  function setNativeInputValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? globalThis.HTMLTextAreaElement?.prototype : globalThis.HTMLInputElement?.prototype;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc?.set) desc.set.call(el, value);
    else el.value = value;
  }

  function appendTextPreservingMention(composer, mentionEl, body) {
    const parent =
      mentionEl?.parentElement &&
      composer.contains?.(mentionEl.parentElement) &&
      mentionEl.parentElement !== composer
        ? mentionEl.parentElement
        : composer;
    const lines = String(body || '').split(/\r?\n/);
    const firstSuffix = ` ${lines[0]}`;
    if (typeof document.createTextNode === 'function' && typeof parent.appendChild === 'function') {
      parent.appendChild(document.createTextNode(firstSuffix));
    } else if (typeof document.createElement === 'function' && typeof parent.appendChild === 'function') {
      const span = document.createElement('span');
      span.textContent = firstSuffix;
      parent.appendChild(span);
    } else {
      composer.textContent = `${String(composer.textContent || '')}${firstSuffix}`.trim();
      return;
    }
    if (lines.length > 1 && typeof document.createElement === 'function' && typeof composer.appendChild === 'function') {
      for (let i = 1; i < lines.length; i++) {
        const p = document.createElement('p');
        if (lines[i]) {
          p.textContent = lines[i];
        } else {
          p.appendChild(document.createElement('br'));
        }
        composer.appendChild(p);
      }
    }
  }

  function moveSelectionForInsert(composer, { append = false } = {}) {
    try {
      const sel = globalThis.getSelection?.();
      if (sel && typeof document.createRange === 'function') {
        const range = document.createRange();
        range.selectNodeContents(composer);
        if (append && typeof range.collapse === 'function') {
          range.collapse(false);
        }
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {
      // ignore selection errors on hidden/mock DOMs
    }
  }

  function insertChunkIntoComposer(composer, chunk, { append = false, mentionEl = null } = {}) {
    const textChunk = String(chunk || '');
    if (!composer || !textChunk) {
      return { ok: false, tier: 'none' };
    }

    if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      const curVal = String(composer.value || '');
      const nextVal = append
        ? curVal.replace(/\s+$/, '')
          ? `${curVal.replace(/\s+$/, '')} ${textChunk}`
          : textChunk
        : textChunk;
      setNativeInputValue(composer, nextVal);
      dispatchInputEvents(composer, textChunk);
      return { ok: !isComposerEmpty(composer), tier: 'native_value' };
    }

    const beforeText = String(composer.textContent || '');
    const execChunk = append ? (/\s$/.test(beforeText) ? textChunk : ` ${textChunk}`) : textChunk;

    // Tier 1: Unconditional execCommand('insertText') — do not skip when document.hidden or unfocused.
    if (typeof document.execCommand === 'function') {
      try {
        composer.focus?.();
        moveSelectionForInsert(composer, { append });
        const cmdOk = Boolean(document.execCommand('insertText', false, execChunk));
        const afterText = String(composer.textContent || '');
        const changed = append ? afterText !== beforeText && afterText.length > beforeText.length : !isComposerEmpty(composer);
        if (cmdOk && changed) {
          return { ok: true, tier: 'execCommand' };
        }
      } catch {
        // fall through to Tier 2
      }
    }

    // Tier 2: Synthetic ClipboardEvent('paste') via DataTransfer
    const Dt = globalThis.DataTransfer;
    const ClipEv = globalThis.ClipboardEvent;
    if (typeof Dt === 'function' && typeof ClipEv === 'function' && typeof composer.dispatchEvent === 'function') {
      try {
        composer.focus?.();
        moveSelectionForInsert(composer, { append });
        const dt = new Dt();
        dt.setData('text/plain', execChunk);
        const pasteEv = new ClipEv('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        composer.dispatchEvent(pasteEv);
        const afterPasteText = String(composer.textContent || '');
        const pasted = append
          ? afterPasteText !== beforeText && afterPasteText.length > beforeText.length
          : !isComposerEmpty(composer);
        if (pasted) {
          dispatchInputEvents(composer, execChunk);
          return { ok: true, tier: 'clipboard_paste' };
        }
      } catch {
        // fall through to Tier 3
      }
    }

    // Tier 3: Direct DOM <p> / mention-preserving append + InputEvent dispatch
    composer.classList?.remove?.('ql-blank');
    if (append) {
      if (!mentionEl && isComposerEmpty(composer)) {
        populateContentEditableLines(composer, textChunk);
      } else {
        appendTextPreservingMention(composer, mentionEl, textChunk);
      }
    } else {
      populateContentEditableLines(composer, textChunk);
    }
    dispatchInputEvents(composer, textChunk);
    return { ok: !isComposerEmpty(composer), tier: 'dom_direct' };
  }

  function stepInsertPrompt(promptText, { force = false, ensureMention = true } = {}) {
    const rawTrimmed = String(promptText || '').trim();
    if (!rawTrimmed) return { ok: false, inserted: false, reason: 'empty_prompt' };
    const shouldEnsureMention = ensureMention !== false;
    const mentionName = Logic?.ORCHESTRATOR_MENTION || '@Agy Gemini Orchestrator';
    const mentionPrefix = Logic?.ORCHESTRATOR_MENTION_PREFIX || '@Agy Gemini Orchestrator ';
    const text = shouldEnsureMention
      ? typeof Logic?.ensureOrchestratorMention === 'function'
        ? Logic.ensureOrchestratorMention(rawTrimmed)
        : rawTrimmed
      : rawTrimmed;
    const bodyAfterMention = shouldEnsureMention && text.startsWith(mentionPrefix) ? text.slice(mentionPrefix.length) : '';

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
    const isNativeInput = composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT';
    const twoPhaseMention = Boolean(!isNativeInput && shouldEnsureMention && bodyAfterMention);
    const initialChunk = twoPhaseMention ? mentionName : text;
    const insertRes = insertChunkIntoComposer(composer, initialChunk, { append: false });

    const ok = Boolean(insertRes.ok && !isComposerEmpty(composer));
    if (ok) {
      state.pendingMentionBody = twoPhaseMention ? bodyAfterMention : '';
      state.lastInsertionTier = insertRes.tier;
    }
    return {
      ok,
      inserted: ok,
      insertionTier: insertRes.tier,
      twoPhaseMention,
      ...(ok ? {} : { reason: 'insert_failed' }),
    };
  }

  function findMatchedMentionOption() {
    let options = [];
    try {
      options = document.querySelectorAll(MENTION_OPTION_SELECTOR);
    } catch {
      options = [];
    }
    for (const opt of options) {
      if (!opt || opt.closest?.(`#${HOST_ID}`)) continue;
      if (!isElementEffectivelyVisible(opt)) continue;
      const normalized = Logic.normalizeTextForMatch(extractStructuredDomText(opt) || opt.textContent || '');
      if (MENTION_OPTION_TEXT_RE.test(normalized)) {
        return opt;
      }
    }
    return null;
  }

  function waitForMentionOption(timeoutMs = 900) {
    const immediate = findMatchedMentionOption();
    if (immediate) return Promise.resolve(immediate);
    if (!timeoutMs || timeoutMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let pollTimer = null;
      let mo = null;
      const finish = (opt) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(pollTimer);
        try {
          mo?.disconnect?.();
        } catch {
          // ignore
        }
        resolve(opt || null);
      };
      const check = () => {
        const hit = findMatchedMentionOption();
        if (hit) finish(hit);
      };
      if (typeof globalThis.MutationObserver === 'function' && document.documentElement) {
        try {
          mo = new globalThis.MutationObserver(check);
          mo.observe(document.documentElement, { childList: true, subtree: true });
        } catch {
          mo = null;
        }
      }
      pollTimer = setInterval(check, 60);
      pollTimer?.unref?.();
      timer = setTimeout(() => finish(findMatchedMentionOption()), timeoutMs);
      timer?.unref?.();
    });
  }

  function waitForEnabledSendButton(timeoutMs = 400) {
    const immediate = queryFirstMatching(state.customSelectors.sendButton, { enabledOnly: true }).el;
    if (immediate) return Promise.resolve(immediate);
    if (!timeoutMs || timeoutMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let pollTimer = null;
      const finish = (el) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(pollTimer);
        resolve(el || null);
      };
      pollTimer = setInterval(() => {
        const hit = queryFirstMatching(state.customSelectors.sendButton, { enabledOnly: true }).el;
        if (hit) finish(hit);
      }, 50);
      pollTimer?.unref?.();
      timer = setTimeout(
        () => finish(queryFirstMatching(state.customSelectors.sendButton, { enabledOnly: true }).el || null),
        timeoutMs,
      );
      timer?.unref?.();
    });
  }

  async function stepResolveMention({ mentionWaitMs = 900 } = {}) {
    const matchedOption = await waitForMentionOption(mentionWaitMs);
    let resolvedChip = false;
    if (matchedOption) {
      matchedOption.click?.();
      resolvedChip = true;
    }

    const composer = queryFirstMatching(state.customSelectors.composer).el;
    const body = state.pendingMentionBody || '';
    let bodyTier = '';
    if (composer && body) {
      const normBody = Logic.normalizeTextForMatch(body);
      if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
        const curVal = String(composer.value || '');
        const normStrippedVal = Logic.normalizeTextForMatch(curVal).replace(/^@?agy gemini orchestrator[\s,.:;]*/, '');
        if (!curVal.includes(body) && (!normBody || !normStrippedVal.includes(normBody))) {
          const ins = insertChunkIntoComposer(composer, body, { append: true });
          bodyTier = ins.tier;
        }
      } else {
        const curText = String(composer.textContent || '');
        const normStrippedCur = Logic.normalizeTextForMatch(extractStructuredDomText(composer) || curText).replace(
          /^@?agy gemini orchestrator[\s,.:;]*/,
          '',
        );
        if (!curText.includes(body) && (!normBody || !normStrippedCur.includes(normBody))) {
          const mentionEl = composer.querySelector?.(INLINE_MENTION_NODE_SELECTOR);
          const ins = insertChunkIntoComposer(composer, body, { append: true, mentionEl });
          bodyTier = ins.tier;
        }
      }
    }
    state.pendingMentionBody = '';
    return {
      ok: true,
      resolvedChip,
      ...(bodyTier ? { insertionTier: bodyTier } : {}),
    };
  }

  function countUserTurnsInDom() {
    try {
      return Array.from(
        document.querySelectorAll('user-query, [data-message-author-role="user"]'),
      ).filter((el) => el && !el.closest?.(`#${HOST_ID}`)).length;
    } catch {
      return 0;
    }
  }

  function dispatchEnterToComposer(composer) {
    if (!composer || typeof composer.dispatchEvent !== 'function') return false;
    const KbEvent = globalThis.KeyboardEvent || globalThis.Event;
    if (!KbEvent) return false;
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
    return true;
  }

  async function stepSubmitPrompt({ preferEnter = false, sendButtonWaitMs = 400 } = {}) {
    if (state.pendingMentionBody) {
      await stepResolveMention({ mentionWaitMs: 0 });
    }
    state.pendingMentionBody = '';
    const compMatch = queryFirstMatching(state.customSelectors.composer);
    const composer = compMatch.el;
    const sendBtn = preferEnter ? null : await waitForEnabledSendButton(sendButtonWaitMs);
    let clickedButton = false;
    if (sendBtn) {
      sendBtn.click?.();
      clickedButton = true;
    } else {
      dispatchEnterToComposer(composer);
    }
    const immediateVerified = (Boolean(composer) && isComposerEmpty(composer)) || isStreamingNow(auditSelectors());
    return { ok: true, clickedButton, immediateVerified };
  }

  function verifyPromptSubmission({ preUserTurnCount = null } = {}) {
    const comp = queryFirstMatching(state.customSelectors.composer).el;
    const postAudit = auditSelectors();
    if (isStreamingNow(postAudit)) {
      return { ok: true, sent: true, verified: true, signal: 'streaming_started' };
    }
    const currentUserTurns = countUserTurnsInDom();
    if (preUserTurnCount != null && currentUserTurns > preUserTurnCount) {
      return { ok: true, sent: true, verified: true, signal: 'user_turn_added' };
    }
    if (Boolean(comp) && isComposerEmpty(comp)) {
      return {
        ok: true,
        sent: true,
        verified: true,
        signal: preUserTurnCount != null && currentUserTurns > preUserTurnCount ? 'composer_cleared_user_turn' : 'composer_cleared',
      };
    }
    return { ok: false, sent: false, verified: false, reason: 'send_unverified' };
  }

  function stepVerifyPrompt() {
    return verifyPromptSubmission();
  }

  function inspectConversationDomMeta() {
    let turns = [];
    try {
      turns = Array.from(
        document.querySelectorAll(
          'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
        ),
      ).filter((el) => el && !el.closest?.(`#${HOST_ID}`));
    } catch {
      turns = [];
    }

    const assistantMatch = queryLastMatching(state.customSelectors.assistantMessage);
    let latestTurnRole = 'none';
    if (turns.length === 0) {
      latestTurnRole = assistantMatch.el ? 'assistant' : 'none';
    } else {
      const lastTurn = turns[turns.length - 1];
      const tag = String(lastTurn?.tagName || '').toLowerCase();
      const roleAttr = String(lastTurn?.getAttribute?.('data-message-author-role') || '').toLowerCase();
      latestTurnRole = tag === 'user-query' || roleAttr === 'user' ? 'user' : 'assistant';
    }

    const scanTargets = turns.slice(-12);
    if (
      assistantMatch.el &&
      !turns.includes(assistantMatch.el) &&
      !turns.some((t) => t.contains?.(assistantMatch.el))
    ) {
      scanTargets.push(assistantMatch.el);
    }

    const cycleSet = new Set();
    const convSet = new Set();
    for (const el of scanTargets) {
      const raw = String(el?.textContent || el?.innerText || '');
      if (!raw) continue;
      const cycMatches = raw.match(CYCLE_ID_SCAN_RE);
      if (cycMatches) {
        for (const m of cycMatches) {
          const id = m.toLowerCase();
          cycleSet.delete(id);
          cycleSet.add(id);
        }
      }
      const convMatches = raw.match(CONV_UUID_SCAN_RE);
      if (convMatches) {
        for (const m of convMatches) {
          const uuid = m.toLowerCase();
          convSet.delete(uuid);
          convSet.add(uuid);
        }
      }
    }

    let chips = [];
    let continueChipLabel = '';
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    if (latestTurnRole === 'assistant') {
      chips = collectLatestFollowUpChips({ msgEl: assistantMatch.el || lastTurn, lastTurn });
      for (const chip of chips) {
        if (CONTINUE_CHIP_RE.test(chip.normLabel)) {
          continueChipLabel = chip.label;
          break;
        }
      }
    }
    const decision = detectActiveDecisionWidget({
      latestTurnRole,
      lastTurn,
      msgEl: assistantMatch.el || lastTurn,
    });

    return {
      latestTurnRole,
      mentionedCycleIds: [...cycleSet].slice(-16),
      mentionedConversationIds: [...convSet].slice(-6),
      continueChipLabel,
      awaitingUserDecisionCard: Boolean(decision.active),
      decisionCardReason: decision.reason || '',
      decisionCard: decision.active ? decision.decisionCard : null,
      chips,
    };
  }

  function pullTabSnapshot() {
    syncChatUrl();
    const audit = auditSelectors();
    const streaming = isStreamingNow(audit);
    const disconnectSignal = collectDisconnectSignal();
    const domMeta = inspectConversationDomMeta();
    const extracted = streaming
      ? { text: '', baseText: '' }
      : extractLatestAssistantText({ skipIfIdleUnchanged: false, cachedChips: domMeta.chips });
    const assistantText = extracted.text || '';
    const baseText = extracted.baseText || '';
    const turnHash = assistantText ? Logic.fnv1aHash(`${state.chatId || ''}:${assistantText}`) : '';
    const classification = Logic.classifyAssistantTurn(assistantText, {
      hasDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
    });
    const pendingQuestion = computePendingQuestion({
      streaming,
      domMeta,
      baseText,
      turnHash,
      classification,
    });
    return {
      ok: true,
      chatId: state.chatId,
      url: location.href,
      hidden: Boolean(document.hidden),
      isStreaming: streaming,
      userTypingActive: isUserTypingActive(),
      selectorAudit: audit,
      disconnectSignal,
      latestTurnRole: domMeta.latestTurnRole,
      mentionedCycleIds: domMeta.mentionedCycleIds,
      mentionedConversationIds: domMeta.mentionedConversationIds,
      continueChipLabel: domMeta.continueChipLabel,
      awaitingUserDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
      decisionCard: domMeta.decisionCard,
      assistantText,
      turnHash,
      pendingQuestion,
      pendingPermission: detectPendingPermission(),
    };
  }

  async function injectAndSendPrompt(
    promptText,
    { force = false, ensureMention = true, mentionWaitMs = 900, sendButtonWaitMs = 400, verifyWaitMs = 900 } = {},
  ) {
    const preUserTurnCount = countUserTurnsInDom();
    const ins = stepInsertPrompt(promptText, { force, ensureMention });
    if (!ins.ok) {
      return { ok: false, sent: false, reason: ins.reason || 'insert_failed' };
    }
    let resolvedChip = false;
    if (ensureMention !== false) {
      if (!ins.twoPhaseMention) {
        await new Promise((r) => setTimeout(r, 80));
      }
      const resMention = await stepResolveMention({ mentionWaitMs: ins.twoPhaseMention ? mentionWaitMs : 0 });
      resolvedChip = Boolean(resMention.resolvedChip);
    }
    const submitRes = await stepSubmitPrompt({ sendButtonWaitMs });
    if (submitRes.immediateVerified) {
      const fastCheck = verifyPromptSubmission({ preUserTurnCount });
      if (fastCheck.verified) {
        return { ...fastCheck, insertionTier: ins.insertionTier, resolvedChip };
      }
    }
    await new Promise((r) => setTimeout(r, verifyWaitMs));
    let verifiedRes = verifyPromptSubmission({ preUserTurnCount });
    if (!verifiedRes.verified) {
      // Alternate submit retry (Enter if button was clicked, or button click if Enter was attempted)
      await stepSubmitPrompt({ preferEnter: Boolean(submitRes.clickedButton), sendButtonWaitMs: 0 });
      await new Promise((r) => setTimeout(r, Math.min(verifyWaitMs, 600)));
      verifiedRes = verifyPromptSubmission({ preUserTurnCount });
    }
    return {
      ...verifiedRes,
      insertionTier: ins.insertionTier,
      resolvedChip,
    };
  }

  function clickControlElement(el) {
    if (!el) return;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'MAT-RADIO-BUTTON' || tag === 'MAT-CHECKBOX') {
      const inner = el.querySelector?.('input[type="radio"], input[type="checkbox"], label');
      if (inner && typeof inner.click === 'function') {
        inner.click();
        return;
      }
    }
    if (typeof el.click === 'function') {
      el.click();
      return;
    }
    el.querySelector?.('input, button, label')?.click?.();
  }

  function parseStrictOptionIndex(raw) {
    if (typeof raw === 'number') {
      return Number.isInteger(raw) && raw >= 0 ? raw : -1;
    }
    if (typeof raw === 'string') {
      const t = raw.trim();
      if (/^\d+$/.test(t)) return Number.parseInt(t, 10);
    }
    return -1;
  }

  async function actuateDecisionInDom(request = {}) {
    const {
      mode = 'card_option',
      optionIndices = [],
      optionLabels = [],
      freeText = '',
      promptText = '',
      ensureMention = true,
      force = true,
      stepDelayMs = 100,
      verifyDelayMs = 900,
    } = request || {};

    const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
    const reqLabels = (Array.isArray(optionLabels) ? optionLabels : [])
      .map((l) => String(l || '').trim())
      .filter(Boolean);

    const runComposerFallback = async (actuatedMode, rawText) => {
      const text = String(rawText || '').trim();
      if (!text) {
        return { ok: false, actuatedMode, sent: false, reason: 'empty_prompt' };
      }
      const shouldEnsureMention = ensureMention !== false;
      const ins = stepInsertPrompt(text, { force, ensureMention: shouldEnsureMention });
      if (!ins.ok) {
        return { ok: false, actuatedMode, sent: false, reason: ins.reason || 'insert_failed' };
      }
      let resolvedChip = false;
      if (shouldEnsureMention) {
        await sleepMs(stepDelayMs);
        resolvedChip = Boolean(stepResolveMention().resolvedChip);
      }
      await sleepMs(stepDelayMs);
      const submitRes = stepSubmitPrompt();
      if (submitRes.immediateVerified) {
        return { ok: true, actuatedMode, sent: true, verified: true, resolvedChip };
      }
      await sleepMs(verifyDelayMs);
      return { ...stepVerifyPrompt(), actuatedMode, resolvedChip };
    };

    if (mode === 'composer_prompt') {
      return runComposerFallback('composer_prompt', promptText || freeText);
    }

    let turns = [];
    try {
      turns = Array.from(
        document.querySelectorAll(
          'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
        ),
      ).filter((el) => el && !el.closest?.(`#${HOST_ID}`));
    } catch {
      turns = [];
    }
    const assistantMatch = queryLastMatching(state.customSelectors.assistantMessage);
    let latestTurnRole = 'none';
    if (turns.length === 0) {
      latestTurnRole = assistantMatch.el ? 'assistant' : 'none';
    } else {
      const lastTurnEl = turns[turns.length - 1];
      const tag = String(lastTurnEl?.tagName || '').toLowerCase();
      const roleAttr = String(lastTurnEl?.getAttribute?.('data-message-author-role') || '').toLowerCase();
      latestTurnRole = tag === 'user-query' || roleAttr === 'user' ? 'user' : 'assistant';
    }
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const decision = detectActiveDecisionWidget({
      latestTurnRole,
      lastTurn,
      msgEl: assistantMatch.el || lastTurn,
    });

    if (!decision.active) {
      const fallbackText = String(promptText || freeText || reqLabels.join(', ') || '').trim();
      if (fallbackText) {
        return runComposerFallback('composer_prompt_fallback', fallbackText);
      }
      return { ok: false, actuatedMode: 'card_option', reason: 'decision_card_not_found' };
    }

    const optionEls = decision._controls?.optionElements || [];
    const cardOptions = decision.decisionCard?.options || [];
    const clickedSet = new Set();
    const clickedIndices = [];
    const clickedLabels = [];
    const reqIndices = Array.isArray(optionIndices) ? optionIndices : [];
    let hadMissingOrInvalidIndex = reqIndices.length === 0;

    const selectOptionElement = (idx, el) => {
      clickedSet.add(el);
      if (!(getOptionKind(el) === 'checkbox' && isOptionChecked(el))) {
        clickControlElement(el);
      }
      clickedIndices.push(idx);
      clickedLabels.push(cardOptions[idx]?.label || getControlLabel(el));
    };

    for (const rawIdx of reqIndices) {
      const idx = parseStrictOptionIndex(rawIdx);
      if (idx < 0 || idx >= optionEls.length) {
        hadMissingOrInvalidIndex = true;
        continue;
      }
      const el = optionEls[idx];
      if (!el || isControlDisabled(el)) {
        hadMissingOrInvalidIndex = true;
        continue;
      }
      if (clickedSet.has(el)) continue;
      selectOptionElement(idx, el);
    }

    if (hadMissingOrInvalidIndex && reqLabels.length > 0 && optionEls.length > 0) {
      for (const rawLabel of reqLabels) {
        const targetNorm = Logic.normalizeTextForMatch(rawLabel);
        if (!targetNorm) continue;
        let matchIdx = cardOptions.findIndex(
          (opt) => Logic.normalizeTextForMatch(opt.label) === targetNorm,
        );
        if (matchIdx === -1) {
          matchIdx = cardOptions.findIndex((opt) => {
            const optNorm = Logic.normalizeTextForMatch(opt.label);
            return Boolean(optNorm && (optNorm.includes(targetNorm) || targetNorm.includes(optNorm)));
          });
        }
        if (matchIdx === -1) continue;
        const el = optionEls[matchIdx];
        if (!el || isControlDisabled(el) || clickedSet.has(el)) continue;
        selectOptionElement(matchIdx, el);
      }
    }

    const freeTextStr = String(freeText || '').trim();
    const freeTextInputEl = decision._controls?.freeTextInputEl || null;
    let filledFreeText = false;
    if (freeTextStr && freeTextInputEl && !isControlDisabled(freeTextInputEl)) {
      freeTextInputEl.focus?.();
      setNativeInputValue(freeTextInputEl, freeTextStr);
      dispatchInputEvents(freeTextInputEl, freeTextStr);
      filledFreeText = true;
    }

    if (clickedIndices.length === 0 && !filledFreeText) {
      const fallbackText = String(promptText || '').trim();
      if (fallbackText) {
        return runComposerFallback('composer_prompt_fallback', fallbackText);
      }
      return { ok: false, actuatedMode: 'card_option', reason: 'no_matching_control' };
    }

    let submittedCard = false;
    let submitButtonEl = decision._controls?.submitButtonEl || null;
    if (!submitButtonEl || isControlDisabled(submitButtonEl) || submitButtonEl.isConnected === false) {
      await sleepMs(Math.min(80, Number(stepDelayMs) || 0));
      const refreshed = detectActiveDecisionWidget({
        latestTurnRole,
        lastTurn,
        msgEl: assistantMatch.el || lastTurn,
      });
      if (refreshed.active && refreshed._controls?.submitButtonEl) {
        submitButtonEl = refreshed._controls.submitButtonEl;
      }
    } else {
      await sleepMs(Math.min(80, Number(stepDelayMs) || 0));
    }
    if (submitButtonEl && !clickedSet.has(submitButtonEl) && !isControlDisabled(submitButtonEl)) {
      clickControlElement(submitButtonEl);
      submittedCard = true;
    }

    return {
      ok: true,
      actuatedMode: 'card_option',
      clickedIndices,
      clickedLabels,
      filledFreeText,
      submittedCard,
    };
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
      } else if (action === 'clearError' && res?.ok) {
        if (state.tabRuntime) {
          state.tabRuntime.lastPipelineErrorCode = '';
          state.tabRuntime.lastPipelineSummary = '';
        }
        showToast('Alerta limpo');
        return;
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
    const mirrorInfo =
      typeof Logic?.shouldExtensionEnterMirrorMode === 'function'
        ? Logic.shouldExtensionEnterMirrorMode({
            coordination: state.bridgeSummary?.coordination || null,
            chatId: state.chatId,
            boundRepo: state.chatConfig?.boundRepo || '',
            mentionedCycleIds: state.tabRuntime?.mentionedCycleIds || [],
          })
        : { mirror: false, reason: null };
    const isMirrorMode = Boolean(mirrorInfo.mirror);
    const pillDot = !online ? '#64748b' : hasErr ? '#ef4444' : isMirrorMode ? '#38bdf8' : continuous ? '#3b82f6' : '#22c55e';
    const pillLabel = !online
      ? 'AGY · Offline'
      : hasErr
        ? `AGY · ${state.tabRuntime.lastPipelineErrorCode}`
        : isMirrorMode
          ? 'AGY · Espelho'
          : continuous
            ? 'AGY · Contínuo ON'
            : 'AGY · Online';
    const repoLabel = state.chatConfig?.boundRepo ? state.chatConfig.boundRepo.split(/[\\/]/).pop() : 'Sem repo';
    const activeCount = Array.isArray(state.bridgeSummary?.activeCycles) ? state.bridgeSummary.activeCycles.length : 0;
    const waitingUserDecision = Boolean(state.tabRuntime?.waitingUserDecision);
    const waitingCycleId = String(
      state.tabRuntime?.waitingAntigravityCycleId ||
        (state.tabRuntime?.waitingAntigravity ? state.tabRuntime?.trackedCycleId || '' : ''),
    ).trim();
    const renderKey = JSON.stringify([
      state.expanded,
      isLight,
      online,
      continuous,
      isMirrorMode,
      hasErr ? state.tabRuntime.lastPipelineErrorCode : '',
      hasErr ? (state.tabRuntime.lastPipelineSummary || '') : '',
      state.chatId || 'draft',
      repoLabel,
      activeCount,
      waitingUserDecision,
      waitingCycleId,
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
          white-space: normal; word-break: break-word;
        }
        .meta-wait {
          margin-top: 3px; color: ${isLight ? '#2563eb' : '#60a5fa'}; font-weight: 500;
        }
        .meta-mirror {
          margin-top: 4px; padding: 2px 6px; border-radius: 5px; display: inline-block;
          background: ${isLight ? 'rgba(2,132,199,0.12)' : 'rgba(56,189,248,0.14)'};
          border: 1px solid ${isLight ? '#7dd3fc' : 'rgba(56,189,248,0.35)'};
          color: ${isLight ? '#0369a1' : '#7dd3fc'};
          font-size: 10px; font-weight: 600;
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
        .err-box {
          margin-bottom: 8px; padding: 6px 8px; border-radius: 7px; font-size: 11px;
          max-height: 84px; overflow-y: auto;
          background: ${isLight ? 'rgba(239,68,68,0.1)' : 'rgba(239,68,68,0.16)'};
          border: 1px solid ${isLight ? '#fca5a5' : '#7f1d1d'};
          color: ${isLight ? '#b91c1c' : '#fecaca'};
          word-break: break-word;
        }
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
                <div class="meta"><div>Chat: ${escapeHtml(state.chatId || 'draft')} · ${escapeHtml(repoLabel)} · ${activeCount} ativo(s)</div>${isMirrorMode ? '<div class="meta-mirror" title="Desktop está no controle da injeção automática; ações manuais seguem ativas">Desktop ativo · Modo espelho</div>' : ''}${waitingUserDecision ? '<div class="meta-wait" title="Aguardando sua decisão no chat">Aguardando sua decisão no chat</div>' : waitingCycleId ? `<div class="meta-wait" title="Aguardando Antigravity (${escapeHtml(waitingCycleId)})">Aguardando Antigravity (${escapeHtml(waitingCycleId)})</div>` : ''}</div>
                ${
                  hasErr
                    ? `<div class="err-box"><strong>${escapeHtml(state.tabRuntime.lastPipelineErrorCode)}</strong>${
                        state.tabRuntime.lastPipelineSummary
                          ? ` — ${escapeHtml(state.tabRuntime.lastPipelineSummary)}`
                          : ''
                      }</div>`
                    : ''
                }
                <div class="grid">
                  <button class="btn btn-primary" data-action="toggleContinuous">
                    Modo Contínuo: ${continuous ? 'ON' : 'OFF'}
                  </button>
                  <button class="btn" data-action="reconnect">Reconectar</button>
                  <button class="btn" data-action="commit">Commit</button>
                  <button class="btn" data-action="merge">Merge</button>
                  <button class="btn" data-action="push">Push</button>
                  <button class="btn btn-wide" data-action="drive">Backup Drive</button>
                  ${hasErr ? '<button class="btn btn-wide" data-action="clearError">Limpar alerta</button>' : ''}
                  <button class="btn btn-wide" data-action="copyDiagnostic">Copiar Diagnóstico</button>
                </div>
                ${state.toastText ? `<div class="toast">${escapeHtml(state.toastText)}</div>` : ''}
              </div>`
        }
      </div>
    `;
  }

  function markUserTypingActivity() {
    state.userTypingActive = true;
    state.lastTypingAt = Date.now();
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => {
      if (Date.now() - state.lastTypingAt >= TYPING_COOLDOWN_MS - 100) {
        state.userTypingActive = false;
      }
    }, TYPING_COOLDOWN_MS);
  }

  function bindTypingTrackers() {
    const onInputActivity = (ev) => {
      if (ev.isTrusted === false) return;
      const target = ev.target?.nodeType === 3 ? ev.target.parentElement : ev.target;
      if (!target || target.closest?.(`#${HOST_ID}`)) return;
      const isEditable =
        target.isContentEditable ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'INPUT' ||
        target.getAttribute?.('role') === 'textbox';
      if (!isEditable) return;
      markUserTypingActivity();
    };

    const onDecisionInteraction = (ev) => {
      if (ev.isTrusted === false) return;
      const target = ev.target?.nodeType === 3 ? ev.target.parentElement : ev.target;
      if (!target || target.closest?.(`#${HOST_ID}`)) return;
      const isDecisionControl = Boolean(target.closest?.(DECISION_OPTION_SELECTOR));
      const isInsideDecisionCard = Boolean(target.closest?.(DECISION_CARD_SELECTOR));
      if (!isDecisionControl && !isInsideDecisionCard) return;
      if (target.closest?.('nav, aside, mat-sidenav, header')) return;
      const composerEl = queryFirstMatching(state.customSelectors.composer).el;
      const composerRoot =
        composerEl?.closest?.('rich-textarea, input-area-v2, .input-area-container, form') || composerEl || null;
      if (composerRoot && (composerRoot === target || composerRoot.contains?.(target) || target.contains?.(composerRoot))) {
        return;
      }
      markUserTypingActivity();
    };

    typingHandler = onInputActivity;
    decisionInteractionHandler = onDecisionInteraction;
    document.addEventListener('keydown', onInputActivity, true);
    document.addEventListener('input', onInputActivity, true);
    document.addEventListener('compositionstart', onInputActivity, true);
    document.addEventListener('pointerdown', onDecisionInteraction, true);
    document.addEventListener('change', onDecisionInteraction, true);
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
    const domMeta = inspectConversationDomMeta();
    let pendingQuestion = null;
    if (!streaming && domMeta.latestTurnRole === 'assistant') {
      if (domMeta.awaitingUserDecisionCard) {
        pendingQuestion = computePendingQuestion({
          streaming: false,
          domMeta,
          baseText: '',
          turnHash: '',
          classification: null,
        });
      } else if (state.quiescenceTimer) {
        pendingQuestion = state.lastPendingQuestion || null;
      } else {
        const extracted = extractLatestAssistantText({
          skipIfIdleUnchanged: true,
          cachedChips: domMeta.chips,
        });
        const assistantText = extracted.text || '';
        const baseText = extracted.baseText || '';
        const turnHash = assistantText ? Logic.fnv1aHash(`${state.chatId || ''}:${assistantText}`) : '';
        const classification = Logic.classifyAssistantTurn(assistantText, {
          hasDecisionCard: domMeta.awaitingUserDecisionCard,
          decisionCardReason: domMeta.decisionCardReason,
        });
        pendingQuestion = computePendingQuestion({
          streaming: false,
          domMeta,
          baseText,
          turnHash,
          classification,
        });
      }
    }
    state.lastPendingQuestion = pendingQuestion;
    const pendingPermission = detectPendingPermission();
    pushPermissionIfChanged(pendingPermission);
    chrome.runtime
      .sendMessage({
        type: 'CONTENT_HEARTBEAT',
        chatId: state.chatId,
        url: location.href,
        isStreaming: streaming,
        userTypingActive: isUserTypingActive(),
        quiescencePending: Boolean(state.quiescenceTimer),
        selectorAudit: audit,
        disconnectSignal,
        latestTurnRole: domMeta.latestTurnRole,
        mentionedCycleIds: domMeta.mentionedCycleIds,
        mentionedConversationIds: domMeta.mentionedConversationIds,
        continueChipLabel: domMeta.continueChipLabel,
        awaitingUserDecisionCard: domMeta.awaitingUserDecisionCard,
        decisionCardReason: domMeta.decisionCardReason,
        decisionCard: domMeta.decisionCard,
        pendingQuestion,
        pendingPermission,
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
    if (msg?.type === 'PING') {
      sendResponse({ ok: true, pong: true });
      return false;
    }
    if (msg?.type === 'PULL_TAB_SNAPSHOT') {
      sendResponse(pullTabSnapshot());
      return false;
    }
    if (msg?.type === 'STEP_INSERT_PROMPT') {
      sendResponse(
        stepInsertPrompt(msg.prompt, {
          force: Boolean(msg.force),
          ensureMention: msg.ensureMention !== false,
        }),
      );
      return false;
    }
    if (msg?.type === 'STEP_RESOLVE_MENTION') {
      stepResolveMention({ mentionWaitMs: msg.mentionWaitMs ?? 900 })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, resolvedChip: false, reason: err?.message || String(err) }));
      return true;
    }
    if (msg?.type === 'STEP_SUBMIT_PROMPT') {
      stepSubmitPrompt({
        preferEnter: Boolean(msg.preferEnter),
        sendButtonWaitMs: msg.sendButtonWaitMs ?? 400,
      })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, clickedButton: false, immediateVerified: false, reason: err?.message || String(err) }));
      return true;
    }
    if (msg?.type === 'STEP_VERIFY_PROMPT') {
      sendResponse(stepVerifyPrompt());
      return false;
    }
    if (msg?.type === 'INJECT_AND_SEND') {
      injectAndSendPrompt(msg.prompt, {
        force: Boolean(msg.force),
        ensureMention: msg.ensureMention !== false,
      })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, sent: false, reason: err?.message || String(err) }));
      return true;
    }
    if (msg?.type === 'ACTUATE_DECISION') {
      actuateDecisionInDom(msg.request || msg)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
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
