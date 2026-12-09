import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, readFileSync, writeFileSync, fsyncSync, renameSync, unlinkSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { identity } from './pane-replay.mjs';
import { historyReceipt, sanitize } from './runtime.mjs';

const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
// Only the already sanitized history projection is persisted, never arbitrary
// receipt metadata, authorization stamps, leases, or executable readers.
function snapshot(receipt) {
  const b = receipt?._meta?.['gg/teamHistory'];
  if (!plain(b) || b.version !== 1 || !Number.isFinite(Date.parse(b.capturedAt)) ||
      !Array.isArray(b.roles) || b.roles.length > 16 || !Array.isArray(b.tasks) || b.tasks.length > 16) throw Error();
  const text = (v, max) => {
    if (typeof v !== 'string' || v.length > max) throw Error();
    return sanitize(v);
  };
  const bundle = {
    version: 1, capturedAt: new Date(b.capturedAt).toISOString(), preset: text(b.preset, 256),
    roles: b.roles.map(r => ({ id: text(r.id, 128), label: text(r.label, 256),
      model: r.model === null ? null : text(r.model, 256),
      ...(['host', 'codex', 'antigravity', 'disabled'].includes(r.source) ? { source: r.source } : {}),
      ...(['minimal','low','medium','high','xhigh'].includes(r.effort) ? {effort:r.effort} : {}),
      ...(['inherit', 'flash', 'pro'].includes(r.tier) ? { tier: r.tier } : {}) })),
    tasks: b.tasks.map(t => {
      if (!uuid.test(t.id) || !Array.isArray(t.turns) || t.turns.length > 32) throw Error();
      return { ...(t.paged===true?{paged:true,revision:text(t.revision,64)}:{}),id: t.id, role: text(t.role, 128), title: text(t.title, 512), status: text(t.status, 64),
        ...(typeof t.model === 'string' ? { model: text(t.model, 256) } : {}),
        ...(typeof t.requestedModel === 'string' ? { requestedModel: text(t.requestedModel, 256) } : {}),
        turns: t.turns.map(turn => {
          if (!Array.isArray(turn.answers) || turn.answers.length > 64) throw Error();
          return { goal: text(turn.goal, 8192), answers: turn.answers.map(a => text(a, 8192)),
            ...(turn.preview ? {preview:text(turn.preview,8192)} : {}),
            ...(Array.isArray(turn.updates) && turn.updates.length <= 64 ? {updates: turn.updates.map(u => {
              if (!Number.isSafeInteger(u.after) || u.after < 0 || u.after > turn.answers.length) throw Error();
              return {after:u.after, text:text(u.text,8192)};
            })} : {}),
            ...(Array.isArray(turn.phases) && turn.phases.length === turn.answers.length ?
              {phases:turn.phases.map(v => ['commentary','final_answer'].includes(v) ? v : null)} : {}),
            ...(['running', 'completed', 'failed', 'cancelled'].includes(turn.status) ? { status: turn.status } : {}) };
        }), truncated: t.truncated === true };
    }), truncated: b.truncated === true,
  };
  return historyReceipt({ structuredContent: bundle });
}

// Integrity and private permissions protect accidental disclosure/corruption,
// not a malicious same-uid client with access to the configuration signing key.
export function createDurablePane({ directory, roots, rootAllowed, key, now = Date.now, ttlMs = 86400000,
  maxEntries = 32, maxBindings = 256, maxBytes = 1048576 }) {
  const file = join(directory, 'pane-replay-v1.json'), lock = join(directory, 'pane-replay-v1.lock');
  const secret = createHmac('sha256', key).update('gg/durable-pane/key/v1').digest();
  const mac = value => createHmac('sha256', secret).update(value).digest('hex');
  const allowed = new Set(roots);
  const permits = rootAllowed ?? (root => allowed.has(root));
  let closed = false;
  const privateStat = (s, dir = false) => {
    if (s.uid !== process.getuid() || (s.mode & 0o777) !== (dir ? 0o700 : 0o600) ||
        !(dir ? s.isDirectory() : s.isFile())) throw Error();
  };
  function checkDirectory() {
    if (closed || realpathSync(directory) !== directory) throw Error();
    privateStat(lstatSync(directory), true);
  }
  function load() {
    let fd;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd); privateStat(stat);
      if (stat.size > maxBytes + 131072 || stat.nlink !== 1) throw Error();
      const signed = JSON.parse(readFileSync(fd, 'utf8'));
      if (typeof signed.payload !== 'string' || !/^[a-f0-9]{64}$/.test(signed.mac) ||
          !timingSafeEqual(Buffer.from(mac(signed.payload), 'hex'), Buffer.from(signed.mac, 'hex'))) throw Error();
      const state = JSON.parse(signed.payload);
      if (state.version !== 1 || !Number.isSafeInteger(state.clock) || state.clock < 0 ||
          !plain(state.bindings) || Object.keys(state.bindings).length > maxBindings) throw Error();
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, clock: 0, bindings: {} };
      throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  function save(state) {
    const payload = JSON.stringify(state), data = JSON.stringify({ payload, mac: mac(payload) });
    if (Buffer.byteLength(data) > maxBytes + 131072) throw Error();
    const temp = join(directory, `.pane-${randomBytes(16).toString('hex')}`);
    let fd;
    try {
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      writeFileSync(fd, data); fsyncSync(fd); closeSync(fd); fd = undefined;
      renameSync(temp, file);
    } finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temp); } catch {}
    }
  }
  function transaction(action, write = false) {
    let fd;
    try {
      checkDirectory();
      fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const state = load(), result = action(state);
      if (typeof write === 'function' ? write(result) : write) save(state);
      return result;
    } catch { return undefined; } finally {
      if (fd !== undefined) { closeSync(fd); try { unlinkSync(lock); } catch {} }
    }
  }
  function scope(meta) {
    const id = identity(meta);
    if (!id) return;
    return { owner: mac(`gg/durable-pane/owner/v1\0${id.owner}`),
      binding: mac(`gg/durable-pane/scope/v1\0${JSON.stringify([id.owner, id.key])}`), id };
  }
  function canonical(root) { return permits(root) && realpathSync(root) === root; }
  return Object.freeze({
    // Explicit maintenance: bounded by load's byte/binding limits, serialized
    // with writers, and never removes identity or ambiguity evidence.
    // Returns the number removed (zero does not rewrite), or undefined on failure.
    historyRoot(meta, registeredRoot) {
      const s=scope(meta);
      if (!s) return;
      return transaction(state=>{
        const record=state.bindings[s.owner];
        if (record && (record.blocked || record.binding!==s.binding ||
            registeredRoot && record.root!==registeredRoot)) return;
        const root=record?.root ?? registeredRoot;
        if (root && canonical(root)) return root;
      });
    },
    clearBatch(remove) {
      return transaction(state=>{
        const removed=new Set();
        const result=remove(id=>removed.add(id));
        if(removed.size)for(const record of Object.values(state.bindings)){
          record.sequence=++state.clock;
          const history=record.receipt?._meta?.['gg/teamHistory'];
          if(history)history.tasks=history.tasks.filter(task=>!removed.has(task.id));
        }
        return result;
      },Boolean);
    },
    clearHistory(meta,root,remove) {
      const s=scope(meta);
      if (!s) return;
      return transaction(state=>{
        const record=state.bindings[s.owner];
        if (!canonical(root) || record && (record.binding!==s.binding || record.root!==root || record.blocked)) return;
        if (!record && Object.keys(state.bindings).length>=maxBindings) return;
        const removedIds=new Set();
        const result=remove(id=>removedIds.add(id));
        const binding=record ?? (state.bindings[s.owner]={root,binding:s.binding});
        binding.sequence=++state.clock;
        const history=binding.receipt?._meta?.['gg/teamHistory'];
        if (history) history.tasks=history.tasks.filter(task=>!removedIds.has(task.id));
        return result;
      }, Boolean);
    },
    sweep() {
      return transaction(state => {
        const time = now();
        if (!Number.isFinite(time)) throw Error();
        let removed = 0;
        for (const record of Object.values(state.bindings)) {
          if (!plain(record)) throw Error();
          if (Object.hasOwn(record, 'receipt') &&
              (!Number.isFinite(record.expires) || time >= record.expires)) {
            delete record.receipt;
            removed++;
          }
        }
        return removed;
      }, removed => removed > 0);
    },
    // Reserve before starting a read. A late old signed/empty result cannot
    // overwrite a newer completed poll, including across independent processes.
    begin() {
      return transaction(state => {
        if (state.clock >= Number.MAX_SAFE_INTEGER) throw Error();
        return ++state.clock;
      }, true);
    },
    delivered(envelope, meta, receipt, ticket) {
      const s = scope(meta);
      if (!s || typeof envelope?.conversationId !== 'string' ||
          s.id.owner !== envelope.conversationId.toLowerCase() || !Number.isSafeInteger(ticket)) return;
      transaction(state => {
        if (!canonical(envelope.root) || ticket < 1 || ticket > state.clock) throw Error();
        let record = state.bindings[s.owner];
        if (record && (record.blocked || record.root !== envelope.root || record.binding !== s.binding)) {
          state.bindings[s.owner] = { blocked: true }; return;
        }
        if (!record) {
          if (Object.keys(state.bindings).length >= maxBindings) throw Error();
          record = state.bindings[s.owner] = { root: envelope.root, binding: s.binding, sequence: 0 };
        }
        if (ticket <= record.sequence) return;
        const clean = snapshot(receipt), captured = Date.parse(clean._meta['gg/teamHistory'].capturedAt);
        // Advance sequence even when an older capture is rejected.
        record.sequence = ticket;
        if (record.captured !== undefined && captured < record.captured) return;
        record.captured = captured; record.expires = now() + ttlMs;
        record.receipt = clean;
        const records = Object.values(state.bindings).filter(r => r.receipt).sort((a, b) => a.sequence - b.sequence);
        const bytes = () => Buffer.byteLength(JSON.stringify(state));
        while (records.length > maxEntries || bytes() > maxBytes) {
          const oldest = records.shift();
          if (!oldest) throw Error();
          delete oldest.receipt;
        }
      }, true);
    },
    replay(meta) {
      const s = scope(meta);
      if (!s) return;
      return transaction(state => {
        const record = state.bindings[s.owner];
        if (!record || record.blocked || record.binding !== s.binding || !canonical(record.root) ||
            !record.receipt || !Number.isFinite(record.expires) || now() >= record.expires) return;
        return snapshot(record.receipt);
      });
    },
    close() { closed = true; },
  });
}
