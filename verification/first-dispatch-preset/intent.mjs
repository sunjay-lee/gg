import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requiredRoleIds as roleIds, nativeTiers } from '../../plugin/mcp/roles.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const shape = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
function snapshot(value) {
  if (!shape(value, roleIds)) throw Error('invalid bindings');
  // Same binding rules as presets.mjs; its private validator is not exported.
  return JSON.stringify(Object.fromEntries(roleIds.map(role => {
    const b = value[role];
    if (shape(b, ['provider', 'model']) && b.provider === 'codex' &&
        (b.model === null || typeof b.model === 'string' &&
         /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(b.model) &&
         !['__proto__', 'prototype', 'constructor'].includes(b.model))) {
      return [role, { provider: b.provider, model: b.model }];
    }
    if (shape(b, ['provider', 'tier']) && b.provider === 'antigravity' && nativeTiers.includes(b.tier)) {
      return [role, { provider: b.provider, tier: b.tier }];
    }
    throw Error('invalid binding');
  })));
}

/**
 * OFFLINE ONLY. All constructor inputs are trusted server dependencies, never
 * client claims. The caller independently knows the confirmation target.
 */
export class DeferredIntent {
  #db; #root; #host; #verify; #resolve; #beforeCommit;
  constructor({ filename, pinnedRoot, allowedRoots, hostUUID, verify, resolveDispatch,
    beforeCommit = () => {} }) {
    if (typeof pinnedRoot !== 'string' || !isAbsolute(pinnedRoot) ||
        realpathSync(pinnedRoot) !== pinnedRoot || !statSync(pinnedRoot).isDirectory() ||
        !Array.isArray(allowedRoots) || !allowedRoots.includes(pinnedRoot)) throw Error('root not allowed');
    if (typeof hostUUID !== 'string' || !uuid.test(hostUUID)) throw Error('exact host UUID required');
    if (typeof verify !== 'function' || typeof resolveDispatch !== 'function' ||
        typeof beforeCommit !== 'function') throw Error('trusted dependencies required');
    if (typeof filename !== 'string' || !filename || filename === ':memory:') throw Error('durable filename required');
    this.#root = pinnedRoot; this.#host = hostUUID;
    this.#verify = verify; this.#resolve = resolveDispatch; this.#beforeCommit = beforeCommit;
    this.#db = new DatabaseSync(filename);
    this.#db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS deferred_intents (
        root TEXT NOT NULL, host TEXT NOT NULL, revision INTEGER NOT NULL,
        snapshot TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','active')),
        PRIMARY KEY(root,host));`);
  }
  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#beforeCommit();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  inspect() {
    const row = this.#db.prepare('SELECT revision,snapshot,state FROM deferred_intents WHERE root=? AND host=?')
      .get(this.#root, this.#host);
    return row ? { revision: row.revision, bindings: JSON.parse(row.snapshot), state: row.state } : null;
  }
  confirm(input) {
    if (!shape(input, ['expectedRevision', 'reviewedBindings']) ||
        !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw Error('explicit confirmation required');
    const encoded = snapshot(input.reviewedBindings);
    return this.#transaction(() => {
      const current = this.inspect();
      // Retry of the same confirmation does not advance revision or demote active.
      if (current && current.revision === input.expectedRevision + 1 &&
          snapshot(current.bindings) === encoded) return current;
      if ((current?.revision ?? 0) !== input.expectedRevision) throw Error('stale revision');
      if (input.expectedRevision === Number.MAX_SAFE_INTEGER) throw Error('revision exhausted');
      this.#db.prepare(`INSERT INTO deferred_intents VALUES (?,?,?,?, 'pending')
        ON CONFLICT(root,host) DO UPDATE SET revision=excluded.revision,
          snapshot=excluded.snapshot,state='pending'`)
        .run(this.#root, this.#host, input.expectedRevision + 1, encoded);
      return this.inspect();
    });
  }
  async dispatch() {
    const reviewed = this.inspect();
    if (!reviewed) return this.#resolve({ root: this.#root, hostUUID: this.#host, intent: null });
    // Nothing supplied by a dispatch client is interpreted as proof.
    const proof = await this.#verify(Object.freeze({
      root: this.#root, hostUUID: this.#host, revision: reviewed.revision,
      bindings: JSON.parse(snapshot(reviewed.bindings)),
    }));
    if (!shape(proof, ['verified', 'root', 'hostUUID', 'revision']) || proof.verified !== true ||
        proof.root !== this.#root || proof.hostUUID !== this.#host ||
        proof.revision !== reviewed.revision) throw Error('intent verification failed');
    const active = this.#transaction(() => {
      const current = this.inspect();
      if (!current || current.revision !== reviewed.revision ||
          snapshot(current.bindings) !== snapshot(reviewed.bindings)) throw Error('intent changed');
      this.#db.prepare("UPDATE deferred_intents SET state='active' WHERE root=? AND host=?")
        .run(this.#root, this.#host);
      return this.inspect();
    });
    return this.#resolve({ root: this.#root, hostUUID: this.#host, intent: active });
  }
  close() { this.#db.close(); }
}
