import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { loadConfig, normalizeWaitMode, resolveLiveCycleDefaults } from '../src/config.mjs';
import { buildFixPrompt, hasActiveExternalWorkForCycle, LoopExecutor } from '../src/executor.mjs';
import { createOrchestratorHttpServer } from '../src/http_server.mjs';
import { evaluatePhaseQualityGate, PlanQueueService } from '../src/plan_queue.mjs';
import { OrchestratorStore, TERMINAL_STATUSES } from '../src/store.mjs';

function makeTempDir(prefix = 'agy-dpq-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRemoveTempDir(dir) {
  if (!dir) return;
  let tmpRoot;
  try {
    tmpRoot = fs.realpathSync(os.tmpdir());
  } catch {
    tmpRoot = path.resolve(os.tmpdir());
  }
  let resolved;
  try {
    resolved = fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
  } catch {
    resolved = path.resolve(dir);
  }
  const rel = path.relative(tmpRoot, resolved);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refusing to remove directory outside os.tmpdir(): ${resolved}`);
  }
  try {
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY')) {
      return;
    }
    throw err;
  }
}

async function closeHttpServer(server) {
  if (!server) return;
  if (!server.listening) {
    // Still invoke close() so wrappers (e.g. createOrchestratorHttpServer) run cleanupBridgeEvents()
    if (typeof server.close === 'function') {
      try {
        server.close(() => {});
      } catch {
        // ignore unstarted server close errors
      }
    }
    return;
  }
  await new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections?.();
  });
}

async function waitUntil(predicate, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(predicate());
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
}

function writeTranscript(brainDir, convId, lines, fileName = 'transcript.jsonl') {
  const logsDir = path.join(brainDir, String(convId), '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, fileName),
    lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n',
    'utf8',
  );
}

function appendTranscript(brainDir, convId, obj, fileName = 'transcript.jsonl') {
  const logsDir = path.join(brainDir, String(convId), '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.appendFileSync(path.join(logsDir, fileName), JSON.stringify(obj) + '\n', 'utf8');
}

function loadExtensionLogic() {
  const src = fs.readFileSync(path.resolve('extension/logic.js'), 'utf8');
  const sandbox = { globalThis: {} };
  sandbox.self = sandbox.globalThis;
  vm.runInNewContext(src, sandbox);
  return sandbox.globalThis.AgyBridgeLogic;
}

async function httpJson(url, { method = 'GET', body = null, headers = {} } = {}) {
  const resp = await fetch(url, {
    method,
    headers: {
      'X-Agy-Bridge-Client': 'agy-tauri-app',
      ...(body !== null ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      ...headers,
    },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const json = await resp.json().catch(() => null);
  return { status: resp.status, ok: resp.ok, json };
}

test('1. loadConfig & resolveLiveCycleDefaults: unbounded timeout defaults, explicit overrides, stallWarnSec, defaultWaitMode', () => {
  const tmp = makeTempDir('dpq-cfg-');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });

  const prevEnv = {
    IDLE: process.env.AGY_ORCHESTRATOR_IDLE_TIMEOUT_SEC,
    PRINT: process.env.AGY_ORCHESTRATOR_PRINT_TIMEOUT_SEC,
    WALL: process.env.AGY_ORCHESTRATOR_MAX_WALL_TIMEOUT_SEC,
    STALL: process.env.AGY_ORCHESTRATOR_STALL_WARN_SEC,
    WAIT: process.env.AGY_ORCHESTRATOR_WAIT_MODE,
  };
  delete process.env.AGY_ORCHESTRATOR_IDLE_TIMEOUT_SEC;
  delete process.env.AGY_ORCHESTRATOR_PRINT_TIMEOUT_SEC;
  delete process.env.AGY_ORCHESTRATOR_MAX_WALL_TIMEOUT_SEC;
  delete process.env.AGY_ORCHESTRATOR_STALL_WARN_SEC;
  delete process.env.AGY_ORCHESTRATOR_WAIT_MODE;

  try {
    // Unset defaults: unbounded wall & idle, 24h CLI fallback, 900s stall warn, detached wait mode
    const defCfg = loadConfig({ allowedRepos: [repo], ignoreConfigFile: true, ignoreLsBridge: true });
    assert.equal(defCfg.maxWallTimeoutSec, 0);
    assert.equal(defCfg.idleTimeoutSec, 0);
    assert.equal(defCfg.printTimeoutSec, 86_400);
    assert.equal(defCfg.stallWarnSec, 900);
    assert.equal(defCfg.defaultWaitMode, 'detached');
    assert.equal(resolveLiveCycleDefaults(defCfg).defaultWaitMode, 'detached');

    // Explicit <= 0 disables wall, idle, and stallWarn
    const zeroCfg = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      maxWallTimeoutSec: 0,
      idleTimeoutSec: 0,
      stallWarnSec: 0,
    });
    assert.equal(zeroCfg.maxWallTimeoutSec, 0);
    assert.equal(zeroCfg.idleTimeoutSec, 0);
    assert.equal(zeroCfg.printTimeoutSec, 86_400);
    assert.equal(zeroCfg.stallWarnSec, 0);

    // Explicit positive overrides (fast test values) honored with exact clamping
    const testCfg = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      printTimeoutSec: 0.25,
      maxWallTimeoutSec: 0.9,
      stallWarnSec: 0.15,
      defaultWaitMode: 'blocking',
    });
    assert.equal(testCfg.idleTimeoutSec, 0.25);
    assert.equal(testCfg.printTimeoutSec, 0.25);
    assert.equal(testCfg.maxWallTimeoutSec, 0.9);
    assert.equal(testCfg.stallWarnSec, 0.15);
    assert.equal(testCfg.defaultWaitMode, 'blocking');
    assert.equal(resolveLiveCycleDefaults(testCfg).defaultWaitMode, 'blocking');

    // Env variables use non-override clamping (>= 30s)
    process.env.AGY_ORCHESTRATOR_IDLE_TIMEOUT_SEC = '10';
    process.env.AGY_ORCHESTRATOR_MAX_WALL_TIMEOUT_SEC = '20';
    process.env.AGY_ORCHESTRATOR_STALL_WARN_SEC = '15';
    process.env.AGY_ORCHESTRATOR_WAIT_MODE = 'blocking';
    const envCfg = loadConfig({ allowedRepos: [repo], ignoreConfigFile: true, ignoreLsBridge: true });
    assert.equal(envCfg.idleTimeoutSec, 30);
    assert.equal(envCfg.printTimeoutSec, 30);
    assert.equal(envCfg.maxWallTimeoutSec, 30);
    assert.equal(envCfg.stallWarnSec, 30);
    assert.equal(envCfg.defaultWaitMode, 'blocking');

    // Non-override maxWall without idleTimeout also clamps to >= 30s, and empty string override does not bypass floor
    delete process.env.AGY_ORCHESTRATOR_IDLE_TIMEOUT_SEC;
    process.env.AGY_ORCHESTRATOR_MAX_WALL_TIMEOUT_SEC = '5';
    const envWallOnly = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      stallWarnSec: '',
    });
    assert.equal(envWallOnly.idleTimeoutSec, 0);
    assert.equal(envWallOnly.maxWallTimeoutSec, 30);
    assert.equal(envWallOnly.stallWarnSec, 30);

    assert.equal(normalizeWaitMode('DETACHED'), 'detached');
    assert.equal(normalizeWaitMode('blocking'), 'blocking');
    assert.equal(normalizeWaitMode('invalid', 'detached'), 'detached');
  } finally {
    for (const [k, envKey] of [
      ['IDLE', 'AGY_ORCHESTRATOR_IDLE_TIMEOUT_SEC'],
      ['PRINT', 'AGY_ORCHESTRATOR_PRINT_TIMEOUT_SEC'],
      ['WALL', 'AGY_ORCHESTRATOR_MAX_WALL_TIMEOUT_SEC'],
      ['STALL', 'AGY_ORCHESTRATOR_STALL_WARN_SEC'],
      ['WAIT', 'AGY_ORCHESTRATOR_WAIT_MODE'],
    ]) {
      if (prevEnv[k] === undefined) delete process.env[envKey];
      else process.env[envKey] = prevEnv[k];
    }
    safeRemoveTempDir(tmp);
  }
});

test('2. Unbounded execution, transient poll error recovery, multi-signal liveness (transcript_full, Colab, NB3), and non-destructive soft stall warning', async () => {
  const tmp = makeTempDir('dpq-liveness-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  const convStates = new Map();
  const cancelCalls = [];
  let seq = 1;

  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      const id = `conv_live_${seq++}`;
      const promptText = body?.prompt?.[0]?.text || '';
      const mode = promptText.includes('SOFT_STALL')
        ? 'soft_stall'
        : promptText.includes('COLAB_WAIT')
          ? 'colab_wait'
          : 'nb3_wait';
      convStates.set(id, { id, runState: 'RUN_STATE_RUNNING', polls: 0, mode });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } } }));
      return;
    }

    if (req.url === '/product.v1.ConversationService/GetConversation') {
      const st = convStates.get(body.conversationId);
      st.polls += 1;

      // Inject 2 transient 500 poll errors in soft_stall mode to verify catch(err) does NOT treat 0 timeout as immediate timeout
      if (st.mode === 'soft_stall' && (st.polls === 1 || st.polls === 2)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'transient_backend_glitch' }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id: st.id, state: { runState: st.runState } } }));
      return;
    }

    if (req.url === '/product.v1.ConversationService/CancelCascadeInvocation') {
      cancelCalls.push(body.conversationId);
      const st = convStates.get(body.conversationId);
      if (st) st.runState = 'RUN_STATE_IDLE';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    res.writeHead(404);
    res.end('{}');
  });

  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${mockLs.address().port}`;
  const executorsToShutdown = [];

  try {
    // 2A. Unbounded timeouts (0) + transient 500s + soft stall warning + transcript_full.jsonl reset
    const cfgUnbounded = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      executionBackend: 'conversation',
      lsAddress: lsAddr,
      csrfToken: 'tok',
      brainDir,
      pollIntervalMs: 40,
      maxWallTimeoutSec: 0,
      idleTimeoutSec: 0,
      stallWarnSec: 0.12,
      enablePreFlightPack: false,
      autoAnalise: false,
      autoEvidenceGate: false,
    });
    const store = new OrchestratorStore(dataDir);
    const stallEvents = [];
    store.addEventListener((ev) => {
      if (ev.type === 'cycle_stall_warning') stallEvents.push(ev.data);
    });
    const executor = new LoopExecutor({ store, config: cfgUnbounded });
    executorsToShutdown.push(executor);

    const cyc = store.createCycle({
      title: 'Soft stall unbounded check',
      repo,
      plan: 'SOFT_STALL',
      executorModel: 'gemini-4-hydrogen-high',
      autoAnalise: false,
      enforceEvidenceGate: false,
    });
    executor.startImplementation(cyc.id);

    // Wait enough time for 2 transient 500s + >120ms quiet time to emit exactly one stall warning
    assert.equal(
      await waitUntil(() => stallEvents.length >= 1, 4000),
      true,
      'Timed out waiting for initial cycle_stall_warning event',
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(cancelCalls.length, 0, 'Soft stall notice must NEVER call CancelCascadeInvocation');
    assert.equal(stallEvents.length, 1, 'Should emit exactly one cycle_stall_warning while quiet');
    assert.equal(stallEvents[0].cycleId, cyc.id);
    const midCycle = store.getCycle(cyc.id);
    assert.equal(midCycle.status, 'executing', 'Cycle must stay executing after soft stall notice');
    assert.ok(
      midCycle.rounds[0].liveSteps.some((s) => /Stall notice:/i.test(s) && /left running without timeout/i.test(s)),
      'Live step should record non-destructive stall notice',
    );

    // Grow transcript_full.jsonl -> resets stallWarned -> another quiet window emits second warning
    const convId = midCycle.conversationId;
    appendTranscript(brainDir, convId, { type: 'TOOL_OUTPUT', text: 'raw full log progress' }, 'transcript_full.jsonl');
    assert.equal(
      await waitUntil(() => stallEvents.length >= 2, 4000),
      true,
      'Timed out waiting for second cycle_stall_warning after transcript_full growth',
    );
    assert.equal(stallEvents.length, 2, 'Activity on transcript_full.jsonl must reset stallWarned');
    assert.equal(cancelCalls.length, 0);

    // Complete cleanly
    writeTranscript(brainDir, convId, [{ type: 'PLANNER_RESPONSE', text: 'Completed unbounded task cleanly.' }]);
    convStates.get(convId).runState = 'RUN_STATE_IDLE';
    const done = await executor.waitForCycle(cyc.id, 4);
    assert.equal(done.status, 'awaiting_review');
    assert.equal(cancelCalls.length, 0);

    // 2B. External work detection: Colab watching job & NB3 running item suppress idle timeout
    const colabPath = path.join(dataDir, 'gdrive-colab-jobs.json');
    fs.writeFileSync(
      colabPath,
      JSON.stringify({
        version: 1,
        jobs: [{ id: 'colab_1', repoPath: repo, repoName: 'repo', status: 'watching', cycleId: 'other' }],
      }),
      'utf8',
    );
    assert.equal(hasActiveExternalWorkForCycle({ id: 'c_x', repo, repoName: 'repo' }, 'conv_x', dataDir), true);
    fs.unlinkSync(colabPath);

    const nb3Path = path.join(dataDir, 'nb3-queue.json');
    fs.writeFileSync(
      nb3Path,
      JSON.stringify({
        version: 1,
        items: [{ id: 'nb3_1', repo: 'other', repoPath: '/elsewhere', status: 'running', sourceSession: { conversationId: 'conv_match_1' } }],
      }),
      'utf8',
    );
    assert.equal(hasActiveExternalWorkForCycle({ id: 'c_x', repo, repoName: 'repo' }, 'conv_match_1', dataDir), true);
    assert.equal(hasActiveExternalWorkForCycle({ id: 'c_x', repo, repoName: 'repo' }, 'conv_other', dataDir), false);

    // Verify idleTimeoutSec is suppressed while Colab job is watching
    fs.unlinkSync(nb3Path);
    fs.writeFileSync(
      colabPath,
      JSON.stringify({
        version: 1,
        jobs: [{ id: 'colab_2', repoPath: repo, repoName: 'repo', status: 'watching' }],
      }),
      'utf8',
    );
    const cfgTightIdle = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      executionBackend: 'conversation',
      lsAddress: lsAddr,
      csrfToken: 'tok',
      brainDir,
      pollIntervalMs: 40,
      idleTimeoutSec: 0.16,
      maxWallTimeoutSec: 0,
      stallWarnSec: 0.1,
      enablePreFlightPack: false,
      autoAnalise: false,
      autoEvidenceGate: false,
    });
    const execTight = new LoopExecutor({ store, config: cfgTightIdle });
    executorsToShutdown.push(execTight);
    const cColab = store.createCycle({
      title: 'Colab watch wait',
      repo,
      plan: 'COLAB_WAIT',
      executorModel: 'gemini-4-hydrogen-high',
      autoAnalise: false,
      enforceEvidenceGate: false,
    });
    execTight.startImplementation(cColab.id);
    assert.equal(
      await waitUntil(() => Boolean(store.getCycle(cColab.id)?.conversationId), 4000),
      true,
      'Timed out waiting for Colab test cycle conversationId',
    );
    await new Promise((r) => setTimeout(r, 300));
    const colabConvId = store.getCycle(cColab.id).conversationId;
    assert.equal(store.getCycle(cColab.id).status, 'executing', 'Active Colab watch job must prevent idle timeout');
    assert.equal(cancelCalls.length, 0);
    writeTranscript(brainDir, colabConvId, [{ type: 'PLANNER_RESPONSE', text: 'Colab archive ingested.' }]);
    convStates.get(colabConvId).runState = 'RUN_STATE_IDLE';
    const colabDone = await execTight.waitForCycle(cColab.id, 4);
    assert.equal(colabDone.status, 'awaiting_review');
  } finally {
    for (const ex of executorsToShutdown) {
      try {
        ex.shutdown();
      } catch {
        // ignore cleanup errors
      }
    }
    await closeHttpServer(mockLs);
    safeRemoveTempDir(tmp);
  }
});

test('3. buildFixPrompt (!isResume) injects bounded Previous Round Worker Summary', () => {
  const hugeSummary = 'DONE_PART_1: Implemented core parser.\n' + 'X'.repeat(8000) + '\nREMAINING_TAIL';
  const cycle = {
    id: 'cyc_fix_1',
    title: 'Fix prompt summary check',
    repo: 'C:\\src\\demo',
    repoName: 'demo',
    executorModel: 'gemini-4-hydrogen-high',
    iteration: 1,
    maxIterations: 3,
    plan: '1. Build parser\n2. Add tests\n3. Wire CLI',
    rounds: [
      {
        iteration: 1,
        response: hugeSummary,
        diffStat: ' src/parser.mjs | 42 +++++\n 1 file changed',
      },
    ],
  };
  const review = {
    verdict: 'changes_requested',
    summary: 'Add missing edge-case test',
    feedback: 'Handle empty input safely.',
  };

  const prompt = buildFixPrompt(cycle, review, false, { enableRepoBrain: false, autoAnalise: false });
  assert.match(prompt, /Previous Round Worker Summary:/);
  assert.match(prompt, /DONE_PART_1: Implemented core parser\./);
  assert.match(prompt, /worker summary truncated/);
  assert.match(prompt, /Original Plan:/);
  assert.match(prompt, /Previous Round Diff Stat:/);
  assert.ok(prompt.length <= 24_000, `Prompt exceeded MAX_PROMPT_CHARS: ${prompt.length}`);
});

test('4. Decoupled Fire-and-Yield MCP wait_mode (detached default vs blocking) across start_cycle, start_cycles_batch, and submit_review', async () => {
  const tmp = makeTempDir('dpq-mcp-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  let seq = 1;
  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      const id = `conv_wm_${seq++}`;
      writeTranscript(brainDir, id, [{ type: 'PLANNER_RESPONSE', text: 'Done round.' }]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } } }));
      return;
    }
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${mockLs.address().port}`;

  const config = loadConfig({
    allowedRepos: [repo],
    ignoreConfigFile: true,
    ignoreLsBridge: true,
    executionBackend: 'conversation',
    lsAddress: lsAddr,
    csrfToken: 'tok',
    brainDir,
    pollIntervalMs: 30,
    autoAnalise: false,
    autoEvidenceGate: false,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const srv = createOrchestratorHttpServer({ config, store, executor });

  try {
    // start_cycle default detached
    const sDet = (
      await srv.mcp.callTool('start_cycle', {
        title: 'Detached task',
        repo: 'repo',
        plan: 'Do detached work',
        run_analise: false,
        enforce_evidence_gate: false,
      })
    ).structuredContent;
    assert.equal(sDet.wait_mode, 'detached');
    assert.match(sDet.next_action, /DETACHED FIRE-AND-YIELD MODE/i);
    assert.match(sDet.next_action, new RegExp(sDet.cycle_id));
    await executor.waitForCycle(sDet.cycle_id, 4);

    // submit_review(changes_requested) default detached
    const revDet = (
      await srv.mcp.callTool('submit_review', {
        cycle_id: sDet.cycle_id,
        verdict: 'changes_requested',
        feedback: 'Please polish edge case',
      })
    ).structuredContent;
    assert.equal(revDet.wait_mode, 'detached');
    assert.equal(revDet.fix_dispatched, true);
    assert.match(revDet.next_action, /DETACHED FIRE-AND-YIELD MODE/i);
    await executor.waitForCycle(sDet.cycle_id, 4);

    // submit_review(changes_requested) explicit blocking
    const revBlk = (
      await srv.mcp.callTool('submit_review', {
        cycle_id: sDet.cycle_id,
        verdict: 'changes_requested',
        feedback: 'Second polish',
        wait_mode: 'blocking',
      })
    ).structuredContent;
    assert.equal(revBlk.wait_mode, 'blocking');
    assert.match(revBlk.next_action, /Call poll_cycle/i);
    await executor.waitForCycle(sDet.cycle_id, 4);

    await srv.mcp.callTool('submit_review', { cycle_id: sDet.cycle_id, verdict: 'approved' });

    // start_cycle explicit blocking
    const sBlk = (
      await srv.mcp.callTool('start_cycle', {
        title: 'Blocking task',
        repo: 'repo',
        plan: 'Do blocking work',
        wait_mode: 'blocking',
        run_analise: false,
        enforce_evidence_gate: false,
      })
    ).structuredContent;
    assert.equal(sBlk.wait_mode, 'blocking');
    assert.match(sBlk.next_action, /Call poll_cycle\(cycle_id, wait_seconds=90\)/i);
    await executor.waitForCycle(sBlk.cycle_id, 4);
    await srv.mcp.callTool('submit_review', { cycle_id: sBlk.cycle_id, verdict: 'approved' });

    // start_cycles_batch default detached
    const batchDet = (
      await srv.mcp.callTool('start_cycles_batch', {
        repo: 'repo',
        tasks: [
          { title: 'WT A', plan: 'Task A', run_analise: false, enforce_evidence_gate: false },
          { title: 'WT B', plan: 'Task B', run_analise: false, enforce_evidence_gate: false },
        ],
      })
    ).structuredContent;
    assert.equal(batchDet.wait_mode, 'detached');
    assert.match(batchDet.next_action, /DETACHED FIRE-AND-YIELD MODE/i);
    for (const c of batchDet.cycles) {
      await executor.waitForCycle(c.cycle_id, 4);
    }
  } finally {
    try {
      executor.shutdown();
    } catch {
      // ignore cleanup errors
    }
    await closeHttpServer(srv.server);
    await closeHttpServer(mockLs);
    safeRemoveTempDir(tmp);
  }
});

test('5. Autonomous PlanQueueService: multi-phase auto-advance, queued store protection, stop_for_review, submit_review resume, final review, auto-clean, blocking on failure/gate gap, and /bridge/plan-queues', async () => {
  const tmp = makeTempDir('dpq-queue-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  let seq = 1;
  const convMeta = new Map();
  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      const id = `conv_pq_${seq++}`;
      const prompt = body?.prompt?.[0]?.text || '';
      const failNow = prompt.includes('FORCE_FAIL');
      convMeta.set(id, { failNow });
      if (!failNow) {
        writeTranscript(brainDir, id, [
          { type: 'PLANNER_RESPONSE', text: 'Phase done. Verification: node --test passed.' },
        ]);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } } }));
      return;
    }

    if (req.url === '/product.v1.ConversationService/GetConversation') {
      const meta = convMeta.get(body.conversationId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (meta?.failNow) {
        res.end(
          JSON.stringify({
            conversation: {
              id: body.conversationId,
              state: { runState: 'RUN_STATE_IDLE', error: { message: 'Simulated build error' } },
            },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            conversation: { id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } },
          }),
        );
      }
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${mockLs.address().port}`;

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
    executionBackend: 'conversation',
    lsAddress: lsAddr,
    csrfToken: 'tok',
    brainDir,
    pollIntervalMs: 30,
    autoAnalise: false,
    autoEvidenceGate: false,
    autoCleanCompleted: true,
    autoCleanPolicy: 'immediate',
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const srv = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    // 5A. 3-phase queue: Phase 1 auto-advances -> Phase 2 stops for review -> Carbon approves -> Phase 3 executes -> awaiting final review -> Carbon approves -> completed + pruned
    const enq = (
      await srv.mcp.callTool('plan_queue', {
        action: 'enqueue',
        repo: 'repo',
        title: '3-Phase Refactor',
        phases: [
          { title: 'Phase 1: Foundation', plan: 'Build foundation', run_analise: false, enforce_evidence_gate: false },
          {
            title: 'Phase 2: Midpoint Checkpoint',
            plan: 'Wire midpoint',
            run_analise: false,
            enforce_evidence_gate: false,
            stop_for_review: true,
          },
          { title: 'Phase 3: Final Polish', plan: 'Finish polish', run_analise: false, enforce_evidence_gate: false },
        ],
      })
    ).structuredContent;

    assert.equal(enq.ok, true);
    assert.equal(enq.wait_mode, 'detached');
    assert.equal(enq.cycle_ids.length, 3);
    assert.equal(enq.active_cycle_id, enq.cycle_ids[0]);
    assert.equal(TERMINAL_STATUSES.has('queued'), false);

    const [p1Id, p2Id, p3Id] = enq.cycle_ids;
    // Wait until Phase 2 reaches awaiting_review (Phase 1 auto-approved and Phase 2 ran and paused_for_review!)
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const q = srv.planQueueService.getQueue(enq.queue_id);
      if (q?.status === 'paused_for_review' && q?.awaitingCycleId === p2Id) break;
      await new Promise((r) => setTimeout(r, 35));
    }
    const qMid = srv.planQueueService.getQueue(enq.queue_id);
    assert.equal(qMid.status, 'paused_for_review');
    assert.equal(qMid.awaitingCycleId, p2Id);
    assert.equal(store.getCycle(p1Id)?.status, 'approved', 'Phase 1 must be auto-approved');
    assert.equal(store.getCycle(p2Id)?.status, 'awaiting_review', 'Phase 2 must hold at awaiting_review');
    assert.equal(store.getCycle(p3Id)?.status, 'queued', 'Phase 3 must remain queued');

    // Verify pruneCompletedCycles does NOT prune intermediate approved Phase 1 while Phase 2/3 are non-terminal!
    const pruneMid = store.pruneCompletedCycles({ policy: 'immediate', approvedCycleId: p1Id });
    assert.equal(pruneMid.removed, 0, 'Intermediate approved phase must be protected from pruning while queue is active');
    assert.ok(store.getCycle(p1Id), 'Phase 1 must still be inspectable for final review');

    // Verify /bridge/status exposes planQueues and planQueueId metadata on activeCycles
    const stMid = await httpJson(`${baseUrl}/bridge/status`);
    assert.equal(stMid.status, 200);
    assert.ok(Array.isArray(stMid.json.planQueues) && stMid.json.planQueues.length >= 1);
    const activeP2 = stMid.json.activeCycles.find((c) => c.id === p2Id);
    assert.equal(activeP2?.planQueueId, enq.queue_id);
    assert.equal(activeP2?.planQueueIndex, 1);
    assert.equal(activeP2?.planQueueTotal, 3);

    // Carbon approves Phase 2 via submit_review -> Phase 3 auto-launches!
    const revP2 = (
      await srv.mcp.callTool('submit_review', {
        cycle_id: p2Id,
        verdict: 'approved',
        summary: 'Midpoint looks great',
      })
    ).structuredContent;
    assert.equal(revP2.plan_queue_id, enq.queue_id);
    assert.equal(revP2.plan_queue_next_cycle_id, p3Id);
    assert.equal(revP2.plan_queue_next_phase_index, 2);
    assert.match(revP2.next_action, /DETACHED FIRE-AND-YIELD MODE/i);
    assert.ok(store.getCycle(p1Id), 'Phase 1 still protected while Phase 3 runs');
    assert.ok(store.getCycle(p2Id), 'Phase 2 still protected while Phase 3 runs');

    // Wait for final Phase 3 to finish -> queue enters awaiting_review (must NOT auto-approve final phase)
    const deadlineFinal = Date.now() + 5000;
    while (Date.now() < deadlineFinal) {
      const q = srv.planQueueService.getQueue(enq.queue_id);
      if (q?.status === 'awaiting_review' && q?.awaitingCycleId === p3Id) break;
      await new Promise((r) => setTimeout(r, 35));
    }
    const qFinal = srv.planQueueService.getQueue(enq.queue_id);
    assert.equal(qFinal.status, 'awaiting_review');
    assert.equal(store.getCycle(p3Id)?.status, 'awaiting_review');

    // Carbon approves final Phase 3 -> queue completes AND all 3 approved phases are now auto-cleaned!
    const revP3 = (
      await srv.mcp.callTool('submit_review', {
        cycle_id: p3Id,
        verdict: 'approved',
        summary: 'All 3 phases approved',
      })
    ).structuredContent;
    assert.equal(revP3.status, 'approved');
    assert.equal(srv.planQueueService.getQueue(enq.queue_id)?.status, 'completed');
    assert.equal(store.getCycle(p1Id), null, 'All phases should prune cleanly once entire queue is terminal');
    assert.equal(store.getCycle(p2Id), null);
    assert.equal(store.getCycle(p3Id), null);

    // 5B. Real FORCE_FAIL via mockLs blocks queue, protects failed blocker from pruning, and leaves failed cycle for wakeup
    const enqFail = await httpJson(`${baseUrl}/bridge/plan-queues`, {
      method: 'POST',
      body: {
        action: 'enqueue',
        repo: 'repo',
        title: 'Failure Blocking Queue',
        phases: [
          { title: 'Phase 1 Fail', plan: 'FORCE_FAIL', run_analise: false, enforce_evidence_gate: false },
          { title: 'Phase 2 Queued', plan: 'Should not start', run_analise: false, enforce_evidence_gate: false },
        ],
      },
    });
    assert.equal(enqFail.status, 200);
    const [f1, f2] = enqFail.json.cycle_ids;

    const deadlineFail = Date.now() + 5000;
    while (Date.now() < deadlineFail) {
      const q = srv.planQueueService.getQueue(enqFail.json.queue_id);
      if (q?.status === 'blocked') break;
      await new Promise((r) => setTimeout(r, 35));
    }
    const qBlocked = srv.planQueueService.getQueue(enqFail.json.queue_id);
    assert.equal(qBlocked.status, 'blocked');
    assert.equal(qBlocked.blockerCycleId, f1);
    assert.equal(qBlocked.blockerReason, 'cycle_failed');
    assert.equal(store.getCycle(f1)?.status, 'failed');
    assert.match(store.getCycle(f1)?.rounds?.[0]?.error || '', /Simulated build error/);
    assert.equal(store.getCycle(f2)?.status, 'queued');

    // pruneCompletedCycles must also protect failed blocker sibling phases while another sibling in the same queue is still queued
    const sameRepoApproved = {
      id: 'cyc_unrelated_approved',
      title: 'Unrelated ok',
      repo,
      repoName: 'repo',
      executorModel: 'gemini-4-hydrogen-high',
      status: 'approved',
      iteration: 1,
      maxIterations: 3,
      rounds: [],
      createdAt: new Date(Date.now() + 1000).toISOString(),
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    };
    store.state.cycles.unshift(sameRepoApproved);
    store._persist();
    store.pruneCompletedCycles({ policy: 'immediate', approvedCycleId: sameRepoApproved.id });
    assert.equal(store.getCycle(f2)?.status, 'queued');
    assert.ok(store.getCycle(f1), 'Failed blocker phase of an active Plan Queue must not be pruned while sibling is queued');

    // GET /bridge/plan-queues returns persisted queues
    const listed = await httpJson(`${baseUrl}/bridge/plan-queues`);
    assert.equal(listed.status, 200);
    assert.ok(listed.json.queues.some((q) => q.id === enqFail.json.queue_id));

    // Cancel blocked queue via POST /bridge/plan-queues -> marks queued phase stopped
    const cancelled = await httpJson(`${baseUrl}/bridge/plan-queues`, {
      method: 'POST',
      body: { action: 'cancel', queueId: enqFail.json.queue_id },
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.queue.status, 'cancelled');
    assert.equal(store.getCycle(f2)?.status, 'stopped');

    // 5C. Shared managed worktree across all phases of a queue
    const enqWt = await httpJson(`${baseUrl}/bridge/plan-queues`, {
      method: 'POST',
      body: {
        action: 'enqueue',
        repo: 'repo',
        title: 'Shared Worktree Queue',
        useWorktree: true,
        phases: [
          { title: 'WT P1', plan: 'Shared wt step 1', run_analise: false, enforce_evidence_gate: false },
          { title: 'WT P2', plan: 'Shared wt step 2', run_analise: false, enforce_evidence_gate: false },
        ],
      },
    });
    assert.equal(enqWt.status, 200);
    assert.ok(enqWt.json.worktree_path, 'Shared managed worktree should be created');
    const [wt1, wt2] = enqWt.json.cycle_ids;
    assert.equal(store.getCycle(wt1)?.worktreePath, store.getCycle(wt2)?.worktreePath);
    assert.equal(store.getCycle(wt1)?.worktreeBranch, store.getCycle(wt2)?.worktreeBranch);
    await httpJson(`${baseUrl}/bridge/plan-queues`, {
      method: 'POST',
      body: { action: 'cancel', queueId: enqWt.json.queue_id },
    });

    // 5D. Quality gate unit checks (evidence_gate_failed, skipped /analise not_reported_by_master vs empty_diff, findings)
    assert.equal(
      evaluatePhaseQualityGate({ enforceEvidenceGate: true, autoAnalise: false }, { verification: { passed: false } }).passed,
      false,
    );
    assert.equal(
      evaluatePhaseQualityGate(
        { enforceEvidenceGate: false, autoAnalise: true },
        { analise: { ran: false, skippedReason: 'not_reported_by_master' } },
      ).passed,
      false,
      'Skipped /analise (not_reported_by_master) must NEVER silently auto-approve',
    );
    assert.equal(
      evaluatePhaseQualityGate({ enforceEvidenceGate: false, autoAnalise: true }, { analise: null }).passed,
      false,
    );
    assert.equal(
      evaluatePhaseQualityGate(
        { enforceEvidenceGate: false, autoAnalise: true },
        { analise: { ran: false, skippedReason: 'empty_diff' } },
      ).passed,
      true,
    );
    assert.equal(
      evaluatePhaseQualityGate(
        { enforceEvidenceGate: false, autoAnalise: true },
        { analise: { ran: true, verdict: 'changes_requested' } },
      ).passed,
      false,
    );
    assert.equal(
      evaluatePhaseQualityGate(
        { enforceEvidenceGate: true, autoAnalise: true },
        { verification: { passed: true }, analise: { ran: true, verdict: 'fixed' } },
      ).passed,
      true,
    );

    // 5E. Stopping active phase via _handleRoundFinished stops remaining queued sibling phases cleanly
    const pqStopTest = new PlanQueueService({ dataDir, config, store, executor });
    const sC1 = store.createCycle({
      title: 'Stop P1',
      repo,
      plan: 'p1',
      executorModel: 'gemini-4-hydrogen-high',
      planQueueId: 'pq_stop_test',
      planQueueIndex: 0,
      planQueueTotal: 2,
    });
    const sC2 = store.createCycle({
      title: 'Stop P2',
      repo,
      plan: 'p2',
      executorModel: 'gemini-4-hydrogen-high',
      initialStatus: 'queued',
      planQueueId: 'pq_stop_test',
      planQueueIndex: 1,
      planQueueTotal: 2,
    });
    pqStopTest._queues.unshift({
      id: 'pq_stop_test',
      title: 'Stop Test',
      repo,
      baseRepo: repo,
      repoName: 'repo',
      status: 'running',
      autoAdvance: true,
      currentIndex: 0,
      awaitingCycleId: null,
      blockerCycleId: null,
      blockerReason: null,
      pausedAtPhase: null,
      phases: [
        { index: 0, cycleId: sC1.id, title: 'Stop P1', executorModel: sC1.executorModel, stopForReview: false },
        { index: 1, cycleId: sC2.id, title: 'Stop P2', executorModel: sC2.executorModel, stopForReview: false },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    });
    pqStopTest._persist();
    store.setCycleStatus(sC1.id, 'stopped');
    pqStopTest._handleRoundFinished({ cycleId: sC1.id, status: 'stopped' });
    assert.equal(pqStopTest.getQueue('pq_stop_test')?.status, 'stopped');
    assert.equal(store.getCycle(sC2.id)?.status, 'stopped', 'Remaining queued sibling phase must be stopped when active phase stops');

    // 5F. Server restart reconciliation: persisted running queue whose active cycle reconciled to failed becomes blocked
    const rC1 = store.createCycle({
      title: 'Restart P1',
      repo,
      plan: 'p1',
      executorModel: 'gemini-4-hydrogen-high',
      planQueueId: 'pq_restart_test',
      planQueueIndex: 0,
      planQueueTotal: 2,
    });
    const rC2 = store.createCycle({
      title: 'Restart P2',
      repo,
      plan: 'p2',
      executorModel: 'gemini-4-hydrogen-high',
      initialStatus: 'queued',
      planQueueId: 'pq_restart_test',
      planQueueIndex: 1,
      planQueueTotal: 2,
    });
    store.setCycleStatus(rC1.id, 'failed');
    pqStopTest._queues.unshift({
      id: 'pq_restart_test',
      title: 'Restart Test',
      repo,
      baseRepo: repo,
      repoName: 'repo',
      status: 'running',
      autoAdvance: true,
      currentIndex: 0,
      awaitingCycleId: null,
      blockerCycleId: null,
      blockerReason: null,
      pausedAtPhase: null,
      phases: [
        { index: 0, cycleId: rC1.id, title: 'Restart P1', executorModel: rC1.executorModel, stopForReview: false },
        { index: 1, cycleId: rC2.id, title: 'Restart P2', executorModel: rC2.executorModel, stopForReview: false },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    });
    pqStopTest._persist();

    // Verify persistence and startup reconciliation across PlanQueueService reload
    const reloaded = new PlanQueueService({ dataDir, config, store, executor });
    reloaded.reconcileQueues();
    assert.equal(reloaded.getQueue(enq.queue_id)?.status, 'completed');
    assert.equal(reloaded.getQueue(enqFail.json.queue_id)?.status, 'cancelled');
    assert.equal(reloaded.getQueue('pq_restart_test')?.status, 'blocked');
    assert.equal(reloaded.getQueue('pq_restart_test')?.blockerCycleId, rC1.id);
    assert.equal(reloaded.getQueue('pq_restart_test')?.blockerReason, 'cycle_failed');
  } finally {
    try {
      executor.shutdown();
    } catch {
      // ignore cleanup errors
    }
    await closeHttpServer(srv.server);
    await closeHttpServer(mockLs);
    safeRemoveTempDir(tmp);
  }
});

test('6. Extension logic & DOM bridges: retain 16 mentionedCycleIds, prioritize awaiting_review/executing ahead of queued, treat queued as waiting_antigravity', () => {
  const Logic = loadExtensionLogic();

  // Verify 16-entry retention in content.js, background.js, and desktop/shared/gemini_dom_bridge.js
  for (const relPath of ['extension/content.js', 'extension/background.js', 'desktop/shared/gemini_dom_bridge.js']) {
    const content = fs.readFileSync(path.resolve(relPath), 'utf8');
    assert.match(content, /slice\(-16\)/, `${relPath} must retain up to 16 mentionedCycleIds`);
  }

  // 12-phase Plan Queue mentioned in chat (p1..p12): even though p12 (queued) is newest in mentionedCycleIds,
  // findRelevantCycle must prioritize awaiting_review > executing > queued!
  const all12Ids = Array.from({ length: 12 }, (_, i) => `cyc_phase_${i + 1}`);
  const bridgeExecutingP1 = {
    activeCycles: [
      { id: 'cyc_phase_1', status: 'executing', antigravityRunning: true, repoName: 'demo', repoPath: 'C:\\src\\demo' },
      ...all12Ids.slice(1).map((id) => ({ id, status: 'queued', repoName: 'demo', repoPath: 'C:\\src\\demo' })),
    ],
    recentCycles: [],
    recentTerminalCycles: [],
  };

  const pickedExec = Logic.findRelevantCycle(
    bridgeExecutingP1,
    { boundRepo: '' },
    { tabRuntime: { mentionedCycleIds: all12Ids } },
  );
  assert.equal(pickedExec?.id, 'cyc_phase_1', 'executing must take priority over later queued cycle mentions');

  // If p1 is awaiting_review while p2..p12 are queued, awaiting_review wins ahead of later queued mentions!
  const bridgeAwaitingP1 = {
    activeCycles: [
      { id: 'cyc_phase_1', status: 'awaiting_review', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(Date.now() - 20_000).toISOString() },
      ...all12Ids.slice(1).map((id) => ({ id, status: 'queued', repoName: 'demo', repoPath: 'C:\\src\\demo' })),
    ],
    recentCycles: [],
    recentTerminalCycles: [],
  };
  const pickedReview = Logic.findRelevantCycle(
    bridgeAwaitingP1,
    { boundRepo: '' },
    { tabRuntime: { mentionedCycleIds: all12Ids } },
  );
  assert.equal(pickedReview?.id, 'cyc_phase_1', 'awaiting_review must take priority over later queued mentions');

  // When both awaiting_review and executing are active alongside queued phases, newest non-queued wins ahead of queued
  const bridgeAwaitingAndExec = {
    activeCycles: [
      { id: 'cyc_phase_1', status: 'awaiting_review', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(Date.now() - 20_000).toISOString() },
      { id: 'cyc_phase_2', status: 'executing', antigravityRunning: true, repoName: 'demo', repoPath: 'C:\\src\\demo' },
      ...all12Ids.slice(2).map((id) => ({ id, status: 'queued', repoName: 'demo', repoPath: 'C:\\src\\demo' })),
    ],
    recentCycles: [],
    recentTerminalCycles: [],
  };
  const pickedMixed = Logic.findRelevantCycle(
    bridgeAwaitingAndExec,
    { boundRepo: '' },
    { tabRuntime: { mentionedCycleIds: all12Ids } },
  );
  assert.equal(pickedMixed?.id, 'cyc_phase_2', 'newest executing/awaiting_review must win ahead of queued');

  // If only a queued phase is active (e.g. during phase handoff transition), evaluateStallAndRecovery treats it as waiting_antigravity
  const bridgeOnlyQueued = {
    activeCycles: [
      { id: 'cyc_phase_2', status: 'queued', repoName: 'demo', repoPath: 'C:\\src\\demo' },
    ],
    recentCycles: [],
    recentTerminalCycles: [],
  };
  const decisionQueued = Logic.evaluateStallAndRecovery({
    bridgeStatus: bridgeOnlyQueued,
    chatConfig: { continuousMode: true, autoReconnect: true, boundRepo: '' },
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: ['cyc_phase_1', 'cyc_phase_2'],
      lastStreamEndAt: Date.now() - 60_000,
    },
    nowMs: Date.now(),
  });
  assert.equal(decisionQueued.shouldRecover, false);
  assert.equal(decisionQueued.reason, 'waiting_antigravity');
  assert.equal(decisionQueued.waitingAntigravity, true);

  // When Phase 1 FAILED and Phases 2..3 remain queued (queue blocked), Bridge MUST wake Gemini (not lock in waiting_antigravity!)
  const nowMs = Date.now();
  const bridgeBlockedWithFailedP1 = {
    activeCycles: [
      { id: 'cyc_phase_2', status: 'queued', planQueueId: 'pq_blk_1', repoName: 'demo', repoPath: 'C:\\src\\demo' },
      { id: 'cyc_phase_3', status: 'queued', planQueueId: 'pq_blk_1', repoName: 'demo', repoPath: 'C:\\src\\demo' },
    ],
    recentCycles: [],
    recentTerminalCycles: [
      {
        id: 'cyc_phase_1',
        status: 'failed',
        planQueueId: 'pq_blk_1',
        repoName: 'demo',
        repoPath: 'C:\\src\\demo',
        updatedAt: new Date(nowMs - 15_000).toISOString(),
      },
    ],
    planQueues: [
      {
        id: 'pq_blk_1',
        status: 'blocked',
        blockerCycleId: 'cyc_phase_1',
        blockerReason: 'cycle_failed',
        cycleIds: ['cyc_phase_1', 'cyc_phase_2', 'cyc_phase_3'],
      },
    ],
  };
  const decisionBlockedFail = Logic.evaluateStallAndRecovery({
    bridgeStatus: bridgeBlockedWithFailedP1,
    chatConfig: { continuousMode: true, autoReconnect: true, boundRepo: '' },
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: ['cyc_phase_1', 'cyc_phase_2', 'cyc_phase_3'],
      lastStreamEndAt: nowMs - 60_000,
    },
    nowMs,
  });
  assert.equal(decisionBlockedFail.shouldRecover, true, 'Blocked queue with failed Phase 1 must wake Gemini instead of locking in waiting_antigravity');
  assert.equal(decisionBlockedFail.reason, 'antigravity_cycle_failed');
  assert.equal(decisionBlockedFail.cycle?.id, 'cyc_phase_1');
});

test('7. Zero-config explicit-cycle auto-wake in extension/logic.js and content.js TURN_SETTLED metadata', () => {
  const Logic = loadExtensionLogic();
  const nowMs = Date.now();
  assert.equal(Logic.DEFAULT_CHAT_CONFIG.continuousMode, false);
  assert.equal(Logic.DEFAULT_CHAT_CONFIG.autoReconnect, false);
  assert.equal(Logic.DEFAULT_CHAT_CONFIG.autoWakeExplicitCycles, true);

  const defaultCfg = { ...Logic.DEFAULT_CHAT_CONFIG };

  // Ordinary chat with NO mentionedCycleIds stays protected by auto_reconnect_disabled
  const ordinaryEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      activeCycles: [
        { id: 'cyc_other_1', status: 'awaiting_review', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(nowMs - 20_000).toISOString() },
      ],
      recentCycles: [],
      recentTerminalCycles: [],
    },
    chatConfig: defaultCfg,
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: [],
      disconnectSignal: { detected: true, reason: 'retry_prompted' },
      lastStreamEndAt: nowMs - 60_000,
    },
    nowMs,
  });
  assert.equal(ordinaryEval.shouldRecover, false);
  assert.equal(ordinaryEval.reason, 'auto_reconnect_disabled');

  // Unbound chat with DEFAULT_CHAT_CONFIG mentioning an executing cycle enters waiting_antigravity automatically
  const execEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      activeCycles: [
        { id: 'cyc_zero_1', status: 'executing', antigravityRunning: true, repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(nowMs - 30_000).toISOString() },
      ],
      recentCycles: [],
      recentTerminalCycles: [],
    },
    chatConfig: defaultCfg,
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: ['cyc_zero_1'],
      lastStreamEndAt: nowMs - 60_000,
    },
    nowMs,
  });
  assert.equal(execEval.shouldRecover, false);
  assert.equal(execEval.reason, 'waiting_antigravity');
  assert.equal(execEval.waitingAntigravity, true);
  assert.equal(execEval.cycle?.id, 'cyc_zero_1');

  // Same unbound chat wakes automatically when cyc_zero_1 reaches awaiting_review
  const reviewEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      activeCycles: [
        { id: 'cyc_zero_1', status: 'awaiting_review', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(nowMs - 20_000).toISOString() },
      ],
      recentCycles: [],
      recentTerminalCycles: [],
    },
    chatConfig: defaultCfg,
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: ['cyc_zero_1'],
      lastStreamEndAt: nowMs - 120_000,
    },
    nowMs,
  });
  assert.equal(reviewEval.shouldRecover, true);
  assert.equal(reviewEval.reason, 'awaiting_review_stalled');
  assert.equal(reviewEval.cycle?.id, 'cyc_zero_1');

  // Respects Rule 1B (waiting_user_decision) even with explicit-cycle auto-wake
  const decisionCardEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      activeCycles: [
        { id: 'cyc_zero_1', status: 'awaiting_review', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(nowMs - 20_000).toISOString() },
      ],
      recentCycles: [],
      recentTerminalCycles: [],
    },
    chatConfig: defaultCfg,
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      awaitingUserDecisionCard: true,
      mentionedCycleIds: ['cyc_zero_1'],
      lastStreamEndAt: nowMs - 120_000,
    },
    nowMs,
  });
  assert.equal(decisionCardEval.shouldRecover, false);
  assert.equal(decisionCardEval.reason, 'waiting_user_decision');
  assert.equal(decisionCardEval.waitingUserDecision, true);

  // Same unbound chat wakes automatically when mentioned cycle fails (Rule 2B)
  const failedEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      activeCycles: [],
      recentCycles: [],
      recentTerminalCycles: [
        { id: 'cyc_zero_fail', status: 'failed', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(nowMs - 20_000).toISOString() },
      ],
    },
    chatConfig: defaultCfg,
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: ['cyc_zero_fail'],
      baselineSeededAt: nowMs - 60_000,
    },
    nowMs,
  });
  assert.equal(failedEval.shouldRecover, true);
  assert.equal(failedEval.reason, 'antigravity_cycle_failed');
  assert.equal(failedEval.cycle?.id, 'cyc_zero_fail');

  // Generic Rule 3 (disconnect_signal / stream_drop_stalled) remains gated when continuousMode & autoReconnect are false
  const noGenericRule3 = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      activeCycles: [
        { id: 'cyc_zero_1', status: 'awaiting_review', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(nowMs - 1_000).toISOString() },
      ],
      recentCycles: [],
      recentTerminalCycles: [],
    },
    chatConfig: defaultCfg,
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: ['cyc_zero_1'],
      disconnectSignal: { detected: true, reason: 'retry_prompted' },
      lastStreamEndAt: nowMs - 60_000,
      lastTurnSettledAt: nowMs - 70_000,
    },
    nowMs,
  });
  assert.equal(noGenericRule3.shouldRecover, false, 'Generic disconnect_signal/stream_drop_stalled must stay gated off when continuousMode and autoReconnect are false');

  // Bound opted-out chat (boundRepo set, continuousMode: false, autoReconnect: false, zero DOM mentions) MUST NOT wake even if stale trackedCycleId exists
  const boundOptedOutEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      activeCycles: [
        { id: 'cyc_other_repo_1', status: 'awaiting_review', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(nowMs - 20_000).toISOString() },
      ],
      recentCycles: [],
      recentTerminalCycles: [],
    },
    chatConfig: { ...defaultCfg, boundRepo: 'C:\\src\\demo' },
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: [],
      trackedCycleId: 'cyc_other_repo_1',
      lastStreamEndAt: nowMs - 60_000,
    },
    nowMs,
  });
  assert.equal(boundOptedOutEval.shouldRecover, false, 'Bound opted-out chat without DOM cycle mention must stay disabled');
  assert.equal(boundOptedOutEval.reason, 'auto_reconnect_disabled');

  // Blocked >16-phase Plan Queue where Phase 1 failed and was evicted from mentionedCycleIds.slice(-16) still wakes via Rule 2B
  const retained16 = Array.from({ length: 16 }, (_, i) => `cyc_p${i + 5}`);
  const evictedBlockerEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      activeCycles: [
        { id: 'cyc_p20', status: 'queued', planQueueId: 'pq_long_1', repoName: 'demo', repoPath: 'C:\\src\\demo' },
      ],
      recentCycles: [],
      recentTerminalCycles: [
        { id: 'cyc_p1', status: 'failed', planQueueId: 'pq_long_1', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(nowMs - 20_000).toISOString() },
      ],
      planQueues: [
        { id: 'pq_long_1', status: 'blocked', blockerCycleId: 'cyc_p1', blockerReason: 'cycle_failed', cycleIds: ['cyc_p1', ...retained16] },
      ],
    },
    chatConfig: defaultCfg,
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: retained16,
      baselineSeededAt: nowMs - 60_000,
    },
    nowMs,
  });
  assert.equal(evictedBlockerEval.shouldRecover, true, 'Evicted Phase 1 blocker of mentioned Phase 20 must wake via Rule 2B');
  assert.equal(evictedBlockerEval.reason, 'antigravity_cycle_failed');
  assert.equal(evictedBlockerEval.cycle?.id, 'cyc_p1');

  // Explicit opt-out via autoWakeExplicitCycles: false disables auto-wake
  const optOutEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      activeCycles: [
        { id: 'cyc_zero_1', status: 'awaiting_review', repoName: 'demo', repoPath: 'C:\\src\\demo', updatedAt: new Date(nowMs - 20_000).toISOString() },
      ],
      recentCycles: [],
      recentTerminalCycles: [],
    },
    chatConfig: { ...defaultCfg, autoWakeExplicitCycles: false },
    tabRuntime: {
      isStreaming: false,
      userTypingActive: false,
      mentionedCycleIds: ['cyc_zero_1'],
      lastStreamEndAt: nowMs - 120_000,
    },
    nowMs,
  });
  assert.equal(optOutEval.shouldRecover, false);
  assert.equal(optOutEval.reason, 'auto_reconnect_disabled');

  // Verify extension/content.js includes all 4 DOM metadata fields in TURN_SETTLED
  const contentSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'content.js'), 'utf8');
  const turnSettledIdx = contentSrc.indexOf("type: 'TURN_SETTLED'");
  assert.ok(turnSettledIdx > 0, 'TURN_SETTLED message must exist in extension/content.js');
  const turnSettledSlice = contentSrc.slice(turnSettledIdx, turnSettledIdx + 550);
  assert.match(turnSettledSlice, /latestTurnRole:\s*domMeta\.latestTurnRole/);
  assert.match(turnSettledSlice, /mentionedCycleIds:\s*domMeta\.mentionedCycleIds/);
  assert.match(turnSettledSlice, /mentionedConversationIds:\s*domMeta\.mentionedConversationIds/);
  assert.match(turnSettledSlice, /continueChipLabel:\s*domMeta\.continueChipLabel/);
});

test('8. Cold MV3 Service Worker pollAllMonitoredTabs & processSettledTurn discover explicit awaiting_review cycle with empty store.chats and runtimes', async () => {
  const Logic = loadExtensionLogic();
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;

  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      backgroundPolicy: { ...Logic.DEFAULT_BACKGROUND_POLICY },
      chats: {},
      logs: [],
    },
    agy_bridge_runtime_v1: {},
  };

  const openTabs = [
    { id: 41, url: 'https://gemini.google.com/app/chat_ordinary_1', title: 'Ordinary Chat', active: false, windowId: 1 },
    { id: 42, url: 'https://gemini.google.com/app/chat_cold_agy', title: 'Fire-and-Yield Chat', active: true, windowId: 1 },
  ];
  const injectedPrompts = [];
  const leaseRequests = [];

  const nowMs = Date.now();
  const coldCycleId = 'cyc_cold_wake_1';
  const coldTurnText = `Antigravity is executing cycle ${coldCycleId} asynchronously.`;
  const coldTurnHash = Logic.fnv1aHash(`chat_cold_agy:${coldTurnText}`);

  globalThis.chrome = {
    runtime: {
      id: 'bg-cold-wake-test',
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onConnect: { addListener() {} },
      onMessage: { addListener() {} },
    },
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (Object.hasOwn(storageData, k)) out[k] = storageData[k];
          }
          return out;
        },
        async set(obj) {
          Object.assign(storageData, obj);
        },
      },
    },
    alarms: {
      async get() { return null; },
      async create() {},
      async clear() {},
      onAlarm: { addListener() {} },
    },
    windows: {
      async get() { return { id: 1, state: 'normal', focused: true }; },
      async update() { return {}; },
    },
    tabs: {
      async query() { return openTabs; },
      async update() { return {}; },
      async sendMessage(tabId, msg) {
        if (msg?.type === 'PULL_TAB_SNAPSHOT') {
          if (tabId === 41) {
            return {
              ok: true,
              chatId: 'chat_ordinary_1',
              url: openTabs[0].url,
              isStreaming: false,
              userTypingActive: false,
              latestTurnRole: 'assistant',
              mentionedCycleIds: [],
              mentionedConversationIds: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
              assistantText: 'Just a regular Gemini chat mentioning an unrelated DB UUID aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.',
              turnHash: 'h_ord_1',
              disconnectSignal: { detected: false },
            };
          }
          if (tabId === 42) {
            return {
              ok: true,
              chatId: 'chat_cold_agy',
              url: openTabs[1].url,
              isStreaming: false,
              userTypingActive: false,
              latestTurnRole: 'assistant',
              mentionedCycleIds: [coldCycleId],
              mentionedConversationIds: [],
              assistantText: coldTurnText,
              turnHash: coldTurnHash,
              disconnectSignal: { detected: false },
            };
          }
        }
        if (msg?.type === 'STEP_INSERT_PROMPT') {
          injectedPrompts.push({ tabId, prompt: msg.prompt });
          return { ok: true, inserted: true };
        }
        if (msg?.type === 'STEP_RESOLVE_MENTION') return { ok: true, resolvedChip: false };
        if (msg?.type === 'STEP_SUBMIT_PROMPT') return { ok: true, immediateVerified: true };
        if (msg?.type === 'STEP_VERIFY_PROMPT') return { ok: true, sent: true, verified: true };
        return { ok: true };
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    notifications: { create() {} },
    scripting: { async executeScript() {} },
  };

  globalThis.fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    if (pathname === '/bridge/status') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          repos: [{ name: 'demo', path: 'C:\\src\\demo' }],
          activeCycles: [
            {
              id: coldCycleId,
              title: 'Cold Wake Task',
              status: 'awaiting_review',
              repoName: 'demo',
              repoPath: 'C:\\src\\demo',
              updatedAt: new Date(nowMs - 20_000).toISOString(),
            },
          ],
          recentCycles: [],
          recentTerminalCycles: [],
          bridgeConfig: { stallTimeoutSec: 35 },
        }),
      };
    }
    if (pathname === '/bridge/dispatch-lease') {
      leaseRequests.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, granted: true, leaseId: 'lease_cold_1' }) };
    }
    if (pathname === '/bridge/tab-state') {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };

  try {
    await import(`../extension/background.js?cold_wake=${Date.now()}`);
    globalThis.__AGY_BG_STOP_POLLER__?.();
    const bg = globalThis.__AGY_BG_TEST__;
    assert.ok(bg);
    bg.resetCoordinationState();

    // 1. Cold SW poll with empty store.chats and empty runtimes discovers chat_cold_agy and injects wake prompt!
    await bg.pollAllMonitoredTabs();
    assert.equal(injectedPrompts.length, 1, 'Cold SW poll must inject wake prompt for open Gemini tab mentioning awaiting_review cycle');
    assert.equal(injectedPrompts[0].tabId, 42);
    assert.ok(injectedPrompts[0].prompt.includes(coldCycleId), 'Wake prompt must reference the completed cycle ID');
    assert.equal(leaseRequests.some((r) => r.cycleId === coldCycleId && r.chatId === 'chat_cold_agy'), true);
    assert.equal(Object.hasOwn(storageData.agy_bridge_runtime_v1, 'chat_ordinary_1'), false, 'Ordinary non-AGY Gemini tab (even with random UUID v4) must not pollute runtimes');
    assert.deepEqual(storageData.agy_bridge_runtime_v1.chat_cold_agy.mentionedCycleIds, [coldCycleId]);
    assert.equal(storageData.agy_bridge_runtime_v1.chat_cold_agy.lastTurnHash, coldTurnHash, 'Cold explicit wake must seed lastTurnHash so Poll #2 does not re-settle the pre-wake turn');
    assert.equal(storageData.agy_bridge_runtime_v1.chat_cold_agy.lastTurnSettledAt, 0, 'Cold explicit wake must leave lastTurnSettledAt at 0 so retries are not suppressed');

    // 2. processSettledTurn persists mentionedCycleIds, mentionedConversationIds, continueChipLabel, and latestTurnRole immediately
    const convUuid = '11111111-2222-3333-4444-555555555555';
    const settled = await bg.processSettledTurn({
      chatId: 'chat_settled_1',
      tabId: 42,
      url: 'https://gemini.google.com/app/chat_settled_1',
      text: 'Dispatched cyc_settled_99.',
      turnHash: 'h_settled_99',
      latestTurnRole: 'assistant',
      mentionedCycleIds: ['CYC_SETTLED_99'],
      mentionedConversationIds: [convUuid.toUpperCase()],
      continueChipLabel: 'Continuar',
    });
    assert.equal(settled.ok, true);
    const rtSettled = storageData.agy_bridge_runtime_v1.chat_settled_1;
    assert.deepEqual(rtSettled.mentionedCycleIds, ['cyc_settled_99']);
    assert.deepEqual(rtSettled.mentionedConversationIds, [convUuid]);
    assert.equal(rtSettled.continueChipLabel, 'Continuar');
    assert.equal(rtSettled.latestTurnRole, 'assistant');

    // 3. Same-tab MV3 SW restart preserves live tracked cycle failure wake (does NOT overwrite baselineSeededAt or stamp the live failed cycle)
    const liveFailId = 'cyc_live_fail_sw_restart';
    const failTs = new Date(Date.now() - 20_000).toISOString();
    storageData.agy_bridge_runtime_v1.chat_sw_live = {
      chatId: 'chat_sw_live',
      tabId: 43,
      baselineSeeded: true,
      baselineSeededAt: Date.now() - 120_000,
      baselineCycleStamps: [],
      trackedCycleId: liveFailId,
      waitingAntigravity: true,
      waitingAntigravityCycleId: liveFailId,
      mentionedCycleIds: [liveFailId],
      mentionedConversationIds: [],
      lastTurnHash: 'h_sw_live',
      lastTurnSettledAt: Date.now() - 120_000,
    };
    // Also add an opted-out bound chat on the same repo with zero DOM cycle mentions
    storageData.agy_bridge_store_v1.chats.chat_bound_opted_out = {
      continuousMode: false,
      autoReconnect: false,
      boundRepo: 'C:\\src\\demo',
    };
    openTabs.push(
      { id: 43, url: 'https://gemini.google.com/app/chat_sw_live', title: 'Live Fail Chat', active: false, windowId: 1 },
      { id: 44, url: 'https://gemini.google.com/app/chat_bound_opted_out', title: 'Opted Out Bound Chat', active: false, windowId: 1 },
    );
    const prevSendMessage = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async (tabId, msg) => {
      if (msg?.type === 'PULL_TAB_SNAPSHOT' && tabId === 43) {
        return {
          ok: true,
          chatId: 'chat_sw_live',
          url: 'https://gemini.google.com/app/chat_sw_live',
          isStreaming: false,
          userTypingActive: false,
          latestTurnRole: 'assistant',
          mentionedCycleIds: [liveFailId],
          mentionedConversationIds: [],
          assistantText: `Executing ${liveFailId}`,
          turnHash: 'h_sw_live',
          disconnectSignal: { detected: false },
        };
      }
      if (msg?.type === 'PULL_TAB_SNAPSHOT' && tabId === 44) {
        return {
          ok: true,
          chatId: 'chat_bound_opted_out',
          url: 'https://gemini.google.com/app/chat_bound_opted_out',
          isStreaming: false,
          userTypingActive: false,
          latestTurnRole: 'assistant',
          mentionedCycleIds: [],
          mentionedConversationIds: [],
          assistantText: 'Manual git helper chat on demo repo.',
          turnHash: 'h_opted_out',
          disconnectSignal: { detected: false },
        };
      }
      return prevSendMessage(tabId, msg);
    };
    const prevFetchFn = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/bridge/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            repos: [{ name: 'demo', path: 'C:\\src\\demo' }],
            activeCycles: [
              {
                id: 'cyc_unrelated_demo_review',
                title: 'Other chat cycle',
                status: 'awaiting_review',
                repoName: 'demo',
                repoPath: 'C:\\src\\demo',
                updatedAt: failTs,
              },
            ],
            recentCycles: [],
            recentTerminalCycles: [
              {
                id: liveFailId,
                title: 'Live Failed Task',
                status: 'failed',
                repoName: 'demo',
                repoPath: 'C:\\src\\demo',
                updatedAt: failTs,
              },
            ],
            bridgeConfig: { stallTimeoutSec: 35 },
          }),
        };
      }
      return prevFetchFn(url, init);
    };

    // Simulate a fresh MV3 SW instance waking up on the same open tabs (new module import clears RAM-only seededSessionChatTabs)
    await import(`../extension/background.js?cold_wake_restart=${Date.now()}`);
    globalThis.__AGY_BG_STOP_POLLER__?.();
    const bgRestart = globalThis.__AGY_BG_TEST__;
    bgRestart.resetCoordinationState();
    await bgRestart.pollAllMonitoredTabs();

    assert.equal(
      injectedPrompts.some((p) => p.tabId === 43 && p.prompt.includes(liveFailId)),
      true,
      'Same-tab MV3 SW restart must still wake chat_sw_live when its tracked live cycle failed during SW sleep',
    );
    assert.equal(
      injectedPrompts.some((p) => p.tabId === 44),
      false,
      'Bound opted-out chat without DOM cycle mentions must NOT be woken for another chat cycle on the same repo',
    );
    assert.equal(
      storageData.agy_bridge_runtime_v1.chat_bound_opted_out?.trackedCycleId ?? null,
      null,
      'Bound opted-out chat without DOM cycle mentions must NOT persist repo-fallback trackedCycleId',
    );
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test('14. Desktop x Chrome coordination: desktopMentionedCycleIds, extensionMentionedCycleIds lease exemption & async STEP_RESOLVE_MENTION', async () => {
  const { handleBridgeRequest } = await import('../src/browser_bridge.mjs');
  const tmpDir = makeTempDir('agy-coord-');
  const repoDir = path.join(tmpDir, 'Agy-gemini-orchestrator');
  initGitRepo(repoDir);
  const store = new OrchestratorStore(path.join(tmpDir, 'data'));
  const chromeCycle = store.createCycle({
    title: 'Chrome-owned cycle',
    repo: repoDir,
    plan: 'Test plan',
  });
  chromeCycle.status = 'awaiting_review';
  const desktopCycle = store.createCycle({
    title: 'Desktop-owned cycle',
    repo: repoDir,
    plan: 'Test plan 2',
  });
  desktopCycle.status = 'awaiting_review';
  const chromeCycleId = chromeCycle.id;
  const desktopCycleId = desktopCycle.id;

  async function callBridge(method, urlPath, bodyObj = null) {
    let statusCode = 200;
    let rawOut = '';
    const rawBody = bodyObj == null ? '' : JSON.stringify(bodyObj);
    const req = {
      method,
      url: urlPath,
      headers: {
        host: '127.0.0.1:4877',
        'x-agy-bridge-client': bodyObj?.source === 'extension' ? 'agy-chrome-ext' : 'agy-tauri-app',
        ...(bodyObj != null ? { 'content-type': 'application/json' } : {}),
      },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (rawBody) yield Buffer.from(rawBody, 'utf8');
      },
    };
    const res = {
      headersSent: false,
      writeHead(code) {
        statusCode = code;
      },
      setHeader() {},
      end(chunk) {
        if (chunk) rawOut += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        this.headersSent = true;
      },
    };
    const u = new URL(urlPath, 'http://127.0.0.1:4877');
    await handleBridgeRequest(req, res, {
      pathname: u.pathname,
      searchParams: u.searchParams,
      store,
      executor: {
        activeRuns: new Map(),
        getActiveRunCount: () => 0,
        isCycleRunning: () => false,
        hasConversationService: () => true,
        getExecutionBackend: () => 'conversation',
        getActiveRunCycleIds: () => [],
        getBackendInfo: () => ({ execBackend: 'conversation', lsConnected: true }),
      },
      config: { host: '127.0.0.1', port: 4877, repoRoots: [tmpDir] },
      listReposFn: async () => [],
      detectDriveFn: async () => [],
      sendJson(_res, code, payload) {
        statusCode = code;
        rawOut = JSON.stringify(payload);
        res.headersSent = true;
      },
      async readBody() {
        return rawBody;
      },
    });
    return { statusCode, data: rawOut ? JSON.parse(rawOut) : null };
  }

  try {
    // Desktop tab bound to Agy-gemini-orchestrator explicitly mentions cyc_desktop_owned_02
    await callBridge('POST', '/bridge/tab-state', {
      source: 'desktop',
      clientInstanceId: 'desktop_test_1',
      tabs: [
        {
          label: 'gemini-11',
          chatId: 'chat_desktop_11',
          url: 'https://gemini.google.com/app/chat_desktop_11',
          boundRepo: 'Agy-gemini-orchestrator',
          hibernated: false,
          status: 'idle',
          mentionedCycleIds: [desktopCycleId.toUpperCase()],
        },
      ],
    });
    // Chrome extension tab explicitly mentions chromeCycleId (different chat)
    await callBridge('POST', '/bridge/tab-state', {
      source: 'extension',
      clientInstanceId: 'ext_test_1',
      tabs: [
        {
          label: 'ext-1',
          chatId: 'chat_chrome_99',
          url: 'https://gemini.google.com/app/chat_chrome_99',
          boundRepo: 'C:\\src\\Agy-gemini-orchestrator\\',
          hibernated: false,
          status: 'idle',
          mentionedCycleIds: [chromeCycleId.toUpperCase()],
        },
      ],
    });

    const statusRes = await callBridge('GET', '/bridge/status');
    assert.equal(statusRes.statusCode, 200);
    const coord = statusRes.data.coordination;
    assert.equal(coord.desktopOnline, true);
    assert.deepEqual(coord.desktopMentionedCycleIds, [desktopCycleId.toLowerCase()]);
    assert.deepEqual(coord.extensionMentionedCycleIds, [chromeCycleId.toLowerCase()]);

    // 1. Extension requesting lease for Desktop-mentioned cycle -> DENIED (desktop_is_leader)
    const deniedDesktopOwned = await callBridge('POST', '/bridge/dispatch-lease', {
      key: `cycle:${desktopCycleId}`,
      source: 'extension',
      clientInstanceId: 'ext_test_1',
      chatId: 'chat_chrome_99',
      cycleId: desktopCycleId,
      reason: 'cycle_awaiting_review',
    });
    assert.equal(deniedDesktopOwned.data.granted, false);
    assert.equal(deniedDesktopOwned.data.reason, 'desktop_is_leader');

    // 2. Extension requesting lease for Chrome-exclusively-mentioned cycle (even though Desktop shares boundRepo) -> GRANTED!
    const grantedChromeOwned = await callBridge('POST', '/bridge/dispatch-lease', {
      key: `cycle:${chromeCycleId}`,
      source: 'extension',
      clientInstanceId: 'ext_test_1',
      chatId: 'chat_chrome_99',
      cycleId: chromeCycleId,
      reason: 'cycle_awaiting_review',
    });
    assert.equal(grantedChromeOwned.data.granted, true);

    // 3. extension/logic.js shouldExtensionEnterMirrorMode agrees 1-to-1 with /bridge/dispatch-lease
    const logicSrc = fs.readFileSync(path.resolve('extension/logic.js'), 'utf8');
    const logicCtx = { globalThis: {} };
    vm.runInNewContext(logicSrc, logicCtx);
    const Logic = logicCtx.globalThis.AgyBridgeLogic;

    assert.deepEqual(
      {
        ...Logic.shouldExtensionEnterMirrorMode({
          coordination: coord,
          chatId: 'chat_chrome_99',
          cycle: { id: desktopCycleId, repoPath: 'C:\\src\\Agy-gemini-orchestrator\\' },
          boundRepo: 'Agy-gemini-orchestrator',
        }),
      },
      { mirror: true, reason: 'desktop_mentioned_cycle' },
    );
    assert.deepEqual(
      {
        ...Logic.shouldExtensionEnterMirrorMode({
          coordination: coord,
          chatId: 'chat_chrome_99',
          cycle: { id: chromeCycleId, repoPath: 'C:\\src\\Agy-gemini-orchestrator\\' },
          boundRepo: 'Agy-gemini-orchestrator',
          mentionedCycleIds: [chromeCycleId],
        }),
      },
      { mirror: false, reason: null },
    );
    // Repo basename normalization matches bare name against full path
    assert.deepEqual(
      {
        ...Logic.shouldExtensionEnterMirrorMode({
          coordination: {
            desktopOnline: true,
            desktopActiveChatIds: [],
            desktopActiveRepos: ['Agy-gemini-orchestrator'],
            desktopMentionedCycleIds: [],
            extensionMentionedCycleIds: [],
          },
          chatId: 'chat_other',
          cycle: { id: 'cyc_unclaimed', repoPath: 'C:\\src\\Agy-gemini-orchestrator\\' },
        }),
      },
      { mirror: true, reason: 'desktop_active_repo' },
    );

    // 4. Async STEP_RESOLVE_MENTION waits for delayed mention option & STEP_SUBMIT_PROMPT waits for delayed send button
    const contentSrc = fs.readFileSync(path.resolve('extension/content.js'), 'utf8');
    let msgListener = null;
    let overlayReady = false;
    let sendEnabled = false;
    let mentionClicked = false;
    let sendClicked = false;
    const composer = {
      tagName: 'DIV',
      textContent: '',
      childNodes: [],
      classList: { contains: () => false, remove() {}, add() {} },
      focus() {},
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      dispatchEvent() {},
      appendChild(node) {
        this.childNodes.push(node);
        this.textContent = this.childNodes.map((n) => n.textContent || '').join('');
        return node;
      },
      getBoundingClientRect: () => ({ width: 320, height: 40, top: 600, bottom: 640 }),
    };
    const mentionOpt = {
      tagName: 'MAT-OPTION',
      textContent: '@Agy Gemini Orchestrator',
      closest: () => null,
      click() {
        mentionClicked = true;
        composer.childNodes = [{ tagName: 'SPAN', textContent: '@Agy Gemini Orchestrator', closest: () => null }];
        composer.textContent = '@Agy Gemini Orchestrator';
      },
      getBoundingClientRect: () => ({ width: 220, height: 32, top: 520, bottom: 552 }),
    };
    const sendBtn = {
      tagName: 'BUTTON',
      get disabled() {
        return !sendEnabled;
      },
      getAttribute: (k) => (k === 'aria-label' ? 'Send' : k === 'aria-disabled' ? String(!sendEnabled) : null),
      closest: () => null,
      click() {
        sendClicked = true;
        composer.childNodes = [];
        composer.textContent = '';
      },
      getBoundingClientRect: () => ({ width: 36, height: 36, top: 602, bottom: 638 }),
    };
    const fakeDoc = {
      hidden: false,
      visibilityState: 'visible',
      title: 'Gemini',
      documentElement: { contains: () => true },
      body: { appendChild() {}, contains: () => true },
      head: { appendChild() {} },
      hasFocus: () => false,
      getElementById: () => null,
      addEventListener() {},
      removeEventListener() {},
      createElement(tag) {
        const el = {
          tagName: String(tag).toUpperCase(),
          textContent: '',
          childNodes: [],
          style: {},
          setAttribute() {},
          addEventListener() {},
          removeEventListener() {},
          attachShadow() {
            return {
              appendChild() {},
              addEventListener() {},
              removeEventListener() {},
              querySelector: () => null,
              querySelectorAll: () => [],
            };
          },
          appendChild(c) {
            this.childNodes.push(c);
            this.textContent += c.textContent || '';
            return c;
          },
          closest: () => null,
          remove() {},
        };
        return el;
      },
      createTextNode(t) {
        return { nodeType: 3, textContent: String(t) };
      },
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel.includes('contenteditable')) return [composer];
        if (sel.includes('cdk-overlay-container') || sel.includes('role="option"')) {
          return overlayReady ? [mentionOpt] : [];
        }
        if (sel.includes('Send') || sel.includes('Enviar') || sel.includes('send-button')) {
          return [sendBtn];
        }
        return [];
      },
    };
    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Promise,
      URL,
      Date,
      Math,
      JSON,
      Map,
      Set,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      Error,
      Event: class Event {
        constructor(type, init = {}) {
          this.type = type;
          Object.assign(this, init);
        }
      },
      InputEvent: class InputEvent {
        constructor(type, init = {}) {
          this.type = type;
          Object.assign(this, init);
        }
      },
      KeyboardEvent: class KeyboardEvent {
        constructor(type, init = {}) {
          this.type = type;
          Object.assign(this, init);
        }
      },
      MutationObserver: class MutationObserver {
        observe() {}
        disconnect() {}
      },
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      window: null,
      self: null,
      globalThis: null,
      document: fakeDoc,
      location: { href: 'https://gemini.google.com/app/chat_async_step' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      chrome: {
        runtime: {
          id: 'test-ext',
          onMessage: {
            addListener(fn) {
              msgListener = fn;
            },
            removeListener() {},
          },
          connect() {
            return { postMessage() {}, onDisconnect: { addListener() {} }, disconnect() {} };
          },
          sendMessage() {
            return Promise.resolve({ ok: true });
          },
        },
      },
      AgyBridgeLogic: Logic,
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(contentSrc, sandbox);
    assert.equal(typeof msgListener, 'function');

    try {
      let insRes = null;
      msgListener({ type: 'STEP_INSERT_PROMPT', prompt: 'Check cyc_chrome_owned_01', force: true }, {}, (r) => {
        insRes = r;
      });
      assert.equal(insRes?.ok, true);

      // Reveal mention dropdown asynchronously after 40ms -> async STEP_RESOLVE_MENTION must wait & click it!
      setTimeout(() => {
        overlayReady = true;
      }, 40);
      const resReply = await new Promise((resolve) => {
        const isAsync = msgListener({ type: 'STEP_RESOLVE_MENTION', mentionWaitMs: 300 }, {}, resolve);
        assert.equal(isAsync, true);
      });
      assert.equal(resReply.ok, true);
      assert.equal(resReply.resolvedChip, true);
      assert.equal(mentionClicked, true);
      assert.ok(composer.textContent.includes('Check cyc_chrome_owned_01'));

      // Enable send button asynchronously after 40ms -> async STEP_SUBMIT_PROMPT must wait & click it!
      setTimeout(() => {
        sendEnabled = true;
      }, 40);
      const subReply = await new Promise((resolve) => {
        const isAsync = msgListener({ type: 'STEP_SUBMIT_PROMPT', sendButtonWaitMs: 300 }, {}, resolve);
        assert.equal(isAsync, true);
      });
      assert.equal(subReply.ok, true);
      assert.equal(subReply.clickedButton, true);
      assert.equal(sendClicked, true);
    } finally {
      sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__?.();
    }
  } finally {
    safeRemoveTempDir(tmpDir);
  }
});
