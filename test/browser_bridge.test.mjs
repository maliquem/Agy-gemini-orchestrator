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
  BridgeEventHub,
  computeCycleProgress,
  detectDriveCandidates,
  detectDriveCandidatesAsync,
  generateRemoteBridgeToken,
  getCachedReposInfo,
  handleBridgeRequest,
  invalidateReposInfoCache,
  loadBridgeConfig,
  resetBridgeStatusCaches,
  runBridgeDriveBackup,
  saveBridgeConfig,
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
    assert.ok(Array.isArray(lightJson.recentTerminalCycles));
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
  assert.ok(recPrompt.startsWith(Logic.ORCHESTRATOR_MENTION_PREFIX));
  assert.ok(recPrompt.includes('cyc_1'));
  assert.ok(recPrompt.includes('Task'));
  assert.ok(!recPrompt.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(recPrompt));
  assert.ok(!forbiddenOverrideRe.test(recPrompt));

  const recPromptNoLabel = Logic.buildRecoveryPrompt({ reason: 'awaiting_review_stalled', cycle: { id: 'cyc_2' } });
  assert.ok(recPromptNoLabel.startsWith(Logic.ORCHESTRATOR_MENTION_PREFIX));
  assert.ok(recPromptNoLabel.includes('o ciclo cyc_2,'));
  assert.ok(!recPromptNoLabel.includes('('));
  assert.ok(!recPromptNoLabel.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(recPromptNoLabel));

  const recPromptNoCycle = Logic.buildRecoveryPrompt({ reason: 'awaiting_review_stalled' });
  assert.ok(recPromptNoCycle.startsWith(Logic.ORCHESTRATOR_MENTION_PREFIX));
  assert.ok(recPromptNoCycle.includes('o último ciclo em andamento'));
  assert.ok(!recPromptNoCycle.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(recPromptNoCycle));

  const streamDropPrompt = Logic.buildRecoveryPrompt({ reason: 'stream_drop_stalled', cycle: { id: 'cyc_3', repoName: 'repo' } });
  assert.ok(streamDropPrompt.startsWith(Logic.ORCHESTRATOR_MENTION_PREFIX));
  assert.ok(streamDropPrompt.includes('cyc_3'));
  assert.ok(streamDropPrompt.includes('repo'));
  assert.ok(streamDropPrompt.includes('A conexão oscilou aqui.'));
  assert.ok(!streamDropPrompt.includes('[AGY Carbon Bridge]'));
  assert.ok(!forbiddenBridgeRe.test(streamDropPrompt));
  assert.ok(!forbiddenOverrideRe.test(streamDropPrompt));

  const streamDropNoCycle = Logic.buildRecoveryPrompt({ reason: 'stream_drop_stalled' });
  assert.ok(streamDropNoCycle.startsWith(Logic.ORCHESTRATOR_MENTION_PREFIX));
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
  assert.ok(nextPrompt.startsWith(Logic.ORCHESTRATOR_MENTION_PREFIX));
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
  assert.ok(customNextPrompt.startsWith(Logic.ORCHESTRATOR_MENTION_PREFIX));
  assert.equal(customNextPrompt, '@Agy Gemini Orchestrator Done 1 -> 2 [ok]');

  assert.equal(Logic.ORCHESTRATOR_MENTION, '@Agy Gemini Orchestrator');
  assert.equal(Logic.ORCHESTRATOR_MENTION_PREFIX, '@Agy Gemini Orchestrator ');
  assert.equal(Logic.ensureOrchestratorMention(''), '');
  assert.equal(Logic.ensureOrchestratorMention('   '), '');
  assert.equal(Logic.ensureOrchestratorMention('Teste'), '@Agy Gemini Orchestrator Teste');
  assert.equal(Logic.ensureOrchestratorMention('@Agy Gemini Orchestrator Teste'), '@Agy Gemini Orchestrator Teste');
  assert.equal(
    Logic.ensureOrchestratorMention('@agy   gemini orchestrator   Linha 1\nLinha 2'),
    '@Agy Gemini Orchestrator Linha 1\nLinha 2',
  );
  assert.equal(Logic.ensureOrchestratorMention('@Agy Gemini Orchestrator'), '@Agy Gemini Orchestrator ');
  assert.equal(
    Logic.ensureOrchestratorMention('@Agy Gemini Orchestrator, avance para a Fase 2'),
    '@Agy Gemini Orchestrator avance para a Fase 2',
  );
  assert.equal(
    Logic.ensureOrchestratorMention('@Agy Gemini Orchestrator: continue'),
    '@Agy Gemini Orchestrator continue',
  );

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
  assert.equal(docListeners.length, 5);
  assert.equal(runtimeListeners.length, 1);

  // Re-injection (hot-swap reload) tears down previous instance cleanly and attaches fresh one
  const firstTeardown = sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__;
  vm.runInContext(contentSrc, ctx);
  assert.notEqual(sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__, firstTeardown);
  assert.ok(clearedIntervals >= 1);
  assert.ok(disconnectedObservers >= 1);
  assert.equal(docListeners.length, 5);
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

test('12. content.js PULL_TAB_SNAPSHOT (0-FPS hidden DOM traversal), STEP_* RPCs, and agy-keepalive port lifecycle', async () => {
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
  let textareaActive = false;
  let textareaEl = makeDomEl({ tagName: 'TEXTAREA', attrs: { 'aria-label': 'Prompt' }, rect: { width: 120, height: 40 }, order: 100 });
  textareaEl.value = '';
  let mentionOverlayVisible = false;
  let mentionOptClicked = false;
  let inlineMentionChipEl = null;
  let isDocHidden = true;
  let isDocFocused = false;
  let execCalls = [];
  let execResultFn = null;
  const mentionOptEl = makeDomEl({
    tagName: 'MAT-OPTION',
    attrs: { role: 'option' },
    childNodes: [makeText('@Agy Gemini Orchestrator')],
    rect: { width: 120, height: 32 },
    order: 200,
  });
  mentionOptEl._onClick = () => {
    mentionOptClicked = true;
    if (textareaActive) {
      textareaEl.value = '@Agy Gemini Orchestrator';
      return;
    }
    composerEl.textContent = '';
    if (inlineMentionChipEl) {
      composerEl.appendChild(inlineMentionChipEl);
    }
  };
  composerEl.querySelector = (sel) => {
    if (sel.includes('data-mention') && inlineMentionChipEl && inlineMentionChipEl.attrs?.class === 'mention' && composerEl.childNodes.includes(inlineMentionChipEl)) {
      return inlineMentionChipEl;
    }
    return null;
  };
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
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document: {
      get hidden() {
        return isDocHidden;
      },
      hasFocus: () => isDocFocused,
      documentElement: {},
      body: null,
      createElement: (tag) => makeDomEl({ tagName: tag }),
      createTextNode: (txt) => makeText(txt),
      createRange: () => ({ selectNodeContents() {} }),
      execCommand: (cmd, showUi, val) => {
        execCalls.push({ cmd, val });
        if (typeof execResultFn === 'function') return execResultFn(cmd, val);
        return false;
      },
      getElementById: () => null,
      querySelectorAll(sel) {
        if (sel.includes('user-query')) return userTurnAfterModel ? [modelResp, laterUserQuery] : [modelResp];
        if (sel === 'model-response message-content') return [msgEl];
        if (sel.includes('follow-up-chip')) return chipMounted ? [followUpChip] : [];
        if (sel === 'div[contenteditable="true"][role="textbox"]') return composerPresent && !textareaActive ? [composerEl] : [];
        if (sel === 'textarea[aria-label]') return composerPresent && textareaActive ? [textareaEl] : [];
        if (sel === 'button[aria-label*="Enviar" i]') return [sendEl];
        if (sel === 'button[aria-label*="Stop" i]') return stopVisible ? [stopEl] : [];
        if (sel.includes('.cdk-overlay-container [role="option"]')) return mentionOverlayVisible ? [mentionOptEl] : [];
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

  try {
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

  // Synchronous STEP_INSERT_PROMPT -> STEP_RESOLVE_MENTION -> STEP_SUBMIT_PROMPT -> STEP_VERIFY_PROMPT with hidden=true & rect=0x0
  let insReply = null;
  assert.equal(
    listener({ type: 'STEP_INSERT_PROMPT', prompt: 'Linha 1\nLinha 2' }, {}, (r) => {
      insReply = r;
    }),
    false,
  );
  assert.equal(insReply.ok, true);
  assert.equal(insReply.inserted, true);
  assert.equal(insReply.twoPhaseMention, true);
  assert.equal(composerEl.classList.contains('ql-blank'), false);
  assert.equal(composerEl.childNodes.length, 1);
  assert.equal(composerEl.childNodes[0].textContent, '@Agy Gemini Orchestrator');
  assert.ok(composerEl._dispatched.some((e) => e.type === 'beforeinput'));
  assert.ok(composerEl._dispatched.some((e) => e.type === 'input'));
  assert.ok(composerEl._dispatched.some((e) => e.type === 'change'));
  assert.ok(richTa._dispatched.some((e) => e.type === 'input'));

  const sendAsyncStep = (msg) =>
    new Promise((resolve) => {
      const ret = listener(msg, {}, (r) => resolve({ ret, reply: r }));
      assert.equal(ret, true, `${msg.type} must return true for async sendResponse`);
    });

  // STEP_RESOLVE_MENTION without overlay appends pending body without clicking option
  const { reply: resolveNoopReply } = await sendAsyncStep({ type: 'STEP_RESOLVE_MENTION', mentionWaitMs: 0 });
  assert.equal(resolveNoopReply.ok, true);
  assert.equal(resolveNoopReply.resolvedChip, false);
  assert.equal(mentionOptClicked, false);
  assert.equal(composerEl.childNodes.length, 3);
  assert.equal(composerEl.childNodes[1].textContent, ' Linha 1');
  assert.equal(composerEl.childNodes[2].textContent, 'Linha 2');

  // STEP_RESOLVE_MENTION with visible .cdk-overlay-container option clicks it & preserves prompt body
  listener({ type: 'STEP_INSERT_PROMPT', prompt: 'Linha 1\nLinha 2', force: true }, {}, () => {});
  mentionOverlayVisible = true;
  const { reply: resolveChipReply } = await sendAsyncStep({ type: 'STEP_RESOLVE_MENTION', mentionWaitMs: 50 });
  assert.equal(resolveChipReply.ok, true);
  assert.equal(resolveChipReply.resolvedChip, true);
  assert.equal(mentionOptClicked, true);
  assert.equal(composerEl.childNodes[0].textContent, 'Linha 1');
  assert.equal(composerEl.childNodes[1].textContent, 'Linha 2');

  // STEP_RESOLVE_MENTION with inline mention chip (including non-matching class) preserves chip node and multi-line body
  listener({ type: 'STEP_INSERT_PROMPT', prompt: 'Linha 1\nLinha 2', force: true }, {}, () => {});
  mentionOptClicked = false;
  inlineMentionChipEl = makeDomEl({
    tagName: 'SPAN',
    attrs: { class: 'ql-mention-blot' },
    childNodes: [makeText('@Agy Gemini Orchestrator')],
    order: 101,
  });
  const { reply: resolveInlineChipReply } = await sendAsyncStep({ type: 'STEP_RESOLVE_MENTION', mentionWaitMs: 50 });
  assert.equal(resolveInlineChipReply.ok, true);
  assert.equal(resolveInlineChipReply.resolvedChip, true);
  assert.equal(mentionOptClicked, true);
  assert.equal(composerEl.childNodes[0], inlineMentionChipEl);
  assert.equal(composerEl.childNodes[1].textContent, ' Linha 1');
  assert.equal(composerEl.childNodes[2].tagName.toUpperCase(), 'P');
  assert.equal(composerEl.childNodes[2].textContent, 'Linha 2');

  // Guarded rejection (composer_not_empty without force) must NOT overwrite pendingMentionBody
  let guardRejectedReply = null;
  listener({ type: 'STEP_INSERT_PROMPT', prompt: 'Stale Rejected Body' }, {}, (r) => {
    guardRejectedReply = r;
  });
  assert.equal(guardRejectedReply.ok, false);
  assert.equal(guardRejectedReply.reason, 'composer_not_empty');
  inlineMentionChipEl = null;
  composerEl.textContent = '';
  const { reply: staleCheckReply } = await sendAsyncStep({ type: 'STEP_RESOLVE_MENTION', mentionWaitMs: 50 });
  assert.equal(staleCheckReply.ok, true);
  assert.equal(staleCheckReply.resolvedChip, true);
  assert.equal(composerEl.textContent, '');

  // Unconditional 2-phase execCommand('insertText') path and dom_direct fallback
  mentionOverlayVisible = false;
  isDocHidden = false;
  isDocFocused = true;
  execCalls = [];
  execResultFn = (_cmd, val) => {
    const p = makeDomEl({ tagName: 'P', childNodes: [makeText(val)] });
    composerEl.appendChild(p);
    return true;
  };
  let focusedReply = null;
  listener({ type: 'STEP_INSERT_PROMPT', prompt: 'Corpo focado', force: true }, {}, (r) => {
    focusedReply = r;
  });
  assert.equal(focusedReply.ok, true);
  assert.equal(focusedReply.insertionTier, 'execCommand');
  await sendAsyncStep({ type: 'STEP_RESOLVE_MENTION', mentionWaitMs: 0 });
  assert.deepEqual(
    execCalls.map((c) => c.val),
    ['@Agy Gemini Orchestrator', ' Corpo focado'],
  );

  composerEl.textContent = '';
  execCalls = [];
  execResultFn = () => false;
  let partialFailReply = null;
  listener({ type: 'STEP_INSERT_PROMPT', prompt: 'Fallback focado', force: true }, {}, (r) => {
    partialFailReply = r;
  });
  assert.equal(partialFailReply.ok, true);
  assert.equal(partialFailReply.insertionTier, 'dom_direct');
  await sendAsyncStep({ type: 'STEP_RESOLVE_MENTION', mentionWaitMs: 0 });
  assert.equal(composerEl.childNodes[0].textContent, '@Agy Gemini Orchestrator');
  assert.equal(composerEl.childNodes[1].textContent, ' Fallback focado');
  isDocHidden = true;
  isDocFocused = false;
  execResultFn = null;

  // TEXTAREA composer path for STEP_INSERT_PROMPT + STEP_RESOLVE_MENTION (native textarea has no @ mention chip overlay)
  mentionOverlayVisible = false;
  textareaActive = true;
  let taInsReply = null;
  listener({ type: 'STEP_INSERT_PROMPT', prompt: 'Corpo textarea', force: true }, {}, (r) => {
    taInsReply = r;
  });
  assert.equal(taInsReply.ok, true);
  assert.equal(textareaEl.value, '@Agy Gemini Orchestrator Corpo textarea');
  const { reply: taResReply } = await sendAsyncStep({ type: 'STEP_RESOLVE_MENTION', mentionWaitMs: 0 });
  assert.equal(taResReply.ok, true);
  assert.equal(taResReply.resolvedChip, false);
  assert.equal(textareaEl.value, '@Agy Gemini Orchestrator Corpo textarea');
  textareaActive = false;
  mentionOverlayVisible = false;
  composerEl.textContent = '';
  listener({ type: 'STEP_INSERT_PROMPT', prompt: 'Linha 1\nLinha 2', force: true }, {}, () => {});

  const { reply: subReply } = await sendAsyncStep({ type: 'STEP_SUBMIT_PROMPT', sendButtonWaitMs: 50 });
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
  } finally {
    sandbox.__AGY_CARBON_BRIDGE_TEARDOWN__();
  }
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
    assert.deepEqual(stepCalls.filter((t) => t.startsWith('STEP_')), [
      'STEP_INSERT_PROMPT',
      'STEP_RESOLVE_MENTION',
      'STEP_SUBMIT_PROMPT',
      'STEP_VERIFY_PROMPT',
      'STEP_VERIFY_PROMPT',
    ]);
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
    assert.ok(stepDispatches[0].prompt.startsWith('@Agy Gemini Orchestrator '));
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

test('16. Auto-clean immediate prunes superseded failed cycles and checkTestGate + /bridge/status honor cleanedHistory', async () => {
  const tmp = makeTempDir('bridge-autoclean-gate-');
  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');
  const dataDir = path.join(tmp, 'data');
  initRepo(repoA, 'main');
  initRepo(repoB, 'main');

  const config = loadConfig({
    allowedRepos: [repoA, repoB],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    ignoreConfigFile: true,
  });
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

  const getStatus = async () => {
    const r = await fetch(`${base}/bridge/status`, {
      headers: { 'X-Agy-Bridge-Client': 'agy-chrome-ext' },
    });
    return { status: r.status, json: await r.json() };
  };

  try {
    // (a) Failed cycle c1 + approved cycle c2 on repoA, plus un-superseded failed cOther on repoB
    const T1 = '2026-12-24T10:00:00.000Z';
    const T2 = '2026-12-24T10:05:00.000Z';

    const c1 = store.createCycle({ title: 'Failed old A', repo: repoA, plan: 'Fix A', executorModel: 'gemini-4-hydrogen-high' });
    store.beginRound(c1.id, { kind: 'implement', prompt: 'p1', model: 'gemini-4-hydrogen-high' });
    store.finishRound(c1.id, 1, { status: 'failed', error: 'Old failure' });
    store.getCycle(c1.id).updatedAt = T1;

    const cOther = store.createCycle({ title: 'Failed B', repo: repoB, plan: 'Fix B', executorModel: 'gemini-4-hydrogen-high' });
    store.beginRound(cOther.id, { kind: 'implement', prompt: 'pB', model: 'gemini-4-hydrogen-high' });
    store.finishRound(cOther.id, 1, { status: 'failed', error: 'Still broken on B' });
    store.getCycle(cOther.id).updatedAt = T1;

    const c2 = store.createCycle({ title: 'Approved A', repo: repoA, plan: 'Fix A v2', executorModel: 'gemini-4-hydrogen-high' });
    store.beginRound(c2.id, { kind: 'implement', prompt: 'p2', model: 'gemini-4-hydrogen-high' });
    store.finishRound(c2.id, 1, { status: 'completed', response: 'ok' });
    store.recordReview(c2.id, { verdict: 'approved', summary: 'All clean' });
    store.getCycle(c2.id).updatedAt = T2;
    store._persist();

    const pruneRes = store.pruneCompletedCycles({ policy: 'immediate', approvedCycleId: c2.id });
    assert.equal(pruneRes.removed, 2, 'immediate policy must prune approved c2 and superseded failed c1 on repoA');
    assert.equal(store.getCycle(c2.id), null);
    assert.equal(store.getCycle(c1.id), null);
    assert.ok(store.getCycle(cOther.id), 'un-superseded failed cycle on repoB must remain in state.cycles');

    const cleaned = store.listCleanedHistory(30, { fresh: true });
    const cleanedC2 = cleaned.find((e) => e.id === c2.id);
    const cleanedC1 = cleaned.find((e) => e.id === c1.id);
    assert.ok(cleanedC2 && cleanedC1);
    assert.equal(cleanedC2.repo, path.resolve(repoA));
    assert.equal(cleanedC2.repoName, 'repo-a');
    assert.equal(cleanedC1.repo, path.resolve(repoA));

    // /bridge/status merges cycles + cleanedHistory sorted descending by updatedAt
    const statusRes = await getStatus();
    assert.equal(statusRes.status, 200);
    const recentIds = statusRes.json.recentCycles.map((x) => x.id);
    assert.ok(recentIds.includes(c2.id), '/bridge/status recentCycles must include auto-cleaned approved c2');
    assert.ok(recentIds.includes(cOther.id), '/bridge/status recentCycles must include live cOther');
    const c2Entry = statusRes.json.recentCycles.find((x) => x.id === c2.id);
    assert.equal(c2Entry.repoPath, path.resolve(repoA));
    assert.equal(c2Entry.verdict, 'approved');
    assert.equal(c2Entry.verificationPassed, true);
    assert.equal(statusRes.json.recentCycles[0].id, c2.id, 'newest cycle (T2) must sort ahead of older cycles (T1)');

    // POST /bridge/git-pipeline passes for repoA (requireCleanTests: true) and still blocks repoB
    fs.writeFileSync(path.join(repoA, 'a.txt'), 'ok\n', 'utf8');
    const passA = await postGit({ repo: repoA, requireCleanTests: true, doCommit: true, doMerge: false });
    assert.equal(passA.status, 200);
    assert.equal(passA.json.ok, true);

    const blockB = await postGit({ repo: repoB, requireCleanTests: true, doCommit: false, doMerge: false });
    assert.equal(blockB.status, 412);
    assert.equal(blockB.json.code, 'TEST_GATE_FAILED');
    assert.equal(blockB.json.cycleId, cOther.id);

    // (b) Stale older failed cycle (T1) still sitting in state.cycles while newer approved (T2 > T1) is in cleanedHistory
    const T_OLD_FAIL = '2026-12-24T11:00:00.000Z';
    const T_NEW_APPROVED = '2026-12-24T11:05:00.000Z';
    const cStaleFail = store.createCycle({ title: 'Stale Fail A', repo: repoA, plan: 'Old', executorModel: 'gemini-4-hydrogen-high' });
    store.beginRound(cStaleFail.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
    store.finishRound(cStaleFail.id, 1, { status: 'failed', error: 'Stale failure' });
    store.getCycle(cStaleFail.id).updatedAt = T_OLD_FAIL;

    // (b1) cleanedHistory entry WITH full repo path
    store.state.cleanedHistory.unshift({
      id: 'cyc_clean_with_repo',
      title: 'Approved with repo',
      repo: path.resolve(repoA),
      repoName: 'repo-a',
      executorModel: 'gemini-4-hydrogen-high',
      status: 'approved',
      iteration: 1,
      maxIterations: 3,
      completedAt: T_NEW_APPROVED,
      cleanedAt: T_NEW_APPROVED,
      reason: 'auto_immediate',
      ideConversationsDeleted: false,
      summary: 'Approved',
    });
    store._persist();

    const passWithRepo = await postGit({ repo: repoA, requireCleanTests: true, doCommit: false, doMerge: false });
    assert.equal(passWithRepo.status, 200);
    assert.equal(passWithRepo.json.ok, true);

    // (b2) legacy cleanedHistory entry WITHOUT repo field (repoName-only fallback)
    store.state.cleanedHistory = [
      {
        id: 'cyc_clean_legacy_name_only',
        title: 'Approved legacy',
        repoName: 'repo-a',
        executorModel: 'gemini-4-hydrogen-high',
        status: 'approved',
        iteration: 1,
        maxIterations: 3,
        completedAt: T_NEW_APPROVED,
        cleanedAt: T_NEW_APPROVED,
        reason: 'auto_immediate',
        ideConversationsDeleted: false,
        summary: 'Approved legacy',
      },
    ];
    store._persist();

    const passLegacy = await postGit({ repo: repoA, requireCleanTests: true, doCommit: false, doMerge: false });
    assert.equal(passLegacy.status, 200);
    assert.equal(passLegacy.json.ok, true);

    // (c) Newer failed cycle (T3 > T2) in state.cycles after older approved entry (T2) in cleanedHistory MUST still block with 412
    const T_NEWER_FAIL = '2026-12-24T11:10:00.000Z';
    const cNewerFail = store.createCycle({ title: 'Newer Fail A', repo: repoA, plan: 'Regression', executorModel: 'gemini-4-hydrogen-high' });
    store.beginRound(cNewerFail.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
    store.finishRound(cNewerFail.id, 1, { status: 'failed', error: 'Fresh failure' });
    store.getCycle(cNewerFail.id).updatedAt = T_NEWER_FAIL;
    store._persist();

    const blockNewer = await postGit({ repo: repoA, requireCleanTests: true, doCommit: false, doMerge: false });
    assert.equal(blockNewer.status, 412);
    assert.equal(blockNewer.json.code, 'TEST_GATE_FAILED');
    assert.equal(blockNewer.json.cycleId, cNewerFail.id);

    // Immediate prune must also preserve cNewerFail (T3 > T2) while removing superseded cStaleFail (T1 <= T2)
    const pruneFollowup = store.pruneCompletedCycles({ policy: 'immediate' });
    assert.equal(pruneFollowup.removed, 1);
    assert.equal(pruneFollowup.removedCycles[0].id, cStaleFail.id);
    assert.ok(store.getCycle(cNewerFail.id), 'newer failed cycle (T3 > T2) must be preserved by immediate prune');

    // (d) Manual clear of a failed cycle must unblock checkTestGate (reason === 'manual' is dismissed),
    // while auto-pruned failed entries (e.g. auto_15m) still block and same-ms ties favor approved over failed.
    const manualClear = store.clearTerminalCycles({ reason: 'manual' });
    assert.ok(manualClear.removed >= 1);
    const passAfterManualClear = await postGit({ repo: repoA, requireCleanTests: true, doCommit: false, doMerge: false });
    assert.equal(passAfterManualClear.status, 200, 'manually cleared failed cycle must not trap test gate in 412');
    const statusAfterManualClear = await getStatus();
    assert.equal(
      statusAfterManualClear.json.recentCycles.some((x) => x.id === cNewerFail.id || x.id === cOther.id),
      false,
      '/bridge/status recentCycles must omit manually cleared failed entries',
    );

    const T_TIE = '2026-12-24T12:00:00.000Z';
    store.state.cleanedHistory = [
      {
        id: 'cyc_auto_fail_tie',
        title: 'Auto fail tie',
        repo: path.resolve(repoA),
        repoName: 'repo-a',
        status: 'failed',
        completedAt: T_TIE,
        cleanedAt: T_TIE,
        reason: 'auto_15m',
      },
      {
        id: 'cyc_auto_approved_tie',
        title: 'Auto approved tie',
        repo: path.resolve(repoA),
        repoName: 'repo-a',
        status: 'approved',
        completedAt: T_TIE,
        cleanedAt: T_TIE,
        reason: 'auto_immediate',
      },
    ];
    store._persist();
    const passTieCleaned = await postGit({ repo: repoA, requireCleanTests: true, doCommit: false, doMerge: false });
    assert.equal(passTieCleaned.status, 200, 'same-ms cleaned tie must favor approved over failed');

    // Auto-pruned failed cycle alone (without same-ms/newer approved) still blocks with 412
    store.state.cleanedHistory = [store.state.cleanedHistory[0]];
    store._persist();
    const blockAutoFail = await postGit({ repo: repoA, requireCleanTests: true, doCommit: false, doMerge: false });
    assert.equal(blockAutoFail.status, 412);
    assert.equal(blockAutoFail.json.code, 'TEST_GATE_FAILED');
    assert.equal(blockAutoFail.json.cycleId, 'cyc_auto_fail_tie');

    // Same-ms live approved cycle beats cleaned auto_15m failed cycle
    const cTieLiveApproved = store.createCycle({ title: 'Live Approved Tie', repo: repoA, plan: 'Win tie', executorModel: 'gemini-4-hydrogen-high' });
    store.beginRound(cTieLiveApproved.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
    store.finishRound(cTieLiveApproved.id, 1, { status: 'completed', response: 'ok' });
    store.recordReview(cTieLiveApproved.id, { verdict: 'approved', summary: 'Approved at tie' });
    store.getCycle(cTieLiveApproved.id).updatedAt = T_TIE;
    store._persist();
    const passLiveApprovedTie = await postGit({ repo: repoA, requireCleanTests: true, doCommit: false, doMerge: false });
    assert.equal(passLiveApprovedTie.status, 200, 'same-ms live approved cycle must not be beaten by cleaned failed entry');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('17. Auto-heal stale ERR_TEST_GATE / ERR_BRIDGE_OFFLINE, boundRepo switch clear, and 1-click HUD clearError', async () => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;

  const chatId = 'chat_heal_01';
  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      customSelectors: { composer: '', sendButton: '' },
      chats: {
        [chatId]: {
          continuousMode: false,
          autoReconnect: false,
          boundRepo: 'c:\\src\\agy-toolkit',
          lastUrl: `https://gemini.google.com/app/${chatId}`,
        },
      },
      logs: [],
    },
    agy_bridge_runtime_v1: {
      [chatId]: {
        chatId,
        tabId: 77,
        lastPipelineErrorCode: 'ERR_TEST_GATE',
        lastPipelineSummary: 'Latest cycle failed',
        lastTurnHash: 'old_hash',
      },
    },
  };

  const openTabs = [
    { id: 77, url: `https://gemini.google.com/app/${chatId}`, active: true, windowId: 1, status: 'complete' },
  ];
  const badgeUpdates = [];
  const tabMessages = [];
  const statusUrls = [];
  let bgMessageListener = null;
  let alarmListener = null;
  let contentCtx = null;

  let bridgeReachable = true;
  let activeCycles = [];
  let recentCycles = [
    { id: 'c_fail', repoPath: 'C:\\src\\agy-toolkit', repoName: 'agy-toolkit', status: 'failed' },
  ];

  globalThis.chrome = {
    runtime: {
      id: 'bg-test-17',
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
            if (Object.hasOwn(storageData, k)) out[k] = structuredClone(storageData[k]);
          }
          return out;
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) {
            storageData[k] = structuredClone(v);
          }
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
      async get(id) {
        return openTabs.find((t) => t.id === id) || null;
      },
      async query(q) {
        if (q?.active && q?.currentWindow) return openTabs.slice(0, 1);
        return openTabs;
      },
      async update() {},
      async sendMessage(tabId, msg) {
        tabMessages.push({ tabId, msg });
        if (msg.type === 'PULL_TAB_SNAPSHOT') {
          return {
            ok: true,
            chatId,
            url: openTabs[0].url,
            isStreaming: false,
            userTypingActive: false,
            assistantText: '',
            turnHash: '',
          };
        }
        return { ok: true };
      },
    },
    action: {
      async setBadgeText(b) {
        badgeUpdates.push(b);
      },
      async setBadgeBackgroundColor() {},
    },
    notifications: { async create() {} },
    scripting: { async executeScript() {} },
  };

  globalThis.fetch = async (url) => {
    const u = String(url);
    statusUrls.push(u);
    if (!bridgeReachable) {
      throw new Error('ECONNREFUSED');
    }
    const isLight = u.includes('light=1');
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          light: isLight,
          repos: [{ name: 'agy-toolkit', path: 'C:\\src\\agy-toolkit' }],
          activeCycles,
          recentCycles: isLight ? [] : recentCycles,
          driveCandidates: [],
          bridgeConfig: { stallTimeoutSec: 35 },
        };
      },
    };
  };

  try {
    await import(`../extension/background.js?test17=${Date.now()}`);
    const callBg = (msg, sender = { tab: openTabs[0] }) =>
      new Promise((resolve) => {
        bgMessageListener(msg, sender, resolve);
      });

    // 1. While newest recentCycle for agy-toolkit is still 'failed', ERR_TEST_GATE stays latched
    const snapStillFailed = await callBg({ type: 'POPUP_GET_STATE', activeTabId: 77 });
    assert.equal(snapStillFailed.activeTabRuntime.lastPipelineErrorCode, 'ERR_TEST_GATE');
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode, 'ERR_TEST_GATE');
    assert.ok(statusUrls.some((u) => u.endsWith('/bridge/status') && !u.includes('light=1')), 'poll must query non-light status when tab holds ERR_TEST_GATE');

    // 2. While an active executing cycle matches boundRepo, ERR_TEST_GATE stays latched even if recentCycles is empty
    activeCycles = [{ id: 'c_exec', repoPath: 'C:\\src\\agy-toolkit', repoName: 'agy-toolkit', status: 'executing' }];
    recentCycles = [];
    const snapExecuting = await callBg({ type: 'POPUP_GET_STATE', activeTabId: 77 });
    assert.equal(snapExecuting.activeTabRuntime.lastPipelineErrorCode, 'ERR_TEST_GATE');

    // 2b. While newest matching recentCycle is awaiting_review with verificationPassed === false, ERR_TEST_GATE stays latched
    activeCycles = [];
    recentCycles = [
      { id: 'c_ver_fail', repoPath: 'C:\\src\\agy-toolkit', repoName: 'agy-toolkit', status: 'awaiting_review', verificationPassed: false },
    ];
    const snapVerFailed = await callBg({ type: 'POPUP_GET_STATE', activeTabId: 77 });
    assert.equal(snapVerFailed.activeTabRuntime.lastPipelineErrorCode, 'ERR_TEST_GATE');

    // 2c. When recentCycles is full (12 items) for other repos, do not falsely heal ERR_TEST_GATE
    recentCycles = Array.from({ length: 12 }, (_, idx) => ({
      id: `c_other_${idx}`,
      repoPath: 'C:\\src\\other-repo',
      repoName: 'other-repo',
      status: 'approved',
    }));
    const snapTruncated = await callBg({ type: 'POPUP_GET_STATE', activeTabId: 77 });
    assert.equal(snapTruncated.activeTabRuntime.lastPipelineErrorCode, 'ERR_TEST_GATE');

    // 2d. Unbound chat with ERR_TEST_GATE stays latched and keeps ?light=1 during alarm poll
    const savedChatCfg = structuredClone(storageData.agy_bridge_store_v1.chats[chatId]);
    storageData.agy_bridge_store_v1.chats[chatId].boundRepo = '';
    recentCycles = [];
    statusUrls.length = 0;
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode, 'ERR_TEST_GATE');
    assert.ok(statusUrls.every((u) => u.includes('light=1')), 'unbound chat with ERR_TEST_GATE must not force non-light polling');
    storageData.agy_bridge_store_v1.chats[chatId] = savedChatCfg;

    // 3. When active executing cycle finishes and newest matching recentCycle is 'approved', POPUP_GET_STATE auto-heals
    activeCycles = [];
    recentCycles = [
      { id: 'c_ok', repoPath: 'C:\\src\\agy-toolkit', repoName: 'agy-toolkit', status: 'approved' },
      { id: 'c_fail', repoPath: 'C:\\src\\agy-toolkit', repoName: 'agy-toolkit', status: 'failed' },
    ];
    const snapHealed = await callBg({ type: 'POPUP_GET_STATE', activeTabId: 77 });
    assert.equal(snapHealed.activeTabRuntime.lastPipelineErrorCode, '');
    assert.equal(snapHealed.activeTabRuntime.lastPipelineSummary, '');
    assert.equal(snapHealed.runtimes[chatId].lastPipelineErrorCode, '');
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode, '');

    // 4. When recentCycles is empty (cleaned/no failed cycles), background alarm poll auto-heals ERR_TEST_GATE and syncs tab
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode = 'ERR_TEST_GATE';
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineSummary = 'Stale gate';
    recentCycles = [];
    tabMessages.length = 0;
    statusUrls.length = 0;
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.ok(statusUrls.some((u) => u.endsWith('/bridge/status') && !u.includes('light=1')));
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode, '');
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastPipelineSummary, '');
    assert.ok(tabMessages.some((m) => m.tabId === 77 && m.msg.type === 'STATE_SYNC' && m.msg.tabRuntime?.lastPipelineErrorCode === ''));

    // 5. Normal turn (processSettledTurn) with ERR_TEST_GATE queries non-light status, heals, and syncs tab
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode = 'ERR_TEST_GATE';
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineSummary = 'Stale gate';
    tabMessages.length = 0;
    statusUrls.length = 0;
    const normalTurnRes = await callBg({
      type: 'TURN_SETTLED',
      chatId,
      url: openTabs[0].url,
      text: 'Explicação normal sem handoff.',
      turnHash: 'normal_turn_hash_1',
    });
    assert.equal(normalTurnRes.ok, true);
    assert.ok(statusUrls.some((u) => u.endsWith('/bridge/status') && !u.includes('light=1')));
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode, '');
    assert.ok(tabMessages.some((m) => m.tabId === 77 && m.msg.type === 'STATE_SYNC' && m.msg.tabRuntime?.lastPipelineErrorCode === ''));

    // 6. ERR_BRIDGE_OFFLINE stays latched while offline and auto-heals once bridge becomes reachable
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode = 'ERR_BRIDGE_OFFLINE';
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineSummary = 'Bridge offline';
    bridgeReachable = false;
    const snapOffline = await callBg({ type: 'POPUP_GET_STATE', activeTabId: 77 });
    assert.equal(snapOffline.activeTabRuntime.lastPipelineErrorCode, 'ERR_BRIDGE_OFFLINE');
    bridgeReachable = true;
    const snapOnline = await callBg({ type: 'POPUP_GET_STATE', activeTabId: 77 });
    assert.equal(snapOnline.activeTabRuntime.lastPipelineErrorCode, '');

    // 7. POPUP_SAVE_CHAT_CONFIG changing boundRepo clears old pipeline error
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode = 'ERR_TEST_GATE';
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineSummary = 'Old repo error';
    recentCycles = [{ id: 'c_fail', repoPath: 'C:\\src\\agy-toolkit', repoName: 'agy-toolkit', status: 'failed' }];
    const savedSnap = await callBg({
      type: 'POPUP_SAVE_CHAT_CONFIG',
      chatId,
      activeTabId: 77,
      patch: { boundRepo: 'c:\\src\\other-repo' },
    });
    assert.equal(savedSnap.activeTabRuntime.lastPipelineErrorCode, '');
    assert.equal(savedSnap.activeTabRuntime.lastPipelineSummary, '');

    // 8. HUD_ACTION clearError immediately clears error, updates badge, and syncs tabs
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode = 'ERR_GIT_COMMIT';
    storageData.agy_bridge_runtime_v1[chatId].lastPipelineSummary = 'Commit falhou';
    tabMessages.length = 0;
    badgeUpdates.length = 0;
    const clearRes = await callBg({ type: 'HUD_ACTION', chatId, action: 'clearError' });
    assert.equal(clearRes.ok, true);
    assert.equal(clearRes.cleared, true);
    assert.equal(clearRes.tabRuntime.lastPipelineErrorCode, '');
    assert.equal(clearRes.tabRuntime.lastPipelineSummary, '');
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastPipelineErrorCode, '');
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastPipelineSummary, '');
    assert.ok(badgeUpdates.some((b) => b.text === ''));
    assert.ok(tabMessages.some((m) => m.tabId === 77 && m.msg.type === 'STATE_SYNC' && m.msg.tabRuntime?.lastPipelineErrorCode === ''));

    // 9. content.js HUD renders Limpar alerta when lastPipelineErrorCode is set and clears it on click
    const contentSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'content.js'), 'utf8');
    const logicSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'logic.js'), 'utf8');
    const sentHudMessages = [];
    let shadowClickListener = null;
    const fakeShadow = {
      innerHTML: '',
      addEventListener(type, fn) {
        if (type === 'click') shadowClickListener = fn;
      },
    };
    const fakeHost = {
      id: '',
      style: { cssText: '' },
      isConnected: true,
      attachShadow() {
        return fakeShadow;
      },
      remove() {},
    };
    const ctx = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      location: { href: `https://gemini.google.com/app/${chatId}` },
      document: {
        hidden: false,
        documentElement: null,
        body: { appendChild() {} },
        getElementById() {
          return null;
        },
        createElement() {
          return fakeHost;
        },
        querySelectorAll() {
          return [];
        },
        addEventListener() {},
        removeEventListener() {},
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      chrome: {
        runtime: {
          id: 'content-test-17',
          onMessage: { addListener() {} },
          async sendMessage(msg) {
            sentHudMessages.push(msg);
            if (msg.type === 'CONTENT_INIT') {
              return {
                ok: true,
                chatId,
                chatConfig: { boundRepo: 'C:\\src\\agy-toolkit', continuousMode: false },
                bridgeSummary: { ok: true, activeCycles: [] },
                tabRuntime: { lastPipelineErrorCode: 'ERR_TEST_GATE', lastPipelineSummary: 'Falha <gate>' },
              };
            }
            if (msg.type === 'HUD_ACTION' && msg.action === 'clearError') {
              return { ok: true, cleared: true, tabRuntime: { lastPipelineErrorCode: '', lastPipelineSummary: '' } };
            }
            return { ok: true };
          },
        },
      },
    };
    ctx.globalThis = ctx;
    contentCtx = ctx;
    vm.runInNewContext(logicSrc, ctx);
    vm.runInNewContext(contentSrc, ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(typeof shadowClickListener, 'function');

    // Expand drawer
    await shadowClickListener({
      target: {
        closest: () => ({ getAttribute: () => 'toggleExpand' }),
      },
    });
    assert.ok(fakeShadow.innerHTML.includes('ERR_TEST_GATE'));
    assert.ok(fakeShadow.innerHTML.includes('Falha &lt;gate&gt;'));
    assert.ok(fakeShadow.innerHTML.includes('data-action="clearError"'));
    assert.ok(fakeShadow.innerHTML.indexOf('data-action="clearError"') < fakeShadow.innerHTML.indexOf('data-action="copyDiagnostic"'));

    // Click clearError
    await shadowClickListener({
      target: {
        closest: () => ({ getAttribute: () => 'clearError' }),
      },
    });
    assert.ok(sentHudMessages.some((m) => m.type === 'HUD_ACTION' && m.action === 'clearError'));
    assert.equal(fakeShadow.innerHTML.includes('data-action="clearError"'), false);
    assert.ok(fakeShadow.innerHTML.includes('Alerta limpo'));
  } finally {
    contentCtx?.__AGY_CARBON_BRIDGE_TEARDOWN__?.();
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test('18. Closed-loop Antigravity session monitor, DOM association, waiting_antigravity, and continuous idle watchdog', async () => {
  // Part A: GET /bridge/status & ?light=1 expose conversationId/conversationIds/antigravityRunning & recentTerminalCycles
  const tmp = makeTempDir('bridge-watchdog-status-');
  const repoA = path.join(tmp, 'repo-a');
  const dataDir = path.join(tmp, 'data');
  initRepo(repoA, 'main');

  const config = loadConfig({
    allowedRepos: [repoA],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    ignoreConfigFile: true,
  });
  const store = new OrchestratorStore(dataDir);
  const convExecUuid = '11111111-2222-4333-8444-555555555555';
  const convFailUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const cExec = store.createCycle({ title: 'Executing Task', repo: repoA, plan: 'p1', executorModel: 'gemini-4-hydrogen-high' });
  store.beginRound(cExec.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
  store.setConversationId(cExec.id, convExecUuid, 1);

  const cFail = store.createCycle({ title: 'Failed Task', repo: repoA, plan: 'p2', executorModel: 'gemini-4-hydrogen-high' });
  store.beginRound(cFail.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
  store.setConversationId(cFail.id, convFailUuid, 1);
  store.finishRound(cFail.id, 1, { status: 'failed', response: 'boom' });
  store.setCycleStatus(cFail.id, 'failed');

  const cManualFail = store.createCycle({ title: 'Manual Cleaned Fail', repo: repoA, plan: 'p3', executorModel: 'gemini-4-hydrogen-high' });
  store.setCycleStatus(cManualFail.id, 'failed');
  store.state.cycles = store.state.cycles.filter((c) => c.id !== cManualFail.id);
  store.state.cleanedHistory.unshift({
    id: cManualFail.id,
    title: cManualFail.title,
    repo: repoA,
    repoName: 'repo-a',
    status: 'failed',
    reason: 'manual',
    completedAt: new Date().toISOString(),
  });
  store._persist();

  const executor = new LoopExecutor({ store, config });
  executor.activeRuns.set(cExec.id, { kind: 'implement' });
  const { server } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const lightRes = await fetch(`${base}/bridge/status?light=1`, {
      headers: { 'X-Agy-Bridge-Client': 'agy-local-test' },
    });
    assert.equal(lightRes.status, 200);
    const lightJson = await lightRes.json();
    assert.deepEqual(lightJson.recentCycles, []);
    const activeExec = lightJson.activeCycles.find((c) => c.id === cExec.id);
    assert.ok(activeExec);
    assert.equal(activeExec.conversationId, convExecUuid);
    assert.deepEqual(activeExec.conversationIds, [convExecUuid]);
    assert.equal(activeExec.antigravityRunning, true);

    assert.ok(Array.isArray(lightJson.recentTerminalCycles));
    const termFail = lightJson.recentTerminalCycles.find((c) => c.id === cFail.id);
    assert.ok(termFail);
    assert.equal(termFail.conversationId, convFailUuid);
    assert.deepEqual(termFail.conversationIds, [convFailUuid]);
    assert.equal(lightJson.recentTerminalCycles.some((c) => c.id === cManualFail.id), false);

    const fullRes = await fetch(`${base}/bridge/status`, {
      headers: { 'X-Agy-Bridge-Client': 'agy-local-test' },
    });
    const fullJson = await fullRes.json();
    const fullExec = fullJson.recentCycles.find((c) => c.id === cExec.id);
    assert.equal(fullExec.conversationId, convExecUuid);
    assert.deepEqual(fullExec.conversationIds, [convExecUuid]);
  } finally {
    await new Promise((r) => server.close(r));
  }

  // Part B: extension/logic.js — expanded ALL_COMPLETE_RE, DOM cycle association, waiting_antigravity, failed wake, and continuous idle watchdog
  assert.equal(Logic.classifyAssistantTurn('Todas as etapas foram concluídas com sucesso.').kind, 'ALL_COMPLETE');
  assert.equal(Logic.classifyAssistantTurn('Plano 100% concluído, sem pendências.').kind, 'ALL_COMPLETE');
  assert.equal(Logic.classifyAssistantTurn('Não há mais fases pendentes.').kind, 'ALL_COMPLETE');
  assert.equal(Logic.classifyAssistantTurn('All steps are complete and verified.').kind, 'ALL_COMPLETE');
  assert.equal(Logic.classifyAssistantTurn('No remaining phases in this project.').kind, 'ALL_COMPLETE');
  assert.equal(
    Logic.classifyAssistantTurn('[agy_no_handoff] Não há fases pendentes na Fase 1.').matchedRule,
    'no_handoff_tag',
  );

  const now = 2_000_000;
  const cycA = 'cyc_mm01abcd_111111';
  const cycB = 'cyc_mm02efgh_222222';
  const cycFail = 'cyc_mm03ijkl_333333';
  const multiBridge = {
    activeCycles: [
      {
        id: cycA,
        title: 'Repo A Task',
        repoName: 'RepoA',
        repoPath: 'C:\\src\\RepoA',
        status: 'executing',
        antigravityRunning: true,
        conversationId: convExecUuid,
        conversationIds: [convExecUuid],
        updatedAt: new Date(now - 5_000).toISOString(),
      },
      {
        id: cycB,
        title: 'Repo B Task',
        repoName: 'RepoB',
        repoPath: 'C:\\src\\RepoB',
        status: 'awaiting_review',
        antigravityRunning: false,
        conversationId: '99999999-8888-4777-8666-555555555555',
        conversationIds: ['99999999-8888-4777-8666-555555555555'],
        updatedAt: new Date(now - 9_000).toISOString(),
      },
    ],
    recentTerminalCycles: [
      {
        id: cycFail,
        title: 'Failed RepoA Task',
        repoName: 'RepoA',
        repoPath: 'C:\\src\\RepoA',
        status: 'failed',
        conversationId: convFailUuid,
        conversationIds: [convFailUuid],
        updatedAt: new Date(now - 9_000).toISOString(),
      },
    ],
    bridgeConfig: { stallTimeoutSec: 35 },
  };

  // Unbound continuous chat links safely via mentionedCycleIds (newest first) or mentionedConversationIds without hijacking RepoB
  assert.equal(
    Logic.findRelevantCycle(multiBridge, { boundRepo: '' }, { tabRuntime: { mentionedCycleIds: [cycB, cycA] } })?.id,
    cycA,
  );
  assert.equal(
    Logic.findRelevantCycle(multiBridge, { boundRepo: '' }, { tabRuntime: { mentionedConversationIds: [convExecUuid] } })?.id,
    cycA,
  );
  // Newest-first order preserved for mentionedConversationIds too
  assert.equal(
    Logic.findRelevantCycle(
      multiBridge,
      { boundRepo: '' },
      { tabRuntime: { mentionedConversationIds: ['99999999-8888-4777-8666-555555555555', convExecUuid] } },
    )?.id,
    cycA,
  );
  // boundRepo prevents matching a cycle from another repo even if mentioned in DOM
  assert.equal(
    Logic.findRelevantCycle(multiBridge, { boundRepo: 'C:\\src\\RepoA' }, { tabRuntime: { mentionedCycleIds: [cycB] } })?.id,
    cycA,
  );
  assert.equal(
    Logic.findRelevantCycle(multiBridge, { boundRepo: 'C:\\src\\RepoC' }, { tabRuntime: { mentionedCycleIds: [cycB] } }),
    null,
  );

  // waiting_antigravity blocks disconnectSignal, stream drop, AND circuit breaker when Antigravity is executing
  const waitingDecision = Logic.evaluateStallAndRecovery({
    bridgeStatus: multiBridge,
    chatConfig: { continuousMode: true, autoReconnect: false, boundRepo: '' },
    tabRuntime: {
      isStreaming: false,
      mentionedCycleIds: [cycA],
      disconnectSignal: { detected: true, reason: 'retry_prompted' },
      lastStreamEndAt: now - 60_000,
      consecutiveAutoRecoveries: 5,
    },
    nowMs: now,
  });
  assert.equal(waitingDecision.shouldRecover, false);
  assert.equal(waitingDecision.reason, 'waiting_antigravity');
  assert.equal(waitingDecision.waitingAntigravity, true);
  assert.equal(waitingDecision.cycle.id, cycA);

  // awaiting_review_stalled wakes promptly (~8s settle) when Gemini was stopped before Antigravity finished
  const reviewWake = Logic.evaluateStallAndRecovery({
    bridgeStatus: multiBridge,
    chatConfig: { continuousMode: true, autoReconnect: false, boundRepo: 'C:\\src\\RepoB', stallTimeoutMs: 35_000 },
    tabRuntime: { isStreaming: false, lastStreamEndAt: now - 120_000 },
    nowMs: now,
  });
  assert.equal(reviewWake.shouldRecover, true);
  assert.equal(reviewWake.reason, 'awaiting_review_stalled');
  assert.equal(reviewWake.cycle.id, cycB);

  // antigravity_cycle_failed wakes promptly when tracked/mentioned cycle failed (by cycle ID or conversation UUID)
  const failedWake = Logic.evaluateStallAndRecovery({
    bridgeStatus: multiBridge,
    chatConfig: { continuousMode: true, autoReconnect: false, boundRepo: '' },
    tabRuntime: { isStreaming: false, mentionedCycleIds: [cycFail], trackedCycleId: cycFail },
    nowMs: now,
  });
  assert.equal(failedWake.shouldRecover, true);
  assert.equal(failedWake.reason, 'antigravity_cycle_failed');
  assert.equal(failedWake.cycle.id, cycFail);

  const failedWakeByConv = Logic.evaluateStallAndRecovery({
    bridgeStatus: multiBridge,
    chatConfig: { continuousMode: true, autoReconnect: false, boundRepo: '' },
    tabRuntime: { isStreaming: false, mentionedConversationIds: [convFailUuid] },
    nowMs: now,
  });
  assert.equal(failedWakeByConv.shouldRecover, true);
  assert.equal(failedWakeByConv.reason, 'antigravity_cycle_failed');
  assert.equal(failedWakeByConv.cycle.id, cycFail);

  // Suppressed once Carbon already spoke after the cycle failed
  const failedAlreadyReplied = Logic.evaluateStallAndRecovery({
    bridgeStatus: multiBridge,
    chatConfig: { continuousMode: true, autoReconnect: false, boundRepo: '' },
    tabRuntime: {
      isStreaming: false,
      mentionedCycleIds: [cycFail],
      trackedCycleId: cycFail,
      lastTurnSettledAt: now - 2_000,
    },
    nowMs: now,
  });
  assert.equal(failedAlreadyReplied.shouldRecover, false);

  // user_turn_unanswered recovers when latestTurnRole === 'user' or when prompt was swallowed (turnHash unchanged)
  const idleBridge = { activeCycles: [], recentTerminalCycles: [], bridgeConfig: { stallTimeoutSec: 35 } };
  const unansweredUser = Logic.evaluateStallAndRecovery({
    bridgeStatus: idleBridge,
    chatConfig: { continuousMode: true, stallTimeoutMs: 35_000 },
    tabRuntime: { isStreaming: false, latestTurnRole: 'user', lastUserTurnAt: now - 40_000 },
    nowMs: now,
  });
  assert.equal(unansweredUser.shouldRecover, true);
  assert.equal(unansweredUser.reason, 'user_turn_unanswered');

  const swallowedHandoff = Logic.evaluateStallAndRecovery({
    bridgeStatus: idleBridge,
    chatConfig: { continuousMode: true, stallTimeoutMs: 35_000 },
    tabRuntime: {
      isStreaming: false,
      latestTurnRole: 'assistant',
      lastTurnHash: 'hash_abc',
      lastPromptBaseTurnHash: 'hash_abc',
      lastPromptSentAt: now - 40_000,
      lastTurnSettledAt: now - 90_000,
    },
    nowMs: now,
  });
  assert.equal(swallowedHandoff.shouldRecover, true);
  assert.equal(swallowedHandoff.reason, 'user_turn_unanswered');

  // continuous_idle_stalled wakes idle mid-plan chats (35s with chip, 45s without), respects ALL_COMPLETE & [agy_no_handoff] & anti-loop
  const chipIdle = Logic.evaluateStallAndRecovery({
    bridgeStatus: idleBridge,
    chatConfig: { continuousMode: true, stallTimeoutMs: 35_000 },
    tabRuntime: {
      isStreaming: false,
      latestTurnRole: 'assistant',
      lastTurnHash: 'hash_mid',
      lastTurnSettledAt: now - 36_000,
      lastTurnClassification: { kind: 'NORMAL' },
      continueChipLabel: 'Continuar para Fase 2',
    },
    nowMs: now,
  });
  assert.equal(chipIdle.shouldRecover, true);
  assert.equal(chipIdle.reason, 'continuous_idle_stalled');
  assert.equal(chipIdle.probeTurnHash, 'hash_mid');
  assert.equal(chipIdle.continueChipLabel, 'Continuar para Fase 2');

  const alreadyProbedIdle = Logic.evaluateStallAndRecovery({
    bridgeStatus: idleBridge,
    chatConfig: { continuousMode: true, stallTimeoutMs: 35_000 },
    tabRuntime: {
      isStreaming: false,
      latestTurnRole: 'assistant',
      lastTurnHash: 'hash_mid',
      lastIdleProbedTurnHash: 'hash_mid',
      lastTurnSettledAt: now - 50_000,
      lastTurnClassification: { kind: 'NORMAL' },
    },
    nowMs: now,
  });
  assert.equal(alreadyProbedIdle.shouldRecover, false);
  assert.equal(alreadyProbedIdle.reason, 'healthy');

  const completeIdle = Logic.evaluateStallAndRecovery({
    bridgeStatus: idleBridge,
    chatConfig: { continuousMode: true, stallTimeoutMs: 35_000 },
    tabRuntime: {
      isStreaming: false,
      latestTurnRole: 'assistant',
      lastTurnHash: 'hash_done',
      lastTurnSettledAt: now - 100_000,
      lastTurnClassification: { kind: 'ALL_COMPLETE' },
    },
    nowMs: now,
  });
  assert.equal(completeIdle.shouldRecover, false);
  assert.equal(completeIdle.reason, 'plan_already_complete');

  const noHandoffIdle = Logic.evaluateStallAndRecovery({
    bridgeStatus: idleBridge,
    chatConfig: { continuousMode: true, stallTimeoutMs: 35_000 },
    tabRuntime: {
      isStreaming: false,
      latestTurnRole: 'assistant',
      lastTurnHash: 'hash_noh',
      lastTurnSettledAt: now - 100_000,
      lastTurnHasNoHandoffTag: true,
      lastTurnClassification: { kind: 'NORMAL' },
    },
    nowMs: now,
  });
  assert.equal(noHandoffIdle.shouldRecover, false);
  assert.equal(noHandoffIdle.reason, 'plan_already_complete');

  const forbiddenBridgeRe = /poll_cycle|submit_review|start_cycle|list_cycles/i;
  for (const args of [
    { reason: 'antigravity_cycle_failed', cycle: { id: cycFail, title: 'Fix' } },
    { reason: 'user_turn_unanswered', cycle: { id: cycA, title: 'Task' } },
    { reason: 'continuous_idle_stalled', continueChipLabel: 'Continuar Fase 3' },
  ]) {
    const p = Logic.buildRecoveryPrompt(args);
    assert.ok(p.startsWith(Logic.ORCHESTRATOR_MENTION_PREFIX));
    assert.ok(!forbiddenBridgeRe.test(p));
    assert.ok(!p.includes('[AGY Carbon Bridge]'));
  }

  // Part C: extension/content.js DOM extraction & HUD waitingAntigravity display
  const contentSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'content.js'), 'utf8');
  const logicSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'logic.js'), 'utf8');
  let contentMessageHandler = null;
  let shadowClickListener = null;
  const fakeShadow = {
    innerHTML: '',
    addEventListener(type, fn) {
      if (type === 'click') shadowClickListener = fn;
    },
  };
  const fakeHost = {
    id: '',
    style: { cssText: '' },
    isConnected: true,
    attachShadow() {
      return fakeShadow;
    },
    remove() {},
  };
  const makeEl = ({ tagName, roleAttr = '', text = '', children = [], outer = null } = {}) => ({
    tagName,
    textContent: text,
    innerText: text,
    offsetParent: {},
    style: {},
    getAttribute(attr) {
      if (attr === 'data-message-author-role') return roleAttr;
      return null;
    },
    closest(sel) {
      if (sel.includes('agy-carbon-bridge-host')) return null;
      if (sel.includes('model-response') && outer) return outer;
      return null;
    },
    contains(child) {
      return children.includes(child);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    compareDocumentPosition() {
      return 4;
    },
    getBoundingClientRect() {
      return { width: 100, height: 20 };
    },
  });
  const chipCopy = makeEl({ tagName: 'BUTTON', text: 'Copy' });
  const chipContinue = makeEl({ tagName: 'BUTTON', text: 'Continuar para Fase 2' });
  const turn1 = makeEl({
    tagName: 'USER-QUERY',
    text: `Iniciando ${cycA} com conversa ${convExecUuid}`,
  });
  const turn2 = makeEl({
    tagName: 'MODEL-RESPONSE',
    text: `Executando ${cycB} agora.`,
    children: [chipCopy, chipContinue],
  });
  chipCopy.closest = (sel) => (sel.includes('model-response') ? turn2 : null);
  chipContinue.closest = (sel) => (sel.includes('model-response') ? turn2 : null);

  let currentTurns = [turn1, turn2];
  let currentChips = [chipCopy, chipContinue];
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Node: { DOCUMENT_POSITION_DISCONNECTED: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    location: { href: 'https://gemini.google.com/app/chat_dom_meta_1' },
    document: {
      hidden: false,
      documentElement: null,
      body: { appendChild() {} },
      getElementById() {
        return null;
      },
      createElement() {
        return fakeHost;
      },
      querySelectorAll(sel) {
        if (sel.includes('user-query')) return currentTurns;
        if (sel.includes('follow-up-chip')) return currentChips;
        if (sel.includes('model-response')) return currentTurns.filter((t) => t.tagName === 'MODEL-RESPONSE');
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        id: 'content-test-18',
        onMessage: {
          addListener(fn) {
            contentMessageHandler = fn;
          },
        },
        async sendMessage(msg) {
          if (msg.type === 'CONTENT_INIT') {
            return {
              ok: true,
              chatId: 'chat_dom_meta_1',
              chatConfig: { continuousMode: true, boundRepo: '' },
              bridgeSummary: { ok: true, activeCycles: [{ id: cycA, status: 'executing' }] },
              tabRuntime: { waitingAntigravity: true, waitingAntigravityCycleId: cycA },
            };
          }
          return { ok: true };
        },
      },
    },
  };
  ctx.globalThis = ctx;
  try {
    vm.runInNewContext(logicSrc, ctx);
    vm.runInNewContext(contentSrc, ctx);
    await new Promise((r) => setTimeout(r, 20));

    let snap = null;
    contentMessageHandler({ type: 'PULL_TAB_SNAPSHOT' }, {}, (res) => {
      snap = res;
    });
    assert.equal(snap.ok, true);
    assert.equal(snap.latestTurnRole, 'assistant');
    assert.deepEqual(Array.from(snap.mentionedCycleIds), [cycA, cycB]);
    assert.deepEqual(Array.from(snap.mentionedConversationIds), [convExecUuid]);
    assert.equal(snap.continueChipLabel, 'Continuar para Fase 2');

    // Expand HUD and verify waitingAntigravityCycleId displays in .meta
    await shadowClickListener({
      target: { closest: () => ({ getAttribute: () => 'toggleExpand' }) },
    });
    assert.ok(fakeShadow.innerHTML.includes(`Aguardando Antigravity (${cycA})`));

    // Switch latest turn to user -> latestTurnRole becomes 'user' and continueChipLabel is ''
    currentTurns = [...currentTurns, makeEl({ tagName: 'USER-QUERY', text: 'Pode seguir?' })];
    let snapUser = null;
    contentMessageHandler({ type: 'PULL_TAB_SNAPSHOT' }, {}, (res) => {
      snapUser = res;
    });
    assert.equal(snapUser.latestTurnRole, 'user');
    assert.equal(snapUser.continueChipLabel, '');
  } finally {
    ctx.__AGY_CARBON_BRIDGE_TEARDOWN__?.();
  }

  // Part D: extension/background.js end-to-end closed-loop watchdog
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const chatId = 'chat_closed_loop_18';
  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      theme: 'dark',
      backgroundPolicy: { ...Logic.DEFAULT_BACKGROUND_POLICY },
      chats: {
        [chatId]: {
          ...Logic.DEFAULT_CHAT_CONFIG,
          continuousMode: true,
          autoReconnect: false,
          boundRepo: '',
          stallTimeoutMs: 10_000,
          lastUrl: `https://gemini.google.com/app/${chatId}`,
        },
      },
      logs: [],
    },
    agy_bridge_runtime_v1: {
      [chatId]: {
        chatId,
        consecutiveAutoRecoveries: 2,
        lastTurnHash: 'prev_hash_18',
        lastTurnSettledAt: Date.now() - 20_000,
        lastTurnClassification: { kind: 'NORMAL' },
      },
    },
  };
  let bgMessageListener = null;
  let alarmListener = null;
  const sentPrompts = [];
  const syncedPayloads = [];
  const openTabs = [
    { id: 181, windowId: 1, active: true, status: 'complete', url: `https://gemini.google.com/app/${chatId}`, autoDiscardable: false },
  ];
  let mockSnap = {
    ok: true,
    chatId,
    url: openTabs[0].url,
    hidden: false,
    isStreaming: false,
    userTypingActive: false,
    selectorAudit: { composer: { found: true, empty: true }, sendButton: { found: false, idleHidden: true }, stopButton: { found: false } },
    disconnectSignal: { detected: true, reason: 'retry_prompted', matchedPhrase: 'try again', source: 'snackbar' },
    latestTurnRole: 'assistant',
    mentionedCycleIds: [cycA],
    mentionedConversationIds: [convExecUuid],
    continueChipLabel: '',
    assistantText: 'Aguardando execução.',
    turnHash: 'prev_hash_18',
  };
  let mockBridgeStatus = {
    ok: true,
    light: true,
    repos: [],
    activeCycles: [
      {
        id: cycA,
        title: 'Executing Task',
        repoName: 'RepoA',
        repoPath: 'C:\\src\\RepoA',
        status: 'executing',
        antigravityRunning: true,
        conversationId: convExecUuid,
        conversationIds: [convExecUuid],
        updatedAt: new Date(Date.now() - 5_000).toISOString(),
      },
    ],
    recentCycles: [],
    recentTerminalCycles: [],
    driveCandidates: [],
    bridgeConfig: { stallTimeoutSec: 35 },
  };

  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          bgMessageListener = fn;
        },
      },
      onConnect: { addListener() {} },
    },
    alarms: {
      async get() {
        return { name: 'agy_bridge_poll' };
      },
      async create() {},
      async clear() {},
      onAlarm: {
        addListener(fn) {
          alarmListener = fn;
        },
      },
    },
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (Object.hasOwn(storageData, k)) out[k] = structuredClone(storageData[k]);
          }
          return out;
        },
        async set(obj) {
          Object.assign(storageData, structuredClone(obj));
        },
      },
    },
    windows: {
      async get() {
        return { id: 1, state: 'normal', focused: true };
      },
      onRemoved: { addListener() {} },
    },
    tabs: {
      async get(id) {
        return openTabs.find((t) => t.id === id) || null;
      },
      async query() {
        return openTabs;
      },
      async update() {},
      async sendMessage(tabId, msg) {
        if (msg.type === 'PULL_TAB_SNAPSHOT') return mockSnap;
        if (msg.type === 'STEP_INSERT_PROMPT') {
          sentPrompts.push(msg.prompt);
          return { ok: true, inserted: true };
        }
        if (msg.type === 'STEP_RESOLVE_MENTION') return { ok: true, resolvedChip: false };
        if (msg.type === 'STEP_SUBMIT_PROMPT') return { ok: true, immediateVerified: true };
        if (msg.type === 'STEP_VERIFY_PROMPT') return { ok: true, sent: true, verified: true };
        if (msg.type === 'STATE_SYNC') {
          syncedPayloads.push(msg);
          return { ok: true };
        }
        return { ok: true };
      },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    notifications: { async create() {} },
    scripting: { async executeScript() {} },
  };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return mockBridgeStatus;
    },
  });

  try {
    await import(`../extension/background.js?test18=${Date.now()}`);
    assert.equal(typeof bgMessageListener, 'function');

    // 1. While Antigravity is executing, disconnectSignal is ignored, consecutiveAutoRecoveries resets to 0, and waitingAntigravity is synced
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(sentPrompts.length, 0);
    const rt1 = storageData.agy_bridge_runtime_v1[chatId];
    assert.equal(rt1.consecutiveAutoRecoveries, 0);
    assert.equal(rt1.waitingAntigravity, true);
    assert.equal(rt1.waitingAntigravityCycleId, cycA);
    assert.equal(rt1.trackedCycleId, cycA);
    assert.deepEqual(rt1.mentionedCycleIds, [cycA]);
    assert.equal(rt1.latestTurnRole, 'assistant');
    assert.ok(syncedPayloads.some((p) => p.tabRuntime?.waitingAntigravityCycleId === cycA));

    // 2. When cycle transitions to awaiting_review (>8s ago) and disconnect clears, background wakes Gemini and records lastPromptSentAt/BaseTurnHash
    mockSnap.disconnectSignal = { detected: false, reason: null, matchedPhrase: null, source: null };
    mockBridgeStatus.activeCycles = [
      {
        ...mockBridgeStatus.activeCycles[0],
        status: 'awaiting_review',
        antigravityRunning: false,
        updatedAt: new Date(Date.now() - 12_000).toISOString(),
      },
    ];
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(sentPrompts.length, 1);
    assert.ok(sentPrompts[0].includes(cycA));
    const rt2 = storageData.agy_bridge_runtime_v1[chatId];
    assert.equal(rt2.waitingAntigravity, false);
    assert.equal(rt2.waitingAntigravityCycleId, '');
    assert.ok(rt2.lastPromptSentAt > 0);
    assert.equal(rt2.lastPromptBaseTurnHash, 'prev_hash_18');

    // 3. Simulate swallowed prompt (turnHash never changed, >10s stallTimeoutMs & >50s backoff elapsed) -> retries cleanly
    mockBridgeStatus.activeCycles = [];
    storageData.agy_bridge_runtime_v1[chatId].lastAutoRecoveryAt = Date.now() - 60_000;
    storageData.agy_bridge_runtime_v1[chatId].lastPromptSentAt = Date.now() - 60_000;
    storageData.agy_bridge_runtime_v1[chatId].lastTurnSettledAt = Date.now() - 120_000;
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(sentPrompts.length, 2);

    // 4. Unsettled turn / quiescencePending suppresses premature idle recovery before TURN_SETTLED
    mockSnap.assistantText = 'Fase 2 concluída! Quer seguir para a Fase 3?';
    mockSnap.turnHash = Logic.fnv1aHash(`${chatId}:${mockSnap.assistantText}`);
    storageData.agy_bridge_runtime_v1[chatId].lastAutoRecoveryAt = Date.now() - 120_000;
    storageData.agy_bridge_runtime_v1[chatId].lastPromptSentAt = Date.now() - 120_000;
    storageData.agy_bridge_runtime_v1[chatId].lastTurnSettledAt = Date.now() - 180_000;
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(sentPrompts.length, 2);

    const callBg = (msg, sender = { tab: openTabs[0] }) =>
      new Promise((resolve) => {
        bgMessageListener(msg, sender, resolve);
      });
    const hbPending = await callBg({
      type: 'CONTENT_HEARTBEAT',
      chatId,
      url: openTabs[0].url,
      isStreaming: false,
      userTypingActive: false,
      quiescencePending: true,
      latestTurnRole: 'assistant',
      mentionedCycleIds: [cycA],
      mentionedConversationIds: [convExecUuid],
    });
    assert.equal(hbPending.ok, true);
    assert.equal(sentPrompts.length, 2);

    // 5. When ALL_COMPLETE turn settles, continuous idle watchdog stops cleanly with 0 extra prompts
    const completeText = 'Plano 100% concluído e todas as etapas foram concluídas.';
    const completeHash = Logic.fnv1aHash(`${chatId}:${completeText}`);
    await callBg({
      type: 'TURN_SETTLED',
      chatId,
      url: openTabs[0].url,
      text: completeText,
      turnHash: completeHash,
    });
    mockSnap.assistantText = completeText;
    mockSnap.turnHash = completeHash;
    storageData.agy_bridge_runtime_v1[chatId].lastTurnSettledAt = Date.now() - 120_000;
    storageData.agy_bridge_runtime_v1[chatId].lastAutoRecoveryAt = Date.now() - 120_000;
    storageData.agy_bridge_runtime_v1[chatId].lastPromptSentAt = 0;
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(sentPrompts.length, 2);
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test('19. 3-Layer User Decision Shield (DOM choice cards, multi-option classifier, typing shield & auto-resume)', async () => {
  // Part A: Logic.classifyAssistantTurn & Logic.evaluateStallAndRecovery
  const cardOverridesHandoff = Logic.classifyAssistantTurn('Fase 1 concluída! Quer ir para a Fase 2?', {
    hasDecisionCard: true,
    decisionCardReason: 'radio_or_checkbox_options',
  });
  assert.equal(cardOverridesHandoff.kind, 'WAITING_USER_DECISION');
  assert.equal(cardOverridesHandoff.matchedRule, 'radio_or_checkbox_options');

  const cardOverridesEmpty = Logic.classifyAssistantTurn('', {
    hasDecisionCard: true,
    decisionCardReason: 'decision_custom_card',
  });
  assert.equal(cardOverridesEmpty.kind, 'WAITING_USER_DECISION');

  for (const promptText of [
    'Fase 1 concluída. Antes da Fase 2, qual dessas 3 opções você prefere?',
    'Escolha entre a abordagem A ou B para prosseguir.',
    'Which option do you prefer?',
    '[agy_wait_decision] Aguardando definição.',
  ]) {
    const cls = Logic.classifyAssistantTurn(promptText);
    assert.equal(cls.kind, 'WAITING_USER_DECISION', `Expected WAITING_USER_DECISION for: ${promptText}`);
  }

  for (const handoffText of [
    'Fase 1 concluída! Quer ir para a Fase 2?',
    'Fase 2 concluída. Podemos avançar para a Fase 3?',
    'Fase 1 concluída! Atualizei o router para escolher qual modelo usar. Quer ir para a Fase 2?',
    'Phase 1 complete. Updated selector to choose between A and B. Shall I proceed to Phase 2?',
  ]) {
    const cls = Logic.classifyAssistantTurn(handoffText);
    assert.equal(cls.kind, 'PHASE_HANDOFF', `Expected PHASE_HANDOFF for: ${handoffText}`);
  }

  const now = Date.now();
  const pausedByCard = Logic.evaluateStallAndRecovery({
    bridgeStatus: {
      ok: true,
      activeCycles: [{ id: 'cyc_dec_1', status: 'awaiting_review', updatedAt: new Date(now - 60_000).toISOString() }],
    },
    chatConfig: { continuousMode: true, stallTimeoutMs: 10_000 },
    tabRuntime: {
      isStreaming: false,
      latestTurnRole: 'assistant',
      awaitingUserDecisionCard: true,
      lastTurnSettledAt: now - 120_000,
      disconnectSignal: { detected: true, reason: 'retry_prompted', matchedPhrase: 'try again', source: 'snackbar' },
      lastTurnClassification: { kind: 'NORMAL' },
    },
    nowMs: now,
  });
  assert.equal(pausedByCard.shouldRecover, false);
  assert.equal(pausedByCard.reason, 'waiting_user_decision');
  assert.equal(pausedByCard.waitingUserDecision, true);

  const resumedOnUserSubmit = Logic.evaluateStallAndRecovery({
    bridgeStatus: { ok: true, activeCycles: [] },
    chatConfig: { continuousMode: true, stallTimeoutMs: 10_000 },
    tabRuntime: {
      isStreaming: false,
      latestTurnRole: 'user',
      awaitingUserDecisionCard: false,
      lastUserTurnAt: now - 20_000,
      lastTurnClassification: { kind: 'WAITING_USER_DECISION' },
    },
    nowMs: now,
  });
  assert.equal(resumedOnUserSubmit.shouldRecover, true);
  assert.equal(resumedOnUserSubmit.reason, 'user_turn_unanswered');

  // Part B: content.js DOM decision detectors, typing shield, false-positive guards, and HUD status
  const contentSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'content.js'), 'utf8');
  const logicSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'logic.js'), 'utf8');

  const NodeConst = {
    ELEMENT_NODE: 1,
    TEXT_NODE: 3,
    DOCUMENT_POSITION_DISCONNECTED: 1,
    DOCUMENT_POSITION_PRECEDING: 2,
    DOCUMENT_POSITION_FOLLOWING: 4,
    DOCUMENT_POSITION_CONTAINS: 8,
    DOCUMENT_POSITION_CONTAINED_BY: 16,
  };

  function makeEl({
    tagName = 'DIV',
    attrs = {},
    text = '',
    order = 0,
    disabled = false,
    readOnly = false,
    visible = true,
    children = [],
    ancestors = [],
  } = {}) {
    const el = {
      tagName: tagName.toUpperCase(),
      attrs: { ...attrs },
      type: attrs.type || '',
      disabled,
      readOnly,
      hidden: false,
      textContent: text,
      innerText: text,
      children,
      parentElement: ancestors[0] || null,
      _order: order,
      _ancestors: ancestors,
      isConnected: true,
      getAttribute(k) {
        return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
      },
      getBoundingClientRect() {
        return visible ? { width: 120, height: 28 } : { width: 0, height: 0 };
      },
      matches(sel) {
        return sel.split(',').some((part) => {
          const s = part.trim().toLowerCase();
          if (s === 'followup-suggestion button' || s === 'suggestion-chip button') {
            return this.tagName === 'BUTTON' && this._ancestors.some((a) => a.tagName === s.split(' ')[0].toUpperCase());
          }
          if (s === '.follow-up-chip') return String(this.attrs.class || '').includes('follow-up-chip');
          return false;
        });
      },
      closest(sel) {
        const parts = sel.split(',').map((p) => p.trim().toLowerCase());
        const chain = [this, ...this._ancestors];
        for (const node of chain) {
          for (const p of parts) {
            if (p.startsWith('#') && node.id === p.slice(1)) return node;
            if (p === 'model-response' && node.tagName === 'MODEL-RESPONSE') return node;
            if (p === 'user-query' && node.tagName === 'USER-QUERY') return node;
            if (p === '[data-message-author-role]' && node.getAttribute?.('data-message-author-role')) return node;
            if (p === '[data-message-author-role="model"]' && node.getAttribute?.('data-message-author-role') === 'model') {
              return node;
            }
            if (p === 'rich-textarea' && node.tagName === 'RICH-TEXTAREA') return node;
            if ((p === 'nav' || p === 'aside' || p === 'mat-sidenav' || p === 'header') && node.tagName === p.toUpperCase()) {
              return node;
            }
            if (p === 'mat-radio-button' && node.tagName === 'MAT-RADIO-BUTTON') return node;
            if (p === 'clarification-card' && node.tagName === 'CLARIFICATION-CARD') return node;
            if (p === 'elicitations-group' && node.tagName === 'ELICITATIONS-GROUP') return node;
            if (p === 'input[type="radio"]' && node.tagName === 'INPUT' && node.type === 'radio') return node;
            if (p === 'followup-suggestion' && node.tagName === 'FOLLOWUP-SUGGESTION') return node;
            if (p === 'suggestion-chip' && node.tagName === 'SUGGESTION-CHIP') return node;
            if (p === '.follow-up-chip' && String(node.attrs?.class || '').includes('follow-up-chip')) return node;
          }
        }
        return null;
      },
      contains(other) {
        if (!other) return false;
        if (this === other) return true;
        if (other._ancestors?.includes(this)) return true;
        return this.children.some((c) => c === other || c.contains?.(other));
      },
      querySelectorAll(sel) {
        const res = [];
        const walk = (node) => {
          for (const ch of node.children || []) {
            if (matchesSimpleSelector(ch, sel)) res.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return res;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      compareDocumentPosition(other) {
        if (!other || !other.isConnected) return NodeConst.DOCUMENT_POSITION_DISCONNECTED;
        if (this === other) return 0;
        if (this.contains(other)) return NodeConst.DOCUMENT_POSITION_CONTAINED_BY;
        return other._order > this._order ? NodeConst.DOCUMENT_POSITION_FOLLOWING : NodeConst.DOCUMENT_POSITION_PRECEDING;
      },
    };
    return el;
  }

  function matchesSimpleSelector(el, sel) {
    const tag = el.tagName.toLowerCase();
    return sel.split(',').some((rawPart) => {
      const part = rawPart.trim().toLowerCase();
      if (!part) return false;
      if (part === tag) return true;
      if (part.startsWith('input') && tag === 'input') {
        if (part.includes('[type="radio"]') && el.type === 'radio') return true;
        if (part.includes('[type="checkbox"]') && el.type === 'checkbox') return true;
        if (part.includes(':not([type="hidden"])') && !['hidden', 'radio', 'checkbox'].includes(el.type)) return true;
      }
      if (part === '[role="radio"]' && el.getAttribute('role') === 'radio') return true;
      if (part === '[role="checkbox"]' && el.getAttribute('role') === 'checkbox') return true;
      if (part === '[role="button"]' && el.getAttribute('role') === 'button') return true;
      if (part === '[role="option"]' && el.getAttribute('role') === 'option') return true;
      if (part === 'div[contenteditable="true"][role="textbox"]' && tag === 'div' && el.getAttribute('contenteditable') === 'true') {
        return true;
      }
      return false;
    });
  }

  let contentMessageHandler = null;
  let shadowClickListener = null;
  const docListeners = {};
  const fakeShadow = {
    innerHTML: '',
    addEventListener(type, fn) {
      if (type === 'click') shadowClickListener = fn;
    },
  };
  const fakeHost = {
    id: '',
    style: { cssText: '' },
    isConnected: true,
    attachShadow() {
      return fakeShadow;
    },
    remove() {},
  };

  const composerEl = makeEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });
  const composerRoot = makeEl({ tagName: 'RICH-TEXTAREA', order: 499, children: [composerEl] });
  composerEl._ancestors = [composerRoot];
  composerEl.parentElement = composerRoot;

  let activeNodes = [];
  const ctx = {
    console,
    Date,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Node: NodeConst,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    location: { href: 'https://gemini.google.com/app/chat_decision_19' },
    document: {
      hidden: false,
      documentElement: null,
      body: { appendChild() {} },
      getElementById: () => null,
      createElement: () => fakeHost,
      querySelectorAll(sel) {
        return activeNodes.filter((n) => matchesSimpleSelector(n, sel));
      },
      addEventListener(ev, fn) {
        (docListeners[ev] ||= []).push(fn);
      },
      removeEventListener(ev, fn) {
        docListeners[ev] = (docListeners[ev] || []).filter((f) => f !== fn);
      },
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        id: 'content-test-19',
        onMessage: {
          addListener(fn) {
            contentMessageHandler = fn;
          },
        },
        async sendMessage(msg) {
          if (msg.type === 'CONTENT_INIT') {
            return {
              ok: true,
              chatId: 'chat_decision_19',
              chatConfig: { continuousMode: true, boundRepo: '' },
              bridgeSummary: { ok: true, activeCycles: [] },
              tabRuntime: { waitingUserDecision: true },
            };
          }
          return { ok: true };
        },
      },
    },
  };
  ctx.globalThis = ctx;

  const pullSnap = () => {
    let snap = null;
    contentMessageHandler({ type: 'PULL_TAB_SNAPSHOT' }, {}, (res) => {
      snap = res;
    });
    return snap;
  };

  try {
    vm.runInNewContext(logicSrc, ctx);
    vm.runInNewContext(contentSrc, ctx);
    await new Promise((r) => setTimeout(r, 20));

    // 1. Radio card (mat-radio-button wrapping input[type="radio"]) inside latest model-response
    const rTurn = makeEl({ tagName: 'MODEL-RESPONSE', text: 'Escolha uma opção', order: 100 });
    const radioOpts = [1, 2, 3].map((idx) => {
      const wrap = makeEl({ tagName: 'MAT-RADIO-BUTTON', text: `Opção ${idx}`, order: 101 + idx * 2, ancestors: [rTurn] });
      const inp = makeEl({
        tagName: 'INPUT',
        attrs: { type: 'radio' },
        order: 102 + idx * 2,
        ancestors: [wrap, rTurn],
      });
      wrap.children.push(inp);
      return [wrap, inp];
    });
    rTurn.children.push(...radioOpts.map(([w]) => w));
    activeNodes = [rTurn, ...radioOpts.flat(), composerRoot, composerEl];

    let snap = pullSnap();
    assert.equal(snap.awaitingUserDecisionCard, true);
    assert.equal(snap.decisionCardReason, 'radio_or_checkbox_options');

    // Deduplication check: 1 single mat-radio-button wrapping 1 inner <input type="radio"> must NOT count as 2!
    rTurn.children = [radioOpts[0][0]];
    activeNodes = [rTurn, radioOpts[0][0], radioOpts[0][1], composerRoot, composerEl];
    snap = pullSnap();
    assert.equal(snap.awaitingUserDecisionCard, false);

    // 2. Sibling <elicitations-group> mounted between model-response and rich-textarea
    const msgOnly = makeEl({ tagName: 'MODEL-RESPONSE', text: 'Preciso da sua escolha.', order: 100 });
    const card = makeEl({ tagName: 'ELICITATIONS-GROUP', order: 150 });
    const btnA = makeEl({ tagName: 'BUTTON', text: 'A', order: 151, ancestors: [card] });
    const btnB = makeEl({ tagName: 'BUTTON', text: 'B', order: 152, ancestors: [card] });
    card.children.push(btnA, btnB);
    activeNodes = [msgOnly, card, btnA, btnB, composerRoot, composerEl];
    snap = pullSnap();
    assert.equal(snap.awaitingUserDecisionCard, true);
    assert.equal(snap.decisionCardReason, 'decision_custom_card');

    // 3. In-turn "Outro" <input type="text"> + typing/pointerdown activity shield
    const otherTurn = makeEl({ tagName: 'MODEL-RESPONSE', text: 'Digite outra opção:', order: 100 });
    const otherInput = makeEl({
      tagName: 'INPUT',
      attrs: { type: 'text', placeholder: 'Outro' },
      order: 110,
      ancestors: [otherTurn],
    });
    otherTurn.children.push(otherInput);
    activeNodes = [otherTurn, otherInput, composerRoot, composerEl];
    snap = pullSnap();
    assert.equal(snap.awaitingUserDecisionCard, true);
    assert.equal(snap.decisionCardReason, 'in_turn_text_input');

    // Typing into <input type="text"> sets userTypingActive = true
    for (const fn of docListeners.input || []) {
      fn({ isTrusted: true, target: otherInput });
    }
    assert.equal(pullSnap().userTypingActive, true);

    // Waiting or switching to radio pointerdown/change also sets userTypingActive = true
    for (const fn of docListeners.pointerdown || []) {
      fn({ isTrusted: true, target: radioOpts[0][0] });
    }
    assert.equal(pullSnap().userTypingActive, true);

    // 4. Confirmation buttons inside turn (Confirmar + Cancelar)
    const confirmTurn = makeEl({ tagName: 'MODEL-RESPONSE', text: 'Executar comando?', order: 100 });
    const cBtn1 = makeEl({ tagName: 'BUTTON', text: 'Confirmar', order: 110, ancestors: [confirmTurn] });
    const cBtn2 = makeEl({ tagName: 'BUTTON', text: 'Cancelar', order: 111, ancestors: [confirmTurn] });
    confirmTurn.children.push(cBtn1, cBtn2);
    activeNodes = [confirmTurn, cBtn1, cBtn2, composerRoot, composerEl];
    snap = pullSnap();
    assert.equal(snap.awaitingUserDecisionCard, true);
    assert.equal(snap.decisionCardReason, 'confirm_or_choice_buttons');

    // 5. False-positive guards: composer <input>, <input type="file">, Material disabled mat-radio-button, old-turn answered radio card, and trailing user turn
    const oldTurn = makeEl({ tagName: 'MODEL-RESPONSE', text: 'Pergunta antiga', order: 10 });
    const oldR1 = makeEl({ tagName: 'MAT-RADIO-BUTTON', text: 'A', order: 11, ancestors: [oldTurn] });
    const oldR2 = makeEl({ tagName: 'MAT-RADIO-BUTTON', text: 'B', order: 12, ancestors: [oldTurn] });
    oldTurn.children.push(oldR1, oldR2);
    const latestCleanTurn = makeEl({ tagName: 'MODEL-RESPONSE', text: 'Fase 1 concluída.', order: 200 });
    const fileUploadInput = makeEl({
      tagName: 'INPUT',
      attrs: { type: 'file' },
      order: 205,
      ancestors: [latestCleanTurn],
    });
    const matDisabled1 = makeEl({
      tagName: 'MAT-RADIO-BUTTON',
      text: 'Done A',
      order: 206,
      ancestors: [latestCleanTurn],
    });
    matDisabled1.classList = { contains: (c) => c === 'mat-mdc-radio-disabled' };
    const matDisabled2 = makeEl({
      tagName: 'MAT-RADIO-BUTTON',
      text: 'Done B',
      order: 207,
      ancestors: [latestCleanTurn],
    });
    const matDisabledInner = makeEl({
      tagName: 'INPUT',
      attrs: { type: 'radio' },
      disabled: true,
      order: 208,
      ancestors: [matDisabled2, latestCleanTurn],
    });
    matDisabled2.children.push(matDisabledInner);
    latestCleanTurn.children.push(fileUploadInput, matDisabled1, matDisabled2);
    const composerHiddenInput = makeEl({
      tagName: 'INPUT',
      attrs: { type: 'text' },
      order: 501,
      ancestors: [composerRoot],
    });
    composerRoot.children.push(composerHiddenInput);
    activeNodes = [
      oldTurn,
      oldR1,
      oldR2,
      latestCleanTurn,
      fileUploadInput,
      matDisabled1,
      matDisabled2,
      matDisabledInner,
      composerRoot,
      composerEl,
      composerHiddenInput,
    ];
    snap = pullSnap();
    assert.equal(snap.awaitingUserDecisionCard, false);

    // Trailing user-query after decision card -> awaitingUserDecisionCard is false
    const userTurn = makeEl({ tagName: 'USER-QUERY', text: 'Opção 2', order: 300 });
    activeNodes = [rTurn, ...radioOpts.flat(), userTurn, composerRoot, composerEl];
    rTurn.children = radioOpts.map(([w]) => w);
    snap = pullSnap();
    assert.equal(snap.latestTurnRole, 'user');
    assert.equal(snap.awaitingUserDecisionCard, false);

    // 6. Mini-HUD displays 'Aguardando sua decisão no chat' when waitingUserDecision is true
    await shadowClickListener({
      target: { closest: () => ({ getAttribute: () => 'toggleExpand' }) },
    });
    assert.ok(fakeShadow.innerHTML.includes('Aguardando sua decisão no chat'));
  } finally {
    ctx.__AGY_CARBON_BRIDGE_TEARDOWN__?.();
  }

  // Part C: End-to-end Pause & Auto-Resume in extension/background.js
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const chatId = 'chat_decision_e2e_19';
  const repoDir = makeTempDir('decision-test-');
  initRepo(repoDir);
  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      theme: 'dark',
      backgroundPolicy: { ...Logic.DEFAULT_BACKGROUND_POLICY },
      chats: {
        [chatId]: {
          ...Logic.DEFAULT_CHAT_CONFIG,
          continuousMode: true,
          autoReconnect: false,
          boundRepo: repoDir,
          stallTimeoutMs: 10_000,
          lastUrl: `https://gemini.google.com/app/${chatId}`,
        },
      },
      logs: [],
    },
    agy_bridge_runtime_v1: {
      [chatId]: {
        chatId,
        consecutiveAutoRecoveries: 2,
        pendingNextPhasePrompt: {
          prompt: 'stale prompt',
          phaseLabel: 'Fase 1',
          nextPhase: '2',
          turnHash: 'old_hash_19',
          createdAt: Date.now(),
        },
      },
    },
  };
  let bgMessageListener = null;
  let alarmListener = null;
  const sentPrompts = [];
  let gitPipelineCalls = 0;
  const openTabs = [
    { id: 191, windowId: 1, active: true, status: 'complete', url: `https://gemini.google.com/app/${chatId}`, autoDiscardable: false },
  ];
  const decisionText = 'Escolha uma das 4 opções:\n1) A\n2) B\n3) C\n4) D';
  const decisionHash = Logic.fnv1aHash(`${chatId}:${decisionText}`);
  let mockSnap = {
    ok: true,
    chatId,
    url: openTabs[0].url,
    hidden: false,
    isStreaming: false,
    userTypingActive: false,
    selectorAudit: { composer: { found: true, empty: true }, sendButton: { found: false, idleHidden: true }, stopButton: { found: false } },
    disconnectSignal: null,
    latestTurnRole: 'assistant',
    mentionedCycleIds: [],
    mentionedConversationIds: [],
    continueChipLabel: '',
    awaitingUserDecisionCard: true,
    decisionCardReason: 'radio_or_checkbox_options',
    assistantText: decisionText,
    turnHash: decisionHash,
  };

  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          bgMessageListener = fn;
        },
      },
      onConnect: { addListener() {} },
    },
    alarms: {
      async get() {
        return { name: 'agy_bridge_poll' };
      },
      async create() {},
      async clear() {},
      onAlarm: {
        addListener(fn) {
          alarmListener = fn;
        },
      },
    },
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (Object.hasOwn(storageData, k)) out[k] = structuredClone(storageData[k]);
          }
          return out;
        },
        async set(obj) {
          Object.assign(storageData, structuredClone(obj));
        },
      },
    },
    windows: {
      async get() {
        return { id: 1, state: 'normal', focused: true };
      },
      onRemoved: { addListener() {} },
    },
    tabs: {
      async get(id) {
        return openTabs.find((t) => t.id === id) || null;
      },
      async query() {
        return openTabs;
      },
      async update() {},
      async sendMessage(tabId, msg) {
        if (msg.type === 'PULL_TAB_SNAPSHOT') return mockSnap;
        if (msg.type === 'STEP_INSERT_PROMPT') {
          sentPrompts.push(msg.prompt);
          return { ok: true, inserted: true };
        }
        if (msg.type === 'STEP_RESOLVE_MENTION') return { ok: true, resolvedChip: false };
        if (msg.type === 'STEP_SUBMIT_PROMPT') return { ok: true, immediateVerified: true };
        if (msg.type === 'STEP_VERIFY_PROMPT') return { ok: true, sent: true, verified: true };
        return { ok: true };
      },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    notifications: { async create() {} },
    scripting: { async executeScript() {} },
  };
  globalThis.fetch = async (url) => {
    if (String(url).includes('/bridge/git-pipeline')) {
      gitPipelineCalls += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            repoName: path.basename(repoDir),
            branch: 'main',
            headSha: 'abcdef1234567',
            steps: { commit: { status: 'clean_noop' }, merge: { status: 'skipped' }, push: { status: 'skipped' } },
          };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          light: true,
          repos: [{ name: path.basename(repoDir), path: repoDir }],
          activeCycles: [],
          recentCycles: [],
          recentTerminalCycles: [],
          driveCandidates: [],
          bridgeConfig: { stallTimeoutSec: 35 },
        };
      },
    };
  };

  try {
    await import(`../extension/background.js?test19=${Date.now()}`);
    const callBg = (msg, sender = { tab: openTabs[0] }) =>
      new Promise((resolve) => {
        bgMessageListener(msg, sender, resolve);
      });

    // 1. Decision card settles -> logs WAITING_USER_DECISION once, clears pendingNextPhasePrompt, sends 0 prompts
    const settledRes = await callBg({
      type: 'TURN_SETTLED',
      chatId,
      url: openTabs[0].url,
      text: decisionText,
      turnHash: decisionHash,
      awaitingUserDecisionCard: true,
      decisionCardReason: 'radio_or_checkbox_options',
    });
    assert.equal(settledRes.ok, true);
    assert.equal(settledRes.classification.kind, 'WAITING_USER_DECISION');
    assert.equal(sentPrompts.length, 0);
    assert.equal(gitPipelineCalls, 0);

    // Duplicate TURN_SETTLED with same hash (including forceRecheck: true) does not duplicate log
    await callBg({
      type: 'TURN_SETTLED',
      chatId,
      url: openTabs[0].url,
      text: decisionText,
      turnHash: decisionHash,
      forceRecheck: true,
      awaitingUserDecisionCard: true,
      decisionCardReason: 'radio_or_checkbox_options',
    });
    const decisionLogs = storageData.agy_bridge_store_v1.logs.filter((l) => l.code === 'WAITING_USER_DECISION');
    assert.equal(decisionLogs.length, 1);

    const rtPaused = storageData.agy_bridge_runtime_v1[chatId];
    assert.equal(rtPaused.waitingUserDecision, true);
    assert.equal(rtPaused.pendingNextPhasePrompt, null);
    assert.equal(rtPaused.consecutiveAutoRecoveries, 0);

    // 2. Subsequent watchdog polls (even after 120s idle + disconnect banner) send 0 prompts and keep consecutiveAutoRecoveries at 0
    storageData.agy_bridge_runtime_v1[chatId].lastTurnSettledAt = Date.now() - 120_000;
    storageData.agy_bridge_runtime_v1[chatId].consecutiveAutoRecoveries = 1;
    mockSnap.disconnectSignal = { detected: true, reason: 'retry_prompted', matchedPhrase: 'try again', source: 'snackbar' };
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(sentPrompts.length, 0);
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].waitingUserDecision, true);
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].consecutiveAutoRecoveries, 0);

    // 3. User clicks option & Gemini responds with Phase 2 completion -> Continuous Mode auto-resumes!
    mockSnap.disconnectSignal = null;
    mockSnap.latestTurnRole = 'user';
    mockSnap.awaitingUserDecisionCard = false;
    mockSnap.decisionCardReason = '';
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].waitingUserDecision, false);

    const resumeText = 'Opção 2 aplicada. Fase 2 concluída! Quer ir para a Fase 3?';
    const resumeHash = Logic.fnv1aHash(`${chatId}:${resumeText}`);
    mockSnap.latestTurnRole = 'assistant';
    mockSnap.assistantText = resumeText;
    mockSnap.turnHash = resumeHash;
    const resumeRes = await callBg({
      type: 'TURN_SETTLED',
      chatId,
      url: openTabs[0].url,
      text: resumeText,
      turnHash: resumeHash,
      awaitingUserDecisionCard: false,
      decisionCardReason: '',
    });
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.classification.kind, 'PHASE_HANDOFF');
    assert.equal(gitPipelineCalls, 1);
    assert.equal(sentPrompts.length, 1);
    assert.ok(sentPrompts[0].includes('Fase 3'));
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].waitingUserDecision, false);

    // 4. Late-mounting decision card after a NORMAL turn settles -> pollAllMonitoredTabs upgrades runtime to WAITING_USER_DECISION
    // Also test in-place dismissal without a <user-query>, and Turn 2 streaming/disconnect clearing stale WAITING_USER_DECISION
    const lateText = 'Veja abaixo a configuração sugerida.';
    const lateHash = Logic.fnv1aHash(`${chatId}:${lateText}`);
    mockSnap.latestTurnRole = 'assistant';
    mockSnap.assistantText = lateText;
    mockSnap.turnHash = lateHash;
    mockSnap.awaitingUserDecisionCard = false;
    mockSnap.decisionCardReason = '';
    const lateInitialRes = await callBg({
      type: 'TURN_SETTLED',
      chatId,
      url: openTabs[0].url,
      text: lateText,
      turnHash: lateHash,
      awaitingUserDecisionCard: false,
      decisionCardReason: '',
    });
    assert.equal(lateInitialRes.classification.kind, 'NORMAL');

    mockSnap.awaitingUserDecisionCard = true;
    mockSnap.decisionCardReason = 'decision_custom_card';
    // First poll records swTurnObservation; advance second poll past SW_QUIESCENCE_MS (2500ms) or wait
    await alarmListener({ name: 'agy_bridge_poll' });
    await new Promise((r) => setTimeout(r, 2600));
    await alarmListener({ name: 'agy_bridge_poll' });
    const rtLate = storageData.agy_bridge_runtime_v1[chatId];
    assert.equal(rtLate.lastTurnClassification?.kind, 'WAITING_USER_DECISION');
    assert.equal(rtLate.waitingUserDecision, true);
    assert.equal(sentPrompts.length, 1);

    // 4b. In-place card dismissal (awaitingUserDecisionCard becomes false without user-query) clears stale WAITING_USER_DECISION
    mockSnap.awaitingUserDecisionCard = false;
    mockSnap.decisionCardReason = '';
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].waitingUserDecision, false);
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastTurnClassification, null);

    // 4c. Turn 2 streaming start clears stale text-classified WAITING_USER_DECISION so mid-stream disconnect can recover
    const textDecision = 'Qual dessas opções você prefere?';
    const textDecisionHash = Logic.fnv1aHash(`${chatId}:${textDecision}`);
    await callBg({
      type: 'TURN_SETTLED',
      chatId,
      url: openTabs[0].url,
      text: textDecision,
      turnHash: textDecisionHash,
      awaitingUserDecisionCard: false,
    });
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].waitingUserDecision, true);
    mockSnap.isStreaming = true;
    mockSnap.assistantText = '';
    mockSnap.turnHash = '';
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].waitingUserDecision, false);
    assert.equal(storageData.agy_bridge_runtime_v1[chatId].lastTurnClassification, null);
    mockSnap.isStreaming = false;
    mockSnap.disconnectSignal = { detected: true, reason: 'stream_interrupted', matchedPhrase: 'stream interrupted', source: 'snackbar' };
    storageData.agy_bridge_runtime_v1[chatId].lastAutoRecoveryAt = 0;
    await alarmListener({ name: 'agy_bridge_poll' });
    assert.equal(sentPrompts.length, 2);
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('20. Tauri client/origin auth, remote multi-PC X-Agy-Bridge-Token access control, and token redaction', async () => {
  const tmp = makeTempDir('bridge-remote-auth-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  initRepo(repo);

  const prevEnvTok = process.env.AGY_BRIDGE_REMOTE_TOKEN;
  delete process.env.AGY_BRIDGE_REMOTE_TOKEN;

  try {
    // 1. Loopback Tauri origins and agy-tauri-app client
    for (const origin of ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost', 'http://tauri.localhost:1420']) {
      const res = verifyBridgeAccess({
        method: 'GET',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:4877', origin },
      });
      assert.equal(res.ok, true, `Expected Tauri origin allowed: ${origin}`);
      assert.equal(res.corsHeaders['Access-Control-Allow-Origin'], origin);
      assert.ok(res.corsHeaders['Access-Control-Allow-Headers'].includes('Last-Event-ID'));
    }

    // Null origin and web origin remain rejected
    assert.equal(
      verifyBridgeAccess({
        method: 'GET',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:4877', origin: 'null', 'x-agy-bridge-client': 'agy-tauri-app' },
      }).code,
      'INVALID_ORIGIN',
    );
    assert.equal(
      verifyBridgeAccess({
        method: 'POST',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:4877', 'x-agy-bridge-client': 'agy-tauri-app' },
      }).ok,
      true,
    );

    // 2. saveBridgeConfig auto-mints 48-hex agy_rt_ token when enabling allowRemoteBridge
    const generated = generateRemoteBridgeToken();
    assert.match(generated, /^agy_rt_[0-9a-f]{48}$/);

    const savedRemoteCfg = saveBridgeConfig(dataDir, { allowRemoteBridge: true });
    assert.equal(savedRemoteCfg.allowRemoteBridge, true);
    assert.match(savedRemoteCfg.remoteBridgeToken, /^agy_rt_[0-9a-f]{48}$/);
    assert.equal(savedRemoteCfg.antigravityHubUrl, 'http://127.0.0.1:4400');
    assert.equal(savedRemoteCfg.antigravityRemoteUrl, 'https://antigravity.google.com');

    // Saving unrelated config field with empty remoteBridgeToken does not wipe/rotate existing token
    const preserved = saveBridgeConfig(dataDir, { stallTimeoutSec: 50, remoteBridgeToken: '' });
    assert.equal(preserved.remoteBridgeToken, savedRemoteCfg.remoteBridgeToken);

    // Explicit rotateRemoteBridgeToken rotates cleanly
    const rotated = saveBridgeConfig(dataDir, { rotateRemoteBridgeToken: true });
    assert.notEqual(rotated.remoteBridgeToken, savedRemoteCfg.remoteBridgeToken);
    const activeToken = rotated.remoteBridgeToken;

    // 3. Remote non-loopback checks
    const disabledCfg = { allowRemoteBridge: false, remoteBridgeToken: activeToken };
    const disabledRes = verifyBridgeAccess(
      {
        method: 'GET',
        url: '/bridge/status',
        socket: { remoteAddress: '100.64.0.12' },
        headers: {
          host: 'desktop-pc.ts.net:4877',
          'x-agy-bridge-client': 'agy-tauri-app',
          'x-agy-bridge-token': activeToken,
        },
      },
      { bridgeConfig: disabledCfg, pathname: '/bridge/status' },
    );
    assert.equal(disabledRes.ok, false);
    assert.equal(disabledRes.status, 403);
    assert.equal(disabledRes.code, 'NON_LOOPBACK_REMOTE');

    // Mismatched token rejected with 403
    const badTokRes = verifyBridgeAccess(
      {
        method: 'GET',
        url: '/bridge/status',
        socket: { remoteAddress: '100.64.0.12' },
        headers: {
          host: 'desktop-pc.ts.net:4877',
          'x-agy-bridge-client': 'agy-tauri-app',
          'x-agy-bridge-token': 'agy_rt_wrong_token',
        },
      },
      { bridgeConfig: rotated, pathname: '/bridge/status' },
    );
    assert.equal(badTokRes.ok, false);
    assert.equal(badTokRes.status, 403);
    assert.equal(badTokRes.code, 'INVALID_BRIDGE_TOKEN');

    // Proxy header still forbidden even with valid remote token
    const proxyRemoteRes = verifyBridgeAccess(
      {
        method: 'GET',
        url: '/bridge/status',
        socket: { remoteAddress: '100.64.0.12' },
        headers: {
          host: 'desktop-pc.ts.net:4877',
          'x-forwarded-for': '1.2.3.4',
          'x-agy-bridge-client': 'agy-tauri-app',
          'x-agy-bridge-token': activeToken,
        },
      },
      { bridgeConfig: rotated, pathname: '/bridge/status' },
    );
    assert.equal(proxyRemoteRes.ok, false);
    assert.equal(proxyRemoteRes.code, 'PROXY_HEADER_FORBIDDEN');

    // Query ?token=... rejected on /bridge/status, allowed ONLY on GET /bridge/events
    const queryOnStatus = verifyBridgeAccess(
      {
        method: 'GET',
        url: `/bridge/status?token=${activeToken}`,
        socket: { remoteAddress: '100.64.0.12' },
        headers: { host: 'desktop-pc.ts.net:4877', 'x-agy-bridge-client': 'agy-tauri-app' },
      },
      { bridgeConfig: rotated, pathname: '/bridge/status', searchParams: new URLSearchParams({ token: activeToken }) },
    );
    assert.equal(queryOnStatus.ok, false);
    assert.equal(queryOnStatus.code, 'INVALID_BRIDGE_TOKEN');

    const queryOnEvents = verifyBridgeAccess(
      {
        method: 'GET',
        url: `/bridge/events?token=${activeToken}`,
        socket: { remoteAddress: '100.64.0.12' },
        headers: { host: 'desktop-pc.ts.net:4877' },
      },
      { bridgeConfig: rotated, pathname: '/bridge/events', searchParams: new URLSearchParams({ token: activeToken }) },
    );
    assert.equal(queryOnEvents.ok, true);
    assert.equal(queryOnEvents.isRemoteAuthenticated, true);

    // Valid remote header + agy-tauri-app allowed; remote responses mask remoteBridgeToken and block token overwrite
    const config = loadConfig({ allowedRepos: [repo], host: '127.0.0.1', port: 0, noAuth: true, ignoreConfigFile: true });
    const store = new OrchestratorStore(dataDir);
    const executor = new LoopExecutor({ store, config });
    const callSynthetic = (req, pathname, bodyStr = '') =>
      new Promise((resolve) => {
        const res = { writeHead() {}, end() {} };
        void handleBridgeRequest(req, res, {
          pathname,
          searchParams: new URLSearchParams(),
          config,
          store,
          executor,
          readBody: async () => bodyStr,
          sendJson: (_r, status, data) => resolve({ status, data }),
        });
      });

    try {
      const remoteStatus = await callSynthetic(
        {
          method: 'GET',
          url: '/bridge/status',
          socket: { remoteAddress: '100.64.0.12' },
          headers: {
            host: 'desktop-pc.ts.net:4877',
            'x-agy-bridge-client': 'agy-tauri-app',
            'x-agy-bridge-token': activeToken,
          },
        },
        '/bridge/status',
      );
      assert.equal(remoteStatus.status, 200);
      assert.equal(remoteStatus.data.bridgeConfig.remoteBridgeToken, '');
      assert.equal(remoteStatus.data.bridgeConfig.remoteBridgeTokenConfigured, true);

      // Remote POST /bridge/config cannot disable allowRemoteBridge or wipe remoteBridgeToken
      const remoteSave = await callSynthetic(
        {
          method: 'POST',
          url: '/bridge/config',
          socket: { remoteAddress: '100.64.0.12' },
          headers: {
            host: 'desktop-pc.ts.net:4877',
            'x-agy-bridge-client': 'agy-tauri-app',
            'x-agy-bridge-token': activeToken,
          },
        },
        '/bridge/config',
        JSON.stringify({ stallTimeoutSec: 65, allowRemoteBridge: false, remoteBridgeToken: '' }),
      );
      assert.equal(remoteSave.status, 200);
      assert.equal(remoteSave.data.config.stallTimeoutSec, 65);
      assert.equal(remoteSave.data.config.remoteBridgeToken, '');
      const persisted = loadBridgeConfig(dataDir);
      assert.equal(persisted.allowRemoteBridge, true);
      assert.equal(persisted.remoteBridgeToken, activeToken);

      // Loopback with valid client header CAN read remoteBridgeToken
      const localCfg = await callSynthetic(
        {
          method: 'GET',
          url: '/bridge/config',
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:4877', 'x-agy-bridge-client': 'agy-tauri-app' },
        },
        '/bridge/config',
      );
      assert.equal(localCfg.status, 200);
      assert.equal(localCfg.data.config.remoteBridgeToken, activeToken);

      // 4. loadConfig forwards allowRemoteBridge, remoteBridgeToken, and bridgeHeartbeatMs from overrides & env
      const cfgFromOverrides = loadConfig({
        allowedRepos: [repo],
        allowRemoteBridge: true,
        remoteBridgeToken: 'agy_rt_from_override_1234',
        bridgeHeartbeatMs: 75,
        ignoreConfigFile: true,
      });
      assert.equal(cfgFromOverrides.allowRemoteBridge, true);
      assert.equal(cfgFromOverrides.remoteBridgeToken, 'agy_rt_from_override_1234');
      assert.equal(cfgFromOverrides.bridgeHeartbeatMs, 75);

      process.env.AGY_BRIDGE_REMOTE_TOKEN = 'agy_rt_from_env_5678';
      const cfgFromEnv = loadConfig({ allowedRepos: [repo], ignoreConfigFile: true });
      assert.equal(cfgFromEnv.remoteBridgeToken, 'agy_rt_from_env_5678');
      delete process.env.AGY_BRIDGE_REMOTE_TOKEN;
    } finally {
      executor.shutdown();
    }
  } finally {
    if (prevEnvTok === undefined) delete process.env.AGY_BRIDGE_REMOTE_TOKEN;
    else process.env.AGY_BRIDGE_REMOTE_TOKEN = prevEnvTok;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('21. GET /bridge/events SSE live push + since/Last-Event-ID replay + heartbeat + POST /bridge/cycle-control + clean close', async () => {
  const tmp = makeTempDir('bridge-sse-ctrl-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  initRepo(repo);

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    ignoreConfigFile: true,
    ignoreLsBridge: true,
  });
  config.bridgeHeartbeatMs = 60;
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, bridgeEvents } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const parseSseFrames = (buf) => {
    const out = [];
    const blocks = buf.split('\n\n');
    const rest = blocks.pop() || '';
    for (const block of blocks) {
      if (!block.trim() || block.trim().startsWith(':')) continue;
      let id = null;
      let event = 'message';
      let dataStr = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('id:')) id = line.slice(3).trim();
        else if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
      }
      if (dataStr) {
        out.push({ id, event, data: JSON.parse(dataStr) });
      }
    }
    return { frames: out, rest };
  };

  try {
    // 1. Open live SSE stream to /bridge/events
    const ac1 = new AbortController();
    const sseRes1 = await fetch(`${base}/bridge/events?stream=1`, {
      headers: { 'X-Agy-Bridge-Client': 'agy-tauri-app', Accept: 'text/event-stream' },
      signal: ac1.signal,
    });
    assert.equal(sseRes1.status, 200);
    assert.match(sseRes1.headers.get('content-type') || '', /text\/event-stream/i);

    const received1 = [];
    let rawBuf1 = '';
    const reader1 = sseRes1.body.getReader();
    const decoder = new TextDecoder();
    const readUntil = async (predicate, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(received1)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const chunk = await Promise.race([
          reader1.read(),
          new Promise((r) => setTimeout(() => r({ timeout: true }), remaining)),
        ]);
        if (chunk?.timeout || chunk?.done) break;
        rawBuf1 += decoder.decode(chunk.value, { stream: true });
        const parsed = parseSseFrames(rawBuf1);
        rawBuf1 = parsed.rest;
        received1.push(...parsed.frames);
      }
    };

    // Expect bridge_hello + heartbeat
    await readUntil((evs) => evs.some((e) => e.event === 'bridge_hello') && evs.some((e) => e.event === 'heartbeat'));
    const hello = received1.find((e) => e.event === 'bridge_hello');
    assert.ok(hello);
    assert.equal(hello.data.data.bridgeVersion, '1.0.0');
    assert.ok(hello.data.data.mcpTelemetry);

    // 2. Mutate store & invoke POST /bridge/cycle-control (pause, resume, stop) + invalid checks
    const cyc = store.createCycle({
      title: 'Cycle SSE Test',
      repo,
      plan: 'Test plan',
      executorModel: 'gemini-4-hydrogen-high',
    });
    store.beginRound(cyc.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
    store.setConversationId(cyc.id, 'conv-sse-1111', 1);
    store.pushLiveStep(cyc.id, 1, 'Running /analise clean code reviewer');

    // Pause + Resume while executing emits cycle_updated (pause_requested + pause_cleared)
    const execCycle = store.createCycle({
      title: 'Executing Pause Clear Test',
      repo,
      plan: 'Test executing resume',
      executorModel: 'gemini-4-hydrogen-high',
    });
    store.beginRound(execCycle.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-hydrogen-high' });
    executor.activeRuns.set(execCycle.id, { repo, iteration: 1 });
    try {
      const pauseExec = await fetch(`${base}/bridge/cycle-control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-tauri-app' },
        body: JSON.stringify({ cycleId: execCycle.id, action: 'pause' }),
      });
      assert.equal(pauseExec.status, 200);
      const resumeExec = await fetch(`${base}/bridge/cycle-control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-tauri-app' },
        body: JSON.stringify({ cycleId: execCycle.id, action: 'resume' }),
      });
      assert.equal(resumeExec.status, 200);
    } finally {
      executor.activeRuns.delete(execCycle.id);
      store.finishRound(execCycle.id, 1, { status: 'stopped' });
    }

    store.finishRound(cyc.id, 1, { status: 'completed', response: 'Done' });

    const postCtrl = async (body) => {
      const r = await fetch(`${base}/bridge/cycle-control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-tauri-app' },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };

    assert.equal((await postCtrl({ cycleId: '', action: 'pause' })).status, 400);
    assert.equal((await postCtrl({ cycleId: cyc.id, action: 'clear' })).status, 400);
    assert.equal((await postCtrl({ cycleId: 'cyc_missing', action: 'stop' })).status, 404);

    const paused = await postCtrl({ cycleId: cyc.id, action: 'pause' });
    assert.equal(paused.status, 200);
    assert.equal(paused.json.ok, true);
    assert.equal(paused.json.cycle.status, 'paused');

    const resumed = await postCtrl({ cycleId: cyc.id, action: 'resume' });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.cycle.status, 'awaiting_review');

    const stopped = await postCtrl({ cycleId: cyc.id, action: 'stop' });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.json.cycle.status, 'stopped');

    // Trigger /bridge/git-pipeline to emit pipeline_event start + success
    const gitRes = await fetch(`${base}/bridge/git-pipeline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-tauri-app' },
      body: JSON.stringify({ repo: 'repo', requireCleanTests: false, doCommit: true, doMerge: false }),
    });
    assert.equal(gitRes.status, 200);

    await readUntil((evs) =>
      evs.some((e) => e.event === 'cycle_step' && e.data.data.isAnaliseTransition === true) &&
      evs.some((e) => e.event === 'pipeline_event' && e.data.data.pipeline === 'git' && e.data.data.phase === 'success'),
    );

    assert.ok(received1.some((e) => e.event === 'cycle_updated' && e.data.data.status === 'stopped'));
    assert.ok(received1.some((e) => e.event === 'cycle_updated' && e.data.data.action === 'conversation_bound' && e.data.data.conversationId === 'conv-sse-1111'));
    assert.ok(received1.some((e) => e.event === 'cycle_updated' && e.data.data.action === 'pause_requested' && e.data.data.pauseRequested === true));
    assert.ok(received1.some((e) => e.event === 'cycle_updated' && e.data.data.action === 'pause_cleared' && e.data.data.pauseRequested === false));
    assert.ok(received1.some((e) => e.event === 'cycle_step' && e.data.data.isAnaliseTransition === true));
    assert.ok(received1.some((e) => e.event === 'pipeline_event' && e.data.data.pipeline === 'cycle_control'));
    assert.ok(received1.some((e) => e.event === 'pipeline_event' && e.data.data.pipeline === 'git' && e.data.data.phase === 'start'));
    assert.ok(received1.some((e) => e.event === 'pipeline_event' && e.data.data.pipeline === 'git' && e.data.data.phase === 'success'));

    // 3. Replay via ?since=<seq> and Last-Event-ID
    const latestSeq = bridgeEvents.latestSeq;
    assert.ok(latestSeq >= 5);
    const replaySince = latestSeq - 2;

    const ac2 = new AbortController();
    const replayRes = await fetch(`${base}/bridge/events?since=${replaySince}`, {
      headers: { 'X-Agy-Bridge-Client': 'agy-tauri-app', Accept: 'text/event-stream' },
      signal: ac2.signal,
    });
    assert.equal(replayRes.status, 200);
    const reader2 = replayRes.body.getReader();
    let replayBuf = '';
    const replayed = [];
    const deadline2 = Date.now() + 2000;
    while (replayed.filter((e) => e.event !== 'bridge_hello' && e.event !== 'heartbeat').length < 2 && Date.now() < deadline2) {
      const ch = await reader2.read();
      if (ch.done) break;
      replayBuf += decoder.decode(ch.value, { stream: true });
      const p = parseSseFrames(replayBuf);
      replayBuf = p.rest;
      replayed.push(...p.frames);
    }
    const replayHello = replayed.find((e) => e.event === 'bridge_hello');
    assert.ok(replayHello);
    assert.equal(replayHello.id, null, 'bridge_hello must omit id: when missed events follow so EventSource lastEventId stays monotonic');
    const missedEvents = replayed.filter((e) => e.event !== 'bridge_hello' && e.event !== 'heartbeat');
    assert.equal(missedEvents.length, 2);
    assert.equal(missedEvents[0].data.seq, replaySince + 1);
    assert.equal(missedEvents[1].data.seq, replaySince + 2);

    // JSON fallback on explicit Accept: application/json with Last-Event-ID
    const jsonEventsRes = await fetch(`${base}/bridge/events`, {
      headers: {
        'X-Agy-Bridge-Client': 'agy-tauri-app',
        Accept: 'application/json',
        'Last-Event-ID': String(replaySince),
      },
    });
    assert.equal(jsonEventsRes.status, 200);
    const jsonEvents = await jsonEventsRes.json();
    assert.equal(jsonEvents.events.length, 2);
    assert.equal(jsonEvents.events[0].seq, replaySince + 1);

    // 4. Enriched GET /bridge/status (full & light=1)
    const fullStatus = await (
      await fetch(`${base}/bridge/status`, { headers: { 'X-Agy-Bridge-Client': 'agy-tauri-app' } })
    ).json();
    assert.equal(fullStatus.antigravity.hubUrl, 'http://127.0.0.1:4400');
    assert.equal(fullStatus.antigravity.remoteUrl, 'https://antigravity.google.com');
    assert.equal(typeof fullStatus.antigravity.lsConnected, 'boolean');
    assert.equal(fullStatus.latestEventSeq, latestSeq);
    assert.ok(Array.isArray(fullStatus.recentEvents) && fullStatus.recentEvents.length >= 2);
    assert.ok(fullStatus.mcpTelemetry);

    const lightStatus = await (
      await fetch(`${base}/bridge/status?light=1`, { headers: { 'X-Agy-Bridge-Client': 'agy-tauri-app' } })
    ).json();
    assert.equal(lightStatus.latestEventSeq, latestSeq);
    assert.deepEqual(lightStatus.recentEvents, []);

    // 5. Ring buffer wrap-around unit check on BridgeEventHub
    const smallHub = new BridgeEventHub({ maxEvents: 3 });
    for (let i = 1; i <= 5; i++) smallHub.emit('test_ev', { n: i });
    assert.equal(smallHub.latestSeq, 5);
    assert.deepEqual(
      smallHub.getRecent(10).map((e) => e.seq),
      [3, 4, 5],
    );
    assert.deepEqual(
      smallHub.getEventsSince(3).map((e) => e.seq),
      [4, 5],
    );

    // 6. Clean server.close() tears down open SSE streams promptly without hanging
    const closeStart = Date.now();
    await new Promise((r) => server.close(r));
    assert.ok(Date.now() - closeStart < 1500, 'server.close() must tear down active /bridge/events streams cleanly');
    ac1.abort();
    ac2.abort();
    await reader1.cancel().catch(() => {});
    await reader2.cancel().catch(() => {});
  } finally {
    executor.shutdown();
    if (server.listening) {
      await new Promise((r) => server.close(r));
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('22. desktop/shared/gemini_dom_bridge.js Trusted-Types safety, structured decision extraction, and card/composer actuation', async () => {
  const bridgeScriptPath = path.resolve(import.meta.dirname, '..', 'desktop', 'shared', 'gemini_dom_bridge.js');
  const contentScriptPath = path.resolve(import.meta.dirname, '..', 'extension', 'content.js');
  const bridgeSrc = fs.readFileSync(bridgeScriptPath, 'utf8');
  const contentSrc = fs.readFileSync(contentScriptPath, 'utf8');

  // 1. Strict Trusted-Types & zero-chrome.runtime static assertions on desktop/shared/gemini_dom_bridge.js
  assert.equal(/\binnerHTML\b/i.test(bridgeSrc), false, 'gemini_dom_bridge.js must have ZERO innerHTML references');
  assert.equal(/\bouterHTML\b/i.test(bridgeSrc), false, 'gemini_dom_bridge.js must have ZERO outerHTML references');
  assert.equal(/\binsertAdjacentHTML\b/i.test(bridgeSrc), false, 'gemini_dom_bridge.js must have ZERO insertAdjacentHTML');
  assert.equal(/\bdocument\.write\b/i.test(bridgeSrc), false, 'gemini_dom_bridge.js must have ZERO document.write');
  assert.equal(/\bchrome\.runtime\b/i.test(bridgeSrc), false, 'gemini_dom_bridge.js must have ZERO chrome.runtime dependency');
  execFileSync(process.execPath, ['--check', bridgeScriptPath], { windowsHide: true });

  const NodeConst = {
    ELEMENT_NODE: 1,
    TEXT_NODE: 3,
    DOCUMENT_POSITION_DISCONNECTED: 1,
    DOCUMENT_POSITION_PRECEDING: 2,
    DOCUMENT_POSITION_FOLLOWING: 4,
    DOCUMENT_POSITION_CONTAINS: 8,
    DOCUMENT_POSITION_CONTAINED_BY: 16,
  };

  function makeTextNode(val) {
    return { nodeType: 3, nodeValue: val, textContent: val };
  }

  function makeDomEl({
    tagName = 'DIV',
    attrs = {},
    text = '',
    order = 0,
    disabled = false,
    checked = false,
    children = [],
    ancestors = [],
    onClick = null,
  } = {}) {
    const el = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      attrs: { ...attrs },
      type: attrs.type || '',
      placeholder: attrs.placeholder || '',
      disabled,
      readOnly: false,
      checked,
      hidden: false,
      value: attrs.value || '',
      _text: text,
      childNodes: text ? [makeTextNode(text)] : [],
      children: [...children],
      parentElement: ancestors[0] || null,
      _order: order,
      _ancestors: [...ancestors],
      _clicked: 0,
      _dispatched: [],
      _onClick: onClick,
      isConnected: true,
      classList: {
        _set: new Set(String(attrs.class || '').split(/\s+/).filter(Boolean)),
        contains(c) {
          return this._set.has(c);
        },
        add(c) {
          this._set.add(c);
        },
        remove(c) {
          this._set.delete(c);
        },
      },
      get textContent() {
        if (this.childNodes.length > 0) {
          return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? '').join('');
        }
        return this._text;
      },
      set textContent(v) {
        this._text = String(v || '');
        this.childNodes = this._text ? [makeTextNode(this._text)] : [];
      },
      get innerText() {
        return this.textContent;
      },
      appendChild(ch) {
        this.childNodes.push(ch);
        if (ch.nodeType === 1) this.children.push(ch);
        return ch;
      },
      focus() {},
      click() {
        this._clicked += 1;
        if (typeof this._onClick === 'function') this._onClick(this);
      },
      dispatchEvent(ev) {
        this._dispatched.push(ev);
        return true;
      },
      getAttribute(k) {
        return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
      },
      getBoundingClientRect() {
        return { width: 120, height: 30 };
      },
      matches(sel) {
        return sel.split(',').some((p) => p.trim().toLowerCase() === this.tagName.toLowerCase());
      },
      closest(sel) {
        const parts = sel.split(',').map((p) => p.trim().toLowerCase());
        for (const node of [this, ...this._ancestors]) {
          for (const p of parts) {
            if (p === 'model-response' && node.tagName === 'MODEL-RESPONSE') return node;
            if (p === 'user-query' && node.tagName === 'USER-QUERY') return node;
            if (p === 'rich-textarea' && node.tagName === 'RICH-TEXTAREA') return node;
            if (p === '[data-message-author-role="model"]' && node.getAttribute?.('data-message-author-role') === 'model') return node;
            if (p === '[data-message-author-role]' && node.getAttribute?.('data-message-author-role')) return node;
          }
        }
        return null;
      },
      contains(other) {
        if (!other) return false;
        if (this === other) return true;
        if (other._ancestors?.includes(this)) return true;
        return this.children.some((c) => c === other || c.contains?.(other));
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const ch of n.children || []) {
            if (matchesSel(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      compareDocumentPosition(other) {
        if (!other || !other.isConnected) return NodeConst.DOCUMENT_POSITION_DISCONNECTED;
        if (this === other) return 0;
        if (this.contains(other)) return NodeConst.DOCUMENT_POSITION_CONTAINED_BY;
        return other._order > this._order ? NodeConst.DOCUMENT_POSITION_FOLLOWING : NodeConst.DOCUMENT_POSITION_PRECEDING;
      },
    };
    return el;
  }

  function matchesSel(el, sel) {
    const tag = el.tagName.toLowerCase();
    return sel.split(',').some((raw) => {
      const part = raw.trim().toLowerCase();
      if (!part) return false;
      if (part === tag) return true;
      if (part === 'div[contenteditable="true"][role="textbox"]' && tag === 'div' && el.getAttribute('contenteditable') === 'true') return true;
      if (part === 'button[aria-label*="enviar" i]' && tag === 'button' && /enviar/i.test(el.getAttribute('aria-label') || '')) return true;
      if (part === '.cdk-overlay-container [role="option"]' && el.getAttribute('role') === 'option') return true;
      if (part === 'model-response message-content' && tag === 'message-content') return true;
      if (part.startsWith('input') && tag === 'input') {
        if (part.includes('[type="radio"]') && el.type === 'radio') return true;
        if (part.includes('[type="checkbox"]') && el.type === 'checkbox') return true;
        if (part.includes(':not([type="hidden"])') && !['hidden', 'radio', 'checkbox'].includes(el.type)) return true;
      }
      if (part === '[role="radio"]' && el.getAttribute('role') === 'radio') return true;
      if (part === '[role="checkbox"]' && el.getAttribute('role') === 'checkbox') return true;
      if (part === '[role="button"]' && el.getAttribute('role') === 'button') return true;
      if (part === '[role="option"]' && el.getAttribute('role') === 'option') return true;
      return false;
    });
  }

  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }

  // Build radio + free-text + separate submit card + excluded Copy toolbar button + composer + mention autocomplete
  const composerEl = makeDomEl({ tagName: 'DIV', attrs: { contenteditable: 'true', role: 'textbox' }, order: 500 });
  const composerRoot = makeDomEl({ tagName: 'RICH-TEXTAREA', order: 499, children: [composerEl] });
  composerEl._ancestors = [composerRoot];
  composerEl.parentElement = composerRoot;

  const sendBtn = makeDomEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Enviar' },
    order: 501,
    ancestors: [composerRoot],
    onClick: () => {
      composerEl.textContent = '';
    },
  });
  composerRoot.children.push(sendBtn);

  let mentionChipOverlay = false;
  let mentionClicked = false;
  const mentionOpt = makeDomEl({
    tagName: 'MAT-OPTION',
    attrs: { role: 'option' },
    text: '@Agy Gemini Orchestrator',
    order: 600,
    onClick: () => {
      mentionClicked = true;
      composerEl.textContent = '';
      composerEl.appendChild(makeDomEl({ tagName: 'SPAN', attrs: { class: 'mention' }, text: '@Agy Gemini Orchestrator' }));
    },
  });

  const turn = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 100 });
  const msgContent = makeDomEl({
    tagName: 'MESSAGE-CONTENT',
    text: 'Qual estratégia de cache devemos usar?',
    order: 101,
    ancestors: [turn],
  });
  const radio1 = makeDomEl({ tagName: 'MAT-RADIO-BUTTON', text: 'A) Ring buffer em memória', order: 102, checked: true, ancestors: [turn] });
  const radio2 = makeDomEl({ tagName: 'MAT-RADIO-BUTTON', text: 'B) Redis externo', order: 103, ancestors: [turn] });
  const radio3 = makeDomEl({ tagName: 'MAT-RADIO-BUTTON', text: 'C) SQLite WAL', order: 104, ancestors: [turn] });
  const freeText = makeDomEl({
    tagName: 'INPUT',
    attrs: { type: 'text', placeholder: 'Outro motivo' },
    order: 105,
    ancestors: [turn],
  });
  const submitCardBtn = makeDomEl({ tagName: 'BUTTON', text: 'Enviar resposta', order: 106, ancestors: [turn] });
  const copyToolbarBtn = makeDomEl({ tagName: 'BUTTON', text: 'Copiar', order: 107, ancestors: [turn] });
  turn.children.push(msgContent, radio1, radio2, radio3, freeText, submitCardBtn, copyToolbarBtn);

  let activeNodes = [turn, msgContent, radio1, radio2, radio3, freeText, submitCardBtn, copyToolbarBtn, composerRoot, composerEl, sendBtn];
  const emittedEvents = [];
  const docListeners = [];

  const sandbox = {
    console,
    Date,
    URL,
    Event: FakeEvent,
    InputEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    Node: NodeConst,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    location: { href: 'https://gemini.google.com/app/tauri_chat_22' },
    __AGY_DESKTOP_EMIT__: (ev, payload) => emittedEvents.push({ ev, payload }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document: {
      hidden: false,
      hasFocus: () => false,
      documentElement: {},
      body: null,
      createElement: (tag) => makeDomEl({ tagName: tag }),
      createTextNode: (t) => makeTextNode(t),
      querySelectorAll(sel) {
        const list = [...activeNodes, ...(mentionChipOverlay ? [mentionOpt] : [])];
        return list.filter((n) => matchesSel(n, sel));
      },
      addEventListener(ev, fn) {
        docListeners.push([ev, fn]);
      },
      removeEventListener(ev, fn) {
        for (let i = docListeners.length - 1; i >= 0; i--) {
          if (docListeners[i][0] === ev && docListeners[i][1] === fn) docListeners.splice(i, 1);
        }
      },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(bridgeSrc, ctx);

  try {
    const bridge = sandbox.__AGY_GEMINI_BRIDGE__;
    assert.ok(bridge, 'window.__AGY_GEMINI_BRIDGE__ must be registered');
    assert.equal(typeof bridge.pullSnapshot, 'function');
    assert.equal(typeof bridge.actuateDecision, 'function');
    assert.equal(typeof bridge.sendPrompt, 'function');
    assert.equal(typeof bridge.setConfig, 'function');
    assert.equal(typeof bridge.teardown, 'function');
    assert.ok(emittedEvents.some((e) => e.ev === 'bridge_ready'));

    // 2. Structured decisionCard extraction
    const snap = bridge.pullSnapshot();
    assert.equal(snap.chatId, 'tauri_chat_22');
    assert.equal(snap.awaitingUserDecisionCard, true);
    assert.equal(snap.decisionCardReason, 'radio_or_checkbox_options');
    assert.ok(snap.decisionCard);
    assert.equal(snap.decisionCard.reason, 'radio_or_checkbox_options');
    assert.equal(snap.decisionCard.questionText, 'Qual estratégia de cache devemos usar?');
    assert.equal(snap.decisionCard.promptExcerpt, 'Qual estratégia de cache devemos usar?');
    assert.equal(snap.decisionCard.multiSelect, false);
    assert.equal(snap.decisionCard.hasFreeTextInput, true);
    assert.equal(snap.decisionCard.freeTextPlaceholder, 'Outro motivo');
    assert.equal(snap.decisionCard.submitLabel, 'Enviar resposta');
    assert.equal(snap.decisionCard.submitButtonLabel, 'Enviar resposta');
    assert.deepEqual(JSON.parse(JSON.stringify(snap.decisionCard.options)), [
      { index: 0, label: 'A) Ring buffer em memória', kind: 'radio', checked: true },
      { index: 1, label: 'B) Redis externo', kind: 'radio', checked: false },
      { index: 2, label: 'C) SQLite WAL', kind: 'radio', checked: false },
    ]);

    // 3. Card option actuation (index click + free-text input + separate submit button)
    const actCard = await bridge.actuateDecision({
      mode: 'card_option',
      optionIndices: [1],
      freeText: 'Preferir Redis em cluster',
      stepDelayMs: 5,
      verifyDelayMs: 10,
    });
    assert.equal(actCard.ok, true);
    assert.equal(actCard.actuatedMode, 'card_option');
    assert.deepEqual(Array.from(actCard.clickedIndices), [1]);
    assert.equal(radio2._clicked, 1);
    assert.equal(radio1._clicked, 0);
    assert.equal(freeText.value, 'Preferir Redis em cluster');
    assert.ok(freeText._dispatched.some((e) => e.type === 'input'));
    assert.equal(actCard.filledFreeText, true);
    assert.equal(actCard.submittedCard, true);
    assert.equal(submitCardBtn._clicked, 1);
    assert.equal(copyToolbarBtn._clicked, 0);

    // 4. Checkbox multi-select extraction & actuation (pre-checked cb0 must NOT be toggled off; inner input clicked; disabled submit unlocked)
    const cbTurn = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 200 });
    const cbMsg = makeDomEl({ tagName: 'MESSAGE-CONTENT', text: 'Selecione os alvos:', order: 201, ancestors: [cbTurn] });
    const cbSubmit = makeDomEl({ tagName: 'BUTTON', text: 'Confirmar', order: 205, disabled: true, ancestors: [cbTurn] });
    const cb0 = makeDomEl({ tagName: 'MAT-CHECKBOX', text: 'Windows', order: 202, checked: true, ancestors: [cbTurn] });
    const cb0Inner = makeDomEl({ tagName: 'INPUT', attrs: { type: 'checkbox' }, checked: true, order: 202, ancestors: [cb0, cbTurn] });
    cb0.children.push(cb0Inner);
    const cb1 = makeDomEl({ tagName: 'MAT-CHECKBOX', text: 'Linux', order: 203, ancestors: [cbTurn] });
    const cb2 = makeDomEl({ tagName: 'MAT-CHECKBOX', text: 'macOS', order: 204, ancestors: [cbTurn] });
    const cb2Inner = makeDomEl({
      tagName: 'INPUT',
      attrs: { type: 'checkbox' },
      order: 204,
      ancestors: [cb2, cbTurn],
      onClick: () => {
        cbSubmit.disabled = false;
      },
    });
    cb2.children.push(cb2Inner);
    cbTurn.children.push(cbMsg, cb0, cb1, cb2, cbSubmit);
    activeNodes = [cbTurn, cbMsg, cb0, cb0Inner, cb1, cb2, cb2Inner, cbSubmit, composerRoot, composerEl, sendBtn];

    const cbSnap = bridge.pullSnapshot();
    assert.equal(cbSnap.decisionCard.multiSelect, true);
    assert.equal(cbSnap.decisionCard.options[0].kind, 'checkbox');
    assert.equal(cbSnap.decisionCard.options[0].checked, true);
    assert.equal(cbSnap.decisionCard.submitLabel, 'Confirmar');
    const cbAct = await bridge.actuateDecision({ mode: 'card_option', optionIndices: [0, 2], stepDelayMs: 5 });
    assert.equal(cbAct.ok, true);
    assert.deepEqual(Array.from(cbAct.clickedIndices), [0, 2]);
    assert.equal(cb0._clicked, 0, 'Pre-checked checkbox host must not be toggled off');
    assert.equal(cb0Inner._clicked, 0, 'Pre-checked checkbox inner input must not be toggled off');
    assert.equal(cb1._clicked, 0);
    assert.equal(cb2Inner._clicked, 1, 'MAT-CHECKBOX must click inner <input> rather than host');
    assert.equal(cb2._clicked, 0);
    assert.equal(cbAct.submittedCard, true);
    assert.equal(cbSubmit._clicked, 1);

    // 4b. Hybrid <clarification-card> (choice buttons + free-text input + initially disabled submit) + strict optionIndices validation
    const hybridTurn = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 250 });
    const hybridCard = makeDomEl({ tagName: 'CLARIFICATION-CARD', order: 251, ancestors: [hybridTurn] });
    const hybridSubmit = makeDomEl({ tagName: 'BUTTON', text: 'Enviar resposta', order: 255, disabled: true, ancestors: [hybridCard, hybridTurn] });
    const hBtnA = makeDomEl({ tagName: 'BUTTON', text: 'Plano A', order: 252, ancestors: [hybridCard, hybridTurn] });
    const hBtnB = makeDomEl({
      tagName: 'BUTTON',
      text: 'Plano B',
      order: 253,
      ancestors: [hybridCard, hybridTurn],
      onClick: () => {
        hybridSubmit.disabled = false;
      },
    });
    const hInput = makeDomEl({ tagName: 'INPUT', attrs: { type: 'text', placeholder: 'Outro' }, order: 254, ancestors: [hybridCard, hybridTurn] });
    hybridCard.children.push(hBtnA, hBtnB, hInput, hybridSubmit);
    hybridTurn.children.push(hybridCard);
    activeNodes = [hybridTurn, hybridCard, hBtnA, hBtnB, hInput, hybridSubmit, composerRoot, composerEl, sendBtn];

    const hybridSnap = bridge.pullSnapshot();
    assert.equal(hybridSnap.decisionCard.reason, 'decision_custom_card');
    assert.equal(hybridSnap.decisionCard.options.length, 2);
    assert.equal(hybridSnap.decisionCard.options[0].label, 'Plano A');
    assert.equal(hybridSnap.decisionCard.options[1].label, 'Plano B');
    assert.equal(hybridSnap.decisionCard.hasFreeTextInput, true);
    assert.equal(hybridSnap.decisionCard.submitLabel, 'Enviar resposta');

    // Invalid optionIndices ([null, '', false]) must NOT coerce to index 0; must fall back to optionLabels ('Plano B')
    const strictIdxAct = await bridge.actuateDecision({
      mode: 'card_option',
      optionIndices: [null, '', false],
      optionLabels: ['Plano B'],
      stepDelayMs: 5,
    });
    assert.equal(strictIdxAct.ok, true);
    assert.deepEqual(Array.from(strictIdxAct.clickedIndices), [1]);
    assert.equal(hBtnA._clicked, 0);
    assert.equal(hBtnB._clicked, 1);
    assert.equal(hybridSubmit._clicked, 1);

    // 4c. Native <label><input type="radio">...</label> and aria-labelledby extraction
    const nativeTurn = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 260 });
    const lbl1 = makeDomEl({ tagName: 'LABEL', text: 'Native Choice 1', order: 261, ancestors: [nativeTurn] });
    const nativeR1 = makeDomEl({ tagName: 'INPUT', attrs: { type: 'radio' }, order: 262, ancestors: [lbl1, nativeTurn] });
    nativeR1.labels = [lbl1];
    lbl1.children.push(nativeR1);
    const ariaLbl2 = makeDomEl({ tagName: 'SPAN', attrs: { id: 'lbl_opt_2' }, text: 'Aria Label Choice 2', order: 263, ancestors: [nativeTurn] });
    const nativeR2 = makeDomEl({ tagName: 'INPUT', attrs: { type: 'radio', 'aria-labelledby': 'lbl_opt_2' }, order: 264, ancestors: [nativeTurn] });
    nativeTurn.children.push(lbl1, ariaLbl2, nativeR2);
    sandbox.document.getElementById = (id) => (id === 'lbl_opt_2' ? ariaLbl2 : null);
    activeNodes = [nativeTurn, lbl1, nativeR1, ariaLbl2, nativeR2, composerRoot, composerEl, sendBtn];
    const nativeSnap = bridge.pullSnapshot();
    assert.equal(nativeSnap.decisionCard.options[0].label, 'Native Choice 1');
    assert.equal(nativeSnap.decisionCard.options[1].label, 'Aria Label Choice 2');
    sandbox.document.getElementById = undefined;

    // 5. Card dismissed -> graceful fallback to composer_prompt with mention-chip resolution
    const plainTurn = makeDomEl({ tagName: 'MODEL-RESPONSE', order: 300 });
    const plainMsg = makeDomEl({ tagName: 'MESSAGE-CONTENT', text: 'Pronto.', order: 301, ancestors: [plainTurn] });
    plainTurn.children.push(plainMsg);
    activeNodes = [plainTurn, plainMsg, composerRoot, composerEl, sendBtn];
    mentionChipOverlay = true;
    sendBtn._clicked = 0;

    const fallbackAct = await bridge.actuateDecision({
      mode: 'card_option',
      optionIndices: [0],
      promptText: 'Seguir com opção B',
      stepDelayMs: 5,
      verifyDelayMs: 10,
    });
    assert.equal(fallbackAct.ok, true);
    assert.equal(fallbackAct.actuatedMode, 'composer_prompt_fallback');
    assert.equal(fallbackAct.resolvedChip, true);
    assert.equal(mentionClicked, true);
    assert.equal(sendBtn._clicked, 1);

    // Direct composer_prompt with ensureMention: false skips mention resolution
    mentionClicked = false;
    sendBtn._clicked = 0;
    const rawPromptAct = await bridge.actuateDecision({
      mode: 'composer_prompt',
      promptText: 'Resposta direta sem menção',
      ensureMention: false,
      stepDelayMs: 5,
      verifyDelayMs: 10,
    });
    assert.equal(rawPromptAct.ok, true);
    assert.equal(rawPromptAct.actuatedMode, 'composer_prompt');
    assert.equal(rawPromptAct.resolvedChip, false);
    assert.equal(mentionClicked, false);
    assert.equal(sendBtn._clicked, 1);

    // 6. Teardown cleans up global handle and event listeners
    bridge.teardown();
    assert.equal(sandbox.__AGY_GEMINI_BRIDGE__, undefined);
    assert.equal(docListeners.length, 0);

    // 6b. document_start startup (documentElement === null) observes document and upgrades on DOMContentLoaded
    const observedTargets = [];
    const startListeners = new Map();
    const startDoc = {
      hidden: false,
      hasFocus: () => false,
      documentElement: null,
      body: null,
      querySelectorAll: () => [],
      addEventListener(ev, fn) {
        startListeners.set(ev, fn);
      },
      removeEventListener(ev, fn) {
        if (startListeners.get(ev) === fn) startListeners.delete(ev);
      },
    };
    const startSandbox = {
      console,
      Date,
      URL,
      Node: NodeConst,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      location: { href: 'https://gemini.google.com/app/doc_start_22' },
      MutationObserver: class {
        observe(target) {
          observedTargets.push(target);
        }
        disconnect() {}
      },
      document: startDoc,
    };
    startSandbox.globalThis = startSandbox;
    startSandbox.window = startSandbox;
    vm.runInContext(bridgeSrc, vm.createContext(startSandbox));
    try {
      assert.equal(observedTargets.length, 1);
      assert.equal(observedTargets[0], startDoc, 'At document_start, observer must attach to document immediately');
      assert.ok(startListeners.has('DOMContentLoaded'));
      const fakeHtml = { tagName: 'HTML' };
      startDoc.documentElement = fakeHtml;
      startListeners.get('DOMContentLoaded')();
      assert.equal(observedTargets[observedTargets.length - 1], fakeHtml);
    } finally {
      startSandbox.__AGY_GEMINI_BRIDGE__?.teardown?.();
    }

    // 7. extension/content.js parity: PULL_TAB_SNAPSHOT exposes decisionCard & ACTUATE_DECISION actuates card
    activeNodes = [turn, msgContent, radio1, radio2, radio3, freeText, submitCardBtn, copyToolbarBtn, composerRoot, composerEl, sendBtn];
    radio3._clicked = 0;
    submitCardBtn._clicked = 0;
    let extListener = null;
    const extSandbox = {
      ...sandbox,
      AgyBridgeLogic: Logic,
      chrome: {
        runtime: {
          id: 'ext-parity-22',
          onMessage: { addListener: (fn) => { extListener = fn; }, removeListener() {} },
          sendMessage: () => Promise.resolve({ ok: true }),
        },
      },
    };
    extSandbox.globalThis = extSandbox;
    vm.runInContext(contentSrc, vm.createContext(extSandbox));
    try {
      let extSnap = null;
      extListener({ type: 'PULL_TAB_SNAPSHOT' }, {}, (r) => { extSnap = r; });
      assert.equal(extSnap.decisionCard?.reason, 'radio_or_checkbox_options');
      assert.equal(extSnap.decisionCard?.options.length, 3);
      assert.equal(extSnap.decisionCard?.submitButtonLabel, 'Enviar resposta');

      const extAct = await new Promise((resolve) => {
        const asyncFlag = extListener(
          { type: 'ACTUATE_DECISION', mode: 'card_option', optionIndices: [2], stepDelayMs: 5 },
          {},
          resolve,
        );
        assert.equal(asyncFlag, true);
      });
      assert.equal(extAct.ok, true);
      assert.equal(radio3._clicked, 1);
      assert.equal(submitCardBtn._clicked, 1);
    } finally {
      extSandbox.__AGY_CARBON_BRIDGE_TEARDOWN__?.();
    }

    // 8. extractConversationTitle / sanitizeConversationTitle auto-naming logic
    const logicApi = bridge.logic;
    assert.equal(logicApi.sanitizeConversationTitle('Pipeline HDR 144Hz - Google Gemini'), 'Pipeline HDR 144Hz');
    assert.equal(logicApi.sanitizeConversationTitle('Google Gemini — Ciclo 5 Desktop'), 'Ciclo 5 Desktop');
    assert.equal(logicApi.sanitizeConversationTitle('Gemini'), '');
    assert.equal(logicApi.sanitizeConversationTitle('Nova conversa'), '');
    assert.equal(logicApi.sanitizeConversationTitle('New chat'), '');
  } finally {
    sandbox.__AGY_GEMINI_BRIDGE__?.teardown?.();
  }
});

test('23. Anti-phantom historical cycle baseline seeding in extension/logic.js', () => {
  const now = Date.parse('2026-12-26T00:30:00Z');
  const histFailUpdated = '2026-12-25T21:00:00Z';
  const staleReviewUpdated = '2026-12-26T00:10:00Z'; // 20 min ago (> 10 min threshold)
  const freshReviewUpdated = '2026-12-26T00:29:40Z'; // 20s ago (< 10 min threshold)
  const liveFailUpdated = '2026-12-26T00:30:20Z'; // after baselineSeededAt

  const initialBridge = {
    activeCycles: [
      {
        id: 'cyc_stale_rev',
        repoName: 'RepoA',
        repoPath: 'C:\\src\\RepoA',
        status: 'awaiting_review',
        updatedAt: staleReviewUpdated,
      },
      {
        id: 'cyc_fresh_rev',
        repoName: 'RepoB',
        repoPath: 'C:\\src\\RepoB',
        status: 'awaiting_review',
        updatedAt: freshReviewUpdated,
      },
    ],
    recentTerminalCycles: [
      {
        id: 'cyc_hist_fail',
        repoName: 'RepoA',
        repoPath: 'C:\\src\\RepoA',
        status: 'failed',
        updatedAt: histFailUpdated,
      },
    ],
    bridgeConfig: { stallTimeoutSec: 35 },
  };

  const baselineStamps = Logic.seedBaselineCycleStamps(initialBridge, now);
  assert.ok(baselineStamps.includes(`cyc_hist_fail:failed@${histFailUpdated}`));
  assert.ok(baselineStamps.includes(`cyc_stale_rev:awaiting_review@${staleReviewUpdated}`));
  assert.ok(!baselineStamps.some((s) => s.startsWith('cyc_fresh_rev:')));

  // 1. Pre-existing failed cycle in newly opened old chat is suppressed
  const suppressedFail = Logic.evaluateStallAndRecovery({
    bridgeStatus: initialBridge,
    chatConfig: { continuousMode: true, autoReconnect: true, boundRepo: '' },
    tabRuntime: {
      isStreaming: false,
      mentionedCycleIds: ['cyc_hist_fail'],
      baselineSeeded: true,
      baselineSeededAt: now,
      baselineCycleStamps: baselineStamps,
    },
    nowMs: now + 15_000,
  });
  assert.equal(suppressedFail.shouldRecover, false);
  assert.equal(suppressedFail.reason, 'cycle_baseline_seeded');

  // 2. Pre-existing stale (> 10m) awaiting_review cycle is suppressed
  const suppressedStale = Logic.evaluateStallAndRecovery({
    bridgeStatus: initialBridge,
    chatConfig: { continuousMode: true, autoReconnect: true, boundRepo: 'C:\\src\\RepoA' },
    tabRuntime: {
      isStreaming: false,
      mentionedCycleIds: ['cyc_stale_rev'],
      baselineSeeded: true,
      baselineSeededAt: now,
      baselineCycleStamps: baselineStamps,
    },
    nowMs: now + 15_000,
  });
  assert.equal(suppressedStale.shouldRecover, false);
  assert.equal(suppressedStale.reason, 'cycle_baseline_seeded');

  // 3. Fresh awaiting_review cycle (< 10m) still wakes normally
  const wakesFresh = Logic.evaluateStallAndRecovery({
    bridgeStatus: initialBridge,
    chatConfig: { continuousMode: true, autoReconnect: true, boundRepo: 'C:\\src\\RepoB' },
    tabRuntime: {
      isStreaming: false,
      mentionedCycleIds: ['cyc_fresh_rev'],
      baselineSeeded: true,
      baselineSeededAt: now,
      baselineCycleStamps: baselineStamps,
    },
    nowMs: now + 15_000,
  });
  assert.equal(wakesFresh.shouldRecover, true);
  assert.equal(wakesFresh.reason, 'awaiting_review_stalled');

  // 4. Newly failing live cycle AFTER baselineSeededAt wakes normally
  const liveFailBridge = {
    activeCycles: [],
    recentTerminalCycles: [
      {
        id: 'cyc_live_fail',
        repoName: 'RepoA',
        repoPath: 'C:\\src\\RepoA',
        status: 'failed',
        updatedAt: liveFailUpdated,
      },
    ],
    bridgeConfig: { stallTimeoutSec: 35 },
  };
  const wakesLiveFail = Logic.evaluateStallAndRecovery({
    bridgeStatus: liveFailBridge,
    chatConfig: { continuousMode: true, autoReconnect: true, boundRepo: '' },
    tabRuntime: {
      isStreaming: false,
      mentionedCycleIds: ['cyc_live_fail'],
      baselineSeeded: true,
      baselineSeededAt: now,
      baselineCycleStamps: baselineStamps,
    },
    nowMs: Date.parse(liveFailUpdated) + 12_000,
  });
  assert.equal(wakesLiveFail.shouldRecover, true);
  assert.equal(wakesLiveFail.reason, 'antigravity_cycle_failed');
});

test('24. background.js re-seeds persisted runtime baseline when re-opening a previously visited chat tab', async () => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const chatId = 'reopen_hist_chat_24';
  const oldFailTs = new Date(Date.now() - 120_000).toISOString();
  const storageData = {
    agy_bridge_store_v1: {
      bridgeUrl: 'http://127.0.0.1:4877',
      theme: 'dark',
      chats: {
        [chatId]: { continuousMode: true, autoReconnect: true, boundRepo: 'C:\\src\\RepoA' },
      },
      logs: [],
    },
    // Persisted from yesterday with baselineSeeded: true and old tabId 101
    agy_bridge_runtime_v1: {
      [chatId]: {
        chatId,
        tabId: 101,
        baselineSeeded: true,
        baselineSeededAt: Date.now() - 86_400_000,
        baselineCycleStamps: [],
        mentionedCycleIds: ['cyc_yesterday_fail'],
      },
    },
  };
  let messageListener = null;
  const injectedPrompts = [];

  globalThis.chrome = {
    runtime: {
      id: 'ext-reseed-24',
      getManifest: () => ({ version: '1.0.0' }),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onConnect: { addListener() {} },
      onMessage: { addListener: (fn) => { messageListener = fn; } },
    },
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (Object.hasOwn(storageData, k)) out[k] = structuredClone(storageData[k]);
          }
          return out;
        },
        async set(obj) {
          Object.assign(storageData, structuredClone(obj));
        },
      },
    },
    alarms: { get: async () => null, create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    tabs: {
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
      query: async () => [],
      update: async () => ({}),
      sendMessage: async (_tabId, msg) => {
        if (msg?.type === 'STEP_INSERT_PROMPT' || msg?.type === 'INJECT_AND_SEND') {
          injectedPrompts.push(msg.prompt);
          return { ok: true, inserted: true, sent: true };
        }
        return { ok: true, verified: true };
      },
    },
    windows: { onRemoved: { addListener() {} } },
  };
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    async json() {
      if (String(url).includes('/bridge/status')) {
        return {
          ok: true,
          activeCycles: [],
          recentTerminalCycles: [
            {
              id: 'cyc_yesterday_fail',
              repoName: 'RepoA',
              repoPath: 'C:\\src\\RepoA',
              status: 'failed',
              updatedAt: oldFailTs,
            },
          ],
          repos: [],
          bridgeConfig: { stallTimeoutSec: 35 },
        };
      }
      return { ok: true };
    },
  });

  try {
    await import(`../extension/background.js?reseed_test=${Date.now()}`);
    assert.equal(typeof messageListener, 'function');

    // Re-open the chat in a brand-new tabId (202 != 101) — must re-seed baseline and inject 0 phantom prompts
    const resp = await new Promise((resolve) => {
      messageListener(
        {
          type: 'CONTENT_HEARTBEAT',
          chatId,
          url: `https://gemini.google.com/app/${chatId}`,
          isStreaming: false,
          userTypingActive: false,
          latestTurnRole: 'assistant',
          mentionedCycleIds: ['cyc_yesterday_fail'],
        },
        { tab: { id: 202, url: `https://gemini.google.com/app/${chatId}`, autoDiscardable: false } },
        resolve,
      );
    });
    assert.equal(resp.ok, true);
    assert.equal(injectedPrompts.length, 0, 'Re-opening a persisted chat tab must not fire phantom failure prompts');
    assert.ok(
      resp.tabRuntime.baselineCycleStamps.includes(`cyc_yesterday_fail:failed@${oldFailTs}`),
      'Persisted runtime must merge freshly observed historical terminal cycle stamps on tab re-attach',
    );
  } finally {
    globalThis.__AGY_BG_STOP_POLLER__?.();
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  }
});

test('25. POST /bridge/cycle-control supports continue, POST /bridge/tab-state tracks hibernation/questions + SSE, and /bridge/nb3/* routes delegate to nb3Service', async () => {
  const tmp = makeTempDir('bridge-tab-nb3-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  initRepo(repo);

  const mockAgy = path.join(tmp, 'mock-agy.mjs');
  fs.writeFileSync(
    mockAgy,
    `console.log(JSON.stringify({ event: 'init', conversation_id: 'conv_bridge_cont', init: { model: 'gemini-4-neon-high' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv_bridge_cont', status: 'SUCCESS', response: 'Fixed on continue' } }));`,
    'utf8',
  );

  let nb3Started = 0;
  let nb3Stopped = 0;
  const nb3Calls = [];
  const mockNb3Service = {
    onEvent: null,
    start() {
      nb3Started += 1;
    },
    stop() {
      nb3Stopped += 1;
    },
    getStatus() {
      return {
        running: true,
        paused: false,
        pauseReason: null,
        resumeAt: null,
        concurrency: 4,
        weeklyReservePct: 10,
        legacyDir: 'C:\\src\\Arte 2D para upscale\\_gemini',
        legacyActive: false,
        legacyLockHeld: false,
        legacyPendingCount: 0,
        counts: { queued: 1, running: 0, validating: 0, completed: 2, failed: 0, cancelled: 0, paused: 0, total: 3 },
        quota: { weeklyRemainingPct: 80, fiveHourRemainingPct: 95, checkedAt: null, resetAt: null },
        activeItems: [],
        recentItems: [],
        batches: [],
        updatedAt: '2026-12-26T12:00:00.000Z',
      };
    },
    listItems(opts) {
      nb3Calls.push({ op: 'listItems', opts });
      return [{ id: 'nb3_1', batchId: opts?.batchId || 'batch_1', status: opts?.status || 'queued', repo: opts?.repo || 'repo' }];
    },
    enqueue(body) {
      nb3Calls.push({ op: 'enqueue', body });
      return { ok: true, batchId: 'batch_99', items: [{ id: 'nb3_99', status: 'queued' }] };
    },
    control(body) {
      nb3Calls.push({ op: 'control', body });
      if (body.action === 'supersede_legacy' && body.confirm !== true) {
        return { ok: false, error: 'confirm: true is required to supersede legacy rodar.py' };
      }
      return { ok: true, action: body.action, paused: body.action === 'pause' };
    },
  };

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    ignoreConfigFile: true,
    executionBackend: 'cli',
    agyBin: [process.execPath, mockAgy],
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server, bridgeEvents } = createOrchestratorHttpServer({
    config,
    store,
    executor,
    nb3Service: mockNb3Service,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const getHeaders = { 'X-Agy-Bridge-Client': 'agy-local-test' };
  const postHeaders = { 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-tauri-app' };

  const ac = new AbortController();
  let sseReader = null;

  try {
    assert.equal(nb3Started, 1);

    // 1. Seed initial tab state and open SSE stream to inspect bridge_hello
    const initTabRes = await fetch(`${base}/bridge/tab-state`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        source: 'desktop',
        tabs: [
          {
            label: 'tab-1',
            title: 'Repo Review',
            url: 'https://gemini.google.com/app/chat1',
            status: 'idle',
            hibernated: false,
            boundRepo: repo,
            pendingQuestion: null,
            mentionedCycleIds: ['cyc_demo'],
            updatedAt: '2026-12-26T12:00:00.000Z',
          },
        ],
      }),
    });
    assert.equal(initTabRes.status, 200);
    const initTabJson = await initTabRes.json();
    assert.equal(initTabJson.emittedCount, 0);
    assert.equal(initTabJson.geminiTabs.length, 1);
    assert.equal(initTabJson.pendingQuestions.length, 0);

    const sseRes = await fetch(`${base}/bridge/events?stream=1`, {
      headers: { Accept: 'text/event-stream', 'X-Agy-Bridge-Client': 'agy-tauri-app' },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    sseReader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const sseEvents = [];

    const pumpSse = async (predicate) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate(sseEvents)) return;
        const { value, done } = await Promise.race([
          sseReader.read(),
          new Promise((r) => setTimeout(() => r({ value: null, done: false }), 150)),
        ]);
        if (done) break;
        if (value) {
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop() || '';
          for (const frame of frames) {
            const lines = frame.split('\n');
            let event = 'message';
            let dataStr = '';
            for (const line of lines) {
              if (line.startsWith('event: ')) event = line.slice(7).trim();
              else if (line.startsWith('data: ')) dataStr += line.slice(6);
            }
            if (dataStr) {
              try {
                sseEvents.push({ event, data: JSON.parse(dataStr) });
              } catch {
                // ignore malformed test frame
              }
            }
          }
        }
      }
      assert.ok(predicate(sseEvents), `Timed out waiting for SSE predicate. Got: ${sseEvents.map((e) => e.event).join(', ')}`);
    };

    await pumpSse((evs) => evs.some((e) => e.event === 'bridge_hello'));
    const hello = sseEvents.find((e) => e.event === 'bridge_hello').data.data;
    assert.equal(hello.geminiTabs.length, 1);
    assert.equal(hello.pendingQuestions.length, 0);
    assert.equal(hello.nb3Status.counts.total, 3);

    // 2. Tab becomes hibernated and gets a pendingQuestion -> emits gemini_tab_updated SSE
    const updateTabRes = await fetch(`${base}/bridge/tab-state`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        source: 'desktop',
        tabs: [
          {
            label: 'tab-1',
            title: 'Repo Review',
            url: 'https://gemini.google.com/app/chat1',
            status: 'waiting_question',
            hibernated: true,
            boundRepo: repo,
            pendingQuestion: {
              kind: 'clarification',
              questionText: 'Posso aplicar o patch agora?',
              confidence: 0.92,
              matchedRule: 'pt_confirmation',
              turnHash: 'turn_abc_1',
              detectedAt: '2026-12-26T12:01:00.000Z',
            },
            mentionedCycleIds: ['cyc_demo'],
          },
        ],
      }),
    });
    assert.equal(updateTabRes.status, 200);
    const updateTabJson = await updateTabRes.json();
    assert.equal(updateTabJson.emittedCount, 1);
    assert.equal(updateTabJson.pendingQuestions.length, 1);
    assert.equal(updateTabJson.pendingQuestions[0].pendingQuestion.turnHash, 'turn_abc_1');

    // Identical resend should emit 0 SSE events
    const dupTabRes = await fetch(`${base}/bridge/tab-state`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        source: 'desktop',
        tabs: [
          {
            label: 'tab-1',
            title: 'Repo Review',
            url: 'https://gemini.google.com/app/chat1',
            status: 'waiting_question',
            hibernated: true,
            boundRepo: repo,
            pendingQuestion: {
              kind: 'clarification',
              questionText: 'Posso aplicar o patch agora?',
              confidence: 0.92,
              matchedRule: 'pt_confirmation',
              turnHash: 'turn_abc_1',
              detectedAt: '2026-12-26T12:01:00.000Z',
            },
            mentionedCycleIds: ['cyc_demo'],
          },
        ],
      }),
    });
    assert.equal((await dupTabRes.json()).emittedCount, 0);

    // Invalid tab-state payloads -> 400
    const badSource = await fetch(`${base}/bridge/tab-state`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ source: 'web', tabs: [] }),
    });
    assert.equal(badSource.status, 400);
    const badTabs = await fetch(`${base}/bridge/tab-state`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ source: 'extension', tabs: {} }),
    });
    assert.equal(badTabs.status, 400);

    // S2: String confidence ('high'/'medium'/'low') in pendingQuestion is preserved (not coerced to null)
    const strConfRes = await fetch(`${base}/bridge/tab-state`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        source: 'extension',
        clientInstanceId: 'ext_s2',
        tabs: [
          {
            label: 'tab-ext-s2',
            title: 'String Confidence Tab',
            url: 'https://gemini.google.com/app/chat_s2',
            status: 'waiting_question',
            hibernated: false,
            boundRepo: repo,
            pendingQuestion: {
              kind: 'clarification',
              questionText: 'Confirmar execução?',
              confidence: 'high',
              matchedRule: 'pt_confirm',
              turnHash: 'turn_s2_1',
            },
          },
        ],
      }),
    });
    assert.equal(strConfRes.status, 200);
    const strConfJson = await strConfRes.json();
    const s2QuestionTab = strConfJson.pendingQuestions.find((t) => t.chatId === 'chat_s2');
    assert.ok(s2QuestionTab);
    assert.equal(s2QuestionTab.pendingQuestion.confidence, 'high');

    // Clear temporary extension tab state so subsequent GET /bridge/status asserts only desktop tab-1
    await fetch(`${base}/bridge/tab-state`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ source: 'extension', clientInstanceId: 'ext_s2', tabs: [] }),
    });

    // GET /bridge/status exposes geminiTabs, pendingQuestions, nb3Status, and stage progressPct/stageLabel
    const statusJson = await (await fetch(`${base}/bridge/status`, { headers: getHeaders })).json();
    assert.equal(statusJson.geminiTabs.length, 1);
    assert.equal(statusJson.geminiTabs[0].hibernated, true);
    assert.equal(statusJson.pendingQuestions.length, 1);
    assert.equal(statusJson.pendingQuestions[0].label, 'tab-1');
    assert.equal(statusJson.nb3Status.concurrency, 4);

    // Stage-based progressPct & stageLabel unit checks (never iteration/maxIterations)
    assert.deepEqual(computeCycleProgress({ status: 'planned', iteration: 1, maxIterations: 2 }), { progressPct: 10, stageLabel: 'Planejado' });
    assert.deepEqual(computeCycleProgress({ status: 'executing', rounds: [] }), { progressPct: 20, stageLabel: 'Executando' });
    assert.deepEqual(computeCycleProgress({ status: 'executing', rounds: [{ liveSteps: ['read_file src/a.js'] }] }), { progressPct: 25, stageLabel: 'Executando' });
    assert.deepEqual(computeCycleProgress({ status: 'executing', rounds: [{ liveSteps: ['edit_file src/a.js'] }] }), { progressPct: 50, stageLabel: 'Executando' });
    assert.deepEqual(computeCycleProgress({ status: 'executing', rounds: [{ liveSteps: ['build_and_test'] }] }), { progressPct: 70, stageLabel: 'Executando' });
    assert.deepEqual(computeCycleProgress({ status: 'executing', rounds: [{ liveSteps: ['Running /analise'] }] }), { progressPct: 82, stageLabel: 'Executando' });
    assert.deepEqual(computeCycleProgress({ status: 'awaiting_review', iteration: 1, maxIterations: 2 }), { progressPct: 90, stageLabel: 'Aguardando revisão' });
    assert.deepEqual(computeCycleProgress({ status: 'changes_requested' }), { progressPct: 60, stageLabel: 'Ajustes solicitados' });
    assert.deepEqual(computeCycleProgress({ status: 'paused', rounds: [{ status: 'completed' }] }), { progressPct: 90, stageLabel: 'Pausado' });
    assert.deepEqual(computeCycleProgress({ status: 'approved' }), { progressPct: 100, stageLabel: 'Aprovado' });
    assert.deepEqual(computeCycleProgress({ status: 'failed' }), { progressPct: null, stageLabel: 'Falhou' });
    assert.deepEqual(computeCycleProgress({ status: 'stopped' }), { progressPct: null, stageLabel: 'Parado' });
    assert.deepEqual(computeCycleProgress({ status: 'superseded' }), { progressPct: null, stageLabel: 'Substituído' });

    // 3. POST /bridge/cycle-control action: 'continue' across states
    const postCtrl = async (body) => {
      const r = await fetch(`${base}/bridge/cycle-control`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };

    const cyc = store.createCycle({ title: 'Bridge Continue Test', repo, plan: 'Fix', maxIterations: 3 });
    store.beginRound(cyc.id, { kind: 'implement', prompt: 'p', model: 'gemini-4-neon-high' });
    store.finishRound(cyc.id, 1, { status: 'completed', response: 'Done' });

    const cycStatusJson = await (await fetch(`${base}/bridge/status`, { headers: getHeaders })).json();
    const cycSummary = cycStatusJson.activeCycles.find((c) => c.id === cyc.id);
    assert.equal(cycSummary.progressPct, 90);
    assert.equal(cycSummary.stageLabel, 'Aguardando revisão');

    const contAwait = await postCtrl({ cycleId: cyc.id, action: 'continue' });
    assert.equal(contAwait.status, 200);
    assert.equal(contAwait.json.result.needsGeminiWake, true);
    assert.equal(contAwait.json.result.status, 'awaiting_review');

    await postCtrl({ cycleId: cyc.id, action: 'pause' });
    const contPaused = await postCtrl({ cycleId: cyc.id, action: 'continue' });
    assert.equal(contPaused.status, 200);
    assert.equal(contPaused.json.result.status, 'awaiting_review');
    assert.equal(contPaused.json.result.needsGeminiWake, true);

    store.setCycleStatus(cyc.id, 'failed');
    const contFailed = await postCtrl({ cycleId: cyc.id, action: 'continue' });
    assert.equal(contFailed.status, 200);
    assert.equal(contFailed.json.result.status, 'failed');
    assert.equal(contFailed.json.result.needsGeminiWake, true);

    // changes_requested -> dispatches fix round
    store.setCycleStatus(cyc.id, 'awaiting_review');
    store.recordReview(cyc.id, { verdict: 'changes_requested', summary: 'Fix it', feedback: 'Try again' });
    const contFix = await postCtrl({ cycleId: cyc.id, action: 'continue' });
    assert.equal(contFix.status, 200);
    assert.equal(contFix.json.result.resumedExecution, true);
    assert.equal(contFix.json.result.status, 'executing');
    await executor.waitForCycle(cyc.id, 10);

    // approved -> 409
    store.recordReview(cyc.id, { verdict: 'approved', summary: 'Ship it' });
    const contApproved = await postCtrl({ cycleId: cyc.id, action: 'continue' });
    assert.equal(contApproved.status, 409);

    // 4. NB3 routes + SSE forwarding
    const nb3StatusRes = await (await fetch(`${base}/bridge/nb3/status`, { headers: getHeaders })).json();
    assert.equal(nb3StatusRes.ok, true);
    assert.equal(nb3StatusRes.counts.total, 3);

    const nb3ItemsRes = await (
      await fetch(`${base}/bridge/nb3/items?batchId=b_42&status=completed&repo=repo&limit=5`, { headers: getHeaders })
    ).json();
    assert.equal(nb3ItemsRes.ok, true);
    assert.equal(nb3ItemsRes.count, 1);
    assert.equal(nb3ItemsRes.items[0].batchId, 'b_42');

    const nb3EnqRes = await (
      await fetch(`${base}/bridge/nb3/enqueue`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({ repo: 'repo', inputPath: 'in.png', prompt: 'upscale 4x' }),
      })
    ).json();
    assert.equal(nb3EnqRes.ok, true);
    assert.equal(nb3EnqRes.batchId, 'batch_99');

    const nb3CtrlRes = await (
      await fetch(`${base}/bridge/nb3/control`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({ action: 'pause' }),
      })
    ).json();
    assert.equal(nb3CtrlRes.ok, true);
    assert.equal(nb3CtrlRes.paused, true);

    const nb3RejectRes = await fetch(`${base}/bridge/nb3/control`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ action: 'supersede_legacy', confirm: false }),
    });
    assert.equal(nb3RejectRes.status, 409);

    // M5: legacyDir confinement rejects arbitrary paths with 403 on real Nb3QueueService
    let confinedErrStatus = 0;
    await handleBridgeRequest(
      {
        method: 'POST',
        url: '/bridge/nb3/control',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:4877', 'x-agy-bridge-client': 'agy-tauri-app' },
      },
      {},
      {
        pathname: '/bridge/nb3/control',
        config,
        store,
        executor,
        nb3Service: {
          control: async () => {
            const e = new Error('Access to legacyDir outside configured directory or allowedRepos is forbidden.');
            e.statusCode = 403;
            throw e;
          },
        },
        readBody: async () => JSON.stringify({ action: 'import_legacy', legacyDir: 'C:\\Windows\\Temp' }),
        sendJson: (_res, s) => {
          confinedErrStatus = s;
        },
        bridgeEvents,
      },
    );
    assert.equal(confinedErrStatus, 403);

    // Forwarded NB3 events from onEvent reach BridgeEventHub SSE stream
    mockNb3Service.onEvent('nb3_job', { itemId: 'nb3_99', status: 'running' });
    mockNb3Service.onEvent('nb3_batch_ready', { batchId: 'batch_99', completed: 1 });

    await pumpSse(
      (evs) =>
        evs.some((e) => e.event === 'gemini_tab_updated' && e.data.data.hibernated === true) &&
        evs.some((e) => e.event === 'nb3_job' && e.data.data.itemId === 'nb3_99') &&
        evs.some((e) => e.event === 'nb3_batch_ready' && e.data.data.batchId === 'batch_99'),
    );

    // Direct handleBridgeRequest without nb3Service returns 503 for /bridge/nb3/*
    let capturedStatus = 0;
    let capturedBody = null;
    await handleBridgeRequest(
      {
        method: 'GET',
        url: '/bridge/nb3/status',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:4877', 'x-agy-bridge-client': 'agy-local-test' },
      },
      {},
      {
        pathname: '/bridge/nb3/status',
        config,
        store,
        executor,
        nb3Service: null,
        readBody: async () => '',
        sendJson: (_res, s, b) => {
          capturedStatus = s;
          capturedBody = b;
        },
        bridgeEvents,
      },
    );
    assert.equal(capturedStatus, 503);
    assert.equal(capturedBody.code, 'NB3_SERVICE_UNAVAILABLE');
  } finally {
    ac.abort();
    await sseReader?.cancel?.().catch(() => {});
    await executor.shutdown();
    await new Promise((r) => server.close(r));
    assert.ok(nb3Stopped >= 1, 'nb3Service.stop() must be called on server shutdown');
    resetBridgeStatusCaches();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('26. Wave 2 Slice B: /bridge/mcp-health + mcp_health_changed SSE, coordination + /bridge/dispatch-lease, /bridge/context-snippet, and /bridge/handoff-pack', async () => {
  const tmp = makeTempDir('bridge-10x-coord-');
  const repoA = path.join(tmp, 'AlphaRepo');
  const repoB = path.join(tmp, 'BetaRepo');
  const dataDir = path.join(tmp, 'data');
  initRepo(repoA, 'main');
  initRepo(repoB, 'main');
  fs.writeFileSync(path.join(repoA, 'package.json'), JSON.stringify({ name: 'alpha-repo', scripts: { test: 'node --test' } }), 'utf8');
  fs.writeFileSync(path.join(repoA, 'index.js'), 'export const alpha = 1;\n', 'utf8');
  git(repoA, ['add', 'package.json', 'index.js']);
  git(repoA, ['commit', '-m', 'add alpha module']);

  const config = loadConfig({
    allowedRepos: [repoA, repoB],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    ignoreConfigFile: true,
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const getHeaders = { 'X-Agy-Bridge-Client': 'agy-local-test' };
  const desktopHeaders = { 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-tauri-app' };
  const extHeaders = { 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-chrome-ext' };

  const ac = new AbortController();
  let sseReader = null;

  try {
    // 1. Open SSE stream first to observe mcp_health_changed
    const sseRes = await fetch(`${base}/bridge/events?stream=1`, {
      headers: { Accept: 'text/event-stream', 'X-Agy-Bridge-Client': 'agy-tauri-app' },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    sseReader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const sseEvents = [];

    const pumpSse = async (predicate) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate(sseEvents)) return;
        const { value, done } = await Promise.race([
          sseReader.read(),
          new Promise((r) => setTimeout(() => r({ value: null, done: false }), 100)),
        ]);
        if (done) break;
        if (value) {
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop() || '';
          for (const frame of frames) {
            const lines = frame.split('\n');
            let event = 'message';
            let dataStr = '';
            for (const line of lines) {
              if (line.startsWith('event: ')) event = line.slice(7).trim();
              else if (line.startsWith('data: ')) dataStr += line.slice(6);
            }
            if (dataStr) {
              try {
                sseEvents.push({ event, data: JSON.parse(dataStr) });
              } catch {
                // ignore
              }
            }
          }
        }
      }
      assert.ok(predicate(sseEvents), `Timed out waiting for SSE. Got: ${sseEvents.map((e) => e.event).join(', ')}`);
    };

    await pumpSse((evs) => evs.some((e) => e.event === 'bridge_hello'));

    // Cold MCP health check
    const coldHealth = await (await fetch(`${base}/bridge/mcp-health`, { headers: getHeaders })).json();
    assert.equal(coldHealth.ok, true);
    assert.equal(coldHealth.connectorWarm, false);
    assert.equal(coldHealth.lastMcpError, null);

    // Trigger MCP initialize -> warms connector and emits mcp_health_changed
    const initRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id');
    assert.ok(sid);

    // Trigger MCP 404 bad session error -> records lastMcpError and emits mcp_health_changed
    const badSessRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'invalid-sid' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(badSessRes.status, 404);

    await pumpSse(
      (evs) =>
        evs.some((e) => e.event === 'mcp_health_changed' && e.data.data.connectorWarm === true && !e.data.data.lastMcpError) &&
        evs.some((e) => e.event === 'mcp_health_changed' && e.data.data.lastMcpError?.statusCode === 404),
    );

    const warmHealth = await (await fetch(`${base}/bridge/mcp-health`, { headers: getHeaders })).json();
    assert.equal(warmHealth.connectorWarm, true);
    assert.equal(warmHealth.activeSessionCount, 1);
    assert.equal(warmHealth.lastMcpError.statusCode, 404);
    assert.equal(warmHealth.lastMcpError.reason, 'invalid_session_id');

    // 2. Client coordination + dispatch-lease arbitration
    const desktopTabRes = await (
      await fetch(`${base}/bridge/tab-state`, {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({
          source: 'desktop',
          clientInstanceId: 'desktop_win_1',
          tabs: [
            {
              label: 'alpha-tab',
              url: 'https://gemini.google.com/app/chat_alpha_99',
              status: 'idle',
              hibernated: false,
              boundRepo: repoA,
            },
            {
              label: 'hibernated-tab',
              url: 'https://gemini.google.com/app/chat_hib_11',
              status: 'hibernated',
              hibernated: true,
              boundRepo: repoB,
            },
          ],
        }),
      })
    ).json();
    assert.equal(desktopTabRes.ok, true);
    assert.equal(desktopTabRes.coordination.desktopOnline, true);
    assert.deepEqual(desktopTabRes.coordination.desktopActiveChatIds, ['chat_alpha_99']);
    assert.deepEqual(desktopTabRes.coordination.desktopActiveRepos, [repoA]);

    // Verify coordination in light=1 status too
    const lightStatus = await (await fetch(`${base}/bridge/status?light=1`, { headers: getHeaders })).json();
    assert.equal(lightStatus.coordination.desktopOnline, true);
    assert.deepEqual(lightStatus.coordination.desktopActiveChatIds, ['chat_alpha_99']);
    assert.equal(lightStatus.coordination.connectedClients.length, 1);

    // Cycle on repoA
    const cycA = store.createCycle({ title: 'Alpha Task', repo: repoA, plan: 'Work' });
    const cycB = store.createCycle({ title: 'Beta Task', repo: repoB, plan: 'Work B' });

    // Extension tries to lease chat_alpha_99 -> refused (desktop_is_leader)
    const extChatRefused = await (
      await fetch(`${base}/bridge/dispatch-lease`, {
        method: 'POST',
        headers: extHeaders,
        body: JSON.stringify({
          key: 'wake:chat_alpha_99',
          source: 'extension',
          clientInstanceId: 'ext_1',
          chatId: 'chat_alpha_99',
          reason: 'stall_recovery',
        }),
      })
    ).json();
    assert.equal(extChatRefused.granted, false);
    assert.equal(extChatRefused.reason, 'desktop_is_leader');

    // Extension tries to lease cycA (repoA active on desktop) -> refused (desktop_is_leader)
    const extCycleRefused = await (
      await fetch(`${base}/bridge/dispatch-lease`, {
        method: 'POST',
        headers: extHeaders,
        body: JSON.stringify({
          key: `cycle:${cycA.id}`,
          source: 'extension',
          clientInstanceId: 'ext_1',
          cycleId: cycA.id,
          reason: 'phase_handoff',
        }),
      })
    ).json();
    assert.equal(extCycleRefused.granted, false);
    assert.equal(extCycleRefused.reason, 'desktop_is_leader');

    // Desktop acquires lease -> granted; second client trying same key -> lease_held
    const deskGrant = await (
      await fetch(`${base}/bridge/dispatch-lease`, {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({
          key: `cycle:${cycA.id}`,
          source: 'desktop',
          clientInstanceId: 'desktop_win_1',
          chatId: 'chat_alpha_99',
          cycleId: cycA.id,
          reason: 'review_wake',
          ttlSec: 30,
        }),
      })
    ).json();
    assert.equal(deskGrant.granted, true);
    assert.ok(deskGrant.leaseId.startsWith('lease_'));

    const dupeRefused = await (
      await fetch(`${base}/bridge/dispatch-lease`, {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({
          key: `cycle:${cycA.id}`,
          source: 'desktop',
          clientInstanceId: 'desktop_win_2',
          reason: 'duplicate',
        }),
      })
    ).json();
    assert.equal(dupeRefused.granted, false);
    assert.equal(dupeRefused.reason, 'lease_held');

    // Extension can lease BetaRepo (hibernated on desktop, not active) -> granted
    const extBetaGrant = await (
      await fetch(`${base}/bridge/dispatch-lease`, {
        method: 'POST',
        headers: extHeaders,
        body: JSON.stringify({
          key: `cycle:${cycB.id}`,
          source: 'extension',
          clientInstanceId: 'ext_1',
          chatId: 'chat_beta_22',
          cycleId: cycB.id,
          reason: 'phase_handoff',
        }),
      })
    ).json();
    assert.equal(extBetaGrant.granted, true);

    // 3. GET /bridge/context-snippet & POST /bridge/handoff-pack
    const snippetMissing = await fetch(`${base}/bridge/context-snippet`, { headers: getHeaders });
    assert.equal(snippetMissing.status, 400);
    const snippetForbidden = await fetch(`${base}/bridge/context-snippet?repo=UnknownRepo`, { headers: getHeaders });
    assert.equal(snippetForbidden.status, 403);

    const snippetRes = await (
      await fetch(`${base}/bridge/context-snippet?repo=AlphaRepo&maxChars=1800`, { headers: getHeaders })
    ).json();
    assert.equal(snippetRes.ok, true);
    assert.equal(snippetRes.repoName, 'AlphaRepo');
    assert.equal(snippetRes.branch, 'main');
    assert.ok(snippetRes.snippet.includes('add alpha module'));
    assert.ok(snippetRes.snippet.includes(cycA.id));
    assert.ok(snippetRes.snippet.length <= 1800);

    const hugeCode = '```js\n' + Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join('\n') + '\n```';
    const handoffRes = await (
      await fetch(`${base}/bridge/handoff-pack`, {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({
          repo: 'AlphaRepo',
          cycleId: cycA.id,
          maxChars: 3500,
          recentTurns: [
            { role: 'user', text: 'Inspect index.js with token ghp_1234567890abcdefghij1234567890' },
            { role: 'assistant', text: `Updated code:\n${hugeCode}\nReady for review.` },
          ],
        }),
      })
    ).json();
    assert.equal(handoffRes.ok, true);
    assert.ok(handoffRes.prompt.startsWith('@Agy Gemini Orchestrator '));
    assert.ok(handoffRes.prompt.includes(cycA.id));
    assert.ok(handoffRes.prompt.includes('[code block omitted]'));
    assert.doesNotMatch(handoffRes.prompt, /ghp_1234567890/);
    assert.equal(handoffRes.stats.repoName, 'AlphaRepo');
    assert.equal(handoffRes.stats.includedTurns, 2);
    assert.ok(handoffRes.prompt.length <= 3500);
  } finally {
    ac.abort();
    await sseReader?.cancel?.().catch(() => {});
    await executor.shutdown();
    await new Promise((r) => server.close(r));
    resetBridgeStatusCaches();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('27. POST /bridge/tab-state tracks pendingPermission, emits permissionChanged SSE, and clears on resolution', async () => {
  const tmp = makeTempDir('bridge-perm-');
  const repo = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  initRepo(repo);

  const config = loadConfig({
    allowedRepos: [repo],
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    ignoreConfigFile: true,
    executionBackend: 'cli',
  });
  const store = new OrchestratorStore(dataDir);
  const executor = new LoopExecutor({ store, config });
  const { server } = createOrchestratorHttpServer({ config, store, executor });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const postHeaders = { 'Content-Type': 'application/json', 'X-Agy-Bridge-Client': 'agy-tauri-app' };
  const ac = new AbortController();
  let sseReader = null;

  try {
    const sseRes = await fetch(`${base}/bridge/events?stream=1`, {
      headers: { Accept: 'text/event-stream', 'X-Agy-Bridge-Client': 'agy-tauri-app' },
      signal: ac.signal,
    });
    sseReader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const sseEvents = [];
    const pumpSse = async (pred) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (pred(sseEvents)) return;
        const { value, done } = await Promise.race([
          sseReader.read(),
          new Promise((r) => setTimeout(() => r({ value: null, done: false }), 100)),
        ]);
        if (done) break;
        if (value) {
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop() || '';
          for (const frame of frames) {
            let event = 'message';
            let dataStr = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event: ')) event = line.slice(7).trim();
              else if (line.startsWith('data: ')) dataStr += line.slice(6);
            }
            if (dataStr) {
              try { sseEvents.push({ event, data: JSON.parse(dataStr) }); } catch {}
            }
          }
        }
      }
      assert.ok(pred(sseEvents), `Timed out waiting for SSE. Got: ${sseEvents.map((e) => e.event).join(',')}`);
    };

    await pumpSse((evs) => evs.some((e) => e.event === 'bridge_hello'));

    // 1. Report pendingPermission -> pendingPermissions populated + SSE permissionChanged: true
    const permRes = await (
      await fetch(`${base}/bridge/tab-state`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({
          source: 'desktop',
          tabs: [
            {
              label: 'gemini-perm-1',
              title: 'MCP Tool Chat',
              url: 'https://gemini.google.com/app/permchat1',
              status: 'waiting_permission',
              hibernated: false,
              pendingPermission: {
                kind: 'permission_request',
                promptText: 'Permitir acesso ao token ghp_1234567890abcdefghij?',
                actionButtons: ['Permitir uma vez', 'Negar'],
                source: 'dialog',
                permissionHash: 'perm_h1',
              },
            },
          ],
        }),
      })
    ).json();
    assert.equal(permRes.ok, true);
    assert.equal(permRes.pendingPermissions.length, 1);
    assert.doesNotMatch(permRes.pendingPermissions[0].pendingPermission.promptText, /ghp_1234567890/);
    assert.deepEqual(permRes.pendingPermissions[0].pendingPermission.actionButtons, ['Permitir uma vez', 'Negar']);

    await pumpSse((evs) =>
      evs.some((e) => e.event === 'gemini_tab_updated' && e.data.data.permissionChanged === true && e.data.data.pendingPermissionsCount === 1),
    );

    // 2. Duplicate identical push -> emittedCount === 0 (deduplicated)
    const dupRes = await (
      await fetch(`${base}/bridge/tab-state`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({
          source: 'desktop',
          tabs: [
            {
              label: 'gemini-perm-1',
              title: 'MCP Tool Chat',
              url: 'https://gemini.google.com/app/permchat1',
              status: 'waiting_permission',
              hibernated: false,
              pendingPermission: {
                kind: 'permission_request',
                promptText: 'Permitir acesso ao token ghp_1234567890abcdefghij?',
                actionButtons: ['Permitir uma vez', 'Negar'],
                source: 'dialog',
                permissionHash: 'perm_h1',
              },
            },
          ],
        }),
      })
    ).json();
    assert.equal(dupRes.emittedCount, 0);

    // 3. Clearing pendingPermission -> pendingPermissions empty + SSE permissionChanged: true
    const clearRes = await (
      await fetch(`${base}/bridge/tab-state`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({
          source: 'desktop',
          tabs: [
            {
              label: 'gemini-perm-1',
              title: 'MCP Tool Chat',
              url: 'https://gemini.google.com/app/permchat1',
              status: 'idle',
              hibernated: false,
              pendingPermission: null,
            },
          ],
        }),
      })
    ).json();
    assert.equal(clearRes.pendingPermissions.length, 0);
    await pumpSse((evs) =>
      evs.some((e) => e.event === 'gemini_tab_updated' && e.data.data.permissionChanged === true && e.data.data.pendingPermissionsCount === 0),
    );
  } finally {
    ac.abort();
    await sseReader?.cancel?.().catch(() => {});
    await executor.shutdown();
    await new Promise((r) => server.close(r));
    resetBridgeStatusCaches();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
