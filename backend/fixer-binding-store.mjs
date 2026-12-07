import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const MAX_FIXER_THREAD_ID_BYTES = 200;
const fields = ['project', 'taskId', 'role', 'threadId', 'baseline', 'checkpointCommit'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function projectPath(project) {
  if (typeof project !== 'string' || !isAbsolute(project) ||
      realpathSync(project) !== project || !statSync(project).isDirectory()) {
    throw new TypeError('project must be an existing canonical absolute directory');
  }
  return project;
}

function taskId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new TypeError('taskId must be a lowercase UUID');
  return id;
}

function binding(input) {
  if (!input || Object.keys(input).some(key => !fields.includes(key))) {
    throw new TypeError('unexpected binding fields');
  }
  projectPath(input.project);
  taskId(input.taskId);
  if (input.role !== 'fixer') throw new TypeError('role must be fixer');
  if (typeof input.threadId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(input.threadId)) {
    throw new TypeError('threadId must be 1-200 ASCII letters, digits, underscores or hyphens');
  }
  for (const key of ['baseline', 'checkpointCommit']) {
    if (typeof input[key] !== 'string' || !oid.test(input[key])) throw new TypeError(`invalid ${key}`);
  }
  if (input.baseline.length !== input.checkpointCommit.length) throw new TypeError('OID formats differ');
  return Object.fromEntries(fields.map(key => [key, input[key]]));
}

/**
 * Trusted-host-only ledger, not a model tool or an authorization boundary.
 * The host must obtain threadId from its real thread creation result and OIDs
 * from the exact candidate. Syntax checks cannot prove thread provenance.
 * No thread is created/resumed here; recording/reading never authorizes writes.
 * Each task identifies one immutable candidate; revisions require a new task.
 */
export class FixerBindingStore {
  #db;
  #readOnly;

  constructor(filename, { readOnly = false } = {}) {
    if (typeof filename !== 'string' || !filename.trim() || filename === ':memory:') {
      throw new TypeError('a durable filename is required');
    }
    this.#readOnly = readOnly;
    this.#db = new DatabaseSync(filename, { readOnly });
    this.#db.exec('PRAGMA busy_timeout = 5000;');
    if (readOnly) return;
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS fixer_bindings (
        project TEXT NOT NULL,
        taskId TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role = 'fixer'),
        threadId TEXT NOT NULL,
        baseline TEXT NOT NULL,
        checkpointCommit TEXT NOT NULL,
        PRIMARY KEY (project, taskId)
      );
      CREATE TRIGGER IF NOT EXISTS fixer_bindings_no_update
        BEFORE UPDATE ON fixer_bindings BEGIN
          SELECT RAISE(ABORT, 'immutable fixer binding');
        END;
      CREATE TRIGGER IF NOT EXISTS fixer_bindings_no_delete
        BEFORE DELETE ON fixer_bindings BEGIN
          SELECT RAISE(ABORT, 'immutable fixer binding');
        END;
    `);
  }

  recordOriginalFixer(input) {
    if (this.#readOnly) throw new Error('fixer binding store is read-only');
    const value = binding(input);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.resolveOriginalFixer({ project: value.project, id: value.taskId });
      if (existing && fields.some(key => existing[key] !== value[key])) {
        throw new Error('original fixer binding conflict');
      }
      if (!existing) {
        this.#db.prepare(`INSERT INTO fixer_bindings (${fields.join(',')})
          VALUES (${fields.map(() => '?').join(',')})`).run(...fields.map(key => value[key]));
      }
      this.#db.exec('COMMIT');
      return existing ?? value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  resolveOriginalFixer({ project, id }) {
    const row = this.#db.prepare(`SELECT ${fields.join(',')} FROM fixer_bindings
      WHERE project = ? AND taskId = ?`).get(projectPath(project), taskId(id));
    return row ? { ...row } : null;
  }

  close() {
    this.#db.close();
  }
}
