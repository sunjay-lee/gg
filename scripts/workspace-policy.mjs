// 私有策略独立于安装收据，升级包时保留用户选择。
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileSync, renameSync, rmSync } from 'node:fs';
import { readConfig } from '../plugin/global/runtime.mjs';

const directory = join(homedir(), '.config', 'agent-team-global');
const file = join(directory, 'workspace-policy');
const [mode, ...extra] = process.argv.slice(2);
if (extra.length || !['current','allowlist','status'].includes(mode)) throw Error('Usage: workspace-policy.mjs current|allowlist|status');
const config = readConfig(join(directory, 'config.json'), mode === 'status' ? undefined : mode);
if (!config.pluginAccount) throw Error('Workspace policy requires a plugin-account installation');
if (mode === 'status') console.log(config.currentWorkspace ? 'current' : 'allowlist');
else {
  const temporary = join(directory, randomUUID() + '.tmp');
  try {
    writeFileSync(temporary, mode + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
  console.log('Workspace policy:', mode, '— restart Antigravity');
}
