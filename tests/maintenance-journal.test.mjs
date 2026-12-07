import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { OperationStore } from '../backend/operation-store.mjs';
import { maintenanceFixture } from './helpers/maintenance-fixture.mjs';

// Test-only choreography inside a fresh synthetic repository. This is neither
// a production executor nor authorization to operate on a caller's repository.
function setup(t) {
  const f = maintenanceFixture();
  t.after(() => f.cleanup());
  const project = realpathSync(f.git('rev-parse', '--show-toplevel'));
  const commonGitDir = realpathSync(resolve(project, f.git('rev-parse', '--git-common-dir')));
  const worktreeGitDir = realpathSync(resolve(project, f.git('rev-parse', '--git-dir')));
  const filename = join(commonGitDir, 'fixture-operations.sqlite');
  const stores = new Set();
  t.after(() => { for (const store of stores) store.close(); });
  const open = () => {
    const store = new OperationStore(filename);
    stores.add(store);
    return store;
  };
  const close = store => { store.close(); stores.delete(store); };
  const intent = (requestKey, action, expectedOld, targetOid) => ({
    requestKey, action, expectedOld, targetOid,
    taskId: '12345678-1234-1234-1234-123456789abc',
    project, commonGitDir, worktreeGitDir, branch: 'refs/heads/maintenance',
  });
  return { f, open, close, intent, commonGitDir };
}

test('real B -> C -> R fast-forwards have distinct apply/revert journal records', t => {
  const { f, open, intent } = setup(t);
  const store = open();
  const apply = intent('apply-request', 'apply', f.B, f.C);
  const revert = intent('revert-request', 'revert', f.C, f.R);
  for (const operation of [apply, revert]) {
    assert.deepEqual(f.observe(), { branch: operation.branch, head: operation.expectedOld });
    assert.equal(store.beginIntent(operation).created, true);
    assert.equal(store.transition({ requestKey: operation.requestKey, from: 'intent', to: 'started' }), true);
    f.advance({ branch: operation.branch, head: operation.expectedOld }, operation.targetOid);
    // Only this live test invocation observes its own successful Git result
    // and checks postconditions before writing success; this is not recovery.
    assert.deepEqual(f.observe(), { branch: operation.branch, head: operation.targetOid });
    assert.equal(f.git('status', '--porcelain=v1', '--untracked-files=all'), '');
    assert.equal(store.transition({ requestKey: operation.requestKey, from: 'started', to: 'succeeded' }), true);
  }
  const records = store.listOperations();
  assert.equal(records.length, 2);
  assert.equal(store.getOperation(apply.requestKey).action, 'apply');
  assert.equal(store.getOperation(revert.requestKey).action, 'revert');
  assert.ok(records.every(record => record.phase === 'succeeded'));
  assert.equal(f.git('rev-parse', 'HEAD'), f.R);
  assert.equal(f.git('rev-parse', 'HEAD^{tree}'), f.git('rev-parse', `${f.B}^{tree}`));
});

test('Git completed but started journal survives close/reopen without attribution or replay', t => {
  const { f, open, close, intent, commonGitDir } = setup(t);
  const apply = intent('interrupted-apply', 'apply', f.B, f.C);
  const store = open();
  assert.equal(store.beginIntent(apply).created, true);
  assert.equal(store.transition({ requestKey: apply.requestKey, from: 'intent', to: 'started' }), true);
  f.advance({ branch: apply.branch, head: f.B }, f.C);
  assert.equal(f.git('rev-parse', 'HEAD'), f.C);
  // Simulate termination in the critical window: no journal success write.
  close(store);
  const reopened = open();
  const before = f.git('reflog', 'show', '--format=%H %gs', apply.branch);
  assert.equal(reopened.getOperation(apply.requestKey).phase, 'started');
  const duplicate = reopened.beginIntent(apply);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.operation.phase, 'started');
  // Observation of C is diagnostic only: do not call advance or mark success.
  assert.equal(f.observe().head, f.C);
  assert.equal(reopened.listOperations({ commonGitDir }).length, 1);
  assert.throws(() => reopened.beginIntent(intent('blocked-revert', 'revert', f.C, f.R)), /active intent/);
  assert.equal(f.git('reflog', 'show', '--format=%H %gs', apply.branch), before);
  assert.equal(reopened.getOperation(apply.requestKey).phase, 'started');
  close(reopened);
  const again = open();
  assert.equal(again.getOperation(apply.requestKey).phase, 'started');
  assert.throws(() => again.beginIntent(intent('still-blocked', 'revert', f.C, f.R)), /active intent/);
  assert.equal(f.git('rev-parse', 'HEAD'), f.C);
});
