import { randomBytes } from 'node:crypto';
import { identity } from './pane-replay.mjs';
import { historyReceipt } from './runtime.mjs';

export const activityTool = {
  name: 'team_activity_read',
  description: 'Refresh the authorized read-only activity pane.',
  inputSchema: { type: 'object', additionalProperties: false, oneOf:[{required:['lease']},{required:['restore']},{required:['job_id']}],
    properties: { job_id:{type:'string',maxLength:36},before:{type:'string',maxLength:60},restore:{const:true}, lease: { type: 'string', maxLength: 64 } } },
  _meta: { ui: { visibility: ['app'] } },
};
const reject = () => { throw Error('activity_read_rejected'); };
// Same-uid clients can forge host metadata: this is a scoped convenience
// capability, not a security boundary against a malicious local MCP client.
export function createLiveRead({ roots, rootAllowed, maxEntries = 32, ttlMs = 300000, restoreMs = 86400000, intervalMs = 1000, now = Date.now }) {
  const allowed = new Set(roots), leases = new Map();
  const permits = rootAllowed ?? (root => allowed.has(root));
  let closed = false;
  const prune = () => {
    for (const [key, entry] of leases) if (now() >= entry.restoreUntil) leases.delete(key);
  };
  return Object.freeze({
    // Only invoke after signer-verified successful history and receipt creation.
    issue(envelope, meta, read) {
      if (closed || !permits(envelope.root) || typeof read !== 'function') return;
      const id = identity(meta);
      if (!id || typeof envelope.conversationId !== 'string' || id.owner !== envelope.conversationId.toLowerCase()) return;
      prune();
      if (leases.size >= maxEntries) {
        const idle = [...leases].find(([,entry]) => now() >= entry.expires && !entry.busy);
        if (!idle) return;
        leases.delete(idle[0]);
      }
      const lease = randomBytes(32).toString('base64url');
      leases.set(lease, { ...id, conversationId: envelope.conversationId, root: envelope.root, read, restoreUntil: now() + restoreMs, expires: now() + ttlMs, next: -Infinity, busy: false });
      return lease;
    },
    // Reattach only to a snapshot already accepted by the replay cache.
    // Looking up a lease neither reads data nor refreshes its lifetime.
    existing(meta, { restore = false } = {}) {
      if (closed) return;
      prune();
      const id = identity(meta);
      if (!id) return;
      let latest, root;
      for (const [lease, entry] of leases) {
        if (entry.owner !== id.owner) continue;
        if (root !== undefined && root !== entry.root) return;
        root = entry.root;
        // An inconsistent enrolled raw spelling is ambiguous, not a fallback.
        if (entry.key !== id.key) return;
        latest = lease;
      }
      if (!latest) return;
      const entry = leases.get(latest);
      if (now() < entry.expires) return latest;
      if (!restore || entry.busy) return;
      // 只有宿主身份对应已验证快照才走此路径。复用原只读闭包，旧令牌始终失效。
      const fresh = randomBytes(32).toString('base64url');
      leases.delete(latest);
      entry.expires = now() + ttlMs;
      leases.set(fresh, entry);
      return fresh;
    },
    async poll(args, meta) {
      if (closed || !args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).length !== 1 || !Object.hasOwn(args, 'lease') ||
          typeof args.lease !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(args.lease)) reject();
      prune();
      const entry = leases.get(args.lease), id = identity(meta);
      if (!entry || now() >= entry.expires || !id || id.key !== entry.key || id.owner !== entry.owner ||
          entry.busy || now() < entry.next) reject();
      entry.busy = true; entry.next = now() + intervalMs;
      try {
        const result = historyReceipt(await entry.read());
        if (closed || now() >= entry.expires || leases.get(args.lease) !== entry) reject();
        entry.expires = now() + ttlMs;
        entry.restoreUntil = now() + restoreMs;
        return result;
      } finally { entry.busy = false; }
    },
    scope(lease) {
      const entry = leases.get(lease);
      if (entry) return { root:entry.root, conversationId:entry.conversationId };
    },
    revoke(lease) { leases.delete(lease); },
    close() { closed = true; leases.clear(); },
  });
}
