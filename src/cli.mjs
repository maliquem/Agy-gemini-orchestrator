#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { isPidAlive, loadConfig, getOrchestratorDataDir, resolveLiveAllowedRepos, stripBom } from './config.mjs';
import { OrchestratorStore } from './store.mjs';
import { LoopExecutor } from './executor.mjs';
import { createMcpDispatcher } from './mcp.mjs';
import { createOrchestratorHttpServer } from './http_server.mjs';

export function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args.shift() : 'serve';
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const needVal = () => {
      if (i + 1 >= args.length) {
        throw new Error(`Missing value for flag ${a}`);
      }
      return args[++i];
    };
    if (a === '--port') opts.port = Number(needVal());
    else if (a === '--host') opts.host = needVal();
    else if (a === '--public-url') opts.publicUrl = needVal();
    else if (a === '--repos') opts.allowedRepos = needVal().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--repo-roots') opts.repoRoots = needVal().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--exclude-repos') opts.excludedRepos = needVal().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--executor') opts.defaultExecutor = needVal();
    else if (a === '--max-iterations') opts.maxIterations = Number(needVal());
    else if (a === '--backend') opts.executionBackend = needVal();
    else if (a === '--agy-bin') opts.agyBin = needVal();
    else if (a === '--no-auth') opts.noAuth = true;
    else if (a === '--no-analise') opts.autoAnalise = false;
    else if (a === '--force') opts.force = true;
    else if (a === '-h' || a === '--help') return { cmd: 'help', opts };
    else if (a.startsWith('-')) throw new Error(`Unknown flag: ${a}`);
    else throw new Error(`Unexpected argument: ${a}`);
  }
  return { cmd, opts };
}

function printHelp() {
  console.log(`agy-gemini-orchestrator — Carbon (Gemini Web) <-> Antigravity (Neon/Helium) MCP Bridge

Commands:
  serve [options]    Start Streamable HTTP MCP + OAuth 2.1 server (default)
  restart [options]  Safely stop a running server (unless cycles are executing) and start serve
  stdio              Run local MCP over stdio (for direct Antigravity inspection)
  status             Print current Carbon Loop cycles from shared state
  help               Show this help

Options:
  --port <n>             Listen port (default: 4877)
  --host <addr>          Listen host (default: 127.0.0.1)
  --public-url <url>     External HTTPS URL (e.g. https://my-pc.ts.net)
  --repos <a,b>          Comma-separated allowed repository paths
  --repo-roots <a,b>     Comma-separated workspace root directories to scan for Git repos
  --exclude-repos <a,b>  Comma-separated repository paths or names to exclude
  --executor <alias>     Default executor (auto|helium-medium|hydrogen-high|helium-xhigh|neon-high|neon-xhigh|helium-high)
                         - auto (Model Router, default): classifies cycle title+plan via agy-toolkit/model-router
                         - helium-medium (Helium Mid): reads, docs, simple UI, agy-vision QA, 1-2 file fixes
                         - hydrogen-high (Hydrogen High): main coding workhorse (multi-file features, parsers/codecs, tests, CLI/MCP, checksums)
                         - helium-xhigh (Helium XHigh): architecture/redesign, inserir-iso, /watcher, wide mechanical sweeps
                         - neon-high (Neon High): /desempenho, hot-path/MVCC/WAL, root-cause, 1st retry (+ key literary scenes/Step 4)
                         - neon-xhigh (Neon XHigh): surgical XHigh ceiling (recomp/Vulkan/SPU2/deadlocks/UB/security/auditoria/2nd retry)
                         - helium-high: literary translation (~88% general scenes)
  --max-iterations <1-5> Max execute/fix rounds per cycle (default: 3)
  --backend <mode>       Execution backend: auto|conversation|cli (default: auto)
  --no-analise           Disable mandatory in-session /analise subagent (same model/effort) (default: enabled)
  --no-auth              Disable OAuth ONLY for local 127.0.0.1 testing
  --force                Force restart even if a cycle is currently executing
`);
}

function readRunningServerInfo(serverPath) {
  if (!fs.existsSync(serverPath)) return null;
  let existing;
  try {
    existing = JSON.parse(stripBom(fs.readFileSync(serverPath, 'utf8')));
  } catch {
    return null;
  }
  const pid = Number(existing?.pid);
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) {
    return { pid, existing };
  }
  return null;
}

function assertNoOtherRunningInstance(serverPath) {
  const running = readRunningServerInfo(serverPath);
  if (running) {
    throw new Error(
      `AGY Gemini Orchestrator is already running (PID ${running.pid} on ${running.existing.host || '127.0.0.1'}:${running.existing.port ?? '?'}). Stop it before starting a new instance.`,
    );
  }
}

export async function runRestart(opts = {}, { serveFn = runServe } = {}) {
  loadConfig(opts);
  const store = new OrchestratorStore(getOrchestratorDataDir());
  const executing = store.listCycles(30).filter((c) => c.status === 'executing');
  if (executing.length > 0 && !opts.force) {
    const names = executing.map((c) => `${c.id} (${c.repoName || c.title || 'active'})`).join(', ');
    throw new Error(
      `Refusing to restart while executing cycle(s) are active: ${names}. Wait for completion or pass --force only if intentional.`,
    );
  }

  const running = readRunningServerInfo(store.serverPath);
  if (running) {
    const { pid } = running;
    try {
      process.kill(pid, 'SIGTERM');
    } catch (err) {
      if (err?.code && err.code !== 'ESRCH') throw err;
    }
    const startMs = Date.now();
    let hardKilled = false;
    while (isPidAlive(pid)) {
      const elapsed = Date.now() - startMs;
      if (elapsed >= 4500) {
        throw new Error(`Timed out waiting for existing orchestrator process (PID ${pid}) to stop.`);
      }
      if (!hardKilled && elapsed >= 2500) {
        hardKilled = true;
        try {
          process.kill(pid, 'SIGKILL');
        } catch (err) {
          if (err?.code && err.code !== 'ESRCH') throw err;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  store.clearServerInfo();
  return serveFn(opts);
}

async function runServe(opts) {
  const config = loadConfig(opts);
  const store = new OrchestratorStore(getOrchestratorDataDir());
  assertNoOtherRunningInstance(store.serverPath);

  const executor = new LoopExecutor({ store, config });
  const reconciled = await executor.reconcileStartupState();
  if (reconciled.length > 0) {
    console.log(`Reconciled ${reconciled.length} orphaned cycle(s) from previous server session.`);
  }
  executor.startControlWatcher(1000);

  const { server, oauth, stopKeepalive } = createOrchestratorHttpServer({ config, store, executor });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const localUrl = `http://${config.host}:${actualPort}`;
  const mcpUrl = `${config.publicUrl || localUrl}/mcp`;

  const orchestratorDir = path.resolve(import.meta.dirname, '..');
  const serverInfo = {
    startedAt: new Date().toISOString(),
    host: config.host,
    port: actualPort,
    publicUrl: config.publicUrl,
    pairingCode: config.noAuth ? '' : oauth.pairingCode,
    allowedRepos: config.allowedRepos,
    noAuth: config.noAuth,
    execBackend: executor.hasConversationService() ? 'conversation' : 'cli',
    orchestratorDir,
  };

  const refreshServerInfo = () => {
    serverInfo.allowedRepos = resolveLiveAllowedRepos(config);
    serverInfo.execBackend = executor.hasConversationService() ? 'conversation' : 'cli';
    serverInfo.pairingCode = config.noAuth ? '' : oauth.pairingCode;
    store.writeServerInfo(serverInfo);
  };

  oauth.onPairingCodeRotated = () => {
    refreshServerInfo();
  };

  refreshServerInfo();

  const heartbeat = setInterval(refreshServerInfo, 15_000);
  heartbeat.unref?.();

  console.log(`AGY Gemini Orchestrator listening on ${localUrl}`);
  console.log(`MCP endpoint : ${mcpUrl}`);
  if (!config.noAuth) {
    console.log(`Pairing code : ${oauth.pairingCode}`);
  } else {
    console.log(`Auth         : DISABLED (loopback test mode only)`);
  }
  console.log(`Default exec : ${config.defaultExecutor} (max ${config.maxIterations} rounds)`);
  console.log(`Auto /analise: ${config.autoAnalise ? 'enabled (in-session same-model/effort subagent)' : 'disabled'}`);
  const backendLabel = executor.hasConversationService()
    ? `Antigravity UI (ConversationService @ ${config.lsAddress})`
    : config.executionBackend === 'conversation'
      ? 'ConversationService unavailable (missing ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN)'
      : 'agy CLI fallback';
  console.log(`Exec backend : ${backendLabel} [mode=${config.executionBackend}]`);
  if (config.publicUrl && config.selfKeepaliveMs > 0) {
    console.log(`Keepalive    : every ${Math.round(config.selfKeepaliveMs / 1000)}s -> ${config.publicUrl}`);
  }
  console.log(`Allowed repos (${config.allowedRepos.length}):`);
  for (const r of config.allowedRepos) console.log(`  - ${r}`);

  let shuttingDown = false;
  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(heartbeat);
    stopKeepalive?.();
    const drain = Promise.race([
      Promise.resolve(executor.shutdown()),
      new Promise((r) => setTimeout(r, Math.min(3000, config.cancelDrainMs || 3000))),
    ]);
    void drain.finally(() => {
      store.clearServerInfo();
      server.close(() => process.exit(0));
    });
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

async function runStdio(opts) {
  const config = loadConfig(opts);
  const store = new OrchestratorStore(getOrchestratorDataDir());
  const executor = new LoopExecutor({ store, config });
  const mcp = createMcpDispatcher({ config, store, executor, readOnly: true });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const reply = await mcp.handleJsonRpc(msg);
      if (reply !== null) {
        process.stdout.write(JSON.stringify(reply) + '\n');
      }
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err?.message || 'Parse error' },
        }) + '\n',
      );
    }
  });
  rl.on('close', () => {
    executor.shutdown();
    process.exit(0);
  });
}

function runStatus() {
  const store = new OrchestratorStore(getOrchestratorDataDir());
  const cycles = store.listCycles(10);
  if (cycles.length === 0) {
    console.log('No Carbon Loop cycles recorded yet.');
    return;
  }
  for (const c of cycles) {
    console.log(`${c.id} | ${c.status.padEnd(17)} | ${c.iteration}/${c.maxIterations} | ${c.repoName} | ${c.title}`);
  }
}

function isMainModule() {
  if (!process.argv[1] || !import.meta.filename) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
  }
}

if (isMainModule()) {
  let parsed;
  try {
    parsed = parseArgs(process.argv);
  } catch (err) {
    console.error(err?.message || err);
    printHelp();
    process.exit(1);
  }
  const { cmd, opts } = parsed;
  if (cmd === 'help') {
    printHelp();
  } else if (cmd === 'serve') {
    runServe(opts).catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
  } else if (cmd === 'restart') {
    runRestart(opts).catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
  } else if (cmd === 'stdio') {
    runStdio(opts).catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
  } else if (cmd === 'status') {
    runStatus();
  } else {
    console.error(`Unknown command: ${cmd}`);
    printHelp();
    process.exit(1);
  }
}
