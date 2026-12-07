import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { acceptanceObserver } from '../verification/first-dispatch-preset/acceptance.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'acceptance-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let now = 0;
  const options = { expectedProject: root, metadataField: 'conversationId',
    verifyFirstTurn: async evidence => evidence, clock: () => now, maxAgeMs: 100 };
  return { root, options, observe: acceptanceObserver(options), advance: () => { now += 101; } };
}
const manual = (kind, lane, uuid) => ({ kind, lane, _meta: { conversationId: uuid } });
const turn = (lane, uuid, root, extra = {}) => ({
  kind: 'verified-first-turn', lane, evidence: { uuid, canonicalProject: root, firstActualTurn: true, ...extra },
});

test('A/B interleaving exposes equality only; manual-open cannot substitute for click', async t => {
  const { root, observe } = setup(t);
  const opened = await observe(manual('manual-open', 'a', A));
  const a = await observe(manual('explicit-click', 'a', A));
  const b = await observe(manual('explicit-click', 'b', B));
  const bt = await observe(turn('b', B, root));
  const at = await observe(turn('a', A, root));
  assert.equal(a.tags.manual, opened.tags.manual);
  assert.equal(a.tags.manual, at.tags.firstTurn);
  assert.equal(b.tags.manual, bt.tags.firstTurn);
  assert.notEqual(a.tags.manual, b.tags.manual);
  assert.equal(at.expectedProject, true);
  await observe(manual('manual-open', 'a', A));
  assert.equal((await observe(turn('a', A, root))).tags.manual, null);
  for (const output of [opened, a, b, bt, at]) {
    assert.deepEqual(Object.keys(output), ['kind', 'tags', 'expectedProject']);
    const text = JSON.stringify(output);
    for (const secret of [root, A, B, 'conversationId']) assert.equal(text.includes(secret), false);
  }
});

test('missing, stale, wrong UUID/root, replay, and failed verifier never imply a match', async t => {
  const { root, options, observe, advance } = setup(t);
  await observe(manual('explicit-click', 'a', undefined));
  let out = await observe(turn('a', A, root));
  assert.equal(out.tags.manual, null);
  await observe(manual('explicit-click', 'a', A)); advance();
  assert.equal((await observe(turn('a', A, root))).tags.manual, null);
  await observe(manual('explicit-click', 'a', A));
  out = await observe(turn('a', B, `${root}/.`));
  assert.notEqual(out.tags.manual, out.tags.firstTurn);
  assert.equal(out.expectedProject, false);
  assert.equal((await observe(turn('a', A, root))).tags.manual, null);
  out = await observe(turn('a', A, root, { firstActualTurn: false }));
  assert.equal(out.tags.firstTurn, null); assert.equal(out.expectedProject, false);
  out = await observe({ kind: 'verified-first-turn', lane: 'a' });
  assert.equal(out.tags.firstTurn, null); assert.equal(out.expectedProject, false);
  const failed = acceptanceObserver({ ...options, verifyFirstTurn: async () => { throw Error(root); } });
  assert.equal((await failed(turn('a', A, root))).expectedProject, false);
});

test('restart rotates equality key and loses pending observations; CLI emits only bounded safe fields', async t => {
  const { root, options, observe } = setup(t);
  const before = await observe(manual('explicit-click', 'a', A));
  const restarted = acceptanceObserver(options);
  const after = await restarted(turn('a', A, root));
  assert.equal(after.tags.manual, null);
  assert.notEqual(before.tags.manual, after.tags.firstTurn);
  const input = [manual('explicit-click', 'a', A), turn('a', A, root)]
    .map(v => JSON.stringify({ ...v, prompt: 'NEVER_OUTPUT', credentials: 'SECRET' })).join('\n');
  const run = () => spawnSync(process.execPath, [
    'verification/first-dispatch-preset/acceptance.mjs', '--offline-replay', root, 'conversationId',
  ], { input, encoding: 'utf8' });
  const first = run(), second = run();
  assert.equal(first.status, 0); assert.equal(first.stderr, '');
  const rows = first.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].tags.manual, rows[1].tags.firstTurn);
  assert.notEqual(first.stdout, second.stdout);
  for (const secret of [root, A, 'NEVER_OUTPUT', 'SECRET']) assert.equal(first.stdout.includes(secret), false);
});
