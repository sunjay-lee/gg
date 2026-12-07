import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stage } from '../verification/conversation-workflow/stage.mjs';

test('one staged offline A/B workflow: trusted hooks, delayed jobs, strict ownership and cleanup', { timeout: 15_000 }, async t => {
  const s = stage(), cli = join(s.package, 'cli.mjs');
  const env = { ...process.env, CONVERSATION_WORKFLOW_STATE: s.state };
  const child = spawn(process.execPath, [cli, 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.on('exit', resolve));
  t.after(async () => { child.stdin.end(); await exited; });
  let next = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line); pending.get(m.id)?.(m); pending.delete(m.id);
  });
  const rpc = (method, params) => new Promise(resolve => {
    const id = ++next; pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  const tools = (await rpc('tools/list')).result.tools;
  assert.deepEqual(tools.map(x => x.name), ['team_run']);
  assert.deepEqual(tools[0].inputSchema, {
    type: 'object', additionalProperties: false, required: ['title'],
    properties: { title: { type: 'string', enum: ['Acceptance A', 'Acceptance B'] },
      stamp: { type: 'string' } },
  });
  const receipts = [];
  for (const [index, title] of ['Acceptance A', 'Acceptance B'].entries()) {
    const args = { title, toolSummary: 'Synthetic acceptance' };
    for (const field of [{ goal: 'injected' }, { role: 'explorer' }, { files: [] }]) {
      const rejected = JSON.parse(execFileSync(process.execPath, [cli, 'hook'], { env,
        input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: s.tool, args: { ...args, ...field } },
          workspacePaths: [s.project], conversationId: `private-main-${index}` }) }));
      assert.equal(rejected.decision, 'deny');
      assert.ok((await rpc('tools/call', { name: 'team_run', arguments: { ...args, ...field } })).error);
    }
    const hook = JSON.parse(execFileSync(process.execPath, [cli, 'hook'], { env,
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: s.tool, args },
        workspacePaths: [s.project], conversationId: `private-main-${index}` }) }));
    assert.equal(hook.decision, 'allow');
    const signed = { ...args, ...hook.overwrite };
    for (const field of [{ goal: 'injected' }, { role: 'explorer' }, { files: [] }]) {
      assert.ok((await rpc('tools/call', { name: 'team_run', arguments: { ...signed, ...field } })).error);
    }
    const result = await rpc('tools/call', { name: 'team_run', arguments: signed });
    assert.equal(result.error, undefined);
    const receipt = result.result.structuredContent;
    assert.deepEqual(Object.keys(receipt).sort(), ['id', 'title']);
    receipts.push(receipt);
    const job = JSON.parse(readFileSync(join(s.state, 'jobs', `${receipt.id}.json`)));
    assert.equal(job.status, 'running');
    assert.equal(job.goal, 'Complete the deterministic synthetic acceptance task.');
    assert.equal(job.role, 'explorer');
    assert.ok((await rpc('tools/call', { name: 'team_run', arguments: signed })).error);
    assert.ok((await rpc('tools/call', { name: 'team_status', arguments: { job_id: receipt.id } })).error);
  }
  const validate = () => execFileSync(process.execPath, [cli, 'validate'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let validation;
  for (let i = 0; i < 100; i++) {
    try { validation = JSON.parse(validate()); break; } catch { await delay(20); }
  }
  assert.deepEqual(validation, { valid: true, completed: 2, distinctOwners: 2 });
  const evidence = readFileSync(join(s.state, 'evidence.jsonl'), 'utf8');
  assert.ok(!evidence.includes('private-main-'));
  assert.ok(!evidence.includes('token'));
  assert.ok(!evidence.includes('deterministic'));
  child.stdin.end();
  assert.equal(await exited, 0, stderr);
  execFileSync(process.execPath, [cli, 'cleanup-secret'], { env });
  assert.equal(existsSync(join(s.state, 'config.json')), false);
  console.log(`staged acceptance validated: ${s.base}`);
});
