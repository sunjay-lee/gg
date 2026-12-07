import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const fields = ['requestKey', 'action', 'taskId', 'commonGitDir', 'worktreeGitDir',
  'project', 'branch', 'expectedOld', 'targetOid'];
const transitions = {
  intent: ['started', 'not_applied', 'interrupted'],
  started: ['succeeded', 'interrupted'],
  succeeded: [],
  not_applied: [],
  interrupted: [],
};

function text(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new TypeError(`${name} must be nonempty text without NUL`);
  }
  return value;
}

function binding(input) {
  const value = Object.fromEntries(fields.map(key => [key, text(input[key], key)]));
  if (!['apply', 'revert'].includes(value.action)) throw new TypeError('invalid action');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.taskId)) {
    throw new TypeError('taskId must be a UUID');
  }
  for (const key of ['commonGitDir', 'worktreeGitDir', 'project']) {
    const path = value[key];
    if (!isAbsolute(path) || realpathSync(path) !== path || !statSync(path).isDirectory()) {
      throw new TypeError(`${key} must be an existing canonical absolute directory`);
    }
  }
  const ref = value.branch;
  if (!ref.startsWith('refs/heads/') || /[\x00-\x20\x7f~^:?*\\[]/.test(ref) ||
      ref.includes('..') || ref.includes('@{') || ref.endsWith('.') ||
      ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new TypeError('branch must be a complete refs/heads ref');
  }
  for (const key of ['expectedOld', 'targetOid']) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value[key])) throw new TypeError(`invalid ${key}`);
  }
  if (value.expectedOld.length !== value.targetOid.length) throw new TypeError('OID formats differ');
  return value;
}

/**
 * Independent write-ahead intent ledger; never executes Git or grants approval.
 * This ledger is not execution authorization (nor approval). created:true only
 * identifies a newly recorded intent; started must be durably CASed before any
 * externally authorized write. Reopening/repeating never authorizes retry.
 * Only the current live executor may mark started -> succeeded, after its own
 * successful Git write AND successful postcondition verification. Recovery must
 * never infer success from matching OIDs: observation is not attribution.
 * Interrupted intents deliberately retain their common-directory lock forever.
 */
export class OperationStore {
  constructor(filename, { readOnly = false } = {}) {
    text(filename, 'filename');
    if (filename === ':memory:') throw new TypeError('a durable filename is required');
    this.readOnly = readOnly;
    this.db = new DatabaseSync(filename, { readOnly });
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (readOnly) return;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS operations (
        requestKey TEXT PRIMARY KEY,
        action TEXT NOT NULL CHECK (action IN ('apply','revert')),
        taskId TEXT NOT NULL,
        commonGitDir TEXT NOT NULL,
        worktreeGitDir TEXT NOT NULL,
        project TEXT NOT NULL,
        branch TEXT NOT NULL,
        expectedOld TEXT NOT NULL,
        targetOid TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('intent','started','succeeded','not_applied','interrupted')),
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS operations_active_common
        ON operations(commonGitDir)
        WHERE phase IN ('intent','started','interrupted');
    `);
  }

  writable() {
    if (this.readOnly) throw new Error('operation store is read-only');
  }

  beginIntent(input) {
    this.writable();
    const value = binding(input);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getOperation(value.requestKey);
      if (existing) {
        if (fields.some(key => existing[key] !== value[key])) throw new Error('request key binding conflict');
        this.db.exec('COMMIT');
        return { operation: existing, created: false };
      }
      if (this.db.prepare(`SELECT requestKey FROM operations
          WHERE commonGitDir = ? AND phase IN ('intent','started','interrupted')`).get(value.commonGitDir)) {
        throw new Error('common Git directory has an active intent');
      }
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO operations (${fields.join(',')},phase,createdAt,updatedAt)
        VALUES (${fields.map(() => '?').join(',')},'intent',?,?)`)
        .run(...fields.map(key => value[key]), now, now);
      const operation = this.getOperation(value.requestKey);
      this.db.exec('COMMIT');
      return { operation, created: true };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getOperation(requestKey) {
    const row = this.db.prepare('SELECT * FROM operations WHERE requestKey = ?')
      .get(text(requestKey, 'requestKey'));
    return row ? { ...row } : null;
  }

  listOperations({ commonGitDir } = {}) {
    const rows = commonGitDir === undefined
      ? this.db.prepare('SELECT * FROM operations ORDER BY createdAt, requestKey').all()
      : this.db.prepare('SELECT * FROM operations WHERE commonGitDir = ? ORDER BY createdAt, requestKey')
        .all(text(commonGitDir, 'commonGitDir'));
    return rows.map(row => ({ ...row }));
  }

  /**
   * Atomic CAS; false means stale/absent. Caller must be the current live
   * executor for started -> succeeded and verify its write's postconditions.
   * Recovery may diagnose or mark interrupted, never replay or infer success.
   * intent -> not_applied is legal only before any write has started.
   */
  transition({ requestKey, from, to }) {
    this.writable();
    text(requestKey, 'requestKey');
    if (!Object.hasOwn(transitions, from) || !transitions[from].includes(to)) {
      throw new Error(`invalid operation transition: ${from} -> ${to}`);
    }
    return this.db.prepare(`UPDATE operations SET phase = ?, updatedAt = ?
      WHERE requestKey = ? AND phase = ?`)
      .run(to, new Date().toISOString(), requestKey, from).changes === 1;
  }

  close() {
    this.db.close();
  }
}
