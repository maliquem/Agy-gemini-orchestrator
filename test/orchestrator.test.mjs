import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';

import { loadConfig } from '../src/config.mjs';
import { OrchestratorStore, writeJsonAtomic } from '../src/store.mjs';
import { LoopExecutor } from '../src/executor.mjs';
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
