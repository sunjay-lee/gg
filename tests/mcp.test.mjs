import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, chmodSync, readFileSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';

test('official loading configuration and stdio lifecycle', async t => {
  const config = JSON.parse(readFileSync('plugin/mcp_config.json', 'utf8'));
  assert.equal(config.mcpServers['agent-team'].command, 'node');
  assert.deepEqual(config.mcpServers['agent-team'].args, ['${PLUGIN_ROOT}/mcp/server.mjs']);
  const dir = mkdtempSync(resolve(tmpdir(), 'agent-team-test-'));
  const project = resolve(dir, 'project');
  mkdirSync(project);
  writeFileSync(resolve(project, 'README.md'), 'Safe README context');
  writeFileSync(resolve(project, 'unrelated.txt'), 'DO_NOT_SEND_UNRELATED');
  writeFileSync(resolve(project, '.env'), 'DO_NOT_SEND_SECRET');
  symlinkSync('.env', resolve(project, 'public.txt'));
  const fixture = resolve('tests/fake-codex.mjs');
  chmodSync(fixture, 0o755);
  const child = spawn('node', ['plugin/mcp/server.mjs'], { env: { ...process.env, AGENT_TEAM_PROJECT_ROOT: project, AGENT_TEAM_STATE_DIR: dir, CODEX_BIN: fixture }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  let id = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => { const m = JSON.parse(line); pending.get(m.id)?.(m); pending.delete(m.id); });
  const rpc = (method, params) => new Promise(resolveResult => { const key = ++id; pending.set(key, resolveResult); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: key, method, params }) + '\n'); });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  assert.ok((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.capabilities.resources);
  const tools = (await rpc('tools/list')).result.tools;
  assert.equal(tools.some(tool => tool.name === 'team_list'), false);
  const open = tools.find(x => x.name === 'team_open');
  assert.equal(open._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
  assert.equal((await call('team_open', {})).structuredContent.project, project);
  assert.equal((await rpc('resources/list')).result.resources[0].uri, open._meta.ui.resourceUri);
  assert.equal((await call('team_run', { goal: 'x' })).isError, true);
  assert.equal((await call('team_run', { goal: 'review', auto_route: true })).isError, true);
  assert.equal((await call('team_run', { goal: 'x', role: 'explorer', project: '/' })).isError, true);
  for (const file of ['/etc/passwd', '../Readme.md', '.git/config', 'credentials.json', 'public.txt']) {
    assert.equal((await call('team_run', { goal: 'x', role: 'explorer', files: [file] })).isError, true);
  }
  assert.equal((await call('team_status', { job_id: '../../etc/passwd' })).isError, true);
  assert.equal(tools.find(x => x.name === 'team_run').inputSchema.properties.title.maxLength, 80);
  for (const title of ['', '  ', 'a\nb', 'a\u0000b', 'x'.repeat(81), 123, null]) {
    assert.equal((await call('team_run', { goal: 'x', role: 'explorer', title })).isError, true);
  }
  for (const [goal, role, expected] of [['explore', 'explorer', 'completed'], ['error', 'reviewer', 'failed']]) {
    const job = (await call('team_run', { goal, role, ...(role === 'explorer' ? { title: '  Inspect adapter  ' } : {}) })).structuredContent;
    assert.equal(job.title, role === 'explorer' ? 'Inspect adapter' : `审查 ${job.id.slice(0, 8)}`);
    let result;
    for (let i = 0; i < 100; i++) {
      result = (await call('team_status', { job_id: job.id })).structuredContent;
      if (result.status !== 'running') break;
      await setTimeout(20);
    }
    assert.equal(result.status, expected);
    assert.deepEqual(Object.keys(result).sort(), ['id', 'title', 'role', 'status', 'goal', 'messages', 'updatedAt', 'project', 'threadId', 'persistentThread', 'currentAssistantMessages', 'preset', 'requestedModel', 'retainedDialogue'].sort());
    assert.equal(result.preset, 'default');
    assert.equal(result.requestedModel, null);
    assert.equal(JSON.parse(readFileSync(`${dir}/${job.id}.json`, 'utf8')).status, expected);
    if (expected === 'completed') assert.deepEqual(result.messages.filter(x => /Actual|fixture event/.test(x)), ['Actual fixture event']);
    else assert.ok(result.messages.some(x => x.includes('fixture failure')));
    assert.equal((await call('team_open', { job_id: job.id })).structuredContent.job_id, job.id);
    const opened = (await call('team_open', { job_id: job.id })).structuredContent;
    assert.equal(opened.selected_job_id, job.id);
    assert.equal(Object.hasOwn(opened, 'job'), false);
    assert.equal(Object.hasOwn(opened, 'jobs'), false);
    assert.equal(opened.id, job.id); // Preserve the existing flat job format.
    assert.equal(opened.title, job.title);
    assert.ok(result.messages.includes(`dispatch_source=explicit; selected_role=${role}`));
    assert.equal((await call('team_continue', { job_id: job.id, goal: 'follow up', role: role === 'explorer' ? 'reviewer' : 'explorer' })).isError, true);
    if (expected === 'completed') {
      assert.equal((await call('team_continue', { job_id: job.id, goal: 'follow up', role, title: 'Rename' })).isError, true);
      assert.equal((await call('team_continue', { job_id: job.id, goal: 'bad snapshot', role, files: ['missing.txt'] })).isError, true);
      const continued = await call('team_continue', { job_id: job.id, goal: 'follow up', role });
      assert.equal(continued.structuredContent.threadId, result.threadId);
      assert.equal((await call('team_continue', { job_id: job.id, goal: 'concurrent', role })).isError, true);
      for (let i = 0; i < 100; i++) {
        result = (await call('team_status', { job_id: job.id })).structuredContent;
        if (result.status !== 'running') break;
        await setTimeout(20);
      }
      assert.equal(result.status, 'completed');
      assert.equal(result.title, job.title);
      assert.equal(JSON.parse(readFileSync(`${dir}/${job.id}.json`, 'utf8')).title, job.title);
      assert.ok(result.messages.includes('--- Turn goal: explore ---'));
      assert.ok(result.messages.includes('--- Turn goal: follow up ---'));
      assert.deepEqual(result.messages.filter(x => x === 'Actual fixture event'), ['Actual fixture event', 'Actual fixture event']);
      assert.deepEqual(result.currentAssistantMessages, ['Actual fixture event']);
      assert.ok(result.messages.length <= 100);
      // Simulate an authoritative update by another MCP process.
      const changed = { ...result, goal: 'external process update' };
      writeFileSync(resolve(dir, `${job.id}.json`), JSON.stringify(changed));
      assert.equal((await call('team_status', { job_id: job.id })).structuredContent.goal, changed.goal);
    } else assert.equal((await call('team_continue', { job_id: job.id, goal: 'retry', role })).isError, true);
  }
  const held = (await call('team_run', { goal: 'await correction', role: 'explorer' })).structuredContent;
  let ready;
  for (let i = 0; i < 100; i++) {
    ready = (await call('team_status', { job_id: held.id })).structuredContent;
    if (ready.messages.includes('Codex turn accepted')) break;
    await setTimeout(20);
  }
  assert.ok(ready.messages.includes('Codex turn accepted'));
  const correction = { job_id: held.id, role: 'explorer', amend: true, goal: 'use batch B' };
  assert.equal((await call('team_continue', { ...correction, files: ['README.md'] })).structuredContent.dispatch, 'update_deferred');
  assert.equal((await call('team_continue', correction)).structuredContent.id, held.id);
  let amended;
  for (let i = 0; i < 100; i++) {
    amended = (await call('team_status', { job_id: held.id })).structuredContent;
    if (amended.status !== 'running') break;
    await setTimeout(20);
  }
  assert.equal(amended.status, 'completed');
  assert.deepEqual(amended.currentAssistantMessages, ['use batch B']);
  assert.match(amended.retainedDialogue.turns[0].goal.text, /use batch B/);
  const late = await call('team_continue', { ...correction, goal: 'after completion' });
  assert.equal(late.structuredContent.id, held.id);
  assert.equal(late.structuredContent.retainedDialogue.turns.length, 2);
  const legacyId = '00000000-0000-4000-8000-000000000000';
  for (const extra of [{}, { project: dir, threadId: 'thread-test', persistentThread: true }]) {
    writeFileSync(resolve(dir, `${legacyId}.json`), JSON.stringify({ id: legacyId, project, role: 'explorer', status: 'completed', ...extra }));
    assert.equal((await call('team_continue', { job_id: legacyId, goal: 'follow up', role: 'explorer' })).isError, true);
  }
  writeFileSync(resolve(dir, `${legacyId}.json`), JSON.stringify({ id: legacyId, project, role: 'explorer', status: 'completed', goal: 'SECRET_TOKEN_DO_NOT_COPY' }));
  assert.equal((await call('team_status', { job_id: legacyId })).structuredContent.title, '探索 00000000');
  const otherLegacyId = '12345678-0000-4000-8000-000000000000';
  writeFileSync(resolve(dir, `${otherLegacyId}.json`), JSON.stringify({ id: otherLegacyId, project, role: 'explorer', status: 'completed', goal: 'SECRET_TOKEN_DO_NOT_COPY' }));
  assert.equal((await call('team_status', { job_id: otherLegacyId })).structuredContent.title, '探索 12345678');
  for (const name of ['team_panel', 'team_open']) {
    const data = (await call(name, {})).structuredContent;
    assert.equal(data.jobs.find(job => job.id === legacyId).title, '探索 00000000');
    assert.notEqual(data.jobs.find(job => job.id === legacyId).title, data.jobs.find(job => job.id === otherLegacyId).title);
    assert.equal(JSON.stringify(data).includes('SECRET_TOKEN_DO_NOT_COPY'), false);
  }
});
