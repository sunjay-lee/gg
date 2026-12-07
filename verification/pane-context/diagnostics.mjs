// Telemetry only. Fixed keys, bounded traversal, no arbitrary names or values.
export const diagnosticKey = 'gg/paneContext';
export function makeObserver(salt, digest) {
  const names = new Set(['conversationId', 'sessionId', 'paneId', 'viewId', 'workspaceId', 'threadId', '_meta', 'hostContext']);
  const candidates = new Set(['conversationId', 'sessionId', 'paneId', 'viewId', 'workspaceId', 'threadId']);
  return async function observe(value) {
    const rows = [];
    const seen = new WeakSet();
    let budget = 256;
    function safeName(key) {
      // Only the terminal alias survives; never disclose a namespace or extension name.
      const terminal = key.split(/[:/.]/).at(-1).replace(/[_-]/g, '').toLowerCase();
      return [...names].find(name => name.replace(/[_-]/g, '').toLowerCase() === terminal) || 'extension';
    }
    async function visit(v, path, depth) {
      if (!v || typeof v !== 'object' || depth > 5 || rows.length >= 24 || budget <= 0 || seen.has(v)) return;
      seen.add(v);
      for (const key of Object.getOwnPropertyNames(v).slice(0, 64)) {
        if (rows.length >= 24 || budget-- <= 0) break;
        const descriptor = Object.getOwnPropertyDescriptor(v, key);
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) continue;
        const alias = safeName(key);
        const item = descriptor.value, name = [...path, alias].join('.');
        const row = { name };
        if (candidates.has(alias) && typeof item === 'string' && item.length > 0 && item.length <= 4096)
          row.tag = (await digest(salt + '\0' + item)).slice(0, 24);
        if (alias !== 'extension') rows.push(row);
        await visit(item, [...path, alias], depth + 1);
      }
    }
    await visit(value, [], 0);
    return rows;
  };
}
