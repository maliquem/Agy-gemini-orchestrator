#!/usr/bin/env node
/**
 * First-Party Native Live AGY Toolkit Host (Loopback-only, zero npm dependencies).
 * Hosts `monitor.html` inside a same-origin parent wrapper that bridges MCP Apps JSON-RPC
 * (`ui/initialize`, `ping`, `tools/call` for `monitor_snapshot`, `monitor_toggle`, `monitor_action`)
 * directly to live `agy-toolkit/modules/dashboard/lib/monitor.mjs`.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_RPC_BODY_BYTES = 256 * 1024;
const CSRF_TOKEN = crypto.randomBytes(16).toString('hex');

function parseArgs(argv) {
  let port = 4878;
  let toolkitDir = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && i + 1 < argv.length) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isInteger(n) && n >= 0 && n <= 65535) port = n;
    } else if (a.startsWith('--port=')) {
      const n = Number.parseInt(a.slice('--port='.length), 10);
      if (Number.isInteger(n) && n >= 0 && n <= 65535) port = n;
    } else if (a === '--toolkit-dir' && i + 1 < argv.length) {
      toolkitDir = argv[++i];
    } else if (a.startsWith('--toolkit-dir=')) {
      toolkitDir = a.slice('--toolkit-dir='.length);
    }
  }
  return { port, toolkitDir };
}

function isValidToolkitDir(dir) {
  if (!dir) return false;
  try {
    const resolved = path.resolve(dir);
    return (
      fs.existsSync(path.join(resolved, 'modules', 'dashboard', 'lib', 'monitor.mjs')) &&
      fs.existsSync(path.join(resolved, 'modules', 'dashboard', 'ui', 'monitor.html'))
    );
  } catch {
    return false;
  }
}

function resolveToolkitDir(explicitDir) {
  const candidates = [
    explicitDir,
    process.env.AGY_TOOLKIT_DIR,
    path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-toolkit'),
    'c:\\src\\agy-toolkit',
    path.resolve(import.meta.dirname, '..', '..', 'agy-toolkit'),
    path.resolve(import.meta.dirname, '..', '..', '..', 'agy-toolkit'),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (isValidToolkitDir(cand)) return path.resolve(cand);
  }
  return null;
}

function buildWrapperHtml(csrfToken) {
  const tokenJson = JSON.stringify(csrfToken);
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>AGY Toolkit — Live Host</title>
<style>html,body{margin:0;padding:0;width:100%;height:100vh;overflow:hidden;background:#090b10}iframe{width:100%;height:100%;border:0;display:block;background:#090b10}</style>
</head>
<body>
<iframe id="tk-frame" src="/monitor.html" title="AGY Toolkit"></iframe>
<script>
(function(){
  'use strict';
  var CSRF = ${tokenJson};
  var frame = document.getElementById('tk-frame');
  function relayDesktopHotkey(e) {
    try {
      if (!e || e.repeat || e.altKey || !(e.ctrlKey || e.metaKey)) return;
      var code = String(e.code || '');
      var key = String(e.key || '');
      var action = null;
      if (!e.shiftKey && (code === 'KeyK' || key.toLowerCase() === 'k')) {
        action = 'command_palette';
      } else if (!e.shiftKey && (code === 'Backslash' || code === 'IntlBackslash' || key === '\\\\')) {
        action = 'toggle_split';
      } else if (e.shiftKey && (code === 'Backslash' || code === 'IntlBackslash' || key === '|' || key === '\\\\')) {
        action = 'swap_split';
      }
      if (!action) return;
      var internals = window.__TAURI_INTERNALS__;
      if (!internals || typeof internals.invoke !== 'function') return;
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      Promise.resolve(internals.invoke('child_hotkey_event', { action: action })).catch(function () {});
    } catch (_err) {}
  }
  function attachFrameHotkeys() {
    try {
      if (!frame || !frame.contentWindow) return;
      var cw = frame.contentWindow;
      if (cw.__AGY_HOTKEY_RELAY_INSTALLED__) return;
      cw.__AGY_HOTKEY_RELAY_INSTALLED__ = true;
      cw.addEventListener('keydown', relayDesktopHotkey, true);
    } catch (_err) {}
  }
  if (frame) {
    frame.addEventListener('load', attachFrameHotkeys);
    attachFrameHotkeys();
  }
  window.addEventListener('message', function(ev) {
    if (!frame || ev.source !== frame.contentWindow || ev.origin !== window.location.origin) return;
    var msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (msg.id === undefined) return;
    if (msg.method === 'ui/initialize') {
      var pv = (msg.params && msg.params.protocolVersion) || '2026-01-26';
      frame.contentWindow.postMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: pv, hostContext: { theme: 'dark' } }
      }, window.location.origin);
      return;
    }
    if (msg.method === 'ping') {
      frame.contentWindow.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, window.location.origin);
      return;
    }
    fetch('/api/rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Agy-Toolkit-Csrf': CSRF
      },
      body: JSON.stringify(msg)
    })
      .then(function(r) { return r.json(); })
      .then(function(reply) {
        if (reply && typeof reply === 'object' && reply.id == null && msg.id !== undefined) {
          reply.id = msg.id;
        }
        if (frame && frame.contentWindow) {
          frame.contentWindow.postMessage(reply, window.location.origin);
        }
      })
      .catch(function(err) {
        if (frame && frame.contentWindow) {
          frame.contentWindow.postMessage({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: String(err && err.message ? err.message : err) }
          }, window.location.origin);
        }
      });
  });
})();
</script>
</body>
</html>`;
}

function readJsonBody(req, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };
    const timer = setTimeout(() => {
      req.pause();
      finish(reject, Object.assign(new Error('Request body timeout'), { statusCode: 408 }));
    }, timeoutMs);
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_RPC_BODY_BYTES) {
        req.pause();
        finish(reject, Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        finish(resolve, text ? JSON.parse(text) : {});
      } catch {
        finish(reject, Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => finish(reject, err));
  });
}

function sendJson(res, status, payload, closeConnection = false) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  };
  if (closeConnection || status === 403 || status === 408 || status === 413) {
    headers.Connection = 'close';
  }
  res.writeHead(status, headers);
  res.end(body);
}

async function main() {
  const { port: preferredPort, toolkitDir: cliToolkitDir } = parseArgs(process.argv.slice(2));
  const toolkitDir = resolveToolkitDir(cliToolkitDir);
  if (!toolkitDir) {
    process.stderr.write('[toolkit-host] Could not locate agy-toolkit installation (modules/dashboard/lib/monitor.mjs).\n');
    process.exit(1);
  }

  const monitorModPath = path.join(toolkitDir, 'modules', 'dashboard', 'lib', 'monitor.mjs');
  const monitorHtmlPath = path.join(toolkitDir, 'modules', 'dashboard', 'ui', 'monitor.html');
  const monitorMod = await import(pathToFileURL(monitorModPath).href);
  const { getDashboardSnapshot, setToggleState, runDashboardAction } = monitorMod;
  if (typeof getDashboardSnapshot !== 'function' || typeof setToggleState !== 'function' || typeof runDashboardAction !== 'function') {
    process.stderr.write('[toolkit-host] monitor.mjs missing required exports.\n');
    process.exit(1);
  }

  const wrapperHtml = Buffer.from(buildWrapperHtml(CSRF_TOKEN), 'utf8');
  let actualPort = preferredPort;

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, { ok: true, service: 'agy-toolkit-host', toolkitDir });
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (fetchSite === 'cross-site') {
        sendJson(res, 403, { ok: false, error: 'Cross-site access denied' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(wrapperHtml.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(wrapperHtml);
      return;
    }

    if (req.method === 'GET' && pathname === '/monitor.html') {
      const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (fetchSite === 'cross-site') {
        sendJson(res, 403, { ok: false, error: 'Cross-site access denied' });
        return;
      }
      try {
        const htmlBuf = fs.readFileSync(monitorHtmlPath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(htmlBuf.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(htmlBuf);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rpc') {
      const expectedOrigin = `http://127.0.0.1:${actualPort}`;
      const origin = String(req.headers.origin || '');
      const csrf = String(req.headers['x-agy-toolkit-csrf'] || '');
      if (csrf !== CSRF_TOKEN || origin !== expectedOrigin) {
        // Reject immediately without reading an unauthenticated body; the wrapper backfills reply.id = msg.id.
        sendJson(
          res,
          403,
          { jsonrpc: '2.0', id: null, error: { code: -32003, message: 'Forbidden: invalid CSRF or Origin' } },
          true,
        );
        return;
      }

      let msg;
      try {
        msg = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: String(err?.message || 'Parse error') },
        });
        return;
      }

      const id = msg?.id ?? null;
      const method = String(msg?.method || '');
      try {
        if (method === 'ping') {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
          return;
        }
        if (method === 'ui/initialize') {
          const pv = msg?.params?.protocolVersion || '2026-01-26';
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: { protocolVersion: pv, hostContext: { theme: 'dark' } },
          });
          return;
        }
        if (method !== 'tools/call') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
          return;
        }

        const toolName = String(msg?.params?.name || '');
        const args = msg?.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {};

        if (toolName === 'monitor_snapshot') {
          const snap = await getDashboardSnapshot({
            moduleFilter: args.moduleFilter || 'all',
            limit: Number(args.limit) || 120,
            forceHealth: Boolean(args.forceHealth),
            allowBackground: true,
          });
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: 'ok' }], structuredContent: snap },
          });
          return;
        }

        if (toolName === 'monitor_toggle') {
          const toggles = setToggleState(args.target, args.enabled);
          const snap = await getDashboardSnapshot({
            moduleFilter: args.moduleFilter || 'all',
            limit: 120,
            forceHealth: false,
            togglesOverride: toggles,
            allowBackground: true,
          });
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { toggles, snapshot: snap } },
          });
          return;
        }

        if (toolName === 'monitor_action') {
          const resAction = await runDashboardAction(args.action, {
            ...args,
            moduleFilter: args.moduleFilter || 'all',
            allowBackground: true,
          });
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: 'ok' }], structuredContent: resAction },
          });
          return;
        }

        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        });
      } catch (err) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: String(err?.message || err) },
        });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  const listenOn = (port) =>
    new Promise((resolve, reject) => {
      const onErr = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onErr);
        resolve(server.address());
      };
      server.once('error', onErr);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

  let addr;
  try {
    addr = await listenOn(preferredPort);
  } catch (err) {
    if (err?.code === 'EADDRINUSE' && preferredPort !== 0) {
      addr = await listenOn(0);
    } else {
      throw err;
    }
  }
  actualPort = typeof addr === 'object' && addr ? addr.port : preferredPort;
  process.stdout.write(`[toolkit-host] Listening at http://127.0.0.1:${actualPort}\n`);

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[toolkit-host] Fatal: ${String(err?.stack || err)}\n`);
  process.exit(1);
});
