import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, linkSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';

test('typed retained dialogue survives reload, isolates owners and bounds UTF8', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'retained-dialogue-'));
  const project = resolve(dir, 'project');
  mkdirSync(project);
  const fake = resolve(dir, 'codex');
  writeFileSync(fake, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = x => console.log(JSON.stringify(x));
createInterface({input:process.stdin}).on('line', line => {
 const m=JSON.parse(line);
 if(m.method==='initialize') send({id:m.id,result:{}});
 if(m.method==='config/read') send({id:m.id,result:{config:{}}});
 if(m.method==='thread/start'||m.method==='thread/resume') send({id:m.id,result:{thread:{id:'persistent'}}});
 if(m.method==='turn/start') {
  send({id:m.id,result:{}});
  const text=m.params.input[0].text.startsWith('escaped')?'\\u0001'.repeat(32000)+'🙂'.repeat(8000):m.params.input[0].text.startsWith('large')?'🙂'.repeat(20000):m.params.input[0].text.split('\\n')[0];
  send({method:'item/agentMessage/delta',params:{itemId:'same',delta:'partial'}});
  send({method:'item/completed',params:{item:{type:'agentMessage',id:'same',text}}});
  send({method:'turn/completed',params:{turn:{status:'completed'}}});
 }
});`, { mode: 0o700 });
  function launch(scope = 'owner', root = project, reader = '1') {
    const child = spawn(process.execPath, ['plugin/mcp/server.mjs'], {
      env: { ...process.env, CODEX_BIN: fake, AGENT_TEAM_PROJECT_ROOT: root,
        AGENT_TEAM_STATE_DIR: dir, AGENT_TEAM_CONVERSATION_ID: scope === null ? undefined : scope,
        AGENT_TEAM_HISTORY_READER: reader },
      stdio: ['pipe', 'pipe', 'inherit']
    });
    t.after(() => child.kill());
    let id = 0;
    const pending = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
      const m = JSON.parse(line); pending.get(m.id)?.(m.result); pending.delete(m.id);
    });
    return { child, call: (name, args) => new Promise(done => {
      pending.set(++id, done);
      child.stdin.write(JSON.stringify({ id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    }) };
  }
  let server = launch();
  const first = (await server.call('team_run', { role: 'explorer', goal: 'first', files: [] })).structuredContent;
  async function complete() {
    for (let n = 0; n < 200; n++) {
      const result = await server.call('team_status', { job_id: first.id });
      if (result.structuredContent?.status !== 'running') return result.structuredContent;
      await setTimeout(10);
    }
    assert.fail('completion timeout');
  }
  const one = await complete();
  const history = await server.call('team_history_status', { job_id: first.id });
  assert.deepEqual(history.content, []);
  assert.deepEqual(Object.keys(history.structuredContent).sort(),
    ['id', 'role', 'title', 'status', 'retainedDialogue'].sort());
  assert.equal((await server.call('team_history_status', { job_id: first.id, extra: true })).isError, true);
  assert.equal((await launch('owner', project, '').call('team_history_status', { job_id: first.id })).isError, true);
  assert.equal((await launch(null).call('team_history_status', { job_id: first.id })).isError, true);
  const prior = structuredClone(one.retainedDialogue.turns[0]);
  assert.equal(prior.goal.text, 'first');
  assert.deepEqual(prior.assistantReply.items, [{ id: 'same', text: 'first', truncated: false }]);
  server.child.kill();
  server = launch();
  await server.call('team_continue', { job_id: first.id, role: 'explorer', goal: 'second', files: [] });
  const two = await complete();
  assert.deepEqual(two.retainedDialogue.turns[0], prior);
  assert.equal(two.retainedDialogue.turns[1].assistantReply.items[0].text, 'second');
  assert.deepEqual(two.currentAssistantMessages, ['second']);
  for (const foreign of [launch('other'), launch('owner', dir)]) {
    assert.equal((await foreign.call('team_history_status', { job_id: first.id })).isError, true);
    assert.equal((await foreign.call('team_status', { job_id: first.id })).isError, true);
    assert.equal((await foreign.call('team_continue', { job_id: first.id, role: 'explorer', goal: 'foreign' })).isError, true);
  }
  await server.call('team_continue', { job_id: first.id, role: 'explorer',
    goal: 'escaped' + '\u0001'.repeat(12000) + '🙂'.repeat(500), files: [] });
  const escaped = await complete();
  assert.ok(Buffer.byteLength(JSON.stringify(escaped.retainedDialogue)) <= 131072);
  assert.equal(escaped.retainedDialogue.turns.at(-1).assistantReply.truncated, true);
  for (let n = 0; n < 6; n++) {
    await server.call('team_continue', { job_id: first.id, role: 'explorer', goal: `large${'🙂'.repeat(7000)}`, files: [] });
    const large = await complete();
    assert.ok(Buffer.byteLength(JSON.stringify(large.retainedDialogue)) <= 131072);
    const turn = large.retainedDialogue.turns.at(-1);
    assert.equal(turn.goal.truncated, true);
    assert.equal(turn.assistantReply.truncated, true);
    assert.ok(Buffer.byteLength(turn.goal.text) <= 16000);
    assert.ok(Buffer.byteLength(turn.assistantReply.items[0].text) <= 32000);
    assert.ok(!JSON.stringify(turn).includes('�'));
  }
  const path = resolve(dir, first.id + '.json');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(stored.retainedDialogue.truncated, true);
  delete stored.retainedDialogue;
  stored.messages = ['invented old assistant answer'.repeat(20000)];
  writeFileSync(path, JSON.stringify(stored));
  const legacyHistory = await server.call('team_history_status', { job_id: first.id });
  assert.equal(legacyHistory.structuredContent.retainedDialogue.legacyHistoryMissing, true);
  assert.ok(Buffer.byteLength(JSON.stringify(legacyHistory)) < 200 * 1024);
  assert.ok(!JSON.stringify(legacyHistory).includes('invented'));
  // A valid-looking same-owner record must not authorize linked storage.
  for (const [index, makeLink] of [symlinkSync, linkSync].entries()) {
    const id = `00000000-0000-4000-8000-00000000000${index}`;
    const source = resolve(dir, `linked-source-${index}`);
    writeFileSync(source, JSON.stringify({ ...stored, id }));
    makeLink(source, resolve(dir, `${id}.json`));
    for (const reader of [server, launch('foreign')]) {
      const result = await reader.call('team_history_status', { job_id: id });
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, 'Job not available');
    }
    const listed = await server.call('team_panel', {});
    assert.equal(listed.structuredContent.jobs.some(job => job.id === id), false);
  }
  await server.call('team_continue', { job_id: first.id, role: 'explorer', goal: 'legacy followup', files: [] });
  const legacy = await complete();
  assert.equal(legacy.retainedDialogue.legacyHistoryMissing, true);
  assert.equal(legacy.retainedDialogue.turns.length, 1);
  assert.ok(!JSON.stringify(legacy.retainedDialogue).includes('invented'));
  const panel = await server.call('team_panel', {});
  assert.ok(!JSON.stringify(panel).includes('retainedDialogue'));
});
