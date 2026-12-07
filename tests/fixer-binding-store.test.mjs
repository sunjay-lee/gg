import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { FixerBindingStore, MAX_FIXER_THREAD_ID_BYTES } from '../backend/fixer-binding-store.mjs';

function fixture(t) {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'gg-fixer-bindings-')));
  const filename = join(project, 'bindings.sqlite');
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(project, { recursive: true, force: true });
  });
  const open = options => {
    const store = new FixerBindingStore(filename, options);
    stores.push(store);
    return store;
  };
  const input = {
    project, taskId: '12345678-1234-4234-8234-123456789abc', role: 'fixer',
    threadId: 'host-thread-1', baseline: 'a'.repeat(40), checkpointCommit: 'b'.repeat(40),
  };
  return { project, filename, open, input };
}

test('exact immutable binding survives restart; mismatches and revisions cannot overwrite', t => {
  const { open, input } = fixture(t);
  const store = open();
  assert.deepEqual(store.recordOriginalFixer(input), input);
  assert.deepEqual(store.recordOriginalFixer(input), input);
  store.close();
  store.close = () => {};
  const reopened = open();
  const ref = { project: input.project, id: input.taskId };
  assert.deepEqual(reopened.resolveOriginalFixer(ref), input);
  for (const changes of [
    { threadId: 'other-thread' }, { baseline: 'c'.repeat(40) },
    { checkpointCommit: 'd'.repeat(40) },
  ]) assert.throws(() => reopened.recordOriginalFixer({ ...input, ...changes }), /conflict/);
  assert.deepEqual(reopened.resolveOriginalFixer(ref), input);
  assert.equal(reopened.resolveOriginalFixer({ ...ref, id: '00000000-0000-4000-8000-000000000000' }), null);
});

test('project isolation and strict host fields, canonical paths and exact OIDs', t => {
  const { open, input, project } = fixture(t);
  const store = open();
  const other = join(project, 'other');
  mkdirSync(other);
  const alias = join(project, 'alias');
  symlinkSync(other, alias);
  store.recordOriginalFixer(input);
  assert.equal(store.resolveOriginalFixer({ project: other, id: input.taskId }), null);
  const separate = { ...input, project: other, threadId: 'host-thread-2' };
  assert.deepEqual(store.recordOriginalFixer(separate), separate);
  for (const changes of [
    { project: alias }, { project: `${project}/.` }, { project: 'relative' },
    { taskId: 'not-a-uuid' }, { role: 'Fixer' }, { role: 'reviewer' },
    { threadId: '' }, { threadId: 'fake\nthread' },
    { threadId: 'thread.id' }, { threadId: 'thread:id' }, { threadId: '线程' },
    { threadId: 'x'.repeat(MAX_FIXER_THREAD_ID_BYTES + 1) },
    { baseline: 'A'.repeat(40) }, { baseline: 'a'.repeat(7) },
    { checkpointCommit: 'b'.repeat(64) }, { model: 'untrusted' },
  ]) assert.throws(() => store.recordOriginalFixer({ ...input, ...changes }));
  assert.deepEqual(store.resolveOriginalFixer({ project, id: input.taskId }), input);
});

test('handoff accepts 200 ASCII characters and review-packet UUID versions/variants only', t => {
  const { open, input } = fixture(t);
  const store = open();
  assert.equal(MAX_FIXER_THREAD_ID_BYTES, 200);
  for (const version of '12345678') {
    for (const variant of '89ab') {
      const value = {
        ...input, taskId: `12345678-1234-${version}234-${variant}234-123456789abc`,
        threadId: 'Az09_-'.repeat(33) + 'Az',
      };
      assert.equal(value.threadId.length, 200);
      assert.deepEqual(store.recordOriginalFixer(value), value);
    }
  }
  for (const id of [
    '12345678-1234-0234-8234-123456789abc',
    '12345678-1234-9234-8234-123456789abc',
    '12345678-1234-4234-7234-123456789abc',
    '12345678-1234-4234-c234-123456789abc',
  ]) {
    assert.throws(() => store.recordOriginalFixer({ ...input, taskId: id }), /UUID/);
    assert.throws(() => store.resolveOriginalFixer({ project: input.project, id }), /UUID/);
  }
  assert.throws(() => store.recordOriginalFixer({ ...input, threadId: 'a'.repeat(201) }), /threadId/);
});

test('read-only lookup cannot record or mutate returned snapshots', t => {
  const { open, input } = fixture(t);
  open().recordOriginalFixer(input);
  const reader = open({ readOnly: true });
  const ref = { project: input.project, id: input.taskId };
  const result = reader.resolveOriginalFixer(ref);
  result.threadId = 'tampered';
  assert.deepEqual(reader.resolveOriginalFixer(ref), input);
  assert.throws(() => reader.recordOriginalFixer(input), /read-only/);
});

test('concurrent connections arbitrate one immutable original thread', async t => {
  const { open, input, filename } = fixture(t);
  const store = open();
  const moduleUrl = new URL('../backend/fixer-binding-store.mjs', import.meta.url).href;
  const race = threadId => new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const { FixerBindingStore } = await import(workerData.moduleUrl);
        const store = new FixerBindingStore(workerData.filename);
        try { store.recordOriginalFixer(workerData.input); parentPort.postMessage('ok'); }
        catch (error) { parentPort.postMessage(error.message); }
        finally { store.close(); }
      })().catch(error => { throw error; });
    `, { eval: true, workerData: { moduleUrl, filename, input: { ...input, threadId } } });
    let message;
    worker.on('message', value => { message = value; });
    worker.on('error', reject);
    worker.on('exit', code => code === 0 ? resolve(message) : reject(new Error(`worker exit ${code}`)));
  });
  const results = await Promise.all([race('thread-a'), race('thread-b')]);
  assert.equal(results.filter(value => value === 'ok').length, 1);
  assert.equal(results.filter(value => /conflict/.test(value)).length, 1);
  const winner = store.resolveOriginalFixer({ project: input.project, id: input.taskId });
  assert.ok(['thread-a', 'thread-b'].includes(winner.threadId));
  assert.deepEqual(store.recordOriginalFixer(winner), winner);
});
