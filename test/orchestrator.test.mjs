import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';

import { discoverAntigravityProjectMap, loadConfig, resolveExecutorModel, resolveProjectIdForRepo } from '../src/config.mjs';
import { OrchestratorStore, writeJsonAtomic } from '../src/store.mjs';
import { LoopExecutor, isQueueWaitStep, readTranscriptProgress } from '../src/executor.mjs';
import { createOrchestratorHttpServer } from '../src/http_server.mjs';
import { listRepoFiles, readRepoFile, resolveAllowedRepo, resolveSafeFile, searchRepoCode } from '../src/workspace.mjs';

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
  assert.equal(resolveExecutorModel('neon', 'xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(resolveExecutorModel('hydrogen', 'low'), 'gemini-4-hydrogen-low');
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
