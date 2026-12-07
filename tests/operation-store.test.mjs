import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationStore } from '../backend/operation-store.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'operation-store-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['common', 'worktree', 'project', 'other']) mkdirSync(join(root, dir));
  const filename = join(root, 'operations.sqlite');
  const stores = [];
  t.after(() => { for (const store of stores) store.close(); });
  const open = options => {
    const store = new OperationStore(filename, options);
    stores.push(store);
    return store;
  };
  const input = {
    requestKey: 'request-1', action: 'apply',
    taskId: '12345678-1234-1234-1234-123456789abc',
    commonGitDir: join(root, 'common'), worktreeGitDir: join(root, 'worktree'),
    project: join(root, 'project'), branch: 'refs/heads/main',
    expectedOld: 'a'.repeat(40), targetOid: 'b'.repeat(40),
  };
  return { open, input, root };
}

test('durable intent survives reopen; duplicate never grants another execution', t => {
  const { open, input } = fixture(t);
  const a = open();
  assert.equal(a.beginIntent(input).created, true);
  const b = open();
  assert.equal(b.getOperation(input.requestKey).phase, 'intent');
  assert.equal(b.beginIntent(input).created, false);
  assert.equal(b.transition({ requestKey: input.requestKey, from: 'intent', to: 'started' }), true);
  assert.equal(a.transition({ requestKey: input.requestKey, from: 'intent', to: 'started' }), false);
  assert.equal(open().beginIntent(input).operation.phase, 'started');
});

test('every binding field is immutable including action, directories and OIDs', t => {
  const { open, input, root } = fixture(t);
  const store = open();
  store.beginIntent(input);
  const alternatives = {
    action: 'revert', taskId: '22345678-1234-1234-1234-123456789abc',
    commonGitDir: join(root, 'other'), worktreeGitDir: join(root, 'other'),
    project: join(root, 'other'), branch: 'refs/heads/other',
    expectedOld: 'c'.repeat(40), targetOid: 'd'.repeat(40),
  };
  for (const [key, value] of Object.entries(alternatives)) {
    assert.throws(() => store.beginIntent({ ...input, [key]: value }), /binding conflict/, key);
  }
});

test('two connections compete for one common directory; interrupted never releases', t => {
  const { open, input } = fixture(t);
  const a = open(), b = open();
  a.beginIntent(input);
  assert.throws(() => b.beginIntent({ ...input, requestKey: 'other' }), /active intent/);
  assert.equal(a.transition({ requestKey: input.requestKey, from: 'intent', to: 'interrupted' }), true);
  assert.throws(() => b.beginIntent({ ...input, requestKey: 'other' }), /active intent/);
  assert.throws(() => b.transition({ requestKey: input.requestKey, from: 'interrupted', to: 'started' }), /invalid/);
  const reopened = open();
  assert.equal(reopened.beginIntent(input).created, false);
  assert.equal(reopened.getOperation(input.requestKey).phase, 'interrupted');
  assert.throws(() => reopened.beginIntent({ ...input, requestKey: 'after-reopen' }), /active intent/);
});

test('only prestart cancellation or own successful write result releases lock', t => {
  const { open, input } = fixture(t);
  const store = open();
  store.beginIntent(input);
  assert.throws(() => store.transition({ requestKey: input.requestKey, from: 'intent', to: 'succeeded' }), /invalid/);
  store.transition({ requestKey: input.requestKey, from: 'intent', to: 'not_applied' });
  const next = { ...input, requestKey: 'next', action: 'revert' };
  store.beginIntent(next);
  store.transition({ requestKey: 'next', from: 'intent', to: 'started' });
  assert.throws(() => store.transition({ requestKey: 'next', from: 'started', to: 'not_applied' }), /invalid/);
  store.transition({ requestKey: 'next', from: 'started', to: 'succeeded' });
  assert.equal(store.beginIntent(next).created, false);
  assert.equal(store.beginIntent({ ...input, requestKey: 'third' }).created, true);
});

test('read-only diagnostics neither resume nor attribute observed refs', t => {
  const { open, input } = fixture(t);
  open().beginIntent(input);
  const reader = open({ readOnly: true });
  assert.equal(reader.listOperations({ commonGitDir: input.commonGitDir }).length, 1);
  assert.equal(reader.getOperation('absent'), null);
  assert.equal(reader.getOperation(input.requestKey).phase, 'intent');
  assert.throws(() => reader.beginIntent(input), /read-only/);
  assert.throws(() => reader.transition({ requestKey: input.requestKey, from: 'intent', to: 'started' }), /read-only/);
});

test('reject malformed identity, noncanonical paths and abbreviated refs', t => {
  const { open, input } = fixture(t);
  const store = open();
  for (const change of [
    { taskId: 'task' }, { action: 'merge' }, { branch: 'main' },
    { branch: 'refs/heads/a..b' }, { branch: 'refs/heads/a.lock' },
    { expectedOld: 'abc' }, { targetOid: 'b'.repeat(64) },
    { project: `${input.project}/../project` }, { commonGitDir: 'relative' },
  ]) assert.throws(() => store.beginIntent({ ...input, ...change }));
  assert.deepEqual(store.listOperations(), []);
});
