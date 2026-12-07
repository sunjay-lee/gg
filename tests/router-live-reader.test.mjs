import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createConversationRunRouter } from '../backend/conversation-run-router.mjs';
import { issueConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';

test('live history capability stays fresh, scoped, read-only and expires on close', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'router-live-reader-'));
  const root = join(dir, 'project'), stateDir = join(dir, 'state'), ledger = join(dir, 'ledger');
  for (const path of [root, stateDir, ledger]) mkdirSync(path, { mode: 0o700 });
  const codexBin = join(dir, 'fake.mjs');
  writeFileSync(codexBin, `#!${process.execPath}
import { createInterface } from 'node:readline';
const send = m => console.log(JSON.stringify(m));
createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') send({id:m.id,result:{}});
 if (m.method === 'config/read') send({id:m.id,result:{config:{}}});
 if (m.method === 'thread/start') send({id:m.id,result:{thread:{id:'fake'}}});
 if (m.method === 'turn/start') send({id:m.id,result:{}});
});
`, { mode: 0o700 });
  const toolNames = Object.fromEntries(['team_run', 'team_continue', 'team_status', 'team_history']
    .map(name => [name, `mcp_test_${name}`]));
  const config = { key: Buffer.alloc(32, 3), roots: [root], ledger, toolNames };
  const router = createConversationRunRouter({ dispatchConfig: config, stateDir, codexBin,
    allowedCodexBins: [codexBin] });
  t.after(async () => { await router.close(); rmSync(dir, { recursive: true, force: true }); });
  const signed = (conversationId, tool = 'team_history', args = {}) => {
    const context = { conversationId, workspacePaths: [root], toolName: toolNames[tool], args };
    return { ...context, args: { ...args, stamp: issueConversationToolDispatch(config, context) } };
  };
  let readA, readB, callbacks = 0;
  const context = signed('A');
  const initial = await router.dispatch(context, { onHistoryReader(read) { readA = read; callbacks++; } });
  assert.deepEqual(initial.structuredContent.tasks, []);
  assert.equal(readA.length, 0);
  for (const owner of ['C','D','E','F']) await router.dispatch(signed(owner));
  assert.deepEqual((await readA()).structuredContent.tasks,[]);
  await assert.rejects(router.dispatch(context, { onHistoryReader() { callbacks++; } }));
  await assert.rejects(router.dispatch({ ...signed('A'), conversationId: 'B' },
    { onHistoryReader() { callbacks++; } }));
  assert.equal(callbacks, 1);
  await router.dispatch(signed('B'), { onHistoryReader(read) { readB = read; } });
  const jobA = (await router.dispatch(signed('A', 'team_run',
    { role: 'explorer', goal: 'A private task', files: [] }),
  { onHistoryReader() { callbacks++; } })).structuredContent;
  const jobB = (await router.dispatch(signed('B', 'team_run',
    { role: 'explorer', goal: 'B private task', files: [] }))).structuredContent;
  await router.dispatch(signed('A', 'team_status', { job_id: jobA.id }),
    { onHistoryReader() { callbacks++; } });
  assert.equal(callbacks, 1);
  const fresh = await readA('team_run', { job_id: jobB.id, goal: 'injected' });
  assert.deepEqual(fresh.structuredContent.tasks.map(task => task.id), [jobA.id]);
  fresh.structuredContent.tasks.length = 0;
  assert.deepEqual((await readA()).structuredContent.tasks.map(task => task.id), [jobA.id]);
  assert.deepEqual((await readB()).structuredContent.tasks.map(task => task.id), [jobB.id]);
  const additional = await router.dispatch(signed('A','team_run',{role:'explorer',goal:'additional job',files:[]}));
  assert.equal(additional.structuredContent.status,'running');
  const refused=(await router.dispatch(signed('A','team_run',{role:'explorer',goal:'over capacity',files:[]}))).structuredContent;
  assert.equal(refused.dispatch,'job_capacity');
  assert.equal(refused.started,false);
  await router.close();
  await assert.rejects(readA(), /unavailable/);
  await assert.rejects(readB(), /unavailable/);
  await assert.rejects(router.dispatch(signed('A'), { onHistoryReader() { callbacks++; } }));
  assert.equal(callbacks, 1);
});
