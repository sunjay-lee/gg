import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectTeamHistory } from '../backend/team-history.mjs';
import { issueConversationToolDispatch, consumeConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';
import { createConversationRunRouter } from '../backend/conversation-run-router.mjs';

const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const panel = jobs => ({ preset: 'native', presets: [{ id: 'native', roles: [
  { id: 'orchestrator', label: 'Orchestrator', model: null },
] }], jobs });
test('history reads only own listed ids; empty scope has no latest/fake fallback', async () => {
  const calls = [];
  const read = async (name, args) => {
    calls.push([name, args]);
    return { structuredContent: panel([]) };
  };
  const a = await collectTeamHistory(read);
  const b = await collectTeamHistory(read);
  assert.deepEqual(a.structuredContent.tasks, []);
  assert.deepEqual(b.structuredContent.tasks, []);
  assert.equal(a.structuredContent.roles[0].model, null);
  assert.deepEqual(calls.map(c => c[0]), ['team_panel', 'team_panel']);
  assert.deepEqual(a.content, []);
});
test('an old preset keeps prior optional-role jobs visible as unavailable for new dispatch', async () => {
  const read = async name => ({structuredContent: name === 'team_panel' ? panel([{id}]) : {
    id, role:'designer', title:'Layout audit', status:'completed',
    retainedDialogue:{version:1,turns:[]}
  }});
  const result = (await collectTeamHistory(read)).structuredContent;
  assert.deepEqual(result.roles.find(role=>role.id==='designer'),{
    id:'designer',label:'Designer',source:'disabled',model:null
  });
  assert.equal(result.tasks[0].role,'designer');
});
test('typed retained history only, bounded escaped output, no logs or credentials', async () => {
  let calls = 0;
  const result = await collectTeamHistory(async name => {
    calls++;
    return { structuredContent: name === 'team_panel' ? panel([{ id }]) : {
      id, role: 'reviewer', title: 'Review', status: 'done', messages: ['PRIVATE RAW LOG'],
      retainedDialogue: { version: 1, turns: [{ sequence: 1, goal: { type: 'goal', text: 'Keep public RELAY_TOKEN and the real goal' },
        assistantReply: { type: 'assistant_reply', items: [{ text: '\u0001'.repeat(50000) },
          { text: 'api_key=credential' }] } }] },
    } };
  });
  const encoded = JSON.stringify(result);
  assert.equal(calls, 2);
  assert.ok(Buffer.byteLength(encoded) < 197000);
  assert.ok(!encoded.includes('PRIVATE RAW LOG'));
  assert.ok(!encoded.includes('api_key=credential'));
  assert.equal(result.structuredContent.truncated, true);
  assert.equal(result.structuredContent.tasks[0].turns[0].goal, 'Keep public RELAY_TOKEN and the real goal');
});
test('retained turn status follows running partial then completed full snapshots', async () => {
  const turn = { sequence: 1, status: 'running', goal: { type: 'goal', text: 'Review' },
    assistantReply: { type: 'assistant_reply', items: [{ text: 'partial' }] } };
  const read = async name => ({ structuredContent: name === 'team_panel' ? panel([{ id }])
    : { id, role: 'reviewer', title: 'Review', status: turn.status, requestedModel: 'gpt-selected',
      ...(turn.status === 'completed' ? { model: 'gpt-reported' } : {}),
      retainedDialogue: { version: 1, turns: [turn] } } });
  const first = (await collectTeamHistory(read)).structuredContent;
  turn.status = 'completed';
  turn.assistantReply.items[0].text = 'partial and complete';
  const second = (await collectTeamHistory(read)).structuredContent;
  assert.equal(first.tasks[0].requestedModel, 'gpt-selected');
  assert.equal(first.tasks[0].model, undefined);
  assert.equal(second.tasks[0].model, 'gpt-reported');
  assert.equal(first.tasks[0].id, second.tasks[0].id);
  assert.deepEqual(first.tasks[0].turns, [{ goal: 'Review', answers: ['partial'], status: 'running' }]);
  assert.deepEqual(second.tasks[0].turns, [{ goal: 'Review', answers: ['partial and complete'], status: 'completed' }]);
  assert.equal(first.truncated, false);
  assert.equal(second.truncated, false);
});
test('only supported retained statuses are projected; missing and unknown stay absent', async () => {
  const statuses = ['running', 'completed', 'failed', 'cancelled', undefined, 'unknown', 'completed'.repeat(10000)];
  const result = await collectTeamHistory(async name => ({ structuredContent: name === 'team_panel' ? panel([{ id }])
    : { id, role: 'reviewer', title: '', status: 'completed', retainedDialogue: { version: 1,
      turns: statuses.map((status, i) => ({ sequence: i + 1, status,
        goal: { type: 'goal', text: '' }, assistantReply: { type: 'assistant_reply', items: [] } })) } } }));
  const turns = result.structuredContent.tasks[0].turns;
  assert.deepEqual(turns.slice(0, 4).map(t => t.status), statuses.slice(0, 4));
  for (const turn of turns.slice(4)) assert.equal(Object.hasOwn(turn, 'status'), false);
  assert.equal(result.structuredContent.truncated, false);
});
test('status-bearing turns remain within task and bundle byte bounds', async () => {
  const jobs = Array.from({ length: 16 }, (_, i) => ({ id: `${i.toString(16).padStart(8, '0')}-aaaa-aaaa-aaaa-aaaaaaaaaaaa` }));
  const result = await collectTeamHistory(async (name, args) => ({ structuredContent: name === 'team_panel' ? panel(jobs)
    : { id: args.job_id, role: 'reviewer', title: '', status: 'running', retainedDialogue: { version: 1,
      turns: Array.from({ length: 40 }, (_, i) => ({ sequence: i + 1, status: 'running',
        goal: { type: 'goal', text: '\u0001'.repeat(10000) },
        assistantReply: { type: 'assistant_reply', items: [{ text: 'x'.repeat(10000) }] } })) } } }));
  const bundle = result.structuredContent;
  assert.equal(bundle.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(bundle)) <= 196608);
  assert.ok(bundle.tasks.length > 0);
  for (const task of bundle.tasks) {
    assert.ok(Buffer.byteLength(JSON.stringify(task)) <= 32768);
    assert.ok(task.turns.length > 0 && task.turns.length <= 32);
    assert.ok(task.turns.every(turn => turn.status === 'running'));
  }
});
test('real scoped children: A/B isolation, reopen, replay, zero model reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'history-real-'));
  const root = join(dir, 'project'), stateDir = join(dir, 'state'), ledger = join(dir, 'ledger');
  for (const path of [root, stateDir, ledger]) mkdirSync(path, { mode: 0o700 });
  const codexBin = join(dir, 'fake'), audit = join(dir, 'audit');
  writeFileSync(codexBin, `#!/bin/sh\necho called >> '${audit}'\nexit 1\n`, { mode: 0o700 });
  const toolNames = Object.fromEntries(['team_run', 'team_continue', 'team_status', 'team_history'].map(n => [n, `mcp_test_${n}`]));
  const dispatchConfig = { key: Buffer.alloc(32, 1), roots: [root], ledger, toolNames };
  let router;
  try {
    for (let n = 0; n < 2; n++) {
      router = createConversationRunRouter({ dispatchConfig, stateDir, codexBin, allowedCodexBins: [codexBin] });
      for (const conversationId of ['A', 'B']) {
        const context = { conversationId, workspacePaths: [root], toolName: toolNames.team_history, args: {} };
        context.args.stamp = issueConversationToolDispatch(dispatchConfig, context);
        const result = await router.dispatch(context);
        assert.deepEqual(result.structuredContent.tasks, []);
        assert.ok(result.structuredContent.roles.length > 0);
        assert.deepEqual(result.content, []);
        await assert.rejects(router.dispatch(context));
      }
      await router.close(); router = null;
    }
    assert.equal(existsSync(audit), false);
  } finally { if (router) await router.close(); rmSync(dir, { recursive: true, force: true }); }
});
test('legacy messages are not inferred as answers', async () => {
  const result = await collectTeamHistory(async name => ({ structuredContent: name === 'team_panel'
    ? panel([{ id }]) : { id, role: 'reviewer', title: '', status: 'done', messages: ['not history'] } }));
  assert.deepEqual(result.structuredContent.tasks[0].turns, []);
  assert.equal(result.structuredContent.tasks[0].truncated, true);
});
test('opt-in exact map, stamp-only arguments, scope and replay rejection', () => {
  const root = mkdtempSync(join(tmpdir(), 'history-routing-'));
  const ledger = join(root, 'ledger');
  mkdirSync(ledger, { mode: 0o700 });
  try {
    const old = { team_run: 'mcp_test_team_run', team_continue: 'mcp_test_team_continue', team_status: 'mcp_test_team_status' };
    const config = { key: Buffer.alloc(32, 1), roots: [root], ledger, toolNames: old };
    const context = { conversationId: 'A', workspacePaths: [root], toolName: 'mcp_test_team_history', args: {} };
    assert.throws(() => issueConversationToolDispatch(config, context));
    config.toolNames = { ...old, team_history: context.toolName };
    assert.throws(() => issueConversationToolDispatch(config, { ...context, args: { job_id: id } }));
    const stamp = issueConversationToolDispatch(config, context);
    const signed = { ...context, args: { stamp } };
    assert.throws(() => consumeConversationToolDispatch(config, { ...signed, conversationId: 'B' }));
    assert.equal(consumeConversationToolDispatch(config, signed).tool, 'team_history');
    assert.throws(() => consumeConversationToolDispatch(config, signed));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
