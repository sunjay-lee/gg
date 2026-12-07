import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { DeferredIntent } from '../verification/first-dispatch-preset/intent.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const bindings = (model = 'model-a') => Object.fromEntries(
  ['explorer', 'reviewer', 'oracle'].map(role => [role, { provider: 'codex', model }]));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'first-dispatch-'));
  const root = join(dir, 'project'); mkdirSync(root);
  const other = join(dir, 'other'); mkdirSync(other);
  const filename = join(dir, 'intent.sqlite');
  const stores = [];
  const options = { filename, pinnedRoot: root, allowedRoots: [root, other], hostUUID: A,
    verify: async s => ({ verified: true, root: s.root, hostUUID: s.hostUUID, revision: s.revision }),
    resolveDispatch: s => s };
  const open = (extra = {}) => {
    const store = new DeferredIntent({ ...options, ...extra }); stores.push(store); return store;
  };
  t.after(() => { for (const s of stores) { try { s.close(); } catch {} } rmSync(dir, { recursive: true, force: true }); });
  return { root, other, filename, options, open };
}
const confirm = (s, model = 'model-a', expectedRevision = 0) =>
  s.confirm({ expectedRevision, reviewedBindings: bindings(model) });

test('same-project A/B isolation; immutable snapshot, explicit review, pending/active and retries', async t => {
  const { open } = fixture(t);
  const a = open(), b = open({ hostUUID: B });
  const template = bindings();
  assert.throws(() => a.confirm({ reviewedBindings: template }), /confirmation/);
  a.confirm({ expectedRevision: 0, reviewedBindings: template });
  template.explorer.model = 'later-template-change';
  assert.equal(a.inspect().bindings.explorer.model, 'model-a');
  assert.equal(a.inspect().state, 'pending');
  assert.equal((await b.dispatch()).intent, null);
  assert.equal(a.inspect().state, 'pending');
  assert.equal((await a.dispatch()).intent.state, 'active');
  assert.equal(confirm(a).state, 'active');
  assert.equal(confirm(a, 'model-b', 1).revision, 2);
  assert.equal(a.inspect().state, 'pending');
  assert.throws(() => confirm(a, 'tampered', 0), /stale/);
  assert.throws(() => a.confirm({ expectedRevision: 2, reviewedBindings: { ...bindings(), extra: {} } }), /bindings/);
});

test('exact canonical allowlisted root and UUID; unrelated root is not blocked', async t => {
  const { open, root, other } = fixture(t);
  assert.throws(() => open({ pinnedRoot: `${root}/.` }), /root/);
  assert.throws(() => open({ allowedRoots: [other] }), /root/);
  assert.throws(() => open({ hostUUID: 'last-active' }), /UUID/);
  const a = open(); confirm(a);
  assert.equal((await open({ pinnedRoot: other }).dispatch()).intent, null);
  assert.equal(a.inspect().state, 'pending');
});

test('known intents fail closed before resolver for bad/throwing verification, including active', async t => {
  const { open, other } = fixture(t);
  const a = open(); confirm(a);
  await a.dispatch();
  let resolved = 0;
  for (const verify of [
    async s => ({ verified: true, root: other, hostUUID: s.hostUUID, revision: s.revision }),
    async s => ({ verified: true, root: s.root, hostUUID: B, revision: s.revision }),
    async s => ({ verified: true, root: s.root, hostUUID: s.hostUUID, revision: 0 }),
    async () => ({ stamp: 'external-client-claim' }),
    async () => { throw Error('offline'); },
  ]) {
    const bad = open({ verify, resolveDispatch: () => { resolved++; } });
    await assert.rejects(bad.dispatch({ verified: true }));
  }
  assert.equal(resolved, 0);
});

test('verification race cannot activate changed intent; resolver observes committed active snapshot', async t => {
  const { open } = fixture(t);
  let release;
  const wait = new Promise(r => { release = r; });
  const a = open({ verify: async s => { await wait; return {
    verified: true, root: s.root, hostUUID: s.hostUUID, revision: s.revision,
  }; } });
  const b = open(); confirm(a);
  const dispatch = a.dispatch();
  confirm(b, 'new', 1); release();
  await assert.rejects(dispatch, /changed/);
  assert.equal(b.inspect().state, 'pending');
  const c = open({ resolveDispatch: s => {
    assert.equal(b.inspect().state, 'active');
    return s;
  } });
  assert.equal((await c.dispatch()).intent.bindings.oracle.model, 'new');
});

test('rollback, restart, resolver failure and activation retry semantics', async t => {
  const { open } = fixture(t);
  let fail = true;
  const a = open({ beforeCommit: () => { if (fail) throw Error('fault'); } });
  assert.throws(() => confirm(a), /fault/);
  assert.equal(a.inspect(), null);
  fail = false; confirm(a); fail = true;
  await assert.rejects(a.dispatch(), /fault/);
  assert.equal(a.inspect().state, 'pending');
  a.close();
  const b = open({ resolveDispatch: () => { throw Error('resolver failed'); } });
  assert.equal(b.inspect().state, 'pending');
  await assert.rejects(b.dispatch(), /resolver failed/);
  assert.equal(b.inspect().state, 'active');
  b.close();
  const c = open();
  assert.equal((await c.dispatch()).intent.revision, 1);
  assert.equal(confirm(c).state, 'active');
});

test('two worker connections racing different confirmations: one wins, one stale', async t => {
  const { options, open } = fixture(t);
  open(); // Initialize schema before workers race.
  const gate = new SharedArrayBuffer(4);
  const moduleURL = new URL('../verification/first-dispatch-preset/intent.mjs', import.meta.url).href;
  const run = model => new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const { DeferredIntent } = await import(workerData.moduleURL);
        const s = new DeferredIntent({ ...workerData.options,
          verify: async () => null, resolveDispatch: () => null });
        parentPort.postMessage('ready');
        Atomics.wait(new Int32Array(workerData.gate), 0, 0);
        try { s.confirm({ expectedRevision: 0, reviewedBindings: workerData.bindings });
          parentPort.postMessage('won');
        } catch(e) { parentPort.postMessage(e.message); }
        finally { s.close(); }
      })().catch(e => { throw e; });
    `, { eval: true, workerData: {
      moduleURL, gate, bindings: bindings(model),
      options: { filename: options.filename, pinnedRoot: options.pinnedRoot,
        allowedRoots: options.allowedRoots, hostUUID: A },
    } });
    worker.on('error', reject);
    worker.on('message', message => {
      if (message === 'ready') {
        ready++;
        if (ready === 2) { Atomics.store(new Int32Array(gate), 0, 1); Atomics.notify(new Int32Array(gate), 0); }
      } else resolve(message);
    });
  });
  let ready = 0;
  const results = await Promise.all([run('one'), run('two')]);
  assert.deepEqual(results.sort(), ['stale revision', 'won']);
  assert.equal(open().inspect().revision, 1);
});
