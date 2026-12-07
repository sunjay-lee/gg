import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { startLocalService } from '../backend/local-service.mjs';
import { applyFixtureEdit } from '../backend/fixture-edit.mjs';
import { TaskStore } from '../backend/task-store.mjs';
import { verifyFixture } from '../backend/verify-fixture.mjs';
import { rehearse } from '../backend/rehearse.mjs';

const exec = promisify(execFile);
const checker = "import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict'; assert.equal(JSON.parse(readFileSync(new URL('./expected.json', import.meta.url))).value, 'right');\n";
const replacement = '{\n  "value": "right"\n}\n';
const python = String.raw`
import os, pty, subprocess, select, sys, time
master, slave = pty.openpty()
p = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
output = b''
deadline = time.monotonic() + 10
sent = False
while time.monotonic() < deadline:
    ready, _, _ = select.select([master], [], [], max(0, deadline-time.monotonic()))
    if not ready: break
    try: data = os.read(master, 65536)
    except OSError: break
    if not data: break
    output += data
    if not sent and b'anything else cancels): ' in output:
        os.write(master, sys.argv[1].encode() + b'\n')
        sent = True
if p.poll() is None:
    try: p.wait(timeout=2)
    except subprocess.TimeoutExpired: p.kill(); p.wait(); sys.exit(99)
os.close(master)
sys.stdout.buffer.write(output)
sys.exit(p.returncode)
`;

function rpc(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let data = '';
    socket.on('connect', () => socket.end(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => { data += chunk; });
    socket.on('error', reject);
    socket.on('end', () => {
      try { resolve(JSON.parse(data)); } catch (error) { reject(error); }
    });
  });
}

test('backend checkpoint → exact-SHA CLI PTY approval → independent-clone rehearsal', { timeout: 30000 }, async t => {
  const available = spawnSync('python3', ['-c', 'import pty']);
  if (available.status !== 0) { t.skip('python3 stdlib pty unavailable'); return; }
  const root = await mkdtemp(path.join(tmpdir(), 'gg-checkpoint-flow-'));
  let service;
  let store;
  t.after(async () => {
    try { store?.close(); await service?.close(); }
    finally {
      // Only this test's freshly allocated disposable directory is removed.
      await rm(root, { recursive: true, force: true });
    }
  });
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  await mkdir(repo);
  await mkdir(stateDir, { mode: 0o700 });
  const git = async (...args) => (await exec('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', repo, ...args,
  ])).stdout;
  await git('init', '-q');
  await git('config', 'user.name', 'Synthetic');
  await git('config', 'user.email', 'synthetic@example.invalid');
  await writeFile(path.join(repo, 'expected.json'), '{"value":"wrong"}\n');
  await writeFile(path.join(repo, 'check.mjs'), checker);
  await git('add', '.');
  await git('commit', '-qm', 'synthetic baseline');
  const baseline = (await git('rev-parse', 'HEAD')).trim();
  await writeFile(path.join(repo, 'expected.json'), '{"value":"staged"}\n');
  await git('add', 'expected.json');
  await writeFile(path.join(repo, 'expected.json'), '{"value":"unstaged"}\n');
  await writeFile(path.join(repo, 'untracked.txt'), 'untouched\n');
  const snapshot = async () => ({
    head: await git('rev-parse', 'HEAD'),
    branch: await git('symbolic-ref', 'HEAD'),
    index: await readFile(path.join(repo, '.git', 'index')),
    fixture: await readFile(path.join(repo, 'expected.json')),
    checker: await readFile(path.join(repo, 'check.mjs')),
    untracked: await readFile(path.join(repo, 'untracked.txt')),
    status: await git('status', '--porcelain=v1', '--untracked-files=all'),
  });
  const original = await snapshot();
  const evidence = [];
  let calls = 0;
  service = await startLocalService({
    project: repo, stateDir,
    executor: async ({ candidate }) => {
      calls++;
      assert.equal(candidate.baseline, baseline);
      await assert.rejects(exec(process.execPath, ['check.mjs'], { cwd: candidate.path }),
        error => error.code === 1 && /AssertionError/.test(error.stderr));
      evidence.push('candidate red');
      await applyFixtureEdit(candidate, {
        expected: { value: 'wrong' }, replacement: { value: 'right' },
      });
      const green = await exec(process.execPath, ['check.mjs'], { cwd: candidate.path });
      assert.equal(green.stdout + green.stderr, '');
      evidence.push('candidate green');
    },
  });
  const created = await rpc(service.socketPath, {
    op: 'create', requestKey: 'checkpoint-flow', goal: 'fixed synthetic fixture repair',
  });
  assert.equal(created.ok, true);
  const id = created.result.id;
  let terminal;
  for (let i = 0; i < 300; i++) {
    const response = await rpc(service.socketPath, { op: 'status', id });
    assert.equal(response.ok, true);
    if (!['queued', 'running'].includes(response.result.status)) {
      terminal = response.result;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(terminal?.status, 'completed');
  assert.equal(calls, 1);
  assert.deepEqual(evidence, ['candidate red', 'candidate green']);
  const preview = await rpc(service.socketPath, { op: 'preview', id });
  assert.equal(preview.ok, true);
  const { commit, diff } = preview.result;
  assert.match(commit, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  assert.equal(preview.result.baseline, baseline);
  assert.equal(await git('show', '--format=%P', '--no-patch', commit), baseline + '\n');
  assert.equal(await git('show', '--format=', '--name-only', commit), 'expected.json\n');
  assert.equal(await git('show', `${commit}:expected.json`), replacement);
  assert.equal(await git('show', `${commit}:check.mjs`), checker);
  assert.equal(diff, await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--binary', baseline, commit, '--'));
  assert.deepEqual(await rpc(service.socketPath, { op: 'preview', id }), preview);
  await service.close();
  service = undefined;
  assert.deepEqual(await snapshot(), original);
  const refs = await git('show-ref');
  const db = path.join(stateDir, 'tasks.sqlite');
  store = new TaskStore(db);
  const ref = { project: repo, id };
  const before = store.getTask(ref);
  assert.equal(before.approval, 'pending');
  const verification = await verifyFixture({ store, repository: repo, taskId: id, checkpointCommit: commit });
  assert.equal(verification.status, 'passed');
  assert.equal(verification.baseline, baseline);
  assert.equal(verification.checkpointCommit, commit);
  assert.equal(verification.checks[0].result, 'passed');
  store.close();
  store = undefined;
  const approval = await exec('python3', ['-c', python, `approve ${commit}`, process.execPath,
    path.resolve('scripts/review-checkpoint.mjs'), '--db', db, '--repo', repo,
    '--task', id, '--sha', commit, '--decide'], { timeout: 15000 });
  assert.match(approval.stdout, new RegExp(`Commit: ${commit}`));
  assert.match(approval.stdout, /Recorded approved; not verified or applied\./);
  store = new TaskStore(db);
  const approved = store.getTask(ref);
  assert.deepEqual(approved, { ...before, approval: 'approved', updated_at: approved.updated_at });
  assert.ok(Date.parse(approved.updated_at) >= Date.parse(before.updated_at));
  const result = await rehearse({ store, repository: repo, id, checkpointCommit: commit,
    verifySyntheticFixture: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.fixtureVerification, { head: commit, result: 'passed' });
  assert.equal(result.baseline, baseline);
  assert.equal(result.checkpointCommit, commit);
  assert.match(result.revertCommit, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  assert.notEqual(result.revertCommit, commit);
  assert.equal(result.baselineTree, (await git('rev-parse', `${baseline}^{tree}`)).trim());
  assert.equal(result.restoredTree, result.baselineTree);
  assert.equal(result.originalRetained, true);
  assert.equal(result.diff, diff);
  assert.deepEqual(store.getTask(ref), approved);
  assert.deepEqual(await snapshot(), original);
  assert.equal(await git('show-ref'), refs);
  t.diagnostic(`candidate red→green; verified exact checkpoint ${commit}; CLI PTY approved; rehearsal revert ${result.revertCommit}; baseline/restored tree ${result.baselineTree}; source HEAD/index/worktree/refs unchanged`);
  t.diagnostic(`Post-ff/pre-revert fixed fixture assertion passed at HEAD ${result.fixtureVerification.head}; no repository code executed by rehearsal.`);
});
