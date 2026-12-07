import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { load, hook, issue, verify, tool } from '../verification/global-binding/binding.mjs';
import { stage } from '../verification/global-binding/stage.mjs';

test('synthetic child stdio A/B, overwrite, invalid, expiry, replay; NOT host evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'binding-check-test-'));
  let child;
  try {
    const s = stage(root), c = load(s.state);
    const env = { ...process.env, BINDING_CHECK_STATE: s.state };
    child = spawn(process.execPath, [join(s.plugin, 'cli.mjs'), 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const rpc = async (method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n');
      return JSON.parse((await lines.next()).value);
    };
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
    for (const label of ['A', 'B']) {
      const result = spawnSync(process.execPath, [join(s.plugin, 'cli.mjs'), 'hook'], {
        env, encoding: 'utf8', input: JSON.stringify({
          hookEventName: 'PreToolUse', workspacePaths: [s.projects[label]],
          toolCall: { name: tool, args: { stamp: 'forged' } },
        }),
      });
      assert.equal(result.status, 0);
      const stamp = JSON.parse(result.stdout).overwrite.stamp;
      assert.notEqual(stamp, 'forged');
      const call = await rpc('tools/call', { name: 'binding_check', arguments: { stamp } });
      assert.deepEqual(JSON.parse(call.result.content[0].text), { valid: true, label });
      assert.equal(JSON.stringify(call).includes(stamp), false);
      const replay = await rpc('tools/call', { name: 'binding_check', arguments: { stamp } });
      assert.deepEqual(JSON.parse(replay.result.content[0].text), { valid: false });
    }
    assert.equal(verify(c, 'forged'), false);
    assert.equal(verify(c, issue(c, [s.projects.A], 100), 15100), false);
    assert.equal(verify(c, issue(c, [s.projects.A], 100), 99), false);
    for (const workspacePaths of [[], Object.values(s.projects)]) {
      assert.equal(hook({ hookEventName: 'PreToolUse', workspacePaths, toolCall: { name: tool } }, c).overwrite.stamp, '');
    }
    assert.deepEqual(hook({ toolCall: { name: 'run_command' } }, c), { decision: 'allow' });
    assert.equal(hook({ hookEventName: 'PreToolUse', workspacePaths: [s.projects.A], toolCall: { name: tool } }, undefined).overwrite.stamp, '');
  } finally {
    if (child) { child.stdin.end(); await new Promise(resolve => child.once('close', resolve)); }
    rmSync(root, { recursive: true, force: true });
  }
});
