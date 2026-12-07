import { randomUUID, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// UTF-8 bytes, not JS code units. Oversized previews are rejected, never truncated.
export const MAX_CHECKPOINT_DIFF_BYTES = 1024 * 1024;
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

const transitions = {
  queued: ['running', 'cancelled'],
  running: ['completed', 'blocked', 'interrupted', 'failed', 'cancelled'],
  completed: [],
  blocked: [],
  interrupted: [],
  failed: [],
  cancelled: [],
};

function text(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function projectPath(project) {
  text(project, 'project');
  if (!isAbsolute(project)) throw new TypeError('project must be an absolute repository root');
  return normalize(project);
}

function snapshot(row) {
  return row ? { ...row } : null;
}

/**
 * Local persistence only: never starts/resumes work or applies changes.
 * The caller must supply a trusted, canonical repository root and must obtain
 * a human decision before calling recordApproval; this is not an auth boundary.
 */
export class TaskStore {
  #cursorKey = randomBytes(32);

  constructor(filename) {
    text(filename, 'filename');
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        request_key TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued'
          CHECK (status IN ('queued','running','completed','blocked','interrupted','failed','cancelled')),
        approval TEXT NOT NULL DEFAULT 'pending'
          CHECK (approval IN ('pending','approved','rejected')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project, request_key),
        CHECK (approval = 'pending' OR status = 'completed')
      );
      CREATE INDEX IF NOT EXISTS tasks_project_list ON tasks(project, updated_at DESC, id DESC);
    `);
    // Nullable additions preserve legacy history without inventing checkpoints.
    const columns = new Set(this.db.prepare('PRAGMA table_info(tasks)').all().map(row => row.name));
    for (const column of ['checkpoint_baseline', 'checkpoint_commit', 'checkpoint_diff']) {
      if (!columns.has(column)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${column} TEXT`);
    }
  }

  createTask({ project, requestKey, goal }) {
    project = projectPath(project);
    text(requestKey, 'requestKey');
    text(goal, 'goal');
    const now = new Date().toISOString();
    // A single insert arbitrates concurrent requests across connections.
    this.db.prepare(`
      INSERT INTO tasks (id, project, request_key, goal, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (project, request_key) DO NOTHING
    `).run(randomUUID(), project, requestKey, goal, now, now);
    const task = snapshot(this.db.prepare(
      'SELECT * FROM tasks WHERE project = ? AND request_key = ?',
    ).get(project, requestKey));
    if (task.goal !== goal) throw new Error('request key conflict: goal differs');
    return task;
  }

  getTask({ project, id }) {
    return snapshot(this.db.prepare('SELECT * FROM tasks WHERE project = ? AND id = ?')
      .get(projectPath(project), text(id, 'id')));
  }

  // Cursors are scoped to this store lifetime and project, not authorization.
  listTasks({ project, limit = 20, cursor } = {}) {
    project = projectPath(project);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('invalid limit');
    let after;
    const sign = payload => createHmac('sha256', this.#cursorKey).update(project).update('\0').update(payload).digest('base64url');
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || cursor.length > 512 ||
          !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) throw new TypeError('invalid cursor');
      const [payload, signature] = cursor.split('.');
      if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload)))) throw new TypeError('invalid cursor');
      try {
        after = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!Array.isArray(after) || after.length !== 2 ||
            typeof after[0] !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(after[0]) ||
            typeof after[1] !== 'string' || !/^[0-9a-f-]{36}$/.test(after[1])) throw new Error();
      } catch { throw new TypeError('invalid cursor'); }
    }
    const rows = this.db.prepare(`
      SELECT id, substr(goal, 1, 640) AS summary, status, updated_at
      FROM tasks WHERE project = ?
      ${after ? 'AND (updated_at < ? OR (updated_at = ? AND id < ?))' : ''}
      ORDER BY updated_at DESC, id DESC LIMIT ?
    `).all(project, ...(after ? [after[0], after[0], after[1]] : []), limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(row => ({
      ...row,
      summary: Array.from(row.summary.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim()).slice(0, 160).join(''),
    }));
    const last = items.at(-1);
    const payload = hasMore ? Buffer.from(JSON.stringify([last.updated_at, last.id])).toString('base64url') : null;
    return { items, nextCursor: payload ? `${payload}.${sign(payload)}` : null, hasMore };
  }

  /** Compare-and-set: false means absent task or stale expected state. */
  transitionTask({ project, id, from, to }) {
    project = projectPath(project);
    text(id, 'id');
    if (!Object.hasOwn(transitions, from) || !transitions[from].includes(to)) {
      throw new Error(`invalid transition: ${from} -> ${to}`);
    }
    if (to === 'completed') throw new Error('completion requires a checkpoint');
    return this.db.prepare(`
      UPDATE tasks SET status = ?, updated_at = ?
      WHERE project = ? AND id = ? AND status = ?
    `).run(to, new Date().toISOString(), project, id, from).changes === 1;
  }

  /** One atomic CAS stores exactly the immutable preview returned to the caller. */
  completeTask({ project, id, checkpoint }) {
    project = projectPath(project);
    text(id, 'id');
    if (!checkpoint || !oid(checkpoint.baseline) || !oid(checkpoint.commit) ||
        typeof checkpoint.diff !== 'string') throw new TypeError('invalid checkpoint');
    const { baseline, commit, diff } = checkpoint;
    if (Buffer.byteLength(diff, 'utf8') > MAX_CHECKPOINT_DIFF_BYTES) {
      throw new RangeError('checkpoint diff exceeds byte limit');
    }
    return this.db.prepare(`
      UPDATE tasks SET status = 'completed', checkpoint_baseline = ?,
        checkpoint_commit = ?, checkpoint_diff = ?, updated_at = ?
      WHERE project = ? AND id = ? AND status = 'running' AND approval = 'pending'
    `).run(baseline, commit, diff, new Date().toISOString(), project, id).changes === 1;
  }

  getPreview(input) {
    const task = this.getTask(input);
    if (task?.status !== 'completed' || !task.checkpoint_commit ||
        !task.checkpoint_baseline || task.checkpoint_diff === null) return null;
    return Object.freeze({
      baseline: task.checkpoint_baseline, commit: task.checkpoint_commit, diff: task.checkpoint_diff,
    });
  }

  /** Records a human decision, not application or verification of a candidate. */
  recordApproval({ project, id, decision, checkpointCommit }) {
    project = projectPath(project);
    text(id, 'id');
    if (!['approved', 'rejected'].includes(decision)) {
      throw new TypeError('decision must be approved or rejected');
    }
    // Trusted local caller supplies the OID it actually reviewed; not authorization.
    if (!oid(checkpointCommit)) return false;
    return this.db.prepare(`
      UPDATE tasks SET approval = ?, updated_at = ?
      WHERE project = ? AND id = ? AND status = 'completed' AND approval = 'pending'
        AND checkpoint_commit = ? AND checkpoint_baseline IS NOT NULL
        AND checkpoint_diff IS NOT NULL
    `).run(decision, new Date().toISOString(), project, id, checkpointCommit).changes === 1;
  }

  close() {
    this.db.close();
  }
}
