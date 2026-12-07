#!/usr/bin/env node
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, copyFileSync, writeFileSync, chmodSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tool } from './binding.mjs';

const source = dirname(fileURLToPath(import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
export function stage(root) {
  root = realpathSync(root);
  chmodSync(root, 0o700);
  const plugin = join(root, 'agent-team-binding-check');
  const state = join(root, 'state');
  const projects = { A: join(root, 'A'), B: join(root, 'B') };
  for (const path of [plugin, state, ...Object.values(projects)]) mkdirSync(path, { mode: 0o700 });
  mkdirSync(join(state, 'ledger'), { mode: 0o700 });
  const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  json(join(state, 'config.json'), { key: randomBytes(32).toString('hex'), projects: Object.entries(projects).map(([label, path]) => ({ label, path })) });
  for (const file of ['cli.mjs', 'binding.mjs', 'plugin.json', 'README.md']) copyFileSync(join(source, file), join(plugin, file));
  json(join(plugin, 'mcp_config.json'), { mcpServers: { binding: {
    command: process.execPath, args: [join(plugin, 'cli.mjs'), 'mcp'],
    env: { BINDING_CHECK_STATE: state }, tools: { binding_check: { eager: true } },
  } } });
  json(join(plugin, 'hooks.json'), { 'agent-team-binding-check': { PreToolUse: [{
    matcher: '^' + tool + '$', hooks: [{ type: 'command', timeout: 5,
      command: `BINDING_CHECK_STATE=${quote(state)} ${quote(process.execPath)} ${quote(join(plugin, 'cli.mjs'))} hook` }],
  }] } });
  return { plugin, state, projects, tool };
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = mkdtempSync(join(tmpdir(), 'binding-check-stage-'));
  console.log(JSON.stringify(stage(root), null, 2));
}
