import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runReview } from '../backend/run-review.mjs';

const exec = promisify(execFile);
async function fixture(t) {
  const repository = await realpath(await mkdtemp(path.join(tmpdir(), 'gg-run-review-')));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const git = async (...args) => (await exec('git', ['-C', repository, ...args])).stdout;
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repository, 'file'), 'baseline\n');
  await git('add', 'file');
  await git('commit', '-m', 'base');
  const baseline = (await git('rev-parse', 'HEAD')).trim();
  await writeFile(path.join(repository, 'file'), 'candidate\n');
  await git('add', 'file');
  const tree = (await git('write-tree')).trim();
  const checkpointCommit = (await git('commit-tree', tree, '-p', baseline, '-m', 'candidate')).trim();
  const id = '12345678-1234-4123-8123-123456789abc';
  const pin = `refs/gg/candidate-checkpoints/${id}`;
  await git('update-ref', pin, checkpointCommit);
  const task = { id, project: repository, status: 'completed', goal: 'Review replacement',
    checkpoint_baseline: baseline, checkpoint_commit: checkpointCommit,
    checkpoint_diff: await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--binary', baseline, checkpointCommit, '--'),
    thread: 'PRIVATE_THREAD', credentials: 'PRIVATE_CREDENTIAL' };
  let reads = 0;
  const store = { getTask(query) {
    reads++;
    assert.deepEqual(query, { project: repository, id });
    return { ...task };
  } };
  return { input: { store, repository, id, checkpointCommit }, task, git, pin, baseline,
    reads: () => reads };
}
function response(packet, verdict = 'accept') {
  const { taskId, baseline, checkpointCommit } = packet.facts;
  const value = { taskId, baseline, checkpointCommit, verdict, citations: [], findings: [] };
  if (verdict === 'request_changes') {
    const lines = packet.reviewData.diff.split('\n');
    const line = lines.indexOf('+candidate') + 1;
    value.citations = [{ kind: 'diff', startLine: line, endLine: line, quote: '+candidate' }];
    value.findings = [{ problem: 'Replacement loses required baseline behavior.',
      action: 'Preserve the required baseline behavior in the replacement.', citations: [0] }];
  }
  return JSON.stringify(value);
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

for (const verdict of ['accept', 'request_changes']) {
  test(`returns version-bound ${verdict} without passing capabilities or writing`, async t => {
    const f = await fixture(t);
    const refs = await f.git('show-ref');
    const index = await readFile(path.join(f.input.repository, '.git/index'));
    const saved = JSON.stringify(f.task);
    let calls = 0;
    const opinion = await runReview({ ...f.input, reviewer: async (...args) => {
      calls++;
      assert.equal(args.length, 1);
      const [packet] = args;
      assert.deepEqual(Object.keys(packet), ['kind', 'notice', 'facts', 'reviewData']);
      assert.ok(Object.isFrozen(packet));
      assert.ok(Object.isFrozen(packet.reviewData.task));
      assert.doesNotMatch(JSON.stringify(packet), /PRIVATE|store|repository|thread/);
      return response(packet, verdict);
    } });
    assert.equal(opinion.verdict, verdict);
    assert.equal(opinion.checkpointCommit, f.input.checkpointCommit);
    assert.match(opinion.notice, /not a transaction, approval/);
    assert.ok(Object.isFrozen(opinion));
    assert.equal(calls, 1);
    assert.equal(f.reads(), 2);
    assert.equal(JSON.stringify(f.task), saved);
    assert.equal(await f.git('show-ref'), refs);
    assert.deepEqual(await readFile(path.join(f.input.repository, '.git/index')), index);
  });
}

for (const change of ['pin', 'goal', 'diff', 'checkpoint']) {
  test(`rejects ${change} changes while reviewer is awaiting`, async t => {
    const f = await fixture(t);
    const entered = deferred();
    const resume = deferred();
    let calls = 0;
    const pending = runReview({ ...f.input, reviewer: async packet => {
      calls++;
      entered.resolve();
      await resume.promise;
      return response(packet);
    } });
    // Attach rejection handling before releasing the reviewer.
    const rejection = assert.rejects(pending, /blocked|mismatch/i);
    await entered.promise;
    if (change === 'pin') await f.git('update-ref', f.pin, f.baseline);
    if (change === 'goal') f.task.goal = 'New version of goal';
    if (change === 'diff') f.task.checkpoint_diff = 'forged diff';
    if (change === 'checkpoint') f.task.checkpoint_commit = f.baseline;
    resume.resolve();
    await rejection;
    assert.equal(calls, 1);
  });
}

test('reviewer failure propagates without retry, fallback or replacement', async t => {
  const f = await fixture(t);
  const error = new Error('deterministic reviewer failure');
  let calls = 0;
  await assert.rejects(runReview({ ...f.input, reviewer: async () => {
    calls++;
    throw error;
  } }), actual => actual === error);
  assert.equal(calls, 1);
  assert.equal(f.reads(), 1);
});

test('malformed reviewer output fails closed without retry', async t => {
  const f = await fixture(t);
  let calls = 0;
  await assert.rejects(runReview({ ...f.input, reviewer: async () => {
    calls++;
    return '{"verdict":"accept","approved":true}';
  } }), /blocked/);
  assert.equal(calls, 1);
  assert.equal(f.reads(), 2);
});
