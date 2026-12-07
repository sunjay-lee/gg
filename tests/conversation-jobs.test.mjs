import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { presetStore } from '../plugin/mcp/presets.mjs';

test('launcher-scoped jobs isolate same-project parents, reloads and legacy prototype', async t => {
  const dir = mkdtempSync(resolve(tmpdir(), 'conversation-jobs-'));
  const project = resolve(dir, 'project');
  mkdirSync(project);
  writeFileSync(resolve(project, 'README.md'), 'Safe README context');
  const fixture = resolve('tests/fake-codex.mjs');
  chmodSync(fixture, 0o755);
  function server(scope, codexBin = fixture) {
    const env = { ...process.env, AGENT_TEAM_PROJECT_ROOT: project, AGENT_TEAM_STATE_DIR: dir, CODEX_BIN: codexBin,
      AGENT_TEAM_BACKGROUND_SOCKET: resolve(dir, 'must-not-connect.sock') };
    delete env.AGENT_TEAM_CONVERSATION_ID;
    if (scope !== undefined) env.AGENT_TEAM_CONVERSATION_ID = scope;
    const child = spawn(process.execPath, ['plugin/mcp/server.mjs'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => child.kill());
    let next = 0;
    const pending = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg.result);
      pending.delete(msg.id);
    });
    return (name, args = {}) => new Promise(resolveResult => {
      const id = ++next;
      pending.set(id, resolveResult);
      child.stdin.write(JSON.stringify({ id, method: name === '__tools' ? 'tools/list' : 'tools/call', params: { name, arguments: args } }) + '\n');
    });
  }
  const a = server('private-parent-A'), b = server('private-parent-B'), legacy = server();
  for (const call of [a, b]) {
    assert.equal((await call('__tools')).tools.some(tool => tool.name.startsWith('team_background_')), false);
    for (const name of ['team_background_list', 'team_background_status', 'team_background_preview']) {
      const reply = await call(name, { job_id: randomUUID() });
      assert.equal(reply.isError, true);
      assert.match(reply.content[0].text, /unavailable in conversation-scoped mode/);
      assert.ok(!JSON.stringify(reply).includes('must-not-connect'));
    }
  }
  assert.equal((await legacy('__tools')).tools.some(tool => tool.name === 'team_background_list'), true);
  async function run(call, goal) {
    const reply = await call('team_run', { goal, role: 'explorer' });
    assert.equal(reply.isError, undefined);
    const job = reply.structuredContent;
    assert.ok(!JSON.stringify(reply).includes('private-parent-'));
    for (let i = 0; i < 100; i++) {
      const status = await call('team_status', { job_id: job.id });
      if (status.structuredContent?.status === 'completed') return status.structuredContent;
      await setTimeout(20);
    }
    assert.fail('mock job did not complete');
  }
  const ja = await run(a, 'SECRET_A'), jb = await run(b, 'SECRET_B'), jl = await run(legacy, 'LEGACY');
  assert.match(ja.conversationScope, /^[a-f0-9]{64}$/);
  assert.notEqual(ja.conversationScope, jb.conversationScope);
  assert.equal(jl.conversationScope, undefined);
  assert.equal(JSON.parse(readFileSync(resolve(dir, `${ja.id}.json`))).conversationScope, ja.conversationScope);
  for (const [call, own, foreign] of [[a, ja, [jb, jl]], [b, jb, [ja, jl]], [legacy, jl, [ja, jb]]]) {
    for (const tool of ['team_panel', 'team_open']) {
      const reply = await call(tool);
      assert.deepEqual(reply.structuredContent.jobs.map(j => j.id), [own.id]);
    }
    const missing = await call('team_status', { job_id: randomUUID() });
    for (const job of foreign) {
      for (const tool of ['team_status', 'team_open', 'team_continue']) {
        const reply = await call(tool, { job_id: job.id, ...(tool === 'team_continue' ? { goal: 'follow up', role: 'explorer' } : {}) });
        assert.deepEqual(reply, missing);
      }
    }
  }
  assert.equal((await a('team_run', { goal: 'x', role: 'explorer', conversationScope: jb.conversationScope })).isError, true);
  // A fresh process can read/continue only its launcher scope.
  // Browsing old replies and titles must work even when no Codex binary exists.
  const offline = server('private-parent-A', resolve(dir, 'no-codex-installed'));
  assert.deepEqual((await offline('team_open')).structuredContent.jobs.map(row => row.id), [ja.id]);
  const history = (await offline('team_status', { job_id: ja.id })).structuredContent;
  assert.ok(ja.currentAssistantMessages.length);
  assert.deepEqual(history.messages, ja.messages);
  assert.deepEqual(history.currentAssistantMessages, ja.currentAssistantMessages);
  assert.deepEqual(await offline('team_status', { job_id: jb.id }), await offline('team_status', { job_id: randomUUID() }));
  const reload = server('private-parent-A');
  assert.equal((await reload('team_status', { job_id: ja.id })).structuredContent.id, ja.id);
  assert.equal((await reload('team_continue', { job_id: ja.id, goal: 'follow up', role: 'explorer' })).isError, undefined);
  // Reads must consult disk, not a process-local job cache.
  const path = resolve(dir, `${jb.id}.json`);
  writeFileSync(path, JSON.stringify({ ...jb, conversationScope: ja.conversationScope }));
  assert.equal((await b('team_status', { job_id: jb.id })).isError, true);
  assert.equal((await b('team_continue', { job_id: jb.id, goal: 'no', role: 'explorer' })).isError, true);
  const bindings = (model, tier) => ({
    explorer: { provider: 'codex', model },
    reviewer: { provider: 'antigravity', tier },
    oracle: { provider: 'codex', model: null }
  });
  await legacy('team_save_preset', { preset: 'project', bindings: bindings(null, 'inherit') });
  assert.equal((await a('team_panel')).structuredContent.preset, 'project');
  assert.equal((await b('team_panel')).structuredContent.preset, 'project');
  await a('team_save_preset', { preset: 'private', bindings: bindings('model-a', 'flash') });
  await b('team_save_preset', { preset: 'private', bindings: bindings('model-b', 'pro') });
  for (const [call, model, tier] of [[a, 'model-a', 'flash'], [b, 'model-b', 'pro'], [server('private-parent-A'), 'model-a', 'flash']]) {
    const panel = (await call('team_panel')).structuredContent;
    assert.equal(panel.preset, 'private');
    const selected = panel.presets.find(p => p.id === 'private');
    assert.equal(selected.roles.find(r => r.id === 'explorer').model, model);
    assert.equal(selected.roles.find(r => r.id === 'reviewer').binding.tier, tier);
    const dispatch = (await call('team_run', { goal: 'native offline', role: 'reviewer' })).structuredContent;
    assert.equal(dispatch.binding.tier, tier);
    assert.equal(dispatch.started, false);
  }
  await a('team_set_preset', { preset: 'default' });
  assert.equal((await server('private-parent-A')('team_panel')).structuredContent.preset, 'default');
  assert.equal((await b('team_panel')).structuredContent.preset, 'private');
  assert.equal((await legacy('team_panel')).structuredContent.preset, 'project');
  assert.equal(JSON.parse(readFileSync(resolve(dir, `${ja.id}.json`))).requestedModel, null);
});

test('scoped preset snapshots inherit until overridden and never mutate project bindings', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'conversation-presets-'));
  const project = '/offline/project';
  const shared = presetStore(project, dir);
  const a = presetStore(project, dir, 'opaque-a');
  const b = presetStore(project, dir, 'opaque-b');
  shared.save({ preset: 'shared', models: { explorer: 'shared-model', reviewer: null } });
  assert.equal(a.binding('explorer').model, 'shared-model');
  a.set({ preset: 'shared' });
  shared.save({ preset: 'shared', models: { explorer: 'changed-model', reviewer: null } });
  assert.equal(a.binding('explorer').model, 'shared-model');
  assert.equal(b.binding('explorer').model, 'changed-model');
  assert.equal(presetStore(project, dir, 'opaque-a').binding('explorer').model, 'shared-model');
  assert.equal(shared.binding('explorer').model, 'changed-model');
});
