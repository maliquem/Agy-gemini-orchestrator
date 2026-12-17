import crypto from 'node:crypto';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { OAuth2Server } from './oauth.mjs';
import { createMcpDispatcher } from './mcp.mjs';

const MAX_BODY_BYTES = 1024 * 1024;
const BODY_TIMEOUT_MS = 15_000;
const MCP_SESSION_MAX = 256;
const MCP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MCP_SESSION_ID_RE = /^mcp_[0-9a-f]{24}$/;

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

function isLoopbackRemote(addr) {
  const a = String(addr || '').trim();
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

export function createOrchestratorHttpServer({ config, store, executor, onDiagnostic = null }) {
  const mcp = createMcpDispatcher({ config, store, executor });
  const mcpSessions = new Map(); // sessionId -> expiresAt
  const sseKeepaliveMs = Math.max(25, Number(config.sseKeepaliveMs) || 8_000);
  const slowMcpMs = Number(config.slowMcpMs) > 0 ? Number(config.slowMcpMs) : 500;
  const selfKeepaliveMs =
    config.selfKeepaliveMs !== undefined
      ? Math.max(0, Number(config.selfKeepaliveMs) || 0)
      : config.publicUrl
        ? 25_000
        : 0;

  const safeDiagnostic = (ev) => {
    try {
      onDiagnostic?.(ev);
    } catch {
      // non-fatal diagnostic listener error
    }
  };

  const pruneSessions = (now = Date.now()) => {
    for (const [k, exp] of mcpSessions.entries()) {
      if (exp < now) mcpSessions.delete(k);
    }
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
      if (reqPath === '/mcp' && durationMs > slowMcpMs) {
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
        const suppress = (isHealth || isKeepaliveReq) && statusCode === 200 && durationMs <= slowMcpMs;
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

      // Health check
      if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/health')) {
        return sendJson(res, 200, {
          ok: true,
          service: 'agy-gemini-orchestrator',
          allowedRepos: config.allowedRepos.length,
          activeCycles: executor.activeRuns.size,
        });
      }

      // OAuth 2.1 Discovery & Registration
      if (req.method === 'GET' && pathname === '/.well-known/oauth-protected-resource') {
        return sendJson(res, 200, oauth.getProtectedResourceMetadata(req));
      }
      if (req.method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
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
        if (!config.noAuth) {
          const payload = oauth.verifyBearerToken(req.headers.authorization);
          if (!payload) {
            const base = getBaseUrl(req);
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

        if (req.method === 'GET') {
          res.writeHead(405, { Allow: 'POST, DELETE' });
          return res.end();
        }

        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST, DELETE' });
          return res.end();
        }

        const raw = await readBody(req);
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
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
          pruneSessions(now);
          const exp = mcpSessions.get(reqSessionId);
          const isValidFormat = MCP_SESSION_ID_RE.test(reqSessionId);
          if (!exp && !isValidFormat) {
            diag.reason = 'invalid_session_id';
            return sendJson(res, 404, {
              jsonrpc: '2.0',
              id: msg?.id ?? null,
              error: { code: -32001, message: 'Unknown or expired Mcp-Session-Id; please re-initialize.' },
            });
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

        let reply;
        try {
          reply = await mcp.handleJsonRpc(msg, { acceptsSse, signal: abortController.signal });
        } catch (rpcErr) {
          stopSseTimers();
          res.off('close', onResClose);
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
  let keepaliveInFlight = false;
  let keepaliveAbort = null;
  const stopKeepalive = () => {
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
    const timeoutMs = Math.min(8_000, Math.max(1_000, selfKeepaliveMs - 100));
    keepaliveAbort = new AbortController();
    const stopSignal = keepaliveAbort.signal;
    keepaliveTimer = setInterval(async () => {
      if (keepaliveInFlight || !server.listening || stopSignal.aborted) return;
      keepaliveInFlight = true;
      try {
        const signal =
          typeof AbortSignal.any === 'function'
            ? AbortSignal.any([stopSignal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs);
        const r = await fetch(targetUrl, {
          method: 'GET',
          headers: { 'X-Orchestrator-Keepalive': '1' },
          signal,
        });
        await r.body?.cancel?.().catch(() => {});
        if (r.status >= 400 && !stopSignal.aborted) {
          if (!process.env.NODE_TEST_CONTEXT) {
            console.warn(`[KEEPALIVE] WARN GET ${targetUrl} -> HTTP ${r.status}`);
          }
          safeDiagnostic({ kind: 'keepalive_warn', url: targetUrl, statusCode: r.status });
        }
      } catch (err) {
        if (!stopSignal.aborted) {
          if (!process.env.NODE_TEST_CONTEXT) {
            console.warn(`[KEEPALIVE] WARN GET ${targetUrl} failed: ${err?.message || err}`);
          }
          safeDiagnostic({ kind: 'keepalive_warn', url: targetUrl, error: err?.message || String(err) });
        }
      } finally {
        keepaliveInFlight = false;
      }
    }, selfKeepaliveMs);
    keepaliveTimer.unref?.();
  };

  const origClose = server.close.bind(server);
  server.close = (...args) => {
    stopKeepalive();
    return origClose(...args);
  };
  server.on('listening', startKeepalive);
  server.on('close', stopKeepalive);

  return { server, oauth, mcp, stopKeepalive };
}
