import crypto from 'node:crypto';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { resolveLiveAllowedRepos } from './config.mjs';
import { BridgeEventHub, detectDriveCandidatesAsync, handleBridgeRequest, isLoopbackRemote } from './browser_bridge.mjs';
import { createDriveService } from './gdrive.mjs';
import { Nb3QueueService } from './nb3_queue.mjs';
import { PlanQueueService } from './plan_queue.mjs';
import { OAuth2Server } from './oauth.mjs';
import { createMcpDispatcher, SUPPORTED_PROTOCOL_VERSIONS } from './mcp.mjs';

const MAX_BODY_BYTES = 1024 * 1024;
const BODY_TIMEOUT_MS = 15_000;
const MCP_SESSION_MAX = 256;
const MCP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MCP_SESSION_ID_RE = /^mcp_[0-9a-f]{24}$/;
const MAX_GET_SSE_STREAMS = 64;
const MCP_ALLOW_METHODS = 'GET, HEAD, POST, DELETE, OPTIONS';

function readBody(req, timeoutMs = BODY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      req.pause();
      finish(Object.assign(new Error('Request body timeout'), { statusCode: 408 }));
    }, timeoutMs);
    timer.unref?.();

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        finish(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => finish(err));
    req.on('close', () => {
      if (!settled && !req.complete) {
        finish(Object.assign(new Error('Request aborted'), { statusCode: 400 }));
      }
    });
  });
}

function sendJson(res, status, data, extraHeaders = {}, headOnly = res.req?.method === 'HEAD') {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  if (headOnly) {
    res.end();
    return;
  }
  res.end(JSON.stringify(data));
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

export function createOrchestratorHttpServer({
  config,
  store,
  executor,
  driveService = null,
  nb3Service = null,
  planQueueService = null,
  onDiagnostic = null,
}) {
  const instanceId = `orch_${process.pid}_${crypto.randomBytes(6).toString('hex')}`;
  const mcpSessions = new Map(); // sessionId -> expiresAt
  const activeSseResponses = new Map(); // ServerResponse -> cleanup fn
  const mcpState = {
    lastMcpActivityAt: null,
    lastMcpMethod: null,
    lastMcpToolName: null,
    totalMcpCalls: 0,
    lastMcpError: null,
    lastPublishedWarm: false,
  };
  const configuredPublicUrl = String(config.publicUrl || '').trim();
  const publicTunnelState = {
    configured: Boolean(configuredPublicUrl),
    publicUrl: configuredPublicUrl,
    healthy: Boolean(configuredPublicUrl),
    lastCheckedAt: null,
    consecutiveFailures: 0,
  };
  const getPublicTunnelTelemetry = () => ({
    configured: publicTunnelState.configured,
    publicUrl: publicTunnelState.publicUrl,
    healthy: publicTunnelState.healthy,
    lastCheckedAt: publicTunnelState.lastCheckedAt,
    consecutiveFailures: publicTunnelState.consecutiveFailures,
  });
  const pruneSessions = (now = Date.now()) => {
    for (const [k, exp] of mcpSessions.entries()) {
      if (exp < now) mcpSessions.delete(k);
    }
  };
  const getMcpTelemetry = () => {
    pruneSessions();
    const lastMs = mcpState.lastMcpActivityAt ? Date.parse(mcpState.lastMcpActivityAt) : NaN;
    const activeSseStreams = activeSseResponses.size;
    const connectorWarm = Boolean(
      activeSseStreams > 0 || (Number.isFinite(lastMs) && Date.now() - lastMs < 42 * 60 * 1000),
    );
    const warmAgeSecs = Number.isFinite(lastMs) ? Math.max(0, Math.round((Date.now() - lastMs) / 1000)) : null;
    return {
      lastMcpActivityAt: mcpState.lastMcpActivityAt,
      lastMcpMethod: mcpState.lastMcpMethod,
      lastMcpToolName: mcpState.lastMcpToolName,
      totalMcpCalls: mcpState.totalMcpCalls,
      activeSseStreams,
      activeSessionCount: mcpSessions.size,
      warmAgeSecs,
      connectorWarm,
      lastMcpError: mcpState.lastMcpError,
    };
  };
  let activeDriveService = null;
  let activeNb3Service = null;
  let activePlanQueueService = null;
  let nb3Stopped = false;
  let planQueueStopped = false;
  const bridgeEvents = new BridgeEventHub({
    maxEvents: 120,
    heartbeatMs: Math.max(25, Number(config.bridgeHeartbeatMs) || 15_000),
    getHeartbeatPayload: () => {
      const telemetry = getMcpTelemetry();
      if (telemetry.connectorWarm !== mcpState.lastPublishedWarm) {
        mcpState.lastPublishedWarm = telemetry.connectorWarm;
        bridgeEvents.emit('mcp_health_changed', {
          ...telemetry,
          publicTunnel: getPublicTunnelTelemetry(),
        });
      }
      return {
        activeCycles: executor.activeRuns.size,
        mcpTelemetry: telemetry,
        publicTunnel: getPublicTunnelTelemetry(),
        driveStatus: activeDriveService ? activeDriveService.getStatusSummary() : null,
        nb3Status: activeNb3Service ? activeNb3Service.getStatus() : null,
      };
    },
  });
  const syncMcpHealthEvent = ({ forceEmit = false } = {}) => {
    const telemetry = getMcpTelemetry();
    if (forceEmit || telemetry.connectorWarm !== mcpState.lastPublishedWarm) {
      mcpState.lastPublishedWarm = telemetry.connectorWarm;
      bridgeEvents.emit('mcp_health_changed', {
        ...telemetry,
        publicTunnel: getPublicTunnelTelemetry(),
      });
    }
    return telemetry;
  };
  const recordMcpError = ({
    statusCode = null,
    method = null,
    rpcMethod = null,
    toolName = null,
    reason = 'error',
    message = '',
  }) => {
    mcpState.lastMcpError = {
      ts: new Date().toISOString(),
      statusCode,
      method,
      rpcMethod,
      toolName,
      reason: String(reason || 'error'),
      message: String(message || '').slice(0, 300),
    };
    syncMcpHealthEvent({ forceEmit: true });
  };
  activeDriveService =
    driveService ||
    createDriveService({
      dataDir: store.dataDir,
      config,
      detectDriveCandidatesFn: detectDriveCandidatesAsync,
      onEvent: (type, data) => bridgeEvents.emit(type, data),
      ...(config.driveOptions && typeof config.driveOptions === 'object' ? config.driveOptions : {}),
    });
  if (driveService && !driveService.onEvent) {
    driveService.onEvent = (type, data) => bridgeEvents.emit(type, data);
  }
  const publishNb3Event = (type, data) => {
    bridgeEvents.publish(type, data);
  };
  activeNb3Service =
    nb3Service ||
    new Nb3QueueService({
      dataDir: store.dataDir,
      config,
      getAllowedRepos: () => resolveLiveAllowedRepos(config),
      onEvent: publishNb3Event,
      ...(config.nb3Options && typeof config.nb3Options === 'object' ? config.nb3Options : {}),
    });
  if (nb3Service && !nb3Service.onEvent) {
    nb3Service.onEvent = publishNb3Event;
  }
  if (typeof activeNb3Service?.start === 'function') {
    activeNb3Service.start();
  }
  const publishPlanQueueEvent = (type, data) => {
    bridgeEvents.emit(type, data);
  };
  activePlanQueueService =
    planQueueService ||
    new PlanQueueService({
      dataDir: store.dataDir,
      config,
      store,
      executor,
      onEvent: publishPlanQueueEvent,
    });
  if (planQueueService && !planQueueService.onEvent) {
    planQueueService.onEvent = publishPlanQueueEvent;
  }
  if (typeof activePlanQueueService?.start === 'function') {
    activePlanQueueService.start();
  }
  const mcp = createMcpDispatcher({
    config,
    store,
    executor,
    driveService: activeDriveService,
    nb3Service: activeNb3Service,
    planQueueService: activePlanQueueService,
  });
  let unsubscribeStoreEvents =
    typeof store?.addEventListener === 'function'
      ? store.addEventListener((ev) => {
          if (ev && ev.type) {
            bridgeEvents.emit(ev.type, ev.data || {}, ev.ts ? { ts: ev.ts } : undefined);
          }
        })
      : null;
  const sseKeepaliveMs = Math.max(25, Number(config.sseKeepaliveMs) || 8_000);
  const slowMcpMs = Number(config.slowMcpMs) > 0 ? Number(config.slowMcpMs) : 500;
  const selfKeepaliveMs =
    config.selfKeepaliveMs !== undefined
      ? Math.max(0, Number(config.selfKeepaliveMs) || 0)
      : config.publicUrl
        ? 25_000
        : 0;

  const closeSseResponse = (r, { closingServer = false } = {}) => {
    const cleanup = activeSseResponses.get(r);
    activeSseResponses.delete(r);
    if (cleanup) {
      try {
        cleanup();
      } catch {
        // non-fatal cleanup error
      }
    }
    try {
      if (!r.writableEnded && !r.destroyed) {
        if (closingServer) {
          r.once('finish', () => {
            setImmediate(() => {
              if (!server.listening) {
                server.closeIdleConnections?.();
              }
            });
          });
        }
        r.end();
      }
    } catch {
      // socket already closed
    }
  };

  const closeAllSseResponses = ({ closingServer = false } = {}) => {
    for (const r of [...activeSseResponses.keys()]) {
      closeSseResponse(r, { closingServer });
    }
    activeSseResponses.clear();
  };

  const safeDiagnostic = (ev) => {
    try {
      onDiagnostic?.(ev);
    } catch {
      // non-fatal diagnostic listener error
    }
  };

  const validateOrRehydrateSession = (reqSessionId, extraHeaders, now = Date.now()) => {
    if (!reqSessionId) return { ok: true };
    pruneSessions(now);
    const exp = mcpSessions.get(reqSessionId);
    const isValidFormat = MCP_SESSION_ID_RE.test(reqSessionId);
    if (!exp && !isValidFormat) {
      return { ok: false, reason: 'invalid_session_id' };
    }
    const wasActive = Boolean(exp && exp >= now);
    if (!wasActive) {
      while (mcpSessions.size >= MCP_SESSION_MAX) {
        const oldest = mcpSessions.keys().next().value;
        if (oldest === undefined) break;
        mcpSessions.delete(oldest);
      }
      extraHeaders['Mcp-Session-Id'] = reqSessionId;
    }
    mcpSessions.delete(reqSessionId);
    mcpSessions.set(reqSessionId, now + MCP_SESSION_TTL_MS);
    return { ok: true, rehydrated: !wasActive };
  };

  const getBaseUrl = (req) => {
    if (config.publicUrl) return config.publicUrl;
    const trustForwarded = Boolean(config.trustProxy) || isLoopbackRemote(req.socket?.remoteAddress);
    const rawProto = trustForwarded ? req.headers['x-forwarded-proto'] : '';
    const rawHost = trustForwarded ? req.headers['x-forwarded-host'] : '';
    const proto = String(rawProto || 'http').split(',')[0].trim() || 'http';
    const host = String(rawHost || req.headers.host || `${config.host}:${config.port}`)
      .split(',')[0]
      .trim();
    return `${proto}://${host}`;
  };

  const oauth = new OAuth2Server({
    dataDir: store.dataDir,
    getBaseUrl,
  });

  const server = http.createServer(async (req, res) => {
    const startedMs = performance.now();
    const reqPath = String(req.url || '/').split('?')[0];
    const isKeepaliveReq = String(req.headers['x-orchestrator-keepalive'] || '') === '1';
    const diag = {
      rpcMethod: null,
      toolName: null,
      transport: 'json',
      sessionId: String(req.headers['mcp-session-id'] || '').trim() || null,
      reason: null,
      aborted: false,
    };
    let diagEmitted = false;
    const emitDiagnostics = (abortedClose = false) => {
      if (diagEmitted) return;
      diagEmitted = true;
      const durationMs = Math.round((performance.now() - startedMs) * 100) / 100;
      const statusCode = res.statusCode;
      const aborted = abortedClose || diag.aborted;
      const isHealth = reqPath === '/health' || reqPath === '/healthz';
      const isBridgeStatus = reqPath === '/bridge/status';

      const events = [];
      if (statusCode === 401) {
        events.push({
          kind: 'http_401',
          method: req.method,
          pathname: reqPath,
          statusCode,
          hasAuthHeader: Boolean(req.headers.authorization),
          sessionId: diag.sessionId,
          durationMs,
        });
      } else if (statusCode === 404) {
        events.push({
          kind: 'http_404',
          method: req.method,
          pathname: reqPath,
          statusCode,
          sessionId: diag.sessionId,
          reason: diag.reason || 'not_found',
          durationMs,
        });
      }
      if (reqPath === '/mcp' && diag.rpcMethod !== 'sse_stream' && durationMs > slowMcpMs) {
        events.push({
          kind: 'mcp_slow',
          method: req.method,
          pathname: reqPath,
          rpcMethod: diag.rpcMethod,
          toolName: diag.toolName,
          transport: diag.transport,
          statusCode,
          aborted,
          durationMs,
        });
      }

      for (const ev of events) {
        safeDiagnostic(ev);
        if (!process.env.NODE_TEST_CONTEXT) {
          if (ev.kind === 'http_401') {
            console.warn(
              `[HTTP 401] ${ev.method} ${ev.pathname} auth=${ev.hasAuthHeader ? 'present' : 'missing'} sid=${ev.sessionId || '-'} (${ev.durationMs}ms)`,
            );
          } else if (ev.kind === 'http_404') {
            console.warn(
              `[HTTP 404] ${ev.method} ${ev.pathname} reason=${ev.reason} sid=${ev.sessionId || '-'} (${ev.durationMs}ms)`,
            );
          } else if (ev.kind === 'mcp_slow') {
            console.warn(
              `[MCP SLOW] ${ev.method} ${ev.rpcMethod || '-'}${ev.toolName ? `:${ev.toolName}` : ''} transport=${ev.transport} status=${ev.statusCode}${ev.aborted ? ' ABORTED' : ''} (${ev.durationMs}ms)`,
            );
          }
        }
      }

      if (!process.env.NODE_TEST_CONTEXT && events.length === 0) {
        const suppress = (isHealth || isBridgeStatus || isKeepaliveReq) && statusCode === 200 && durationMs <= slowMcpMs;
        if (!suppress) {
          console.log('[HTTP]', req.method, reqPath, '->', statusCode, `(${durationMs}ms)`);
        }
      }
    };
    res.on('finish', () => emitDiagnostics(false));
    res.on('close', () => {
      if (!res.writableEnded) emitDiagnostics(true);
    });

    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;

      const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';

      // Health check (O(1) non-blocking: uses live-refreshed config.allowedRepos instead of scanning disk on every probe)
      if (isGetOrHead && (pathname === '/healthz' || pathname === '/health')) {
        const repoCount = Array.isArray(config.allowedRepos)
          ? config.allowedRepos.length
          : resolveLiveAllowedRepos(config).length;
        return sendJson(res, 200, {
          ok: true,
          service: 'agy-gemini-orchestrator',
          instanceId,
          pid: process.pid,
          allowedRepos: repoCount,
          activeCycles: executor.activeRuns.size,
        });
      }

      // Loopback Companion API (/bridge/*) — strict loopback + anti-proxy + chrome-extension Origin/PNA
      if (pathname.startsWith('/bridge/')) {
        return await handleBridgeRequest(req, res, {
          pathname,
          searchParams: url.searchParams,
          config,
          store,
          executor,
          driveService: activeDriveService,
          nb3Service: activeNb3Service,
          planQueueService: activePlanQueueService,
          readBody,
          sendJson,
          bridgeEvents,
          getMcpTelemetry,
          getPublicTunnelTelemetry,
          instanceId,
          server,
        });
      }

      // OAuth 2.1 Discovery (RFC 9728 root + path-suffixed /mcp, RFC 8414, OpenID Connect) & Registration
      if (
        isGetOrHead &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp')
      ) {
        return sendJson(res, 200, oauth.getProtectedResourceMetadata(req));
      }
      if (
        isGetOrHead &&
        (pathname === '/.well-known/oauth-authorization-server' || pathname === '/.well-known/openid-configuration')
      ) {
        return sendJson(res, 200, oauth.getAuthorizationServerMetadata(req));
      }
      if (req.method === 'POST' && pathname === '/oauth/register') {
        const raw = await readBody(req);
        let body;
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          return sendJson(res, 400, { error: 'invalid_request', error_description: 'Invalid JSON body.' });
        }
        try {
          const client = oauth.registerClient(body);
          return sendJson(res, 201, client);
        } catch (err) {
          return sendJson(res, 400, { error: 'invalid_client_metadata', error_description: err.message });
        }
      }
      if (req.method === 'GET' && pathname === '/oauth/authorize') {
        const page = oauth.renderAuthorizePage(url.searchParams);
        return sendHtml(res, page.status, page.html);
      }
      if (req.method === 'POST' && pathname === '/oauth/authorize') {
        const raw = await readBody(req);
        const params = new URLSearchParams(raw);
        const out = oauth.handleAuthorizePost(params);
        if (out.redirect) {
          res.writeHead(302, { Location: out.redirect, 'Cache-Control': 'no-store' });
          return res.end();
        }
        return sendHtml(res, out.status, out.html);
      }
      if (req.method === 'POST' && pathname === '/oauth/token') {
        const raw = await readBody(req);
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        let params;
        if (ct.includes('application/json')) {
          try {
            const parsed = JSON.parse(raw || '{}');
            params = new URLSearchParams(Object.entries(parsed || {}).map(([k, v]) => [k, String(v)]));
          } catch {
            return sendJson(res, 400, { error: 'invalid_request', error_description: 'Invalid JSON body.' });
          }
        } else {
          params = new URLSearchParams(raw);
        }
        const out = oauth.exchangeToken(params, { authHeader: req.headers.authorization });
        return sendJson(res, out.status, out.json);
      }

      // Streamable HTTP MCP Endpoint
      if (pathname === '/mcp') {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            Allow: MCP_ALLOW_METHODS,
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Methods': MCP_ALLOW_METHODS,
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
          });
          return res.end();
        }

        if (!config.noAuth) {
          const payload = oauth.verifyBearerToken(req.headers.authorization);
          if (!payload) {
            const base = getBaseUrl(req);
            recordMcpError({
              statusCode: 401,
              method: req.method,
              reason: 'unauthorized',
              message: 'Valid Bearer token required.',
            });
            return sendJson(
              res,
              401,
              { error: 'unauthorized', message: 'Valid Bearer token required.' },
              { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` },
            );
          }
        }

        if (req.method === 'DELETE') {
          const sid = String(req.headers['mcp-session-id'] || '').trim();
          if (sid) mcpSessions.delete(sid);
          res.writeHead(204);
          return res.end();
        }

        if (isGetOrHead) {
          const reqSessionId = String(req.headers['mcp-session-id'] || '').trim();
          const extraHeaders = {};
          const sess = validateOrRehydrateSession(reqSessionId, extraHeaders);
          if (!sess.ok) {
            diag.reason = sess.reason;
            recordMcpError({
              statusCode: 404,
              method: req.method,
              reason: sess.reason,
              message: 'Unknown or expired Mcp-Session-Id; please re-initialize.',
            });
            return sendJson(res, 404, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32001, message: 'Unknown or expired Mcp-Session-Id; please re-initialize.' },
            });
          }

          if (req.method === 'HEAD') {
            return sendJson(res, 200, null, { Allow: MCP_ALLOW_METHODS, ...extraHeaders }, true);
          }

          const accept = String(req.headers.accept || '').trim();
          if (/\btext\/event-stream\b(?!\s*;\s*q=0(?:\.0+)?(?:\s*[,;]|$))/i.test(accept)) {
            if (!server.listening) {
              return sendJson(
                res,
                503,
                { error: 'server_closing', message: 'Server is shutting down.' },
                { Connection: 'close', Allow: MCP_ALLOW_METHODS, ...extraHeaders },
              );
            }

            diag.transport = 'sse';
            diag.rpcMethod = 'sse_stream';

            while (activeSseResponses.size >= MAX_GET_SSE_STREAMS) {
              const oldestRes = activeSseResponses.keys().next().value;
              if (!oldestRes) break;
              closeSseResponse(oldestRes);
            }

            let getSseTimer = null;
            const cleanupGetSse = () => {
              if (getSseTimer) {
                clearInterval(getSseTimer);
                getSseTimer = null;
              }
              const deleted = activeSseResponses.delete(res);
              req.off('aborted', cleanupGetSse);
              res.off('close', cleanupGetSse);
              res.off('finish', cleanupGetSse);
              res.off('error', cleanupGetSse);
              if (deleted) {
                syncMcpHealthEvent();
              }
            };

            activeSseResponses.set(res, cleanupGetSse);
            req.on('aborted', cleanupGetSse);
            res.on('close', cleanupGetSse);
            res.on('finish', cleanupGetSse);
            res.on('error', cleanupGetSse);

            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
              Allow: MCP_ALLOW_METHODS,
              ...extraHeaders,
            });
            res.flushHeaders?.();
            try {
              res.write(': keepalive\n\n');
            } catch {
              closeSseResponse(res);
              return;
            }
            if (res.writableEnded || res.destroyed || !activeSseResponses.has(res)) {
              cleanupGetSse();
              return;
            }
            mcpState.lastMcpActivityAt = new Date().toISOString();
            syncMcpHealthEvent();
            getSseTimer = setInterval(() => {
              if (res.writableEnded || res.destroyed || !activeSseResponses.has(res)) {
                cleanupGetSse();
                return;
              }
              if (res.writableNeedDrain) {
                if (res.writableLength > 64 * 1024) closeSseResponse(res);
                return;
              }
              try {
                res.write(': keepalive\n\n');
              } catch {
                closeSseResponse(res);
              }
            }, sseKeepaliveMs);
            getSseTimer.unref?.();
            return;
          }

          if (!accept || /\*\/\*|\bapplication\/(?:json\b(?!-)|\*(?!\w))/i.test(accept)) {
            return sendJson(
              res,
              200,
              {
                ok: true,
                service: 'agy-gemini-orchestrator',
                transport: 'streamable-http',
                protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
              },
              { Allow: MCP_ALLOW_METHODS, ...extraHeaders },
            );
          }

          return sendJson(
            res,
            406,
            { error: 'not_acceptable', message: 'Accept must include text/event-stream or application/json.' },
            { Allow: MCP_ALLOW_METHODS, ...extraHeaders },
          );
        }

        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: MCP_ALLOW_METHODS });
          return res.end();
        }

        const raw = await readBody(req);
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          recordMcpError({
            statusCode: 400,
            method: 'POST',
            reason: 'parse_error',
            message: 'Parse error',
          });
          return sendJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          });
        }

        diag.rpcMethod = typeof msg?.method === 'string' ? msg.method : null;
        diag.toolName = msg?.method === 'tools/call' ? String(msg?.params?.name || '') || null : null;

        const now = Date.now();
        const reqSessionId = String(req.headers['mcp-session-id'] || '').trim();
        const extraHeaders = {};
        if (msg?.method !== 'initialize' && reqSessionId) {
          const sess = validateOrRehydrateSession(reqSessionId, extraHeaders, now);
          if (!sess.ok) {
            diag.reason = sess.reason;
            recordMcpError({
              statusCode: 404,
              method: 'POST',
              rpcMethod: diag.rpcMethod,
              toolName: diag.toolName,
              reason: sess.reason,
              message: 'Unknown or expired Mcp-Session-Id; please re-initialize.',
            });
            return sendJson(res, 404, {
              jsonrpc: '2.0',
              id: msg?.id ?? null,
              error: { code: -32001, message: 'Unknown or expired Mcp-Session-Id; please re-initialize.' },
            });
          }
        }

        if (msg?.method === 'initialize') {
          pruneSessions(now);
          while (mcpSessions.size >= MCP_SESSION_MAX) {
            const oldest = mcpSessions.keys().next().value;
            if (oldest === undefined) break;
            mcpSessions.delete(oldest);
          }
          const sid = `mcp_${crypto.randomBytes(12).toString('hex')}`;
          mcpSessions.set(sid, now + MCP_SESSION_TTL_MS);
          extraHeaders['Mcp-Session-Id'] = sid;
        }

        const acceptsSse = /\btext\/event-stream\b/i.test(String(req.headers.accept || ''));
        const wantsResponse = msg && typeof msg === 'object' && !Array.isArray(msg) && msg.id !== undefined && msg.id !== null;
        const isToolCall = msg?.method === 'tools/call';
        const isPollCycle = isToolCall && msg?.params?.name === 'poll_cycle';

        const abortController = new AbortController();
        let sseStarted = false;
        let sseKeepaliveTimer = null;
        let sseUpgradeTimer = null;

        const stopSseTimers = () => {
          if (sseUpgradeTimer) {
            clearTimeout(sseUpgradeTimer);
            sseUpgradeTimer = null;
          }
          if (sseKeepaliveTimer) {
            clearInterval(sseKeepaliveTimer);
            sseKeepaliveTimer = null;
          }
        };

        const startSseStream = () => {
          if (sseStarted || res.headersSent || res.writableEnded || res.destroyed) return;
          sseStarted = true;
          diag.transport = 'sse';
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            ...extraHeaders,
          });
          res.flushHeaders?.();
          sseKeepaliveTimer = setInterval(() => {
            if (res.writableEnded || res.destroyed) {
              stopSseTimers();
              return;
            }
            try {
              res.write(': keepalive\n\n');
            } catch {
              stopSseTimers();
            }
          }, sseKeepaliveMs);
          sseKeepaliveTimer.unref?.();
        };

        const onResClose = () => {
          stopSseTimers();
          if (!res.writableEnded) {
            diag.aborted = true;
            abortController.abort();
          }
        };
        res.on('close', onResClose);

        if (acceptsSse && wantsResponse && isPollCycle) {
          startSseStream();
        } else if (acceptsSse && wantsResponse && isToolCall) {
          sseUpgradeTimer = setTimeout(() => {
            sseUpgradeTimer = null;
            startSseStream();
            if (sseStarted && !res.writableEnded && !res.destroyed) {
              try {
                res.write(': keepalive\n\n');
              } catch {
                stopSseTimers();
              }
            }
          }, sseKeepaliveMs);
          sseUpgradeTimer.unref?.();
        }

        if (msg?.method === 'initialize' || msg?.method === 'tools/list' || msg?.method === 'tools/call') {
          const ts = new Date().toISOString();
          const toolName = msg.method === 'tools/call' ? String(msg?.params?.name || '').trim() || null : null;
          mcpState.lastMcpActivityAt = ts;
          mcpState.lastMcpMethod = msg.method;
          if (toolName) mcpState.lastMcpToolName = toolName;
          mcpState.totalMcpCalls += 1;
          bridgeEvents.emit(
            'mcp_activity',
            {
              method: msg.method,
              toolName,
              ts,
              totalMcpCalls: mcpState.totalMcpCalls,
              activeSseStreams: activeSseResponses.size,
              connectorWarm: true,
            },
            { ts },
          );
          syncMcpHealthEvent();
        }

        let reply;
        try {
          reply = await mcp.handleJsonRpc(msg, { acceptsSse, signal: abortController.signal });
        } catch (rpcErr) {
          stopSseTimers();
          res.off('close', onResClose);
          recordMcpError({
            statusCode: 500,
            method: 'POST',
            rpcMethod: diag.rpcMethod,
            toolName: diag.toolName,
            reason: 'rpc_exception',
            message: rpcErr?.message || 'Internal error',
          });
          if (sseStarted) {
            if (!res.writableEnded && !res.destroyed) {
              const errReply = {
                jsonrpc: '2.0',
                id: msg?.id ?? null,
                error: { code: -32603, message: rpcErr?.message || 'Internal error' },
              };
              res.write(`event: message\ndata: ${JSON.stringify(errReply)}\n\n`);
              res.end();
            }
            return;
          }
          throw rpcErr;
        } finally {
          stopSseTimers();
          res.off('close', onResClose);
        }

        if (reply?.error) {
          recordMcpError({
            statusCode: 200,
            method: 'POST',
            rpcMethod: diag.rpcMethod,
            toolName: diag.toolName,
            reason: `jsonrpc_${reply.error.code ?? 'error'}`,
            message: reply.error.message || 'JSON-RPC error',
          });
        }

        if (sseStarted) {
          if (!res.writableEnded && !res.destroyed) {
            if (reply !== null) {
              res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
            }
            res.end();
          }
          return;
        }

        if (res.writableEnded || res.destroyed) return;
        if (reply === null) {
          res.writeHead(202, extraHeaders);
          return res.end();
        }
        return sendJson(res, 200, reply, extraHeaders);
      }

      diag.reason = 'unknown_route';
      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      const code = err?.statusCode || 500;
      if (reqPath === '/mcp') {
        recordMcpError({
          statusCode: code,
          method: req.method,
          rpcMethod: diag.rpcMethod,
          toolName: diag.toolName,
          reason: 'http_error',
          message: err?.message || 'Unexpected error',
        });
      }
      if (!res.headersSent) {
        const extra = code === 408 || code === 413 ? { Connection: 'close' } : {};
        sendJson(
          res,
          code,
          { error: code === 408 ? 'request_timeout' : 'internal_error', message: err?.message || 'Unexpected error' },
          extra,
        );
      }
      if (code === 408 || code === 413) {
        res.once('finish', () => req.destroy());
      }
      return;
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  let keepaliveTimer = null;
  let keepaliveInitTimer = null;
  let keepaliveInFlight = false;
  let keepaliveAbort = null;
  const stopKeepalive = () => {
    if (keepaliveInitTimer) {
      clearTimeout(keepaliveInitTimer);
      keepaliveInitTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (keepaliveAbort) {
      keepaliveAbort.abort();
      keepaliveAbort = null;
    }
  };
  const startKeepalive = () => {
    if (!config.publicUrl || selfKeepaliveMs <= 0 || keepaliveTimer) return;
    const base = String(config.publicUrl).replace(/\/+$/, '');
    const targetUrl = `${base}/.well-known/oauth-authorization-server`;
    const healthUrl = `${base}/health`;
    const timeoutMs = Math.min(8_000, Math.max(1_000, selfKeepaliveMs - 100));
    keepaliveAbort = new AbortController();
    const stopSignal = keepaliveAbort.signal;
    const runProbe = async () => {
      if (keepaliveInFlight || !server.listening || stopSignal.aborted) return;
      keepaliveInFlight = true;
      let probeUrl = targetUrl;
      try {
        const signal =
          typeof AbortSignal.any === 'function'
            ? AbortSignal.any([stopSignal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs);
        let r = await fetch(probeUrl, {
          method: 'GET',
          headers: { 'X-Orchestrator-Keepalive': '1' },
          signal,
        });
        await r.body?.cancel?.().catch(() => {});
        if (r.status === 404 && !stopSignal.aborted) {
          probeUrl = healthUrl;
          r = await fetch(probeUrl, {
            method: 'GET',
            headers: { 'X-Orchestrator-Keepalive': '1' },
            signal,
          });
          await r.body?.cancel?.().catch(() => {});
        }
        if (stopSignal.aborted) return;
        publicTunnelState.lastCheckedAt = new Date().toISOString();
        if (r.status >= 400) {
          publicTunnelState.healthy = false;
          publicTunnelState.consecutiveFailures += 1;
          if (!process.env.NODE_TEST_CONTEXT) {
            console.warn(`[KEEPALIVE] WARN GET ${probeUrl} -> HTTP ${r.status}`);
          }
          safeDiagnostic({ kind: 'keepalive_warn', url: probeUrl, statusCode: r.status });
        } else {
          publicTunnelState.healthy = true;
          publicTunnelState.consecutiveFailures = 0;
        }
      } catch (err) {
        if (stopSignal.aborted) return;
        publicTunnelState.lastCheckedAt = new Date().toISOString();
        publicTunnelState.healthy = false;
        publicTunnelState.consecutiveFailures += 1;
        if (!process.env.NODE_TEST_CONTEXT) {
          console.warn(`[KEEPALIVE] WARN GET ${probeUrl} failed: ${err?.message || err}`);
        }
        safeDiagnostic({ kind: 'keepalive_warn', url: probeUrl, error: err?.message || String(err) });
      } finally {
        keepaliveInFlight = false;
      }
    };
    keepaliveInitTimer = setTimeout(() => {
      keepaliveInitTimer = null;
      void runProbe();
    }, Math.min(50, selfKeepaliveMs));
    keepaliveInitTimer.unref?.();
    keepaliveTimer = setInterval(runProbe, selfKeepaliveMs);
    keepaliveTimer.unref?.();
  };

  const openSockets = new Set();
  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
  });

  const cleanupBridgeEvents = () => {
    if (unsubscribeStoreEvents) {
      const fn = unsubscribeStoreEvents;
      unsubscribeStoreEvents = null;
      try {
        fn();
      } catch {
        // non-fatal unsubscribe error
      }
    }
    try {
      bridgeEvents.closeAll({ closingServer: true, server });
    } catch {
      // non-fatal bridge SSE close error
    }
    try {
      activeDriveService?.shutdown?.();
    } catch {
      // non-fatal drive shutdown error
    }
    if (!nb3Stopped) {
      nb3Stopped = true;
      try {
        activeNb3Service?.stop?.();
      } catch {
        // non-fatal nb3 shutdown error
      }
    }
    if (!planQueueStopped) {
      planQueueStopped = true;
      try {
        activePlanQueueService?.stop?.();
      } catch {
        // non-fatal planQueue shutdown error
      }
    }
  };

  const origClose = server.close.bind(server);
  server.close = (...args) => {
    stopKeepalive();
    const ret = origClose(...args);
    closeAllSseResponses({ closingServer: true });
    cleanupBridgeEvents();
    for (const socket of openSockets) {
      if (socket.bytesRead === 0 && !socket.destroyed) {
        try {
          socket.destroy();
        } catch {
          // socket already closed
        }
      }
    }
    server.closeIdleConnections?.();
    return ret;
  };
  server.on('listening', startKeepalive);
  server.on('close', () => {
    stopKeepalive();
    closeAllSseResponses({ closingServer: true });
    cleanupBridgeEvents();
  });

  return {
    server,
    oauth,
    mcp,
    driveService: activeDriveService,
    nb3Service: activeNb3Service,
    planQueueService: activePlanQueueService,
    stopKeepalive,
    bridgeEvents,
    getMcpTelemetry,
    getPublicTunnelTelemetry,
    instanceId,
  };
}
