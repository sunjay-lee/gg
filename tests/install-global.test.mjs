import { tmpdir } from 'node:os';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installGlobal, globalLayout } from '../scripts/install-global.mjs';
import { uninstallGlobal } from '../scripts/uninstall-global.mjs';
import { presetStore } from '../plugin/mcp/presets.mjs';

function fixture() {
  const temp = mkdtempSync(join(tmpdir(), 'global packaging-'));
  const home = join(temp, 'home'), project = join(temp, 'project'), codexHome = join(temp, 'codex');
  for (const p of [home, project, codexHome]) mkdirSync(p);
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  return { temp, home, project, options: { home, projects: [project], codexBin: process.execPath, model: 'test-model', codexHome } };
}
test('global staging is allowlisted, private, scoped and seeds explicit mixed roles', () => {
  const f = fixture();
  try {
    const dest = installGlobal(f.options), { privateDir } = globalLayout(f.home);
    assert.equal(dest, join(f.home, '.gemini/config/plugins/agent-team-global'));
    assert.equal(existsSync(join(f.home, '.agents')), false);
    const config = JSON.parse(readFileSync(join(privateDir, 'config.json')));
    assert.equal(statSync(privateDir).mode & 0o777, 0o700);
    assert.equal(statSync(join(privateDir, 'config.json')).mode & 0o777, 0o600);
    for (const key of ['ledger', 'stateDir']) {
      assert.equal(statSync(config[key]).mode & 0o777, 0o700);
      assert.equal(statSync(config[key]).isDirectory(), true);
    }
    assert.equal(config.ledger, join(privateDir, 'ledger'));
    assert.equal(config.stateDir, join(privateDir, 'jobs'));
    assert.match(config.key, /^[a-f0-9]{64}$/);
    assert.deepEqual(config.projects, [f.project]);
    assert.equal(config.codexHome, f.options.codexHome);
    assert.equal(config.model, 'test-model');
    assert.equal(Object.hasOwn(config, 'modelPolicy'), false);
    assert.equal(Object.hasOwn(config, 'experimentalTaskPane'), false);
    assert.equal(existsSync(join(dest, 'plugin/global/ui/task-snapshot.html')), false);
    const presets = presetStore(f.project, config.stateDir);
    assert.deepEqual(presets.binding('explorer'), { preset: 'mixed-team', provider: 'antigravity', tier: 'flash' });
    assert.deepEqual(presets.binding('reviewer'), { preset: 'mixed-team', provider: 'codex', model: 'test-model' });
    assert.deepEqual(presets.binding('oracle'), { preset: 'mixed-team', provider: 'antigravity', tier: 'pro' });
    const manifest = JSON.parse(readFileSync(join(dest, 'plugin.json')));
    assert.equal(manifest.name, 'agent-team-global');
    const mcp = JSON.parse(readFileSync(join(dest, 'mcp_config.json')));
    assert.deepEqual(Object.keys(mcp.mcpServers), ['team']);
    assert.deepEqual(mcp.mcpServers.team.args, [join(dest, 'plugin/global/cli.mjs'), 'mcp', '--config', join(privateDir, 'config.json')]);
    assert.deepEqual(mcp.mcpServers.team.tools, { team_run: { eager: true }, team_status: { eager: true }, team_continue: { eager: true } });
    const hook = JSON.parse(readFileSync(join(dest, 'hooks.json')))['agent-team-global'].PreToolUse[0];
    const regex = new RegExp(hook.matcher);
    for (const tool of ['team_run', 'team_status', 'team_continue']) assert.equal(regex.test(`mcp_agent-team-global_team_${tool}`), true);
    for (const name of ['Bash', 'team_run', 'mcp_other_team_team_run', 'mcp_agent-team-global_team_team_run_extra']) assert.equal(regex.test(name), false);
    assert.ok(hook.hooks[0].command.includes(`'${join(dest, 'plugin/global/cli.mjs')}' 'hook' '--config' '${join(privateDir, 'config.json')}'`));
    for (const path of ['rules', 'skills', 'agents', 'backend/conversation-tool-dispatch.mjs', 'plugin/mcp/server.mjs']) assert.ok(existsSync(join(dest, path)));
    for (const path of ['plugin/ui', 'plugin/mcp_config.json', 'backend/local-service.mjs', 'backend/task-store.mjs']) assert.equal(existsSync(join(dest, path)), false);
    assert.throws(() => installGlobal(f.options), /refusing overwrite/);
    // Runtime data is not installer-owned inventory and must not be traversed.
    symlinkSync(f.project, join(config.stateDir, 'runtime-link'));
    const quarantine = uninstallGlobal(f.home);
    assert.equal(quarantine.startsWith(join(f.home, '.gemini/config/plugins/')), false);
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(privateDir), false);
    assert.equal(JSON.parse(readFileSync(join(quarantine, 'private/config.json'))).key, config.key);
    assert.throws(() => uninstallGlobal(f.home));
    installGlobal(f.options);
    assert.notEqual(JSON.parse(readFileSync(join(privateDir, 'config.json'))).key, config.key);
  } finally { rmSync(f.temp, { recursive: true, force: true }); }
});
test('account model selection is explicit new-install opt-in, not a rewrite of existing pinned configuration', () => {
  const f=fixture();
  try {
    const script=fileURLToPath(new URL('../scripts/install-global.mjs',import.meta.url));
    const args=['--home',f.home,'--account-models','--project',f.project,'--codex-bin',process.execPath,
      '--model',f.options.model,'--codex-home',f.options.codexHome];
    const result=spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    const configPath=join(globalLayout(f.home).privateDir,'config.json');
    const before=readFileSync(configPath,'utf8'), config=JSON.parse(before);
    assert.equal(config.modelPolicy,'account-catalog');
    assert.equal(config.model,f.options.model);
    assert.equal(existsSync(join(config.stateDir,'team-templates')),false);
    assert.notEqual(spawnSync(process.execPath,[script,...args],{encoding:'utf8'}).status,0);
    assert.equal(readFileSync(configPath,'utf8'),before);
  } finally {rmSync(f.temp,{recursive:true,force:true});}
});
test('experimental pane placement is a boolean CLI opt-in without new registrations', () => {
  const f = fixture();
  try {
    const script = fileURLToPath(new URL('../scripts/install-global.mjs', import.meta.url));
    const args = ['--home', f.home, '--experimental-task-pane', '--project', f.project,
      '--codex-bin', process.execPath, '--model', f.options.model, '--codex-home', f.options.codexHome];
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: f.home } });
    assert.equal(result.status, 0, result.stderr);
    const { dest, privateDir } = globalLayout(f.home);
    assert.equal(JSON.parse(readFileSync(join(privateDir, 'config.json'))).experimentalTaskPane, true);
    assert.ok(existsSync(join(dest, 'plugin/global/ui/task-snapshot.html')));
    assert.deepEqual(readFileSync(join(dest, 'plugin/global/ui/task-snapshot.html')),
      readFileSync(new URL('../plugin/global/ui/task-snapshot.html', import.meta.url)));
    const manifest = JSON.parse(readFileSync(join(dest, 'plugin.json')));
    assert.equal(Object.hasOwn(manifest, 'ui'), false);
    const mcp = JSON.parse(readFileSync(join(dest, 'mcp_config.json')));
    assert.deepEqual(Object.keys(mcp.mcpServers), ['team']);
    assert.deepEqual(Object.keys(mcp.mcpServers.team.tools), ['team_run', 'team_status', 'team_continue']);
    const hooks = JSON.parse(readFileSync(join(dest, 'hooks.json')));
    assert.deepEqual(Object.keys(hooks), ['agent-team-global']);
    assert.equal(hooks['agent-team-global'].PreToolUse.length, 1);
    assert.equal(hooks['agent-team-global'].PreToolUse[0].matcher, '^mcp_agent-team-global_team_(team_run|team_status|team_continue)$');
    const extra = fixture();
    try {
      assert.throws(() => installGlobal({ ...extra.options, experimentalTaskPane: 'true' }), /must be boolean/);
      const bad = spawnSync(process.execPath, [script, '--experimental-task-pane', 'false', ...args.filter(a => a !== '--experimental-task-pane')], { encoding: 'utf8', env: { ...process.env, HOME: extra.home } });
      assert.notEqual(bad.status, 0);
      assert.equal(existsSync(globalLayout(extra.home).dest), false);
    } finally { rmSync(extra.temp, { recursive: true, force: true }); }
  } finally { rmSync(f.temp, { recursive: true, force: true }); }
});
test('history installer stages only the right pane and its exact hook registration', () => {
  const f = fixture();
  try {
    assert.throws(() => installGlobal({ ...f.options, experimentalTeamHistory: true, experimentalTaskPane: true }));
    const dest = installGlobal({ ...f.options, experimentalTeamHistory: true });
    const tools = JSON.parse(readFileSync(join(dest, 'mcp_config.json'))).mcpServers.team.tools;
    assert.deepEqual(tools.team_history, { eager: true });
    const [hook] = JSON.parse(readFileSync(join(dest, 'hooks.json')))['agent-team-global'].PreToolUse;
    assert.ok(new RegExp(hook.matcher).test('mcp_agent-team-global_team_team_history'));
    assert.ok(!new RegExp(hook.matcher).test('mcp_agent-team-global_team_team_history_status'));
    assert.deepEqual(readFileSync(join(dest, 'plugin/global/ui/team-history.html')),
      readFileSync(new URL('../plugin/global/ui/team-history.html', import.meta.url)));
    assert.equal(existsSync(join(dest, 'plugin/global/ui/task-snapshot.html')), false);
  } finally { rmSync(f.temp, { recursive: true, force: true }); }
});
test('global lifecycle refuses changed files/config, private collisions and symlinks', () => {
  for (const scenario of ['package', 'config', 'private', 'symlink']) {
    const f = fixture();
    try {
      const { dest, privateDir } = globalLayout(f.home);
      if (scenario === 'private') {
        mkdirSync(privateDir, { recursive: true });
        writeFileSync(join(privateDir, 'keep'), 'keep');
        assert.throws(() => installGlobal(f.options));
        assert.equal(readFileSync(join(privateDir, 'keep'), 'utf8'), 'keep');
      } else if (scenario === 'symlink') {
        mkdirSync(join(f.home, '.gemini'));
        symlinkSync(f.project, join(f.home, '.gemini/config'));
        assert.throws(() => installGlobal(f.options), /symlink/);
      } else {
        installGlobal(f.options);
        writeFileSync(scenario === 'package' ? join(dest, 'plugin.json') : join(privateDir, 'config.json'), '{}');
        assert.throws(() => uninstallGlobal(f.home), /Modified/);
        assert.ok(existsSync(dest));
        assert.ok(existsSync(privateDir));
      }
    } finally { rmSync(f.temp, { recursive: true, force: true }); }
  }
});
