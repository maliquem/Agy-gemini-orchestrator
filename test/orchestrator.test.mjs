import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test, { after } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';

// Isolate tests from the host machine's real config.json, ls-bridge.json, and inherited env vars
const TEST_ISOLATION_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-isolation-'));
process.env.AGY_ORCHESTRATOR_DATA_DIR = path.join(TEST_ISOLATION_DIR, 'data');
process.env.AGY_ORCHESTRATOR_CONFIG = path.join(TEST_ISOLATION_DIR, 'config.json');
process.env.AGY_TOOLKIT_CONFIG_DIR = path.join(TEST_ISOLATION_DIR, 'agy-config');
delete process.env.ANTIGRAVITY_LS_ADDRESS;
delete process.env.ANTIGRAVITY_CSRF_TOKEN;
delete process.env.AGY_ORCHESTRATOR_REPOS;
delete process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS;
delete process.env.FILA_BUILD_DIR;
process.env.AGY_ORCHESTRATOR_AUTO_ANALISE = '0';
process.env.AGY_ORCHESTRATOR_AUTO_EVIDENCE_GATE = '0';

after(() => {
  fs.rmSync(TEST_ISOLATION_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
});

import {
  PARETO_EXECUTOR_ALIASES,
  PROMPT_PROFILE_MODES,
  TRANSLATION_EXECUTOR_ALIASES,
  VALID_VERIFICATION_PROFILES,
  classifyCycleWithModelRouter,
  detectVerificationProfile,
  discoverAntigravityProjectMap,
  discoverAntigravityProjects,
  discoverSiblingGitRepos,
  fallbackClassifyCycle,
  getLsBridgePath,
  isClaudeTranslationModel,
  isPidAlive,
  isTranslationCycle,
  loadConfig,
  normalizeAutoCleanPolicy,
  normalizeGoldQualityMode,
  parsePathList,
  readLsBridge,
  resolveCycleExecutorModel,
  resolveExecutorModel,
  resolveExecutorModelForCycle,
  resolveLiveAllowedRepos,
  resolveLiveCycleDefaults,
  resolveProjectIdForRepo,
  resolvePromptProfile,
  resolveVerificationProfile,
} from '../src/config.mjs';
import { OrchestratorStore, writeJsonAtomic } from '../src/store.mjs';
import {
  CLAUDE_QUOTA_ERROR_RE,
  LoopExecutor,
  buildAnaliseFixPrompt,
  buildAnalisePrompt,
  buildFastUnifiedBuildDirectiveBlock,
  buildFixPrompt,
  buildImplementPrompt,
  buildMaxQualityDirectiveBlock,
  buildModelDirectiveBlock,
  buildVerificationLoopBlock,
  collectConversationTelemetry,
  collectCycleConversationIds,
  detectAnaliseGuides,
  evaluateRoundVerification,
  extractRepoEditPathsFromEvent,
  isBuildQueueBlockedByOtherRepo,
  isQueueWaitStep,
  markRouterClaudeQuotaExhausted,
  nextQuotaFallbackModel,
  planInstructsRemotePush,
  readBuildQueueSnapshot,
  readTranscriptProgress,
  recoverFullFinalResponse,
  runOverlappedEvidenceGate,
} from '../src/executor.mjs';
import { createOrchestratorHttpServer } from '../src/http_server.mjs';
import {
  MAX_JSON_POLL_WAIT_SEC,
  MAX_SSE_POLL_WAIT_SEC,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOLS,
  createMcpDispatcher,
  defaultReviewSummary,
  normalizeReviewVerdict,
  summarizeCycleForPoll,
} from '../src/mcp.mjs';
import {
  extractCycleVisualArtifacts,
  summarizeDiffStat,
} from '../src/browser_bridge.mjs';
import { DEFAULT_REFRESH_GRACE_MS, OAuth2Server } from '../src/oauth.mjs';
import {
  MAX_READ_LINES,
  buildPreFlightContextPack,
  buildPreFlightContextPackAsync,
  captureBaselineSnapshot,
  createManagedWorktree,
  formatEngineContextPack,
  getAnaliseSnapshot,
  getGitSnapshot,
  inspectWorktreeMergeStatus,
  listAllowedReposInfo,
  listRepoFiles,
  readRepoFile,
  readRepoSlices,
  resolveAllowedRepo,
  resolveSafeFile,
  searchRepoCode,
  validateGitRefName,
} from '../src/workspace.mjs';
import {
  MAX_BRAIN_NOTES,
  MAX_NOTE_CHARS,
  addRepoBrainNote,
  buildRepoBrainPromptBlock,
  clearRepoBrainNotes,
  computeRepoStructureFingerprint,
  getRepoBrain,
  getRepoBrainPath,
  recordCycleLessonsInRepoBrain,
  removeRepoBrainNote,
} from '../src/repo_brain.mjs';
import { parseArgs, runRestart } from '../src/cli.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'app.js'), 'export function add(a, b) {\n  return a - b; // bug\n}\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET_TOKEN=super_secret_123\n', 'utf8');
  execFileSync('git', ['add', 'app.js'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
}

function writeMockAgyScript(dir) {
  const scriptPath = path.join(dir, 'mock-agy.mjs');
  fs.writeFileSync(
    scriptPath,
    `import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const convIdx = args.indexOf('--conversation');
const resumeId = convIdx >= 0 ? args[convIdx + 1] : null;
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-4-neon-high';
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
const cid = resumeId || 'conv_mock_12345';

console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { model, cwd: process.cwd() } }));

if (prompt.includes('SLEEP_LONG')) {
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: cid, step_type: 'run_command', state: 'ACTIVE' } }));
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Done slow' } }));
  }, 15000);
} else {
  const target = path.join(process.cwd(), 'app.js');
  if (!resumeId) {
    fs.writeFileSync(target, 'export function add(a, b) {\\n  return a + b;\\n}\\n', 'utf8');
    console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: cid, step_type: 'edit_file', state: 'DONE' } }));
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Fixed add() operator to +', usage: { input_tokens: 100, output_tokens: 40 } } }));
  } else {
    fs.writeFileSync(target, 'export function add(a, b) {\\n  return Number(a) + Number(b);\\n}\\n', 'utf8');
    console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: cid, step_type: 'edit_file', state: 'DONE' } }));
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Resumed ' + resumeId + ' and coerced args to Number()', usage: { input_tokens: 120, output_tokens: 55 } } }));
  }
}
`,
    'utf8',
  );
  return scriptPath;
}

function sha256Base64url(text) {
  return crypto
    .createHash('sha256')
    .update(text)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

test('1. workspace sandbox blocks traversal, secret files, and supports bounded reads & search', async () => {
  const repo = makeTempDir('orch-repo-');
  try {
    initGitRepo(repo);
    const resolved = resolveAllowedRepo(path.basename(repo), [repo]);
    assert.equal(resolved.toLowerCase(), fs.realpathSync(repo).toLowerCase());

    assert.throws(() => resolveAllowedRepo('other-repo', [repo]), /not in allowedRepos/);
    assert.throws(() => resolveSafeFile(repo, '../outside.txt'), /traversal/i);
    assert.throws(() => resolveSafeFile(repo, '.env'), /sensitive file/i);

    const listed = listRepoFiles(repo);
    assert.ok(listed.files.includes('app.js'));
    assert.ok(!listed.files.includes('.env'));

    const read = readRepoFile(repo, 'app.js', 1, 10);
    assert.ok(read.content.includes('return a - b'));

    const found = await searchRepoCode(repo, 'return a - b');
    assert.equal(found.count, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('2. OAuth 2.1 + PKCE + pairing code protects /mcp and issues working tokens', async () => {
  const tmp = makeTempDir('orch-oauth-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  const config = loadConfig({ allowedRepos: [repo], host: '127.0.0.1', port: 0, noAuth: false });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, oauth } = createOrchestratorHttpServer({ config, store, executor });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Unauthenticated /mcp returns 401 with RFC 9728 metadata hint
    const unauth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauth.status, 401);
    assert.ok(unauth.headers.get('www-authenticate')?.includes('/.well-known/oauth-protected-resource'));

    // Discovery
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(meta.registration_endpoint, `${base}/oauth/register`);

    // DCR
    const reg = await (
      await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Gemini Web Test',
          redirect_uris: ['https://gemini.google.com/oauth/callback'],
        }),
      })
    ).json();
    assert.ok(reg.client_id.startsWith('cli_'));

    // PKCE authorize page
    const verifier = 'verifier_' + crypto.randomBytes(24).toString('hex');
    const challenge = sha256Base64url(verifier);
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', reg.client_id);
    authUrl.searchParams.set('redirect_uri', 'https://gemini.google.com/oauth/callback');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'st_99');

    const html = await (await fetch(authUrl)).text();
    const csrfMatch = html.match(/name="csrf"\s+value="([^"]+)"/);
    assert.ok(csrfMatch, 'CSRF token should exist on authorize page');

    // Wrong pairing code rejected
    const badPost = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrf: csrfMatch[1],
        client_id: reg.client_id,
        redirect_uri: 'https://gemini.google.com/oauth/callback',
        state: 'st_99',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        response_type: 'code',
        pairing_code: 'WRONG-CODE',
      }),
    });
    assert.equal(badPost.status, 200);
    const badHtml = await badPost.text();
    assert.ok(badHtml.includes('Invalid pairing code'));
    const csrfMatch2 = badHtml.match(/name="csrf"\s+value="([^"]+)"/);

    // Valid pairing code redirects with code
    const okPost = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrf: csrfMatch2[1],
        client_id: reg.client_id,
        redirect_uri: 'https://gemini.google.com/oauth/callback',
        state: 'st_99',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        response_type: 'code',
        pairing_code: oauth.pairingCode,
      }),
    });
    assert.equal(okPost.status, 302);
    const loc = new URL(okPost.headers.get('location'));
    assert.equal(loc.searchParams.get('state'), 'st_99');
    const code = loc.searchParams.get('code');
    assert.ok(code);

    // Token exchange with valid PKCE verifier
    const tokRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: reg.client_id,
        redirect_uri: 'https://gemini.google.com/oauth/callback',
        code,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = await tokRes.json();
    assert.ok(tokens.access_token.startsWith('agy1.'));

    // Authenticated /mcp call succeeds
    const mcpRes = await (
      await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      })
    ).json();
    assert.ok(mcpRes.result.tools.some((t) => t.name === 'start_cycle'));
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('3. full automated Carbon -> Neon -> Carbon review -> Neon fix (--conversation) -> Carbon approved loop', async () => {
  const tmp = makeTempDir('orch-loop-');
  const repo = path.join(tmp, 'demo-repo');
  const dataDir = path.join(tmp, 'carbon-loop');
  const prevAct = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(tmp, 'activity.jsonl');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  const mockAgy = writeMockAgyScript(tmp);

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'cli',
    agyBin: [process.execPath, mockAgy],
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server } = createOrchestratorHttpServer({ config, store, executor });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const callTool = async (name, args) => {
    const r = await (
      await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Math.floor(Math.random() * 10000),
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      })
    ).json();
    assert.ok(!r.result.isError, `Tool ${name} failed: ${JSON.stringify(r)}`);
    return r.result.structuredContent;
  };

  try {
    // 1. Carbon submits plan -> launches Neon round #1
    const started = await callTool('start_cycle', {
      title: 'Fix add() bug',
      repo: 'demo-repo',
      plan: 'Change subtraction to addition in app.js',
      acceptance_criteria: ['add(2, 3) returns 5'],
      executor: 'neon',
      max_iterations: 3,
      carbon_notes: 'Simple arithmetic bug in app.js',
    });
    assert.equal(started.started, true);
    const cid = started.cycle_id;

    // 2. Carbon polls -> gets diff + Neon response
    const poll1 = await callTool('poll_cycle', { cycle_id: cid, wait_seconds: 10 });
    assert.equal(poll1.status, 'awaiting_review');
    assert.equal(poll1.iteration, 1);
    assert.equal(poll1.conversation_id, 'conv_mock_12345');
    assert.ok(poll1.latest_round.diff_preview.includes('+  return a + b;'));

    // 3. Carbon requests fix -> auto-dispatches round #2 resuming conv_mock_12345
    const rev1 = await callTool('submit_review', {
      cycle_id: cid,
      verdict: 'changes_requested',
      summary: 'Coerce inputs to Number to avoid string concatenation.',
      feedback: 'Wrap a and b in Number() inside add().',
    });
    assert.equal(rev1.fix_dispatched, true);

    // 4. Carbon polls round #2 -> sees resumed conversation output + updated diff
    const poll2 = await callTool('poll_cycle', { cycle_id: cid, wait_seconds: 10 });
    assert.equal(poll2.status, 'awaiting_review');
    assert.equal(poll2.iteration, 2);
    assert.ok(poll2.latest_round.response.includes('Resumed conv_mock_12345'));
    assert.ok(poll2.latest_round.diff_preview.includes('Number(a) + Number(b)'));

    // 5. Carbon approves
    const rev2 = await callTool('submit_review', {
      cycle_id: cid,
      verdict: 'approved',
      summary: 'Clean fix verified.',
    });
    assert.equal(rev2.status, 'approved');
    assert.equal(rev2.fix_dispatched, false);

    // Verify shared files for agy-toolkit
    assert.ok(fs.existsSync(path.join(dataDir, 'state.json')));
    assert.ok(fs.existsSync(path.join(dataDir, 'latest-cycle.md')));
    const actLines = fs.readFileSync(process.env.AGY_TOOLKIT_ACTIVITY_LOG, 'utf8').trim().split('\n');
    assert.ok(actLines.length >= 4);
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    if (prevAct === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevAct;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('4. control.json stop command terminates a long-running execution cleanly', async () => {
  const tmp = makeTempDir('orch-ctrl-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  const mockAgy = writeMockAgyScript(tmp);

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'cli',
    agyBin: [process.execPath, mockAgy],
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  executor.startControlWatcher(100);

  try {
    const cycle = store.createCycle({
      title: 'Long task',
      repo,
      plan: 'SLEEP_LONG',
      executorModel: 'gemini-helium-high',
      maxIterations: 2,
    });
    executor.startImplementation(cycle.id);
    assert.equal(executor.isRunning(cycle.id), true);

    // Simulate agy-toolkit UI clicking Stop
    writeJsonAtomic(path.join(dataDir, 'control.json'), {
      updatedAt: new Date().toISOString(),
      commands: [{ cycleId: cycle.id, action: 'stop', ts: new Date().toISOString() }],
    });

    const stopped = await executor.waitForCycle(cycle.id, 5);
    assert.equal(stopped.status, 'stopped');
    assert.equal(executor.isRunning(cycle.id), false);
  } finally {
    executor.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('5. guards: submit_review blocked on stopped/paused/approved, max_iterations resume guard, repo lock, untracked diff, secrets, PKCE fail, refresh, atomic controls', async () => {
  const tmp = makeTempDir('orch-guards-');
  const repo = path.join(tmp, 'repo');
  const repo2 = path.join(tmp, 'repo2');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(repo2, { recursive: true });
  initGitRepo(repo);
  initGitRepo(repo2);
  fs.writeFileSync(path.join(repo, 'credentials.json'), '{"key":"leaked_cred_999"}\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'new_file.js'), 'export const created = true;\n', 'utf8');
  const mockAgy = writeMockAgyScript(tmp);

  // Invalid config flags & model/effort selection
  assert.throws(() => loadConfig({ allowedRepos: [repo], port: 'abc' }), /Invalid port/);
  assert.throws(() => loadConfig({ allowedRepos: [path.join(tmp, 'missing-dir')] }), /None of the specified/);
  assert.equal(resolveExecutorModel('neon', 'xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(resolveExecutorModel('helium', 'low'), 'gemini-helium-medium');
  assert.equal(resolveExecutorModel('hydrogen', 'low'), 'gemini-helium-medium');
  assert.equal(resolveExecutorModel('orchestrator-neon'), 'gemini-pro-orchestrator-neon');
  assert.throws(() => resolveExecutorModel('carbon', 'xhigh'), /does not support effort/);
  assert.throws(() => resolveExecutorModel('neon', 'ultra'), /Unsupported effort/);
  // Invalid end_line rejected
  assert.throws(() => readRepoFile(repo, 'app.js', 1, 'abc'), /Invalid end_line/);
  // credentials.json blocked in search_code
  const secretSearch = await searchRepoCode(repo, 'leaked_cred_999');
  assert.equal(secretSearch.count, 0);

  const config = loadConfig({
    allowedRepos: [repo, repo2],
    host: '127.0.0.1',
    port: 0,
    noAuth: false,
    executionBackend: 'cli',
    agyBin: [process.execPath, mockAgy],
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, oauth, mcp } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Invalid JSON on /oauth/register returns 400 (not 500) and non-HTTP scheme rejected
    const badJson = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJson.status, 400);
    const badScheme = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['ftp://localhost/cb'] }),
    });
    assert.equal(badScheme.status, 400);

    // 2. PKCE mismatch rejected; valid PKCE + refresh_token rotation works
    const reg = oauth.registerClient({ redirect_uris: ['https://gemini.google.com/cb'] });
    const verifier = 'v_' + crypto.randomBytes(24).toString('hex');
    const challenge = sha256Base64url(verifier);
    const page = oauth.renderAuthorizePage(
      new URLSearchParams({
        response_type: 'code',
        client_id: reg.client_id,
        redirect_uri: 'https://gemini.google.com/cb',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    );
    const csrf = page.html.match(/name="csrf"\s+value="([^"]+)"/)[1];
    const authRes = oauth.handleAuthorizePost(
      new URLSearchParams({
        csrf,
        client_id: reg.client_id,
        redirect_uri: 'https://gemini.google.com/cb',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        response_type: 'code',
        pairing_code: oauth.pairingCode,
      }),
    );
    const code = new URL(authRes.redirect).searchParams.get('code');
    const wrongPkce = oauth.exchangeToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: reg.client_id,
        redirect_uri: 'https://gemini.google.com/cb',
        code,
        code_verifier: 'wrong_verifier',
      }),
    );
    assert.equal(wrongPkce.status, 400);

    // Mint fresh code and rotate refresh_token
    const page2 = oauth.renderAuthorizePage(
      new URLSearchParams({
        response_type: 'code',
        client_id: reg.client_id,
        redirect_uri: 'https://gemini.google.com/cb',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    );
    const csrf2 = page2.html.match(/name="csrf"\s+value="([^"]+)"/)[1];
    const code2 = new URL(
      oauth.handleAuthorizePost(
        new URLSearchParams({
          csrf: csrf2,
          client_id: reg.client_id,
          redirect_uri: 'https://gemini.google.com/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          response_type: 'code',
          pairing_code: oauth.pairingCode,
        }),
      ).redirect,
    ).searchParams.get('code');
    const tok1 = oauth.exchangeToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: reg.client_id,
        redirect_uri: 'https://gemini.google.com/cb',
        code: code2,
        code_verifier: verifier,
      }),
    );
    assert.equal(tok1.status, 200);
    const refreshed = oauth.exchangeToken(
      new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: reg.client_id,
        refresh_token: tok1.json.refresh_token,
      }),
    );
    assert.equal(refreshed.status, 200);
    assert.notEqual(refreshed.json.refresh_token, tok1.json.refresh_token);

    // 3. Untracked new_file.js appears in git_diff
    const gd = await mcp.callTool('git_diff', { repo: 'repo' });
    assert.ok(gd.structuredContent.diff.includes('export const created = true;'));
    assert.ok(!gd.structuredContent.diff.includes('leaked_cred_999'));

    // 4. JSON-RPC array rejected with -32600
    const arrReply = await mcp.handleJsonRpc([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    assert.equal(arrReply.error.code, -32600);

    // 5. max_iterations=1: changes_requested pauses cycle; resume fails cleanly; submit_review on paused fails
    const c1 = await mcp.callTool('start_cycle', {
      title: 'Single round cap',
      repo: 'repo',
      plan: 'Fix bug',
      max_iterations: 1,
    });
    const cid = c1.structuredContent.cycle_id;
    const p1 = await mcp.callTool('poll_cycle', { cycle_id: cid, wait_seconds: 10 });
    assert.equal(p1.structuredContent.status, 'awaiting_review');

    const r1 = await mcp.callTool('submit_review', {
      cycle_id: cid,
      verdict: 'changes_requested',
      summary: 'Need another pass',
    });
    assert.equal(r1.structuredContent.status, 'paused');
    assert.equal(r1.structuredContent.fix_dispatched, false);

    // Resume at max_iterations must fail and NOT corrupt status to awaiting_review
    const resAtCap = executor.applyControl(cid, 'resume');
    assert.equal(resAtCap.ok, false);
    assert.equal(store.getCycle(cid).status, 'paused');

    // submit_review on paused cycle is rejected
    const revOnPaused = await mcp.callTool('submit_review', {
      cycle_id: cid,
      verdict: 'changes_requested',
      summary: 'Late review',
    });
    assert.equal(revOnPaused.isError, true);

    // 6. Repo busy lock checked BEFORE creating orphan cycle (separate repo2 keeps paused c1 on repo)
    const slow = await mcp.callTool('start_cycle', { title: 'Slow', repo: 'repo2', plan: 'SLEEP_LONG' });
    const countBefore = store.listCycles(30).length;
    const busy = await mcp.callTool('start_cycle', { title: 'Orphan', repo: 'repo2', plan: 'Other' });
    assert.equal(busy.isError, true);
    assert.equal(store.listCycles(30).length, countBefore);

    // 7. Atomic controls/ queue delivers stop + clear without losing commands and preserves non-terminal cycles
    store.enqueueControlCommand({ cycleId: slow.structuredContent.cycle_id, action: 'stop' });
    store.enqueueControlCommand({ action: 'clear' });
    const cmds = store.drainControlCommands();
    assert.equal(cmds.length, 2);
    for (const c of cmds) executor.applyControl(c.cycleId, c.action);
    await executor.waitForCycle(slow.structuredContent.cycle_id, 5);

    // Stopped cycle cleared on next clear, paused cycle kept!
    const cleared = executor.applyControl('', 'clear');
    assert.ok(cleared.ok);
    assert.ok(store.getCycle(cid), 'paused non-terminal cycle must remain');
    assert.equal(store.getCycle(slow.structuredContent.cycle_id), null, 'stopped terminal cycle must be cleared');

    // 8. Separate read-only store (stdio) reloads fresh state from disk
    const stdioStore = new OrchestratorStore(dataDir);
    assert.ok(stdioStore.getCycle(cid, { fresh: true }));
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('6. ConversationService backend opens Antigravity sessions with projectId, reads transcript, handles fix round, stop, and CLI fallback', async () => {
  const tmp = makeTempDir('orch-conv-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);
  const mockAgy = writeMockAgyScript(tmp);

  const createdReqs = [];
  const cancelReqs = [];
  const convStates = new Map();
  let seq = 1;

  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const csrf = req.headers['x-antigravity-csrf-token'] || req.headers['x-codeium-csrf-token'];
    assert.equal(csrf, 'csrf_test_tok');

    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      createdReqs.push(body);
      const id = `conv_ui_${seq++}`;
      const promptText = String(body.prompt?.[0]?.text || '');
      const isSlow = promptText.includes('STAY_RUNNING');
      const isCancel = promptText.includes('CANCEL_IN_IDE');
      const isNotFound = promptText.includes('DELETE_CONVERSATION');
      convStates.set(id, { id, polls: 0, isSlow, isCancel, isNotFound, cancelled: false, cancelPolls: 0 });

      const logDir = path.join(brainDir, id, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        JSON.stringify({ type: 'GENERIC', content: 'huge output skipped' }) +
          '\n' +
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Calling edit_file now',
            tool_calls: [{ name: 'edit_file' }],
          }) +
          '\n',
        'utf8',
      );

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } } }));
      return;
    }

    if (req.url === '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation') {
      cancelReqs.push({ method: 'CancelCascadeInvocation', body });
      const rec = convStates.get(body.cascadeId);
      if (rec) rec.cancelled = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    if (req.url === '/product.v1.ConversationService/GetConversation') {
      const rec = convStates.get(body.conversationId);
      if (!rec) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found', message: 'unknown' }));
        return;
      }
      rec.polls += 1;
      if (rec.isNotFound) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found', message: 'deleted' }));
        return;
      }
      if (rec.cancelled) {
        rec.cancelPolls += 1;
        const rs = rec.cancelPolls === 1 ? 'RUN_STATE_CANCELLING' : 'RUN_STATE_IDLE';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rec.id, state: { runState: rs } }));
        return;
      }
      if (rec.isCancel) {
        const rs = rec.polls === 1 ? 'RUN_STATE_CANCELLING' : 'RUN_STATE_IDLE';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rec.id, state: { runState: rs } }));
        return;
      }
      if (!rec.isSlow && rec.polls >= 2) {
        // Simulate Antigravity editing repo & writing final transcript reply
        fs.writeFileSync(path.join(repo, 'app.js'), `export function add(a, b) {\n  return a + b; // conv ${rec.id}\n}\n`, 'utf8');
        const logFile = path.join(brainDir, rec.id, '.system_generated', 'logs', 'transcript.jsonl');
        fs.appendFileSync(
          logFile,
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: `Completed inside Antigravity session ${rec.id}`,
            input_tokens: 500,
            output_tokens: 90,
          }) + '\n',
          'utf8',
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rec.id, state: { runState: 'RUN_STATE_IDLE', summary: 'Done' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: rec.id, state: { runState: 'RUN_STATE_RUNNING' } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${mockLs.address().port}`;
  const realRepo = fs.realpathSync(repo);
  const projectMap = new Map([[process.platform === 'win32' ? realRepo.toLowerCase() : realRepo, { id: 'proj_abc_123', name: 'repo', folderPath: realRepo }]]);

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'auto',
    lsAddress: lsAddr,
    csrfToken: 'csrf_test_tok',
    brainDir,
    pollIntervalMs: 50,
    cancelDrainMs: 600,
    projectMap,
    agyBin: [process.execPath, mockAgy],
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });

  try {
    // 1. Round 1 opens real Antigravity conversation with projectId and returns transcript content + diff
    const cycle = store.createCycle({
      title: 'Fix math',
      repo,
      plan: 'Use + instead of -',
      executorModel: 'gemini-4-neon-high',
      maxIterations: 3,
    });
    const r1 = executor.startImplementation(cycle.id);
    assert.equal(r1.backend, 'conversation');
    const done1 = await executor.waitForCycle(cycle.id, 5);
    assert.equal(done1.status, 'awaiting_review');
    assert.equal(done1.conversationId, 'conv_ui_1');
    assert.equal(createdReqs[0].projectId, 'proj_abc_123');
    assert.equal(createdReqs[0].title, '[Carbon #1] Fix math');
    assert.ok(done1.rounds[0].response.includes('Completed inside Antigravity session conv_ui_1'));
    assert.ok(done1.rounds[0].diffPreview.includes('conv conv_ui_1'));
    assert.ok(done1.rounds[0].liveSteps.some((s) => s.includes('edit_file')));

    // 2. Fix round opens [Carbon Fix #2] with full original plan + review feedback
    store.recordReview(cycle.id, { verdict: 'changes_requested', summary: 'Add validation', feedback: 'Check NaN' });
    const latest = store.getCycle(cycle.id).rounds[0].review;
    executor.startFix(cycle.id, latest);
    const done2 = await executor.waitForCycle(cycle.id, 5);
    assert.equal(done2.status, 'awaiting_review');
    assert.equal(done2.conversationId, 'conv_ui_2');
    assert.deepEqual(done2.conversationIds, ['conv_ui_1', 'conv_ui_2']);
    assert.equal(done2.rounds[0].conversationId, 'conv_ui_1');
    assert.equal(done2.rounds[1].conversationId, 'conv_ui_2');
    assert.equal(createdReqs[1].title, '[Carbon Fix #2] Fix math');
    assert.ok(createdReqs[1].prompt[0].text.includes('Use + instead of -'));
    assert.ok(createdReqs[1].prompt[0].text.includes('Check NaN'));
    assert.ok(createdReqs[1].prompt[0].text.includes('Execute autonomously'));

    // 3. Stop cleanly sends remote cancel RPC, drains to IDLE, and releases repo lock
    const slow = store.createCycle({
      title: 'Slow UI run',
      repo,
      plan: 'STAY_RUNNING',
      executorModel: 'gemini-helium-high',
    });
    executor.startImplementation(slow.id);
    const slowDeadline = Date.now() + 5000;
    while (!store.getCycle(slow.id)?.conversationId && Date.now() < slowDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const stopRes = executor.applyControl(slow.id, 'stop');
    assert.equal(stopRes.ok, true);
    const stopped = await executor.waitForCycle(slow.id, 3);
    assert.equal(stopped.status, 'stopped');
    assert.equal(executor.isRunning(slow.id), false);
    assert.equal(executor.getRepoLockOwner(repo), null);
    assert.ok(cancelReqs.some((c) => c.body.cascadeId === stopped.conversationId && c.body.killBackgroundTasks === true));
    assert.ok(stopped.rounds[0].liveSteps.some((s) => s.includes('Antigravity session stopped')));

    // 3b. Cancelling inside Antigravity tab marks round stopped (NOT completed)
    const cancelled = store.createCycle({
      title: 'Cancelled in IDE',
      repo,
      plan: 'CANCEL_IN_IDE',
      executorModel: 'gemini-4-neon-high',
    });
    executor.startImplementation(cancelled.id);
    const cancelledDone = await executor.waitForCycle(cancelled.id, 3);
    assert.equal(cancelledDone.status, 'stopped');
    assert.ok(cancelledDone.rounds[0].error?.includes('Cancelled inside Antigravity'));
    // Also verify readTranscriptProgress preserved content alongside tool_calls
    const prog = readTranscriptProgress(brainDir, cancelledDone.conversationId);
    assert.equal(prog.finalResponse, 'Calling edit_file now');
    assert.equal(prog.hasFinalPlanner, false);

    // 3c. Fatal 404 from GetConversation fails immediately and releases repo lock
    const missing = store.createCycle({
      title: 'Deleted tab',
      repo,
      plan: 'DELETE_CONVERSATION',
      executorModel: 'gemini-4-neon-high',
    });
    executor.startImplementation(missing.id);
    const missingDone = await executor.waitForCycle(missing.id, 3);
    assert.equal(missingDone.status, 'failed');
    assert.equal(executor.getRepoLockOwner(repo), null);

    // 3d. discoverAntigravityProjectMap parses BOM + gitFolder.folderUri & strict conversation mode fails without LS
    const fakeHome = path.join(tmp, 'home');
    const projDir = path.join(fakeHome, '.gemini', 'config', 'projects');
    fs.mkdirSync(projDir, { recursive: true });
    const repoUri = new URL(`file:///${repo.replace(/\\/g, '/').replace(/^\/?/, '')}`).href;
    fs.writeFileSync(
      path.join(projDir, 'p1.json'),
      '\uFEFF' + JSON.stringify({ id: 'proj_real_99', name: 'Demo', projectResources: { resources: [{ gitFolder: { folderUri: repoUri } }] } }),
      'utf8',
    );
    const discovered = discoverAntigravityProjectMap(fakeHome);
    assert.equal(resolveProjectIdForRepo(repo, discovered), 'proj_real_99');

    const strictCfg = loadConfig({ allowedRepos: [repo], executionBackend: 'conversation', lsAddress: '', csrfToken: '' });
    const strictExec = new LoopExecutor({ store: new OrchestratorStore(path.join(tmp, 'strict-data')), config: strictCfg });
    const sc = strictExec.store.createCycle({ title: 'Strict', repo, plan: 'Test', executorModel: 'gemini-4-neon-high' });
    assert.throws(() => strictExec.startImplementation(sc.id), /requires ANTIGRAVITY_LS_ADDRESS/);

    // 4. Auto-fallback to CLI when ConversationService becomes unreachable
    await new Promise((r) => mockLs.close(r));
    const fb = store.createCycle({
      title: 'Fallback test',
      repo,
      plan: 'Change add operator',
      executorModel: 'gemini-4-neon-high',
    });
    executor.startImplementation(fb.id);
    const fbDone = await executor.waitForCycle(fb.id, 5);
    assert.equal(fbDone.status, 'awaiting_review');
    assert.ok(fbDone.rounds[0].response.includes('Fixed add() operator to +'));
  } finally {
    await executor.shutdown();
    try {
      await new Promise((r) => mockLs.close(r));
    } catch {
      // already closed
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('7. ConversationService remote cancel on timeout/shutdown, anti-duplicate pre-launch guard, startup reconciliation, and activity/queue-aware timeouts', async () => {
  const tmp = makeTempDir('orch-conv-hardening-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  const createdReqs = [];
  const cancelCalls = [];
  const convStates = new Map();
  let seq = 1;

  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      createdReqs.push(body);
      const id = `conv_h_${seq++}`;
      const promptText = String(body.prompt?.[0]?.text || '');
      const refuseCancel = promptText.includes('REFUSE_CANCEL');
      const queueWait = promptText.includes('QUEUE_WAIT');
      convStates.set(id, { id, runState: 'RUN_STATE_RUNNING', refuseCancel, cancelDrains: 0 });

      const logDir = path.join(brainDir, id, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const transcriptLines = queueWait
        ? [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'RUNNING',
              content: 'Queued build...',
              tool_calls: [{ name: 'mcp_agy-toolkit_lab_build_and_test' }],
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              content: 'Running perf_compare via call_mcp_tool...',
              tool_calls: [
                {
                  name: 'call_mcp_tool',
                  arguments: JSON.stringify({ server_name: 'perfhelper', tool_name: 'perf_compare' }),
                },
              ],
            }),
          ]
        : [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'RUNNING',
              content: 'Working...',
              tool_calls: [{ name: 'read_file' }],
            }),
          ];
      fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n', 'utf8');

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } } }));
      return;
    }

    if (req.url === '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation') {
      cancelCalls.push({ method: 'CancelCascadeInvocation', id: body.cascadeId, killBg: body.killBackgroundTasks });
      const rec = convStates.get(body.cascadeId);
      if (rec && !rec.refuseCancel) {
        rec.runState = 'RUN_STATE_CANCELLING';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    if (req.url === '/exa.language_server_pb.LanguageServerService/ForceStopCascadeTree') {
      cancelCalls.push({ method: 'ForceStopCascadeTree', id: body.conversationId });
      const rec = convStates.get(body.conversationId);
      if (rec && !rec.refuseCancel) {
        rec.runState = 'RUN_STATE_IDLE';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ stoppedConversationIds: [body.conversationId] }));
      return;
    }

    if (req.url === '/product.v1.ConversationService/GetConversation') {
      const rec = convStates.get(body.conversationId);
      if (!rec) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      if (rec.runState === 'RUN_STATE_CANCELLING') {
        rec.cancelDrains += 1;
        if (rec.cancelDrains >= 2) rec.runState = 'RUN_STATE_IDLE';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: rec.id, state: { runState: rec.runState } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${mockLs.address().port}`;

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'conversation',
    lsAddress: lsAddr,
    csrfToken: 'csrf_h_tok',
    brainDir,
    pollIntervalMs: 50,
    printTimeoutSec: 0.25,
    maxWallTimeoutSec: 0.9,
    cancelDrainMs: 250,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });

  try {
    // 1. Idle timeout cancels remote conversation, drains to IDLE, and releases repoLock
    const cTimeout = store.createCycle({
      title: 'Idle timeout test',
      repo,
      plan: 'DO_NOTHING_IDLE',
      executorModel: 'gemini-4-neon-high',
      maxIterations: 2,
    });
    executor.startImplementation(cTimeout.id);
    const doneTimeout = await executor.waitForCycle(cTimeout.id, 4);
    assert.equal(doneTimeout.status, 'failed');
    assert.match(doneTimeout.rounds[0].error || '', /inactivity/i);
    assert.equal(executor.getRepoLockOwner(repo), null);
    assert.equal(convStates.get(doneTimeout.conversationId).runState, 'RUN_STATE_IDLE');
    assert.ok(cancelCalls.some((c) => c.id === doneTimeout.conversationId));
    assert.ok(doneTimeout.rounds[0].liveSteps.some((s) => s.includes('cancelled (timeout)')));

    // 2. If previous conversation refuses cancel and stays RUNNING, next round / startFix aborts BEFORE CreateConversation
    const cStubborn = store.createCycle({
      title: 'Stubborn tab',
      repo,
      plan: 'REFUSE_CANCEL',
      executorModel: 'gemini-4-neon-high',
      maxIterations: 3,
    });
    executor.startImplementation(cStubborn.id);
    const stubbornDone = await executor.waitForCycle(cStubborn.id, 4);
    assert.equal(stubbornDone.status, 'failed');
    assert.equal(convStates.get(stubbornDone.conversationId).runState, 'RUN_STATE_RUNNING');

    const createdBeforeFix = createdReqs.length;
    store.recordReview(cStubborn.id, {
      verdict: 'changes_requested',
      summary: 'Try round 2',
      feedback: 'Should be blocked by active conv guard',
    });
    executor.startFix(cStubborn.id, store.getCycle(cStubborn.id).rounds[0].review);
    const blockedFix = await executor.waitForCycle(cStubborn.id, 4);
    assert.equal(blockedFix.status, 'failed');
    assert.equal(createdReqs.length, createdBeforeFix, 'Must NOT call CreateConversation while prior conversation is still RUNNING');
    assert.match(blockedFix.rounds[1].error || '', /still has active Antigravity conversation/);

    // Post-timeout applyControl(id, 'stop') when !run cancels lingering conversation & clears lingering state
    const stubbornConvId = stubbornDone.conversationId;
    const cancelCountBeforeStop = cancelCalls.length;
    convStates.get(stubbornConvId).refuseCancel = false;
    const stopLingering = executor.applyControl(cStubborn.id, 'stop');
    assert.equal(stopLingering.ok, true);
    const stopDeadline = Date.now() + 1500;
    while (
      Date.now() < stopDeadline &&
      (convStates.get(stubbornConvId).runState !== 'RUN_STATE_IDLE' ||
        executor.lingeringConversations.has(executor._repoKey(repo)))
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(cancelCalls.length > cancelCountBeforeStop, 'stop on inactive cycle must send remote cancel RPC');
    assert.equal(convStates.get(stubbornConvId).runState, 'RUN_STATE_IDLE');
    assert.equal(executor.lingeringConversations.has(executor._repoKey(repo)), false);

    // 3. Continuous transcript activity prevents premature idleTimeout and enforces maxWallTimeoutSec
    const cActive = store.createCycle({
      title: 'Active transcript then wall timeout',
      repo,
      plan: 'ACTIVE_STREAM',
      executorModel: 'gemini-4-neon-high',
    });
    const startActiveMs = Date.now();
    executor.startImplementation(cActive.id);
    // Keep appending transcript bytes every 80ms so idleTimeout (250ms) does not fire prematurely
    const heartbeat = setInterval(() => {
      const cur = store.getCycle(cActive.id);
      if (!cur?.conversationId) return;
      const logFile = path.join(brainDir, cur.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(logFile)) {
        fs.appendFileSync(logFile, JSON.stringify({ type: 'GENERIC', content: 'progress tick ' + Date.now() }) + '\n', 'utf8');
      }
    }, 80);
    let doneActive;
    try {
      doneActive = await executor.waitForCycle(cActive.id, 4);
    } finally {
      clearInterval(heartbeat);
    }
    const elapsedActiveMs = Date.now() - startActiveMs;
    assert.equal(doneActive.status, 'failed');
    assert.match(doneActive.rounds[0].error || '', /max wall limit/i);
    assert.ok(elapsedActiveMs >= 750, `Expected wall timeout (~900ms), got ${elapsedActiveMs}ms`);
    assert.equal(convStates.get(doneActive.conversationId).runState, 'RUN_STATE_IDLE');

    // 4. Waiting on a fila-build/queue tool (including unwrapped call_mcp_tool:perf_compare) does NOT trip idleTimeout
    assert.equal(isQueueWaitStep('mcp_agy-toolkit_lab_build_and_test (RUNNING)'), true);
    assert.equal(isQueueWaitStep('call_mcp_tool:perf_compare (DONE)'), true);
    assert.equal(isQueueWaitStep('call_mcp_tool:perf_sweep (DONE)'), true);
    assert.equal(isQueueWaitStep('call_mcp_tool:perf_validate (DONE)'), true);
    assert.equal(isQueueWaitStep('call_mcp_tool (DONE)'), false);

    const cQueue = store.createCycle({
      title: 'Queue build wait',
      repo,
      plan: 'QUEUE_WAIT',
      executorModel: 'gemini-4-neon-high',
    });
    const startQueueMs = Date.now();
    executor.startImplementation(cQueue.id);
    const qDeadline = Date.now() + 5000;
    while (!store.getCycle(cQueue.id)?.conversationId && Date.now() < qDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // Wait 420ms (> idleTimeoutSec 250ms, < maxWallTimeoutSec 900ms), then complete cleanly
    await new Promise((r) => setTimeout(r, 420));
    const qCid = store.getCycle(cQueue.id).conversationId;
    const qProg = readTranscriptProgress(brainDir, qCid);
    assert.ok(qProg.steps.includes('call_mcp_tool:perf_compare (DONE)'), `Expected unwrapped step, got: ${qProg.steps}`);
    assert.equal(isQueueWaitStep(qProg.steps[qProg.steps.length - 1]), true);
    assert.equal(executor.isRunning(cQueue.id), true, 'Must stay alive past idleTimeout while waiting on call_mcp_tool:perf_compare');
    const qLog = path.join(brainDir, qCid, '.system_generated', 'logs', 'transcript.jsonl');
    fs.appendFileSync(
      qLog,
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Build finished cleanly' }) + '\n',
      'utf8',
    );
    convStates.get(qCid).runState = 'RUN_STATE_IDLE';
    const doneQueue = await executor.waitForCycle(cQueue.id, 3);
    assert.equal(doneQueue.status, 'awaiting_review');
    assert.ok(Date.now() - startQueueMs >= 400);
    assert.ok(doneQueue.rounds[0].response.includes('Build finished cleanly'));

    // 5. Startup reconciliation cleans orphaned executing cycles & cancels their remote conversations
    convStates.set('conv_orphan_99', { id: 'conv_orphan_99', runState: 'RUN_STATE_RUNNING', refuseCancel: false, cancelDrains: 0 });
    const orphanStore = new OrchestratorStore(path.join(tmp, 'orphan-data'));
    const orphanCycle = orphanStore.createCycle({
      title: 'Interrupted by restart',
      repo,
      plan: 'Was executing before crash',
      executorModel: 'gemini-4-neon-high',
    });
    orphanStore.beginRound(orphanCycle.id, { kind: 'implement', prompt: 'hi', model: 'gemini-4-neon-high' });
    orphanStore.setConversationId(orphanCycle.id, 'conv_orphan_99', 1);
    // Simulate fresh server boot loading persisted state from disk
    const rebootedStore = new OrchestratorStore(path.join(tmp, 'orphan-data'));
    const rebootedExec = new LoopExecutor({ store: rebootedStore, config });
    const reconciled = await rebootedExec.reconcileStartupState();
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0].cycleId, orphanCycle.id);
    const afterReconcile = rebootedStore.getCycle(orphanCycle.id);
    assert.equal(afterReconcile.status, 'failed');
    assert.equal(afterReconcile.rounds[0].status, 'failed');
    assert.equal(afterReconcile.rounds[0].conversationId, 'conv_orphan_99');
    assert.deepEqual(afterReconcile.conversationIds, ['conv_orphan_99']);
    assert.equal(convStates.get('conv_orphan_99').runState, 'RUN_STATE_IDLE');

    // 6. shutdown() cancels active ConversationService session and drains before releasing repoLocks
    const cShut = store.createCycle({
      title: 'Shutdown drain',
      repo,
      plan: 'SHUTDOWN_TEST',
      executorModel: 'gemini-4-neon-high',
    });
    executor.startImplementation(cShut.id);
    for (let i = 0; i < 60 && !store.getCycle(cShut.id)?.conversationId; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const shutCid = store.getCycle(cShut.id).conversationId;
    assert.ok(shutCid);
    const shutPromise = executor.shutdown();
    assert.equal(executor.getRepoLockOwner(repo), cShut.id, 'repoLock must remain held while shutdown drains');
    await shutPromise;
    assert.equal(executor.getRepoLockOwner(repo), null);
    assert.equal(convStates.get(shutCid).runState, 'RUN_STATE_IDLE');
    assert.equal(store.getCycle(cShut.id).status, 'stopped');
  } finally {
    await executor.shutdown();
    try {
      await new Promise((r) => mockLs.close(r));
    } catch {
      // already closed
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('8. discoverAntigravityProjects filters non-Git ancestor folders, excludedRepos, ignoreConfigFile, and ls-bridge.json', () => {
  const tmp = makeTempDir('orch-discover-');
  const prevExclude = process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS;
  const prevCfg = process.env.AGY_ORCHESTRATOR_CONFIG;
  try {
    const fakeHome = path.join(tmp, 'home');
    const projDir = path.join(fakeHome, '.gemini', 'config', 'projects');
    const srcRoot = path.join(tmp, 'src');
    const childGit = path.join(srcRoot, 'agy-toolkit');
    const childLeafNoGit = path.join(srcRoot, 'notes-leaf');
    const monoRoot = path.join(tmp, 'monorepo');
    const monoSub = path.join(monoRoot, 'pkg-a');
    for (const d of [projDir, childGit, childLeafNoGit, monoSub]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.mkdirSync(path.join(childGit, '.git'));
    fs.mkdirSync(path.join(monoRoot, '.git'));

    const toUri = (p) => new URL(`file:///${p.replace(/\\/g, '/').replace(/^\/?/, '')}`).href;
    const writeProj = (name, id, folder) => {
      fs.writeFileSync(
        path.join(projDir, `${name}.json`),
        JSON.stringify({ id, name, projectResources: { resources: [{ folderUri: toUri(folder) }] } }),
        'utf8',
      );
    };
    writeProj('home', 'p_home', fakeHome);
    writeProj('src-parent', 'p_src', srcRoot);
    writeProj('child-git', 'p_git', childGit);
    writeProj('child-leaf', 'p_leaf', childLeafNoGit);
    writeProj('mono-root', 'p_mono', monoRoot);
    writeProj('mono-sub', 'p_msub', monoSub);

    const discovered = discoverAntigravityProjects(fakeHome).map((p) => p.toLowerCase());
    assert.ok(!discovered.includes(srcRoot.toLowerCase()), 'non-Git strict ancestor (src) must be excluded');
    assert.ok(!discovered.includes(fakeHome.toLowerCase()), 'homeDir must be excluded');
    assert.ok(discovered.includes(childGit.toLowerCase()), 'Git child repo must remain');
    assert.ok(discovered.includes(childLeafNoGit.toLowerCase()), 'non-Git leaf project must remain');
    assert.ok(discovered.includes(monoRoot.toLowerCase()), 'monorepo with own .git must remain');
    assert.ok(discovered.includes(monoSub.toLowerCase()), 'monorepo child must remain');

    // excludedRepos via overrides, env, and fileCfg + ignoreConfigFile
    const cfgFile = path.join(tmp, 'custom-config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        allowedRepos: [childGit, childLeafNoGit, monoRoot],
        dynamicDiscovery: false,
        excludedRepos: ['notes-leaf'],
        lsAddress: '127.0.0.1:41111',
        csrfToken: 'tok_from_file',
        trustProxy: true,
      }),
      'utf8',
    );
    process.env.AGY_ORCHESTRATOR_CONFIG = cfgFile;
    process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS = monoRoot;

    const cfgWithFile = loadConfig({ homeDir: fakeHome, ignoreLsBridge: true });
    assert.deepEqual(
      cfgWithFile.allowedRepos.map((p) => p.toLowerCase()),
      [childGit.toLowerCase()],
    );
    assert.equal(cfgWithFile.lsAddress, '127.0.0.1:41111');
    assert.equal(cfgWithFile.csrfToken, 'tok_from_file');
    assert.equal(cfgWithFile.trustProxy, true);
    assert.equal(cfgWithFile.explicitLsAddress, false);

    delete process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS;
    const cfgIgnored = loadConfig({
      allowedRepos: [childGit, childLeafNoGit],
      excludedRepos: ['notes-leaf'],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    assert.deepEqual(
      cfgIgnored.allowedRepos.map((p) => p.toLowerCase()),
      [childGit.toLowerCase()],
    );
    assert.equal(cfgIgnored.lsAddress, '');
    assert.equal(cfgIgnored.trustProxy, false);

    // readLsBridge parses BOM and does NOT invalidate on dead pid
    const bridgeDir = path.join(tmp, 'bridge-data');
    fs.mkdirSync(bridgeDir, { recursive: true });
    fs.writeFileSync(
      getLsBridgePath(bridgeDir),
      '\uFEFF' +
        JSON.stringify({
          lsAddress: '127.0.0.1:51234',
          csrfToken: 'csrf_bridge_ok',
          projectId: 'proj_1',
          pid: 9999999,
          updatedAt: '2026-12-16T12:00:00Z',
        }),
      'utf8',
    );
    const bridge = readLsBridge(bridgeDir);
    assert.deepEqual(bridge, {
      lsAddress: '127.0.0.1:51234',
      csrfToken: 'csrf_bridge_ok',
      projectId: 'proj_1',
      pid: 9999999,
      updatedAt: '2026-12-16T12:00:00Z',
    });

    const cfgFromBridge = loadConfig({ allowedRepos: [childGit], ignoreConfigFile: true, dataDir: bridgeDir });
    assert.equal(cfgFromBridge.lsAddress, '127.0.0.1:51234');
    assert.equal(cfgFromBridge.csrfToken, 'csrf_bridge_ok');
    assert.equal(cfgFromBridge.explicitLsAddress, false);
  } finally {
    if (prevExclude === undefined) delete process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS;
    else process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS = prevExclude;
    if (prevCfg === undefined) delete process.env.AGY_ORCHESTRATOR_CONFIG;
    else process.env.AGY_ORCHESTRATOR_CONFIG = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('9. ls-bridge hot-reload after ECONNREFUSED/401, incremental transcript cache, st.error, and fila-build snapshot', async () => {
  const tmp = makeTempDir('orch-bridge-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  const filaDir = path.join(tmp, 'fila-build');
  const prevFila = process.env.FILA_BUILD_DIR;
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  // Reserve a port then close it to guarantee ECONNREFUSED
  const deadSrv = http.createServer();
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadAddr = `127.0.0.1:${deadSrv.address().port}`;
  await new Promise((r) => deadSrv.close(r));

  let seq = 1;
  let getConvCalls = 0;
  let unauthorizedCalls = 0;
  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const csrf = req.headers['x-antigravity-csrf-token'];
    if (csrf !== 'csrf_fresh_2') {
      unauthorizedCalls += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      const id = `conv_hot_${seq++}`;
      const promptText = String(body.prompt?.[0]?.text || '');
      const failImmediate = promptText.includes('FAIL_IMMEDIATE');
      const logDir = path.join(brainDir, id, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Hot-reloaded ok' }) + '\n',
        'utf8',
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          conversation: {
            id,
            state: { runState: failImmediate ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' },
          },
        }),
      );
      return;
    }
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      getConvCalls += 1;
      const failImmediate = body.conversationId === 'conv_hot_2';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: body.conversationId,
          state: failImmediate
            ? { runState: 'RUN_STATE_IDLE', error: 'Quota exhausted' }
            : { runState: 'RUN_STATE_IDLE', summary: 'Done' },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const liveAddr = `127.0.0.1:${mockLs.address().port}`;

  try {
    // 1. Prime bridge throttle with deadAddr, then swap ls-bridge.json within 1000ms so CreateConversation hits ECONNREFUSED and hot-reloads
    writeJsonAtomic(getLsBridgePath(dataDir), {
      lsAddress: deadAddr,
      csrfToken: 'csrf_stale_1',
      updatedAt: '2026-12-16T12:00:00Z',
    });

    const config = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      dataDir,
      executionBackend: 'conversation',
      brainDir,
      pollIntervalMs: 50,
    });
    assert.equal(config.lsAddress, deadAddr);
    assert.equal(config.explicitLsAddress, false);

    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config });
    assert.equal(executor.hasConversationService(), true); // primes 1000ms throttle with deadAddr

    // Seed several older completed cycles to confirm _ensureRepoConversationsIdle does NOT query them
    for (let i = 0; i < 4; i++) {
      const old = store.createCycle({ title: `Old ${i}`, repo, plan: 'Old', executorModel: 'gemini-4-neon-high' });
      store.beginRound(old.id, { kind: 'implement', prompt: 'old', model: 'gemini-4-neon-high' });
      store.setConversationId(old.id, `conv_old_${i}`, 1);
      store.finishRound(old.id, 1, { status: 'completed', response: 'ok' });
      store.recordReview(old.id, { verdict: 'approved', summary: 'ok' });
    }

    // Update ls-bridge.json to liveAddr while throttle is active -> deadAddr triggers ECONNREFUSED -> forced reload -> retry succeeds!
    writeJsonAtomic(getLsBridgePath(dataDir), {
      lsAddress: liveAddr,
      csrfToken: 'csrf_fresh_2',
      updatedAt: '2026-12-16T12:05:00Z',
    });

    const cycle = store.createCycle({
      title: 'Hot reload test',
      repo,
      plan: 'Verify transparent LS retry',
      executorModel: 'gemini-4-neon-high',
    });
    executor.startImplementation(cycle.id);
    const done = await executor.waitForCycle(cycle.id, 'not-a-number');
    assert.equal(done.status, 'awaiting_review');
    assert.equal(config.lsAddress, liveAddr);
    assert.equal(config.csrfToken, 'csrf_fresh_2');
    assert.equal(getConvCalls, 1, 'Should NOT have queried historical approved cycles');

    // 1b. HTTP 401 triggers forced ls-bridge reload and single retry; explicitLsAddress never reloads
    config.csrfToken = 'csrf_expired_token';
    const retry401 = await executor._callConversationApi('GetConversation', { conversationId: 'conv_hot_1' });
    assert.equal(retry401.id, 'conv_hot_1');
    assert.equal(unauthorizedCalls, 1, 'First call must hit 401 before reloading token from ls-bridge.json');
    assert.equal(config.csrfToken, 'csrf_fresh_2');

    const explicitCfg = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      lsAddress: deadAddr,
      csrfToken: 'csrf_fixed',
    });
    assert.equal(explicitCfg.explicitLsAddress, true);
    const explicitExec = new LoopExecutor({ store, config: explicitCfg });
    assert.equal(explicitExec.refreshLsFromBridge({ force: true }), false);
    assert.equal(explicitCfg.lsAddress, deadAddr);

    // 2. Immediate st.error on RUN_STATE_IDLE without sawRunning marks round failed with error
    const errCycle = store.createCycle({
      title: 'Immediate error',
      repo,
      plan: 'FAIL_IMMEDIATE',
      executorModel: 'gemini-4-neon-high',
    });
    executor.startImplementation(errCycle.id);
    const errDone = await executor.waitForCycle(errCycle.id, 3);
    assert.equal(errDone.status, 'failed');
    assert.match(errDone.rounds[0].error || '', /Quota exhausted/);

    // 3. Incremental readTranscriptProgress with cache appends and resets on truncation
    const tId = 'conv_inc_test';
    const tLogDir = path.join(brainDir, tId, '.system_generated', 'logs');
    fs.mkdirSync(tLogDir, { recursive: true });
    const tLog = path.join(tLogDir, 'transcript.jsonl');
    const cache = {};
    fs.writeFileSync(
      tLog,
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }] }) + '\n',
      'utf8',
    );
    const p1 = readTranscriptProgress(brainDir, tId, cache);
    assert.deepEqual(p1.steps, ['read_file (DONE)']);
    assert.equal(p1.hasFinalPlanner, false);
    const offset1 = cache.offset;
    assert.ok(offset1 > 0);

    fs.appendFileSync(
      tLog,
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Final answer', input_tokens: 10, output_tokens: 5 }) + '\n',
      'utf8',
    );
    const p2 = readTranscriptProgress(brainDir, tId, cache);
    assert.deepEqual(p2.steps, ['read_file (DONE)']);
    assert.equal(p2.hasFinalPlanner, true);
    assert.equal(p2.finalResponse, 'Final answer');
    assert.equal(p2.usage.output_tokens, 5);
    assert.ok(cache.offset > offset1);

    // Truncate file -> cache resets cleanly
    fs.writeFileSync(
      tLog,
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Fresh' }) + '\n',
      'utf8',
    );
    const p3 = readTranscriptProgress(brainDir, tId, cache);
    assert.deepEqual(p3.steps, []);
    assert.equal(p3.finalResponse, 'Fresh');

    // Error event followed by payload-less PLANNER_RESPONSE status=ERROR preserves transcriptError; healthy DONE clears it
    const errCache = {};
    const tErrId = 'conv_err_planner_test';
    const tErrDir = path.join(brainDir, tErrId, '.system_generated', 'logs');
    fs.mkdirSync(tErrDir, { recursive: true });
    const tErrLog = path.join(tErrDir, 'transcript.jsonl');
    fs.writeFileSync(
      tErrLog,
      JSON.stringify({ type: 'ERROR', error: { message: '429 RESOURCE_EXHAUSTED' } }) +
        '\n' +
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'ERROR' }) +
        '\n',
      'utf8',
    );
    const pErr = readTranscriptProgress(brainDir, tErrId, errCache);
    assert.equal(pErr.transcriptError, '429 RESOURCE_EXHAUSTED');
    assert.equal(pErr.hasFinalPlanner, false);
    assert.equal(pErr.finalResponse, '');

    fs.appendFileSync(
      tErrLog,
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Recovered' }) + '\n',
      'utf8',
    );
    const pRec = readTranscriptProgress(brainDir, tErrId, errCache);
    assert.equal(pRec.transcriptError, '');
    assert.equal(pRec.hasFinalPlanner, true);
    assert.equal(pRec.finalResponse, 'Recovered');

    // 4. readBuildQueueSnapshot (UTF-16LE BOM + dead PID filtering + poll_cycle build_queue)
    process.env.FILA_BUILD_DIR = filaDir;
    assert.equal(readBuildQueueSnapshot(), null);
    fs.mkdirSync(path.join(filaDir, 'fichas'), { recursive: true });
    assert.equal(readBuildQueueSnapshot(), null, 'Empty fila-build returns null');

    const utf16Payload = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(
        JSON.stringify({ Id: 'job_live', Nome: 'Cargo build', Tipo: 'Build', Peso: 2, Pid: process.pid, Estado: 'rodando' }),
        'utf16le',
      ),
    ]);
    fs.writeFileSync(path.join(filaDir, 'fichas', 'live.json'), utf16Payload);
    fs.writeFileSync(
      path.join(filaDir, 'fichas', 'dead.json'),
      JSON.stringify({ id: 'job_dead', nome: 'Stale', peso: 2, pid: 9999999, estado: 'rodando' }),
      'utf8',
    );
    const snap = readBuildQueueSnapshot();
    assert.ok(snap);
    assert.equal(snap.used_points, 2);
    assert.equal(snap.capacity, 4);
    assert.equal(snap.running_count, 1);
    assert.equal(snap.waiting_count, 0);
    assert.equal(snap.running[0].nome, 'Cargo build');

    const { mcp } = createOrchestratorHttpServer({ config, store, executor });
    const pollWithQueue = await mcp.callTool('poll_cycle', { cycle_id: cycle.id, wait_seconds: 0 });
    assert.equal(pollWithQueue.structuredContent.build_queue.used_points, 2);
  } finally {
    if (prevFila === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFila;
    await new Promise((r) => mockLs.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('10. git_diff -uall for nested untracked dir, paths filter, lockfile prioritization, and UTF-8 safe truncation', async () => {
  const tmp = makeTempDir('orch-gitdiff-');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  try {
    // Commit a lockfile first so modifying it creates a large tracked diff
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
    execFileSync('git', ['add', 'package-lock.json'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'add lockfile'], { cwd: repo, windowsHide: true });

    // Modify code file, modify huge lockfile (>30 KB), and add nested untracked file inside new dir
    fs.writeFileSync(path.join(repo, 'app.js'), 'export function add(a, b) {\n  return a + b; // fixed\n}\n', 'utf8');
    const bigLock = Array.from({ length: 700 }, (_, i) => `  "pkg-${i}": "1.0.${i} — lock entry padding line"`).join(',\n');
    fs.writeFileSync(path.join(repo, 'package-lock.json'), `{\n${bigLock}\n}\n`, 'utf8');
    fs.mkdirSync(path.join(repo, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'nested', 'feature.js'), 'export const nestedFeature = "ok";\n', 'utf8');

    const fullSnap = await getGitSnapshot(repo);
    assert.ok(fullSnap.status.includes('src/nested/feature.js'), 'status -uall must list nested untracked file');
    assert.ok(fullSnap.diffStat.includes('package-lock.json'), 'lockfile must remain visible in diffStat');
    assert.ok(fullSnap.diff.includes('return a + b; // fixed'), 'real code diff must appear before lockfile');
    assert.ok(fullSnap.diff.includes('nestedFeature'), 'nested untracked file preview must appear in diff');
    assert.ok(!fullSnap.diff.includes('pkg-699'), 'oversized lockfile diff must be omitted when over 24 KB budget');
    assert.equal(fullSnap.truncated, true);

    // Scoped paths filter
    const scoped = await getGitSnapshot(repo, { paths: ['app.js'] });
    assert.ok(scoped.diff.includes('return a + b; // fixed'));
    assert.ok(!scoped.diff.includes('nestedFeature'));
    assert.ok(!scoped.status.includes('package-lock.json'));

    await assert.rejects(() => getGitSnapshot(repo, { paths: ['../outside.txt'] }), /traversal/i);
    await assert.rejects(() => getGitSnapshot(repo, { paths: ['--cached'] }), /Invalid git_diff path/i);

    // UTF-8 safe truncation: multi-byte chars past 24 KB must not produce U+FFFD replacement chars
    const utf8Lines = Array.from({ length: 400 }, (_, i) => `const msg_${i} = "ação coração revisão 🚀🔥 número ${i}";`).join('\n');
    fs.writeFileSync(path.join(repo, 'app.js'), utf8Lines + '\n', 'utf8');
    const utf8Snap = await getGitSnapshot(repo, { paths: ['app.js'] });
    assert.equal(utf8Snap.truncated, true);
    assert.ok(!utf8Snap.diff.includes('\uFFFD'), 'UTF-8 truncation must not split multi-byte codepoints');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('11. HTTP Mcp-Session-Id 404/DELETE, X-Forwarded trust, OAuth PKCE/LRU/429 rotation, and CLI flags/single-instance guard', async () => {
  const tmp = makeTempDir('orch-hardening-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  const config = loadConfig({ allowedRepos: [repo], host: '127.0.0.1', port: 0, noAuth: true, ignoreConfigFile: true, ignoreLsBridge: true });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, oauth } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Mcp-Session-Id lifecycle: initialize -> valid call -> unknown ID 404 -> no header 200 -> DELETE -> rehydrate 200
    const initRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id');
    assert.ok(sid?.startsWith('mcp_'));

    const okWithSid = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(okWithSid.status, 200);

    const okWithoutSid = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    assert.equal(okWithoutSid.status, 200);

    const unknownSid = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'mcp_expired_after_restart' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
    });
    assert.equal(unknownSid.status, 404);
    const unknownBody = await unknownSid.json();
    assert.equal(unknownBody.error.code, -32001);

    const delRes = await fetch(`${base}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sid },
    });
    assert.equal(delRes.status, 204);

    const afterDel = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    });
    assert.equal(afterDel.status, 200);
    assert.equal(afterDel.headers.get('mcp-session-id'), sid);

    // 2. X-Forwarded-* trusted on loopback, ignored when remoteAddress is non-loopback and trustProxy=false
    const metaLoopback = oauth.getAuthorizationServerMetadata({
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'proxy.ts.net', host: '127.0.0.1:4877' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    assert.equal(metaLoopback.issuer, 'https://proxy.ts.net');
    const metaRemote = oauth.getAuthorizationServerMetadata({
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example', host: '10.0.0.5:4877' },
      socket: { remoteAddress: '203.0.113.10' },
    });
    assert.equal(metaRemote.issuer, 'http://10.0.0.5:4877');

    // 3. OAuth DCR capped at 50 clients (evicts oldest)
    const firstClient = oauth.registerClient({ redirect_uris: ['https://gemini.google.com/cb0'] });
    let lastClient = firstClient;
    for (let i = 1; i <= 54; i++) {
      lastClient = oauth.registerClient({ redirect_uris: [`https://gemini.google.com/cb${i}`] });
    }
    assert.equal(oauth.clients.size, 50);
    assert.equal(oauth.clients.has(firstClient.client_id), false);
    assert.equal(oauth.clients.has(lastClient.client_id), true);

    // 4. PKCE code_verifier RFC 7636 validation + 10-failure pairingCode rotation (429)
    const redirectUri = lastClient.redirect_uris[0];
    const invalidShortVerifier = 'too_short_verifier';
    const shortChallenge = sha256Base64url(invalidShortVerifier);
    let rotatedTo = null;
    oauth.onPairingCodeRotated = (next) => {
      rotatedTo = next;
    };
    const initialPairing = oauth.pairingCode;

    let page = oauth.renderAuthorizePage(
      new URLSearchParams({
        response_type: 'code',
        client_id: lastClient.client_id,
        redirect_uri: redirectUri,
        code_challenge: shortChallenge,
        code_challenge_method: 'S256',
      }),
    );
    let csrf = page.html.match(/name="csrf"\s+value="([^"]+)"/)[1];
    for (let attempt = 1; attempt <= 10; attempt++) {
      const res = oauth.handleAuthorizePost(
        new URLSearchParams({
          csrf,
          client_id: lastClient.client_id,
          redirect_uri: redirectUri,
          code_challenge: shortChallenge,
          code_challenge_method: 'S256',
          response_type: 'code',
          pairing_code: 'BAD0-0000',
        }),
      );
      if (attempt < 10) {
        assert.equal(res.status, 200);
      } else {
        assert.equal(res.status, 429);
      }
      csrf = res.html.match(/name="csrf"\s+value="([^"]+)"/)[1];
    }
    assert.notEqual(oauth.pairingCode, initialPairing);
    assert.equal(rotatedTo, oauth.pairingCode);

    // Approve with rotated code, then verify invalid short code_verifier is rejected even if challenge matches
    const approved = oauth.handleAuthorizePost(
      new URLSearchParams({
        csrf,
        client_id: lastClient.client_id,
        redirect_uri: redirectUri,
        code_challenge: shortChallenge,
        code_challenge_method: 'S256',
        response_type: 'code',
        pairing_code: oauth.pairingCode,
      }),
    );
    assert.equal(approved.status, 302);
    const authCode = new URL(approved.redirect).searchParams.get('code');
    const badVerifierRes = oauth.exchangeToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: lastClient.client_id,
        redirect_uri: redirectUri,
        code: authCode,
        code_verifier: invalidShortVerifier,
      }),
    );
    assert.equal(badVerifierRes.status, 400);
    assert.match(badVerifierRes.json.error_description, /code_verifier/i);

    // 5. CLI parseArgs validates unknown flags, supports --exclude-repos, and runServe rejects live server.json PID
    assert.throws(() => parseArgs(['node', 'cli.mjs', 'serve', '--unknown-flag']), /Unknown flag/);
    const parsedCli = parseArgs(['node', 'cli.mjs', 'serve', '--exclude-repos', 'foo,bar']);
    assert.deepEqual(parsedCli.opts.excludedRepos, ['foo', 'bar']);

    const cliDataDir = path.join(tmp, 'cli-live-guard');
    fs.mkdirSync(cliDataDir, { recursive: true });
    writeJsonAtomic(path.join(cliDataDir, 'server.json'), {
      pid: process.pid, // live parent process != child process pid
      host: '127.0.0.1',
      port: 49999,
    });
    const cliPath = path.resolve(import.meta.dirname, '..', 'src', 'cli.mjs');
    assert.throws(
      () =>
        execFileSync(process.execPath, [cliPath, 'serve', '--port', '0', '--no-auth', '--repos', repo], {
          env: {
            ...process.env,
            AGY_ORCHESTRATOR_DATA_DIR: cliDataDir,
            AGY_ORCHESTRATOR_CONFIG: path.join(cliDataDir, 'config.json'),
          },
          windowsHide: true,
          stdio: 'pipe',
        }),
      (err) => /already running/i.test(String(err.stderr || err.message)),
    );
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('12. Pareto 5-model frontier mapping, fallbackClassifyCycle, CLI --no-analise, and orchestrator_guide policy', async () => {
  const tmp = makeTempDir('orch-pareto-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  try {
    // PARETO_EXECUTOR_ALIASES exposes auto (model-router) + the 5 engineering Pareto combinations
    assert.deepEqual(PARETO_EXECUTOR_ALIASES, {
      auto: 'auto',
      'helium-mid': 'gemini-helium-medium',
      'helium-medium': 'gemini-helium-medium',
      'hydrogen-high': 'gemini-4-hydrogen-high',
      'helium-xhigh': 'gemini-helium-xhigh',
      'neon-high': 'gemini-4-neon-high',
      'neon-xhigh': 'gemini-4-neon-xhigh',
    });

    // Aliases & synonyms normalize strictly onto the Pareto tiers
    assert.equal(resolveExecutorModel('auto'), 'auto');
    assert.equal(resolveExecutorModel('model-router'), 'auto');
    assert.equal(resolveExecutorModel('helium-mid'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('helium-med'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('helium-medium'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('helium-low'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('gemini-helium-low'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('neon-low'), 'gemini-helium-medium');

    assert.equal(resolveExecutorModel('helium'), 'gemini-helium-high');
    assert.equal(resolveExecutorModel('helium-high'), 'gemini-helium-high');
    assert.equal(resolveExecutorModel('helium-xhigh'), 'gemini-helium-xhigh');
    assert.equal(resolveExecutorModel('helium-x-high'), 'gemini-helium-xhigh');
    assert.equal(resolveExecutorModel('gemini-helium-x-high'), 'gemini-helium-xhigh');
    assert.equal(resolveExecutorModel('neon-mid'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('neon-medium'), 'gemini-4-hydrogen-high');

    assert.equal(resolveExecutorModel('neon'), 'gemini-4-neon-xhigh');
    assert.equal(resolveExecutorModel('neon-high'), 'gemini-4-neon-high');
    assert.equal(resolveExecutorModel('neon-xhigh'), 'gemini-4-neon-xhigh');

    // Family + effort combinations
    assert.equal(resolveExecutorModel('helium', 'low'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('helium', 'medium'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('helium', 'high'), 'gemini-helium-high');
    assert.equal(resolveExecutorModel('helium', 'xhigh'), 'gemini-helium-xhigh');
    assert.equal(resolveExecutorModel('gemini-helium-medium', 'high'), 'gemini-helium-high');
    assert.equal(resolveExecutorModel('gemini-helium-medium', 'xhigh'), 'gemini-helium-xhigh');
    assert.equal(resolveExecutorModel('gemini-helium-high', 'xhigh'), 'gemini-helium-xhigh');
    assert.equal(resolveExecutorModel('neon', 'low'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('neon', 'medium'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('neon', 'high'), 'gemini-4-neon-high');
    assert.equal(resolveExecutorModel('neon', 'xhigh'), 'gemini-4-neon-xhigh');

    // Hydrogen High is the T1 engineering workhorse; Hydrogen Low/Medium normalize to Helium Medium
    assert.equal(resolveExecutorModel('hydrogen-mid'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('hydrogen-med'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('hydrogen-medium'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('hydrogen-low'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('gemini-4-hydrogen-medium'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('gemini-4-hydrogen-low'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('hydrogen'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('hydrogen-high'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('hydrogen-xhigh'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('gemini-4-hydrogen-high'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('gemini-4-hydrogen-xhigh'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('hydrogen', 'medium'), 'gemini-helium-medium');
    assert.equal(resolveExecutorModel('hydrogen', 'high'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('gemini-4-hydrogen-medium', 'high'), 'gemini-4-hydrogen-high');

    // Dynamic model-router integration via executor="auto" / defaultExecutor="auto"
    assert.equal(
      classifyCycleWithModelRouter({
        title: 'Run deterministic agy-vision QA',
        plan: 'Execute av_check_dump and av_check_l10n across --qa-dump outputs.',
      }).modelId,
      'gemini-helium-medium',
    );

    // Direct fallbackClassifyCycle calibration (AGY-EVAL-2026 5-tier engineering Pareto + literary L10N)
    assert.equal(
      fallbackClassifyCycle('Run deterministic agy-vision QA\nExecute av_check_dump and av_check_l10n across --qa-dump outputs.').modelId,
      'gemini-helium-medium',
    );
    assert.equal(
      fallbackClassifyCycle('Summarize repo\nList files and fix typo in README').modelId,
      'gemini-helium-medium',
    );
    assert.equal(
      fallbackClassifyCycle('Implement VWF binary parser\nImplement binary search index parser and unit tests across 4 files.').modelId,
      'gemini-4-hydrogen-high',
    );
    assert.equal(
      fallbackClassifyCycle('Add CRC32 checksum helper and compaction tool across src/store.mjs and src/cli.mjs').modelId,
      'gemini-4-hydrogen-high',
    );
    assert.equal(
      fallbackClassifyCycle('ISO reinsertion & xdelta\nRun inserir-iso pointer table calculation and generate xdelta patch.').modelId,
      'gemini-helium-xhigh',
    );
    assert.equal(
      fallbackClassifyCycle('System architecture redesign\nDesign new plugin architecture and /watcher objective checklist.').modelId,
      'gemini-helium-xhigh',
    );
    assert.equal(
      fallbackClassifyCycle('/desempenho\nProfile hot-path frametime bottleneck and optimize branch-and-bound solver.').modelId,
      'gemini-4-neon-high',
    );
    assert.equal(
      fallbackClassifyCycle('WAL & MVCC snapshot isolation\nImplement write-ahead log crash recovery and MVCC transactions.').modelId,
      'gemini-4-neon-high',
    );
    assert.equal(
      fallbackClassifyCycle('Debug intermittent heisenbug\nFind root cause of subtle bug; retry after initial failure.').modelId,
      'gemini-4-neon-high',
    );
    assert.equal(
      fallbackClassifyCycle('Fix SPU2 DMA deadlock\nFix race condition in SPU2 DMA and Vulkan barrier synchronization in ps2recomp.').modelId,
      'gemini-4-neon-xhigh',
    );
    assert.equal(
      fallbackClassifyCycle('Harden OAuth JWT crypto\nAudit OAuth PKCE and JWT signature verification for security vulnerabilities.').modelId,
      'gemini-4-neon-xhigh',
    );
    assert.equal(
      fallbackClassifyCycle('Full repository /auditoria\nRun ponytail-audit across the entire repository.').modelId,
      'gemini-4-neon-xhigh',
    );
    assert.equal(
      fallbackClassifyCycle('2nd retry escalation\nNeon High failed on lock-free ring buffer; escalate after neon-high failed.').modelId,
      'gemini-4-neon-xhigh',
    );
    assert.equal(
      fallbackClassifyCycle('Retry after neon-high failure\nPrevious helium-xhigh attempt failed to converge.').modelId,
      'gemini-4-neon-xhigh',
    );
    assert.equal(
      fallbackClassifyCycle('Escalate architecture migration\nPrevious helium-xhigh failed on binary pointer migration.').modelId,
      'gemini-4-neon-xhigh',
    );
    const debugTrad = fallbackClassifyCycle('Debug root cause of subtle bug in traducao pipeline');
    assert.equal(debugTrad.modelId, 'gemini-4-neon-high');
    assert.equal(debugTrad.isTranslation, false);
    assert.equal(
      fallbackClassifyCycle('Translate scenes following the existing glossary\nTranslate NPC dialogue in gametrans following the existing glossary.').modelId,
      'gemini-helium-high',
    );
    assert.equal(
      fallbackClassifyCycle('Create Localization Bible\nAuthor Localization Bible and Living Glossary for Chapter 1.').modelId,
      'gemini-4-carbon-high',
    );
    assert.equal(
      fallbackClassifyCycle('Key scenes and Step 4\nTranslate dramatic key scenes of the climax, cross-scene voice review, Stage 3A, and Step 4 tie-breaker.').modelId,
      'gemini-4-neon-high',
    );
    assert.equal(
      fallbackClassifyCycle('Poetry and kakekotoba\nTranslate poems, jokes, and kakekotoba wordplay in literary localization.').modelId,
      'gemini-4-carbon-high',
    );
    assert.deepEqual(
      {
        modelId: fallbackClassifyCycle('Poetry pass\nTranslate poems, jokes, and puns for chapter 2').modelId,
        isTranslation: fallbackClassifyCycle('Poetry pass\nTranslate poems, jokes, and puns for chapter 2').isTranslation,
      },
      { modelId: 'gemini-4-carbon-high', isTranslation: true },
    );
    assert.equal(
      fallbackClassifyCycle('Stage 3B audit\nRun Stage 3B source confrontation for chapter 4').modelId,
      'gemini-4-neon-high',
    );
    assert.equal(
      fallbackClassifyCycle('Etapa 3A\nExecutar etapa 3a na cena 12').modelId,
      'gemini-4-neon-high',
    );
    assert.equal(
      fallbackClassifyCycle('Abertura literária\nRevisar abertura literária do capítulo 1').modelId,
      'gemini-4-neon-high',
    );
    assert.equal(
      fallbackClassifyCycle('Cross-scene voice review\nRun cross-scene voice review for act 2').modelId,
      'gemini-4-neon-high',
    );
    assert.throws(
      () => resolveExecutorModel('opus-high', '', { allowTranslationModels: false }),
      /neon-high, or neon-xhigh/,
    );
    assert.equal(
      resolveCycleExecutorModel({
        executor: 'auto',
        title: 'Implement VWF binary parser',
        plan: 'Implement binary search index parser and unit tests across 4 files.',
      }),
      'gemini-4-hydrogen-high',
    );
    assert.equal(
      resolveCycleExecutorModel({
        executor: 'auto',
        title: 'ISO reinsertion & xdelta',
        plan: 'Run inserir-iso pointer table calculation and generate xdelta patch.',
      }),
      'gemini-helium-xhigh',
    );
    assert.equal(
      resolveCycleExecutorModel({
        executor: 'auto',
        title: 'Fix SPU2 DMA deadlock',
        plan: 'Fix race condition in SPU2 DMA and Vulkan barrier synchronization in ps2recomp.',
      }),
      'gemini-4-neon-xhigh',
    );
    assert.equal(
      resolveCycleExecutorModel({
        executor: 'auto',
        title: 'Passo 2 cenas gerais',
        plan: 'Passo 2: traduzir diálogos das cenas sc_010..sc_020 (JP -> PT-BR) via scene_submit_step no gametrans.',
      }),
      'gemini-helium-high',
    );
    assert.equal(
      resolveCycleExecutorModel({
        executor: 'auto',
        title: 'Cenas-chave e Passo 4',
        plan: 'Traduzir as cenas-chave do clímax, revisão cross-scene e desempate do Passo 4 da abertura literária.',
      }),
      'gemini-4-neon-high',
    );
    assert.equal(
      resolveCycleExecutorModel({
        executor: 'auto',
        title: 'Poemas e trocadilhos',
        plan: 'Traduzir poemas, piadas e trocadilhos kakekotoba na localização literária.',
      }),
      'gemini-4-carbon-high',
    );
    assert.equal(
      resolveCycleExecutorModel({
        executor: 'auto',
        title: 'Bíblia de Localização',
        plan: 'Criar Bíblia de Localização e Glossário Vivo garantindo tom narrativo para o capítulo 1.',
      }),
      'gemini-4-carbon-high',
    );
    const skippedRes = classifyCycleWithModelRouter({
      title: 'Fix SPU2 DMA deadlock',
      plan: 'Fix SPU2 DMA race condition [keep-model]',
    });
    assert.equal(skippedRes.skipped, true);
    assert.equal(skippedRes.modelId, 'gemini-4-hydrogen-high');
    const disabledRes = classifyCycleWithModelRouter({
      title: 'Fix SPU2 DMA deadlock',
      plan: 'Fix SPU2 DMA race condition',
      config: { enabled: false },
    });
    assert.equal(disabledRes.skipped, true);
    assert.equal(disabledRes.modelId, 'gemini-4-hydrogen-high');

    const prevCfgEnv = process.env.AGY_ORCHESTRATOR_CONFIG;
    const legacyCfgPath = path.join(tmp, 'legacy-hydrogen-config.json');
    fs.writeFileSync(legacyCfgPath, JSON.stringify({ defaultExecutor: 'hydrogen-high' }), 'utf8');
    process.env.AGY_ORCHESTRATOR_CONFIG = legacyCfgPath;
    try {
      const legacyLoaded = loadConfig({ allowedRepos: [repo], ignoreLsBridge: true });
      assert.equal(legacyLoaded.defaultExecutor, 'gemini-4-hydrogen-high');
      fs.writeFileSync(legacyCfgPath, JSON.stringify({ defaultExecutor: 'gemini-4-hydrogen-medium' }), 'utf8');
      const legacyIdLoaded = loadConfig({ allowedRepos: [repo], ignoreLsBridge: true });
      assert.equal(legacyIdLoaded.defaultExecutor, 'gemini-helium-medium');
    } finally {
      if (prevCfgEnv === undefined) delete process.env.AGY_ORCHESTRATOR_CONFIG;
      else process.env.AGY_ORCHESTRATOR_CONFIG = prevCfgEnv;
    }

    // Explicit carbon / orchestrator aliases remain accepted
    assert.equal(resolveExecutorModel('carbon'), 'gemini-4-carbon-high');
    assert.equal(resolveExecutorModel('carbon-high'), 'gemini-4-carbon-high');
    assert.equal(resolveExecutorModel('orchestrator-argon'), 'gemini-pro-orchestrator-argon');

    // CLI --no-analise flag & loadConfig autoAnalise precedence
    const parsedNoAnalise = parseArgs(['node', 'cli.mjs', 'serve', '--no-analise']);
    assert.equal(parsedNoAnalise.opts.autoAnalise, false);

    const cfgDefaultTrue = loadConfig({
      allowedRepos: [repo],
      autoAnalise: true,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    assert.equal(cfgDefaultTrue.autoAnalise, true);

    const cfgEnvOff = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    assert.equal(cfgEnvOff.autoAnalise, false); // from AGY_ORCHESTRATOR_AUTO_ANALISE='0'

    // Guide detection helper
    const detected = detectAnaliseGuides(['src/app.mjs', 'src/style.css', 'native/core.cpp', 'scripts/build.ps1']);
    assert.deepEqual(detected.guides, ['cpp.md', 'js-ts.md', 'powershell.md']);
    assert.equal(detected.uiTouched, true);

    // orchestrator_guide exposes recommended_executors and Pareto policy
    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config: cfgDefaultTrue });
    const { mcp } = createOrchestratorHttpServer({ config: cfgDefaultTrue, store, executor });
    const guide = (await mcp.callTool('orchestrator_guide', {})).structuredContent;
    assert.deepEqual(guide.recommended_executors, {
      auto: 'auto',
      'helium-medium': 'gemini-helium-medium',
      'hydrogen-high': 'gemini-4-hydrogen-high',
      'helium-xhigh': 'gemini-helium-xhigh',
      'neon-high': 'gemini-4-neon-high',
      'neon-xhigh': 'gemini-4-neon-xhigh',
    });
    assert.equal(guide.auto_analise_default, true);
    assert.ok(guide.model_selection_policy.auto);
    assert.ok(guide.model_selection_policy['helium-medium']);
    assert.ok(guide.model_selection_policy['hydrogen-high']);
    assert.ok(guide.model_selection_policy['helium-xhigh']);
    assert.ok(guide.model_selection_policy['neon-high']);
    assert.ok(guide.model_selection_policy['neon-xhigh']);
    assert.ok(guide.analise_policy, 'orchestrator_guide must expose analise_policy');
    assert.match(guide.analise_policy, /Model="inherit"/);
    assert.ok(guide.autonomous_loop_policy, 'orchestrator_guide must expose autonomous_loop_policy');
    assert.match(guide.autonomous_loop_policy, /plan_queue/i);
    assert.match(guide.autonomous_loop_policy, /wait_mode="detached"/i);
    assert.ok(guide.detached_execution_policy, 'orchestrator_guide must expose detached_execution_policy');
    assert.match(guide.detached_execution_policy, /Fire-and-Yield/i);
    assert.match(guide.detached_execution_policy, /maxWallTimeoutSec=0/i);
    assert.equal(guide.default_wait_mode, 'detached');
    assert.ok(guide.workflow.some((step) => /DETACHED FIRE-AND-YIELD/i.test(step)));
    assert.ok(guide.workflow.some((step) => /AUTONOMOUS FULL-PLAN LOOP/i.test(step)));
    assert.ok(
      guide.workflow.some((step) => /^3\.\s+/i.test(step) && /unified-build cycles\/phases/i.test(step)),
      'orchestrator_guide workflow step 3 must mandate unified-build batching for multi-change tasks',
    );
    assert.ok(guide.fast_unified_build_policy, 'orchestrator_guide must expose fast_unified_build_policy');
    assert.match(guide.fast_unified_build_policy, /CARGO_TARGET_DIR/);
    assert.match(guide.fast_unified_build_policy, /%TEMP%\\<repo>_cargo_target/);
    assert.match(guide.fast_unified_build_policy, /fast-release/i);
    assert.match(guide.fast_unified_build_policy, /lto\s*=\s*false/i);
    assert.match(guide.fast_unified_build_policy, /unified build/i);
    assert.ok(guide.user_response_style_policy, 'orchestrator_guide must expose user_response_style_policy');
    assert.match(guide.user_response_style_policy, /Two-layer communication contract/i);
    assert.match(guide.user_response_style_policy, /what was done.*what was fixed.*what was NOT done/i);
    assert.match(guide.user_response_style_policy, /another dedicated session/i);
    assert.match(guide.user_response_style_policy, /every modified\/created file/i);
    assert.ok(
      guide.workflow.some((step) => /^8\.\s+HUMANIZED FINAL USER REPORT:/i.test(step) && /what was not done\/fixed/i.test(step)),
      'orchestrator_guide workflow must include step 8 for humanized final user report',
    );
    assert.match(guide.translation_executors.quota_fallback_chain, /gemini-4-neon-high.*gemini-helium-high/);
    const approvedPoll = summarizeCycleForPoll(
      { id: 'c_app', title: 'Done', repoName: 'repo', status: 'approved', iteration: 1, maxIterations: 3, executorModel: 'gemini-helium-high', conversationId: 'conv_1', rounds: [] },
      false,
    );
    assert.match(approvedPoll.next_action, /start_cycle\(wait_mode="detached"\)/i);
    assert.match(approvedPoll.next_action, /plan_queue\(action="enqueue"/i);
    assert.match(approvedPoll.next_action, /user_response_style_policy/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('13. post-session /analise gate: single master session with in-session same-model/effort subagent (approved, fixed, safe stop)', async () => {
  const tmp = makeTempDir('orch-analise-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  const createdReqs = [];
  const cancelReqs = [];
  const convStates = new Map();
  let seq = 1;
  let analiseMode = 'approve'; // 'approve' | 'must_fix' | 'hold_master'

  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      createdReqs.push(body);
      const id = `conv_an_${seq++}`;
      convStates.set(id, { id, polls: 0, cancelled: false, mode: analiseMode });

      const logDir = path.join(brainDir, id, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Working', tool_calls: [{ name: 'read_file' }] }) + '\n',
        'utf8',
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } } }));
      return;
    }

    if (req.url === '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation') {
      cancelReqs.push(body.cascadeId);
      const rec = convStates.get(body.cascadeId);
      if (rec) rec.cancelled = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    if (req.url === '/product.v1.ConversationService/GetConversation') {
      const rec = convStates.get(body.conversationId);
      if (!rec) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found', message: 'unknown' }));
        return;
      }
      rec.polls += 1;
      if (rec.cancelled) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rec.id, state: { runState: 'RUN_STATE_IDLE' } }));
        return;
      }
      if (rec.mode === 'hold_master') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rec.id, state: { runState: 'RUN_STATE_RUNNING' } }));
        return;
      }
      if (rec.polls >= 2) {
        const subDir = path.join(brainDir, rec.id, '.system_generated', 'subagents');
        fs.mkdirSync(subDir, { recursive: true });
        const logFile = path.join(brainDir, rec.id, '.system_generated', 'logs', 'transcript.jsonl');
        let replyText = '';
        if (rec.mode === 'approve') {
          fs.writeFileSync(path.join(repo, 'app.js'), 'export function add(a, b) {\n  return a + b; // impl_v1\n}\n', 'utf8');
          const decoySubId = 'sub_explorer_1';
          fs.writeFileSync(
            path.join(subDir, `${decoySubId}.json`),
            JSON.stringify({ conversationId: decoySubId, subagentDescriptor: { role: 'Codebase Researcher', typeName: 'research' }, state: 'SUBAGENT_STATE_ALIVE' }),
            'utf8',
          );
          const decoyLogDir = path.join(brainDir, decoySubId, '.system_generated', 'logs');
          fs.mkdirSync(decoyLogDir, { recursive: true });
          fs.writeFileSync(
            path.join(decoyLogDir, 'transcript.jsonl'),
            JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Found 3 files in src/.' }) + '\n',
            'utf8',
          );
          const subId = 'sub_analise_1';
          fs.writeFileSync(
            path.join(subDir, `${subId}.json`),
            JSON.stringify({ conversationId: subId, subagentDescriptor: { role: 'Clean Code Reviewer', typeName: 'research' }, state: 'SUBAGENT_STATE_ALIVE' }),
            'utf8',
          );
          const subLogDir = path.join(brainDir, subId, '.system_generated', 'logs');
          fs.mkdirSync(subLogDir, { recursive: true });
          fs.writeFileSync(
            path.join(subLogDir, 'transcript.jsonl'),
            JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Sent report via send_message.' }) + '\n',
            'utf8',
          );
          fs.writeFileSync(
            path.join(subLogDir, 'transcript_full.jsonl'),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [{ name: 'send_message', args: { Recipient: rec.id, Message: 'APROVADO — 0 pontos\nConferido app.js e diff completo.' } }],
            }) +
              '\n' +
              JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Sent report via send_message.' }) +
              '\n',
            'utf8',
          );
          replyText = 'Implemented add(a, b).\n**/analise:** APROVADO — 0 pontos';
        } else if (rec.mode === 'must_fix') {
          const subId = 'sub_analise_2';
          fs.writeFileSync(
            path.join(subDir, `${subId}.json`),
            JSON.stringify({ conversationId: subId, subagentDescriptor: { role: 'Clean Code Reviewer', typeName: 'research' }, state: 'SUBAGENT_STATE_ALIVE' }),
            'utf8',
          );
          const subLogDir = path.join(brainDir, subId, '.system_generated', 'logs');
          fs.mkdirSync(subLogDir, { recursive: true });
          fs.writeFileSync(
            path.join(subLogDir, 'transcript.jsonl'),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              content: '## Fez o que ela pediu\nOK\n\n## Qualidade\n- Must (`app.js:2`): falta validar Number(a) + Number(b).\n\n## Não julgado\n- Nenhum.',
            }) + '\n',
            'utf8',
          );
          fs.writeFileSync(
            path.join(repo, 'app.js'),
            'export function add(a, b) {\n  return Number(a) + Number(b); // fixed_by_analise\n}\n',
            'utf8',
          );
          replyText = 'Validated numeric inputs.\n/analise:\n- app.js:2: corrigido (coercao para Number)\nTests: 1/1 passed';
        }
        fs.appendFileSync(
          logFile,
          JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: replyText }) + '\n',
          'utf8',
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rec.id, state: { runState: 'RUN_STATE_IDLE', summary: 'Done' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: rec.id, state: { runState: 'RUN_STATE_RUNNING' } }));
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsAddress = `127.0.0.1:${mockLs.address().port}`;

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'conversation',
    lsAddress,
    csrfToken: 'csrf_analise',
    brainDir,
    pollIntervalMs: 50,
    autoAnalise: true,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { mcp } = createOrchestratorHttpServer({ config, store, executor });

  try {
    // Case A: single master session in helium-high with in-session /analise subagent returning APROVADO — 0 pontos
    analiseMode = 'approve';
    const startA = (
      await mcp.callTool('start_cycle', {
        title: 'Fix addition cleanly',
        repo: path.basename(repo),
        plan: 'Fix add(a, b) to return a + b.',
        acceptance_criteria: ['add(2, 3) === 5'],
        executor: 'helium-high',
      })
    ).structuredContent;
    assert.equal(startA.auto_analise, true);

    const pollA = (await mcp.callTool('poll_cycle', { cycle_id: startA.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(pollA.status, 'awaiting_review');
    assert.equal(createdReqs.length, 1, 'Single-session policy must open EXACTLY 1 CreateConversation');
    assert.equal(createdReqs[0].model, 'gemini-helium-high');
    const promptA = createdReqs[0].prompt[0].text;
    assert.ok(promptA.includes('Mandatory In-Session /analise Subagent Gate'), 'Prompt must inject in-session /analise gate');
    assert.ok(promptA.includes('Model: "inherit"'), 'In-session /analise must require Model: "inherit"');
    assert.ok(promptA.includes('Never emit an intermediate text-only message'), 'Prompt must include anti-early-termination rule');

    assert.equal(pollA.latest_round.analise.ran, true);
    assert.equal(pollA.latest_round.analise.mode, 'in_session_subagent');
    assert.equal(pollA.latest_round.analise.model, 'gemini-helium-high');
    assert.equal(pollA.latest_round.analise.passed, true);
    assert.equal(pollA.latest_round.analise.verdict, 'approved');
    assert.equal(pollA.latest_round.analise.fixApplied, false);
    assert.equal(pollA.latest_round.analise.subagentConversationId, 'sub_analise_1');
    assert.match(pollA.latest_round.analise.report, /APROVADO — 0 pontos/);

    // Case B: child subagent returns Must finding -> master session in helium-xhigh fixes it in-session (still 1 CreateConversation!)
    createdReqs.length = 0;
    analiseMode = 'must_fix';
    const startB = (
      await mcp.callTool('start_cycle', {
        title: 'Validate numeric add',
        repo: path.basename(repo),
        plan: 'Fix add(a, b) and validate numeric arguments.',
        executor: 'helium-xhigh',
        run_analise: true,
      })
    ).structuredContent;

    const pollB = (await mcp.callTool('poll_cycle', { cycle_id: startB.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(pollB.status, 'awaiting_review');
    assert.equal(createdReqs.length, 1, 'Single-session policy must NOT open extra /analise or /analise-fix conversations');
    assert.equal(createdReqs[0].model, 'gemini-helium-xhigh');

    assert.equal(pollB.latest_round.analise.ran, true);
    assert.equal(pollB.latest_round.analise.mode, 'in_session_subagent');
    assert.equal(pollB.latest_round.analise.model, 'gemini-helium-xhigh');
    assert.equal(pollB.latest_round.analise.passed, false);
    assert.equal(pollB.latest_round.analise.verdict, 'fixed');
    assert.equal(pollB.latest_round.analise.fixApplied, true);
    assert.equal(pollB.latest_round.analise.subagentConversationId, 'sub_analise_2');
    assert.match(pollB.latest_round.analise.fixSummary, /corrigido/);
    assert.ok(pollB.latest_round.diff_preview.includes('fixed_by_analise'), 'Diff must reflect in-session fix');

    // Case B2: Must findings without explicit "corrigido" in master response must NOT claim fixApplied=true
    const unfixedCycle = store.getCycle(startB.cycle_id);
    const unfixedRes = await executor._runPostSessionAnalise(
      unfixedCycle,
      unfixedCycle.rounds[0],
      { backend: 'conversation', stopped: false, stopping: false },
      'Done without reporting any fix.',
    );
    assert.equal(unfixedRes.analise.passed, false);
    assert.equal(unfixedRes.analise.fixApplied, false);
    assert.equal(unfixedRes.analise.verdict, 'findings');
    assert.equal(unfixedRes.analise.subagentConversationId, 'sub_analise_2');

    // Case B3: fallback ANALISE_MODEL defaults to gemini-4-neon-high when round/cycle model is unset
    const fallbackModelRes = await executor._runPostSessionAnalise(
      { ...unfixedCycle, executorModel: '' },
      { ...unfixedCycle.rounds[0], model: '' },
      { backend: 'conversation', stopped: false, stopping: false },
      'Done without reporting any fix.',
    );
    assert.equal(fallbackModelRes.analise.model, 'gemini-4-neon-high');

    // Case C: Safe stop while master session is running cancels the master conversation remotely
    createdReqs.length = 0;
    cancelReqs.length = 0;
    analiseMode = 'hold_master';
    const startC = (
      await mcp.callTool('start_cycle', {
        title: 'Stop during master',
        repo: path.basename(repo),
        plan: 'Edit app.js then stop during master.',
        executor: 'helium-high',
      })
    ).structuredContent;

    const deadline = Date.now() + 5000;
    while ((createdReqs.length < 1 || !store.getCycle(startC.cycle_id)?.conversationId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(createdReqs.length, 1);
    const masterConvId = store.getCycle(startC.cycle_id).conversationId;
    assert.ok(masterConvId, 'Master conversationId must be recorded before stopping');
    const stopRes = (await mcp.callTool('control_cycle', { cycle_id: startC.cycle_id, action: 'stop' })).structuredContent;
    assert.equal(stopRes.ok, true);
    const afterStop = await executor.waitForCycle(startC.cycle_id, 5);
    assert.equal(afterStop.status, 'stopped');
    assert.ok(cancelReqs.includes(masterConvId), 'Stop must remotely cancel active master conversation');
  } finally {
    executor.shutdown();
    await new Promise((r) => mockLs.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('14. /analise regressions: build.mjs & UTF-8 filenames in patch, prompt footer preservation, CLI resume restoration, and default autoAnalise', async () => {
  const tmp = makeTempDir('orch-analise-reg-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
  initGitRepo(repo);

  try {
    // 1. Default autoAnalise=true when AGY_ORCHESTRATOR_AUTO_ANALISE is unset
    const prevAutoEnv = process.env.AGY_ORCHESTRATOR_AUTO_ANALISE;
    delete process.env.AGY_ORCHESTRATOR_AUTO_ANALISE;
    try {
      const cfg = loadConfig({ allowedRepos: [repo], ignoreConfigFile: true, ignoreLsBridge: true });
      assert.equal(cfg.autoAnalise, true);
    } finally {
      process.env.AGY_ORCHESTRATOR_AUTO_ANALISE = prevAutoEnv;
    }

    // 2. build.mjs and non-ASCII filename (ação.js) appear in diff/patch; dist/bundle.js excluded from analise patch
    fs.writeFileSync(path.join(repo, 'src', 'build.mjs'), 'export const step = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ação.js'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"name":"t"}\n', 'utf8');
    execFileSync('git', ['add', 'src/build.mjs', 'ação.js', 'package-lock.json'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'add build and utf8 files'], { cwd: repo, windowsHide: true });

    fs.writeFileSync(path.join(repo, 'src', 'build.mjs'), 'export const step = 2; // updated\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ação.js'), 'export const ok = 2; // acentuado\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"name":"t","v":2}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'dist', 'bundle.js'), 'console.log("dist_noise_ignored");\n', 'utf8');

    const gitSnap = await getGitSnapshot(repo);
    assert.ok(gitSnap.diff.includes('acentuado'), 'getGitSnapshot must include non-ASCII filename diff alongside lockfile');
    const analiseSnap = await getAnaliseSnapshot(repo);
    assert.ok(analiseSnap.patchText.includes('src/build.mjs'), 'build.mjs must NOT be excluded as build* directory');
    assert.ok(analiseSnap.patchText.includes('step = 2'), 'build.mjs diff body must be present');
    assert.ok(analiseSnap.patchText.includes('acentuado'), 'UTF-8 filename diff must be present in analise patch');
    assert.ok(!analiseSnap.patchText.includes('dist_noise_ignored'), 'dist/ build directory must remain excluded');

    // 3. Untracked symlink outside repo must not leak external content
    const outsideFile = path.join(tmp, 'secret_outside.txt');
    fs.writeFileSync(outsideFile, 'OUTSIDE_LEAK_CONTENT_999\n', 'utf8');
    const linkPath = path.join(repo, 'escape_link.txt');
    try {
      fs.symlinkSync(outsideFile, linkPath);
      const symGit = await getGitSnapshot(repo);
      const symAnalise = await getAnaliseSnapshot(repo);
      assert.ok(!symGit.diff.includes('OUTSIDE_LEAK_CONTENT_999'), 'git_diff must not follow untracked symlinks');
      assert.ok(!symAnalise.patchText.includes('OUTSIDE_LEAK_CONTENT_999'), 'analise patch must not follow untracked symlinks');
    } catch (err) {
      // On Windows without Developer Mode, symlinkSync can throw EPERM; skip only symlink assertion
      if (err?.code !== 'EPERM') throw err;
    }

    // 4. Huge plan / analiseReport must never truncate mandatory Instruções footer
    const hugeText = 'X'.repeat(30_000);
    const pAnalise = buildAnalisePrompt({
      cycle: { repo, plan: hugeText, acceptanceCriteria: [] },
      branch: 'main',
      patchPath: path.join(tmp, 'p.patch'),
      diffStat: hugeText,
      guides: ['js-ts.md'],
      uiTouched: false,
    });
    assert.ok(pAnalise.includes('APPROVED — 0 findings'), 'buildAnalisePrompt must preserve output contract footer');
    assert.ok(pAnalise.includes('Strictly read-only mode'), 'buildAnalisePrompt must preserve read-only rule');
    assert.ok(pAnalise.includes('"Spec Compliance"') && pAnalise.includes('"Code Quality"') && pAnalise.includes('"Not Evaluated"'), 'buildAnalisePrompt must use English section names');

    const pFix = buildAnaliseFixPrompt({
      cycle: { repo, repoName: 'repo', title: 'Big fix' },
      analiseReport: hugeText,
    });
    assert.ok(pFix.includes('Do NOT run git commit or git push'), 'buildAnaliseFixPrompt must preserve no-commit rule');
    assert.ok(pFix.includes('`fixed`') && pFix.includes('`false_positive (<reason>)`') && pFix.includes('`not_fixed (<reason>)`'), 'buildAnaliseFixPrompt must use English status tokens');

    // 5. CLI backend with autoAnalise=true stays on single master session and preserves primary conversationId
    const cliMockPath = path.join(tmp, 'mock-agy-analise.mjs');
    const cliLogPath = path.join(tmp, 'cli-calls.jsonl');
    fs.writeFileSync(
      cliMockPath,
      `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const convIdx = args.indexOf('--conversation');
const resumeId = convIdx >= 0 ? args[convIdx + 1] : null;
const cid = resumeId || 'conv_cli_main_impl';
fs.appendFileSync(${JSON.stringify(cliLogPath)}, JSON.stringify({ resumeId, cid }) + '\\n');
console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'mock' } }));
fs.writeFileSync(path.join(process.cwd(), 'app.js'), 'export const v = ' + (resumeId ? 2 : 1) + ';\\n', 'utf8');
console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Impl done ' + cid + '\\n/analise: APROVADO — 0 pontos' } }));
`,
      'utf8',
    );

    const cliCfg = loadConfig({
      allowedRepos: [repo],
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      executionBackend: 'cli',
      agyBin: [process.execPath, cliMockPath],
      autoAnalise: true,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config: cliCfg });
    const { mcp } = createOrchestratorHttpServer({ config: cliCfg, store, executor });

    const started = (
      await mcp.callTool('start_cycle', {
        title: 'CLI analise resume test',
        repo: path.basename(repo),
        plan: 'Update app.js in CLI mode.',
        executor: 'helium-high',
      })
    ).structuredContent;
    const poll1 = (await mcp.callTool('poll_cycle', { cycle_id: started.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(poll1.status, 'awaiting_review');
    assert.equal(poll1.latest_round.analise.verdict, 'approved');
    assert.equal(poll1.latest_round.analise.mode, 'in_session_subagent');
    assert.equal(poll1.conversation_id, 'conv_cli_main_impl', 'Must keep primary conversationId under single-session policy');

    // Carbon requests changes -> CLI startFix must resume conv_cli_main_impl
    await mcp.callTool('submit_review', {
      cycle_id: started.cycle_id,
      verdict: 'changes_requested',
      summary: 'Adjust value',
      feedback: 'Set v = 2',
    });
    const poll2 = (await mcp.callTool('poll_cycle', { cycle_id: started.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(poll2.status, 'awaiting_review');
    const calls = fs
      .readFileSync(cliLogPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(calls.length, 2, 'Expected single CLI invocation per round (round1 impl + round2 fix)');
    assert.equal(calls[1].resumeId, 'conv_cli_main_impl', 'Round 2 fix must resume main implementer session');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('15. parent conversation waits for active child subagents before settledIdle and hot-reloads config.json preferences', async () => {
  const tmp = makeTempDir('orch-subagent-hotreload-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  const liveCfgPath = path.join(tmp, 'live-config.json');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  const prevCfgEnv = process.env.AGY_ORCHESTRATOR_CONFIG;
  const prevAutoEnv = process.env.AGY_ORCHESTRATOR_AUTO_ANALISE;

  const childId = 'conv_child_alive_1';
  const killedChildId = 'conv_child_killed_1';
  let parentId = null;
  let analiseId = null;
  let parentPolls = 0;
  let analisePolls = 0;
  let killedChildQueried = false;
  let parentSettledAfterWakeup = false;

  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      const title = String(body.title || '');
      const isAnalise = title.includes('[Carbon /analise #');
      const id = isAnalise ? 'conv_sub_analise_1' : 'conv_parent_sub_1';
      if (isAnalise) {
        analiseId = id;
      } else {
        parentId = id;
        // Create parent transcript and subagent descriptors (one ALIVE, one KILLED)
        const pLogDir = path.join(brainDir, id, '.system_generated', 'logs');
        const pSubDir = path.join(brainDir, id, '.system_generated', 'subagents');
        const cLogDir = path.join(brainDir, childId, '.system_generated', 'logs');
        fs.mkdirSync(pLogDir, { recursive: true });
        fs.mkdirSync(pSubDir, { recursive: true });
        fs.mkdirSync(cLogDir, { recursive: true });
        fs.writeFileSync(
          path.join(pLogDir, 'transcript.jsonl'),
          JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Delegating to child', tool_calls: [{ name: 'invoke_subagent' }] }) + '\n',
          'utf8',
        );
        fs.writeFileSync(
          path.join(pSubDir, `${childId}.json`),
          JSON.stringify({
            conversationId: childId,
            subagentDescriptor: { role: 'Codebase Researcher', typeName: 'research' },
            state: 'SUBAGENT_STATE_ALIVE',
          }),
          'utf8',
        );
        fs.writeFileSync(
          path.join(pSubDir, `${killedChildId}.json`),
          JSON.stringify({
            conversationId: killedChildId,
            subagentDescriptor: { role: 'Old Helper', typeName: 'research' },
            state: 'SUBAGENT_STATE_KILLED',
          }),
          'utf8',
        );
        fs.writeFileSync(path.join(cLogDir, 'transcript.jsonl'), '', 'utf8');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } } }));
      return;
    }

    if (req.url === '/product.v1.ConversationService/GetConversation') {
      const cid = body.conversationId;
      if (cid === killedChildId) {
        killedChildQueried = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_RUNNING' } }));
        return;
      }
      if (cid === childId) {
        const cLogFile = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');
        // Child stays RUNNING through parentPolls 1..5 (exceeding idleTimeoutSec=0.25s while growing transcript)
        if (parentPolls <= 5) {
          fs.appendFileSync(cLogFile, JSON.stringify({ step: parentPolls, note: 'child working' }) + '\n', 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_RUNNING' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_IDLE' } }));
        return;
      }
      if (cid === parentId) {
        parentPolls += 1;
        // Polls 1..6: parent is RUN_STATE_IDLE (1..5 child running; poll 6 child just went IDLE -> must wait in childWakeGraceMs)
        if (parentPolls <= 6) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_IDLE' } }));
          return;
        }
        // Poll 7: parent wakes up after child finishes, writes repo edit + final response
        if (parentPolls === 7) {
          fs.writeFileSync(path.join(repo, 'app.js'), 'export function add(a, b) {\n  return a + b; // child_integrated\n}\n', 'utf8');
          const pLogFile = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
          fs.appendFileSync(
            pLogFile,
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              content: 'Parent finished with child subagent result.\n/analise: APROVADO — 0 pontos',
            }) + '\n',
            'utf8',
          );
          parentSettledAfterWakeup = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_RUNNING' } }));
          return;
        }
        // Polls 8..9: RUN_STATE_IDLE with notFullyIdle=true -> must NOT settle prematurely
        analisePolls += 1;
        if (parentPolls <= 9) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_IDLE', notFullyIdle: true } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_IDLE', notFullyIdle: false, summary: 'Parent done' } }));
        return;
      }
      if (cid === analiseId) {
        analisePolls += 1;
        // First 2 polls: RUN_STATE_IDLE with notFullyIdle=true -> _runConversationSubSession must NOT settle prematurely
        if (analisePolls <= 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_IDLE', notFullyIdle: true } }));
          return;
        }
        const aLogDir = path.join(brainDir, cid, '.system_generated', 'logs');
        fs.mkdirSync(aLogDir, { recursive: true });
        fs.writeFileSync(
          path.join(aLogDir, 'transcript.jsonl'),
          JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'APROVADO — 0 pontos\nSub-session awaited notFullyIdle cleanly.' }) + '\n',
          'utf8',
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_IDLE', notFullyIdle: false } }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockLs.listen(0, '127.0.0.1', resolve));
  const lsPort = mockLs.address().port;

  try {
    // Part A: Hot-reload of config.json preferences without server restart
    process.env.AGY_ORCHESTRATOR_CONFIG = liveCfgPath;
    delete process.env.AGY_ORCHESTRATOR_AUTO_ANALISE;
    fs.writeFileSync(
      liveCfgPath,
      JSON.stringify({ defaultExecutor: 'helium-medium', autoAnalise: true, maxIterations: 2 }),
      'utf8',
    );

    const liveCfg = loadConfig({
      allowedRepos: [repo],
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      executionBackend: 'conversation',
      lsAddress: `127.0.0.1:${lsPort}`,
      csrfToken: 'tok_subagent_test',
      brainDir,
      pollIntervalMs: 60,
      idleTimeoutSec: 0.25, // shorter than 6*60ms=360ms so child activity MUST refresh lastActivityAtMs
      ignoreLsBridge: true,
    });
    assert.equal(liveCfg.explicitDefaultExecutor, false);
    assert.equal(liveCfg.explicitAutoAnalise, false);
    assert.equal(liveCfg.explicitMaxIterations, false);
    assert.equal(liveCfg.defaultExecutor, 'gemini-helium-medium');
    assert.equal(liveCfg.autoAnalise, true);
    assert.equal(liveCfg.maxIterations, 2);

    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config: liveCfg });
    const { mcp } = createOrchestratorHttpServer({ config: liveCfg, store, executor });

    const guide1 = (await mcp.callTool('orchestrator_guide', {})).structuredContent;
    assert.equal(guide1.default_executor, 'gemini-helium-medium');
    assert.equal(guide1.auto_analise_default, true);
    assert.equal(guide1.max_iterations_default, 2);

    // Update config.json live on disk (simulating AGY Toolkit Quick Setup save)
    fs.writeFileSync(
      liveCfgPath,
      JSON.stringify({ defaultExecutor: 'neon-high', autoAnalise: false, maxIterations: 5 }),
      'utf8',
    );
    const guide2 = (await mcp.callTool('orchestrator_guide', {})).structuredContent;
    assert.equal(guide2.default_executor, 'gemini-4-neon-high');
    assert.equal(guide2.auto_analise_default, false);
    assert.equal(guide2.max_iterations_default, 5);

    const planned = (
      await mcp.callTool('start_cycle', {
        title: 'Hot-reloaded cycle defaults',
        repo: path.basename(repo),
        plan: 'Verify live defaults without restart.',
        auto_start: false,
      })
    ).structuredContent;
    assert.equal(planned.executor_model, 'gemini-4-neon-high');
    assert.equal(planned.auto_analise, false);
    assert.equal(planned.max_iterations, 5);

    // Explicit CLI/override flags stay locked and ignore config.json changes
    const lockedCfg = loadConfig({
      allowedRepos: [repo],
      defaultExecutor: 'helium-high',
      autoAnalise: true,
      maxIterations: 4,
      ignoreLsBridge: true,
    });
    assert.equal(lockedCfg.explicitDefaultExecutor, true);
    assert.equal(lockedCfg.explicitAutoAnalise, true);
    assert.equal(lockedCfg.explicitMaxIterations, true);
    assert.deepEqual(resolveLiveCycleDefaults(lockedCfg), {
      defaultExecutor: 'gemini-helium-high',
      autoAnalise: true,
      maxIterations: 4,
      autoEvidenceGate: false,
      goldQuality: true,
      goldQualityMode: 'gold',
      enableRepoBrain: true,
      enablePreFlightPack: true,
      enableVisualQaLoop: true,
      autoCleanCompleted: true,
      autoCleanPolicy: 'immediate',
      deleteCompletedConversations: true,
      defaultWaitMode: 'detached',
    });

    // _runPostSessionAnalise reads live config.json when cycle.autoAnalise is undefined
    const skippedRes = await executor._runPostSessionAnalise(
      { id: 'c_undef', repo, title: 'Legacy cycle', plan: 'p', rounds: [] },
      { iteration: 1 },
      { backend: 'conversation', stopped: false, stopping: false },
    );
    assert.equal(skippedRes.analise, null, '_runPostSessionAnalise must honor hot-reloaded autoAnalise=false when cycle.autoAnalise is undefined');

    // Part B: Re-enable autoAnalise in config.json live and run ConversationService cycle with active child subagent + notFullyIdle /analise
    fs.writeFileSync(
      liveCfgPath,
      JSON.stringify({ defaultExecutor: 'helium-high', autoAnalise: true, maxIterations: 3 }),
      'utf8',
    );
    const started = (
      await mcp.callTool('start_cycle', {
        title: 'Child subagent wait + notFullyIdle',
        repo: path.basename(repo),
        plan: 'Spawn child subagent and wait before settling.',
      })
    ).structuredContent;
    assert.equal(started.executor_model, 'gemini-helium-high');
    assert.equal(started.auto_analise, true);

    const polled = (await mcp.callTool('poll_cycle', { cycle_id: started.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(polled.status, 'awaiting_review', `Expected awaiting_review, got ${polled.status} (${polled.latest_round?.error || ''})`);
    assert.equal(parentSettledAfterWakeup, true, 'Parent must wait for child subagent + wakeup grace before settling');
    assert.ok(parentPolls >= 8, `Expected >=8 parent polls waiting on child + wakeup, got ${parentPolls}`);
    assert.equal(killedChildQueried, false, 'SUBAGENT_STATE_KILLED descriptor must not be queried');
    assert.ok(
      polled.latest_round.response.includes('Parent finished with child subagent result.'),
      'Final response must come from parent after child completed',
    );
    assert.equal(polled.latest_round.analise?.verdict, 'approved', 'In-session /analise must be extracted cleanly after notFullyIdle clears');
    assert.ok(analisePolls >= 3, `Expected >=3 parent polls waiting on notFullyIdle, got ${analisePolls}`);
  } finally {
    process.env.AGY_ORCHESTRATOR_CONFIG = prevCfgEnv;
    process.env.AGY_ORCHESTRATOR_AUTO_ANALISE = prevAutoEnv;
    await new Promise((resolve) => mockLs.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('16. OAuth 30d TTL, concurrent refresh_token grace window, Basic client_id auth, and post-restart Mcp-Session-Id rehydration', async () => {
  const tmp = makeTempDir('orch-oauth-hardening-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const graceDataDir = path.join(tmp, 'grace-data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(graceDataDir, { recursive: true });
  initGitRepo(repo);

  const makeServer = () => {
    const config = loadConfig({
      allowedRepos: [repo],
      host: '127.0.0.1',
      port: 0,
      noAuth: false,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config });
    const httpObj = createOrchestratorHttpServer({ config, store, executor });
    return { ...httpObj, executor };
  };

  const s1 = makeServer();
  let s2 = null;
  await new Promise((r) => s1.server.listen(0, '127.0.0.1', r));
  const base1 = `http://127.0.0.1:${s1.server.address().port}`;

  const issueAuthCode = (oauthInstance, clientId, redirectUri, verifier) => {
    const challenge = sha256Base64url(verifier);
    const page = oauthInstance.renderAuthorizePage(
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    );
    const csrf = page.html.match(/name="csrf"\s+value="([^"]+)"/)[1];
    const approved = oauthInstance.handleAuthorizePost(
      new URLSearchParams({
        csrf,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        response_type: 'code',
        pairing_code: oauthInstance.pairingCode,
      }),
    );
    assert.equal(approved.status, 302);
    return new URL(approved.redirect).searchParams.get('code');
  };

  try {
    // 1. Metadata advertises client_secret_basic and client_secret_post alongside none
    const meta = await (await fetch(`${base1}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(meta.token_endpoint_auth_methods_supported, ['none', 'client_secret_post', 'client_secret_basic']);

    // 2. Register client & exchange authorization_code using Authorization: Basic (no client_id in body)
    const redirectUri = 'https://gemini.google.com/oauth/cb';
    const reg = s1.oauth.registerClient({ client_name: 'Basic Auth Client', redirect_uris: [redirectUri] });
    const verifier = 'a'.repeat(32); // exact 32-char PKCE boundary
    const code1 = issueAuthCode(s1.oauth, reg.client_id, redirectUri, verifier);
    const basicHeader = `Basic ${Buffer.from(`${encodeURIComponent(reg.client_id)}:unused_secret`, 'utf8').toString('base64')}`;

    // Mismatched Basic vs body client_id -> 400 invalid_client (must not consume auth code)
    const mismatchRes = await fetch(`${base1}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: basicHeader,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'cli_other_mismatch',
        redirect_uri: redirectUri,
        code: code1,
        code_verifier: verifier,
      }),
    });
    assert.equal(mismatchRes.status, 400);
    assert.equal((await mismatchRes.json()).error, 'invalid_client');

    // Malformed Basic header (no colon) -> 400 invalid_client
    const malformedBasicRes = await fetch(`${base1}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from('no_colon_here', 'utf8').toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
        code: code1,
        code_verifier: verifier,
      }),
    });
    assert.equal(malformedBasicRes.status, 400);
    assert.equal((await malformedBasicRes.json()).error, 'invalid_client');

    // Valid Basic auth token exchange -> 30-day default TTL
    const tokRes = await fetch(`${base1}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: basicHeader,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
        code: code1,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tok1 = await tokRes.json();
    assert.equal(tok1.expires_in, 30 * 24 * 3600);
    assert.ok(tok1.access_token.startsWith('agy1.'));
    assert.ok(tok1.refresh_token.startsWith('agyr_'));

    // 3. Wrong client_id on refresh_token returns 400 WITHOUT invalidating the valid refresh token
    const badClientRefresh = await fetch(`${base1}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'cli_attacker_wrong_id',
        refresh_token: tok1.refresh_token,
      }),
    });
    assert.equal(badClientRefresh.status, 400);
    assert.equal((await badClientRefresh.json()).error, 'invalid_grant');

    // 4. Two concurrent refreshes via Basic auth within grace window converge on the exact same new refresh_token
    const [refResA, refResB] = await Promise.all([
      fetch(`${base1}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basicHeader },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok1.refresh_token }),
      }),
      fetch(`${base1}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basicHeader },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok1.refresh_token }),
      }),
    ]);
    assert.equal(refResA.status, 200);
    assert.equal(refResB.status, 200);
    const refA = await refResA.json();
    const refB = await refResB.json();
    assert.notEqual(refA.refresh_token, tok1.refresh_token);
    assert.equal(refA.refresh_token, refB.refresh_token);
    assert.equal(refA.expires_in, 30 * 24 * 3600);
    assert.equal(refB.expires_in, 30 * 24 * 3600);

    // Both access tokens work against /mcp
    const pingA = await fetch(`${base1}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${refA.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }),
    });
    assert.equal(pingA.status, 200);
    const pingB = await fetch(`${base1}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${refB.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
    });
    assert.equal(pingB.status, 200);

    // 5. Grace window expiry + custom tokenTtlSec + PKCE 31-char rejection + MAX_REFRESH_TOKENS cap
    const fastOauth = new OAuth2Server({
      dataDir: graceDataDir,
      getBaseUrl: () => 'http://127.0.0.1:4877',
      tokenTtlSec: 1234,
      refreshGraceMs: 40,
    });
    const cFast = fastOauth.registerClient({ redirect_uris: [redirectUri] });
    const short31 = 'b'.repeat(31);
    const badCode31 = issueAuthCode(fastOauth, cFast.client_id, redirectUri, short31);
    const res31 = fastOauth.exchangeToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: cFast.client_id,
        redirect_uri: redirectUri,
        code: badCode31,
        code_verifier: short31,
      }),
    );
    assert.equal(res31.status, 400);

    const fastCode = issueAuthCode(fastOauth, cFast.client_id, redirectUri, verifier);
    const fastTok = fastOauth.exchangeToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: cFast.client_id,
        redirect_uri: redirectUri,
        code: fastCode,
        code_verifier: verifier,
      }),
    );
    assert.equal(fastTok.status, 200);
    assert.equal(fastTok.json.expires_in, 1234);

    const firstRot = fastOauth.exchangeToken(
      new URLSearchParams({ grant_type: 'refresh_token', client_id: cFast.client_id, refresh_token: fastTok.json.refresh_token }),
    );
    assert.equal(firstRot.status, 200);
    const withinGrace = fastOauth.exchangeToken(
      new URLSearchParams({ grant_type: 'refresh_token', client_id: cFast.client_id, refresh_token: fastTok.json.refresh_token }),
    );
    assert.equal(withinGrace.status, 200);
    assert.equal(withinGrace.json.refresh_token, firstRot.json.refresh_token);

    // Wait past refreshGraceMs=40ms -> reuse of old refresh token must fail with 400 invalid_grant
    await new Promise((r) => setTimeout(r, 75));
    const afterGrace = fastOauth.exchangeToken(
      new URLSearchParams({ grant_type: 'refresh_token', client_id: cFast.client_id, refresh_token: fastTok.json.refresh_token }),
    );
    assert.equal(afterGrace.status, 400);
    assert.equal(afterGrace.json.error, 'invalid_grant');

    // Cap enforcement: MAX_REFRESH_TOKENS = 200 evicts rotated entries before older active ones
    const capDataDir = path.join(tmp, 'cap-data');
    fs.mkdirSync(capDataDir, { recursive: true });
    const capOauth = new OAuth2Server({
      dataDir: capDataDir,
      getBaseUrl: () => 'http://127.0.0.1:4878',
      tokenTtlSec: 0.5, // sub-second TTL must fall back to default 30d
      refreshGraceMs: 60_000,
    });
    const cCap = capOauth.registerClient({ redirect_uris: [redirectUri] });
    const olderTok = capOauth.exchangeToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: cCap.client_id,
        redirect_uri: redirectUri,
        code: issueAuthCode(capOauth, cCap.client_id, redirectUri, verifier),
        code_verifier: verifier,
      }),
    );
    assert.equal(olderTok.status, 200);
    assert.equal(olderTok.json.expires_in, 30 * 24 * 3600);
    const olderActiveRt = olderTok.json.refresh_token;

    const rotSeedTok = capOauth.exchangeToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: cCap.client_id,
        redirect_uri: redirectUri,
        code: issueAuthCode(capOauth, cCap.client_id, redirectUri, verifier),
        code_verifier: verifier,
      }),
    );
    assert.equal(rotSeedTok.status, 200);
    let currentRt = rotSeedTok.json.refresh_token;
    for (let i = 0; i < 205; i++) {
      const next = capOauth.exchangeToken(
        new URLSearchParams({ grant_type: 'refresh_token', client_id: cCap.client_id, refresh_token: currentRt }),
      );
      assert.equal(next.status, 200);
      currentRt = next.json.refresh_token;
    }
    assert.equal(capOauth.refreshTokens.size, 200, `Expected exactly 200 refreshTokens, got ${capOauth.refreshTokens.size}`);
    assert.ok(capOauth.refreshTokens.has(olderActiveRt), 'Older active refresh token must survive rotated-first cap eviction');
    assert.ok(capOauth.refreshTokens.has(currentRt), 'Latest active refresh token must survive cap eviction');

    // 6. Post-restart Mcp-Session-Id rehydration (instance #1 -> instance #2)
    const init1 = await fetch(`${base1}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${refA.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    assert.equal(init1.status, 200);
    const sid1 = init1.headers.get('mcp-session-id');
    assert.match(sid1 || '', /^mcp_[0-9a-f]{24}$/);

    // Spin up fresh server instance #2 against same dataDir (simulating Node process restart)
    s2 = makeServer();
    await new Promise((r) => s2.server.listen(0, '127.0.0.1', r));
    const base2 = `http://127.0.0.1:${s2.server.address().port}`;

    // Existing valid mcp_<24hex> session rehydrates transparently on instance #2
    const rehydrated = await fetch(`${base2}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${refA.access_token}`,
        'Mcp-Session-Id': sid1,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'ping' }),
    });
    assert.equal(rehydrated.status, 200);

    // Malformed session ID still returns 404 (-32001)
    const badFormat = await fetch(`${base2}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${refA.access_token}`,
        'Mcp-Session-Id': 'mcp_expired_after_restart',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' }),
    });
    assert.equal(badFormat.status, 404);
    assert.equal((await badFormat.json()).error.code, -32001);

    // Explicit DELETE on instance #2 -> subsequent authenticated POST with valid mcp_<24hex> rehydrates transparently (200)
    const del2 = await fetch(`${base2}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${refA.access_token}`, 'Mcp-Session-Id': sid1 },
    });
    assert.equal(del2.status, 204);

    // Unauthenticated POST after DELETE still rejected with 401
    const unauthAfterDel2 = await fetch(`${base2}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid1 },
      body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' }),
    });
    assert.equal(unauthAfterDel2.status, 401);

    const afterDel2 = await fetch(`${base2}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${refA.access_token}`,
        'Mcp-Session-Id': sid1,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 24, method: 'ping' }),
    });
    assert.equal(afterDel2.status, 200);
    assert.equal(afterDel2.headers.get('mcp-session-id'), sid1);
    const afterDelBody = await afterDel2.json();
    assert.deepEqual(afterDelBody.result, {});
  } finally {
    s1.executor.shutdown();
    await new Promise((r) => s1.server.close(r));
    if (s2) {
      s2.executor.shutdown();
      await new Promise((r) => s2.server.close(r));
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('17. SSE keepalive on POST /mcp poll_cycle, 25s JSON vs 45s SSE clamping, and abort cleanup without listener leaks', async () => {
  const tmp = makeTempDir('orch-sse-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    sseKeepaliveMs: 40,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, mcp } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    assert.equal(server.keepAliveTimeout, 65_000);
    assert.equal(server.headersTimeout, 70_000);

    const cycle = store.createCycle({
      title: 'SSE keepalive cycle',
      repo,
      plan: 'Wait and emit keepalives',
      executorModel: 'gemini-4-neon-high',
      maxIterations: 2,
    });
    const round = store.beginRound(cycle.id, { kind: 'implement', prompt: 'work', model: cycle.executorModel });
    executor.activeRuns.set(cycle.id, { backend: 'cli', repo, rKey: executor._repoKey(repo), iteration: round.iteration });

    // Finish the fake active run after ~200ms so multiple 40ms SSE keepalives are flushed first
    const finishTimer = setTimeout(() => {
      executor.activeRuns.delete(cycle.id);
      store.finishRound(cycle.id, round.iteration, { status: 'completed', response: 'Done over SSE' });
      executor.emit('round_finished', { cycleId: cycle.id, iteration: round.iteration, status: 'completed' });
    }, 200);

    const sseRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'poll_cycle', arguments: { cycle_id: cycle.id, wait_seconds: 30 } },
      }),
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/i);
    assert.equal(sseRes.headers.get('cache-control'), 'no-cache');
    assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');

    const bodyText = await sseRes.text();
    clearTimeout(finishTimer);
    const keepaliveMatches = bodyText.match(/: keepalive\n\n/g) || [];
    assert.ok(keepaliveMatches.length >= 2, `Expected >= 2 SSE keepalive comments, got ${keepaliveMatches.length}: ${JSON.stringify(bodyText)}`);
    const dataMatch = bodyText.match(/event: message\ndata: (.+)\n\n$/);
    assert.ok(dataMatch, `Expected trailing SSE message event, got: ${JSON.stringify(bodyText)}`);
    const parsed = JSON.parse(dataMatch[1]);
    assert.equal(parsed.id, 101);
    assert.equal(parsed.result.structuredContent.status, 'awaiting_review');
    assert.equal(parsed.result.structuredContent.latest_round.response, 'Done over SSE');

    // Non-poll_cycle fast tools/call with Accept: text/event-stream stays application/json
    const fastToolRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 105,
        method: 'tools/call',
        params: { name: 'list_cycles', arguments: { limit: 5 } },
      }),
    });
    assert.equal(fastToolRes.status, 200);
    assert.match(fastToolRes.headers.get('content-type') || '', /application\/json/i);
    const fastToolBody = await fastToolRes.json();
    assert.equal(fastToolBody.id, 105);
    assert.equal(fastToolBody.result.structuredContent.count, 1);

    // Non-poll_cycle slow tools/call (> sseKeepaliveMs) upgrades to text/event-stream with : keepalive + event: message
    const origHandleJsonRpc = mcp.handleJsonRpc;
    mcp.handleJsonRpc = async (msg, ctx) => {
      if (msg?.id === 106) {
        await new Promise((r) => setTimeout(r, 140));
      }
      return origHandleJsonRpc(msg, ctx);
    };
    let slowToolRes;
    try {
      slowToolRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 106,
          method: 'tools/call',
          params: { name: 'list_cycles', arguments: { limit: 5 } },
        }),
      });
    } finally {
      mcp.handleJsonRpc = origHandleJsonRpc;
    }
    assert.equal(slowToolRes.status, 200);
    assert.match(slowToolRes.headers.get('content-type') || '', /text\/event-stream/i);
    const slowToolText = await slowToolRes.text();
    const slowKeepalives = slowToolText.match(/: keepalive\n\n/g) || [];
    assert.ok(slowKeepalives.length >= 2, `Expected >= 2 keepalives on late SSE upgrade, got ${slowKeepalives.length}: ${JSON.stringify(slowToolText)}`);
    const slowDataMatch = slowToolText.match(/event: message\ndata: (.+)\n\n$/);
    assert.ok(slowDataMatch, `Expected trailing SSE message on late upgrade, got: ${JSON.stringify(slowToolText)}`);
    const slowParsed = JSON.parse(slowDataMatch[1]);
    assert.equal(slowParsed.id, 106);
    assert.equal(slowParsed.result.structuredContent.count, 1);

    // Clamp verification: JSON-only caps wait_seconds at 25s, SSE allows up to 150s
    const waitCalls = [];
    const origWait = executor.waitForCycle.bind(executor);
    executor.waitForCycle = async (cid, waitSec, opts) => {
      waitCalls.push({ cid, waitSec, opts });
      return store.getCycle(cid);
    };
    const mcpDisp = createMcpDispatcher({ config, store, executor });
    await mcpDisp.handleJsonRpc(
      { jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'poll_cycle', arguments: { cycle_id: cycle.id, wait_seconds: 150 } } },
      { acceptsSse: false },
    );
    await mcpDisp.handleJsonRpc(
      { jsonrpc: '2.0', id: 103, method: 'tools/call', params: { name: 'poll_cycle', arguments: { cycle_id: cycle.id, wait_seconds: 200 } } },
      { acceptsSse: true },
    );
    executor.waitForCycle = origWait;

    assert.equal(waitCalls.length, 2);
    assert.equal(waitCalls[0].waitSec, MAX_JSON_POLL_WAIT_SEC);
    assert.equal(waitCalls[0].opts.maxWaitSeconds, 25);
    assert.equal(MAX_SSE_POLL_WAIT_SEC, 150);
    assert.equal(waitCalls[1].waitSec, MAX_SSE_POLL_WAIT_SEC);
    assert.equal(waitCalls[1].opts.maxWaitSeconds, 150);

    // AbortSignal cleanup on waitForCycle: resolves promptly with zero leaked round_finished listeners
    executor.activeRuns.set(cycle.id, { backend: 'cli', repo, rKey: executor._repoKey(repo), iteration: round.iteration });
    const ac = new AbortController();
    const beforeListeners = executor.listenerCount('round_finished');
    const t0 = performance.now();
    setTimeout(() => ac.abort(), 35);
    await executor.waitForCycle(cycle.id, 30, { maxWaitSeconds: 45, signal: ac.signal });
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 500, `Expected quick abort resolution, took ${elapsed.toFixed(1)}ms`);
    assert.equal(executor.listenerCount('round_finished'), beforeListeners);

    // HTTP client disconnect mid-SSE poll aborts waitForCycle and cleans up listeners
    const fetchAc = new AbortController();
    const disconnectTimer = setTimeout(() => fetchAc.abort(), 70);
    await assert.rejects(async () => {
      const r = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 104,
          method: 'tools/call',
          params: { name: 'poll_cycle', arguments: { cycle_id: cycle.id, wait_seconds: 30 } },
        }),
        signal: fetchAc.signal,
      });
      await r.text();
    });
    clearTimeout(disconnectTimer);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      executor.listenerCount('round_finished'),
      beforeListeners,
      'Expected zero leaked round_finished listeners after client disconnect',
    );
    executor.activeRuns.delete(cycle.id);
  } finally {
    executor.activeRuns.clear();
    executor.shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('18. Fast-path < 5ms for MCP control methods + zero sync git/Atomics.wait in src/ + parallel listAllowedReposInfo', async () => {
  const tmp = makeTempDir('orch-fastpath-');
  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  initGitRepo(repoA);
  initGitRepo(repoB);

  const config = loadConfig({
    allowedRepos: [repoA, repoB],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, mcp } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. In-memory dispatcher fast-path < 5ms
    const fastMsgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    ];
    for (const msg of fastMsgs) {
      const t0 = performance.now();
      const out = await mcp.handleJsonRpc(msg);
      const dt = performance.now() - t0;
      assert.ok(dt < 5, `Fast-path ${msg.method} took ${dt.toFixed(2)}ms (>= 5ms)`);
      if (msg.id === undefined) assert.equal(out, null);
      else assert.equal(out.id, msg.id);
    }

    // 2. HTTP fast-path (< 25ms after warm-up) + 202 for notifications
    const warm = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    assert.equal(warm.status, 200);
    const sid = warm.headers.get('mcp-session-id');

    const tNotif = performance.now();
    const notifRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);
    assert.ok(performance.now() - tNotif < 50);

    const tPing = performance.now();
    const pingRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
    });
    assert.equal(pingRes.status, 200);
    assert.ok(performance.now() - tPing < 50);

    const tList = performance.now();
    const listRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list' }),
    });
    assert.equal(listRes.status, 200);
    assert.ok(performance.now() - tList < 50);
    const listBody = await listRes.json();
    assert.ok(Array.isArray(listBody.result.tools) && listBody.result.tools.length >= 10);

    // 3. Static scan of src/*.mjs: zero execFileSync, spawnSync, Atomics.wait, sleepSync
    const srcDir = path.resolve(import.meta.dirname, '..', 'src');
    const srcFiles = fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs'));
    assert.ok(srcFiles.length >= 6);
    for (const f of srcFiles) {
      const content = fs.readFileSync(path.join(srcDir, f), 'utf8');
      assert.doesNotMatch(content, /\bexecFileSync\b/, `Forbidden execFileSync found in src/${f}`);
      assert.doesNotMatch(content, /\bspawnSync\b/, `Forbidden spawnSync found in src/${f}`);
      assert.doesNotMatch(content, /\bAtomics\.wait\b/, `Forbidden Atomics.wait found in src/${f}`);
      assert.doesNotMatch(content, /\bsleepSync\b/, `Forbidden sleepSync found in src/${f}`);
    }
    const workspaceSrc = fs.readFileSync(path.join(srcDir, 'workspace.mjs'), 'utf8');
    assert.match(workspaceSrc, /'--no-optional-locks'/);

    // 4. Parallel listAllowedReposInfo preserves original order
    const reposInfo = await listAllowedReposInfo([repoA, repoB]);
    assert.equal(reposInfo.length, 2);
    assert.equal(reposInfo[0].name, 'repo-a');
    assert.equal(reposInfo[1].name, 'repo-b');
    assert.equal(reposInfo[0].isGit, true);
    assert.equal(reposInfo[1].isGit, true);
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('19. Self-keepalive interval, /health + /healthz, and HTTP diagnostics for 401/404/slow /mcp', async () => {
  const tmp = makeTempDir('orch-keepalive-diag-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  // Verify default selfKeepaliveMs=25_000 when publicUrl is configured, and 0 disables
  const cfgDefault = loadConfig({
    allowedRepos: [repo],
    publicUrl: 'https://example.tailnet.ts.net',
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  assert.equal(cfgDefault.selfKeepaliveMs, 25_000);
  const cfgDisabled = loadConfig({
    allowedRepos: [repo],
    publicUrl: 'https://example.tailnet.ts.net',
    selfKeepaliveMs: 0,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  assert.equal(cfgDisabled.selfKeepaliveMs, 0);

  // Local mock target server simulating Tailscale Funnel publicUrl
  let keepaliveHits = 0;
  const keepaliveTarget = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/.well-known/oauth-authorization-server' && req.headers['x-orchestrator-keepalive'] === '1') {
      keepaliveHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ issuer: 'ok' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => keepaliveTarget.listen(0, '127.0.0.1', r));
  const targetUrl = `http://127.0.0.1:${keepaliveTarget.address().port}`;

  const diagnostics = [];
  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    publicUrl: targetUrl,
    selfKeepaliveMs: 60,
    slowMcpMs: 50,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, oauth } = createOrchestratorHttpServer({
    config,
    store,
    executor,
    onDiagnostic: (ev) => diagnostics.push(ev),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // /health and /healthz both respond 200 OK
    for (const ep of ['/health', '/healthz']) {
      const hRes = await fetch(`${base}${ep}`);
      assert.equal(hRes.status, 200);
      const hJson = await hRes.json();
      assert.equal(hJson.ok, true);
      assert.equal(hJson.service, 'agy-gemini-orchestrator');
    }

    // Wait for automatic periodic keepalive pings
    await new Promise((r) => setTimeout(r, 230));
    assert.ok(keepaliveHits >= 2, `Expected >= 2 self-keepalive pings, got ${keepaliveHits}`);

    // Issue a real OAuth token for authenticated /mcp diagnostic tests
    const redirectUri = 'http://127.0.0.1/cb';
    const client = oauth.registerClient({ redirect_uris: [redirectUri] });
    const verifier = 'v'.repeat(48);
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const authPage = oauth.renderAuthorizePage(
      new URLSearchParams({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    );
    const csrf = authPage.html.match(/name="csrf" value="([^"]+)"/)[1];
    const authPost = oauth.handleAuthorizePost(
      new URLSearchParams({
        csrf,
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        response_type: 'code',
        pairing_code: oauth.pairingCode,
      }),
    );
    const code = new URL(authPost.redirect).searchParams.get('code');
    const tok = oauth.exchangeToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      }),
    );
    assert.equal(tok.status, 200);
    const accessToken = tok.json.access_token;

    // 1. Trigger 401 diagnostic
    const r401 = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(r401.status, 401);

    // 2. Trigger 404 diagnostics (unknown route + invalid session ID)
    const r404Route = await fetch(`${base}/does-not-exist`);
    assert.equal(r404Route.status, 404);

    const r404Sid = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
        'Mcp-Session-Id': 'bad_sid',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(r404Sid.status, 404);

    // 3. Trigger slow /mcp diagnostic (> 50ms)
    const cycle = store.createCycle({
      title: 'Slow poll test',
      repo,
      plan: 'Wait 110ms',
      executorModel: 'gemini-4-neon-high',
      maxIterations: 1,
    });
    const round = store.beginRound(cycle.id, { kind: 'implement', prompt: 'slow', model: cycle.executorModel });
    executor.activeRuns.set(cycle.id, { backend: 'cli', repo, rKey: executor._repoKey(repo), iteration: round.iteration });
    setTimeout(() => {
      executor.activeRuns.delete(cycle.id);
      store.finishRound(cycle.id, round.iteration, { status: 'completed', response: 'ok' });
      executor.emit('round_finished', { cycleId: cycle.id, iteration: round.iteration, status: 'completed' });
    }, 110);

    const slowRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'poll_cycle', arguments: { cycle_id: cycle.id, wait_seconds: 5 } },
      }),
    });
    assert.equal(slowRes.status, 200);

    // Verify all 3 diagnostic categories fired without leaking bearer token
    const serialized = JSON.stringify(diagnostics);
    assert.ok(!serialized.includes(accessToken), 'Diagnostics must NEVER contain raw bearer tokens');
    const d401 = diagnostics.find((d) => d.kind === 'http_401');
    assert.ok(d401 && d401.pathname === '/mcp' && d401.hasAuthHeader === false);
    const d404s = diagnostics.filter((d) => d.kind === 'http_404');
    assert.ok(d404s.some((d) => d.reason === 'unknown_route' && d.pathname === '/does-not-exist'));
    assert.ok(d404s.some((d) => d.reason === 'invalid_session_id' && d.sessionId === 'bad_sid'));
    const dSlow = diagnostics.find((d) => d.kind === 'mcp_slow');
    assert.ok(dSlow && dSlow.rpcMethod === 'tools/call' && dSlow.toolName === 'poll_cycle' && dSlow.durationMs > 50);

    // Closing server stops self-keepalive timer cleanly
    await new Promise((r) => server.close(r));
    const hitsAfterClose = keepaliveHits;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(keepaliveHits, hitsAfterClose, 'Self-keepalive must stop immediately when server closes');
  } finally {
    executor.activeRuns.clear();
    executor.shutdown();
    if (server.listening) await new Promise((r) => server.close(r));
    await new Promise((r) => keepaliveTarget.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('20. OAuth full disk persistence (signingSecret/clients/accessTokens/refreshTokens + legacy secret migration) & queue_blocked_by_other_repo', async () => {
  const tmp = makeTempDir('orch-oauth-queue-');
  const repoA = path.join(tmp, 'repo-alpha');
  const repoB = path.join(tmp, 'repo-beta');
  const dataDir = path.join(tmp, 'data');
  const filaDir = path.join(tmp, 'fila-build');
  const fichasDir = path.join(filaDir, 'fichas');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(fichasDir, { recursive: true });
  initGitRepo(repoA);
  initGitRepo(repoB);

  const prevFilaDir = process.env.FILA_BUILD_DIR;
  try {
    // 1. Verify .gitignore covers oauth.json, *.oauth.json, *.tmp
    const gitignore = fs.readFileSync(path.resolve(import.meta.dirname, '..', '.gitignore'), 'utf8');
    assert.match(gitignore, /^oauth\.json$/m);
    assert.match(gitignore, /^\*\.oauth\.json$/m);
    assert.match(gitignore, /^\*\.tmp$/m);

    // 2. Legacy oauth.json (only `secret`, no `signingSecret` or `accessTokens`) migrates seamlessly without invalidating existing token
    const legacySecret = crypto.randomBytes(32).toString('hex');
    const legacyClientId = 'cli_legacy0011223344556677';
    const oauthPath = path.join(dataDir, 'oauth.json');
    writeJsonAtomic(oauthPath, {
      secret: legacySecret,
      clients: {
        [legacyClientId]: {
          client_id: legacyClientId,
          client_name: 'Legacy Gemini',
          redirect_uris: ['https://gemini.google.com/cb'],
          token_endpoint_auth_method: 'none',
          created_at: Date.now(),
        },
      },
      refreshTokens: {},
    });
    const legacyPayload = Buffer.from(
      JSON.stringify({ sub: legacyClientId, exp: Math.floor(Date.now() / 1000) + 3600, scope: 'mcp' }),
    ).toString('base64url');
    const legacySig = crypto.createHmac('sha256', legacySecret).update(legacyPayload).digest('base64url');
    const legacyAccessToken = `agy1.${legacyPayload}.${legacySig}`;

    const oauth1 = new OAuth2Server({ dataDir, getBaseUrl: () => 'http://127.0.0.1:4877' });
    assert.equal(oauth1.signingSecret, legacySecret);
    assert.equal(oauth1.secret, legacySecret);

    // Pre-upgrade HMAC token verifies and auto-rehydrates into accessTokens on disk
    const verifiedLegacy = oauth1.verifyBearerToken(`Bearer ${legacyAccessToken}`);
    assert.equal(verifiedLegacy?.sub, legacyClientId);

    // Mint a new token + grace-window refresh token, verify disk persistence (hashed accessTokens, no raw bearer strings)
    const verifier = 'q'.repeat(48);
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const redirectUri = 'https://gemini.google.com/cb';
    const page = oauth1.renderAuthorizePage(
      new URLSearchParams({
        response_type: 'code',
        client_id: legacyClientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    );
    const csrf = page.html.match(/name="csrf" value="([^"]+)"/)[1];
    const post = oauth1.handleAuthorizePost(
      new URLSearchParams({
        csrf,
        client_id: legacyClientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        response_type: 'code',
        pairing_code: oauth1.pairingCode,
      }),
    );
    const code = new URL(post.redirect).searchParams.get('code');
    const minted = oauth1.exchangeToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: legacyClientId,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      }),
    );
    assert.equal(minted.status, 200);
    const newAccessToken = minted.json.access_token;

    // Trigger refresh + grace-window replay so grace access_token is also persisted
    const rot1 = oauth1.exchangeToken(
      new URLSearchParams({ grant_type: 'refresh_token', client_id: legacyClientId, refresh_token: minted.json.refresh_token }),
    );
    assert.equal(rot1.status, 200);
    const rotGrace = oauth1.exchangeToken(
      new URLSearchParams({ grant_type: 'refresh_token', client_id: legacyClientId, refresh_token: minted.json.refresh_token }),
    );
    assert.equal(rotGrace.status, 200);
    const graceAccessToken = rotGrace.json.access_token;

    const rawDisk = fs.readFileSync(oauthPath, 'utf8');
    const diskJson = JSON.parse(rawDisk);
    assert.equal(diskJson.signingSecret, legacySecret);
    assert.equal(diskJson.secret, legacySecret);
    assert.ok(diskJson.clients[legacyClientId]);
    assert.ok(Object.keys(diskJson.accessTokens).length >= 3);
    assert.ok(Object.keys(diskJson.refreshTokens).length >= 1);
    assert.ok(!rawDisk.includes(newAccessToken), 'Raw access token must NOT be stored verbatim in oauth.json');
    assert.ok(!rawDisk.includes(graceAccessToken), 'Raw grace access token must NOT be stored verbatim in oauth.json');

    // Recreate OAuth2Server from disk (simulating restart) -> all tokens remain valid
    const oauth2 = new OAuth2Server({ dataDir, getBaseUrl: () => 'http://127.0.0.1:4877' });
    assert.equal(oauth2.verifyBearerToken(`Bearer ${legacyAccessToken}`)?.sub, legacyClientId);
    assert.equal(oauth2.verifyBearerToken(`Bearer ${newAccessToken}`)?.sub, legacyClientId);
    assert.equal(oauth2.verifyBearerToken(`Bearer ${graceAccessToken}`)?.sub, legacyClientId);

    // 3. queue_blocked_by_other_repo detection & consecutive poll counter + next_action warning
    process.env.FILA_BUILD_DIR = filaDir;
    const fichaPath = path.join(fichasDir, 'other-job.json');
    fs.writeFileSync(
      fichaPath,
      JSON.stringify({
        id: 'job_other_1',
        nome: 'repo-beta heavy build',
        tipo: 'Build',
        peso: 4,
        pid: process.pid,
        estado: 'rodando',
        cwd: repoB,
        cmd: 'cargo build --release',
      }),
      'utf8',
    );

    const snap = readBuildQueueSnapshot();
    assert.equal(snap.used_points, 4);
    assert.equal(snap.running[0].cwd, repoB);

    const config = loadConfig({
      allowedRepos: [repoA, repoB],
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    const store = new OrchestratorStore(path.join(tmp, 'store'));
    const executor = new LoopExecutor({ store, config });
    const mcp = createMcpDispatcher({ config, store, executor });

    const cycle = store.createCycle({
      title: 'Repo A task',
      repo: repoA,
      plan: 'Build repo A',
      executorModel: 'gemini-4-neon-high',
      maxIterations: 2,
    });
    const round = store.beginRound(cycle.id, { kind: 'implement', prompt: 'build', model: cycle.executorModel });
    executor.activeRuns.set(cycle.id, { backend: 'cli', repo: repoA, rKey: executor._repoKey(repoA), iteration: round.iteration });

    // With 0 waiting jobs and no queue-wait live step, 4/4 points held by another repo MUST NOT falsely mark cycle blocked
    assert.equal(isBuildQueueBlockedByOtherRepo(snap, cycle, true), false);
    const pUnblocked = (await mcp.callTool('poll_cycle', { cycle_id: cycle.id, wait_seconds: 0 })).structuredContent;
    assert.equal(pUnblocked.queue_blocked_by_other_repo, false);
    assert.equal(pUnblocked.queue_blocked_consecutive_polls, 0);

    // Adding a waiting job owned by repoA makes repoA genuinely blocked by repoB (4/4 pts)
    const waitingPath = path.join(fichasDir, 'own-waiting.json');
    fs.writeFileSync(
      waitingPath,
      JSON.stringify({
        id: 'job_own_wait_1',
        nome: 'repo-alpha waiting build',
        tipo: 'Build',
        peso: 2,
        pid: process.pid,
        estado: 'espera',
        cwd: repoA,
        cmd: 'node --test',
      }),
      'utf8',
    );
    const blockedSnap = readBuildQueueSnapshot();
    assert.equal(isBuildQueueBlockedByOtherRepo(blockedSnap, cycle, true), true);

    const p1 = (await mcp.callTool('poll_cycle', { cycle_id: cycle.id, wait_seconds: 0 })).structuredContent;
    assert.equal(p1.queue_blocked_by_other_repo, true);
    assert.equal(p1.queue_blocked_consecutive_polls, 1);
    assert.doesNotMatch(p1.next_action, /120 tool-call budget/);

    const p2 = (await mcp.callTool('poll_cycle', { cycle_id: cycle.id, wait_seconds: 0 })).structuredContent;
    assert.equal(p2.queue_blocked_by_other_repo, true);
    assert.equal(p2.queue_blocked_consecutive_polls, 2);

    const p3 = (await mcp.callTool('poll_cycle', { cycle_id: cycle.id, wait_seconds: 0 })).structuredContent;
    assert.equal(p3.queue_blocked_by_other_repo, true);
    assert.equal(p3.queue_blocked_consecutive_polls, 3);
    assert.match(p3.next_action, /Stop polling in this turn/i);
    assert.match(p3.next_action, /120 tool-call budget/i);

    // Aborted client poll does NOT increment blockedPollStreaks (stays at 3)
    const abortedAc = new AbortController();
    abortedAc.abort();
    await mcp.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: { name: 'poll_cycle', arguments: { cycle_id: cycle.id, wait_seconds: 5 } },
      },
      { acceptsSse: true, signal: abortedAc.signal },
    );
    const pAfterAbort = (await mcp.callTool('poll_cycle', { cycle_id: cycle.id, wait_seconds: 0 })).structuredContent;
    assert.equal(pAfterAbort.queue_blocked_consecutive_polls, 4, 'Aborted poll must not have incremented streak');

    // Sibling repo with prefix match (repo-alpha-extra vs repo-alpha) is still treated as OTHER repo, not own repo
    const repoAlphaSibling = path.join(tmp, 'repo-alpha-extra');
    assert.equal(
      isBuildQueueBlockedByOtherRepo(
        {
          paused: false,
          used_points: 4,
          capacity: 4,
          running_count: 1,
          waiting_count: 1,
          running: [{ id: 'sib', nome: 'sibling build', peso: 4, pid: process.pid, cwd: repoAlphaSibling, cmd: 'cargo test' }],
          waiting: [{ id: 'ownw', nome: 'own wait', peso: 1, pid: process.pid, cwd: repoA, cmd: 'node --test' }],
        },
        cycle,
        true,
      ),
      true,
      'Sibling path prefix must not be misclassified as cycle own repo',
    );
    assert.equal(
      isBuildQueueBlockedByOtherRepo(
        {
          paused: false,
          used_points: 4,
          capacity: 4,
          running_count: 1,
          waiting_count: 0,
          running: [{ id: 'sib', nome: 'sibling build', peso: 4, pid: process.pid, cwd: repoAlphaSibling, cmd: 'cargo test' }],
          waiting: [],
        },
        cycle,
        true,
      ),
      false,
      'Zero waiting jobs and non-queue-wait step must NOT report blocked',
    );
    assert.equal(
      isBuildQueueBlockedByOtherRepo(
        {
          paused: true,
          used_points: 2,
          capacity: 4,
          running_count: 1,
          waiting_count: 1,
          running: [{ id: 'b2', nome: 'beta', peso: 2, pid: process.pid, cwd: repoB, cmd: 'ninja' }],
          waiting: [{ id: 'ownw', nome: 'own wait', peso: 1, pid: process.pid, cwd: repoA, cmd: 'node --test' }],
        },
        cycle,
        true,
      ),
      true,
      'Paused queue with own waiting job and other repo running must report blocked',
    );
    assert.equal(
      isBuildQueueBlockedByOtherRepo(
        {
          paused: false,
          used_points: 4,
          capacity: 4,
          running_count: 1,
          waiting_count: 0,
          running: [{ id: 'b4', nome: 'beta', peso: 4, pid: process.pid, cwd: repoB, cmd: 'cargo build' }],
          waiting: [],
        },
        { ...cycle, rounds: [{ liveSteps: ['build_and_test (RUNNING)'] }] },
        true,
      ),
      true,
      'Active queue-wait step while other repo holds full capacity must report blocked',
    );

    // Waiting job explicitly from a 3rd repo (repo-gamma) while repo-beta uses 2/4 pts does NOT block repo-alpha
    const repoGamma = path.join(tmp, 'repo-gamma');
    assert.equal(
      isBuildQueueBlockedByOtherRepo(
        {
          paused: false,
          used_points: 2,
          capacity: 4,
          running_count: 1,
          waiting_count: 1,
          running: [{ id: 'b2', nome: 'beta', peso: 2, pid: process.pid, cwd: repoB, cmd: 'ninja' }],
          waiting: [{ id: 'g4', nome: 'gamma', peso: 4, pid: process.pid, cwd: repoGamma, cmd: 'cargo build' }],
        },
        cycle,
        true,
      ),
      false,
      'Waiting job from unrelated 3rd repo must not falsely mark cycle blocked when capacity is not full',
    );

    // Switch queue job to repoA (own repo) -> no longer blocked, streak resets to 0
    fs.writeFileSync(
      fichaPath,
      JSON.stringify({
        id: 'job_own_1',
        nome: 'repo-alpha build',
        tipo: 'Build',
        peso: 4,
        pid: process.pid,
        estado: 'rodando',
        cwd: repoA,
        cmd: 'node --test',
      }),
      'utf8',
    );
    const p4 = (await mcp.callTool('poll_cycle', { cycle_id: cycle.id, wait_seconds: 0 })).structuredContent;
    assert.equal(p4.queue_blocked_by_other_repo, false);
    assert.equal(p4.queue_blocked_consecutive_polls, 0);
    assert.equal(summarizeCycleForPoll(cycle, true, { blockedStreak: 5 }).queue_blocked_by_other_repo, false);

    // Completed (awaiting_review) and paused cycles must NEVER be marked queue-blocked or lose next_action even if another repo holds 4/4 pts
    fs.writeFileSync(
      fichaPath,
      JSON.stringify({
        id: 'job_other_2',
        nome: 'repo-beta heavy build',
        tipo: 'Build',
        peso: 4,
        pid: process.pid,
        estado: 'rodando',
        cwd: repoB,
        cmd: 'cargo build --release',
      }),
      'utf8',
    );
    executor.activeRuns.delete(cycle.id);
    store.finishRound(cycle.id, round.iteration, { status: 'completed', response: 'All done' });
    const pDone = (await mcp.callTool('poll_cycle', { cycle_id: cycle.id, wait_seconds: 0 })).structuredContent;
    assert.equal(pDone.status, 'awaiting_review');
    assert.equal(pDone.running, false);
    assert.equal(pDone.queue_blocked_by_other_repo, false);
    assert.equal(pDone.queue_blocked_consecutive_polls, 0);
    assert.match(pDone.next_action, /submit_review/i);
    assert.doesNotMatch(pDone.next_action, /120 tool-call budget/);
    assert.equal(isBuildQueueBlockedByOtherRepo(readBuildQueueSnapshot(), store.getCycle(cycle.id), false), false);

    store.setCycleStatus(cycle.id, 'paused');
    const pPaused = (await mcp.callTool('poll_cycle', { cycle_id: cycle.id, wait_seconds: 0 })).structuredContent;
    assert.equal(pPaused.status, 'paused');
    assert.equal(pPaused.queue_blocked_by_other_repo, false);
    assert.equal(pPaused.queue_blocked_consecutive_polls, 0);
    assert.match(pPaused.next_action, /paused/i);

    executor.activeRuns.clear();
    executor.shutdown();
  } finally {
    if (prevFilaDir === undefined) delete process.env.FILA_BUILD_DIR;
    else process.env.FILA_BUILD_DIR = prevFilaDir;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('21. Streamable HTTP GET/HEAD/OPTIONS /mcp, RFC 9728 /mcp discovery, SSE keepalive + clean close, and evicted-client HMAC resilience', async () => {
  const tmp = makeTempDir('orch-streamable-http-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  const diagnostics = [];
  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: false,
    sseKeepaliveMs: 35,
    slowMcpMs: 60,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, oauth } = createOrchestratorHttpServer({
    config,
    store,
    executor,
    onDiagnostic: (ev) => diagnostics.push(ev),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // Issue a valid OAuth token via standard PKCE flow
  const redirectUri = 'http://127.0.0.1/cb';
  const client = oauth.registerClient({ redirect_uris: [redirectUri], client_name: 'Streamable Test Client' });
  const verifier = 's'.repeat(48);
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authPage = oauth.renderAuthorizePage(
    new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }),
  );
  const csrf = authPage.html.match(/name="csrf" value="([^"]+)"/)[1];
  const authPost = oauth.handleAuthorizePost(
    new URLSearchParams({
      csrf,
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      response_type: 'code',
      pairing_code: oauth.pairingCode,
    }),
  );
  const code = new URL(authPost.redirect).searchParams.get('code');
  const tok = oauth.exchangeToken(
    new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
    }),
  );
  assert.equal(tok.status, 200);
  const accessToken = tok.json.access_token;

  try {
    // 1. RFC 9728 /mcp path-suffixed discovery + openid-configuration + /health GET & HEAD
    for (const ep of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
      '/health',
      '/healthz',
    ]) {
      const getRes = await fetch(`${base}${ep}`);
      assert.equal(getRes.status, 200, `GET ${ep} must return 200`);
      const json = await getRes.json();
      if (ep.includes('oauth-protected-resource')) {
        assert.equal(json.resource, `${base}/mcp`);
        assert.deepEqual(json.authorization_servers, [base]);
      } else if (ep.includes('oauth-authorization-server') || ep.includes('openid-configuration')) {
        assert.equal(json.issuer, base);
        assert.equal(json.token_endpoint, `${base}/oauth/token`);
      } else {
        assert.equal(json.ok, true);
      }

      const headRes = await fetch(`${base}${ep}`, { method: 'HEAD' });
      assert.equal(headRes.status, 200, `HEAD ${ep} must return 200`);
      assert.match(headRes.headers.get('content-type') || '', /application\/json/i);
      assert.equal(headRes.headers.get('cache-control'), 'no-store');
      assert.equal(await headRes.text(), '', `HEAD ${ep} must return empty body`);
    }

    // 2. OPTIONS /mcp without Authorization -> 204 + Allow + safe CORS/Cache-Control
    const optRes = await fetch(`${base}/mcp`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('allow'), 'GET, HEAD, POST, DELETE, OPTIONS');
    assert.equal(optRes.headers.get('cache-control'), 'no-store');
    assert.equal(optRes.headers.get('access-control-allow-methods'), 'GET, HEAD, POST, DELETE, OPTIONS');
    assert.equal(optRes.headers.get('access-control-allow-origin'), null);

    // 3. HEAD /mcp without Bearer -> 401; with Bearer -> 200 + Mcp-Session-Id rehydration; malformed -> 404
    const headUnauth = await fetch(`${base}/mcp`, { method: 'HEAD' });
    assert.equal(headUnauth.status, 401);
    assert.ok(headUnauth.headers.get('www-authenticate')?.includes('/.well-known/oauth-protected-resource'));
    assert.equal(await headUnauth.text(), '');

    const headOk = await fetch(`${base}/mcp`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    assert.equal(headOk.status, 200);
    assert.equal(headOk.headers.get('allow'), 'GET, HEAD, POST, DELETE, OPTIONS');
    assert.equal(await headOk.text(), '');

    const rehydrateSid = 'mcp_0123456789abcdef01234567';
    const headRehydrate = await fetch(`${base}/mcp`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${accessToken}`, 'Mcp-Session-Id': rehydrateSid },
    });
    assert.equal(headRehydrate.status, 200);
    assert.equal(headRehydrate.headers.get('mcp-session-id'), rehydrateSid);
    assert.equal(await headRehydrate.text(), '');

    const headBadSid = await fetch(`${base}/mcp`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${accessToken}`, 'Mcp-Session-Id': 'invalid_sid' },
    });
    assert.equal(headBadSid.status, 404);
    assert.equal(await headBadSid.text(), '');

    // 4. GET /mcp JSON probe (*/*, application/json, omitted Accept), 406 on incompatible Accept, 405 on PUT/PATCH
    const getUnauth = await fetch(`${base}/mcp`, { headers: { Accept: 'application/json' } });
    assert.equal(getUnauth.status, 401);

    for (const acceptVal of ['*/*', 'application/json']) {
      const probeRes = await fetch(`${base}/mcp`, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: acceptVal },
      });
      assert.equal(probeRes.status, 200);
      assert.equal(probeRes.headers.get('allow'), 'GET, HEAD, POST, DELETE, OPTIONS');
      const body = await probeRes.json();
      assert.equal(body.ok, true);
      assert.equal(body.service, 'agy-gemini-orchestrator');
      assert.equal(body.transport, 'streamable-http');
      assert.deepEqual(body.protocolVersions, SUPPORTED_PROTOCOL_VERSIONS);
    }

    // Truly omitted Accept header via raw http.request
    const omittedAcceptRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/mcp',
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}` },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(omittedAcceptRes.status, 200);
    assert.equal(omittedAcceptRes.body.transport, 'streamable-http');

    const get406 = await fetch(`${base}/mcp`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'image/png' },
    });
    assert.equal(get406.status, 406);
    const body406 = await get406.json();
    assert.equal(body406.error, 'not_acceptable');

    const getBadSid = await fetch(`${base}/mcp`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'text/event-stream', 'Mcp-Session-Id': 'bad_sid' },
    });
    assert.equal(getBadSid.status, 404);
    const bodyBadSid = await getBadSid.json();
    assert.equal(bodyBadSid.error.code, -32001);

    for (const verb of ['PUT', 'PATCH']) {
      const r405 = await fetch(`${base}/mcp`, {
        method: verb,
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      assert.equal(r405.status, 405);
      assert.equal(r405.headers.get('allow'), 'GET, HEAD, POST, DELETE, OPTIONS');
    }

    // 5. Evicted clientId past MAX_CLIENTS still authenticates with valid HMAC token
    const evictedClientId = client.client_id;
    const evictedToken = accessToken;
    oauth.clients.clear();
    oauth.accessTokens.clear();
    // Add another unrelated client so clients.size > 0 while evictedClientId is absent
    oauth.registerClient({ redirect_uris: [redirectUri], client_name: 'Replacement Client' });
    assert.equal(oauth.clients.has(evictedClientId), false);
    const verifiedAfterEviction = oauth.verifyBearerToken(`Bearer ${evictedToken}`);
    assert.equal(verifiedAfterEviction?.sub, evictedClientId);
    const postEvictionProbe = await fetch(`${base}/mcp`, {
      headers: { Authorization: `Bearer ${evictedToken}`, Accept: 'application/json' },
    });
    assert.equal(postEvictionProbe.status, 200);

    // 6. GET /mcp SSE stream: immediate + periodic `: keepalive\n\n`, no mcp_slow false positive, clean abort & server.close()
    const sseSid = 'mcp_fedcba9876543210fedcba98';
    const ac1 = new AbortController();
    const sse1 = await fetch(`${base}/mcp`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'text/event-stream',
        'Mcp-Session-Id': sseSid,
      },
      signal: ac1.signal,
    });
    assert.equal(sse1.status, 200);
    assert.match(sse1.headers.get('content-type') || '', /^text\/event-stream\b/i);
    assert.equal(sse1.headers.get('cache-control'), 'no-cache');
    assert.equal(sse1.headers.get('x-accel-buffering'), 'no');
    assert.equal(sse1.headers.get('mcp-session-id'), sseSid);

    const reader1 = sse1.body.getReader();
    const decoder = new TextDecoder();
    let sseText = '';
    let keepaliveCount = 0;
    const sseStart = performance.now();
    while (keepaliveCount < 3 && performance.now() - sseStart < 1500) {
      const { value, done } = await reader1.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
      keepaliveCount = (sseText.match(/: keepalive\n\n/g) || []).length;
    }
    assert.ok(keepaliveCount >= 3, `Expected >= 3 SSE keepalive comments, got ${keepaliveCount} (${JSON.stringify(sseText)})`);
    // Ensure duration exceeded slowMcpMs (60ms) before aborting
    if (performance.now() - sseStart < 75) {
      await new Promise((r) => setTimeout(r, 80));
    }
    ac1.abort();
    await reader1.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 40));

    // Confirm no mcp_slow diagnostic fired for sse_stream
    assert.equal(
      diagnostics.some((d) => d.kind === 'mcp_slow' && d.rpcMethod === 'sse_stream'),
      false,
      'GET /mcp SSE stream must NOT trigger mcp_slow warnings',
    );

    // Open a second SSE stream and verify server.close() completes immediately without hanging
    const sse2 = await fetch(`${base}/mcp`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'text/event-stream',
      },
    });
    assert.equal(sse2.status, 200);
    const reader2 = sse2.body.getReader();
    const firstChunk2 = await reader2.read();
    assert.equal(firstChunk2.done, false);
    assert.ok(decoder.decode(firstChunk2.value).includes(': keepalive\n\n'));

    const closeStart = performance.now();
    await new Promise((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error('server.close() hung with active GET /mcp SSE stream')), 2000);
      server.close((err) => {
        clearTimeout(guard);
        if (err) reject(err);
        else resolve();
      });
    });
    const closeMs = performance.now() - closeStart;
    assert.ok(closeMs < 1000, `server.close() should finish quickly with active SSE stream (took ${closeMs.toFixed(1)}ms)`);

    // Drain reader2 cleanly after server shutdown (tolerate extra keepalive chunks flushed before r.end())
    let reachedEof2 = false;
    let extraSse2 = '';
    for (let i = 0; i < 8; i++) {
      const chunk = await reader2.read().catch(() => ({ done: true }));
      if (chunk.done) {
        reachedEof2 = true;
        break;
      }
      extraSse2 += decoder.decode(chunk.value, { stream: true });
    }
    extraSse2 += decoder.decode();
    assert.equal(reachedEof2, true, 'Expected reader2 to reach EOF after server.close()');
    assert.equal(extraSse2.replace(/: keepalive\n\n/g, ''), '', `Unexpected SSE chunk after close: ${JSON.stringify(extraSse2)}`);
  } finally {
    executor.shutdown();
    if (server.listening) await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('22. Dynamic runtime repository discovery (Antigravity projects + sibling Git repos + config.json live + hermeticity)', async () => {
  const tmp = makeTempDir('orch-live-discovery-');
  const prevCfg = process.env.AGY_ORCHESTRATOR_CONFIG;
  const prevRoots = process.env.AGY_ORCHESTRATOR_REPO_ROOTS;
  const prevExclude = process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS;
  const prevRepos = process.env.AGY_ORCHESTRATOR_REPOS;

  const fakeHome = path.join(tmp, 'home');
  const projDir = path.join(fakeHome, '.gemini', 'config', 'projects');
  const srcRoot = path.join(tmp, 'src');
  const seedRepo = path.join(srcRoot, 'existing-app');
  const hiddenGit = path.join(srcRoot, '.hidden-repo');
  const nodeModGit = path.join(srcRoot, 'node_modules', 'dep-repo');
  const monoRoot = path.join(tmp, 'monorepo');
  const monoChild = path.join(monoRoot, 'pkg-inner');
  const extraRoot = path.join(tmp, 'custom-labs');
  const extraRepo = path.join(extraRoot, 'lab-one');
  const standaloneRepo = path.join(tmp, 'other-dir', 'solo-proj');
  const cfgPath = path.join(tmp, 'config.json');
  const dataDir = path.join(tmp, 'data');

  for (const d of [projDir, seedRepo, hiddenGit, nodeModGit, monoChild, extraRepo, standaloneRepo, dataDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.mkdirSync(path.join(seedRepo, '.git'));
  fs.mkdirSync(path.join(hiddenGit, '.git'));
  fs.mkdirSync(path.join(nodeModGit, '.git'));
  fs.mkdirSync(path.join(monoRoot, '.git'));
  fs.mkdirSync(path.join(monoChild, '.git'));
  fs.mkdirSync(path.join(extraRepo, '.git'));
  fs.mkdirSync(path.join(standaloneRepo, '.git'));
  fs.writeFileSync(path.join(seedRepo, 'README.md'), 'seed\n', 'utf8');

  const toUri = (p) => new URL(`file:///${p.replace(/\\/g, '/').replace(/^\/?/, '')}`).href;
  const writeAgyProject = (name, id, folder) => {
    fs.writeFileSync(
      path.join(projDir, `${name}.json`),
      JSON.stringify({ id, name, projectResources: { resources: [{ folderUri: toUri(folder) }] } }),
      'utf8',
    );
  };
  writeAgyProject('existing-app', 'proj_seed', seedRepo);
  writeAgyProject('mono-child', 'proj_mono_child', monoChild);

  delete process.env.AGY_ORCHESTRATOR_REPOS;
  delete process.env.AGY_ORCHESTRATOR_REPO_ROOTS;
  delete process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS;
  process.env.AGY_ORCHESTRATOR_CONFIG = cfgPath;
  fs.writeFileSync(cfgPath, JSON.stringify({}), 'utf8');

  // Helper to create config + http server
  const config = loadConfig({
    homeDir: fakeHome,
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    ignoreConfigFile: false,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, mcp } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 0. parsePathList + CLI --repo-roots flag
    assert.deepEqual(parsePathList(`a, b${path.delimiter}c`), ['a', 'b', 'c']);
    const parsedCli = parseArgs(['node', 'cli.mjs', 'serve', '--repo-roots', `${srcRoot},${extraRoot}`]);
    assert.deepEqual(parsedCli.opts.repoRoots, [srcRoot, extraRoot]);

    // 1. Initial discovery: seedRepo + monoChild, NOT monoRoot's other subdirs/hidden/node_modules, NOT extraRepo yet
    assert.equal(config.explicitAllowedRepos, false);
    const initialList = (await mcp.callTool('list_repos', {})).structuredContent.repos.map((r) => r.name);
    assert.ok(initialList.includes('existing-app'));
    assert.ok(initialList.includes('pkg-inner'));
    assert.ok(!initialList.includes('.hidden-repo'));
    assert.ok(!initialList.includes('dep-repo'));
    assert.ok(!initialList.includes('lab-one'));
    assert.equal(await (await fetch(`${base}/healthz`)).json().then((j) => j.allowedRepos), initialList.length);

    // 2. Create a new sibling Git repo with spaces in name inside srcRoot AFTER startup -> live pickup!
    const tiandiRepo = path.join(srcRoot, 'Tiandi Jie Project');
    fs.mkdirSync(path.join(tiandiRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(tiandiRepo, 'notes.txt'), 'line 1\nTiandi Jie runtime discovery OK\n', 'utf8');

    const afterSibling = (await mcp.callTool('list_repos', {})).structuredContent.repos.map((r) => r.name);
    assert.ok(afterSibling.includes('Tiandi Jie Project'), 'New sibling Git repo in src/ must be discovered live');

    const readNew = (await mcp.callTool('read_file', { repo: 'Tiandi Jie Project', path: 'notes.txt' })).structuredContent;
    assert.ok(readNew.content.includes('Tiandi Jie runtime discovery OK'));

    const guideAfter = (await mcp.callTool('orchestrator_guide', {})).structuredContent;
    assert.ok(guideAfter.allowed_repos.some((r) => r.name === 'Tiandi Jie Project'));

    const healthAfter = await (await fetch(`${base}/healthz`)).json();
    assert.equal(healthAfter.allowedRepos, afterSibling.length);

    // 3. Write a new ~/.gemini/config/projects/new-proj.json after startup -> live pickup!
    writeAgyProject('new-proj', 'proj_solo', standaloneRepo);
    const afterAgyProj = (await mcp.callTool('list_repos', {})).structuredContent.repos.map((r) => r.name);
    assert.ok(afterAgyProj.includes('solo-proj'), 'New Antigravity project json must be discovered live');

    // 4. Live config.json: repoRoots + excludedRepos
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        repoRoots: [extraRoot],
        excludedRepos: ['Tiandi Jie Project'],
      }),
      'utf8',
    );
    const afterCfgUpdate = (await mcp.callTool('list_repos', {})).structuredContent.repos.map((r) => r.name);
    assert.ok(afterCfgUpdate.includes('lab-one'), 'repoRoots in config.json must be scanned live');
    assert.ok(!afterCfgUpdate.includes('Tiandi Jie Project'), 'excludedRepos in config.json must filter live');

    // Un-excluding in config.json restores it live
    fs.writeFileSync(cfgPath, JSON.stringify({ repoRoots: [extraRoot], excludedRepos: [] }), 'utf8');
    const afterUnexclude = (await mcp.callTool('list_repos', {})).structuredContent.repos.map((r) => r.name);
    assert.ok(afterUnexclude.includes('Tiandi Jie Project'));

    // 5. Live config.json: dynamicDiscovery: false locks to static allowedRepos
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        allowedRepos: [seedRepo],
        dynamicDiscovery: false,
      }),
      'utf8',
    );
    const staticList = (await mcp.callTool('list_repos', {})).structuredContent.repos.map((r) => r.name);
    assert.deepEqual(staticList, ['existing-app']);

    // 6. Hermeticity: explicit allowedRepos via overrides or plain object MUST NOT scan siblings or homeDir
    const hermeticCfg = loadConfig({
      allowedRepos: [seedRepo],
      homeDir: fakeHome,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    assert.equal(hermeticCfg.explicitAllowedRepos, true);
    assert.deepEqual(
      hermeticCfg.allowedRepos.map((p) => path.basename(p)),
      ['existing-app'],
    );
    assert.deepEqual(
      resolveLiveAllowedRepos(hermeticCfg).map((p) => path.basename(p)),
      ['existing-app'],
    );
    assert.deepEqual(
      resolveLiveAllowedRepos({ allowedRepos: [seedRepo], ignoreConfigFile: true }).map((p) => path.basename(p)),
      ['existing-app'],
    );

    const standaloneDir = path.join(tmp, 'other-dir');
    const standaloneRepo2 = path.join(standaloneDir, 'solo-proj-two');
    const standaloneRepo3 = path.join(standaloneDir, 'solo-proj-three');
    fs.mkdirSync(path.join(standaloneRepo2, '.git'), { recursive: true });
    fs.mkdirSync(path.join(standaloneRepo3, '.git'), { recursive: true });

    // 7. Symlink/junction pointing to another discovered repo must not duplicate list_repos or break short-name calls
    const aliasLink = path.join(srcRoot, 'tiandi-alias');
    fs.symlinkSync(tiandiRepo, aliasLink, process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(cfgPath, JSON.stringify({}), 'utf8');
    const afterAlias = (await mcp.callTool('list_repos', {})).structuredContent.repos;
    const tiandiMatches = afterAlias.filter((r) => r.name === 'Tiandi Jie Project');
    assert.equal(tiandiMatches.length, 1, 'Symlink/junction alias must deduplicate against real repo');
    const readViaNameWithAlias = (await mcp.callTool('read_file', { repo: 'Tiandi Jie Project', path: 'notes.txt' }))
      .structuredContent;
    assert.ok(readViaNameWithAlias.content.includes('Tiandi Jie runtime discovery OK'));
    assert.equal(
      resolveAllowedRepo('Tiandi Jie Project', [tiandiRepo, aliasLink]).toLowerCase(),
      fs.realpathSync(tiandiRepo).toLowerCase(),
    );
    assert.equal(
      resolveAllowedRepo(aliasLink, [tiandiRepo]).toLowerCase(),
      fs.realpathSync(tiandiRepo).toLowerCase(),
    );

    // 8. Hermeticity via AGY_ORCHESTRATOR_REPOS env var
    process.env.AGY_ORCHESTRATOR_REPOS = seedRepo;
    try {
      const envCfg = loadConfig({
        homeDir: fakeHome,
        ignoreConfigFile: true,
        ignoreLsBridge: true,
      });
      assert.equal(envCfg.explicitAllowedRepos, true);
      assert.deepEqual(
        envCfg.allowedRepos.map((p) => path.basename(p)),
        ['existing-app'],
      );
      assert.deepEqual(
        resolveLiveAllowedRepos(envCfg).map((p) => path.basename(p)),
        ['existing-app'],
      );
    } finally {
      delete process.env.AGY_ORCHESTRATOR_REPOS;
    }

    // 9. discoverSiblingGitRepos: count >= 2 in non-standard parent dir, and refuses homeDir / tmpdir / fs root / monorepo parents
    const nonStdSiblings = discoverSiblingGitRepos([standaloneRepo, standaloneRepo2], [], { homeDir: fakeHome });
    assert.deepEqual(
      nonStdSiblings.map((p) => path.basename(p)),
      ['solo-proj', 'solo-proj-three', 'solo-proj-two'],
      'Parent with >= 2 seed repos must discover sibling Git repos even outside WORKSPACE_ROOT_BASENAMES',
    );
    assert.deepEqual(
      discoverSiblingGitRepos([path.join(fakeHome, 'direct-child')], [], { homeDir: fakeHome }),
      [],
    );
    assert.deepEqual(
      discoverSiblingGitRepos([monoChild], [], { homeDir: fakeHome }),
      [],
      'Parent containing .git (monorepo) must not be scanned as a workspace root',
    );
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    if (prevCfg === undefined) delete process.env.AGY_ORCHESTRATOR_CONFIG;
    else process.env.AGY_ORCHESTRATOR_CONFIG = prevCfg;
    if (prevRoots === undefined) delete process.env.AGY_ORCHESTRATOR_REPO_ROOTS;
    else process.env.AGY_ORCHESTRATOR_REPO_ROOTS = prevRoots;
    if (prevExclude === undefined) delete process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS;
    else process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS = prevExclude;
    if (prevRepos === undefined) delete process.env.AGY_ORCHESTRATOR_REPOS;
    else process.env.AGY_ORCHESTRATOR_REPOS = prevRepos;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('23. Translation-exclusive Opus/Sonnet routing guard and automatic Claude quota fallback chain', async () => {
  const tmp = makeTempDir('orch-translation-executors-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  // 1. Unit checks for TRANSLATION_EXECUTOR_ALIASES, isClaudeTranslationModel, isTranslationCycle, resolveCycleExecutorModel
  assert.equal(TRANSLATION_EXECUTOR_ALIASES['helium-high'], 'gemini-helium-high');
  assert.equal(TRANSLATION_EXECUTOR_ALIASES['neon-high'], 'gemini-4-neon-high');
  assert.equal(TRANSLATION_EXECUTOR_ALIASES['carbon-high'], 'gemini-4-carbon-high');
  assert.equal(TRANSLATION_EXECUTOR_ALIASES.opus, 'claude-opus-5-5-high');
  assert.equal(TRANSLATION_EXECUTOR_ALIASES['opus-high'], 'claude-opus-5-5-high');
  assert.equal(TRANSLATION_EXECUTOR_ALIASES['opus-medium'], 'claude-opus-5-5-medium');
  assert.equal(TRANSLATION_EXECUTOR_ALIASES.sonnet, 'claude-sonnet-5-5-high');
  assert.equal(TRANSLATION_EXECUTOR_ALIASES['sonnet-high'], 'claude-sonnet-5-5-high');
  assert.equal(TRANSLATION_EXECUTOR_ALIASES['sonnet-medium'], 'claude-sonnet-5-5-medium');

  assert.equal(isClaudeTranslationModel('claude-opus-5-5-high'), true);
  assert.equal(isClaudeTranslationModel('claude-sonnet-5-5-medium'), true);
  assert.equal(isClaudeTranslationModel('gemini-4-neon-high'), false);

  assert.equal(isTranslationCycle({ title: 'ZH -> EN batch', plan: 'Translate scenes with gametrans' }), true);
  assert.equal(isTranslationCycle({ title: 'Atualizar Bíblia de Localização', plan: 'Consolidar glossário da série' }), true);
  assert.equal(isTranslationCycle({ title: 'Scene 04', plan: 'Passo 1 fidelidade e Passo 2 localizador' }), true);
  for (const marker of [
    '/revisar-traducao',
    'revisão de traduções',
    'revisar tradução',
    'translation revision',
    'legacy translation',
    'legacy localization',
    'legacy script',
    'align_legacy',
    'triage_legacy',
    'polish_existing',
    'voice_blind_audit',
    'wrap_syntactic_dp',
    'blind A/B',
    'spoken table-read',
    'Stage 3A',
    'Stage 3B',
    'Etapa 3A',
    'etapa 3b',
    'abertura literária',
    'cross-scene voice review',
    'Translate poems, jokes, and puns',
  ]) {
    assert.equal(
      isTranslationCycle({ title: 'Batch task', plan: marker }),
      true,
      `Expected isTranslationCycle to match isolated marker "${marker}"`,
    );
  }
  assert.equal(isTranslationCycle({ title: 'Implement D3D11 presenter and x86 VWF hook', plan: 'Hook DrawText in Win32' }), false);
  assert.equal(isTranslationCycle({ title: 'Fix SPU2 DMA deadlock', plan: 'Synchronize ring buffer in Rust' }), false);

  // Global defaultExecutor NEVER allows Opus or Sonnet
  assert.throws(() => loadConfig({ allowedRepos: [repo], defaultExecutor: 'opus', ignoreConfigFile: true, ignoreLsBridge: true }), /reserved exclusively for translation/i);
  assert.throws(() => loadConfig({ allowedRepos: [repo], defaultExecutor: 'sonnet-high', ignoreConfigFile: true, ignoreLsBridge: true }), /reserved exclusively for translation/i);
  assert.throws(() => resolveExecutorModel('opus'), /reserved exclusively for translation/i);
  assert.throws(() => resolveExecutorModel('claude-sonnet-5-5-high'), /reserved exclusively for translation/i);

  assert.equal(
    resolveCycleExecutorModel({ executor: 'opus-high', title: 'Bíblia de Localização', plan: 'Revisar glossário gametrans' }),
    'claude-opus-5-5-high',
  );
  assert.equal(
    resolveExecutorModelForCycle({ executor: 'sonnet-medium', title: 'Scene batch', plan: 'Translate scenes ZH -> EN' }),
    'claude-sonnet-5-5-medium',
  );
  assert.throws(
    () => resolveCycleExecutorModel({ executor: 'opus', title: 'Implement D3D11 presenter and x86 VWF hook', plan: 'Add swapchain' }),
    /reserved exclusively for translation/i,
  );
  assert.throws(
    () => resolveCycleExecutorModel({ executor: 'sonnet', title: 'Fix SPU2 DMA deadlock', plan: 'Fix ADMA IRQ' }),
    /reserved exclusively for translation/i,
  );

  // Prototype lookup guard on alias dictionaries (#1)
  for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty', 'gemini-4-constructor']) {
    assert.throws(() => resolveExecutorModel(protoKey), /Unsupported executor model/i);
    assert.throws(
      () => resolveCycleExecutorModel({ executor: protoKey, title: 'Bíblia de Localização', plan: 'gametrans' }),
      /Unsupported executor model/i,
    );
  }

  // Quota regex & fallback chain helper checks (including underscore error codes)
  assert.equal(nextQuotaFallbackModel('claude-opus-5-5-high'), 'claude-sonnet-5-5-high');
  assert.equal(nextQuotaFallbackModel('claude-opus-5-5-medium'), 'claude-sonnet-5-5-high');
  assert.equal(nextQuotaFallbackModel('claude-opus-5-5-low'), 'claude-sonnet-5-5-high');
  assert.equal(nextQuotaFallbackModel('claude-sonnet-5-5-high'), 'gemini-4-neon-high');
  assert.equal(nextQuotaFallbackModel('claude-sonnet-5-5-medium'), 'gemini-4-neon-high');
  assert.equal(nextQuotaFallbackModel('claude-sonnet-5-5-low'), 'gemini-4-neon-high');
  assert.equal(nextQuotaFallbackModel('gemini-4-neon-high'), null);
  assert.equal(nextQuotaFallbackModel('gemini-4-neon-high', { fromClaudeFallback: true }), 'gemini-helium-high');
  assert.equal(nextQuotaFallbackModel('gemini-helium-high'), null);
  assert.equal(nextQuotaFallbackModel('gemini-helium-high', { fromClaudeFallback: true }), null);
  for (const quotaMsg of [
    '429 RESOURCE_EXHAUSTED: quota exceeded',
    'rate_limit_exceeded',
    'RATE_LIMIT_EXCEEDED',
    'resource_exhausted_error',
    'err_resource_exhausted',
    'quota_exceeded',
    'insufficient_quota',
    'too_many_requests',
    'overloaded_error',
    'api_overloaded_error',
    'http_429',
    'credit_exhausted',
    'out_of_credits',
  ]) {
    assert.match(quotaMsg, CLAUDE_QUOTA_ERROR_RE, `Expected quota regex to match "${quotaMsg}"`);
  }
  assert.doesNotMatch('SyntaxError: unexpected token', CLAUDE_QUOTA_ERROR_RE);
  assert.doesNotMatch('ENOENT: no such file', CLAUDE_QUOTA_ERROR_RE);

  // 2. Mock LS HTTP 429 cascade: opus -> sonnet -> neon-high + /analise strictly on gemini-4-neon-high
  const createdReqs = [];
  let convSeq = 0;
  let scenarioMode = 'http429'; // 'http429' | 'state_0step' | 'state_1step' | 'state_gt1step' | 'analise_in_session_fix'
  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      createdReqs.push({ title: body.title, model: body.model });
      const titleStr = String(body.title || '');
      const isAnalise = titleStr.includes('/analise') && !titleStr.includes('/analise-fix');
      const isAnaliseFix = titleStr.includes('/analise-fix');

      if (scenarioMode === 'http429' && (body.model === 'claude-opus-5-5-high' || body.model === 'claude-sonnet-5-5-high')) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'RESOURCE_EXHAUSTED: quota exceeded' }));
        return;
      }
      if (scenarioMode === 'state_0step' && body.model === 'gemini-4-neon-high') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'too_many_requests: capacity limit' }));
        return;
      }
      convSeq += 1;
      const id = `conv_tr_${convSeq}`;
      const logDir = path.join(brainDir, id, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const failState0Step = scenarioMode === 'state_0step' && body.model === 'claude-sonnet-5-5-high';
      const failState1Step = scenarioMode === 'state_1step' && body.model === 'claude-opus-5-5-high';
      const failStateGt1Step = scenarioMode === 'state_gt1step' && body.model === 'claude-opus-5-5-high';
      const failWithState = failState0Step || failState1Step || failStateGt1Step;

      if (!failWithState) {
        fs.writeFileSync(path.join(repo, 'scene_01.txt'), `Translated scene line (${body.model})\n`, 'utf8');
      }
      let transcriptText = '';
      if (failState1Step) {
        transcriptText =
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'read_file' }],
          }) + '\n';
      } else if (failStateGt1Step) {
        transcriptText =
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'read_file' }, { name: 'edit_file' }],
          }) + '\n';
      } else if (!failState0Step) {
        let content = `Translated scene_01 via ${body.model}.\n/analise: APROVADO — 0 pontos`;
        if (scenarioMode === 'analise_in_session_fix') {
          const subDir = path.join(brainDir, id, '.system_generated', 'subagents');
          fs.mkdirSync(subDir, { recursive: true });
          const subId = `sub_tr_fix_${convSeq}`;
          fs.writeFileSync(
            path.join(subDir, `${subId}.json`),
            JSON.stringify({ conversationId: subId, subagentDescriptor: { role: 'Clean Code Reviewer', typeName: 'research' }, state: 'SUBAGENT_STATE_ALIVE' }),
            'utf8',
          );
          const subLogDir = path.join(brainDir, subId, '.system_generated', 'logs');
          fs.mkdirSync(subLogDir, { recursive: true });
          fs.writeFileSync(
            path.join(subLogDir, 'transcript.jsonl'),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              content: '## Qualidade\n1. Must: ajustar pontuação em scene_01.txt:1',
            }) + '\n',
            'utf8',
          );
          content = `Fixed scene_01 via ${body.model}.\n/analise:\n- scene_01.txt:1: corrigido (pontuação)`;
        }
        transcriptText =
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content,
            input_tokens: 100,
            output_tokens: 30,
          }) + '\n';
      }
      fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), transcriptText, 'utf8');
      mockLs._stateErrors = mockLs._stateErrors || new Map();
      if (failWithState) {
        mockLs._stateErrors.set(id, failStateGt1Step ? 'rate_limit_exceeded' : '429 RESOURCE_EXHAUSTED: quota exceeded');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' }, _model: body.model } }));
      return;
    }

    if (req.url === '/product.v1.ConversationService/GetConversation') {
      const errMsg = mockLs._stateErrors?.get(body.conversationId);
      if (errMsg) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: body.conversationId,
            state: { runState: 'RUN_STATE_IDLE', error: { message: errMsg } },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: body.conversationId, state: { runState: 'RUN_STATE_IDLE', summary: 'Done' } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${mockLs.address().port}`;

  // Also write a mock CLI script to test CLI quota fallback (implement + fix-round)
  const cliQuotaScript = path.join(tmp, 'mock-cli-quota.mjs');
  const cliArgsLog = path.join(tmp, 'cli-args-log.jsonl');
  fs.writeFileSync(
    cliQuotaScript,
    `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const convIdx = args.indexOf('--conversation');
const convArg = convIdx >= 0 ? args[convIdx + 1] : null;
const prompt = args[args.indexOf('-p') + 1] || '';
fs.appendFileSync(${JSON.stringify(cliArgsLog)}, JSON.stringify({ model, convArg, hasOriginalPlan: prompt.includes('Original Plan:'), prompt }) + '\\n', 'utf8');
if (prompt.startsWith('/analise')) {
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'APROVADO — 0 pontos\\nCLI ok.' } }));
  process.exit(0);
}
if (convArg && !process.env.ALLOW_RESUME_OPUS) {
  // On fix round: initial resume attempt on opus hits underscore quota error; fallback must drop --conversation and include Original Plan
  console.error('rate_limit_exceeded on ' + model);
  process.exit(1);
}
if (process.env.FORCE_FIX_QUOTA_ALL_CLAUDE === '1' && model.startsWith('claude-')) {
  console.error('resource_exhausted_error on ' + model);
  process.exit(1);
}
if (!process.env.ALLOW_RESUME_OPUS && !process.env.FORCE_FIX_QUOTA_ALL_CLAUDE && (model === 'claude-opus-5-5-high' || model === 'claude-sonnet-5-5-high')) {
  console.error('429 rate_limit_exceeded: quota exhausted for ' + model);
  process.exit(1);
}
fs.writeFileSync(path.join(process.cwd(), 'scene_cli.txt'), 'CLI translated (' + model + ')\\n', 'utf8');
console.log(JSON.stringify({ event: 'init', conversation_id: 'cli_conv_' + model }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'edit_file', state: 'DONE' } }));
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'cli_conv_' + model, response: 'CLI completed on ' + model } }));
`,
    'utf8',
  );

  const prevAutoAnalise = process.env.AGY_ORCHESTRATOR_AUTO_ANALISE;
  process.env.AGY_ORCHESTRATOR_AUTO_ANALISE = '1';

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'conversation',
    lsAddress: lsAddr,
    csrfToken: 'csrf_test_tr',
    brainDir,
    pollIntervalMs: 30,
    autoAnalise: true,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const mcp = createMcpDispatcher({ config, store, executor });

  try {
    // orchestrator_guide & start_cycle schema consistently document translation_executors (#5)
    const guide = (await mcp.callTool('orchestrator_guide', {})).structuredContent;
    assert.ok(guide.translation_executors);
    assert.equal(guide.translation_executors.aliases['opus-high'], 'claude-opus-5-5-high');
    assert.equal(guide.translation_executors.aliases['sonnet-high'], 'claude-sonnet-5-5-high');
    assert.match(guide.workflow[1], /opus-high.*sonnet-high/i);
    const listRes = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 23, method: 'tools/list', params: {} });
    const startTool = listRes.result.tools.find((t) => t.name === 'start_cycle');
    assert.match(startTool.description, /opus-high.*sonnet-high/i);

    // start_cycle rejects opus/sonnet on non-translation cycles
    const rejectedCodeOpus = await mcp.callTool('start_cycle', {
      title: 'Implement D3D11 presenter and x86 VWF hook',
      repo: 'repo',
      plan: 'Implement swapchain presenter and font width hook',
      executor: 'opus-high',
    });
    assert.equal(rejectedCodeOpus.isError, true);
    assert.match(rejectedCodeOpus.content[0].text, /reserved exclusively for translation/i);

    const rejectedCodeSonnet = await mcp.callTool('start_cycle', {
      title: 'Fix SPU2 DMA deadlock',
      repo: 'repo',
      plan: 'Resolve DMA ring buffer lock contention',
      executor: 'sonnet-high',
    });
    assert.equal(rejectedCodeSonnet.isError, true);
    assert.match(rejectedCodeSonnet.content[0].text, /reserved exclusively for translation/i);

    // start_cycle accepts opus-high on gametrans ZH -> EN cycle and cascades 429 opus -> sonnet -> neon-high
    const started = await mcp.callTool('start_cycle', {
      title: 'gametrans scene_01 (ZH -> EN)',
      repo: 'repo',
      plan: 'Translate scene_01 via gametrans scene_submit_step with Bíblia de Localização',
      executor: 'opus-high',
      run_analise: true,
    });
    assert.equal(started.isError, undefined);
    assert.equal(started.structuredContent.executor_model, 'claude-opus-5-5-high');

    const polled = (await mcp.callTool('poll_cycle', { cycle_id: started.structuredContent.cycle_id, wait_seconds: 10 }))
      .structuredContent;
    assert.equal(polled.status, 'awaiting_review');
    assert.equal(polled.executor_model, 'gemini-4-neon-high');
    assert.equal(polled.latest_round.analise?.verdict, 'approved');
    assert.ok(
      polled.latest_round.live_steps.some((s) => s.includes('claude-opus-5-5-high') && s.includes('claude-sonnet-5-5-high')),
      'Live steps must record opus -> sonnet quota fallback',
    );
    assert.ok(
      polled.latest_round.live_steps.some((s) => s.includes('claude-sonnet-5-5-high') && s.includes('gemini-4-neon-high')),
      'Live steps must record sonnet -> neon-high quota fallback',
    );
    assert.deepEqual(
      createdReqs.map((r) => r.model),
      ['claude-opus-5-5-high', 'claude-sonnet-5-5-high', 'gemini-4-neon-high'],
    );
    assert.equal(polled.latest_round.analise?.mode, 'in_session_subagent');
    assert.equal(polled.latest_round.analise?.model, 'gemini-4-neon-high');

    // Approve cycle #1 before running stateError + 4th-hop fallback test on same repo
    const revOk = await mcp.callTool('submit_review', {
      cycle_id: started.structuredContent.cycle_id,
      verdict: 'approved',
      summary: 'Fallback translation + /analise ok',
    });
    assert.equal(revOk.structuredContent.status, 'approved');
    assert.match(revOk.structuredContent.next_action, /start_cycle\(wait_mode="detached"\)/i);
    assert.match(revOk.structuredContent.next_action, /user_response_style_policy/i);
    assert.match(revOk.structuredContent.next_action, /what was done.*what was fixed.*what was not done\/fixed/i);

    // 2b. Polling stateError on zero-step Claude session cascades sonnet -> neon-high (429) -> helium-high
    scenarioMode = 'state_0step';
    const stateStarted = await mcp.callTool('start_cycle', {
      title: 'gametrans scene_02 (ZH -> PT-BR)',
      repo: 'repo',
      plan: 'Passo 1 fidelidade via gametrans',
      executor: 'sonnet-high',
      run_analise: true,
    });
    assert.equal(stateStarted.isError, undefined);
    const statePolled = (
      await mcp.callTool('poll_cycle', { cycle_id: stateStarted.structuredContent.cycle_id, wait_seconds: 10 })
    ).structuredContent;
    assert.equal(statePolled.status, 'awaiting_review');
    assert.equal(statePolled.executor_model, 'gemini-helium-high');
    assert.equal(statePolled.latest_round.analise?.verdict, 'approved');
    assert.ok(statePolled.latest_round.response.includes('gemini-helium-high'));
    const rev2Ok = await mcp.callTool('submit_review', {
      cycle_id: stateStarted.structuredContent.cycle_id,
      verdict: 'approved',
      summary: 'stateError fallback ok',
    });
    assert.equal(rev2Ok.structuredContent.status, 'approved');

    // 2c. Polling stateError with stepCount === 1 retries (opus -> sonnet)
    scenarioMode = 'state_1step';
    const step1Started = await mcp.callTool('start_cycle', {
      title: 'gametrans scene_03 (ZH -> EN)',
      repo: 'repo',
      plan: 'Translate scene_03 with gametrans',
      executor: 'opus-high',
      run_analise: false,
    });
    assert.equal(step1Started.isError, undefined);
    const step1Polled = (
      await mcp.callTool('poll_cycle', { cycle_id: step1Started.structuredContent.cycle_id, wait_seconds: 10 })
    ).structuredContent;
    assert.equal(step1Polled.status, 'awaiting_review');
    assert.equal(step1Polled.executor_model, 'claude-sonnet-5-5-high');
    await mcp.callTool('submit_review', {
      cycle_id: step1Started.structuredContent.cycle_id,
      verdict: 'approved',
      summary: '1-step stateError retry ok',
    });

    // 2d. Polling stateError with stepCount > 1 MUST NOT retry (fails without fallback)
    scenarioMode = 'state_gt1step';
    const gt1Started = await mcp.callTool('start_cycle', {
      title: 'gametrans scene_04 (ZH -> EN)',
      repo: 'repo',
      plan: 'Translate scene_04 with gametrans',
      executor: 'opus-high',
      run_analise: false,
    });
    assert.equal(gt1Started.isError, undefined);
    const gt1Polled = (
      await mcp.callTool('poll_cycle', { cycle_id: gt1Started.structuredContent.cycle_id, wait_seconds: 10 })
    ).structuredContent;
    assert.equal(gt1Polled.status, 'failed');
    assert.equal(gt1Polled.executor_model, 'claude-opus-5-5-high');
    assert.match(gt1Polled.latest_round.error || '', /rate_limit_exceeded/);

    // 2e. In-session /analise Must finding fixed inside single master session (no extra /analise or /analise-fix CreateConversation)
    scenarioMode = 'analise_in_session_fix';
    const reqsBeforeAnaliseFix = createdReqs.length;
    const analiseFixStarted = await mcp.callTool('start_cycle', {
      title: 'gametrans scene_05 (ZH -> EN)',
      repo: 'repo',
      plan: 'Translate scene_05 with gametrans',
      executor: 'opus-high',
      run_analise: true,
    });
    assert.equal(analiseFixStarted.isError, undefined);
    const analiseFixPolled = (
      await mcp.callTool('poll_cycle', { cycle_id: analiseFixStarted.structuredContent.cycle_id, wait_seconds: 10 })
    ).structuredContent;
    assert.equal(analiseFixPolled.status, 'awaiting_review');
    assert.equal(analiseFixPolled.executor_model, 'claude-opus-5-5-high');
    assert.equal(analiseFixPolled.latest_round.analise?.mode, 'in_session_subagent');
    assert.equal(analiseFixPolled.latest_round.analise?.model, 'claude-opus-5-5-high');
    assert.equal(analiseFixPolled.latest_round.analise?.verdict, 'fixed');
    assert.equal(analiseFixPolled.latest_round.analise?.fixApplied, true);
    assert.equal(createdReqs.slice(reqsBeforeAnaliseFix).length, 1, 'Expected single master session CreateConversation');
    await mcp.callTool('submit_review', {
      cycle_id: analiseFixStarted.structuredContent.cycle_id,
      verdict: 'approved',
      summary: 'in-session /analise fix ok',
    });

    // 3. Verify CLI quota fallback (implement: opus -> sonnet -> neon-high, plus fix-round full-prompt fallback without stale --conversation)
    const cliConfig = loadConfig({
      allowedRepos: [repo],
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      executionBackend: 'cli',
      agyBin: [process.execPath, cliQuotaScript],
      autoAnalise: false,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    const cliStore = new OrchestratorStore(path.join(tmp, 'cli-data'));
    const cliExec = new LoopExecutor({ store: cliStore, config: cliConfig });
    const cliMcp = createMcpDispatcher({ config: cliConfig, store: cliStore, executor: cliExec });
    const cliStart = await cliMcp.callTool('start_cycle', {
      title: 'Tradução literária CLI batch',
      repo: 'repo',
      plan: 'Translate dialogue strings (ZH -> EN) using glossário',
      executor: 'opus',
      run_analise: false,
    });
    assert.equal(cliStart.isError, undefined);
    const cliDone = await cliExec.waitForCycle(cliStart.structuredContent.cycle_id, 10);
    assert.equal(cliDone.status, 'awaiting_review');
    assert.equal(cliDone.executorModel, 'gemini-4-neon-high');
    assert.ok(cliDone.rounds[0].response.includes('CLI completed on gemini-4-neon-high'));
    assert.ok(cliDone.rounds[0].liveSteps.some((s) => s.includes('claude-opus-5-5-high') && s.includes('claude-sonnet-5-5-high')));
    assert.ok(cliDone.rounds[0].liveSteps.some((s) => s.includes('claude-sonnet-5-5-high') && s.includes('gemini-4-neon-high')));
    await cliMcp.callTool('submit_review', {
      cycle_id: cliDone.id,
      verdict: 'approved',
      summary: 'CLI implement fallback ok',
    });

    // 3b. CLI fix-round fallback: round 1 succeeds on opus with conversationId; round 2 (fix) hits quota and falls back with full prompt & no --conversation
    fs.writeFileSync(cliArgsLog, '', 'utf8');
    process.env.ALLOW_RESUME_OPUS = '1';
    const cliFixStart = await cliMcp.callTool('start_cycle', {
      title: 'Tradução literária CLI fix-round',
      repo: 'repo',
      plan: 'Translate dialogue strings (ZH -> EN) using glossário',
      executor: 'opus-high',
      run_analise: false,
    });
    assert.equal(cliFixStart.isError, undefined);
    const cliFixR1 = await cliExec.waitForCycle(cliFixStart.structuredContent.cycle_id, 10);
    assert.equal(cliFixR1.status, 'awaiting_review');
    assert.equal(cliFixR1.executorModel, 'claude-opus-5-5-high');
    assert.equal(cliFixR1.conversationId, 'cli_conv_claude-opus-5-5-high');

    delete process.env.ALLOW_RESUME_OPUS;
    process.env.FORCE_FIX_QUOTA_ALL_CLAUDE = '1';
    fs.writeFileSync(cliArgsLog, '', 'utf8');
    const cliFixReview = await cliMcp.callTool('submit_review', {
      cycle_id: cliFixR1.id,
      verdict: 'changes_requested',
      summary: 'Ajustar tom da cena',
      feedback: 'Manter pronome formal na linha 3',
      auto_fix: true,
    });
    assert.equal(cliFixReview.structuredContent.fix_dispatched, true);
    const cliFixR2 = await cliExec.waitForCycle(cliFixR1.id, 10);
    assert.equal(cliFixR2.status, 'awaiting_review');
    assert.equal(cliFixR2.executorModel, 'gemini-4-neon-high');
    const fixInvocations = fs
      .readFileSync(cliArgsLog, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(fixInvocations.length, 3);
    assert.deepEqual(
      fixInvocations.map((x) => ({ model: x.model, convArg: x.convArg, hasOriginalPlan: x.hasOriginalPlan })),
      [
        { model: 'claude-opus-5-5-high', convArg: 'cli_conv_claude-opus-5-5-high', hasOriginalPlan: false },
        { model: 'claude-sonnet-5-5-high', convArg: null, hasOriginalPlan: true },
        { model: 'gemini-4-neon-high', convArg: null, hasOriginalPlan: true },
      ],
    );
    delete process.env.FORCE_FIX_QUOTA_ALL_CLAUDE;
    await cliExec.shutdown();
  } finally {
    delete process.env.ALLOW_RESUME_OPUS;
    delete process.env.FORCE_FIX_QUOTA_ALL_CLAUDE;
    if (prevAutoAnalise === undefined) delete process.env.AGY_ORCHESTRATOR_AUTO_ANALISE;
    else process.env.AGY_ORCHESTRATOR_AUTO_ANALISE = prevAutoAnalise;
    await executor.shutdown();
    await new Promise((r) => mockLs.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('24. Silent 0-step Antigravity LS/CLI Claude exits, transcriptError parsing, st.summary guard, and model-router sync', async () => {
  const tmp = makeTempDir('orch-silent-claude-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  const routerDir = path.join(tmp, 'agy-cfg');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(routerDir, { recursive: true });
  initGitRepo(repo);

  // 1. Transcript error extraction avoids false positives in USER_INPUT / SYSTEM_MESSAGE / GENERIC tool outputs
  const trConvId = 'conv_tr_parse_1';
  const trDir = path.join(brainDir, trConvId, '.system_generated', 'logs');
  fs.mkdirSync(trDir, { recursive: true });
  const trFile = path.join(trDir, 'transcript.jsonl');
  fs.writeFileSync(
    trFile,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'You are executing... quota_exceeded' }),
      JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'System hook error: rate_limit' }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'tool output: 429 resource_exhausted' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const trCache = {};
  const cleanProg = readTranscriptProgress(brainDir, trConvId, trCache);
  assert.equal(cleanProg.transcriptError, '');
  assert.equal(cleanProg.steps.length, 0);
  assert.equal(cleanProg.hasFinalPlanner, false);

  fs.appendFileSync(
    trFile,
    JSON.stringify({ step_index: 3, type: 'ERROR', error: { message: '429 RESOURCE_EXHAUSTED: model quota depleted' } }) + '\n',
    'utf8',
  );
  const errProg = readTranscriptProgress(brainDir, trConvId, trCache);
  assert.match(errProg.transcriptError, /RESOURCE_EXHAUSTED/);

  // A subsequent healthy PLANNER_RESPONSE clears a recovered earlier transcriptError, while a trailing ERROR sticks
  fs.appendFileSync(
    trFile,
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Recovered cleanly' }) + '\n',
    'utf8',
  );
  const recoveredProg = readTranscriptProgress(brainDir, trConvId, trCache);
  assert.equal(recoveredProg.transcriptError, '');
  assert.equal(recoveredProg.finalResponse, 'Recovered cleanly');

  fs.appendFileSync(
    trFile,
    JSON.stringify({ step_index: 5, type: 'ERROR', status: 'ERROR' }) + '\n',
    'utf8',
  );
  const trailingErrProg = readTranscriptProgress(brainDir, trConvId, trCache);
  assert.equal(trailingErrProg.transcriptError, 'ERROR');

  // 2. markRouterClaudeQuotaExhausted isolation, loadConfig options, and atomic update preserving existing keys
  const prevToolkitCfg = process.env.AGY_TOOLKIT_CONFIG_DIR;
  try {
    const routerPath = path.join(routerDir, 'model-router.json');
    fs.writeFileSync(routerPath, JSON.stringify({ enabled: true, maxTier: 2, allowClaudeForTranslation: true }), 'utf8');
    process.env.AGY_TOOLKIT_CONFIG_DIR = routerDir;

    // ignoreConfigFile: true must still skip even when AGY_TOOLKIT_CONFIG_DIR is set
    const skippedRes = markRouterClaudeQuotaExhausted({ config: { ignoreConfigFile: true } });
    assert.equal(skippedRes.updated, false);
    assert.equal(skippedRes.skipped, true);
    assert.equal(JSON.parse(fs.readFileSync(routerPath, 'utf8')).claudeQuotaExhausted, undefined);

    // loadConfig preserves syncModelRouter: false and modelRouterConfigPath
    const disabledCfg = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      syncModelRouter: false,
      modelRouterConfigPath: routerPath,
    });
    assert.equal(disabledCfg.syncModelRouter, false);
    assert.equal(disabledCfg.modelRouterConfigPath, routerPath);
    const disabledRes = markRouterClaudeQuotaExhausted({ config: disabledCfg });
    assert.equal(disabledRes.updated, false);
    assert.equal(disabledRes.skipped, true);

    const updatedRes = markRouterClaudeQuotaExhausted({ config: { ignoreConfigFile: false } });
    assert.equal(updatedRes.updated, true);
    assert.equal(updatedRes.path, routerPath);
    const savedRouter = JSON.parse(fs.readFileSync(routerPath, 'utf8'));
    assert.deepEqual(savedRouter, { enabled: true, maxTier: 2, allowClaudeForTranslation: true, claudeQuotaExhausted: true });
    const idempotentRes = markRouterClaudeQuotaExhausted({ config: {} });
    assert.equal(idempotentRes.updated, false);
    assert.equal(idempotentRes.alreadySet, true);
  } finally {
    if (prevToolkitCfg === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevToolkitCfg;
  }

  // 3. Mock Antigravity LS reproducing real c699bf74 / 5ff57009 behavior:
  // CreateConversation returns 200 RUN_STATE_RUNNING, GetConversation returns RUN_STATE_IDLE with st.error = ''
  // and st.summary = "You are executing...", and transcript.jsonl has only USER_INPUT + SYSTEM_MESSAGE (0 PLANNER_RESPONSE).
  const createdReqs = [];
  let seq = 0;
  let mode = 'silent_ls'; // 'silent_ls' | 'transcript_err' | 'analise_fix_silent' | 'non_claude_empty'
  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      seq += 1;
      const id = `conv_silent_${seq}`;
      const titleStr = String(body.title || '');
      const isAnalise = titleStr.includes('/analise') && !titleStr.includes('/analise-fix');
      const isAnaliseFix = titleStr.includes('/analise-fix');
      createdReqs.push({ id, title: titleStr, model: body.model });

      const logDir = path.join(brainDir, id, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const headerLines = [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'You are executing an implementation plan authored by Carbon...' }),
        JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[agy-toolkit snapshot]' }),
      ];

      const isClaudeSilent =
        (mode === 'silent_ls' && body.model.startsWith('claude-')) ||
        (mode === 'analise_fix_silent' && body.model.startsWith('claude-'));
      const isTranscriptErr =
        mode === 'transcript_err' && body.model === 'claude-opus-5-5-high';
      const isNonClaudeEmpty = mode === 'non_claude_empty' && body.model === 'gemini-4-neon-high';

      if (isTranscriptErr) {
        headerLines.push(
          JSON.stringify({ step_index: 2, type: 'ERROR', error: { message: '429 rate_limit_exceeded in transcript' } }),
        );
      } else if (!isClaudeSilent && !isNonClaudeEmpty) {
        fs.writeFileSync(path.join(repo, 'scene_silent.txt'), `Translated by ${body.model}\n`, 'utf8');
        if (mode === 'silent_ls' || mode === 'analise_fix_silent') {
          const subDir = path.join(brainDir, id, '.system_generated', 'subagents');
          fs.mkdirSync(subDir, { recursive: true });
          const subId = `sub_silent_${seq}`;
          fs.writeFileSync(
            path.join(subDir, `${subId}.json`),
            JSON.stringify({ conversationId: subId, subagentDescriptor: { role: 'Clean Code Reviewer', typeName: 'research' }, state: 'SUBAGENT_STATE_ALIVE' }),
            'utf8',
          );
          const subLogDir = path.join(brainDir, subId, '.system_generated', 'logs');
          fs.mkdirSync(subLogDir, { recursive: true });
          fs.writeFileSync(
            path.join(subLogDir, 'transcript.jsonl'),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              content:
                mode === 'analise_fix_silent'
                  ? 'Qualidade\n1. Must: ajustar scene_silent.txt:1'
                  : 'APROVADO — 0 pontos\nConferido scene_silent.txt.',
            }) + '\n',
            'utf8',
          );
        }
        const content =
          mode === 'analise_fix_silent'
            ? `Completed by ${body.model}.\n/analise:\n- scene_silent.txt:1: corrigido`
            : `Completed by ${body.model}`;
        headerLines.push(
          JSON.stringify({
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content,
            input_tokens: 120,
            output_tokens: 25,
          }),
        );
      }

      fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), headerLines.join('\n') + '\n', 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } } }));
      return;
    }

    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: body.conversationId,
          state: {
            runState: 'RUN_STATE_IDLE',
            error: '',
            summary: 'You are executing an implementation plan authored by Carbon (architect/reviewer)...',
          },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${mockLs.address().port}`;

  const syncRouterDir = path.join(tmp, 'sync-router');
  fs.mkdirSync(syncRouterDir, { recursive: true });
  const syncRouterPath = path.join(syncRouterDir, 'model-router.json');
  fs.writeFileSync(syncRouterPath, JSON.stringify({ enabled: true, claudeQuotaExhausted: false }), 'utf8');

  const prevAutoAnalise = process.env.AGY_ORCHESTRATOR_AUTO_ANALISE;
  process.env.AGY_ORCHESTRATOR_AUTO_ANALISE = '1';
  const prevCfgDir = process.env.AGY_TOOLKIT_CONFIG_DIR;
  process.env.AGY_TOOLKIT_CONFIG_DIR = syncRouterDir;

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'conversation',
    lsAddress: lsAddr,
    csrfToken: 'csrf_silent_test',
    brainDir,
    pollIntervalMs: 30,
    autoAnalise: true,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
    modelRouterConfigPath: syncRouterPath,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const mcp = createMcpDispatcher({ config, store, executor });

  try {
    // 3a. Opus + Sonnet both exit RUN_STATE_IDLE with st.error='', st.summary='You are executing...', 0 steps -> cascades to neon-high and marks model-router.json
    const s1 = await mcp.callTool('start_cycle', {
      title: 'gametrans silent fallback (ZH -> EN)',
      repo: 'repo',
      plan: 'Translate scene_silent via gametrans with Bíblia de Localização',
      executor: 'opus-high',
      run_analise: true,
    });
    assert.equal(s1.isError, undefined);
    const p1 = (await mcp.callTool('poll_cycle', { cycle_id: s1.structuredContent.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(p1.status, 'awaiting_review');
    assert.equal(p1.executor_model, 'gemini-4-neon-high');
    assert.equal(store.getCycle(p1.cycle_id).rounds[0].model, 'gemini-4-neon-high');
    assert.equal(p1.latest_round.response, 'Completed by gemini-4-neon-high');
    assert.doesNotMatch(p1.latest_round.response, /You are executing/);
    assert.equal(p1.latest_round.analise?.verdict, 'approved');
    assert.equal(p1.latest_round.analise?.mode, 'in_session_subagent');
    assert.equal(p1.latest_round.analise?.model, 'gemini-4-neon-high');
    assert.deepEqual(
      createdReqs.map((r) => r.model),
      ['claude-opus-5-5-high', 'claude-sonnet-5-5-high', 'gemini-4-neon-high'],
    );
    assert.equal(JSON.parse(fs.readFileSync(syncRouterPath, 'utf8')).claudeQuotaExhausted, true);
    await mcp.callTool('submit_review', { cycle_id: p1.cycle_id, verdict: 'approved', summary: 'Silent fallback ok' });

    // 3b. transcriptError (empty st.error) triggers fallback opus -> sonnet
    mode = 'transcript_err';
    const reqsBefore3b = createdReqs.length;
    const s2 = await mcp.callTool('start_cycle', {
      title: 'gametrans transcript error (ZH -> EN)',
      repo: 'repo',
      plan: 'Translate scene_silent via gametrans',
      executor: 'opus-high',
      run_analise: false,
    });
    const p2 = (await mcp.callTool('poll_cycle', { cycle_id: s2.structuredContent.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(p2.status, 'awaiting_review');
    assert.equal(p2.executor_model, 'claude-sonnet-5-5-high');
    assert.deepEqual(
      createdReqs.slice(reqsBefore3b).map((r) => r.model),
      ['claude-opus-5-5-high', 'claude-sonnet-5-5-high'],
    );
    await mcp.callTool('submit_review', { cycle_id: p2.cycle_id, verdict: 'approved', summary: 'Transcript error fallback ok' });

    // 3c. Single master session silent 0-step exit cascades opus -> sonnet -> neon-high and records in-session /analise fix
    mode = 'analise_fix_silent';
    const reqsBefore3c = createdReqs.length;
    const s3 = await mcp.callTool('start_cycle', {
      title: 'gametrans analise-fix silent (ZH -> EN)',
      repo: 'repo',
      plan: 'Translate scene_silent via gametrans',
      executor: 'opus-high',
      run_analise: true,
    });
    const p3 = (await mcp.callTool('poll_cycle', { cycle_id: s3.structuredContent.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(p3.status, 'awaiting_review');
    assert.equal(p3.executor_model, 'gemini-4-neon-high');
    assert.equal(p3.latest_round.analise?.mode, 'in_session_subagent');
    assert.equal(p3.latest_round.analise?.model, 'gemini-4-neon-high');
    assert.equal(p3.latest_round.analise?.verdict, 'fixed');
    assert.equal(p3.latest_round.analise?.fixApplied, true);
    assert.match(p3.latest_round.analise?.fixSummary || '', /corrigido/);
    assert.deepEqual(
      createdReqs.slice(reqsBefore3c).map((r) => r.model),
      ['claude-opus-5-5-high', 'claude-sonnet-5-5-high', 'gemini-4-neon-high'],
    );
    await mcp.callTool('submit_review', { cycle_id: p3.cycle_id, verdict: 'approved', summary: 'analise-fix silent fallback ok' });

    // 3d. Non-Claude 0-step idle MUST NOT echo st.summary ("You are executing...") as response
    mode = 'non_claude_empty';
    const s4 = await mcp.callTool('start_cycle', {
      title: 'Non-Claude empty guard',
      repo: 'repo',
      plan: 'Check st.summary guard',
      executor: 'neon-high',
      run_analise: false,
    });
    const p4 = (await mcp.callTool('poll_cycle', { cycle_id: s4.structuredContent.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(p4.status, 'awaiting_review');
    assert.equal(p4.latest_round.response, 'Antigravity session completed.');
    assert.doesNotMatch(p4.latest_round.response, /You are executing/);
    await mcp.callTool('submit_review', { cycle_id: p4.cycle_id, verdict: 'approved', summary: 'st.summary guard ok' });

    // 4. CLI silent 0-step exit (exit code 0 with empty stdout/stderr) cascades opus -> sonnet -> neon-high,
    // while explicit non-quota error on opus fails without fallback
    const cliSilentScript = path.join(tmp, 'mock-cli-silent.mjs');
    fs.writeFileSync(
      cliSilentScript,
      `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const prompt = args[args.indexOf('-p') + 1] || '';
if (prompt.includes('FORCE_NON_QUOTA_ERR')) {
  console.error('Invalid API key');
  process.exit(1);
}
if (model.startsWith('claude-')) {
  process.exit(0);
}
fs.writeFileSync(path.join(process.cwd(), 'scene_cli_silent.txt'), 'CLI silent fallback (' + model + ')\\n', 'utf8');
console.log(JSON.stringify({ event: 'init', conversation_id: 'cli_silent_' + model }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'edit_file', state: 'DONE' } }));
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'cli_silent_' + model, response: 'CLI silent fallback succeeded on ' + model } }));
`,
      'utf8',
    );
    const cliCfg = loadConfig({
      allowedRepos: [repo],
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      executionBackend: 'cli',
      agyBin: [process.execPath, cliSilentScript],
      autoAnalise: false,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    const cliStore = new OrchestratorStore(path.join(tmp, 'cli-silent-data'));
    const cliExec = new LoopExecutor({ store: cliStore, config: cliCfg });
    const cliMcp = createMcpDispatcher({ config: cliCfg, store: cliStore, executor: cliExec });

    const cliSilentStart = await cliMcp.callTool('start_cycle', {
      title: 'Tradução CLI silent 0-step',
      repo: 'repo',
      plan: 'Translate scene via gametrans (ZH -> EN)',
      executor: 'opus-high',
      run_analise: false,
    });
    assert.equal(cliSilentStart.isError, undefined);
    const cliSilentDone = await cliExec.waitForCycle(cliSilentStart.structuredContent.cycle_id, 10);
    assert.equal(cliSilentDone.status, 'awaiting_review');
    assert.equal(cliSilentDone.executorModel, 'gemini-4-neon-high');
    assert.equal(cliSilentDone.rounds[0].response, 'CLI silent fallback succeeded on gemini-4-neon-high');
    await cliMcp.callTool('submit_review', { cycle_id: cliSilentDone.id, verdict: 'approved', summary: 'CLI silent ok' });

    const cliErrStart = await cliMcp.callTool('start_cycle', {
      title: 'Tradução CLI non-quota error',
      repo: 'repo',
      plan: 'Translate scene via gametrans FORCE_NON_QUOTA_ERR',
      executor: 'opus-high',
      run_analise: false,
    });
    const cliErrDone = await cliExec.waitForCycle(cliErrStart.structuredContent.cycle_id, 10);
    assert.equal(cliErrDone.status, 'failed');
    assert.equal(cliErrDone.executorModel, 'claude-opus-5-5-high');
    assert.match(cliErrDone.rounds[0].error || '', /Invalid API key/);
    await cliExec.shutdown();
  } finally {
    if (prevAutoAnalise === undefined) delete process.env.AGY_ORCHESTRATOR_AUTO_ANALISE;
    else process.env.AGY_ORCHESTRATOR_AUTO_ANALISE = prevAutoAnalise;
    if (prevCfgDir === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevCfgDir;
    await executor.shutdown();
    await new Promise((r) => mockLs.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('25. Prompt Shaper tailors Helium/Hydrogen/Neon/L10N directives, keeps outbound prompts 100% English, resolves auto model before prompt build, and rebuilds on fallback', async () => {
  assert.deepEqual(resolvePromptProfile('gemini-helium-medium'), {
    family: 'helium_family',
    mode: PROMPT_PROFILE_MODES.HELIUM,
  });
  assert.deepEqual(resolvePromptProfile('gemini-helium-xhigh'), {
    family: 'helium_family',
    mode: PROMPT_PROFILE_MODES.HELIUM,
  });
  assert.deepEqual(resolvePromptProfile('gemini-helium-high'), {
    family: 'literary_l10n',
    mode: PROMPT_PROFILE_MODES.L10N,
  });
  assert.deepEqual(resolvePromptProfile('gemini-4-hydrogen-high'), {
    family: 'hydrogen_family',
    mode: PROMPT_PROFILE_MODES.HYDROGEN,
  });
  assert.deepEqual(resolvePromptProfile('gemini-hydrogen-high'), {
    family: 'hydrogen_family',
    mode: PROMPT_PROFILE_MODES.HYDROGEN,
  });
  assert.deepEqual(resolvePromptProfile('gemini-4-neon-xhigh'), {
    family: 'neon_family',
    mode: PROMPT_PROFILE_MODES.NEON,
  });
  assert.deepEqual(
    resolvePromptProfile('gemini-4-neon-xhigh', {
      title: 'Fix renderer bug',
      plan: '1. Inspect caller.',
      verificationProfile: 'game_l10n',
    }),
    {
      family: 'neon_family',
      mode: PROMPT_PROFILE_MODES.NEON,
    },
  );
  assert.deepEqual(
    resolvePromptProfile('gemini-4-neon-xhigh', {
      title: 'Legacy translation revision',
      plan: 'Run /revisar-traducao with blind A/B and Stage 3A',
    }),
    {
      family: 'literary_l10n',
      mode: PROMPT_PROFILE_MODES.L10N,
    },
  );
  assert.deepEqual(
    resolvePromptProfile('gemini-4-carbon-high', {
      title: 'Chapter 3 poems & kakekotoba',
      plan: 'Adapt poems, jokes, and kakekotoba wordplay for chapter 3.',
      verificationProfile: 'game_l10n',
    }),
    {
      family: 'literary_l10n',
      mode: PROMPT_PROFILE_MODES.L10N,
    },
  );
  assert.deepEqual(
    resolvePromptProfile('gemini-4-carbon-high', {
      title: 'Refactor store compaction',
      plan: 'Optimize JSONL compaction.',
      verificationProfile: 'headless_core',
    }),
    {
      family: 'neon_family',
      mode: PROMPT_PROFILE_MODES.NEON,
    },
  );
  assert.deepEqual(
    resolvePromptProfile('gemini-4-neon-high', {
      title: 'Optimize SPU2 DMA hot-path',
      plan: 'Profile ring buffer in Rust',
    }),
    {
      family: 'neon_family',
      mode: PROMPT_PROFILE_MODES.NEON,
    },
  );
  assert.deepEqual(
    resolvePromptProfile('gemini-4-neon-high', {
      title: 'Polish key scenes',
      plan: 'Run /revisar-traducao and polish_existing for chapter 2',
    }),
    {
      family: 'literary_l10n',
      mode: PROMPT_PROFILE_MODES.L10N,
    },
  );
  assert.deepEqual(
    resolvePromptProfile('gemini-pro-orchestrator-neon-high', {
      title: 'Chapter 3 voice audit',
      plan: 'Audit dialogue pacing',
      verificationProfile: 'game_l10n',
    }),
    {
      family: 'literary_l10n',
      mode: PROMPT_PROFILE_MODES.L10N,
    },
  );
  assert.deepEqual(resolvePromptProfile('gemini-pro-orchestrator-neon'), {
    family: 'neon_family',
    mode: PROMPT_PROFILE_MODES.NEON,
  });
  assert.deepEqual(resolvePromptProfile('claude-opus-5-5-high'), {
    family: 'literary_l10n',
    mode: PROMPT_PROFILE_MODES.L10N,
  });
  assert.deepEqual(resolvePromptProfile('gemini-4-carbon-high', { title: 'Biblia de localizacao', plan: 'gametrans' }), {
    family: 'literary_l10n',
    mode: PROMPT_PROFILE_MODES.L10N,
  });
  assert.deepEqual(resolvePromptProfile('gemini-4-carbon-high', { title: 'Refactor cache', plan: 'Update parser.mjs' }), {
    family: 'neon_family',
    mode: PROMPT_PROFILE_MODES.NEON,
  });

  const baseCycle = {
    repo: 'C:\\src\\demo',
    repoName: 'demo',
    title: 'Fix renderer bug',
    plan: '1. Inspect caller.\n2. Fix clamp.',
    acceptanceCriteria: ['Clamp prevents negative UV'],
    verificationProfile: 'recomp_gfx',
    promptProfile: 'goal_guardrailed',
    executorModel: 'gemini-4-neon-xhigh',
    immutableFiles: ['src/abi.h', 'crates/core/src/schema.rs'],
    visualTargets: ['title_screen', 'battle_hud'],
    iteration: 1,
    rounds: [{ iteration: 1, diffStat: ' src/render.cpp | 4 ++--' }],
  };

  const heliumPrompt = buildImplementPrompt({ ...baseCycle, executorModel: 'gemini-helium-xhigh' }, { autoAnalise: true });
  assert.match(heliumPrompt, /strict_guided/);
  assert.doesNotMatch(heliumPrompt, /structured_workhorse/);
  assert.match(heliumPrompt, /Deterministic sequential execution/);
  assert.match(heliumPrompt, /1-to-1 acceptance mapping/);
  assert.match(heliumPrompt, /Mandatory edge-case matrix/);
  assert.match(heliumPrompt, /Zero stubs\/TODOs\/placeholders/);
  assert.match(heliumPrompt, /title_screen; battle_hud/);
  assert.match(heliumPrompt, /Visual QA Inspector/);
  assert.match(heliumPrompt, /`Verification:`/);
  assert.match(heliumPrompt, /APPROVED — 0 findings/);
  assert.match(heliumPrompt, /Craft, SOTA & Optimization Bar/);
  assert.match(heliumPrompt, /Would the user have to ask to redo this\?/);
  assert.match(heliumPrompt, /Max-Quality & Optimization Contract/);
  assert.match(heliumPrompt, /linear frame blending with ghosting/);
  assert.match(heliumPrompt, /worst-case/);
  assert.match(heliumPrompt, /Machine-to-machine reporting rule \(Orchestrator <-> Worker\)/);
  assert.match(heliumPrompt, /precise technical English/);
  assert.match(heliumPrompt, /anything not fixed\/out-of-scope and items needing a separate follow-up session/);
  assert.match(heliumPrompt, /all modified\/created files/);

  const hydrogenPrompt = buildImplementPrompt({ ...baseCycle, executorModel: 'gemini-4-hydrogen-high' }, { autoAnalise: true });
  assert.match(hydrogenPrompt, /structured_workhorse/);
  assert.doesNotMatch(hydrogenPrompt, /strict_guided/);
  assert.match(hydrogenPrompt, /Pre-edit cross-file contract check/);
  assert.match(hydrogenPrompt, /zero orphan helpers/);
  assert.match(hydrogenPrompt, /Convention discipline/);
  assert.match(hydrogenPrompt, /cross-module integration tests/);
  assert.match(hydrogenPrompt, /APPROVED — 0 findings/);
  assert.match(hydrogenPrompt, /Max-Quality & Optimization Contract/);

  const neonPrompt = buildImplementPrompt(baseCycle, { autoAnalise: false });
  assert.match(neonPrompt, /goal_guardrailed/);
  assert.match(neonPrompt, /BLAST-RADIUS LOCK/);
  assert.match(neonPrompt, /Immutable \/ Untouchable Paths \(DO NOT MODIFY\): src\/abi\.h, crates\/core\/src\/schema\.rs/);
  assert.match(neonPrompt, /Evidence-backed optimization/);
  assert.match(neonPrompt, /Max-Quality & Optimization Contract/);

  const maxQualityBlock = buildMaxQualityDirectiveBlock();
  assert.match(maxQualityBlock, /^[\r\n]+Max-Quality & Optimization Contract \(Anti-MVP — implicit default\):/);
  assert.match(maxQualityBlock, /SOTA/);
  assert.match(maxQualityBlock, /slow polling over events/);

  const fastBuildBlock = buildFastUnifiedBuildDirectiveBlock();
  assert.match(fastBuildBlock, /^[\r\n]+Fast & Unified Build Discipline/);
  assert.match(fastBuildBlock, /NEVER wipe precompiled dependency caches \(`deps`\)/);
  assert.match(fastBuildBlock, /CARGO_TARGET_DIR.*%TEMP%\\<repo>_cargo_target/);
  assert.match(fastBuildBlock, /\[profile\.dev\.package\."\*"] debug = false/);
  assert.match(fastBuildBlock, /fast-release.*lto = false/);
  assert.match(fastBuildBlock, /1 unified build & test pass/);
  assert.match(fastBuildBlock, /1 final unified verification build/);

  for (const vp of ['recomp_gfx', 'game_l10n', 'desktop_ui', 'headless_core']) {
    const vpImpl = buildImplementPrompt({ ...baseCycle, verificationProfile: vp }, { autoAnalise: false });
    const vpFix = buildFixPrompt(
      { ...baseCycle, verificationProfile: vp },
      { verdict: 'changes_requested', summary: 'Fix', feedback: 'Check build' },
      false,
      { autoAnalise: false },
    );
    assert.match(vpImpl, /Fast & Unified Build Discipline/, `buildImplementPrompt (${vp}) must inject Fast & Unified Build Discipline`);
    assert.match(vpFix, /Fast & Unified Build Discipline/, `buildFixPrompt (${vp}) must inject Fast & Unified Build Discipline`);
  }

  const l10nPrompt = buildImplementPrompt(
    { ...baseCycle, executorModel: 'claude-opus-5-5-high', verificationProfile: 'game_l10n' },
    { autoAnalise: false },
  );
  assert.match(l10nPrompt, /literary_l10n/);
  assert.match(l10nPrompt, /Localization Bible & Living Glossary/);
  assert.match(l10nPrompt, /L10N_BOX_OVERFLOW_CLIP/);
  assert.match(l10nPrompt, /L10N_SUBTITLE_UNDUB_SYNC/);
  assert.match(l10nPrompt, /BLAST-RADIUS LOCK/);
  assert.match(l10nPrompt, /Immutable \/ Untouchable Paths/);
  assert.match(l10nPrompt, /Parallel Subagent Fan-Out/);
  assert.match(l10nPrompt, /scratch\/l10n_shards\/shard_<NN>\.json/);
  assert.match(l10nPrompt, /Stage 3A Blind Spoken Table-Read/);
  assert.match(l10nPrompt, /Monotonic Blind A\/B judging/);

  const heliumL10nPrompt = buildImplementPrompt(
    {
      ...baseCycle,
      executorModel: 'gemini-helium-high',
      title: 'Legacy translation revision wave 1',
      plan: 'Run /revisar-traducao with align_legacy, triage_legacy, and Stage 3A across 12 scenes.',
      verificationProfile: 'game_l10n',
    },
    { autoAnalise: true },
  );
  assert.match(heliumL10nPrompt, /literary_l10n/);
  assert.match(heliumL10nPrompt, /Parallel Subagent Fan-Out/);
  assert.match(heliumL10nPrompt, /4 to 8 concurrent subagents per wave/);
  assert.match(heliumL10nPrompt, /scratch\/l10n_shards\/shard_<NN>\.json/);
  assert.match(heliumL10nPrompt, /Immutable \/ Untouchable Paths/);
  assert.match(heliumL10nPrompt, /never restricts parallel shard or blind-judge subagents during `\/traducao` or `\/revisar-traducao`/);

  const neonL10nBlock = buildModelDirectiveBlock('gemini-4-neon-high', {
    title: 'Key scene translation revision',
    plan: 'Run /revisar-traducao polish_existing with voice_blind_audit and blind A/B',
    immutableFiles: ['bible.md'],
    verificationProfile: 'game_l10n',
  });
  assert.match(neonL10nBlock, /literary_l10n/);
  assert.match(neonL10nBlock, /BLAST-RADIUS LOCK/);
  assert.match(neonL10nBlock, /Immutable \/ Untouchable Paths \(DO NOT MODIFY\): bible\.md/);
  assert.match(neonL10nBlock, /Parallel Subagent Fan-Out/);

  const hydrogenL10nBlock = buildModelDirectiveBlock('gemini-4-hydrogen-high', {
    title: 'Legacy revision pipeline',
    plan: 'Run align_legacy and wrap_syntactic_dp across 8 scenes',
    immutableFiles: ['src/abi.h'],
    verificationProfile: 'game_l10n',
  });
  assert.match(hydrogenL10nBlock, /structured_workhorse/);
  assert.match(hydrogenL10nBlock, /BLAST-RADIUS LOCK/);
  assert.match(hydrogenL10nBlock, /Parallel Subagent Fan-Out/);
  assert.match(hydrogenL10nBlock, /scratch\/l10n_shards\/shard_<NN>\.json/);

  const pureCodeBlock = buildModelDirectiveBlock('gemini-4-hydrogen-high', {
    title: 'Refactor Rust SPU2 ring buffer',
    plan: 'Update crates/spu2/src/dma.rs and run cargo test',
    verificationProfile: 'recomp_gfx',
  });
  assert.match(pureCodeBlock, /structured_workhorse/);
  assert.doesNotMatch(pureCodeBlock, /Parallel Subagent Fan-Out/);
  assert.doesNotMatch(pureCodeBlock, /scratch\/l10n_shards/);
  assert.doesNotMatch(neonPrompt, /Parallel Subagent Fan-Out/);
  assert.doesNotMatch(heliumPrompt, /Parallel Subagent Fan-Out/);

  const neonFix = buildFixPrompt(baseCycle, { verdict: 'changes_requested', summary: 'Fix UV', feedback: 'Check edge' }, false, {
    autoAnalise: true,
  });
  assert.match(neonFix, /goal_guardrailed/);
  assert.match(neonFix, /BLAST-RADIUS LOCK/);
  assert.match(neonFix, /Immutable \/ Untouchable Paths/);
  assert.match(neonFix, /Machine-to-machine reporting rule \(Orchestrator <-> Worker\)/);
  assert.match(neonFix, /precise technical English/);
  assert.match(neonFix, /anything not fixed\/out-of-scope and items needing a separate follow-up session/);
  assert.match(neonFix, /all modified\/created files/);
  assert.match(neonFix, /Craft, SOTA & Optimization Bar/);
  assert.match(neonFix, /Max-Quality & Optimization Contract/);

  const analisePrompt = buildAnalisePrompt({
    cycle: baseCycle,
    branch: 'main',
    patchPath: 'C:\\tmp\\analise.patch',
    diffStat: ' src/render.cpp | 4 ++--',
    guides: ['cpp.md'],
    uiTouched: false,
  });
  assert.match(analisePrompt, /Craft, SOTA & Optimization Bar/);
  assert.match(analisePrompt, /Would the user have to ask to redo this\?/);
  assert.match(analisePrompt, /do NOT excuse low-craft shortcuts without proven hardware\/API limits/);
  assert.match(analisePrompt, /APPROVED — 0 findings/);
  assert.match(analisePrompt, /Strictly read-only mode/);
  assert.match(analisePrompt, /"Spec Compliance"/);
  assert.match(analisePrompt, /"Code Quality"/);
  assert.match(analisePrompt, /"Not Evaluated"/);
  const analiseFixPrompt = buildAnaliseFixPrompt({
    cycle: baseCycle,
    analiseReport: '1. Must src/render.cpp:10 clamp negative UV',
  });
  const PT_BOILERPLATE_RE =
    /[áéíóúãõçÁÉÍÓÚÃÕÇ]|\b(?:APROVADO|corrigido|falso|pontos|rodada|revis[aã]o|fez o que ela pediu|n[aã]o julgado|modo estritamente|somente leitura|reposit[oó]rio|crit[eé]rios|instru[cç][oõ]es)\b/i;
  for (const [label, promptText] of [
    ['heliumPrompt', heliumPrompt],
    ['hydrogenPrompt', hydrogenPrompt],
    ['neonPrompt', neonPrompt],
    ['l10nPrompt', l10nPrompt],
    ['heliumL10nPrompt', heliumL10nPrompt],
    ['neonL10nBlock', neonL10nBlock],
    ['hydrogenL10nBlock', hydrogenL10nBlock],
    ['neonFix', neonFix],
    ['analisePrompt', analisePrompt],
    ['analiseFixPrompt', analiseFixPrompt],
  ]) {
    assert.doesNotMatch(
      promptText.replaceAll('guias-revisao', ''),
      PT_BOILERPLATE_RE,
      `${label} must be 100% English with zero Portuguese boilerplate`,
    );
  }

  const hugePrompt = buildImplementPrompt({ ...baseCycle, plan: 'A'.repeat(32_000) }, { autoAnalise: true });
  assert.ok(hugePrompt.length <= 28_000, 'hugePrompt must fit within MAX_PROMPT_CHARS');
  assert.match(hugePrompt, /\[plan truncated at \d+ chars\]/);
  assert.match(hugePrompt, /goal_guardrailed/);
  assert.match(hugePrompt, /BLAST-RADIUS LOCK/);
  assert.match(hugePrompt, /Immutable \/ Untouchable Paths/);
  assert.match(hugePrompt, /title_screen; battle_hud/);
  assert.match(hugePrompt, /APPROVED — 0 findings/);
  assert.match(hydrogenPrompt, /Immutable \/ Untouchable Paths/, 'non-Neon prompts must also list immutableFiles');
  assert.match(heliumPrompt, /Immutable \/ Untouchable Paths/, 'Helium prompts must also list immutableFiles');

  const hugeFixPrompt = buildFixPrompt(
    { ...baseCycle, plan: 'P'.repeat(32_000) },
    { verdict: 'changes_requested', summary: 'Fix UV clamp', feedback: 'Clamp negative UVs in shader.cpp' },
    false,
    { autoAnalise: true },
  );
  assert.ok(hugeFixPrompt.length <= 28_000);
  assert.match(hugeFixPrompt, /Required Fixes:\nClamp negative UVs in shader\.cpp/);
  assert.match(hugeFixPrompt, /Immutable \/ Untouchable Paths/);
  assert.match(hugeFixPrompt, /APPROVED — 0 findings/);

  // executor="auto" resolves BEFORE prompt build in startImplementation, and fallback rebuilds prompt for new model family
  const tmp = makeTempDir('orch-prompt-shaper-');
  const repo = path.join(tmp, 'demo-repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  initGitRepo(repo);
  const captured = [];
  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      captured.push({ model: body.model, text: body.prompt?.[0]?.text || '' });
      if (String(body.model).startsWith('claude-')) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'quota exceeded' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id: 'conv_shaper_1', state: { runState: 'RUN_STATE_IDLE', summary: 'ok' } } }));
      return;
    }
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: body.conversationId, state: { runState: 'RUN_STATE_IDLE', summary: 'ok' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsPort = mockLs.address().port;
  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'conversation',
    lsAddress: `127.0.0.1:${lsPort}`,
    csrfToken: 'tok_shaper',
    autoAnalise: false,
    autoEvidenceGate: false,
    syncModelRouter: false,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
    pollIntervalMs: 50,
    idleTimeoutSec: 0.2,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  try {
    const autoCycle = store.createCycle({
      title: 'Fix Vulkan shader deadlock',
      repo,
      plan: 'Inspect SPIR-V pipeline race condition and deadlock.',
      executorModel: 'auto',
    });
    executor.startImplementation(autoCycle.id);
    await executor.waitForCycle(autoCycle.id, 5);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].model, 'gemini-4-neon-xhigh');
    assert.match(captured[0].text, /goal_guardrailed/);
    assert.equal(store.getCycle(autoCycle.id).promptProfile, 'goal_guardrailed');

    const fallbackCycle = store.createCycle({
      title: 'Translate scene_01 (ZH -> EN)',
      repo,
      plan: 'Translate scene_01 via gametrans scene_submit_step',
      executorModel: 'claude-opus-5-5-high',
      verificationProfile: 'game_l10n',
      promptProfile: 'literary_l10n',
    });
    executor.startImplementation(fallbackCycle.id);
    await executor.waitForCycle(fallbackCycle.id, 5);
    assert.deepEqual(
      captured.slice(1).map((c) => c.model),
      ['claude-opus-5-5-high', 'claude-sonnet-5-5-high', 'gemini-4-neon-high'],
    );
    assert.match(captured[1].text, /literary_l10n/);
    assert.match(captured[2].text, /literary_l10n/);
    assert.match(captured[3].text, /literary_l10n/);
    assert.match(captured[3].text, /Parallel Subagent Fan-Out/);
    assert.equal(store.getCycle(fallbackCycle.id).promptProfile, 'literary_l10n');
  } finally {
    await executor.shutdown();
    await new Promise((r) => mockLs.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('26. Verification profile auto-detection, validation, MCP schema, and guide policies', async () => {
  assert.ok(VALID_VERIFICATION_PROFILES.includes('recomp_gfx'));
  assert.ok(VALID_VERIFICATION_PROFILES.includes('game_l10n'));
  assert.ok(VALID_VERIFICATION_PROFILES.includes('desktop_ui'));
  assert.ok(VALID_VERIFICATION_PROFILES.includes('headless_core'));

  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\psxrecomp', title: 'Fix CRT' }), 'recomp_gfx');
  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\Tiandi Jie', title: 'Fix sprite clip' }), 'recomp_gfx');
  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\other', title: 'Audit', plan: 'Run --qa-dump check' }), 'recomp_gfx');

  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\GameTranslation', title: 'Scene 1' }), 'game_l10n');
  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\gujian-translation', title: 'Fix UI' }), 'game_l10n');
  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\rom', title: 'Fix .SF2', plan: 'Texto não traduzido e box overflow' }), 'game_l10n');

  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\Prisma-Player', title: 'Fix Stats for Nerds HUD overlay' }), 'desktop_ui');
  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\Prisma-Player', title: 'Fix audio demuxer parser unit test' }), 'headless_core');
  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\Agy-gemini-orchestrator', title: 'Add av_check_l10n & --qa-dump gate' }), 'headless_core');
  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\Agy-gemini-orchestrator', title: 'Tweak monitor.html spacing' }), 'desktop_ui');
  assert.equal(detectVerificationProfile({ repo: 'C:\\src\\PerformanceHelper', title: 'Add CLI flag' }), 'headless_core');

  assert.equal(resolveVerificationProfile({ verificationProfile: 'DESKTOP_UI', repo: 'C:\\src\\PerformanceHelper' }), 'desktop_ui');
  assert.throws(() => resolveVerificationProfile({ verificationProfile: 'invalid_mode' }), /Unsupported verification_profile/);

  const prevGateEnv = process.env.AGY_ORCHESTRATOR_AUTO_EVIDENCE_GATE;
  delete process.env.AGY_ORCHESTRATOR_AUTO_EVIDENCE_GATE;
  try {
    const tmpDefault = makeTempDir('orch-gate-default-');
    try {
      const liveDefaultCfg = loadConfig({ allowedRepos: [tmpDefault], ignoreLsBridge: true });
      assert.equal(liveDefaultCfg.autoEvidenceGate, true);
      const hermeticCfg = loadConfig({ allowedRepos: [tmpDefault], ignoreConfigFile: true, ignoreLsBridge: true });
      assert.equal(hermeticCfg.autoEvidenceGate, false);
    } finally {
      fs.rmSync(tmpDefault, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
  } finally {
    if (prevGateEnv === undefined) delete process.env.AGY_ORCHESTRATOR_AUTO_EVIDENCE_GATE;
    else process.env.AGY_ORCHESTRATOR_AUTO_EVIDENCE_GATE = prevGateEnv;
  }

  const tmp = makeTempDir('orch-profile-mcp-');
  const repo = path.join(tmp, 'GameTranslation');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  initGitRepo(repo);

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'cli',
    autoAnalise: false,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const mcp = createMcpDispatcher({ config, store, executor });
  try {
    const guide = (await mcp.callTool('orchestrator_guide', {})).structuredContent;
    assert.ok(guide.outbound_prompt_language_policy);
    assert.match(guide.outbound_prompt_language_policy, /100% in English/i);
    assert.ok(guide.prompt_shaping_policy);
    for (const mode of Object.values(PROMPT_PROFILE_MODES)) {
      assert.ok(guide.prompt_shaping_policy.includes(mode), `prompt_shaping_policy must document ${mode}`);
    }
    assert.match(guide.prompt_shaping_policy, /Parallel Subagent Fan-Out/i);
    assert.match(guide.prompt_shaping_policy, /\/traducao.*\/revisar-traducao/i);
    assert.match(guide.analise_policy, /never restricts parallel shard or blind-judge subagents during \/traducao or \/revisar-traducao/i);
    assert.match(guide.translation_executors.parallel_fan_out_policy, /4-8 concurrent subagents/i);
    const listToolsRes = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} });
    const startCycleTool = listToolsRes.result.tools.find((t) => t.name === 'start_cycle');
    assert.match(startCycleTool.description, /Parallel Subagent Fan-Out/i);
    assert.match(startCycleTool.description, /\/revisar-traducao/i);
    assert.ok(guide.verification_profiles_policy);
    assert.ok(guide.evidence_gate_policy);
    assert.equal(guide.auto_evidence_gate_default, false);
    assert.doesNotMatch(JSON.stringify(guide.model_selection_policy), /[áéíóúãõçÁÉÍÓÚÃÕÇ]/);

    const started = (
      await mcp.callTool('start_cycle', {
        title: 'Fix dialog box overflow',
        repo: path.basename(repo),
        plan: 'Shorten dialog line and inspect .SF2 texture.',
        executor: 'hydrogen-high',
        visual_targets: ['menu_main', 'dlg_intro'],
        immutable_files: ['src/locked.h'],
        enforce_evidence_gate: true,
        auto_start: false,
      })
    ).structuredContent;
    assert.equal(started.verification_profile, 'game_l10n');
    assert.equal(started.prompt_profile, 'structured_workhorse');
    assert.equal(started.enforce_evidence_gate, true);

    const listRes = (await mcp.callTool('list_cycles', {})).structuredContent;
    assert.equal(listRes.cycles[0].verification_profile, 'game_l10n');
    assert.equal(listRes.cycles[0].prompt_profile, 'structured_workhorse');

    const startedNeonL10n = (
      await mcp.callTool('start_cycle', {
        title: 'Chapter 4 pacing audit',
        repo: path.basename(repo),
        plan: 'Audit dialogue pacing in chapter 4',
        executor: 'neon-high',
        verification_profile: 'game_l10n',
        auto_start: false,
      })
    ).structuredContent;
    assert.equal(startedNeonL10n.verification_profile, 'game_l10n');
    assert.equal(startedNeonL10n.prompt_profile, 'literary_l10n');

    const startedNeonHeadless = (
      await mcp.callTool('start_cycle', {
        title: 'Optimize parser memory',
        repo: path.basename(repo),
        plan: 'Reduce buffer allocations',
        executor: 'neon-high',
        verification_profile: 'headless_core',
        auto_start: false,
      })
    ).structuredContent;
    assert.equal(startedNeonHeadless.verification_profile, 'headless_core');
    assert.equal(startedNeonHeadless.prompt_profile, 'goal_guardrailed');

    const bad = await mcp.callTool('start_cycle', {
      title: 'Bad profile',
      repo: path.basename(repo),
      plan: 'Test error',
      verification_profile: 'bogus',
      auto_start: false,
    });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /Unsupported verification_profile/);

    const dirBlock = buildVerificationLoopBlock(store.getCycle(started.cycle_id));
    assert.match(dirBlock, /menu_main; dlg_intro/);
    assert.match(buildModelDirectiveBlock('gemini-4-neon-xhigh', store.getCycle(started.cycle_id)), /src\/locked\.h/);
  } finally {
    await executor.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('27. evaluateRoundVerification and live Evidence Gate auto-fix dispatch (ConversationService + CLI)', async () => {
  // Part A: Pure unit evaluation
  const scratchIgnored = evaluateRoundVerification({
    cycle: { verificationProfile: 'headless_core', executorModel: 'gemini-4-hydrogen-high', immutableFiles: ['src/abi.h'] },
    git: { status: ' M src/app.js' },
    events: [
      { seq: 1, tool: 'edit_file', argsText: JSON.stringify({ Path: 'C:/repo/src/app.js' }), source: 'master' },
      { seq: 2, tool: 'call_mcp_tool:build_and_test', argsText: '{}', source: 'master' },
      { seq: 3, tool: 'write_file', argsText: JSON.stringify({ Path: 'C:/brain/scratch/analise-diff.patch' }), source: 'master' },
    ],
    mainResponse: 'Done.\nVerification: build_and_test passed 10/10.',
    enforced: true,
  });
  assert.equal(scratchIgnored.passed, true);
  assert.equal(scratchIgnored.testsAfterLastEdit, true);
  assert.match(scratchIgnored.summary, /10\/10/);

  const staleAndImmutable = evaluateRoundVerification({
    cycle: {
      verificationProfile: 'game_l10n',
      executorModel: 'gemini-4-neon-xhigh',
      immutableFiles: ['src/**/*.h', 'locked_dir', '**/root.lock'],
    },
    git: { status: 'M src/abi.h\n M locked_dir/foo.c\nD root.lock\n M src/ui.c' },
    events: [
      { seq: 1, tool: 'run_command', argsText: JSON.stringify({ CommandLine: 'node --test' }), source: 'master' },
      { seq: 2, tool: 'edit_file', argsText: JSON.stringify({ Path: 'src/ui.c' }), source: 'master' },
      // Non-shell tool mentioning --qa-dump / av_check_l10n must NOT satisfy agy-vision
      { seq: 3, tool: 'invoke_subagent', argsText: JSON.stringify({ Role: 'Clean Code Reviewer', Prompt: 'Run av_check_l10n and --qa-dump' }), source: 'master' },
      // Binary .rqabuf read must NOT satisfy multimodal visual QA
      { seq: 4, tool: 'read_file', argsText: JSON.stringify({ Path: 'out/frame_01.rqabuf' }), source: 'master' },
    ],
    subagents: [
      { subId: 'sub_analise', role: 'Clean Code Reviewer', prompt: 'check screenshot', launchSeq: 3 },
      { subId: 'sub_empty_vis', role: 'Visual QA Inspector', prompt: 'inspect dialog.png', launchSeq: 5 },
    ],
    enforced: true,
  });
  assert.equal(staleAndImmutable.passed, false);
  assert.equal(staleAndImmutable.testsRan, true);
  assert.equal(staleAndImmutable.testsAfterLastEdit, false);
  assert.equal(staleAndImmutable.agyVisionRan, false);
  assert.equal(staleAndImmutable.multimodalVisualInspected, false);
  assert.deepEqual(staleAndImmutable.immutableViolations, ['src/abi.h', 'locked_dir/foo.c', 'root.lock']);
  assert.ok(staleAndImmutable.missingEvidence.some((m) => /Immutable path/.test(m)));
  assert.ok(staleAndImmutable.missingEvidence.some((m) => /not re-run after the last/.test(m)));
  assert.ok(staleAndImmutable.missingEvidence.some((m) => /agy-vision/.test(m)));
  assert.ok(staleAndImmutable.missingEvidence.some((m) => /Multimodal visual inspection/.test(m)));

  const fullL10n = evaluateRoundVerification({
    cycle: { verificationProfile: 'game_l10n', executorModel: 'gemini-4-hydrogen-high' },
    git: { status: ' M patch/text.bin' },
    events: [
      { seq: 1, tool: 'edit_file', argsText: JSON.stringify({ Path: 'patch/text.bin' }), source: 'master' },
      { seq: 2, tool: 'call_mcp_tool:build_and_test', argsText: '{}', source: 'master' },
      { seq: 3, tool: 'call_mcp_tool:av_check_l10n', argsText: '{}', source: 'master' },
      { seq: 4, tool: 'img_inspect', argsText: JSON.stringify({ path: 'out/dialog_01.png' }), source: 'subagent', subId: 'sub_vis_1' },
    ],
    subagents: [{ subId: 'sub_vis_1', role: 'Visual QA Inspector', launchSeq: 4 }],
    enforced: true,
  });
  assert.equal(fullL10n.passed, true);
  assert.equal(fullL10n.agyVisionRan, true);
  assert.equal(fullL10n.multimodalVisualInspected, true);
  assert.equal(fullL10n.visualSubagentId, 'sub_vis_1');

  const docsOnly = evaluateRoundVerification({
    cycle: { verificationProfile: 'recomp_gfx', executorModel: 'gemini-4-hydrogen-high' },
    git: { status: ' M README.md' },
    events: [{ seq: 1, tool: 'edit_file', argsText: JSON.stringify({ Path: 'README.md' }), source: 'master' }],
    enforced: true,
  });
  assert.equal(docsOnly.passed, true);

  // Direct store.createCycle with explicit verificationProfile preserves it
  const directTmp = makeTempDir('orch-store-prof-');
  try {
    const directStore = new OrchestratorStore(directTmp);
    const directCycle = directStore.createCycle({
      title: 'CLI task',
      repo: directTmp,
      plan: 'Pure Node logic',
      executorModel: 'gemini-4-hydrogen-high',
      verificationProfile: 'recomp_gfx',
    });
    assert.equal(directCycle.requestedVerificationProfile, 'recomp_gfx');
    const directExec = new LoopExecutor({
      store: directStore,
      config: loadConfig({ allowedRepos: [directTmp], ignoreConfigFile: true, ignoreLsBridge: true }),
    });
    directExec._ensureCycleModelAndProfiles(directCycle);
    assert.equal(directCycle.verificationProfile, 'recomp_gfx');
  } finally {
    fs.rmSync(directTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }

  // Part B: Live ConversationService Evidence Gate auto-fix (game_l10n)
  const tmp = makeTempDir('orch-evidence-gate-');
  const repo = path.join(tmp, 'GameTranslation');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  let convCount = 0;
  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      convCount += 1;
      const cid = `conv_eg_${convCount}`;
      const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      if (convCount === 1) {
        fs.writeFileSync(path.join(repo, 'app.js'), 'export const msg = "Ola";\n', 'utf8');
        fs.writeFileSync(
          path.join(logDir, 'transcript_full.jsonl'),
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [{ name: 'edit_file', args: { Path: path.join(repo, 'app.js') } }],
            }),
            JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Edited app.js without QA.' }),
          ].join('\n') + '\n',
          'utf8',
        );
      } else {
        const subId = 'sub_vis_eg_2';
        const subDir = path.join(brainDir, cid, '.system_generated', 'subagents');
        const subLogs = path.join(brainDir, subId, '.system_generated', 'logs');
        fs.mkdirSync(subDir, { recursive: true });
        fs.mkdirSync(subLogs, { recursive: true });
        fs.writeFileSync(
          path.join(subDir, `${subId}.json`),
          JSON.stringify({
            conversationId: subId,
            subagentDescriptor: { role: 'Visual QA Inspector', typeName: 'research' },
            state: 'SUBAGENT_STATE_ALIVE',
          }),
          'utf8',
        );
        fs.writeFileSync(
          path.join(subLogs, 'transcript_full.jsonl'),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'read_file', args: { Path: path.join(tmp, 'dialog.png') } }],
          }) + '\n',
          'utf8',
        );
        fs.writeFileSync(
          path.join(logDir, 'transcript_full.jsonl'),
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [
                { name: 'edit_file', args: { Path: path.join(repo, 'app.js') } },
                { name: 'call_mcp_tool', args: { ToolName: 'build_and_test' } },
                { name: 'call_mcp_tool', args: { ToolName: 'av_check_l10n' } },
                { name: 'invoke_subagent', args: { Role: 'Visual QA Inspector', Prompt: 'Inspect dialog.png' } },
              ],
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              content: 'Fixed & verified.\nVerification: tests ok, av_check_l10n 0 issues, dialog.png clean.',
            }),
          ].join('\n') + '\n',
          'utf8',
        );
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id: cid, state: { runState: 'RUN_STATE_RUNNING' } } }));
      return;
    }
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const lsPort = mockLs.address().port;

  const convCfg = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'conversation',
    lsAddress: `127.0.0.1:${lsPort}`,
    csrfToken: 'tok_eg',
    brainDir,
    autoAnalise: false,
    autoEvidenceGate: true,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
    pollIntervalMs: 50,
    idleTimeoutSec: 0.5,
  });
  const convStore = new OrchestratorStore(dataDir);
  const convExec = new LoopExecutor({ store: convStore, config: convCfg });
  const convMcp = createMcpDispatcher({ config: convCfg, store: convStore, executor: convExec });

  try {
    const start = (
      await convMcp.callTool('start_cycle', {
        title: 'Localize dialog screen',
        repo: path.basename(repo),
        plan: 'Translate dialog and verify .SF2 box overflow.',
        executor: 'hydrogen-high',
        max_iterations: 3,
      })
    ).structuredContent;
    assert.equal(start.enforce_evidence_gate, true);
    const polled = (await convMcp.callTool('poll_cycle', { cycle_id: start.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(polled.status, 'awaiting_review');
    assert.equal(polled.iteration, 2, 'Evidence Gate must seamlessly auto-retry Round #2 inside single poll_cycle');
    assert.equal(polled.latest_round.verification?.passed, true);
    assert.equal(polled.latest_round.verification?.agyVisionRan, true);
    assert.equal(polled.latest_round.verification?.multimodalVisualInspected, true);
    assert.equal(polled.latest_round.verification?.visualSubagentId, 'sub_vis_eg_2');
    const saved = convStore.getCycle(start.cycle_id);
    assert.equal(saved.rounds[0].verification?.passed, false);
    assert.equal(saved.rounds[0].verification?.autoGateTriggered, true);
    assert.equal(saved.autoEvidenceRetries, 1);

    // Part C: CLI two-round Evidence Gate auto-recovery + EVIDENCE GAP notice when gate is disabled
    const cliScript = path.join(tmp, 'mock-cli-eg.mjs');
    fs.writeFileSync(
      cliScript,
      `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const isResume = args.includes('--conversation');
fs.writeFileSync(path.join(process.cwd(), 'app.js'), 'export const v = ' + (isResume ? 2 : 1) + ';\\n', 'utf8');
console.log(JSON.stringify({ event: 'init', conversation_id: 'cli_eg_1' }));
console.log(JSON.stringify({ event: 'step_update', step_update: { tool_name: 'edit_file', path: 'app.js', state: 'DONE' } }));
if (isResume) {
  console.log(JSON.stringify({ event: 'step_update', step_update: { tool_name: 'run_command', command: 'node --test', state: 'DONE' } }));
}
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'cli_eg_1', response: isResume ? 'Verified.\\nVerification: node --test passed.' : 'Edited only.' } }));
`,
      'utf8',
    );
    const cliCfg = loadConfig({
      allowedRepos: [repo],
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      executionBackend: 'cli',
      agyBin: [process.execPath, cliScript],
      autoAnalise: false,
      autoEvidenceGate: true,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    const cliStore = new OrchestratorStore(path.join(tmp, 'cli-eg-data'));
    const cliExec = new LoopExecutor({ store: cliStore, config: cliCfg });
    const cliMcp = createMcpDispatcher({ config: cliCfg, store: cliStore, executor: cliExec });

    const cliStart = (
      await cliMcp.callTool('start_cycle', {
        title: 'CLI core fix',
        repo: path.basename(repo),
        plan: 'Update app.js value.',
        verification_profile: 'headless_core',
        executor: 'hydrogen-high',
        max_iterations: 3,
      })
    ).structuredContent;
    const cliPolled = (await cliMcp.callTool('poll_cycle', { cycle_id: cliStart.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(cliPolled.status, 'awaiting_review');
    assert.equal(cliPolled.iteration, 2);
    assert.equal(cliPolled.latest_round.verification?.passed, true);
    assert.equal(cliStore.getCycle(cliStart.cycle_id).rounds[0].verification?.autoGateTriggered, true);

    // When gate is disabled, single round yields awaiting_review with [EVIDENCE GAP] notice
    const unGatedStart = (
      await cliMcp.callTool('start_cycle', {
        title: 'Ungated check',
        repo: path.basename(repo),
        plan: 'Update app.js without running tests.',
        verification_profile: 'headless_core',
        enforce_evidence_gate: false,
        executor: 'hydrogen-high',
      })
    ).structuredContent;
    const unGatedPoll = (await cliMcp.callTool('poll_cycle', { cycle_id: unGatedStart.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(unGatedPoll.status, 'awaiting_review');
    assert.equal(unGatedPoll.iteration, 1);
    assert.equal(unGatedPoll.latest_round.verification?.passed, false);
    assert.match(unGatedPoll.next_action, /\[EVIDENCE GAP \(headless_core\):/);
    await cliExec.shutdown();

    // CLI backend merges child subagent visual QA telemetry from brainDir
    const cliSubConv = 'cli_vis_1';
    const cliSubId = 'sub_cli_vis_1';
    const cliSubScript = path.join(tmp, 'mock-cli-vis.mjs');
    fs.mkdirSync(path.join(brainDir, cliSubConv, '.system_generated', 'subagents'), { recursive: true });
    fs.mkdirSync(path.join(brainDir, cliSubConv, '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(brainDir, cliSubId, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(
      path.join(brainDir, cliSubConv, '.system_generated', 'subagents', `${cliSubId}.json`),
      JSON.stringify({
        conversationId: cliSubId,
        subagentDescriptor: { role: 'Visual QA Inspector', typeName: 'research' },
        state: 'SUBAGENT_STATE_ALIVE',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(brainDir, cliSubConv, '.system_generated', 'logs', 'transcript_full.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'edit_file', args: { Path: path.join(repo, 'app.js') } },
          { name: 'run_command', args: { CommandLine: 'node --test' } },
          { name: 'invoke_subagent', args: { Role: 'Visual QA Inspector', Prompt: 'Inspect ui.png' } },
        ],
      }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(brainDir, cliSubId, '.system_generated', 'logs', 'transcript_full.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file', args: { Path: path.join(tmp, 'ui.png') } }],
      }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      cliSubScript,
      `import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.join(process.cwd(), 'app.js'), 'export const ui = true;\\n', 'utf8');
console.log(JSON.stringify({ event: 'init', conversation_id: '${cliSubConv}' }));
console.log(JSON.stringify({ event: 'step_update', step_update: { tool_name: 'edit_file', path: 'app.js', state: 'DONE' } }));
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: '${cliSubConv}', response: 'UI verified.' } }));
`,
      'utf8',
    );
    const cliVisCfg = loadConfig({
      allowedRepos: [repo],
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      executionBackend: 'cli',
      agyBin: [process.execPath, cliSubScript],
      brainDir,
      autoAnalise: false,
      autoEvidenceGate: true,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    const cliVisStore = new OrchestratorStore(path.join(tmp, 'cli-vis-data'));
    const cliVisExec = new LoopExecutor({ store: cliVisStore, config: cliVisCfg });
    const cliVisMcp = createMcpDispatcher({ config: cliVisCfg, store: cliVisStore, executor: cliVisExec });
    try {
      const cliVisStart = (
        await cliVisMcp.callTool('start_cycle', {
          title: 'CLI UI check',
          repo: path.basename(repo),
          plan: 'Update UI and inspect.',
          verification_profile: 'desktop_ui',
          executor: 'hydrogen-high',
        })
      ).structuredContent;
      const cliVisPoll = (await cliVisMcp.callTool('poll_cycle', { cycle_id: cliVisStart.cycle_id, wait_seconds: 10 })).structuredContent;
      assert.equal(cliVisPoll.status, 'awaiting_review');
      assert.equal(cliVisPoll.iteration, 1);
      assert.equal(cliVisPoll.latest_round.verification?.passed, true);
    assert.equal(cliVisPoll.latest_round.verification?.multimodalVisualInspected, true);
      assert.equal(cliVisPoll.latest_round.verification?.visualSubagentId, cliSubId);
    } finally {
      await cliVisExec.shutdown();
    }
  } finally {
    await convExec.shutdown();
    await new Promise((r) => mockLs.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('28. Phase 4: baseline diffing, non-git edits, test-only QA preservation, premature wait guard, cumulative tokens, full recovery, preflight pack & batch MCP', async () => {
  const tmp = makeTempDir('orch-phase4-');
  const gitRepo = path.join(tmp, 'git-repo');
  const nonGitRepo = path.join(tmp, 'GuJian-Translation');
  const extTempDir = path.join(tmp, 'external-temp');
  const brainDir = path.join(tmp, 'brain');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(path.join(gitRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(gitRepo, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(nonGitRepo, 'scripts'), { recursive: true });
  fs.mkdirSync(extTempDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  initGitRepo(gitRepo);

  // Seed git repo with clean + pre-existing dirty files (including a locked file)
  const lockedFile = path.join(gitRepo, 'src', 'locked.h');
  const appFile = path.join(gitRepo, 'src', 'app.mjs');
  const bigFile = path.join(gitRepo, 'src', 'big.mjs');
  fs.writeFileSync(lockedFile, 'const int ABI_V = 1;\n', 'utf8');
  fs.writeFileSync(appFile, 'export function greet(name) {\n  return `hi ${name}`;\n}\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: gitRepo, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo, windowsHide: true });

  // Dirty locked.h BEFORE round baseline
  fs.writeFileSync(lockedFile, 'const int ABI_V = 2;\n', 'utf8');
  const baseline = await captureBaselineSnapshot(gitRepo);
  assert.equal(baseline.isGit, true);
  assert.ok(baseline.dirtyFiles['src/locked.h']?.sha1);

  // 1a. Pre-existing dirty locked file untouched -> NOT flagged as round edit or immutable violation
  const cleanAgainstBaseline = evaluateRoundVerification({
    cycle: { repo: gitRepo, verificationProfile: 'headless_core', immutableFiles: ['src/locked.h'] },
    git: { isGit: true, status: ' M src/locked.h', diff: 'diff --git a/src/locked.h b/src/locked.h' },
    baselineGit: baseline,
    events: [
      // Edit outside repo must also be filtered out
      { seq: 1, tool: 'write_file', argsText: JSON.stringify({ TargetFile: path.join(extTempDir, 'tmp.txt') }), source: 'master' },
    ],
    enforced: true,
  });
  assert.equal(cleanAgainstBaseline.filesTouched, false);
  assert.deepEqual(cleanAgainstBaseline.immutableViolations, []);
  assert.equal(cleanAgainstBaseline.passed, true);

  // 1b. Same-size mtime-only touch on locked.h (same sha1) -> NOT flagged
  const nowSec = Date.now() / 1000 + 10;
  fs.utimesSync(lockedFile, nowSec, nowSec);
  const mtimeOnly = evaluateRoundVerification({
    cycle: { repo: gitRepo, verificationProfile: 'headless_core', immutableFiles: ['src/locked.h'] },
    git: { isGit: true, status: ' M src/locked.h' },
    baselineGit: baseline,
    events: [],
    enforced: true,
  });
  assert.equal(mtimeOnly.filesTouched, false);
  assert.equal(mtimeOnly.passed, true);

  // 1c. Same-byte-length content modification on locked.h (different sha1) -> FLAGGED!
  fs.writeFileSync(lockedFile, 'const int ABI_V = 9;\n', 'utf8');
  const modifiedLocked = evaluateRoundVerification({
    cycle: { repo: gitRepo, verificationProfile: 'headless_core', immutableFiles: ['src/locked.h'] },
    git: { isGit: true, status: ' M src/locked.h' },
    baselineGit: baseline,
    events: [],
    enforced: true,
  });
  assert.equal(modifiedLocked.filesTouched, true);
  assert.deepEqual(modifiedLocked.immutableViolations, ['src/locked.h']);
  assert.equal(modifiedLocked.passed, false);

  // 1d. Large/hashless baseline fallback detects size/mtimeMs change
  const hashlessRes = evaluateRoundVerification({
    cycle: { repo: gitRepo, verificationProfile: 'headless_core', immutableFiles: ['src/huge.bin'] },
    git: { isGit: true, status: ' M src/huge.bin', dirtyFiles: { 'src/huge.bin': { exists: true, size: 5000, mtimeMs: 200, sha1: null } } },
    baselineGit: { isGit: true, dirtyFiles: { 'src/huge.bin': { exists: true, size: 5000, mtimeMs: 100, sha1: null } } },
    events: [{ seq: 1, tool: 'call_mcp_tool:build_and_test', argsText: '{}', source: 'master' }],
    enforced: true,
  });
  assert.deepEqual(hashlessRes.immutableViolations, ['src/huge.bin']);

  // 1e. Non-git repo (GuJian-Translation): transcript FILE_EDIT_TOOL_NAMES drives filesTouched + immutableViolations
  const nonGitBaseline = await captureBaselineSnapshot(nonGitRepo);
  assert.equal(nonGitBaseline.isGit, false);
  const nonGitLocked = path.join(nonGitRepo, 'scripts', 'glossary.tsv');
  fs.writeFileSync(nonGitLocked, 'term\ttrans\n', 'utf8');
  const nonGitExtracted = extractRepoEditPathsFromEvent(
    { tool: 'replace_file_content', argsText: JSON.stringify({ filePath: nonGitLocked }) },
    nonGitRepo,
  );
  assert.deepEqual(nonGitExtracted.paths, ['scripts/glossary.tsv']);
  const nonGitEval = evaluateRoundVerification({
    cycle: { repo: nonGitRepo, verificationProfile: 'game_l10n', immutableFiles: ['scripts/glossary.tsv'] },
    git: { isGit: false, status: '', diff: '', diffStat: '' },
    baselineGit: nonGitBaseline,
    events: [
      { seq: 1, tool: 'replace_file_content', argsText: JSON.stringify({ filePath: nonGitLocked }), source: 'master' },
    ],
    enforced: true,
  });
  assert.equal(nonGitEval.filesTouched, true);
  assert.deepEqual(nonGitEval.immutableViolations, ['scripts/glossary.tsv']);
  assert.equal(nonGitEval.passed, false);

  // 1f. Post-/analise test-only edits preserve prior agyVisionRan & multimodalVisualInspected while requiring testsAfterLastEdit
  const testOnlyPreserved = evaluateRoundVerification({
    cycle: { repo: gitRepo, verificationProfile: 'recomp_gfx' },
    git: { isGit: true, status: ' M src/app.mjs\n M tests/test_ui.py' },
    events: [
      { seq: 1, tool: 'edit_file', argsText: JSON.stringify({ Path: path.join(gitRepo, 'src', 'app.mjs') }), source: 'master' },
      { seq: 2, tool: 'call_mcp_tool:av_check_dump', argsText: '{}', source: 'master' },
      { seq: 3, tool: 'img_inspect', argsText: JSON.stringify({ path: 'frame.png' }), source: 'subagent', subId: 'sub_vis' },
      { seq: 4, tool: 'edit_file', argsText: JSON.stringify({ Path: path.join(gitRepo, 'tests', 'test_ui.py') }), source: 'master' },
      { seq: 5, tool: 'call_mcp_tool:build_and_test', argsText: '{}', source: 'master' },
    ],
    subagents: [{ subId: 'sub_vis', role: 'Visual QA Inspector', launchSeq: 3 }],
    enforced: true,
  });
  assert.equal(testOnlyPreserved.passed, true);
  assert.equal(testOnlyPreserved.testsAfterLastEdit, true);
  assert.equal(testOnlyPreserved.agyVisionRan, true);
  assert.equal(testOnlyPreserved.multimodalVisualInspected, true);

  // Visual code edit after QA MUST still invalidate agyVisionRan & multimodalVisualInspected
  const visualInvalidated = evaluateRoundVerification({
    cycle: { repo: gitRepo, verificationProfile: 'recomp_gfx' },
    git: { isGit: true, status: ' M src/app.mjs' },
    events: [
      { seq: 1, tool: 'call_mcp_tool:av_check_dump', argsText: '{}', source: 'master' },
      { seq: 2, tool: 'img_inspect', argsText: JSON.stringify({ path: 'frame.png' }), source: 'subagent', subId: 'sub_vis' },
      { seq: 3, tool: 'edit_file', argsText: JSON.stringify({ Path: path.join(gitRepo, 'src', 'app.mjs') }), source: 'master' },
      { seq: 4, tool: 'call_mcp_tool:build_and_test', argsText: '{}', source: 'master' },
    ],
    subagents: [{ subId: 'sub_vis', role: 'Visual QA Inspector', launchSeq: 2 }],
    enforced: true,
  });
  assert.equal(visualInvalidated.passed, false);
  assert.equal(visualInvalidated.testsAfterLastEdit, true);
  assert.equal(visualInvalidated.agyVisionRan, false);
  assert.equal(visualInvalidated.multimodalVisualInspected, false);

  // Game dialogue script (.txt) edit in game_l10n MUST invalidate prior visual QA (while docs/notes.txt preserves it)
  const scriptTxtInvalidated = evaluateRoundVerification({
    cycle: { repo: nonGitRepo, verificationProfile: 'game_l10n' },
    git: { isGit: false, status: '' },
    events: [
      { seq: 1, tool: 'call_mcp_tool:av_check_l10n', argsText: '{}', source: 'master' },
      { seq: 2, tool: 'img_inspect', argsText: JSON.stringify({ path: 'dlg.png' }), source: 'subagent', subId: 'sub_vis' },
      { seq: 3, tool: 'edit_file', argsText: JSON.stringify({ file: path.join(nonGitRepo, 'scripts', 'dialog_01.txt') }), source: 'master' },
      { seq: 4, tool: 'call_mcp_tool:build_and_test', argsText: '{}', source: 'master' },
    ],
    subagents: [{ subId: 'sub_vis', role: 'Visual QA Inspector', launchSeq: 2 }],
    enforced: true,
  });
  assert.equal(scriptTxtInvalidated.passed, false);
  assert.equal(scriptTxtInvalidated.agyVisionRan, false);
  assert.equal(scriptTxtInvalidated.multimodalVisualInspected, false);

  // 1g. Premature background-wait exit guard
  for (const [tool, args, msg] of [
    ['schedule', '{}', 'Waiting for task-42 to finish.'],
    ['command_status', '{}', 'Still waiting for build output...'],
    ['manage_task', JSON.stringify({ Action: 'status' }), 'Aguardando compilação terminar.'],
  ]) {
    const prem = evaluateRoundVerification({
      cycle: { repo: gitRepo, verificationProfile: 'headless_core' },
      git: { isGit: true, status: '' },
      events: [{ seq: 1, tool, argsText: args, source: 'master' }],
      mainResponse: msg,
      enforced: true,
    });
    assert.equal(prem.passed, false, `${tool} premature wait must fail gate`);
    assert.ok(prem.missingEvidence.includes('Session exited prematurely while waiting for a background task to complete.'));
  }
  const notPremKill = evaluateRoundVerification({
    cycle: { repo: gitRepo, verificationProfile: 'headless_core' },
    git: { isGit: true, status: '' },
    events: [{ seq: 1, tool: 'manage_task', argsText: JSON.stringify({ Action: 'kill' }), source: 'master' }],
    mainResponse: 'Waiting for nothing; killed stale task.',
    enforced: true,
  });
  assert.equal(notPremKill.passed, true);

  // 2. Cumulative multi-turn tokens + unclipped transcript_full.jsonl recovery + subagent token merge
  const masterId = 'conv_p4_master';
  const subId = 'sub_p4_child';
  const masterLogDir = path.join(brainDir, masterId, '.system_generated', 'logs');
  const masterSubDir = path.join(brainDir, masterId, '.system_generated', 'subagents');
  const subLogDir = path.join(brainDir, subId, '.system_generated', 'logs');
  fs.mkdirSync(masterLogDir, { recursive: true });
  fs.mkdirSync(masterSubDir, { recursive: true });
  fs.mkdirSync(subLogDir, { recursive: true });

  const fullLongResp = `Full Report Start\n${'X'.repeat(5200)}\nFull Report End: Verification ok.`;
  const compactLines = [
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }], input_tokens: 1000, output_tokens: 100, cache_read_tokens: 500 }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Clean Code Reviewer' } }], input_tokens: 1200, output_tokens: 200, cache_read_tokens: 3000 }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Full Report Start\n...<truncated 4800 bytes>...',
      truncated_fields: ['content'],
      input_tokens: 800,
      output_tokens: 300,
      cache_read_tokens: 2000,
    }),
  ];
  const fullLines = [
    compactLines[0],
    compactLines[1],
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: fullLongResp, input_tokens: 800, output_tokens: 300, cache_read_tokens: 2000 }),
  ];
  fs.writeFileSync(path.join(masterLogDir, 'transcript.jsonl'), compactLines.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(masterLogDir, 'transcript_full.jsonl'), fullLines.join('\n') + '\n', 'utf8');
  fs.writeFileSync(
    path.join(masterSubDir, `${subId}.json`),
    JSON.stringify({ conversationId: subId, subagentDescriptor: { role: 'Clean Code Reviewer' }, state: 'SUBAGENT_STATE_ALIVE' }),
    'utf8',
  );
  // Duplicate descriptor pointing to the same conversationId must not double-count tokens
  fs.writeFileSync(
    path.join(masterSubDir, `${subId}_dup.json`),
    JSON.stringify({ conversationId: subId, subagentDescriptor: { role: 'Clean Code Reviewer' }, state: 'SUBAGENT_STATE_ALIVE' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(subLogDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }], input_tokens: 400, output_tokens: 50, cache_read_tokens: 600 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'APPROVED — 0 findings', input_tokens: 200, output_tokens: 40, cache_read_tokens: 100 }),
    ].join('\n') + '\n',
    'utf8',
  );

  const progCache = {};
  const progUncached = readTranscriptProgress(brainDir, masterId);
  const progCached = readTranscriptProgress(brainDir, masterId, progCache);
  for (const prog of [progUncached, progCached]) {
    assert.equal(prog.finalResponse, fullLongResp);
    assert.equal(prog.usage.input_tokens, 3000);
    assert.equal(prog.usage.output_tokens, 600);
    assert.equal(prog.usage.cache_read_tokens, 5500);
    assert.equal(prog.usage.peak_context_tokens, 4200);
    assert.equal(prog.usage.planner_turns, 3);
    assert.deepEqual(prog.usage.last_turn, { input_tokens: 800, output_tokens: 300, cache_read_tokens: 2000 });
  }
  assert.equal(recoverFullFinalResponse(brainDir, masterId), fullLongResp);

  const tel = collectConversationTelemetry(brainDir, masterId);
  assert.deepEqual(tel.subagentTokens, { input_tokens: 600, output_tokens: 90, cache_read_tokens: 700, count: 1 });
  assert.equal(tel.combinedUsage.combined_total_tokens, 3000 + 600 + 5500 + 600 + 90 + 700);

  // 3. Pre-Flight Context Pack + buildImplementPrompt injection & MAX_PROMPT_CHARS safety
  const rsFile = path.join(gitRepo, 'src', 'engine.rs');
  fs.writeFileSync(rsFile, 'pub struct EngineState {\n  ok: bool,\n}\npub fn run_frame(x: i32) -> i32 { x }\n', 'utf8');
  fs.writeFileSync(path.join(gitRepo, '.env'), 'API_KEY=supersecret123\n', 'utf8');
  fs.writeFileSync(path.join(gitRepo, 'src', 'cjk.md'), '# Título — 测试\nOlá mundo.\n', 'utf8');
  const pack = buildPreFlightContextPack({
    repo: gitRepo,
    plan: 'Update src/app.mjs:1-3 and src/engine.rs, ignore .env and https://example.com/fake.js and ../escape.js',
    contextFiles: ['src/cjk.md'],
  });
  assert.match(pack, /### src\/cjk\.md/);
  assert.match(pack, /### src\/app\.mjs/);
  assert.match(pack, /### src\/engine\.rs/);
  assert.match(pack, /L1 fn greet/);
  assert.match(pack, /L4 fn run_frame/);
  assert.doesNotMatch(pack, /\.env|supersecret|fake\.js|escape\.js/);
  assert.ok(pack.length <= 5500);

  const implPrompt = buildImplementPrompt({
    repoName: 'git-repo',
    repo: gitRepo,
    title: 'Phase 4 test',
    plan: 'Refactor src/app.mjs and src/engine.rs.\n' + 'A'.repeat(29_000),
    acceptanceCriteria: ['Works cleanly'],
    executorModel: 'gemini-4-hydrogen-high',
    contextFiles: ['src/cjk.md'],
    rounds: [],
  });
  assert.match(implPrompt, /Pre-Flight Repository Context/);
  assert.ok(implPrompt.length <= 28_100);

  // 4. MCP upgrades: 25s JSON poll, compact okJson, 800-line read_file, multi-file slices[], since_step & response pagination
  assert.equal(MAX_JSON_POLL_WAIT_SEC, 25);
  assert.equal(MAX_READ_LINES, 800);
  const lines850 = Array.from({ length: 850 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n');
  fs.writeFileSync(bigFile, lines850, 'utf8');

  const cfg = loadConfig({
    allowedRepos: [gitRepo],
    noAuth: true,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
    brainDir,
  });
  const store = new OrchestratorStore(dataDir);
  const exec = new LoopExecutor({ store, config: cfg });
  const mcp = createMcpDispatcher({ config: cfg, store, executor: exec });
  try {
    const read800 = await mcp.callTool('read_file', { repo: 'git-repo', path: 'src/big.mjs', start_line: 1, end_line: 800 });
    assert.equal(read800.isError, undefined);
    assert.equal(read800.structuredContent.endLine, 800);
    assert.equal(read800.structuredContent.truncated, true);
    assert.ok(!read800.content[0].text.includes('\n  '), 'okJson must emit compact JSON');
    assert.deepEqual(JSON.parse(read800.content[0].text), read800.structuredContent);

    const batchRes = await mcp.callTool('read_file', {
      repo: 'git-repo',
      slices: [
        { path: 'src/app.mjs', start_line: 1, end_line: 10 },
        { path: 'src/engine.rs', start_line: 1, end_line: 10 },
      ],
    });
    assert.equal(batchRes.structuredContent.count, 2);
    assert.equal(batchRes.structuredContent.slices[0].path, 'src/app.mjs');
    assert.equal(batchRes.structuredContent.slices[1].path, 'src/engine.rs');

    assert.equal((await mcp.callTool('read_file', { repo: 'git-repo' })).isError, true);
    assert.equal((await mcp.callTool('read_file', { repo: 'git-repo', slices: [] })).isError, true);
    assert.equal(
      (await mcp.callTool('read_file', { repo: 'git-repo', slices: Array.from({ length: 17 }, () => ({ path: 'src/app.mjs' })) })).isError,
      true,
    );
    assert.equal((await mcp.callTool('read_file', { repo: 'git-repo', slices: [{ path: '.env' }] })).isError, true);
    assert.equal((await mcp.callTool('read_file', { repo: 'git-repo', slices: [{ path: '../outside.txt' }] })).isError, true);
    assert.throws(() => readRepoSlices(gitRepo, 'nope'), /non-empty array/);

    const started = (
      await mcp.callTool('start_cycle', {
        title: 'Paginated poll check',
        repo: 'git-repo',
        plan: 'Check src/app.mjs',
        context_files: ['src/cjk.md'],
        auto_start: false,
      })
    ).structuredContent;
    const cyc = store.getCycle(started.cycle_id);
    assert.deepEqual(cyc.contextFiles, ['src/cjk.md']);
    const r = store.beginRound(cyc.id, { kind: 'implement', prompt: 'p', model: cyc.executorModel });
    store.pushLiveStep(cyc.id, r.iteration, 'step-0', { forceFlush: true });
    store.pushLiveStep(cyc.id, r.iteration, 'step-1', { forceFlush: true });
    store.pushLiveStep(cyc.id, r.iteration, 'step-2', { forceFlush: true });
    store.finishRound(cyc.id, r.iteration, {
      status: 'completed',
      response: '0123456789ABCDEF',
      usage: tel.combinedUsage,
    });

    const pDelta = (
      await mcp.callTool('poll_cycle', {
        cycle_id: cyc.id,
        wait_seconds: 0,
        since_step: 2,
        response_offset: 4,
        response_max_chars: 6,
      })
    ).structuredContent;
    assert.deepEqual(pDelta.latest_round.live_steps, ['step-2']);
    assert.equal(pDelta.latest_round.total_steps, 3);
    assert.equal(pDelta.latest_round.since_step, 2);
    assert.equal(pDelta.latest_round.response, '456789');
    assert.equal(pDelta.latest_round.response_total_chars, 16);
    assert.equal(pDelta.latest_round.response_next_offset, 10);
    assert.equal(pDelta.latest_round.usage.combined_total_tokens, tel.combinedUsage.combined_total_tokens);

    const listPaged = (
      await mcp.callTool('list_cycles', { cycle_id: cyc.id, response_offset: 10, response_max_chars: 10 })
    ).structuredContent;
    assert.equal(listPaged.rounds[0].response, 'ABCDEF');
    assert.equal(listPaged.rounds[0].response_next_offset, null);
    // response_max_chars: 0 must return null next_offset (no infinite pagination loop)
    const zeroPage = (
      await mcp.callTool('poll_cycle', { cycle_id: cyc.id, wait_seconds: 0, response_offset: 0, response_max_chars: 0 })
    ).structuredContent;
    assert.equal(zeroPage.latest_round.response, '');
    assert.equal(zeroPage.latest_round.response_next_offset, null);
    // Stored round must remain unmutated
    assert.equal(store.getCycle(cyc.id).rounds[0].response, '0123456789ABCDEF');

    // >14-step since_step rollover keeps monotonic total_steps and returns exact unseen steps
    const rRoll = store.beginRound(cyc.id, { kind: 'fix', prompt: 'roll', model: cyc.executorModel });
    for (let i = 0; i < 18; i++) {
      store.pushLiveStep(cyc.id, rRoll.iteration, `roll-step-${i}`, { forceFlush: true });
    }
    const roll10 = (await mcp.callTool('poll_cycle', { cycle_id: cyc.id, wait_seconds: 0, since_step: 10 })).structuredContent;
    assert.equal(roll10.latest_round.total_steps, 18);
    assert.deepEqual(
      roll10.latest_round.live_steps,
      Array.from({ length: 8 }, (_, k) => `roll-step-${10 + k}`),
    );
    const roll14 = (await mcp.callTool('poll_cycle', { cycle_id: cyc.id, wait_seconds: 0, since_step: 14 })).structuredContent;
    assert.equal(roll14.latest_round.total_steps, 18);
    assert.deepEqual(
      roll14.latest_round.live_steps,
      Array.from({ length: 4 }, (_, k) => `roll-step-${14 + k}`),
    );

    // readRepoSlices byte-budget truncation past 96 KB
    const wideContent = Array.from({ length: 380 }, (_, i) => `export const wide_${i} = "${'W'.repeat(70)}";`).join('\n');
    const wideFiles = ['src/w1.mjs', 'src/w2.mjs', 'src/w3.mjs', 'src/w4.mjs', 'src/w5.mjs'];
    for (const wf of wideFiles) fs.writeFileSync(path.join(gitRepo, wf), wideContent, 'utf8');
    const overBudget = readRepoSlices(
      gitRepo,
      wideFiles.map((wf) => ({ path: wf, start_line: 1, end_line: 380 })),
    );
    assert.equal(overBudget.batchTruncated, true);
    assert.ok(overBudget.totalBytes <= 96 * 1024);
    assert.equal(overBudget.slices[overBudget.slices.length - 1].omitted, 'batch_budget_exceeded');
  } finally {
    await exec.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('29. Incremental Repo Brain: indexing, cache hit, manifest invalidation, note guardrails, Turn-0 prompt, MCP tool & lesson harvesting', async () => {
  const tmp = makeTempDir('orch-repo-brain-');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  const repoDir = path.join(tmp, 'hybrid-game-recomp');
  const outsideRepo = path.join(tmp, 'outside-repo');
  fs.mkdirSync(path.join(repoDir, '.cargo'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'crates', 'core', 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.mkdirSync(outsideRepo, { recursive: true });

  // Multi-stack repo: Rust workspace + .cargo/config.toml + Node ESM + src/
  fs.writeFileSync(
    path.join(repoDir, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/*"]\n\n[package]\nname = "hybrid-recomp"\nversion = "0.1.0"\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, '.cargo', 'config.toml'),
    '[build]\ntarget = "x86_64-pc-windows-gnullvm"\n\n[target.x86_64-pc-windows-gnullvm]\nlinker = "clang"\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'crates', 'core', 'Cargo.toml'),
    '[package]\nname = "recomp-core"\nversion = "0.1.0"\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'crates', 'core', 'src', 'lib.rs'), 'pub fn init() {}\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({
      name: 'hybrid-tools',
      type: 'module',
      scripts: { test: 'node --test', build: 'node scripts/build.mjs' },
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'src', 'cli.mjs'), 'export function main() {}\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'test', 'smoke.test.mjs'), 'import test from "node:test";\n', 'utf8');

  // Initialize git repo + test packed-refs fallback
  initGitRepo(repoDir);
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const fp1 = computeRepoStructureFingerprint(repoDir);
  assert.equal(fp1.isGit, true);
  assert.equal(fp1.headSha, sha);
  assert.equal(fp1.branch, branch);

  // Move loose ref into packed-refs to verify packed-refs resolution without spawning git
  const looseRef = path.join(repoDir, '.git', 'refs', 'heads', branch);
  if (fs.existsSync(looseRef)) {
    fs.writeFileSync(path.join(repoDir, '.git', 'packed-refs'), `# pack-refs\n${sha} refs/heads/${branch}\n`, 'utf8');
    fs.rmSync(looseRef, { force: true });
    const fpPacked = computeRepoStructureFingerprint(repoDir);
    assert.equal(fpPacked.headSha, sha);
    assert.equal(fpPacked.structureFingerprint, fp1.structureFingerprint);
  }

  // 1. Indexing + cache hit + manifest change invalidation preserving notes
  const brain1 = getRepoBrain(repoDir, { dataDir });
  assert.equal(brain1.cacheHit, false);
  assert.ok(brain1.stack.includes('rust'));
  assert.ok(brain1.stack.includes('node-esm'));
  assert.ok(brain1.toolchain.some((t) => t.includes('x86_64-pc-windows-gnullvm')));
  assert.ok(brain1.modules.includes('hybrid-recomp'));
  assert.ok(brain1.modules.includes('crates/core'));
  assert.ok(brain1.entrypoints.includes('src/cli.mjs'));
  assert.ok(brain1.entrypoints.includes('crates/core/src/lib.rs'));
  assert.ok(brain1.testCommands.includes('cargo test --workspace -j 2'));
  assert.ok(brain1.testCommands.includes('node --test'));
  assert.ok(brain1.buildCommands.includes('cargo build --release -j 2'));
  assert.ok(brain1.buildCommands.includes('npm run build'));

  const { brainPath } = getRepoBrainPath(repoDir, { dataDir });
  assert.ok(fs.existsSync(brainPath));

  const t0 = performance.now();
  const brainHit = getRepoBrain(repoDir, { dataDir });
  const elapsedMs = performance.now() - t0;
  assert.equal(brainHit.cacheHit, true);
  assert.ok(elapsedMs < 100, `Expected fast cache hit, got ${elapsedMs}ms`);

  // 2. Notes guardrails: secret redaction, deduplication + hits bump, transient noise filtering, length & 12-note cap
  const secretRes = addRepoBrainNote(repoDir, {
    text: 'Never log Bearer tok_abc123456789 or api_key=sk_live_secret999 in renderer diagnostics',
    kind: 'invariant',
    source: 'manual',
    dataDir,
  });
  assert.equal(secretRes.added, true);
  assert.doesNotMatch(secretRes.note.text, /tok_abc123456789|sk_live_secret999/);
  assert.match(secretRes.note.text, /\[REDACTED\]/);

  const dup1 = addRepoBrainNote(repoDir, {
    text: 'Use atomic rename fallback on Windows when state.json is locked!',
    kind: 'pitfall',
    source: 'c1',
    dataDir,
  });
  assert.equal(dup1.added, true);
  assert.equal(dup1.note.hits, 1);

  const dup2 = addRepoBrainNote(repoDir, {
    text: 'use atomic rename fallback on windows when state json is locked',
    kind: 'pitfall',
    source: 'c2',
    dataDir,
  });
  assert.equal(dup2.added, true);
  assert.equal(dup2.deduplicated, true);
  assert.equal(dup2.note.hits, 2);

  for (const noise of [
    'HTTP 429 quota exceeded while calling remote model',
    'quota_exceeded or rate_limit from upstream API',
    'ETIMEDOUT while connecting to build worker',
    'Request timed out waiting for build queue blocked on other repo',
    'connect ECONNREFUSED 127.0.0.1:4370',
    'short',
  ]) {
    const skipped = addRepoBrainNote(repoDir, { text: noise, kind: 'pitfall', dataDir });
    assert.equal(skipped.added, false, `Expected transient/short note to be ignored: ${noise}`);
  }

  const longNote = addRepoBrainNote(repoDir, {
    text: 'Long pitfall check: ' + 'X'.repeat(300),
    kind: 'note',
    dataDir,
  });
  assert.equal(longNote.added, true);
  assert.ok(longNote.note.text.length <= MAX_NOTE_CHARS);

  // Add 12 more notes to force eviction past MAX_BRAIN_NOTES (12)
  for (let i = 0; i < 12; i++) {
    addRepoBrainNote(repoDir, {
      text: `Sequential pitfall entry number ${i} affecting shader pipeline`,
      kind: 'pitfall',
      dataDir,
    });
  }
  const afterCap = getRepoBrain(repoDir, { dataDir });
  assert.equal(afterCap.notes.length, MAX_BRAIN_NOTES);
  // Invariant & high-hit pitfall must survive eviction
  assert.ok(afterCap.notes.some((n) => n.kind === 'invariant'));
  assert.ok(afterCap.notes.some((n) => n.hits === 2));

  // Modify Cargo.toml manifest -> structure re-indexes while preserving notes
  const prevMtime = fs.statSync(path.join(repoDir, 'Cargo.toml')).mtimeMs;
  fs.writeFileSync(
    path.join(repoDir, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/*"]\n\n[package]\nname = "hybrid-recomp-v2"\nversion = "0.2.0"\n',
    'utf8',
  );
  const bumpSec = Math.floor(prevMtime / 1000) + 5;
  fs.utimesSync(path.join(repoDir, 'Cargo.toml'), bumpSec, bumpSec);

  const refreshed = getRepoBrain(repoDir, { dataDir });
  assert.equal(refreshed.cacheHit, false);
  assert.ok(refreshed.modules.includes('hybrid-recomp-v2'));
  assert.equal(refreshed.notes.length, MAX_BRAIN_NOTES);

  // 3. buildImplementPrompt & non-resume buildFixPrompt injection on symptom-only plan
  const symptomPrompt = buildImplementPrompt(
    {
      repoName: 'hybrid-game-recomp',
      repo: repoDir,
      title: 'Fix startup crash',
      plan: 'The app crashes on startup with black screen.',
      acceptanceCriteria: ['App boots cleanly'],
      executorModel: 'gemini-4-hydrogen-high',
      contextFiles: [],
      rounds: [],
    },
    { autoAnalise: true, dataDir },
  );
  assert.match(symptomPrompt, /Repo Brain Snapshot/);
  assert.match(symptomPrompt, /hybrid-recomp-v2/);
  assert.match(symptomPrompt, /crates\/core\/src\/lib\.rs/);
  assert.match(symptomPrompt, /cargo test --workspace -j 2/);
  assert.match(symptomPrompt, /Known Repo Quality Bars, Pitfalls & Invariants/);

  // quality_bar notes rank with invariants (above pitfall/note) and survive eviction
  const qBarRes = addRepoBrainNote(repoDir, {
    text: 'Frame interpolation must use motion-compensated optical flow, never naive linear blending with ghosting',
    kind: 'quality_bar',
    source: 'manual',
    dataDir,
  });
  assert.equal(qBarRes.added, true);
  assert.equal(qBarRes.note.kind, 'quality_bar');
  const qBarPrompt = buildRepoBrainPromptBlock({ repo: repoDir, dataDir, maxChars: 1800 });
  const qBarIdx = qBarPrompt.indexOf('[quality_bar]');
  const pitfallIdx = qBarPrompt.indexOf('[pitfall]');
  assert.ok(qBarIdx >= 0 && pitfallIdx > qBarIdx, 'quality_bar notes must sort ahead of pitfall notes');

  // Non-resume buildFixPrompt injects Repo Brain while resume skips it
  const mockCycle = {
    repoName: 'hybrid-game-recomp',
    repo: repoDir,
    title: 'Fix startup crash',
    plan: 'The app crashes on startup with black screen.',
    iteration: 1,
    executorModel: 'gemini-4-hydrogen-high',
    rounds: [{ iteration: 1, diffStat: ' src/cli.mjs | 2 +-', verification: null }],
  };
  const mockReview = { verdict: 'changes_requested', summary: 'Fix null pointer', feedback: '- Guard null pointer in init()' };
  const nonResumeFix = buildFixPrompt(mockCycle, mockReview, false, { autoAnalise: true, dataDir });
  const resumeFix = buildFixPrompt(mockCycle, mockReview, true, { autoAnalise: true, dataDir });
  assert.match(nonResumeFix, /Repo Brain Snapshot/);
  assert.doesNotMatch(resumeFix, /Repo Brain Snapshot/);

  // 4. MCP tool repo_brain + submit_review & /analise fixApplied lesson harvesting
  const cfg = loadConfig({
    allowedRepos: [repoDir],
    noAuth: true,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
    brainDir,
  });
  const store = new OrchestratorStore(dataDir);
  const exec = new LoopExecutor({ store, config: cfg });
  const mcp = createMcpDispatcher({ config: cfg, store, executor: exec });
  try {
    const mcpGet = (await mcp.callTool('repo_brain', { repo: 'hybrid-game-recomp', action: 'get' })).structuredContent;
    assert.equal(mcpGet.repoName, 'hybrid-game-recomp');

    const mcpAdd = (
      await mcp.callTool('repo_brain', {
        repo: 'hybrid-game-recomp',
        action: 'add_note',
        kind: 'command',
        note: 'Run cargo test -p recomp-core before packing shaders',
      })
    ).structuredContent;
    assert.equal(mcpAdd.added, true);
    const addedId = mcpAdd.note.id;

    const mcpRefresh = (await mcp.callTool('repo_brain', { repo: 'hybrid-game-recomp', action: 'refresh' }))
      .structuredContent;
    assert.equal(mcpRefresh.cacheHit, false);

    // Disallowed repo is blocked
    const disallowed = await mcp.callTool('repo_brain', { repo: outsideRepo, action: 'get' });
    assert.equal(disallowed.isError, true);

    const mcpRemove = (
      await mcp.callTool('repo_brain', { repo: 'hybrid-game-recomp', action: 'remove_note', note_id: addedId })
    ).structuredContent;
    assert.equal(mcpRemove.removed, true);

    // Automatic lesson capture on submit_review(changes_requested) + recordCycleLessonsInRepoBrain(/analise fixApplied)
    const cyc = store.createCycle({
      title: 'Lesson harvest cycle',
      repo: repoDir,
      plan: 'Fix edge case in src/cli.mjs',
      executorModel: 'gemini-4-hydrogen-high',
    });
    const round = store.beginRound(cyc.id, { kind: 'implement', prompt: 'p', model: cyc.executorModel });
    store.finishRound(cyc.id, round.iteration, { status: 'completed', response: 'Done.' });

    const revRes = await mcp.callTool('submit_review', {
      cycle_id: cyc.id,
      verdict: 'changes_requested',
      summary: 'Missing boundary check',
      feedback: '- Clamp VWF glyph width before allocating line buffer in src/cli.mjs',
      auto_fix: false,
    });
    assert.equal(revRes.isError, undefined);

    const analiseHarvest = recordCycleLessonsInRepoBrain({
      repo: repoDir,
      cycleId: cyc.id,
      analise: {
        fixApplied: true,
        fixSummary: 'Fixed off-by-one slice bounds in crates/core/src/lib.rs when header is empty.\nAll tests passed.',
      },
      dataDir,
    });
    assert.equal(analiseHarvest.recorded, 1);

    const withLessons = getRepoBrain(repoDir, { dataDir });
    assert.ok(withLessons.notes.some((n) => /Clamp VWF glyph width/.test(n.text) && n.kind === 'pitfall'));
    assert.ok(withLessons.notes.some((n) => /off-by-one slice bounds/.test(n.text) && n.kind === 'pitfall'));

    // Anti-shortcut / quality-bar lessons from review & /analise harvest as kind: 'quality_bar'
    const qBarHarvest = recordCycleLessonsInRepoBrain({
      repo: repoDir,
      cycleId: cyc.id,
      review: {
        verdict: 'changes_requested',
        feedback: '- Replace linear blending in src/video.cpp with block-matched pixel warp',
      },
      analise: {
        fixApplied: true,
        fixSummary: 'Fixed ponytail: polling timer on audio callback in crates/core/src/lib.rs.',
      },
      dataDir,
    });
    assert.equal(qBarHarvest.recorded, 2);
    assert.equal(qBarHarvest.notes[0].kind, 'quality_bar');
    assert.equal(qBarHarvest.notes[1].kind, 'quality_bar');

    const qBarHarvest2 = recordCycleLessonsInRepoBrain({
      repo: repoDir,
      cycleId: cyc.id,
      review: {
        verdict: 'changes_requested',
        feedback: '- Avoid linear frame blending on UI fade transitions in src/ui.cpp',
      },
      analise: {
        fixApplied: true,
        fixSummary: 'Fixed shortcut: sleep loop in src/sync.mjs.',
      },
      dataDir,
    });
    assert.equal(qBarHarvest2.recorded, 2);
    assert.equal(qBarHarvest2.notes[0].kind, 'quality_bar');
    assert.equal(qBarHarvest2.notes[1].kind, 'quality_bar');

    const guideOut = (await mcp.callTool('orchestrator_guide', {})).structuredContent;
    assert.match(guideOut.analise_policy, /Craft, SOTA & Optimization Bar/);
    assert.match(guideOut.prompt_shaping_policy, /Max-Quality & Optimization Contract/);
    assert.match(guideOut.repo_brain_policy, /quality_bar/);

    const mcpQBar = (
      await mcp.callTool('repo_brain', {
        repo: 'hybrid-game-recomp',
        action: 'add_note',
        kind: 'quality_bar',
        note: 'Verify zero allocations on shader uniform hot-path before shipping',
      })
    ).structuredContent;
    assert.equal(mcpQBar.added, true);
    assert.equal(mcpQBar.note.kind, 'quality_bar');

    // Secret straddling char 220 must still be redacted before length clipping
    const straddleRes = recordCycleLessonsInRepoBrain({
      repo: repoDir,
      cycleId: cyc.id,
      review: {
        verdict: 'changes_requested',
        feedback: `- Fix auth leak in ${'a'.repeat(185)} ghp_1234567890abcdefghij1234567890`,
      },
      dataDir,
    });
    assert.equal(straddleRes.recorded, 1);
    assert.doesNotMatch(straddleRes.notes[0].text, /ghp_1234567890/);
    assert.match(straddleRes.notes[0].text, /\[REDACTED\]/);

    // Clipped prompt block must not leave a dangling pitfall header with zero notes beneath it
    const baseHeaderOnlyLen = buildRepoBrainPromptBlock({ repo: repoDir, dataDir, maxChars: 1800 })
      .split('\n- Known Repo Quality Bars, Pitfalls & Invariants:')[0].length;
    const tightCap = baseHeaderOnlyLen + 40;
    const noDangle = buildRepoBrainPromptBlock({ repo: repoDir, dataDir, maxChars: tightCap });
    assert.ok(noDangle.length <= tightCap);
    assert.ok(!noDangle.endsWith('- Known Repo Quality Bars, Pitfalls & Invariants:'));

    const cleared = (await mcp.callTool('repo_brain', { repo: 'hybrid-game-recomp', action: 'clear_notes' }))
      .structuredContent;
    assert.ok(cleared.cleared > 0);
    assert.equal(getRepoBrain(repoDir, { dataDir }).notes.length, 0);

    // Verify prompt block formatter respects maxChars=1800 and non-existent repo returns ''
    assert.equal(buildRepoBrainPromptBlock({ repo: path.join(tmp, 'missing'), dataDir }), '');
    const clippedBlock = buildRepoBrainPromptBlock({ repo: repoDir, dataDir, maxChars: 200 });
    assert.ok(clippedBlock.length <= 200);
  } finally {
    await exec.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('30. Dynamic Gold Quality modes, feature toggles, agy-toolkit.json fallback, and prompt shaping', async () => {
  assert.equal(normalizeGoldQualityMode('gold'), 'gold');
  assert.equal(normalizeGoldQualityMode('ouro'), 'gold');
  assert.equal(normalizeGoldQualityMode('SOTA'), 'gold');
  assert.equal(normalizeGoldQualityMode('max'), 'gold');
  assert.equal(normalizeGoldQualityMode('balanced'), 'balanced');
  assert.equal(normalizeGoldQualityMode('equilibrado'), 'balanced');
  assert.equal(normalizeGoldQualityMode('standard'), 'balanced');
  assert.equal(normalizeGoldQualityMode('prototype'), 'prototype');
  assert.equal(normalizeGoldQualityMode('protótipo'), 'prototype');
  assert.equal(normalizeGoldQualityMode('fast'), 'prototype');
  assert.equal(normalizeGoldQualityMode('off'), 'prototype');
  assert.equal(normalizeGoldQualityMode('gold', { goldQuality: false }), 'prototype');
  assert.equal(normalizeGoldQualityMode('balanced', { goldQuality: false }), 'prototype');
  assert.equal(normalizeGoldQualityMode(undefined), 'gold');

  assert.equal(normalizeAutoCleanPolicy('immediate'), 'immediate');
  assert.equal(normalizeAutoCleanPolicy('imediato'), 'immediate');
  assert.equal(normalizeAutoCleanPolicy('on_approve'), 'immediate');
  assert.equal(normalizeAutoCleanPolicy('15m'), '15m');
  assert.equal(normalizeAutoCleanPolicy('15min'), '15m');
  assert.equal(normalizeAutoCleanPolicy('delayed'), '15m');
  assert.equal(normalizeAutoCleanPolicy('keep3'), 'keep3');
  assert.equal(normalizeAutoCleanPolicy('last3'), 'keep3');
  assert.equal(normalizeAutoCleanPolicy('manual'), 'manual');
  assert.equal(normalizeAutoCleanPolicy('off'), 'manual');
  assert.equal(normalizeAutoCleanPolicy('immediate', { autoCleanCompleted: false }), 'manual');
  assert.equal(normalizeAutoCleanPolicy(undefined), 'immediate');

  const tmp = makeTempDir('orch-gold-toggles-');
  const repo = path.join(tmp, 'Prisma-Player');
  const dataDir = path.join(tmp, 'data');
  const cfgPath = path.join(tmp, 'carbon-config.json');
  const tkDir = path.join(tmp, 'tk-config');
  const tkPath = path.join(tkDir, 'agy-toolkit.json');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(tkDir, { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'src.js'), 'export const uiScale = 1;\nexport function renderHud() { return uiScale; }\n', 'utf8');

  const prevCfg = process.env.AGY_ORCHESTRATOR_CONFIG;
  const prevTkDir = process.env.AGY_TOOLKIT_CONFIG_DIR;
  const prevAutoClean = process.env.AGY_ORCHESTRATOR_AUTO_CLEAN;
  delete process.env.AGY_ORCHESTRATOR_AUTO_CLEAN;
  process.env.AGY_ORCHESTRATOR_CONFIG = cfgPath;
  process.env.AGY_TOOLKIT_CONFIG_DIR = tkDir;

  try {
    // 1. Hermetic ignoreConfigFile=true defaults
    fs.writeFileSync(tkPath, JSON.stringify({ goldQuality: false, goldQualityMode: 'prototype' }), 'utf8');
    fs.writeFileSync(cfgPath, JSON.stringify({ goldQualityMode: 'balanced', autoCleanCompleted: true }), 'utf8');
    const hermetic = loadConfig({ allowedRepos: [repo], ignoreConfigFile: true, ignoreLsBridge: true });
    assert.equal(hermetic.goldQuality, true);
    assert.equal(hermetic.goldQualityMode, 'gold');
    assert.equal(hermetic.autoCleanCompleted, false);
    assert.equal(hermetic.autoCleanPolicy, 'manual');
    assert.equal(hermetic.enableRepoBrain, true);
    assert.equal(hermetic.enablePreFlightPack, true);
    assert.equal(hermetic.enableVisualQaLoop, true);
    assert.equal(hermetic.deleteCompletedConversations, true);

    // 2. Fallback from agy-toolkit.json when carbon-loop/config.json does not set goldQuality/goldQualityMode
    fs.writeFileSync(cfgPath, JSON.stringify({}), 'utf8');
    fs.writeFileSync(tkPath, JSON.stringify({ goldQuality: false }), 'utf8');
    const fromTkOff = loadConfig({ allowedRepos: [repo], ignoreLsBridge: true });
    assert.equal(fromTkOff.goldQuality, false);
    assert.equal(fromTkOff.goldQualityMode, 'prototype');
    assert.equal(fromTkOff.autoCleanCompleted, true);
    assert.equal(fromTkOff.autoCleanPolicy, 'immediate');

    fs.writeFileSync(tkPath, JSON.stringify({ goldQualityMode: 'equilibrado' }), 'utf8');
    const liveFromTkBalanced = resolveLiveCycleDefaults(fromTkOff);
    assert.equal(liveFromTkBalanced.goldQuality, true);
    assert.equal(liveFromTkBalanced.goldQualityMode, 'balanced');

    // 3. carbon-loop/config.json overrides agy-toolkit.json
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        goldQuality: true,
        goldQualityMode: 'gold',
        enableRepoBrain: false,
        enablePreFlightPack: false,
        enableVisualQaLoop: false,
        autoCleanCompleted: true,
        autoCleanPolicy: '15min',
        deleteCompletedConversations: false,
      }),
      'utf8',
    );
    const liveOverridden = resolveLiveCycleDefaults(fromTkOff);
    assert.equal(liveOverridden.goldQuality, true);
    assert.equal(liveOverridden.goldQualityMode, 'gold');
    assert.equal(liveOverridden.enableRepoBrain, false);
    assert.equal(liveOverridden.enablePreFlightPack, false);
    assert.equal(liveOverridden.enableVisualQaLoop, false);
    assert.equal(liveOverridden.autoCleanCompleted, true);
    assert.equal(liveOverridden.autoCleanPolicy, '15m');
    assert.equal(liveOverridden.deleteCompletedConversations, false);

    // 3b. Live-reload toggling false -> true (without paired mode/policy) must NOT stay stuck at prototype/manual
    fs.writeFileSync(cfgPath, JSON.stringify({ goldQuality: false, autoCleanCompleted: false }), 'utf8');
    fs.writeFileSync(tkPath, JSON.stringify({}), 'utf8');
    const startedOffCfg = loadConfig({ allowedRepos: [repo], ignoreLsBridge: true });
    assert.equal(startedOffCfg.goldQualityMode, 'prototype');
    assert.equal(startedOffCfg.autoCleanPolicy, 'manual');

    fs.writeFileSync(cfgPath, JSON.stringify({ goldQuality: true, autoCleanCompleted: true }), 'utf8');
    const toggledBackOn = resolveLiveCycleDefaults(startedOffCfg);
    assert.equal(toggledBackOn.goldQuality, true);
    assert.equal(toggledBackOn.goldQualityMode, 'gold');
    assert.equal(toggledBackOn.autoCleanCompleted, true);
    assert.equal(toggledBackOn.autoCleanPolicy, 'immediate');

    // Explicit overrides.goldQuality=true must override fileCfg.goldQualityMode='prototype'
    fs.writeFileSync(cfgPath, JSON.stringify({ goldQualityMode: 'prototype' }), 'utf8');
    const explicitGoldTrue = loadConfig({ allowedRepos: [repo], goldQuality: true, ignoreLsBridge: true });
    assert.equal(explicitGoldTrue.goldQuality, true);
    assert.equal(explicitGoldTrue.goldQualityMode, 'gold');

    // Restore config.json for step 5 below
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        goldQuality: true,
        goldQualityMode: 'gold',
        enableRepoBrain: false,
        enablePreFlightPack: false,
        enableVisualQaLoop: false,
        autoCleanCompleted: true,
        autoCleanPolicy: '15min',
        deleteCompletedConversations: false,
      }),
      'utf8',
    );

    // 4. Prompt directives across gold / balanced / prototype & toggles
    assert.equal(buildMaxQualityDirectiveBlock({ mode: 'gold' }), buildMaxQualityDirectiveBlock());
    const balancedBlock = buildMaxQualityDirectiveBlock({ mode: 'balanced' });
    assert.match(balancedBlock, /Balanced Engineering Quality Mode/);
    assert.doesNotMatch(balancedBlock, /Anti-MVP/);
    assert.equal(buildMaxQualityDirectiveBlock({ mode: 'prototype' }), '');

    const uiCycle = {
      repo,
      repoName: 'Prisma-Player',
      title: 'Tweak HUD overlay in src.js',
      plan: 'Adjust renderHud in src.js for crisp overlay.',
      acceptanceCriteria: ['HUD renders cleanly'],
      executorModel: 'gemini-4-hydrogen-high',
      requestedVerificationProfile: 'auto',
      verificationProfile: 'desktop_ui',
      contextFiles: ['src.js'],
      rounds: [{ iteration: 1, diffStat: ' src.js | 2 +-', verification: null }],
    };

    // Prime Repo Brain cache so enableRepoBrain toggle is observable
    getRepoBrain(repo, { dataDir });

    const goldPrompt = buildImplementPrompt(uiCycle, { autoAnalise: true, goldMode: 'gold', dataDir });
    assert.match(goldPrompt, /Max-Quality & Optimization Contract/);
    assert.match(goldPrompt, /Craft, SOTA & Optimization Bar/);
    assert.match(goldPrompt, /Repo Brain Snapshot/);
    assert.match(goldPrompt, /Pre-Flight Repository Context/);
    assert.match(goldPrompt, /profile: desktop_ui/);

    const protoPrompt = buildImplementPrompt(uiCycle, {
      autoAnalise: true,
      goldMode: 'prototype',
      enableRepoBrain: false,
      enablePreFlightPack: false,
      enableVisualQaLoop: false,
      dataDir,
    });
    assert.doesNotMatch(protoPrompt, /Max-Quality & Optimization Contract/);
    assert.doesNotMatch(protoPrompt, /Balanced Engineering Quality Mode/);
    assert.doesNotMatch(protoPrompt, /Craft, SOTA & Optimization Bar/);
    assert.match(protoPrompt, /pragmatic correctness & regression check/);
    assert.doesNotMatch(protoPrompt, /Repo Brain Snapshot/);
    assert.doesNotMatch(protoPrompt, /Pre-Flight Repository Context/);
    assert.match(protoPrompt, /profile: headless_core/);

    const explicitVisualProto = buildImplementPrompt(
      { ...uiCycle, requestedVerificationProfile: 'desktop_ui' },
      { autoAnalise: false, goldMode: 'balanced', enableVisualQaLoop: false, dataDir },
    );
    assert.match(explicitVisualProto, /Balanced Engineering Quality Mode/);
    assert.match(explicitVisualProto, /profile: desktop_ui/, 'Explicit non-auto verification_profile must not be downgraded');

    const fixNoBrain = buildFixPrompt(
      uiCycle,
      { verdict: 'changes_requested', summary: 'Fix HUD', feedback: 'Fix renderHud' },
      false,
      { autoAnalise: true, goldMode: 'balanced', enableRepoBrain: false, enableVisualQaLoop: false, dataDir },
    );
    assert.match(fixNoBrain, /Balanced Engineering Quality Mode/);
    assert.match(fixNoBrain, /pragmatic correctness & regression check/);
    assert.doesNotMatch(fixNoBrain, /Repo Brain Snapshot/);
    assert.match(fixNoBrain, /profile: headless_core/);

    const analiseGold = buildAnalisePrompt({
      cycle: uiCycle,
      branch: 'main',
      patchPath: path.join(tmp, 'a.patch'),
      diffStat: ' src.js | 1 +',
      guides: ['js-ts.md'],
      uiTouched: false,
      goldMode: 'gold',
    });
    const analiseProto = buildAnalisePrompt({
      cycle: uiCycle,
      branch: 'main',
      patchPath: path.join(tmp, 'a.patch'),
      diffStat: ' src.js | 1 +',
      guides: ['js-ts.md'],
      uiTouched: false,
      goldMode: 'prototype',
    });
    assert.match(analiseGold, /Craft, SOTA & Optimization Bar/);
    assert.doesNotMatch(analiseProto, /Craft, SOTA & Optimization Bar/);
    assert.match(analiseProto, /Pragmatic Correctness & Regression Check/);

    // 5. MCP orchestrator_guide + start_cycle integration with live defaults
    const cfg = loadConfig({ allowedRepos: [repo], executionBackend: 'cli', ignoreLsBridge: true, noAuth: true });
    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config: cfg });
    const mcp = createMcpDispatcher({ config: cfg, store, executor });

    const guide = (await mcp.callTool('orchestrator_guide', {})).structuredContent;
    assert.equal(guide.gold_quality_mode_default, 'gold');
    assert.equal(guide.auto_clean_policy_default, '15m');

    const autoVisualDowngraded = (
      await mcp.callTool('start_cycle', {
        title: 'Update HUD overlay',
        repo: 'Prisma-Player',
        plan: 'Edit HUD layout',
        auto_start: false,
      })
    ).structuredContent;
    assert.equal(autoVisualDowngraded.verification_profile, 'headless_core');

    const explicitVisualKept = (
      await mcp.callTool('start_cycle', {
        title: 'Update HUD overlay explicit',
        repo: 'Prisma-Player',
        plan: 'Edit HUD layout',
        verification_profile: 'desktop_ui',
        auto_start: false,
      })
    ).structuredContent;
    assert.equal(explicitVisualKept.verification_profile, 'desktop_ui');

    await executor.shutdown();
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_ORCHESTRATOR_CONFIG;
    else process.env.AGY_ORCHESTRATOR_CONFIG = prevCfg;
    if (prevTkDir === undefined) delete process.env.AGY_TOOLKIT_CONFIG_DIR;
    else process.env.AGY_TOOLKIT_CONFIG_DIR = prevTkDir;
    if (prevAutoClean === undefined) delete process.env.AGY_ORCHESTRATOR_AUTO_CLEAN;
    else process.env.AGY_ORCHESTRATOR_AUTO_CLEAN = prevAutoClean;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('31. pruneCompletedCycles policies, cleanedHistory/cleanedTotal, collectCycleConversationIds, and deleteCycleConversations / submit_review auto-clean', async () => {
  const tmp = makeTempDir('orch-autoclean-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  const actLog = path.join(tmp, 'activity.jsonl');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  const prevAct = process.env.AGY_TOOLKIT_ACTIVITY_LOG;
  process.env.AGY_TOOLKIT_ACTIVITY_LOG = actLog;

  // Part A: Store pruning policies & cleanedHistory cap/redaction
  const repoBulk = path.join(tmp, 'repo-bulk');
  const repoActive = path.join(tmp, 'repo-active');
  const store = new OrchestratorStore(dataDir);
  const makeCycle = (title, status, ageMinutes = 0, summary = 'Done', targetRepo = repo) => {
    const c = store.createCycle({ title, repo: targetRepo, plan: `Plan ${title}`, executorModel: 'gemini-4-hydrogen-high' });
    store.beginRound(c.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
    store.finishRound(c.id, 1, { status: 'completed', response: 'ok' });
    if (status === 'approved' || status === 'stopped' || status === 'failed') {
      if (status === 'approved') {
        store.recordReview(c.id, { verdict: 'approved', summary });
      } else {
        store.setCycleStatus(c.id, status);
      }
    }
    const target = store.getCycle(c.id);
    if (ageMinutes > 0) {
      target.updatedAt = new Date(Date.now() - ageMinutes * 60 * 1000).toISOString();
      store._persist();
    }
    fs.writeFileSync(path.join(store.cyclesDir, `${c.id}-r1-analise.patch`), 'diff\n', 'utf8');
    return store.getCycle(c.id);
  };

  try {
    const nowMs = Date.now();
    const cApproved = makeCycle('Approved 1', 'approved', 25, `Fix auth ${'a'.repeat(185)} ghp_1234567890abcdefghij1234567890`);
    const cStoppedOld = makeCycle('Stopped old', 'stopped', 20);
    const cFailedNew = makeCycle('Failed new', 'failed', 5);
    const cActiveOld = makeCycle('Active old', 'awaiting_review', 60, 'Done', repoActive);

    // manual removes nothing
    const manualRes = store.pruneCompletedCycles({ policy: 'manual', nowMs });
    assert.equal(manualRes.removed, 0);
    assert.equal(store.state.cycles.length, 4);

    // immediate removes approved while preserving terminal cycles newer than the repo's last approval
    const immRes = store.pruneCompletedCycles({ policy: 'immediate', nowMs, approvedCycleId: cApproved.id });
    assert.equal(immRes.removed, 1);
    assert.equal(immRes.removedCycles[0].id, cApproved.id);
    assert.equal(store.getCycle(cApproved.id), null);
    assert.ok(!fs.existsSync(path.join(store.cyclesDir, `${cApproved.id}.md`)));
    assert.ok(!fs.existsSync(path.join(store.cyclesDir, `${cApproved.id}-r1-analise.patch`)));
    assert.equal(store.state.cleanedTotal, 1);
    assert.equal(store.state.cleanedHistory.length, 1);
    assert.equal(store.state.cleanedHistory[0].repo, path.resolve(repo));
    assert.doesNotMatch(store.state.cleanedHistory[0].summary, /ghp_1234567890/);
    assert.match(store.state.cleanedHistory[0].summary, /\[REDACTED\]/);

    // 15m removes terminal >= 15m old (cStoppedOld), keeps terminal < 15m (cFailedNew) and non-terminal (cActiveOld)
    const d15Res = store.pruneCompletedCycles({ policy: '15m', nowMs });
    assert.equal(d15Res.removed, 1);
    assert.equal(d15Res.removedCycles[0].id, cStoppedOld.id);
    assert.ok(store.getCycle(cFailedNew.id));
    assert.ok(store.getCycle(cActiveOld.id));

    // keep3 keeps newest 3 terminal cycles by completion order (updatedAt), supporting policy aliases like 'last3'
    const cCreatedFirstFinishedLast = makeCycle('Created first finished last', 'stopped', 0);
    const t1 = makeCycle('Term 1', 'stopped', 2);
    const t2 = makeCycle('Term 2', 'approved', 3);
    const t3 = makeCycle('Term 3', 'failed', 4);
    // Completion order newest -> oldest: cCreatedFirstFinishedLast (0m), t1 (2m), t2 (3m), t3 (4m), cFailedNew (5m)
    const keep3Res = store.pruneCompletedCycles({ policy: 'last3', nowMs });
    assert.equal(keep3Res.removed, 2);
    assert.ok(keep3Res.removedCycles.some((c) => c.id === cFailedNew.id));
    assert.ok(keep3Res.removedCycles.some((c) => c.id === t3.id));
    assert.ok(store.getCycle(cCreatedFirstFinishedLast.id), 'keep3 must keep newest-completed cycle even if created earlier');
    assert.ok(store.getCycle(t2.id));
    assert.ok(store.getCycle(t1.id));
    assert.ok(store.getCycle(cActiveOld.id));

    // Verify cap of 25 entries in cleanedHistory and persistence across reload (separate repoBulk avoids superseding repo terminals)
    for (let i = 0; i < 26; i++) {
      const bulk = makeCycle(`Bulk ${i}`, 'approved', 0, 'Done', repoBulk);
      store.pruneCompletedCycles({ policy: 'immediate', nowMs, approvedCycleId: bulk.id });
    }
    assert.equal(store.state.cleanedHistory.length, 25);
    assert.ok(store.state.cleanedTotal >= 29);

    const reloadedStore = new OrchestratorStore(dataDir);
    assert.equal(reloadedStore.state.cleanedHistory.length, 25);
    assert.equal(reloadedStore.state.cleanedTotal, store.state.cleanedTotal);

    // clearTerminalCycles returns removedCycles
    const clearedRes = store.clearTerminalCycles();
    assert.equal(clearedRes.removed, 2, 't2 (approved) was pruned by immediate; cCreatedFirstFinishedLast + t1 (both newer) remain');
    assert.equal(clearedRes.removedCycles.length, 2);
    assert.equal(store.state.cycles.length, 1);
    assert.equal(store.state.cycles[0].id, cActiveOld.id);

    // Part B: collectCycleConversationIds + deleteCycleConversations + submit_review auto-clean on mock LS
    const deletedRequests = [];
    let liveParentPolls = 0;
    const mockLs = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.url === '/product.v1.ConversationService/DeleteConversation') {
        deletedRequests.push(body.conversationId);
        if (body.conversationId === 'conv_missing_404') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        if (body.conversationId === 'conv_err_500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal error' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        liveParentPolls = 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { id: 'conv_live_parent', state: { runState: 'RUN_STATE_RUNNING' } } }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (body.conversationId === 'conv_live_parent') {
          liveParentPolls += 1;
          const runState = liveParentPolls === 1 ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: body.conversationId, state: { runState, summary: 'Done' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: body.conversationId, state: { runState: 'RUN_STATE_IDLE', summary: 'Done' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const lsPort = mockLs.address().port;

    const liveDataDir = path.join(tmp, 'live-data');
    const liveCfg = loadConfig({
      allowedRepos: [repo],
      host: '127.0.0.1',
      port: 0,
      noAuth: true,
      executionBackend: 'conversation',
      lsAddress: `127.0.0.1:${lsPort}`,
      csrfToken: 'tok_clean',
      brainDir,
      autoAnalise: false,
      autoEvidenceGate: false,
      autoCleanCompleted: true,
      autoCleanPolicy: 'immediate',
      deleteCompletedConversations: true,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      pollIntervalMs: 40,
      idleTimeoutSec: 0.2,
    });
    const liveStore = new OrchestratorStore(liveDataDir);
    const liveExecutor = new LoopExecutor({ store: liveStore, config: liveCfg });
    const mcp = createMcpDispatcher({ config: liveCfg, store: liveStore, executor: liveExecutor });

    try {
      // Create brain subagent descriptors for conv_parent_a and conv_live_parent
      const writeSubDesc = (parentId, subId) => {
        const subDir = path.join(brainDir, parentId, '.system_generated', 'subagents');
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(path.join(subDir, `${subId}.json`), JSON.stringify({ conversationId: subId }), 'utf8');
      };
      writeSubDesc('conv_parent_a', 'conv_sub_from_fs');
      writeSubDesc('conv_live_parent', 'conv_live_sub_fs');

      const syntheticCycle = {
        id: 'cyc_synthetic',
        repo,
        conversationId: 'conv_parent_a',
        conversationIds: ['conv_parent_a', 'conv_missing_404', '.', '..'],
        rounds: [
          {
            iteration: 1,
            conversationId: 'conv_parent_a',
            analise: {
              conversationId: 'conv_analise_1',
              subagentConversationId: 'conv_analise_sub_1',
              fixConversationId: 'conv_analise_fix_1',
            },
            verification: { visualSubagentId: 'conv_vis_1' },
          },
        ],
      };
      const collected = collectCycleConversationIds(syntheticCycle, brainDir);
      assert.deepEqual(collected, [
        'conv_parent_a',
        'conv_missing_404',
        'conv_analise_1',
        'conv_analise_sub_1',
        'conv_analise_fix_1',
        'conv_vis_1',
        'conv_sub_from_fs',
      ]);

      // Create an active non-terminal cycle sharing 'conv_protected' + draining activeRun with child subagent
      const activeCycle = liveStore.createCycle({
        title: 'Active cycle',
        repo,
        plan: 'Keep running',
        executorModel: 'gemini-4-hydrogen-high',
      });
      liveStore.beginRound(activeCycle.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
      liveStore.setConversationId(activeCycle.id, 'conv_protected', 1);

      writeSubDesc('conv_draining_parent', 'conv_draining_sub');
      liveExecutor.activeRuns.set('cyc_draining', { conversationId: 'conv_draining_parent' });

      liveExecutor._markLingering(liveExecutor._repoKey(repo), 'conv_parent_a');
      liveExecutor._markLingering(liveExecutor._repoKey(repo), 'conv_err_500');
      const delRes = await liveExecutor.deleteCycleConversations([
        {
          ...syntheticCycle,
          conversationIds: [...syntheticCycle.conversationIds, 'conv_protected', 'conv_draining_sub', 'conv_err_500'],
        },
        {
          id: 'cyc_err_only',
          repo,
          conversationId: 'conv_err_500',
          rounds: [],
        },
      ]);
      assert.ok(!deletedRequests.includes('conv_protected'), 'Active cycle conversation must NEVER be deleted');
      assert.ok(!deletedRequests.includes('conv_draining_sub'), 'Draining activeRun subagent must NEVER be deleted');
      assert.ok(deletedRequests.includes('conv_parent_a'));
      assert.ok(deletedRequests.includes('conv_missing_404'));
      assert.ok(deletedRequests.includes('conv_analise_fix_1'));
      assert.ok(deletedRequests.includes('conv_sub_from_fs'));
      assert.ok(deletedRequests.includes('conv_vis_1'));
      assert.equal(delRes.attempted, 8);
      assert.equal(delRes.deleted, 7, '404 counts as deleted while 500 error is ignored gracefully');
      assert.equal(delRes.deletedByCycle.cyc_synthetic, 7);
      assert.equal(delRes.deletedByCycle.cyc_err_only, undefined);
      const remainingLingering = liveExecutor.lingeringConversations.get(liveExecutor._repoKey(repo));
      assert.ok(remainingLingering?.has('conv_err_500'), 'Failed 500 delete must NOT clear lingering lock');
      assert.ok(!remainingLingering?.has('conv_parent_a'), 'Confirmed delete must clear lingering lock');
      liveExecutor.activeRuns.delete('cyc_draining');
      liveExecutor._clearLingering(liveExecutor._repoKey(repo), 'conv_err_500');

      // Stop the synthetic active cycle so repo lock / list is clean, then test submit_review auto-clean end-to-end
      liveExecutor.applyControl(activeCycle.id, 'stop');
      liveExecutor.applyControl(activeCycle.id, 'clear');

      deletedRequests.length = 0;
      const started = (
        await mcp.callTool('start_cycle', {
          title: 'Auto-clean submit_review test',
          repo: 'repo',
          plan: 'Run and approve',
          executor: 'hydrogen-high',
        })
      ).structuredContent;
      const polled = (await mcp.callTool('poll_cycle', { cycle_id: started.cycle_id, wait_seconds: 10 })).structuredContent;
      assert.equal(polled.status, 'awaiting_review');

      const revOut = (
        await mcp.callTool('submit_review', {
          cycle_id: started.cycle_id,
          verdict: 'approved',
          summary: 'All clean',
        })
      ).structuredContent;

      assert.equal(revOut.status, 'approved');
      assert.equal(revOut.iteration, 1);
      assert.equal(revOut.max_iterations, 3);
      assert.equal(revOut.auto_cleaned, true);
      assert.match(revOut.next_action, /Cycle approved and complete/);
      assert.equal(liveStore.getCycle(started.cycle_id), null, 'Immediate auto-clean must prune approved cycle');
      assert.ok(deletedRequests.includes('conv_live_parent'));
      assert.ok(deletedRequests.includes('conv_live_sub_fs'));
      const histEntry = liveStore.state.cleanedHistory.find((h) => h.id === started.cycle_id);
      assert.ok(histEntry);
      assert.equal(histEntry.ideConversationsDeleted, true);
      assert.equal(histEntry.deletedCount, 2);
      const actLines = fs.readFileSync(actLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(actLines.some((e) => e.action === 'carbon_auto_clean'));

      // applyControl('', 'clear') also triggers deleteCycleConversations when deleteCompletedConversations !== false
      deletedRequests.length = 0;
      const toClear = liveStore.createCycle({
        title: 'Manual clear conv deletion',
        repo,
        plan: 'Clear me',
        executorModel: 'gemini-4-hydrogen-high',
      });
      liveStore.beginRound(toClear.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
      liveStore.setConversationId(toClear.id, 'conv_manual_clear_1', 1);
      liveStore.finishRound(toClear.id, 1, { status: 'stopped', error: 'Stopped' });
      const ctrlRes = liveExecutor.applyControl('', 'clear');
      assert.equal(ctrlRes.ok, true);
      assert.equal(ctrlRes.removed, 1);
      // Wait briefly for fire-and-forget deleteCycleConversations in applyControl('clear')
      for (let i = 0; i < 20 && !deletedRequests.includes('conv_manual_clear_1'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(deletedRequests.includes('conv_manual_clear_1'));
    } finally {
      await liveExecutor.shutdown();
      await new Promise((r) => mockLs.close(r));
    }
  } finally {
    if (prevAct === undefined) delete process.env.AGY_TOOLKIT_ACTIVITY_LOG;
    else process.env.AGY_TOOLKIT_ACTIVITY_LOG = prevAct;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('36. discoverAntigravityProjects skips tmpDir when homeDir is outside tmpDir, and listAllowedReposInfo handles git variants with 1 git call', async () => {
  const tmp = makeTempDir('orch-repo-speed-');
  try {
    // 1. discoverAntigravityProjects excludes temp projects when homeDir is outside tmpDir
    const fakeHome = path.join(tmp, 'home');
    const fakeTmp = path.join(tmp, 'temp-root');
    const projDir = path.join(fakeHome, '.gemini', 'config', 'projects');
    const realRepo = path.join(tmp, 'real-repo');
    const tempScrap = path.join(fakeTmp, 'tmp.scrap123');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(path.join(realRepo, '.git'), { recursive: true });
    fs.mkdirSync(tempScrap, { recursive: true });

    const toUri = (p) => new URL(`file:///${p.replace(/\\/g, '/').replace(/^\/?/, '')}`).href;
    fs.writeFileSync(
      path.join(projDir, 'real.json'),
      JSON.stringify({ id: 'p_real', name: 'real', projectResources: { resources: [{ folderUri: toUri(realRepo) }] } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(projDir, 'scrap.json'),
      JSON.stringify({ id: 'p_tmp', name: 'scrap', projectResources: { resources: [{ folderUri: toUri(tempScrap) }] } }),
      'utf8',
    );

    const discovered = discoverAntigravityProjects(fakeHome, fakeTmp).map((p) => p.toLowerCase());
    assert.deepEqual(discovered, [realRepo.toLowerCase()]);

    // Empty tmpDir string must not fall back to process.cwd() and exclude real repos
    const discoveredEmptyTmp = discoverAntigravityProjects(fakeHome, '').map((p) => p.toLowerCase());
    assert.ok(discoveredEmptyTmp.includes(realRepo.toLowerCase()));

    // 2. listAllowedReposInfo handles non-git, clean, dirty, detached HEAD, monorepo subdir, and missing dirs
    const nonGit = path.join(tmp, 'plain-dir');
    const cleanRepo = path.join(tmp, 'clean-repo');
    const subPkg = path.join(cleanRepo, 'packages', 'subpkg');
    const dirtyRepo = path.join(tmp, 'dirty-repo');
    const detachedRepo = path.join(tmp, 'detached-repo');
    const missingDir = path.join(tmp, 'does-not-exist');
    fs.mkdirSync(nonGit, { recursive: true });
    fs.mkdirSync(cleanRepo, { recursive: true });
    fs.mkdirSync(dirtyRepo, { recursive: true });
    fs.mkdirSync(detachedRepo, { recursive: true });
    initGitRepo(cleanRepo);
    fs.mkdirSync(subPkg, { recursive: true });
    initGitRepo(dirtyRepo);
    initGitRepo(detachedRepo);

    fs.writeFileSync(path.join(dirtyRepo, 'untracked.txt'), 'dirty\n', 'utf8');
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: detachedRepo, windowsHide: true });

    const info = await listAllowedReposInfo([nonGit, cleanRepo, subPkg, dirtyRepo, detachedRepo, missingDir]);
    assert.equal(info.length, 5);
    assert.deepEqual(
      info.map((r) => ({ name: r.name, isGit: r.isGit, dirtyCount: r.dirtyCount })),
      [
        { name: 'plain-dir', isGit: false, dirtyCount: 0 },
        { name: 'clean-repo', isGit: true, dirtyCount: 1 },
        { name: 'subpkg', isGit: true, dirtyCount: 1 },
        { name: 'dirty-repo', isGit: true, dirtyCount: 2 },
        { name: 'detached-repo', isGit: true, dirtyCount: 1 },
      ],
    );
    assert.equal(info[0].branch, null);
    assert.ok(info[1].branch);
    assert.equal(info[2].branch, info[1].branch);
    assert.equal(info[4].branch, 'HEAD');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('37. fileCfg.allowedRepos filters os.tmpdir() when homeDir is outside tmpDir, and CLI restart --force checks executing cycles', async () => {
  const tmp = makeTempDir('orch-tmp-filter-');
  const prevCfg = process.env.AGY_ORCHESTRATOR_CONFIG;
  const prevData = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  try {
    const tmpRepo = path.join(tmp, 'scratch-repo');
    fs.mkdirSync(tmpRepo, { recursive: true });
    initGitRepo(tmpRepo);

    // Use a non-tmp homeDir (mock path outside os.tmpdir) alongside persisted tmpRepo in config.json
    const nonTmpBase = path.parse(os.tmpdir()).root;
    const fakeNonTmpHome = path.join(nonTmpBase, 'nonexistent-agy-home-test-' + process.pid);
    const cfgPath = path.join(tmp, 'persisted-config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        allowedRepos: [tmpRepo],
        dynamicDiscovery: false,
      }),
      'utf8',
    );
    process.env.AGY_ORCHESTRATOR_CONFIG = cfgPath;

    // 1. Persisted os.tmpdir() repo is filtered out when dynamicDiscovery is false and homeDir is outside tmpDir
    const staticCfg = loadConfig({ homeDir: fakeNonTmpHome });
    assert.deepEqual(staticCfg.allowedRepos, []);
    assert.deepEqual(resolveLiveAllowedRepos(staticCfg), []);

    // 2. Dynamic discovery path also filters persisted os.tmpdir() seed
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        allowedRepos: [tmpRepo],
        dynamicDiscovery: true,
      }),
      'utf8',
    );
    const dynCfg = loadConfig({ homeDir: fakeNonTmpHome });
    assert.ok(!dynCfg.allowedRepos.some((p) => p.toLowerCase() === tmpRepo.toLowerCase()));

    // 3. Explicit allowedRepos override remains hermetic and keeps os.tmpdir() repos
    const explicitCfg = loadConfig({ allowedRepos: [tmpRepo], homeDir: fakeNonTmpHome });
    assert.equal(explicitCfg.explicitAllowedRepos, true);
    assert.equal(explicitCfg.allowedRepos.length, 1);

    // 4. parseArgs supports restart --force
    const parsedRestart = parseArgs(['node', 'cli.mjs', 'restart', '--force', '--port', '4911']);
    assert.equal(parsedRestart.cmd, 'restart');
    assert.equal(parsedRestart.opts.force, true);
    assert.equal(parsedRestart.opts.port, 4911);

    // 5. runRestart refuses when executing cycles exist unless --force is passed
    const dataDir = path.join(tmp, 'restart-data');
    process.env.AGY_ORCHESTRATOR_DATA_DIR = dataDir;
    const store = new OrchestratorStore(dataDir);
    const cyc = store.createCycle({ title: 'Active work', repo: tmpRepo, plan: 'Work', executorModel: 'gemini-4-hydrogen-high' });
    store.beginRound(cyc.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });

    await assert.rejects(
      () => runRestart({ port: 0 }, { serveFn: async () => 'served' }),
      /Refusing to restart while executing cycle/,
    );

    let servedOpts = null;
    const forced = await runRestart(
      { force: true, port: 4911 },
      {
        serveFn: async (o) => {
          servedOpts = o;
          return 'served';
        },
      },
    );
    assert.equal(forced, 'served');
    assert.equal(servedOpts.force, true);
    assert.equal(servedOpts.port, 4911);

    // 6. runRestart validates config before killing a live PID, then cleanly stops live PID and clears server.json
    const dummyChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      assert.ok(dummyChild.pid > 0 && isPidAlive(dummyChild.pid));
      writeJsonAtomic(store.serverPath, {
        pid: dummyChild.pid,
        host: '127.0.0.1',
        port: 4911,
      });

      // Invalid port fails fast before touching the live PID
      await assert.rejects(
        () => runRestart({ force: true, port: 99999 }, { serveFn: async () => 'served' }),
        /Invalid port/,
      );
      assert.equal(isPidAlive(dummyChild.pid), true);
      assert.equal(fs.existsSync(store.serverPath), true);

      let restartServed = false;
      await runRestart(
        { force: true, port: 4911 },
        {
          serveFn: async () => {
            restartServed = true;
            return 'served';
          },
        },
      );
      assert.equal(restartServed, true);
      assert.equal(isPidAlive(dummyChild.pid), false);
      assert.equal(fs.existsSync(store.serverPath), false);
    } finally {
      try {
        dummyChild.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
  } finally {
    if (prevCfg === undefined) delete process.env.AGY_ORCHESTRATOR_CONFIG;
    else process.env.AGY_ORCHESTRATOR_CONFIG = prevCfg;
    if (prevData === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = prevData;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('38. 10-minute OAuth refresh grace idempotency (concurrent + multi-hop) and live MCP telemetry + mcp_activity emission', async () => {
  assert.ok(DEFAULT_REFRESH_GRACE_MS >= 10 * 60 * 1000, 'DEFAULT_REFRESH_GRACE_MS must be >= 10 minutes');

  const tmp = makeTempDir('orch-cycle1-oauth-mcp-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  initGitRepo(repo);

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: false,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
    sseKeepaliveMs: 60,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, oauth, bridgeEvents, getMcpTelemetry } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    assert.equal(oauth.refreshGraceMs, 10 * 60 * 1000);

    // 1. Register & authorize client
    const redirectUri = 'https://gemini.google.com/oauth/cb';
    const reg = oauth.registerClient({ client_name: 'Gemini Multi-Tab', redirect_uris: [redirectUri] });
    const verifier = 'v'.repeat(40);
    const challenge = sha256Base64url(verifier);
    const page = oauth.renderAuthorizePage(
      new URLSearchParams({
        response_type: 'code',
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    );
    const csrf = page.html.match(/name="csrf"\s+value="([^"]+)"/)[1];
    const approved = oauth.handleAuthorizePost(
      new URLSearchParams({
        csrf,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        response_type: 'code',
        pairing_code: oauth.pairingCode,
      }),
    );
    const code = new URL(approved.redirect).searchParams.get('code');

    const initTokRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      }),
    });
    assert.equal(initTokRes.status, 200);
    const tok1 = await initTokRes.json();

    // 2. 3 concurrent refreshes with rt1 converge cleanly on rt2 without revoking family
    const concurrentRes = await Promise.all(
      [0, 1, 2].map(() =>
        fetch(`${base}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: reg.client_id,
            refresh_token: tok1.refresh_token,
          }),
        }),
      ),
    );
    const concurrentJson = await Promise.all(concurrentRes.map((r) => r.json()));
    for (const r of concurrentRes) assert.equal(r.status, 200);
    const rt2 = concurrentJson[0].refresh_token;
    assert.notEqual(rt2, tok1.refresh_token);
    assert.equal(concurrentJson[1].refresh_token, rt2);
    assert.equal(concurrentJson[2].refresh_token, rt2);

    // 3. Multi-hop rotation within 10-min grace: rt2 -> rt3, then delayed tab refreshing with rt1 receives rt3!
    const hop2Res = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: reg.client_id,
        refresh_token: rt2,
      }),
    });
    assert.equal(hop2Res.status, 200);
    const tok3 = await hop2Res.json();
    assert.notEqual(tok3.refresh_token, rt2);

    const lateTabRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: reg.client_id,
        refresh_token: tok1.refresh_token,
      }),
    });
    assert.equal(lateTabRes.status, 200);
    const lateTabJson = await lateTabRes.json();
    assert.equal(lateTabJson.refresh_token, tok3.refresh_token);
    const bearer = lateTabJson.access_token;

    // 4. Initial MCP telemetry is cold
    const coldTel = getMcpTelemetry();
    assert.equal(coldTel.lastMcpActivityAt, null);
    assert.equal(coldTel.lastMcpMethod, null);
    assert.equal(coldTel.lastMcpToolName, null);
    assert.equal(coldTel.totalMcpCalls, 0);
    assert.equal(coldTel.activeSseStreams, 0);
    assert.equal(coldTel.connectorWarm, false);

    // 5. POST /mcp initialize, tools/list, tools/call updates telemetry and emits mcp_activity events
    const mcpPost = (body, sid = null) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearer}`,
          ...(sid ? { 'Mcp-Session-Id': sid } : {}),
        },
        body: JSON.stringify(body),
      });

    const initMcp = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    assert.equal(initMcp.status, 200);
    const sid = initMcp.headers.get('mcp-session-id');

    const listTools = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, sid);
    assert.equal(listTools.status, 200);

    const callRepos = await mcpPost(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_repos', arguments: {} } },
      sid,
    );
    assert.equal(callRepos.status, 200);

    const warmTel = getMcpTelemetry();
    assert.ok(warmTel.lastMcpActivityAt);
    assert.equal(warmTel.lastMcpMethod, 'tools/call');
    assert.equal(warmTel.lastMcpToolName, 'list_repos');
    assert.equal(warmTel.totalMcpCalls, 3);
    assert.equal(warmTel.connectorWarm, true);

    const mcpEvents = bridgeEvents.getRecent(20).filter((e) => e.type === 'mcp_activity');
    assert.equal(mcpEvents.length, 3);
    assert.deepEqual(
      mcpEvents.map((e) => ({ method: e.data.method, toolName: e.data.toolName })),
      [
        { method: 'initialize', toolName: null },
        { method: 'tools/list', toolName: null },
        { method: 'tools/call', toolName: 'list_repos' },
      ],
    );

    // 6. GET /mcp SSE stream increments activeSseStreams and exposes warm status via /bridge/status
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base}/mcp`, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${bearer}`,
        'Mcp-Session-Id': sid,
      },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    await reader.read(); // read initial : keepalive

    const statusJson = await (
      await fetch(`${base}/bridge/status`, {
        headers: { 'X-Agy-Bridge-Client': 'agy-tauri-app' },
      })
    ).json();
    assert.equal(statusJson.mcpTelemetry.activeSseStreams, 1);
    assert.equal(statusJson.mcpTelemetry.connectorWarm, true);
    assert.equal(statusJson.mcpTelemetry.lastMcpToolName, 'list_repos');
    assert.equal(statusJson.mcpTelemetry.totalMcpCalls, 3);

    sseAbort.abort();
    await reader.cancel().catch(() => {});
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('readLsBridge falls back to live primary ~/.gemini/antigravity/daemon/hub_*.json when default ls-bridge.json is missing or dead while preserving custom dataDir behavior', () => {
  const tmp = makeTempDir('orch-daemon-fallback-');
  const prevDataDir = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  try {
    const defaultDataDir = path.join(tmp, 'default-data');
    const customDataDir = path.join(tmp, 'custom-data');
    const fakeHome = path.join(tmp, 'home');
    const daemonDir = path.join(fakeHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(defaultDataDir, { recursive: true });
    fs.mkdirSync(customDataDir, { recursive: true });
    fs.mkdirSync(daemonDir, { recursive: true });
    process.env.AGY_ORCHESTRATOR_DATA_DIR = defaultDataDir;

    // 1. Custom dataDir still returns dead-PID bridge unchanged (exact existing contract)
    fs.writeFileSync(
      getLsBridgePath(customDataDir),
      JSON.stringify({
        lsAddress: '127.0.0.1:51234',
        csrfToken: 'custom_dead_pid_tok',
        projectId: 'proj_custom',
        pid: 9999999,
        updatedAt: '2026-12-25T10:00:00Z',
      }),
      'utf8',
    );
    const customRes = readLsBridge(customDataDir, { homeDir: fakeHome });
    assert.equal(customRes?.lsAddress, '127.0.0.1:51234');
    assert.equal(customRes?.csrfToken, 'custom_dead_pid_tok');

    // 2. Write dead daemon hub + alive daemon hub (using process.pid) in fakeHome
    fs.writeFileSync(
      path.join(daemonDir, 'hub_55001.json'),
      JSON.stringify({ pid: 9999998, httpPort: 55001, csrfToken: 'dead_daemon_tok' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(daemonDir, 'hub_64612.json'),
      JSON.stringify({ pid: process.pid, httpPort: 64612, csrfToken: 'live_primary_tok' }),
      'utf8',
    );

    // 3. Default dataDir with missing ls-bridge.json falls back to live daemon hub
    const missingRes = readLsBridge(defaultDataDir, { homeDir: fakeHome });
    assert.equal(missingRes?.lsAddress, '127.0.0.1:64612');
    assert.equal(missingRes?.csrfToken, 'live_primary_tok');
    assert.equal(missingRes?.pid, process.pid);

    // 4. Default dataDir with dead-PID ls-bridge.json also falls back to live daemon hub
    fs.writeFileSync(
      getLsBridgePath(defaultDataDir),
      JSON.stringify({
        lsAddress: '127.0.0.1:4400',
        csrfToken: 'stale_cli_tok',
        projectId: '',
        pid: 9999997,
        updatedAt: '2026-12-25T10:00:00Z',
      }),
      'utf8',
    );
    const deadDefaultRes = readLsBridge(defaultDataDir, { homeDir: fakeHome });
    assert.equal(deadDefaultRes?.lsAddress, '127.0.0.1:64612');
    assert.equal(deadDefaultRes?.csrfToken, 'live_primary_tok');

    // 5. Default dataDir with alive-PID ls-bridge.json returns ls-bridge.json directly
    fs.writeFileSync(
      getLsBridgePath(defaultDataDir),
      JSON.stringify({
        lsAddress: '127.0.0.1:61234',
        csrfToken: 'live_bridge_tok',
        projectId: 'proj_live',
        pid: process.pid,
        updatedAt: '2026-12-25T11:00:00Z',
      }),
      'utf8',
    );
    const aliveDefaultRes = readLsBridge(defaultDataDir, { homeDir: fakeHome });
    assert.equal(aliveDefaultRes?.lsAddress, '127.0.0.1:61234');
    assert.equal(aliveDefaultRes?.csrfToken, 'live_bridge_tok');

    // 6. Default dataDir with PID-less ls-bridge.json pointing at a dead hub_<port>.json falls back to live daemon hub
    fs.writeFileSync(
      getLsBridgePath(defaultDataDir),
      JSON.stringify({
        lsAddress: '127.0.0.1:55001',
        csrfToken: 'dead_pidless_tok',
        projectId: '',
        updatedAt: '2026-12-25T10:00:00Z',
      }),
      'utf8',
    );
    const pidlessFallback = readLsBridge(defaultDataDir, { homeDir: fakeHome });
    assert.equal(pidlessFallback?.lsAddress, '127.0.0.1:64612');
    assert.equal(pidlessFallback?.csrfToken, 'live_primary_tok');
  } finally {
    if (prevDataDir === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = prevDataDir;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('publicTunnel telemetry in /bridge/status, bridge_hello, heartbeat, and instanceId+pid in /health and /bridge/status', async () => {
  const tmp = makeTempDir('orch-tunnel-telemetry-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  let failTunnel = false;
  const mockTunnel = http.createServer((req, res) => {
    if (failTunnel) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'tunnel_down' }));
      return;
    }
    if (req.url === '/.well-known/oauth-authorization-server' || req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockTunnel.listen(0, '127.0.0.1', r));
  const publicUrl = `http://127.0.0.1:${mockTunnel.address().port}`;

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    publicUrl,
    selfKeepaliveMs: 50,
    bridgeHeartbeatMs: 60,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, instanceId } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. /health exposes instanceId and pid
    const healthJson = await (await fetch(`${base}/health`)).json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.instanceId, instanceId);
    assert.equal(healthJson.pid, process.pid);

    // Wait for >= 1 healthy keepalive check
    await new Promise((r) => setTimeout(r, 120));
    const statusHealthy = await (
      await fetch(`${base}/bridge/status`, {
        headers: { 'X-Agy-Bridge-Client': 'agy-tauri-app' },
      })
    ).json();
    assert.equal(statusHealthy.server.instanceId, instanceId);
    assert.equal(statusHealthy.server.pid, process.pid);
    assert.equal(statusHealthy.publicTunnel.configured, true);
    assert.equal(statusHealthy.publicTunnel.publicUrl, publicUrl);
    assert.equal(statusHealthy.publicTunnel.healthy, true);
    assert.equal(statusHealthy.publicTunnel.consecutiveFailures, 0);
    assert.ok(statusHealthy.publicTunnel.lastCheckedAt);

    // 2. Simulate Tailscale Funnel outage -> healthy flips false and consecutiveFailures increments
    failTunnel = true;
    await new Promise((r) => setTimeout(r, 160));
    const statusDown = await (
      await fetch(`${base}/bridge/status`, {
        headers: { 'X-Agy-Bridge-Client': 'agy-tauri-app' },
      })
    ).json();
    assert.equal(statusDown.publicTunnel.configured, true);
    assert.equal(statusDown.publicTunnel.healthy, false);
    assert.ok(statusDown.publicTunnel.consecutiveFailures >= 1);

    // 3. bridge_hello and heartbeat SSE frames include publicTunnel telemetry
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base}/bridge/events?stream=1`, {
      headers: {
        Accept: 'text/event-stream',
        'X-Agy-Bridge-Client': 'agy-tauri-app',
      },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && (!buf.includes('event: bridge_hello') || !buf.includes('event: heartbeat'))) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    sseAbort.abort();
    await reader.cancel().catch(() => {});

    assert.ok(buf.includes('event: bridge_hello'));
    assert.ok(buf.includes('event: heartbeat'));
    assert.ok(buf.includes('"publicTunnel"'));
    assert.ok(buf.includes('"healthy":false'));
  } finally {
    executor.shutdown();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    mockTunnel.closeAllConnections?.();
    await new Promise((r) => mockTunnel.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('Phase 3: multi-process OrchestratorStore read-merge-write preserves concurrent cycles and respects deletions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-p3-merge-'));
  const dataDir = path.join(tmp, 'data');
  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  try {
    const storeA = new OrchestratorStore(dataDir);
    const storeB = new OrchestratorStore(dataDir);

    // 1. Both stores concurrently create distinct cycles without reloading first
    const cycA = storeA.createCycle({
      title: 'Cycle A',
      repo: repoA,
      plan: 'Implement A',
      executorModel: 'gemini-hydrogen-high',
    });
    const cycB = storeB.createCycle({
      title: 'Cycle B',
      repo: repoB,
      plan: 'Implement B',
      executorModel: 'gemini-4-neon-high',
    });

    // Both cycles must be preserved on disk and in storeB after storeB's write
    assert.ok(storeB.getCycle(cycA.id), 'storeB must preserve cycA created by storeA');
    assert.ok(storeB.getCycle(cycB.id), 'storeB must contain its own cycB');

    // 2. Interleaved round updates from both stores
    storeA.beginRound(cycA.id, { kind: 'implement', prompt: 'run A', model: cycA.executorModel });
    await new Promise((r) => setTimeout(r, 15));
    storeB.beginRound(cycB.id, { kind: 'implement', prompt: 'run B', model: cycB.executorModel });
    storeB.pushLiveStep(cycB.id, 1, 'Reading target files', { forceFlush: true });
    await new Promise((r) => setTimeout(r, 15));
    storeA.finishRound(cycA.id, 1, {
      status: 'completed',
      response: 'Done A',
      diffStat: '1 file changed, 10 insertions(+)',
    });

    // Fresh store & both existing stores see BOTH latest states
    const freshStore = new OrchestratorStore(dataDir);
    assert.equal(freshStore.getCycle(cycA.id)?.status, 'awaiting_review');
    assert.equal(freshStore.getCycle(cycB.id)?.status, 'executing');
    assert.equal(freshStore.getCycle(cycB.id)?.rounds?.[0]?.totalSteps, 1);

    // Default getCycle(id) (fresh=true) picks up cycB in storeA and cycA's awaiting_review in storeB
    assert.equal(storeA.getCycle(cycB.id)?.status, 'executing');
    assert.equal(storeB.getCycle(cycA.id)?.status, 'awaiting_review');

    // 3. storeA approves and cleans cycA; storeB subsequently persists an update to cycB -> cycA must NOT resurrect
    storeA.recordReview(cycA.id, { verdict: 'approved', summary: 'Approved.' });
    const pruned = storeA.pruneCompletedCycles({ policy: 'immediate', approvedCycleId: cycA.id });
    assert.equal(pruned.removed, 1);
    assert.equal(storeA.getCycle(cycA.id), null);

    // storeB still has cycA in its stale in-memory array before persisting cycB
    storeB.pushLiveStep(cycB.id, 1, 'Running verification', { forceFlush: true });
    assert.equal(storeB.getCycle(cycA.id), null, 'cleaned cycA must not be resurrected by storeB persist');
    assert.equal(storeB.getCycle(cycB.id)?.rounds?.[0]?.totalSteps, 2);

    const verifyDisk = new OrchestratorStore(dataDir);
    assert.equal(verifyDisk.getCycle(cycA.id), null);
    assert.equal(verifyDisk.getCycle(cycB.id)?.rounds?.[0]?.totalSteps, 2);
    assert.ok(verifyDisk.state.cleanedTotal >= 1);
    assert.ok(verifyDisk.listCleanedHistory(10).some((h) => h.id === cycA.id));

    // 4. Same-millisecond lifecycle progression: reviewed/terminal copy on disk must beat unreviewed inMemory copy even when preferMemoryOnTie=true
    const sameTs = '2026-12-26T05:00:00.000Z';
    const memStale = {
      version: 1,
      updatedAt: sameTs,
      cycles: [
        {
          id: 'cyc_samems_1',
          status: 'awaiting_review',
          createdAt: sameTs,
          updatedAt: sameTs,
          rounds: [{ iteration: 1, totalSteps: 3, liveSteps: ['a', 'b', 'c'], finishedAt: sameTs, review: null }],
        },
      ],
      cleanedTotal: 0,
      cleanedHistory: [],
    };
    const diskReviewed = {
      version: 1,
      updatedAt: sameTs,
      cycles: [
        {
          id: 'cyc_samems_1',
          status: 'approved',
          createdAt: sameTs,
          updatedAt: sameTs,
          rounds: [
            {
              iteration: 1,
              totalSteps: 3,
              liveSteps: ['a', 'b', 'c'],
              finishedAt: sameTs,
              review: { verdict: 'approved', summary: 'Approved.', reviewedAt: sameTs },
            },
          ],
        },
      ],
      cleanedTotal: 0,
      cleanedHistory: [],
    };
    const mergedSameMs = storeA._mergeStates(memStale, diskReviewed, { preferMemoryOnTie: true });
    assert.equal(mergedSameMs.cycles[0].status, 'approved');
    assert.equal(mergedSameMs.cycles[0].rounds[0].review?.verdict, 'approved');

    // 5. Cross-process clearTerminalCycles reloads from disk first so Process B clears terminal cycles written by Process A
    const cycC = storeA.createCycle({
      title: 'Cycle C',
      repo: repoA,
      plan: 'Implement C',
      executorModel: 'gemini-hydrogen-high',
    });
    storeA.setCycleStatus(cycC.id, 'failed');
    const cleared = storeB.clearTerminalCycles({ reason: 'manual' });
    assert.equal(cleared.removed, 1);
    assert.equal(new OrchestratorStore(dataDir).getCycle(cycC.id), null);

    // 6. Transient Windows EBUSY / torn-read contention during _persist() retries and preserves concurrent disk writes
    const cycD = storeA.createCycle({
      title: 'Cycle D',
      repo: repoA,
      plan: 'Written concurrently by Process A',
      executorModel: 'gemini-hydrogen-high',
    });
    const origReadFileSync = fs.readFileSync;
    let transientFailures = 0;
    fs.readFileSync = function patchedRead(target, ...rest) {
      if (target === storeB.statePath && transientFailures < 2) {
        transientFailures += 1;
        if (transientFailures === 1) {
          const e = new Error('resource busy');
          e.code = 'EBUSY';
          throw e;
        }
        return '{truncated json';
      }
      return origReadFileSync.call(this, target, ...rest);
    };
    try {
      const cycE = storeB.createCycle({
        title: 'Cycle E',
        repo: repoB,
        plan: 'Written by Process B during transient contention',
        executorModel: 'gemini-hydrogen-high',
      });
      assert.equal(transientFailures, 2);
      const afterContention = new OrchestratorStore(dataDir);
      assert.ok(afterContention.getCycle(cycD.id), 'Process A cycle must survive transient EBUSY/torn read during Process B _persist');
      assert.ok(afterContention.getCycle(cycE.id), 'Process B cycle must also be persisted');
    } finally {
      fs.readFileSync = origReadFileSync;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('Phase 3: compact submit_review optional summary + verdict aliases and sync-aware remote push prompt wrapper', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-p3-mcp-'));
  const dataDir = path.join(tmp, 'data');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });

  try {
    // 1. Schema check: submit_review requires only cycle_id and verdict
    const submitTool = TOOLS.find((t) => t.name === 'submit_review');
    assert.ok(submitTool);
    assert.deepEqual(submitTool.inputSchema.required, ['cycle_id', 'verdict']);

    // Pure alias & default helpers
    assert.equal(normalizeReviewVerdict('OK'), 'approved');
    assert.equal(normalizeReviewVerdict('pass'), 'approved');
    assert.equal(normalizeReviewVerdict('Approve'), 'approved');
    assert.equal(normalizeReviewVerdict('fix'), 'changes_requested');
    assert.equal(normalizeReviewVerdict('CHANGES'), 'changes_requested');
    assert.equal(normalizeReviewVerdict('reject'), 'rejected');
    assert.equal(normalizeReviewVerdict('constructor'), 'constructor');
    assert.equal(normalizeReviewVerdict('toString'), 'tostring');
    assert.equal(defaultReviewSummary('approved'), 'Approved.');
    assert.equal(defaultReviewSummary('changes_requested'), 'Changes requested.');
    assert.equal(defaultReviewSummary('rejected'), 'Rejected.');

    const config = loadConfig({
      allowedRepos: [repo],
      autoCleanPolicy: 'manual',
      autoCleanCompleted: false,
      ignoreConfigFile: true,
      ignoreLsBridge: true,
    });
    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config });
    const mcp = createMcpDispatcher({ config, store, executor });

    const makeReadyCycle = (title) => {
      const c = store.createCycle({
        title,
        repo,
        plan: 'Test plan',
        executorModel: 'gemini-hydrogen-high',
      });
      store.beginRound(c.id, { kind: 'implement', prompt: 'p', model: c.executorModel });
      store.finishRound(c.id, 1, { status: 'completed', response: 'ok' });
      return c;
    };

    // Alias "ok" without summary -> approved + "Approved."
    const c1 = makeReadyCycle('Alias OK');
    const r1 = await mcp.callTool('submit_review', { cycle_id: c1.id, verdict: 'ok' });
    assert.notEqual(r1.isError, true);
    assert.equal(r1.structuredContent.status, 'approved');
    assert.equal(store.getCycle(c1.id).rounds[0].review.verdict, 'approved');
    assert.equal(store.getCycle(c1.id).rounds[0].review.summary, 'Approved.');

    // Alias "PASS" with whitespace summary -> approved + "Approved."
    const c2 = makeReadyCycle('Alias PASS');
    const r2 = await mcp.callTool('submit_review', { cycle_id: c2.id, verdict: 'PASS', summary: '   ' });
    assert.notEqual(r2.isError, true);
    assert.equal(store.getCycle(c2.id).rounds[0].review.summary, 'Approved.');

    // Alias "fix" without summary (auto_fix=false) -> changes_requested + "Changes requested."
    const c3 = makeReadyCycle('Alias FIX');
    const r3 = await mcp.callTool('submit_review', {
      cycle_id: c3.id,
      verdict: 'fix',
      feedback: 'Fix edge case',
      auto_fix: false,
    });
    assert.notEqual(r3.isError, true);
    assert.equal(r3.structuredContent.status, 'changes_requested');
    assert.equal(store.getCycle(c3.id).rounds[0].review.verdict, 'changes_requested');
    assert.equal(store.getCycle(c3.id).rounds[0].review.summary, 'Changes requested.');

    // Alias "reject" without summary -> rejected + "Rejected." (status stopped)
    const c4 = makeReadyCycle('Alias REJECT');
    const r4 = await mcp.callTool('submit_review', { cycle_id: c4.id, verdict: 'REJECT' });
    assert.notEqual(r4.isError, true);
    assert.equal(r4.structuredContent.status, 'stopped');
    assert.equal(store.getCycle(c4.id).rounds[0].review.verdict, 'rejected');
    assert.equal(store.getCycle(c4.id).rounds[0].review.summary, 'Rejected.');

    // 2. Sync-aware prompt wrapper omits "Do NOT push to remote." ONLY on explicit remote push plans
    const normalCycle = {
      title: 'Add helper',
      repo,
      repoName: 'repo',
      executorModel: 'gemini-hydrogen-high',
      plan: 'Implement helper and run tests.',
      acceptanceCriteria: [],
      rounds: [],
    };
    assert.equal(planInstructsRemotePush(normalCycle), false);
    assert.match(buildImplementPrompt(normalCycle, { enableRepoBrain: false, enablePreFlightPack: false }), /Do NOT push to remote\./);

    const negatedCycle = {
      ...normalCycle,
      title: 'Local commit only',
      plan: 'Commit locally. Do NOT push to remote origin/main.',
    };
    assert.equal(planInstructsRemotePush(negatedCycle), false);
    assert.match(buildImplementPrompt(negatedCycle, { enableRepoBrain: false, enablePreFlightPack: false }), /Do NOT push to remote\./);

    for (const negatedPlan of [
      'Do NOT commit or push to remote.',
      'Do NOT run git commit or git push.',
      'Avoid committing and pushing changes to origin/main.',
      'Do NOT touch desktop/ui/app.js or push to remote.',
      'Never modify src/store.mjs or git push to origin/main.',
    ]) {
      const cNeg = { ...normalCycle, plan: negatedPlan };
      assert.equal(planInstructsRemotePush(cNeg), false, `Expected negated plan to keep guardrail: ${negatedPlan}`);
      assert.match(buildImplementPrompt(cNeg, { enableRepoBrain: false, enablePreFlightPack: false }), /Do NOT push to remote\./);
    }

    const mixedSentencePush = {
      ...normalCycle,
      plan: 'Do not touch desktop/ui. Commit and push changes to origin/main.',
    };
    assert.equal(planInstructsRemotePush(mixedSentencePush), true);

    const pushCycle = {
      ...normalCycle,
      title: 'Sync and push to origin/main',
      plan: 'Commit changes and git push origin main.',
    };
    assert.equal(planInstructsRemotePush(pushCycle), true);
    assert.doesNotMatch(
      buildImplementPrompt(pushCycle, { enableRepoBrain: false, enablePreFlightPack: false }),
      /Do NOT push to remote\./,
    );
    assert.doesNotMatch(
      buildFixPrompt(pushCycle, { verdict: 'changes_requested', summary: 'Fix', feedback: 'Retry push' }, false, {
        enableRepoBrain: false,
        enablePreFlightPack: false,
      }),
      /Do NOT push to remote\./,
    );

    executor.shutdown();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('Phase 3: /bridge/status enriched metrics, /bridge/cycle-diff, and /bridge/cycle-artifact realpath sandboxing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-p3-bridge-'));
  const dataDir = path.join(tmp, 'data');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'qa'), { recursive: true });

  // Initialize git repo for live diff fallback check
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'p3@example.com'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Phase3 Test'], { cwd: repo, windowsHide: true });
  fs.writeFileSync(path.join(repo, 'app.txt'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'app.txt'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });
  fs.writeFileSync(path.join(repo, 'app.txt'), 'hello\nworld\n', 'utf8');

  // Create allowed repo PNG + allowed tmpdir WebP
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const webpBytes = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1');
  const repoPng = path.join(repo, 'qa', 'capture.png');
  const tmpWebp = path.join(tmp, 'qa_tmp_shot.webp');
  fs.writeFileSync(repoPng, pngBytes);
  fs.writeFileSync(tmpWebp, webpBytes);

  // Existing real PNG strictly OUTSIDE both `repo` and `os.tmpdir()`
  const outsidePng = path.resolve('extension/icons/icon-128.png');
  assert.ok(fs.existsSync(outsidePng), 'expected extension/icons/icon-128.png to exist outside repo/tmpdir');

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'X-Agy-Bridge-Client': 'agy-tauri-app' };

  try {
    // Pure diffStat summarizer checks
    assert.equal(summarizeDiffStat(' a.mjs | 5 +++--\n 11 files changed, 2516 insertions(+), 336 deletions(-)'), '11 files, +2516 / -336');
    assert.equal(summarizeDiffStat(' 1 file changed, 42 insertions(+)'), '1 file, +42 / -0');
    assert.equal(summarizeDiffStat(''), '');

    const c = store.createCycle({
      title: 'Visual QA Bridge Cycle',
      repo,
      plan: 'Inspect artifacts and diff',
      executorModel: 'gemini-4-neon-high',
    });
    store.beginRound(c.id, { kind: 'implement', prompt: 'run', model: c.executorModel });
    const repoPngUrl = `file:///${repoPng.replace(/\\/g, '/')}`;
    const outsidePngUrl = `file:///${outsidePng.replace(/\\/g, '/')}`;
    const remoteFileUrl = 'file://10.0.0.1/share/evil.png';
    const uncPath = '\\\\10.0.0.1\\share\\evil2.png';
    store.finishRound(c.id, 1, {
      status: 'completed',
      response: `Captured [Repo Shot](${repoPngUrl}), tried forbidden [Outside Icon](${outsidePngUrl}), [Remote](${remoteFileUrl}), and [UNC](${uncPath}).`,
      diffStat: ' app.txt | 1 +\n 1 file changed, 1 insertion(+)',
      diffPreview: '', // intentionally empty to exercise live getGitSnapshot fallback
      gitStatus: '',
      usage: { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 500, combined_total_tokens: 2500 },
      verification: {
        profile: 'desktop_ui',
        enforced: true,
        passed: true,
        filesTouched: true,
        testsRan: true,
        testsAfterLastEdit: true,
        agyVisionRan: false,
        multimodalVisualInspected: true,
        summary: `Tmp capture saved at ${tmpWebp} and forbidden ${outsidePng}`,
      },
    });

    // 1. Pure extractCycleVisualArtifacts admits ONLY repo + tmpdir files (rejecting outsidePng)
    const extracted = extractCycleVisualArtifacts(store.getCycle(c.id));
    assert.equal(extracted.length, 2);
    assert.equal(extracted[0].index, 0);
    assert.equal(extracted[0].fileName, 'capture.png');
    assert.equal(extracted[0].label, 'Repo Shot');
    assert.equal(extracted[1].index, 1);
    assert.equal(extracted[1].fileName, 'qa_tmp_shot.webp');
    assert.equal('realPath' in extracted[0], false, 'public artifact metadata must not leak raw paths');

    // 2. /bridge/status exposes diffStatShort, durationMs, combinedTotalTokens, and visualArtifacts
    const statusJson = await (await fetch(`${base}/bridge/status`, { headers })).json();
    const active = statusJson.activeCycles.find((x) => x.id === c.id);
    assert.ok(active);
    assert.equal(active.diffStatShort, '1 file, +1 / -0');
    assert.equal(typeof active.durationMs, 'number');
    assert.equal(active.combinedTotalTokens, 2500);
    assert.equal(active.visualArtifacts.length, 2);
    assert.equal(active.visualArtifacts[0].fileName, 'capture.png');

    // 3. GET /bridge/cycle-diff falls back to live getGitSnapshot when diffPreview is empty
    const diffRes = await fetch(`${base}/bridge/cycle-diff?cycleId=${encodeURIComponent(c.id)}`, { headers });
    assert.equal(diffRes.status, 200);
    const diffJson = await diffRes.json();
    assert.equal(diffJson.ok, true);
    assert.equal(diffJson.cycleId, c.id);
    assert.equal(diffJson.diffStatShort, '1 file, +1 / -0');
    assert.match(diffJson.diffPreview, /\+world/);
    assert.match(diffJson.gitStatus, /app\.txt/);

    // 4. GET /bridge/cycle-artifact streams allowed repo PNG (index=0) and tmpdir WebP (index=1), rejects index=2 & unauth
    const art0 = await fetch(`${base}/bridge/cycle-artifact?cycleId=${encodeURIComponent(c.id)}&index=0`, { headers });
    assert.equal(art0.status, 200);
    assert.equal(art0.headers.get('content-type'), 'image/png');
    assert.equal(art0.headers.get('cache-control'), 'private, max-age=60');
    const buf0 = Buffer.from(await art0.arrayBuffer());
    assert.deepEqual(buf0, pngBytes);

    const art1 = await fetch(`${base}/bridge/cycle-artifact?cycleId=${encodeURIComponent(c.id)}&index=1`, { headers });
    assert.equal(art1.status, 200);
    assert.equal(art1.headers.get('content-type'), 'image/webp');
    const buf1 = Buffer.from(await art1.arrayBuffer());
    assert.deepEqual(buf1, webpBytes);

    // Outside PNG was rejected -> index 2 must return 404
    const art2 = await fetch(`${base}/bridge/cycle-artifact?cycleId=${encodeURIComponent(c.id)}&index=2`, { headers });
    assert.equal(art2.status, 404);

    // Out-of-range index returns 400
    const artBad = await fetch(`${base}/bridge/cycle-artifact?cycleId=${encodeURIComponent(c.id)}&index=9`, { headers });
    assert.equal(artBad.status, 400);

    // Missing bridge client header returns 403
    const artUnauth = await fetch(`${base}/bridge/cycle-artifact?cycleId=${encodeURIComponent(c.id)}&index=0`);
    assert.equal(artUnauth.status, 403);

    // Revoking a non-tmpdir repo from allowedRepos restricts /bridge/status and /bridge/cycle-artifact to tmpdir-only
    const externalRepoDir = path.resolve('extension');
    config.allowedRepos = [repo, externalRepoDir];
    const cExt = store.createCycle({
      title: 'Revocable External Repo Cycle',
      repo: externalRepoDir,
      plan: 'Inspect external repo artifact',
      executorModel: 'gemini-4-neon-high',
    });
    store.beginRound(cExt.id, { kind: 'implement', prompt: 'run', model: cExt.executorModel });
    store.finishRound(cExt.id, 1, {
      status: 'completed',
      response: `Repo icon [Icon](${outsidePngUrl}) and tmp shot ${tmpWebp}`,
      diffStat: '',
      diffPreview: '',
      gitStatus: '',
    });

    const allowedExtStatus = await (await fetch(`${base}/bridge/status`, { headers })).json();
    const allowedExtActive = allowedExtStatus.activeCycles.find((x) => x.id === cExt.id);
    assert.ok(allowedExtActive);
    assert.equal(allowedExtActive.visualArtifacts.length, 2);
    assert.equal(allowedExtActive.visualArtifacts[0].fileName, 'icon-128.png');

    // Now revoke externalRepoDir from allowedRepos
    config.allowedRepos = [repo];
    const revokedStatus = await (await fetch(`${base}/bridge/status`, { headers })).json();
    const revokedActive = revokedStatus.activeCycles.find((x) => x.id === cExt.id);
    assert.ok(revokedActive);
    assert.equal(revokedActive.visualArtifacts.length, 1);
    assert.equal(revokedActive.visualArtifacts[0].fileName, 'qa_tmp_shot.webp');

    const revokedArt0 = await fetch(`${base}/bridge/cycle-artifact?cycleId=${encodeURIComponent(cExt.id)}&index=0`, { headers });
    assert.equal(revokedArt0.status, 200);
    assert.equal(revokedArt0.headers.get('content-type'), 'image/webp');
    assert.deepEqual(Buffer.from(await revokedArt0.arrayBuffer()), webpBytes);

    const revokedArt1 = await fetch(`${base}/bridge/cycle-artifact?cycleId=${encodeURIComponent(cExt.id)}&index=1`, { headers });
    assert.equal(revokedArt1.status, 404);
  } finally {
    executor.shutdown();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('applyControl("continue") handles executing, paused, changes_requested, awaiting_review, failed, stopped, planned, stale executing, and approved', async () => {
  const tmp = makeTempDir('orch-continue-');
  const repo = path.join(tmp, 'repo');
  const repo2 = path.join(tmp, 'repo2');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(repo2, { recursive: true });
  initGitRepo(repo);
  initGitRepo(repo2);
  const mockAgy = writeMockAgyScript(tmp);

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    executionBackend: 'cli',
    agyBin: [process.execPath, mockAgy],
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });

  try {
    // 1. Missing cycle
    const missing = executor.applyControl('cyc_missing', 'continue');
    assert.equal(missing.ok, false);

    // 2. executing + activeRuns -> alreadyRunning: true (and clears pending pause)
    const cExec = store.createCycle({ title: 'Running Continue', repo, plan: 'Fix arithmetic', maxIterations: 3 });
    store.beginRound(cExec.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-neon-high' });
    executor.activeRuns.set(cExec.id, { repo, iteration: 1 });
    executor.pausedCycles.add(cExec.id);
    const resExec = executor.applyControl(cExec.id, 'continue');
    assert.deepEqual(resExec, {
      ok: true,
      action: 'continue',
      cycleId: cExec.id,
      status: 'executing',
      resumedExecution: false,
      needsGeminiWake: false,
      alreadyRunning: true,
    });
    assert.equal(executor.pausedCycles.has(cExec.id), false);
    executor.activeRuns.delete(cExec.id);
    store.finishRound(cExec.id, 1, { status: 'completed', response: 'ok' });

    // 3. awaiting_review -> needsGeminiWake: true
    const resAwaiting = executor.applyControl(cExec.id, 'continue');
    assert.deepEqual(resAwaiting, {
      ok: true,
      action: 'continue',
      cycleId: cExec.id,
      status: 'awaiting_review',
      resumedExecution: false,
      needsGeminiWake: true,
    });

    // 4. paused without pending fix (with rounds -> awaiting_review)
    executor.applyControl(cExec.id, 'pause');
    assert.equal(store.getCycle(cExec.id).status, 'paused');
    const resPausedNoFix = executor.applyControl(cExec.id, 'continue');
    assert.deepEqual(resPausedNoFix, {
      ok: true,
      action: 'continue',
      cycleId: cExec.id,
      status: 'awaiting_review',
      resumedExecution: false,
      needsGeminiWake: true,
    });
    assert.equal(store.getCycle(cExec.id).status, 'awaiting_review');

    // 5. paused without rounds -> planned (use repo2 so cExec is not superseded)
    const cPlanned = store.createCycle({ title: 'Planned Continue', repo: repo2, plan: 'Plan only', maxIterations: 2 });
    assert.equal(executor.applyControl(cPlanned.id, 'continue').status, 'planned');
    executor.applyControl(cPlanned.id, 'pause');
    const resPausedPlanned = executor.applyControl(cPlanned.id, 'continue');
    assert.deepEqual(resPausedPlanned, {
      ok: true,
      action: 'continue',
      cycleId: cPlanned.id,
      status: 'planned',
      resumedExecution: false,
      needsGeminiWake: true,
    });

    // 6. paused with changes_requested review and iteration < maxIterations -> dispatches fix
    store.recordReview(cExec.id, {
      verdict: 'changes_requested',
      summary: 'Coerce numbers',
      feedback: 'Use Number()',
    });
    store.setCycleStatus(cExec.id, 'paused');
    executor.pausedCycles.add(cExec.id);
    const resPausedFix = executor.applyControl(cExec.id, 'continue');
    assert.deepEqual(resPausedFix, {
      ok: true,
      action: 'continue',
      cycleId: cExec.id,
      status: 'executing',
      resumedExecution: true,
      needsGeminiWake: false,
    });
    const afterFix = await executor.waitForCycle(cExec.id, 10);
    assert.equal(afterFix.status, 'awaiting_review');
    assert.equal(afterFix.iteration, 2);

    // 7. changes_requested directly (not paused) -> dispatches fix
    store.recordReview(cExec.id, {
      verdict: 'changes_requested',
      summary: 'One more check',
      feedback: 'Verify again',
    });
    assert.equal(store.getCycle(cExec.id).status, 'changes_requested');
    const resChangesFix = executor.applyControl(cExec.id, 'continue');
    assert.deepEqual(resChangesFix, {
      ok: true,
      action: 'continue',
      cycleId: cExec.id,
      status: 'executing',
      resumedExecution: true,
      needsGeminiWake: false,
    });
    const afterFix2 = await executor.waitForCycle(cExec.id, 10);
    assert.equal(afterFix2.iteration, 3);

    // 8. failed and stopped -> needsGeminiWake: true (never 409)
    store.setCycleStatus(cExec.id, 'failed');
    assert.deepEqual(executor.applyControl(cExec.id, 'continue'), {
      ok: true,
      action: 'continue',
      cycleId: cExec.id,
      status: 'failed',
      resumedExecution: false,
      needsGeminiWake: true,
    });

    store.setCycleStatus(cExec.id, 'stopped');
    assert.deepEqual(executor.applyControl(cExec.id, 'continue'), {
      ok: true,
      action: 'continue',
      cycleId: cExec.id,
      status: 'stopped',
      resumedExecution: false,
      needsGeminiWake: true,
    });

    // 9. stale executing (not in activeRuns) reconciles cleanly
    const cStaleComp = store.createCycle({ title: 'Stale Completed', repo, plan: 'p', maxIterations: 2 });
    store.beginRound(cStaleComp.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-neon-high' });
    store.finishRound(cStaleComp.id, 1, { status: 'completed', response: 'Done' });
    store.setCycleStatus(cStaleComp.id, 'executing');
    assert.deepEqual(executor.applyControl(cStaleComp.id, 'continue'), {
      ok: true,
      action: 'continue',
      cycleId: cStaleComp.id,
      status: 'awaiting_review',
      resumedExecution: false,
      needsGeminiWake: true,
    });

    const cStaleRun = store.createCycle({ title: 'Stale Running', repo: repo2, plan: 'p', maxIterations: 2 });
    store.beginRound(cStaleRun.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-neon-high' });
    assert.equal(executor.activeRuns.has(cStaleRun.id), false);
    assert.deepEqual(executor.applyControl(cStaleRun.id, 'continue'), {
      ok: true,
      action: 'continue',
      cycleId: cStaleRun.id,
      status: 'failed',
      resumedExecution: false,
      needsGeminiWake: true,
    });

    // 10. approved -> ok: false (409 on HTTP)
    store.recordReview(cStaleComp.id, { verdict: 'approved', summary: 'Looks good' });
    assert.deepEqual(executor.applyControl(cStaleComp.id, 'continue'), {
      ok: false,
      error: 'Cycle is already approved',
      status: 'approved',
    });

    // 11. superseded -> ok: false
    const cOlderIdle = store.createCycle({ title: 'Older Idle', repo: repo2, plan: 'Old' });
    const cNewer = store.createCycle({ title: 'Newer Replaces Older', repo: repo2, plan: 'New' });
    assert.equal(store.getCycle(cOlderIdle.id).status, 'superseded');
    assert.equal(store.getCycle(cOlderIdle.id).supersededBy, cNewer.id);
    const contSup = executor.applyControl(cOlderIdle.id, 'continue');
    assert.equal(contSup.ok, false);
    assert.equal(contSup.status, 'superseded');
  } finally {
    await executor.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('OrchestratorStore auto-supersedes idle repo cycles on createCycle and reconciles duplicate non-terminal cycles on load', () => {
  const tmp = makeTempDir('orch-supersede-');
  const repoA = path.join(tmp, 'Prisma');
  const repoB = path.join(tmp, 'Corum');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  initGitRepo(repoA);
  initGitRepo(repoB);

  try {
    const store = new OrchestratorStore(dataDir);
    const p1 = store.createCycle({ title: 'Prisma Phase 1', repo: repoA, plan: 'P1' });
    store.beginRound(p1.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-neon-high' });
    store.finishRound(p1.id, 1, { status: 'completed', response: 'done' });
    assert.equal(store.getCycle(p1.id).status, 'awaiting_review');

    // Different repo is untouched
    const c1 = store.createCycle({ title: 'Corum Phase 1', repo: repoB, plan: 'C1' });
    assert.equal(store.getCycle(p1.id).status, 'awaiting_review');
    assert.equal(store.getCycle(c1.id).status, 'planned');

    // New cycle on repoA supersedes p1
    const p2 = store.createCycle({ title: 'Prisma Phase 2', repo: repoA, plan: 'P2' });
    const p1After = store.getCycle(p1.id);
    assert.equal(p1After.status, 'superseded');
    assert.equal(p1After.supersededBy, p2.id);
    assert.ok(p1After.supersededAt);

    // Executing cycle on repoA is NOT superseded when another cycle is created
    store.beginRound(p2.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-neon-high' });
    const p3 = store.createCycle({ title: 'Prisma Phase 3', repo: repoA, plan: 'P3' });
    assert.equal(store.getCycle(p2.id).status, 'executing');
    assert.equal(store.getCycle(p3.id).status, 'planned');

    // Simulate pre-existing duplicate idle non-terminal cycles on disk (3 Prisma + 2 Corum)
    const now = Date.now();
    const rawState = JSON.parse(fs.readFileSync(store.statePath, 'utf8'));
    rawState.cycles = [
      {
        id: 'cyc_prisma_3',
        title: 'Prisma 3',
        repo: repoA,
        repoName: 'Prisma',
        executorModel: 'gemini-4-neon-high',
        status: 'awaiting_review',
        iteration: 1,
        maxIterations: 2,
        plan: 'p',
        rounds: [],
        createdAt: new Date(now - 10_000).toISOString(),
        updatedAt: new Date(now - 10_000).toISOString(),
      },
      {
        id: 'cyc_prisma_2',
        title: 'Prisma 2',
        repo: repoA,
        repoName: 'Prisma',
        executorModel: 'gemini-4-neon-high',
        status: 'paused',
        iteration: 1,
        maxIterations: 2,
        plan: 'p',
        rounds: [],
        createdAt: new Date(now - 20_000).toISOString(),
        updatedAt: new Date(now - 20_000).toISOString(),
      },
      {
        id: 'cyc_prisma_1',
        title: 'Prisma 1',
        repo: repoA,
        repoName: 'Prisma',
        executorModel: 'gemini-4-neon-high',
        status: 'awaiting_review',
        iteration: 1,
        maxIterations: 2,
        plan: 'p',
        rounds: [],
        createdAt: new Date(now - 30_000).toISOString(),
        updatedAt: new Date(now - 30_000).toISOString(),
      },
      {
        id: 'cyc_corum_2',
        title: 'Corum 2',
        repo: repoB,
        repoName: 'Corum',
        executorModel: 'gemini-4-neon-high',
        status: 'changes_requested',
        iteration: 1,
        maxIterations: 2,
        plan: 'c',
        rounds: [],
        createdAt: new Date(now - 5_000).toISOString(),
        updatedAt: new Date(now - 5_000).toISOString(),
      },
      {
        id: 'cyc_corum_1',
        title: 'Corum 1',
        repo: repoB,
        repoName: 'Corum',
        executorModel: 'gemini-4-neon-high',
        status: 'awaiting_review',
        iteration: 1,
        maxIterations: 2,
        plan: 'c',
        rounds: [],
        createdAt: new Date(now - 15_000).toISOString(),
        updatedAt: new Date(now - 15_000).toISOString(),
      },
    ];
    writeJsonAtomic(store.statePath, rawState);

    // Reloading store retroactively reconciles older idle duplicates to superseded
    const reloaded = new OrchestratorStore(dataDir);
    assert.equal(reloaded.getCycle('cyc_prisma_3').status, 'awaiting_review');
    assert.equal(reloaded.getCycle('cyc_prisma_2').status, 'superseded');
    assert.equal(reloaded.getCycle('cyc_prisma_2').supersededBy, 'cyc_prisma_3');
    assert.equal(reloaded.getCycle('cyc_prisma_1').status, 'superseded');
    assert.equal(reloaded.getCycle('cyc_prisma_1').supersededBy, 'cyc_prisma_3');
    assert.equal(reloaded.getCycle('cyc_corum_2').status, 'changes_requested');
    assert.equal(reloaded.getCycle('cyc_corum_1').status, 'superseded');
    assert.equal(reloaded.getCycle('cyc_corum_1').supersededBy, 'cyc_corum_2');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('Phase 2 & 3: MAX_SSE_POLL_WAIT_SEC=150, fs.watch fast wake, agy-engine context_pack fallback, worktree-pool parallel batch, and overlapped Evidence Gate', async () => {
  const tmp = makeTempDir('orch-phase23-');
  const repo = path.join(tmp, 'DemoRepo');
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  initGitRepo(repo);

  let mockLsServer = null;
  let executor = null;
  try {
    // 1) agy-engine context_pack real schema + stdin delivery + graceful JS fallback
    assert.equal(MAX_SSE_POLL_WAIT_SEC, 150);
    const formatted = formatEngineContextPack(
      {
        ok: true,
        outlines: [
          {
            file: 'app.js',
            lang: 'js',
            lines: 12,
            symbols: [{ name: 'add', kind: 'fn', startLine: 1, endLine: 3, exported: true, signature: 'add(a, b)' }],
          },
        ],
        callers: [
          {
            symbol: 'add',
            file: 'app.js',
            line: 1,
            callerCount: 1,
            directCallers: [{ file: 'test.js', line: 12, enclosing: 'runSuite', refKind: 'call' }],
          },
        ],
        slices: [
          {
            file: 'app.js',
            symbol: 'add',
            startLine: 1,
            endLine: 3,
            body: 'export function add(a, b) { const token = "ghp_123456789012345678901234"; return a + b; }',
          },
        ],
        memory: [{ kind: 'checkpoint', line: 'last="Fixed addition sign bug" (today)' }],
        vaccines: [{ id: 'vac_1', signature: 'wrong_op', cause: 'used minus instead of plus', fix: 'use + operator', repo: 'DemoRepo' }],
      },
      4000,
    );
    assert.match(formatted, /## Outlines/);
    assert.match(formatted, /### app\.js \(12 lines\)/);
    assert.match(formatted, /L1 fn add — add\(a, b\)/);
    assert.match(formatted, /## Callers/);
    assert.match(formatted, /test\.js:12 in runSuite \[call\]/);
    assert.match(formatted, /## Slices/);
    assert.match(formatted, /### app\.js:1-3 \(add\)/);
    assert.match(formatted, /\[checkpoint\] last="Fixed addition sign bug"/);
    assert.match(formatted, /## Vaccines/);
    assert.match(formatted, /cause: used minus instead of plus \| fix: use \+ operator/);
    assert.doesNotMatch(formatted, /ghp_123456789012345678901234/, 'context_pack output must redact secrets');

    // Missing/non-existent engine bin falls back cleanly to JS outline scanner
    const fallbackPack = await buildPreFlightContextPackAsync({
      repo,
      title: 'Fix add',
      plan: 'Inspect app.js and fix return value',
      agyEngineBin: path.join(tmp, 'nonexistent-agy-engine.exe'),
    });
    assert.match(fallbackPack, /### app\.js/);
    assert.match(fallbackPack, /fn add/);

    // Custom mock agy-engine reads JSON payload from STDIN (never --input argv) and returns real schema
    const mockEngineJs = path.join(tmp, 'mock-engine.mjs');
    fs.writeFileSync(
      mockEngineJs,
      `import fs from 'node:fs';
if (process.argv.includes('--input')) {
  process.stderr.write('unexpected --input argv\\n');
  process.exit(2);
}
const raw = fs.readFileSync(0, 'utf8');
const input = raw.trim() ? JSON.parse(raw) : {};
process.stdout.write(JSON.stringify({
  ok: true,
  outlines: [{ file: input.targets?.[0] || 'app.js', lines: 3, symbols: [{ name: 'add', kind: 'fn', startLine: 1, signature: 'engine_fn add' }] }],
  callers: [{ symbol: 'add', file: 'app.js', line: 1, callerCount: 1, directCallers: [{ file: 'caller.js', line: 9, enclosing: 'main', refKind: 'call' }] }],
  slices: [{ file: 'app.js', symbol: 'add', startLine: 1, endLine: 3, body: 'return a + b;' }],
  memory: [{ kind: 'checkpoint', line: 'engine_memory_hit' }],
  vaccines: [{ id: 'v1', signature: 'sig1', cause: 'engine_cause', fix: 'engine_vaccine_hit', repo: 'DemoRepo' }],
}));\n`,
      'utf8',
    );
    const enginePack = await buildPreFlightContextPackAsync({
      repo,
      title: 'Fix add',
      plan: 'Inspect app.js',
      agyEngineBin: [process.execPath, mockEngineJs],
    });
    assert.match(enginePack, /L1 fn add — engine_fn add/);
    assert.match(enginePack, /caller\.js:9 in main \[call\]/);
    assert.match(enginePack, /return a \+ b;/);
    assert.match(enginePack, /\[checkpoint\] engine_memory_hit/);
    assert.match(enginePack, /cause: engine_cause \| fix: engine_vaccine_hit/);

    // loadConfig preserves agyEngineBin, contextPackTimeoutMs, childWakeGraceFastMs, and evidenceChecks
    const customCheckFn = () => ({ ok: true });
    const cfgOpts = loadConfig({
      allowedRepos: [repo],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      agyEngineBin: [process.execPath, mockEngineJs],
      contextPackTimeoutMs: 1234,
      childWakeGraceFastMs: 150,
      evidenceChecks: [customCheckFn],
    });
    assert.deepEqual(cfgOpts.agyEngineBin, [process.execPath, mockEngineJs]);
    assert.equal(cfgOpts.contextPackTimeoutMs, 1234);
    assert.equal(cfgOpts.childWakeGraceFastMs, 150);
    assert.equal(cfgOpts.evidenceChecks.length, 1);

    // validateGitRefName rejects option injection & malformed git refs
    for (const bad of ['-b', '--evil', '../bad', 'a..b', 'a//b', 'a/.hidden', 'branch.lock', 'bad space', 'a@{0}']) {
      assert.throws(() => validateGitRefName(bad, 'branchName'), /Invalid Git branchName/);
    }
    assert.equal(validateGitRefName('carbon/wtg-1/task-a', 'branchName'), 'carbon/wtg-1/task-a');

    // 2) Debounced fs.watch transcript wake beats a slow 6s pollIntervalMs in <1500ms
    let convState = 'RUN_STATE_RUNNING';
    const convId = 'conv_fswatch_fast_1';
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    mockLsServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/CreateConversation')) {
        res.end(JSON.stringify({ conversation: { id: convId, state: { runState: 'RUN_STATE_RUNNING' } } }));
        return;
      }
      if (req.url.endsWith('/GetConversation')) {
        res.end(JSON.stringify({ state: { runState: convState, summary: 'Fast wake done' } }));
        return;
      }
      res.end(JSON.stringify({}));
    });
    await new Promise((r) => mockLsServer.listen(0, '127.0.0.1', r));
    const lsAddr = `127.0.0.1:${mockLsServer.address().port}`;

    const fastConfig = loadConfig({
      allowedRepos: [repo],
      executionBackend: 'conversation',
      lsAddress: lsAddr,
      csrfToken: 'tok_fast',
      brainDir,
      pollIntervalMs: 6000, // 6s fallback poll; fs.watch must wake much faster!
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      agyEngineBin: null,
    });
    const fastStore = new OrchestratorStore(path.join(dataDir, 'fast-wake'));
    const fastExec = new LoopExecutor({ store: fastStore, config: fastConfig });
    const fastCycle = fastStore.createCycle({
      title: 'FS Watch Wake',
      repo,
      plan: 'Check app.js',
      executorModel: 'gemini-helium-medium',
      autoAnalise: false,
    });
    const tWake0 = performance.now();
    fastExec.startImplementation(fastCycle.id);
    setTimeout(() => {
      convState = 'RUN_STATE_IDLE';
      fs.writeFileSync(
        path.join(logsDir, 'transcript.jsonl'),
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Completed via fast fs.watch wake' })}\n`,
        'utf8',
      );
    }, 180);
    const settledFast = await fastExec.waitForCycle(fastCycle.id, 5, { maxWaitSeconds: 150 });
    const wakeElapsedMs = performance.now() - tWake0;
    assert.equal(settledFast.status, 'awaiting_review');
    assert.ok(
      wakeElapsedMs < 2500,
      `Expected fs.watch fast wake well below 6000ms pollIntervalMs, took ${wakeElapsedMs.toFixed(0)}ms`,
    );
    await fastExec.shutdown();

    // 3) Overlapped Evidence Gate runs independent async read-only checks concurrently
    const tGate0 = performance.now();
    const gateRes = await runOverlappedEvidenceGate({
      cycle: { repo, title: 'Gate test', plan: 'Test', verificationProfile: 'headless_core' },
      gitOverride: { isGit: true, status: '', diffStat: '', diff: '' },
      baselineGit: { isGit: true, status: '', dirtyFiles: {} },
      enforced: true,
      extraChecks: [
        async () => {
          await new Promise((r) => setTimeout(r, 110));
          return { ok: true };
        },
        async () => {
          await new Promise((r) => setTimeout(r, 110));
          return { ok: false, message: 'Deterministic lint violation in app.js:1' };
        },
      ],
    });
    const gateElapsedMs = performance.now() - tGate0;
    assert.ok(gateElapsedMs < 205, `Expected overlapped checks <205ms (2x110ms serial=220ms), took ${gateElapsedMs.toFixed(0)}ms`);
    assert.equal(gateRes.verification.passed, false);
    assert.ok(gateRes.verification.missingEvidence.some((m) => m.includes('Deterministic lint violation')));

    // 4) Worktree-pool parallel Carbon cycles via start_cycles_batch (concurrent execution + merge status + no auto-delete)
    const wtWorkerScript = path.join(tmp, 'mock-wt-worker.mjs');
    fs.writeFileSync(
      wtWorkerScript,
      `import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const cwd = process.cwd();
const promptIdx = process.argv.indexOf('-p');
const prompt = promptIdx >= 0 ? process.argv[promptIdx + 1] : '';
const tag = prompt.includes('Alpha') ? 'alpha' : 'beta';
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv_' + tag, init: { model: 'gemini-helium-medium' } }));
await new Promise((r) => setTimeout(r, 260));
fs.writeFileSync(path.join(cwd, tag + '.txt'), tag + '\\n', 'utf8');
execFileSync('git', ['add', tag + '.txt'], { cwd, windowsHide: true });
execFileSync('git', ['commit', '-m', 'add ' + tag], { cwd, windowsHide: true });
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv_' + tag, response: 'Done ' + tag } }));\n`,
      'utf8',
    );
    const batchStore = new OrchestratorStore(path.join(dataDir, 'batch'));
    const batchConfig = loadConfig({
      allowedRepos: [repo],
      executionBackend: 'cli',
      agyBin: [process.execPath, wtWorkerScript],
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      agyEngineBin: null,
    });
    executor = new LoopExecutor({ store: batchStore, config: batchConfig });
    const mcp = createMcpDispatcher({ config: batchConfig, store: batchStore, executor });

    const batchRes = await mcp.callTool('start_cycles_batch', {
      repo,
      worktree_group: 'parallel-demo',
      tasks: [
        { title: 'Task Alpha', plan: 'Create alpha.txt in isolated worktree', run_analise: false, executor: 'helium-medium' },
        { title: 'Task Beta', plan: 'Create beta.txt in isolated worktree', run_analise: false, executor: 'helium-medium' },
      ],
    });
    assert.equal(batchRes.isError, undefined, batchRes.content?.[0]?.text);
    const batchData = batchRes.structuredContent;
    assert.equal(batchData.ok, true);
    assert.equal(batchData.count, 2);
    assert.equal(batchData.cycles[0].started, true);
    assert.equal(batchData.cycles[1].started, true);
    assert.notEqual(batchData.cycles[0].worktree_path, batchData.cycles[1].worktree_path);
    // Both cycles execute concurrently without blocking each other's lock!
    assert.equal(executor.activeRuns.size, 2);

    const [pA, pB] = await Promise.all([
      mcp.callTool('poll_cycle', { cycle_id: batchData.cycles[0].cycle_id, wait_seconds: 15 }, { acceptsSse: true }),
      mcp.callTool('poll_cycle', { cycle_id: batchData.cycles[1].cycle_id, wait_seconds: 15 }, { acceptsSse: true }),
    ]);
    assert.equal(pA.structuredContent.status, 'awaiting_review');
    assert.equal(pB.structuredContent.status, 'awaiting_review');
    // Worktrees remain preserved on disk and expose clean dry-run merge status + persisted on latest_round
    assert.ok(fs.existsSync(batchData.cycles[0].worktree_path));
    assert.ok(fs.existsSync(batchData.cycles[1].worktree_path));
    assert.equal(pA.structuredContent.worktree_status.exists, true);
    assert.equal(pA.structuredContent.worktree_status.commitsAhead, 1);
    assert.equal(pA.structuredContent.worktree_status.cleanWorkingTree, true);
    assert.equal(pA.structuredContent.worktree_status.mergeClean, true);
    assert.equal(pB.structuredContent.worktree_status.commitsAhead, 1);
    assert.equal(pB.structuredContent.worktree_status.mergeClean, true);
    assert.equal(batchStore.getCycle(batchData.cycles[0].cycle_id).rounds[0].worktreeStatus.mergeClean, true);

    // Dirty uncommitted worktree MUST report dirty=true, cleanWorkingTree=false, mergeClean=false
    fs.writeFileSync(path.join(batchData.cycles[0].worktree_path, 'uncommitted.txt'), 'wip\n', 'utf8');
    const dirtyStatus = await inspectWorktreeMergeStatus(
      repo,
      batchData.cycles[0].worktree_path,
      batchData.cycles[0].worktree_branch,
    );
    assert.equal(dirtyStatus.dirty, true);
    assert.equal(dirtyStatus.cleanWorkingTree, false);
    assert.equal(dirtyStatus.branchMergeClean, true);
    assert.equal(dirtyStatus.mergeClean, false);
    assert.ok(dirtyStatus.dirtyFiles.includes('uncommitted.txt'));

    // Detached HEAD in worktree handled cleanly without diffing HEAD..HEAD
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: batchData.cycles[1].worktree_path, windowsHide: true });
    const detachedStatus = await inspectWorktreeMergeStatus(repo, batchData.cycles[1].worktree_path, '');
    assert.equal(detachedStatus.detached, true);
    assert.equal(detachedStatus.commitsAhead, 1);
    assert.equal(detachedStatus.mergeClean, true);

    // Mid-batch creation failure rolls back already-created worktrees and planned cycles
    const cyclesBeforeFail = batchStore.listCycles(30).length;
    const existingBranch = batchData.cycles[0].worktree_branch;
    const failBatch = await mcp.callTool('start_cycles_batch', {
      repo,
      worktree_group: 'wtg_rollback_test',
      auto_start: false,
      tasks: [
        { title: 'Should Rollback 1', plan: 'Task 1', branch_name: 'carbon/rollback/unique-1' },
        { title: 'Colliding Branch 2', plan: 'Task 2', branch_name: existingBranch },
      ],
    });
    assert.equal(failBatch.isError, true);
    assert.equal(batchStore.listCycles(30).length, cyclesBeforeFail, 'failed batch must roll back created cycles');
    const wtListOut = execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' });
    assert.doesNotMatch(wtListOut, /unique-1/, 'failed batch must roll back already-created worktree');

    // list_cycles filters by worktree_group BEFORE slicing to limit and matches raw & slugified forms
    batchStore.createCycle({
      title: 'Newer Unrelated Cycle 1',
      repo,
      plan: 'Other 1',
      executorModel: 'gemini-helium-medium',
    });
    batchStore.createCycle({
      title: 'Newer Unrelated Cycle 2',
      repo,
      plan: 'Other 2',
      executorModel: 'gemini-helium-medium',
    });
    const listedFiltered = await mcp.callTool('list_cycles', {
      worktree_group: 'Parallel Demo!',
      limit: 2,
    });
    assert.equal(listedFiltered.structuredContent.count, 2);
    const listedExactSlug = await mcp.callTool('list_cycles', {
      worktree_group: 'parallel-demo',
      limit: 2,
    });
    assert.equal(listedExactSlug.structuredContent.count, 2);

    // 5) Worktree cycle on ConversationService NEVER falls back to baseRepo projectId
    const isolatedConvStore = new OrchestratorStore(path.join(dataDir, 'wt-conv-iso'));
    const repoKey = process.platform === 'win32' ? fs.realpathSync(repo).toLowerCase() : fs.realpathSync(repo);
    const isolatedConvConfig = loadConfig({
      allowedRepos: [repo],
      executionBackend: 'conversation',
      lsAddress: lsAddr,
      csrfToken: 'tok_fast',
      projectMap: new Map([[repoKey, { id: 'proj_base_repo_only', folderPath: repo }]]),
      ignoreConfigFile: true,
      ignoreLsBridge: true,
      agyEngineBin: null,
    });
    const isolatedExec = new LoopExecutor({ store: isolatedConvStore, config: isolatedConvConfig });
    const wtConvCycle = isolatedConvStore.createCycle({
      title: 'Isolated Worktree Conv',
      repo: batchData.cycles[0].worktree_path,
      baseRepo: repo,
      worktreePath: batchData.cycles[0].worktree_path,
      worktreeBranch: batchData.cycles[0].worktree_branch,
      worktreeGroup: 'iso-test',
      plan: 'Should not reuse baseRepo projectId',
      executorModel: 'gemini-helium-medium',
      autoAnalise: false,
    });
    isolatedExec.startImplementation(wtConvCycle.id);
    const failedIso = await isolatedExec.waitForCycle(wtConvCycle.id, 5);
    assert.equal(failedIso.status, 'failed');
    assert.match(failedIso.rounds[0].error || '', /refusing to collide on baseRepo projectId/);
    await isolatedExec.shutdown();
  } finally {
    if (executor) await executor.shutdown();
    if (mockLsServer) await new Promise((r) => mockLsServer.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
