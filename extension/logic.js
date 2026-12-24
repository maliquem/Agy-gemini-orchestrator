(function (root, factory) {
  const api = factory();
  root.AgyBridgeLogic = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})(globalThis, function () {
  const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:4877';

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
    /(?:\[agy_all_complete\]|\btodas as fases(?: do plano)? (?:foram )?concluid[ao]s\b|\b100% do plano(?: foi)? concluido\b|\broadmap completo\b|\btodas as etapas (?:foram )?finalizadas\b|\btodas as tarefas (?:foram )?concluidas\b|\bplano inteiro concluido\b|\ball phases(?: of the plan)? (?:are )?complete(?:d)?\b|\b100% of the plan (?:is )?complete(?:d)?\b|\bentire roadmap complete(?:d)?\b)/i;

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

  function classifyAssistantTurn(text) {
    const raw = String(text || '').trim();
    if (!raw) {
      return { kind: 'NORMAL', completedPhase: null, nextPhase: null, confidence: 'low', matchedRule: null };
    }
    const normFull = normalizeTextForMatch(raw);
    if (normFull.includes('[agy_no_handoff]')) {
      return { kind: 'NORMAL', completedPhase: null, nextPhase: null, confidence: 'low', matchedRule: null };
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

  function computeRecoveryBackoffMs(consecutiveCount, minCooldownMs = 25000, maxCooldownMs = 180000) {
    const count = Math.max(0, Number(consecutiveCount) || 0);
    return Math.min(maxCooldownMs, minCooldownMs * Math.pow(2, count));
  }

  function findRelevantCycle(bridgeStatus, chatConfig, { allowUnboundSingle = false } = {}) {
    const active = Array.isArray(bridgeStatus?.activeCycles) ? bridgeStatus.activeCycles : [];
    if (active.length === 0) return null;
    const bound = String(chatConfig?.boundRepo || '').trim().toLowerCase();
    if (bound) {
      return (
        active.find(
          (c) =>
            String(c.repoPath || '').trim().toLowerCase() === bound ||
            String(c.repoName || '').trim().toLowerCase() === bound,
        ) || null
      );
    }
    return allowUnboundSingle && active.length === 1 ? active[0] : null;
  }

  function evaluateStallAndRecovery({ bridgeStatus, chatConfig, tabRuntime, nowMs = Date.now() } = {}) {
    const cfg = { ...DEFAULT_CHAT_CONFIG, ...(chatConfig || {}) };
    if (!cfg.autoReconnect) {
      return { shouldRecover: false, reason: 'auto_reconnect_disabled', cycle: null };
    }
    if (tabRuntime?.isStreaming) {
      return { shouldRecover: false, reason: 'still_streaming', cycle: null };
    }
    if (tabRuntime?.userTypingActive) {
      return { shouldRecover: false, reason: 'user_typing', cycle: null };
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
    const cycle = findRelevantCycle(bridgeStatus, cfg, { allowUnboundSingle: false });
    const hasTrackedCycle = Boolean(tabRuntime?.trackedCycleId || cycle);

    if (tabRuntime?.disconnectSignal?.detected) {
      if (!cfg.continuousMode && !hasTrackedCycle) {
        return { shouldRecover: false, reason: 'no_active_cycle', cycle: null };
      }
      return {
        shouldRecover: true,
        reason: 'disconnect_signal',
        cycle,
        cooldownMs,
        nextBackoffMs: computeRecoveryBackoffMs(consecutive + 1),
      };
    }

    if (cycle && cycle.status === 'awaiting_review') {
      const cycleStamp = `${cycle.id}@${cycle.updatedAt || ''}`;
      if (
        tabRuntime?.lastRecoveredCycleStamp === cycleStamp &&
        Number(tabRuntime?.lastTurnSettledAt) > Number(tabRuntime?.lastAutoRecoveryAt)
      ) {
        return { shouldRecover: false, reason: 'cycle_already_prompted', cycle };
      }
      const updatedMs = Date.parse(cycle.updatedAt || '') || 0;
      const streamEndMs = Number(tabRuntime?.lastStreamEndAt) || 0;
      const refMs = Math.max(updatedMs, streamEndMs);
      if (refMs > 0 && nowMs - refMs >= stallTimeoutMs) {
        return {
          shouldRecover: true,
          reason: 'awaiting_review_stalled',
          cycle,
          cooldownMs,
          nextBackoffMs: computeRecoveryBackoffMs(consecutive + 1),
        };
      }
    }

    const lastStreamEndAt = Number(tabRuntime?.lastStreamEndAt) || 0;
    const lastTurnSettledAt = Number(tabRuntime?.lastTurnSettledAt) || 0;
    if (hasTrackedCycle && lastStreamEndAt > 0 && lastTurnSettledAt < lastStreamEndAt && nowMs - lastStreamEndAt >= stallTimeoutMs) {
      return {
        shouldRecover: true,
        reason: 'stream_drop_stalled',
        cycle,
        cooldownMs,
        nextBackoffMs: computeRecoveryBackoffMs(consecutive + 1),
      };
    }

    return { shouldRecover: false, reason: 'healthy', cycle };
  }

  function buildRecoveryPrompt({ reason, cycle } = {}) {
    let cycleRef = 'o último ciclo em andamento';
    if (cycle?.id) {
      const label = cycle.title || cycle.repoName || '';
      cycleRef = label ? `o ciclo ${cycle.id} (${label})` : `o ciclo ${cycle.id}`;
    }
    if (reason === 'awaiting_review_stalled') {
      return `Pode verificar, aprovar e aplicar os próximos passos para ${cycleRef}, que já terminou a execução, e continuar o plano.`;
    }
    return `A conexão oscilou aqui. Pode verificar o andamento de ${cycleRef} e continuar aplicando o plano.`;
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
      return tpl
        .replace(/\{completedPhase\}/g, completedPhase ? String(completedPhase) : '')
        .replace(/\{nextPhase\}/g, nextPhase ? String(nextPhase) : '')
        .replace(/\{pipelineSummary\}/g, notes.join(' | ') || 'ok');
    }

    const summaryDetail = notes.length > 0 ? ` (${notes.join(' · ')})` : '';
    return `${doneLabel} pronta${summaryDetail}. Pode aplicar e seguir agora com ${nextLabel}.`;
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

  return {
    DEFAULT_BRIDGE_URL,
    DEFAULT_SELECTORS,
    DEFAULT_BACKGROUND_POLICY,
    DEFAULT_CHAT_CONFIG,
    normalizeTextForMatch,
    fnv1aHash,
    extractGeminiChatId,
    buildGeminiChatUrl,
    shouldKeepChatOpen,
    classifyAssistantTurn,
    detectDisconnectSignal,
    computeRecoveryBackoffMs,
    findRelevantCycle,
    evaluateStallAndRecovery,
    buildRecoveryPrompt,
    buildNextPhasePrompt,
    collectDiagnosticCodes,
    formatDiagnosticReport,
    sanitizeBridgeUrl,
    inferRepoFromBridgeStatus,
    resolvePipelineTarget,
  };
});
