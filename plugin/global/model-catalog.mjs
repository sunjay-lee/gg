import { spawn } from 'node:child_process';

export const modelCatalogTool = {
  name: 'team_model_catalog_read', description: 'Read available Codex account models for the configuration pane. Does not start a thread or turn.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  _meta: { ui: { visibility: ['app'] } },
};
const unavailable = () => ({ status: 'unavailable', models: [], reason: 'Codex account model catalog unavailable.' });
export function readModelCatalog({ codexBin, codexHome, root, model, timeoutMs = 5000 }) {
  return new Promise(resolve => {
    let child, done = false, buffer = '', bytes = 0, next = 0, pages = 0;
    const pending = new Map(), cursors = new Set(), models = new Map();
    const finish = value => {
      if (done) return;
      done = true; clearTimeout(timer);
      child?.kill('SIGTERM');
      const killer = setTimeout(() => child?.kill('SIGKILL'), 200); killer.unref();
      resolve(value);
    };
    const timer = setTimeout(() => finish(unavailable()), timeoutMs);
    const rpc = (method, params, cb) => {
      const id = ++next; pending.set(id, cb);
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    };
    const page = cursor => {
      if (++pages > 16) return finish(unavailable());
      rpc('model/list', { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) }, result => {
        if (!result || !Array.isArray(result.data) || result.data.length > 100) return finish(unavailable());
        for (const row of result.data) {
          // model is the usable invocation ID; id can be an opaque catalog key.
          if (row?.model === 'no-model' || row?.id === 'no-model') continue;
          if (typeof row?.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(row.model) ||
              typeof row.displayName !== 'string' || !row.displayName.trim() || row.displayName.length > 160 ||
              /[\p{Cc}\p{Cf}]/u.test(row.displayName) || models.has(row.model) ||
              (row.hidden !== undefined && typeof row.hidden !== 'boolean')) return finish(unavailable());
          const hidden = row.hidden === true;
          models.set(row.model, { id: row.model, label: row.displayName, hidden,
            selectable: !hidden && (model === undefined || row.model === model) });
          if (models.size > 512) return finish(unavailable());
        }
        const cursor = result.nextCursor;
        if (cursor !== null && cursor !== undefined) {
          if (typeof cursor !== 'string' || !cursor || cursor.length > 4096 || cursors.has(cursor)) return finish(unavailable());
          cursors.add(cursor); return page(cursor);
        }
        finish({ status: 'ready', models: [...models.values()],
          ...(model !== undefined ? { reason: 'This installation enforces its configured Codex model; other account models cannot be selected.' } : {}) });
      });
    };
    try {
      child = spawn(codexBin, ['app-server'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', HOME: codexHome, CODEX_HOME: codexHome } });
      child.stderr.resume(); // Never retain account diagnostics.
      child.on('error', () => finish(unavailable()));
      child.on('exit', () => finish(unavailable()));
      child.stdin.on('error', () => finish(unavailable()));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (done) return;
        bytes += Buffer.byteLength(chunk); buffer += chunk;
        if (bytes > 1048576) return finish(unavailable());
        let end;
        while ((end = buffer.indexOf('\n')) !== -1 && !done) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          try {
            const message = JSON.parse(line);
            if (message.id === undefined && typeof message.method === 'string') continue;
            const cb = pending.get(message.id);
            if (!cb || message.error) return finish(unavailable());
            pending.delete(message.id); cb(message.result);
          } catch { finish(unavailable()); }
        }
      });
      rpc('initialize', { clientInfo: { name: 'agent_team_model_catalog', version: '1.0.0' } }, () => {
        child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
        page();
      });
    } catch { finish(unavailable()); }
  });
}
