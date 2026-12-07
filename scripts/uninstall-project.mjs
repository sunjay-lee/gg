// Quarantine only a verified installation; never delete task or login data.
import { lstatSync, mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { inventory, layout, receiptName, rejectSymlinks } from './project-install-layout.mjs';

const [workspace, ...extra] = process.argv.slice(2);
if (!workspace || extra.length) {
  console.error('Usage: node scripts/uninstall-project.mjs <workspace-root>');
  process.exit(2);
}
const { root, name, serverKey, dest } = layout(workspace);
rejectSymlinks(dest);
if (!lstatSync(dest).isDirectory()) throw Error('Missing installation directory');
const receiptFile = join(dest, receiptName);
rejectSymlinks(receiptFile);
const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
if (receipt.version !== 1 || receipt.root !== root || receipt.name !== name) throw Error('Installation receipt binding mismatch');
if (JSON.stringify(inventory(dest)) !== JSON.stringify(receipt.files)) throw Error('Installed files changed; refusing uninstall');
const manifest = JSON.parse(readFileSync(join(dest, 'plugin.json'), 'utf8'));
const config = JSON.parse(readFileSync(join(dest, 'mcp_config.json'), 'utf8'));
if (manifest.name !== name || Object.keys(config.mcpServers).length !== 1 ||
    config.mcpServers[serverKey]?.env?.AGENT_TEAM_PROJECT_ROOT !== root) throw Error('Installed project binding mismatch');
const backup = mkdtempSync(join(root, '.agents', '.agent-team-uninstalled-'));
renameSync(dest, join(backup, name));
console.log(`Uninstalled ${dest}\nPreserved backup: ${join(backup, name)}`);
