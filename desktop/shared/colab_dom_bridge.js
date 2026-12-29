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

  if (typeof root.__AGY_COLAB_BRIDGE__?.teardown === 'function') {
    try {
      root.__AGY_COLAB_BRIDGE__.teardown();
    } catch {
      // ignore stale teardown errors on hot-swap reload
    }
  }

  const BRIDGE_VERSION = '1.0.0';
  const HEARTBEAT_MS = 4000;
  const MUTATION_DEBOUNCE_MS = 450;

  const GENERIC_COLAB_TITLES = new Set([
    'colab',
    'google colab',
    'colaboratory',
    'google colaboratory',
    'welcome to colab',
    'welcome to colaboratory',
  ]);

  const DISCONNECT_PATTERNS = [
    /runtime\s+disconnected/i,
    /session\s+crashed/i,
    /disconnected\s+due\s+to\s+inactivity/i,
    /are\s+you\s+still\s+there/i,
    /cannot\s+connect\s+to\s+gpu\s+backend/i,
    /usage\s+limit/i,
    /reconnect\s+to\s+a\s+runtime/i,
    /tempo\s+de\s+execucao\s+desconectado/i,
    /ambiente\s+de\s+execucao\s+desconectado/i,
    /sessao\s+falhou/i,
    /voce\s+ainda\s+esta\s+ai/i,
    /limite\s+de\s+uso/i,
    /desconectado\s+por\s+inatividade/i,
  ];

  const BUSY_TITLE_PREFIX_RE = /^(?:[●•▶⏳↻⟳*]\s*|\(running\)\s*|\[running\]\s*)/i;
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

  function normalizeText(raw) {
    return String(raw || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function extractColabFileId(urlString) {
    const raw = String(urlString || '').trim();
    if (!raw) return null;
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (host !== 'colab.research.google.com' && host !== 'drive.google.com') {
      return null;
    }
    const parts = url.pathname.split('/').filter(Boolean);
    let idx = 0;
    if (parts[0] === 'u' && /^\d+$/.test(parts[1] || '')) {
      idx = 2;
    }
    if (host === 'colab.research.google.com') {
      if (parts[idx] === 'drive' && parts[idx + 1]) {
        const id = decodeURIComponent(parts[idx + 1]).trim();
        return /^[A-Za-z0-9_-]{8,160}$/.test(id) ? id : null;
      }
      return null;
    }
    if (parts[idx] === 'file' && parts[idx + 1] === 'd' && parts[idx + 2]) {
      const id = decodeURIComponent(parts[idx + 2]).trim();
      return /^[A-Za-z0-9_-]{8,160}$/.test(id) ? id : null;
    }
    return null;
  }

  function sanitizeColabTitle(raw) {
    let text = String(raw || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '';
    text = text.replace(BUSY_TITLE_PREFIX_RE, '').trim();
    text = text
      .replace(/\s*[-–—|·]\s*(?:Google\s+)?Colab(?:oratory)?$/i, '')
      .replace(/^(?:Google\s+)?Colab(?:oratory)?\s*[-–—|·]\s*/i, '')
      .trim();
    if (!text) return '';
    const norm = normalizeText(text).toLowerCase();
    if (!norm || GENERIC_COLAB_TITLES.has(norm)) return '';
    return text.slice(0, 96).trim();
  }

  function isElementVisible(el, doc) {
    if (!el) return false;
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
        // fall through to legacy visibility walk
      }
    }
    for (let cur = el; cur; cur = cur.parentElement) {
      if (cur.hidden === true || cur.getAttribute?.('aria-hidden') === 'true') return false;
      if (typeof root.getComputedStyle === 'function') {
        try {
          const style = root.getComputedStyle(cur);
          if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
        } catch {
          // ignore computedStyle failures in synthetic DOMs
        }
      }
    }
    if (!doc?.hidden && hasPositiveViewport && typeof el.getBoundingClientRect === 'function') {
      try {
        const rect = el.getBoundingClientRect();
        if (rect && rect.width <= 0 && rect.height <= 0) return false;
      } catch {
        // ignore
      }
    }
    return true;
  }

  const MAX_SHADOW_DEPTH = 6;
  const SHADOW_ROOT_CACHE_TTL_MS = 10000;
  let shadowRootCache = { doc: null, ts: 0, roots: [] };

  function invalidateShadowRootCache() {
    shadowRootCache = { doc: null, ts: 0, roots: [] };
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

  function collectSearchRoots(doc) {
    if (!doc) return [];
    const now = Date.now();
    if (
      shadowRootCache.doc === doc &&
      now - shadowRootCache.ts < SHADOW_ROOT_CACHE_TTL_MS &&
      shadowRootCache.roots.length > 0
    ) {
      return shadowRootCache.roots;
    }

    const roots = [doc];
    const seen = new Set([doc]);
    const queue = [{ node: doc, depth: 0 }];
    const showElement = root.NodeFilter?.SHOW_ELEMENT ?? 1;

    while (queue.length > 0 && roots.length < 128) {
      const { node, depth } = queue.shift();
      if (depth >= MAX_SHADOW_DEPTH) continue;

      let usedWalker = false;
      if (typeof doc.createTreeWalker === 'function') {
        const walkStart = node === doc ? doc.body || doc.documentElement || doc : node;
        if (walkStart) {
          try {
            const walker = doc.createTreeWalker(walkStart, showElement);
            usedWalker = true;
            if (walkStart.shadowRoot && !seen.has(walkStart.shadowRoot)) {
              seen.add(walkStart.shadowRoot);
              roots.push(walkStart.shadowRoot);
              queue.push({ node: walkStart.shadowRoot, depth: depth + 1 });
            }
            let cur = walker.nextNode();
            while (cur && roots.length < 128) {
              const sr = cur.shadowRoot;
              if (sr && !seen.has(sr)) {
                seen.add(sr);
                roots.push(sr);
                queue.push({ node: sr, depth: depth + 1 });
              }
              cur = walker.nextNode();
            }
          } catch {
            usedWalker = false;
          }
        }
      }

      if (!usedWalker) {
        const stack = [];
        if (Array.isArray(node.children) || node.children?.length) {
          stack.push(...Array.from(node.children));
        } else if (node.documentElement?.children?.length) {
          stack.push(...Array.from(node.documentElement.children));
        } else if (node.documentElement && node.documentElement.shadowRoot) {
          stack.push(node.documentElement);
        }
        if (stack.length > 0) {
          while (stack.length > 0 && roots.length < 128) {
            const el = stack.shift();
            if (!el) continue;
            const sr = el.shadowRoot;
            if (sr && !seen.has(sr)) {
              seen.add(sr);
              roots.push(sr);
              queue.push({ node: sr, depth: depth + 1 });
            }
            if (el.children?.length) {
              stack.push(...Array.from(el.children));
            }
          }
        } else if (typeof node.querySelectorAll === 'function') {
          let all = [];
          try {
            all = Array.from(node.querySelectorAll('*'));
          } catch {
            all = [];
          }
          for (let i = 0; i < all.length && roots.length < 128; i++) {
            const el = all[i];
            const sr = el && el.shadowRoot;
            if (sr && !seen.has(sr)) {
              seen.add(sr);
              roots.push(sr);
              queue.push({ node: sr, depth: depth + 1 });
            }
          }
        }
      }
    }

    shadowRootCache = { doc, ts: now, roots };
    return roots;
  }

  function safeQueryAll(doc, selector) {
    if (!doc) return [];
    const out = [];
    const seen = new Set();
    for (const scope of collectSearchRoots(doc)) {
      if (typeof scope.querySelectorAll !== 'function') continue;
      let list;
      try {
        list = scope.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const node of Array.from(list || [])) {
        if (node && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
    }
    return out;
  }

  function safeQueryOne(doc, selector) {
    if (!doc) return null;
    for (const scope of collectSearchRoots(doc)) {
      if (typeof scope.querySelector !== 'function') continue;
      try {
        const hit = scope.querySelector(selector);
        if (hit) return hit;
      } catch {
        continue;
      }
    }
    return null;
  }

  function readNodeText(el, depth = 0) {
    if (!el || depth > MAX_SHADOW_DEPTH) return '';
    if (typeof el.value === 'string' && el.value.trim()) return el.value.trim();
    const parts = [];
    const light = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (light) parts.push(light);
    if (el.shadowRoot) {
      const srText = readNodeText(el.shadowRoot, depth + 1);
      if (srText && !light.includes(srText)) parts.push(srText);
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  function detectNotebookTitle(doc) {
    if (!doc) return '';
    const titleSelectors = [
      '#doc-name input',
      'input#doc-name',
      '#doc-name',
      '[data-test-id="doc-name"]',
      '.doc-name',
    ];
    for (const sel of titleSelectors) {
      const el = safeQueryOne(doc, sel);
      if (!el) continue;
      const candidate = sanitizeColabTitle(readNodeText(el));
      if (candidate) return candidate;
    }
    return sanitizeColabTitle(doc.title || '');
  }

  function detectIsExecuting(doc) {
    if (!doc) return false;
    const rawTitle = String(doc.title || '').trim();
    if (BUSY_TITLE_PREFIX_RE.test(rawTitle)) {
      return true;
    }
    const runningSelectors = [
      '[running]',
      'colab-cell-execution-indicator[status="running"]',
      'colab-run-button[executing]',
      '.cell.running',
      '.execution-indicator.running',
      'button[aria-label*="Interrupt execution" i]',
      'button[aria-label*="Stop execution" i]',
      'button[aria-label*="Interromper execu" i]',
      'button[aria-label*="Parar execu" i]',
    ];
    for (const sel of runningSelectors) {
      const nodes = safeQueryAll(doc, sel);
      for (const node of nodes) {
        if (node.disabled || node.getAttribute?.('aria-disabled') === 'true') continue;
        if (isElementVisible(node, doc)) {
          return true;
        }
      }
    }
    return false;
  }

  function detectHasCellError(doc) {
    if (!doc) return false;
    const errorSelectors = [
      'colab-cell-execution-indicator[status="error"]',
      '.cell.error',
      '.output_error',
      '[data-output-type="error"]',
      '.output_subarea.output_error',
      'colab-static-output-renderer .error',
    ];
    for (const sel of errorSelectors) {
      const nodes = safeQueryAll(doc, sel);
      for (const node of nodes) {
        if (isElementVisible(node, doc)) return true;
      }
    }
    return false;
  }

  function detectRuntimeStatus(doc) {
    if (!doc) return { runtimeConnected: false, hardwareLabel: '' };
    const statusNodes = [
      ...safeQueryAll(doc, 'colab-connect-button'),
      ...safeQueryAll(doc, 'colab-status-bar'),
      ...safeQueryAll(doc, '[data-test-id="runtime-status"]'),
    ];
    let combined = '';
    for (const node of statusNodes) {
      if (!isElementVisible(node, doc)) continue;
      const label = [
        node.getAttribute?.('aria-label') || '',
        node.getAttribute?.('title') || '',
        readNodeText(node),
      ]
        .filter(Boolean)
        .join(' ');
      if (label) combined += (combined ? ' ' : '') + label;
    }
    const clean = combined.replace(/\s+/g, ' ').trim();
    const norm = normalizeText(clean).toLowerCase();
    const disconnectedCue =
      /\b(?:connect|conectar|reconnect|reconectar|disconnected|desconectado)\b/.test(norm) &&
      !/\b(?:connected|conectado|ram|disk|disco)\b/.test(norm);

    const hwMatch = clean.match(
      /\b(?:NVIDIA\s+)?(?:A100|H100|L4|T4|V100|P100|TPU(?:\s*v\d[\w-]*)?|GPU|RAM(?:\s*[:/]?\s*[\d.,]+\s*[GMK]B)?|Disk(?:\s*[:/]?\s*[\d.,]+\s*[GMK]B)?)\b/gi,
    );
    const hardwareLabel = hwMatch
      ? Array.from(new Set(hwMatch.map((s) => s.trim()))).slice(0, 4).join(' · ')
      : '';
    const runtimeConnected =
      !disconnectedCue &&
      Boolean(
        /\b(?:connected|conectado|ram|disk|disco)\b/.test(norm) ||
          /\b(?:a100|h100|l4|t4|v100|tpu)\b/i.test(clean),
      );
    return { runtimeConnected, hardwareLabel };
  }

  function detectDisconnectModalText(doc) {
    if (!doc) return '';
    const dialogSelectors = [
      'mwc-dialog[open]',
      'md-dialog[open]',
      'paper-dialog[aria-hidden="false"]',
      'colab-dialog',
      '[role="dialog"]',
      '[role="alertdialog"]',
    ];
    for (const sel of dialogSelectors) {
      const nodes = safeQueryAll(doc, sel);
      for (const node of nodes) {
        if (!isElementVisible(node, doc)) continue;
        const text = readNodeText(node);
        if (!text) continue;
        const norm = normalizeText(text);
        if (DISCONNECT_PATTERNS.some((re) => re.test(norm))) {
          return text.slice(0, 260);
        }
      }
    }
    return '';
  }

  function inspectColabDomState(doc = root.document, locationHref = String(root.location?.href || '')) {
    const notebookTitle = detectNotebookTitle(doc);
    const fileId = extractColabFileId(locationHref);
    const isExecuting = detectIsExecuting(doc);
    const hasCellError = detectHasCellError(doc);
    const { runtimeConnected, hardwareLabel } = detectRuntimeStatus(doc);
    const disconnectModalText = detectDisconnectModalText(doc);
    return {
      url: String(locationHref || ''),
      notebookTitle,
      fileId,
      isExecuting,
      hasCellError,
      runtimeConnected,
      hardwareLabel,
      disconnectModalText,
      bridgeVersion: BRIDGE_VERSION,
    };
  }

  function emitToDesktop(eventName, payload) {
    const label = String(root.__AGY_WEBVIEW_LABEL__ || 'colab');
    if (typeof root.__AGY_DESKTOP_EMIT__ === 'function') {
      try {
        root.__AGY_DESKTOP_EMIT__(eventName, payload);
        return;
      } catch {
        // ignore custom emitter error
      }
    }
    if (typeof root.__TAURI_INTERNALS__?.invoke === 'function') {
      try {
        Promise.resolve(
          root.__TAURI_INTERNALS__.invoke('colab_dom_event', {
            label,
            event: String(eventName || ''),
            payload: payload == null ? {} : payload,
          }),
        ).catch(() => {});
      } catch {
        // ignore Tauri invoke error
      }
    }
  }

  const state = {
    lastSnapshot: null,
    wasExecuting: false,
    lastDisconnectModal: '',
    mutationTimer: null,
    heartbeatTimer: null,
    observer: null,
    localLinkClickHandler: null,
    isTornDown: false,
  };

  function snapshotKey(snap) {
    return JSON.stringify([
      snap.url,
      snap.notebookTitle,
      snap.fileId,
      snap.isExecuting,
      snap.hasCellError,
      snap.runtimeConnected,
      snap.hardwareLabel,
      snap.disconnectModalText,
    ]);
  }

  function evaluateState(reason = 'mutation') {
    if (state.isTornDown) return null;
    const snap = inspectColabDomState();
    const prev = state.lastSnapshot;
    const prevKey = prev ? snapshotKey(prev) : '';
    const nextKey = snapshotKey(snap);
    state.lastSnapshot = snap;

    if (reason === 'ready') {
      state.wasExecuting = snap.isExecuting;
      state.lastDisconnectModal = snap.disconnectModalText;
      emitToDesktop('bridge_ready', snap);
      return snap;
    }

    if (state.wasExecuting && !snap.isExecuting) {
      state.wasExecuting = false;
      emitToDesktop('execution_settled', snap);
    } else {
      state.wasExecuting = snap.isExecuting;
    }

    if (snap.disconnectModalText && snap.disconnectModalText !== state.lastDisconnectModal) {
      state.lastDisconnectModal = snap.disconnectModalText;
      emitToDesktop('disconnect_alert', snap);
    } else if (!snap.disconnectModalText) {
      state.lastDisconnectModal = '';
    }

    if (nextKey !== prevKey) {
      emitToDesktop('state_changed', snap);
    } else if (reason === 'heartbeat') {
      emitToDesktop('heartbeat', snap);
    }
    return snap;
  }

  function scheduleMutationCheck() {
    if (state.isTornDown || state.mutationTimer) return;
    state.mutationTimer = setTimeout(() => {
      state.mutationTimer = null;
      evaluateState('mutation');
    }, MUTATION_DEBOUNCE_MS);
  }

  function start() {
    const doc = root.document;
    const host = String(root.location?.hostname || '').toLowerCase();
    const isColabHost = !host || host === 'colab.research.google.com' || host === 'drive.google.com';
    if (!doc || !isColabHost) return;

    evaluateState('ready');

    if (typeof doc.addEventListener === 'function') {
      state.localLinkClickHandler = (ev) => {
        if (!ev || ev.isTrusted === false) return;
        if (typeof ev.button === 'number' && ev.button !== 0) return;
        const anchor = findClickedAnchor(ev);
        if (!anchor) return;
        const localHref = extractLocalLinkHref(anchor);
        if (!localHref) return;
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
        if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
        emitToDesktop('open_local_path', { path: localHref });
      };
      doc.addEventListener('click', state.localLinkClickHandler, true);
    }

    if (typeof root.MutationObserver === 'function' && doc.documentElement) {
      state.observer = new root.MutationObserver((records) => {
        if (mutationRecordsAffectShadowRoots(records)) {
          invalidateShadowRootCache();
        }
        scheduleMutationCheck();
      });
      try {
        state.observer.observe(doc.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['running', 'executing', 'status', 'open', 'aria-hidden', 'class'],
        });
      } catch {
        // ignore synthetic DOM observe failures
      }
    }

    state.heartbeatTimer = setInterval(() => {
      evaluateState('heartbeat');
    }, HEARTBEAT_MS);
  }

  function teardown() {
    state.isTornDown = true;
    if (state.mutationTimer) {
      clearTimeout(state.mutationTimer);
      state.mutationTimer = null;
    }
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    if (state.localLinkClickHandler && typeof root.document?.removeEventListener === 'function') {
      try {
        root.document.removeEventListener('click', state.localLinkClickHandler, true);
      } catch {
        // ignore
      }
      state.localLinkClickHandler = null;
    }
    if (state.observer) {
      try {
        state.observer.disconnect();
      } catch {
        // ignore
      }
      state.observer = null;
    }
    invalidateShadowRootCache();
  }

  root.__AGY_COLAB_BRIDGE__ = {
    version: BRIDGE_VERSION,
    extractColabFileId,
    sanitizeColabTitle,
    extractLocalLinkHref,
    inspectColabDomState,
    evaluateState,
    teardown,
  };

  if (root.document) {
    if (root.document.readyState === 'loading' && typeof root.document.addEventListener === 'function') {
      root.document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
