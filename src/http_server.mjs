import crypto from 'node:crypto';
import http from 'node:http';
import { OAuth2Server } from './oauth.mjs';
import { createMcpDispatcher } from './mcp.mjs';

const MAX_BODY_BYTES = 1024 * 1024;
const BODY_TIMEOUT_MS = 15_000;
const MCP_SESSION_MAX = 256;
const MCP_REVOKED_MAX = 1024;
const MCP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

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

export function createOrchestratorHttpServer({ config, store, executor }) {
  const mcp = createMcpDispatcher({ config, store, executor });
  const mcpSessions = new Map(); // sessionId -> expiresAt
  const revokedSessions = new Map(); // sessionId -> expiresAt

  const pruneSessions = (now = Date.now()) => {
    for (const [k, exp] of mcpSessions.entries()) {
      if (exp < now) mcpSessions.delete(k);
    }
    for (const [k, exp] of revokedSessions.entries()) {
      if (exp < now) revokedSessions.delete(k);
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
    const _p = String(req.url || '/').split('?')[0];
    if (_p !== '/healthz' && !process.env.NODE_TEST_CONTEXT) {
      res.on('finish', () => console.log('[HTTP]', req.method, _p, '->', res.statusCode));
    }
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;

      // Health check
      if (req.method === 'GET' && pathname === '/healthz') {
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
          if (sid && sid.length <= 128) {
            const now = Date.now();
            mcpSessions.delete(sid);
            pruneSessions(now);
            revokedSessions.delete(sid);
            while (revokedSessions.size >= MCP_REVOKED_MAX) {
              const oldest = revokedSessions.keys().next().value;
              if (oldest === undefined) break;
              revokedSessions.delete(oldest);
            }
            revokedSessions.set(sid, now + MCP_SESSION_TTL_MS);
          }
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

        const now = Date.now();
        const reqSessionId = String(req.headers['mcp-session-id'] || '').trim();
        if (msg?.method !== 'initialize' && reqSessionId) {
          pruneSessions(now);
          const isRevoked = revokedSessions.has(reqSessionId);
          const exp = mcpSessions.get(reqSessionId);
          const autoOk = !exp && !isRevoked && /^mcp_[0-9a-f]{24}$/.test(reqSessionId);
          if (isRevoked || (!exp && !autoOk)) {
            mcpSessions.delete(reqSessionId);
            return sendJson(res, 404, {
              jsonrpc: '2.0',
              id: msg?.id ?? null,
              error: { code: -32001, message: 'Unknown or expired Mcp-Session-Id; please re-initialize.' },
            });
          }
          if (!mcpSessions.has(reqSessionId)) {
            while (mcpSessions.size >= MCP_SESSION_MAX) {
              const oldest = mcpSessions.keys().next().value;
              if (oldest === undefined) break;
              mcpSessions.delete(oldest);
            }
          }
          mcpSessions.delete(reqSessionId);
          mcpSessions.set(reqSessionId, now + MCP_SESSION_TTL_MS);
        }

        const extraHeaders = {};
        if (msg?.method === 'initialize') {
          pruneSessions(now);
          while (mcpSessions.size >= MCP_SESSION_MAX) {
            const oldest = mcpSessions.keys().next().value;
            if (oldest === undefined) break;
            mcpSessions.delete(oldest);
          }
          const sid = `mcp_${crypto.randomBytes(12).toString('hex')}`;
          revokedSessions.delete(sid);
          mcpSessions.set(sid, now + MCP_SESSION_TTL_MS);
          extraHeaders['Mcp-Session-Id'] = sid;
        }

        const reply = await mcp.handleJsonRpc(msg);
        if (reply === null) {
          res.writeHead(202, extraHeaders);
          return res.end();
        }
        return sendJson(res, 200, reply, extraHeaders);
      }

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

  return { server, oauth, mcp };
}
