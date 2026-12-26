import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './store.mjs';
import { stripBom } from './config.mjs';

const CODE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_TTL_SEC = 30 * 24 * 3600;
const REFRESH_TTL_MS = 90 * 24 * 3600 * 1000;
export const DEFAULT_REFRESH_GRACE_MS = 10 * 60 * 1000;
const MAX_REFRESH_CHAIN_HOPS = 8;
const MAX_CLIENTS = 50;
const MAX_ACCESS_TOKENS = 500;
const MAX_REFRESH_TOKENS = 200;
const MAX_FAILED_PAIRING_ATTEMPTS = 10;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{32,256}$/;

function parseBasicClientId(authHeader) {
  const raw = String(authHeader || '').trim();
  if (!/^basic(?:\s|$)/i.test(raw)) {
    return { ok: true, clientId: '' };
  }
  const b64 = raw.slice(5).trim();
  if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return { ok: false };
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('base64') !== b64) {
    return { ok: false };
  }
  let decoded;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return { ok: false };
  }
  const colon = decoded.indexOf(':');
  if (colon < 0) {
    return { ok: false };
  }
  try {
    return { ok: true, clientId: decodeURIComponent(decoded.slice(0, colon)) };
  } catch {
    return { ok: false };
  }
}

function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function sha256Base64url(text) {
  return base64url(crypto.createHash('sha256').update(text).digest());
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function generatePairingCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += alphabet[bytes[i] % alphabet.length];
    if (i === 3) out += '-';
  }
  return out;
}

export class OAuth2Server {
  constructor({
    dataDir,
    getBaseUrl,
    onPairingCodeRotated = null,
    tokenTtlSec = DEFAULT_TOKEN_TTL_SEC,
    refreshGraceMs = DEFAULT_REFRESH_GRACE_MS,
  }) {
    this.dataDir = path.resolve(dataDir);
    this.getBaseUrl = getBaseUrl;
    this.onPairingCodeRotated = onPairingCodeRotated;
    this.tokenTtlSec =
      typeof tokenTtlSec === 'number' && Number.isFinite(tokenTtlSec) && tokenTtlSec >= 1
        ? Math.floor(tokenTtlSec)
        : DEFAULT_TOKEN_TTL_SEC;
    this.refreshGraceMs =
      typeof refreshGraceMs === 'number' && Number.isFinite(refreshGraceMs) && refreshGraceMs >= 0
        ? Math.floor(refreshGraceMs)
        : DEFAULT_REFRESH_GRACE_MS;
    this.authStatePath = path.join(this.dataDir, 'oauth.json');
    this.pairingCode = generatePairingCode();
    this.failedPairingAttempts = 0;

    const saved = this._loadSaved();
    const toMap = (val) => (val && typeof val === 'object' && !Array.isArray(val) ? new Map(Object.entries(val)) : new Map());
    const loadedSecret = saved.signingSecret || saved.secret;
    this.signingSecret = loadedSecret || crypto.randomBytes(32).toString('hex');
    this.secret = this.signingSecret;
    this.clients = toMap(saved.clients);
    this.accessTokens = toMap(saved.accessTokens);
    this.refreshTokens = toMap(saved.refreshTokens);
    this.authCodes = new Map(); // code -> { clientId, redirectUri, codeChallenge, expiresAt }
    this.csrfTokens = new Map(); // csrf -> expiresAt
    this._persist();
  }

  _loadSaved() {
    try {
      if (!fs.existsSync(this.authStatePath)) return {};
      return JSON.parse(stripBom(fs.readFileSync(this.authStatePath, 'utf8'))) || {};
    } catch {
      return {};
    }
  }

  _pruneExpired(now = Date.now()) {
    let removed = false;
    for (const [k, v] of this.accessTokens.entries()) {
      if (!v || typeof v.expiresAt !== 'number' || v.expiresAt < now) {
        this.accessTokens.delete(k);
        removed = true;
      }
    }
    for (const [k, v] of this.refreshTokens.entries()) {
      if (
        !v ||
        typeof v.expiresAt !== 'number' ||
        v.expiresAt < now ||
        (v.rotatedRefreshToken && (typeof v.graceExpiresAt !== 'number' || v.graceExpiresAt < now))
      ) {
        this.refreshTokens.delete(k);
        removed = true;
      }
    }
    for (const [k, v] of this.authCodes.entries()) {
      if (!v || v.expiresAt < now) this.authCodes.delete(k);
    }
    for (const [k, exp] of this.csrfTokens.entries()) {
      if (exp < now) this.csrfTokens.delete(k);
    }
    return removed;
  }

  _enforceAccessCap() {
    while (this.accessTokens.size > MAX_ACCESS_TOKENS) {
      const oldestKey = this.accessTokens.keys().next().value;
      if (oldestKey === undefined) break;
      this.accessTokens.delete(oldestKey);
    }
  }

  _registerAccessToken(accessToken, clientId, now = Date.now(), expiresAtMs = null) {
    const tokKey = sha256Base64url(accessToken);
    const expMs =
      typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs)
        ? expiresAtMs
        : (Math.floor(now / 1000) + this.tokenTtlSec) * 1000 + 999;
    this.accessTokens.delete(tokKey);
    this.accessTokens.set(tokKey, {
      clientId: String(clientId || ''),
      issuedAt: now,
      expiresAt: expMs,
      scope: 'mcp',
    });
    this._enforceAccessCap();
  }

  _enforceRefreshCap() {
    if (this.refreshTokens.size <= MAX_REFRESH_TOKENS) return;
    for (const [k, v] of this.refreshTokens.entries()) {
      if (this.refreshTokens.size <= MAX_REFRESH_TOKENS) return;
      if (v?.rotatedRefreshToken) {
        this.refreshTokens.delete(k);
      }
    }
    while (this.refreshTokens.size > MAX_REFRESH_TOKENS) {
      const oldestKey = this.refreshTokens.keys().next().value;
      if (oldestKey === undefined) break;
      this.refreshTokens.delete(oldestKey);
    }
  }

  _persist(now = Date.now()) {
    this._pruneExpired(now);
    this._enforceAccessCap();
    this._enforceRefreshCap();
    writeJsonAtomic(
      this.authStatePath,
      {
        signingSecret: this.signingSecret,
        secret: this.signingSecret,
        clients: Object.fromEntries(this.clients.entries()),
        accessTokens: Object.fromEntries(this.accessTokens.entries()),
        refreshTokens: Object.fromEntries(this.refreshTokens.entries()),
      },
      { mode: 0o600 },
    );
  }

  getProtectedResourceMetadata(req) {
    const base = this.getBaseUrl(req);
    return {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
    };
  }

  getAuthorizationServerMetadata(req) {
    const base = this.getBaseUrl(req);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp'],
    };
  }

  registerClient(body) {
    const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.filter((u) => typeof u === 'string') : [];
    if (redirectUris.length === 0) {
      throw new Error('redirect_uris is required.');
    }
    for (const uri of redirectUris) {
      const parsed = new URL(uri);
      const isHttps = parsed.protocol === 'https:';
      const isLoopbackHttp =
        parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
      if (!isHttps && !isLoopbackHttp) {
        throw new Error(`Invalid redirect_uri: ${uri}`);
      }
    }
    const clientId = `cli_${crypto.randomBytes(12).toString('hex')}`;
    const record = {
      client_id: clientId,
      client_name: String(body?.client_name || 'MCP Client').slice(0, 80),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      created_at: Date.now(),
    };
    while (this.clients.size >= MAX_CLIENTS) {
      const oldestKey = this.clients.keys().next().value;
      if (oldestKey === undefined) break;
      this.clients.delete(oldestKey);
    }
    this.clients.set(clientId, record);
    this._persist();
    return record;
  }

  renderAuthorizePage(query, errorMsg = '') {
    this._pruneExpired();
    const clientId = String(query.get('client_id') || '');
    const redirectUri = String(query.get('redirect_uri') || '');
    const state = String(query.get('state') || '');
    const codeChallenge = String(query.get('code_challenge') || '');
    const codeChallengeMethod = String(query.get('code_challenge_method') || 'S256');
    const responseType = String(query.get('response_type') || '');

    const client = this.clients.get(clientId);
    if (!client || !client.redirect_uris.includes(redirectUri)) {
      return { status: 400, html: '<h1>Invalid client_id or redirect_uri</h1>' };
    }
    if (responseType !== 'code' || codeChallengeMethod !== 'S256' || !codeChallenge) {
      return { status: 400, html: '<h1>OAuth 2.1 requires response_type=code and PKCE S256</h1>' };
    }

    const csrf = crypto.randomBytes(16).toString('hex');
    this.csrfTokens.set(csrf, Date.now() + CODE_TTL_MS);

    const errBlock = errorMsg ? `<p class="err">${escHtml(errorMsg)}</p>` : '';
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize Carbon Loop MCP</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #111318; color: #eef1f6; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { background: #171a21; border: 1px solid #282e3b; border-radius: 12px; padding: 24px; max-width: 420px; width: 100%; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 13px; color: #a4aec0; margin: 0 0 14px; }
    .err { color: #fca5a5; background: rgba(239,68,68,.15); padding: 8px 10px; border-radius: 8px; }
    label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 6px; }
    input[type=text] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #343c4d; background: #111318; color: #eef1f6; font-family: monospace; font-size: 16px; letter-spacing: .08em; text-transform: uppercase; }
    button { margin-top: 14px; width: 100%; padding: 10px; border: 0; border-radius: 8px; background: #3b82f6; color: #fff; font-weight: 600; cursor: pointer; font-size: 14px; }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/oauth/authorize">
    <h1>Authorize ${escHtml(client.client_name)}</h1>
    <p>Enter the pairing code shown in your local AGY Orchestrator terminal or AGY Toolkit monitor.</p>
    ${errBlock}
    <input type="hidden" name="csrf" value="${escHtml(csrf)}" />
    <input type="hidden" name="client_id" value="${escHtml(clientId)}" />
    <input type="hidden" name="redirect_uri" value="${escHtml(redirectUri)}" />
    <input type="hidden" name="state" value="${escHtml(state)}" />
    <input type="hidden" name="code_challenge" value="${escHtml(codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="${escHtml(codeChallengeMethod)}" />
    <input type="hidden" name="response_type" value="code" />
    <label for="code">Pairing Code</label>
    <input id="code" name="pairing_code" type="text" placeholder="XXXX-XXXX" required autofocus />
    <button type="submit">Approve Connection</button>
  </form>
</body>
</html>`;
    return { status: 200, html };
  }

  handleAuthorizePost(params) {
    const csrf = String(params.get('csrf') || '');
    const csrfExp = this.csrfTokens.get(csrf);
    this.csrfTokens.delete(csrf);
    if (!csrfExp || csrfExp < Date.now()) {
      return this.renderAuthorizePage(params, 'Session expired. Reload and try again.');
    }

    const clientId = String(params.get('client_id') || '');
    const redirectUri = String(params.get('redirect_uri') || '');
    const state = String(params.get('state') || '');
    const codeChallenge = String(params.get('code_challenge') || '');
    const submitted = String(params.get('pairing_code') || '').trim().toUpperCase();

    const client = this.clients.get(clientId);
    if (!client || !client.redirect_uris.includes(redirectUri)) {
      return { status: 400, html: '<h1>Invalid client_id or redirect_uri</h1>' };
    }
    if (!timingSafeEqualStr(submitted, this.pairingCode)) {
      this.failedPairingAttempts += 1;
      if (this.failedPairingAttempts >= MAX_FAILED_PAIRING_ATTEMPTS) {
        this.pairingCode = generatePairingCode();
        this.failedPairingAttempts = 0;
        try {
          this.onPairingCodeRotated?.(this.pairingCode);
        } catch {
          // non-fatal
        }
        const page = this.renderAuthorizePage(
          params,
          'Too many failed pairing attempts. The pairing code has been rotated; check your local AGY Orchestrator monitor.',
        );
        return { status: 429, html: page.html };
      }
      return this.renderAuthorizePage(params, 'Invalid pairing code.');
    }
    this.failedPairingAttempts = 0;

    const code = base64url(crypto.randomBytes(24));
    this.authCodes.set(code, {
      clientId,
      redirectUri,
      codeChallenge,
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    const dest = new URL(redirectUri);
    dest.searchParams.set('code', code);
    if (state) dest.searchParams.set('state', state);
    return { status: 302, redirect: dest.toString() };
  }

  exchangeToken(params, { authHeader = '' } = {}) {
    const basic = parseBasicClientId(authHeader);
    if (!basic.ok) {
      return {
        status: 400,
        json: { error: 'invalid_client', error_description: 'Malformed Basic authorization header.' },
      };
    }
    const bodyClientId = String(params.get('client_id') || '');
    const basicClientId = basic.clientId;
    if (bodyClientId && basicClientId && bodyClientId !== basicClientId) {
      return {
        status: 400,
        json: {
          error: 'invalid_client',
          error_description: 'Mismatched client_id between Authorization header and body.',
        },
      };
    }

    const grantType = String(params.get('grant_type') || '');
    const clientId = bodyClientId || basicClientId;

    if (grantType === 'authorization_code') {
      const now = Date.now();
      const code = String(params.get('code') || '');
      const redirectUri = String(params.get('redirect_uri') || '');
      const codeVerifier = String(params.get('code_verifier') || '');
      const rec = this.authCodes.get(code);
      this.authCodes.delete(code);
      if (!rec || rec.expiresAt < now) {
        return { status: 400, json: { error: 'invalid_grant', error_description: 'Expired or unknown code.' } };
      }
      if (rec.clientId !== clientId || rec.redirectUri !== redirectUri) {
        return { status: 400, json: { error: 'invalid_grant', error_description: 'Client or redirect mismatch.' } };
      }
      if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
        return { status: 400, json: { error: 'invalid_grant', error_description: 'Invalid PKCE code_verifier format.' } };
      }
      const computed = sha256Base64url(codeVerifier);
      if (!timingSafeEqualStr(computed, rec.codeChallenge)) {
        return { status: 400, json: { error: 'invalid_grant', error_description: 'PKCE verification failed.' } };
      }
      return { status: 200, json: this._mintTokens(clientId, now) };
    }

    if (grantType === 'refresh_token') {
      const now = Date.now();
      const pruned = this._pruneExpired(now);
      const rt = String(params.get('refresh_token') || '');
      const rec = rt ? this.refreshTokens.get(rt) : null;
      if (!rt || !rec || typeof rec.expiresAt !== 'number' || rec.expiresAt < now) {
        const deleted = rt ? this.refreshTokens.delete(rt) : false;
        if (deleted || pruned) {
          this._persist(now);
        }
        return { status: 400, json: { error: 'invalid_grant', error_description: 'Invalid refresh token.' } };
      }
      if (clientId && rec.clientId !== clientId) {
        return { status: 400, json: { error: 'invalid_grant', error_description: 'Invalid refresh token.' } };
      }

      if (rec.rotatedRefreshToken) {
        const visited = new Set([rt]);
        let currRec = rec;
        let hops = 0;
        let headToken = null;

        while (currRec && currRec.rotatedRefreshToken) {
          if (
            hops >= MAX_REFRESH_CHAIN_HOPS ||
            currRec.clientId !== rec.clientId ||
            typeof currRec.expiresAt !== 'number' ||
            currRec.expiresAt < now ||
            typeof currRec.graceExpiresAt !== 'number' ||
            now > currRec.graceExpiresAt
          ) {
            headToken = null;
            break;
          }
          const nextToken = typeof currRec.rotatedRefreshToken === 'string' ? currRec.rotatedRefreshToken : '';
          if (!nextToken || visited.has(nextToken)) {
            headToken = null;
            break;
          }
          visited.add(nextToken);
          const nextRec = this.refreshTokens.get(nextToken);
          hops += 1;
          if (!nextRec) {
            headToken = null;
            break;
          }
          if (!nextRec.rotatedRefreshToken) {
            if (
              nextRec.clientId === rec.clientId &&
              typeof nextRec.expiresAt === 'number' &&
              nextRec.expiresAt >= now
            ) {
              headToken = nextToken;
            }
            break;
          }
          currRec = nextRec;
        }

        if (headToken) {
          const graceAccessToken = this._signAccessToken(rec.clientId, now);
          this._registerAccessToken(graceAccessToken, rec.clientId, now);
          this._persist(now);
          return {
            status: 200,
            json: {
              access_token: graceAccessToken,
              token_type: 'Bearer',
              expires_in: this.tokenTtlSec,
              refresh_token: headToken,
              scope: 'mcp',
            },
          };
        }
        this.refreshTokens.delete(rt);
        this._persist(now);
        return { status: 400, json: { error: 'invalid_grant', error_description: 'Refresh token already rotated.' } };
      }

      const minted = this._mintTokens(rec.clientId, now, { skipPersist: true });
      if (this.refreshGraceMs > 0) {
        this.refreshTokens.set(rt, {
          clientId: rec.clientId,
          expiresAt: rec.expiresAt,
          rotatedRefreshToken: minted.refresh_token,
          graceExpiresAt: Math.min(rec.expiresAt, now + this.refreshGraceMs),
        });
      } else {
        this.refreshTokens.delete(rt);
      }
      this._persist(now);
      return { status: 200, json: minted };
    }

    return { status: 400, json: { error: 'unsupported_grant_type' } };
  }

  _signAccessToken(clientId, now = Date.now()) {
    const exp = Math.floor(now / 1000) + this.tokenTtlSec;
    const jti = base64url(crypto.randomBytes(8));
    const payload = base64url(JSON.stringify({ sub: clientId, exp, scope: 'mcp', jti }));
    const sig = base64url(crypto.createHmac('sha256', this.signingSecret).update(payload).digest());
    return `agy1.${payload}.${sig}`;
  }

  _mintTokens(clientId, now = Date.now(), { skipPersist = false } = {}) {
    const accessToken = this._signAccessToken(clientId, now);
    const refreshToken = `agyr_${base64url(crypto.randomBytes(24))}`;
    this._registerAccessToken(accessToken, clientId, now);
    this.refreshTokens.set(refreshToken, { clientId, expiresAt: now + REFRESH_TTL_MS });
    if (!skipPersist) {
      this._persist(now);
    }
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.tokenTtlSec,
      refresh_token: refreshToken,
      scope: 'mcp',
    };
  }

  verifyBearerToken(authHeader) {
    const raw = String(authHeader || '').trim();
    if (!raw.toLowerCase().startsWith('bearer ')) return null;
    const token = raw.slice(7).trim();
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'agy1') return null;
    const expectedSig = base64url(crypto.createHmac('sha256', this.signingSecret).update(parts[1]).digest());
    if (!timingSafeEqualStr(parts[2], expectedSig)) return null;
    try {
      const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      const now = Date.now();
      if (!payload || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp < Math.floor(now / 1000)) {
        return null;
      }
      const tokKey = sha256Base64url(token);
      const rec = this.accessTokens.get(tokKey);
      if (rec) {
        if (typeof rec.expiresAt !== 'number' || rec.expiresAt < now) {
          this.accessTokens.delete(tokKey);
          return null;
        }
        return payload;
      }
      // Accept and rehydrate valid HMAC tokens even if their client record was evicted past MAX_CLIENTS
      const clientId = typeof payload.sub === 'string' ? payload.sub.trim() : '';
      if (clientId) {
        this._registerAccessToken(token, clientId, now, Math.max(now, payload.exp * 1000 + 999));
        try {
          this._persist(now);
        } catch {
          // non-fatal: token signature is already valid and tracked in memory
        }
        return payload;
      }
      return null;
    } catch {
      return null;
    }
  }
}
