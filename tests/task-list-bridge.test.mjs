import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, chmod, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { TaskStore } from '../backend/task-store.mjs';
import { startLocalService } from '../backend/local-service.mjs';

function client(project, socketPath) {
  const child = spawn(process.execPath, ['plugin/mcp/server.mjs'], {
    env: { ...process.env, AGENT_TEAM_PROJECT_ROOT: project, AGENT_TEAM_BACKGROUND_SOCKET: socketPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  let next = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message.result);
    pending.delete(message.id);
  });
  return {
    call(args) {
      return new Promise(resolve => {
        const id = ++next;
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
          params: { name: 'team_background_list', arguments: args } }) + '\n');
      });
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    },
  };
}

test('real SQLite/service to stdio list bridge isolates canonical projects and paginates safe summaries', { timeout: 10000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'list-bridge-'));
  const clients = [];
  let store, service;
  try {
    await mkdir(path.join(root, 'A'));
    await mkdir(path.join(root, 'B'));
    const a = await realpath(path.join(root, 'A'));
    const b = await realpath(path.join(root, 'B'));
    const stateDir = path.join(root, 'state');
    await mkdir(stateDir, { mode: 0o700 });
    const database = path.join(stateDir, 'tasks.sqlite');
    store = new TaskStore(database);
    const ids = [];
    for (let i = 0; i < 5; i++) {
      ids.push(store.createTask({ project: a, requestKey: `a-${i}`,
        goal: `A ${i}\n\u202e${'safe '.repeat(100)}FULL_GOAL_SECRET` }).id);
      store.createTask({ project: b, requestKey: `b-${i}`, goal: 'B_PROJECT_SECRET' });
    }
    store.db.exec('ALTER TABLE tasks ADD COLUMN thread TEXT');
    store.db.prepare(`UPDATE tasks SET status = 'completed', updated_at = ?,
      checkpoint_diff = ?, thread = ?`).run('2026-01-01T00:00:00.000Z', 'DIFF_SECRET', 'THREAD_SECRET');
    store.close(); store = null;
    await chmod(database, 0o600);
    service = await startLocalService({ project: a, stateDir,
      executor() { throw new Error('list must not execute'); } });
    const correct = client(a, service.socketPath);
    clients.push(correct);
    const rows = [];
    let cursor;
    for (let page = 0; page < 3; page++) {
      const response = await correct.call({ limit: 2, ...(cursor ? { cursor } : {}) });
      assert.equal(response.isError, undefined);
      assert.deepEqual(response.content, []);
      const data = response.structuredContent;
      assert.deepEqual(Object.keys(data).sort(), ['hasMore', 'items', 'nextCursor']);
      assert.equal(data.items.length, page < 2 ? 2 : 1);
      assert.equal(data.hasMore, page < 2);
      if (page < 2) assert.equal(typeof data.nextCursor, 'string');
      else assert.equal(data.nextCursor, null);
      rows.push(...data.items);
      cursor = data.nextCursor;
      assert.doesNotMatch(JSON.stringify(response), /B_PROJECT_SECRET|DIFF_SECRET|THREAD_SECRET|FULL_GOAL_SECRET|checkpoint|thread|goal/);
    }
    assert.deepEqual(rows.map(row => row.id), ids.sort().reverse());
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['id', 'status', 'summary', 'updated_at']);
      assert.equal(row.status, 'completed');
      assert.equal(row.updated_at, '2026-01-01T00:00:00.000Z');
      assert.ok(Array.from(row.summary).length <= 160);
      assert.doesNotMatch(row.summary, /[\p{Cc}\p{Cf}]/u);
    }
    const wrong = client(b, service.socketPath);
    clients.push(wrong);
    const rejected = await wrong.call({});
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent, undefined);
    assert.doesNotMatch(JSON.stringify(rejected), /A 0|SECRET|summary|checkpoint|thread/);
  } finally {
    await Promise.all(clients.map(client => client.close()));
    store?.close();
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});
