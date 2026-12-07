import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { fork, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { startLocalService, MAX_REQUEST_BYTES } from '../backend/local-service.mjs';
import { TaskStore } from '../backend/task-store.mjs';
import { CandidateRunner } from '../backend/candidate-runner.mjs';

function rpc(socketPath, value) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let data = '';
    socket.on('connect', () => socket.write(typeof value === 'string' ? value : JSON.stringify(value) + '\n'));
    socket.on('data', chunk => { data += chunk; });
    socket.on('error', reject);
    socket.on('end', () => resolve(data ? JSON.parse(data) : null));
  });
}

test('independent child: immediate id, disconnect, immutable reconnect preview, dedup, bounded API and cleanup', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'gg-service-'));
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  await mkdir(stateDir, { mode: 0o700 });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', repo]);
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await writeFile(path.join(repo, 'file.txt'), 'baseline\n');
  git('add', '.'); git('commit', '-qm', 'baseline');
  const calls = path.join(root, 'calls');
  const child = fork(new URL('./fixtures/local-service-child.mjs', import.meta.url), [repo, stateDir, calls], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    await rm(root, { recursive: true, force: true });
  });
  const [{ socketPath }] = await once(child, 'message');
  await assert.rejects(startLocalService({ project: repo, stateDir, executor() {} }), { code: 'EEXIST' });
  const created = await rpc(socketPath, { op: 'create', requestKey: 'one', goal: 'fixed goal' });
  assert.equal(created.ok, true);
  assert.equal(created.result.status, 'queued');
  const id = created.result.id;
  // Every rpc uses a fresh connection; the creating connection has ended.
  const duplicate = await rpc(socketPath, { op: 'create', requestKey: 'one', goal: 'fixed goal' });
  assert.equal(duplicate.result.id, id);
  let status;
  for (let i = 0; i < 100; i++) {
    status = await rpc(socketPath, { op: 'status', id });
    if (status.result.status === 'completed') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(status.result.status, 'completed');
  const preview = await rpc(socketPath, { op: 'preview', id });
  assert.match(preview.result.diff, /\+background/);
  assert.deepEqual(await rpc(socketPath, { op: 'preview', id }), preview);
  assert.equal(await readFile(calls, 'utf8'), 'execution\n');
  assert.equal(await readFile(path.join(repo, 'file.txt'), 'utf8'), 'baseline\n');
  for (const value of [
    { op: 'apply', id }, { op: 'approve', id },
    { op: 'create', requestKey: 'evil', goal: 'x', project: '/' },
    { op: 'create', requestKey: 'evil', goal: 'x', executor: 'sh' },
    { op: 'create', requestKey: 'one', goal: 'conflict' },
  ]) assert.equal((await rpc(socketPath, value)).ok, false);
  assert.equal(await rpc(socketPath, 'x'.repeat(MAX_REQUEST_BYTES + 1)), null);
  const second = await rpc(socketPath, { op: 'create', requestKey: 'two', goal: 'cancel' });
  assert.equal((await rpc(socketPath, { op: 'cancel', id: second.result.id })).result.status, 'cancelled');
  const exited = once(child, 'exit');
  child.send('close');
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(await readdir(stateDir), ['tasks.sqlite']);
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
  const reopened = fork(new URL('./fixtures/local-service-child.mjs', import.meta.url), [repo, stateDir, calls], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(async () => {
    if (reopened.exitCode === null) { reopened.kill('SIGKILL'); await once(reopened, 'exit'); }
  });
  const [ready] = await once(reopened, 'message');
  assert.deepEqual(await rpc(ready.socketPath, { op: 'preview', id }), preview);
  const before = await readFile(calls, 'utf8');
  assert.equal((await rpc(ready.socketPath, { op: 'create', requestKey: 'one', goal: 'fixed goal' })).result.id, id);
  assert.equal((await rpc(ready.socketPath, { op: 'create', requestKey: 'two', goal: 'cancel' })).result.status, 'cancelled');
  assert.equal(await readFile(calls, 'utf8'), before);
  const diagnostic = once(reopened, 'message');
  const failed = await rpc(ready.socketPath, { op: 'create', requestKey: 'fail', goal: 'fail' });
  const [event] = await diagnostic;
  assert.deepEqual(event, { diagnostic: { code: 'execution_failed', id: failed.result.id } });
  assert.equal((await rpc(ready.socketPath, { op: 'status', id: failed.result.id })).result.status, 'failed');
  assert.equal((await rpc(ready.socketPath, { op: 'cancel', id: 'unknown' })).error, 'cancel_failed');
  const reopenedExit = once(reopened, 'exit');
  reopened.send('close');
  assert.deepEqual(await reopenedExit, [0, null]);
});

test('startup requires explicit executor and private state, preserves unknown entries', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'gg-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(startLocalService({ project: root, stateDir: root }), /executor/);
  await chmod(root, 0o755);
  await assert.rejects(startLocalService({ project: root, stateDir: root, executor() {} }), /private/);
  await chmod(root, 0o700);
  await writeFile(path.join(root, 'rpc.sock'), 'unknown');
  const service = await startLocalService({ project: root, stateDir: root, executor() {} });
  await service.close();
  await service.close();
  assert.equal(await readFile(path.join(root, 'rpc.sock'), 'utf8'), 'unknown');
  const store = new TaskStore(path.join(root, 'tasks.sqlite'));
  const orphan = store.createTask({ project: root, requestKey: 'orphan', goal: 'never resume' });
  store.transitionTask({ project: root, id: orphan.id, from: 'queued', to: 'running' });
  store.close();
  const restarted = await startLocalService({
    project: root, stateDir: root, executor() { assert.fail('must not replay'); },
  });
  assert.equal((await rpc(restarted.socketPath, {
    op: 'create', requestKey: 'orphan', goal: 'never resume',
  })).result.status, 'interrupted');
  await restarted.close();
  const unsafe = path.join(root, 'unsafe');
  await mkdir(unsafe, { mode: 0o700 });
  await symlink(path.join(root, 'tasks.sqlite'), path.join(unsafe, 'tasks.sqlite'));
  await assert.rejects(startLocalService({ project: root, stateDir: unsafe, executor() {} }), /unsafe database/);
  assert.deepEqual(await readdir(unsafe), ['tasks.sqlite']);
  await writeFile(path.join(root, 'service.lock'), 'stale');
  await assert.rejects(startLocalService({ project: root, stateDir: root, executor() {} }), { code: 'EEXIST' });
  assert.equal(await readFile(path.join(root, 'service.lock'), 'utf8'), 'stale');
});

test('close during failed dispatch cleanup waits; only real cleanup failure retains lock', async t => {
  for (const cleanupFails of [false, true]) {
    await t.test(cleanupFails ? 'cleanup failure' : 'ordinary execution failure', async t => {
      const root = await mkdtemp(path.join(tmpdir(), 'gg-close-race-'));
      const repo = path.join(root, 'repo');
      const stateDir = path.join(root, 'state');
      await mkdir(stateDir, { mode: 0o700 });
      execFileSync('git', ['init', '-q', repo]);
      const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
      git('config', 'user.email', 'test@example.invalid');
      git('config', 'user.name', 'Test');
      await writeFile(path.join(repo, 'file.txt'), 'baseline\n');
      git('add', '.'); git('commit', '-qm', 'baseline');
      let releaseCleanup;
      const gate = new Promise(resolve => { releaseCleanup = resolve; });
      let enteredCleanup;
      const entered = new Promise(resolve => { enteredCleanup = resolve; });
      const original = CandidateRunner.prototype.cleanup;
      // Deterministically pause after the failed transition, before cleanup.
      CandidateRunner.prototype.cleanup = async function(input, entry) {
        enteredCleanup();
        await gate;
        if (cleanupFails) throw new Error('private cleanup error');
        return original.call(this, input, entry);
      };
      t.after(async () => {
        CandidateRunner.prototype.cleanup = original;
        await rm(root, { recursive: true, force: true });
      });
      const events = [];
      const service = await startLocalService({
        project: repo, stateDir, onDiagnostic: event => events.push(event),
        executor() { throw new Error('private execution error'); },
      });
      const created = await rpc(service.socketPath, { op: 'create', requestKey: 'fail', goal: 'failure' });
      await entered;
      assert.equal((await rpc(service.socketPath, { op: 'status', id: created.result.id })).result.status, 'failed');
      let closed = false;
      const closing = service.close().finally(() => { closed = true; });
      // Attach a rejection observer before releasing the deterministic gate.
      const checked = cleanupFails ? assert.rejects(closing, /shutdown cleanup failed/) : closing;
      await Promise.resolve();
      assert.equal(closed, false);
      assert.deepEqual(events, []);
      releaseCleanup();
      await checked;
      assert.ok(events.some(event => event.code === 'execution_failed'));
      assert.equal(events.some(event => event.code === 'shutdown_failed'), cleanupFails);
      assert.equal(events.some(event => event.code === 'cleanup_failed'), cleanupFails);
      assert.equal((await readdir(stateDir)).includes('service.lock'), cleanupFails);
      assert.equal(JSON.stringify(events).includes('private'), false);
      if (!cleanupFails) {
        const reopened = await startLocalService({ project: repo, stateDir, executor() { assert.fail('no replay'); } });
        await reopened.close();
      }
    });
  }
});
