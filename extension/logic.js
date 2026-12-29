(function (root, factory) {
  const api = factory();
  root.AgyBridgeLogic = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})(globalThis, function () {
  const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:4877';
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

  const DEFAULT_BACKGROUND_POLICY = Object.freeze({
    autoReopenClosedChats: true,
    microWakeHiddenTabs: true,
    useWorkerWindow: false,
    workerWindowId: null,
  });

  const DEFAULT_CHAT_CONFIG = Object.freeze({
    continuousMode: false,
    autoReconnect: false,
    autoWakeExplicitCycles: true,
    requireCleanTests: true,
    doCommit: true,
    doMerge: false,
    mergeTargetBranch: 'auto',
    doPush: false,
    pushRemote: 'origin',
    doDriveBackup: false,
    boundRepo: '',
    stallTimeoutMs: 35000,
    maxAutoRecoveries: 4,
    customPromptTemplate: '',
    label: '',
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

  function shouldKeepChatOpen({ chatId, chatConfig, bridgeStatus = null } = {}) {
    if (!buildGeminiChatUrl(chatId)) return false;
    if (chatConfig?.continuousMode) return true;
    if (
      Boolean(chatConfig?.autoReconnect) &&
      Boolean(String(chatConfig?.boundRepo || '').trim()) &&
      Boolean(findRelevantCycle(bridgeStatus, chatConfig, { allowUnboundSingle: false }))
    ) {
      return true;
    }
    return false;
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

  const ERROR_BANNER_RULES = [
    {
      category: 'rate_limit',
      reason: 'gemini_rate_limit',
      retryable: true,
      suggestedBackoffMs: 60000,
      patterns: [
        'rate limit',
        'too many requests',
        'quota exceeded',
        'resource exhausted',
        'muitas solicitacoes',
        'muitas requisicoes',
        'limite atingido',
        'tente novamente mais tarde',
        'try again later',
        'high demand',
        '429',
      ],
    },
    {
      category: 'auth_expired',
      reason: 'gemini_auth_expired',
      retryable: false,
      suggestedBackoffMs: 0,
      patterns: [
        'sessao expirada',
        'session expired',
        'faca login',
        'login expired',
        'authentication required',
        'reauthenticate',
        'unauthorized',
        'sign in to continue',
        'entre na sua conta',
      ],
    },
    {
      category: 'mcp_disconnected',
      reason: 'gemini_mcp_disconnected',
      retryable: true,
      suggestedBackoffMs: 8000,
      patterns: [
        'extensao desconectada',
        'extensao nao conectada',
        'extension disconnected',
        'extension not connected',
        'extension is turned off',
        'tool server',
        'servidor de ferramentas',
        'ferramenta indisponivel',
        'tool unavailable',
        'connector offline',
        'mcp disconnected',
        'mcp unavailable',
        'mcp offline',
        'mcp error',
      ],
    },
    {
      category: 'network_drop',
      reason: 'gemini_network_drop',
      retryable: true,
      suggestedBackoffMs: 12000,
      patterns: [
        'conexao foi perdida',
        'conexao perdida',
        'perda de conexao',
        'connection lost',
        'sem conexao',
        'nao foi possivel conectar',
        'check your connection',
        'verifique sua conexao',
        'network error',
        'erro de rede',
        'failed to fetch',
        'timed out',
        'tempo limite',
        'tempo esgotado',
        'offline',
      ],
    },
    {
      category: 'generation_error',
      reason: 'gemini_generation_error',
      retryable: true,
      suggestedBackoffMs: 10000,
      patterns: [
        'algo deu errado',
        'something went wrong',
        'erro ao gerar',
        'error generating',
        'ocorreu um erro',
        'an error occurred',
        'unable to generate',
        'nao foi possivel gerar',
        'nao foi possivel concluir',
        'could not generate',
        'stream interrupted',
      ],
    },
  ];

  function classifyErrorBanner({
    bannerText = '',
    snackbarText = '',
    alertText = '',
    retryButtonLabel = '',
    lastTurnText = '',
  } = {}) {
    const primaryBanner = String(bannerText || snackbarText || '').trim();
    const retryText = String(retryButtonLabel || '').trim();
    const retryNorm = normalizeTextForMatch(retryText);
    const retryButtonAvailable = Boolean(
      retryNorm && /(?:tentar novamente|try again|retry|regenerar|regenerate)/i.test(retryNorm),
    );
    const sources = [
      ['banner', primaryBanner],
      ['alert', String(alertText || '').trim()],
      ['lastTurn', String(lastTurnText || '').trim()],
    ];

    for (const [source, rawVal] of sources) {
      const norm = normalizeTextForMatch(rawVal);
      if (!norm) continue;
      for (const rule of ERROR_BANNER_RULES) {
        const patterns =
          source === 'lastTurn' && rule.category === 'rate_limit'
            ? rule.patterns.filter((p) => p !== '429')
            : rule.patterns;
        const hit = patterns.find((p) => norm.includes(p));
        if (hit) {
          return {
            detected: true,
            category: rule.category,
            reason: rule.reason,
            matchedPhrase: hit,
            source,
            retryable: rule.retryable,
            retryButtonAvailable,
            suggestedBackoffMs: rule.suggestedBackoffMs,
            excerpt: rawVal.slice(0, 200),
          };
        }
      }
    }

    if (retryButtonAvailable) {
      return {
        detected: true,
        category: 'generation_error',
        reason: 'retry_button_present',
        matchedPhrase: retryNorm,
        source: 'retryButton',
        retryable: true,
        retryButtonAvailable: true,
        suggestedBackoffMs: 10000,
        excerpt: retryText.slice(0, 200),
      };
    }

    return {
      detected: false,
      category: null,
      reason: null,
      matchedPhrase: null,
      source: null,
      retryable: false,
      retryButtonAvailable: false,
      suggestedBackoffMs: 0,
      excerpt: '',
    };
  }

  const CONTINUE_BTN_TEXT_RE = /^(?:continuar gerando|continue generating|continuar resposta|continue)$/i;

  function detectResponseTruncation(baseText = '', docOrOpts = null) {
    let continueButtonFound = Boolean(docOrOpts && typeof docOrOpts === 'object' && docOrOpts.continueButtonFound);
    if (!continueButtonFound && docOrOpts && typeof docOrOpts.querySelectorAll === 'function') {
      try {
        const btns = Array.from(docOrOpts.querySelectorAll('button, [role="button"]'));
        for (const btn of btns) {
          if (!btn || btn.closest?.('#agy-carbon-bridge-host')) continue;
          const label = normalizeTextForMatch(btn.getAttribute?.('aria-label') || btn.textContent || '');
          if (label && CONTINUE_BTN_TEXT_RE.test(label)) {
            continueButtonFound = true;
            break;
          }
        }
      } catch {
        // ignore selector failure
      }
    }
    if (continueButtonFound) {
      return { truncated: true, reason: 'continue_button_present', continueButtonFound: true };
    }

    const text = String(baseText || '').trim();
    if (!text) {
      return { truncated: false, reason: null, continueButtonFound: false };
    }

    const fenceLines = text.split(/\r?\n/).filter((line) => /^\s*```/.test(line));
    if (fenceLines.length % 2 === 1) {
      return { truncated: true, reason: 'unclosed_code_fence', continueButtonFound: false };
    }

    if (text.length >= 100) {
      const lastLine = text.split(/\r?\n/).pop()?.trim() || '';
      const hasDanglingSyntax = /(?:[,(\[{]|->|=>)$/.test(lastLine);
      const hasDanglingWord =
        /\b(?:and|or|because|with|from|into|como|para|com|que|em|de|ou|e)$/i.test(lastLine) &&
        !/[.!?:)"'`\]]$/.test(lastLine);
      if (lastLine && (hasDanglingSyntax || hasDanglingWord)) {
        return { truncated: true, reason: 'mid_sentence_cutoff', continueButtonFound: false };
      }
    }

    return { truncated: false, reason: null, continueButtonFound: false };
  }

  const MCP_TOOL_FAILURE_PATTERNS = [
    'ferramenta nao respondeu',
    'ferramenta indisponivel',
    'falha ao chamar ferramenta',
    'erro na ferramenta',
    'extensao nao conectada',
    'nao consegui acessar a extensao',
    'extension not connected',
    'extension is turned off',
    'could not reach extension',
    'unable to access agy',
    'tool failed',
    'tool execution failed',
    'tool timed out',
    'failed to invoke',
    'mcp error',
    'mcp server unavailable',
    'mcp server offline',
    'mcp disconnected',
  ];

  function detectMcpToolFailure(baseText = '', errorBanner = '') {
    const sources = [
      normalizeTextForMatch(errorBanner),
      normalizeTextForMatch(baseText),
    ];
    for (const norm of sources) {
      if (!norm) continue;
      for (const phrase of MCP_TOOL_FAILURE_PATTERNS) {
        if (norm.includes(phrase)) {
          return { failed: true, reason: 'mcp_tool_failure', matchedPhrase: phrase };
        }
      }
      if (
        /mcp(?:\s+server)?\s+(?:disconnected|unavailable|offline|failed|timed out|error)/i.test(norm) ||
        /(?:agy\s+gemini\s+orchestrator|orchestrator).{0,40}(?:nao respondeu|indisponivel|unavailable|offline|disconnected|timed out)/i.test(norm)
      ) {
        return { failed: true, reason: 'mcp_tool_failure', matchedPhrase: 'mcp_regex_match' };
      }
    }
    return { failed: false, reason: null, matchedPhrase: null };
  }

  function normalizeRepoForCoordination(raw) {
    const s = String(raw || '').trim().replace(/[\\/]+$/, '');
    if (!s) return '';
    if (/[\\/]/.test(s)) {
      const parts = s.split(/[\\/]+/).filter(Boolean);
      return (parts[parts.length - 1] || s).toLowerCase();
    }
    return s.toLowerCase();
  }

  function shouldExtensionEnterMirrorMode({
    coordination = null,
    chatId = '',
    cycle = null,
    boundRepo = '',
    mentionedCycleIds = [],
  } = {}) {
    if (!coordination || !coordination.desktopOnline) {
      return { mirror: false, reason: null };
    }
    const normChatId = String(chatId || '').trim();
    const activeChats = Array.isArray(coordination.desktopActiveChatIds)
      ? coordination.desktopActiveChatIds.map((c) => String(c || '').trim()).filter(Boolean)
      : [];
    if (normChatId && activeChats.includes(normChatId)) {
      return { mirror: true, reason: 'desktop_active_chat' };
    }
    const cycleIdLower = String(cycle?.id || '').trim().toLowerCase();
    const desktopMentioned = Array.isArray(coordination.desktopMentionedCycleIds)
      ? coordination.desktopMentionedCycleIds.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
      : [];
    const localMentioned = Array.isArray(mentionedCycleIds)
      ? mentionedCycleIds.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
      : [];
    if (cycleIdLower && desktopMentioned.includes(cycleIdLower)) {
      return { mirror: true, reason: 'desktop_mentioned_cycle' };
    }
    const extMentionedSet = new Set(
      [
        ...(Array.isArray(coordination.extensionMentionedCycleIds) ? coordination.extensionMentionedCycleIds : []),
        ...localMentioned,
      ]
        .map((c) => String(c || '').trim().toLowerCase())
        .filter(Boolean),
    );
    if (cycleIdLower && extMentionedSet.has(cycleIdLower)) {
      return { mirror: false, reason: null };
    }
    if (!cycleIdLower && localMentioned.length > 0) {
      if (localMentioned.some((id) => desktopMentioned.includes(id))) {
        return { mirror: true, reason: 'desktop_mentioned_cycle' };
      }
      return { mirror: false, reason: null };
    }
    const targetRepo = normalizeRepoForCoordination(cycle?.repoPath || cycle?.repo || cycle?.repoName || boundRepo || '');
    const activeRepos = Array.isArray(coordination.desktopActiveRepos)
      ? coordination.desktopActiveRepos.map(normalizeRepoForCoordination).filter(Boolean)
      : [];
    if (targetRepo && activeRepos.includes(targetRepo)) {
      return { mirror: true, reason: 'desktop_active_repo' };
    }
    return { mirror: false, reason: null };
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

    // Check trailing bulleted or numbered list at the end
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

    // Find the last line containing a non-rhetorical/non-courtesy question (or fallback to last line)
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

    // Positive Rule 1: Explicit tags or WAITING_USER_DECISION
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
      const excerpt = extractQuestionExcerpt(sourceBlock) || stripExplicitQuestionTags(sourceBlock) || 'Aguardando decisão do usuário.';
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

    // Safeguard 6: Inspect only the tail 2 paragraphs (capped at 700 chars)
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

    // Safeguard 7 (paragraph-level): Reject ? followed by a non-question explanatory paragraph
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

    let activeText = activeParagraphs.join('\n\n').trim();
    if (!activeText) return null;

    // Safeguard 7 (inline self-answered): Reject ? followed by non-question explanatory text in the same block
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

    // Safeguard 7 (rhetorical headers) & Safeguard 8 (courtesy sign-offs)
    const candidateText = stripTrailingRhetoricalAndCourtesy(activeText);
    if (!candidateText) return null;

    const normCandidate = normalizeTextForMatch(candidateText);

    // Positive Rule 2: Clarification / missing info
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

    // Positive Rule 3: Confirmation / permission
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

    // Positive Rule 4: Direct trailing question (single trailing sentence OR trailing bulleted/numbered list)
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

    // Check final sentence (or line right before a non-question option list)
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

  function computeRecoveryBackoffMs(consecutiveCount, minCooldownMs = 25000, maxCooldownMs = 180000) {
    const count = Math.max(0, Number(consecutiveCount) || 0);
    return Math.min(maxCooldownMs, minCooldownMs * Math.pow(2, count));
  }

  function normRepoStr(p) {
    return String(p || '').trim().toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
  }

  function findRelevantCycle(
    bridgeStatus,
    chatConfig,
    { allowUnboundSingle = false, tabRuntime = null, includeRecentTerminal = false } = {},
  ) {
    const active = Array.isArray(bridgeStatus?.activeCycles) ? bridgeStatus.activeCycles : [];
    const rawRecentTerminal = Array.isArray(bridgeStatus?.recentTerminalCycles)
      ? bridgeStatus.recentTerminalCycles
      : [];
    const rawRecentCycles = Array.isArray(bridgeStatus?.recentCycles) ? bridgeStatus.recentCycles : [];
    const terminal = [];
    if (includeRecentTerminal) {
      const seen = new Set();
      for (const c of [...rawRecentTerminal, ...rawRecentCycles]) {
        if (!c?.id || seen.has(c.id)) continue;
        seen.add(c.id);
        terminal.push(c);
      }
    }

    const bound = normRepoStr(chatConfig?.boundRepo);
    const matchesRepo = (c) => {
      if (!c || !bound) return false;
      const cPath = normRepoStr(c.repoPath || c.repo);
      const cName = String(c.repoName || '').trim().toLowerCase();
      if (cPath && bound.includes('\\')) {
        return cPath === bound;
      }
      if (cPath && cPath === bound) return true;
      return Boolean(cName && (cName === bound || bound.endsWith(`\\${cName}`)));
    };

    const mentionedIds = [];
    const seenMentioned = new Set();
    const rawMentioned = Array.isArray(tabRuntime?.mentionedCycleIds) ? tabRuntime.mentionedCycleIds : [];
    for (let i = rawMentioned.length - 1; i >= 0; i--) {
      const id = String(rawMentioned[i] || '').trim().toLowerCase();
      if (id && !seenMentioned.has(id)) {
        seenMentioned.add(id);
        mentionedIds.push(id);
      }
    }
    const trackedId = String(tabRuntime?.trackedCycleId || '').trim().toLowerCase();
    if (trackedId && !seenMentioned.has(trackedId)) {
      seenMentioned.add(trackedId);
      mentionedIds.push(trackedId);
    }

    const mentionedConvs = [];
    const seenConvs = new Set();
    const rawConvs = Array.isArray(tabRuntime?.mentionedConversationIds) ? tabRuntime.mentionedConversationIds : [];
    for (let i = rawConvs.length - 1; i >= 0; i--) {
      const uuid = String(rawConvs[i] || '').trim().toLowerCase();
      if (uuid && !seenConvs.has(uuid)) {
        seenConvs.add(uuid);
        mentionedConvs.push(uuid);
      }
    }

    const cycleHasConv = (c, convId) => {
      if (!c || !convId) return false;
      if (String(c.conversationId || '').trim().toLowerCase() === convId) return true;
      return Array.isArray(c.conversationIds)
        ? c.conversationIds.some((cid) => String(cid || '').trim().toLowerCase() === convId)
        : false;
    };

    const activeCyclePriority = (c) => {
      if (!c) return 99;
      const st = String(c.status || '').trim().toLowerCase();
      if (st === 'awaiting_review' || st === 'executing' || c.antigravityRunning === true) return 0;
      if (st === 'queued') return 2;
      return 1;
    };

    const pickHighestPriority = (candidates) => {
      let best = null;
      let bestRank = 99;
      for (const c of candidates) {
        const rank = activeCyclePriority(c);
        if (rank < bestRank) {
          best = c;
          bestRank = rank;
          if (bestRank === 0) break;
        }
      }
      return best;
    };

    const matchesByMention = (pool, { prioritizeActive = false } = {}) => {
      if (pool.length === 0) return null;
      if (prioritizeActive) {
        const idMatches = [];
        for (const id of mentionedIds) {
          const match = pool.find(
            (c) => String(c?.id || '').trim().toLowerCase() === id && (!bound || matchesRepo(c)),
          );
          if (match) idMatches.push(match);
        }
        if (idMatches.length > 0) return pickHighestPriority(idMatches);
        const convMatches = [];
        for (const convId of mentionedConvs) {
          const match = pool.find((c) => (!bound || matchesRepo(c)) && cycleHasConv(c, convId));
          if (match) convMatches.push(match);
        }
        if (convMatches.length > 0) return pickHighestPriority(convMatches);
        return null;
      }
      for (const id of mentionedIds) {
        const match = pool.find(
          (c) => String(c?.id || '').trim().toLowerCase() === id && (!bound || matchesRepo(c)),
        );
        if (match) return match;
      }
      for (const convId of mentionedConvs) {
        const match = pool.find((c) => (!bound || matchesRepo(c)) && cycleHasConv(c, convId));
        if (match) return match;
      }
      return null;
    };

    if (bound) {
      return (
        matchesByMention(active, { prioritizeActive: true }) ||
        pickHighestPriority(active.filter(matchesRepo)) ||
        (includeRecentTerminal ? matchesByMention(terminal) || terminal.find(matchesRepo) || null : null)
      );
    }

    const mentionedActive = matchesByMention(active, { prioritizeActive: true });
    if (mentionedActive) return mentionedActive;
    if (includeRecentTerminal) {
      const mentionedTerminal = matchesByMention(terminal);
      if (mentionedTerminal) return mentionedTerminal;
    }
    return allowUnboundSingle && active.length === 1 ? active[0] : null;
  }

  function isCycleExplicitlyMentioned(cycle, tabRuntime, { includeTrackedId = true } = {}) {
    if (!cycle?.id || !tabRuntime) return false;
    const cycleIdLower = String(cycle.id).trim().toLowerCase();
    if (includeTrackedId) {
      const trackedLower = String(tabRuntime.trackedCycleId || '').trim().toLowerCase();
      if (trackedLower && trackedLower === cycleIdLower) return true;
    }
    if (
      Array.isArray(tabRuntime.mentionedCycleIds) &&
      tabRuntime.mentionedCycleIds.some((id) => String(id || '').trim().toLowerCase() === cycleIdLower)
    ) {
      return true;
    }
    const mentionedConvs = new Set(
      (Array.isArray(tabRuntime.mentionedConversationIds) ? tabRuntime.mentionedConversationIds : [])
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean),
    );
    if (mentionedConvs.size === 0) return false;
    const mainConv = String(cycle.conversationId || '').trim().toLowerCase();
    if (mainConv && mentionedConvs.has(mainConv)) return true;
    return Array.isArray(cycle.conversationIds)
      ? cycle.conversationIds.some((cid) => mentionedConvs.has(String(cid || '').trim().toLowerCase()))
      : false;
  }

  const STALE_AWAITING_REVIEW_MS = 10 * 60 * 1000;
  const BASELINE_TERMINAL_STATUSES = new Set(['failed', 'approved', 'rejected', 'stopped']);

  function seedBaselineCycleStamps(
    bridgeStatus,
    nowMs = Date.now(),
    { staleAwaitingReviewMs = STALE_AWAITING_REVIEW_MS } = {},
  ) {
    if (!bridgeStatus || typeof bridgeStatus !== 'object') return [];
    const seen = new Set();
    const out = [];
    const pools = [
      bridgeStatus.activeCycles,
      bridgeStatus.recentCycles,
      bridgeStatus.recentTerminalCycles,
    ];
    for (const pool of pools) {
      if (!Array.isArray(pool)) continue;
      for (const c of pool) {
        const id = String(c?.id || '').trim();
        if (!id) continue;
        const status = String(c?.status || '').trim().toLowerCase();
        if (BASELINE_TERMINAL_STATUSES.has(status)) {
          const stamp = `${id}:${status}@${c.updatedAt || ''}`;
          if (!seen.has(stamp)) {
            seen.add(stamp);
            out.push(stamp);
          }
        } else if (status === 'awaiting_review') {
          const updatedMs = Date.parse(c.updatedAt || '') || 0;
          if (updatedMs > 0 && nowMs - updatedMs >= staleAwaitingReviewMs) {
            const stamp = `${id}:awaiting_review@${c.updatedAt || ''}`;
            if (!seen.has(stamp)) {
              seen.add(stamp);
              out.push(stamp);
            }
          }
        }
      }
    }
    return out;
  }

  function hasBaselineCycleStamp(tabRuntime, stamp) {
    if (!stamp || !tabRuntime) return false;
    const raw = tabRuntime.baselineCycleStamps;
    if (raw instanceof Set) return raw.has(stamp);
    if (Array.isArray(raw)) return raw.includes(stamp);
    return false;
  }

  function resolveQueuedCycleBlockState(bridgeStatus, cycle, tabRuntime = null) {
    if (!cycle) return { isWaiting: false, blockerCycle: null };
    const status = String(cycle.status || '').trim().toLowerCase();
    if (status === 'executing' || cycle.antigravityRunning === true) {
      return { isWaiting: true, blockerCycle: null };
    }
    if (status !== 'queued') {
      return { isWaiting: false, blockerCycle: null };
    }

    const active = Array.isArray(bridgeStatus?.activeCycles) ? bridgeStatus.activeCycles : [];
    const recentTerminal = Array.isArray(bridgeStatus?.recentTerminalCycles) ? bridgeStatus.recentTerminalCycles : [];
    const recent = Array.isArray(bridgeStatus?.recentCycles) ? bridgeStatus.recentCycles : [];
    const allKnown = [...active, ...recentTerminal, ...recent];
    const findById = (targetId) => {
      const clean = String(targetId || '').trim().toLowerCase();
      if (!clean) return null;
      return allKnown.find((c) => String(c?.id || '').trim().toLowerCase() === clean) || null;
    };

    const queues = Array.isArray(bridgeStatus?.planQueues) ? bridgeStatus.planQueues : [];
    const cycleIdLower = String(cycle.id || '').trim().toLowerCase();
    const cycleQueueId = String(cycle.planQueueId || '').trim();
    const matchedQueue =
      queues.find((q) => {
        if (!q || typeof q !== 'object') return false;
        if (cycleQueueId && String(q.id || q.queue_id || '').trim() === cycleQueueId) return true;
        if (Array.isArray(q.cycleIds)) {
          return q.cycleIds.some((id) => String(id || '').trim().toLowerCase() === cycleIdLower);
        }
        return false;
      }) || null;

    if (matchedQueue) {
      const qStatus = String(matchedQueue.status || '').trim().toLowerCase();
      if (qStatus !== 'running') {
        const blocker =
          (matchedQueue.blockerCycleId ? findById(matchedQueue.blockerCycleId) : null) ||
          (matchedQueue.awaitingCycleId ? findById(matchedQueue.awaitingCycleId) : null);
        return { isWaiting: false, blockerCycle: blocker };
      }
      return { isWaiting: true, blockerCycle: null };
    }

    // Fallback when planQueues is absent: check if an explicitly mentioned failed sibling shares planQueueId
    if (cycleQueueId) {
      for (const c of [...recentTerminal, ...recent]) {
        if (!c || String(c.status || '').trim().toLowerCase() !== 'failed') continue;
        if (String(c.planQueueId || '').trim() !== cycleQueueId) continue;
        if (!tabRuntime || isCycleExplicitlyMentioned(c, tabRuntime)) {
          return { isWaiting: false, blockerCycle: c };
        }
      }
    }

    return { isWaiting: true, blockerCycle: null };
  }

  function evaluateStallAndRecovery({ bridgeStatus, chatConfig, tabRuntime, nowMs = Date.now() } = {}) {
    const cfg = { ...DEFAULT_CHAT_CONFIG, ...(chatConfig || {}) };
    if (tabRuntime?.isStreaming) {
      return { shouldRecover: false, reason: 'still_streaming', cycle: null };
    }
    if (tabRuntime?.userTypingActive) {
      return { shouldRecover: false, reason: 'user_typing', cycle: null };
    }

    let activeCycle = findRelevantCycle(bridgeStatus, cfg, {
      allowUnboundSingle: false,
      tabRuntime,
      includeRecentTerminal: false,
    });
    let anyLinkedCycle =
      activeCycle ||
      findRelevantCycle(bridgeStatus, cfg, {
        allowUnboundSingle: false,
        tabRuntime,
        includeRecentTerminal: true,
      });

    const initialActiveCycle = activeCycle;
    let waitState = { isWaiting: false, blockerCycle: null };
    if (activeCycle) {
      waitState = resolveQueuedCycleBlockState(bridgeStatus, activeCycle, tabRuntime);
      if (waitState.blockerCycle) {
        anyLinkedCycle = waitState.blockerCycle;
        if (String(waitState.blockerCycle.status || '').toLowerCase() === 'awaiting_review') {
          activeCycle = waitState.blockerCycle;
        }
      }
    }

    const genericWatchdogEnabled = Boolean(cfg.continuousMode || cfg.autoReconnect);
    const hasExplicitCycleWake =
      cfg.autoWakeExplicitCycles !== false &&
      Boolean(
        (initialActiveCycle && isCycleExplicitlyMentioned(initialActiveCycle, tabRuntime, { includeTrackedId: false })) ||
          (activeCycle && isCycleExplicitlyMentioned(activeCycle, tabRuntime, { includeTrackedId: false })) ||
          (anyLinkedCycle && isCycleExplicitlyMentioned(anyLinkedCycle, tabRuntime, { includeTrackedId: false })),
      );
    if (!genericWatchdogEnabled && !hasExplicitCycleWake) {
      return { shouldRecover: false, reason: 'auto_reconnect_disabled', cycle: null };
    }

    // Rule 1: Never disturb Gemini while the linked Antigravity cycle is actively executing or queued in a running Plan Queue
    if (activeCycle && waitState.isWaiting) {
      return {
        shouldRecover: false,
        reason: 'waiting_antigravity',
        waitingAntigravity: true,
        cycle: activeCycle,
      };
    }

    // Rule 1B: Never disturb Gemini while waiting for the user to make a decision on a card or multi-option prompt
    const isUserTurnNow = tabRuntime?.latestTurnRole === 'user';
    const isAwaitingDecision =
      !isUserTurnNow &&
      (Boolean(tabRuntime?.awaitingUserDecisionCard) ||
        tabRuntime?.lastTurnClassification?.kind === 'WAITING_USER_DECISION');
    if (isAwaitingDecision) {
      return {
        shouldRecover: false,
        reason: 'waiting_user_decision',
        waitingUserDecision: true,
        cycle: activeCycle,
      };
    }

    const consecutive = Math.max(0, Number(tabRuntime?.consecutiveAutoRecoveries) || 0);
    const maxRecoveries = Math.max(1, Number(cfg.maxAutoRecoveries) || 4);
    if (consecutive >= maxRecoveries) {
      return {
        shouldRecover: false,
        reason: 'circuit_breaker_open',
        circuitBreakerOpen: true,
        consecutiveAutoRecoveries: consecutive,
        cycle: null,
      };
    }

    const lastRecoveryAt = Number(tabRuntime?.lastAutoRecoveryAt) || 0;
    const cooldownMs = computeRecoveryBackoffMs(consecutive);
    if (lastRecoveryAt > 0 && nowMs - lastRecoveryAt < cooldownMs) {
      return {
        shouldRecover: false,
        reason: 'cooldown_active',
        retryAfterMs: cooldownMs - (nowMs - lastRecoveryAt),
        cooldownMs,
        cycle: null,
      };
    }

    const serverStallSec = Number(bridgeStatus?.bridgeConfig?.stallTimeoutSec);
    const defaultStallMs = Number.isFinite(serverStallSec) && serverStallSec > 0 ? serverStallSec * 1000 : 35000;
    const stallTimeoutMs = Math.max(10000, Number(cfg.stallTimeoutMs) || defaultStallMs);
    const antigravitySettleMs = Math.min(stallTimeoutMs, 8000);
    const hasTrackedCycle = Boolean(tabRuntime?.trackedCycleId || activeCycle);

    // Rule 2A: Linked Antigravity session finished awaiting review
    if (activeCycle && activeCycle.status === 'awaiting_review') {
      const cycleStamp = `${activeCycle.id}:awaiting_review@${activeCycle.updatedAt || ''}`;
      const legacyCycleStamp = `${activeCycle.id}@${activeCycle.updatedAt || ''}`;
      const updatedMs = Date.parse(activeCycle.updatedAt || '') || 0;
      const baselineSeededAt = Number(tabRuntime?.baselineSeededAt) || 0;
      if (
        hasBaselineCycleStamp(tabRuntime, cycleStamp) ||
        (baselineSeededAt > 0 && updatedMs > 0 && baselineSeededAt - updatedMs >= STALE_AWAITING_REVIEW_MS)
      ) {
        return { shouldRecover: false, reason: 'cycle_baseline_seeded', cycle: activeCycle };
      }
      const stampMatched =
        tabRuntime?.lastRecoveredCycleStamp === cycleStamp ||
        tabRuntime?.lastRecoveredCycleStamp === legacyCycleStamp;
      if (
        stampMatched &&
        Number(tabRuntime?.lastTurnSettledAt) > Number(tabRuntime?.lastAutoRecoveryAt)
      ) {
        return { shouldRecover: false, reason: 'cycle_already_prompted', cycle: activeCycle };
      }
      const streamEndMs = Number(tabRuntime?.lastStreamEndAt) || 0;
      const refMs = Math.max(updatedMs, streamEndMs);
      const waitThresholdMs =
        updatedMs > 0 && (streamEndMs === 0 || updatedMs >= streamEndMs)
          ? antigravitySettleMs
          : Math.min(stallTimeoutMs, 15000);
      if (refMs > 0 && nowMs - refMs >= waitThresholdMs) {
        return {
          shouldRecover: true,
          reason: 'awaiting_review_stalled',
          cycle: activeCycle,
          cycleStamp,
          cooldownMs,
          nextBackoffMs: computeRecoveryBackoffMs(consecutive + 1),
        };
      }
    }

    // Rule 2B: Tracked or mentioned Antigravity cycle ended in failed while Gemini was waiting
    if (anyLinkedCycle && anyLinkedCycle.status === 'failed') {
      const isExplicitFailedCycle =
        isCycleExplicitlyMentioned(anyLinkedCycle, tabRuntime, { includeTrackedId: genericWatchdogEnabled }) ||
        Boolean(
          waitState.blockerCycle === anyLinkedCycle &&
            initialActiveCycle &&
            isCycleExplicitlyMentioned(initialActiveCycle, tabRuntime, { includeTrackedId: genericWatchdogEnabled }),
        );
      if (isExplicitFailedCycle) {
        const failStamp = `${anyLinkedCycle.id}:failed@${anyLinkedCycle.updatedAt || ''}`;
        const failUpdatedMs = Date.parse(anyLinkedCycle.updatedAt || '') || 0;
        const baselineSeededAt = Number(tabRuntime?.baselineSeededAt) || 0;
        if (
          hasBaselineCycleStamp(tabRuntime, failStamp) ||
          (baselineSeededAt > 0 && failUpdatedMs > 0 && failUpdatedMs <= baselineSeededAt)
        ) {
          return { shouldRecover: false, reason: 'cycle_baseline_seeded', cycle: anyLinkedCycle };
        }
        const alreadyPromptedFail =
          tabRuntime?.lastRecoveredCycleStamp === failStamp &&
          Number(tabRuntime?.lastTurnSettledAt) > Number(tabRuntime?.lastAutoRecoveryAt);
        const alreadyRepliedAfterFail =
          failUpdatedMs > 0 && Number(tabRuntime?.lastTurnSettledAt) > failUpdatedMs + 2000;
        if (!alreadyPromptedFail && !alreadyRepliedAfterFail) {
          const refMs = Math.max(failUpdatedMs, Number(tabRuntime?.lastStreamEndAt) || 0);
          if (refMs > 0 && nowMs - refMs >= antigravitySettleMs) {
            return {
              shouldRecover: true,
              reason: 'antigravity_cycle_failed',
              cycle: anyLinkedCycle,
              cycleStamp: failStamp,
              cooldownMs,
              nextBackoffMs: computeRecoveryBackoffMs(consecutive + 1),
            };
          }
        }
      }
    }

    // Rule 3: Disconnect signal and stream drop (only when Antigravity is not executing and generic watchdog is enabled)
    if (genericWatchdogEnabled && tabRuntime?.disconnectSignal?.detected) {
      if (!cfg.continuousMode && !hasTrackedCycle) {
        return { shouldRecover: false, reason: 'no_active_cycle', cycle: null };
      }
      return {
        shouldRecover: true,
        reason: 'disconnect_signal',
        cycle: activeCycle,
        cooldownMs,
        nextBackoffMs: computeRecoveryBackoffMs(consecutive + 1),
      };
    }

    const lastStreamEndAt = Number(tabRuntime?.lastStreamEndAt) || 0;
    const lastTurnSettledAt = Number(tabRuntime?.lastTurnSettledAt) || 0;
    if (
      genericWatchdogEnabled &&
      (cfg.continuousMode || hasTrackedCycle) &&
      lastStreamEndAt > 0 &&
      lastTurnSettledAt < lastStreamEndAt &&
      nowMs - lastStreamEndAt >= stallTimeoutMs
    ) {
      return {
        shouldRecover: true,
        reason: 'stream_drop_stalled',
        cycle: activeCycle,
        cooldownMs,
        nextBackoffMs: computeRecoveryBackoffMs(consecutive + 1),
      };
    }

    // Rule 4: Both Gemini and Antigravity are idle in Continuous Mode
    if (cfg.continuousMode === true && !tabRuntime?.lastPipelineErrorCode) {
      const promptSentAt = Number(tabRuntime?.lastPromptSentAt) || 0;
      const baseHash = String(tabRuntime?.lastPromptBaseTurnHash || '');
      const currentHash = String(tabRuntime?.lastTurnHash || '');
      const userRefMs = Math.max(Number(tabRuntime?.lastUserTurnAt) || 0, promptSentAt, lastStreamEndAt);
      const userTurnUnanswered =
        tabRuntime?.latestTurnRole === 'user' && userRefMs > 0 && nowMs - userRefMs >= stallTimeoutMs;
      const promptSwallowed =
        promptSentAt > 0 &&
        Boolean(baseHash) &&
        baseHash === currentHash &&
        lastTurnSettledAt <= promptSentAt &&
        nowMs - promptSentAt >= stallTimeoutMs;

      if (userTurnUnanswered || promptSwallowed) {
        return {
          shouldRecover: true,
          reason: 'user_turn_unanswered',
          cycle: activeCycle,
          cooldownMs,
          nextBackoffMs: computeRecoveryBackoffMs(consecutive + 1),
        };
      }

      const lastClassKind = tabRuntime?.lastTurnClassification?.kind || 'NORMAL';
      const noHandoffTag = Boolean(
        tabRuntime?.lastTurnHasNoHandoffTag || tabRuntime?.lastTurnClassification?.matchedRule === 'no_handoff_tag',
      );
      if (lastClassKind === 'ALL_COMPLETE' || noHandoffTag) {
        return { shouldRecover: false, reason: 'plan_already_complete', cycle: null };
      }

      if (tabRuntime?.latestTurnRole !== 'user' && lastClassKind === 'NORMAL' && currentHash && lastTurnSettledAt > 0) {
        if (tabRuntime?.lastIdleProbedTurnHash !== currentHash) {
          const continueChipLabel = String(tabRuntime?.continueChipLabel || '').trim();
          const idleThresholdMs = continueChipLabel ? stallTimeoutMs : Math.max(45000, stallTimeoutMs);
          const idleSinceMs = Math.max(lastTurnSettledAt, lastStreamEndAt, lastRecoveryAt, promptSentAt);
          if (idleSinceMs > 0 && nowMs - idleSinceMs >= idleThresholdMs) {
            return {
              shouldRecover: true,
              reason: 'continuous_idle_stalled',
              cycle: activeCycle,
              continueChipLabel,
              probeTurnHash: currentHash,
              cooldownMs,
              nextBackoffMs: computeRecoveryBackoffMs(consecutive + 1),
            };
          }
        }
      }
    }

    return { shouldRecover: false, reason: 'healthy', cycle: activeCycle };
  }

  function buildRecoveryPrompt({ reason, cycle, continueChipLabel = '' } = {}) {
    let cycleRef = 'o último ciclo em andamento';
    if (cycle?.id) {
      const label = cycle.title || cycle.repoName || '';
      cycleRef = label ? `o ciclo ${cycle.id} (${label})` : `o ciclo ${cycle.id}`;
    }
    if (reason === 'awaiting_review_stalled') {
      return ensureOrchestratorMention(
        `Pode verificar, aprovar e aplicar os próximos passos para ${cycleRef}, que já terminou a execução, e continuar o plano.`,
      );
    }
    if (reason === 'antigravity_cycle_failed') {
      return ensureOrchestratorMention(
        `${cycle?.id ? `O ciclo ${cycle.id}` : 'O ciclo vinculado'}${cycle?.title || cycle?.repoName ? ` (${cycle.title || cycle.repoName})` : ''} terminou com falha no Antigravity. Pode verificar o motivo, corrigir/retomar e continuar o plano?`,
      );
    }
    if (reason === 'user_turn_unanswered') {
      return ensureOrchestratorMention(
        cycle?.id
          ? `A última solicitação ficou sem resposta aqui. Pode verificar o andamento de ${cycleRef} e continuar aplicando o plano?`
          : 'A última mensagem ficou sem resposta aqui. Pode verificar o status atual e continuar com o próximo passo do plano?',
      );
    }
    if (reason === 'continuous_idle_stalled') {
      const chip = String(continueChipLabel || '').trim();
      if (chip) {
        return ensureOrchestratorMention(
          `Pode prosseguir (${chip}) e continuar aplicando a próxima etapa do plano?`,
        );
      }
      return ensureOrchestratorMention(
        cycle?.id
          ? `Pode verificar o andamento de ${cycleRef} e continuar para a próxima etapa do plano?`
          : 'Pode verificar se ainda há etapas pendentes no plano e continuar a execução?',
      );
    }
    return ensureOrchestratorMention(
      `A conexão oscilou aqui. Pode verificar o andamento de ${cycleRef} e continuar aplicando o plano.`,
    );
  }

  function buildNextPhasePrompt({ completedPhase, nextPhase, gitResult, backupResult, customTemplate } = {}) {
    const notes = [];
    if (gitResult?.ok && gitResult.steps) {
      const c = gitResult.steps.commit?.status;
      const m = gitResult.steps.merge?.status;
      const p = gitResult.steps.push?.status;
      const parts = [];
      if (c === 'committed') parts.push(`commit ${gitResult.headSha ? gitResult.headSha.slice(0, 7) : 'ok'}`);
      else if (c === 'clean_noop') parts.push('working tree limpo');
      if (m === 'merged') parts.push(`merge -> ${gitResult.branch}`);
      if (p === 'pushed') parts.push(`push -> ${gitResult.steps.push.remote}/${gitResult.steps.push.branch}`);
      if (parts.length > 0) notes.push(`Git (${gitResult.repoName}): ${parts.join(', ')}`);
    }
    if (backupResult?.ok) {
      notes.push(
        backupResult.copiedCount > 0 && backupResult.destinationDir
          ? `Drive Backup: ${backupResult.copiedCount} arquivo(s) copiado(s) para ${backupResult.destinationDir}`
          : `Drive Backup: 0 novos arquivos (${backupResult.skippedUnchangedCount || 0} mantido(s))`,
      );
    }

    const doneLabel = completedPhase ? `Fase ${completedPhase}` : 'a fase anterior';
    const nextLabel = nextPhase ? `a Fase ${nextPhase}` : 'a próxima fase do plano';
    const tpl = String(customTemplate || '').trim();
    if (tpl) {
      return ensureOrchestratorMention(
        tpl
          .replace(/\{completedPhase\}/g, completedPhase ? String(completedPhase) : '')
          .replace(/\{nextPhase\}/g, nextPhase ? String(nextPhase) : '')
          .replace(/\{pipelineSummary\}/g, notes.join(' | ') || 'ok'),
      );
    }

    const summaryDetail = notes.length > 0 ? ` (${notes.join(' · ')})` : '';
    return ensureOrchestratorMention(
      `${doneLabel} pronta${summaryDetail}. Pode aplicar e seguir agora com ${nextLabel}.`,
    );
  }

  function collectDiagnosticCodes({ bridgeReachable, bridgeNeedsRestart, selectorAudit, tabRuntime, recentLogs, chatId = null } = {}) {
    const codes = [];
    if (!bridgeReachable) codes.push('ERR_BRIDGE_OFFLINE');
    if (bridgeNeedsRestart) codes.push('WARN_BRIDGE_NEEDS_RESTART');
    if (selectorAudit) {
      if (!selectorAudit.composer?.found) codes.push('ERR_SELECTOR_COMPOSER');
      const sendIdleHidden = Boolean(
        selectorAudit.sendButton?.idleHidden ||
          (selectorAudit.composer?.found && selectorAudit.composer?.empty === true),
      );
      if (!selectorAudit.sendButton?.found && !sendIdleHidden) codes.push('ERR_SELECTOR_SEND');
    }
    const knownPipelineCodes = new Set([
      'ERR_TEST_GATE',
      'ERR_GIT_COMMIT',
      'ERR_GIT_MERGE',
      'ERR_GIT_PUSH',
      'ERR_DRIVE_BACKUP',
    ]);
    if (tabRuntime && typeof tabRuntime === 'object') {
      if (tabRuntime.lastPipelineErrorCode && knownPipelineCodes.has(tabRuntime.lastPipelineErrorCode)) {
        codes.push(tabRuntime.lastPipelineErrorCode);
      }
    } else if (Array.isArray(recentLogs)) {
      for (const entry of recentLogs.slice(-15)) {
        if (chatId && entry?.chatId && entry.chatId !== chatId) continue;
        if (entry?.code && knownPipelineCodes.has(entry.code) && !codes.includes(entry.code)) {
          codes.push(entry.code);
        }
      }
    }
    if (codes.length === 0) codes.push('OK_HEALTHY');
    return codes;
  }

  function formatDiagnosticReport({
    extensionVersion = '1.0.0',
    bridgeUrl = DEFAULT_BRIDGE_URL,
    bridgeReachable = false,
    bridgeNeedsRestart = false,
    bridgeError = '',
    bridgeStatus = null,
    chatId = null,
    chatConfig = null,
    tabRuntime = null,
    selectorAudit = null,
    recentLogs = [],
  } = {}) {
    const codes = collectDiagnosticCodes({
      bridgeReachable,
      bridgeNeedsRestart,
      selectorAudit,
      tabRuntime,
      recentLogs,
      chatId,
    });
    const cleanBridgeError = String(bridgeError || '');

    const summaryObj = {
      generatedAt: new Date().toISOString(),
      extensionVersion,
      bridgeUrl,
      bridgeReachable: Boolean(bridgeReachable),
      bridgeNeedsRestart: Boolean(bridgeNeedsRestart),
      bridgeError: cleanBridgeError,
      codes,
      server: bridgeStatus?.server || null,
      chatId: chatId || null,
      chatConfig: chatConfig || null,
      tabRuntime: tabRuntime || null,
      selectorAudit: selectorAudit || null,
      activeCyclesCount: Array.isArray(bridgeStatus?.activeCycles) ? bridgeStatus.activeCycles.length : 0,
      recentLogs: Array.isArray(recentLogs) ? recentLogs.slice(-12) : [],
    };

    const lines = [
      `### AGY Carbon Bridge — Relatório de Diagnóstico`,
      `- **Status Codes:** ${codes.join(', ')}`,
      `- **Bridge URL:** \`${bridgeUrl}\` (reachable: ${bridgeReachable ? 'yes' : 'no'}${bridgeNeedsRestart ? ', RESTART_NEEDED' : ''}${!bridgeReachable && cleanBridgeError ? `, error=${cleanBridgeError}` : ''})`,
      `- **Chat ID:** \`${chatId || 'none'}\` | **Continuous:** ${chatConfig?.continuousMode ? 'ON' : 'OFF'} | **Bound Repo:** \`${chatConfig?.boundRepo || 'unbound'}\``,
      `- **Selectors:** composer=${selectorAudit?.composer?.found ? 'OK' : 'MISSING'}, send=${selectorAudit?.sendButton?.found ? 'OK' : selectorAudit?.sendButton?.idleHidden || (selectorAudit?.composer?.found && selectorAudit?.composer?.empty === true) ? 'idle' : 'MISSING'}, stop=${selectorAudit?.stopButton?.found ? 'active' : 'idle'}`,
      ``,
      '```json',
      JSON.stringify(summaryObj, null, 2),
      '```',
    ];
    return lines.join('\n');
  }

  function sanitizeBridgeUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_BRIDGE_URL;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      return null;
    }
    return parsed.origin;
  }

  function inferRepoFromBridgeStatus(bridgeStatus) {
    if (!bridgeStatus || typeof bridgeStatus !== 'object') return '';
    const active = Array.isArray(bridgeStatus.activeCycles) ? bridgeStatus.activeCycles : [];
    if (active.length === 1) {
      return String(active[0]?.repoPath || active[0]?.repoName || '').trim();
    }
    const recent = Array.isArray(bridgeStatus.recentCycles) ? bridgeStatus.recentCycles : [];
    const recentNames = new Set(recent.map((c) => String(c?.repoName || '').trim()).filter(Boolean));
    if (recentNames.size === 1) {
      const onlyName = [...recentNames][0];
      const withPath = recent.find((c) => String(c?.repoName || '').trim() === onlyName && String(c?.repoPath || '').trim());
      return withPath ? String(withPath.repoPath).trim() : onlyName;
    }
    const repos = Array.isArray(bridgeStatus.repos) ? bridgeStatus.repos : [];
    if (repos.length === 1) {
      return String(repos[0]?.path || repos[0]?.name || '').trim();
    }
    return '';
  }

  function resolvePipelineTarget({
    chatConfig = {},
    forceGit = null,
    forceDrive = null,
    bridgeStatus = null,
    allowUnboundInference = true,
  } = {}) {
    const wantCommit = Boolean(forceGit?.doCommit !== undefined ? forceGit.doCommit : chatConfig.doCommit);
    const wantMerge = Boolean(forceGit?.doMerge !== undefined ? forceGit.doMerge : chatConfig.doMerge);
    const wantPush = Boolean(forceGit?.doPush !== undefined ? forceGit.doPush : chatConfig.doPush);
    const wantDrive = Boolean(forceDrive !== null ? forceDrive : chatConfig.doDriveBackup);
    if (!wantCommit && !wantMerge && !wantPush && !wantDrive) {
      return { skip: true, wantCommit, wantMerge, wantPush, wantDrive, repo: '' };
    }
    const explicitRepo = String(chatConfig.boundRepo || '').trim();
    const repo = explicitRepo || (allowUnboundInference ? inferRepoFromBridgeStatus(bridgeStatus) : '');
    return { skip: false, wantCommit, wantMerge, wantPush, wantDrive, repo };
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

  return {
    DEFAULT_BRIDGE_URL,
    ORCHESTRATOR_MENTION,
    ORCHESTRATOR_MENTION_PREFIX,
    DEFAULT_SELECTORS,
    DEFAULT_BACKGROUND_POLICY,
    DEFAULT_CHAT_CONFIG,
    STALE_AWAITING_REVIEW_MS,
    normalizeTextForMatch,
    fnv1aHash,
    extractGeminiChatId,
    buildGeminiChatUrl,
    shouldKeepChatOpen,
    classifyAssistantTurn,
    detectDisconnectSignal,
    classifyErrorBanner,
    detectResponseTruncation,
    detectMcpToolFailure,
    shouldExtensionEnterMirrorMode,
    detectAssistantQuestion,
    extractQuestionExcerpt,
    evaluatePermissionCandidate,
    normalizeDecisionCard,
    computeRecoveryBackoffMs,
    findRelevantCycle,
    resolveQueuedCycleBlockState,
    isCycleExplicitlyMentioned,
    seedBaselineCycleStamps,
    evaluateStallAndRecovery,
    ensureOrchestratorMention,
    buildRecoveryPrompt,
    buildNextPhasePrompt,
    collectDiagnosticCodes,
    formatDiagnosticReport,
    sanitizeBridgeUrl,
    inferRepoFromBridgeStatus,
    resolvePipelineTarget,
  };
});
