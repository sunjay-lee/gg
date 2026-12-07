import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, mkdir, rm, realpath, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TaskStore } from '../backend/task-store.mjs';
import { startLocalService } from '../backend/local-service.mjs';

function rpc(socketPath, value) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let data = '';
    socket.on('connect', () => socket.end(JSON.stringify(value) + '\n'));
    socket.on('data', chunk => { data += chunk; });
    socket.on('error', reject);
    socket.on('end', () => resolve(JSON.parse(data)));
  });
}

test('project-filtered stable bounded pagination and strict service list', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gg-list-'));
  let service;
  let store;
  try {
    const project = await realpath(root);
    const other = path.join(project, 'other');
    const stateDir = path.join(root, 'state');
    await mkdir(stateDir, { mode: 0o700 });
    store = new TaskStore(path.join(stateDir, 'tasks.sqlite'));
    assert.deepEqual(store.listTasks({ project }), { items: [], nextCursor: null, hasMore: false });
    const ids = [];
    for (let i = 0; i < 5; i++) {
      ids.push(store.createTask({ project, requestKey: `${i}`, goal: '\x1b\u202e\n' + '😀'.repeat(500) }).id);
      store.createTask({ project: other, requestKey: `${i}`, goal: 'OTHER PRIVATE' });
    }
    store.db.prepare('UPDATE tasks SET updated_at = ?').run('2026-01-01T00:00:00.000Z');
    const first = store.listTasks({ project, limit: 2 });
    assert.equal(first.hasMore, true);
    assert.throws(() => store.listTasks({ project: other, cursor: first.nextCursor }));
    assert.throws(() => store.listTasks({ project, cursor: first.nextCursor + 'x' }));
    const second = store.listTasks({ project, limit: 2, cursor: first.nextCursor });
    const third = store.listTasks({ project, limit: 2, cursor: second.nextCursor });
    const items = [...first.items, ...second.items, ...third.items];
    assert.deepEqual(items.map(x => x.id), ids.sort().reverse());
    assert.equal(third.nextCursor, null);
    for (const item of items) {
      assert.deepEqual(Object.keys(item).sort(), ['id', 'status', 'summary', 'updated_at']);
      assert.ok(Array.from(item.summary).length <= 160);
      assert.doesNotMatch(item.summary, /[\p{Cc}\p{Cf}]/u);
    }
    store.close(); store = null;
    await chmod(path.join(stateDir, 'tasks.sqlite'), 0o600);
    service = await startLocalService({ project, stateDir, executor() { throw new Error('must not execute'); } });
    const page = await rpc(service.socketPath, { op: 'list', limit: 2 });
    assert.equal(page.ok, true);
    assert.equal(page.result.items.length, 2);
    assert.equal(page.project, project);
    assert.equal('project' in page.result, false);
    for (const fields of [
      { project }, { path: project }, { id: ids[0] }, { limit: 0 }, { limit: 101 },
      { limit: 1.5 }, { limit: '2' }, { limit: null }, { cursor: null },
      { cursor: 'x'.repeat(513) }, { cursor: "' OR 1=1 --" }, { cursor: first.nextCursor },
    ]) assert.equal((await rpc(service.socketPath, { op: 'list', ...fields })).ok, false);
    const next = await rpc(service.socketPath, { op: 'list', limit: 100, cursor: page.result.nextCursor });
    assert.equal(next.result.items.length, 3);
    assert.equal(next.result.hasMore, false);
  } finally {
    store?.close();
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});
