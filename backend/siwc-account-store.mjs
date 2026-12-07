import * as fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const fail = () => { throw new Error('SIWC account store rejected operation'); };
const text = x => typeof x === 'string' && x.length > 0 && x.length < 65536;
const copy = x => structuredClone(x);

/**
 * Backend-only capability. Never send this object, tickets, or readCredentials()
 * results to UI. Only snapshot() is a UI DTO. Caller must supply an exclusively
 * plugin-owned directory, not a shared runtime/home credentials directory.
 * Identity passed to commitAuthorization MUST already be cryptographically
 * validated by the authorization layer; this store does not validate ID tokens.
 */
export function createSiwcAccountStore({ pluginStateDir } = {}) {
  if (!text(pluginStateDir) || !path.isAbsolute(pluginStateDir)) fail();
  const dir = path.resolve(pluginStateDir);
  if (dir === '/' || dir.split(path.sep).some(p =>
    ['.codex', '.opencode', 'opencode'].includes(p))) fail();
  // Refuse symlink ancestry rather than following a redirect to external state.
  let current = path.parse(dir).root;
  for (const part of dir.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { if (!fs.lstatSync(current).isDirectory() || fs.lstatSync(current).isSymbolicLink()) fail(); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(current, { mode: 0o700 });
    }
  }
  const stat = fs.statSync(dir);
  if ((stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) fail();
  const file = path.join(dir, 'siwc-accounts.json');
  const lock = path.join(dir, '.siwc-accounts.lock');
  function load() {
    if (!fs.existsSync(file)) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || (st.mode & 0o077) || st.nlink !== 1 ||
          (process.getuid && st.uid !== process.getuid())) fail();
      const s = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (s.version !== 1 || !text(s.hostId) || !Number.isSafeInteger(s.revision) ||
          !Array.isArray(s.registrations)) fail();
      return s;
    } finally { fs.closeSync(fd); }
  }
  function save(s) {
    const temp = path.join(dir, `.siwc-${randomUUID()}.tmp`);
    let fd;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(s));
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(temp, file);
      const parent = fs.openSync(dir, 'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }
  function transact(fn) {
    // Cross-process exclusion; fail closed on contention/crash-left lock.
    fs.mkdirSync(lock, { mode: 0o700 });
    try {
      const s = load() ?? { version: 1, hostId: `urn:uuid:${randomUUID()}`,
        revision: 0, activeId: null, registrations: [] };
      const result = fn(s);
      save(s);
      return result;
    } finally { fs.rmdirSync(lock); }
  }
  transact(() => {});
  const tickets = new WeakMap();
  const publicAccount = r => ({ id: r.id, label: r.label, connected: !!r.tokens });
  const registration = (s, id) => {
    const r = s.registrations.find(r => r.id === id);
    if (!r) fail();
    return r;
  };
  function consume(s, ticket, kind) {
    const t = tickets.get(ticket);
    tickets.delete(ticket);
    if (!t || t.kind !== kind || t.revision !== s.revision) fail();
    return t;
  }
  function tokens(value) {
    if (!text(value?.access_token) || !text(value.refresh_token) ||
        !text(value.id_token) || value.token_type !== 'Bearer' ||
        !Number.isFinite(value.expires_at) || !Array.isArray(value.scopes) ||
        !value.scopes.every(text)) fail();
    return { access_token: value.access_token, refresh_token: value.refresh_token,
      id_token: value.id_token, token_type: 'Bearer',
      expires_at: value.expires_at, scopes: [...value.scopes] };
  }
  return Object.freeze({
    // Backend-only atomic read for cross-process session CAS; never a UI DTO.
    readSession() {
      const s = load();
      const r = s.registrations.find(r => r.id === s.activeId);
      return { revision: s.revision, id: s.activeId,
        credentials: r?.tokens ? copy({ clientId: r.clientId, ...r.tokens }) : null };
    },
    snapshot() {
      const s = load();
      return { activeId: s.activeId, accounts: s.registrations.map(publicAccount) };
    },
    beginAuthorization(id) {
      const s = load();
      const r = id === undefined ? null : registration(s, id);
      const ticket = Object.freeze({});
      tickets.set(ticket, { kind: 'authorization', revision: s.revision, id: r?.id });
      return { ticket, hostId: s.hostId, selected: r ? {
        clientId: r.clientId, issuer: r.issuer, subject: r.subject,
      } : undefined };
    },
    commitAuthorization(ticket, identity, credentials) {
      return transact(s => {
        const t = consume(s, ticket, 'authorization');
        if (identity?.issuer !== 'https://auth.openai.com' ||
            identity.hostId !== s.hostId || !text(identity.subject) ||
            !text(identity.clientId) || identity.clientId === 'dynamic_agent_client') fail();
        let r = t.id ? registration(s, t.id) : null;
        if (r && (r.issuer !== identity.issuer || r.subject !== identity.subject ||
            r.clientId !== identity.clientId)) fail();
        if (!r) {
          if (s.registrations.some(x => x.clientId === identity.clientId)) fail();
          r = { id: randomUUID(), label: `ChatGPT account ${s.registrations.length + 1}`,
            issuer: identity.issuer, subject: identity.subject, clientId: identity.clientId };
          s.registrations.push(r);
        }
        r.tokens = tokens(credentials);
        delete r.refreshLease;
        s.activeId = r.id; s.revision++;
        return publicAccount(r);
      });
    },
    readCredentials(id) {
      const s = load();
      const r = registration(s, id ?? s.activeId);
      return r.tokens ? copy({ clientId: r.clientId, ...r.tokens }) : null;
    },
    async refresh(id, exchange) {
      // Reserve persistently BEFORE network I/O. A second process cannot start
      // another rotating refresh; disconnect can still invalidate this result.
      const lease = randomUUID();
      const input = transact(s => {
        const r = registration(s, id);
        if (!r.tokens || r.refreshLease) fail();
        r.refreshLease = lease;
        return { revision: s.revision, credentials: copy({ clientId: r.clientId, ...r.tokens }) };
      });
      try {
        const replacement = await exchange(input.credentials);
        return transact(s => {
          const r = registration(s, id);
          if (s.revision !== input.revision || r.refreshLease !== lease || !r.tokens) fail();
          r.tokens = tokens(replacement); delete r.refreshLease;
          s.revision++;
          return publicAccount(r);
        });
      } finally {
        transact(s => {
          const r = registration(s, id);
          if (r.refreshLease === lease) delete r.refreshLease;
        });
      }
    },
    disconnect(id, { expectedRevision } = {}) {
      return transact(s => {
        if (expectedRevision !== undefined && s.revision !== expectedRevision) fail();
        // Even disconnect with no selected account invalidates initial callbacks.
        const selectedId = id ?? s.activeId;
        if (selectedId !== null) {
          const r = registration(s, selectedId);
          delete r.tokens; delete r.refreshLease;
          if (s.activeId === selectedId) s.activeId = null;
        }
        s.revision++;
        return { localDisconnected: true, upstreamRevocation: 'not_confirmed' };
      });
    },
  });
}
