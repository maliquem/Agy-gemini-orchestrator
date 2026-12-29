(function (root) {
  const isSubframe = (function () {
    try {
      return Boolean(root.top && root.self && root.self !== root.top);
    } catch (_e) {
      return true;
    }
  })();
  let currentPathname = String(root.location?.pathname || '');
  if (!currentPathname && root.location?.href) {
    try {
      currentPathname = new URL(String(root.location.href)).pathname || '';
    } catch (_e) {
      currentPathname = '';
    }
  }
  if (isSubframe || currentPathname.startsWith('/_/')) {
    return;
  }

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
      'rich-textarea [contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'textarea[aria-label]',
      'div[contenteditable="true"]',
    ],
    sendButton: [
      'button[aria-label*="Enviar" i]',
      'button[aria-label*="Send" i]',
      'button.send-button',
      'button[data-test-id="send-button"]',
      'button[data-mat-icon-name="send"]',
      '.send-button-container button',
      'button[aria-label*="Submit" i]',
      'button[mattooltip*="Send" i]',
      'button[mattooltip*="Enviar" i]',
    ],
    stopButton: [
      'button[aria-label*="Interromper" i]',
      'button[aria-label*="Parar" i]',
      'button[aria-label*="Stop" i]',
      'button.stop-button',
      '[data-test-id="stop-button"]',
      'button[data-test-id*="stop" i]',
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
      'button[data-test-id*="retry" i]',
      'button[data-test-id*="regenerate" i]',
      'button[mattooltip*="Regenerate" i]',
      'button[mattooltip*="Tentar" i]',
    ],
    toolSpinner: [
      'extension-response-loading',
      '[data-test-id*="tool-loading" i]',
      '[data-test-id*="extension-loading" i]',
      'tool-call-indicator [aria-busy="true"]',
      'tool-call-indicator mat-progress-bar',
      'tool-call-indicator mat-spinner',
      'tool-call-indicator .loading-content-spinner',
      'bard-avatar.thinking',
      '.loading-content-spinner',
    ],
    thoughtBlock: [
      'model-thoughts',
      '[data-test-id*="thought" i]',
      '.thoughts-container',
      'expansion-panel.thought-panel',
    ],
    continueButton: [
      'button[aria-label*="Continue generating" i]',
      'button[aria-label*="Continuar gerando" i]',
      'button[data-test-id*="continue" i]',
    ],
    modelBadge: [
      '[data-test-id="bard-mode-menu-button"]',
      'bard-mode-switcher button',
      'model-picker button',
      '.logo-pill-label-container',
      'button[aria-label*="model" i]',
      'button[aria-label*="modelo" i]',
      '[data-test-id="gem-title"]',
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
    { phrase: 'algo deu errado', reason: 'gemini_generic_error', category: 'generation_error' },
    { phrase: 'something went wrong', reason: 'gemini_generic_error', category: 'generation_error' },
    { phrase: 'conexao foi perdida', reason: 'connection_lost', category: 'network_drop' },
    { phrase: 'perda de conexao', reason: 'connection_lost', category: 'network_drop' },
    { phrase: 'connection lost', reason: 'connection_lost', category: 'network_drop' },
    { phrase: 'network error', reason: 'network_error', category: 'network_drop' },
    { phrase: 'erro de rede', reason: 'network_error', category: 'network_drop' },
    { phrase: 'tempo limite', reason: 'timeout', category: 'network_drop' },
    { phrase: 'timed out', reason: 'timeout', category: 'network_drop' },
    { phrase: 'nao foi possivel concluir', reason: 'incomplete_stream', category: 'generation_error' },
    { phrase: 'ocorreu um erro', reason: 'gemini_generic_error', category: 'generation_error' },
    { phrase: 'tentar novamente', reason: 'retry_prompted', category: 'generation_error' },
    { phrase: 'try again', reason: 'retry_prompted', category: 'generation_error' },
    { phrase: 'unable to generate', reason: 'generation_failed', category: 'generation_error' },
    { phrase: 'nao foi possivel gerar', reason: 'generation_failed', category: 'generation_error' },
    { phrase: 'stream interrupted', reason: 'stream_interrupted', category: 'network_drop' },
  ];

  const ERROR_BANNER_RULES = [
    { phrase: 'reached your limit', reason: 'rate_limit_reached', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'atingiu seu limite', reason: 'rate_limit_reached', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'limite atingido', reason: 'rate_limit_reached', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'too many requests', reason: 'rate_limit_too_many_requests', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'muitas solicitacoes', reason: 'rate_limit_too_many_requests', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'high demand', reason: 'rate_limit_high_demand', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'alta demanda', reason: 'rate_limit_high_demand', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'temporarily unavailable', reason: 'rate_limit_unavailable', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'temporariamente indisponivel', reason: 'rate_limit_unavailable', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'try again later', reason: 'rate_limit_try_later', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'tente novamente mais tarde', reason: 'rate_limit_try_later', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'rate limit', reason: 'rate_limit_reached', category: 'rate_limit', retryable: true, backoffMs: 60000 },
    { phrase: 'quota exceeded', reason: 'rate_limit_quota', category: 'rate_limit', retryable: true, backoffMs: 60000 },

    { phrase: 'session expired', reason: 'auth_session_expired', category: 'auth_expired', retryable: false, backoffMs: 0 },
    { phrase: 'sessao expirada', reason: 'auth_session_expired', category: 'auth_expired', retryable: false, backoffMs: 0 },
    { phrase: 'sign in again', reason: 'auth_sign_in_required', category: 'auth_expired', retryable: false, backoffMs: 0 },
    { phrase: 'faca login novamente', reason: 'auth_sign_in_required', category: 'auth_expired', retryable: false, backoffMs: 0 },
    { phrase: 'reload the page', reason: 'auth_reload_required', category: 'auth_expired', retryable: false, backoffMs: 0 },
    { phrase: 'recarregue a pagina', reason: 'auth_reload_required', category: 'auth_expired', retryable: false, backoffMs: 0 },

    { phrase: "couldn't connect", reason: 'mcp_connect_failed', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'could not connect', reason: 'mcp_connect_failed', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'nao foi possivel conectar', reason: 'mcp_connect_failed', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'extension is unavailable', reason: 'mcp_extension_unavailable', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'extensao indisponivel', reason: 'mcp_extension_unavailable', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'unable to access', reason: 'mcp_unable_to_access', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'nao conseguiu acessar', reason: 'mcp_unable_to_access', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'failed to call', reason: 'mcp_tool_call_failed', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'erro ao chamar ferramenta', reason: 'mcp_tool_call_failed', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'tool failed', reason: 'mcp_tool_call_failed', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'connector offline', reason: 'mcp_connector_error', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'connector unavailable', reason: 'mcp_connector_error', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'connector error', reason: 'mcp_connector_error', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'connector disconnected', reason: 'mcp_connector_error', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'mcp connector failed', reason: 'mcp_connector_error', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'erro no conector', reason: 'mcp_connector_error', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
    { phrase: 'conector indisponivel', reason: 'mcp_connector_error', category: 'mcp_disconnected', retryable: true, backoffMs: 5000 },
  ];

  const STANDALONE_ERROR_TURN_PATTERNS = [
    {
      re: /^(?:you(?:'ve| have) reached your limit|voce atingiu seu limite|too many requests|muitas solicitacoes|quota exceeded|rate limit(?:\s+(?:exceeded|reached))?)(?:[.!:\s]|$)/i,
      reason: 'rate_limit_reached',
      category: 'rate_limit',
      retryable: true,
      backoffMs: 60000,
    },
    {
      re: /^(?:high demand|temporarily unavailable|temporariamente indisponivel)[^.!?]{0,80}(?:[.!]|$)/i,
      reason: 'rate_limit_unavailable',
      category: 'rate_limit',
      retryable: true,
      backoffMs: 60000,
    },
    {
      re: /^(?:your session(?: has)? expired|session expired|sessao expirada|please sign in again|faca login novamente|reload the page|recarregue a pagina)(?:[.!:\s]|$)/i,
      reason: 'auth_session_expired',
      category: 'auth_expired',
      retryable: false,
      backoffMs: 0,
    },
    {
      re: /^(?:couldn't connect|could not connect|nao foi possivel conectar|extension is unavailable|extensao indisponivel|unable to access|nao conseguiu acessar|failed to call|erro ao chamar ferramenta|connector (?:offline|unavailable|error|disconnected))(?:[.!:\s]|$)/i,
      reason: 'mcp_connect_failed',
      category: 'mcp_disconnected',
      retryable: true,
      backoffMs: 5000,
    },
    {
      re: /^(?:something went wrong|algo deu errado|ocorreu um erro|connection lost|a conexao foi perdida|perda de conexao|network error|erro de rede|unable to generate|nao foi possivel gerar|stream interrupted)(?:[.!:\s]|$)/i,
      reason: 'gemini_generic_error',
      category: 'generation_error',
      retryable: true,
      backoffMs: 5000,
    },
  ];

  function classifyErrorBanner({
    bannerText = '',
    alertText = '',
    retryButtonLabel = '',
    lastTurnText = '',
  } = {}) {
    const retryButtonAvailable = Boolean(String(retryButtonLabel || '').trim());
    const domSources = [
      ['banner', bannerText],
      ['alert', alertText],
      ['retryButton', retryButtonLabel],
    ];
    for (const [source, rawVal] of domSources) {
      const trimmed = String(rawVal || '').trim();
      const norm = normalizeTextForMatch(trimmed);
      if (!norm) continue;
      for (const pat of ERROR_BANNER_RULES) {
        if (norm.includes(pat.phrase)) {
          return {
            detected: true,
            category: pat.category,
            reason: pat.reason,
            matchedPhrase: pat.phrase,
            source,
            retryable: pat.retryable,
            retryButtonAvailable,
            suggestedBackoffMs: pat.backoffMs,
            excerpt: trimmed.slice(0, 220),
          };
        }
      }
      for (const pat of DISCONNECT_PATTERNS) {
        if (norm.includes(pat.phrase)) {
          return {
            detected: true,
            category: pat.category,
            reason: pat.reason,
            matchedPhrase: pat.phrase,
            source,
            retryable: true,
            retryButtonAvailable,
            suggestedBackoffMs: 5000,
            excerpt: trimmed.slice(0, 220),
          };
        }
      }
    }

    const trimmedTurn = String(lastTurnText || '').trim();
    if (trimmedTurn && trimmedTurn.length < 260) {
      const normTurn = normalizeTextForMatch(trimmedTurn);
      for (const pat of STANDALONE_ERROR_TURN_PATTERNS) {
        const m = normTurn.match(pat.re);
        if (m) {
          return {
            detected: true,
            category: pat.category,
            reason: pat.reason,
            matchedPhrase: m[0].trim().slice(0, 80),
            source: 'lastTurn',
            retryable: pat.retryable,
            retryButtonAvailable,
            suggestedBackoffMs: pat.backoffMs,
            excerpt: trimmedTurn.slice(0, 220),
          };
        }
      }
    }

    return {
      detected: false,
      category: null,
      reason: null,
      matchedPhrase: null,
      source: null,
      retryable: false,
      retryButtonAvailable,
      suggestedBackoffMs: 0,
      excerpt: '',
    };
  }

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

  const MCP_TOOL_FAILURE_PROSE_RE =
    /(?:nao tenho acesso a|nao consegui acessar|nao consigo acessar|cannot access|don't have access to|do not have access to|unable to connect to|failed to invoke|failed to call|ferramenta indisponivel|connector unavailable|extensao indisponivel).{0,80}(?:agy|orchestrator|mcp|tool|ferramenta|poll_cycle|start_cycle|connector)/i;

  function detectMcpToolFailure(baseText = '', errorBanner = null) {
    if (errorBanner?.detected && errorBanner.category === 'mcp_disconnected') {
      return {
        detected: true,
        reason: errorBanner.reason || 'mcp_error_banner',
        matchedPhrase: errorBanner.matchedPhrase || 'mcp_disconnected',
      };
    }
    const norm = normalizeTextForMatch(baseText);
    if (!norm) {
      return { detected: false, reason: null, matchedPhrase: null };
    }
    const m = norm.match(MCP_TOOL_FAILURE_PROSE_RE);
    if (m) {
      return {
        detected: true,
        reason: 'mcp_tool_failure_prose',
        matchedPhrase: m[0].slice(0, 80),
      };
    }
    return { detected: false, reason: null, matchedPhrase: null };
  }

  const EXPLICIT_QUESTION_TAG_RE = /\[agy_(?:question|wait_decision|awaiting_decision)\]/i;
  const EXPLICIT_WAIT_TAG_RE = /\[agy_(?:wait_decision|awaiting_decision)\]/i;
  const BULLET_OR_NUMBERED_LINE_RE = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/;

  const RHETORICAL_HEADER_PATTERNS = [
    /^(?:#{1,6}\s*)?por\s+que(?:\s+isso)?\s+(?:acontece|ocorreu|falhou|funciona|importa|e\s+necessario|mudou)\??$/i,
    /^(?:#{1,6}\s*)?como(?:\s+isso)?\s+funciona\??$/i,
    /^(?:#{1,6}\s*)?o\s+que(?:\s+isso)?\s+(?:significa|e|faz|muda|acontece|quer\s+dizer)\??$/i,
    /^(?:#{1,6}\s*)?qual(?:\s+e)?\s+a\s+diferenca\??$/i,
    /^(?:#{1,6}\s*)?(?:quando\s+usar|onde\s+fica|vale\s+a\s+pena|e\s+agora|mas\s+por\s+que)\??$/i,
    /^(?:#{1,6}\s*)?why\s+(?:does\s+this|did\s+this|is\s+this|does\s+it|did\s+it|do\s+we)\s+(?:happen|occur|fail|matter|work|exist|change)\??$/i,
    /^(?:#{1,6}\s*)?how\s+(?:does\s+(?:this|it)\s+work|it\s+works)\??$/i,
    /^(?:#{1,6}\s*)?what\s+(?:does\s+(?:this|that|it)\s+mean|is\s+(?:this|that)|happened|changed|is\s+the\s+difference)\??$/i,
    /^(?:#{1,6}\s*)?what'?s\s+the\s+difference\??$/i,
    /^(?:#{1,6}\s*)?(?:when\s+to\s+use|what\s+next|why\s+now)\??$/i,
  ];

  const COURTESY_SIGNOFF_PATTERNS = [
    /\bprecisa\s+de\s+mais\s+alguma\s+coisa\b/i,
    /\bposso\s+(?:te\s+)?ajudar\s+(?:em|com)\s+(?:mais\s+)?alguma\s+coisa\b/i,
    /\bposso\s+ajudar\s+em\s+algo\s+mais\b/i,
    /\bem\s+que\s+mais\s+posso\s+ajudar\b/i,
    /^(?:e\s+)?(?:mais\s+)?algo\s+mais\??$/i,
    /^(?:mais\s+)?alguma\s+(?:coisa|duvida|pergunta)\??$/i,
    /\b(?:tem|ficou|restou)\s+alguma\s+duvida\b/i,
    /\b(?:deseja|quer|gostaria\s+de)\s+mais\s+alguma\s+coisa\b/i,
    /\bse\s+precisar\s+de\s+(?:mais\s+)?(?:ajuda|alguma\s+coisa|algo)\b/i,
    /\bqualquer\s+duvida\b/i,
    /\bme\s+avise\s+se\s+precisar\b/i,
    /\banything\s+else\s+(?:i\s+can\s+help(?:\s+you)?\s+with|you\s+need)\b/i,
    /\bis\s+there\s+anything\s+else\b/i,
    /\bcan\s+i\s+help(?:\s+you)?\s+with\s+anything\s+else\b/i,
    /\bhow\s+else\s+can\s+i\s+help\b/i,
    /\blet\s+me\s+know\s+if\s+you\s+(?:need\s+anything\s+else|have\s+any(?:\s+other)?\s+questions)\b/i,
    /\b(?:do\s+you\s+have\s+)?any(?:\s+other)?\s+questions\b/i,
    /^(?:need\s+)?anything\s+else\??$/i,
    /\bfeel\s+free\s+to\s+ask\b/i,
  ];

  const CLARIFICATION_RULES = [
    {
      rule: 'clarification_pt_could_confirm',
      re: /\b(?:pod(?:e|eria)|me)\s+(?:me\s+)?(?:confirmar|confirme|informar|informe|esclarecer|esclareca|enviar|dizer|especificar|detalhar|compartilhar)\b/i,
    },
    {
      rule: 'clarification_pt_before_proceed',
      re: /\bantes\s+de\s+(?:prosseguir|continuar|aplicar|avancar|seguir|executar|alterar|commitar)\b(?=[\s\S]*(?:\?|\b(?:preciso|confirme|informe|esclareca|envie|indique|diga|qual|quais|como|onde|quando)\b))/i,
    },
    {
      rule: 'clarification_pt_need_info',
      re: /\bpreciso\s+(?:saber|confirmar|entender|que\s+(?:voce\s+)?(?:confirme|informe|envie|esclareca|diga))\b/i,
    },
    {
      rule: 'clarification_pt_which_prefer',
      re: /\bqua(?:l|is)\s+(?:(?:das?|dos?|dessas?|destas?|desses?|destes?)\s+)?(?:opco(?:es)?|opcao|alternativas?|abordagens?|abordagem|caminhos?|estrategias?|modelos?|formatos?|arquiteturas?|voce)?[^.!?\n]{0,100}\b(?:prefere|escolhe|deseja|quer|gostaria|devo\s+usar|devemos\s+usar)\b[^.!?\n]{0,40}\?/i,
    },
    {
      rule: 'clarification_pt_how_proceed',
      re: /\bcomo\s+(?:voce\s+)?(?:prefere|quer|deseja)\s+(?:proceder|prosseguir|seguir|continuar|fazer|resolver|estruturar|configurar)\b/i,
    },
    {
      rule: 'clarification_pt_which_what',
      re: /\bqua(?:l|is)\s+(?:e|o|a|os|as|sao|seria|deve|devemos)\b[^.!?\n]{0,140}\?/i,
    },
    {
      rule: 'clarification_en_could_clarify',
      re: /\b(?:could|can|would)\s+you\s+(?:please\s+)?(?:clarify|confirm|provide|share|specify|tell\s+me|let\s+me\s+know|send)\b/i,
    },
    {
      rule: 'clarification_en_before_proceed',
      re: /\bbefore\s+(?:i|we)\s+(?:proceed|continue|apply|make\s+changes)\b(?=[\s\S]*(?:\?|\b(?:need|clarify|confirm|provide|share|specify|which|what|let\s+me\s+know|tell\s+me)\b))/i,
    },
    {
      rule: 'clarification_en_which_prefer',
      re: /\bwhich\s+(?:of\s+(?:these|the)\s+)?(?:option|options|one|alternative|alternatives|approach|approaches|path|paths|model|models|format|formats)?[^.!?\n]{0,80}\b(?:do\s+you|would\s+you)\s+prefer\b/i,
    },
    {
      rule: 'clarification_en_how_proceed',
      re: /\bhow\s+would\s+you\s+like\s+(?:me\s+)?to\s+(?:proceed|continue|handle|approach|structure)\b/i,
    },
    {
      rule: 'clarification_en_which_should_i',
      re: /\bwhich\b[^.!?\n]{1,120}\b(?:should|do\s+you\s+want\s+me\s+to|shall)\s+(?:i|we)\b/i,
    },
    {
      rule: 'clarification_en_need_info',
      re: /\b(?:i\s+need\s+to\s+know|need\s+you\s+to\s+(?:clarify|confirm|provide|specify)|please\s+(?:clarify|confirm|provide|specify|let\s+me\s+know))\b/i,
    },
  ];

  const CONFIRMATION_RULES = [
    {
      rule: 'confirmation_pt_may_i',
      re: /\b(?:posso|podemos)\s+(?:apagar|remover|deletar|excluir|alterar|modificar|aplicar|commitar|fazer\s+commit|continuar|prosseguir|seguir|avancar|ir\s+adiante|fazer\s+isso|comecar|iniciar|testar|instalar|atualizar|abrir|executar|rodar|sobrescrever|substituir|criar|enviar|publicar|mesclar|mergear)\b[^.!?]{0,160}\?/i,
    },
    {
      rule: 'confirmation_pt_want_me_to',
      re: /\b(?:deseja|quer|gostaria)\s+(?:que\s+(?:eu|a\s+gente)|prosseguir|continuar|avancar|executar|aplicar|seguir)\b[^.!?]{0,160}\?/i,
    },
    {
      rule: 'confirmation_pt_do_you_confirm',
      re: /\b(?:voce\s+)?confirma\b[^.!?]{0,140}\?/i,
    },
    {
      rule: 'confirmation_pt_should_i',
      re: /\bdevo\s+(?:usar|manter|remover|apagar|alterar|aplicar|continuar|prosseguir|seguir|avancar|iniciar|comecar|ignorar|substituir|criar|rodar|executar)\b[^.!?]{0,140}\?/i,
    },
    {
      rule: 'confirmation_pt_prefer_that',
      re: /\b(?:voce\s+)?prefere\s+(?:que|[^\n.!?]{1,120}\bou\b)[^.!?]{0,80}\?/i,
    },
    {
      rule: 'confirmation_pt_ok_if_i',
      re: /\btudo\s+bem\s+se\s+(?:eu|a\s+gente)\b[^.!?]{1,140}\?/i,
    },
    {
      rule: 'confirmation_en_should_i',
      re: /\bshould\s+(?:i|we)\s+(?:delete|remove|apply|use|keep|update|modify|overwrite|commit|proceed|continue|run|execute|install|create|replace|start|begin)\b[^.!?]{0,140}\?/i,
    },
    {
      rule: 'confirmation_en_do_you_want',
      re: /\bdo\s+you\s+(?:want\s+(?:me|us)\s+to|prefer\b)[^.!?]{1,160}\?/i,
    },
    {
      rule: 'confirmation_en_would_you_like',
      re: /\bwould\s+you\s+like\s+(?:me|us)\s+to\b[^.!?]{1,160}\?/i,
    },
    {
      rule: 'confirmation_en_can_i',
      re: /\b(?:can|may)\s+i\s+(?:go\s+ahead|proceed|continue|delete|remove|apply|run|execute|install|commit|overwrite|start)\b[^.!?]{0,140}\?/i,
    },
    {
      rule: 'confirmation_en_ok_to_proceed',
      re: /\b(?:(?:is\s+it\s+)?(?:ok|okay)\s+(?:to\s+proceed|if\s+i)|ready\s+for\s+me\s+to)\b[^.!?]{0,140}\?/i,
    },
    {
      rule: 'confirmation_en_shall_i',
      re: /\bshall\s+(?:i|we)\b[^.!?]{1,160}\?/i,
    },
  ];

  const BRIEF_RESPONSE_NUDGE_RE =
    /^(?:(?:por\s+favor[,\s]+)?(?:responda|me\s+diga|informe|indique|escolha|selecione|aguardo\s+(?:a\s+)?sua\s+(?:resposta|confirmacao|escolha|decisao)|aguardando\s+(?:a\s+)?sua\s+(?:resposta|confirmacao|escolha|decisao)|please\s+reply|reply\s+with|tell\s+me|let\s+me\s+know|waiting\s+for\s+your\s+(?:reply|response|answer|confirmation|choice|decision)|awaiting\s+your\s+(?:reply|response|answer|confirmation))[^!?]{0,90}\.?)$/i;

  function stripExplicitQuestionTags(text) {
    return String(text || '')
      .replace(/\[agy_(?:question|wait_decision|awaiting_decision)\]/gi, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function stripNoiseForQuestionDetection(rawText) {
    let s = String(rawText || '').replace(/\r\n/g, '\n');
    if (!s.trim()) return '';
    // Strip fenced code blocks (closed and unclosed trailing fences)
    s = s.replace(/```[\s\S]*?```/g, '\n').replace(/```[\s\S]*$/g, '\n');
    // Strip inline code spans
    s = s.replace(/`[^`\n]*`/g, ' ');
    // Strip URLs while keeping trailing sentence punctuation outside the URL
    s = s.replace(/https?:\/\/[^\s<>()[\]"'`]+?(?=[.,;:!?]*(?:[\s)>\]"'`]|$))/gi, '');
    // Strip markdown blockquotes
    s = s.replace(/^\s*>.*$/gm, '');

    // Strip unified diff lines block-by-block so markdown "- " bullet lists are preserved
    const blocks = s.split(/\n{2,}/);
    const cleanedBlocks = [];
    for (const block of blocks) {
      const lines = block.split('\n');
      const hasDiffMarkers = lines.some((line) =>
        /^(?:diff --git\s|index\s+[0-9a-f]+\.\.[0-9a-f]+|---\s+[ab]\/|\+\+\+\s+[ab]\/|@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@|\+(?!\+).*$)/.test(
          line,
        ),
      );
      const kept = lines.filter((line) => {
        if (
          /^(?:diff --git\s|index\s+[0-9a-f]+\.\.[0-9a-f]+|---\s+[ab]\/|\+\+\+\s+[ab]\/|@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@)/.test(
            line,
          )
        ) {
          return false;
        }
        if (/^\+(?!\+).*$/.test(line)) return false;
        if (/^-(?!-).*$/.test(line)) {
          if (/^-\s+/.test(line) && !hasDiffMarkers) return true;
          return false;
        }
        return true;
      });
      const joined = kept.map((l) => l.replace(/[ \t]+$/g, '')).join('\n').trim();
      if (joined) cleanedBlocks.push(joined);
    }
    return cleanedBlocks.join('\n\n').trim();
  }

  function isRhetoricalOrCourtesySentence(sentence) {
    const clean = String(sentence || '')
      .replace(/^\s*(?:#{1,6}\s*|[-*•]\s*|\d+[.)]\s*)/, '')
      .replace(/[*_~]+/g, '')
      .trim();
    const norm = normalizeTextForMatch(clean);
    if (!norm) return true;
    if (RHETORICAL_HEADER_PATTERNS.some((re) => re.test(norm))) return true;
    if (COURTESY_SIGNOFF_PATTERNS.some((re) => re.test(norm))) return true;
    return false;
  }

  function isBulletOrNumberedListBlock(blockText) {
    const lines = String(blockText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.length > 0 && lines.every((l) => BULLET_OR_NUMBERED_LINE_RE.test(l));
  }

  function matchesClarificationOrConfirmation(normText) {
    if (!normText) return false;
    return (
      CLARIFICATION_RULES.some((r) => r.re.test(normText)) ||
      CONFIRMATION_RULES.some((r) => r.re.test(normText))
    );
  }

  function trimExcerptToMax(text, maxLen = 320) {
    const s = String(text || '').trim();
    if (s.length <= maxLen) return s;
    return `${s.slice(0, maxLen - 3).trimEnd()}...`;
  }

  function extractQuestionExcerpt(cleanedTail) {
    const cleaned = stripExplicitQuestionTags(cleanedTail);
    if (!cleaned) return '';
    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return '';

    let listStart = lines.length;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (BULLET_OR_NUMBERED_LINE_RE.test(lines[i])) {
        listStart = i;
      } else {
        break;
      }
    }
    if (listStart < lines.length) {
      const trailingList = lines.slice(listStart);
      const questionBullets = trailingList.filter((line) => {
        const inner = line.replace(BULLET_OR_NUMBERED_LINE_RE, '$1').trim();
        return inner.endsWith('?') && !isRhetoricalOrCourtesySentence(inner);
      });
      if (questionBullets.length > 0) {
        return trimExcerptToMax(questionBullets.slice(-3).join('\n'), 320);
      }
    }

    let targetLineIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes('?') && !isRhetoricalOrCourtesySentence(lines[i])) {
        targetLineIdx = i;
        break;
      }
    }
    if (targetLineIdx === -1) {
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!isRhetoricalOrCourtesySentence(lines[i])) {
          targetLineIdx = i;
          break;
        }
      }
    }
    if (targetLineIdx === -1) targetLineIdx = lines.length - 1;

    const targetLine = lines[targetLineIdx];
    const sentences = targetLine
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    let chosenSentence = '';
    for (let i = sentences.length - 1; i >= 0; i--) {
      if (sentences[i].includes('?') && !isRhetoricalOrCourtesySentence(sentences[i])) {
        chosenSentence = sentences[i];
        break;
      }
    }
    if (!chosenSentence) {
      for (let i = sentences.length - 1; i >= 0; i--) {
        if (!isRhetoricalOrCourtesySentence(sentences[i])) {
          chosenSentence = sentences[i];
          break;
        }
      }
    }
    if (!chosenSentence) chosenSentence = targetLine;

    if (targetLineIdx > 0 && /:\s*$/.test(lines[targetLineIdx - 1])) {
      return trimExcerptToMax(`${lines[targetLineIdx - 1]}\n${chosenSentence}`, 320);
    }
    return trimExcerptToMax(chosenSentence, 320);
  }

  function stripTrailingRhetoricalAndCourtesy(text) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const keptLines = [];
    for (const line of lines) {
      if (BULLET_OR_NUMBERED_LINE_RE.test(line)) {
        const inner = line.replace(BULLET_OR_NUMBERED_LINE_RE, '$1').trim();
        if (inner.endsWith('?') && isRhetoricalOrCourtesySentence(inner)) continue;
        keptLines.push(line);
        continue;
      }
      const sentences = line
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const keptSentences = sentences.filter((s) => !isRhetoricalOrCourtesySentence(s));
      if (keptSentences.length > 0) {
        keptLines.push(keptSentences.join(' '));
      }
    }
    return keptLines.join('\n').trim();
  }

  function detectAssistantQuestion(
    baseText,
    { classification = undefined, hasDecisionCard = false, decisionCard = null, latestTurnRole = 'assistant' } = {},
  ) {
    if (latestTurnRole !== 'assistant') {
      return null;
    }
    if (hasDecisionCard) {
      const cardQuestion = String(decisionCard?.questionText || decisionCard?.promptExcerpt || '').trim();
      return {
        kind: 'decision_card',
        questionText: cardQuestion,
        confidence: 'high',
        matchedRule: String(decisionCard?.reason || '').trim() || 'dom_decision_card',
      };
    }

    const raw = String(baseText || '').trim();
    if (!raw) return null;

    const effectiveClassification =
      classification !== undefined && classification !== null
        ? classification
        : classifyAssistantTurn(raw, { hasDecisionCard: false });

    if (
      effectiveClassification?.kind === 'ALL_COMPLETE' ||
      effectiveClassification?.matchedRule === 'no_handoff_tag'
    ) {
      return null;
    }

    const strippedFull = stripNoiseForQuestionDetection(raw);
    if (!strippedFull) return null;

    const explicitTagMatch = strippedFull.match(EXPLICIT_QUESTION_TAG_RE);
    const hasExplicitTag = Boolean(explicitTagMatch);

    if (effectiveClassification?.kind === 'PHASE_HANDOFF' && !hasExplicitTag) {
      return null;
    }

    const allParagraphs = strippedFull
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (allParagraphs.length === 0) return null;

    if (hasExplicitTag || effectiveClassification?.kind === 'WAITING_USER_DECISION') {
      let sourceBlock = '';
      if (hasExplicitTag) {
        const taggedIdx = allParagraphs.findIndex((p) => EXPLICIT_QUESTION_TAG_RE.test(p));
        if (taggedIdx !== -1) {
          sourceBlock = allParagraphs.slice(taggedIdx, taggedIdx + 2).join('\n\n');
        }
      }
      if (!sourceBlock) {
        const tailJoined = allParagraphs.slice(-2).join('\n\n');
        sourceBlock = tailJoined.length > 700 ? tailJoined.slice(-700).trim() : tailJoined;
      }
      const excerpt =
        extractQuestionExcerpt(sourceBlock) ||
        stripExplicitQuestionTags(sourceBlock) ||
        'Aguardando decisão do usuário.';
      const matchedRule = hasExplicitTag
        ? EXPLICIT_WAIT_TAG_RE.test(strippedFull)
          ? 'explicit_wait_decision_tag'
          : 'explicit_question_tag'
        : effectiveClassification?.matchedRule || 'waiting_user_decision';
      return {
        kind: 'decision_prompt',
        questionText: trimExcerptToMax(excerpt, 320),
        confidence: 'high',
        matchedRule,
      };
    }

    let tailParagraphs = allParagraphs.slice(-2);
    let tailText = tailParagraphs.join('\n\n');
    if (tailText.length > 700) {
      tailText = tailText.slice(-700).trim();
      tailParagraphs = tailText
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter(Boolean);
    }
    if (tailParagraphs.length === 0) return null;

    let activeParagraphs = tailParagraphs;
    if (tailParagraphs.length >= 2) {
      const lastPara = tailParagraphs[tailParagraphs.length - 1];
      const normLast = normalizeTextForMatch(lastPara);
      const lastHasQuestionOrRequest =
        lastPara.includes('?') ||
        matchesClarificationOrConfirmation(normLast) ||
        isBulletOrNumberedListBlock(lastPara) ||
        BRIEF_RESPONSE_NUDGE_RE.test(normLast);
      if (!lastHasQuestionOrRequest) {
        activeParagraphs = [lastPara];
      }
    }

    const activeText = activeParagraphs.join('\n\n').trim();
    if (!activeText) return null;

    if (activeText.includes('?') && !/\?\s*$/.test(activeText)) {
      const afterLastQ = activeText.slice(activeText.lastIndexOf('?') + 1).trim();
      const afterLines = afterLastQ
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const allAfterBulletsOrNudge =
        afterLines.length > 0 &&
        afterLines.every(
          (ln) =>
            BULLET_OR_NUMBERED_LINE_RE.test(ln) ||
            BRIEF_RESPONSE_NUDGE_RE.test(normalizeTextForMatch(ln)),
        );
      if (
        afterLastQ &&
        !isBulletOrNumberedListBlock(afterLastQ) &&
        !allAfterBulletsOrNudge &&
        !/^\([^)]{1,40}\)\.?$/.test(afterLastQ) &&
        !matchesClarificationOrConfirmation(normalizeTextForMatch(afterLastQ))
      ) {
        return null;
      }
    }

    const candidateText = stripTrailingRhetoricalAndCourtesy(activeText);
    if (!candidateText) return null;

    const normCandidate = normalizeTextForMatch(candidateText);

    for (const { rule, re } of CLARIFICATION_RULES) {
      if (re.test(normCandidate)) {
        const questionText = extractQuestionExcerpt(candidateText) || trimExcerptToMax(candidateText, 320);
        return {
          kind: 'clarification',
          questionText,
          confidence: 'high',
          matchedRule: rule,
        };
      }
    }

    for (const { rule, re } of CONFIRMATION_RULES) {
      if (re.test(normCandidate)) {
        const questionText = extractQuestionExcerpt(candidateText) || trimExcerptToMax(candidateText, 320);
        return {
          kind: 'confirmation',
          questionText,
          confidence: 'high',
          matchedRule: rule,
        };
      }
    }

    const candidateLines = candidateText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (candidateLines.length === 0) return null;

    let listStart = candidateLines.length;
    for (let i = candidateLines.length - 1; i >= 0; i--) {
      if (BULLET_OR_NUMBERED_LINE_RE.test(candidateLines[i])) {
        listStart = i;
      } else {
        break;
      }
    }
    if (listStart < candidateLines.length) {
      const trailingList = candidateLines.slice(listStart);
      const hasQuestionBullet = trailingList.some((line) => {
        const inner = line.replace(BULLET_OR_NUMBERED_LINE_RE, '$1').trim();
        const words = inner.split(/\s+/).filter(Boolean);
        return inner.endsWith('?') && inner.length >= 8 && words.length >= 2 && !isRhetoricalOrCourtesySentence(inner);
      });
      if (hasQuestionBullet) {
        return {
          kind: 'direct_question',
          questionText: extractQuestionExcerpt(candidateText),
          confidence: 'medium',
          matchedRule: 'trailing_question_list',
        };
      }
    }

    const proseLines = listStart < candidateLines.length ? candidateLines.slice(0, listStart) : candidateLines;
    if (proseLines.length > 0) {
      const lastProseLine = proseLines[proseLines.length - 1];
      const sentences = lastProseLine
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const finalSentence = sentences.length > 0 ? sentences[sentences.length - 1] : '';
      const words = finalSentence.split(/\s+/).filter(Boolean);
      if (
        finalSentence.endsWith('?') &&
        finalSentence.length >= 12 &&
        finalSentence.length <= 360 &&
        words.length >= 3 &&
        !isRhetoricalOrCourtesySentence(finalSentence)
      ) {
        return {
          kind: 'direct_question',
          questionText: extractQuestionExcerpt(candidateText),
          confidence: 'medium',
          matchedRule: 'trailing_direct_question',
        };
      }
    }

    return null;
  }

  // --- Permission / Tool-Authorization Detection (Pure Core) ---
  const PERM_STRONG_ALLOW_RE =
    /^(?:allow|allow once|always allow|allow always|allow for this (?:chat|conversation)|allow access|grant|grant access|grant permission|authorize|approve|permitir|permitir uma vez|permitir sempre|sempre permitir|permitir neste chat|permitir nesta conversa|permitir acesso|conceder|conceder acesso|conceder permissao|autorizar|aprovar)$/i;
  const PERM_CONDITIONAL_ALLOW_RE =
    /^(?:confirm|confirmar|accept|aceitar|run|run code|execute|executar|executar codigo|continue|continuar|proceed|prosseguir|ok,? allow|ok,? permit)$/i;
  const PERM_DENY_RE =
    /^(?:deny|don'?t allow|do not allow|decline|reject|block|cancel|not now|dismiss|negar|nao permitir|recusar|rejeitar|bloquear|cancelar|agora nao|dispensar)$/i;
  const PERM_EXCLUDE_BTN_RE =
    /^(?:copiar|copy|gostei|like|dislike|compartilhar|share|ouvir|listen|mais|more|editar|edit|regenerar|regenerate|tentar novamente|try again|continuar gerando|continue generating|nova conversa|new chat|novo chat|fechar|close|enviar|send|salvar|save|stop|parar|interromper)\b/i;
  const PERM_NOISE_TEXT_RE =
    /\b(?:cookie|cookies|privacy policy|politica de privacidade|terms of service|termos de servico|rate this response|avaliar resposta|send feedback|enviar feedback|keyboard shortcuts|atalhos de teclado|upgrade to gemini|gemini advanced|google one|subscribe now|assinar agora|manage cookies|gerenciar cookies|accept all cookies|aceitar todos os cookies|rejeitar todos)\b/i;
  const PERM_CONTEXT_CUE_RE =
    /\b(?:permission|permissions|permissao|permissoes|authorize|authorization|autorizar|autorizacao|approve|approval|aprovar|aprovacao|access|acesso|acessar|allow\s+(?:gemini|this|the|access|tool|extension|app|mcp)|permitir\s+(?:que|este|esta|o|a|acesso)|wants?\s+to\s+(?:use|access|run|execute|connect|call)|would\s+like\s+to\s+(?:use|access|run|execute|connect|call)|quer\s+(?:usar|acessar|executar|conectar|chamar)|deseja\s+(?:usar|acessar|executar|conectar|chamar|continuar|confirmar)|confirm\s+(?:this|the|that|running|executing|tool|action|access)|confirmar\s+(?:esta|este|que|a\s+execucao|o\s+acesso)|run\s+this\s+(?:code|command|tool|action|extension)|execute\s+(?:this|the)\s+(?:code|command|tool|action)|executar\s+(?:este|esta|o|a)\s+(?:codigo|comando|ferramenta|acao|extensao)|connected\s+app|aplicativo\s+conectado|app\s+conectado|workspace|google\s+drive|gmail|calendar|agenda|mcp|oauth|tool\s+call|chamar\s+ferramenta|ferramenta|extension|extensao|grant\s+(?:access|permission)|conceder\s+(?:acesso|permissao)|trust\s+this|confiar\s+neste|action\s+required|acao\s+necessaria)\b/i;

  function evaluatePermissionCandidate({ text = '', buttonLabels = [], source = 'inline_confirmation' } = {}) {
    const rawText = String(text || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const normText = normalizeTextForMatch(rawText);
    if (normText && PERM_NOISE_TEXT_RE.test(normText)) {
      return null;
    }

    const seenBtns = new Set();
    const actionButtons = [];
    const strongAllow = [];
    const condAllow = [];
    const denyBtns = [];
    for (const rawLbl of Array.isArray(buttonLabels) ? buttonLabels : []) {
      const clean = String(rawLbl || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 64);
      const norm = normalizeTextForMatch(clean);
      if (!norm || norm.length > 48 || seenBtns.has(norm) || PERM_EXCLUDE_BTN_RE.test(norm)) {
        continue;
      }
      seenBtns.add(norm);
      const isStrong = PERM_STRONG_ALLOW_RE.test(norm);
      const isCond = !isStrong && PERM_CONDITIONAL_ALLOW_RE.test(norm);
      const isDeny = !isStrong && !isCond && PERM_DENY_RE.test(norm);
      if (isStrong) {
        strongAllow.push(clean);
        actionButtons.push(clean);
      } else if (isCond) {
        condAllow.push(clean);
        actionButtons.push(clean);
      } else if (isDeny) {
        denyBtns.push(clean);
        actionButtons.push(clean);
      }
    }

    const hasStrong = strongAllow.length > 0;
    const hasCond = condAllow.length > 0;
    const hasDeny = denyBtns.length > 0;
    const hasContextCue = Boolean(normText && PERM_CONTEXT_CUE_RE.test(normText));

    let matchedRule = null;
    if (source === 'dialog' || source === 'permission_card') {
      if (hasStrong) {
        matchedRule = `${source}_strong_allow`;
      } else if (hasCond && (hasDeny || hasContextCue)) {
        matchedRule = hasContextCue ? `${source}_contextual_confirm` : `${source}_confirm_pair`;
      }
    } else if (source === 'inline_confirmation') {
      if (hasStrong && (hasDeny || hasContextCue)) {
        matchedRule = hasDeny ? 'inline_allow_deny_pair' : 'inline_contextual_allow';
      } else if (hasCond && hasDeny && hasContextCue) {
        matchedRule = 'inline_contextual_confirm_pair';
      }
    }

    if (!matchedRule) return null;

    let promptText = rawText;
    for (const btnLbl of actionButtons) {
      if (!btnLbl) continue;
      const escaped = btnLbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      promptText = promptText.replace(new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, 'gi'), ' ');
    }
    promptText = promptText.replace(/\s+/g, ' ').trim();
    if (!promptText || promptText.length < 6) {
      promptText = rawText || 'Gemini aguarda sua permissão para continuar.';
    }
    promptText = trimExcerptToMax(promptText, 360);

    return {
      kind: 'permission_request',
      promptText,
      actionButtons: actionButtons.slice(0, 6),
      source,
      matchedRule,
      confidence: 'high',
    };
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
  const SKIP_DOM_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
  const BLOCK_DOM_TAGS = new Set([
    'P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'PRE', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'TABLE', 'TR', 'HR', 'HEADER', 'FOOTER',
  ]);
  const MENTION_OPTION_SELECTOR =
    '.cdk-overlay-container [role="option"], .cdk-overlay-container mat-option, [role="listbox"] mat-option, [role="listbox"] [role="option"], extension-mention-menu button';
  const MENTION_OPTION_TEXT_RE = /^@?agy gemini orchestrator(?:\b|$)/;
  const INLINE_MENTION_NODE_SELECTOR = '[data-mention], .mention, mat-chip, [contenteditable="false"], extension-chip';
  const TOOL_ACTIVITY_HOLD_MS = 1800;
  const TOOL_CONTAINER_SELECTOR =
    'tool-call-indicator, extension-response-loading, [data-test-id*="tool" i], [data-test-id*="extension" i]';
  const GENERIC_TOOL_LABEL_RE =
    /^(?:progress\s*bar|(?:loading|carregando)(?:\s+(?:content|response|tool|extension|results?|data|conte[uú]do|resposta|ferramenta|extens[aã]o|dados))?(?:\.{3}|…)?|tool|ferramenta|mcp|spinner|running|executando|in\s+progress|em\s+andamento|busy|ocupado|thinking(?:\.{3}|…)?|pensando(?:\.{3}|…)?)$/i;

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
    heartbeatMsExplicit: false,
    activeHeartbeatIntervalMs: 5000,
    consecutiveIdleHeartbeats: 0,
    lastIdleHeartbeatSig: '',
    lastHeartbeatEmittedAt: 0,
    domMutatedSinceLastSettled: true,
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
    lastDecisionCardSignature: '',
    lastPendingQuestion: null,
    lastPendingQuestionSignature: '',
    lastPendingPermission: null,
    lastPendingPermissionSignature: '',
    wasStreaming: false,
    lastConversationTitle: '',
    lastSelectorHealthOverall: 'healthy',
    streamStartedAt: 0,
    lastStreamGrowthAt: 0,
    lastStreamResponseChars: 0,
    streamHungEmitted: false,
    lastToolActiveAt: 0,
    lastActiveToolLabel: null,
    telemetryTickTimer: null,
    shadowRootCache: { root: null, ts: 0, roots: [] },
    knownRepoNames: [],
  };

  let observer = null;
  let heartbeatTimer = null;
  let typingHandler = null;
  let decisionInteractionHandler = null;
  let permissionClickHandler = null;
  let visibilityChangeHandler = null;
  let focusHandler = null;
  let isTornDown = false;
  const SHADOW_ROOT_CACHE_TTL_MS = 10000;
  const IDLE_HEARTBEAT_MS = 20000;
  const HEARTBEAT_KEEPALIVE_MS = 60000;

  function clearToolActivityHold() {
    state.lastToolActiveAt = 0;
    state.lastActiveToolLabel = null;
  }

  function resetChatScopedState({ clearSettledHistory = false } = {}) {
    if (clearSettledHistory) {
      state.lastSettledHash = '';
      state.lastObservedText = '';
      state.lastObservedChangedAt = 0;
      state.lastDisconnectSignature = '';
      state.lastDecisionCardSignature = '';
      state.lastConversationTitle = '';
    }
    state.pendingForceRecheck = false;
    state.pendingMentionBody = '';
    state.lastObservedBaseText = '';
    state.lastObservedRawTextContent = '';
    state.lastPendingQuestion = null;
    state.lastPendingQuestionSignature = '';
    state.lastPendingPermission = null;
    state.lastPendingPermissionSignature = '';
    state.wasStreaming = false;
    state.streamStartedAt = 0;
    state.lastStreamGrowthAt = 0;
    state.lastStreamResponseChars = 0;
    state.streamHungEmitted = false;
    state.lastToolActiveAt = 0;
    state.lastActiveToolLabel = null;
    state.shadowRootCache = { root: null, ts: 0, roots: [] };
    state.domMutatedSinceLastSettled = true;
    state.consecutiveIdleHeartbeats = 0;
    state.lastIdleHeartbeatSig = '';
  }

  function syncChatUrl() {
    const href = getLocationHref();
    if (href === state.lastUrl) return false;
    state.lastUrl = href;
    state.chatId = extractGeminiChatId(href);
    resetChatScopedState({ clearSettledHistory: true });
    stopTelemetryTicker();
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
      const nodes = deepQuerySelectorAll(doc, sel, { maxDepth: 4, skipHost: true, allMatches: true });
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
    const viewportWidth = Number(root.innerWidth ?? doc?.documentElement?.clientWidth ?? 1);
    const viewportHeight = Number(root.innerHeight ?? doc?.documentElement?.clientHeight ?? 1);
    const hasPositiveViewport = viewportWidth > 0 && viewportHeight > 0;
    if (!doc?.hidden && hasPositiveViewport && typeof el.checkVisibility === 'function') {
      if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') return false;
      try {
        if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
        if (typeof el.closest === 'function' && el.closest('[aria-hidden="true"]')) return false;
        if (typeof el.getBoundingClientRect === 'function') {
          const rect = el.getBoundingClientRect();
          if (rect && rect.width <= 0 && rect.height <= 0) return false;
        }
        return true;
      } catch {
        // fall through to legacy ancestor walk
      }
    }
    for (let cur = el; cur; cur = cur.parentElement) {
      if (cur.hidden === true || cur.getAttribute?.('aria-hidden') === 'true') return false;
      const style = typeof root.getComputedStyle === 'function' ? root.getComputedStyle(cur) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    }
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

  function nodeMayAffectShadowRoots(node, budget = 32) {
    if (!node || node.nodeType !== 1) return false;
    const stack = [node];
    let visited = 0;
    while (stack.length > 0 && visited < budget) {
      const cur = stack.pop();
      visited += 1;
      if (!cur || cur.nodeType !== 1) continue;
      if (cur.shadowRoot || String(cur.tagName || '').includes('-')) return true;
      const ch = cur.children;
      if (ch && ch.length) {
        for (let i = 0; i < ch.length; i++) {
          stack.push(ch[i]);
        }
      }
    }
    return stack.length > 0;
  }

  function mutationRecordsAffectShadowRoots(records) {
    if (!Array.isArray(records) || records.length === 0) return true;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!rec || rec.type !== 'childList') continue;
      const added = rec.addedNodes;
      if (added && added.length) {
        for (let j = 0; j < added.length; j++) {
          if (nodeMayAffectShadowRoots(added[j])) return true;
        }
      }
      const removed = rec.removedNodes;
      if (removed && removed.length) {
        for (let j = 0; j < removed.length; j++) {
          if (nodeMayAffectShadowRoots(removed[j])) return true;
        }
      }
    }
    return false;
  }

  function collectOpenShadowRoots(rootNode, maxDepth = 4, skipHost = true) {
    if (!rootNode || maxDepth <= 0) return [];
    const doc = getDoc();
    const now = Date.now();
    if (
      rootNode === doc &&
      state.shadowRootCache.root === doc &&
      now - state.shadowRootCache.ts < SHADOW_ROOT_CACHE_TTL_MS
    ) {
      return state.shadowRootCache.roots;
    }

    const roots = [];
    const seen = new Set();
    const showElement = root.NodeFilter?.SHOW_ELEMENT ?? 1;
    const inspectElement = (el, depth) => {
      if (!el) return;
      const tag = String(el.tagName || '').toUpperCase();
      if (SKIP_DOM_TAGS.has(tag)) return;
      if (skipHost && (el.id === HOST_ID || el.closest?.(`#${HOST_ID}`))) return;
      if (el.shadowRoot && !seen.has(el.shadowRoot)) {
        seen.add(el.shadowRoot);
        roots.push(el.shadowRoot);
        if (depth < maxDepth) {
          walkContainer(el.shadowRoot, depth + 1);
        }
      }
    };

    const walkContainer = (container, depth) => {
      if (!container || depth > maxDepth) return;
      let usedWalker = false;
      if (doc && typeof doc.createTreeWalker === 'function') {
        const walkStart = container === doc ? doc.body || doc.documentElement || doc : container;
        if (walkStart) {
          try {
            const walker = doc.createTreeWalker(walkStart, showElement);
            usedWalker = true;
            if (walkStart.nodeType === 1) {
              inspectElement(walkStart, depth);
            }
            let cur = walker.nextNode();
            while (cur) {
              inspectElement(cur, depth);
              cur = walker.nextNode();
            }
          } catch {
            usedWalker = false;
          }
        }
      }
      if (!usedWalker) {
        const stack = [];
        if (Array.isArray(container.children) || container.children?.length) {
          stack.push(...Array.from(container.children));
        } else if (container.documentElement?.children?.length) {
          stack.push(...Array.from(container.documentElement.children));
        } else if (container.documentElement?.shadowRoot) {
          stack.push(container.documentElement);
        }
        if (stack.length > 0) {
          while (stack.length > 0) {
            const cur = stack.shift();
            if (!cur) continue;
            inspectElement(cur, depth);
            if (cur.children?.length) {
              stack.push(...Array.from(cur.children));
            }
          }
        } else if (typeof container.querySelectorAll === 'function') {
          let candidates = [];
          try {
            candidates = Array.from(container.querySelectorAll('*'));
          } catch {
            candidates = [];
          }
          for (const el of candidates) {
            inspectElement(el, depth);
          }
        }
      }
    };

    walkContainer(rootNode, 1);
    if (rootNode === doc) {
      state.shadowRootCache = { root: doc, ts: now, roots };
    }
    return roots;
  }

  function deepQuerySelectorAll(rootNode, selector, { maxDepth = 4, skipHost = true, allMatches = false } = {}) {
    if (!rootNode || !selector || typeof rootNode.querySelectorAll !== 'function') return [];
    const seen = new Set();
    const out = [];
    const pushList = (list) => {
      for (const el of list || []) {
        if (!el || seen.has(el)) continue;
        if (skipHost && (el.id === HOST_ID || el.closest?.(`#${HOST_ID}`))) continue;
        seen.add(el);
        out.push(el);
      }
    };
    try {
      pushList(rootNode.querySelectorAll(selector));
    } catch {
      return [];
    }
    if (!allMatches && out.length > 0) {
      return out;
    }
    const shadowRoots = collectOpenShadowRoots(rootNode, maxDepth, skipHost);
    for (const sr of shadowRoots) {
      if (!sr || typeof sr.querySelectorAll !== 'function') continue;
      try {
        pushList(sr.querySelectorAll(selector));
      } catch {
        // ignore invalid selector inside shadow root
      }
    }
    return out;
  }

  const HEURISTIC_EXCLUDE_BTN_RE =
    /\b(?:mic|microfone|microphone|voice|voz|upload|anexar|attach|add|adicionar|stop|parar|cancel|close|fechar|menu|settings|config)\b/i;
  const SEND_LABEL_RE = /\b(?:send|enviar|submit)\b/i;
  const STOP_LABEL_RE = /\b(?:stop|parar|interromper)\b/i;
  const ACTIVE_SPINNER_CHILD_SELECTOR =
    '[aria-busy="true"], [role="progressbar"], mat-progress-bar, mat-spinner, .loading-content-spinner, extension-response-loading, [data-test-id*="tool-loading" i], [data-test-id*="extension-loading" i]';

  function getLatestConversationTurn(doc) {
    if (!doc) return null;
    const allTurns = deepQuerySelectorAll(
      doc,
      'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
      { maxDepth: 4, skipHost: true, allMatches: true },
    );
    return allTurns.length > 0 ? allTurns[allTurns.length - 1] : null;
  }

  function isModelTurnElement(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toLowerCase();
    const role = String(el.getAttribute?.('data-message-author-role') || '').toLowerCase();
    return tag === 'model-response' || role === 'model';
  }

  function isSameTurnContainer(a, b) {
    if (!a || !b) return false;
    return a === b || Boolean(a.contains?.(b)) || Boolean(b.contains?.(a));
  }

  function isInsideHistoricalTurn(el, lastTurn) {
    if (!el || !lastTurn) return false;
    const elTurn = el.closest?.(
      'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
    );
    return Boolean(elTurn && !isSameTurnContainer(elTurn, lastTurn));
  }

  function isValidStopButtonElement(btn, lastTurn) {
    if (!btn) return false;
    if (
      btn.closest?.(
        `#${HOST_ID}, nav, aside, mat-sidenav, header, [role="dialog"], [role="alertdialog"], mat-dialog-container`,
      )
    ) {
      return false;
    }
    if (isInsideHistoricalTurn(btn, lastTurn)) return false;
    return true;
  }

  function isDeterminateProgressElement(el) {
    if (!el) return false;
    const modeAttr = String(el.getAttribute?.('mode') || '').trim().toLowerCase();
    if (modeAttr === 'determinate') return true;
    const ariaValNow = el.getAttribute?.('aria-valuenow');
    const hasFiniteValNow =
      ariaValNow !== null &&
      ariaValNow !== undefined &&
      String(ariaValNow).trim() !== '' &&
      Number.isFinite(Number(ariaValNow));
    return hasFiniteValNow && String(el.getAttribute?.('aria-busy') || '').toLowerCase() !== 'true';
  }

  function isValidActiveToolSpinnerElement(el, lastTurn) {
    if (!el) return false;
    if (
      el.closest?.(
        `#${HOST_ID}, nav, aside, mat-sidenav, header, footer, [role="dialog"], [role="alertdialog"], mat-dialog-container, user-query, [data-message-author-role="user"]`,
      )
    ) {
      return false;
    }
    if (isInsideHistoricalTurn(el, lastTurn)) return false;
    if (isDeterminateProgressElement(el)) return false;
    if (isModelTurnElement(lastTurn)) {
      const elTurn = el.closest?.(
        'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
      );
      const insideLatest = Boolean(
        lastTurn === el ||
        lastTurn.contains?.(el) ||
        (elTurn && isSameTurnContainer(elTurn, lastTurn)),
      );
      if (!insideLatest) {
        return false;
      }
    } else if (
      el.closest?.('[data-test-id*="quota" i], [data-test-id*="storage" i], [class*="quota" i]')
    ) {
      return false;
    }
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'tool-call-indicator') {
      if (el.getAttribute?.('aria-busy') === 'true') return true;
      const activeDesc = deepQuerySelectorAll(el, ACTIVE_SPINNER_CHILD_SELECTOR, {
        maxDepth: 3,
        skipHost: true,
        allMatches: true,
      }).filter(
        (child) =>
          child !== el &&
          !isDeterminateProgressElement(child) &&
          isElementEffectivelyVisible(child),
      );
      return activeDesc.length > 0;
    }
    return true;
  }
  const CONTINUE_BTN_TEXT_RE = /^(?:continue generating|continuar gerando|continue response|continuar resposta)$/i;
  const MODEL_BADGE_TEXT_RE = /(?:2\.[05]|3\.0|pro|flash|thinking|ultra|carbon|gem)/i;
  const RETRY_BTN_TEXT_RE = /^(?:try again|tentar novamente|regenerate|gerar novamente|refazer|retry)$/i;
  const TOOL_STATUS_CHIP_RE =
    /\b(?:usando|using|calling|chamando|consultando|running)\b.{0,40}(?:agy|orchestrator|tool|ferramenta)/i;

  function resolveSelectorGroup(selectors) {
    if (!selectors) return null;
    for (const key of [
      'composer',
      'sendButton',
      'stopButton',
      'assistantMessage',
      'errorBanner',
      'retryButton',
      'toolSpinner',
      'thoughtBlock',
      'continueButton',
      'modelBadge',
    ]) {
      if (state.customSelectors?.[key] === selectors || DEFAULT_SELECTORS[key] === selectors) {
        return key;
      }
    }
    return null;
  }

  function findHeuristicElement(group, { enabledOnly = false, visibleOnly = false } = {}) {
    const doc = getDoc();
    if (!doc || !group) return null;

    if (group === 'composer') {
      const candidates = deepQuerySelectorAll(doc, '[contenteditable="true"], textarea', { allMatches: true }).filter(
        (el) => {
          if (el.closest?.(`#${HOST_ID}, nav, aside, mat-sidenav, header`)) return false;
          if (el.closest?.(DECISION_CARD_SELECTOR)) return false;
          if (isControlDisabled(el)) return false;
          if (visibleOnly && !isElementEffectivelyVisible(el)) return false;
          return true;
        },
      );
      if (candidates.length === 0) return null;
      const vh = Number(root.innerHeight) || 768;
      let best = null;
      let bestScore = -1;
      for (const el of candidates) {
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        const bottom = Number(rect?.bottom) || 0;
        const width = Number(rect?.width) || 0;
        const score = (bottom > vh * 0.55 ? 10000 : 0) + (width >= 180 ? 500 : 0) + width;
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      return best;
    }

    if (group === 'sendButton') {
      const comp = queryFirstMatching(state.customSelectors.composer, { fallbackGroup: 'composer' }).el;
      const scope =
        comp?.closest?.('form, input-area-v2, .input-area-container, [class*="input-area"], rich-textarea') || doc;
      const buttons = deepQuerySelectorAll(scope, 'button, [role="button"]', { allMatches: true }).filter((btn) => {
        if (btn.closest?.(`#${HOST_ID}, nav, aside, header, model-response, user-query`)) return false;
        if (!isElementEffectivelyVisible(btn)) return false;
        if (enabledOnly && isControlDisabled(btn)) return false;
        const aria = String(btn.getAttribute?.('aria-label') || '');
        const txt = String(btn.textContent || '').trim();
        const combined = `${aria} ${txt}`.trim();
        if (HEURISTIC_EXCLUDE_BTN_RE.test(combined) && !SEND_LABEL_RE.test(combined)) return false;
        return true;
      });
      for (const btn of buttons) {
        const iconTxt = normalizeTextForMatch(btn.querySelector?.('mat-icon')?.textContent || '');
        const aria = String(btn.getAttribute?.('aria-label') || '');
        const txt = String(btn.textContent || '').trim();
        if (
          iconTxt === 'send' ||
          iconTxt === 'arrow_upward' ||
          iconTxt === 'arrow_forward' ||
          SEND_LABEL_RE.test(`${aria} ${txt}`)
        ) {
          return btn;
        }
      }
      if (comp && scope !== doc && buttons.length > 0) {
        return buttons[buttons.length - 1];
      }
      return null;
    }

    if (group === 'stopButton') {
      const lastTurn = getLatestConversationTurn(doc);
      const buttons = deepQuerySelectorAll(doc, 'button, [role="button"]', { allMatches: true }).filter((btn) => {
        if (!isValidStopButtonElement(btn, lastTurn)) return false;
        if (!isElementEffectivelyVisible(btn)) return false;
        const iconTxt = normalizeTextForMatch(btn.querySelector?.('mat-icon')?.textContent || '');
        const aria = String(btn.getAttribute?.('aria-label') || '');
        const nearComposer = Boolean(
          btn.closest?.('form, input-area-v2, .input-area-container, [class*="input-area"], rich-textarea'),
        );
        const hasRectStopSvg = nearComposer && Boolean(btn.querySelector?.('svg rect')) && !SEND_LABEL_RE.test(aria);
        return (
          iconTxt === 'stop' ||
          iconTxt === 'stop_circle' ||
          STOP_LABEL_RE.test(aria) ||
          hasRectStopSvg
        );
      });
      return buttons[0] || null;
    }

    if (group === 'toolSpinner') {
      const lastTurn = getLatestConversationTurn(doc);
      const isLastTurnModel = isModelTurnElement(lastTurn);
      const scope = isLastTurnModel ? lastTurn : doc;
      const spinners = deepQuerySelectorAll(
        scope,
        '[role="progressbar"], mat-progress-bar, mat-spinner, [aria-busy="true"]',
        { allMatches: true },
      ).filter((el) => isValidActiveToolSpinnerElement(el, lastTurn) && isElementEffectivelyVisible(el));
      if (spinners.length > 0) return spinners[0];
      if (!isLastTurnModel) return null;
      const chips = deepQuerySelectorAll(scope, 'span, div, button', { allMatches: true }).filter((el) => {
        if (!isValidActiveToolSpinnerElement(el, lastTurn) || !isElementEffectivelyVisible(el)) return false;
        const txt = String(el.textContent || '').trim();
        if (txt.length === 0 || txt.length > 120 || !TOOL_STATUS_CHIP_RE.test(normalizeTextForMatch(txt))) {
          return false;
        }
        if (String(el.getAttribute?.('aria-busy') || '').toLowerCase() === 'true') return true;
        const toolContainer = el.closest?.(TOOL_CONTAINER_SELECTOR) || el;
        if (String(toolContainer.getAttribute?.('aria-busy') || '').toLowerCase() === 'true') return true;
        const activeDesc = deepQuerySelectorAll(toolContainer, ACTIVE_SPINNER_CHILD_SELECTOR, {
          maxDepth: 3,
          skipHost: true,
          allMatches: true,
        }).filter(
          (child) =>
            child !== el &&
            !isDeterminateProgressElement(child) &&
            isElementEffectivelyVisible(child),
        );
        return activeDesc.length > 0;
      });
      return chips[0] || null;
    }

    if (group === 'continueButton') {
      const buttons = deepQuerySelectorAll(doc, 'button, [role="button"]', { allMatches: true }).filter((btn) => {
        if (btn.closest?.(`#${HOST_ID}, nav, aside, header, rich-textarea, form`)) return false;
        if (!isElementEffectivelyVisible(btn)) return false;
        if (enabledOnly && isControlDisabled(btn)) return false;
        const label = normalizeTextForMatch(btn.getAttribute?.('aria-label') || btn.textContent || '');
        return CONTINUE_BTN_TEXT_RE.test(label);
      });
      return buttons[buttons.length - 1] || null;
    }

    if (group === 'modelBadge') {
      const buttons = deepQuerySelectorAll(
        doc,
        'header button, bard-mode-switcher button, model-picker button, button, [role="button"]',
        { allMatches: true },
      ).filter((btn) => {
        if (btn.closest?.(`#${HOST_ID}, model-response, user-query, rich-textarea, form`)) return false;
        if (!isElementEffectivelyVisible(btn)) return false;
        const txt = String(btn.textContent || btn.getAttribute?.('aria-label') || '')
          .replace(/\s+/g, ' ')
          .trim();
        return txt.length >= 2 && txt.length <= 48 && MODEL_BADGE_TEXT_RE.test(txt);
      });
      return buttons[0] || null;
    }

    if (group === 'retryButton') {
      const buttons = deepQuerySelectorAll(doc, 'button, [role="button"]', { allMatches: true }).filter((btn) => {
        if (btn.closest?.(`#${HOST_ID}, nav, aside, header, rich-textarea, form`)) return false;
        if (!isElementEffectivelyVisible(btn)) return false;
        if (enabledOnly && isControlDisabled(btn)) return false;
        const label = normalizeTextForMatch(btn.getAttribute?.('aria-label') || btn.textContent || '');
        return RETRY_BTN_TEXT_RE.test(label);
      });
      return buttons[buttons.length - 1] || null;
    }

    if (group === 'assistantMessage') {
      const nodes = deepQuerySelectorAll(
        doc,
        'model-response, [data-message-author-role="model"], message-content, .markdown',
        { allMatches: true },
      ).filter((el) => !el.closest?.(`#${HOST_ID}`) && String(el.textContent || '').trim().length > 0);
      if (nodes.length === 0) return null;
      return { el: nodes[nodes.length - 1], count: nodes.length };
    }

    return null;
  }

  function queryFirstMatching(
    selectors,
    { enabledOnly = false, visibleOnly = false, fallbackGroup = null, skipHeuristic = false } = {},
  ) {
    const doc = getDoc();
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      return { el: null, selector: null, mode: 'missing' };
    }
    const group = fallbackGroup || resolveSelectorGroup(selectors);
    const needsTurnScope = group === 'stopButton' || group === 'toolSpinner';
    const lastTurn = needsTurnScope ? getLatestConversationTurn(doc) : null;
    for (const sel of selectors || []) {
      if (!sel) continue;
      const list = deepQuerySelectorAll(doc, sel, {
        maxDepth: 4,
        skipHost: true,
        allMatches: needsTurnScope,
      });
      for (const el of list) {
        if (!el || el.closest?.(`#${HOST_ID}`)) continue;
        if (visibleOnly && !isElementEffectivelyVisible(el)) continue;
        if (enabledOnly && isControlDisabled(el)) continue;
        if (group === 'stopButton' && !isValidStopButtonElement(el, lastTurn)) continue;
        if (group === 'toolSpinner' && !isValidActiveToolSpinnerElement(el, lastTurn)) continue;
        return { el, selector: sel, mode: 'primary' };
      }
    }
    if (group && !skipHeuristic) {
      const heuristicEl = findHeuristicElement(group, { enabledOnly, visibleOnly });
      if (heuristicEl && heuristicEl !== doc) {
        return { el: heuristicEl, selector: `heuristic:${group}`, mode: 'heuristic' };
      }
    }
    return { el: null, selector: null, mode: 'missing' };
  }

  function queryLastMatching(selectors, { fallbackGroup = null } = {}) {
    const doc = getDoc();
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      return { el: null, selector: null, count: 0, mode: 'missing' };
    }
    for (const sel of selectors || []) {
      if (!sel) continue;
      const filtered = deepQuerySelectorAll(doc, sel, { maxDepth: 4, skipHost: true, allMatches: true });
      if (filtered.length > 0) {
        return { el: filtered[filtered.length - 1], selector: sel, count: filtered.length, mode: 'primary' };
      }
    }
    const group = fallbackGroup || resolveSelectorGroup(selectors);
    if (group === 'assistantMessage') {
      const h = findHeuristicElement('assistantMessage');
      if (h?.el) {
        return { el: h.el, selector: 'heuristic:assistantMessage', count: h.count || 1, mode: 'heuristic' };
      }
    }
    return { el: null, selector: null, count: 0, mode: 'missing' };
  }

  function isComposerEmpty(el) {
    if (!el) return true;
    const raw = 'value' in el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') ? el.value : el.textContent;
    return String(raw || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim() === '';
  }

  function auditSelectors(customSelectors = state.customSelectors, { skipIdleHeuristics = false } = {}) {
    const sel = customSelectors || DEFAULT_SELECTORS;
    const composer = queryFirstMatching(sel.composer, { visibleOnly: false, fallbackGroup: 'composer' });
    const composerEmpty = isComposerEmpty(composer.el);
    const sendButton = queryFirstMatching(sel.sendButton, { fallbackGroup: 'sendButton' });
    const stopButton = queryFirstMatching(sel.stopButton, {
      visibleOnly: true,
      fallbackGroup: 'stopButton',
      skipHeuristic: skipIdleHeuristics,
    });
    const assistantMessage = queryLastMatching(sel.assistantMessage, { fallbackGroup: 'assistantMessage' });
    const errorBanner = queryFirstMatching(sel.errorBanner, { visibleOnly: true });
    const retryButton = queryFirstMatching(sel.retryButton, {
      visibleOnly: true,
      fallbackGroup: 'retryButton',
      skipHeuristic: skipIdleHeuristics,
    });
    const toolSpinner = queryFirstMatching(sel.toolSpinner || DEFAULT_SELECTORS.toolSpinner, {
      visibleOnly: true,
      fallbackGroup: 'toolSpinner',
      skipHeuristic: skipIdleHeuristics,
    });
    const thoughtBlock = queryLastMatching(sel.thoughtBlock || DEFAULT_SELECTORS.thoughtBlock);
    const continueButton = queryFirstMatching(sel.continueButton || DEFAULT_SELECTORS.continueButton, {
      visibleOnly: true,
      fallbackGroup: 'continueButton',
      skipHeuristic: skipIdleHeuristics,
    });
    const modelBadge = queryFirstMatching(sel.modelBadge || DEFAULT_SELECTORS.modelBadge, {
      visibleOnly: true,
      fallbackGroup: 'modelBadge',
    });

    const sendIdleHidden = !sendButton.el && Boolean(composer.el) && composerEmpty;
    const sendMode = sendButton.el ? sendButton.mode : sendIdleHidden ? 'idle_hidden' : 'missing';
    const hasHeuristic =
      composer.mode === 'heuristic' ||
      sendMode === 'heuristic' ||
      assistantMessage.mode === 'heuristic';
    const isBroken = composer.mode === 'missing' || sendMode === 'missing';
    const overall = isBroken ? 'broken' : hasHeuristic ? 'degraded_heuristic' : 'healthy';

    const selectorHealth = {
      overall,
      composer: { mode: composer.mode, selector: composer.selector },
      sendButton: { mode: sendMode, selector: sendButton.selector },
      assistantMessage: { mode: assistantMessage.mode, selector: assistantMessage.selector, count: assistantMessage.count },
      stopButton: { mode: stopButton.el ? stopButton.mode : 'idle', selector: stopButton.selector },
      toolSpinner: { mode: toolSpinner.el ? toolSpinner.mode : 'idle', selector: toolSpinner.selector },
      thoughtBlock: { mode: thoughtBlock.el ? thoughtBlock.mode : 'idle', selector: thoughtBlock.selector },
      continueButton: { mode: continueButton.el ? continueButton.mode : 'idle', selector: continueButton.selector },
      modelBadge: { mode: modelBadge.el ? modelBadge.mode : 'missing', selector: modelBadge.selector },
      retryButton: { mode: retryButton.el ? retryButton.mode : 'idle', selector: retryButton.selector },
    };

    return {
      composer: { found: Boolean(composer.el), selector: composer.selector, empty: composerEmpty, mode: composer.mode },
      sendButton: {
        found: Boolean(sendButton.el),
        selector: sendButton.selector,
        disabled: Boolean(sendButton.el && isControlDisabled(sendButton.el)),
        idleHidden: sendIdleHidden,
        mode: sendMode,
      },
      stopButton: { found: Boolean(stopButton.el), selector: stopButton.selector, mode: stopButton.mode },
      assistantMessage: {
        found: Boolean(assistantMessage.el),
        selector: assistantMessage.selector,
        count: assistantMessage.count,
        mode: assistantMessage.mode,
      },
      errorBanner: { found: Boolean(errorBanner.el), selector: errorBanner.selector },
      retryButton: { found: Boolean(retryButton.el), selector: retryButton.selector, mode: retryButton.mode },
      toolSpinner: { found: Boolean(toolSpinner.el), selector: toolSpinner.selector, el: toolSpinner.el || null },
      thoughtBlock: { found: Boolean(thoughtBlock.el), selector: thoughtBlock.selector, el: thoughtBlock.el || null },
      continueButton: { found: Boolean(continueButton.el), selector: continueButton.selector, el: continueButton.el || null },
      modelBadge: { found: Boolean(modelBadge.el), selector: modelBadge.selector, el: modelBadge.el || null },
      selectorHealth,
    };
  }

  function isToolSpinnerActive(audit) {
    if (typeof audit?.toolSpinner?.found === 'boolean') return audit.toolSpinner.found;
    const match = queryFirstMatching(state.customSelectors.toolSpinner || DEFAULT_SELECTORS.toolSpinner, {
      visibleOnly: true,
      fallbackGroup: 'toolSpinner',
    });
    return Boolean(match.el);
  }

  function isStreamingNow(audit) {
    if (typeof audit?.stopButton?.found === 'boolean' && typeof audit?.toolSpinner?.found === 'boolean') {
      return Boolean(audit.stopButton.found || audit.toolSpinner.found);
    }
    if (audit?.stopButton?.found) return true;
    if (audit?.toolSpinner?.found) return true;
    const stopMatch =
      typeof audit?.stopButton?.found === 'boolean'
        ? { el: audit.stopButton.found ? true : null }
        : queryFirstMatching(state.customSelectors.stopButton, {
            visibleOnly: true,
            fallbackGroup: 'stopButton',
          });
    if (stopMatch.el) return true;
    return isToolSpinnerActive(audit);
  }

  function collectErrorBanner({ lastTurnText = '', skipIdleHeuristics = false } = {}) {
    const errMatch = queryFirstMatching(state.customSelectors.errorBanner, { visibleOnly: true });
    const retryMatch = queryFirstMatching(state.customSelectors.retryButton, {
      visibleOnly: true,
      fallbackGroup: 'retryButton',
      skipHeuristic: skipIdleHeuristics,
    });
    const retryButtonLabel = retryMatch.el
      ? retryMatch.el.getAttribute?.('aria-label') || retryMatch.el.textContent?.trim() || ''
      : '';
    if (!errMatch.el && !lastTurnText) {
      return {
        detected: false,
        category: null,
        reason: null,
        matchedPhrase: null,
        source: null,
        retryable: false,
        retryButtonAvailable: Boolean(retryMatch.el),
        suggestedBackoffMs: 0,
        excerpt: '',
      };
    }
    const bannerText = errMatch.el?.textContent?.trim() || '';
    return classifyErrorBanner({
      bannerText,
      alertText: bannerText,
      retryButtonLabel,
      lastTurnText,
    });
  }

  function collectDisconnectSignal({ skipIdleHeuristics = false } = {}) {
    const banner = collectErrorBanner({ skipIdleHeuristics });
    if (!banner.detected) {
      return { detected: false, reason: null, matchedPhrase: null, source: null };
    }
    return {
      detected: true,
      reason: banner.reason,
      matchedPhrase: banner.matchedPhrase,
      source: banner.source === 'banner' ? 'snackbar' : banner.source,
      category: banner.category,
      retryable: banner.retryable,
      suggestedBackoffMs: banner.suggestedBackoffMs,
      retryButtonAvailable: banner.retryButtonAvailable,
      excerpt: banner.excerpt,
    };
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

    const normBase = normalizeTextForMatch(baseText);
    const chips = Array.isArray(cachedChips)
      ? cachedChips.filter((c) => !normBase.includes(c.normLabel))
      : collectLatestFollowUpChips({ msgEl: msgMatch.el, excludeNormText: normBase });
    const chipLabels = chips.map((c) => c.label);

    const text = chipLabels.length > 0 ? `${baseText}\n\n${chipLabels.join('\n')}` : baseText;
    return { text, baseText, rawTextContent, skipped: false };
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
    const allTurns = deepQuerySelectorAll(
      doc,
      'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
      { maxDepth: 4, skipHost: true, allMatches: true },
    );

    const assistantMatch = queryLastMatching(state.customSelectors.assistantMessage, {
      fallbackGroup: 'assistantMessage',
    });
    let latestTurnRole = 'none';
    if (allTurns.length === 0) {
      latestTurnRole = assistantMatch.el ? 'assistant' : 'none';
    } else {
      const lastTurn = allTurns[allTurns.length - 1];
      const tag = String(lastTurn?.tagName || '').toLowerCase();
      const roleAttr = String(lastTurn?.getAttribute?.('data-message-author-role') || '').toLowerCase();
      latestTurnRole = tag === 'user-query' || roleAttr === 'user' ? 'user' : 'assistant';
    }

    const scanTargets = allTurns.slice(-12);
    if (
      assistantMatch.el &&
      !allTurns.includes(assistantMatch.el) &&
      !allTurns.some((t) => t.contains?.(assistantMatch.el))
    ) {
      scanTargets.push(assistantMatch.el);
    }

    const cycleSet = new Set();
    const convSet = new Set();
    const repoHintSet = new Set();
    const repoHintTargets = allTurns.slice(-4);
    const totalChatChars = allTurns.reduce((sum, el) => sum + String(el?.textContent || '').length, 0);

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

    for (const el of repoHintTargets) {
      const raw = String(el?.textContent || el?.innerText || '');
      if (!raw) continue;
      const pathRe = /(?:[a-z]:\\src\\|\/src\/)([a-zA-Z0-9._-]{2,64})/gi;
      let m;
      while ((m = pathRe.exec(raw)) !== null) {
        const hint = String(m[1] || '').trim();
        if (hint) {
          repoHintSet.delete(hint);
          repoHintSet.add(hint);
        }
      }
      for (const knownName of state.knownRepoNames || []) {
        const clean = String(knownName || '').trim();
        if (!clean) continue;
        const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`\\b${escaped}\\b`, 'i').test(raw)) {
          repoHintSet.delete(clean);
          repoHintSet.add(clean);
        }
      }
    }

    let chips = [];
    let continueChipLabel = '';
    const lastTurn = allTurns.length > 0 ? allTurns[allTurns.length - 1] : null;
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
      mentionedRepoHints: [...repoHintSet].slice(-6),
      turnCount: allTurns.length,
      totalChatChars,
      continueChipLabel,
      awaitingUserDecisionCard: Boolean(decision.active),
      decisionCardReason: decision.reason || '',
      decisionCard: decision.active ? decision.decisionCard : null,
      chips,
    };
  }

  function detectResponseTruncation(baseText = '', doc = getDoc(), { skipIdleHeuristics = false } = {}) {
    const raw = String(baseText || '').trim();
    const contMatch = queryFirstMatching(
      state.customSelectors.continueButton || DEFAULT_SELECTORS.continueButton,
      { visibleOnly: true, enabledOnly: true, fallbackGroup: 'continueButton', skipHeuristic: skipIdleHeuristics },
    );
    const continueButtonFound = Boolean(contMatch.el);
    if (continueButtonFound) {
      return { truncated: true, reason: 'continue_button_present', continueButtonFound: true };
    }
    if (!raw) {
      return { truncated: false, reason: null, continueButtonFound: false };
    }
    if (raw.length >= 400) {
      const fences = raw.match(/^```/gm);
      if (fences && fences.length % 2 === 1) {
        return { truncated: true, reason: 'unclosed_code_fence', continueButtonFound: false };
      }
    }
    if (raw.length >= 2500) {
      const cls = classifyAssistantTurn(raw, { hasDecisionCard: false });
      const pq = detectAssistantQuestion(raw, { classification: cls, latestTurnRole: 'assistant' });
      if (cls.kind !== 'ALL_COMPLETE' && cls.kind !== 'WAITING_USER_DECISION' && !pq) {
        const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const lastLine = lines[lines.length - 1] || '';
        const isTableOrListOrHeading =
          /^\|.*\|$/.test(lastLine) ||
          /^\s*(?:[-*•]|\d+[.)]|#{1,6})\s+/.test(lastLine);
        if (!isTableOrListOrHeading && /[a-zA-Z0-9,;:\-–—(\[{]$/.test(raw)) {
          return { truncated: true, reason: 'mid_sentence_cutoff', continueButtonFound: false };
        }
      }
    }
    return { truncated: false, reason: null, continueButtonFound: false };
  }

  function emitSelectorHealthIfChanged(selectorHealth) {
    const nextOverall = selectorHealth?.overall || 'healthy';
    if (nextOverall === state.lastSelectorHealthOverall) return;
    const prevOverall = state.lastSelectorHealthOverall;
    state.lastSelectorHealthOverall = nextOverall;
    emitToDesktop('selector_health_changed', {
      chatId: state.chatId,
      url: getLocationHref(),
      previousOverall: prevOverall,
      overall: nextOverall,
      selectorHealth,
    });
  }

  function collectLiveTelemetry({
    audit = null,
    domMeta = null,
    baseText = '',
    errorBanner = null,
    mcpToolFailure = null,
    truncationSignal = null,
    pendingQuestion = null,
    skipIdleHeuristics = false,
  } = {}) {
    const effectiveAudit = audit || auditSelectors(state.customSelectors, { skipIdleHeuristics });
    const effectiveDomMeta = domMeta || inspectConversationDomMeta();
    const streaming = isStreamingNow(effectiveAudit);
    const toolActive = Boolean(effectiveAudit?.toolSpinner?.found);
    const banner = errorBanner || collectErrorBanner({ lastTurnText: baseText, skipIdleHeuristics });
    const mcpFail = mcpToolFailure || detectMcpToolFailure(baseText, banner);

    const latestMsgEl = queryLastMatching(state.customSelectors.assistantMessage, {
      fallbackGroup: 'assistantMessage',
    }).el;
    const rawRespLen = String(baseText || latestMsgEl?.textContent || '').trim().length;

    const now = Date.now();
    if (streaming || toolActive) {
      state.lastObservedChangedAt = now;
    }
    if (
      effectiveDomMeta.latestTurnRole === 'user' ||
      banner.detected ||
      effectiveDomMeta.awaitingUserDecisionCard ||
      pendingQuestion
    ) {
      clearToolActivityHold();
    }

    const toolActivityHeld = Boolean(
      !toolActive &&
        !streaming &&
        !banner.detected &&
        !effectiveDomMeta.awaitingUserDecisionCard &&
        !pendingQuestion &&
        effectiveDomMeta.latestTurnRole === 'assistant' &&
        state.lastToolActiveAt > 0 &&
        now - state.lastToolActiveAt < TOOL_ACTIVITY_HOLD_MS &&
        state.quiescenceTimer != null,
    );

    if (streaming || toolActive || toolActivityHeld) {
      if (!state.streamStartedAt) {
        state.streamStartedAt = now;
        state.lastStreamGrowthAt = now;
        state.lastStreamResponseChars = rawRespLen;
        state.streamHungEmitted = false;
      } else if (rawRespLen > state.lastStreamResponseChars) {
        state.lastStreamResponseChars = rawRespLen;
        state.lastStreamGrowthAt = now;
        state.streamHungEmitted = false;
      }
    } else {
      state.streamStartedAt = 0;
      state.lastStreamGrowthAt = 0;
      state.lastStreamResponseChars = 0;
      state.streamHungEmitted = false;
    }

    const streamingElapsedMs = state.streamStartedAt ? Math.max(0, now - state.streamStartedAt) : 0;
    const silentStreamMs =
      (streaming || toolActive || toolActivityHeld) && state.lastStreamGrowthAt
        ? Math.max(0, now - state.lastStreamGrowthAt)
        : 0;
    const streamHung = Boolean(streaming && !toolActive && silentStreamMs >= 45000);

    let activeToolLabel = null;
    if (toolActive) {
      const toolEl = effectiveAudit?.toolSpinner?.el || null;
      const toolContainer = toolEl?.closest?.(TOOL_CONTAINER_SELECTOR);
      const candidates = [
        toolEl?.textContent,
        toolEl?.getAttribute?.('aria-label'),
        toolContainer?.getAttribute?.('aria-label'),
        toolContainer?.textContent,
      ]
        .map((v) => String(v || '').replace(/\s+/g, ' ').trim())
        .filter((v) => v.length > 0 && !GENERIC_TOOL_LABEL_RE.test(v));
      const agyMatch = candidates.find((v) => /agy|orchestrator/i.test(v));
      const shortMatch = candidates.find((v) => v.length >= 1 && v.length <= 48);
      if (agyMatch) {
        activeToolLabel = 'Agy Orchestrator';
      } else if (shortMatch) {
        activeToolLabel = shortMatch;
      } else {
        activeToolLabel = null;
      }
      state.lastToolActiveAt = now;
      state.lastActiveToolLabel = activeToolLabel;
    } else if (toolActivityHeld) {
      activeToolLabel = state.lastActiveToolLabel || null;
    }

    const thoughtEl = effectiveAudit?.thoughtBlock?.el || null;
    const thoughtExcerpt = thoughtEl
      ? String(extractStructuredDomText(thoughtEl) || thoughtEl.textContent || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 240)
      : '';

    const badgeEl = effectiveAudit?.modelBadge?.el || null;
    const detectedModel = badgeEl
      ? String(badgeEl.textContent || badgeEl.getAttribute?.('aria-label') || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 48)
      : '';
    const href = getLocationHref();
    const gemMatch = href.match(/\/gem\/([a-zA-Z0-9_-]+)/i);
    const gemId = gemMatch ? gemMatch[1] : null;
    const isGem = Boolean(gemId || badgeEl?.getAttribute?.('data-test-id') === 'gem-title');

    let activity = 'idle';
    if (banner.detected) {
      activity = 'error';
    } else if (toolActive || toolActivityHeld) {
      activity = 'calling_tool';
    } else if (streaming) {
      activity = thoughtEl && rawRespLen === 0 ? 'thinking' : 'generating';
    } else if (effectiveDomMeta.awaitingUserDecisionCard) {
      activity = 'awaiting_decision';
    } else if (pendingQuestion) {
      activity = 'awaiting_question';
    }

    const turnCount = Number(effectiveDomMeta.turnCount) || 0;
    const totalChatChars = Number(effectiveDomMeta.totalChatChars) || 0;
    const contextHeavy = turnCount >= 36 || totalChatChars >= 60000;
    const charsPerSec = streamingElapsedMs >= 500 ? Math.round((rawRespLen / streamingElapsedMs) * 1000) : 0;
    const effectiveTruncation =
      truncationSignal ||
      (streaming
        ? { truncated: false, reason: null, continueButtonFound: false }
        : detectResponseTruncation(baseText, getDoc(), { skipIdleHeuristics }));

    const telemetry = {
      activity,
      activeToolLabel,
      thoughtExcerpt,
      detectedModel,
      isGem,
      gemId,
      streamingElapsedMs,
      silentStreamMs,
      streamHung,
      responseChars: rawRespLen,
      charsPerSec,
      turnCount,
      totalChatChars,
      contextHeavy,
      truncationSignal: effectiveTruncation,
      errorBanner: banner.detected ? banner : null,
      mcpToolFailure: mcpFail.detected ? mcpFail : null,
      selectorHealth: effectiveAudit.selectorHealth,
    };

    if (streamHung && !state.streamHungEmitted) {
      state.streamHungEmitted = true;
      emitToDesktop('stream_hung_detected', {
        chatId: state.chatId,
        url: href,
        conversationTitle: extractConversationTitle(),
        silentStreamMs,
        streamingElapsedMs,
        liveTelemetry: telemetry,
      });
    }

    if (streaming || toolActive || toolActivityHeld) {
      startTelemetryTicker();
    } else {
      stopTelemetryTicker();
    }

    return telemetry;
  }

  function startTelemetryTicker() {
    if (isTornDown || state.telemetryTickTimer) return;
    const tickMs = Number(state.telemetryTickMs) > 0 ? Number(state.telemetryTickMs) : 1200;
    state.telemetryTickTimer = setInterval(() => {
      if (isTornDown) {
        stopTelemetryTicker();
        return;
      }
      const audit = auditSelectors();
      const streaming = isStreamingNow(audit);
      const toolActive = Boolean(audit?.toolSpinner?.found);
      const domMeta = inspectConversationDomMeta();
      let tickPendingQuestion = streaming || toolActive ? null : state.lastPendingQuestion || null;
      let tickBaseText = '';
      if (!streaming && !toolActive && domMeta.latestTurnRole === 'assistant' && !domMeta.awaitingUserDecisionCard) {
        const extractedTick = extractLatestAssistantText({
          skipIfIdleUnchanged: true,
          cachedChips: domMeta.chips,
        });
        tickBaseText = extractedTick.baseText || '';
        if (!tickPendingQuestion && tickBaseText) {
          const tickHash = fnv1aHash(`${state.chatId || ''}:${extractedTick.text}`);
          const tickCls = classifyAssistantTurn(extractedTick.text, {
            hasDecisionCard: domMeta.awaitingUserDecisionCard,
            decisionCardReason: domMeta.decisionCardReason,
          });
          const detectedTickQ = computePendingQuestion({
            streaming: false,
            domMeta,
            baseText: tickBaseText,
            turnHash: tickHash,
            classification: tickCls,
          });
          if (detectedTickQ) {
            emitQuestionStateIfChanged(detectedTickQ, domMeta);
            tickPendingQuestion = detectedTickQ;
          }
        }
      }
      const liveTelemetry = collectLiveTelemetry({
        audit,
        domMeta,
        baseText: tickBaseText,
        pendingQuestion: tickPendingQuestion,
      });
      if (!streaming && !toolActive && liveTelemetry.activity !== 'calling_tool') {
        emitToDesktop('telemetry_tick', {
          chatId: state.chatId,
          url: getLocationHref(),
          conversationTitle: extractConversationTitle(),
          isStreaming: false,
          liveTelemetry,
        });
        stopTelemetryTicker();
        return;
      }
      emitToDesktop('telemetry_tick', {
        chatId: state.chatId,
        url: getLocationHref(),
        conversationTitle: extractConversationTitle(),
        isStreaming: streaming || liveTelemetry.activity === 'calling_tool',
        liveTelemetry,
      });
    }, tickMs);
    state.telemetryTickTimer?.unref?.();
  }

  function stopTelemetryTicker() {
    if (state.telemetryTickTimer) {
      clearInterval(state.telemetryTickTimer);
      state.telemetryTickTimer = null;
    }
  }

  function buildPendingQuestionSignature(pq) {
    if (!pq) return '';
    return JSON.stringify({
      kind: pq.kind,
      questionText: pq.questionText,
      confidence: pq.confidence,
      matchedRule: pq.matchedRule,
      turnHash: pq.turnHash,
    });
  }

  function buildPendingPermissionSignature(pp) {
    if (!pp) return '';
    return JSON.stringify({
      kind: pp.kind,
      promptText: pp.promptText,
      actionButtons: pp.actionButtons,
      source: pp.source,
      permissionHash: pp.permissionHash,
    });
  }

  function collectCandidateButtonsForPermission(container) {
    const out = [];
    const seen = new Set();
    const rawBtns = deepQuerySelectorAll(container, 'button, [role="button"]', {
      maxDepth: 3,
      skipHost: true,
      allMatches: true,
    });
    for (const btn of rawBtns) {
      if (!btn || seen.has(btn) || btn.closest?.(`#${HOST_ID}`)) continue;
      if (isControlDisabled(btn) || !isElementEffectivelyVisible(btn)) continue;
      seen.add(btn);
      const label = getControlLabel(btn) || String(btn.getAttribute?.('aria-label') || '').trim();
      if (label) out.push(label);
    }
    return out;
  }

  function detectPendingPermission() {
    const doc = getDoc();
    if (!doc) return null;

    const finalize = (candidate) => {
      if (!candidate) return null;
      const permissionHash = fnv1aHash(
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

    // 1. Active overlay dialogs ([role="dialog"], [role="alertdialog"], mat-dialog-container)
    // Intentionally NOT gated by isStreamingNow or latestTurnRole because MCP/tool permission
    // modals open mid-stream and inside .cdk-overlay-container AFTER the composer!
    const dialogs = deepQuerySelectorAll(doc, PERMISSION_DIALOG_SELECTOR, {
      maxDepth: 4,
      skipHost: true,
      allMatches: true,
    });
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const dlg = dialogs[i];
      if (!dlg || dlg.closest?.(`#${HOST_ID}`) || !isElementEffectivelyVisible(dlg)) continue;
      const btnLabels = collectCandidateButtonsForPermission(dlg);
      if (btnLabels.length === 0) continue;
      const text = extractStructuredDomText(dlg) || String(dlg.innerText || dlg.textContent || '');
      const hit = evaluatePermissionCandidate({ text, buttonLabels: btnLabels, source: 'dialog' });
      if (hit) return finalize(hit);
    }

    // Check latest turn ordering (so old answered/dismissed cards in earlier turns do NOT trigger!)
    const allTurns = deepQuerySelectorAll(
      doc,
      'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
      { maxDepth: 4, skipHost: true, allMatches: true },
    );
    const lastTurn = allTurns.length > 0 ? allTurns[allTurns.length - 1] : null;
    const isStaleTurnChild = (el) => {
      if (!lastTurn) return false;
      const elTurn = el.closest?.('user-query, model-response, [data-message-author-role]');
      return Boolean(elTurn && elTurn !== lastTurn);
    };

    // 2. Dedicated tool-consent / permission / confirmation custom cards
    const cards = deepQuerySelectorAll(doc, PERMISSION_CARD_SELECTOR, {
      maxDepth: 4,
      skipHost: true,
      allMatches: true,
    });
    for (let i = cards.length - 1; i >= 0; i--) {
      const card = cards[i];
      if (!card || card.closest?.(`#${HOST_ID}`) || card.closest?.('nav, aside, mat-sidenav, header')) continue;
      if (!isElementEffectivelyVisible(card) || isStaleTurnChild(card)) continue;
      const btnLabels = collectCandidateButtonsForPermission(card);
      if (btnLabels.length === 0) continue;
      const text = extractStructuredDomText(card) || String(card.innerText || card.textContent || '');
      const hit = evaluatePermissionCandidate({ text, buttonLabels: btnLabels, source: 'permission_card' });
      if (hit) return finalize(hit);
    }

    // 3. Inline confirmation / permission banner inside the latest model response
    if (lastTurn) {
      const tag = String(lastTurn.tagName || '').toLowerCase();
      const roleAttr = String(lastTurn.getAttribute?.('data-message-author-role') || '').toLowerCase();
      const isModelTurn = tag === 'model-response' || roleAttr === 'model';
      if (isModelTurn) {
        const inlineRegions = deepQuerySelectorAll(lastTurn, PERMISSION_INLINE_CONTAINER_SELECTOR, {
          maxDepth: 3,
          skipHost: true,
          allMatches: true,
        });
        for (let i = inlineRegions.length - 1; i >= 0; i--) {
          const region = inlineRegions[i];
          if (!region || !isElementEffectivelyVisible(region)) continue;
          const btnLabels = collectCandidateButtonsForPermission(region);
          if (btnLabels.length === 0) continue;
          const text = extractStructuredDomText(region) || String(region.innerText || region.textContent || '');
          const hit = evaluatePermissionCandidate({
            text,
            buttonLabels: btnLabels,
            source: 'inline_confirmation',
          });
          if (hit) return finalize(hit);
        }

        // Scoped fallback: inspect each candidate permission button's nearest local block/group
        // (never the entire model-response prose, avoiding false positives when long replies mention "MCP"/"permission").
        const scopedBtns = deepQuerySelectorAll(lastTurn, 'button, [role="button"]', {
          maxDepth: 3,
          skipHost: true,
          allMatches: true,
        }).filter((b) => b && !b.closest?.(`#${HOST_ID}`) && !isControlDisabled(b) && isElementEffectivelyVisible(b));
        const seenGroups = new Set();
        for (const btn of scopedBtns) {
          const bLbl = normalizeTextForMatch(getControlLabel(btn) || btn.getAttribute?.('aria-label') || '');
          if (!PERM_STRONG_ALLOW_RE.test(bLbl) && !PERM_CONDITIONAL_ALLOW_RE.test(bLbl)) continue;
          const groupEl = btn.closest?.('form, [role="group"], [role="region"], [role="alert"], fieldset, section, article') || btn.parentElement;
          if (!groupEl || groupEl === lastTurn || seenGroups.has(groupEl)) continue;
          seenGroups.add(groupEl);
          // Skip containers that wrap the entire message-content prose body
          if (groupEl.querySelector?.('message-content, .markdown')) continue;
          const grpBtns = collectCandidateButtonsForPermission(groupEl);
          if (!grpBtns.length) continue;
          const grpText = extractStructuredDomText(groupEl) || String(groupEl.innerText || groupEl.textContent || '');
          const hit = evaluatePermissionCandidate({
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

  function computePendingQuestion({ streaming, domMeta, baseText = '', turnHash = '', classification = null } = {}) {
    if (streaming || !domMeta || domMeta.latestTurnRole !== 'assistant') {
      return null;
    }
    const detected = detectAssistantQuestion(baseText, {
      classification,
      hasDecisionCard: Boolean(domMeta.awaitingUserDecisionCard),
      decisionCard: domMeta.decisionCard || null,
      latestTurnRole: domMeta.latestTurnRole,
    });
    if (!detected) return null;
    const effectiveTurnHash =
      turnHash ||
      (domMeta.decisionCard?.questionText
        ? fnv1aHash(`${state.chatId || ''}:card:${domMeta.decisionCard.questionText}`)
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

  function pullSnapshot() {
    syncChatUrl();
    state.shadowRootCache = { root: null, ts: 0, roots: [] };
    const doc = getDoc();
    const audit = auditSelectors();
    emitSelectorHealthIfChanged(audit.selectorHealth);
    const streaming = isStreamingNow(audit);
    const disconnectSignal = collectDisconnectSignal();
    const domMeta = inspectConversationDomMeta();
    const extracted = streaming
      ? { text: '', baseText: '' }
      : extractLatestAssistantText({ skipIfIdleUnchanged: false, cachedChips: domMeta.chips });
    const assistantText = extracted.text || '';
    const baseText = extracted.baseText || '';
    const classification = classifyAssistantTurn(assistantText, {
      hasDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
    });
    const turnHash = assistantText ? fnv1aHash(`${state.chatId || ''}:${assistantText}`) : '';
    const pendingQuestion = computePendingQuestion({
      streaming,
      domMeta,
      baseText,
      turnHash,
      classification,
    });
    const pendingPermission = detectPendingPermission();
    const errorBanner = collectErrorBanner({ lastTurnText: baseText });
    const mcpToolFailure = detectMcpToolFailure(baseText, errorBanner);
    const truncationSignal = streaming
      ? { truncated: false, reason: null, continueButtonFound: false }
      : detectResponseTruncation(baseText, doc);
    const liveTelemetry = collectLiveTelemetry({
      audit,
      domMeta,
      baseText,
      errorBanner,
      mcpToolFailure,
      truncationSignal,
      pendingQuestion,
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
      selectorHealth: audit.selectorHealth,
      disconnectSignal,
      errorBanner: errorBanner.detected ? errorBanner : null,
      mcpToolFailure: mcpToolFailure.detected ? mcpToolFailure : null,
      truncationSignal,
      latestTurnRole: domMeta.latestTurnRole,
      mentionedCycleIds: domMeta.mentionedCycleIds,
      mentionedConversationIds: domMeta.mentionedConversationIds,
      mentionedRepoHints: domMeta.mentionedRepoHints,
      continueChipLabel: domMeta.continueChipLabel,
      awaitingUserDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
      decisionCard: domMeta.decisionCard,
      assistantText,
      turnHash,
      classification,
      pendingQuestion,
      pendingPermission,
      liveTelemetry,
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

  function dispatchPointerAndClick(el) {
    if (!el) return;
    const PtrEv = root.PointerEvent || root.MouseEvent || root.Event;
    const MouseEv = root.MouseEvent || root.Event;
    if (typeof el.dispatchEvent === 'function') {
      try {
        if (PtrEv) el.dispatchEvent(new PtrEv('pointerdown', { bubbles: true, cancelable: true }));
        if (MouseEv) el.dispatchEvent(new MouseEv('mousedown', { bubbles: true, cancelable: true }));
      } catch {
        // ignore synthetic pointer errors on mocks
      }
    }
    el.click?.();
  }

  function dispatchKeyupSpace(composer) {
    const KbEvent = root.KeyboardEvent || root.Event;
    if (!composer || typeof composer.dispatchEvent !== 'function' || !KbEvent) return;
    try {
      composer.dispatchEvent(
        new KbEvent('keyup', {
          key: ' ',
          code: 'Space',
          keyCode: 32,
          which: 32,
          bubbles: true,
          cancelable: true,
        }),
      );
    } catch {
      // ignore synthetic keyboard errors
    }
  }

  function setCaretInComposer(composer, { collapseToEnd = false } = {}) {
    const doc = getDoc();
    if (!doc || typeof doc.createRange !== 'function') return;
    try {
      const sel = root.getSelection?.();
      if (!sel) return;
      const range = doc.createRange();
      range.selectNodeContents(composer);
      if (collapseToEnd && typeof range.collapse === 'function') {
        range.collapse(false);
      }
      sel.removeAllRanges?.();
      sel.addRange?.(range);
    } catch {
      // ignore selection errors in headless/mock DOMs
    }
  }

  function insertChunk(composer, chunk, { replace = false, preserveMention = false } = {}) {
    if (!composer) return { ok: false, tier: null };
    const doc = getDoc();
    const rawChunk = String(chunk || '');
    if (!rawChunk) return { ok: !isComposerEmpty(composer), tier: null };

    if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      if (replace) {
        setNativeInputValue(composer, rawChunk);
      } else {
        const cur = String(composer.value || '');
        setNativeInputValue(composer, cur ? `${cur}${rawChunk}` : rawChunk);
      }
      dispatchInputEvents(composer, rawChunk);
      return { ok: !isComposerEmpty(composer), tier: 'dom' };
    }

    const normExpected = normalizeTextForMatch(rawChunk).slice(0, 24);
    const hadMentionBefore = Boolean(preserveMention && composer.querySelector?.(INLINE_MENTION_NODE_SELECTOR));

    // Tier A: Unconditional execCommand('insertText')
    try {
      setCaretInComposer(composer, { collapseToEnd: !replace });
      const execOk = Boolean(doc?.execCommand?.('insertText', false, rawChunk));
      const afterA = normalizeTextForMatch(composer.textContent || '');
      const mentionOkA = !hadMentionBefore || Boolean(composer.querySelector?.(INLINE_MENTION_NODE_SELECTOR));
      if (execOk && mentionOkA && !isComposerEmpty(composer) && (!normExpected || afterA.includes(normExpected))) {
        return { ok: true, tier: 'execCommand' };
      }
    } catch {
      // fall through to Tier B
    }

    // Tier B: Synthetic ClipboardEvent('paste')
    if (typeof root.ClipboardEvent === 'function' && typeof composer.dispatchEvent === 'function') {
      try {
        let dt = null;
        if (typeof root.DataTransfer === 'function') {
          dt = new root.DataTransfer();
          dt.setData('text/plain', rawChunk);
        } else {
          dt = {
            types: ['text/plain'],
            getData: (t) => (t === 'text/plain' ? rawChunk : ''),
          };
        }
        const pasteEv = new root.ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        composer.dispatchEvent(pasteEv);
        const afterB = normalizeTextForMatch(composer.textContent || '');
        const mentionOkB = !hadMentionBefore || Boolean(composer.querySelector?.(INLINE_MENTION_NODE_SELECTOR));
        if (mentionOkB && !isComposerEmpty(composer) && (!normExpected || afterB.includes(normExpected))) {
          return { ok: true, tier: 'paste' };
        }
      } catch {
        // fall through to Tier C
      }
    }

    // Tier C: Structured DOM <p> + Events
    composer.classList?.remove?.('ql-blank');
    const mentionEl = preserveMention ? composer.querySelector?.(INLINE_MENTION_NODE_SELECTOR) : null;
    if (mentionEl) {
      appendTextPreservingMention(composer, mentionEl, rawChunk.trimStart());
    } else if (replace) {
      populateContentEditableLines(composer, rawChunk);
    } else {
      const cur = String(composer.textContent || '');
      populateContentEditableLines(composer, cur ? `${cur}${rawChunk}` : rawChunk);
    }
    dispatchInputEvents(composer, rawChunk);
    dispatchKeyupSpace(composer);
    return { ok: !isComposerEmpty(composer), tier: 'dom' };
  }

  function findVisibleMentionOption() {
    const doc = getDoc();
    if (!doc) return null;
    const options = deepQuerySelectorAll(doc, MENTION_OPTION_SELECTOR, {
      maxDepth: 4,
      skipHost: true,
      allMatches: true,
    });
    for (const opt of options) {
      if (!opt || opt.closest?.(`#${HOST_ID}`)) continue;
      if (!isElementEffectivelyVisible(opt)) continue;
      const normalized = normalizeTextForMatch(extractStructuredDomText(opt) || opt.textContent || '');
      if (MENTION_OPTION_TEXT_RE.test(normalized)) {
        return opt;
      }
    }
    return null;
  }

  async function waitForMentionOption(timeoutMs = 900) {
    const immediate = findVisibleMentionOption();
    if (immediate) return immediate;
    if (timeoutMs <= 0) return null;

    const doc = getDoc();
    return new Promise((resolve) => {
      let settled = false;
      let pollId = null;
      let timeoutId = null;
      let overlayObs = null;

      const finish = (opt) => {
        if (settled) return;
        settled = true;
        clearInterval(pollId);
        clearTimeout(timeoutId);
        try {
          overlayObs?.disconnect?.();
        } catch {
          // ignore
        }
        resolve(opt || null);
      };

      const check = () => {
        const found = findVisibleMentionOption();
        if (found) finish(found);
      };

      if (typeof root.MutationObserver === 'function' && doc) {
        const overlayRoot =
          deepQuerySelectorAll(doc, '.cdk-overlay-container', { allMatches: false })[0] ||
          doc.documentElement ||
          null;
        if (overlayRoot) {
          try {
            overlayObs = new root.MutationObserver(check);
            overlayObs.observe(overlayRoot, { childList: true, subtree: true });
          } catch {
            overlayObs = null;
          }
        }
      }

      const pollMs = Math.min(60, Math.max(10, Math.floor(timeoutMs / 4)));
      pollId = setInterval(check, pollMs);
      pollId?.unref?.();
      timeoutId = setTimeout(() => finish(findVisibleMentionOption()), timeoutMs);
      timeoutId?.unref?.();
    });
  }

  async function insertPromptWithMention(
    composer,
    rawText,
    { ensureMention = true, force = true, mentionTimeoutMs, stepDelayMs = 100 } = {},
  ) {
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return { ok: false, reason: 'empty_prompt' };
    if (!composer) return { ok: false, reason: 'composer_not_found' };
    if (!force && !isComposerEmpty(composer)) {
      return { ok: false, reason: 'composer_not_empty' };
    }

    composer.focus?.();
    const shouldEnsureMention = ensureMention !== false;
    if (!shouldEnsureMention) {
      const res = insertChunk(composer, trimmed, { replace: true });
      return { ok: res.ok, insertionTier: res.tier, mentionChipResolved: false };
    }

    const fullText = ensureOrchestratorMention(trimmed);
    const bodyAfterMention = fullText.startsWith(ORCHESTRATOR_MENTION_PREFIX)
      ? fullText.slice(ORCHESTRATOR_MENTION_PREFIX.length)
      : '';

    // Phase 1: Insert ONLY '@Agy Gemini Orchestrator' so caret triggers the mention autocomplete menu
    const phase1 = insertChunk(composer, ORCHESTRATOR_MENTION, { replace: true });
    if (!phase1.ok) {
      return { ok: false, insertionTier: phase1.tier, mentionChipResolved: false, reason: 'insert_failed' };
    }
    let insertionTier = phase1.tier;

    // Phase 2: Wait up to mentionTimeoutMs (900ms default) for mention menu option and click it
    const effectiveMentionTimeout =
      mentionTimeoutMs !== undefined
        ? Number(mentionTimeoutMs)
        : Number(stepDelayMs) <= 20
          ? 25
          : 900;
    const matchedOption = await waitForMentionOption(effectiveMentionTimeout);
    let mentionChipResolved = false;

    if (matchedOption) {
      dispatchPointerAndClick(matchedOption);
      mentionChipResolved = true;
      const chipWaitCap = Number(stepDelayMs) <= 20 ? 20 : 250;
      const chipStart = Date.now();
      while (
        !composer.querySelector?.(INLINE_MENTION_NODE_SELECTOR) &&
        Date.now() - chipStart < chipWaitCap
      ) {
        await sleepMs(25);
      }
    }

    // Phase 3: Append body preserving inline mention chip
    if (bodyAfterMention) {
      const normBody = normalizeTextForMatch(bodyAfterMention);
      const curNorm = normalizeTextForMatch(extractStructuredDomText(composer) || composer.textContent || '')
        .replace(/^@?agy gemini orchestrator[\s,.:;]*/, '');
      if (!normBody || !curNorm.includes(normBody)) {
        const phase3 = insertChunk(composer, ` ${bodyAfterMention}`, {
          replace: false,
          preserveMention: mentionChipResolved,
        });
        if (phase3.tier) insertionTier = phase3.tier;
      }
    }

    // Phase 4: Angular readiness check for enabled Send button
    const readyMaxMs = Number(stepDelayMs) <= 20 ? 25 : 400;
    const readyStart = Date.now();
    let nudged = false;
    while (Date.now() - readyStart < readyMaxMs) {
      const sendReady = queryFirstMatching(state.customSelectors.sendButton, {
        enabledOnly: true,
        fallbackGroup: 'sendButton',
      });
      if (sendReady.el) break;
      const elapsed = Date.now() - readyStart;
      if (!nudged && elapsed >= 150) {
        nudged = true;
        dispatchInputEvents(composer, bodyAfterMention || ORCHESTRATOR_MENTION);
      }
      await sleepMs(Math.min(50, Math.max(10, readyMaxMs - elapsed)));
    }

    state.pendingMentionBody = '';
    return {
      ok: !isComposerEmpty(composer),
      insertionTier,
      mentionChipResolved,
    };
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

    const compMatch = queryFirstMatching(state.customSelectors.composer, { fallbackGroup: 'composer' });
    const composer = compMatch.el;
    if (!composer) {
      return { ok: false, inserted: false, reason: 'composer_not_found' };
    }
    if (!force && !isComposerEmpty(composer)) {
      return { ok: false, inserted: false, reason: 'composer_not_empty' };
    }

    composer.focus?.();
    const res = insertChunk(composer, text, { replace: true });
    if (res.ok) {
      state.pendingMentionBody = shouldEnsureMention ? bodyAfterMention : '';
    }
    return {
      ok: res.ok,
      inserted: res.ok,
      insertionTier: res.tier,
      ...(res.ok ? {} : { reason: 'insert_failed' }),
    };
  }

  function stepResolveMention() {
    const matchedOption = findVisibleMentionOption();
    if (!matchedOption) {
      return { ok: true, resolvedChip: false };
    }

    dispatchPointerAndClick(matchedOption);
    const composer = queryFirstMatching(state.customSelectors.composer, { fallbackGroup: 'composer' }).el;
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
          insertChunk(composer, ` ${body}`, { replace: false, preserveMention: true });
        }
      }
    }
    state.pendingMentionBody = '';
    return { ok: true, resolvedChip: true };
  }

  function dispatchEnterKey(composer) {
    if (!composer || typeof composer.dispatchEvent !== 'function') return false;
    const KbEvent = root.KeyboardEvent || root.Event;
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

  function stepSubmitPrompt() {
    state.pendingMentionBody = '';
    const compMatch = queryFirstMatching(state.customSelectors.composer, { fallbackGroup: 'composer' });
    const composer = compMatch.el;
    const sendMatch = queryFirstMatching(state.customSelectors.sendButton, {
      enabledOnly: true,
      fallbackGroup: 'sendButton',
    });
    let clickedButton = false;
    let enterDispatched = false;
    if (sendMatch.el) {
      dispatchPointerAndClick(sendMatch.el);
      clickedButton = true;
    } else if (composer) {
      enterDispatched = dispatchEnterKey(composer);
    }
    const immediateVerified = (Boolean(composer) && isComposerEmpty(composer)) || isStreamingNow(auditSelectors());
    return { ok: true, clickedButton, enterDispatched, immediateVerified };
  }

  function stepVerifyPrompt() {
    const comp = queryFirstMatching(state.customSelectors.composer, { fallbackGroup: 'composer' }).el;
    const postAudit = auditSelectors();
    const verified = (Boolean(comp) && isComposerEmpty(comp)) || isStreamingNow(postAudit);
    return { ok: verified, sent: verified, verified, ...(verified ? {} : { reason: 'send_unverified' }) };
  }

  function countUserTurns() {
    const doc = getDoc();
    if (!doc) return [];
    return deepQuerySelectorAll(doc, 'user-query, [data-message-author-role="user"]', {
      maxDepth: 4,
      skipHost: true,
      allMatches: true,
    });
  }

  async function verifyPromptSubmission(
    composer,
    bodyText,
    {
      clickedButton = false,
      enterDispatched = false,
      preUserCount = 0,
      preStreaming = false,
      verifyTimeoutMs = 2500,
    } = {},
  ) {
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
    const startedAt = Date.now();
    const promptFingerprint = normalizeTextForMatch(bodyText).slice(0, 64);
    const fpPrefix = promptFingerprint.slice(0, 24);
    const tickMs = verifyTimeoutMs <= 100 ? 15 : 150;
    let retriedAlt = false;

    const checkSignals = (allowSilver) => {
      const userTurns = countUserTurns();
      const postUserCount = userTurns.length;
      const compEmpty = isComposerEmpty(composer);
      const streamingNow = isStreamingNow(auditSelectors());

      if (postUserCount > preUserCount) {
        const latestUserText = normalizeTextForMatch(userTurns[postUserCount - 1]?.textContent || '');
        if (!fpPrefix || latestUserText.includes(fpPrefix) || compEmpty) {
          return {
            verified: true,
            verificationSignal: 'user_turn_added',
            postUserCount,
          };
        }
      }

      if (!preStreaming && streamingNow && compEmpty) {
        return {
          verified: true,
          verificationSignal: 'streaming_started',
          postUserCount,
        };
      }

      if (allowSilver && compEmpty) {
        const domMeta = inspectConversationDomMeta();
        if (domMeta.latestTurnRole === 'user') {
          return {
            verified: true,
            verificationSignal: 'composer_cleared_user_turn',
            postUserCount,
          };
        }
        if (clickedButton || enterDispatched) {
          return {
            verified: true,
            verificationSignal: 'composer_cleared',
            postUserCount,
          };
        }
      }
      return null;
    };

    const immediate = checkSignals(false);
    if (immediate) {
      return { ...immediate, latencyMs: Date.now() - startedAt, errorReason: null };
    }

    while (Date.now() - startedAt < verifyTimeoutMs) {
      const elapsed = Date.now() - startedAt;
      if (!retriedAlt && verifyTimeoutMs >= 1200 && elapsed >= 1000 && !isComposerEmpty(composer)) {
        retriedAlt = true;
        if (clickedButton) {
          enterDispatched = dispatchEnterKey(composer) || enterDispatched;
        } else {
          const altSend = queryFirstMatching(state.customSelectors.sendButton, {
            enabledOnly: true,
            fallbackGroup: 'sendButton',
          }).el;
          if (altSend) {
            dispatchPointerAndClick(altSend);
            clickedButton = true;
          }
        }
      }
      const remaining = verifyTimeoutMs - (Date.now() - startedAt);
      if (remaining > 0) {
        await sleepMs(Math.min(tickMs, remaining));
      }
      const allowSilver = Date.now() - startedAt >= Math.min(1800, verifyTimeoutMs);
      const hit = checkSignals(allowSilver);
      if (hit) {
        return { ...hit, latencyMs: Date.now() - startedAt, errorReason: null };
      }
    }

    const finalHit = checkSignals(true);
    if (finalHit) {
      return { ...finalHit, latencyMs: Date.now() - startedAt, errorReason: null };
    }

    return {
      verified: false,
      verificationSignal: null,
      postUserCount: countUserTurns().length,
      latencyMs: Date.now() - startedAt,
      errorReason: 'send_unverified',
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

  async function actuateDecision(request = {}) {
    const {
      mode = 'card_option',
      deliveryId = null,
      emitDeliveryResult = true,
      _emitResult = true,
      optionIndices = [],
      optionLabels = [],
      freeText = '',
      promptText = '',
      imageAttachment = null,
      ensureMention = true,
      force = true,
      stepDelayMs = 100,
      verifyDelayMs = 900,
      verifyTimeoutMs = undefined,
      mentionTimeoutMs = undefined,
    } = request || {};

    const finalizeResult = (res) => {
      const out = {
        deliveryId: deliveryId || null,
        ...res,
      };
      if (deliveryId && emitDeliveryResult !== false && _emitResult !== false) {
        emitToDesktop('delivery_result', {
          chatId: state.chatId,
          url: getLocationHref(),
          ...out,
        });
      }
      return out;
    };

    if (imageAttachment && typeof imageAttachment === 'object' && imageAttachment.dataUrl) {
      const imgRes = await attachImageAndPrompt({
        dataUrl: imageAttachment.dataUrl,
        fileName: imageAttachment.fileName || 'capture.png',
        mimeType: imageAttachment.mimeType || 'image/png',
        promptText: promptText || freeText,
        ensureMention,
        force,
        deliveryId: null,
        _emitResult: false,
        stepDelayMs,
        verifyTimeoutMs,
        mentionTimeoutMs,
      });
      return finalizeResult(imgRes);
    }

    const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
    const reqLabels = (Array.isArray(optionLabels) ? optionLabels : [])
      .map((l) => String(l || '').trim())
      .filter(Boolean);

    const runComposerFallback = async (actuatedMode, rawText) => {
      const startedAt = Date.now();
      const text = String(rawText || '').trim();
      if (!text) {
        return finalizeResult({
          ok: false,
          actuatedMode,
          sent: false,
          verified: false,
          reason: 'empty_prompt',
          errorReason: 'empty_prompt',
          latencyMs: 0,
        });
      }

      const audit = auditSelectors();
      if (!force && isStreamingNow(audit)) {
        return finalizeResult({
          ok: false,
          actuatedMode,
          sent: false,
          verified: false,
          reason: 'streaming_active',
          errorReason: 'streaming_active',
          latencyMs: 0,
        });
      }
      if (!force && isUserTypingActive()) {
        return finalizeResult({
          ok: false,
          actuatedMode,
          sent: false,
          verified: false,
          reason: 'user_typing',
          errorReason: 'user_typing',
          latencyMs: 0,
        });
      }

      const composer = queryFirstMatching(state.customSelectors.composer, {
        fallbackGroup: 'composer',
      }).el;
      if (!composer) {
        return finalizeResult({
          ok: false,
          actuatedMode,
          sent: false,
          verified: false,
          reason: 'composer_not_found',
          errorReason: 'composer_not_found',
          latencyMs: 0,
        });
      }
      if (!force && !isComposerEmpty(composer)) {
        return finalizeResult({
          ok: false,
          actuatedMode,
          sent: false,
          verified: false,
          reason: 'composer_not_empty',
          errorReason: 'composer_not_empty',
          latencyMs: 0,
        });
      }

      const preUserCount = countUserTurns().length;
      const preStreaming = isStreamingNow(audit);
      const shouldEnsureMention = ensureMention !== false;

      const ins = await insertPromptWithMention(composer, text, {
        ensureMention: shouldEnsureMention,
        force,
        mentionTimeoutMs,
        stepDelayMs,
      });
      if (!ins.ok) {
        return finalizeResult({
          ok: false,
          actuatedMode,
          sent: false,
          verified: false,
          insertionTier: ins.insertionTier || null,
          mentionChipResolved: Boolean(ins.mentionChipResolved),
          resolvedChip: Boolean(ins.mentionChipResolved),
          preUserCount,
          postUserCount: countUserTurns().length,
          reason: ins.reason || 'insert_failed',
          errorReason: ins.reason || 'insert_failed',
          latencyMs: Date.now() - startedAt,
        });
      }

      const submitRes = stepSubmitPrompt();
      const effectiveVerifyTimeout =
        verifyTimeoutMs !== undefined
          ? Number(verifyTimeoutMs)
          : Number(verifyDelayMs) <= 50
            ? 60
            : 2500;
      const verifyRes = await verifyPromptSubmission(composer, text, {
        clickedButton: submitRes.clickedButton,
        enterDispatched: submitRes.enterDispatched,
        preUserCount,
        preStreaming,
        verifyTimeoutMs: effectiveVerifyTimeout,
      });

      return finalizeResult({
        ok: verifyRes.verified,
        actuatedMode,
        sent: verifyRes.verified,
        verified: verifyRes.verified,
        verificationSignal: verifyRes.verificationSignal,
        insertionTier: ins.insertionTier || null,
        mentionChipResolved: Boolean(ins.mentionChipResolved),
        resolvedChip: Boolean(ins.mentionChipResolved),
        preUserCount,
        postUserCount: verifyRes.postUserCount,
        latencyMs: Date.now() - startedAt,
        errorReason: verifyRes.errorReason || null,
        ...(verifyRes.verified ? {} : { reason: verifyRes.errorReason || 'send_unverified' }),
      });
    };

    if (mode === 'composer_prompt') {
      return runComposerFallback('composer_prompt', promptText || freeText);
    }

    const doc = getDoc();
    const turns = doc
      ? deepQuerySelectorAll(
          doc,
          'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
          { maxDepth: 4, skipHost: true, allMatches: true },
        )
      : [];
    const assistantMatch = queryLastMatching(state.customSelectors.assistantMessage, {
      fallbackGroup: 'assistantMessage',
    });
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
      return finalizeResult({
        ok: false,
        actuatedMode: 'card_option',
        reason: 'decision_card_not_found',
        errorReason: 'decision_card_not_found',
      });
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
      return finalizeResult({
        ok: false,
        actuatedMode: 'card_option',
        reason: 'no_matching_control',
        errorReason: 'no_matching_control',
      });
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

    return finalizeResult({
      ok: true,
      verified: true,
      actuatedMode: 'card_option',
      clickedIndices,
      clickedLabels,
      filledFreeText,
      submittedCard,
      errorReason: null,
    });
  }

  async function sendPrompt(promptText, opts = {}) {
    return actuateDecision({
      mode: 'composer_prompt',
      deliveryId: opts?.deliveryId || null,
      promptText,
      ensureMention: opts?.ensureMention !== false,
      force: Boolean(opts?.force),
      stepDelayMs: opts?.stepDelayMs ?? 100,
      verifyDelayMs: opts?.verifyDelayMs ?? 900,
      verifyTimeoutMs: opts?.verifyTimeoutMs,
      mentionTimeoutMs: opts?.mentionTimeoutMs,
    });
  }

  async function retryLastTurn({ deliveryId = null, verifyTimeoutMs = 2000 } = {}) {
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
    const doc = getDoc();
    if (!doc) {
      return {
        ...(deliveryId ? { deliveryId } : {}),
        ok: false,
        verified: false,
        errorReason: 'document_unavailable',
        reason: 'document_unavailable',
      };
    }

    const checkStreamingStarted = async () => {
      const start = Date.now();
      const cap = Math.max(50, Number(verifyTimeoutMs) || 2000);
      while (Date.now() - start < cap) {
        if (isStreamingNow(auditSelectors())) return true;
        await sleepMs(Math.min(100, cap - (Date.now() - start)));
      }
      return isStreamingNow(auditSelectors());
    };

    const retryMatch = queryFirstMatching(state.customSelectors.retryButton, {
      visibleOnly: true,
      enabledOnly: true,
      fallbackGroup: 'retryButton',
    });
    if (retryMatch.el) {
      dispatchPointerAndClick(retryMatch.el);
      const streamingStarted = await checkStreamingStarted();
      return {
        ...(deliveryId ? { deliveryId } : {}),
        ok: true,
        verified: true,
        verificationSignal: 'retry_button_clicked',
        method: 'retry_button',
        streamingStarted,
        errorReason: null,
      };
    }

    const latestResp = queryLastMatching(state.customSelectors.assistantMessage, {
      fallbackGroup: 'assistantMessage',
    }).el;
    const scope = latestResp?.closest?.('model-response, [data-message-author-role="model"]') || latestResp || doc;
    const moreBtns = deepQuerySelectorAll(
      scope,
      'button[aria-label*="More" i], button[aria-label*="Mais" i]',
      { maxDepth: 4, skipHost: true, allMatches: true },
    ).filter((b) => isElementEffectivelyVisible(b) && !isControlDisabled(b));

    if (moreBtns.length > 0) {
      dispatchPointerAndClick(moreBtns[moreBtns.length - 1]);
      await sleepMs(80);
      const menuItems = deepQuerySelectorAll(
        doc,
        '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container button, [role="menu"] [role="menuitem"]',
        { maxDepth: 4, skipHost: true, allMatches: true },
      ).filter((item) => isElementEffectivelyVisible(item) && !isControlDisabled(item));
      for (const item of menuItems) {
        const label = normalizeTextForMatch(item.getAttribute?.('aria-label') || item.textContent || '');
        if (/^(?:regenerate|gerar novamente|try again|tentar novamente|refazer|retry)$/.test(label)) {
          dispatchPointerAndClick(item);
          const streamingStarted = await checkStreamingStarted();
          return {
            ...(deliveryId ? { deliveryId } : {}),
            ok: true,
            verified: true,
            verificationSignal: 'more_menu_regenerate_clicked',
            method: 'more_menu_regenerate',
            streamingStarted,
            errorReason: null,
          };
        }
      }
    }

    return {
      ...(deliveryId ? { deliveryId } : {}),
      ok: false,
      verified: false,
      errorReason: 'retry_button_not_found',
      reason: 'retry_button_not_found',
    };
  }

  function clickContinueGenerating({ deliveryId = null } = {}) {
    const match = queryFirstMatching(
      state.customSelectors.continueButton || DEFAULT_SELECTORS.continueButton,
      { visibleOnly: true, enabledOnly: true, fallbackGroup: 'continueButton' },
    );
    if (!match.el) {
      return {
        ...(deliveryId ? { deliveryId } : {}),
        ok: false,
        verified: false,
        clicked: false,
        errorReason: 'continue_button_not_found',
        reason: 'continue_button_not_found',
      };
    }
    dispatchPointerAndClick(match.el);
    return {
      ...(deliveryId ? { deliveryId } : {}),
      ok: true,
      verified: true,
      verificationSignal: 'continue_button_clicked',
      clicked: true,
      selector: match.selector,
      errorReason: null,
    };
  }

  function exportRecentTurns(maxTurnsOrOpts = 4, opts = {}) {
    const resolvedOpts =
      maxTurnsOrOpts && typeof maxTurnsOrOpts === 'object'
        ? maxTurnsOrOpts
        : opts && typeof opts === 'object'
          ? opts
          : {};
    const rawLimit =
      maxTurnsOrOpts && typeof maxTurnsOrOpts === 'object' ? maxTurnsOrOpts.maxTurns : maxTurnsOrOpts;
    const requestId = resolvedOpts.requestId ? String(resolvedOpts.requestId) : null;
    const shouldEmit = resolvedOpts._emitResult !== false;
    const doc = getDoc();
    const limit = Math.max(1, Math.min(20, Number(rawLimit) || 4));
    if (!doc) {
      return { ok: false, ...(requestId ? { requestId } : {}), chatId: state.chatId, turns: [] };
    }
    const allTurns = deepQuerySelectorAll(
      doc,
      'user-query, model-response, [data-message-author-role="user"], [data-message-author-role="model"]',
      { maxDepth: 4, skipHost: true, allMatches: true },
    );
    const slice = allTurns.slice(-limit);
    const turns = slice
      .map((el) => {
        const tag = String(el?.tagName || '').toLowerCase();
        const roleAttr = String(el?.getAttribute?.('data-message-author-role') || '').toLowerCase();
        const role = tag === 'user-query' || roleAttr === 'user' ? 'user' : 'assistant';
        const raw = extractStructuredDomText(el) || String(el?.innerText || el?.textContent || '');
        const text = String(raw || '').replace(/\u200B/g, '').trim().slice(0, 1200);
        return { role, text };
      })
      .filter((t) => t.text.length > 0);
    const result = {
      ok: true,
      ...(requestId ? { requestId } : {}),
      chatId: state.chatId,
      url: getLocationHref(),
      turns,
    };
    if (shouldEmit) {
      emitToDesktop('export_turns_result', result);
    }
    return result;
  }

  function decodeBase64ToBytes(b64) {
    const clean = String(b64 || '').replace(/\s+/g, '');
    if (typeof root.atob === 'function') {
      const bin = root.atob(clean);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
    if (typeof Buffer === 'function') {
      return new Uint8Array(Buffer.from(clean, 'base64'));
    }
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const out = [];
    let buf = 0;
    let bits = 0;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (ch === '=') break;
      const val = alphabet.indexOf(ch);
      if (val === -1) continue;
      buf = (buf << 6) | val;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((buf >> bits) & 0xff);
      }
    }
    return new Uint8Array(out);
  }

  const IMAGE_PREVIEW_SELECTOR =
    'img[src^="blob:"], img[src^="data:"], [data-test-id*="image-preview" i], .file-preview-container, uploader-file-preview';

  function findImagePreview() {
    const doc = getDoc();
    if (!doc) return null;
    const comp = queryFirstMatching(state.customSelectors.composer, { fallbackGroup: 'composer' }).el;
    const scope =
      comp?.closest?.('form, input-area-v2, .input-area-container, [class*="input-area"], rich-textarea') || doc;
    const previews = deepQuerySelectorAll(scope, IMAGE_PREVIEW_SELECTOR, {
      maxDepth: 4,
      skipHost: true,
      allMatches: true,
    }).filter((el) => !el.closest?.(`#${HOST_ID}, model-response, user-query`) && isElementEffectivelyVisible(el));
    return previews[0] || null;
  }

  async function attachImageAndPrompt({
    dataUrl = '',
    fileName = 'capture.png',
    mimeType = 'image/png',
    promptText = '',
    ensureMention = true,
    force = true,
    deliveryId = null,
    emitDeliveryResult = true,
    _emitResult = true,
    stepDelayMs = 100,
    verifyTimeoutMs = undefined,
    mentionTimeoutMs = undefined,
    previewWaitMs = 600,
    uploadWaitMs = 3000,
  } = {}) {
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
    const startedAt = Date.now();
    const m = String(dataUrl || '').trim().match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!m) {
      return {
        deliveryId,
        ok: false,
        verified: false,
        errorReason: 'invalid_image_data_url',
        reason: 'invalid_image_data_url',
      };
    }

    const resolvedMime = String(mimeType || m[1] || 'image/png');
    const bytes = decodeBase64ToBytes(m[2]);
    let fileObj = null;
    if (typeof root.File === 'function') {
      fileObj = new root.File([bytes], fileName || 'capture.png', { type: resolvedMime });
    } else if (typeof root.Blob === 'function') {
      fileObj = new root.Blob([bytes], { type: resolvedMime });
      fileObj.name = fileName || 'capture.png';
    } else {
      fileObj = { name: fileName || 'capture.png', type: resolvedMime, size: bytes.length, bytes };
    }

    const doc = getDoc();
    const composer = queryFirstMatching(state.customSelectors.composer, {
      fallbackGroup: 'composer',
    }).el;
    if (!composer) {
      return {
        deliveryId,
        ok: false,
        verified: false,
        errorReason: 'composer_not_found',
        reason: 'composer_not_found',
      };
    }

    composer.focus?.();
    let attachedMethod = null;
    let dt = null;
    if (typeof root.DataTransfer === 'function') {
      try {
        dt = new root.DataTransfer();
        if (dt.items && typeof dt.items.add === 'function') {
          dt.items.add(fileObj);
        }
      } catch {
        dt = null;
      }
    }
    if (!dt) {
      dt = {
        files: [fileObj],
        items: [{ kind: 'file', type: resolvedMime, getAsFile: () => fileObj }],
        types: ['Files'],
      };
    }

    // Tier A: Synthetic ClipboardEvent('paste') with File
    if (typeof root.ClipboardEvent === 'function' && typeof composer.dispatchEvent === 'function') {
      try {
        const pasteEv = new root.ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        composer.dispatchEvent(pasteEv);
        attachedMethod = 'paste';
      } catch {
        attachedMethod = null;
      }
    }

    const pollWaitPreview = async (capMs) => {
      const deadline = Date.now() + Math.max(0, Number(capMs) || 0);
      while (Date.now() < deadline) {
        const p = findImagePreview();
        if (p) return p;
        await sleepMs(Math.min(50, Math.max(10, deadline - Date.now())));
      }
      return findImagePreview();
    };

    let previewEl = await pollWaitPreview(previewWaitMs);

    // Tier B: Hidden input[type="file"] fallback
    if (!previewEl && doc) {
      const fileInputs = deepQuerySelectorAll(doc, 'input[type="file"]', {
        maxDepth: 4,
        skipHost: true,
        allMatches: true,
      });
      const fileInput = fileInputs[0] || null;
      if (fileInput) {
        try {
          Object.defineProperty(fileInput, 'files', {
            configurable: true,
            value: dt.files || [fileObj],
          });
        } catch {
          try {
            fileInput.files = dt.files || [fileObj];
          } catch {
            // ignore readonly files assignment error
          }
        }
        const Ev = root.Event;
        if (Ev && typeof fileInput.dispatchEvent === 'function') {
          fileInput.dispatchEvent(new Ev('change', { bubbles: true }));
          fileInput.dispatchEvent(new Ev('input', { bubbles: true }));
        }
        attachedMethod = 'file_input';
        previewEl = await pollWaitPreview(uploadWaitMs);
      }
    }

    // Wait for preview upload spinner (if any) to clear
    if (previewEl) {
      const upDeadline = Date.now() + Math.max(0, Number(uploadWaitMs) || 0);
      while (Date.now() < upDeadline) {
        const spinner = previewEl.querySelector?.('mat-spinner, mat-progress-bar, [role="progressbar"]');
        if (!spinner || !isElementEffectivelyVisible(spinner)) break;
        await sleepMs(50);
      }
    }

    if (!previewEl) {
      return {
        deliveryId,
        ok: false,
        verified: false,
        attachedMethod,
        previewFound: false,
        errorReason: 'image_attach_unverified',
        reason: 'image_attach_unverified',
        latencyMs: Date.now() - startedAt,
      };
    }

    const cleanPrompt = String(promptText || '').trim();
    if (!cleanPrompt) {
      return {
        deliveryId,
        ok: true,
        verified: true,
        attachedMethod,
        previewFound: true,
        latencyMs: Date.now() - startedAt,
        errorReason: null,
      };
    }

    const preUserCount = countUserTurns().length;
    const preStreaming = isStreamingNow(auditSelectors());
    const ins = await insertPromptWithMention(composer, cleanPrompt, {
      ensureMention: ensureMention !== false,
      force,
      mentionTimeoutMs,
      stepDelayMs,
    });
    if (!ins.ok) {
      return {
        deliveryId,
        ok: false,
        verified: false,
        attachedMethod,
        previewFound: true,
        insertionTier: ins.insertionTier || null,
        errorReason: ins.reason || 'insert_failed',
        reason: ins.reason || 'insert_failed',
        latencyMs: Date.now() - startedAt,
      };
    }

    const submitRes = stepSubmitPrompt();
    const effectiveVerifyTimeout =
      verifyTimeoutMs !== undefined
        ? Number(verifyTimeoutMs)
        : Number(stepDelayMs) <= 20
          ? 60
          : 2500;
    const verifyRes = await verifyPromptSubmission(composer, cleanPrompt, {
      clickedButton: submitRes.clickedButton,
      enterDispatched: submitRes.enterDispatched,
      preUserCount,
      preStreaming,
      verifyTimeoutMs: effectiveVerifyTimeout,
    });

    const out = {
      deliveryId,
      ok: verifyRes.verified,
      verified: verifyRes.verified,
      sent: verifyRes.verified,
      attachedMethod,
      previewFound: true,
      verificationSignal: verifyRes.verificationSignal,
      insertionTier: ins.insertionTier || null,
      mentionChipResolved: Boolean(ins.mentionChipResolved),
      resolvedChip: Boolean(ins.mentionChipResolved),
      preUserCount,
      postUserCount: verifyRes.postUserCount,
      latencyMs: Date.now() - startedAt,
      errorReason: verifyRes.errorReason || null,
    };
    if (deliveryId && emitDeliveryResult !== false && _emitResult !== false) {
      emitToDesktop('delivery_result', { chatId: state.chatId, url: getLocationHref(), ...out });
    }
    return out;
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
    if (domMeta.awaitingUserDecisionCard) {
      clearToolActivityHold();
    }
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

  function emitQuestionStateIfChanged(pendingQuestion, domMeta = null) {
    const normalized = pendingQuestion || null;
    if (normalized) {
      clearToolActivityHold();
    }
    const sig = buildPendingQuestionSignature(normalized);
    if (sig === state.lastPendingQuestionSignature) return;
    state.lastPendingQuestionSignature = sig;
    state.lastPendingQuestion = normalized;
    emitToDesktop('question_state_changed', {
      chatId: state.chatId,
      url: getLocationHref(),
      conversationTitle: extractConversationTitle(),
      pendingQuestion: normalized,
      pendingPermission: state.lastPendingPermission || null,
      latestTurnRole: domMeta?.latestTurnRole || 'none',
      awaitingUserDecisionCard: Boolean(domMeta?.awaitingUserDecisionCard),
    });
  }

  function emitPermissionStateIfChanged(pendingPermission, domMeta = null) {
    const normalized = pendingPermission || null;
    if (normalized) {
      clearToolActivityHold();
    }
    const sig = buildPendingPermissionSignature(normalized);
    if (sig === state.lastPendingPermissionSignature) return;
    state.lastPendingPermissionSignature = sig;
    state.lastPendingPermission = normalized;
    emitToDesktop('permission_state_changed', {
      chatId: state.chatId,
      url: getLocationHref(),
      conversationTitle: extractConversationTitle(),
      pendingPermission: normalized,
      latestTurnRole: domMeta?.latestTurnRole || 'none',
      isStreaming: isStreamingNow(),
    });
  }

  function checkTurnQuiescence({
    forceRecheck = false,
    audit: providedAudit = null,
    fromHeartbeat = false,
    justFinishedStreaming = false,
  } = {}) {
    if (isTornDown) return;
    if (forceRecheck) {
      state.pendingForceRecheck = true;
    }
    clearTimeout(state.quiescenceTimer);
    state.quiescenceTimer = null;
    if (syncChatUrl()) {
      const navMeta = inspectConversationDomMeta();
      emitDecisionCardIfChanged(navMeta);
      emitQuestionStateIfChanged(null, navMeta);
      emitPermissionStateIfChanged(null, navMeta);
    }
    const effectiveForceRecheck = state.pendingForceRecheck;
    const audit = providedAudit || auditSelectors();
    emitSelectorHealthIfChanged(audit.selectorHealth);
    const streamingNow = isStreamingNow(audit);
    const wasStreaming = state.wasStreaming || justFinishedStreaming;
    state.wasStreaming = streamingNow;
    const livePerm = detectPendingPermission();
    emitPermissionStateIfChanged(livePerm);
    if (streamingNow) {
      state.lastObservedChangedAt = Date.now();
      emitQuestionStateIfChanged(null, inspectConversationDomMeta());
      collectLiveTelemetry({ audit });
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), 1000);
      state.quiescenceTimer?.unref?.();
      return;
    }
    const extracted = extractLatestAssistantText({
      skipIfIdleUnchanged: Boolean(fromHeartbeat && !effectiveForceRecheck && !wasStreaming),
    });
    const text = extracted.text;
    const baseText = extracted.baseText || '';
    if (!text) {
      state.pendingForceRecheck = false;
      const domMeta = inspectConversationDomMeta();
      const holdToolGap =
        domMeta.latestTurnRole === 'assistant' &&
        !domMeta.awaitingUserDecisionCard &&
        state.lastToolActiveAt > 0 &&
        Date.now() - state.lastToolActiveAt < TOOL_ACTIVITY_HOLD_MS;
      if (holdToolGap) {
        const waitMs = Math.max(200, TOOL_ACTIVITY_HOLD_MS - (Date.now() - state.lastToolActiveAt));
        state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), waitMs);
        state.quiescenceTimer?.unref?.();
      } else {
        clearToolActivityHold();
      }
      const preserveStateQuestion = Boolean(
        domMeta.latestTurnRole === 'assistant' &&
          !domMeta.awaitingUserDecisionCard &&
          (state.lastPendingQuestion || (domMeta.turnCount > 0 && state.lastObservedBaseText)),
      );
      const pendingQuestionForTelemetry = preserveStateQuestion
        ? state.lastPendingQuestion || null
        : computePendingQuestion({
            streaming: false,
            domMeta,
            baseText: '',
            turnHash: '',
            classification: null,
          });
      if (!preserveStateQuestion) {
        emitQuestionStateIfChanged(pendingQuestionForTelemetry, domMeta);
      }
      const hadActiveTicker = Boolean(state.telemetryTickTimer);
      const liveTelemetry = collectLiveTelemetry({
        audit,
        domMeta,
        baseText: preserveStateQuestion ? state.lastObservedBaseText || '' : '',
        pendingQuestion: pendingQuestionForTelemetry,
      });
      if (hadActiveTicker && liveTelemetry.activity !== 'calling_tool' && !state.telemetryTickTimer) {
        emitToDesktop('telemetry_tick', {
          chatId: state.chatId,
          url: getLocationHref(),
          conversationTitle: extractConversationTitle(),
          isStreaming: false,
          liveTelemetry,
        });
      }
      return;
    }
    if (extracted.skipped) return;

    const now = Date.now();
    if (text !== state.lastObservedText) {
      state.lastObservedText = text;
      state.lastObservedBaseText = baseText;
      state.lastObservedRawTextContent = extracted.rawTextContent;
      state.lastObservedChangedAt = now;
      state.quiescenceTimer = setTimeout(() => checkTurnQuiescence(), state.quiescenceMs);
      state.quiescenceTimer?.unref?.();
      return;
    }
    if (wasStreaming) {
      state.lastObservedChangedAt = now;
    }
    state.lastObservedBaseText = baseText;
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
    const pendingQuestion = computePendingQuestion({
      streaming: false,
      domMeta,
      baseText,
      turnHash,
      classification,
    });
    emitQuestionStateIfChanged(pendingQuestion, domMeta);

    const errorBanner = collectErrorBanner({ lastTurnText: baseText });
    const mcpToolFailure = detectMcpToolFailure(baseText, errorBanner);
    const truncationSignal = detectResponseTruncation(baseText);
    clearToolActivityHold();
    const liveTelemetry = collectLiveTelemetry({
      audit,
      domMeta,
      baseText,
      errorBanner,
      mcpToolFailure,
      truncationSignal,
      pendingQuestion,
    });

    emitToDesktop('turn_settled', {
      chatId: state.chatId,
      url: getLocationHref(),
      conversationTitle: extractConversationTitle(),
      text,
      baseText,
      turnHash,
      forceRecheck: Boolean(effectiveForceRecheck),
      classification,
      selectorAudit: audit,
      selectorHealth: audit.selectorHealth,
      awaitingUserDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
      decisionCard: domMeta.decisionCard,
      mentionedCycleIds: domMeta.mentionedCycleIds,
      mentionedConversationIds: domMeta.mentionedConversationIds,
      mentionedRepoHints: domMeta.mentionedRepoHints,
      pendingQuestion,
      pendingPermission: detectPendingPermission(),
      truncationSignal,
      mcpToolFailure: mcpToolFailure.detected ? mcpToolFailure : null,
      liveTelemetry,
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
      // Detect and emit permission prompts immediately (never gated by streaming or quiescence!)
      emitPermissionStateIfChanged(detectPendingPermission(), domMeta);
      const audit = auditSelectors();
      emitSelectorHealthIfChanged(audit.selectorHealth);
      const streaming = isStreamingNow(audit);
      const justFinishedStreaming = state.wasStreaming && !streaming;
      state.wasStreaming = streaming;
      if (streaming || domMeta.latestTurnRole !== 'assistant') {
        emitQuestionStateIfChanged(null, domMeta);
      } else if (domMeta.awaitingUserDecisionCard) {
        const cardQuestion = computePendingQuestion({
          streaming: false,
          domMeta,
          baseText: '',
          turnHash: '',
          classification: null,
        });
        emitQuestionStateIfChanged(cardQuestion, domMeta);
      } else if (justFinishedStreaming) {
        // Streaming just stopped (even in a background tab) — run an immediate question check!
        const extractedNow = extractLatestAssistantText({
          skipIfIdleUnchanged: false,
          cachedChips: domMeta.chips,
        });
        if (extractedNow.baseText) {
          const fastHash = fnv1aHash(`${state.chatId || ''}:${extractedNow.text}`);
          const fastCls = classifyAssistantTurn(extractedNow.text, {
            hasDecisionCard: domMeta.awaitingUserDecisionCard,
            decisionCardReason: domMeta.decisionCardReason,
          });
          const fastQ = computePendingQuestion({
            streaming: false,
            domMeta,
            baseText: extractedNow.baseText,
            turnHash: fastHash,
            classification: fastCls,
          });
          if (fastQ) emitQuestionStateIfChanged(fastQ, domMeta);
        }
      }
      if (streaming) {
        collectLiveTelemetry({ audit, domMeta });
      }
      const sig = collectDisconnectSignal();
      if (sig.detected) {
        const key = `${sig.reason}:${sig.matchedPhrase}`;
        if (key !== state.lastDisconnectSignature) {
          state.lastDisconnectSignature = key;
          const liveTelemetry = collectLiveTelemetry({ audit, domMeta });
          emitToDesktop('disconnect_detected', {
            chatId: state.chatId,
            url: getLocationHref(),
            conversationTitle,
            isStreaming: streaming,
            userTypingActive: isUserTypingActive(),
            disconnectSignal: sig,
            errorBanner: liveTelemetry.errorBanner,
            selectorAudit: audit,
            selectorHealth: audit.selectorHealth,
            latestTurnRole: domMeta.latestTurnRole,
            mentionedCycleIds: domMeta.mentionedCycleIds,
            mentionedConversationIds: domMeta.mentionedConversationIds,
            mentionedRepoHints: domMeta.mentionedRepoHints,
            continueChipLabel: domMeta.continueChipLabel,
            awaitingUserDecisionCard: domMeta.awaitingUserDecisionCard,
            decisionCardReason: domMeta.decisionCardReason,
            decisionCard: domMeta.decisionCard,
            liveTelemetry,
          });
        }
      } else {
        state.lastDisconnectSignature = '';
      }
      checkTurnQuiescence({ justFinishedStreaming });
      if (!streaming && !state.quiescenceTimer) {
        state.domMutatedSinceLastSettled = false;
      }
    }, MUTATION_DEBOUNCE_MS);
    state.mutationTimer?.unref?.();
  }

  function buildIdleHeartbeatSignature(payload) {
    return JSON.stringify([
      payload.chatId || '',
      payload.url || '',
      payload.conversationTitle || '',
      Boolean(payload.hidden),
      Boolean(payload.isStreaming),
      Boolean(payload.userTypingActive),
      Boolean(payload.quiescencePending),
      payload.selectorHealth?.overall || '',
      payload.disconnectSignal?.detected ? `${payload.disconnectSignal.reason || ''}:${payload.disconnectSignal.matchedPhrase || ''}` : '',
      payload.latestTurnRole || '',
      payload.mentionedCycleIds || [],
      payload.mentionedConversationIds || [],
      payload.continueChipLabel || '',
      Boolean(payload.awaitingUserDecisionCard),
      payload.decisionCardReason || '',
      payload.pendingQuestion?.turnHash || '',
      payload.pendingQuestion?.questionText || '',
      payload.pendingPermission?.permissionHash || '',
      payload.liveTelemetry?.activity || '',
      payload.liveTelemetry?.turnCount || 0,
      Boolean(payload.liveTelemetry?.contextHeavy),
      Boolean(payload.liveTelemetry?.truncationSignal?.truncated),
    ]);
  }

  function setActiveHeartbeatInterval(intervalMs) {
    if (isTornDown || state.activeHeartbeatIntervalMs === intervalMs) return;
    state.activeHeartbeatIntervalMs = intervalMs;
    startHeartbeatTimer(intervalMs);
  }

  function snapHeartbeatToActive() {
    state.consecutiveIdleHeartbeats = 0;
    state.domMutatedSinceLastSettled = true;
    if (!state.heartbeatMsExplicit && state.activeHeartbeatIntervalMs !== state.heartbeatMs) {
      setActiveHeartbeatInterval(state.heartbeatMs);
    }
  }

  function sendHeartbeat(options = {}) {
    if (isTornDown) return;
    const forceEmit = Boolean(options && options.forceEmit);
    syncChatUrl();
    const doc = getDoc();
    const isSettledIdle =
      !state.wasStreaming &&
      !state.quiescenceTimer &&
      !state.domMutatedSinceLastSettled;
    const audit = auditSelectors(state.customSelectors, { skipIdleHeuristics: isSettledIdle });
    emitSelectorHealthIfChanged(audit.selectorHealth);
    const streaming = isStreamingNow(audit);
    if (!streaming) {
      checkTurnQuiescence({ audit, fromHeartbeat: true });
    } else {
      state.domMutatedSinceLastSettled = true;
    }
    const disconnectSignal = collectDisconnectSignal({ skipIdleHeuristics: isSettledIdle && !streaming });
    const domMeta = inspectConversationDomMeta();
    const conversationTitle = emitConversationTitleIfChanged();
    emitDecisionCardIfChanged(domMeta);
    let pendingQuestion = null;
    let baseText = '';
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
        baseText = state.lastObservedBaseText || '';
      } else {
        const extracted = extractLatestAssistantText({
          skipIfIdleUnchanged: true,
          cachedChips: domMeta.chips,
        });
        const assistantText = extracted.text || '';
        baseText = extracted.baseText || '';
        if (
          !assistantText &&
          !baseText &&
          (state.lastPendingQuestion || (domMeta.turnCount > 0 && state.lastObservedBaseText))
        ) {
          pendingQuestion = state.lastPendingQuestion || null;
          baseText = state.lastObservedBaseText || '';
        } else {
          const turnHash = assistantText ? fnv1aHash(`${state.chatId || ''}:${assistantText}`) : '';
          const classification = classifyAssistantTurn(assistantText, {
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
    }
    emitQuestionStateIfChanged(pendingQuestion, domMeta);
    const pendingPermission = detectPendingPermission();
    emitPermissionStateIfChanged(pendingPermission, domMeta);
    const liveTelemetry = collectLiveTelemetry({
      audit,
      domMeta,
      baseText,
      pendingQuestion,
      skipIdleHeuristics: isSettledIdle && !streaming,
    });
    const userTypingActive = isUserTypingActive();
    const quiescencePending = Boolean(state.quiescenceTimer);
    const isIdleTurn = !streaming && !quiescencePending && !userTypingActive;
    if (isIdleTurn) {
      state.domMutatedSinceLastSettled = false;
      state.consecutiveIdleHeartbeats += 1;
      if (!state.heartbeatMsExplicit && state.consecutiveIdleHeartbeats >= 2) {
        setActiveHeartbeatInterval(IDLE_HEARTBEAT_MS);
      }
    } else {
      state.consecutiveIdleHeartbeats = 0;
      if (!state.heartbeatMsExplicit && state.activeHeartbeatIntervalMs !== state.heartbeatMs) {
        setActiveHeartbeatInterval(state.heartbeatMs);
      }
    }

    const payload = {
      chatId: state.chatId,
      url: getLocationHref(),
      conversationTitle,
      hidden: Boolean(doc?.hidden),
      isStreaming: streaming,
      userTypingActive,
      quiescencePending,
      selectorAudit: audit,
      selectorHealth: audit.selectorHealth,
      disconnectSignal,
      errorBanner: liveTelemetry.errorBanner,
      latestTurnRole: domMeta.latestTurnRole,
      mentionedCycleIds: domMeta.mentionedCycleIds,
      mentionedConversationIds: domMeta.mentionedConversationIds,
      mentionedRepoHints: domMeta.mentionedRepoHints,
      continueChipLabel: domMeta.continueChipLabel,
      awaitingUserDecisionCard: domMeta.awaitingUserDecisionCard,
      decisionCardReason: domMeta.decisionCardReason,
      decisionCard: domMeta.decisionCard,
      pendingQuestion,
      pendingPermission,
      liveTelemetry,
    };

    const now = Date.now();
    if (isIdleTurn && !forceEmit) {
      const sig = buildIdleHeartbeatSignature(payload);
      if (
        sig === state.lastIdleHeartbeatSig &&
        state.lastHeartbeatEmittedAt > 0 &&
        now - state.lastHeartbeatEmittedAt < HEARTBEAT_KEEPALIVE_MS
      ) {
        return;
      }
      state.lastIdleHeartbeatSig = sig;
      state.lastHeartbeatEmittedAt = now;
    } else {
      state.lastIdleHeartbeatSig = '';
      state.lastHeartbeatEmittedAt = now;
    }
    emitToDesktop('heartbeat', payload);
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

  const LOCAL_PATH_HREF_RE = /^(?:file:\/\/|(?:\\\\\?\\)?[A-Za-z]:[\\/])/i;

  function extractLocalLinkHref(anchor) {
    if (!anchor) return '';
    const attrHref =
      typeof anchor.getAttribute === 'function' ? String(anchor.getAttribute('href') || '').trim() : '';
    if (attrHref && LOCAL_PATH_HREF_RE.test(attrHref)) return attrHref;
    const propHref = String(anchor.href || '').trim();
    if (propHref && LOCAL_PATH_HREF_RE.test(propHref)) return propHref;
    return '';
  }

  function findClickedAnchor(ev) {
    if (!ev) return null;
    if (typeof ev.composedPath === 'function') {
      try {
        const path = ev.composedPath();
        if (Array.isArray(path)) {
          for (const node of path) {
            if (node && node.nodeType === 1 && String(node.tagName || '').toUpperCase() === 'A') {
              return node;
            }
          }
        }
      } catch {
        // ignore composedPath errors in synthetic DOMs
      }
    }
    const target = ev.target?.nodeType === 3 ? ev.target.parentElement : ev.target;
    if (!target) return null;
    if (String(target.tagName || '').toUpperCase() === 'A') return target;
    return typeof target.closest === 'function' ? target.closest('a[href]') : null;
  }

  let localLinkClickHandler = null;

  function bindLocalLinkInterceptor() {
    const doc = getDoc();
    if (!doc || typeof doc.addEventListener !== 'function') return;
    const onLocalLinkClick = (ev) => {
      if (!ev || ev.isTrusted === false) return;
      if (typeof ev.button === 'number' && ev.button !== 0) return;
      const anchor = findClickedAnchor(ev);
      if (!anchor || anchor.closest?.(`#${HOST_ID}`)) return;
      const localHref = extractLocalLinkHref(anchor);
      if (!localHref) return;
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      emitToDesktop('open_local_path', { path: localHref });
    };
    localLinkClickHandler = onLocalLinkClick;
    doc.addEventListener('click', onLocalLinkClick, true);
  }

  function bindAlertLifecycleListeners() {
    const doc = getDoc();
    if (!doc || typeof doc.addEventListener !== 'function') return;
    const onPermissionClick = (ev) => {
      const target = ev?.target?.nodeType === 3 ? ev.target.parentElement : ev?.target;
      if (!target || target.closest?.(`#${HOST_ID}`)) return;
      const btn = target.closest?.('button, [role="button"]');
      if (!btn) return;
      const norm = normalizeTextForMatch(btn.getAttribute?.('aria-label') || btn.textContent || '');
      if (PERM_STRONG_ALLOW_RE.test(norm) || PERM_CONDITIONAL_ALLOW_RE.test(norm) || PERM_DENY_RE.test(norm)) {
        const t = setTimeout(() => {
          if (!isTornDown) emitPermissionStateIfChanged(detectPendingPermission());
        }, 180);
        t?.unref?.();
      }
    };
    const onVisibilityChange = () => {
      if (!isTornDown) {
        snapHeartbeatToActive();
        sendHeartbeat({ forceEmit: true });
      }
    };
    const onWindowFocus = () => {
      if (!isTornDown) {
        snapHeartbeatToActive();
      }
    };
    permissionClickHandler = onPermissionClick;
    visibilityChangeHandler = onVisibilityChange;
    focusHandler = onWindowFocus;
    doc.addEventListener('click', onPermissionClick, true);
    doc.addEventListener('visibilitychange', onVisibilityChange, false);
    if (typeof root.addEventListener === 'function') {
      root.addEventListener('focus', onWindowFocus, false);
    }
  }

  function startHeartbeatTimer(intervalMs = state.activeHeartbeatIntervalMs || state.heartbeatMs) {
    clearInterval(heartbeatTimer);
    state.activeHeartbeatIntervalMs = intervalMs;
    heartbeatTimer = setInterval(sendHeartbeat, intervalMs);
    heartbeatTimer?.unref?.();
  }

  function setConfig(nextConfig = {}) {
    if (nextConfig && typeof nextConfig === 'object') {
      if (nextConfig.customSelectors && typeof nextConfig.customSelectors === 'object') {
        state.customSelectors = { ...DEFAULT_SELECTORS, ...nextConfig.customSelectors };
        state.domMutatedSinceLastSettled = true;
      }
      const nextQuiescence = Number(nextConfig.quiescenceMs);
      if (Number.isFinite(nextQuiescence) && nextQuiescence >= 200) {
        state.quiescenceMs = nextQuiescence;
      }
      const nextHeartbeat = Number(nextConfig.heartbeatMs);
      if (Number.isFinite(nextHeartbeat) && nextHeartbeat >= 500) {
        state.heartbeatMsExplicit = true;
        const changed = nextHeartbeat !== state.heartbeatMs || state.activeHeartbeatIntervalMs !== nextHeartbeat;
        state.heartbeatMs = nextHeartbeat;
        state.activeHeartbeatIntervalMs = nextHeartbeat;
        if (changed && !isTornDown) startHeartbeatTimer(nextHeartbeat);
      }
      const nextTickMs = Number(nextConfig.telemetryTickMs);
      if (Number.isFinite(nextTickMs) && nextTickMs >= 100) {
        state.telemetryTickMs = nextTickMs;
        if (state.telemetryTickTimer) {
          stopTelemetryTicker();
          startTelemetryTicker();
        }
      }
      if (Array.isArray(nextConfig.knownRepoNames)) {
        state.knownRepoNames = nextConfig.knownRepoNames.map((n) => String(n || '').trim()).filter(Boolean);
      }
    }
    return {
      customSelectors: state.customSelectors,
      quiescenceMs: state.quiescenceMs,
      heartbeatMs: state.heartbeatMs,
      telemetryTickMs: state.telemetryTickMs || 1200,
      knownRepoNames: state.knownRepoNames,
    };
  }

  function teardown() {
    if (isTornDown) return;
    isTornDown = true;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    stopTelemetryTicker();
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
      if (localLinkClickHandler) {
        doc.removeEventListener('click', localLinkClickHandler, true);
      }
      if (permissionClickHandler) {
        doc.removeEventListener('click', permissionClickHandler, true);
      }
      if (visibilityChangeHandler) {
        doc.removeEventListener('visibilitychange', visibilityChangeHandler, false);
      }
    }
    if (focusHandler && typeof root.removeEventListener === 'function') {
      root.removeEventListener('focus', focusHandler, false);
    }
    domReadyHandler = null;
    typingHandler = null;
    decisionInteractionHandler = null;
    localLinkClickHandler = null;
    permissionClickHandler = null;
    visibilityChangeHandler = null;
    focusHandler = null;
    resetChatScopedState({ clearSettledHistory: false });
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
    observer = new root.MutationObserver((records) => {
      if (mutationRecordsAffectShadowRoots(records)) {
        state.shadowRootCache = { root: null, ts: 0, roots: [] };
      }
      snapHeartbeatToActive();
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
    retryLastTurn,
    clickContinueGenerating,
    exportRecentTurns,
    attachImageAndPrompt,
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
      classifyErrorBanner,
      detectMcpToolFailure,
      detectResponseTruncation,
      detectAssistantQuestion,
      extractQuestionExcerpt,
      evaluatePermissionCandidate,
      detectPendingPermission,
      extractLatestAssistantText,
      deepQuerySelectorAll,
      auditSelectors,
      normalizeDecisionCard,
      extractLocalLinkHref,
    },
  };

  root.__AGY_GEMINI_BRIDGE__ = bridgeApi;
  if (typeof window !== 'undefined' && window !== root) {
    window.__AGY_GEMINI_BRIDGE__ = bridgeApi;
  }

  bindTypingTrackers();
  bindLocalLinkInterceptor();
  bindAlertLifecycleListeners();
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
  if (initialSnapshot.pendingQuestion) {
    state.lastPendingQuestion = initialSnapshot.pendingQuestion;
    state.lastPendingQuestionSignature = buildPendingQuestionSignature(initialSnapshot.pendingQuestion);
  }
  if (initialSnapshot.pendingPermission) {
    state.lastPendingPermission = initialSnapshot.pendingPermission;
    state.lastPendingPermissionSignature = buildPendingPermissionSignature(initialSnapshot.pendingPermission);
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
