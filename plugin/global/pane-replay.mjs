// Convenience binding, not a security boundary against a malicious same-uid MCP
// client. Only the signed dispatch authorizes reads; replay never dispatches.
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
function alias(key) {
  // Bounded ASCII identifiers only. Dots/slashes delimit namespace segments;
  // underscores/hyphens and case are diagnostic spelling variations of the
  // terminal alias, not permission to search nested objects.
  if (key.length > 192 || !/^[A-Za-z][A-Za-z0-9_-]*(?:[./][A-Za-z][A-Za-z0-9_-]*)*$/.test(key)) return false;
  const terminal = key.split(/[./]/).at(-1);
  return terminal.replace(/[_-]/g, '').toLowerCase() === 'conversationid';
}
export function identity(meta) {
  if (!plain(meta)) return;
  const keys = Object.keys(meta).filter(alias);
  if (keys.length !== 1) return;
  const key = keys[0], value = meta[key];
  if (typeof value !== 'string' || !uuid.test(value)) return;
  return { key, owner: value.toLowerCase() };
}

export function createPaneReplay({ roots, rootAllowed, maxEntries = 32, maxBytes = 1048576, maxBindings = 256 }) {
  const allowed = new Set(roots), bindings = new Map(), receipts = new Map();
  const permits = rootAllowed ?? (root => allowed.has(root));
  let bytes = 0, disabled = false;
  const remove = owner => {
    const old = receipts.get(owner);
    if (old) bytes -= Buffer.byteLength(old);
    receipts.delete(owner);
  };
  return Object.freeze({
    // Call ONLY after verified successful dispatch, receipt construction and send.
    delivered(envelope, meta, receipt) {
      if (disabled || !permits(envelope.root) || typeof envelope.conversationId !== 'string' || !uuid.test(envelope.conversationId)) return;
      const owner = envelope.conversationId.toLowerCase(), id = identity(meta);
      const previous = bindings.get(owner);
      remove(owner); // A fresh signed result must never leave stale data replayable.
      if (previous?.blocked) return;
      if (!previous && bindings.size >= maxBindings) {
        disabled = true; receipts.clear(); bindings.clear(); bytes = 0; return;
      }
      if (!id || id.owner !== owner || previous && (previous.root !== envelope.root || previous.key !== id.key)) {
        bindings.set(owner, { blocked: true }); return;
      }
      bindings.set(owner, { root: envelope.root, key: id.key });
      const serialized = JSON.stringify(receipt), size = Buffer.byteLength(serialized);
      if (size > maxBytes || maxEntries < 1) return;
      while (receipts.size >= maxEntries || bytes + size > maxBytes) remove(receipts.keys().next().value);
      receipts.set(owner, serialized); bytes += size;
    },
    replay(meta) {
      if (disabled) return;
      const id = identity(meta);
      if (!id) return;
      const binding = bindings.get(id.owner), serialized = receipts.get(id.owner);
      if (!binding || binding.blocked || binding.key !== id.key || !serialized) return;
      return JSON.parse(serialized);
    },
    forget(owner) {remove(owner.toLowerCase());},
    clear() { disabled = true; bindings.clear(); receipts.clear(); bytes = 0; },
  });
}
