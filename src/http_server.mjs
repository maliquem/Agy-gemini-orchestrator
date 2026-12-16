import crypto from 'node:crypto';
import http from 'node:http';
import { OAuth2Server } from './oauth.mjs';
import { createMcpDispatcher } from './mcp.mjs';

const MAX_BODY_BYTES = 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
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

  const getBaseUrl = (req) => {
    if (config.publicUrl) return config.publicUrl;
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `${config.host}:${config.port}`)
      .split(',')[0]
      .trim();
    return `${proto}://${host}`;
  };

  const oauth = new OAuth2Server({
    dataDir: store.dataDir,
    getBaseUrl,
  });

  const server = http.createServer(async (req, res) => {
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
        const out = oauth.exchangeToken(params);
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

        const extraHeaders = {};
        if (msg?.method === 'initialize') {
          extraHeaders['Mcp-Session-Id'] = `mcp_${crypto.randomBytes(12).toString('hex')}`;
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
      return sendJson(res, code, { error: 'internal_error', message: err?.message || 'Unexpected error' });
    }
  });

  return { server, oauth, mcp };
}
