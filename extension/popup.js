(function () {
const Logic = globalThis.AgyBridgeLogic;
const hasChromeExtension = Boolean(globalThis.chrome?.runtime?.id);

const uiState = {
  snapshot: null,
  activeTab: 'esteira',
};

function createStandalonePreviewSnapshot() {
  return {
    ok: true,
    store: {
      bridgeUrl: 'http://127.0.0.1:4877',
      theme: 'dark',
      backgroundPolicy: { ...Logic.DEFAULT_BACKGROUND_POLICY },
      chats: {
        '9a8f21b4c011e7d2': {
          continuousMode: true,
          autoReconnect: true,
          requireCleanTests: true,
          doCommit: true,
          doMerge: true,
          mergeTargetBranch: 'main',
          doPush: false,
          pushRemote: 'origin',
          doDriveBackup: true,
          boundRepo: 'C:\\src\\Agy-gemini-orchestrator',
          stallTimeoutMs: 35000,
          label: 'AGY Carbon Bridge V1',
          updatedAt: '2026-12-22T17:30:00.000Z',
        },
        '3f7e90a12c88b401': {
          continuousMode: false,
          autoReconnect: true,
          requireCleanTests: true,
          doCommit: true,
          doMerge: false,
          mergeTargetBranch: 'auto',
          doPush: false,
          pushRemote: 'origin',
          doDriveBackup: true,
          boundRepo: 'C:\\src\\GuJian-Translation',
          stallTimeoutMs: 45000,
          label: 'GuJian HD Textures L10N',
          updatedAt: '2026-12-22T16:12:00.000Z',
        },
      },
      logs: [
        { ts: '2026-12-22T17:28:11.000Z', level: 'info', code: 'GIT_PIPELINE_OK', chatId: '9a8f21b4c011e7d2', message: 'Git OK (Agy-gemini-orchestrator@main)' },
        { ts: '2026-12-22T17:28:14.000Z', level: 'info', code: 'DRIVE_BACKUP_OK', chatId: '9a8f21b4c011e7d2', message: 'Drive Backup OK (4 novos, 12 mantidos)' },
      ],
    },
    bridgeReachable: true,
    bridgeNeedsRestart: false,
    bridgeStatus: {
      ok: true,
      bridgeVersion: '1.0.0',
      server: {
        host: '127.0.0.1',
        port: 4877,
        execBackend: 'conversation',
        lsConnected: true,
        activeRuns: 1,
        autoAnalise: true,
      },
      repos: [
        { name: 'Agy-gemini-orchestrator', path: 'C:\\src\\Agy-gemini-orchestrator', isGit: true, branch: 'main', dirtyCount: 2 },
        { name: 'GuJian-Translation', path: 'C:\\src\\GuJian-Translation', isGit: false, branch: null, dirtyCount: 0 },
      ],
      activeCycles: [
        {
          id: 'cyc_91f0c2',
          title: 'Build AGY Carbon Bridge V1',
          repoName: 'Agy-gemini-orchestrator',
          repoPath: 'C:\\src\\Agy-gemini-orchestrator',
          status: 'executing',
          iteration: 1,
          maxIterations: 3,
          executorModel: 'gemini-4-hydrogen-high',
          latestStep: 'edit_file extension/popup.js',
        },
      ],
      recentCycles: [
        {
          id: 'cyc_91f0c2',
          title: 'Build AGY Carbon Bridge V1',
          repoName: 'Agy-gemini-orchestrator',
          status: 'executing',
          iteration: 1,
          maxIterations: 3,
          verdict: null,
        },
        {
          id: 'cyc_88ab10',
          title: 'Dynamic Gold Quality modes',
          repoName: 'Agy-gemini-orchestrator',
          status: 'approved',
          iteration: 1,
          maxIterations: 3,
          verdict: 'approved',
        },
      ],
      driveCandidates: ['G:\\Meu Drive', 'C:\\Users\\Jael\\Google Drive'],
      bridgeConfig: {
        driveBackupRoot: 'G:\\Meu Drive\\AGY-Carbon-Backups',
        artifactExtensions: ['.dds', '.ktx2', '.png', '.xdelta', '.bps', '.iso', '.zip'],
        artifactFolders: ['textures', 'hd_textures', 'patches', 'assets', 'dumps'],
        defaultMergeBranch: 'auto',
        defaultPushRemote: 'origin',
        stallTimeoutSec: 35,
        backupScheduleMinutes: 30,
      },
    },
    activeTabId: 101,
    activeChatId: '9a8f21b4c011e7d2',
    openChatIds: ['9a8f21b4c011e7d2'],
    activeChatConfig: {
      continuousMode: true,
      autoReconnect: true,
      requireCleanTests: true,
      doCommit: true,
      doMerge: true,
      mergeTargetBranch: 'main',
      doPush: false,
      pushRemote: 'origin',
      doDriveBackup: true,
      boundRepo: 'C:\\src\\Agy-gemini-orchestrator',
      stallTimeoutMs: 35000,
      label: 'AGY Carbon Bridge V1',
      customPromptTemplate: '',
    },
    activeTabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      selectorAudit: {
        composer: { found: true, selector: 'div.ql-editor[contenteditable="true"]' },
        sendButton: { found: true, selector: 'button.send-button', disabled: false },
        stopButton: { found: false, selector: null },
        assistantMessage: { found: true, selector: 'model-response message-content', count: 4 },
        errorBanner: { found: false, selector: null },
        retryButton: { found: false, selector: null },
      },
    },
    diagnosticReport: 'OK_HEALTHY',
  };
}

async function sendBg(msg) {
  if (!hasChromeExtension) {
    return uiState.snapshot;
  }
  return chrome.runtime.sendMessage(msg);
}

function $(id) {
  return document.getElementById(id);
}

function setFeedback(id, text, isError = false) {
  const el = $(id);
  if (!el) return;
  if (!text) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = text;
  el.style.borderColor = isError ? 'var(--err)' : 'var(--ok)';
  el.classList.remove('hidden');
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
}

function activateTab(tabName) {
  uiState.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
}

function renderRepoSelect(selectEl, repos, selectedPath) {
  if (!selectEl) return;
  const currentVal = selectedPath || '';
  selectEl.innerHTML = '<option value="">— Selecionar repositório —</option>';
  for (const r of repos || []) {
    const opt = document.createElement('option');
    opt.value = r.path;
    const gitTag = r.isGit ? `${r.branch || 'git'}${r.dirtyCount ? ` · ${r.dirtyCount}∆` : ''}` : 'sem-git';
    opt.textContent = `${r.name} (${gitTag})`;
    if (r.path.toLowerCase() === currentVal.toLowerCase()) opt.selected = true;
    selectEl.appendChild(opt);
  }
}

function renderCyclesList(containerEl, countEl, items, { isActiveList = false } = {}) {
  countEl.textContent = String(items.length);
  containerEl.innerHTML = '';
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-note';
    empty.textContent = isActiveList ? 'Nenhum ciclo ativo no momento.' : 'Nenhum ciclo registrado.';
    containerEl.appendChild(empty);
    return;
  }
  for (const c of items) {
    const row = document.createElement('div');
    row.className = 'list-item';

    const main = document.createElement('div');
    main.className = 'list-item-main';
    const title = document.createElement('div');
    title.className = 'list-item-title';
    title.textContent = c.title || c.id;
    const sub = document.createElement('div');
    sub.className = 'list-item-sub';
    sub.textContent = `${c.repoName} · #${c.iteration}/${c.maxIterations}${c.latestStep ? ` · ${c.latestStep}` : ''}`;
    main.append(title, sub);

    const badge = document.createElement('span');
    const st = c.status || 'unknown';
    const cls = st === 'approved' ? 'ok' : st === 'executing' ? 'blue' : st === 'awaiting_review' ? 'warn' : st === 'failed' ? 'err' : '';
    badge.className = `badge ${cls}`;
    badge.textContent = st;

    row.append(main, badge);
    containerEl.appendChild(row);
  }
}

function renderSavedChats(store, activeChatId, openChatIds = []) {
  const entries = Object.entries(store?.chats || {});
  const openSet = new Set(Array.isArray(openChatIds) ? openChatIds : []);
  $('saved-chats-count').textContent = String(entries.length);
  const container = $('saved-chats-list');
  container.innerHTML = '';
  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-note';
    empty.textContent = 'Nenhum chat vinculado ainda. Ative o Modo Contínuo na aba Esteira.';
    container.appendChild(empty);
    return;
  }
  for (const [cid, cfg] of entries) {
    const isOpen = openSet.has(cid);
    const row = document.createElement('div');
    row.className = 'list-item';

    const main = document.createElement('div');
    main.className = 'list-item-main';
    const title = document.createElement('div');
    title.className = 'list-item-title';
    title.textContent = `${cfg.label || cid}${cid === activeChatId ? ' (Atual)' : ''}`;
    const sub = document.createElement('div');
    sub.className = 'list-item-sub';
    const repoName = cfg.boundRepo ? cfg.boundRepo.split(/[\\/]/).pop() : 'Sem repo';
    sub.textContent = `${cid} · ${repoName} · ${cfg.doCommit ? 'Commit' : ''}${cfg.doMerge ? '+Merge' : ''}${cfg.doPush ? '+Push' : ''}${cfg.doDriveBackup ? '+Drive' : ''}`;
    main.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'list-item-actions';

    const openBadge = document.createElement('span');
    openBadge.className = `badge ${isOpen ? 'ok' : 'warn'}`;
    openBadge.textContent = isOpen ? 'Aberta' : 'Fechada';

    const badge = document.createElement('span');
    badge.className = `badge ${cfg.continuousMode ? 'blue' : ''}`;
    badge.textContent = cfg.continuousMode ? 'ON' : 'OFF';

    actions.append(openBadge, badge);

    if (!isOpen) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-sm';
      openBtn.textContent = 'Abrir';
      openBtn.addEventListener('click', async () => {
        const res = await sendBg({
          type: 'POPUP_OPEN_SAVED_CHAT',
          chatId: cid,
          activeTabId: uiState.snapshot?.activeTabId,
        });
        if (res?.snapshot) uiState.snapshot = res.snapshot;
        renderSnapshot();
      });
      actions.append(openBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-sm';
    delBtn.textContent = 'Remover';
    delBtn.addEventListener('click', async () => {
      uiState.snapshot = await sendBg({ type: 'POPUP_DELETE_CHAT', chatId: cid, activeTabId: uiState.snapshot?.activeTabId });
      renderSnapshot();
    });
    actions.append(delBtn);

    row.append(main, actions);
    container.appendChild(row);
  }
}

function renderSelectorAudit(audit) {
  const grid = $('selector-audit-grid');
  grid.innerHTML = '';
  const items = [
    ['Composer', audit?.composer],
    ['Botão Enviar', audit?.sendButton],
    ['Botão Stop', audit?.stopButton],
    ['Resposta IA', audit?.assistantMessage],
    ['Banner Erro', audit?.errorBanner],
    ['Botão Retry', audit?.retryButton],
  ];
  for (const [label, info] of items) {
    const cell = document.createElement('div');
    cell.className = 'selector-cell';
    const nameEl = document.createElement('span');
    nameEl.textContent = label;
    const badge = document.createElement('span');
    const found = Boolean(info?.found);
    const sendIdleHidden =
      label === 'Botão Enviar' &&
      !found &&
      Boolean(info?.idleHidden || (audit?.composer?.found && audit?.composer?.empty));
    const isOptionalIdle = label === 'Botão Stop' || label === 'Banner Erro' || label === 'Botão Retry' || sendIdleHidden;
    badge.className = `badge ${found ? (label === 'Banner Erro' ? 'warn' : 'ok') : isOptionalIdle ? '' : 'err'}`;
    badge.textContent = found ? 'OK' : isOptionalIdle ? 'idle' : 'ausente';
    cell.append(nameEl, badge);
    grid.appendChild(cell);
  }
}

function renderSnapshot() {
  const snap = uiState.snapshot;
  if (!snap) return;

  applyTheme(snap.store?.theme || 'dark');

  const dot = $('conn-dot');
  const connText = $('conn-text');
  const alertBox = $('bridge-alert');
  dot.className = 'status-dot';
  if (!snap.bridgeReachable) {
    dot.classList.add('offline');
    connText.textContent = 'Offline';
    $('server-meta').textContent = `${snap.store?.bridgeUrl || Logic.DEFAULT_BRIDGE_URL} inacessível`;
    const errSuffix = snap.bridgeError ? ` (${snap.bridgeError})` : '';
    alertBox.textContent = `Servidor AGY Orchestrator offline. Inicie node src/cli.mjs serve na porta 4877.${errSuffix}`;
    alertBox.classList.remove('hidden');
  } else if (snap.bridgeNeedsRestart) {
    dot.classList.add('warn');
    connText.textContent = 'Reiniciar';
    $('server-meta').textContent = 'Versão antiga sem /bridge/*';
    alertBox.textContent = 'Servidor respondeu /healthz mas falta /bridge/*. Reinicie o servidor do Orchestrator.';
    alertBox.classList.remove('hidden');
  } else {
    dot.classList.add('online');
    connText.textContent = 'Online';
    const srv = snap.bridgeStatus?.server;
    $('server-meta').textContent = `${srv?.host || '127.0.0.1'}:${srv?.port || 4877} · ${srv?.execBackend || 'cli'} · ${srv?.activeRuns ?? 0} em execução`;
    alertBox.classList.add('hidden');
  }

  // Esteira tab
  const chatId = snap.activeChatId;
  $('active-chat-id').textContent = chatId || 'Abra gemini.google.com/app/...';
  const cfg = snap.activeChatConfig || Logic.DEFAULT_CHAT_CONFIG;
  const mirrorInfo =
    typeof Logic?.shouldExtensionEnterMirrorMode === 'function'
      ? Logic.shouldExtensionEnterMirrorMode({
          coordination: snap.bridgeStatus?.coordination || null,
          chatId,
          boundRepo: cfg.boundRepo || '',
          mentionedCycleIds: snap.activeTabRuntime?.mentionedCycleIds || [],
        })
      : { mirror: false, reason: null };
  let mirrorBadge = $('desktop-mirror-badge');
  if (!mirrorBadge && alertBox?.parentElement) {
    mirrorBadge = document.createElement('div');
    mirrorBadge.id = 'desktop-mirror-badge';
    mirrorBadge.style.cssText =
      'margin: 6px 0 8px; padding: 6px 9px; border-radius: 7px; font-size: 11px; font-weight: 600; background: rgba(56, 189, 248, 0.14); border: 1px solid rgba(56, 189, 248, 0.4); color: #38bdf8;';
    alertBox.parentElement.insertBefore(mirrorBadge, alertBox.nextSibling);
  }
  if (mirrorBadge) {
    if (snap.bridgeReachable && !snap.bridgeNeedsRestart && mirrorInfo.mirror) {
      mirrorBadge.textContent = 'Desktop ativo · Modo espelho';
      mirrorBadge.title = 'O Desktop lidera a injeção automática neste chat/repositório. HUD e botões manuais continuam ativos.';
      mirrorBadge.classList.remove('hidden');
      mirrorBadge.style.display = '';
    } else {
      mirrorBadge.textContent = '';
      mirrorBadge.classList.add('hidden');
      mirrorBadge.style.display = 'none';
    }
  }
  const hasChat = Boolean(chatId);
  $('toggle-continuous').checked = Boolean(cfg.continuousMode);
  $('toggle-continuous').disabled = !hasChat;
  $('chk-reconnect').checked = Boolean(cfg.autoReconnect);
  $('chk-testgate').checked = Boolean(cfg.requireCleanTests);
  $('chk-commit').checked = Boolean(cfg.doCommit);
  $('chk-merge').checked = Boolean(cfg.doMerge);
  $('chk-push').checked = Boolean(cfg.doPush);
  $('chk-drive').checked = Boolean(cfg.doDriveBackup);

  const repos = snap.bridgeStatus?.repos || [];
  renderRepoSelect($('select-bound-repo'), repos, cfg.boundRepo);
  renderRepoSelect($('select-manual-repo'), repos, cfg.boundRepo || repos[0]?.path || '');
  renderCyclesList($('active-cycles-list'), $('active-cycles-count'), snap.bridgeStatus?.activeCycles || [], { isActiveList: true });
  renderCyclesList($('recent-cycles-list'), $('recent-cycles-count'), snap.bridgeStatus?.recentCycles || []);

  // Chats tab
  const bgPolicy = { ...Logic.DEFAULT_BACKGROUND_POLICY, ...(snap.store?.backgroundPolicy || {}) };
  $('chk-bg-reopen').checked = bgPolicy.autoReopenClosedChats !== false;
  $('chk-bg-microwake').checked = bgPolicy.microWakeHiddenTabs !== false;
  $('chk-bg-workerwin').checked = Boolean(bgPolicy.useWorkerWindow);
  renderSavedChats(snap.store, chatId, snap.openChatIds || []);
  $('input-chat-label').value = cfg.label || '';
  $('input-chat-stall').value = String(Math.round((Number(cfg.stallTimeoutMs) || 35000) / 1000));
  $('input-chat-merge-branch').value = cfg.mergeTargetBranch || 'auto';
  $('input-chat-template').value = cfg.customPromptTemplate || '';

  // Git & Drive tab
  const bcfg = snap.bridgeStatus?.bridgeConfig;
  if (bcfg) {
    $('input-drive-root').value = bcfg.driveBackupRoot || '';
    $('input-default-branch').value = bcfg.defaultMergeBranch || 'auto';
    $('input-default-remote').value = bcfg.defaultPushRemote || 'origin';
    $('input-stall-sec').value = String(bcfg.stallTimeoutSec ?? 35);
    $('input-schedule-min').value = String(bcfg.backupScheduleMinutes ?? 0);
    $('input-artifact-folders').value = (bcfg.artifactFolders || []).join(', ');
    $('input-artifact-exts').value = (bcfg.artifactExtensions || []).join(', ');
  }
  const candRow = $('drive-candidates-row');
  candRow.innerHTML = '';
  for (const cand of snap.bridgeStatus?.driveCandidates || []) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'candidate-chip';
    chip.textContent = cand;
    chip.addEventListener('click', () => {
      $('input-drive-root').value = cand;
    });
    candRow.appendChild(chip);
  }

  // Diagnostico tab
  $('input-bridge-url').value = snap.store?.bridgeUrl || Logic.DEFAULT_BRIDGE_URL;
  $('input-sel-composer').value = snap.store?.customSelectors?.composer || '';
  $('input-sel-send').value = snap.store?.customSelectors?.sendButton || '';
  const codes = Logic.collectDiagnosticCodes({
    bridgeReachable: snap.bridgeReachable,
    bridgeNeedsRestart: snap.bridgeNeedsRestart,
    selectorAudit: snap.activeTabRuntime?.selectorAudit || null,
    tabRuntime: snap.activeTabRuntime || null,
    recentLogs: snap.store?.logs || [],
    chatId: snap.activeChatId || null,
  });
  const codesRow = $('diag-codes-row');
  codesRow.innerHTML = '';
  for (const code of codes) {
    const badge = document.createElement('span');
    badge.className = `badge ${code === 'OK_HEALTHY' ? 'ok' : code.startsWith('WARN_') ? 'warn' : 'err'}`;
    badge.textContent = code;
    codesRow.appendChild(badge);
  }
  renderSelectorAudit(snap.activeTabRuntime?.selectorAudit || null);

  const logsBox = $('diag-logs-box');
  logsBox.innerHTML = '';
  const logs = [...(snap.store?.logs || [])].reverse();
  if (logs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-note';
    empty.textContent = 'Sem eventos recentes.';
    logsBox.appendChild(empty);
  } else {
    for (const entry of logs.slice(0, 25)) {
      const line = document.createElement('div');
      line.className = 'log-line';
      const time = String(entry.ts || '').slice(11, 19);
      line.textContent = `[${time}] ${entry.code || entry.level} · ${entry.message}`;
      logsBox.appendChild(line);
    }
  }
}

async function saveChatPatch(patch, { sourceId = '' } = {}) {
  const chatId = uiState.snapshot?.activeChatId;
  if (!chatId) {
    setFeedback('esteira-feedback', 'Abra uma conversa do Gemini Web para salvar esta opção.', true);
    return;
  }
  const savedChats = uiState.snapshot?.store?.chats;
  const isChatSaved = Boolean(savedChats && Object.hasOwn(savedChats, chatId));
  const enablingContinuous = Boolean(patch?.continuousMode);
  const selectingBoundRepo = Boolean(String(patch?.boundRepo ?? '').trim());
  const finalPatch = { ...(patch || {}) };
  if (
    !isChatSaved &&
    sourceId !== 'chk-reconnect' &&
    finalPatch.autoReconnect === undefined &&
    (enablingContinuous || selectingBoundRepo)
  ) {
    $('chk-reconnect').checked = true;
    finalPatch.autoReconnect = $('chk-reconnect').checked;
  }
  uiState.snapshot = await sendBg({
    type: 'POPUP_SAVE_CHAT_CONFIG',
    chatId,
    activeTabId: uiState.snapshot?.activeTabId,
    patch: finalPatch,
  });
  renderSnapshot();
}

function wireEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab));
  });

  $('btn-theme').addEventListener('click', async () => {
    const cur = uiState.snapshot?.store?.theme === 'light' ? 'light' : 'dark';
    const next = cur === 'dark' ? 'light' : 'dark';
    if (!hasChromeExtension) {
      uiState.snapshot.store.theme = next;
      renderSnapshot();
      return;
    }
    uiState.snapshot = await sendBg({
      type: 'POPUP_SAVE_SETTINGS',
      theme: next,
      activeTabId: uiState.snapshot?.activeTabId,
    });
    renderSnapshot();
  });

  $('btn-sidepanel').addEventListener('click', async () => {
    if (!hasChromeExtension) return;
    try {
      const win = await chrome.windows.getCurrent();
      if (chrome.sidePanel?.open && win?.id) {
        await chrome.sidePanel.open({ windowId: win.id });
        window.close();
        return;
      }
      const res = await sendBg({ type: 'POPUP_OPEN_SIDE_PANEL', windowId: win?.id });
      if (res?.ok) {
        window.close();
      } else {
        setFeedback('esteira-feedback', res?.message || 'Side Panel API indisponível.', true);
      }
    } catch (err) {
      setFeedback('esteira-feedback', err?.message || 'Não foi possível abrir o Painel Lateral.', true);
    }
  });

  $('btn-refresh').addEventListener('click', async () => {
    uiState.snapshot = await sendBg({ type: 'POPUP_GET_STATE', activeTabId: uiState.snapshot?.activeTabId });
    renderSnapshot();
  });

  $('toggle-continuous').addEventListener('change', (e) => saveChatPatch({ continuousMode: e.target.checked }, { sourceId: 'toggle-continuous' }));
  $('select-bound-repo').addEventListener('change', (e) => saveChatPatch({ boundRepo: e.target.value }, { sourceId: 'select-bound-repo' }));
  $('chk-reconnect').addEventListener('change', (e) => saveChatPatch({ autoReconnect: e.target.checked }, { sourceId: 'chk-reconnect' }));
  $('chk-testgate').addEventListener('change', (e) => saveChatPatch({ requireCleanTests: e.target.checked }));
  $('chk-commit').addEventListener('change', (e) => saveChatPatch({ doCommit: e.target.checked }));
  $('chk-merge').addEventListener('change', (e) => saveChatPatch({ doMerge: e.target.checked }));
  $('chk-push').addEventListener('change', (e) => saveChatPatch({ doPush: e.target.checked }));
  $('chk-drive').addEventListener('change', (e) => saveChatPatch({ doDriveBackup: e.target.checked }));

  $('btn-run-pipeline').addEventListener('click', async () => {
    setFeedback('esteira-feedback', 'Executando esteira...', false);
    const res = await sendBg({
      type: 'POPUP_RUN_PHASE_PIPELINE',
      chatId: uiState.snapshot?.activeChatId,
      activeTabId: uiState.snapshot?.activeTabId,
    });
    if (res?.snapshot) uiState.snapshot = res.snapshot;
    renderSnapshot();
    setFeedback('esteira-feedback', res?.ok ? 'Esteira executada com sucesso.' : res?.message || 'Falha na esteira.', !res?.ok);
  });

  $('btn-reconnect-now').addEventListener('click', async () => {
    const res = await sendBg({
      type: 'POPUP_TRIGGER_RECONNECT',
      chatId: uiState.snapshot?.activeChatId,
      tabId: uiState.snapshot?.activeTabId,
      activeTabId: uiState.snapshot?.activeTabId,
    });
    if (res?.snapshot) uiState.snapshot = res.snapshot;
    renderSnapshot();
    setFeedback('esteira-feedback', res?.sent ? 'Prompt de reconexão enviado.' : `Não enviado: ${res?.reason || res?.message || 'composer indisponível'}`, !res?.sent);
  });

  $('btn-save-chat-adv').addEventListener('click', () => {
    const stallSec = Math.max(10, Math.min(600, Number($('input-chat-stall').value) || 35));
    saveChatPatch({
      label: $('input-chat-label').value.trim(),
      stallTimeoutMs: stallSec * 1000,
      mergeTargetBranch: $('input-chat-merge-branch').value.trim() || 'auto',
      customPromptTemplate: $('input-chat-template').value,
    });
  });

  const saveBgPolicy = async (patch) => {
    if (!hasChromeExtension) {
      uiState.snapshot.store.backgroundPolicy = {
        ...Logic.DEFAULT_BACKGROUND_POLICY,
        ...(uiState.snapshot.store.backgroundPolicy || {}),
        ...patch,
      };
      renderSnapshot();
      return;
    }
    uiState.snapshot = await sendBg({
      type: 'POPUP_SAVE_BG_POLICY',
      policy: patch,
      activeTabId: uiState.snapshot?.activeTabId,
    });
    renderSnapshot();
  };

  $('chk-bg-reopen').addEventListener('change', (e) => saveBgPolicy({ autoReopenClosedChats: e.target.checked }));
  $('chk-bg-microwake').addEventListener('change', (e) => saveBgPolicy({ microWakeHiddenTabs: e.target.checked }));
  $('chk-bg-workerwin').addEventListener('change', (e) => saveBgPolicy({ useWorkerWindow: e.target.checked }));

  $('btn-open-worker-win').addEventListener('click', async () => {
    setFeedback('bg-policy-feedback', 'Movendo chats contínuos para a Janela Worker...', false);
    const res = await sendBg({
      type: 'POPUP_MOVE_TO_WORKER_WINDOW',
      activeChatId: uiState.snapshot?.activeChatId,
      activeTabId: uiState.snapshot?.activeTabId,
    });
    if (res?.snapshot) uiState.snapshot = res.snapshot;
    renderSnapshot();
    if (!hasChromeExtension) {
      setFeedback('bg-policy-feedback', 'Preview: Janela Worker configurada.', false);
      return;
    }
    setFeedback(
      'bg-policy-feedback',
      res?.ok
        ? `Janela Worker ativa (${res.movedCount || 0} movida(s), ${res.openedCount || 0} reaberta(s)).`
        : res?.message || 'Não foi possível criar a Janela Worker.',
      !res?.ok,
    );
  });

  $('btn-reopen-closed-now').addEventListener('click', async () => {
    setFeedback('bg-policy-feedback', 'Verificando chats fechados...', false);
    const res = await sendBg({
      type: 'POPUP_REOPEN_CLOSED_NOW',
      activeTabId: uiState.snapshot?.activeTabId,
    });
    if (res?.snapshot) uiState.snapshot = res.snapshot;
    renderSnapshot();
    if (!hasChromeExtension) {
      setFeedback('bg-policy-feedback', 'Preview: 1 chat fechado verificado.', false);
      return;
    }
    setFeedback(
      'bg-policy-feedback',
      res?.ok ? `${res.reopenedCount || 0} chat(s) reaberto(s) em 2º plano.` : res?.message || 'Erro ao reabrir chats.',
      !res?.ok,
    );
  });

  $('btn-manual-git').addEventListener('click', async () => {
    const repo = $('select-manual-repo').value;
    if (!repo) return setFeedback('manual-feedback', 'Selecione um repositório.', true);
    setFeedback('manual-feedback', 'Executando Git Pipeline...', false);
    const cfg = uiState.snapshot?.activeChatConfig || Logic.DEFAULT_CHAT_CONFIG;
    const res = await sendBg({
      type: 'POPUP_RUN_GIT_PIPELINE',
      chatId: uiState.snapshot?.activeChatId,
      activeTabId: uiState.snapshot?.activeTabId,
      payload: {
        repo,
        phaseLabel: $('input-phase-label').value.trim() || 'Fase concluída',
        commitMessage: $('input-commit-msg').value.trim(),
        requireCleanTests: cfg.requireCleanTests,
        doCommit: cfg.doCommit,
        doMerge: cfg.doMerge,
        mergeTargetBranch: cfg.mergeTargetBranch || 'auto',
        doPush: cfg.doPush,
        pushRemote: cfg.pushRemote || 'origin',
      },
    });
    if (res?.snapshot) uiState.snapshot = res.snapshot;
    renderSnapshot();
    setFeedback(
      'manual-feedback',
      res?.ok ? `Git OK (${res.data?.branch} · ${res.data?.headSha?.slice(0, 7) || ''})` : res?.data?.message || res?.message || 'Git falhou',
      !res?.ok,
    );
  });

  $('btn-manual-drive').addEventListener('click', async () => {
    const repo = $('select-manual-repo').value;
    if (!repo) return setFeedback('manual-feedback', 'Selecione um repositório.', true);
    setFeedback('manual-feedback', 'Executando Drive Backup...', false);
    const res = await sendBg({
      type: 'POPUP_RUN_DRIVE_BACKUP',
      chatId: uiState.snapshot?.activeChatId,
      activeTabId: uiState.snapshot?.activeTabId,
      payload: {
        repo,
        phaseLabel: $('input-phase-label').value.trim() || 'manual-backup',
        destinationRoot: $('input-drive-root').value.trim(),
        incrementalOnly: true,
      },
    });
    if (res?.snapshot) uiState.snapshot = res.snapshot;
    renderSnapshot();
    setFeedback(
      'manual-feedback',
      res?.ok ? `Drive Backup OK: ${res.data?.copiedCount} copiados, ${res.data?.skippedUnchangedCount} mantidos.` : res?.data?.message || res?.message || 'Backup falhou',
      !res?.ok,
    );
  });

  $('btn-save-bridge-cfg').addEventListener('click', async () => {
    const parseCsv = (val) =>
      String(val || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const res = await sendBg({
      type: 'POPUP_SAVE_BRIDGE_CONFIG',
      activeTabId: uiState.snapshot?.activeTabId,
      configPatch: {
        driveBackupRoot: $('input-drive-root').value.trim(),
        defaultMergeBranch: $('input-default-branch').value.trim() || 'auto',
        defaultPushRemote: $('input-default-remote').value.trim() || 'origin',
        stallTimeoutSec: Number($('input-stall-sec').value) || 35,
        backupScheduleMinutes: Number($('input-schedule-min').value) || 0,
        artifactFolders: parseCsv($('input-artifact-folders').value),
        artifactExtensions: parseCsv($('input-artifact-exts').value),
      },
    });
    if (res?.ok) uiState.snapshot = res;
    renderSnapshot();
    setFeedback('manual-feedback', res?.saveConfigResult?.ok ? 'Configuração salva no servidor.' : 'Erro ao salvar config.', !res?.saveConfigResult?.ok);
  });

  $('btn-save-bridge-url').addEventListener('click', async () => {
    const res = await sendBg({
      type: 'POPUP_SAVE_SETTINGS',
      bridgeUrl: $('input-bridge-url').value.trim(),
      activeTabId: uiState.snapshot?.activeTabId,
    });
    if (res?.store) uiState.snapshot = res;
    renderSnapshot();
    if (res && !res.ok && res.message) {
      setFeedback('diag-feedback', res.message, true);
    } else {
      setFeedback('diag-feedback', 'URL do Companion salva.', false);
    }
  });

  $('btn-save-selectors').addEventListener('click', async () => {
    uiState.snapshot = await sendBg({
      type: 'POPUP_SAVE_SETTINGS',
      customSelectors: {
        composer: $('input-sel-composer').value.trim(),
        sendButton: $('input-sel-send').value.trim(),
      },
      activeTabId: uiState.snapshot?.activeTabId,
    });
    renderSnapshot();
    setFeedback('diag-feedback', 'Seletores customizados salvos.', false);
  });

  $('btn-test-selectors').addEventListener('click', async () => {
    const res = await sendBg({
      type: 'POPUP_TEST_SELECTORS',
      tabId: uiState.snapshot?.activeTabId,
      chatId: uiState.snapshot?.activeChatId,
    });
    if (res?.snapshot) uiState.snapshot = res.snapshot;
    renderSnapshot();
  });

  $('btn-copy-diag').addEventListener('click', async () => {
    const report = uiState.snapshot?.diagnosticReport || '';
    if (!report) return;
    try {
      await navigator.clipboard.writeText(report);
      $('btn-copy-diag').textContent = 'Copiado!';
      setTimeout(() => {
        $('btn-copy-diag').textContent = 'Copiar Diagnóstico para Carbon';
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  });

  $('btn-clear-logs').addEventListener('click', async () => {
    uiState.snapshot = await sendBg({ type: 'POPUP_CLEAR_LOGS', activeTabId: uiState.snapshot?.activeTabId });
    renderSnapshot();
  });
}

async function init() {
  wireEvents();
  if (!hasChromeExtension) {
    const params = new URLSearchParams(location.search);
    uiState.snapshot = createStandalonePreviewSnapshot();
    if (params.get('theme') === 'light') uiState.snapshot.store.theme = 'light';
    const tabParam = params.get('tab');
    if (tabParam && ['esteira', 'chats', 'gitdrive', 'diagnostico'].includes(tabParam)) {
      activateTab(tabParam);
    }
    renderSnapshot();
    return;
  }
  uiState.snapshot = await sendBg({ type: 'POPUP_GET_STATE' });
  renderSnapshot();
}

globalThis.__AGY_POPUP_TEST__ = { uiState, renderSnapshot };

init().catch(() => {});
})();
