import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maintenanceFixture } from './helpers/maintenance-fixture.mjs';
import { TaskStore } from '../backend/task-store.mjs';
import { OperationStore } from '../backend/operation-store.mjs';
import { executeMaintenance } from '../backend/maintenance-execution.mjs';

function setup(t, approved = true) {
  const f = maintenanceFixture();
  const state = mkdtempSync(join(tmpdir(), 'maintenance-ledger-'));
  const taskStore = new TaskStore(join(state, 'tasks.sqlite'));
  const operationStore = new OperationStore(join(state, 'operations.sqlite'));
  t.after(() => { taskStore.close(); operationStore.close(); f.cleanup(); rmSync(state, { recursive: true, force: true }); });
  const project = realpathSync(f.git('rev-parse', '--show-toplevel'));
  const task = taskStore.createTask({ project, requestKey: 'candidate', goal: 'fixture' });
  const id = task.id;
  taskStore.transitionTask({ project, id, from: 'queued', to: 'running' });
  taskStore.completeTask({ project, id, checkpoint: { baseline: f.B, commit: f.C, diff: 'fixture' } });
  if (approved) taskStore.recordApproval({ project, id, decision: 'approved', checkpointCommit: f.C });
  f.git('update-ref', `refs/gg/candidate-checkpoints/${id}`, f.C);
  f.git('update-ref', `refs/gg/revert-checkpoints/${id}`, f.R);
  const request = { requestKey: 'apply-1', action: 'apply', taskId: id, project,
    commonGitDir: realpathSync(f.git('rev-parse', '--path-format=absolute', '--git-common-dir')),
    worktreeGitDir: realpathSync(f.git('rev-parse', '--absolute-git-dir')),
    branch: 'refs/heads/maintenance', expectedOld: f.B, targetOid: f.C };
  const run = (confirmExecution, input = request) =>
    executeMaintenance({ taskStore, operationStore, request: input, confirmExecution });
  return { f, request, run, operationStore, taskStore };
}

test('confirmed apply and independently generated revert preserve history; no replay', async t => {
  const { f, request, run, operationStore } = setup(t);
  f.installHook();
  assert.equal((await run(binding => {
    assert.deepEqual(binding, request);
    assert.equal(Object.isFrozen(binding), true);
    assert.equal(operationStore.getOperation(binding.requestKey), null);
    return true;
  })).phase, 'succeeded');
  assert.equal(f.git('rev-parse', 'HEAD'), f.C);
  const revert = { ...request, requestKey: 'revert-1', action: 'revert', expectedOld: f.C, targetOid: f.R };
  assert.equal((await run(() => true, revert)).phase, 'succeeded');
  assert.equal(f.git('rev-list', '--first-parent', 'HEAD'), `${f.R}\n${f.C}\n${f.B}`);
  assert.equal(f.git('status', '--porcelain=v1'), '');
  assert.equal(f.exists('.git/hook-fired'), false);
  await assert.rejects(run(() => true), /no replay/);
  await assert.rejects(run(() => true, revert), /no replay/);
});

for (const scenario of ['default-deny', 'unapproved', 'branch', 'file', 'pin', 'ignored']) {
  test(`reject/preserve ${scenario}`, async t => {
    const { f, request, run, operationStore } = setup(t, scenario !== 'unapproved');
    const confirmation = scenario === 'default-deny' ? undefined : () => {
      if (scenario === 'branch') f.git('switch', '-c', 'external');
      if (scenario === 'file') f.write('tracked.txt', 'external dirt\n');
      if (scenario === 'pin') f.git('update-ref', `refs/gg/candidate-checkpoints/${request.taskId}`, f.B);
      if (scenario === 'ignored') f.write('ignored.txt', 'external ignored\n');
      return true;
    };
    await assert.rejects(run(confirmation));
    assert.equal(f.git('rev-parse', 'HEAD'), f.B);
    const operation = operationStore.getOperation(request.requestKey);
    assert.equal(operation?.phase ?? null, ['default-deny', 'unapproved'].includes(scenario)
      ? null : scenario === 'ignored' ? 'interrupted' : 'not_applied');
    if (scenario === 'file') assert.equal(f.read('tracked.txt'), 'external dirt\n');
    if (scenario === 'ignored') {
      assert.equal(f.read('ignored.txt'), 'external ignored\n');
      assert.equal(f.read('tracked.txt'), 'base\n');
      await assert.rejects(run(() => true), /no replay/);
    }
    if (scenario === 'branch') assert.equal(f.git('symbolic-ref', 'HEAD'), 'refs/heads/external');
  });
}

test('started is durable before native failure; no automatic rollback or attribution', async t => {
  const { f, run, operationStore, request } = setup(t);
  const original = operationStore.transition.bind(operationStore);
  operationStore.transition = input => {
    const changed = original(input);
    if (input.to === 'started' && changed) {
      const reader = new OperationStore(operationStoreFilename(), { readOnly: true });
      try { assert.equal(reader.getOperation(request.requestKey).phase, 'started'); }
      finally { reader.close(); }
      f.write('.git/index.lock', 'external lock\n');
    }
    return changed;
  };
  function operationStoreFilename() {
    return operationStore.db.prepare('PRAGMA database_list').get().file;
  }
  await assert.rejects(run(() => true), /index\.lock/);
  assert.equal(operationStore.getOperation(request.requestKey).phase, 'interrupted');
  assert.equal(f.read('.git/index.lock'), 'external lock\n');
  assert.equal(f.git('rev-parse', 'HEAD'), f.B);
  assert.equal(f.read('tracked.txt'), 'base\n');
});

test('symbolic task pin is rejected even when it resolves to the approved candidate', async t => {
  const { f, request, run, operationStore } = setup(t);
  f.git('update-ref', 'refs/heads/pinned-candidate', f.C);
  f.git('symbolic-ref', `refs/gg/candidate-checkpoints/${request.taskId}`, 'refs/heads/pinned-candidate');
  await assert.rejects(run(() => true), /pin mismatch/);
  assert.equal(operationStore.getOperation(request.requestKey), null);
  assert.equal(f.git('rev-parse', 'HEAD'), f.B);
});

test('revert independently rechecks approval and baseline tree', async t => {
  const { f, request, run, taskStore, operationStore } = setup(t);
  await run(() => true);
  // A single-parent child of C which is not a rollback to B.
  const wrong = f.git('commit-tree', `${f.C}^{tree}`, '-p', f.C, '-m', 'not a revert');
  const revert = { ...request, requestKey: 'bad-revert', action: 'revert',
    expectedOld: f.C, targetOid: wrong };
  f.git('update-ref', `refs/gg/revert-checkpoints/${request.taskId}`, wrong);
  await assert.rejects(run(() => true, revert), /tree mismatch/);
  assert.equal(operationStore.getOperation(revert.requestKey), null);
  taskStore.db.prepare('UPDATE tasks SET approval = ? WHERE id = ?').run('rejected', request.taskId);
  await assert.rejects(run(() => true, { ...revert, targetOid: f.R }), /Approved/);
  assert.equal(f.git('rev-parse', 'HEAD'), f.C);
  assert.equal(f.git('status', '--porcelain=v1'), '');
});

for (const scenario of ['same-tree-substitute', 'symbolic', 'pin-during-confirm', 'unconfirmed', 'no-successful-apply']) {
  test(`revert refuses ${scenario}`, async t => {
    const { f, request, run, operationStore } = setup(t);
    if (scenario === 'no-successful-apply') f.git('merge', '--ff-only', f.C);
    else await run(() => true);
    const ref = `refs/gg/revert-checkpoints/${request.taskId}`;
    let targetOid = f.R;
    if (scenario === 'same-tree-substitute') {
      targetOid = f.git('commit-tree', `${f.B}^{tree}`, '-p', f.C, '-m', 'same tree, different identity');
    }
    if (scenario === 'symbolic') f.git('symbolic-ref', ref, 'refs/heads/candidate');
    const revert = { ...request, action: 'revert', requestKey: 'revert-refusal', expectedOld: f.C, targetOid };
    await assert.rejects(run(scenario === 'unconfirmed' ? undefined : () => {
      if (scenario === 'pin-during-confirm') f.git('update-ref', ref, f.C);
      return true;
    }, revert));
    assert.equal(f.git('rev-parse', 'HEAD'), f.C);
    assert.equal(f.git('status', '--porcelain=v1'), '');
    assert.equal(operationStore.getOperation(revert.requestKey)?.phase ?? null,
      scenario === 'pin-during-confirm' ? 'not_applied' : null);
  });
}
