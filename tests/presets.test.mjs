import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

test('stdio named model presets bind dispatch/resume, persist and isolate projects', { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'model-presets-'));
  const project = resolve(dir, 'project'), other = resolve(dir, 'other'), state = resolve(dir, 'state');
  for (const path of [project, other, state]) mkdirSync(path);
  const fake = resolve(dir, 'codex'), log = resolve(dir, 'requests');
  writeFileSync(fake, `#!/usr/bin/env node
const {createInterface}=require('node:readline');
const {appendFileSync}=require('node:fs');
const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.id===undefined)return;
 appendFileSync(process.env.PRESET_TEST_LOG,JSON.stringify(m)+'\\n');
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='config/read')send({id:m.id,result:{config:{}}});
 if(m.method==='thread/start'||m.method==='thread/resume')
   send({id:m.id,result:{thread:{id:m.params.threadId||'fake-thread'},model:m.params.model==='mismatch'?'other':m.params.model||'adapter-actual'}});
 if(m.method==='turn/start'){send({id:m.id,result:{}});send({method:'turn/completed',params:{turn:{status:'completed'}}});}
});
`);
  chmodSync(fake, 0o700);
  const clients = [];
  t.after(async () => { await Promise.all(clients.map(c => c.stop())); rmSync(dir, { recursive: true, force: true }); });
  function client(root) {
    const env = { ...process.env, AGENT_TEAM_PROJECT_ROOT: root, AGENT_TEAM_STATE_DIR: state, CODEX_BIN: fake, PRESET_TEST_LOG: log };
    delete env.AGENT_TEAM_CODEX_MODEL;
    const child = spawn(process.execPath, ['plugin/mcp/server.mjs'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.resume();
    let seq = 0; const pending = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
      const m = JSON.parse(line); pending.get(m.id)?.(m.result); pending.delete(m.id);
    });
    const c = {
      call: (name, args = {}) => new Promise(resolve => {
        const id = ++seq; pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      }),
      stop: () => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(resolve => {
        child.once('exit', resolve); child.stdin.end();
      })
    };
    clients.push(c); return c;
  }
  const a = client(project);
  const panel = async c => (await c.call('team_panel')).structuredContent;
  assert.equal((await panel(a)).preset, 'default');
  assert.deepEqual((await panel(a)).presets[0].roles.map(r => [r.id, r.model]),
    [['orchestrator', null], ['explorer', null], ['reviewer', null], ['oracle', null]]);
  for (const args of [null, {}, { preset: '__proto__', models: { explorer: null, reviewer: null } },
    { preset: 'bad', models: { explorer: 'secret key', reviewer: null } },
    { preset: 'bad', models: { explorer: 'x'.repeat(129), reviewer: null } },
    { preset: 'bad', models: { explorer: null } },
    { preset: 'bad', models: { explorer: null, reviewer: null, apiKey: 'secret' } },
    JSON.parse('{"preset":"bad","models":{"explorer":null,"reviewer":null},"__proto__":{}}')])
    assert.equal((await a.call('team_save_preset', args)).isError, true);
  const off = { provider: 'disabled' };
  const single = { explorer: { provider: 'antigravity', tier: 'flash' }, reviewer: off, oracle: off };
  await a.call('team_save_preset', { preset: 'Only Explorer', bindings: single });
  const disabled = (await a.call('team_run', { role: 'reviewer', goal: 'check' })).structuredContent;
  assert.equal(disabled.dispatch, 'role_disabled');
  assert.equal(disabled.started, false);
  assert.match(disabled.instructions, /Enabled roles: explorer$/);
  assert.deepEqual((await panel(a)).jobs, []);
  assert.equal((await a.call('team_run', { role: 'explorer', goal: 'check' })).structuredContent.dispatch, 'host_required');
  const models = { explorer: 'model-explorer', reviewer: 'model-reviewer' };
  assert.equal((await a.call('team_save_preset', { preset: 'default', models })).isError, true);
  assert.equal((await a.call('team_save_preset', { preset: '快速审查', models })).structuredContent.preset, '快速审查');
  for (const preset of [' 前导', '尾部 ', '内\t部', '内\n部', '字'.repeat(49), 'constructor', 'prototype'])
    assert.equal((await a.call('team_save_preset', { preset, models })).isError, true);
  assert.equal((await a.call('team_save_preset', { preset: 'work', models })).structuredContent.preset, 'work');
  const waitJob = async (c, id) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const job = (await c.call('team_status', { job_id: id })).structuredContent;
      if (job.status !== 'running') return job;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail('completion barrier');
  };
  const ids = {};
  for (const role of ['explorer', 'reviewer']) {
    const result = await a.call('team_run', { role, goal: ' short\n title ', title: 'short title', files: [] });
    assert.notEqual(result.isError, true); ids[role] = result.structuredContent.id;
    const job = await waitJob(a, ids[role]);
    assert.equal(job.status, 'completed'); assert.equal(job.requestedModel, models[role]); assert.equal(job.model, models[role]);
  }
  assert.equal((await panel(a)).jobs[0].summary, 'short title');
  await a.call('team_save_preset', { preset: 'changed', models: { explorer: 'new-model', reviewer: null } });
  const resumed = await a.call('team_continue', { job_id: ids.explorer, role: 'explorer', goal: 'follow', files: [] });
  assert.notEqual(resumed.isError, true);
  assert.equal((await waitJob(a, ids.explorer)).model, 'model-explorer');
  const requests = () => readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(requests().filter(m => m.method === 'thread/start').map(m => m.params.model), ['model-explorer', 'model-reviewer']);
  assert.equal(requests().find(m => m.method === 'thread/resume').params.model, 'model-explorer');
  await a.stop();
  const b = client(project), isolated = client(other);
  assert.equal((await panel(b)).preset, 'changed');
  assert.equal((await panel(isolated)).preset, 'default');
  assert.deepEqual((await panel(b)).jobs.map(job => job.id).sort(), Object.values(ids).sort());
  assert.ok((await panel(b)).jobs.every(job => job.title === 'short title'));
  assert.deepEqual((await panel(isolated)).jobs, []);
  await b.call('team_save_preset', { preset: 'wrong', models: { explorer: 'mismatch', reviewer: null } });
  const before = requests().filter(m => m.method === 'turn/start').length;
  const bad = await b.call('team_run', { role: 'explorer', goal: 'no fallback', files: [] });
  const failed = await waitJob(b, bad.structuredContent.id);
  assert.equal(failed.status, 'failed'); assert.equal(failed.requestedModel, 'mismatch'); assert.equal(failed.model, 'other');
  assert.equal(requests().filter(m => m.method === 'turn/start').length, before);
  assert.equal((await b.call('team_set_preset', { preset: 'missing' })).isError, true);
  await b.call('team_set_preset', { preset: 'default' });
  const defaultRun = await b.call('team_run', { role: 'reviewer', goal: 'default', files: [] });
  const defaultJob = await waitJob(b, defaultRun.structuredContent.id);
  assert.equal(defaultJob.requestedModel, null); assert.equal(defaultJob.model, 'adapter-actual');
  const nativeBindings = Object.fromEntries(['explorer', 'reviewer', 'oracle'].map((role, i) =>
    [role, { provider: 'antigravity', tier: ['inherit', 'flash', 'pro'][i] }]));
  assert.notEqual((await b.call('team_save_preset', { preset: 'native', bindings: nativeBindings })).isError, true);
  const nativePanel = await panel(b);
  assert.deepEqual(nativePanel.presets.find(p => p.id === 'native').roles.slice(1).map(r => r.binding), Object.values(nativeBindings));
  const requestCount = requests().length, jobCount = nativePanel.jobs.length;
  for (const role of ['explorer', 'reviewer', 'oracle']) {
    const native = (await b.call('team_run', { role, goal: 'native task', files: [] })).structuredContent;
    assert.equal(native.started, false);
    assert.equal(native.dispatch, 'host_required');
    assert.equal(native.agent, `gg-${role}-${nativeBindings[role].tier}`);
    assert.equal(native.tool, 'invoke_subagent');
    assert.equal(native.id, undefined);
  }
  assert.equal(requests().length, requestCount);
  assert.equal((await panel(b)).jobs.length, jobCount);
  assert.equal((await b.call('team_run', { role: 'fixer', goal: 'no write role', files: [] })).structuredContent.dispatch, 'role_disabled');
  for (const bindings of [
    { ...nativeBindings, oracle: { provider: 'antigravity', tier: 'ultra' } },
    { ...nativeBindings, explorer: { provider: 'antigravity', tier: 'pro', model: 'gpt' } },
    { ...nativeBindings, observer: { provider: 'codex', model: 'text-only' } },
    { ...nativeBindings, fixer: { provider: 'antigravity', tier: 'pro' } },
    { ...nativeBindings, reviewer: { provider: 'other', model: null } }
  ]) assert.equal((await b.call('team_save_preset', { preset: 'invalid', bindings })).isError, true);
  const defaultResume = await b.call('team_continue', { job_id: defaultJob.id, role: 'reviewer', goal: 'keep actual model', files: [] });
  assert.notEqual(defaultResume.isError, true);
  const resumedDefault = await waitJob(b, defaultJob.id);
  assert.equal(resumedDefault.status, 'completed');
  assert.equal(resumedDefault.requestedModel, 'adapter-actual');
  assert.equal(resumedDefault.model, 'adapter-actual');
  assert.equal(requests().filter(m => m.method === 'thread/resume').at(-1).params.model, 'adapter-actual');
  await b.call('team_save_preset', { preset: 'native', bindings: {
    ...nativeBindings, oracle: { provider: 'codex', model: 'oracle-exact' }
  } });
  const oracle = await b.call('team_run', { role: 'oracle', goal: 'read only advice', files: [] });
  assert.equal((await waitJob(b, oracle.structuredContent.id)).model, 'oracle-exact');
  const oracleRequest = requests().filter(m => m.method === 'thread/start').at(-1);
  assert.equal(oracleRequest.params.sandbox, 'read-only');
  assert.equal(oracleRequest.params.model, 'oracle-exact');
  assert.match(oracleRequest.params.developerInstructions, /read-only oracle/);
  const extended = { ...nativeBindings, designer: { provider: 'codex', model: 'design-exact' },
    observer: { provider: 'antigravity', tier: 'pro' } };
  await b.call('team_save_preset', { preset: 'extended', bindings: extended });
  const design = (await b.call('team_run', { role: 'designer', goal: 'Audit the layout', files: [] })).structuredContent;
  assert.equal((await waitJob(b, design.id)).model, 'design-exact');
  assert.match(requests().filter(m => m.method === 'thread/start').at(-1).params.developerInstructions,/visual hierarchy/);
  writeFileSync(resolve(project, 'diagram.png'), 'synthetic-visual-fixture');
  const inspect = (await b.call('team_run', { role: 'observer', goal: 'inspect chart', files: ['diagram.png'] })).structuredContent;
  assert.equal(inspect.agent,'gg-observer-pro');assert.equal(inspect.started,false);
  assert.ok(inspect.task.includes(resolve(project,'diagram.png')));
  const noMedia=await b.call('team_run',{role:'observer',goal:'inspect',files:[]});
  assert.equal(noMedia.isError,true);
  assert.equal(noMedia.structuredContent.dispatch,'observer_media_required');
  await b.stop();
  const reopened = client(project);
  assert.deepEqual((await panel(reopened)).presets.find(p => p.id === 'native').roles.find(r => r.id === 'oracle').binding,
    { provider: 'codex', model: 'oracle-exact' });
  const remainingSlots = 16 - (await panel(reopened)).presets.length;
  for (let i = 0; i < remainingSlots; i++) assert.notEqual((await reopened.call('team_save_preset', { preset: `p${i}`, models })).isError, true);
  assert.equal((await reopened.call('team_save_preset', { preset: 'overflow', models })).isError, true);
  // Legacy role toggles migrate without inventing model choices.
  const legacyPath = resolve(state, 'presets', createHash('sha256').update(other).digest('hex') + '.json');
  writeFileSync(legacyPath, JSON.stringify({ project: other, version: 2, preset: 'old-models',
    entries: [{ id: 'default', models: { explorer: null, reviewer: null } },
      { id: 'old-models', models: { explorer: 'old-exact', reviewer: null } }] }));
  const migrated = (await panel(isolated)).presets.find(p => p.id === 'old-models');
  assert.deepEqual(migrated.roles.find(r => r.id === 'explorer').binding, { provider: 'codex', model: 'old-exact' });
  assert.deepEqual(migrated.roles.find(r => r.id === 'oracle').binding, { provider: 'codex', model: null });
  writeFileSync(legacyPath, JSON.stringify({ project: other, preset: 'explorer-only' }));
  assert.equal((await panel(isolated)).preset, 'default');
  assert.ok((await panel(isolated)).presets[0].roles.every(r => r.model === null));
});
