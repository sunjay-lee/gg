import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveRead, activityTool } from '../plugin/global/live-read.mjs';
import { createPaneReplay } from '../plugin/global/pane-replay.mjs';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const e = { root: '/project', conversationId: A };
const meta = { 'com.google.antigravity/conversation_id': A };
const reply = value => ({ structuredContent: { value } });
const create = options => createLiveRead({ roots: ['/project'], ...options });
test('app-only tool and live receipt keep data in metadata', async () => {
  assert.deepEqual(activityTool._meta.ui.visibility, ['app']);
  const c = create(); let calls = 0;
  const lease = c.issue(e, meta, async () => reply(++calls));
  assert.match(lease, /^[A-Za-z0-9_-]{43}$/);
  const out = await c.poll({ lease }, meta);
  assert.deepEqual(out._meta['gg/teamHistory'], { value: 1 });
  assert.equal(out.structuredContent, undefined);
  assert.equal(out._meta['gg/activityLease'], undefined);
  assert.equal(out.content[0].text.includes(lease), false);
});
test('unknown, missing context, alternate spelling, ambiguity and forged arguments do not read', async () => {
  const c = create(); let calls = 0;
  const read = async () => { calls++; return reply('secret'); };
  assert.equal(c.issue(e, {}, read), undefined);
  assert.equal(c.issue({ ...e, root: '/foreign' }, meta, read), undefined);
  assert.equal(c.issue(e, { conversationId: B }, read), undefined);
  const lease = c.issue(e, meta, read);
  for (const [args, context] of [
    [{ lease: 'x'.repeat(43) }, meta], [{ lease }, undefined],
    [{ lease }, { conversationId: A }],
    [{ lease }, { ...meta, conversationId: A }],
    [{ lease }, { 'com.google.antigravity/conversation_id': B }],
    [{ lease, project: '/project' }, meta], [{ lease, owner: A }, meta],
    [{ lease, task: 'task' }, meta], [{}, meta],
  ]) await assert.rejects(c.poll(args, context), /activity_read_rejected/);
  assert.equal(calls, 0);
});
test('rate, overlap, expiry, capacity, revocation and shutdown are bounded', async () => {
  let time = 0, release;
  const c = create({ now: () => time, ttlMs: 100, intervalMs: 10, maxEntries: 1 });
  const lease = c.issue(e, meta, () => new Promise(resolve => { release = resolve; }));
  assert.equal(c.issue(e, meta, async () => reply('extra')), undefined);
  const pending = c.poll({ lease }, meta);
  await assert.rejects(c.poll({ lease }, meta));
  release(reply('first'));
  await pending;
  await assert.rejects(c.poll({ lease }, meta));
  time = 100;
  await assert.rejects(c.poll({ lease }, meta));
  const next = c.issue(e, meta, async () => reply('next'));
  assert.ok(next);
  c.revoke(next);
  await assert.rejects(c.poll({ lease: next }, meta));
  const last = c.issue(e, meta, () => new Promise(resolve => { release = resolve; }));
  const inflight = c.poll({ lease: last }, meta);
  c.close(); release(reply('closed'));
  await assert.rejects(inflight);
  assert.equal(c.issue(e, meta, async () => reply('new')), undefined);
});
test('failed reads never return a history receipt and release overlap guard', async () => {
  let time = 0;
  const c = create({ now: () => time, intervalMs: 1 });
  const lease = c.issue(e, meta, async () => ({ isError: true, structuredContent: {} }));
  await assert.rejects(c.poll({ lease }, meta));
  time++;
  await assert.rejects(c.poll({ lease }, meta));
});
test('manual reopen reuses latest same-scope lease without reading or extending expiry', () => {
  let time = 0, calls = 0;
  const c = create({ now: () => time, ttlMs: 100 });
  const read = async () => { calls++; return reply('live'); };
  const replay = createPaneReplay({ roots: ['/project'] });
  const snapshot = { content: [], _meta: { 'gg/teamHistory': { value: 'snapshot' } } };
  const first = c.issue(e, meta, read);
  replay.delivered(e, meta, snapshot);
  time = 10;
  const latest = c.issue(e, meta, read);
  assert.notEqual(first, latest);
  assert.equal(c.existing(meta), latest);
  assert.equal(c.existing({ conversationId: A }), undefined);
  assert.equal(c.existing({ ...meta, conversationId: A }), undefined);
  assert.equal(c.existing({ 'com.google.antigravity/conversation_id': B }), undefined);
  const stored = replay.replay(meta);
  const reopened = { ...stored, _meta: { ...stored._meta, 'gg/activityLease': c.existing(meta) } };
  assert.equal(reopened._meta['gg/activityLease'], latest);
  assert.equal(replay.replay(meta)._meta['gg/activityLease'], undefined);
  time = 110;
  assert.equal(c.existing(meta), undefined);
  assert.deepEqual(replay.replay(meta), snapshot);
  assert.equal(calls, 0);
  c.close();
  assert.equal(c.existing(meta), undefined);
});
test('existing leases reject cross-root and raw-key ambiguity', () => {
  const c = createLiveRead({ roots: ['/project', '/other'] });
  const read = async () => reply('unused');
  c.issue(e, meta, read);
  const foreign = c.issue({ ...e, root: '/other' }, meta, read);
  assert.equal(c.existing(meta), undefined);
  c.revoke(foreign);
  assert.ok(c.existing(meta));
  c.issue(e, { conversationId: A }, read);
  assert.equal(c.existing(meta), undefined);
  assert.equal(c.existing({ conversationId: A }), undefined);
});

test('five-minute boundary: active reads continue; a returning owner rotates an idle token',async()=>{
  let time=0;
  const c=create({now:()=>time}), other={...meta,'com.google.antigravity/conversation_id':B};
  const a=c.issue(e,meta,async()=>reply('A'));
  c.issue({...e,conversationId:B},other,async()=>reply('B'));
  for(time=0;time<=300000;time+=60000) assert.equal((await c.poll({lease:a},meta))._meta['gg/teamHistory'].value,'A');
  time+=310000;
  const b=c.existing(other,{restore:true}), restored=c.existing(meta,{restore:true});
  assert.ok(b && restored && restored!==a && b!==restored);
  await assert.rejects(c.poll({lease:a},meta));
  await assert.rejects(c.poll({lease:restored},other));
  assert.equal((await c.poll({lease:b},other))._meta['gg/teamHistory'].value,'B');
  assert.equal((await c.poll({lease:restored},meta))._meta['gg/teamHistory'].value,'A');
  time+=86400000;
  assert.equal(c.existing(meta,{restore:true}),undefined);
});
