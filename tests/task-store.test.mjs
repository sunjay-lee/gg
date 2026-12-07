import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { TaskStore, MAX_CHECKPOINT_DIFF_BYTES } from '../backend/task-store.mjs';

const checkpoint = { baseline: 'a'.repeat(40), commit: 'b'.repeat(40), diff: '+reviewed\n' };
const approve = { decision: 'approved', checkpointCommit: checkpoint.commit };

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'gg-task-store-'));
  const filename = join(directory, 'tasks.sqlite');
  const stores = [];
  const open = () => {
    const store = new TaskStore(filename);
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { open, project: directory, filename };
}

test('durable identity, request idempotency and project isolation across connections', (t) => {
  const { open, project } = fixture(t);
  const first = open();
  const input = { project, requestKey: 'request-1', goal: 'Make a candidate' };
  const task = first.createTask(input);
  assert.match(task.id, /^[0-9a-f-]{36}$/);
  assert.equal(task.status, 'queued');
  assert.equal(task.approval, 'pending');
  assert.ok(Number.isFinite(Date.parse(task.created_at)));
  assert.equal(task.created_at, task.updated_at);
  const second = open();
  assert.deepEqual(second.getTask({ project, id: task.id }), task);
  assert.deepEqual(second.createTask(input), task);
  assert.throws(() => second.createTask({ ...input, goal: 'Different goal' }), /conflict/);
  assert.deepEqual(first.getTask({ project, id: task.id }), task);
  const other = second.createTask({ ...input, project: join(project, 'other') });
  assert.notEqual(other.id, task.id);
  assert.equal(second.getTask({ project: other.project, id: task.id }), null);
  assert.equal(second.transitionTask({ project: other.project, id: task.id, from: 'queued', to: 'running' }), false);
});

test('closing and reopening preserves running work without resuming or completing it', (t) => {
  const { open, project } = fixture(t);
  const store = open();
  const task = store.createTask({ project, requestKey: 'restart', goal: 'Work' });
  const ref = { project, id: task.id };
  assert.equal(store.transitionTask({ ...ref, from: 'queued', to: 'running' }), true);
  // Close separately; fixture owns only the newly opened connection afterwards.
  store.close();
  store.close = () => {};
  assert.equal(open().getTask(ref).status, 'running');
});

test('conditional transitions reject stale writers and completion is not approval', (t) => {
  const { open, project } = fixture(t);
  const store = open();
  const other = open();
  const task = store.createTask({ project, requestKey: 'complete', goal: 'Work' });
  const ref = { project, id: task.id };
  assert.equal(store.recordApproval({ ...ref, decision: 'approved' }), false);
  assert.equal(store.transitionTask({ ...ref, from: 'queued', to: 'running' }), true);
  assert.equal(other.transitionTask({ ...ref, from: 'queued', to: 'cancelled' }), false);
  assert.throws(() => store.transitionTask({ ...ref, from: 'running', to: 'completed' }), /checkpoint/);
  assert.equal(store.completeTask({ ...ref, checkpoint }), true);
  assert.equal(store.completeTask({ ...ref, checkpoint: { ...checkpoint, commit: 'c'.repeat(40) } }), false);
  assert.equal(other.getTask(ref).approval, 'pending');
  assert.equal(other.recordApproval({ ...ref, decision: 'approved' }), false);
  assert.equal(other.recordApproval({ ...ref, ...approve, checkpointCommit: 'c'.repeat(40) }), false);
  assert.equal(other.recordApproval({ ...ref, ...approve }), true);
  assert.equal(other.recordApproval({ ...ref, ...approve }), false);
  assert.equal(store.recordApproval({ ...ref, decision: 'rejected' }), false);
  assert.equal(store.getTask(ref).status, 'completed');
  assert.equal(store.getTask(ref).approval, 'approved');
  assert.throws(() => store.transitionTask({ ...ref, from: 'completed', to: 'applied' }), /invalid transition/);
});

test('cancelled and other terminal states never become success or restart', (t) => {
  const { open, project } = fixture(t);
  const store = open();
  for (const terminal of ['cancelled', 'blocked', 'interrupted', 'failed']) {
    const task = store.createTask({ project, requestKey: terminal, goal: 'Work' });
    const ref = { project, id: task.id };
    store.transitionTask({ ...ref, from: 'queued', to: 'running' });
    assert.equal(store.transitionTask({ ...ref, from: 'running', to: terminal }), true);
    assert.equal(store.completeTask({ ...ref, checkpoint }), false);
    for (const to of ['running', 'completed']) {
      assert.throws(() => store.transitionTask({ ...ref, from: terminal, to }), /invalid transition/);
    }
    assert.equal(store.recordApproval({ ...ref, decision: 'approved' }), false);
    assert.equal(open().getTask(ref).status, terminal);
  }
});

test('validates boundary inputs and can record rejection without applying anything', (t) => {
  const { open, project } = fixture(t);
  const store = open();
  const input = { project, requestKey: 'valid', goal: 'Work' };
  for (const field of ['project', 'requestKey', 'goal']) {
    assert.throws(() => store.createTask({ ...input, [field]: ' ' }), TypeError);
  }
  assert.throws(() => store.createTask({ ...input, project: 'relative' }), /absolute/);
  const task = store.createTask(input);
  const ref = { project, id: task.id };
  assert.throws(() => store.recordApproval({ ...ref, decision: 'automatic' }), TypeError);
  assert.throws(() => store.transitionTask({ ...ref, from: 'queued', to: 'completed' }), /invalid transition/);
  store.transitionTask({ ...ref, from: 'queued', to: 'running' });
  assert.equal(store.recordApproval({ ...ref, ...approve }), false);
  store.completeTask({ ...ref, checkpoint });
  assert.equal(store.recordApproval({ ...ref, decision: 'rejected', checkpointCommit: checkpoint.commit }), true);
  assert.equal(open().getTask(ref).approval, 'rejected');
});

test('checkpoint byte limit rejects atomically; exact limit and empty diff survive reopen', t => {
  const { open, project } = fixture(t);
  const store = open();
  for (const diff of ['é'.repeat(MAX_CHECKPOINT_DIFF_BYTES / 2), '']) {
    const task = store.createTask({ project, requestKey: `size-${diff.length}`, goal: 'Work' });
    const ref = { project, id: task.id };
    store.transitionTask({ ...ref, from: 'queued', to: 'running' });
    assert.throws(() => store.completeTask({
      ...ref, checkpoint: { ...checkpoint, diff: 'é'.repeat(MAX_CHECKPOINT_DIFF_BYTES / 2 + 1) },
    }), /byte limit/);
    assert.equal(store.getTask(ref).status, 'running');
    assert.equal(store.getPreview(ref), null);
    assert.throws(() => store.completeTask({ ...ref, checkpoint: { ...checkpoint, commit: 'bad' } }), /invalid checkpoint/);
    assert.equal(store.completeTask({ ...ref, checkpoint: { ...checkpoint, diff } }), true);
    assert.deepEqual(open().getPreview(ref), { ...checkpoint, diff });
  }
});

test('minimal legacy migration preserves history but never invents reviewable checkpoints', t => {
  const { open, project, filename } = fixture(t);
  const legacy = new DatabaseSync(filename);
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, request_key TEXT NOT NULL,
    goal TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    approval TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, UNIQUE(project, request_key)
  )`);
  legacy.prepare(`INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('legacy', project, 'legacy', 'Old work', 'completed', 'pending', 'then', 'then');
  legacy.close();
  const store = open();
  const ref = { project, id: 'legacy' };
  assert.equal(store.getTask(ref).goal, 'Old work');
  assert.equal(store.getTask(ref).checkpoint_commit, null);
  assert.equal(store.getPreview(ref), null);
  assert.equal(store.recordApproval({ ...ref, ...approve }), false);
  assert.equal(open().getTask(ref).status, 'completed');
  const task = store.createTask({ project, requestKey: 'new', goal: 'New work' });
  const fresh = { project, id: task.id };
  store.transitionTask({ ...fresh, from: 'queued', to: 'running' });
  assert.equal(store.completeTask({ ...fresh, checkpoint }), true);
  assert.deepEqual(open().getPreview(fresh), checkpoint);
});
