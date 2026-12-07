import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { stage } from '../verification/conversation-check/stage.mjs';
import { validateEvidence } from '../verification/conversation-check/runtime.mjs';

test('staged no-content A,A,B acceptance, denial, replay, strict evidence', () => {
  const s = stage();
  const cli = join(s.package, 'cli.mjs');
  const run = (mode, input, target = cli) => {
    const r = spawnSync(process.execPath, [target, mode], {
      env: { ...process.env, CONVERSATION_CHECK_STATE: s.state },
      input, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim().split('\n').map(x => JSON.parse(x));
  };
  const hook = (id, args = {}, extra = {}) => run('hook', JSON.stringify({
    hookEventName: 'PreToolUse', workspacePaths: [s.project], conversationId: id,
    toolCall: { name: s.tool, args }, ...extra,
  }))[0];
  const call = stamp => ({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'team_run', arguments: { stamp, toolSummary: 'Synthetic check' } } });
  const stamps = ['synthetic:A', 'synthetic:A', 'synthetic:B'].map(id => {
    const h = hook(id, { toolSummary: 'Synthetic check' });
    assert.equal(h.decision, 'allow');
    return h.overwrite.stamp;
  });
  const outputs = run('mcp', [...stamps.map(call), call(stamps[0]), call('invalid')]
    .map(x => JSON.stringify(x)).join('\n') + '\n');
  const reports = outputs.slice(0, 3).map(x => x.result.structuredContent);
  for (const r of reports) assert.deepEqual(Object.keys(r).sort(), ['tag', 'valid']);
  assert.equal(reports[0].tag, reports[1].tag);
  assert.notEqual(reports[0].tag, reports[2].tag);
  assert.ok(outputs[3].error);
  assert.ok(outputs[4].error);
  for (const id of [undefined, '', 'unsafe/id']) assert.equal(hook(id).decision, 'deny');
  assert.equal(hook('synthetic:A', { conversationId: 'synthetic:B' }).decision, 'deny');
  assert.equal(hook('synthetic:A', {}, { workspacePaths: [] }).decision, 'deny');
  const text = readFileSync(join(s.state, 'evidence.jsonl'), 'utf8');
  assert.equal(validateEvidence(text).length, 3);
  assert.ok(!text.includes('synthetic:'));
  for (const stamp of stamps) assert.ok(!text.includes(stamp));
  for (const invalid of [text.trimEnd(), '{"count":1,"valid":true,"tag":"raw-id"}\n',
    JSON.stringify({ count: 2, valid: true, tag: reports[0].tag }) + '\n',
    JSON.stringify({ count: 1, valid: true, tag: reports[0].tag, conversationId: 'secret' }) + '\n']) {
    assert.throws(() => validateEvidence(invalid));
  }
  assert.deepEqual(run('validate', '')[0], { valid: true, count: 3 });
  assert.deepEqual(run('validate', '', new URL('../verification/conversation-check/cli.mjs', import.meta.url).pathname)[0],
    { valid: true, count: 3 });
  const schema = run('mcp', JSON.stringify({ id: 2, method: 'tools/list' }) + '\n')[0].result.tools[0].inputSchema;
  assert.ok(!('toolSummary' in schema.properties));
  for (const path of [s.base, s.package, s.state, s.project, join(s.state, 'ledger'),
    join(s.state, 'config.json'), join(s.state, 'evidence.jsonl')]) {
    assert.equal(lstatSync(path).mode & 0o077, 0);
  }
  assert.equal(readFileSync(join(s.package, 'hooks.json'), 'utf8').includes('^' + s.tool + '$'), true);
});
