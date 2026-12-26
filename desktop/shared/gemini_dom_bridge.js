(function (root) {
  if (typeof root.__AGY_GEMINI_BRIDGE__?.teardown === 'function') {
    try {
      root.__AGY_GEMINI_BRIDGE__.teardown();
    } catch {
      // ignore stale teardown errors on hot-swap reload
    }
  }

  const BRIDGE_VERSION = '1.0.0';
  const ORCHESTRATOR_MENTION = '@Agy Gemini Orchestrator';
  const ORCHESTRATOR_MENTION_PREFIX = '@Agy Gemini Orchestrator ';
  const LEADING_ORCHESTRATOR_MENTION_RE = /^@agy\s+gemini\s+orchestrator(?:[\s,.:;]+|$)/i;

  function ensureOrchestratorMention(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return '';
    if (LEADING_ORCHESTRATOR_MENTION_RE.test(trimmed)) {
      const rest = trimmed.replace(LEADING_ORCHESTRATOR_MENTION_RE, '').replace(/^\s+/, '');
      return rest ? `${ORCHESTRATOR_MENTION_PREFIX}${rest}` : ORCHESTRATOR_MENTION_PREFIX;
    }
    return `${ORCHESTRATOR_MENTION_PREFIX}${trimmed}`;
  }

  const DEFAULT_SELECTORS = Object.freeze({
    composer: [
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea div[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'textarea[aria-label]',
      'div[contenteditable="true"]',
    ],
    sendButton: [
      'button[aria-label*="Enviar" i]',
      'button[aria-label*="Send" i]',
      'button.send-button',
      'button[data-test-id="send-button"]',
      'button[mattooltip*="Send" i]',
      'button[mattooltip*="Enviar" i]',
    ],
    stopButton: [
      'button[aria-label*="Interromper" i]',
      'button[aria-label*="Parar" i]',
      'button[aria-label*="Stop" i]',
      'button.stop-button',
      '[data-test-id="stop-button"]',
    ],
    assistantMessage: [
      'model-response message-content',
      'model-response .markdown',
      'message-content .markdown',
      '[data-message-author-role="model"] .markdown',
      'model-response',
    ],
    errorBanner: [
      '.error-container',
      '[role="alert"]',
      'snack-bar-container',
      'mat-snack-bar-container',
      '.response-error',
    ],
    retryButton: [
      'button[aria-label*="Tentar novamente" i]',
      'button[aria-label*="Try again" i]',
      'button[aria-label*="Regenerate" i]',
      'button[aria-label*="Gerar novamente" i]',
    ],
  });

  function normalizeTextForMatch(text) {
    return String(text || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function fnv1aHash(str) {
    const s = String(str || '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function extractGeminiChatId(urlString) {
    const raw = String(urlString || '').trim();
    if (!raw) return null;
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (!/^([a-z0-9-]+\.)*gemini\.google\.com$/i.test(url.hostname)) {
      return null;
    }
    const parts = url.pathname.split('/').filter(Boolean);
    let idx = 0;
    if (parts[0] === 'u' && /^\d+$/.test(parts[1] || '')) {
      idx = 2;
    }
    const seg = parts[idx];
    if (seg === 'app') {
      const id = parts[idx + 1];
      return id && id !== 'new' ? id : 'draft';
    }
    if (seg === 'gem') {
      const convId = parts[idx + 2];
      if (convId) return convId;
      return 'draft';
    }
    return null;
  }

  function buildGeminiChatUrl(chatId, savedLastUrl = '') {
    const id = String(chatId || '').trim();
    if (!id || id === 'draft' || id === 'new' || !/^[a-zA-Z0-9_-]{4,128}$/.test(id)) {
      return null;
    }
    const rawSaved = String(savedLastUrl || '').trim();
    if (rawSaved) {
      try {
        const parsed = new URL(rawSaved);
        if (
          parsed.protocol === 'https:' &&
          /^([a-z0-9-]+\.)*gemini\.google\.com$/i.test(parsed.hostname) &&
          extractGeminiChatId(parsed.href) === id
        ) {
          return parsed.href;
        }
      } catch {
        // ignore invalid savedLastUrl and fall back to canonical /app/<chatId>
      }
    }
    return `https://gemini.google.com/app/${encodeURIComponent(id)}`;
  }

  const PHASE_UNIT_SRC =
    '(?:fase|subfase|etapa|subetapa|lote|parte|passo|rodada|bloco|estagio|modulo|phase|subphase|stage|substage|step|batch|part|round|milestone)';

  const ALL_COMPLETE_RE =
    /(?:\[agy_all_complete\]|\btodas as fases(?: do plano)? (?:foram )?concluid[ao]s\b|\b100% do plano(?: foi)? concluido\b|\bplano 100% concluido\b|\bprojeto 100% concluido\b|\broadmap completo\b|\btodas as etapas (?:foram )?(?:finalizadas|concluidas)\b|\btodas as tarefas (?:foram )?concluidas\b|\bplano inteiro concluido\b|\btudo (?:ja )?(?:foi )?concluido e aprovado\b|\bnao ha (?:mais )?(?:fases|etapas|tarefas) pendentes\b|\bnenhuma (?:fase|etapa|tarefa) pendente\b|\ball phases(?: of the plan)? (?:are )?complete(?:d)?\b|\ball steps (?:are )?complete(?:d)?\b|\b100% of the plan (?:is )?complete(?:d)?\b|\bentire roadmap complete(?:d)?\b|\bno remaining phases\b)/i;

  const NEXT_PHASE_OFFER_RE = new RegExp(
    [
      '\\[agy_next_phase\\]',
      '\\bquer(?:em)?\\s+(?:que\\s+(?:eu|a gente|nos)\\s+)?(?:va|siga|continue|avance|parta|passe|inicie|comece|prossiga|execute|rode|ir|seguir|continuar|avancar|partir|passar|iniciar|comecar|prosseguir|executar|rodar)\\b',
      '\\b(?:posso|podemos|devo|devemos)\\s+(?:ir|seguir|prosseguir|continuar|avancar|partir|passar|iniciar|comecar|executar|rodar|tocar|implementar|dar sequencia|dar continuidade)\\b',
      '\\b(?:deseja|gostaria de|prefere)\\s+(?:que\\s+(?:eu|a gente)\\s+)?(?:ir|va|seguir|siga|prosseguir|prossiga|continuar|continue|avancar|avance|iniciar|inicie|comecar|comece|passar|passe|executar|execute|rodar|rode)\\b',
      `\\b(?:vamos|bora|partimos|seguimos|avancamos)\\s+(?:(?:ir|seguir|avancar|continuar|prosseguir|iniciar|comecar|passar)\\s+)?(?:para|pra|com|na|no)\\s+(?:(?:a|o)\\s+)?(?:proxim[ao]\\s+)?${PHASE_UNIT_SRC}\\b`,
      `\\b(?:ir|seguir|avancar|continuar|prosseguir|passar)\\s+(?:agora\\s+)?(?:para|pra)\\s+(?:(?:a|o)\\s+)?(?:proxim[ao]\\s+)?${PHASE_UNIT_SRC}\\b[^.!]{0,40}\\?`,
      `\\b(?:iniciar|comecar)\\s+(?:agora\\s+)?(?:(?:para|pra)\\s+)?(?:(?:a|o)\\s+)?(?:proxim[ao]\\s+)?${PHASE_UNIT_SRC}\\b[^.!]{0,40}\\?`,
      '\\b(?:shall|should|can|may)\\s+(?:i|we)\\s+(?:proceed|continue|move|advance|start|begin|go(?:\\s+on|\\s+ahead)?|execute|run)\\b',
      '\\b(?:would you like|do you want)\\s+(?:me\\s+|us\\s+)?to\\s+(?:proceed|continue|move|advance|start|begin|go)\\b',
      '\\bready to\\s+(?:move|proceed|continue|start|advance)\\b',
      `\\bready for\\s+(?:the\\s+)?next\\s+${PHASE_UNIT_SRC}\\b`,
      '\\bwant me to\\s+(?:start|continue|proceed|move|advance)\\b',
      `\\bproceed to\\s+(?:the\\s+)?next\\s+${PHASE_UNIT_SRC}\\b`,
    ].join('|'),
    'i',
  );

  const DONE_WORDS_SRC =
    '(?:concluid[ao]s?|finalizad[ao]s?|complet[ao]s?|finished|done|aprovad[ao]s?|pront[ao]s?|terminad[ao]s?|terminou|encerrad[ao]s?|entregues?|verificad[ao]s?|validad[ao]s?|implementad[ao]s?|fechad[ao]s?|passando|verdes|green|passed|complete|completed)';
  const AUX_VERBS_SRC = '(?:foi|foram|esta|estao|ficou|ficaram|is|are|was|were|has been|have been)';
  const DONE_ACT_SRC =
    '(?:conclu[ii]|concluimos|finalizei|finalizamos|terminei|terminamos|completei|completamos|fechei|fechamos|completed|finished)';

  const PHASE_DONE_RE = new RegExp(
    [
      '\\[agy_next_phase\\]',
      `\\b${PHASE_UNIT_SRC}(?:\\s*#?\\s*(\\d+[a-z]?)\\b)?(?:\\s+(?:do|da|de|of|the)\\s+\\w+){0,2}\\s+(?:${AUX_VERBS_SRC}(?:\\s+(?:now|ja|totalmente|100%))?\\s+)?${DONE_WORDS_SRC}\\b`,
      `\\b${DONE_ACT_SRC}\\s+(?:(?:a|o|the)\\s+)?${PHASE_UNIT_SRC}(?:\\s*#?\\s*(\\d+[a-z]?)\\b)?`,
    ].join('|'),
    'i',
  );

  const NEXT_PHASE_LABEL_RE = new RegExp(
    [
      `(?:para|pra|to)\\s+(?:(?:a|o|the)\\s+)?${PHASE_UNIT_SRC}\\s*#?\\s*(\\d+[a-z]?)\\b`,
      `(?:iniciar|comecar|start|begin)\\s+(?:(?:a|o|the)\\s+)?${PHASE_UNIT_SRC}\\s*#?\\s*(\\d+[a-z]?)\\b`,
    ].join('|'),
    'i',
  );

  const COMPLETION_WORD_RE = new RegExp(`\\b${DONE_WORDS_SRC}\\b`, 'i');
  const NEXT_PHASE_UNIT_TAIL_RE = new RegExp(`\\b(?:proxim[ao]|next)\\s+${PHASE_UNIT_SRC}\\b`, 'i');

  const USER_DECISION_PROMPT_RE = new RegExp(
    [
      '\\[agy_wait_decision\\]|\\[agy_awaiting_decision\\]',
      '\\bqual\\s+(?:das?\\s+|dessas?\\s+|destas?\\s+|dos?\\s+|desses?\\s+|entre\\s+as?\\s+)?(?:(?:\\d+|duas|dois|tres|quatro|cinco)\\s+)?(?:opco(?:es)?|opcao|alternativas?|abordagens?|abordagem|caminhos?|estrategias?|direco(?:es)?|direcao|modelos?|formatos?|vers(?:ao|oes)|modos?|arquiteturas?)\\b(?:[^.!?\\n]{0,100}\\?|[^.!?\\n]{0,60}\\b(?:prefere|escolhe|deseja|quer|gostaria|devo|devemos|vamos|voce)\\b)',
      '\\b(?:escolha|selecione|decida|indique)\\s+(?:entre\\b|qual\\b|uma?\\s+das\\b|um\\s+dos\\b|a\\s+opcao\\b|o\\s+caminho\\b)',
      '\\bcomo\\s+(?:voce\\s+)?prefere\\s+(?:seguir|prosseguir|que\\s+eu|tratar|resolver|estruturar|configurar)\\b',
      '\\b(?:preciso|depende)\\s+(?:da\\s+sua\\s+(?:decisao|escolha)|que\\s+voce\\s+(?:decida|escolha|defina|selecione))\\b',
      '\\baguardando\\s+(?:a\\s+)?sua\\s+(?:decisao|escolha|selecao)\\b',
      '\\bwhich\\s+(?:of\\s+(?:these|the)\\s+)?(?:(?:\\d+|two|three|four|five)\\s+)?(?:options?|alternatives?|approaches?|paths?|strategies|strategy|directions?|models?|formats?)\\s+(?:do\\s+you|would\\s+you|should\\s+(?:i|we))\\b',
      '\\b(?:please\\s+)?(?<!\\b(?:to|can|could|will|would|may|might|must|for)\\s+)(?:choose|select|pick|decide)\\s+(?:between\\b|one\\s+of\\b|which\\b)',
      '\\bwaiting\\s+for\\s+your\\s+(?:decision|choice|selection)\\b',
    ].join('|'),
    'i',
  );

  function classifyAssistantTurn(text, { hasDecisionCard = false, decisionCardReason = '' } = {}) {
    if (hasDecisionCard) {
      return {
        kind: 'WAITING_USER_DECISION',
        completedPhase: null,
        nextPhase: null,
        confidence: 'high',
        matchedRule: decisionCardReason || 'dom_decision_card',
      };
    }
    const raw = String(text || '').trim();
    if (!raw) {
      return { kind: 'NORMAL', completedPhase: null, nextPhase: null, confidence: 'low', matchedRule: null };
    }
    const normFull = normalizeTextForMatch(raw);
    if (normFull.includes('[agy_no_handoff]')) {
      return { kind: 'NORMAL', completedPhase: null, nextPhase: null, confidence: 'low', matchedRule: 'no_handoff_tag' };
    }
    const paragraphs = raw
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    const joinedTail = paragraphs.slice(-3).join('\n\n');
    const tailRaw = paragraphs.length >= 2 && joinedTail.length <= 1500 ? joinedTail : raw.slice(-1100);
    const normTail = normalizeTextForMatch(tailRaw);

    const hasNextOffer = NEXT_PHASE_OFFER_RE.test(normTail) || normFull.includes('[agy_next_phase]');
    const tailDoneMatches = [...normTail.matchAll(new RegExp(PHASE_DONE_RE.source, 'ig'))];
    const fullDoneMatches =
      tailDoneMatches.length > 0 ? tailDoneMatches : [...normFull.matchAll(new RegExp(PHASE_DONE_RE.source, 'ig'))];
    const doneMatch = fullDoneMatches.length > 0 ? fullDoneMatches[fullDoneMatches.length - 1] : null;
    const completedPhase = doneMatch ? (doneMatch[1] || doneMatch[2] || null) : null;

    if (
      normFull.includes('[agy_wait_decision]') ||
      normFull.includes('[agy_awaiting_decision]') ||
      USER_DECISION_PROMPT_RE.test(normTail)
    ) {
      return {
        kind: 'WAITING_USER_DECISION',
        completedPhase,
        nextPhase: null,
        confidence: 'high',
        matchedRule: 'user_decision_prompt',
      };
    }

    if (ALL_COMPLETE_RE.test(normFull) && !hasNextOffer) {
      return {
        kind: 'ALL_COMPLETE',
        completedPhase,
        nextPhase: null,
        confidence: 'high',
        matchedRule: 'all_complete',
      };
    }

    if (
      hasNextOffer &&
      (Boolean(doneMatch) ||
        normFull.includes('[agy_next_phase]') ||
        COMPLETION_WORD_RE.test(normFull) ||
        NEXT_PHASE_UNIT_TAIL_RE.test(normTail))
    ) {
      const nextMatch = normTail.match(NEXT_PHASE_LABEL_RE);
      let nextPhase = nextMatch ? (nextMatch[1] || nextMatch[2] || null) : null;
      if (!nextPhase && completedPhase && /^\d+$/.test(completedPhase)) {
        nextPhase = String(Number(completedPhase) + 1);
      }
      return {
        kind: 'PHASE_HANDOFF',
        completedPhase,
        nextPhase,
        confidence: 'high',
        matchedRule: normFull.includes('[agy_next_phase]') ? 'explicit_marker' : 'phase_done_and_offer',
      };
    }

    return {
      kind: 'NORMAL',
      completedPhase,
      nextPhase: null,
      confidence: 'low',
      matchedRule: null,
    };
  }

  const DISCONNECT_PATTERNS = [
    { phrase: 'algo deu errado', reason: 'gemini_generic_error' },
    { phrase: 'something went wrong', reason: 'gemini_generic_error' },
    { phrase: 'conexao foi perdida', reason: 'connection_lost' },
    { phrase: 'perda de conexao', reason: 'connection_lost' },
    { phrase: 'connection lost', reason: 'connection_lost' },
    { phrase: 'network error', reason: 'network_error' },
    { phrase: 'erro de rede', reason: 'network_error' },
    { phrase: 'tempo limite', reason: 'timeout' },
    { phrase: 'timed out', reason: 'timeout' },
    { phrase: 'nao foi possivel concluir', reason: 'incomplete_stream' },
    { phrase: 'ocorreu um erro', reason: 'gemini_generic_error' },
    { phrase: 'tentar novamente', reason: 'retry_prompted' },
    { phrase: 'try again', reason: 'retry_prompted' },
    { phrase: 'unable to generate', reason: 'generation_failed' },
    { phrase: 'nao foi possivel gerar', reason: 'generation_failed' },
    { phrase: 'stream interrupted', reason: 'stream_interrupted' },
  ];

  function detectDisconnectSignal({ snackbarText = '', alertText = '', retryButtonLabel = '', lastTurnErrorText = '' } = {}) {
    const sources = [
      ['snackbar', snackbarText],
      ['alert', alertText],
      ['retryButton', retryButtonLabel],
      ['lastTurnError', lastTurnErrorText],
    ];
    for (const [source, rawVal] of sources) {
      const norm = normalizeTextForMatch(rawVal);
      if (!norm) continue;
      for (const pat of DISCONNECT_PATTERNS) {
        if (norm.includes(pat.phrase)) {
          return {
            detected: true,
            reason: pat.reason,
            matchedPhrase: pat.phrase,
            source,
          };
        }
      }
    }
    return { detected: false, reason: null, matchedPhrase: null, source: null };
  }

  function normalizeDecisionCard(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const questionText = String(src.questionText || src.promptExcerpt || '')
      .trim()
      .slice(0, 420);
    const multiSelect = Boolean(src.multiSelect);
    const rawOptions = Array.isArray(src.options) ? src.options : [];
    const options = [];
    for (let i = 0; i < rawOptions.length && options.length < 12; i++) {
      const item = rawOptions[i];
      if (!item || typeof item !== 'object') continue;
      const label = String(item.label || item.text || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!label) continue;
      const rawKind = String(item.kind || '').toLowerCase();
      const kind =
        rawKind === 'radio' || rawKind === 'checkbox' || rawKind === 'button'
          ? rawKind
          : multiSelect
            ? 'checkbox'
            : 'button';
      const idx = Number.isInteger(item.index) && item.index >= 0 ? item.index : options.length;
      options.push({
        index: idx,
        label,
        kind,
        checked: Boolean(item.checked),
      });
    }
    const submitLabel = String(src.submitLabel || src.submitButtonLabel || '')
      .trim()
      .slice(0, 80);
    return {
      reason: String(src.reason || '').trim(),
      questionText,
      promptExcerpt: questionText,
      multiSelect,
      options,
      hasFreeTextInput: Boolean(src.hasFreeTextInput),
      freeTextPlaceholder: String(src.freeTextPlaceholder || '')
        .trim()
        .slice(0, 120),
      submitLabel,
      submitButtonLabel: submitLabel,
    };
  }

  // --- Desktop Event Transport ---
  function emitToDesktop(eventName, payload) {
    if (typeof root.__AGY_DESKTOP_EMIT__ === 'function') {
      try {
        root.__AGY_DESKTOP_EMIT__(eventName, payload);
      } catch {
        // ignore custom emitter errors
      }
    } else if (typeof root.__TAURI_INTERNALS__?.invoke === 'function') {
      try {
        Promise.resolve(
          root.__TAURI_INTERNALS__.invoke('gemini_dom_event', { event: eventName, payload }),
        ).catch(() => {});
      } catch {
        // ignore Tauri invoke errors
      }
    } else if (typeof root.chrome?.webview?.postMessage === 'function') {
      try {
        root.chrome.webview.postMessage({
          source: 'agy_gemini_bridge',
          event: eventName,
          payload,
        });
      } catch {
        // ignore WebView2 postMessage errors
      }
    }

    if (typeof root.CustomEvent === 'function' && typeof root.dispatchEvent === 'function') {
      try {
        root.dispatchEvent(
          new root.CustomEvent('agy:gemini-bridge-event', {
            detail: { event: eventName, payload },
          }),
        );
      } catch {
        // ignore CustomEvent dispatch errors
      }
    }
  }

  // --- DOM Inspection, Decision Extraction & Actuation ---
  const HOST_ID = 'agy-carbon-bridge-host';
  const MUTATION_DEBOUNCE_MS = 600;
  const TYPING_COOLDOWN_MS = 3000;

  const ACTION_CHIP_EXCLUDE_RE =
    /^(?:copiar|copy|gostei|like|dislike|compartilhar|share|ouvir|listen|mais|more|editar|edit|regenerar|regenerate|tentar novamente|try again)\b/i;
  const CYCLE_ID_SCAN_RE = /\bcyc_[a-z0-9]{6,16}_[a-z0-9]{4,12}\b/gi;
  const CONV_UUID_SCAN_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
  const CONTINUE_CHIP_RE =
    /\b(?:continuar|continue|prosseguir|proceed|avancar|proxima fase|proxima etapa|next phase|next step|retomar|resume)\b/i;
  const FOLLOWUP_CHIP_SELECTOR =
    '.follow-up-chip, followup-suggestion button, [data-test-id*="followup" i], suggestion-chip button';
  const DECISION_OPTION_SELECTOR =
    'mat-radio-button, mat-checkbox, input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]';
  const DECISION_CARD_SELECTOR =
    'clarification-card, ask-question, ask-question-card, question-card, elicitation-card, elicitations-group, structured-question, multiple-choice-card, confirmation-card, tool-confirmation, action-confirmation, [data-test-id*="clarification" i], [data-test-id*="ask-question" i], [data-test-id*="ask_question" i], [data-test-id*="elicitation" i], [data-test-id*="confirmation" i]';
  const CONFIRM_CARD_BTN_RE =
    /^(?:confirmar|confirm|permitir|allow|aprovar|approve|autorizar|authorize|negar|deny|recusar|reject|pular|skip|enviar resposta|submit|continuar com selecao)$/i;
  const NON_TEXT_INPUT_TYPES = new Set([
    'hidden', 'radio', 'checkbox', 'file', 'button', 'submit', 'reset', 'image', 'range', 'color',
  ]);
  const SKIP_DOM_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
  const BLOCK_DOM_TAGS = new Set([
    'P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'PRE', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'TABLE', 'TR', 'HR', 'HEADER', 'FOOTER',
  ]);
  const MENTION_OPTION_SELECTOR =
    '.cdk-overlay-container [role="option"], .cdk-overlay-container mat-option, [role="listbox"] mat-option';
  const MENTION_OPTION_TEXT_RE = /^@?agy gemini orchestrator(?:\b|$)/;
  const INLINE_MENTION_NODE_SELECTOR = '[data-mention], .mention, mat-chip, [contenteditable="false"]';

  function getDoc() {
    return root.document || null;
  }

  function getLocationHref() {
    return String(root.location?.href || '');
  }

  const state = {
    chatId: extractGeminiChatId(getLocationHref()),
    lastUrl: getLocationHref(),
    customSelectors: DEFAULT_SELECTORS,
    quiescenceMs: 2500,
    heartbeatMs: 5000,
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
    pendingMentionBody: '',
    lastDisconnectSignature: '',
    lastDecisionCardSignature: '',
    lastConversationTitle: '',
  };

  let observer = null;
  let heartbeatTimer = null;
  let typingHandler = null;
  let decisionInteractionHandler = null;
  let isTornDown = false;

  function syncChatUrl() {
    const href = getLocationHref();
    if (href === state.lastUrl) return false;
    state.lastUrl = href;
    state.chatId = extractGeminiChatId(href);
    state.lastSettledHash = '';
    state.pendingForceRecheck = false;
    state.pendingMentionBody = '';
    state.lastObservedText = '';
    state.lastObservedRawTextContent = '';
    state.lastObservedChangedAt = 0;
    state.lastDisconnectSignature = '';
    state.lastDecisionCardSignature = '';
    state.lastConversationTitle = '';
    return true;
  }

  const GENERIC_CONVERSATION_TITLES = new Set([
    'gemini',
    'google gemini',
    'new chat',
    'nova conversa',
    'novo chat',
    'chat',
    'chats',
    'bard',
    'google bard',
  ]);
  const CONVERSATION_TITLE_SELECTORS = [
    '[data-test-id="conversation-title"]',
    'conversation-title',
    '.conversation-title',
    '.conversation.selected .conversation-title',
    'bard-sidenav .selected .conversation-title',
    'mat-list-item.selected .conversation-title',
    'a[aria-current="page"] .conversation-title',
    'a[aria-current="page"]',
    'header h1',
  ];

  function sanitizeConversationTitle(raw) {
    let text = String(raw || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '';
    text = text
      .replace(/\s*[-–—|·]\s*(?:Google\s+)?Gemini$/i, '')
      .replace(/^(?:Google\s+)?Gemini\s*[-–—|·]\s*/i, '')
      .trim();
    if (!text) return '';
    const norm = normalizeTextForMatch(text);
    if (!norm || GENERIC_CONVERSATION_TITLES.has(norm)) return '';
    return text.slice(0, 80).trim();
  }

  function extractConversationTitle() {
    const doc = getDoc();
    if (!doc) return '';
    for (const sel of CONVERSATION_TITLE_SELECTORS) {
      let nodes;
      try {
        nodes = doc.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (!el || el.closest?.(`#${HOST_ID}`)) continue;
        if (!isElementEffectivelyVisible(el)) continue;
        const candidate = sanitizeConversationTitle(el.textContent || el.innerText || '');
        if (candidate) return candidate;
      }
    }
    return sanitizeConversationTitle(doc.title || '');
  }

  function isElementEffectivelyVisible(el) {
    if (!el) return false;
    const doc = getDoc();
    for (let cur = el; cur; cur = cur.parentElement) {
      if (cur.hidden === true || cur.getAttribute?.('aria-hidden') === 'true') return false;
      const style = typeof root.getComputedStyle === 'function' ? root.getComputedStyle(cur) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    }
    if (!doc?.hidden && typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width <= 0 && rect.height <= 0) return false;
    }
    return true;
  }

  function extractStructuredDomText(rootEl) {
    if (!rootEl) return '';
    const rootChildren = rootEl.childNodes;
    if (!rootChildren || !rootChildren.length) return '';
    const textNodeType = root.Node?.TEXT_NODE || 3;
    const elemNodeType = root.Node?.ELEMENT_NODE || 1;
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
    const doc = getDoc();
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      return { el: null, selector: null };
    }
    for (const sel of selectors || []) {
      if (!sel) continue;
      let list;
      try {
        list = doc.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of list) {
        if (!el || el.closest?.(`#${HOST_ID}`)) continue;
        if (visibleOnly && !isElementEffectivelyVisible(el)) continue;
        if (enabledOnly) {
          if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') continue;
        }
        return { el, selector: sel };
      }
    }
    return { el: null, selector: null };
  }

  function queryLastMatching(selectors) {
    const doc = getDoc();
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      return { el: null, selector: null, count: 0 };
    }
    for (const sel of selectors || []) {
      if (!sel) continue;
      let list;
      try {
        list = doc.querySelectorAll(sel);
      } catch {
        continue;
      }
      if (list.length > 0) {
        const filtered = Array.from(list).filter((n) => !n.closest?.(`#${HOST_ID}`));
        if (filtered.length > 0) {
          return { el: filtered[filtered.length - 1], selector: sel, count: filtered.length };
        }
      }
    }
    return { el: null, selector: null, count: 0 };
  }

  function isComposerEmpty(el) {
    if (!el) return true;
    const raw = 'value' in el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') ? el.value : el.textContent;
    return String(raw || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim() === '';
  }

  function auditSelectors(customSelectors = state.customSelectors) {
    const sel = customSelectors || DEFAULT_SELECTORS;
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
        disabled: Boolean(sendButton.el && (sendButton.el.disabled || sendButton.el.getAttribute?.('aria-disabled') === 'true')),
        idleHidden: !sendButton.el && Boolean(composer.el) && composerEmpty,
      },
      stopButton: { found: Boolean(stopButton.el), selector: stopButton.selector },
      assistantMessage: { found: Boolean(assistantMessage.el), selector: assistantMessage.selector, count: assistantMessage.count },
      errorBanner: { found: Boolean(errorBanner.el), selector: errorBanner.selector },
      retryButton: { found: Boolean(retryButton.el), selector: retryButton.selector },
    };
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
        const btn = errMatch.el.querySelector?.(sel);
        if (btn && isElementEffectivelyVisible(btn)) {
          retryButtonLabel = btn.getAttribute?.('aria-label') || btn.textContent?.trim() || '';
          break;
        }
      } catch {
        // ignore invalid custom selector
      }
    }
    return detectDisconnectSignal({
      snackbarText,
      alertText: snackbarText,
      retryButtonLabel,
      lastTurnErrorText: '',
    });
  }

  function isLatestTurnFromAssistant(assistantEl) {
    const doc = getDoc();
    if (!assistantEl || !doc || typeof doc.querySelectorAll !== 'function') return false;
    const turnContainer = assistantEl.closest?.('model-response, [data-message-author-role="model"]') || assistantEl;
    let allTurns = [];
    try {
      allTurns = Array.from(
        doc.querySelectorAll('user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]'),
      ).filter((el) => el && !el.closest?.(`#${HOST_ID}`));
    } catch {
      allTurns = [];
    }
    const DISCONNECTED = root.Node?.DOCUMENT_POSITION_DISCONNECTED || 1;
    const FOLLOWING = root.Node?.DOCUMENT_POSITION_FOLLOWING || 4;
    for (const u of allTurns) {
      const isUser =
        u.tagName?.toLowerCase() === 'user-query' ||
        u.getAttribute?.('data-message-author-role') === 'user';
      if (!isUser) continue;
      if (typeof turnContainer.compareDocumentPosition === 'function') {
        const pos = turnContainer.compareDocumentPosition(u);
        if ((pos & DISCONNECTED) === 0 && (pos & FOLLOWING) !== 0 && !turnContainer.contains?.(u)) {
          return false;
        }
      }
    }
    return true;
  }

  function safeQuerySelectorAll(scopeRoot, selector) {
    if (!scopeRoot || !selector || typeof scopeRoot.querySelectorAll !== 'function') return [];
    try {
      return Array.from(scopeRoot.querySelectorAll(selector)).filter(Boolean);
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

    const doc = getDoc();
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
      if (labelledBy && doc && typeof doc.getElementById === 'function') {
        const parts = labelledBy
          .split(/\s+/)
          .map((id) => doc.getElementById(id))
          .filter(Boolean)
          .map((node) => cleanText(extractStructuredDomText(node) || node.innerText || node.textContent))
          .filter(Boolean);
        if (parts.length > 0) return parts.join(' ');
      }
      const id = String(el.id || el.getAttribute?.('id') || '').trim();
      if (id && doc && typeof doc.querySelectorAll === 'function') {
        for (const lbl of safeQuerySelectorAll(doc, 'label[for]')) {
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
    const excludeNorm = new Set((excludeLabels || []).map((l) => normalizeTextForMatch(l)).filter(Boolean));
    if (cardEl) {
      const headerEls = safeQuerySelectorAll(
        cardEl,
        '[class*="question" i], [class*="prompt" i], [class*="title" i], [class*="header" i], h1, h2, h3, h4, p',
      );
      for (const h of headerEls) {
        if (!isElementEffectivelyVisible(h)) continue;
        const txt = getControlLabel(h);
        const norm = normalizeTextForMatch(txt);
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
      const norm = normalizeTextForMatch(line);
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
    const decisionCard = normalizeDecisionCard({
      reason,
      questionText,
      promptExcerpt: questionText,
      multiSelect,
      options,
      hasFreeTextInput: Boolean(freeTextInputEl),
      freeTextPlaceholder,
      submitLabel,
      submitButtonLabel: submitLabel,
    });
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
    const doc = getDoc();
    if (latestTurnRole !== 'assistant' || !doc) {
      return { active: false, reason: '', decisionCard: null, _controls: null };
    }
    const outerTurn = msgEl?.closest?.('model-response, [data-message-author-role="model"]') || lastTurn || msgEl || null;
    const composerEl = queryFirstMatching(state.customSelectors.composer).el;
    const composerRoot =
      composerEl?.closest?.('rich-textarea, input-area-v2, .input-area-container, form') || composerEl || null;

    const DISCONNECTED = root.Node?.DOCUMENT_POSITION_DISCONNECTED || 1;
    const FOLLOWING = root.Node?.DOCUMENT_POSITION_FOLLOWING || 4;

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
        if (scopeRoot === doc && !isInsideLatestDecisionScope(btn)) continue;
        if (
          btn.matches?.('.follow-up-chip, followup-suggestion button, suggestion-chip button') ||
          btn.closest?.('.follow-up-chip, followup-suggestion, suggestion-chip, [data-test-id*="followup" i]')
        ) {
          continue;
        }
        if (!isElementEffectivelyVisible(btn)) continue;
        const label = getControlLabel(btn);
        const normLabel = normalizeTextForMatch(label);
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

    const inTurnInputs = safeQuerySelectorAll(doc, TEXT_INPUT_SELECTOR).filter(
      (el) => isEditableTextInput(el) && isInsideLatestDecisionScope(el) && isEnabledVisibleControl(el),
    );

    const radioCheckboxControls = deduplicateAncestors(
      safeQuerySelectorAll(doc, DECISION_OPTION_SELECTOR).filter(
        (el) => isInsideLatestDecisionScope(el) && isEnabledVisibleControl(el),
      ),
    );
    if (radioCheckboxControls.length >= 2) {
      const scopedButtons = collectScopedButtons(doc, {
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

    const cards = safeQuerySelectorAll(doc, DECISION_CARD_SELECTOR).filter(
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

    if (inTurnInputs.length > 0) {
      const scopedButtons = collectScopedButtons(doc, {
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

    const candidateButtons = collectScopedButtons(doc, {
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
    const doc = getDoc();
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const baseAnchor = msgEl || lastTurn;
    const outerTurn = baseAnchor?.closest?.('model-response, [data-message-author-role="model"]') || lastTurn;
    const turnContainer = outerTurn || baseAnchor;
    let chipEls = [];
    try {
      chipEls = Array.from(doc.querySelectorAll(FOLLOWUP_CHIP_SELECTOR));
    } catch {
      chipEls = [];
    }
    const DISCONNECTED = root.Node?.DOCUMENT_POSITION_DISCONNECTED || 1;
    const FOLLOWING = root.Node?.DOCUMENT_POSITION_FOLLOWING || 4;
    const seenChips = new Set();
    const chipLabels = [];
    for (const el of chipEls) {
      if (!el || el.closest?.(`#${HOST_ID}`)) continue;
      if (turnContainer) {
        if (outerTurn && outerTurn.contains?.(el)) {
          // belongs to latest outer turn
        } else if (turnContainer.contains?.(el)) {
          // belongs to latest turn container
        } else {
          const elOuter = el.closest?.('model-response, [data-message-author-role="model"]');
          if (elOuter && elOuter !== outerTurn) continue;
          if (typeof turnContainer.compareDocumentPosition === 'function') {
            const pos = turnContainer.compareDocumentPosition(el);
            if ((pos & DISCONNECTED) !== 0 || (pos & FOLLOWING) === 0) {
              continue;
            }
          }
        }
      }
      if (el.tagName !== 'BUTTON' && el.querySelector?.('button, .follow-up-chip')) continue;
      if (!isElementEffectivelyVisible(el)) continue;
      const label = getControlLabel(el);
      if (!label || label.length > 200) continue;
      const normLabel = normalizeTextForMatch(label);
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

    const normBase = normalizeTextForMatch(baseText);
    const chips = Array.isArray(cachedChips)
      ? cachedChips.filter((c) => !normBase.includes(c.normLabel))
      : collectLatestFollowUpChips({ msgEl: msgMatch.el, excludeNormText: normBase });
    const chipLabels = chips.map((c) => c.label);

    const text = chipLabels.length > 0 ? `${baseText}\n\n${chipLabels.join('\n')}` : baseText;
    return { text, rawTextContent, skipped: false };
  }

  function isUserTypingActive() {
    if (!state.userTypingActive) return false;
    if (Date.now() - state.lastTypingAt >= TYPING_COOLDOWN_MS) {
      state.userTypingActive = false;
      return false;
    }
    return true;
  }

  function inspectConversationDomMeta() {
    const doc = getDoc();
    let turns = [];
    if (doc && typeof doc.querySelectorAll === 'function') {
      try {
        turns = Array.from(
          doc.querySelectorAll(
            'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
          ),
        ).filter((el) => el && !el.closest?.(`#${HOST_ID}`));
      } catch {
        turns = [];
      }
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

    const scanTargets = turns.slice(-6);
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
      mentionedCycleIds: [...cycleSet].slice(-6),
      mentionedConversationIds: [...convSet].slice(-6),
      continueChipLabel,
      awaitingUserDecisionCard: Boolean(decision.active),
      decisionCardReason: decision.reason || '',
      decisionCard: decision.active ? decision.decisionCard : null,
      chips,
    };
  }

  function pullSnapshot() {
    syncChatUrl();
    const doc = getDoc();
    const audit = auditSelectors();
    const streaming = isStreamingNow(audit);
    const disconnectSignal = collectDisconnectSignal();
    const domMeta = inspectConversationDomMeta();
    const extracted = streaming
      ? { text: '' }
      : extractLatestAssistantText({ skipIfIdleUnchanged: false, cachedChips: domMeta.chips });
    const assistantText = extracted.text || '';
    const classification = classifyAssistantTurn(assistantText, {
      hasDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
    });
    return {
      ok: true,
      version: BRIDGE_VERSION,
      chatId: state.chatId,
      url: getLocationHref(),
      conversationTitle: extractConversationTitle(),
      hidden: Boolean(doc?.hidden),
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
      turnHash: assistantText ? fnv1aHash(`${state.chatId || ''}:${assistantText}`) : '',
      classification,
    };
  }

  // --- Composer & Decision Actuation (Trusted-Types Safe) ---
  function dispatchInputEvents(composer, text) {
    const targets = [composer];
    const richTa = composer?.closest?.('rich-textarea');
    if (richTa && richTa !== composer) targets.push(richTa);
    const InputEv = root.InputEvent || root.Event;
    const Ev = root.Event;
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
    const doc = getDoc();
    if (doc && typeof doc.createElement === 'function' && typeof composer.appendChild === 'function') {
      composer.textContent = '';
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const p = doc.createElement('p');
        if (line) {
          p.textContent = line;
        } else {
          p.appendChild(doc.createElement('br'));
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

  function setNativeInputValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? root.HTMLTextAreaElement?.prototype : root.HTMLInputElement?.prototype;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc?.set) desc.set.call(el, value);
    else el.value = value;
  }

  function appendTextPreservingMention(composer, mentionEl, body) {
    const doc = getDoc();
    const parent =
      mentionEl?.parentElement &&
      composer.contains?.(mentionEl.parentElement) &&
      mentionEl.parentElement !== composer
        ? mentionEl.parentElement
        : composer;
    const lines = String(body || '').split(/\r?\n/);
    const firstSuffix = ` ${lines[0]}`;
    if (doc && typeof doc.createTextNode === 'function' && typeof parent.appendChild === 'function') {
      parent.appendChild(doc.createTextNode(firstSuffix));
    } else if (doc && typeof doc.createElement === 'function' && typeof parent.appendChild === 'function') {
      const span = doc.createElement('span');
      span.textContent = firstSuffix;
      parent.appendChild(span);
    } else {
      composer.textContent = `${String(composer.textContent || '')}${firstSuffix}`.trim();
      return;
    }
    if (lines.length > 1 && doc && typeof doc.createElement === 'function' && typeof composer.appendChild === 'function') {
      for (let i = 1; i < lines.length; i++) {
        const p = doc.createElement('p');
        if (lines[i]) {
          p.textContent = lines[i];
        } else {
          p.appendChild(doc.createElement('br'));
        }
        composer.appendChild(p);
      }
    }
  }

  function stepInsertPrompt(promptText, { force = false, ensureMention = true } = {}) {
    const rawTrimmed = String(promptText || '').trim();
    if (!rawTrimmed) return { ok: false, inserted: false, reason: 'empty_prompt' };
    const shouldEnsureMention = ensureMention !== false;
    const text = shouldEnsureMention ? ensureOrchestratorMention(rawTrimmed) : rawTrimmed;
    const bodyAfterMention =
      shouldEnsureMention && text.startsWith(ORCHESTRATOR_MENTION_PREFIX)
        ? text.slice(ORCHESTRATOR_MENTION_PREFIX.length)
        : '';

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

    const doc = getDoc();
    composer.focus?.();
    if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      setNativeInputValue(composer, text);
      dispatchInputEvents(composer, text);
    } else {
      let inserted = false;
      if (doc && !doc.hidden && doc.hasFocus?.()) {
        try {
          const sel = root.getSelection?.();
          if (sel && typeof doc.createRange === 'function') {
            const range = doc.createRange();
            range.selectNodeContents(composer);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          if (text.startsWith(ORCHESTRATOR_MENTION_PREFIX) && bodyAfterMention) {
            const prefixOk = Boolean(doc.execCommand?.('insertText', false, ORCHESTRATOR_MENTION_PREFIX));
            inserted = prefixOk && Boolean(doc.execCommand?.('insertText', false, bodyAfterMention));
          } else {
            inserted = Boolean(doc.execCommand?.('insertText', false, text));
          }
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
    if (ok) {
      state.pendingMentionBody = shouldEnsureMention ? bodyAfterMention : '';
    }
    return { ok, inserted: ok, ...(ok ? {} : { reason: 'insert_failed' }) };
  }

  function stepResolveMention() {
    const doc = getDoc();
    let options = [];
    if (doc && typeof doc.querySelectorAll === 'function') {
      try {
        options = doc.querySelectorAll(MENTION_OPTION_SELECTOR);
      } catch {
        options = [];
      }
    }
    let matchedOption = null;
    for (const opt of options) {
      if (!opt || opt.closest?.(`#${HOST_ID}`)) continue;
      if (!isElementEffectivelyVisible(opt)) continue;
      const normalized = normalizeTextForMatch(extractStructuredDomText(opt) || opt.textContent || '');
      if (MENTION_OPTION_TEXT_RE.test(normalized)) {
        matchedOption = opt;
        break;
      }
    }
    if (!matchedOption) {
      return { ok: true, resolvedChip: false };
    }

    matchedOption.click?.();
    const composer = queryFirstMatching(state.customSelectors.composer).el;
    const body = state.pendingMentionBody || '';
    if (composer && body) {
      const normBody = normalizeTextForMatch(body);
      if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
        const curVal = String(composer.value || '');
        const normStrippedVal = normalizeTextForMatch(curVal).replace(/^@?agy gemini orchestrator[\s,.:;]*/, '');
        if (!curVal.includes(body) && (!normBody || !normStrippedVal.includes(normBody))) {
          const trimmedVal = curVal.replace(/\s+$/, '');
          setNativeInputValue(composer, trimmedVal ? `${trimmedVal} ${body}` : body);
          dispatchInputEvents(composer, body);
        }
      } else {
        const curText = String(composer.textContent || '');
        const normStrippedCur = normalizeTextForMatch(extractStructuredDomText(composer) || curText).replace(
          /^@?agy gemini orchestrator[\s,.:;]*/,
          '',
        );
        if (!curText.includes(body) && (!normBody || !normStrippedCur.includes(normBody))) {
          const mentionEl = composer.querySelector?.(INLINE_MENTION_NODE_SELECTOR);
          if (!mentionEl && isComposerEmpty(composer)) {
            composer.classList?.remove?.('ql-blank');
            populateContentEditableLines(composer, body);
          } else {
            appendTextPreservingMention(composer, mentionEl, body);
          }
          dispatchInputEvents(composer, body);
        }
      }
    }
    state.pendingMentionBody = '';
    return { ok: true, resolvedChip: true };
  }

  function stepSubmitPrompt() {
    state.pendingMentionBody = '';
    const compMatch = queryFirstMatching(state.customSelectors.composer);
    const composer = compMatch.el;
    const sendMatch = queryFirstMatching(state.customSelectors.sendButton, { enabledOnly: true });
    if (sendMatch.el) {
      sendMatch.el.click?.();
    } else if (composer && typeof composer.dispatchEvent === 'function') {
      const KbEvent = root.KeyboardEvent || root.Event;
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

  async function actuateDecision(request = {}) {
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

    const doc = getDoc();
    let turns = [];
    if (doc && typeof doc.querySelectorAll === 'function') {
      try {
        turns = Array.from(
          doc.querySelectorAll(
            'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
          ),
        ).filter((el) => el && !el.closest?.(`#${HOST_ID}`));
      } catch {
        turns = [];
      }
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
        const targetNorm = normalizeTextForMatch(rawLabel);
        if (!targetNorm) continue;
        let matchIdx = cardOptions.findIndex((opt) => normalizeTextForMatch(opt.label) === targetNorm);
        if (matchIdx === -1) {
          matchIdx = cardOptions.findIndex((opt) => {
            const optNorm = normalizeTextForMatch(opt.label);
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

  async function sendPrompt(promptText, opts = {}) {
    return actuateDecision({
      mode: 'composer_prompt',
      promptText,
      ensureMention: opts?.ensureMention !== false,
      force: Boolean(opts?.force),
      stepDelayMs: opts?.stepDelayMs ?? 100,
      verifyDelayMs: opts?.verifyDelayMs ?? 900,
    });
  }

  // --- Live Observer, Quiescence & Heartbeat ---
  function emitConversationTitleIfChanged() {
    const title = extractConversationTitle();
    if (!title || title === state.lastConversationTitle) return title;
    state.lastConversationTitle = title;
    emitToDesktop('conversation_meta_changed', {
      chatId: state.chatId,
      url: getLocationHref(),
      conversationTitle: title,
    });
    return title;
  }

  function emitDecisionCardIfChanged(domMeta) {
    const sig = domMeta.awaitingUserDecisionCard
      ? JSON.stringify({ reason: domMeta.decisionCardReason, card: domMeta.decisionCard })
      : '';
    if (sig === state.lastDecisionCardSignature) return;
    state.lastDecisionCardSignature = sig;
    emitToDesktop('decision_card_changed', {
      chatId: state.chatId,
      url: getLocationHref(),
      conversationTitle: extractConversationTitle(),
      awaitingUserDecisionCard: Boolean(domMeta.awaitingUserDecisionCard),
      decisionCardReason: domMeta.decisionCardReason || '',
      decisionCard: domMeta.decisionCard || null,
    });
  }

  function checkTurnQuiescence({ forceRecheck = false, audit: providedAudit = null, fromHeartbeat = false } = {}) {
    if (isTornDown) return;
    if (forceRecheck) {
      state.pendingForceRecheck = true;
    }
    clearTimeout(state.quiescenceTimer);
    if (syncChatUrl()) {
      emitDecisionCardIfChanged(inspectConversationDomMeta());
    }
    const effectiveForceRecheck = state.pendingForceRecheck;
    const audit = providedAudit || auditSelectors();
    if (isStreamingNow(audit)) {
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), 1000);
      state.quiescenceTimer?.unref?.();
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
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), state.quiescenceMs);
      state.quiescenceTimer?.unref?.();
      return;
    }
    state.lastObservedRawTextContent = extracted.rawTextContent;

    if (now - state.lastObservedChangedAt < state.quiescenceMs - 120) {
      const waitMs = Math.max(200, state.quiescenceMs - (now - state.lastObservedChangedAt));
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), waitMs);
      state.quiescenceTimer?.unref?.();
      return;
    }

    const turnHash = fnv1aHash(`${state.chatId || ''}:${text}`);
    if (!effectiveForceRecheck && turnHash === state.lastSettledHash) return;
    state.lastSettledHash = turnHash;
    state.pendingForceRecheck = false;
    const domMeta = inspectConversationDomMeta();
    emitDecisionCardIfChanged(domMeta);
    const classification = classifyAssistantTurn(text, {
      hasDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
    });

    emitToDesktop('turn_settled', {
      chatId: state.chatId,
      url: getLocationHref(),
      conversationTitle: extractConversationTitle(),
      text,
      turnHash,
      forceRecheck: Boolean(effectiveForceRecheck),
      classification,
      selectorAudit: audit,
      awaitingUserDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
      decisionCard: domMeta.decisionCard,
    });
  }

  function scheduleDomInspection() {
    if (isTornDown) return;
    clearTimeout(state.mutationTimer);
    state.mutationTimer = setTimeout(() => {
      if (isTornDown) return;
      syncChatUrl();
      const conversationTitle = emitConversationTitleIfChanged();
      const domMeta = inspectConversationDomMeta();
      emitDecisionCardIfChanged(domMeta);
      const sig = collectDisconnectSignal();
      if (sig.detected) {
        const key = `${sig.reason}:${sig.matchedPhrase}`;
        if (key !== state.lastDisconnectSignature) {
          state.lastDisconnectSignature = key;
          const audit = auditSelectors();
          emitToDesktop('disconnect_detected', {
            chatId: state.chatId,
            url: getLocationHref(),
            conversationTitle,
            isStreaming: isStreamingNow(audit),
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
          });
        }
      } else {
        state.lastDisconnectSignature = '';
      }
      checkTurnQuiescence();
    }, MUTATION_DEBOUNCE_MS);
    state.mutationTimer?.unref?.();
  }

  function sendHeartbeat() {
    if (isTornDown) return;
    syncChatUrl();
    const doc = getDoc();
    const audit = auditSelectors();
    const streaming = isStreamingNow(audit);
    if (!streaming) {
      checkTurnQuiescence({ audit, fromHeartbeat: true });
    }
    const disconnectSignal = collectDisconnectSignal();
    const domMeta = inspectConversationDomMeta();
    const conversationTitle = emitConversationTitleIfChanged();
    emitDecisionCardIfChanged(domMeta);
    emitToDesktop('heartbeat', {
      chatId: state.chatId,
      url: getLocationHref(),
      conversationTitle,
      hidden: Boolean(doc?.hidden),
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
    });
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
    state.typingTimer?.unref?.();
  }

  function bindTypingTrackers() {
    const doc = getDoc();
    if (!doc || typeof doc.addEventListener !== 'function') return;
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
    doc.addEventListener('keydown', onInputActivity, true);
    doc.addEventListener('input', onInputActivity, true);
    doc.addEventListener('compositionstart', onInputActivity, true);
    doc.addEventListener('pointerdown', onDecisionInteraction, true);
    doc.addEventListener('change', onDecisionInteraction, true);
  }

  function startHeartbeatTimer() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(sendHeartbeat, state.heartbeatMs);
    heartbeatTimer?.unref?.();
  }

  function setConfig(nextConfig = {}) {
    if (nextConfig && typeof nextConfig === 'object') {
      if (nextConfig.customSelectors && typeof nextConfig.customSelectors === 'object') {
        state.customSelectors = { ...DEFAULT_SELECTORS, ...nextConfig.customSelectors };
      }
      const nextQuiescence = Number(nextConfig.quiescenceMs);
      if (Number.isFinite(nextQuiescence) && nextQuiescence >= 200) {
        state.quiescenceMs = nextQuiescence;
      }
      const nextHeartbeat = Number(nextConfig.heartbeatMs);
      if (Number.isFinite(nextHeartbeat) && nextHeartbeat >= 500 && nextHeartbeat !== state.heartbeatMs) {
        state.heartbeatMs = nextHeartbeat;
        if (!isTornDown) startHeartbeatTimer();
      }
    }
    return {
      customSelectors: state.customSelectors,
      quiescenceMs: state.quiescenceMs,
      heartbeatMs: state.heartbeatMs,
    };
  }

  function teardown() {
    if (isTornDown) return;
    isTornDown = true;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    clearTimeout(state.mutationTimer);
    state.mutationTimer = null;
    clearTimeout(state.quiescenceTimer);
    state.quiescenceTimer = null;
    clearTimeout(state.typingTimer);
    state.typingTimer = null;
    observer?.disconnect?.();
    observer = null;
    const doc = getDoc();
    if (doc && typeof doc.removeEventListener === 'function') {
      if (domReadyHandler) {
        doc.removeEventListener('DOMContentLoaded', domReadyHandler, false);
      }
      if (typingHandler) {
        doc.removeEventListener('keydown', typingHandler, true);
        doc.removeEventListener('input', typingHandler, true);
        doc.removeEventListener('compositionstart', typingHandler, true);
      }
      if (decisionInteractionHandler) {
        doc.removeEventListener('pointerdown', decisionInteractionHandler, true);
        doc.removeEventListener('change', decisionInteractionHandler, true);
      }
    }
    domReadyHandler = null;
    typingHandler = null;
    decisionInteractionHandler = null;
    state.pendingForceRecheck = false;
    state.pendingMentionBody = '';
    state.lastObservedRawTextContent = '';
    if (root.__AGY_GEMINI_BRIDGE__ === bridgeApi) {
      delete root.__AGY_GEMINI_BRIDGE__;
    }
    if (typeof window !== 'undefined' && window !== root && window.__AGY_GEMINI_BRIDGE__ === bridgeApi) {
      delete window.__AGY_GEMINI_BRIDGE__;
    }
  }

  let domReadyHandler = null;
  function attachDomObserver() {
    if (isTornDown || typeof root.MutationObserver !== 'function') return;
    const d = getDoc();
    const target = d?.documentElement || d;
    if (!target) return;
    observer?.disconnect?.();
    observer = new root.MutationObserver(() => {
      scheduleDomInspection();
    });
    try {
      observer.observe(target, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    } catch {
      observer = null;
    }
  }

  const bridgeApi = {
    version: BRIDGE_VERSION,
    pullSnapshot,
    actuateDecision,
    sendPrompt,
    setConfig,
    teardown,
    logic: {
      ORCHESTRATOR_MENTION,
      ORCHESTRATOR_MENTION_PREFIX,
      DEFAULT_SELECTORS,
      ensureOrchestratorMention,
      normalizeTextForMatch,
      fnv1aHash,
      extractGeminiChatId,
      buildGeminiChatUrl,
      extractConversationTitle,
      sanitizeConversationTitle,
      classifyAssistantTurn,
      detectDisconnectSignal,
      normalizeDecisionCard,
    },
  };

  root.__AGY_GEMINI_BRIDGE__ = bridgeApi;
  if (typeof window !== 'undefined' && window !== root) {
    window.__AGY_GEMINI_BRIDGE__ = bridgeApi;
  }

  bindTypingTrackers();
  attachDomObserver();
  const doc = getDoc();
  if (doc && !doc.documentElement && typeof doc.addEventListener === 'function') {
    domReadyHandler = () => {
      domReadyHandler = null;
      if (isTornDown) return;
      attachDomObserver();
      scheduleDomInspection();
    };
    doc.addEventListener('DOMContentLoaded', domReadyHandler, { once: true });
  }
  startHeartbeatTimer();

  const initialSnapshot = pullSnapshot();
  if (initialSnapshot.awaitingUserDecisionCard) {
    state.lastDecisionCardSignature = JSON.stringify({
      reason: initialSnapshot.decisionCardReason,
      card: initialSnapshot.decisionCard,
    });
  }
  if (initialSnapshot.conversationTitle) {
    state.lastConversationTitle = initialSnapshot.conversationTitle;
  }
  emitToDesktop('bridge_ready', {
    version: BRIDGE_VERSION,
    chatId: state.chatId,
    url: getLocationHref(),
    conversationTitle: initialSnapshot.conversationTitle || '',
    snapshot: initialSnapshot,
  });
})(globalThis);
