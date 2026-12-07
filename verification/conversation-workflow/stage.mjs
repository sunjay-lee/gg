import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
export const tool = 'mcp_agent-team-conversation-workflow_workflow_team_run';
export function stage() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'conversation-workflow-')));
  const pkg = join(base, 'agent-team-conversation-workflow'), state = join(base, 'private'), root = join(base, 'project');
  for (const p of [pkg, state, root, join(state, 'ledger'), join(state, 'jobs')]) mkdirSync(p, { mode: 0o700 });
  execFileSync('git', ['init', '-q', root]);
  const source = dirname(fileURLToPath(import.meta.url));
  for (const f of ['cli.mjs', 'mock.mjs', 'README.md']) cpSync(join(source, f), join(pkg, f));
  for (const dir of ['backend', 'plugin/mcp']) cpSync(join(source, '../..', dir), join(pkg, dir), { recursive: true });
  mkdirSync(join(pkg, 'plugin/global'));
  cpSync(join(source, '../../plugin/global/model-catalog.mjs'), join(pkg, 'plugin/global/model-catalog.mjs'));
  const json = (name, value) => writeFileSync(name, JSON.stringify(value) + '\n', { mode: 0o600 });
  json(join(state, 'config.json'), { key: randomBytes(32).toString('hex'), root, pkg });
  writeFileSync(join(state, 'evidence.jsonl'), '', { mode: 0o600 });
  json(join(pkg, 'plugin.json'), { name: 'agent-team-conversation-workflow', version: '0.1.0', displayName: 'Conversation Workflow' });
  json(join(pkg, 'mcp_config.json'), { mcpServers: { workflow: { command: process.execPath,
    args: [join(pkg, 'cli.mjs'), 'mcp'], env: { CONVERSATION_WORKFLOW_STATE: state }, tools: { team_run: { eager: true } } } } });
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  json(join(pkg, 'hooks.json'), { 'agent-team-conversation-workflow': { PreToolUse: [{
    matcher: '^' + tool + '$', hooks: [{ type: 'command', timeout: 5,
      command: `CONVERSATION_WORKFLOW_STATE=${quote(state)} ${quote(process.execPath)} ${quote(join(pkg, 'cli.mjs'))} hook` }],
  }] } });
  // Executable wrapper pins Node rather than relying on an inherited PATH.
  writeFileSync(join(pkg, 'codex-mock'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(pkg, 'mock.mjs'))}\n`, { mode: 0o700 });
  return { base, package: pkg, project: root, state, tool };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(stage()));
