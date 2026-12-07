import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { issueConversationDispatch } from '../backend/conversation-dispatch.mjs';
import { createConversationRunRouter } from '../backend/conversation-run-router.mjs';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { issueConversationToolDispatch, consumeConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';

test('signed read/continue survives restart, pins original thread and isolates authenticated owners', { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'conversation-router-tools-'));
  const root = join(dir, 'project'), stateDir = join(dir, 'state'), ledger = join(dir, 'ledger'), codexHome = join(dir, 'login');
  for (const path of [root, stateDir, ledger, codexHome]) mkdirSync(path, { mode: 0o700 });
  const codexBin = join(dir, 'fake.mjs'), audit = join(dir, 'audit');
  writeFileSync(codexBin, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';
assert.equal(process.env.CODEX_HOME, ${JSON.stringify(codexHome)});
assert.notEqual(process.env.HOME, process.env.CODEX_HOME);
assert.equal(process.env.NODE_OPTIONS, undefined);
assert.equal(process.env.AGENT_TEAM_BACKGROUND_SOCKET, undefined);
const send=m=>console.log(JSON.stringify(m));
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize') send({id:m.id,result:{}});
 if(m.method==='config/read') send({id:m.id,result:{config:{}}});
 if(m.method==='thread/start'||m.method==='thread/resume'){
  assert.equal(m.params.model,'exact-model');
  if(m.method==='thread/resume') assert.equal(m.params.threadId,'original-thread');
  appendFileSync(${JSON.stringify(audit)},m.method+'\\n');
  send({id:m.id,result:{thread:{id:'original-thread'},model:'exact-model'}});
 }
 if(m.method==='turn/start'){
  send({id:m.id,result:{}});
  setTimeout(()=>send({method:'turn/completed',params:{turn:{status:'completed'}}}),100);
 }
});
`, { mode: 0o700 });
  const toolNames = Object.fromEntries(['team_run', 'team_status', 'team_continue','team_history'].map(k => [k, `mcp_local_${k}`]));
  const config = { key: Buffer.alloc(32, 7), roots: [root], ledger, toolNames };
  const options = { dispatchConfig: config, stateDir, codexBin, allowedCodexBins: [codexBin], codexHome, model: 'exact-model' };
  for (const override of [{ model: undefined }, { codexHome: 'relative' }, { codexHome: root + '/missing' }]) {
    assert.throws(() => createConversationRunRouter({ ...options, ...override }));
  }
  let router = createConversationRunRouter(options);
  t.after(async () => { await router.close(); rmSync(dir, { recursive: true, force: true }); });
  const signed = (conversationId, tool, args) => {
    const c = { workspacePaths: [root], conversationId, toolName: toolNames[tool], args };
    return { ...c, args: { ...args, stamp: issueConversationToolDispatch(config, c) } };
  };
  const first = signed('A', 'team_run', { goal: 'first', role: 'explorer', files: [] });
  const timing = { workspacePaths: [root], conversationId: 'A', toolName: toolNames.team_status,
    args: { job_id: '00000000-0000-0000-0000-000000000000' } };
  const timed = { ...timing, args: { ...timing.args, stamp: issueConversationToolDispatch(config, timing, 100000) } };
  assert.throws(() => consumeConversationToolDispatch(config, timed, 99999));
  assert.throws(() => consumeConversationToolDispatch(config, timed, 130000));
  for (const conversationId of [42, null, {}, ['A']]) {
    assert.throws(() => issueConversationToolDispatch(config, { ...timing, conversationId }));
  }
  for (const job_id of [42, null, {}, [timing.args.job_id]]) {
    assert.throws(() => issueConversationToolDispatch(config, { ...timing, args: { job_id } }));
  }
  const job = (await router.dispatch(first)).structuredContent;
  await assert.rejects(router.dispatch(first));
  const proof = signed('A', 'team_status', { job_id: job.id });
  await assert.rejects(router.dispatch({ ...proof, conversationId: 'B' }));
  await assert.rejects(router.dispatch({ ...proof, toolName: toolNames.team_continue }));
  await assert.rejects(router.dispatch({ ...proof, args: { ...proof.args, job_id: '00000000-0000-0000-0000-000000000000' } }));
  await assert.rejects(router.dispatch(signed('B', 'team_status', { job_id: job.id })));
  const wait = async () => {
    for (let i = 0; i < 100; i++) {
      const reply = await router.dispatch(signed('A', 'team_status', { job_id: job.id }));
      if (reply.structuredContent.status === 'completed') return reply.structuredContent;
      await delay(20);
    }
    assert.fail('completion deadline');
  };
  await wait();
  await router.close();
  router = createConversationRunRouter(options);
  assert.equal((await router.dispatch(proof)).structuredContent.id, job.id);
  await assert.rejects(router.dispatch(proof));
  await assert.rejects(router.dispatch(signed('B', 'team_continue', { job_id: job.id, goal: 'foreign', role: 'explorer', files: [] })));
  for(const owner of ['C','D','E','F','G']) await router.dispatch(signed(owner,'team_history',{}));
  const resumed = (await router.dispatch(signed('A', 'team_continue', { job_id: job.id, goal: 'second', role: 'explorer', files: [] }))).structuredContent;
  assert.equal(resumed.id, job.id);
  const final = await wait();
  assert.equal(final.threadId, 'original-thread');
  assert.equal(final.requestedModel, 'exact-model');
  assert.deepEqual(readFileSync(audit, 'utf8').trim().split('\n'), ['thread/start', 'thread/resume']);
  assert.throws(() => signed('A', 'team_status', { job_id: job.id, goal: 'inject' }));
  // The same authenticated launcher supports mixed presets without spawning Codex
  // for native roles, even though an explicit Codex model is configured.
  presetStore(root, stateDir).save({ preset: 'mixed', bindings: {
    explorer: { provider: 'antigravity', tier: 'flash' },
    reviewer: { provider: 'codex', model: 'exact-model' },
    oracle: { provider: 'antigravity', tier: 'pro' },
  } });
  for (const [role, tier] of [['explorer', 'flash'], ['oracle', 'pro']]) {
    const reply = await router.dispatch(signed('A', 'team_run', { goal: 'native', role, files: [] }));
    assert.equal(reply.structuredContent.started, false);
    assert.equal(reply.structuredContent.executor, 'antigravity');
    assert.equal(reply.structuredContent.binding.tier, tier);
  }
  assert.deepEqual(readFileSync(audit, 'utf8').trim().split('\n'), ['thread/start', 'thread/resume']);
  presetStore(root, stateDir).save({ preset: 'conflict', bindings: {
    explorer: { provider: 'codex', model: 'different-model' },
    reviewer: { provider: 'codex', model: null },
    oracle: { provider: 'codex', model: null },
  } });
  await assert.rejects(router.dispatch(signed('A', 'team_run', { goal: 'conflict', role: 'explorer', files: [] })));
});

test('signed runs persist after RPC, isolate owners, deny replay and reap on close', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'conversation-router-'));
  const root = join(dir, 'project'), stateDir = join(dir, 'state'), ledger = join(dir, 'ledger');
  for (const path of [root, stateDir, ledger]) mkdirSync(path, { mode: 0o700 });
  const codexBin = join(dir, 'fake.mjs');
  writeFileSync(codexBin, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync } from 'node:fs';
appendFileSync(${JSON.stringify(join(dir, 'pids'))}, process.pid + '\\n');
const send = m => console.log(JSON.stringify(m));
createInterface({input:process.stdin}).on('line', line => {
 const m=JSON.parse(line);
 if(m.method==='initialize') send({id:m.id,result:{}});
 if(m.method==='config/read') send({id:m.id,result:{config:{}}});
 if(m.method==='thread/start') send({id:m.id,result:{thread:{id:'fake'}}});
 if(m.method==='turn/start') {
  send({id:m.id,result:{}});
  if (!m.params.input[0].text.startsWith('hold')) {
   const poll=setInterval(()=>{
     if (!existsSync(${JSON.stringify(join(dir, 'release'))})) return;
     clearInterval(poll); send({method:'turn/completed',params:{turn:{status:'completed'}}});
   },20);
  }
 }
});
`, { mode: 0o700 });
  const config = { key: Buffer.alloc(32, 4), roots: [realpathSync(root)], ledger, toolName: 'mcp_local_team_run' };
  const router = createConversationRunRouter({ dispatchConfig: config, stateDir, codexBin,
    allowedCodexBins: [codexBin] });
  t.after(async () => { await router.close(); rmSync(dir, { recursive: true, force: true }); });
  function signed(conversationId, goal = 'work') {
    const context = { workspacePaths: [root], conversationId, toolName: config.toolName,
      args: { role: 'explorer', goal, files: [] } };
    context.args.stamp = issueConversationDispatch(config, context);
    return context;
  }
  const a = signed('A');
  await assert.rejects(router.dispatch({ ...a, conversationId: 'B' }), /unavailable/);
  await assert.rejects(router.dispatch({ ...a, args: { ...a.args, goal: 'tamper' } }));
  await assert.rejects(router.dispatch({ ...a, toolName: 'team_status' }));
  await assert.rejects(router.dispatch({ ...a, args: { role: 'explorer', goal: 'unsigned' } }));
  const first = await router.dispatch(a);
  assert.equal(first.structuredContent.status, 'running');
  await assert.rejects(router.dispatch(a));
  const [b] = await Promise.all(['B','C','D'].map(owner => router.dispatch(signed(owner))));
  await assert.rejects(router.dispatch(signed('E')), /4 个对话进程/);
  writeFileSync(join(dir,'release'),'ok');
  const records = () => readdirSync(stateDir).filter(n => /^[a-f0-9-]{36}\.json$/.test(n))
    .map(n => JSON.parse(readFileSync(join(stateDir, n), 'utf8')));
  for (let i = 0; i < 100 && records().filter(j => j.status === 'completed').length < 4; i++) await delay(20);
  const jobs = records();
  assert.equal(jobs.length, 4);
  assert.ok(jobs.every(j => j.status === 'completed'));
  assert.notEqual(jobs.find(j => j.id === first.structuredContent.id).conversationScope,
    jobs.find(j => j.id === b.structuredContent.id).conversationScope);
  // A second RPC uses the existing owner directory and child.
  await router.dispatch(signed('A', 'hold'));
  assert.equal(readdirSync(stateDir).filter(n => /^[a-f0-9]{64}$/.test(n)).length, 4);
  for (let i = 0; i < 100 && readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').length < 5; i++) await delay(10);
  const pids = readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').map(Number);
  await router.close();
  await assert.rejects(router.dispatch(signed('A')));
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('signed parents inherit shared project native preset and preserve Chinese text', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'conversation-router-native-'));
  const root = join(dir, 'project'), stateDir = join(dir, 'state'), ledger = join(dir, 'ledger');
  for (const path of [root, stateDir, ledger]) mkdirSync(path, { mode: 0o700 });
  presetStore(root, stateDir).save({ preset: 'shared', bindings: {
    explorer: { provider: 'codex', model: null },
    reviewer: { provider: 'antigravity', tier: 'flash' },
    oracle: { provider: 'codex', model: null },
  } });
  const codexBin = realpathSync(process.execPath);
  const config = { key: Buffer.alloc(32, 5), roots: [root], ledger, toolName: 'mcp_local_team_run' };
  const router = createConversationRunRouter({ dispatchConfig: config, stateDir, codexBin,
    allowedCodexBins: [codexBin] });
  t.after(async () => { await router.close(); rmSync(dir, { recursive: true, force: true }); });
  // Large multibyte task spans stdout chunks; no replacement characters may appear.
  const goal = '请审查项目。'.repeat(2000);
  for (const conversationId of ['parent-A', 'parent-B']) {
    const context = { workspacePaths: [root], conversationId, toolName: config.toolName,
      args: { role: 'reviewer', goal, files: [] } };
    context.args.stamp = issueConversationDispatch(config, context);
    const result = (await router.dispatch(context)).structuredContent;
    assert.equal(result.started, false);
    assert.equal(result.binding.tier, 'flash');
    assert.equal(result.preset, 'shared');
    assert.equal(result.task, goal);
  }
});
