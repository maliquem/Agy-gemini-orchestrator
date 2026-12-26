#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { isPidAlive, loadConfig, getOrchestratorDataDir, resolveLiveAllowedRepos, stripBom } from './config.mjs';
import { OrchestratorStore } from './store.mjs';
import { LoopExecutor } from './executor.mjs';
import { createMcpDispatcher } from './mcp.mjs';
import { createDriveService } from './gdrive.mjs';
import { createNb3QueueService } from './nb3_queue.mjs';
import { createOrchestratorHttpServer } from './http_server.mjs';

export function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args.shift() : 'serve';
  const opts = {};
  if (cmd === 'drive') {
    const sub = args[0] && !args[0].startsWith('-') ? args.shift() : 'status';
    opts.driveSubcommand = sub;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const needVal = () => {
        if (i + 1 >= args.length) {
          throw new Error(`Missing value for flag ${a}`);
        }
        return args[++i];
      };
      if (a === '--client-id') opts.clientId = needVal();
      else if (a === '--client-secret') opts.clientSecret = needVal();
      else if (a === '--client-json') opts.clientJsonPath = needVal();
      else if (a === '--folder') opts.defaultFolder = needVal();
      else if (a === '--local-drive-root') opts.localDriveRoot = needVal();
      else if (a === '--backend') opts.driveBackend = needVal();
      else if (a === '--path') opts.drivePath = needVal();
      else if (a === '--query') opts.query = needVal();
      else if (a === '--page-size') opts.pageSize = Number(needVal());
      else if (a === '--repo') opts.repo = needVal();
      else if (a === '--src') opts.src = needVal();
      else if (a === '--dest') opts.dest = needVal();
      else if (a === '--file-id') opts.fileId = needVal();
      else if (a === '--wait') opts.waitSec = Number(needVal());
      else if (a === '--notebook') opts.notebookUrl = needVal();
      else if (a === '--cycle-id') opts.cycleId = needVal();
      else if (a === '--job-id') opts.jobId = needVal();
      else if (a === '--only-newer') opts.onlyNewer = true;
      else if (a === '--no-overwrite') opts.overwrite = false;
      else if (a === '--repos') opts.allowedRepos = needVal().split(',').map((s) => s.trim()).filter(Boolean);
      else if (a === '-h' || a === '--help') return { cmd: 'help', opts };
      else if (a.startsWith('-')) throw new Error(`Unknown flag: ${a}`);
      else throw new Error(`Unexpected argument: ${a}`);
    }
    return { cmd, opts };
  }
  if (cmd === 'nb3') {
    const sub = args[0] && !args[0].startsWith('-') ? args.shift() : 'status';
    opts.nb3Subcommand = sub;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const needVal = () => {
        if (i + 1 >= args.length) {
          throw new Error(`Missing value for flag ${a}`);
        }
        return args[++i];
      };
      if (a === '--repo') opts.repo = needVal();
      else if (a === '--input' || a === '--src') opts.inputPath = needVal();
      else if (a === '--dest') opts.destPath = needVal();
      else if (a === '--dest-dir') opts.destDir = needVal();
      else if (a === '--prompt') opts.prompt = needVal();
      else if (a === '--aspect') opts.aspectRatio = needVal();
      else if (a === '--resolution') opts.resolution = needVal();
      else if (a === '--model') opts.model = needVal();
      else if (a === '--mode') opts.mode = needVal();
      else if (a === '--priority') opts.priority = Number(needVal());
      else if (a === '--batch-id') opts.batchId = needVal();
      else if (a === '--item-id') opts.itemId = needVal();
      else if (a === '--label') opts.label = needVal();
      else if (a === '--source-conv') opts.sourceConversationId = needVal();
      else if (a === '--source-tab') opts.sourceTabLabel = needVal();
      else if (a === '--wake-mode') opts.wakeMode = needVal();
      else if (a === '--notify-on') opts.notifyOn = needVal();
      else if (a === '--reason') opts.reason = needVal();
      else if (a === '--dir') opts.legacyDir = needVal();
      else if (a === '--concurrency') opts.concurrency = Number(needVal());
      else if (a === '--new-index') opts.newIndex = Number(needVal());
      else if (a === '--direction') opts.direction = needVal();
      else if (a === '--status') opts.statusFilter = needVal();
      else if (a === '--limit') opts.limit = Number(needVal());
      else if (a === '--confirm') opts.confirm = true;
      else if (a === '--repos') opts.allowedRepos = needVal().split(',').map((s) => s.trim()).filter(Boolean);
      else if (a === '-h' || a === '--help') return { cmd: 'help', opts };
      else if (a.startsWith('-')) throw new Error(`Unknown flag: ${a}`);
      else throw new Error(`Unexpected argument: ${a}`);
    }
    return { cmd, opts };
  }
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
    else if (a === '--allow-drive') opts.allowDrive = true;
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
  stdio [--allow-drive] Run local MCP over stdio (for direct Antigravity inspection)
  drive <subcmd>     Google Drive & Colab CLI (status|auth|list|upload|download|watch|jobs|cancel)
  nb3 <subcmd>       Nano Banana 3 Queue CLI (status|list|add|remove|cancel|reorder|pause|resume|retry|import-legacy|supersede-legacy)
  status             Print current Carbon Loop cycles from shared state
  help               Show this help

Drive Subcommands:
  drive status
  drive auth [--client-id <id>] [--client-secret <sec>] [--client-json <path>] [--folder <driveFolder>]
  drive list [--path <drivePath>] [--query <text>]
  drive upload --repo <repo> --src <relPath> [--dest <drivePath>]
  drive download --repo <repo> (--path <drivePath> | --file-id <id>) --dest <relPath> [--wait <sec>]
  drive watch --repo <repo> (--path <drivePath> | --file-id <id>) --dest <relPath> [--notebook <url>]
  drive jobs | drive cancel --job-id <id>

NB3 Subcommands:
  nb3 status
  nb3 list [--batch-id <id>] [--status <st>] [--repo <repo>]
  nb3 add --repo <repo> --input <relPath> --prompt <text> [--dest <relPath>] [--aspect <1:1|16:9>] [--source-conv <id>]
  nb3 remove (--item-id <id> | --batch-id <id>)
  nb3 cancel (--item-id <id> | --batch-id <id>)
  nb3 reorder --item-id <id> (--new-index <n> | --direction <up|down|top|bottom>)
  nb3 pause [--reason <text>] | nb3 resume
  nb3 retry (--item-id <id> | --batch-id <id>)
  nb3 import-legacy [--dir <path>] | nb3 supersede-legacy --confirm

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
  const driveService = createDriveService({ dataDir: store.dataDir, config });
  const mcp = createMcpDispatcher({
    config,
    store,
    executor,
    driveService,
    readOnly: true,
    allowDrive: Boolean(opts.allowDrive),
  });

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
    driveService.shutdown();
    executor.shutdown();
    process.exit(0);
  });
}

function getLocalRunningBridgeBaseUrl(serverPath) {
  const running = readRunningServerInfo(serverPath);
  if (!running?.existing) return null;
  const host = String(running.existing.host || '127.0.0.1').trim();
  const port = Number(running.existing.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.toLowerCase())) return null;
  const connectHost = host === '::1' || host === '[::1]' ? '[::1]' : '127.0.0.1';
  return `http://${connectHost}:${port}`;
}

async function tryLocalBridgeRequest(baseUrl, pathname, { method = 'GET', body = null } = {}) {
  if (!baseUrl) return null;
  try {
    const resp = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        'X-Agy-Bridge-Client': 'agy-tauri-app',
        ...(body !== null ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const json = await resp.json().catch(() => null);
    if (!json || typeof json !== 'object') return null;
    return { status: resp.status, ok: resp.ok, json };
  } catch {
    return null;
  }
}

export async function runDriveCli(opts = {}, { dataDir = getOrchestratorDataDir(), driveService = null } = {}) {
  const sub = String(opts.driveSubcommand || 'status').trim().toLowerCase();
  const config = loadConfig(opts.allowedRepos ? { allowedRepos: opts.allowedRepos } : {});
  const store = new OrchestratorStore(dataDir);
  const localBase = driveService ? null : getLocalRunningBridgeBaseUrl(store.serverPath);

  const emitResult = (res) => {
    console.log(JSON.stringify(res, null, 2));
    return res;
  };

  if (sub === 'status') {
    const bridged = await tryLocalBridgeRequest(localBase, '/bridge/drive/status');
    if (bridged?.ok) return emitResult(bridged.json);
    const drive = driveService || createDriveService({ dataDir, config });
    try {
      return emitResult(await drive.getStatus());
    } finally {
      if (!driveService) drive.shutdown();
    }
  }

  if (sub === 'list') {
    const params = new URLSearchParams();
    if (opts.drivePath) params.set('path', opts.drivePath);
    if (opts.query) params.set('query', opts.query);
    if (opts.pageSize) params.set('pageSize', String(opts.pageSize));
    const qs = params.toString() ? `?${params.toString()}` : '';
    const bridged = await tryLocalBridgeRequest(localBase, `/bridge/drive/list${qs}`);
    if (bridged?.ok) return emitResult(bridged.json);
    const drive = driveService || createDriveService({ dataDir, config });
    try {
      return emitResult(
        await drive.listDriveFiles({
          drivePath: opts.drivePath || '',
          query: opts.query || '',
          pageSize: opts.pageSize,
        }),
      );
    } finally {
      if (!driveService) drive.shutdown();
    }
  }

  if (sub === 'auth') {
    let clientJson = undefined;
    if (opts.clientJsonPath) {
      clientJson = fs.readFileSync(path.resolve(opts.clientJsonPath), 'utf8');
    }
    const drive = driveService || createDriveService({ dataDir, config });
    try {
      if (
        opts.clientId !== undefined ||
        opts.clientSecret !== undefined ||
        clientJson !== undefined ||
        opts.defaultFolder !== undefined ||
        opts.localDriveRoot !== undefined ||
        opts.driveBackend !== undefined
      ) {
        drive.configureDrive({
          clientId: opts.clientId,
          clientSecret: opts.clientSecret,
          clientJson,
          defaultFolder: opts.defaultFolder,
          localDriveRoot: opts.localDriveRoot,
          backend: opts.driveBackend,
        });
      }
      const flow = await drive.startDriveOAuthFlow();
      console.log(`Open this URL in your browser to authorize Google Drive:\n${flow.authUrl}\n`);
      const connectedStatus = await flow.completionPromise;
      return emitResult({ ok: true, driveStatus: connectedStatus });
    } finally {
      if (!driveService) drive.shutdown();
    }
  }

  if (sub === 'upload') {
    if (!opts.repo || !opts.src) {
      throw new Error('drive upload requires --repo <repo> and --src <relPath>.');
    }
    const bridged = await tryLocalBridgeRequest(localBase, '/bridge/drive/upload', {
      method: 'POST',
      body: {
        repo: opts.repo,
        localPath: opts.src,
        drivePath: opts.dest || '',
        overwrite: opts.overwrite !== false,
      },
    });
    if (bridged) {
      if (!bridged.ok) throw new Error(bridged.json?.message || `Bridge upload failed (HTTP ${bridged.status})`);
      return emitResult(bridged.json);
    }
    const drive = driveService || createDriveService({ dataDir, config });
    try {
      return emitResult(
        await drive.uploadToDrive({
          repo: opts.repo,
          localPath: opts.src,
          drivePath: opts.dest || '',
          overwrite: opts.overwrite !== false,
        }),
      );
    } finally {
      if (!driveService) drive.shutdown();
    }
  }

  if (sub === 'download') {
    if (!opts.repo || !opts.dest || (!opts.drivePath && !opts.fileId)) {
      throw new Error('drive download requires --repo <repo>, (--path <drivePath> | --file-id <id>), and --dest <relPath>.');
    }
    const waitSec = Number.isFinite(Number(opts.waitSec)) ? Math.max(0, Math.min(300, Number(opts.waitSec))) : 0;
    const tryBridgeDownload = async () =>
      tryLocalBridgeRequest(localBase, '/bridge/drive/download', {
        method: 'POST',
        body: {
          repo: opts.repo,
          localPath: opts.dest,
          fileId: opts.fileId || '',
          drivePath: opts.drivePath || '',
        },
      });

    if (localBase && waitSec === 0) {
      const bridged = await tryBridgeDownload();
      if (bridged) {
        if (!bridged.ok) throw new Error(bridged.json?.message || `Bridge download failed (HTTP ${bridged.status})`);
        return emitResult(bridged.json);
      }
    }

    const drive = driveService || createDriveService({ dataDir, config });
    try {
      if (waitSec > 0) {
        const deadline = Date.now() + waitSec * 1000;
        while (Date.now() < deadline) {
          const meta = await drive.getDriveItemMeta({ fileId: opts.fileId || '', drivePath: opts.drivePath || '' });
          if (meta && !meta.isFolder && Number(meta.size) > 0) break;
          await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(50, deadline - Date.now()))));
        }
      }
      if (localBase) {
        const bridged = await tryBridgeDownload();
        if (bridged) {
          if (!bridged.ok) throw new Error(bridged.json?.message || `Bridge download failed (HTTP ${bridged.status})`);
          return emitResult(bridged.json);
        }
      }
      return emitResult(
        await drive.downloadFromDrive({
          repo: opts.repo,
          localPath: opts.dest,
          fileId: opts.fileId || '',
          drivePath: opts.drivePath || '',
        }),
      );
    } finally {
      if (!driveService) drive.shutdown();
    }
  }

  if (sub === 'watch') {
    if (!opts.repo || !opts.dest || (!opts.drivePath && !opts.fileId)) {
      throw new Error('drive watch requires --repo <repo>, (--path <drivePath> | --file-id <id>), and --dest <relPath>.');
    }
    const bridged = await tryLocalBridgeRequest(localBase, '/bridge/colab/jobs', {
      method: 'POST',
      body: {
        action: 'watch',
        repo: opts.repo,
        drivePath: opts.drivePath || '',
        fileId: opts.fileId || '',
        localPath: opts.dest,
        notebookUrl: opts.notebookUrl || '',
        cycleId: opts.cycleId || '',
        onlyNewer: Boolean(opts.onlyNewer),
      },
    });
    if (bridged) {
      if (!bridged.ok) throw new Error(bridged.json?.message || `Bridge watch failed (HTTP ${bridged.status})`);
      return emitResult(bridged.json);
    }
    const drive = driveService || createDriveService({ dataDir, config });
    try {
      const job = drive.watchColabJob({
        repo: opts.repo,
        drivePath: opts.drivePath || '',
        fileId: opts.fileId || '',
        localPath: opts.dest,
        notebookUrl: opts.notebookUrl || '',
        cycleId: opts.cycleId || '',
        onlyNewer: Boolean(opts.onlyNewer),
      });
      return emitResult({ ok: true, job });
    } finally {
      if (!driveService) drive.shutdown();
    }
  }

  if (sub === 'jobs') {
    const bridged = await tryLocalBridgeRequest(localBase, '/bridge/colab/jobs');
    if (bridged?.ok) return emitResult(bridged.json);
    const drive = driveService || createDriveService({ dataDir, config });
    try {
      const jobs = drive.listColabJobs();
      return emitResult({ ok: true, count: jobs.length, jobs });
    } finally {
      if (!driveService) drive.shutdown();
    }
  }

  if (sub === 'cancel') {
    if (!opts.jobId) throw new Error('drive cancel requires --job-id <id>.');
    const bridged = await tryLocalBridgeRequest(localBase, '/bridge/colab/jobs', {
      method: 'POST',
      body: { action: 'cancel', jobId: opts.jobId },
    });
    if (bridged) {
      if (!bridged.ok) throw new Error(bridged.json?.message || `Bridge cancel failed (HTTP ${bridged.status})`);
      return emitResult(bridged.json);
    }
    const drive = driveService || createDriveService({ dataDir, config });
    try {
      const job = drive.cancelColabJob(opts.jobId);
      return emitResult({ ok: true, job });
    } finally {
      if (!driveService) drive.shutdown();
    }
  }

  throw new Error(`Unknown drive subcommand: "${sub}". Use status, auth, list, upload, download, watch, jobs, or cancel.`);
}

export async function runNb3Cli(opts = {}, { dataDir = getOrchestratorDataDir(), nb3Service = null } = {}) {
  const sub = String(opts.nb3Subcommand || 'status').trim().toLowerCase();
  if (sub === 'help') {
    printHelp();
    return { ok: true };
  }
  const config = loadConfig(opts.allowedRepos ? { allowedRepos: opts.allowedRepos } : {});
  const store = new OrchestratorStore(dataDir);
  const localBase = nb3Service ? null : getLocalRunningBridgeBaseUrl(store.serverPath);

  const emitResult = (res) => {
    console.log(JSON.stringify(res, null, 2));
    return res;
  };

  if (sub === 'status') {
    const bridged = await tryLocalBridgeRequest(localBase, '/bridge/nb3/status');
    if (bridged?.ok) return emitResult(bridged.json);
    const nb3 = nb3Service || createNb3QueueService({ dataDir, config, getAllowedRepos: () => resolveLiveAllowedRepos(config) });
    return emitResult({ ok: true, ...nb3.getStatus() });
  }

  if (sub === 'list') {
    const params = new URLSearchParams();
    if (opts.batchId) params.set('batchId', opts.batchId);
    if (opts.statusFilter) params.set('status', opts.statusFilter);
    if (opts.repo) params.set('repo', opts.repo);
    if (opts.limit) params.set('limit', String(opts.limit));
    const qs = params.toString() ? `?${params.toString()}` : '';
    const bridged = await tryLocalBridgeRequest(localBase, `/bridge/nb3/items${qs}`);
    if (bridged?.ok) return emitResult(bridged.json);
    const nb3 = nb3Service || createNb3QueueService({ dataDir, config, getAllowedRepos: () => resolveLiveAllowedRepos(config) });
    const items = nb3.listItems({
      batchId: opts.batchId || '',
      status: opts.statusFilter || '',
      repo: opts.repo || '',
      limit: opts.limit || 100,
    });
    return emitResult({ ok: true, count: items.length, items });
  }

  if (sub === 'add') {
    if (!opts.inputPath || !opts.prompt) {
      throw new Error('nb3 add requires --input <relPath> and --prompt <text>.');
    }
    const notifyOn = String(opts.notifyOn || 'batch').trim().toLowerCase();
    const payload = {
      repo: opts.repo || '',
      inputPath: opts.inputPath,
      destPath: opts.destPath || '',
      destDir: opts.destDir || '',
      prompt: opts.prompt,
      aspectRatio: opts.aspectRatio || 'auto',
      resolution: opts.resolution || 'highest',
      model: opts.model || 'gemini-helium-low',
      mode: opts.mode || 'generic',
      priority: opts.priority,
      batchId: opts.batchId || '',
      label: opts.label || '',
      delivery: {
        ...(opts.destDir ? { destDir: opts.destDir } : {}),
        onItemComplete: notifyOn === 'item' || notifyOn === 'both',
        onBatchComplete: notifyOn === 'batch' || notifyOn === 'both',
      },
      sourceSession: {
        conversationId: opts.sourceConversationId || null,
        tabLabel: opts.sourceTabLabel || null,
        wakeMode: opts.wakeMode || undefined,
      },
    };
    const bridged = await tryLocalBridgeRequest(localBase, '/bridge/nb3/enqueue', {
      method: 'POST',
      body: payload,
    });
    if (bridged) {
      if (!bridged.ok) throw new Error(bridged.json?.message || `Bridge nb3 enqueue failed (HTTP ${bridged.status})`);
      return emitResult(bridged.json);
    }
    const nb3 = nb3Service || createNb3QueueService({ dataDir, config, getAllowedRepos: () => resolveLiveAllowedRepos(config) });
    return emitResult(nb3.enqueue(payload));
  }

  const actionMap = {
    remove: 'remove',
    cancel: 'cancel',
    reorder: 'reorder',
    pause: 'pause',
    resume: 'resume',
    retry: 'retry',
    'set-concurrency': 'set_concurrency',
    'import-legacy': 'import_legacy',
    'supersede-legacy': 'supersede_legacy',
  };
  if (Object.hasOwn(actionMap, sub)) {
    const body = {
      action: actionMap[sub],
      itemId: opts.itemId || '',
      batchId: opts.batchId || '',
      newIndex: opts.newIndex,
      direction: opts.direction || '',
      concurrency: opts.concurrency,
      reason: opts.reason || '',
      confirm: Boolean(opts.confirm),
      legacyDir: opts.legacyDir || '',
    };
    const bridged = await tryLocalBridgeRequest(localBase, '/bridge/nb3/control', {
      method: 'POST',
      body,
    });
    if (bridged) {
      if (!bridged.ok) throw new Error(bridged.json?.message || `Bridge nb3 control failed (HTTP ${bridged.status})`);
      return emitResult(bridged.json);
    }
    const nb3 = nb3Service || createNb3QueueService({ dataDir, config, getAllowedRepos: () => resolveLiveAllowedRepos(config) });
    return emitResult(await nb3.control(body));
  }

  throw new Error(
    `Unknown nb3 subcommand: "${sub}". Use status, list, add, remove, cancel, reorder, pause, resume, retry, import-legacy, or supersede-legacy.`,
  );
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
  } else if (cmd === 'drive') {
    runDriveCli(opts).catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
  } else if (cmd === 'nb3') {
    runNb3Cli(opts).catch((err) => {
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
