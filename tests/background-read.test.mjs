import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { backgroundRead, MAX_RESPONSE_BYTES } from '../plugin/mcp/background-client.mjs';

const id = '12345678-1234-1234-1234-123456789abc';
const project = await realpath('.');
async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'bg-'));
  const socketPath = `${dir}/rpc`;
  const sockets = new Set();
  const server = net.createServer(s => {
    sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s));
    s.once('data', data => handler(s, JSON.parse(data)));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true });
  });
  return socketPath;
}
function mcp(t, socketPath) {
  const env = { ...process.env, AGENT_TEAM_PROJECT_ROOT: project };
  delete env.AGENT_TEAM_BACKGROUND_SOCKET;
  if (socketPath) env.AGENT_TEAM_BACKGROUND_SOCKET = socketPath;
  const child = spawn(process.execPath, ['plugin/mcp/server.mjs'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  child.stderr.resume();
  let seq = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line); pending.get(msg.id)?.(msg.result); pending.delete(msg.id);
  });
  return (method, params) => new Promise(resolve => {
    const id = ++seq; pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}
test('stdio discovery opt-in and direct calls disabled without configuration', { timeout: 5000 }, async t => {
  const rpc = mcp(t);
  assert.deepEqual((await rpc('tools/list')).tools.map(x => x.name).sort(),
    ['team_continue', 'team_open', 'team_panel', 'team_run', 'team_save_preset', 'team_set_preset', 'team_status']);
  assert.equal((await rpc('tools/call', { name: 'team_background_status', arguments: { job_id: id } })).isError, true);
  assert.equal((await rpc('tools/call', { name: 'team_background_list', arguments: {} })).isError, true);
});
test('app-only list validates bounded shape and never copies summaries into chat', { timeout: 10000 }, async t => {
  const cursor = 'e30.' + 'a'.repeat(43);
  const item = { id, summary: 'PRIVATE SUMMARY', status: 'completed', updated_at: '2026-01-01T00:00:00.000Z' };
  let result = { items: [item], nextCursor: cursor, hasMore: true };
  let binding = project;
  const received = [];
  const socketPath = await fixture(t, (s, request) => {
    received.push(request);
    s.end(JSON.stringify({ ok: true, project: binding, result }) + '\n');
  });
  const rpc = mcp(t, socketPath);
  const tool = (await rpc('tools/list')).tools.find(tool => tool.name === 'team_background_list');
  assert.deepEqual(tool._meta.ui.visibility, ['app']);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['limit', 'cursor']);
  const call = args => rpc('tools/call', { name: tool.name, arguments: args });
  assert.equal(received.length, 0);
  const page = await call({ limit: 1 });
  assert.deepEqual(page.structuredContent, result);
  assert.deepEqual(page.content, []);
  result = { items: [], nextCursor: null, hasMore: false };
  assert.deepEqual((await call({ cursor })).structuredContent, result);
  assert.deepEqual(received, [{ op: 'list', limit: 1 }, { op: 'list', cursor }]);
  for (const args of [{ project }, { path: '.' }, { job_id: id }, { limit: 0 }, { limit: 101 },
    { limit: '1' }, { limit: 1.5 }, { cursor: null }, { cursor: 'x'.repeat(513) }, { op: 'create' }]) {
    assert.equal((await call(args)).isError, true);
  }
  assert.equal(received.length, 2);
  for (const invalid of [
    { items: [item], nextCursor: null, hasMore: false, diff: 'SECRET' },
    { items: [{ ...item, thread: 'SECRET' }], nextCursor: null, hasMore: false },
    { items: [{ ...item, summary: 'x'.repeat(161) }], nextCursor: null, hasMore: false },
    { items: [{ ...item, summary: '\u202eSECRET' }], nextCursor: null, hasMore: false },
    { items: [{ ...item, status: 'unknown' }], nextCursor: null, hasMore: false },
    { items: [item, item], nextCursor: null, hasMore: false },
    { items: [item], nextCursor: cursor, hasMore: false },
    { items: [], nextCursor: cursor, hasMore: true },
    { items: Array(101).fill(item), nextCursor: null, hasMore: false },
  ]) {
    result = invalid;
    const denied = await call({});
    assert.equal(denied.isError, true);
    assert.doesNotMatch(JSON.stringify(denied), /SECRET|PRIVATE SUMMARY/);
  }
  result = { items: [], nextCursor: null, hasMore: false };
  binding = '/wrong/SECRET';
  assert.equal((await call({})).isError, true);
});
test('stdio fixed read operations, strict arguments, canonical repo binding', { timeout: 5000 }, async t => {
  const received = [];
  let wrong = false;
  const socket = await fixture(t, (s, request) => {
    received.push(request);
    s.end(JSON.stringify({ ok: true, project: wrong ? '/other/SECRET_PATH' : project,
      result: { marker: 'SENSITIVE_MARKER', op: request.op } }) + '\n');
  });
  const rpc = mcp(t, socket);
  assert.deepEqual((await rpc('tools/list')).tools.map(x => x.name).sort(),
    ['team_background_list', 'team_background_preview', 'team_background_status',
      'team_continue', 'team_open', 'team_panel', 'team_run', 'team_save_preset', 'team_set_preset', 'team_status']);
  for (const op of ['status', 'preview']) {
    const result = await rpc('tools/call', { name: `team_background_${op}`, arguments: { job_id: id } });
    assert.equal(result.structuredContent.op, op);
  }
  for (const args of [{ job_id: id, project }, { job_id: id, path: '.' }, { job_id: '../bad' }, { job_id: id, op: 'cancel' }]) {
    assert.equal((await rpc('tools/call', { name: 'team_background_status', arguments: args })).isError, true);
  }
  assert.deepEqual(received, [{ op: 'status', id }, { op: 'preview', id }]);
  wrong = true;
  const denied = await rpc('tools/call', { name: 'team_background_preview', arguments: { job_id: id } });
  assert.equal(denied.isError, true);
  assert.doesNotMatch(JSON.stringify(denied), /SENSITIVE_MARKER|SECRET_PATH/);
});
test('bounded transport accepts escaped 1MiB and rejects errors, EOF, timeout, excess bytes', { timeout: 10000 }, async t => {
  let mode = 'large';
  const socketPath = await fixture(t, s => {
    if (mode === 'hang') return;
    if (mode === 'disconnect') return s.destroy();
    if (mode === 'oversize') return s.end('x'.repeat(MAX_RESPONSE_BYTES + 1));
    if (mode === 'error') return s.end('{"ok":false,"error":"SENSITIVE_MARKER"}\n');
    s.end(JSON.stringify({ ok: true, project, result: { diff: '\0'.repeat(1024 * 1024) } }) + '\n');
  });
  const read = () => backgroundRead({ socketPath, project, op: 'preview', args: { job_id: id }, timeoutMs: 500 });
  assert.equal((await read()).diff.length, 1024 * 1024);
  for (mode of ['hang', 'disconnect', 'oversize', 'error']) {
    await assert.rejects(read(), /^Error: Background read unavailable or rejected$/);
  }
  await assert.rejects(backgroundRead({ socketPath, project, op: 'create', args: { job_id: id } }));
});
