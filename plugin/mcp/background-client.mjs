import net from 'node:net';
import { realpathSync } from 'node:fs';

// The socket and root are trusted launch configuration, never tool arguments.
// This verifies backend repository binding, NOT host conversation identity.
export const MAX_RESPONSE_BYTES = 6 * 1024 * 1024 + 65536;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cursorOK = value => typeof value === 'string' && value.length <= 512 &&
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value);
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function validList(value, limit) {
  return exact(value, ['items', 'nextCursor', 'hasMore']) &&
    Array.isArray(value.items) && value.items.length <= limit &&
    typeof value.hasMore === 'boolean' &&
    (value.hasMore ? value.items.length === limit && cursorOK(value.nextCursor) : value.nextCursor === null) &&
    new Set(value.items.map(item => item?.id)).size === value.items.length &&
    value.items.every(item => exact(item, ['id', 'summary', 'status', 'updated_at']) &&
      typeof item.id === 'string' && uuid.test(item.id) &&
      typeof item.summary === 'string' && Array.from(item.summary).length <= 160 &&
      !/[\p{Cc}\p{Cf}]/u.test(item.summary) &&
      ['queued', 'running', 'completed', 'blocked', 'interrupted', 'failed', 'cancelled'].includes(item.status) &&
      typeof item.updated_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item.updated_at) &&
      Number.isFinite(Date.parse(item.updated_at)));
}
export function backgroundRead({ socketPath, project, op, args, timeoutMs = 3000 }) {
  const failure = () => new Error('Background read unavailable or rejected');
  if (!socketPath || !['status', 'preview', 'list'].includes(op) ||
      !args || typeof args !== 'object' || Array.isArray(args)) return Promise.reject(failure());
  if (op === 'list' ? (
    Object.keys(args).some(key => !['limit', 'cursor'].includes(key)) ||
    (Object.hasOwn(args, 'limit') && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) ||
    (Object.hasOwn(args, 'cursor') && !cursorOK(args.cursor))
  ) : (Object.keys(args).length !== 1 || typeof args.job_id !== 'string' || !uuid.test(args.job_id))) {
    return Promise.reject(failure());
  }
  return new Promise((resolve, reject) => {
    let socket, timer, settled = false, size = 0;
    const chunks = [];
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      error ? reject(failure()) : resolve(result);
    };
    try {
      const canonical = realpathSync(project);
      socket = net.createConnection(socketPath);
      timer = setTimeout(() => finish(true), timeoutMs);
      socket.on('connect', () => socket.write(JSON.stringify(op === 'list' ? { op, ...args } : { op, id: args.job_id }) + '\n'));
      socket.on('error', () => finish(true));
      socket.on('close', () => finish(true));
      socket.on('data', chunk => {
        size += chunk.length;
        if (size > (op === 'list' ? 256 * 1024 : MAX_RESPONSE_BYTES)) return finish(true);
        chunks.push(chunk);
      });
      // Require EOF and exactly one frame; never return a partial response.
      socket.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          if (!text.endsWith('\n') || text.indexOf('\n') !== text.length - 1) return finish(true);
          const value = JSON.parse(text);
          if (value.ok !== true || typeof value.project !== 'string' ||
              value.project !== canonical || realpathSync(value.project) !== canonical ||
              !Object.hasOwn(value, 'result')) return finish(true);
          if (op === 'list' && !validList(value.result, args.limit ?? 20)) return finish(true);
          finish(false, value.result);
        } catch { finish(true); }
      });
    } catch { finish(true); }
  });
}
