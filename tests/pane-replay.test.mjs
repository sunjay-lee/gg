import test from 'node:test';
import assert from 'node:assert/strict';
import { createPaneReplay } from '../plugin/global/pane-replay.mjs';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const meta = id => ({ conversationId: id });
const env = (id, root = '/project') => ({ conversationId: id, root });
const receipt = value => ({ content: [{ type: 'text', text: 'History' }], _meta: { 'gg/teamHistory': { value } } });
const cache = options => createPaneReplay({ roots: ['/project', '/other'], ...options });
test('A/B/A stays owner-bound within the same project; fresh result replaces old', () => {
  const c = cache();
  c.delivered(env(A), meta(A), receipt('a'));
  c.delivered(env(B), meta(B), receipt('b'));
  assert.deepEqual(c.replay(meta(A)), receipt('a'));
  assert.deepEqual(c.replay(meta(B)), receipt('b'));
  c.delivered(env(A), meta(A), receipt('fresh'));
  assert.deepEqual(c.replay(meta(A)), receipt('fresh'));
  const copy = c.replay(meta(A)); copy._meta['gg/teamHistory'].value = 'mutation';
  assert.deepEqual(c.replay(meta(A)), receipt('fresh'));
});
test('unknown, malformed, nested, mismatched and ambiguous metadata fail closed', () => {
  for (const bad of [undefined, {}, [], meta(''), meta('foreign'), meta(B),
    { args: meta(A) }, { 'conversation id': A }, { 'conversationId!': A },
    { ...meta(A), 'vendor.example/conversationId': A }]) {
    const c = cache();
    c.delivered(env(A), bad, receipt('a'));
    assert.equal(c.replay(meta(A)), undefined);
  }
});
test('signed enrollment normalizes bounded ASCII terminal aliases but pins raw spelling', () => {
  for (const key of ['com.google.antigravity/conversation_id', 'conversation_id',
    'antigravity.conversationId', 'ConversationId', 'vendor/CONVERSATION-ID']) {
    const c = cache(), m = { [key]: A };
    c.delivered(env(A), m, receipt('a'));
    assert.deepEqual(c.replay(m), receipt('a'));
    const alternate = key === 'conversation_id' ? 'conversationId' : 'conversation_id';
    assert.equal(c.replay({ [alternate]: A }), undefined);
    assert.equal(c.replay({ ...m, [alternate]: A }), undefined);
    c.delivered(env(A), { ...m, [alternate]: A }, receipt('ambiguous'));
    assert.equal(c.replay(m), undefined);
  }
});
test('strict alias filtering rejects malformed namespaces and never descends', () => {
  for (const key of ['vendor//conversation_id', '.conversationId', 'vendor./conversationId',
    'vendor:conversationId', 'vendor/conversationId/', 'véndor/conversationId',
    `${'v'.repeat(193)}/conversationId`, 'vendor/other_conversation_id', 'conversationId.extra']) {
    const c = cache(), m = { [key]: A };
    c.delivered(env(A), m, receipt('a'));
    assert.equal(c.replay(m), undefined);
  }
  const c = cache();
  c.delivered(env(A), { vendor: { conversation_id: A } }, receipt('a'));
  assert.equal(c.replay(meta(A)), undefined);
});
test('exact namespaced key is pinned; inconsistent key or root poisons owner', () => {
  const c = cache(), m = { 'vendor.example/conversationId': A };
  c.delivered(env(A), m, receipt('a'));
  assert.deepEqual(c.replay(m), receipt('a'));
  assert.equal(c.replay(meta(A)), undefined);
  c.delivered(env(A), meta(A), receipt('changed'));
  assert.equal(c.replay(m), undefined);
  const d = cache();
  d.delivered(env(A), meta(A), receipt('a'));
  d.delivered(env(A, '/other'), meta(A), receipt('other'));
  assert.equal(d.replay(meta(A)), undefined);
});
test('foreign roots, eviction, byte limits, saturation and shutdown', () => {
  const c = cache({ maxEntries: 1 });
  c.delivered(env(A, '/foreign'), meta(A), receipt('foreign'));
  assert.equal(c.replay(meta(A)), undefined);
  c.delivered(env(A), meta(A), receipt('a'));
  c.delivered(env(B), meta(B), receipt('b'));
  assert.equal(c.replay(meta(A)), undefined);
  c.delivered(env(A), meta(A), receipt('fresh'));
  assert.deepEqual(c.replay(meta(A)), receipt('fresh'));
  c.clear();
  assert.equal(c.replay(meta(A)), undefined);
  const tiny = cache({ maxBytes: 1 });
  tiny.delivered(env(A), meta(A), receipt('a'));
  assert.equal(tiny.replay(meta(A)), undefined);
  const full = cache({ maxBindings: 1 });
  full.delivered(env(A), meta(A), receipt('a'));
  full.delivered(env(B), meta(B), receipt('b'));
  assert.equal(full.replay(meta(A)), undefined);
});
