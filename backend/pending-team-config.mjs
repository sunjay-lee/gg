import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, chmodSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { roleIds } from '../plugin/mcp/roles.mjs';
import { installedTemplateLibrary, defaultTeamSnapshot } from './team-template-store.mjs';
import { validTeamSnapshot } from '../plugin/mcp/presets.mjs';
import { createScopedPresetEditor } from './scoped-preset-editor.mjs';
import { createPresetOwnerRegistry } from './preset-owner-registry.mjs';

function snapshot(value) {
  if (!validTeamSnapshot(value)) throw Error('Invalid team snapshot');
  return JSON.stringify(value);
}
const freeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze); Object.freeze(value);
  }
  return value;
};
const idOK = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(s);

/**
 * Private trusted-backend API, NOT a model tool or a default preset.
 * verifyEnrollment must synchronously authenticate an opaque host enrollment
 * (not text/model echoes) and return {scope,enrollmentId,newConversation,alreadyBound}.
 * Scope must be globally unique across projects/sessions. Register enrollment
 * before first dispatch; a follow-up can retry only that same enrollment.
 * Receiver must durably, idempotently apply handoff.id before ack(), and prevent
 * intervening binding changes. SQLite cannot atomically commit receiver storage.
 * ACK tombstones are retained until a durable external closure fence permits
 * compaction; pending expires, claimed work never becomes available to another
 * chat. Enrollment/handoff tables cap at 4096 and fail closed at capacity.
 */
export function createPendingTeamConfig({ stateDir, verifyEnrollment, verifyClosedScope, now = Date.now }) {
  if (!isAbsolute(stateDir) || realpathSync(stateDir) !== stateDir ||
      typeof verifyEnrollment !== 'function') throw Error('Invalid pending store configuration');
  const stat = lstatSync(stateDir);
  if (!stat.isDirectory() || stat.mode & 0o077 ||
      process.getuid && stat.uid !== process.getuid()) throw Error('State directory must be private');
  const path = join(stateDir, 'pending-team.sqlite');
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.mode & 0o077 ||
        process.getuid && file.uid !== process.getuid()) throw Error('Pending database must be private');
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS pending (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT, payload TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS handoffs (scope TEXT PRIMARY KEY, enrollment TEXT NOT NULL,
      id TEXT UNIQUE NOT NULL, payload TEXT, acked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS observed (scope TEXT PRIMARY KEY, enrollment TEXT NOT NULL);`);
  if (!db.prepare('PRAGMA table_info(pending)').all().some(c => c.name === 'target'))
    db.exec('ALTER TABLE pending ADD COLUMN target TEXT');
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  function expire() { db.prepare('DELETE FROM pending WHERE expires <= ?').run(now()); }
  function verify(credential) {
    const v = verifyEnrollment(credential);
    if (!v || !idOK(v.scope) || !idOK(v.enrollmentId) ||
        typeof v.newConversation !== 'boolean' || typeof v.alreadyBound !== 'boolean')
      throw Error('Verified host enrollment required');
    return v;
  }
  function handoff(row) {
    return freeze({ id: row.id, scope: row.scope, acknowledged: !!row.acked,
      snapshot: row.payload === null ? null : JSON.parse(row.payload) });
  }
  return Object.freeze({
    stage(value, { ttlMs = 300000, targetConversationId = null } = {}) {
      const payload = snapshot(value);
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86400000) throw Error('Invalid pending expiry');
      // Optional narrowing for trusted app gestures with independently supplied
      // host UUIDs. Normal config-only eligibility is generation-scoped, not
      // UUID-targeted; neither form grants project or dispatch access.
      if (targetConversationId !== null && (typeof targetConversationId !== 'string' ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(targetConversationId)))
        throw Error('Invalid target conversation');
      return tx(() => {
        const id = randomUUID(), expiresAt = now() + ttlMs;
        db.prepare('INSERT OR REPLACE INTO pending(slot,id,payload,expires,target) VALUES (1,?,?,?,?)')
          .run(id, payload, expiresAt, targetConversationId);
        return freeze({ id, expiresAt });
      });
    },
    // CAS prevents an abandoned selection's cancel from cancelling its replacement.
    cancel(id) {
      return tx(() => { expire(); return db.prepare('DELETE FROM pending WHERE id=?').run(id).changes === 1; });
    },
    pending() {
      return tx(() => {
        expire();
        const row = db.prepare('SELECT * FROM pending').get();
        return row ? freeze({ id: row.id, expiresAt: row.expires, snapshot: JSON.parse(row.payload) }) : null;
      });
    },
    prospective(conversationId, enrollment) {
      const handoff = db.prepare('SELECT payload FROM handoffs WHERE scope=? AND enrollment=? AND acked=0')
        .get(conversationId, enrollment.enrollmentId);
      const row = handoff ?? db.prepare('SELECT payload FROM pending WHERE id=? AND expires>? AND (target IS NULL OR target=?)')
        .get(enrollment.pendingGeneration, now(), conversationId);
      return row ? JSON.parse(row.payload) : null;
    },
    claim(credential, { firstDispatch = false, requireTarget = false, expectedGeneration } = {}) {
      const v = verify(credential);
      return tx(() => {
        const old = db.prepare('SELECT * FROM handoffs WHERE scope=?').get(v.scope);
        if (old) {
          if (old.enrollment !== v.enrollmentId) throw Error('Scope already enrolled');
          return handoff(old);
        }
        if (firstDispatch) {
          const seen = db.prepare('SELECT * FROM observed WHERE scope=?').get(v.scope);
          if (seen) return null;
          if (db.prepare('SELECT count(*) AS n FROM observed').get().n >= 4096)
            throw Error('Pending enrollment capacity reached');
          db.prepare('INSERT INTO observed VALUES (?,?)').run(v.scope, v.enrollmentId);
        }
        if (!v.newConversation || v.alreadyBound) return null;
        expire();
        const row = db.prepare('SELECT * FROM pending').get();
        if (!row) return null;
        if (expectedGeneration !== undefined && row.id !== expectedGeneration) return null;
        if ((requireTarget && row.target === null) ||
            (row.target !== null && row.target !== v.conversationId)) return null;
        if (db.prepare('SELECT count(*) AS n FROM handoffs').get().n >= 4096)
          throw Error('Pending handoff capacity reached');
        db.prepare('INSERT INTO handoffs(scope,enrollment,id,payload) VALUES (?,?,?,?)')
          .run(v.scope, v.enrollmentId, row.id, row.payload);
        db.prepare('DELETE FROM pending WHERE slot=1').run();
        return handoff(db.prepare('SELECT * FROM handoffs WHERE scope=?').get(v.scope));
      });
    },
    ack(credential, id) {
      const v = verify(credential);
      return tx(() => {
        const row = db.prepare('SELECT * FROM handoffs WHERE scope=?').get(v.scope);
        if (!row || row.enrollment !== v.enrollmentId || row.id !== id) throw Error('Unknown target handoff');
        db.prepare('UPDATE handoffs SET acked=1,payload=NULL WHERE scope=?').run(v.scope);
        return true;
      });
    },
    // Bounded ACK compaction: an irrevocable external closed-owner fence replaces
    // SQLite replay protection. Unacked work is never GC'd.
    compact() {
      return tx(() => {
        let removed = 0;
        // verifyClosedScope must check a durable irrevocable external fence.
        // This is never an age-based deletion of replay protection.
        if (typeof verifyClosedScope !== 'function') return removed;
        for (const row of db.prepare(`SELECT o.scope, o.enrollment FROM observed o
          LEFT JOIN handoffs h ON h.scope=o.scope WHERE h.scope IS NULL OR h.acked=1`).all()) {
          if (verifyClosedScope(row.scope, row.enrollment) !== true) continue;
          db.prepare('DELETE FROM handoffs WHERE scope=? AND acked=1').run(row.scope);
          db.prepare('DELETE FROM observed WHERE scope=?').run(row.scope);
          removed++;
        }
        return removed;
      });
    },
    close() { db.close(); },
  });
}

/**
 * Installed trusted SessionStart only. Capture current config generation, not a
 * claim or a permission. Replayed hooks cannot replace an existing enrollment.
 */
export function rememberPendingTeamSessionStart(config, { conversationId, workspacePaths }) {
  const pending = createPendingTeamConfig({ stateDir: config.stateDir, verifyEnrollment: () => null });
  try {
    const generation = pending.pending()?.id ?? null;
    createPresetOwnerRegistry(config).remember({
      conversationId, workspacePaths, newSession: true, pendingGeneration: generation,
    });
  } finally { pending.close(); }
}

// 同一读取入口供模型调用前和签名历史回执使用。预览不会占用其他新会话的首派资格。
function globalDefault(stateDir, model) {
  // 旧版独立路由器没有共享模板库，继续使用既有项目配置。
  if (!existsSync(join(stateDir, 'team-templates', 'templates.json'))) return null;
  return defaultTeamSnapshot(installedTemplateLibrary(stateDir, model).list());
}
export function availableDispatchRoles(config, root, conversationId) {
  if (!(config.currentWorkspace ? createPresetOwnerRegistry(config).resolve(conversationId)?.project === root : config.projects.includes(root))) throw Error('Unknown dispatch workspace');
  const editor = createScopedPresetEditor({ project: root, stateDir: config.stateDir, conversationId });
  const enrollment = createPresetOwnerRegistry(config).pendingEnrollment(conversationId);
  let snapshot;
  if (enrollment?.project === root && !editor.hasConversationState()) {
    const pending = createPendingTeamConfig({ stateDir: config.stateDir, verifyEnrollment: () => null });
    try { snapshot = pending.prospective(conversationId, enrollment); }
    finally { pending.close(); }
    snapshot ??= globalDefault(config.stateDir, config.model);
  }
  if (!snapshot) {
    const current = editor.read();
    snapshot = current.presets.find(preset => preset.id === current.active);
  }
  return roleIds.filter(id => ['codex', 'antigravity'].includes(snapshot.bindings[id]?.provider));
}

// Call only AFTER consuming an existing signed, workspace-authorized team_run.
// This is a config-only window, not universal main-role proof or a new grant.
// Bundled read_file-only children have no team_run surface. Of independently
// authorized eligible coordinators, the first run claims the single selection.
export function createPendingTeamFirstDispatchGate({ stateDir, key, projects, model, modelPolicy, currentWorkspace }) {
  const registry = createPresetOwnerRegistry({ stateDir, key, projects, currentWorkspace });
  return Object.freeze({
    accept({ root, conversationId, tool, forPlanning = false }) {
      if (tool !== 'team_run' && !(tool === 'team_history' && forPlanning === true)) return { applied: false };
      const owner = registry.resolve(conversationId);
      // A signed run authorizes execution, not configuration enrollment.
      // Unknown scopes route normally without creating owner/edit authority or
      // modifying pending lifecycle. Only SessionStart may enroll an owner.
      if (!owner) return { applied: false };
      if (owner.project !== root) throw Error('Pending owner unavailable');
      const enrollment = registry.pendingEnrollment(conversationId);
      const editor = createScopedPresetEditor({ project: root, stateDir, conversationId, model: modelPolicy === 'account-catalog' ? undefined : model });
      // Global scope is host conversation identity, never model-provided text.
      const scope = conversationId;
      const credential = {};
      const pending = createPendingTeamConfig({
        stateDir,
        verifyEnrollment: token => token === credential ? {
          scope, conversationId, enrollmentId: registry.pendingIdentity(conversationId),
          newConversation: !!enrollment, alreadyBound: !enrollment || editor.hasConversationState(),
        } : null,
        verifyClosedScope: candidate => registry.isPendingClosed(candidate),
      });
      try {
        pending.compact();
        const handoff = pending.claim(credential, {
          firstDispatch: true, expectedGeneration: enrollment?.pendingGeneration ?? null,
        });
        let applied = false;
        if (handoff && !handoff.acknowledged) {
          applied = editor.receivePending(handoff).applied;
          pending.ack(credential, handoff.id);
        } else if (!handoff && enrollment && !editor.hasConversationState()) {
          const snapshot = globalDefault(stateDir, model);
          if (snapshot) applied = editor.receivePending({ id: randomUUID(), snapshot }).applied;
        }
        // Close even when nothing was pending: later staging cannot seize an
        // already-started chat. Receiver receipt is durable before ACK/closure.
        registry.closePending(conversationId);
        pending.compact();
        return { applied };
      } finally { pending.close(); }
    },
  });
}
