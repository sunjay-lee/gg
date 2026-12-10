import { cpSync, mkdirSync, readFileSync, writeFileSync, realpathSync, lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rejectSymlinks } from './project-install-layout.mjs';

export const globalName = 'agent-team-global';
export const globalFiles = [
  'LICENSE', 'THIRD-PARTY.md', 'licenses/oh-my-opencode-slim-MIT.txt', 'plugin/rules', 'plugin/skills', 'plugin/agents', 'plugin/assets/logo.svg',
  'plugin/global/ACCOUNT-STATUS.md',
  ...['dispatch-binding', 'conversation-dispatch', 'conversation-tool-dispatch', 'conversation-run-router', 'team-history', 'scoped-preset-editor', 'preset-owner-registry', 'team-template-store', 'chatgpt-login'].map(n => `backend/${n}.mjs`),
  ...['account-store', 'authorization', 'tokens', 'loopback', 'models', 'inference', 'session-controller', 'control-page'].map(n => `backend/siwc-${n}.mjs`),
  'scripts/workspace-policy.mjs', 'backend/workspace-policy.mjs', 'backend/pending-team-config.mjs', 'backend/explorer-app-server.mjs', 'backend/explorer-project.mjs', 'backend/project-command.mjs','backend/host-command.mjs', 'backend/inference-transport.mjs', 'plugin/mcp/task-activity.mjs', 'plugin/mcp/project-scratch.mjs', 'plugin/global/history-cleanup.mjs', 'plugin/global/history-page.mjs',
  ...['roles', 'presets', 'background-client', 'server', 'siwc-run'].map(n => `plugin/mcp/${n}.mjs`),
  ...['runtime', 'cli', 'lifecycle-probe', 'pane-replay', 'live-read', 'durable-pane', 'preset-control', 'model-catalog', 'account-status'].map(n => `plugin/global/${n}.mjs`),
];
const fixerFiles = [
  'backend/engineering-direct.mjs','backend/engineering-live.mjs','backend/engineering-cache.mjs','backend/engineering-fixer.mjs','backend/engineering-workspace.mjs','backend/engineering-agent.mjs',
  'backend/external-work.mjs','backend/direct-work.mjs','backend/workspace-lock.mjs','backend/candidate-evidence.mjs','scripts/review-checkpoint.mjs', 'scripts/maintenance.mjs',
  ...['operation-store', 'maintenance-preflight', 'maintenance-execution', 'prepare-revert',
    'scoped-fixer', 'fixer-verifications', 'task-store', 'review-packet', 'review-result', 'run-review'].map(n => `backend/${n}.mjs`),
];
export function stageGlobal(dest, config, finalDest = dest, source = fileURLToPath(new URL('../', import.meta.url)), { experimentalTaskPane = false, experimentalTeamHistory = false, pluginAccount = false } = {}) {
  if (typeof experimentalTaskPane !== 'boolean' || typeof experimentalTeamHistory !== 'boolean' || (experimentalTaskPane && experimentalTeamHistory)) throw Error('Select at most one experimental pane (boolean)');
  const selectorMode = pluginAccount && experimentalTeamHistory;
  const actions = ['team_run', 'team_status', 'team_continue', ...(experimentalTeamHistory ? ['team_history'] : []), ...(pluginAccount ? ['team_explorer_wait','team_explorer_cancel','team_external'] : [])];
  rejectSymlinks(dest);
  if (lstatExists(dest)) throw Error('Stage destination exists');
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const relative of [...globalFiles, ...(experimentalTaskPane ? ['plugin/global/ui/task-snapshot.html'] : []), ...(experimentalTeamHistory ? ['plugin/global/ui/team-history.html', 'plugin/global/session-start.mjs', ...fixerFiles] : [])]) {
    // 选择器版只把编排规则交给选中的主管；其他安装模式继续使用原入口。
    if (selectorMode && relative === 'plugin/rules') continue;
    const from = join(source, relative);
    rejectSymlinks(from);
    const target = relative.match(/^plugin\/(rules|skills|agents|assets)\b/) ? relative.slice(7) : relative;
    mkdirSync(dirname(join(dest, target)), { recursive: true });
    cpSync(from, join(dest, target), { recursive: true });
  }
  if (selectorMode) {
    const rule = readFileSync(join(source, 'plugin/rules/team-orchestrator.md'), 'utf8');
    const instructions = rule.split('\n---\n')[1];
    if (!instructions?.trim()) throw Error('Missing team orchestration instructions');
    writeFileSync(join(dest, 'agents/gg-team.md'), [
      '---', 'name: gg-team', 'description: 团队协作 · Gemini 主管', 'mainAgent: true', 'subagent: false', '---', '',
      'Before assigning work, start from what the user needs to accomplish in their actual setting. Choose the simplest deliverable that meets that need. Include a safeguard when it addresses a concrete failure that would compromise the outcome or a stated constraint.', '',
      instructions.trim(), '',
      'For lazy tools, read the host-provided tool schema before first use. Call call_mcp_tool with ServerName="agent-team-global_team", ToolName, and Arguments matching that schema. Correct argument errors and retry.',
    ].join('\n') + '\n');
  }
  const manifest = JSON.parse(readFileSync(join(source, 'plugin/plugin.json')));
  manifest.name = globalName;
  manifest.logo = 'assets/logo.svg';
  writeFileSync(join(dest, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
  const args = [join(resolve(finalDest), 'plugin/global/cli.mjs'), 'mcp', '--config', resolve(config)];
  writeFileSync(join(dest, 'mcp_config.json'), JSON.stringify({ mcpServers: { team: {
    command: realpathSync(process.execPath), args,
    ...(pluginAccount ? {timeoutSeconds:-1} : {}),
    tools: selectorMode ? { team_history:{eager:true}, team_explorer_wait: {eager:true,background:'always'} } : Object.fromEntries(actions.map(t => [t, { eager: true, ...(t === 'team_explorer_wait' ? {background:'always'} : {}) }]))
  } } }, null, 2) + '\n');
  const contextHook = { type: 'command', command: [process.execPath, join(resolve(finalDest), 'plugin/global/session-start.mjs'), '--config', resolve(config)].map(shellQuote).join(' ') };
  writeFileSync(join(dest, 'hooks.json'), JSON.stringify({ [globalName]: { PreToolUse: [{
    matcher: selectorMode ? `^(?:mcp_agent-team-global_team_(${actions.join('|')})|call_mcp_tool)$` : `^mcp_agent-team-global_team_(${actions.join('|')})$`,
    hooks: [{ type: 'command', command: [process.execPath, join(resolve(finalDest), 'plugin/global/cli.mjs'), 'hook', '--config', resolve(config)].map(shellQuote).join(' ') }]
  }], ...(experimentalTeamHistory ? { SessionStart: [contextHook], ...(selectorMode ? {} : {PreInvocation: [contextHook]}) } : {}) } }, null, 2) + '\n');
}
export function lstatExists(path) { try { lstatSync(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } }
function shellQuote(s) { return `'${s.replaceAll("'", "'\\''")}'`; }
