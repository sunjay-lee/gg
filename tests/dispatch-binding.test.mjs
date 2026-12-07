import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { issueDispatch, consumeDispatch } from '../backend/dispatch-binding.mjs';

test('isolated dispatch binding core', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dispatch-binding-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = join(dir, 'a'), b = join(dir, 'b'), ledger = join(dir, 'ledger');
  for (const path of [a, b, ledger]) mkdirSync(path, { mode: 0o700 });
  const toolName = 'mcp_agent_team_team_run';
  const config = { key: randomBytes(32), roots: [a, b], ledger, toolName };
  const args = { goal: 'inspect', role: 'explorer', files: ['a.js'], auto_route: false };
  const issue = (workspace = a, input = args) => issueDispatch(config, { workspacePaths: [workspace], toolName, args: input }, 1000);
  const consume = (stamp, input = args, now = 1001) => consumeDispatch(config, { toolName, args: { ...input, stamp } }, now);
  const sa = issue(), sb = issue(b);
  assert.deepEqual(consume(sb), { root: b, args });
  assert.deepEqual(consume(sa), { root: a, args });
  assert.throws(() => consume(sa), /replay/);
  for (const change of [{ goal: 'different' }, { files: ['b.js'] }, { role: 'reviewer' }]) {
    const stamp = issue();
    assert.throws(() => consume(stamp, { ...args, ...change }), /mismatch/);
    assert.deepEqual(consume(stamp), { root: a, args });
  }
  assert.throws(() => issue(dir), /Unknown workspace/);
  for (const workspacePaths of [[], [a, b], [`${a}/../a`]]) {
    assert.throws(() => issueDispatch(config, { workspacePaths, toolName, args }, 1000));
  }
  assert.throws(() => consume(issue(), args, 31_000), /expired/);
  assert.deepEqual(consume(issue(), { files: ['a.js'], role: 'explorer', auto_route: false, goal: 'inspect' }), { root: a, args });
  for (const invalid of [
    { ...args, workspace: a }, { ...args, project: a }, { ...args, unknown: true },
    { ...args, files: [{ stamp: 'nested', path: 'a.js' }] },
    { ...args, goal: { stamp: 'nested' } }, { ...args, role: { stamp: 'nested' } },
  ]) {
    assert.throws(() => issue(a, invalid));
    assert.throws(() => consume(issue(), invalid));
  }
  for (const bad of [{ ...config, key: undefined }, { ...config, ledger: undefined }]) {
    assert.throws(() => issueDispatch(bad, { workspacePaths: [a], toolName, args }));
    assert.throws(() => consumeDispatch(bad, { toolName, args }));
  }
  chmodSync(ledger, 0o755);
  assert.throws(() => issue(), /Private ledger/);
  chmodSync(ledger, 0o700);
  assert.throws(() => consumeDispatch(config, { toolName: 'mcp_other_team_run', args: { ...args, stamp: issue() } }, 1001), /Wrong tool/);
  assert.throws(() => consume(issue(), args, 999), /expired/);
  const signed = issue();
  assert.throws(() => consumeDispatch({ ...config, key: randomBytes(32) },
    { toolName, args: { ...args, stamp: signed } }, 1001), /signature/);
  assert.deepEqual(consume(signed), { root: a, args });
  const token = issue();
  const child = `
    import { consumeDispatch } from ${JSON.stringify(new URL('../backend/dispatch-binding.mjs', import.meta.url).href)};
    const c = ${JSON.stringify({ ...config, key: undefined })};
    c.key = Buffer.from(${JSON.stringify(config.key.toString('hex'))}, 'hex');
    consumeDispatch(c, ${JSON.stringify({ toolName, args: { ...args, stamp: token } })}, 1001);
  `;
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', child]).status, 0);
  assert.throws(() => consume(token), /replay/);
  assert.notEqual(issue(), issue(), 'random nonce even for identical calls');
});
