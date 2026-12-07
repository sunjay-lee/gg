import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { TaskStore } from '../backend/task-store.mjs';
import { preflightApply } from '../backend/apply-preflight.mjs';

const exec = promisify(execFile);
async function fixture(t, decision = 'approved') {
  const repository = await realpath(await mkdtemp(path.join(tmpdir(), 'gg-preflight-test-')));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const git = async (...args) => (await exec('git', ['-C', repository, ...args])).stdout;
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repository, 'file'), 'base\n');
  await git('add', 'file');
  await git('commit', '-m', 'base');
  const baseline = (await git('rev-parse', 'HEAD')).trim();
  const tree = (await git('rev-parse', 'HEAD^{tree}')).trim();
  const checkpointCommit = (await git('commit-tree', tree, '-p', baseline, '-m', 'checkpoint')).trim();
  const store = new TaskStore(':memory:');
  t.after(() => store.close());
  const task = store.createTask({ project: repository, requestKey: 'one', goal: 'synthetic' });
  store.transitionTask({ project: repository, id: task.id, from: 'queued', to: 'running' });
  store.completeTask({ project: repository, id: task.id,
    checkpoint: { baseline, commit: checkpointCommit, diff: '' } });
  if (decision) store.recordApproval({ project: repository, id: task.id, decision, checkpointCommit });
  const pin = `refs/gg/candidate-checkpoints/${task.id}`;
  await git('update-ref', pin, checkpointCommit);
  const input = { store, repository, id: task.id, expectedBranchRef: 'refs/heads/main', checkpointCommit };
  return { repository, git, input, pin, baseline, tree };
}

test('passes read-only and explicitly limits the meaning of success', async t => {
  const { repository, git, input } = await fixture(t);
  const index = await readFile(path.join(repository, '.git/index'));
  const refs = await git('show-ref');
  const result = await preflightApply(input);
  assert.equal(result.ok, true);
  assert.match(result.notice, /not authorization/);
  assert.match(result.notice, /not proof of passing tests/);
  assert.deepEqual(await readFile(path.join(repository, '.git/index')), index);
  assert.equal(await git('show-ref'), refs);
});

for (const kind of ['unstaged', 'staged', 'untracked']) {
  test(`rejects ${kind} files`, async t => {
    const { repository, git, input } = await fixture(t);
    await writeFile(path.join(repository, kind === 'untracked' ? 'new' : 'file'), 'dirty\n');
    if (kind === 'staged') await git('add', 'file');
    await assert.rejects(preflightApply(input), /dirty/);
  });
}
test('rejects switched or detached branch and advanced HEAD', async t => {
  const { git, input, baseline, tree } = await fixture(t);
  await git('symbolic-ref', 'HEAD', 'refs/heads/other');
  await assert.rejects(preflightApply(input), /branch mismatch/);
  await git('update-ref', '--no-deref', 'HEAD', baseline);
  await assert.rejects(preflightApply(input));
  await git('symbolic-ref', 'HEAD', 'refs/heads/main');
  const next = (await git('commit-tree', tree, '-p', baseline, '-m', 'advance')).trim();
  await git('update-ref', 'refs/heads/main', next);
  await assert.rejects(preflightApply(input), /baseline mismatch/);
});
for (const decision of [null, 'rejected']) {
  test(`rejects approval ${decision}`, async t => {
    const { input } = await fixture(t, decision);
    await assert.rejects(preflightApply(input), /completed and approved/);
  });
}
test('rejects wrong checkpoint, mismatched/missing/symbolic pin', async t => {
  const { git, input, pin, baseline } = await fixture(t);
  await assert.rejects(preflightApply({ ...input, checkpointCommit: baseline }), /Checkpoint mismatch/);
  await git('update-ref', pin, baseline);
  await assert.rejects(preflightApply(input), /pin mismatch/);
  await git('update-ref', '-d', pin);
  await assert.rejects(preflightApply(input), /pin mismatch/);
  await git('update-ref', 'refs/gg/alias', input.checkpointCommit);
  await git('symbolic-ref', pin, 'refs/gg/alias');
  await assert.rejects(preflightApply(input), /pin mismatch/);
});
test('rejects ongoing Git operation', async t => {
  const { repository, input, baseline } = await fixture(t);
  await writeFile(path.join(repository, '.git/MERGE_HEAD'), `${baseline}\n`);
  await assert.rejects(preflightApply(input), /operation in progress/);
});
test('rejects checkpoint with incorrect parent', async t => {
  const { git, input, pin, tree } = await fixture(t);
  const root = (await git('commit-tree', tree, '-m', 'root')).trim();
  input.store.db.prepare('UPDATE tasks SET checkpoint_commit = ? WHERE id = ?').run(root, input.id);
  await git('update-ref', pin, root);
  await assert.rejects(preflightApply({ ...input, checkpointCommit: root }), /parent mismatch/);
});
