#!/usr/bin/env node
import readline from 'node:readline';
import { loadConfig, getOrchestratorDataDir } from './config.mjs';
import { OrchestratorStore } from './store.mjs';
import { LoopExecutor } from './executor.mjs';
import { createMcpDispatcher } from './mcp.mjs';
import { createOrchestratorHttpServer } from './http_server.mjs';

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args.shift() : 'serve';
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--port' && args[i + 1]) opts.port = Number(args[++i]);
    else if (a === '--host' && args[i + 1]) opts.host = args[++i];
    else if (a === '--public-url' && args[i + 1]) opts.publicUrl = args[++i];
    else if (a === '--repos' && args[i + 1]) opts.allowedRepos = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--executor' && args[i + 1]) opts.defaultExecutor = args[++i];
    else if (a === '--max-iterations' && args[i + 1]) opts.maxIterations = Number(args[++i]);
    else if (a === '--backend' && args[i + 1]) opts.executionBackend = args[++i];
    else if (a === '--agy-bin' && args[i + 1]) opts.agyBin = args[++i];
    else if (a === '--no-auth') opts.noAuth = true;
    else if (a === '-h' || a === '--help') return { cmd: 'help', opts };
  }
  return { cmd, opts };
}

function printHelp() {
  console.log(`agy-gemini-orchestrator — Carbon (Gemini Web) <-> Antigravity (Neon/Hydrogen) MCP Bridge

Commands:
  serve [options]    Start Streamable HTTP MCP + OAuth 2.1 server (default)
  stdio              Run local MCP over stdio (for direct Antigravity inspection)
  status             Print current Carbon Loop cycles from shared state
  help               Show this help

Options:
  --port <n>             Listen port (default: 4877)
  --host <addr>          Listen host (default: 127.0.0.1)
  --public-url <url>     External HTTPS URL (e.g. https://my-pc.ts.net)
  --repos <a,b>          Comma-separated allowed repository paths
  --executor <alias>     Default executor (neon|neon-high|hydrogen|hydrogen-high)
  --max-iterations <1-5> Max execute/fix rounds per cycle (default: 3)
  --backend <mode>       Execution backend: auto|conversation|cli (default: auto)
  --no-auth              Disable OAuth ONLY for local 127.0.0.1 testing
`);
}

async function runServe(opts) {
  const config = loadConfig(opts);
  const store = new OrchestratorStore(getOrchestratorDataDir());
  const executor = new LoopExecutor({ store, config });
  const reconciled = await executor.reconcileStartupState();
  if (reconciled.length > 0) {
    console.log(`Reconciled ${reconciled.length} orphaned cycle(s) from previous server session.`);
  }
  executor.startControlWatcher(1000);

  const { server, oauth } = createOrchestratorHttpServer({ config, store, executor });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const localUrl = `http://${config.host}:${actualPort}`;
  const mcpUrl = `${config.publicUrl || localUrl}/mcp`;

  const execBackend = executor.hasConversationService() ? 'conversation' : 'cli';
  const serverInfo = {
    host: config.host,
    port: actualPort,
    publicUrl: config.publicUrl,
    pairingCode: config.noAuth ? '' : oauth.pairingCode,
    allowedRepos: config.allowedRepos,
    noAuth: config.noAuth,
    execBackend,
    orchestratorDir: process.cwd(),
  };

  store.writeServerInfo(serverInfo);

  const heartbeat = setInterval(() => {
    store.writeServerInfo(serverInfo);
  }, 15_000);
  heartbeat.unref?.();

  console.log(`AGY Gemini Orchestrator listening on ${localUrl}`);
  console.log(`MCP endpoint : ${mcpUrl}`);
  if (!config.noAuth) {
    console.log(`Pairing code : ${oauth.pairingCode}`);
  } else {
    console.log(`Auth         : DISABLED (loopback test mode only)`);
  }
  console.log(`Default exec : ${config.defaultExecutor} (max ${config.maxIterations} rounds)`);
  const backendLabel = executor.hasConversationService()
    ? `Antigravity UI (ConversationService @ ${config.lsAddress})`
    : config.executionBackend === 'conversation'
      ? 'ConversationService unavailable (missing ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN)'
      : 'agy CLI fallback';
  console.log(`Exec backend : ${backendLabel} [mode=${config.executionBackend}]`);
  console.log(`Allowed repos (${config.allowedRepos.length}):`);
  for (const r of config.allowedRepos) console.log(`  - ${r}`);

  let shuttingDown = false;
  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(heartbeat);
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

const { cmd, opts } = parseArgs(process.argv);
if (cmd === 'help') {
  printHelp();
} else if (cmd === 'serve') {
  runServe(opts).catch((err) => {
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
