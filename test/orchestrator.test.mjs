import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { execFileSync } from 'node:child_process';

// Isolate tests from the host machine's real config.json, ls-bridge.json, and inherited env vars
const TEST_ISOLATION_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-isolation-'));
process.env.AGY_ORCHESTRATOR_DATA_DIR = path.join(TEST_ISOLATION_DIR, 'data');
process.env.AGY_ORCHESTRATOR_CONFIG = path.join(TEST_ISOLATION_DIR, 'config.json');
delete process.env.ANTIGRAVITY_LS_ADDRESS;
delete process.env.ANTIGRAVITY_CSRF_TOKEN;
delete process.env.AGY_ORCHESTRATOR_REPOS;
delete process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS;
delete process.env.FILA_BUILD_DIR;
process.env.AGY_ORCHESTRATOR_AUTO_ANALISE = '0';

after(() => {
  fs.rmSync(TEST_ISOLATION_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
});

import {
  PARETO_EXECUTOR_ALIASES,
  discoverAntigravityProjectMap,
  discoverAntigravityProjects,
  getLsBridgePath,
  loadConfig,
  readLsBridge,
  resolveExecutorModel,
  resolveLiveCycleDefaults,
  resolveProjectIdForRepo,
} from '../src/config.mjs';
import { OrchestratorStore, writeJsonAtomic } from '../src/store.mjs';
import {
  LoopExecutor,
  buildAnaliseFixPrompt,
  buildAnalisePrompt,
  detectAnaliseGuides,
  isQueueWaitStep,
  readBuildQueueSnapshot,
  readTranscriptProgress,
} from '../src/executor.mjs';
import { createOrchestratorHttpServer } from '../src/http_server.mjs';
import { OAuth2Server } from '../src/oauth.mjs';
import {
  getAnaliseSnapshot,
  getGitSnapshot,
  listRepoFiles,
  readRepoFile,
  resolveAllowedRepo,
  resolveSafeFile,
  searchRepoCode,
} from '../src/workspace.mjs';
import { parseArgs } from '../src/cli.mjs';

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
      executorModel: 'gemini-4-hydrogen-high',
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
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'credentials.json'), '{"key":"leaked_cred_999"}\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'new_file.js'), 'export const created = true;\n', 'utf8');
  const mockAgy = writeMockAgyScript(tmp);

  // Invalid config flags & model/effort selection
  assert.throws(() => loadConfig({ allowedRepos: [repo], port: 'abc' }), /Invalid port/);
  assert.throws(() => loadConfig({ allowedRepos: [path.join(tmp, 'missing-dir')] }), /None of the specified/);
  assert.equal(resolveExecutorModel('neon', 'xhigh'), 'gemini-4-neon-high');
  assert.equal(resolveExecutorModel('hydrogen', 'low'), 'gemini-4-hydrogen-medium');
  assert.equal(resolveExecutorModel('orchestrator-neon'), 'gemini-pro-orchestrator-neon');
  assert.throws(() => resolveExecutorModel('carbon', 'xhigh'), /does not support effort/);
  assert.throws(() => resolveExecutorModel('neon', 'ultra'), /Unsupported effort/);
  // Invalid end_line rejected
  assert.throws(() => readRepoFile(repo, 'app.js', 1, 'abc'), /Invalid end_line/);
  // credentials.json blocked in search_code
  const secretSearch = await searchRepoCode(repo, 'leaked_cred_999');
  assert.equal(secretSearch.count, 0);

  const config = loadConfig({
    allowedRepos: [repo],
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

    // 6. Repo busy lock checked BEFORE creating orphan cycle
    const slow = await mcp.callTool('start_cycle', { title: 'Slow', repo: 'repo', plan: 'SLEEP_LONG' });
    const countBefore = store.listCycles(30).length;
    const busy = await mcp.callTool('start_cycle', { title: 'Orphan', repo: 'repo', plan: 'Other' });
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
      executorModel: 'gemini-4-hydrogen-high',
    });
    executor.startImplementation(slow.id);
    await new Promise((r) => setTimeout(r, 120));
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
    await new Promise((r) => setTimeout(r, 100));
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
        excludedRepos: ['notes-leaf'],
        lsAddress: '127.0.0.1:41111',
        csrfToken: 'tok_from_file',
        trustProxy: true,
      }),
      'utf8',
    );
    process.env.AGY_ORCHESTRATOR_CONFIG = cfgFile;
    process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS = monoRoot;

    const cfgWithFile = loadConfig({ ignoreLsBridge: true });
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
    // 1. Mcp-Session-Id lifecycle: initialize -> valid call -> unknown ID 404 -> no header 200 -> DELETE -> 404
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
    assert.equal(afterDel.status, 404);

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

test('12. Pareto 3-model frontier mapping, CLI --no-analise, and orchestrator_guide policy', async () => {
  const tmp = makeTempDir('orch-pareto-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  try {
    // PARETO_EXECUTOR_ALIASES exposes the 3 Pareto combinations
    assert.deepEqual(PARETO_EXECUTOR_ALIASES, {
      'hydrogen-mid': 'gemini-4-hydrogen-medium',
      'hydrogen-medium': 'gemini-4-hydrogen-medium',
      'hydrogen-high': 'gemini-4-hydrogen-high',
      'neon-high': 'gemini-4-neon-high',
    });

    // Aliases & synonyms normalize strictly onto the 3 Pareto tiers
    assert.equal(resolveExecutorModel('hydrogen-mid'), 'gemini-4-hydrogen-medium');
    assert.equal(resolveExecutorModel('hydrogen-med'), 'gemini-4-hydrogen-medium');
    assert.equal(resolveExecutorModel('hydrogen-medium'), 'gemini-4-hydrogen-medium');
    assert.equal(resolveExecutorModel('hydrogen-low'), 'gemini-4-hydrogen-medium');
    assert.equal(resolveExecutorModel('neon-low'), 'gemini-4-hydrogen-medium');

    assert.equal(resolveExecutorModel('hydrogen'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('hydrogen-high'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('neon-mid'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('neon-medium'), 'gemini-4-hydrogen-high');

    assert.equal(resolveExecutorModel('neon'), 'gemini-4-neon-high');
    assert.equal(resolveExecutorModel('neon-high'), 'gemini-4-neon-high');
    assert.equal(resolveExecutorModel('neon-xhigh'), 'gemini-4-neon-high');

    // Family + effort combinations
    assert.equal(resolveExecutorModel('hydrogen', 'low'), 'gemini-4-hydrogen-medium');
    assert.equal(resolveExecutorModel('hydrogen', 'medium'), 'gemini-4-hydrogen-medium');
    assert.equal(resolveExecutorModel('hydrogen', 'high'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('hydrogen', 'xhigh'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('neon', 'low'), 'gemini-4-hydrogen-medium');
    assert.equal(resolveExecutorModel('neon', 'medium'), 'gemini-4-hydrogen-high');
    assert.equal(resolveExecutorModel('neon', 'high'), 'gemini-4-neon-high');
    assert.equal(resolveExecutorModel('neon', 'xhigh'), 'gemini-4-neon-high');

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
      'hydrogen-medium': 'gemini-4-hydrogen-medium',
      'hydrogen-high': 'gemini-4-hydrogen-high',
      'neon-high': 'gemini-4-neon-high',
    });
    assert.equal(guide.auto_analise_default, true);
    assert.ok(guide.model_selection_policy['hydrogen-medium']);
    assert.ok(guide.model_selection_policy['hydrogen-high']);
    assert.ok(guide.model_selection_policy['neon-high']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('13. post-session /analise gate: approved (0 findings), single anti-loop /analise-fix on Must findings, and safe stop', async () => {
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
  let analiseMode = 'approve'; // 'approve' | 'must_fix' | 'hold_analise'

  const mockLs = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (req.url === '/product.v1.ConversationService/CreateConversation') {
      createdReqs.push(body);
      const id = `conv_an_${seq++}`;
      const title = String(body.title || '');
      const isAnalise = title.includes('[Carbon /analise #');
      const isAnaliseFix = title.includes('[Carbon /analise-fix #');
      convStates.set(id, { id, title, isAnalise, isAnaliseFix, polls: 0, cancelled: false });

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
      rec.polls += 1;
      if (rec.cancelled) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rec.id, state: { runState: 'RUN_STATE_IDLE' } }));
        return;
      }
      if (rec.isAnalise && analiseMode === 'hold_analise') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: rec.id, state: { runState: 'RUN_STATE_RUNNING' } }));
        return;
      }
      if (rec.polls >= 2) {
        const logFile = path.join(brainDir, rec.id, '.system_generated', 'logs', 'transcript.jsonl');
        let replyText = '';
        if (!rec.isAnalise && !rec.isAnaliseFix) {
          fs.writeFileSync(path.join(repo, 'app.js'), 'export function add(a, b) {\n  return a + b; // impl_v1\n}\n', 'utf8');
          replyText = 'SECRET_IMPLEMENTER_EXCUSE_DO_NOT_LEAK_TO_ANALISE';
        } else if (rec.isAnalise) {
          replyText =
            analiseMode === 'approve'
              ? 'APROVADO — 0 pontos\nConferido app.js e diff completo.'
              : '## Fez o que ela pediu\nOK\n\n## Qualidade\n- Must (`app.js:2`): falta validar Number(a) + Number(b).\n\n## Não julgado\n- Nenhum.';
        } else if (rec.isAnaliseFix) {
          fs.writeFileSync(
            path.join(repo, 'app.js'),
            'export function add(a, b) {\n  return Number(a) + Number(b); // fixed_by_analise\n}\n',
            'utf8',
          );
          replyText = '- app.js:2: corrigido (coercao para Number)';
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
    // Case A: /analise approves with 0 findings -> 2 sessions total (main + /analise in neon-high)
    analiseMode = 'approve';
    const startA = (
      await mcp.callTool('start_cycle', {
        title: 'Fix addition cleanly',
        repo: path.basename(repo),
        plan: 'Fix add(a, b) to return a + b.',
        acceptance_criteria: ['add(2, 3) === 5'],
        executor: 'hydrogen-high',
      })
    ).structuredContent;
    assert.equal(startA.auto_analise, true);

    const pollA = (await mcp.callTool('poll_cycle', { cycle_id: startA.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(pollA.status, 'awaiting_review');
    assert.equal(createdReqs.length, 2, 'Expected main + /analise sessions only');
    assert.equal(createdReqs[0].model, 'gemini-4-hydrogen-high');
    assert.equal(createdReqs[1].model, 'gemini-4-neon-high');
    assert.match(createdReqs[1].title, /\[Carbon \/analise #1\]/);
    const analisePromptA = createdReqs[1].prompt[0].text;
    assert.ok(analisePromptA.includes('Fix add(a, b) to return a + b.'), 'Original plan must be in /analise brief');
    assert.ok(analisePromptA.includes('js-ts.md'), 'Detected language guide must be listed');
    assert.ok(!analisePromptA.includes('SECRET_IMPLEMENTER_EXCUSE_DO_NOT_LEAK_TO_ANALISE'), '/analise brief must NOT leak implementer response');
    assert.ok(fs.existsSync(path.join(store.cyclesDir, `${startA.cycle_id}-r1-analise.patch`)));

    assert.equal(pollA.latest_round.analise.ran, true);
    assert.equal(pollA.latest_round.analise.passed, true);
    assert.equal(pollA.latest_round.analise.verdict, 'approved');
    assert.equal(pollA.latest_round.analise.fixApplied, false);

    // Case B: /analise finds Must issue -> triggers EXACTLY 1 /analise-fix pass (anti-loop), updates diff
    createdReqs.length = 0;
    analiseMode = 'must_fix';
    const startB = (
      await mcp.callTool('start_cycle', {
        title: 'Validate numeric add',
        repo: path.basename(repo),
        plan: 'Fix add(a, b) and validate numeric arguments.',
        executor: 'hydrogen-medium',
        run_analise: true,
      })
    ).structuredContent;

    const pollB = (await mcp.callTool('poll_cycle', { cycle_id: startB.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(pollB.status, 'awaiting_review');
    assert.equal(createdReqs.length, 3, 'Expected exactly 3 sessions: main + /analise + single /analise-fix (anti-loop)');
    assert.equal(createdReqs[0].model, 'gemini-4-hydrogen-medium');
    assert.equal(createdReqs[1].model, 'gemini-4-neon-high');
    assert.match(createdReqs[1].title, /\[Carbon \/analise #1\]/);
    assert.equal(createdReqs[2].model, 'gemini-4-hydrogen-medium');
    assert.match(createdReqs[2].title, /\[Carbon \/analise-fix #1\]/);

    assert.equal(pollB.latest_round.analise.ran, true);
    assert.equal(pollB.latest_round.analise.passed, false);
    assert.equal(pollB.latest_round.analise.verdict, 'fixed');
    assert.equal(pollB.latest_round.analise.fixApplied, true);
    assert.match(pollB.latest_round.analise.fixSummary, /corrigido/);
    assert.ok(pollB.latest_round.analise.conversationId);
    assert.ok(pollB.latest_round.analise.fixConversationId);
    assert.ok(pollB.latest_round.diff_preview.includes('fixed_by_analise'), 'Diff must be recaptured after /analise-fix');

    // Case C: Safe stop while /analise sub-session is running cancels the /analise conversation remotely
    createdReqs.length = 0;
    cancelReqs.length = 0;
    analiseMode = 'hold_analise';
    const startC = (
      await mcp.callTool('start_cycle', {
        title: 'Stop during analise',
        repo: path.basename(repo),
        plan: 'Edit app.js then stop during analise.',
        executor: 'hydrogen-high',
      })
    ).structuredContent;

    // Wait until /analise sub-session is created and registered
    const deadline = Date.now() + 5000;
    while (createdReqs.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(createdReqs.length, 2);
    const analiseConvId = store.getCycle(startC.cycle_id).conversationId;
    const stopRes = (await mcp.callTool('control_cycle', { cycle_id: startC.cycle_id, action: 'stop' })).structuredContent;
    assert.equal(stopRes.ok, true);
    const afterStop = await executor.waitForCycle(startC.cycle_id, 5);
    assert.equal(afterStop.status, 'stopped');
    assert.ok(cancelReqs.includes(analiseConvId), 'Stop must remotely cancel active /analise sub-session');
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
    assert.ok(pAnalise.includes('APROVADO — 0 pontos'), 'buildAnalisePrompt must preserve output contract footer');
    assert.ok(pAnalise.includes('Modo estritamente só-leitura'), 'buildAnalisePrompt must preserve read-only rule');

    const pFix = buildAnaliseFixPrompt({
      cycle: { repo, repoName: 'repo', title: 'Big fix' },
      analiseReport: hugeText,
    });
    assert.ok(pFix.includes('NÃO faça git commit nem git push'), 'buildAnaliseFixPrompt must preserve no-commit rule');

    // 5. CLI backend with autoAnalise=true restores primary conversationId so startFix resumes implementer (not /analise)
    const cliMockPath = path.join(tmp, 'mock-agy-analise.mjs');
    const cliLogPath = path.join(tmp, 'cli-calls.jsonl');
    fs.writeFileSync(
      cliMockPath,
      `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const convIdx = args.indexOf('--conversation');
const resumeId = convIdx >= 0 ? args[convIdx + 1] : null;
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
const isAnalise = prompt.startsWith('/analise');
const cid = resumeId || (isAnalise ? 'conv_cli_analise_ro' : 'conv_cli_main_impl');
fs.appendFileSync(${JSON.stringify(cliLogPath)}, JSON.stringify({ isAnalise, resumeId, cid }) + '\\n');
console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'mock' } }));
if (isAnalise) {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'APROVADO — 0 pontos\\nTudo OK.' } }));
} else {
  fs.writeFileSync(path.join(process.cwd(), 'app.js'), 'export const v = ' + (resumeId ? 2 : 1) + ';\\n', 'utf8');
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Impl done ' + cid } }));
}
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
        executor: 'hydrogen-high',
      })
    ).structuredContent;
    const poll1 = (await mcp.callTool('poll_cycle', { cycle_id: started.cycle_id, wait_seconds: 10 })).structuredContent;
    assert.equal(poll1.status, 'awaiting_review');
    assert.equal(poll1.latest_round.analise.verdict, 'approved');
    assert.equal(poll1.conversation_id, 'conv_cli_main_impl', 'Must restore primary conversationId after /analise');

    // Carbon requests changes -> CLI startFix must resume conv_cli_main_impl, NOT conv_cli_analise_ro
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
    assert.equal(calls.length, 4, 'Expected round1 impl + analise + round2 fix + analise');
    assert.equal(calls[2].resumeId, 'conv_cli_main_impl', 'Round 2 fix must resume main implementer session, not read-only /analise');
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
            JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Parent finished with child subagent result.' }) + '\n',
            'utf8',
          );
          parentSettledAfterWakeup = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_RUNNING' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: cid, state: { runState: 'RUN_STATE_IDLE', summary: 'Parent done' } }));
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
      JSON.stringify({ defaultExecutor: 'hydrogen-medium', autoAnalise: true, maxIterations: 2 }),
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
    assert.equal(liveCfg.defaultExecutor, 'gemini-4-hydrogen-medium');
    assert.equal(liveCfg.autoAnalise, true);
    assert.equal(liveCfg.maxIterations, 2);

    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config: liveCfg });
    const { mcp } = createOrchestratorHttpServer({ config: liveCfg, store, executor });

    const guide1 = (await mcp.callTool('orchestrator_guide', {})).structuredContent;
    assert.equal(guide1.default_executor, 'gemini-4-hydrogen-medium');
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
      defaultExecutor: 'hydrogen-high',
      autoAnalise: true,
      maxIterations: 4,
      ignoreLsBridge: true,
    });
    assert.equal(lockedCfg.explicitDefaultExecutor, true);
    assert.equal(lockedCfg.explicitAutoAnalise, true);
    assert.equal(lockedCfg.explicitMaxIterations, true);
    assert.deepEqual(resolveLiveCycleDefaults(lockedCfg), {
      defaultExecutor: 'gemini-4-hydrogen-high',
      autoAnalise: true,
      maxIterations: 4,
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
      JSON.stringify({ defaultExecutor: 'hydrogen-high', autoAnalise: true, maxIterations: 3 }),
      'utf8',
    );
    const started = (
      await mcp.callTool('start_cycle', {
        title: 'Child subagent wait + notFullyIdle',
        repo: path.basename(repo),
        plan: 'Spawn child subagent and wait before settling.',
      })
    ).structuredContent;
    assert.equal(started.executor_model, 'gemini-4-hydrogen-high');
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
    assert.equal(polled.latest_round.analise?.verdict, 'approved', '/analise sub-session must finish cleanly after notFullyIdle clears');
    assert.ok(analisePolls >= 3, `Expected >=3 /analise polls waiting on notFullyIdle, got ${analisePolls}`);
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

    // Explicit DELETE revokes session on instance #2 -> subsequent POST returns 404 (-32001)
    const del2 = await fetch(`${base2}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${refA.access_token}`, 'Mcp-Session-Id': sid1 },
    });
    assert.equal(del2.status, 204);

    const afterDel2 = await fetch(`${base2}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${refA.access_token}`,
        'Mcp-Session-Id': sid1,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' }),
    });
    assert.equal(afterDel2.status, 404);
    assert.equal((await afterDel2.json()).error.code, -32001);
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
