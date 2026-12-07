import net from 'node:net';
import { lstat, realpath, mkdtemp, chmod, unlink, rmdir, open } from 'node:fs/promises';
import path from 'node:path';
import { TaskStore } from './task-store.mjs';
import { CandidateRunner } from './candidate-runner.mjs';

export const MAX_REQUEST_BYTES = 8192;

// Trusted startup API only. No CLI, discovery, executor loading, approval or apply.
// The executor must cooperate with AbortSignal; shutdown waits for it to stop.
// Canonical project binding scopes persistence; it does not authenticate host conversations.
export async function startLocalService({ project, stateDir, executor, onDiagnostic = event => {
  process.stderr.write(JSON.stringify(event) + '\n');
} } = {}) {
  if (typeof executor !== 'function') throw new TypeError('trusted executor required');
  if (typeof onDiagnostic !== 'function') throw new TypeError('diagnostic callback required');
  project = await realpath(project);
  const stat = await lstat(stateDir);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('stateDir must be a current-user private directory');
  }
  stateDir = await realpath(stateDir);
  const lockPath = path.join(stateDir, 'service.lock');
  // Exclusive creation, never stale-lock deletion. A crash requires operator review.
  const lock = await open(lockPath, 'wx', 0o600);
  const lockStat = await lock.stat();
  async function releaseLock() {
    const current = await lstat(lockPath);
    if (current.dev !== lockStat.dev || current.ino !== lockStat.ino) throw new Error('lock ownership changed');
    await unlink(lockPath);
    await lock.close();
  }
  let store;
  let owned;
  try {
    const database = path.join(stateDir, 'tasks.sqlite');
    for (const filename of [database, database + '-journal', database + '-wal', database + '-shm']) {
      try {
        const entry = await lstat(filename);
        if (!entry.isFile() || entry.uid !== process.getuid() || entry.nlink !== 1 ||
            (entry.mode & 0o077)) throw new Error('unsafe database file');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    // Reserve the database privately before SQLite opens it.
    try { const file = await open(database, 'wx', 0o600); await file.close(); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    store = new TaskStore(database);
    // History only after restart: never dispatch orphan queued/running work.
    store.db.prepare("UPDATE tasks SET status = CASE status WHEN 'queued' THEN 'cancelled' ELSE 'interrupted' END WHERE project = ? AND status IN ('queued','running')").run(project);
    owned = await mkdtemp(path.join(stateDir, 'service-'));
  } catch (error) {
    store?.close();
    await releaseLock();
    throw error;
  }
  // Exclusive, owned namespace: never remove an existing or unknown socket.
  await chmod(owned, 0o700);
  const socketPath = path.join(owned, 'rpc.sock');
  const runner = new CandidateRunner({ store, executor });
  const diagnostic = (code, id) => onDiagnostic({ code, ...(id ? { id } : {}) });
  const dispatches = new Map();
  const cleanupFailures = new Set();
  const clients = new Set();
  let closing = false;
  let closePromise;
  const publicTask = task => {
    if (!task) throw new Error('unknown task');
    return { id: task.id, status: task.status, goal: task.goal };
  };
  async function request(value) {
    if (closing) throw new Error('closing');
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('invalid request');
    if (value.op === 'list') {
      if (Object.keys(value).some(key => !['op', 'limit', 'cursor'].includes(key))) throw new Error('invalid fields');
      return store.listTasks({ project, ...('limit' in value ? { limit: value.limit } : {}),
        ...('cursor' in value ? { cursor: value.cursor } : {}) });
    }
    const fields = value.op === 'create' ? ['op', 'requestKey', 'goal'] : ['op', 'id'];
    if (Object.keys(value).some(k => !fields.includes(k)) ||
        fields.some(k => typeof value[k] !== 'string' || !value[k].trim())) {
      throw new Error('invalid fields');
    }
    if (value.op === 'create') {
      const task = runner.createTask({ project, requestKey: value.requestKey, goal: value.goal });
      // Dispatch belongs to the service, never the connection's lifetime.
      if (task.status === 'queued') {
        const done = runner.dispatch({ project, id: task.id }).catch(() => {
          // Runner removes its live handle only after successful cleanup.
          if (runner.live.has(task.id)) {
            cleanupFailures.add(task.id);
            diagnostic('cleanup_failed', task.id);
          }
          diagnostic('execution_failed', task.id);
        });
        dispatches.set(task.id, done);
        void done.finally(() => dispatches.delete(task.id));
      }
      return publicTask(task);
    }
    const input = { project, id: value.id };
    if (value.op === 'status') return publicTask(runner.getTask(input));
    if (value.op === 'preview') return runner.preview(input);
    if (value.op === 'cancel') {
      try { return publicTask(await runner.cancel(input)); }
      catch {
        diagnostic('cancel_failed', value.id);
        const error = new Error('cancel failed');
        error.code = 'cancel_failed';
        throw error;
      }
    }
    throw new Error('unsupported operation');
  }
  const server = net.createServer(socket => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(5000, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    let received = false;
    socket.on('data', chunk => {
      if (received) return socket.destroy();
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_REQUEST_BYTES) return socket.destroy();
      const end = buffer.indexOf(10);
      if (end < 0) return;
      received = true;
      if (end !== buffer.length - 1) return socket.destroy();
      let readOnly = false;
      Promise.resolve().then(() => {
        const value = JSON.parse(buffer.subarray(0, end).toString('utf8'));
        readOnly = ['status', 'preview', 'list'].includes(value?.op);
        return request(value);
      })
        .then(result => { if (!socket.destroyed) socket.end(JSON.stringify({ ok: true, ...(readOnly ? { project } : {}), result }) + '\n'); })
        .catch(error => {
          if (!socket.destroyed) socket.end(JSON.stringify({
            ok: false, error: error.code === 'cancel_failed' ? 'cancel_failed' : 'request rejected',
          }) + '\n');
        });
    });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    await chmod(socketPath, 0o600);
  } catch (error) {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rmdir(owned);
    await releaseLock();
    throw error;
  }
  return {
    socketPath,
    close() {
      return closePromise ??= (async () => {
        closing = true;
        const stopped = new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
        for (const socket of clients) socket.destroy();
        const errors = [];
        const cancellations = [];
        for (const id of [...runner.live.keys()]) {
          const input = { project, id };
          const task = runner.getTask(input);
          // A terminal status can precede dispatch cleanup. Do not cancel it:
          // cancel awaits the same rejected dispatch and mislabels normal failure.
          if (task.status === 'queued' || task.status === 'running') {
            cancellations.push(runner.cancel(input).catch(() => {
              diagnostic('cancel_failed', id);
            }));
          }
        }
        await Promise.all([...dispatches.values(), ...cancellations]);
        for (const id of [...runner.live.keys()]) {
          if (runner.live.has(id)) {
            try { await runner.discard({ project, id }); } catch (e) { errors.push(e); }
          }
        }
        for (const id of cleanupFailures) errors.push(new Error(`Unresolved cleanup for task ${id}`));
        await stopped;
        store.close();
        await rmdir(owned);
        if (errors.length) {
          diagnostic('shutdown_failed');
          // Retain the lock after failed cleanup: no unsafe second owner.
          throw new AggregateError(errors, 'shutdown cleanup failed');
        }
        await releaseLock();
      })();
    },
  };
}
