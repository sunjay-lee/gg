import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import net from 'node:net';
import { resolve } from 'node:path';

test('real stdio panel isolates concurrent public task flows', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'live-panel-'));
  const project = resolve(dir, 'project'), state = resolve(dir, 'state');
  mkdirSync(project); mkdirSync(state);
  const socketPath = resolve(dir, 'control');
  const peers = new Map(), waiters = new Map();
  const server = net.createServer(socket => {
    const lines = createInterface({ input: socket });
    lines.once('line', role => {
      peers.set(role, socket); waiters.get(role)?.(socket);
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  const fake = resolve(dir, 'fake-codex');
  writeFileSync(fake, `#!/usr/bin/env node
const net = require('node:net');
const { createInterface } = require('node:readline');
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
createInterface({input:process.stdin}).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({id:msg.id,result:{}});
  if (msg.method === 'config/read') send({id:msg.id,result:{config:{mcp_servers:{}}}});
  if (msg.method === 'thread/start') {
    const role = msg.params.developerInstructions.includes('read-only explorer') ? 'explorer' : 'reviewer';
    global.role = role;
    send({id:msg.id,result:{thread:{id:'thread-'+role},model:'fake-confirmed'}});
  }
  if (msg.method === 'turn/start') {
    send({id:msg.id,result:{}});
    const socket = net.connect(process.env.LIVE_PANEL_SOCKET, () => socket.write(global.role+'\\n'));
    createInterface({input:socket}).on('line', line => {
      const events = JSON.parse(line);
      for (const event of events) send(event);
    });
  }
});
`);
  chmodSync(fake, 0o700);
  const child = spawn(process.execPath, ['plugin/mcp/server.mjs'], {
    env: { ...process.env, AGENT_TEAM_PROJECT_ROOT: project, AGENT_TEAM_STATE_DIR: state,
      CODEX_BIN: fake, LIVE_PANEL_SOCKET: socketPath },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stderr.resume();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.stdin.end(); await exited;
    }
    for (const socket of peers.values()) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  let seq = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line); pending.get(msg.id)?.(msg.result); pending.delete(msg.id);
  });
  const call = (name, args = {}) => new Promise(resolve => {
    const id = ++seq; pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  const ready = role => peers.has(role) ? Promise.resolve(peers.get(role)) :
    new Promise(resolve => waiters.set(role, resolve));
  const jobs = {};
  for (const role of ['explorer', 'reviewer']) {
    const result = await call('team_run', { role, title: role + ' task title', goal: role + ' task instructions', files: [] });
    assert.notEqual(result.isError, true);
    jobs[role] = result.structuredContent.id;
  }
  await Promise.all(['explorer', 'reviewer'].map(ready));
  const panel = (await call('team_panel')).structuredContent;
  assert.equal(panel.jobs.length, 2);
  for (const role of ['explorer', 'reviewer']) {
    const job = panel.jobs.find(j => j.id === jobs[role]);
    assert.equal(job.summary, role + ' task title');
    assert.equal(job.status, 'running');
  }
  const status = async role => (await call('team_status', { job_id: jobs[role] })).structuredContent;
  // Barrier: wait for the exact persisted public event, not a fixed time delay.
  const until = async (role, predicate) => {
    for (let i = 0; i < 200; i++) {
      const job = await status(role);
      if (predicate(job)) return job;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail('Event persistence barrier not reached for ' + role);
  };
  const emit = (role, events) => peers.get(role).write(JSON.stringify(events) + '\n');
  for (const role of ['explorer', 'reviewer']) {
    emit(role, [
      { method: 'item/reasoning/summaryTextDelta', params: { itemId: 'same-id', delta: 'PRIVATE_REASONING_' + role } },
      { method: 'item/agentMessage/delta', params: { itemId: 'same-id', delta: role + ' public partial' } }
    ]);
    const job = await until(role, j => j.messages.includes(role + ' public partial'));
    assert.equal(job.status, 'running');
    assert.doesNotMatch(JSON.stringify(job.messages), /PRIVATE_REASONING/);
  }
  const complete = role => [
    { method: 'item/completed', params: { item: { id: 'same-id', type: 'agentMessage', text: role + ' public final' } } },
    { method: 'turn/completed', params: { turn: { status: 'completed' } } },
    { method: 'turn/completed', params: { turn: { status: 'completed' } } }
  ];
  emit('explorer', complete('explorer'));
  const explorer = await until('explorer', j => j.status === 'completed');
  assert.equal((await status('reviewer')).status, 'running');
  const midPanel = (await call('team_panel')).structuredContent;
  assert.equal(midPanel.jobs.find(j => j.id === jobs.explorer).status, 'completed');
  assert.equal(midPanel.jobs.find(j => j.id === jobs.reviewer).status, 'running');
  emit('reviewer', [{ method: 'item/agentMessage/delta', params: { itemId: 'same-id', delta: ' still working' } }]);
  await until('reviewer', j => j.messages.includes('reviewer public partial still working'));
  emit('reviewer', complete('reviewer'));
  const reviewer = await until('reviewer', j => j.status === 'completed');
  for (const [role, job] of [['explorer', explorer], ['reviewer', reviewer]]) {
    const other = role === 'explorer' ? 'reviewer' : 'explorer';
    assert.deepEqual(job.currentAssistantMessages, [role + ' public final']);
    assert.equal(job.messages.filter(m => m === 'Turn completed: ').length, 1);
    assert.equal(job.messages.filter(m => m === role + ' public final').length, 1);
    assert.ok(!job.messages.includes(role + ' public partial'));
    assert.doesNotMatch(JSON.stringify(job.messages), new RegExp(other + ' public|PRIVATE_REASONING'));
    assert.deepEqual((await status(role)).messages, job.messages);
  }
});
