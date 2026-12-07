import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, realpathSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { tool } from './runtime.mjs';

const source = dirname(fileURLToPath(import.meta.url));
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
export function stage() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'conversation-check-')));
  const pkg = join(base, 'agent-team-conversation-check'), state = join(base, 'private'), root = join(base, 'project');
  const dir = p => mkdirSync(p, { recursive: true, mode: 0o700 });
  const json = (p, value) => writeFileSync(p, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  for (const p of [pkg, state, root, join(state, 'ledger')]) dir(p);
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' });
  json(join(state, 'config.json'), { key: randomBytes(32).toString('hex'), roots: [root] });
  writeFileSync(join(state, 'evidence.jsonl'), '', { mode: 0o600 });
  for (const f of ['cli.mjs', 'runtime.mjs', 'README.md']) {
    copyFileSync(join(source, f), join(pkg, f));
    chmodSync(join(pkg, f), 0o600);
  }
  for (const f of ['backend/conversation-dispatch.mjs', 'backend/dispatch-binding.mjs', 'plugin/mcp/roles.mjs']) {
    dir(dirname(join(pkg, f)));
    copyFileSync(join(source, '../..', f), join(pkg, f));
    chmodSync(join(pkg, f), 0o600);
  }
  json(join(pkg, 'plugin.json'), { name: 'agent-team-conversation-check', version: '0.1.0',
    displayName: 'Conversation Check', description: 'Temporary no-content conversation acceptance.' });
  json(join(pkg, 'mcp_config.json'), { mcpServers: { check: {
    command: process.execPath, args: [join(pkg, 'cli.mjs'), 'mcp'],
    env: { CONVERSATION_CHECK_STATE: state }, tools: { team_run: { eager: true } },
  } } });
  json(join(pkg, 'hooks.json'), { 'agent-team-conversation-check': { PreToolUse: [{
    matcher: '^' + tool + '$', hooks: [{ type: 'command', timeout: 5,
      command: `CONVERSATION_CHECK_STATE=${quote(state)} ${quote(process.execPath)} ${quote(join(pkg, 'cli.mjs'))} hook` }],
  }] } });
  return { base, package: pkg, project: root, state, tool };
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(stage()));
