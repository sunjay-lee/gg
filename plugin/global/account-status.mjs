import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { createChatgptLogin } from '../../backend/chatgpt-login.mjs';

// App visibility is NOT proof of a physical UI gesture. Deliberately no login
// tool: even forged userGesture/_meta arguments cannot initiate authentication.
export const accountStatusTool = {
  name: 'team_account_status_read',
  description: 'Read sanitized Codex account status for configuration. Never starts login or changes accounts.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  _meta: { ui: { visibility: ['app'] } },
};
export const externalLoginInstructions = 'If you choose to sign in, run codex login yourself in a terminal using this installation’s configured Codex executable and CODEX_HOME. Then refresh account status and model catalog. Do not replace an existing API-key account implicitly.';
// Input is exclusively readConfig's validated installation, never tool arguments
// or account/read fields. Commands are inert text for explicit terminal use.
export function accountCommands({ codexBin, codexHome }) {
  for (const path of [codexBin, codexHome]) {
    if (typeof path !== 'string' || !isAbsolute(path) || /[\p{Cc}\p{Cf}]/u.test(path)) {
      throw new Error('Invalid installation path');
    }
  }
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const prefix = `/usr/bin/env ${quote(`HOME=${codexHome}`)} ${quote(`CODEX_HOME=${codexHome}`)} ${quote(codexBin)}`;
  return { login: `${prefix} login`, logout: `${prefix} logout` };
}
const unavailable = () => ({ account: 'unknown' });

export function readAccountStatus({ codexBin, codexHome, root, timeoutMs = 5000 }) {
  return new Promise(resolve => {
    let child, done = false, buffer = '', bytes = 0, next = 0;
    const pending = new Map();
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const { reject } of pending.values()) reject(new Error('Account unavailable'));
      pending.clear();
      child?.kill('SIGTERM');
      const killer = setTimeout(() => child?.kill('SIGKILL'), 200);
      killer.unref();
      resolve(value);
    };
    const timer = setTimeout(() => finish(unavailable()), timeoutMs);
    const request = (method, params) => new Promise((resolve, reject) => {
      if (done || !['initialize', 'account/read'].includes(method)) return reject(new Error('Read only'));
      const id = ++next;
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
    try {
      child = spawn(codexBin, ['app-server'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', HOME: codexHome, CODEX_HOME: codexHome } });
      child.stderr.resume(); // Never retain or log raw account diagnostics.
      child.on('error', () => finish(unavailable()));
      child.on('exit', () => finish(unavailable()));
      child.stdin.on('error', () => finish(unavailable()));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (done) return;
        bytes += Buffer.byteLength(chunk);
        buffer += chunk;
        if (bytes > 65536) return finish(unavailable());
        let end;
        while ((end = buffer.indexOf('\n')) !== -1 && !done) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          try {
            const message = JSON.parse(line);
            if (message.id === undefined && typeof message.method === 'string') continue;
            const waiter = pending.get(message.id);
            if (!waiter || message.error) return finish(unavailable());
            pending.delete(message.id);
            waiter.resolve(message.result);
          } catch { finish(unavailable()); }
        }
      });
      void (async () => {
        await request('initialize', { clientInfo: { name: 'agent_team_account_status', version: '1.0.0' } });
        if (done) return;
        child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
        const adapter = createChatgptLogin({ transport: { request } });
        const status = await adapter.refresh();
        finish({ account: status.account });
      })().catch(() => finish(unavailable()));
    } catch { finish(unavailable()); }
  });
}
