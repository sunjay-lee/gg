import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, realpathSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { tool } from './runtime.mjs';

const source = dirname(fileURLToPath(import.meta.url));
const repo = join(source, '../..');
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
export function stage() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'global-dispatch-')));
  const pkg = join(base, 'agent-team-global-dispatch');
  const state = join(base, 'private');
  const roots = ['A', 'B'].map(n => join(base, n));
  const dir = p => mkdirSync(p, { recursive: true, mode: 0o700 });
  const json = (p, v) => writeFileSync(p, JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });
  for (const p of [pkg, state, join(state, 'ledger'), join(state, 'server-state/presets'), ...roots]) dir(p);
  for (const root of roots) {
    writeFileSync(join(root, 'README.md'), `Synthetic project code: ${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
    execFileSync('git', ['init', '-q', root], { stdio: 'ignore' });
    json(join(state, 'server-state/presets', createHash('sha256').update(root).digest('hex') + '.json'), {
      version: 3, project: root, preset: 'default', entries: [{ id: 'default',
        bindings: Object.fromEntries(['explorer', 'reviewer', 'oracle'].map(r => [r, { provider: 'antigravity', tier: 'flash' }])) }],
    });
  }
  json(join(state, 'config.json'), { key: randomBytes(32).toString('hex'), roots });
  for (const f of ['cli.mjs', 'runtime.mjs', 'README.md']) copyFileSync(join(source, f), join(pkg, f));
  const files = ['backend/dispatch-binding.mjs', 'backend/route-bound-dispatch.mjs',
    'plugin/mcp/server.mjs', 'plugin/mcp/task-activity.mjs', 'plugin/mcp/project-scratch.mjs', 'plugin/mcp/background-client.mjs', 'plugin/mcp/presets.mjs', 'plugin/mcp/roles.mjs', 'plugin/mcp/siwc-run.mjs',
    'plugin/agents/gg-explorer-flash.md'];
  for (const f of files) {
    const target = f.startsWith('plugin/agents/') ? 'agents/gg-explorer-flash.md' : f;
    dir(dirname(join(pkg, target)));
    copyFileSync(join(repo, f), join(pkg, target));
  }
  json(join(pkg, 'plugin.json'), { name: 'agent-team-global-dispatch', version: '0.1.0',
    displayName: 'Synthetic Global Dispatch', description: 'Private two-project native Explorer acceptance only.' });
  json(join(pkg, 'mcp_config.json'), { mcpServers: { dispatch: {
    command: process.execPath, args: [join(pkg, 'cli.mjs'), 'mcp'], env: { GLOBAL_DISPATCH_STATE: state }, tools: { team_run: { eager: true } },
  } } });
  json(join(pkg, 'hooks.json'), { 'agent-team-global-dispatch': { PreToolUse: [{
    matcher: '^' + tool + '$', hooks: [{ type: 'command', timeout: 5,
      command: `GLOBAL_DISPATCH_STATE=${quote(state)} ${quote(process.execPath)} ${quote(join(pkg, 'cli.mjs'))} hook` }],
  }] } });
  dir(join(pkg, 'rules'));
  writeFileSync(join(pkg, 'rules/synthetic-dispatch.md'), `---\ntrigger: manual\n---\n\n# Manual synthetic acceptance only\nOnly when explicitly asked to test this package in one of its two staged A/B repositories, call ${tool} without business arguments. The host owns any toolSummary display requirement; if requested by the host, supply a short generic display summary. The plugin does not advertise that field and discards it at either endpoint, never using it for authorization. The trusted endpoints fix the synthetic task, explorer role and README.md; do not supply goal, role, files, paths or stamp. Never use in unrelated conversations. Do not print README codes into logs. A host_required response is not sub-session execution: explicitly invoke gg-explorer-flash via the host native subagent facility if the user requests execution, reading only the returned bound root's README.md. This is a role instruction, not an OS sandbox. Never substitute a role/model/provider. No always_on rule.\n`, { mode: 0o600 });
  return { base, package: pkg, projects: roots, tool };
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(stage()));
