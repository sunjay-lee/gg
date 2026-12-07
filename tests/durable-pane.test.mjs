import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createDurablePane } from '../plugin/global/durable-pane.mjs';
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const meta = (id = A, key = 'conversation_id') => ({ [key]: id });
const receipt = (preset, capturedAt = '2026-12-04T00:00:00.000Z') => ({
  content: [{ type: 'text', text: 'ignored secret token' }],
  structuredContent: { forbidden: true },
  _meta: { 'gg/activityLease': 'never-persist-lease', stamp: 'never-persist-stamp',
    'gg/teamHistory': { version: 1, capturedAt, preset, roles: [], tasks: [], truncated: false } },
});
function fixture(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'durable-pane-'));
  const root = join(directory, 'project'), other = join(directory, 'other');
  mkdirSync(root); mkdirSync(other);
  const args = { directory, roots: [root, other], key: Buffer.alloc(32, 1), ...options };
  return { directory, root, other, args, create: overrides => createDurablePane({ ...args, ...overrides }) };
}
function deliver(c, root, id, value, key = 'conversation_id', ticket = c.begin()) {
  c.delivered({ root, conversationId: id }, meta(id, key), receipt(value), ticket);
}
test('fresh instance replays A only; no lease, stamp, raw owner or arbitrary receipt data persists', () => {
  const f = fixture(), first = f.create();
  deliver(first, f.root, A, 'snapshot');
  first.close();
  const fresh = f.create(), result = fresh.replay(meta());
  assert.equal(result._meta['gg/teamHistory'].preset, 'snapshot');
  assert.equal(result.structuredContent, undefined);
  assert.deepEqual(Object.keys(result._meta), ['gg/teamHistory']);
  assert.equal(fresh.replay(meta(B)), undefined);
  const disk = readFileSync(join(f.directory, 'pane-replay-v1.json'), 'utf8');
  for (const secret of [A, 'conversation_id', 'never-persist-lease', 'never-persist-stamp', 'ignored secret token', 'forbidden']) assert.equal(disk.includes(secret), false);
  assert.equal(statSync(join(f.directory, 'pane-replay-v1.json')).mode & 0o777, 0o600);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createDurablePane } from ${JSON.stringify(new URL('../plugin/global/durable-pane.mjs', import.meta.url).href)};
    const c = createDurablePane({ directory: ${JSON.stringify(f.directory)}, roots: ${JSON.stringify(f.args.roots)}, key: Buffer.alloc(32, 1) });
    const result = c.replay(${JSON.stringify(meta())});
    process.stdout.write(result?._meta?.['gg/teamHistory']?.preset || 'missing');
  `], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'snapshot');
});
test('A/B/A and poll update remain scoped and stale signed empty cannot overwrite newer poll', () => {
  const f = fixture(), c = f.create();
  deliver(c, f.root, A, 'initial');
  deliver(c, f.root, B, 'b');
  const oldSigned = c.begin(), poll = c.begin();
  deliver(c, f.root, A, 'poll-latest', 'conversation_id', poll);
  deliver(c, f.root, A, '', 'conversation_id', oldSigned);
  const fresh = f.create();
  assert.equal(fresh.replay(meta())._meta['gg/teamHistory'].preset, 'poll-latest');
  assert.equal(fresh.replay(meta(B))._meta['gg/teamHistory'].preset, 'b');
});
test('root and raw key ambiguity persist across restart; foreign roots and keys never replay', () => {
  const f = fixture(), c = f.create();
  deliver(c, f.root, A, 'a');
  assert.equal(f.create({ roots: [f.other] }).replay(meta()), undefined);
  deliver(f.create(), f.other, A, 'other');
  assert.equal(f.create().replay(meta()), undefined);
  deliver(f.create(), f.root, A, 'again');
  assert.equal(f.create().replay(meta()), undefined);
  const g = fixture();
  deliver(g.create(), g.root, A, 'a');
  assert.equal(g.create().replay(meta(A, 'conversationId')), undefined);
  deliver(g.create(), g.root, A, 'changed', 'conversationId');
  assert.equal(g.create().replay(meta()), undefined);
  assert.equal(g.create().replay(meta(A, 'conversationId')), undefined);
});
test('tampering, key rotation, expiry, unsafe permissions and symlinks fail closed', () => {
  let time = 0;
  const f = fixture({ now: () => time, ttlMs: 10 }), c = f.create();
  deliver(c, f.root, A, 'a');
  assert.equal(f.create({ key: Buffer.alloc(32, 2) }).replay(meta()), undefined);
  time = 10;
  assert.equal(f.create().replay(meta()), undefined);
  time = 0;
  const file = join(f.directory, 'pane-replay-v1.json'), data = readFileSync(file, 'utf8');
  writeFileSync(file, data.replace('preset', 'preSet'));
  assert.equal(f.create().replay(meta()), undefined);
  deliver(f.create(), f.root, A, 'cannot-replace-tampered');
  assert.equal(readFileSync(file, 'utf8'), data.replace('preset', 'preSet'));
  writeFileSync(file, data); chmodSync(file, 0o644);
  assert.equal(f.create().replay(meta()), undefined);
  chmodSync(file, 0o600);
  chmodSync(f.directory, 0o755);
  assert.equal(f.create().replay(meta()), undefined);
  const g = fixture();
  symlinkSync(file, join(g.directory, 'pane-replay-v1.json'));
  assert.equal(g.create().replay(meta()), undefined);
});
test('bounded snapshots evict data but retain ambiguity bindings; failures are nonthrowing', () => {
  const f = fixture({ maxEntries: 1 }), c = f.create();
  deliver(c, f.root, A, 'a');
  deliver(c, f.root, B, 'b');
  assert.equal(f.create().replay(meta()), undefined);
  assert.ok(f.create().replay(meta(B)));
  deliver(f.create(), f.other, A, 'ambiguous');
  assert.equal(f.create().replay(meta()), undefined);
  assert.doesNotThrow(() => c.delivered({ root: f.root, conversationId: A }, meta(), {}, c.begin()));
  c.close();
  assert.equal(c.begin(), undefined);
  assert.equal(c.replay(meta()), undefined);
});
test('malformed/mismatched host metadata does not enroll; captured time cannot regress', () => {
  const f = fixture(), c = f.create();
  for (const context of [{}, meta(B), { ...meta(), conversationId: A }, { nested: meta() }]) {
    c.delivered({ root: f.root, conversationId: A }, context, receipt('bad'), c.begin());
  }
  assert.equal(c.replay(meta()), undefined);
  c.delivered({ root: f.root, conversationId: A }, meta(), receipt('new', '2026-12-05T00:00:00Z'), c.begin());
  deliver(c, f.root, A, 'old');
  assert.equal(f.create().replay(meta())._meta['gg/teamHistory'].preset, 'new');
});

test('explicit sweep after restart removes only expired payloads and preserves binding evidence', () => {
  let time = 0;
  const f = fixture({ now: () => time, ttlMs: 10 }), c = f.create();
  deliver(c, f.root, A, 'expired-secret');
  time = 5;
  deliver(c, f.root, B, 'still-valid');
  c.close();
  const file = join(f.directory, 'pane-replay-v1.json');
  const before = JSON.parse(JSON.parse(readFileSync(file, 'utf8')).payload);
  time = 10;
  const fresh = f.create();
  assert.equal(fresh.sweep(), 1);
  const disk = readFileSync(file, 'utf8');
  assert.equal(disk.includes('expired-secret'), false);
  const after = JSON.parse(JSON.parse(disk).payload);
  assert.equal(after.clock, before.clock);
  for (const [owner, record] of Object.entries(before.bindings)) {
    const expected = { ...record };
    if (record.expires <= time) delete expected.receipt;
    assert.deepEqual(after.bindings[owner], expected);
  }
  assert.equal(fresh.replay(meta()), undefined);
  assert.equal(fresh.replay(meta(B))._meta['gg/teamHistory'].preset, 'still-valid');
  const inode = statSync(file).ino;
  assert.equal(fresh.sweep(), 0);
  assert.equal(statSync(file).ino, inode);
  assert.equal(readFileSync(file, 'utf8'), disk);
  // Expiry cannot permit an identity to enroll under another root.
  deliver(fresh, f.other, A, 'conflicting');
  const blocked = readFileSync(file, 'utf8');
  time = 15;
  assert.equal(fresh.sweep(), 1);
  assert.ok(Object.values(JSON.parse(JSON.parse(blocked).payload).bindings).some(r => r.blocked));
  assert.ok(Object.values(JSON.parse(JSON.parse(readFileSync(file, 'utf8')).payload).bindings).some(r => r.blocked));
  assert.equal(f.create().replay(meta()), undefined);
});

test('sweep fails closed on tamper, busy locks, unsafe files and closed stores', () => {
  let time = 0;
  const f = fixture({ now: () => time, ttlMs: 1 }), c = f.create();
  deliver(c, f.root, A, 'stale');
  time = 1;
  const file = join(f.directory, 'pane-replay-v1.json');
  const lock = join(f.directory, 'pane-replay-v1.lock');
  const original = readFileSync(file, 'utf8');
  writeFileSync(lock, 'busy', { mode: 0o600 });
  assert.equal(f.create().sweep(), undefined);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(readFileSync(lock, 'utf8'), 'busy');
  unlinkSync(lock);
  const tampered = original.replace('stale', 'other');
  writeFileSync(file, tampered);
  assert.equal(f.create().sweep(), undefined);
  assert.equal(readFileSync(file, 'utf8'), tampered);
  writeFileSync(file, original);
  assert.equal(f.create({ key: Buffer.alloc(32, 2) }).sweep(), undefined);
  chmodSync(file, 0o644);
  assert.equal(f.create().sweep(), undefined);
  assert.equal(readFileSync(file, 'utf8'), original);
  chmodSync(file, 0o600);
  c.close();
  assert.equal(c.sweep(), undefined);
  assert.equal(f.create().sweep(), 1);
});
