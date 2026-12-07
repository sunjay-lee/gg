// Stage only the workspace plugin. Never modify Antigravity's application bundle.
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { inventory, layout, receiptName } from './project-install-layout.mjs';

const [workspace, binary] = process.argv.slice(2);
if (!workspace || !binary) {
  console.error('Usage: node scripts/install-project.mjs <workspace-root> <codex-executable>');
  process.exit(2);
}
const { root, name, serverKey, parent, dest } = layout(workspace);
const codex = realpathSync(binary);
if (!statSync(root).isDirectory() || !statSync(codex).isFile()) throw Error('Invalid workspace or executable');
accessSync(codex, constants.X_OK);
const git = spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
if (git.status !== 0 || realpathSync(git.stdout.trim()) !== root) throw Error('Choose the root of a trusted Git workspace');
const source = fileURLToPath(new URL('../plugin/', import.meta.url));
mkdirSync(parent, { recursive: true });
if (realpathSync(parent) !== parent) throw Error('Refusing symlinked install directory');
// lstat also detects dangling symlinks.
const entries = (await import('node:fs')).readdirSync(parent);
if (entries.includes('agent-team')) throw Error('Legacy agent-team installation present; refusing coexistence');
if (entries.includes(name)) throw Error(`Already installed: ${dest} (not overwritten)`);
if (existsSync(dest)) throw Error(`Already installed: ${dest} (not overwritten)`);
const stage = mkdtempSync(join(parent, '.agent-team-stage-'));
try {
  cpSync(source, stage, { recursive: true });
  inventory(stage);
  const manifestFile = join(stage, 'plugin.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  manifest.name = name;
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
  const file = join(stage, 'mcp_config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const servers = Object.values(config.mcpServers);
  if (servers.length !== 1) throw Error('Expected one Agent Team MCP server');
  const server = servers[0];
  config.mcpServers = { [serverKey]: server };
  server.command = process.execPath;
  server.env = { ...server.env, CODEX_BIN: codex, AGENT_TEAM_PROJECT_ROOT: root };
  if (process.env.AGENT_TEAM_CODEX_MODEL) server.env.AGENT_TEAM_CODEX_MODEL = process.env.AGENT_TEAM_CODEX_MODEL;
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  const check = spawnSync(process.env.AGY_BIN || 'agy', ['plugin', 'validate', stage, '--strict'], { stdio: 'inherit' });
  if (check.status !== 0) throw Error(`Plugin validation failed; verify AGY_BIN (${check.error?.message ?? check.status})`);
  writeFileSync(join(stage, receiptName), JSON.stringify({
    version: 1, root, name, files: inventory(stage)
  }, null, 2) + '\n');
  renameSync(stage, dest);
  console.log(`Installed ${dest}\nScoped to project ${root}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
