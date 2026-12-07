import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueDispatch, consumeDispatch } from '../backend/dispatch-binding.mjs';
import { issueConversationDispatch, consumeConversationDispatch } from '../backend/conversation-dispatch.mjs';

test('synthetic trusted conversation contexts are isolated and fail closed', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'conversation-dispatch-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'), other = join(dir, 'other'), ledger = join(dir, 'ledger');
  for (const path of [root, other, ledger]) mkdirSync(path, { mode: 0o700 });
  const toolName = 'mcp_agent_team_team_run';
  const config = { key: randomBytes(32), roots: [root, other], ledger, toolName };
  const args = { goal: 'inspect', role: 'explorer', files: ['a.js'], auto_route: false, title: 'Inspect' };
  const context = { workspacePaths: [root], conversationId: 'opaque:A', toolName, args };
  const issue = (overrides = {}) => issueConversationDispatch(config, { ...context, ...overrides }, 1000);
  const consume = (stamp, overrides = {}, now = 1001) => consumeConversationDispatch(config,
    { ...context, args: { ...args, stamp }, ...overrides }, now);
  const a = issue(), b = issue({ conversationId: 'opaque:B' });
  assert.throws(() => consume(a, { conversationId: 'opaque:B' }), /signature/);
  assert.throws(() => consume(b), /signature/);
  assert.deepEqual(consume(a), { root, args, conversationId: 'opaque:A' });
  assert.deepEqual(consume(b, { conversationId: 'opaque:B' }), { root, args, conversationId: 'opaque:B' });
  assert.throws(() => consume(a), /replay/);
  for (const conversationId of [undefined, null, '', 'a/b', 'a\nb', 'x'.repeat(129), 123]) {
    assert.throws(() => issue({ conversationId }), /conversation id/);
    assert.throws(() => consume(issue(), { conversationId }), /conversation id/);
  }
  for (const change of [
    { goal: 'changed' }, { role: 'reviewer' }, { files: ['b.js'] },
    { auto_route: true }, { title: 'Changed' },
    { conversationId: 'opaque:A' }, { workspacePaths: [root] },
  ]) {
    const stamp = issue();
    assert.throws(() => consume(stamp, { args: { ...args, ...change, stamp } }));
    assert.deepEqual(consume(stamp), { root, args, conversationId: 'opaque:A' });
  }
  assert.throws(() => issue({ args: { ...args, conversationId: 'opaque:A' } }), /Unknown/);
  for (const overrides of [
    { workspacePaths: [] }, { workspacePaths: [root, other] },
    { workspacePaths: [other] }, { toolName: 'mcp_other_team_run' },
  ]) assert.throws(() => consume(issue(), overrides));
  const old = issueDispatch(config, context, 1000);
  assert.throws(() => consume(old), /conversation-scoped/);
  assert.throws(() => consume(`conversation-v1:${old}`), /signature/);
  const scoped = issue();
  for (const stamp of [scoped, scoped.slice('conversation-v1:'.length)]) {
    assert.throws(() => consumeDispatch(config, { toolName, args: { ...args, stamp } }, 1001));
  }
  assert.deepEqual(consume(scoped), { root, args, conversationId: 'opaque:A' });
  assert.deepEqual(consumeDispatch(config, { toolName, args: { ...args, stamp: old } }, 1001), { root, args });
  assert.throws(() => consume(issue(), {}, 31_000), /expired/);
  assert.throws(() => consume(issue(), {}, 999), /expired/);
  const stamp = issue();
  assert.throws(() => consume(`${stamp.slice(0, -4)}AAAA`), /signature/);
  assert.deepEqual(consume(stamp), { root, args, conversationId: 'opaque:A' });
});
