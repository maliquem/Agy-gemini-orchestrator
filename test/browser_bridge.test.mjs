import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';

const TEST_ISOLATION_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-isolation-'));
process.env.AGY_ORCHESTRATOR_DATA_DIR = path.join(TEST_ISOLATION_DIR, 'data');
process.env.AGY_ORCHESTRATOR_CONFIG = path.join(TEST_ISOLATION_DIR, 'config.json');
process.env.AGY_TOOLKIT_CONFIG_DIR = path.join(TEST_ISOLATION_DIR, 'agy-config');
process.env.AGY_TOOLKIT_ACTIVITY_LOG = path.join(TEST_ISOLATION_DIR, 'activity.jsonl');
delete process.env.ANTIGRAVITY_LS_ADDRESS;
delete process.env.ANTIGRAVITY_CSRF_TOKEN;
delete process.env.AGY_ORCHESTRATOR_REPOS;
delete process.env.AGY_ORCHESTRATOR_EXCLUDE_REPOS;
process.env.AGY_ORCHESTRATOR_AUTO_ANALISE = '0';
process.env.AGY_ORCHESTRATOR_AUTO_EVIDENCE_GATE = '0';

after(() => {
  fs.rmSync(TEST_ISOLATION_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
});

import { loadConfig } from '../src/config.mjs';
import { OrchestratorStore } from '../src/store.mjs';
import { LoopExecutor } from '../src/executor.mjs';
import { createOrchestratorHttpServer } from '../src/http_server.mjs';
import {
  detectDriveCandidates,
  detectDriveCandidatesAsync,
  getCachedReposInfo,
  handleBridgeRequest,
  invalidateReposInfoCache,
  resetBridgeStatusCaches,
  runBridgeDriveBackup,
  verifyBridgeAccess,
} from '../src/browser_bridge.mjs';

await import('../extension/logic.js');
const Logic = globalThis.AgyBridgeLogic;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
}

function initRepo(dir, initialBranch = 'main') {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', initialBranch]);
  git(dir, ['config', 'user.email', 'bridge@example.com']);
  git(dir, ['config', 'user.name', 'Bridge Test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Bridge Repo\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
}

test('1. verifyBridgeAccess and /bridge/* enforce strict loopback, anti-proxy, Host, Origin/PNA, and X-Agy-Bridge-Client', async () => {
  // Unit checks on synthetic requests (non-loopback, proxy headers, bad Host)
  assert.equal(verifyBridgeAccess({ method: 'GET', socket: { remoteAddress: '192.168.1.25' }, headers: { host: '127.0.0.1:4877' } }).ok, false);
  assert.equal(verifyBridgeAccess({ method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.example:4877', 'x-agy-bridge-client': 'agy-local-test' } }).ok, false);
  for (const h of ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'cf-connecting-ip', 'true-client-ip', 'x-real-ip']) {
    const res = verifyBridgeAccess({
      method: 'GET',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:4877', 'x-agy-bridge-client': 'agy-local-test', [h]: '1.2.3.4' },
    });
    assert.equal(res.ok, false, `Header ${h} must be rejected`);
    assert.equal(res.status, 403);
  }

  const tmp = makeTempDir('bridge-sec-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  initRepo(repo);

  const config = loadConfig({ allowedRepos: [repo], host: '127.0.0.1', port: 0, noAuth: true, ignoreConfigFile: true });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const validExtOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

  try {
    // Missing Origin and missing X-Agy-Bridge-Client -> 403
    const noClient = await fetch(`${base}/bridge/status`);
    assert.equal(noClient.status, 403);

    // Web page Origin -> 403
    const webOrigin = await fetch(`${base}/bridge/status`, {
      headers: { Origin: 'https://gemini.google.com', 'X-Agy-Bridge-Client': 'agy-chrome-ext' },
    });
    assert.equal(webOrigin.status, 403);

    // Proxy header over real socket -> 403
    const proxied = await fetch(`${base}/bridge/status`, {
      headers: { 'X-Forwarded-For': '8.8.8.8', 'X-Agy-Bridge-Client': 'agy-local-test' },
    });
    assert.equal(proxied.status, 403);

    // OPTIONS preflight with valid chrome-extension:// Origin -> 204 + PNA header
    const optValid = await fetch(`${base}/bridge/git-pipeline`, {
      method: 'OPTIONS',
      headers: { Origin: validExtOrigin },
    });
    assert.equal(optValid.status, 204);
    assert.equal(optValid.headers.get('access-control-allow-origin'), validExtOrigin);
    assert.equal(optValid.headers.get('access-control-allow-private-network'), 'true');
    assert.equal(optValid.headers.get('vary'), 'Origin');

    // OPTIONS preflight with web Origin -> 403
    const optBad = await fetch(`${base}/bridge/git-pipeline`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(optBad.status, 403);

    // POST without X-Agy-Bridge-Client: agy-chrome-ext -> 403 (even with agy-local-test or valid Origin)
    const postNoExtHdr = await fetch(`${base}/bridge/config`, {
      method: 'POST',
      headers: { Origin: validExtOrigin, 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-local-test' },
      body: JSON.stringify({ stallTimeoutSec: 40 }),
    });
    assert.equal(postNoExtHdr.status, 403);

    // Valid GET /bridge/status via local test header
    const statusRes = await fetch(`${base}/bridge/status`, {
      headers: { 'X-Agy-Bridge-Client': 'agy-local-test' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.bridgeVersion, '1.0.0');
    assert.equal(statusJson.repos.length, 1);
    assert.equal(statusJson.repos[0].name, 'repo');
    assert.ok(Array.isArray(statusJson.activeCycles));
    assert.ok(Array.isArray(statusJson.recentCycles));
    assert.ok(Array.isArray(statusJson.driveCandidates));
    assert.ok(statusJson.bridgeConfig);

    // Lightweight heartbeat status skips repos, recentCycles, and driveCandidates
    const lightStatusRes = await fetch(`${base}/bridge/status?light=1`, {
      headers: { 'X-Agy-Bridge-Client': 'agy-local-test' },
    });
    assert.equal(lightStatusRes.status, 200);
    const lightJson = await lightStatusRes.json();
    assert.equal(lightJson.ok, true);
    assert.equal(lightJson.light, true);
    assert.deepEqual(lightJson.repos, []);
    assert.deepEqual(lightJson.recentCycles, []);
    assert.deepEqual(lightJson.driveCandidates, []);
    assert.ok(Array.isArray(lightJson.activeCycles));
    assert.ok(lightJson.bridgeConfig);

    // Valid POST /bridge/config + GET /bridge/config
    const saveCfg = await fetch(`${base}/bridge/config`, {
      method: 'POST',
      headers: {
        Origin: validExtOrigin,
        'Content-Type': 'application/json',
        'X-Agy-Bridge-Client': 'agy-chrome-ext',
      },
      body: JSON.stringify({
        stallTimeoutSec: 55,
        backupScheduleMinutes: 15,
        defaultMergeBranch: 'main',
      }),
    });
    assert.equal(saveCfg.status, 200);
    const savedJson = await saveCfg.json();
    assert.equal(savedJson.config.stallTimeoutSec, 55);
    assert.equal(savedJson.config.backupScheduleMinutes, 15);
    assert.equal(savedJson.config.defaultMergeBranch, 'main');

    const getCfg = await (
      await fetch(`${base}/bridge/config`, { headers: { 'X-Agy-Bridge-Client': 'agy-local-test' } })
    ).json();
    assert.equal(getCfg.config.stallTimeoutSec, 55);
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('2. POST /bridge/git-pipeline enforces cycle/test gates, secret unstaging, worktree/branch merge, conflict abort, and bare remote push', async () => {
  const tmp = makeTempDir('bridge-git-');
  const bareRemote = path.join(tmp, 'remote.git');
  const repo = path.join(tmp, 'project');
  const dataDir = path.join(tmp, 'data');
  initRepo(repo, 'main');
  git(tmp, ['init', '--bare', bareRemote]);
  git(repo, ['remote', 'add', 'origin', bareRemote]);
  git(repo, ['push', '-u', 'origin', 'main']);

  // Create a feature branch and do dirty work + secrets
  git(repo, ['checkout', '-b', 'feat/bridge']);
  fs.writeFileSync(path.join(repo, 'feature.js'), 'export const x = 42;\n', 'utf8');
  fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=secret_value_123\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'credentials.json'), '{"token":"secret"}\n', 'utf8');

  const config = loadConfig({ allowedRepos: [repo], host: '127.0.0.1', port: 0, noAuth: true, ignoreConfigFile: true });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const postGit = async (body) => {
    const r = await fetch(`${base}/bridge/git-pipeline`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Agy-Bridge-Client': 'agy-chrome-ext',
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  };

  try {
    // Active executing cycle blocks pipeline with 409
    const c1 = store.createCycle({ title: 'Running', repo, plan: 'Work', executorModel: 'gemini-4-hydrogen-high' });
    store.beginRound(c1.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
    const blockedExec = await postGit({ repo: 'project' });
    assert.equal(blockedExec.status, 409);
    assert.equal(blockedExec.json.code, 'REPO_CYCLE_EXECUTING');

    // Failed cycle blocks test gate when requireCleanTests: true -> 412
    store.finishRound(c1.id, 1, { status: 'failed', error: 'Test failure' });
    const blockedGate = await postGit({ repo: 'project', requireCleanTests: true });
    assert.equal(blockedGate.status, 412);
    assert.equal(blockedGate.json.code, 'TEST_GATE_FAILED');

    // Unapproved awaiting_review cycle with failed enforced verification blocks test gate -> 412
    store.beginRound(c1.id, { kind: 'implement', prompt: 'p2', model: 'gemini-4-hydrogen-high' });
    store.finishRound(c1.id, 2, {
      status: 'completed',
      verification: { enforced: true, passed: false, missingEvidence: ['testsAfterLastEdit'] },
    });
    const blockedUnapproved = await postGit({ repo: 'project', requireCleanTests: true });
    assert.equal(blockedUnapproved.status, 412);
    assert.equal(blockedUnapproved.json.code, 'TEST_GATE_FAILED');

    // Carbon-approved cycle passes test gate even when its latest round recorded verification.passed === false
    store.recordReview(c1.id, { verdict: 'approved', summary: 'Reviewed and approved' });

    // Approved cycle with requireCleanTests: true commits feature.js (unstaging .env & credentials.json), merges to main, and pushes to bare remote
    const okRun = await postGit({
      repo: 'project',
      phaseLabel: 'Fase 1',
      requireCleanTests: true,
      doCommit: true,
      doMerge: true,
      mergeTargetBranch: 'auto',
      doPush: true,
      pushRemote: 'origin',
    });
    assert.equal(okRun.status, 200);
    assert.equal(okRun.json.ok, true);
    assert.equal(okRun.json.branch, 'main');
    assert.equal(okRun.json.steps.commit.status, 'committed');
    assert.ok(okRun.json.steps.commit.unstagedSecrets.includes('.env'));
    assert.ok(okRun.json.steps.commit.unstagedSecrets.includes('credentials.json'));
    assert.equal(okRun.json.steps.merge.status, 'merged');
    assert.equal(okRun.json.steps.push.status, 'pushed');

    // Verify secrets were NOT committed and feature.js WAS pushed to remote
    const treeFiles = git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).split(/\r?\n/).filter(Boolean);
    assert.ok(treeFiles.includes('feature.js'));
    assert.ok(!treeFiles.includes('.env'));
    assert.ok(!treeFiles.includes('credentials.json'));
    const remoteMainSha = git(bareRemote, ['rev-parse', 'refs/heads/main']).trim();
    assert.equal(remoteMainSha, okRun.json.headSha);

    // Clean working tree -> clean_noop
    const noopRun = await postGit({ repo: 'project', requireCleanTests: false, doCommit: true, doMerge: false });
    assert.equal(noopRun.status, 200);
    assert.equal(noopRun.json.steps.commit.status, 'clean_noop');

    // Concurrent git-pipeline calls on the same repo serialize/reject with 409 GIT_PIPELINE_BUSY
    const [concA, concB] = await Promise.all([
      postGit({ repo: 'project', requireCleanTests: false, doCommit: true, doMerge: false }),
      postGit({ repo: 'project', requireCleanTests: false, doCommit: true, doMerge: false }),
    ]);
    const statuses = [concA.status, concB.status].sort((a, b) => a - b);
    assert.ok(statuses[0] === 200 && (statuses[1] === 200 || statuses[1] === 409), `Unexpected concurrent statuses: ${statuses.join(',')}`);
    if (statuses[1] === 409) {
      const busy = concA.status === 409 ? concA.json : concB.json;
      assert.equal(busy.code, 'GIT_PIPELINE_BUSY');
    }

    // Worktree merge: create separate worktree on main, switch primary repo to conflict branch -> clean merge & conflict abort
    const wtDir = path.join(tmp, 'wt-feature');
    git(repo, ['worktree', 'add', wtDir, '-b', 'feat/wt']);
    fs.writeFileSync(path.join(wtDir, 'wt.txt'), 'from worktree\n', 'utf8');
    // Register wtDir in allowedRepos temporarily so we can run pipeline on wtDir merging back into main (checked out in repo!)
    config.allowedRepos.push(wtDir);
    const wtMerge = await postGit({
      repo: wtDir,
      phaseLabel: 'Worktree Merge',
      requireCleanTests: false,
      doCommit: true,
      doMerge: true,
      mergeTargetBranch: 'main',
    });
    assert.equal(wtMerge.status, 200);
    assert.equal(wtMerge.json.steps.merge.status, 'merged');
    assert.equal(wtMerge.json.branch, 'main');
    assert.ok(fs.existsSync(path.join(repo, 'wt.txt')));

    // Merge conflict test -> 409 MERGE_CONFLICT and repo left clean
    fs.writeFileSync(path.join(repo, 'conflict.txt'), 'main version\n', 'utf8');
    git(repo, ['add', 'conflict.txt']);
    git(repo, ['commit', '-m', 'main conflict']);
    git(repo, ['checkout', '-b', 'feat/conflict', 'HEAD~1']);
    fs.writeFileSync(path.join(repo, 'conflict.txt'), 'branch version\n', 'utf8');
    const conflictRes = await postGit({
      repo: 'project',
      requireCleanTests: false,
      doCommit: true,
      doMerge: true,
      mergeTargetBranch: 'main',
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.code, 'MERGE_CONFLICT');
    assert.equal(git(repo, ['status', '--porcelain', '--untracked-files=no']).trim(), '');
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('3. POST /bridge/drive-backup handles git-ignored assets, non-Git repos, secret/noise exclusions, and incremental skipping', async () => {
  const tmp = makeTempDir('bridge-drive-');
  const gitRepo = path.join(tmp, 'GameRecomp');
  const nonGitRepo = path.join(tmp, 'GuJian-Translation');
  const driveDest = path.join(tmp, 'My Drive');
  const dataDir = path.join(tmp, 'data');

  initRepo(gitRepo, 'main');
  fs.writeFileSync(path.join(gitRepo, '.gitignore'), 'hd_textures/\n*.xdelta\n', 'utf8');
  git(gitRepo, ['add', '.gitignore']);
  git(gitRepo, ['commit', '-m', 'gitignore']);

  fs.mkdirSync(path.join(gitRepo, 'hd_textures'), { recursive: true });
  fs.mkdirSync(path.join(gitRepo, 'patches'), { recursive: true });
  fs.mkdirSync(path.join(gitRepo, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(gitRepo, 'build-dev'), { recursive: true });
  fs.writeFileSync(path.join(gitRepo, 'hd_textures', 'hero.png'), Buffer.from([137, 80, 78, 71, 1, 2, 3]));
  fs.writeFileSync(path.join(gitRepo, 'patches', 'v1.xdelta'), Buffer.from('XDELTA3_PATCH'));
  fs.writeFileSync(path.join(gitRepo, 'node_modules', 'pkg', 'icon.png'), Buffer.from('NOISE'));
  fs.writeFileSync(path.join(gitRepo, 'build-dev', 'out.png'), Buffer.from('NOISE'));
  fs.writeFileSync(path.join(gitRepo, '.env'), 'SECRET=123\n');

  fs.mkdirSync(path.join(nonGitRepo, 'textures'), { recursive: true });
  fs.writeFileSync(path.join(nonGitRepo, 'textures', 'ui.dds'), Buffer.from('DDS_DATA'));
  fs.writeFileSync(path.join(nonGitRepo, 'readme.txt'), 'skip non-matching ext outside folders');

  const config = loadConfig({ allowedRepos: [gitRepo, nonGitRepo], host: '127.0.0.1', port: 0, noAuth: true, ignoreConfigFile: true });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const postBackup = async (body) => {
    const r = await fetch(`${base}/bridge/drive-backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-chrome-ext' },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  };

  try {
    // Rejects relative destinationRoot
    const relDest = await postBackup({ repo: 'GameRecomp', destinationRoot: 'relative-backups' });
    assert.equal(relDest.status, 400);
    assert.equal(relDest.json.code, 'INVALID_DRIVE_DESTINATION');

    // Rejects destination inside repo or parent directory whose <repoName> subfolder resolves back into repo
    const badDest = await postBackup({ repo: 'GameRecomp', destinationRoot: path.join(gitRepo, 'backups') });
    assert.equal(badDest.status, 400);
    assert.equal(badDest.json.code, 'INVALID_DRIVE_DESTINATION');

    const parentDest = await postBackup({ repo: 'GameRecomp', destinationRoot: tmp });
    assert.equal(parentDest.status, 400);
    assert.equal(parentDest.json.code, 'INVALID_DRIVE_DESTINATION');

    // Unit check detectDriveCandidates returns empty when none exist
    assert.deepEqual(detectDriveCandidates({ extraHomeDir: path.join(tmp, 'nohome'), checkExists: () => false }), []);

    // First backup on Git repo: copies hero.png + v1.xdelta, ignores node_modules/build-dev/.env
    const run1 = await postBackup({ repo: 'GameRecomp', phaseLabel: 'Fase 1', destinationRoot: driveDest });
    assert.equal(run1.status, 200);
    assert.equal(run1.json.copiedCount, 2);
    assert.equal(run1.json.skippedUnchangedCount, 0);
    assert.ok(run1.json.destinationDir.includes('AGY-Carbon-Backups'));
    assert.ok(fs.existsSync(path.join(run1.json.destinationDir, 'backup-manifest.json')));
    assert.ok(fs.existsSync(path.join(run1.json.destinationDir, 'hd_textures', 'hero.png')));
    assert.ok(fs.existsSync(path.join(run1.json.destinationDir, 'patches', 'v1.xdelta')));
    assert.ok(!fs.existsSync(path.join(run1.json.destinationDir, '.env')));

    // Second backup unchanged -> incremental skip without creating empty folder!
    const run2 = await postBackup({ repo: 'GameRecomp', phaseLabel: 'Fase 2', destinationRoot: driveDest });
    assert.equal(run2.status, 200);
    assert.equal(run2.json.copiedCount, 0);
    assert.equal(run2.json.skippedUnchangedCount, 2);
    assert.equal(run2.json.destinationDir, null);

    // Modify 1 file -> copies only 1
    fs.writeFileSync(path.join(gitRepo, 'hd_textures', 'hero.png'), Buffer.from([137, 80, 78, 71, 9, 9, 9, 9]));
    const run3 = await postBackup({ repo: 'GameRecomp', phaseLabel: 'Fase 3', destinationRoot: driveDest });
    assert.equal(run3.status, 200);
    assert.equal(run3.json.copiedCount, 1);
    assert.equal(run3.json.skippedUnchangedCount, 1);

    // Non-Git repo backup
    const nonGitRun = await postBackup({ repo: 'GuJian-Translation', destinationRoot: path.join(tmp, 'CustomBackup') });
    assert.equal(nonGitRun.status, 200);
    assert.equal(nonGitRun.json.copiedCount, 1);
    assert.ok(fs.existsSync(path.join(nonGitRun.json.destinationDir, 'textures', 'ui.dds')));

    // Direct call edge check: maxFileSizeMb excludes huge file (set limit 0 -> clamps to 1MB, test with 1.2MB file at 1MB limit)
    fs.writeFileSync(path.join(nonGitRepo, 'textures', 'big.dds'), Buffer.alloc(1.2 * 1024 * 1024, 7));
    const sizeFiltered = await runBridgeDriveBackup(
      { repo: 'GuJian-Translation', destinationRoot: path.join(tmp, 'SizeLimit'), maxFileSizeMb: 1 },
      { config, store },
    );
    assert.equal(sizeFiltered.statusCode, 200);
    assert.equal(sizeFiltered.body.copiedCount, 1);

    // Racy-clean fast-path: aged mtime skips re-hashing unchanged files
    const agedTime = new Date(Date.now() - 10_000);
    fs.utimesSync(path.join(nonGitRepo, 'textures', 'ui.dds'), agedTime, agedTime);
    const agedDest = path.join(tmp, 'AgedBackup');
    const aged1 = await runBridgeDriveBackup({ repo: 'GuJian-Translation', destinationRoot: agedDest, maxFileSizeMb: 1 }, { config, store });
    assert.equal(aged1.statusCode, 200);
    assert.equal(aged1.body.copiedCount, 1);
    const aged2 = await runBridgeDriveBackup({ repo: 'GuJian-Translation', destinationRoot: agedDest, maxFileSizeMb: 1 }, { config, store });
    assert.equal(aged2.statusCode, 200);
    assert.equal(aged2.body.copiedCount, 0);
    assert.equal(aged2.body.skippedUnchangedCount, 1);

    // Destination I/O error returns structured 500 DRIVE_BACKUP_FAILED
    const fileAsDir = path.join(tmp, 'blocked-dest-file');
    fs.writeFileSync(fileAsDir, 'not a directory', 'utf8');
    const ioErr = await postBackup({ repo: 'GameRecomp', destinationRoot: fileAsDir });
    assert.equal(ioErr.status, 500);
    assert.equal(ioErr.json.code, 'DRIVE_BACKUP_FAILED');
  } finally {
    executor.shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('4. extension/logic.js handles URL parsing, turn classification, disconnect detection, stall backoff, and diagnostics', () => {
  // URL chatId extraction
  assert.equal(Logic.extractGeminiChatId('https://gemini.google.com/app/abc123def'), 'abc123def');
  assert.equal(Logic.extractGeminiChatId('https://gemini.google.com/u/1/app/conv999'), 'conv999');
  assert.equal(Logic.extractGeminiChatId('https://gemini.google.com/gem/gem123/chat456'), 'chat456');
  assert.equal(Logic.extractGeminiChatId('https://gemini.google.com/app'), 'draft');
  assert.equal(Logic.extractGeminiChatId('https://example.com/app/abc'), null);

  // Turn classification: PT-BR & EN PHASE_HANDOFF vs ALL_COMPLETE
  const handoffPt = Logic.classifyAssistantTurn(
    'Fase 1 concluída com todos os testes passando.\n\nQuer que eu vá para a Fase 2 agora?',
  );
  assert.equal(handoffPt.kind, 'PHASE_HANDOFF');
  assert.equal(handoffPt.completedPhase, '1');
  assert.equal(handoffPt.nextPhase, '2');

  const handoffEn = Logic.classifyAssistantTurn(
    'Phase 2 is complete and verified.\n\nShall I proceed to Phase 3?',
  );
  assert.equal(handoffEn.kind, 'PHASE_HANDOFF');
  assert.equal(handoffEn.completedPhase, '2');
  assert.equal(handoffEn.nextPhase, '3');

  const allDonePt = Logic.classifyAssistantTurn(
    'Resumo final: Todas as fases foram concluídas e validadas com sucesso. 100% do plano concluído.',
  );
  assert.equal(allDonePt.kind, 'ALL_COMPLETE');

  const allDoneEn = Logic.classifyAssistantTurn('Summary: All phases are complete and tested.');
  assert.equal(allDoneEn.kind, 'ALL_COMPLETE');

  const normalTurn = Logic.classifyAssistantTurn('Aqui está a explicação de como o módulo funciona.');
  assert.equal(normalTurn.kind, 'NORMAL');

  // Disconnect signal detection
  assert.equal(Logic.detectDisconnectSignal({ snackbarText: 'Algo deu errado. Tente novamente.' }).detected, true);
  assert.equal(Logic.detectDisconnectSignal({ retryButtonLabel: 'Try again' }).detected, true);
  assert.equal(Logic.detectDisconnectSignal({ alertText: 'Perda de conexão com o servidor.' }).detected, true);
  assert.equal(Logic.detectDisconnectSignal({ snackbarText: 'Tudo certo por aqui' }).detected, false);

  // Stall & recovery with exponential backoff and circuit breaker
  const now = 1_000_000;
  const bridgeStatus = {
    activeCycles: [{ id: 'cyc_1', title: 'Task', repoName: 'repo', repoPath: 'C:\\src\\repo', status: 'awaiting_review', updatedAt: new Date(now - 45_000).toISOString() }],
    bridgeConfig: { stallTimeoutSec: 35 },
  };
  const chatConfig = { autoReconnect: true, boundRepo: 'C:\\src\\repo', stallTimeoutMs: 35_000, maxAutoRecoveries: 4 };

  // Blocked while streaming or typing
  assert.equal(Logic.evaluateStallAndRecovery({ bridgeStatus, chatConfig, tabRuntime: { isStreaming: true }, nowMs: now }).shouldRecover, false);
  assert.equal(Logic.evaluateStallAndRecovery({ bridgeStatus, chatConfig, tabRuntime: { userTypingActive: true }, nowMs: now }).shouldRecover, false);

  // Triggers on awaiting_review stall
  const rec = Logic.evaluateStallAndRecovery({ bridgeStatus, chatConfig, tabRuntime: { isStreaming: false, consecutiveAutoRecoveries: 0 }, nowMs: now });
  assert.equal(rec.shouldRecover, true);
  assert.equal(rec.reason, 'awaiting_review_stalled');
  assert.equal(rec.nextBackoffMs, 50_000);

  // Backoff cooldown blocks immediate retry
  const cooling = Logic.evaluateStallAndRecovery({
    bridgeStatus,
    chatConfig,
    tabRuntime: { isStreaming: false, consecutiveAutoRecoveries: 1, lastAutoRecoveryAt: now - 10_000 },
    nowMs: now,
  });
  assert.equal(cooling.shouldRecover, false);
  assert.equal(cooling.reason, 'cooldown_active');

  // Circuit breaker stops after maxAutoRecoveries
  const tripped = Logic.evaluateStallAndRecovery({
    bridgeStatus,
    chatConfig,
    tabRuntime: { isStreaming: false, consecutiveAutoRecoveries: 4 },
    nowMs: now,
  });
  assert.equal(tripped.shouldRecover, false);
  assert.equal(tripped.circuitBreakerOpen, true);

  // Prompt builders & diagnostic report codes (Sybill-safe natural pt-BR)
  const forbiddenBridgeRe = /poll_cycle|submit_review|start_cycle|list_cycles/i;
  const forbiddenOverrideRe = /sem parar para pedir confirma/i;

  const recPrompt = Logic.buildRecoveryPrompt({ reason: 'awaiting_review_stalled', cycle: { id: 'cyc_1', title: 'Task' } });
  assert.ok(recPrompt.includes('cyc_1'));
  assert.ok(recPrompt.includes('Task'));
  assert.ok(!recPrompt.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(recPrompt));
  assert.ok(!forbiddenOverrideRe.test(recPrompt));

  const recPromptNoLabel = Logic.buildRecoveryPrompt({ reason: 'awaiting_review_stalled', cycle: { id: 'cyc_2' } });
  assert.ok(recPromptNoLabel.includes('o ciclo cyc_2,'));
  assert.ok(!recPromptNoLabel.includes('('));
  assert.ok(!recPromptNoLabel.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(recPromptNoLabel));

  const recPromptNoCycle = Logic.buildRecoveryPrompt({ reason: 'awaiting_review_stalled' });
  assert.ok(recPromptNoCycle.includes('o último ciclo em andamento'));
  assert.ok(!recPromptNoCycle.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(recPromptNoCycle));

  const streamDropPrompt = Logic.buildRecoveryPrompt({ reason: 'stream_drop_stalled', cycle: { id: 'cyc_3', repoName: 'repo' } });
  assert.ok(streamDropPrompt.includes('cyc_3'));
  assert.ok(streamDropPrompt.includes('repo'));
  assert.ok(streamDropPrompt.includes('A conexão oscilou aqui.'));
  assert.ok(!streamDropPrompt.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(streamDropPrompt));
  assert.ok(!forbiddenOverrideRe.test(streamDropPrompt));

  const streamDropNoCycle = Logic.buildRecoveryPrompt({ reason: 'stream_drop_stalled' });
  assert.ok(streamDropNoCycle.includes('o último ciclo em andamento'));
  assert.ok(streamDropNoCycle.includes('A conexão oscilou aqui.'));
  assert.ok(!streamDropNoCycle.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(streamDropNoCycle));

  const nextPrompt = Logic.buildNextPhasePrompt({
    completedPhase: '1',
    nextPhase: '2',
    gitResult: { ok: true, repoName: 'repo', branch: 'main', headSha: 'abcdef123456', steps: { commit: { status: 'committed' }, merge: { status: 'merged' }, push: { status: 'skipped' } } },
    backupResult: { ok: true, copiedCount: 3, destinationDir: 'G:\\Meu Drive\\AGY-Carbon-Backups\\repo' },
  });
  assert.ok(nextPrompt.includes('Fase 1'));
  assert.ok(nextPrompt.includes('Fase 2'));
  assert.ok(nextPrompt.includes('3 arquivo(s)'));
  assert.ok(!nextPrompt.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(nextPrompt));
  assert.ok(!forbiddenOverrideRe.test(nextPrompt));

  const customNextPrompt = Logic.buildNextPhasePrompt({
    completedPhase: '1',
    nextPhase: '2',
    customTemplate: 'Done {completedPhase} -> {nextPhase} [{pipelineSummary}]',
  });
  assert.equal(customNextPrompt, 'Done 1 -> 2 [ok]');

  const diagOffline = Logic.formatDiagnosticReport({
    bridgeReachable: false,
    bridgeError: 'HTTP 403 INVALID_ORIGIN',
    selectorAudit: { composer: { found: false }, sendButton: { found: false }, stopButton: { found: false } },
  });
  assert.ok(diagOffline.includes('ERR_BRIDGE_OFFLINE'));
  assert.ok(diagOffline.includes('HTTP 403 INVALID_ORIGIN'));
  assert.ok(diagOffline.includes('ERR_SELECTOR_COMPOSER'));
  assert.ok(diagOffline.includes('ERR_SELECTOR_SEND'));

  const diagHealthy = Logic.formatDiagnosticReport({
    bridgeReachable: true,
    selectorAudit: { composer: { found: true }, sendButton: { found: true }, stopButton: { found: false } },
  });
  assert.ok(diagHealthy.includes('OK_HEALTHY'));
});

test('5. extension manifest, generated PNG icons, and extension JS syntax are valid', () => {
  const extDir = path.resolve(import.meta.dirname, '..', 'extension');
  const manifestPath = path.join(extDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  for (const perm of ['storage', 'tabs', 'alarms', 'sidePanel', 'scripting', 'notifications']) {
    assert.ok(manifest.permissions.includes(perm), `Missing required permission: ${perm}`);
  }
  assert.ok(manifest.host_permissions.includes('http://127.0.0.1/*'));
  assert.ok(manifest.host_permissions.includes('http://localhost/*'));
  assert.ok(manifest.host_permissions.includes('https://gemini.google.com/*'));
  assert.deepEqual(manifest.content_scripts?.[0]?.js, ['logic.js', 'content.js']);

  // Verify every file referenced by manifest.json exists on disk
  const referencedFiles = new Set([
    ...Object.values(manifest.icons || {}),
    manifest.action?.default_popup,
    ...Object.values(manifest.action?.default_icon || {}),
    manifest.side_panel?.default_path,
    manifest.background?.service_worker,
    ...(manifest.content_scripts || []).flatMap((cs) => cs.js || []),
  ]);
  for (const rel of referencedFiles) {
    assert.ok(rel, 'Manifest file reference must be non-empty');
    assert.ok(fs.existsSync(path.join(extDir, rel)), `Referenced extension file missing: ${rel}`);
  }

  // Verify PNG signature and exact IHDR dimensions for all generated icon sizes
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const size of [16, 32, 48, 128]) {
    const iconPath = path.join(extDir, 'icons', `icon-${size}.png`);
    const buf = fs.readFileSync(iconPath);
    assert.ok(buf.length >= 24, `Icon too small: icon-${size}.png`);
    assert.deepEqual(buf.subarray(0, 8), PNG_SIG, `Invalid PNG signature: icon-${size}.png`);
    assert.equal(buf.toString('ascii', 12, 16), 'IHDR', `Missing IHDR chunk: icon-${size}.png`);
    assert.equal(buf.readUInt32BE(16), size, `Unexpected width for icon-${size}.png`);
    assert.equal(buf.readUInt32BE(20), size, `Unexpected height for icon-${size}.png`);
  }

  // Syntax check all extension JS files with node --check
  for (const jsFile of ['logic.js', 'background.js', 'content.js', 'popup.js']) {
    const fullPath = path.join(extDir, jsFile);
    execFileSync(process.execPath, ['--check', fullPath], { windowsHide: true });
  }

  // Pure-chat skip & repo auto-inference / unbound behavior
  const pureChatPlan = Logic.resolvePipelineTarget({
    chatConfig: { boundRepo: '', doCommit: false, doMerge: false, doPush: false, doDriveBackup: false },
  });
  assert.equal(pureChatPlan.skip, true);

  const singleActivePlan = Logic.resolvePipelineTarget({
    chatConfig: { boundRepo: '', doCommit: true },
    bridgeStatus: {
      activeCycles: [{ id: 'c1', repoPath: 'C:\\src\\RepoA', repoName: 'RepoA' }],
      recentCycles: [],
      repos: [{ name: 'RepoA', path: 'C:\\src\\RepoA' }, { name: 'RepoB', path: 'C:\\src\\RepoB' }],
    },
  });
  assert.equal(singleActivePlan.skip, false);
  assert.equal(singleActivePlan.repo, 'C:\\src\\RepoA');

  const singleRecentPlan = Logic.resolvePipelineTarget({
    chatConfig: { boundRepo: '', doDriveBackup: true, doCommit: false },
    bridgeStatus: {
      activeCycles: [],
      recentCycles: [{ id: 'c1', repoName: 'RepoB' }, { id: 'c2', repoName: 'RepoB' }],
      repos: [{ name: 'RepoA', path: 'C:\\src\\RepoA' }, { name: 'RepoB', path: 'C:\\src\\RepoB' }],
    },
  });
  assert.equal(singleRecentPlan.repo, 'RepoB');

  const singleRepoPlan = Logic.resolvePipelineTarget({
    chatConfig: { boundRepo: '', doCommit: true },
    bridgeStatus: {
      activeCycles: [],
      recentCycles: [{ id: 'c1', repoName: 'RepoA' }, { id: 'c2', repoName: 'RepoB' }],
      repos: [{ name: 'RepoOnly', path: 'C:\\src\\RepoOnly' }],
    },
  });
  assert.equal(singleRepoPlan.repo, 'C:\\src\\RepoOnly');

  const unresolvedPlan = Logic.resolvePipelineTarget({
    chatConfig: { boundRepo: '', doCommit: true },
    bridgeStatus: {
      activeCycles: [],
      recentCycles: [{ id: 'c1', repoName: 'RepoA' }, { id: 'c2', repoName: 'RepoB' }],
      repos: [{ name: 'RepoA', path: 'C:\\src\\RepoA' }, { name: 'RepoB', path: 'C:\\src\\RepoB' }],
    },
  });
  assert.equal(unresolvedPlan.skip, false);
  assert.equal(unresolvedPlan.repo, '');

  const unboundNoInferPlan = Logic.resolvePipelineTarget({
    chatConfig: { boundRepo: '', doCommit: true },
    allowUnboundInference: false,
    bridgeStatus: {
      activeCycles: [{ id: 'other', repoPath: 'C:\\src\\OtherRepo', status: 'executing' }],
      recentCycles: [],
      repos: [{ name: 'OtherRepo', path: 'C:\\src\\OtherRepo' }],
    },
  });
  assert.equal(unboundNoInferPlan.skip, false);
  assert.equal(unboundNoInferPlan.repo, '');

  const unboundInferAllowedPlan = Logic.resolvePipelineTarget({
    chatConfig: { boundRepo: '', doCommit: true },
    allowUnboundInference: true,
    bridgeStatus: {
      activeCycles: [{ id: 'other', repoPath: 'C:\\src\\OtherRepo', status: 'executing' }],
      recentCycles: [],
      repos: [{ name: 'OtherRepo', path: 'C:\\src\\OtherRepo' }],
    },
  });
  assert.equal(unboundInferAllowedPlan.skip, false);
  assert.equal(unboundInferAllowedPlan.repo, 'C:\\src\\OtherRepo');

  // Regression checks from /analise review
  const auxVerbHandoff = Logic.classifyAssistantTurn('A fase foi concluída.\n\nQuer que eu vá para a fase 2?');
  assert.equal(auxVerbHandoff.kind, 'PHASE_HANDOFF');
  assert.equal(auxVerbHandoff.completedPhase, null);
  assert.equal(auxVerbHandoff.nextPhase, '2');

  const auxVerbEnHandoff = Logic.classifyAssistantTurn('The phase is complete.\n\nReady to move to phase 2?');
  assert.equal(auxVerbEnHandoff.kind, 'PHASE_HANDOFF');
  assert.equal(auxVerbEnHandoff.completedPhase, null);
  assert.equal(auxVerbEnHandoff.nextPhase, '2');

  const sparseRecentPlan = Logic.resolvePipelineTarget({
    chatConfig: { boundRepo: '', doCommit: true },
    bridgeStatus: {
      activeCycles: [],
      recentCycles: [{ id: 'c0', repoName: '' }, { id: 'c1', repoName: 'RepoB', repoPath: 'C:\\src\\RepoB' }],
      repos: [{ name: 'RepoA', path: 'C:\\src\\RepoA' }, { name: 'RepoB', path: 'C:\\src\\RepoB' }],
    },
  });
  assert.equal(sparseRecentPlan.repo, 'C:\\src\\RepoB');

  const unrelatedDisconnect = Logic.evaluateStallAndRecovery({
    bridgeStatus: { activeCycles: [] },
    chatConfig: { continuousMode: false, autoReconnect: true, boundRepo: '' },
    tabRuntime: { disconnectSignal: { detected: true, reason: 'retry_prompted' } },
  });
  assert.equal(unrelatedDisconnect.shouldRecover, false);
  assert.equal(unrelatedDisconnect.reason, 'no_active_cycle');

  const clearedCycleDisconnect = Logic.evaluateStallAndRecovery({
    bridgeStatus: { activeCycles: [] },
    chatConfig: { continuousMode: false, autoReconnect: true, boundRepo: 'C:\\src\\RepoA' },
    tabRuntime: { trackedCycleId: null, disconnectSignal: { detected: true, reason: 'retry_prompted' } },
  });
  assert.equal(clearedCycleDisconnect.shouldRecover, false);
  assert.equal(clearedCycleDisconnect.reason, 'no_active_cycle');

  assert.equal(Logic.sanitizeBridgeUrl('http://127.0.0.1:4877/'), 'http://127.0.0.1:4877');
  assert.equal(Logic.sanitizeBridgeUrl('http://localhost:4877'), 'http://localhost:4877');
  assert.equal(Logic.sanitizeBridgeUrl('https://evil.example:4877'), null);
  assert.equal(Logic.sanitizeBridgeUrl('http://192.168.1.10:4877'), null);
});

test('6. Cold /bridge/status non-blocking fallback, async drive timeout safety, edge origin, and Logic anti-hijack/loop prevention', async () => {
  // 1. DEFAULT_CHAT_CONFIG.autoReconnect defaults to false
  assert.equal(Logic.DEFAULT_CHAT_CONFIG.autoReconnect, false);

  // 2. Unbound chat non-hijack vs allowUnboundSingle: true
  const singleActiveStatus = {
    activeCycles: [
      {
        id: 'cyc_single',
        title: 'Single Task',
        repoName: 'RepoA',
        repoPath: 'C:\\src\\RepoA',
        status: 'awaiting_review',
        updatedAt: new Date(1_000_000 - 45_000).toISOString(),
      },
    ],
    bridgeConfig: { stallTimeoutSec: 35 },
  };
  assert.equal(Logic.findRelevantCycle(singleActiveStatus, { boundRepo: '' }), null);
  assert.equal(Logic.findRelevantCycle(singleActiveStatus, { boundRepo: '' }, { allowUnboundSingle: false }), null);
  assert.equal(Logic.findRelevantCycle(singleActiveStatus, { boundRepo: '' }, { allowUnboundSingle: true })?.id, 'cyc_single');

  const multiActiveStatus = {
    activeCycles: [
      ...singleActiveStatus.activeCycles,
      { id: 'cyc_two', repoName: 'RepoB', repoPath: 'C:\\src\\RepoB', status: 'executing' },
    ],
  };
  assert.equal(Logic.findRelevantCycle(multiActiveStatus, { boundRepo: '' }, { allowUnboundSingle: true }), null);

  const unboundEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: singleActiveStatus,
    chatConfig: { autoReconnect: true, boundRepo: '', stallTimeoutMs: 35_000 },
    tabRuntime: { isStreaming: false, consecutiveAutoRecoveries: 0 },
    nowMs: 1_000_000,
  });
  assert.equal(unboundEval.shouldRecover, false);
  assert.equal(unboundEval.reason, 'healthy');

  // 3. cycle_already_prompted prevents infinite 35s loop once Carbon replies
  const cycle = singleActiveStatus.activeCycles[0];
  const cycleStamp = `${cycle.id}@${cycle.updatedAt}`;
  const alreadyPrompted = Logic.evaluateStallAndRecovery({
    bridgeStatus: singleActiveStatus,
    chatConfig: { autoReconnect: true, boundRepo: 'C:\\src\\RepoA', stallTimeoutMs: 35_000 },
    tabRuntime: {
      isStreaming: false,
      consecutiveAutoRecoveries: 0,
      lastRecoveredCycleStamp: cycleStamp,
      lastAutoRecoveryAt: 960_000,
      lastTurnSettledAt: 970_000,
    },
    nowMs: 1_000_000,
  });
  assert.equal(alreadyPrompted.shouldRecover, false);
  assert.equal(alreadyPrompted.reason, 'cycle_already_prompted');

  // New cycle updatedAt resets stamp match and allows recovery if stalled again
  const nextRoundStatus = {
    ...singleActiveStatus,
    activeCycles: [{ ...cycle, updatedAt: new Date(1_000_000 - 40_000).toISOString() }],
  };
  const nextRoundEval = Logic.evaluateStallAndRecovery({
    bridgeStatus: nextRoundStatus,
    chatConfig: { autoReconnect: true, boundRepo: 'C:\\src\\RepoA', stallTimeoutMs: 35_000 },
    tabRuntime: {
      isStreaming: false,
      consecutiveAutoRecoveries: 0,
      lastRecoveredCycleStamp: cycleStamp,
      lastAutoRecoveryAt: 960_000,
      lastTurnSettledAt: 970_000,
    },
    nowMs: 1_000_000,
  });
  assert.equal(nextRoundEval.shouldRecover, true);
  assert.equal(nextRoundEval.reason, 'awaiting_review_stalled');

  // 4. Edge extension origin allowed, web origins strictly 403 INVALID_ORIGIN
  assert.equal(
    verifyBridgeAccess({
      method: 'GET',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:4877', origin: 'edge-extension://abcdefghijklmnopabcdefghijklmnop' },
    }).ok,
    true,
  );
  const badHttps = verifyBridgeAccess({
    method: 'GET',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:4877', origin: 'https://gemini.google.com' },
  });
  assert.equal(badHttps.ok, false);
  assert.equal(badHttps.code, 'INVALID_ORIGIN');

  // 5. detectDriveCandidatesAsync enforces perProbeTimeoutMs without stalling
  const tmp = makeTempDir('bridge-async-');
  const fakeHome = path.join(tmp, 'home');
  const fastDrive = path.join(fakeHome, 'Google Drive');
  fs.mkdirSync(fastDrive, { recursive: true });
  try {
    const t0 = Date.now();
    const detected = await detectDriveCandidatesAsync({
      extraHomeDir: fakeHome,
      perProbeTimeoutMs: 25,
      checkExistsAsync: async (p) => {
        if (p.toLowerCase() === fastDrive.toLowerCase()) return true;
        await new Promise((r) => {
          const timer = setTimeout(r, 1500);
          timer.unref?.();
        });
        return true;
      },
    });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 900, `detectDriveCandidatesAsync took too long: ${elapsedMs}ms`);
    assert.deepEqual(detected, [fastDrive]);

    // 6. Cold GET /bridge/status returns <600ms with warming fallback when repo/drive probes are slow
    const repo = path.join(tmp, 'slow-repo');
    const dataDir = path.join(tmp, 'data');
    initRepo(repo);
    const config = loadConfig({ allowedRepos: [repo], host: '127.0.0.1', port: 0, noAuth: true, ignoreConfigFile: true });
    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config });

    resetBridgeStatusCaches();
    let resolveSlowRepo;
    let resolveSlowDrive;
    const slowRepoGate = new Promise((r) => {
      resolveSlowRepo = r;
    });
    const slowDriveGate = new Promise((r) => {
      resolveSlowDrive = r;
    });

    const invokeStatus = () =>
      new Promise((resolve) => {
        let statusCode = 0;
        let payload = null;
        const req = {
          method: 'GET',
          url: '/bridge/status',
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:4877', 'x-agy-bridge-client': 'agy-local-test' },
        };
        const res = {
          writeHead: () => {},
          end: () => {},
        };
        void handleBridgeRequest(req, res, {
          pathname: '/bridge/status',
          searchParams: new URLSearchParams(),
          config,
          store,
          executor,
          readBody: async () => '',
          sendJson: (_res, status, data) => {
            statusCode = status;
            payload = data;
            resolve({ statusCode, payload });
          },
          listReposFn: async () => {
            await slowRepoGate;
            return [{ name: 'slow-repo', path: repo, isGit: true, branch: 'main', dirtyCount: 0 }];
          },
          detectDriveFn: async () => {
            await slowDriveGate;
            return [fastDrive];
          },
        });
      });

    const coldStart = Date.now();
    const coldRes = await invokeStatus();
    const coldElapsed = Date.now() - coldStart;
    assert.equal(coldRes.statusCode, 200);
    assert.ok(coldElapsed < 600, `Cold /bridge/status exceeded 600ms: ${coldElapsed}ms`);
    assert.equal(coldRes.payload.repos.length, 1);
    assert.equal(coldRes.payload.repos[0].warming, true);
    assert.equal(coldRes.payload.repos[0].isGit, true);
    assert.deepEqual(coldRes.payload.driveCandidates, []);

    // Release background warm-up and verify subsequent call returns warmed values immediately
    resolveSlowRepo();
    resolveSlowDrive();
    await new Promise((r) => setTimeout(r, 30));
    const warmRes = await invokeStatus();
    assert.equal(warmRes.statusCode, 200);
    assert.equal(warmRes.payload.repos[0].warming, undefined);
    assert.equal(warmRes.payload.repos[0].branch, 'main');
    assert.deepEqual(warmRes.payload.driveCandidates, [fastDrive]);

    // 7. Epoch guard prevents stale in-flight refresh from overwriting cache after invalidateReposInfoCache()
    resetBridgeStatusCaches();
    let releaseStale;
    const staleGate = new Promise((r) => {
      releaseStale = r;
    });
    const staleCall = getCachedReposInfo([repo], {
      budgetMs: 20,
      listReposFn: async () => {
        await staleGate;
        return [{ name: 'slow-repo', path: repo, isGit: true, branch: 'stale-branch', dirtyCount: 9 }];
      },
    });
    await staleCall;
    invalidateReposInfoCache();
    releaseStale();
    await new Promise((r) => setTimeout(r, 20));
    const postInvalidate = await getCachedReposInfo([repo], {
      budgetMs: 200,
      listReposFn: async () => [{ name: 'slow-repo', path: repo, isGit: true, branch: 'fresh-main', dirtyCount: 0 }],
    });
    assert.equal(postInvalidate[0].branch, 'fresh-main');
    assert.equal(postInvalidate[0].dirtyCount, 0);

    executor.shutdown();
  } finally {
    resetBridgeStatusCaches();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('7. Natural PT-BR/EN phase-handoff detection, [agy_no_handoff], long single-block tail, and idle Send diagnostics', () => {
  // Natural PT-BR handoffs without "que eu" and with alphanumeric phase IDs
  const h1 = Logic.classifyAssistantTurn('A Fase 1 ficou pronta! Quer ir para a próxima fase?');
  assert.equal(h1.kind, 'PHASE_HANDOFF');
  assert.equal(h1.completedPhase, '1');
  assert.equal(h1.nextPhase, '2');

  const h2 = Logic.classifyAssistantTurn('Subetapa 7D aprovada com sucesso.\n\nPosso iniciar a Subetapa 7E?');
  assert.equal(h2.kind, 'PHASE_HANDOFF');
  assert.equal(h2.completedPhase, '7d');
  assert.equal(h2.nextPhase, '7e');

  const h3 = Logic.classifyAssistantTurn('Lote 9 finalizado e validado. Podemos avançar para o Lote 10?');
  assert.equal(h3.kind, 'PHASE_HANDOFF');
  assert.equal(h3.completedPhase, '9');
  assert.equal(h3.nextPhase, '10');

  const h4 = Logic.classifyAssistantTurn('Etapa 3B verificada e com todos os testes verdes.\n\nPosso prosseguir?');
  assert.equal(h4.kind, 'PHASE_HANDOFF');
  assert.equal(h4.completedPhase, '3b');
  assert.equal(h4.nextPhase, null);

  const h5 = Logic.classifyAssistantTurn('Phase 4B passed.\n\nShould we continue to Phase 4C?');
  assert.equal(h5.kind, 'PHASE_HANDOFF');
  assert.equal(h5.completedPhase, '4b');
  assert.equal(h5.nextPhase, '4c');

  // [agy_no_handoff] suppresses handoff even when phase completion + offer are present
  const suppressed = Logic.classifyAssistantTurn(
    '[AGY_NO_HANDOFF] A Fase 1 ficou pronta! Quer ir para a próxima fase?',
  );
  assert.equal(suppressed.kind, 'NORMAL');

  // Long single-string response without \n\n (>1500 chars) still inspects the tail properly
  const filler = 'Detalhamento técnico da execução e verificação automática em ambiente limpo. '.repeat(30);
  const singleBlock = `${filler}Subetapa 3A validada com sucesso. Quer seguir para a Subetapa 3B?`;
  assert.ok(singleBlock.length > 1800);
  const hLong = Logic.classifyAssistantTurn(singleBlock);
  assert.equal(hLong.kind, 'PHASE_HANDOFF');
  assert.equal(hLong.completedPhase, '3a');
  assert.equal(hLong.nextPhase, '3b');

  // Normal prose with offer-like phrase but no completion or next-phase context does not false-positive
  const normalProse = Logic.classifyAssistantTurn('Se precisar de exemplos adicionais, podemos conversar sobre isso.');
  assert.equal(normalProse.kind, 'NORMAL');

  // Idle Send button (composer found & empty, sendButton missing with idleHidden) -> OK_HEALTHY
  const idleHealthy = Logic.collectDiagnosticCodes({
    bridgeReachable: true,
    selectorAudit: {
      composer: { found: true, empty: true },
      sendButton: { found: false, idleHidden: true },
      stopButton: { found: false },
    },
  });
  assert.deepEqual(idleHealthy, ['OK_HEALTHY']);

  // Non-empty composer with missing sendButton -> still emits ERR_SELECTOR_SEND
  const nonEmptyMissingSend = Logic.collectDiagnosticCodes({
    bridgeReachable: true,
    selectorAudit: {
      composer: { found: true, empty: false },
      sendButton: { found: false },
      stopButton: { found: false },
    },
  });
  assert.ok(nonEmptyMissingSend.includes('ERR_SELECTOR_SEND'));

  // Missing composer and missing sendButton -> emits both ERR_SELECTOR_COMPOSER and ERR_SELECTOR_SEND
  const missingBoth = Logic.collectDiagnosticCodes({
    bridgeReachable: true,
    selectorAudit: {
      composer: { found: false, empty: true },
      sendButton: { found: false, idleHidden: false },
      stopButton: { found: false },
    },
  });
  assert.ok(missingBoth.includes('ERR_SELECTOR_COMPOSER'));
  assert.ok(missingBoth.includes('ERR_SELECTOR_SEND'));

  // Cleared tabRuntime.lastPipelineErrorCode is authoritative even when recentLogs has older ERR_GIT_COMMIT
  const clearedErrCodes = Logic.collectDiagnosticCodes({
    bridgeReachable: true,
    selectorAudit: {
      composer: { found: true, empty: true },
      sendButton: { found: false, idleHidden: true },
      stopButton: { found: false },
    },
    tabRuntime: { lastPipelineErrorCode: '' },
    recentLogs: [{ code: 'ERR_GIT_COMMIT', chatId: 'chat_a', message: 'old failure' }],
    chatId: 'chat_a',
  });
  assert.deepEqual(clearedErrCodes, ['OK_HEALTHY']);

  // Without tabRuntime, recentLogs fallback is scoped by chatId
  const scopedFallback = Logic.collectDiagnosticCodes({
    bridgeReachable: true,
    selectorAudit: {
      composer: { found: true, empty: true },
      sendButton: { found: false, idleHidden: true },
      stopButton: { found: false },
    },
    tabRuntime: null,
    recentLogs: [{ code: 'ERR_GIT_COMMIT', chatId: 'other_chat', message: 'other chat failure' }],
    chatId: 'chat_a',
  });
  assert.deepEqual(scopedFallback, ['OK_HEALTHY']);

  // Regression cases from /analise: completion-word-only inflections, multi-phase recaps, transitive "Iniciar a Fase 2?", tail units
  const inflectedOnly = Logic.classifyAssistantTurn(
    'Os ajustes foram implementados e verificados. Quer que eu prossiga?',
  );
  assert.equal(inflectedOnly.kind, 'PHASE_HANDOFF');
  assert.equal(inflectedOnly.completedPhase, null);

  const inflectedDone = Logic.classifyAssistantTurn('As correções estão concluídas. Posso continuar?');
  assert.equal(inflectedDone.kind, 'PHASE_HANDOFF');

  const multiPhaseRecap = Logic.classifyAssistantTurn(
    'Fase 1 foi concluída ontem. Hoje a Fase 2 foi concluída.\n\nQuer ir para a próxima fase?',
  );
  assert.equal(multiPhaseRecap.kind, 'PHASE_HANDOFF');
  assert.equal(multiPhaseRecap.completedPhase, '2');
  assert.equal(multiPhaseRecap.nextPhase, '3');

  const transitiveStart = Logic.classifyAssistantTurn('Etapa 1 pronta.\n\nIniciar a Fase 2?');
  assert.equal(transitiveStart.kind, 'PHASE_HANDOFF');
  assert.equal(transitiveStart.completedPhase, '1');
  assert.equal(transitiveStart.nextPhase, '2');

  const tailBloco = Logic.classifyAssistantTurn('Tudo verificado.\n\nPodemos avançar para o próximo bloco?');
  assert.equal(tailBloco.kind, 'PHASE_HANDOFF');
});

test('8. content.js hot-swap teardown, DOM turn-order guard, chip extraction, idleHidden audit, and latched RECHECK_LATEST_TURN', async () => {
  const contentSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'content.js'), 'utf8');

  const NodeConst = {
    DOCUMENT_POSITION_DISCONNECTED: 1,
    DOCUMENT_POSITION_PRECEDING: 2,
    DOCUMENT_POSITION_FOLLOWING: 4,
    DOCUMENT_POSITION_CONTAINS: 8,
    DOCUMENT_POSITION_CONTAINED_BY: 16,
  };

  function makeEl({ tagName = 'DIV', attrs = {}, innerText = '', textContent = '', rect = { width: 100, height: 24 }, order = 0 } = {}) {
    const el = {
      tagName: tagName.toUpperCase(),
      attrs: { ...attrs },
      innerText,
      textContent: textContent || innerText,
      children: [],
      parentElement: null,
      isConnected: true,
      _order: order,
      _outerTurn: null,
      getAttribute(k) {
        return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
      },
      getBoundingClientRect() {
        return rect;
      },
      closest(sel) {
        if (sel.includes('agy-carbon-bridge-host')) return null;
        if (sel.includes('model-response')) return this._outerTurn || (this.tagName === 'MODEL-RESPONSE' ? this : null);
        return null;
      },
      contains(other) {
        return this === other || other?._outerTurn === this || other?.parentElement === this;
      },
      querySelector() {
        return null;
      },
      compareDocumentPosition(other) {
        if (!other || !other.isConnected) return NodeConst.DOCUMENT_POSITION_DISCONNECTED;
        if (this === other) return 0;
        if (this.contains(other)) return NodeConst.DOCUMENT_POSITION_CONTAINED_BY;
        return other._order > this._order ? NodeConst.DOCUMENT_POSITION_FOLLOWING : NodeConst.DOCUMENT_POSITION_PRECEDING;
      },
      remove() {
        this.isConnected = false;
      },
    };
    return el;
  }

  let docListeners = [];
  let runtimeListeners = [];
  const sentMessages = [];
  let clearedIntervals = 0;
  let disconnectedObservers = 0;

  const composerEl = makeEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, innerText: '', order: 100 });
  const oldModelResp = makeEl({ tagName: 'MODEL-RESPONSE', order: 10 });
  const oldMsgEl = makeEl({ tagName: 'MESSAGE-CONTENT', innerText: 'Fase 1 concluída.\n\nQuer ir para a Fase 2?', order: 11 });
  oldMsgEl._outerTurn = oldModelResp;
  const oldChipEl = makeEl({ tagName: 'BUTTON', innerText: 'Chip antigo', order: 12 });
  oldChipEl._outerTurn = oldModelResp;

  const newModelResp = makeEl({ tagName: 'MODEL-RESPONSE', order: 20 });
  const newMsgEl = makeEl({
    tagName: 'MESSAGE-CONTENT',
    innerText: 'Fase 2 concluída.\n\nTodos os testes passaram.',
    order: 21,
  });
  newMsgEl._outerTurn = newModelResp;
  const copyActionBtn = makeEl({ tagName: 'BUTTON', innerText: 'Copiar resposta', order: 22 });
  copyActionBtn._outerTurn = newModelResp;
  const followUpChipEl = makeEl({ tagName: 'BUTTON', innerText: 'Quer ir para a Fase 3?', order: 23 });
  followUpChipEl._outerTurn = newModelResp;

  let includeTrailingUserTurn = false;
  const trailingUserTurn = makeEl({ tagName: 'USER-QUERY', order: 30 });

  const selectorMap = {
    'div[contenteditable="true"][role="textbox"]': [composerEl],
    'model-response message-content': [oldMsgEl, newMsgEl],
    '.follow-up-chip, followup-suggestion button, [data-test-id*="followup" i], suggestion-chip button': [
      oldChipEl,
      copyActionBtn,
      followUpChipEl,
    ],
  };

  let fakeNow = 100_000;
  const sandbox = {
    AgyBridgeLogic: Logic,
    Node: NodeConst,
    location: { href: 'https://gemini.google.com/app/chat123' },
    Date: { now: () => fakeNow },
    setTimeout,
    clearTimeout,
    setInterval: () => 42,
    clearInterval: () => {
      clearedIntervals += 1;
    },
    MutationObserver: class {
      observe() {}
      disconnect() {
        disconnectedObservers += 1;
      }
    },
    document: {
      documentElement: {},
      body: null,
      getElementById: () => null,
      querySelectorAll(sel) {
        if (sel.includes('user-query')) {
          return includeTrailingUserTurn ? [oldModelResp, newModelResp, trailingUserTurn] : [oldModelResp, newModelResp];
        }
        return selectorMap[sel] || [];
      },
      addEventListener(ev, fn) {
        docListeners.push([ev, fn]);
      },
      removeEventListener(ev, fn) {
        docListeners = docListeners.filter((pair) => pair[0] !== ev || pair[1] !== fn);
      },
    },
    chrome: {
      runtime: {
        id: 'ext-v1',
        onMessage: {
          addListener(fn) {
            runtimeListeners.push(fn);
          },
          removeListener(fn) {
            runtimeListeners = runtimeListeners.filter((f) => f !== fn);
          },
        },
        sendMessage(msg) {
          sentMessages.push(msg);
          if (msg.type === 'CONTENT_INIT') {
            return Promise.resolve({ ok: true, chatId: 'chat123', chatConfig: { ...Logic.DEFAULT_CHAT_CONFIG, continuousMode: false } });
          }
          return Promise.resolve({ ok: true });
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  // First injection
  vm.runInContext(contentSrc, ctx);
  assert.equal(typeof sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__, 'function');
  assert.equal(docListeners.length, 3);
  assert.equal(runtimeListeners.length, 1);

  // Re-injection (hot-swap reload) tears down previous instance cleanly and attaches fresh one
  const firstTeardown = sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__;
  vm.runInContext(contentSrc, ctx);
  assert.notEqual(sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__, firstTeardown);
  assert.ok(clearedIntervals >= 1);
  assert.ok(disconnectedObservers >= 1);
  assert.equal(docListeners.length, 3);
  assert.equal(runtimeListeners.length, 1);

  // Audit reports idleHidden: true when composer is empty and sendButton is missing
  const listener = runtimeListeners[0];
  let auditReply = null;
  listener({ type: 'RUN_SELECTOR_AUDIT' }, {}, (r) => {
    auditReply = r;
  });
  assert.equal(auditReply.selectorAudit.composer.found, true);
  assert.equal(auditReply.selectorAudit.composer.empty, true);
  assert.equal(auditReply.selectorAudit.sendButton.found, false);
  assert.equal(auditReply.selectorAudit.sendButton.idleHidden, true);

  // Turn-order guard: when a user-query follows the latest model-response, no TURN_SETTLED is sent
  includeTrailingUserTurn = true;
  listener({ type: 'RECHECK_LATEST_TURN' }, {}, () => {});
  assert.equal(sentMessages.filter((m) => m.type === 'TURN_SETTLED').length, 0);

  // Remove trailing user turn: first check observes text + chip (excluding copy button & old chip), second after QUIESCENCE_MS settles
  includeTrailingUserTurn = false;
  listener({ type: 'RECHECK_LATEST_TURN' }, {}, () => {});
  fakeNow += 2600;
  // Simulate an intervening heartbeat/re-check without forceRecheck: true -> latched pendingForceRecheck must survive!
  listener({ type: 'STATE_SYNC', chatConfig: { ...Logic.DEFAULT_CHAT_CONFIG, continuousMode: true } }, {}, () => {});
  // Wait for quiescence timer callback naturally via short real delay or trigger RECHECK after advance
  await new Promise((r) => setTimeout(r, 2600));
  const settled = sentMessages.filter((m) => m.type === 'TURN_SETTLED');
  assert.equal(settled.length, 1);
  assert.ok(settled[0].text.includes('Fase 2 concluída.\n\nTodos os testes passaram.'));
  assert.ok(settled[0].text.includes('Quer ir para a Fase 3?'));
  assert.ok(!settled[0].text.includes('Copiar resposta'));
  assert.ok(!settled[0].text.includes('Chip antigo'));
  assert.equal(settled[0].forceRecheck, true);

  // Cleanup timers created inside VM
  sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__();
});

test('9. background.js handles unbound-repo/drive auto-handoff skips, catch-up RECHECK_LATEST_TURN, and duplicate dispatch guard', async () => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;

  const storageData = {};
  const tabMessages = [];
  let bgMessageListener = null;

  const openTabs = [
    { id: 11, url: 'https://gemini.google.com/app/chat_unbound', active: true, windowId: 1 },
  ];

  globalThis.chrome = {
    runtime: {
      id: 'bg-test',
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          bgMessageListener = fn;
        },
      },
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
      async get() {
        return null;
      },
      async create() {},
      async clear() {},
      onAlarm: { addListener() {} },
    },
    tabs: {
      async query() {
        return openTabs;
      },
      async update() {},
      async sendMessage(tabId, msg) {
        tabMessages.push({ tabId, msg });
        if (msg.type === 'INJECT_AND_SEND') return { ok: true, sent: true, verified: true };
        return { ok: true };
      },
    },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {},
    },
    notifications: {
      async create() {},
    },
    scripting: {
      async executeScript() {},
    },
  };

  let driveFailNoDest = false;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const makeResp = (ok, status, obj) => ({
      ok,
      status,
      async json() {
        return obj;
      },
      async text() {
        return JSON.stringify(obj);
      },
    });
    if (u.includes('/bridge/status')) {
      return makeResp(true, 200, {
        ok: true,
        bridgeVersion: '1.0.0',
        repos: [
          { name: 'RepoA', path: 'C:\\src\\RepoA' },
          { name: 'RepoB', path: 'C:\\src\\RepoB' },
        ],
        activeCycles: [],
        recentCycles: [],
        driveCandidates: [],
        bridgeConfig: { stallTimeoutSec: 35 },
      });
    }
    if (u.includes('/bridge/drive-backup') && driveFailNoDest) {
      return makeResp(false, 400, { ok: false, code: 'NO_DRIVE_DESTINATION', message: 'No drive destination' });
    }
    return makeResp(true, 200, {
      ok: true,
      steps: { commit: { status: 'clean_noop' } },
      repoName: 'RepoA',
      branch: 'main',
    });
  };

  try {
    await import(`../extension/background.js?test=${Date.now()}`);
    assert.equal(typeof bgMessageListener, 'function');

    const callBg = (msg, sender = { tab: openTabs[0] }) =>
      new Promise((resolve) => {
        bgMessageListener(msg, sender, resolve);
      });

    // 1. Settle a handoff turn while continuousMode is OFF (unbound repo, doCommit: true by default)
    const handoffText = 'Fase 1 concluída!\n\nQuer ir para a próxima fase?';
    const turnHash = Logic.fnv1aHash(`chat_unbound:${handoffText}`);
    const r1 = await callBg({ type: 'TURN_SETTLED', chatId: 'chat_unbound', url: openTabs[0].url, text: handoffText, turnHash });
    assert.equal(r1.ok, true);
    assert.equal(tabMessages.filter((m) => m.msg.type === 'INJECT_AND_SEND').length, 0);

    // 2. Toggle continuousMode ON -> triggerContinuousCatchUp sends RECHECK_LATEST_TURN
    const toggleRes = await callBg({ type: 'HUD_ACTION', chatId: 'chat_unbound', action: 'toggleContinuous' });
    assert.equal(toggleRes.chatConfig.continuousMode, true);
    assert.ok(tabMessages.some((m) => m.tabId === 11 && m.msg.type === 'RECHECK_LATEST_TURN'));

    // 3. Re-send TURN_SETTLED with forceRecheck: true -> bypasses lastTurnHash, skips unbound repo with warning, injects prompt!
    const r2 = await callBg({
      type: 'TURN_SETTLED',
      chatId: 'chat_unbound',
      url: openTabs[0].url,
      text: handoffText,
      turnHash,
      forceRecheck: true,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.classification.kind, 'PHASE_HANDOFF');
    assert.equal(tabMessages.filter((m) => m.msg.type === 'INJECT_AND_SEND').length, 1);
    assert.ok(storageData.agy_bridge_store_v1.logs.some((l) => l.code === 'WARN_PIPELINE_SKIPPED_NO_REPO'));

    // 4. Re-send same turnHash with forceRecheck: true -> blocked by lastAutoDispatchedTurnHash (never double-dispatches)
    const r3 = await callBg({
      type: 'TURN_SETTLED',
      chatId: 'chat_unbound',
      url: openTabs[0].url,
      text: handoffText,
      turnHash,
      forceRecheck: true,
    });
    assert.equal(r3.deduplicated, true);
    assert.equal(tabMessages.filter((m) => m.msg.type === 'INJECT_AND_SEND').length, 1);

    // 5. Bound repo + NO_DRIVE_DESTINATION during auto handoff -> logs WARN_DRIVE_SKIPPED_NO_DEST and still injects!
    await callBg({
      type: 'POPUP_SAVE_CHAT_CONFIG',
      chatId: 'chat_unbound',
      activeTabId: 11,
      patch: { boundRepo: 'C:\\src\\RepoA', doDriveBackup: true, continuousMode: true },
    });
    driveFailNoDest = true;
    const handoffText2 = 'Fase 2 concluída!\n\nPodemos avançar para a Fase 3?';
    const turnHash2 = Logic.fnv1aHash(`chat_unbound:${handoffText2}`);
    const r4 = await callBg({
      type: 'TURN_SETTLED',
      chatId: 'chat_unbound',
      url: openTabs[0].url,
      text: handoffText2,
      turnHash: turnHash2,
    });
    assert.equal(r4.ok, true);
    assert.equal(tabMessages.filter((m) => m.msg.type === 'INJECT_AND_SEND').length, 2);
    assert.ok(storageData.agy_bridge_store_v1.logs.some((l) => l.code === 'WARN_DRIVE_SKIPPED_NO_DEST'));
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test('10. background.js auto-handoff on unbound chat does not infer another tab executing cycle and clears stale error code', async () => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;

  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      customSelectors: { composer: '', sendButton: '' },
      chats: {
        chat_unbound_other: {
          continuousMode: true,
          boundRepo: '',
          doCommit: true,
          doMerge: false,
          doPush: false,
          doDriveBackup: false,
        },
      },
      logs: [{ code: 'ERR_GIT_COMMIT', chatId: 'chat_unbound_other', message: 'stale error' }],
    },
    agy_bridge_runtime_v1: {
      chat_unbound_other: {
        lastPipelineErrorCode: 'ERR_GIT_COMMIT',
      },
    },
  };
  const tabMessages = [];
  const fetchCalls = [];
  let bgMessageListener = null;
  let onInstalledListener = null;

  const openTabs = [
    { id: 22, url: 'https://gemini.google.com/app/chat_unbound_other', active: true, windowId: 1 },
  ];

  globalThis.chrome = {
    runtime: {
      id: 'bg-test-10',
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: {
        addListener(fn) {
          onInstalledListener = fn;
        },
      },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          bgMessageListener = fn;
        },
      },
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
      async get() {
        return null;
      },
      async create() {},
      async clear() {},
      onAlarm: { addListener() {} },
    },
    tabs: {
      async query() {
        return openTabs;
      },
      async update() {},
      async sendMessage(tabId, msg) {
        tabMessages.push({ tabId, msg });
        if (msg.type === 'INJECT_AND_SEND') return { ok: true, sent: true, verified: true };
        return { ok: true };
      },
    },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {},
    },
    notifications: {
      async create() {},
    },
    scripting: {
      async executeScript() {},
    },
  };

  globalThis.fetch = async (url) => {
    const u = String(url);
    fetchCalls.push(u);
    const makeResp = (ok, status, obj) => ({
      ok,
      status,
      async json() {
        return obj;
      },
      async text() {
        return JSON.stringify(obj);
      },
    });
    if (u.includes('/bridge/status')) {
      return makeResp(true, 200, {
        ok: true,
        bridgeVersion: '1.0.0',
        repos: [{ name: 'OtherRepo', path: 'C:\\src\\OtherRepo' }],
        activeCycles: [{ id: 'other', repoPath: 'C:\\src\\OtherRepo', status: 'executing' }],
        recentCycles: [],
        driveCandidates: [],
        bridgeConfig: { stallTimeoutSec: 35 },
      });
    }
    return makeResp(true, 200, { ok: true });
  };

  try {
    await import(`../extension/background.js?test=${Date.now()}`);
    assert.equal(typeof bgMessageListener, 'function');
    assert.equal(typeof onInstalledListener, 'function');

    const callBg = (msg, sender = { tab: openTabs[0] }) =>
      new Promise((resolve) => {
        bgMessageListener(msg, sender, resolve);
      });

    // onInstalled re-injects content scripts and schedules RECHECK_LATEST_TURN for continuousMode tabs
    onInstalledListener();
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.ok(tabMessages.some((m) => m.tabId === 22 && m.msg.type === 'RECHECK_LATEST_TURN'));

    const handoffText = 'Fase 1 concluída!\n\nPodemos avançar para a Fase 2?';
    const turnHash = Logic.fnv1aHash(`chat_unbound_other:${handoffText}`);
    const res = await callBg({
      type: 'TURN_SETTLED',
      chatId: 'chat_unbound_other',
      url: openTabs[0].url,
      text: handoffText,
      turnHash,
    });
    assert.equal(res.ok, true);
    assert.equal(res.classification.kind, 'PHASE_HANDOFF');
    assert.equal(fetchCalls.some((u) => u.includes('/bridge/git-pipeline')), false);
    assert.ok(storageData.agy_bridge_store_v1.logs.some((l) => l.code === 'WARN_PIPELINE_SKIPPED_NO_REPO'));
    assert.equal(storageData.agy_bridge_runtime_v1.chat_unbound_other.lastPipelineErrorCode, '');
    assert.equal(tabMessages.filter((m) => m.msg.type === 'INJECT_AND_SEND').length, 1);

    // Transient 409 REPO_CYCLE_EXECUTING on explicitly bound repo retries once (2500ms) and succeeds on 200
    await callBg({
      type: 'POPUP_SAVE_CHAT_CONFIG',
      chatId: 'chat_unbound_other',
      activeTabId: 22,
      patch: { boundRepo: 'C:\\src\\OtherRepo', doCommit: true, continuousMode: true },
    });
    let gitAttempts = 0;
    const prevFetchForRetry = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      const makeResp = (ok, status, obj) => ({
        ok,
        status,
        async json() {
          return obj;
        },
        async text() {
          return JSON.stringify(obj);
        },
      });
      if (u.includes('/bridge/git-pipeline')) {
        gitAttempts += 1;
        if (gitAttempts === 1) {
          return makeResp(false, 409, { ok: false, code: 'REPO_CYCLE_EXECUTING', message: 'busy' });
        }
        return makeResp(true, 200, {
          ok: true,
          steps: { commit: { status: 'clean_noop' } },
          repoName: 'OtherRepo',
          branch: 'main',
        });
      }
      return prevFetchForRetry(url);
    };
    const handoffText2 = 'Fase 2 concluída!\n\nPodemos avançar para a Fase 3?';
    const turnHash2 = Logic.fnv1aHash(`chat_unbound_other:${handoffText2}`);
    const retryOkRes = await callBg({
      type: 'TURN_SETTLED',
      chatId: 'chat_unbound_other',
      url: openTabs[0].url,
      text: handoffText2,
      turnHash: turnHash2,
    });
    assert.equal(retryOkRes.ok, true);
    assert.equal(gitAttempts, 2);
    assert.equal(tabMessages.filter((m) => m.msg.type === 'INJECT_AND_SEND').length, 2);

    // Persistent 409 REPO_CYCLE_EXECUTING fails after exactly 1 retry (2 total attempts)
    gitAttempts = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/bridge/git-pipeline')) {
        gitAttempts += 1;
        return {
          ok: false,
          status: 409,
          async json() {
            return { ok: false, code: 'REPO_CYCLE_EXECUTING', message: 'still busy' };
          },
          async text() {
            return JSON.stringify({ ok: false, code: 'REPO_CYCLE_EXECUTING', message: 'still busy' });
          },
        };
      }
      return prevFetchForRetry(url);
    };
    const handoffText3 = 'Fase 3 concluída!\n\nPodemos avançar para a Fase 4?';
    const turnHash3 = Logic.fnv1aHash(`chat_unbound_other:${handoffText3}`);
    const retryFailRes = await callBg({
      type: 'TURN_SETTLED',
      chatId: 'chat_unbound_other',
      url: openTabs[0].url,
      text: handoffText3,
      turnHash: turnHash3,
    });
    assert.equal(retryFailRes.ok, false);
    assert.equal(gitAttempts, 2);
    assert.equal(tabMessages.filter((m) => m.msg.type === 'INJECT_AND_SEND').length, 2);
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test('11. Logic.buildGeminiChatUrl and Logic.shouldKeepChatOpen validate IDs, preserve /u/<n>/ paths, and gate reopen eligibility', () => {
  assert.equal(Logic.DEFAULT_BACKGROUND_POLICY.autoReopenClosedChats, true);
  assert.equal(Logic.DEFAULT_BACKGROUND_POLICY.microWakeHiddenTabs, true);
  assert.equal(Logic.DEFAULT_BACKGROUND_POLICY.useWorkerWindow, false);
  assert.equal(Logic.DEFAULT_BACKGROUND_POLICY.workerWindowId, null);

  assert.equal(Logic.buildGeminiChatUrl(''), null);
  assert.equal(Logic.buildGeminiChatUrl('draft'), null);
  assert.equal(Logic.buildGeminiChatUrl('new'), null);
  assert.equal(Logic.buildGeminiChatUrl('abc'), null);
  assert.equal(Logic.buildGeminiChatUrl('bad/id'), null);

  assert.equal(
    Logic.buildGeminiChatUrl('9a8f21b4c011e7d2', 'https://gemini.google.com/u/1/app/9a8f21b4c011e7d2?hl=pt-BR'),
    'https://gemini.google.com/u/1/app/9a8f21b4c011e7d2?hl=pt-BR',
  );
  assert.equal(
    Logic.buildGeminiChatUrl('chat4567', 'https://gemini.google.com/u/2/gem/gem123/chat4567'),
    'https://gemini.google.com/u/2/gem/gem123/chat4567',
  );
  // Mismatched or non-Gemini or non-HTTPS savedLastUrl falls back to canonical /app/<chatId>
  assert.equal(
    Logic.buildGeminiChatUrl('9a8f21b4c011e7d2', 'https://evil.example/app/9a8f21b4c011e7d2'),
    'https://gemini.google.com/app/9a8f21b4c011e7d2',
  );
  assert.equal(
    Logic.buildGeminiChatUrl('9a8f21b4c011e7d2', 'http://gemini.google.com/u/1/app/9a8f21b4c011e7d2'),
    'https://gemini.google.com/app/9a8f21b4c011e7d2',
  );
  assert.equal(
    Logic.buildGeminiChatUrl('9a8f21b4c011e7d2', 'https://gemini.google.com/u/1/app/other_id'),
    'https://gemini.google.com/app/9a8f21b4c011e7d2',
  );

  // shouldKeepChatOpen
  assert.equal(Logic.shouldKeepChatOpen({ chatId: 'draft', chatConfig: { continuousMode: true } }), false);
  assert.equal(Logic.shouldKeepChatOpen({ chatId: '9a8f21b4c011e7d2', chatConfig: { continuousMode: true } }), true);
  assert.equal(
    Logic.shouldKeepChatOpen({
      chatId: '9a8f21b4c011e7d2',
      chatConfig: { continuousMode: false, autoReconnect: true, boundRepo: 'C:\\src\\RepoA' },
      bridgeStatus: { activeCycles: [{ id: 'c1', repoPath: 'C:\\src\\RepoA', status: 'executing' }] },
    }),
    true,
  );
  assert.equal(
    Logic.shouldKeepChatOpen({
      chatId: '9a8f21b4c011e7d2',
      chatConfig: { continuousMode: false, autoReconnect: true, boundRepo: 'C:\\src\\RepoA' },
      bridgeStatus: { activeCycles: [] },
    }),
    false,
  );
  assert.equal(
    Logic.shouldKeepChatOpen({
      chatId: '9a8f21b4c011e7d2',
      chatConfig: { continuousMode: false, autoReconnect: true, boundRepo: '' },
      bridgeStatus: { activeCycles: [{ id: 'c1', repoPath: 'C:\\src\\RepoA', status: 'executing' }] },
    }),
    false,
  );
});

test('12. content.js PULL_TAB_SNAPSHOT (0-FPS hidden DOM traversal), synchronous STEP_* RPCs, and agy-keepalive port lifecycle', () => {
  const contentSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'content.js'), 'utf8');

  const NodeConst = {
    ELEMENT_NODE: 1,
    TEXT_NODE: 3,
    DOCUMENT_POSITION_DISCONNECTED: 1,
    DOCUMENT_POSITION_PRECEDING: 2,
    DOCUMENT_POSITION_FOLLOWING: 4,
    DOCUMENT_POSITION_CONTAINS: 8,
    DOCUMENT_POSITION_CONTAINED_BY: 16,
  };

  function makeText(val) {
    return { nodeType: 3, nodeValue: val, textContent: val };
  }
  function makeDomEl({
    tagName = 'DIV',
    id = '',
    attrs = {},
    hidden = false,
    childNodes = [],
    rect = { width: 0, height: 0 },
    style = { display: 'block', visibility: 'visible' },
    order = 0,
  } = {}) {
    const el = {
      nodeType: 1,
      id,
      tagName: tagName.toUpperCase(),
      attrs: { ...attrs },
      hidden,
      innerText: '',
      _textContent: '',
      childNodes: [...childNodes],
      isConnected: true,
      _order: order,
      _outerTurn: null,
      _style: style,
      _dispatched: [],
      classList: {
        _set: new Set(['ql-blank']),
        remove(c) {
          this._set.delete(c);
        },
        contains(c) {
          return this._set.has(c);
        },
      },
      get textContent() {
        if (this.childNodes.length > 0) {
          return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? '').join('');
        }
        return this._textContent;
      },
      set textContent(v) {
        this._textContent = String(v || '');
        this.childNodes = [];
      },
      appendChild(child) {
        this.childNodes.push(child);
        return child;
      },
      focus() {},
      click() {
        // simulate send clearing composer & triggering stop button
        if (typeof this._onClick === 'function') this._onClick();
      },
      dispatchEvent(ev) {
        this._dispatched.push(ev);
        return true;
      },
      getAttribute(k) {
        return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
      },
      getBoundingClientRect() {
        return rect;
      },
      closest(sel) {
        if (sel.includes('agy-carbon-bridge-host')) return this.id === 'agy-carbon-bridge-host' ? this : null;
        if (sel.includes('model-response')) return this._outerTurn || (this.tagName === 'MODEL-RESPONSE' ? this : null);
        if (sel.includes('rich-textarea')) return this._richTa || null;
        return null;
      },
      contains(other) {
        return this === other || other?._outerTurn === this;
      },
      querySelector() {
        return null;
      },
      compareDocumentPosition(other) {
        if (!other || !other.isConnected) return NodeConst.DOCUMENT_POSITION_DISCONNECTED;
        if (this === other) return 0;
        return other._order > this._order ? NodeConst.DOCUMENT_POSITION_FOLLOWING : NodeConst.DOCUMENT_POSITION_PRECEDING;
      },
      remove() {
        this.isConnected = false;
      },
    };
    return el;
  }

  const richTa = makeDomEl({ tagName: 'RICH-TEXTAREA', order: 99 });
  const composerEl = makeDomEl({
    tagName: 'DIV',
    attrs: { contenteditable: 'true', role: 'textbox' },
    rect: { width: 0, height: 0 },
    order: 100,
  });
  composerEl._richTa = richTa;

  let stopVisible = false;
  let stopParentHidden = false;
  const stopWrapper = makeDomEl({ tagName: 'DIV', order: 102 });
  const stopEl = makeDomEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Stop' }, rect: { width: 0, height: 0 }, order: 102 });
  stopEl.parentElement = stopWrapper;
  const sendEl = makeDomEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Enviar' }, rect: { width: 0, height: 0 }, order: 101 });
  sendEl._onClick = () => {
    composerEl.textContent = '';
    stopVisible = true;
  };

  let chipMounted = false;
  let userTurnAfterModel = false;
  const followUpChip = makeDomEl({
    tagName: 'BUTTON',
    attrs: { class: 'follow-up-chip' },
    childNodes: [makeText('Avançar para a Fase 2')],
    order: 12,
  });
  const laterUserQuery = makeDomEl({ tagName: 'USER-QUERY', order: 15 });

  const modelResp = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 10 });
  const msgEl = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    rect: { width: 0, height: 0 },
    order: 11,
    childNodes: [
      makeDomEl({ tagName: 'P', childNodes: [makeText('Fase 1'), makeDomEl({ tagName: 'BR' }), makeText('concluída.   ')] }),
      makeDomEl({ tagName: 'SCRIPT', childNodes: [makeText('ignored script')] }),
      makeDomEl({ tagName: 'DIV', attrs: { 'aria-hidden': 'true' }, childNodes: [makeText('ignored aria-hidden')] }),
      makeDomEl({
        tagName: 'TABLE',
        childNodes: [
          makeDomEl({
            tagName: 'TR',
            childNodes: [
              makeDomEl({ tagName: 'TD', childNodes: [makeText('Status')] }),
              makeDomEl({ tagName: 'TD', childNodes: [makeText('OK')] }),
            ],
          }),
        ],
      }),
      makeDomEl({ tagName: 'P', childNodes: [makeText('Quer ir para a Fase 2?')] }),
    ],
  });
  msgEl._outerTurn = modelResp;

  let runtimeListeners = [];
  let portDisconnected = false;
  let portMessages = [];
  const fakePort = {
    name: 'agy-keepalive',
    onDisconnect: { addListener() {} },
    postMessage(m) {
      portMessages.push(m);
    },
    disconnect() {
      portDisconnected = true;
    },
  };

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }

  let composerPresent = true;
  let docListeners = {};
  const sandbox = {
    AgyBridgeLogic: Logic,
    Node: NodeConst,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    getComputedStyle: (el) => {
      if (el === stopWrapper && stopParentHidden) return { display: 'none', visibility: 'visible' };
      return el?._style || { display: 'block', visibility: 'visible' };
    },
    location: { href: 'https://gemini.google.com/u/1/app/hiddenchat123' },
    Date: { now: () => 50_000 },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document: {
      hidden: true,
      hasFocus: () => false,
      documentElement: {},
      body: null,
      createElement: (tag) => makeDomEl({ tagName: tag }),
      getElementById: () => null,
      querySelectorAll(sel) {
        if (sel.includes('user-query')) return userTurnAfterModel ? [modelResp, laterUserQuery] : [modelResp];
        if (sel === 'model-response message-content') return [msgEl];
        if (sel.includes('follow-up-chip')) return chipMounted ? [followUpChip] : [];
        if (sel === 'div[contenteditable="true"][role="textbox"]') return composerPresent ? [composerEl] : [];
        if (sel === 'button[aria-label*="Enviar" i]') return [sendEl];
        if (sel === 'button[aria-label*="Stop" i]') return stopVisible ? [stopEl] : [];
        return [];
      },
      addEventListener(ev, fn) {
        (docListeners[ev] ||= []).push(fn);
      },
      removeEventListener() {},
    },
    chrome: {
      runtime: {
        id: 'ext-v2',
        connect(opts) {
          assert.equal(opts.name, 'agy-keepalive');
          return fakePort;
        },
        onMessage: {
          addListener(fn) {
            runtimeListeners.push(fn);
          },
          removeListener(fn) {
            runtimeListeners = runtimeListeners.filter((f) => f !== fn);
          },
        },
        sendMessage() {
          return Promise.resolve({ ok: true });
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(contentSrc, ctx);

  const listener = runtimeListeners[0];
  let snapReply = null;
  const isAsyncPull = listener({ type: 'PULL_TAB_SNAPSHOT' }, {}, (r) => {
    snapReply = r;
  });
  assert.equal(isAsyncPull, false);
  assert.equal(snapReply.ok, true);
  assert.equal(snapReply.hidden, true);
  assert.equal(snapReply.chatId, 'hiddenchat123');
  assert.equal(snapReply.assistantText, 'Fase 1\nconcluída.\n\nStatus OK\n\nQuer ir para a Fase 2?');
  assert.ok(snapReply.turnHash);

  // Late-mounting follow-up chip must be picked up even when msgEl.textContent is unchanged
  chipMounted = true;
  let chipSnap = null;
  listener({ type: 'PULL_TAB_SNAPSHOT' }, {}, (r) => {
    chipSnap = r;
  });
  assert.ok(chipSnap.assistantText.includes('Avançar para a Fase 2'));
  assert.notEqual(chipSnap.turnHash, snapReply.turnHash);
  chipMounted = false;

  // Ancestor display:none on stop button must be treated as hidden even when document.hidden === true
  stopVisible = true;
  stopParentHidden = true;
  let hiddenStopSnap = null;
  listener({ type: 'PULL_TAB_SNAPSHOT' }, {}, (r) => {
    hiddenStopSnap = r;
  });
  assert.equal(hiddenStopSnap.isStreaming, false);
  stopVisible = false;
  stopParentHidden = false;

  // Appended <user-query> after <model-response> must invalidate cached pull and return empty assistantText
  userTurnAfterModel = true;
  let userTurnSnap = null;
  listener({ type: 'PULL_TAB_SNAPSHOT' }, {}, (r) => {
    userTurnSnap = r;
  });
  assert.equal(userTurnSnap.assistantText, '');
  assert.equal(userTurnSnap.turnHash, '');
  userTurnAfterModel = false;

  // Synchronous STEP_INSERT_PROMPT -> STEP_SUBMIT_PROMPT -> STEP_VERIFY_PROMPT with hidden=true & rect=0x0
  let insReply = null;
  assert.equal(
    listener({ type: 'STEP_INSERT_PROMPT', prompt: 'Linha 1\nLinha 2' }, {}, (r) => {
      insReply = r;
    }),
    false,
  );
  assert.equal(insReply.ok, true);
  assert.equal(insReply.inserted, true);
  assert.equal(composerEl.classList.contains('ql-blank'), false);
  assert.equal(composerEl.childNodes.length, 2);
  assert.ok(composerEl._dispatched.some((e) => e.type === 'beforeinput'));
  assert.ok(composerEl._dispatched.some((e) => e.type === 'input'));
  assert.ok(composerEl._dispatched.some((e) => e.type === 'change'));
  assert.ok(richTa._dispatched.some((e) => e.type === 'input'));

  let subReply = null;
  assert.equal(
    listener({ type: 'STEP_SUBMIT_PROMPT' }, {}, (r) => {
      subReply = r;
    }),
    false,
  );
  assert.equal(subReply.ok, true);
  assert.equal(subReply.clickedButton, true);
  assert.equal(subReply.immediateVerified, true);
  // Click path must NOT also fire synthetic Enter keydown on composer
  assert.equal(composerEl._dispatched.some((e) => e.type === 'keydown'), false);

  let verReply = null;
  assert.equal(
    listener({ type: 'STEP_VERIFY_PROMPT' }, {}, (r) => {
      verReply = r;
    }),
    false,
  );
  assert.equal(verReply.ok, true);
  assert.equal(verReply.verified, true);

  // Synthetic untrusted input event (isTrusted: false) must NOT trip userTypingActive
  for (const fn of docListeners.input || []) {
    fn({ isTrusted: false, target: composerEl });
  }
  let postSyntheticSnap = null;
  listener({ type: 'PULL_TAB_SNAPSHOT' }, {}, (r) => {
    postSyntheticSnap = r;
  });
  assert.equal(postSyntheticSnap.userTypingActive, false);

  // Unmounted/null composer must NOT falsely report verified=true when not streaming
  stopVisible = false;
  composerPresent = false;
  let missingCompVer = null;
  listener({ type: 'STEP_VERIFY_PROMPT' }, {}, (r) => {
    missingCompVer = r;
  });
  assert.equal(missingCompVer.ok, false);
  assert.equal(missingCompVer.verified, false);

  sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__();
  assert.equal(portDisconnected, true);
});

test('13. background.js 2-stage injectPromptIntoTab uses unfocused Micro-Wake (focused: false) on minimized/inactive tab and restores previous active tab', async () => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;

  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      backgroundPolicy: { ...Logic.DEFAULT_BACKGROUND_POLICY },
      chats: {
        chat_wake1234: {
          continuousMode: true,
          boundRepo: '',
          doCommit: false,
          doMerge: false,
          doPush: false,
          doDriveBackup: false,
        },
      },
      logs: [],
    },
  };

  let winState = 'minimized';
  let winFocused = false;
  const windowUpdates = [];
  const tabUpdates = [];
  const stepCalls = [];
  let bgMessageListener = null;

  const tabsState = [
    { id: 10, url: 'https://example.com', active: true, windowId: 7 },
    { id: 20, url: 'https://gemini.google.com/u/1/app/chat_wake1234', active: false, windowId: 7 },
  ];

  globalThis.chrome = {
    runtime: {
      id: 'bg-test-13',
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          bgMessageListener = fn;
        },
      },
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
      async get() {
        return null;
      },
      async create() {},
      async clear() {},
      onAlarm: { addListener() {} },
    },
    windows: {
      async get(id) {
        return { id, state: winState, focused: winFocused };
      },
      async update(id, opts) {
        windowUpdates.push({ id, opts });
        if (opts.state) winState = opts.state;
        if (opts.focused !== undefined) winFocused = opts.focused;
        return { id, state: winState, focused: winFocused };
      },
    },
    tabs: {
      async get(id) {
        return tabsState.find((t) => t.id === id) || null;
      },
      async query(q) {
        if (q?.windowId === 7 && q?.active) return tabsState.filter((t) => t.windowId === 7 && t.active);
        return tabsState.filter((t) => t.url.includes('gemini.google.com'));
      },
      async update(id, opts) {
        tabUpdates.push({ id, opts });
        if (opts.active === true) {
          for (const t of tabsState) {
            if (t.windowId === 7) t.active = t.id === id;
          }
        }
        return tabsState.find((t) => t.id === id) || null;
      },
      async sendMessage(tabId, msg) {
        if (tabId !== 20) return { ok: false };
        stepCalls.push(msg.type);
        const tab = tabsState.find((t) => t.id === 20);
        const isWoken = winState === 'normal' && Boolean(tab?.active);
        if (msg.type === 'STEP_INSERT_PROMPT') return { ok: true, inserted: true };
        if (msg.type === 'STEP_SUBMIT_PROMPT') return { ok: true, clickedButton: true, immediateVerified: false };
        if (msg.type === 'STEP_VERIFY_PROMPT') {
          return isWoken ? { ok: true, sent: true, verified: true } : { ok: false, sent: false, verified: false, reason: 'send_unverified' };
        }
        return { ok: true };
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    notifications: { async create() {} },
    scripting: { async executeScript() {} },
  };

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { ok: true, repos: [], activeCycles: [], recentCycles: [], driveCandidates: [], bridgeConfig: { stallTimeoutSec: 35 } };
    },
  });

  try {
    await import(`../extension/background.js?test13=${Date.now()}`);
    const callBg = (msg, sender = { tab: tabsState[1] }) =>
      new Promise((resolve) => {
        bgMessageListener(msg, sender, resolve);
      });

    const handoffText = 'Fase 1 concluída!\n\nQuer ir para a Fase 2?';
    const turnHash = Logic.fnv1aHash(`chat_wake1234:${handoffText}`);
    const res = await callBg({
      type: 'TURN_SETTLED',
      chatId: 'chat_wake1234',
      url: tabsState[1].url,
      text: handoffText,
      turnHash,
    });

    assert.equal(res.ok, true);
    assert.equal(res.classification.kind, 'PHASE_HANDOFF');
    // Window was unminimized with focused: false (never stole focus!)
    assert.ok(windowUpdates.some((u) => u.id === 7 && u.opts.state === 'normal' && u.opts.focused === false));
    assert.equal(windowUpdates.some((u) => u.opts.focused === true), false);
    // Tab 20 was temporarily activated, then Tab 10 was restored as active!
    assert.ok(tabUpdates.some((u) => u.id === 20 && u.opts.active === true));
    assert.ok(tabUpdates.some((u) => u.id === 10 && u.opts.active === true));
    assert.equal(tabsState[0].active, true);
    assert.equal(tabsState[1].active, false);
    assert.ok(storageData.agy_bridge_store_v1.logs.some((l) => l.code === 'MICRO_WAKE_SENT'));
    assert.equal(storageData.agy_bridge_store_v1.chats.chat_wake1234.lastUrl, 'https://gemini.google.com/u/1/app/chat_wake1234');
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test('14. background.js SW active poller auto-reopens closed chats preserving /u/1/ URL and settles PHASE_HANDOFF via PULL_TAB_SNAPSHOT without content push', async () => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;

  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      backgroundPolicy: { ...Logic.DEFAULT_BACKGROUND_POLICY },
      chats: {
        closed_chat_01: {
          continuousMode: true,
          autoReconnect: true,
          boundRepo: '',
          doCommit: false,
          doMerge: false,
          doPush: false,
          doDriveBackup: false,
          lastUrl: 'https://gemini.google.com/u/1/app/closed_chat_01',
          label: 'Closed Multi-Account Chat',
        },
        open_pull_chat: {
          continuousMode: true,
          autoReconnect: true,
          boundRepo: '',
          doCommit: false,
          doMerge: false,
          doPush: false,
          doDriveBackup: false,
          lastUrl: 'https://gemini.google.com/u/1/app/open_pull_chat',
        },
      },
      logs: [],
    },
  };

  const openTabs = [
    { id: 33, url: 'https://gemini.google.com/u/1/app/open_pull_chat', active: false, windowId: 1 },
  ];
  const createdTabs = [];
  const stepDispatches = [];
  let alarmListener = null;

  const handoffText = 'Fase 4 concluída.\n\nPodemos avançar para a Fase 5?';
  const expectedHash = Logic.fnv1aHash(`open_pull_chat:${handoffText}`);

  globalThis.chrome = {
    runtime: {
      id: 'bg-test-14',
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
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
      async get() {
        return null;
      },
      async create() {},
      async clear() {},
      onAlarm: {
        addListener(fn) {
          alarmListener = fn;
        },
      },
    },
    tabs: {
      async query() {
        return openTabs;
      },
      async create(opts) {
        const tab = { id: 100 + createdTabs.length, ...opts };
        createdTabs.push(tab);
        openTabs.push(tab);
        return tab;
      },
      async update() {},
      async sendMessage(tabId, msg) {
        if (tabId === 33 && msg.type === 'PULL_TAB_SNAPSHOT') {
          return {
            ok: true,
            chatId: 'open_pull_chat',
            url: openTabs[0].url,
            hidden: true,
            isStreaming: false,
            userTypingActive: false,
            selectorAudit: { composer: { found: true, empty: true }, sendButton: { found: false, idleHidden: true } },
            disconnectSignal: { detected: false },
            assistantText: handoffText,
            turnHash: expectedHash,
          };
        }
        if (tabId === 33 && msg.type === 'STEP_INSERT_PROMPT') {
          stepDispatches.push(msg);
          return { ok: true, inserted: true };
        }
        if (tabId === 33 && msg.type === 'STEP_SUBMIT_PROMPT') {
          return { ok: true, clickedButton: true, immediateVerified: true };
        }
        return { ok: true };
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    notifications: { async create() {} },
    scripting: { async executeScript() {} },
  };

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { ok: true, repos: [], activeCycles: [], recentCycles: [], driveCandidates: [], bridgeConfig: { stallTimeoutSec: 35 } };
    },
  });

  try {
    await import(`../extension/background.js?test14=${Date.now()}`);
    assert.equal(typeof alarmListener, 'function');

    // First poll: auto-reopens closed_chat_01 preserving /u/1/app/closed_chat_01 and observes open_pull_chat hash
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(createdTabs.length, 1);
    assert.equal(createdTabs[0].url, 'https://gemini.google.com/u/1/app/closed_chat_01');
    assert.equal(createdTabs[0].active, false);
    assert.equal(createdTabs[0].pinned, true);
    assert.ok(storageData.agy_bridge_store_v1.logs.some((l) => l.code === 'CHAT_AUTO_REOPENED' && l.chatId === 'closed_chat_01'));
    assert.equal(stepDispatches.length, 0);

    // Wait >= 2400ms for SW-side quiescence, then trigger poll again -> settles & dispatches PHASE_HANDOFF!
    await new Promise((r) => setTimeout(r, 2500));
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(stepDispatches.length, 1);
    assert.ok(stepDispatches[0].prompt.includes('Fase 4'));
    assert.ok(stepDispatches[0].prompt.includes('Fase 5'));
    assert.equal(storageData.agy_bridge_runtime_v1.open_pull_chat.lastAutoDispatchedTurnHash, expectedHash);
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test('15. background.js handles POPUP_SAVE_BG_POLICY, POPUP_MOVE_TO_WORKER_WINDOW, POPUP_REOPEN_CLOSED_NOW, POPUP_OPEN_SAVED_CHAT, pendingUrl, null chatId hygiene, and windows.onRemoved', async () => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;

  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      backgroundPolicy: { ...Logic.DEFAULT_BACKGROUND_POLICY },
      chats: {
        cont_open_01: {
          continuousMode: true,
          autoReconnect: true,
          lastUrl: 'https://gemini.google.com/u/1/app/cont_open_01',
        },
        cont_closed_02: {
          continuousMode: true,
          autoReconnect: true,
          lastUrl: 'https://gemini.google.com/u/2/app/cont_closed_02',
        },
        paused_chat_03: {
          continuousMode: false,
          autoReconnect: false,
          lastUrl: 'https://gemini.google.com/app/paused_chat_03',
        },
      },
      logs: [],
    },
  };

  let nextWinId = 500;
  let nextTabId = 200;
  const windowsMap = new Map([[1, { id: 1, state: 'normal', focused: true }]]);
  const openTabs = [
    { id: 101, url: '', pendingUrl: 'https://gemini.google.com/u/1/app/cont_open_01', active: false, windowId: 1 },
  ];
  const createdWindows = [];
  const movedTabs = [];
  const createdTabs = [];
  const updatedTabs = [];
  let bgMessageListener = null;
  let windowRemovedListener = null;
  let alarmListener = null;
  let fetchCount = 0;

  globalThis.chrome = {
    runtime: {
      id: 'bg-test-15',
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          bgMessageListener = fn;
        },
      },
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
      async get() {
        return null;
      },
      async create() {},
      async clear() {},
      onAlarm: {
        addListener(fn) {
          alarmListener = fn;
        },
      },
    },
    windows: {
      onRemoved: {
        addListener(fn) {
          windowRemovedListener = fn;
        },
      },
      async get(id) {
        const w = windowsMap.get(id);
        if (!w) throw new Error('window not found');
        return w;
      },
      async create(opts) {
        const id = nextWinId++;
        const win = { id, state: 'normal', focused: Boolean(opts.focused), tabs: [] };
        windowsMap.set(id, win);
        if (opts.url) {
          const t = { id: nextTabId++, url: '', pendingUrl: opts.url, active: true, windowId: id };
          openTabs.push(t);
          win.tabs.push(t);
        } else if (opts.tabId) {
          const existing = openTabs.find((t) => t.id === opts.tabId);
          if (existing) {
            existing.windowId = id;
            win.tabs.push(existing);
          }
        }
        createdWindows.push({ id, opts });
        return win;
      },
      async update(id, opts) {
        const w = windowsMap.get(id);
        if (w) Object.assign(w, opts);
        return w || null;
      },
    },
    tabs: {
      async get(id) {
        return openTabs.find((t) => t.id === id) || null;
      },
      async query(q) {
        if (q?.active && q?.currentWindow) return openTabs.slice(0, 1);
        return openTabs;
      },
      async create(opts) {
        const t = { id: nextTabId++, url: '', pendingUrl: opts.url, active: Boolean(opts.active), windowId: opts.windowId || 1 };
        openTabs.push(t);
        createdTabs.push(t);
        return t;
      },
      async move(tabId, opts) {
        const t = openTabs.find((x) => x.id === tabId);
        if (t && opts?.windowId != null) t.windowId = opts.windowId;
        movedTabs.push({ tabId, opts });
        return t || null;
      },
      async update(id, opts) {
        updatedTabs.push({ id, opts });
        return openTabs.find((t) => t.id === id) || null;
      },
      async sendMessage() {
        return { ok: false };
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    notifications: { async create() {} },
    scripting: { async executeScript() {} },
  };

  globalThis.fetch = async () => {
    fetchCount += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, repos: [], activeCycles: [], recentCycles: [], driveCandidates: [], bridgeConfig: { stallTimeoutSec: 35 } };
      },
    };
  };

  try {
    await import(`../extension/background.js?test15=${Date.now()}`);
    const callBg = (msg, sender = {}) =>
      new Promise((resolve) => {
        bgMessageListener(msg, sender, resolve);
      });

    // 1. Null chatId heartbeat on root Gemini URL must NOT create a bogus "null" runtime entry
    await callBg(
      { type: 'CONTENT_HEARTBEAT', chatId: null, url: 'https://gemini.google.com/', isStreaming: false, userTypingActive: false },
      { tab: { id: 99, url: 'https://gemini.google.com/' } },
    );
    assert.equal(Object.hasOwn(storageData.agy_bridge_runtime_v1 || {}, 'null'), false);

    // 2. pendingUrl open-tab detection surfaces cont_open_01 in openChatIds
    const snap1 = await callBg({ type: 'POPUP_GET_STATE', activeTabId: 101 });
    assert.deepEqual(snap1.openChatIds, ['cont_open_01']);

    // 3. POPUP_SAVE_BG_POLICY updates backgroundPolicy flags
    const savedPolicySnap = await callBg({
      type: 'POPUP_SAVE_BG_POLICY',
      policy: { autoReopenClosedChats: false, microWakeHiddenTabs: false },
      activeTabId: 101,
    });
    assert.equal(savedPolicySnap.store.backgroundPolicy.autoReopenClosedChats, false);
    assert.equal(savedPolicySnap.store.backgroundPolicy.microWakeHiddenTabs, false);

    // 4. POPUP_MOVE_TO_WORKER_WINDOW creates unfocused worker window, opens closed continuous chat, and moves open continuous tab
    const workerRes = await callBg({ type: 'POPUP_MOVE_TO_WORKER_WINDOW', activeChatId: 'cont_open_01', activeTabId: 101 });
    assert.equal(workerRes.ok, true);
    assert.equal(workerRes.windowId, 500);
    assert.equal(workerRes.openedCount, 1);
    assert.equal(workerRes.movedCount, 1);
    assert.equal(createdWindows[0].opts.focused, false);
    assert.equal(createdWindows[0].opts.url, 'https://gemini.google.com/u/2/app/cont_closed_02');
    assert.equal(movedTabs[0].opts.windowId, 500);
    assert.equal(storageData.agy_bridge_store_v1.backgroundPolicy.useWorkerWindow, true);
    assert.equal(storageData.agy_bridge_store_v1.backgroundPolicy.workerWindowId, 500);

    // 5. POPUP_OPEN_SAVED_CHAT creates a tab for paused_chat_03, and POPUP_REOPEN_CLOSED_NOW skips paused chat
    const reopenRes = await callBg({ type: 'POPUP_REOPEN_CLOSED_NOW', activeTabId: 101 });
    assert.equal(reopenRes.ok, true);
    assert.equal(reopenRes.reopenedCount, 0);

    const openPausedRes = await callBg({ type: 'POPUP_OPEN_SAVED_CHAT', chatId: 'paused_chat_03', activeTabId: 101 });
    assert.equal(openPausedRes.ok, true);
    assert.ok(createdTabs.some((t) => t.pendingUrl === 'https://gemini.google.com/app/paused_chat_03' && t.active === true));

    // 6. windows.onRemoved resets workerWindowId to null
    windowsMap.delete(500);
    windowRemovedListener(500);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(storageData.agy_bridge_store_v1.backgroundPolicy.workerWindowId, null);

    // 7. Idle poll with only paused chats and 0 open tabs must NOT hit loopback /bridge/status
    storageData.agy_bridge_store_v1.chats = { paused_chat_03: storageData.agy_bridge_store_v1.chats.paused_chat_03 };
    openTabs.length = 0;
    fetchCount = 0;
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(fetchCount, 0);
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});
