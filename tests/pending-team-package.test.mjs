import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { stageGlobal } from '../scripts/stage-global.mjs';
import { createPendingTeamConfig } from '../backend/pending-team-config.mjs';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { requiredRoleIds } from '../plugin/mcp/roles.mjs';
import { createScopedPresetEditor } from '../backend/scoped-preset-editor.mjs';
import { createPresetOwnerRegistry } from '../backend/preset-owner-registry.mjs';

const bindings = tier => Object.fromEntries(requiredRoleIds.map(role => [role, { provider: 'antigravity', tier }]));

// Packaged hooks and server, synthetic host metadata. No desktop deployment,
// actual model, Codex execution, user workspace, or main-role proof.
test('packaged new-session generation survives history-first and configures first signed native run only', { timeout: 15000 }, async t => {
  const base = mkdtempSync(join(tmpdir(), 'pending-package-'));
  let child, pending;
  t.after(async () => {
    if (child && child.exitCode === null) {
      const exit = once(child, 'exit'); child.stdin.end(); await exit;
    }
    pending?.close();
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, 'state'), ledger = join(base, 'ledger'), codexHome = join(base, 'codex');
  for (const p of [stateDir, ledger, codexHome]) mkdirSync(p, { mode: 0o700 });
  const root = join(base, 'empty-project');
  execFileSync('git', ['init', '-q', root]);
  const config = { version: 1, key: 'c'.repeat(64), stateDir, ledger, projects: [root],
    codexBin: '/usr/bin/false', codexHome, model: 'unused-native-only',
    experimentalTeamHistory: true };
  const configPath = join(base, 'config.json');
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const pkg = join(base, 'package');
  stageGlobal(pkg, configPath, pkg, undefined, { experimentalTeamHistory: true });
  const load = path => JSON.parse(readFileSync(join(pkg, path), 'utf8'));
  const manifest = load('plugin.json'), hooks = load('hooks.json')[manifest.name];
  const [serverName, spec] = Object.entries(load('mcp_config.json').mcpServers)[0];
  const full = tool => `mcp_${manifest.name}_${serverName}_${tool}`;
  // Verify packaged child capability declarations do not expose team_run.
  for (const file of readdirSync(join(pkg, 'agents'))) {
    const text = readFileSync(join(pkg, 'agents', file), 'utf8');
    const front = text.split('---')[1];
    assert.match(front, /tools:\n  - read_file\n/);
    assert.ok(!front.includes('team_run'));
  }
  const hook = (command, input) => {
    const result = spawnSync('/bin/sh', ['-c', command], {
      input: JSON.stringify(input), encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const start = conversationId => hook(hooks.SessionStart[0].command,
    { hookEventName: 'SessionStart', conversationId, workspacePaths: [root] });
  // Baseline is native flash, so defaults can be tested without any model call.
  presetStore(root, stateDir).save({ preset: 'Baseline', bindings: bindings('flash') });
  const old = 'old-before-stage', selected = 'new-with-selection', rival = 'other-new-coordinator';
  start(old); // Captures null. Cannot take anything staged later.
  pending = createPendingTeamConfig({ stateDir, verifyEnrollment: () => null });
  pending.stage({ preset: 'Selected native', bindings: { ...bindings('pro'), reviewer: { provider: 'disabled' }, oracle: { provider: 'disabled' } } });
  start(selected); start(rival); // Both capture exactly the same generation.
  assert.ok(pending.pending(), 'SessionStart must not consume');
  child = spawn(spec.command, spec.args.map(s => s.replaceAll('${PLUGIN_ROOT}', pkg)));
  let stderr = '';
  child.stderr.on('data', c => { stderr += c; });
  const responses = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const response = JSON.parse(line);
    responses.get(response.id)?.(response);
    responses.delete(response.id);
  });
  let next = 1;
  const request = (name, args) => new Promise((resolve, reject) => {
    const id = next++;
    responses.set(id, resolve);
    child.once('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name, arguments: args } }) + '\n');
  });
  const signed = async (conversationId, tool, args = {}) => {
    const rule = hooks.PreToolUse.find(r => new RegExp(r.matcher).test(full(tool)));
    assert.ok(rule);
    const decision = hook(rule.hooks[0].command, { hookEventName: 'PreToolUse',
      conversationId, workspacePaths: [root], lastUserInput: 'x'.repeat(90000), toolCall: { name: full(tool), args } });
    assert.equal(decision.decision, 'allow');
    const response = await request(tool, { ...args, ...decision.overwrite });
    assert.ok(!response.error && !response.result?.isError, JSON.stringify(response) + stderr);
    return response.result;
  };
  const rosterBeforePlanning = (conversationId, invocationNum = 0) => {
    const r = spawnSync('/bin/sh', ['-c', hooks.PreInvocation[0].command], {
      input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId, workspacePaths: [root], invocationNum, lastUserInput: 'x'.repeat(90000) }),
      encoding: 'utf8', timeout: 5000,
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).injectSteps[0].systemMessage.systemMessage : '';
  };
  assert.match(rosterBeforePlanning(selected), /NEW tasks: explorer\./);
  assert.equal(rosterBeforePlanning(selected, 1), '');
  assert.match(rosterBeforePlanning(rival), /NEW tasks: explorer\./);
  assert.match(rosterBeforePlanning(old), /NEW tasks: explorer, reviewer, oracle\./);
  assert.match((await signed(selected, 'team_history')).content[0].text, /conversation: explorer\./);
  assert.ok(pending.pending(), 'history must not consume or close eligibility');
  const run = conversationId => signed(conversationId, 'team_run',
    { role: 'explorer', title: 'Native config check', goal: 'Read only', files: [], auto_route: true });
  // Legitimate signed execution without SessionStart still routes, but never
  // acquires config edit authority or consumes pending, even after reopen.
  assert.equal((await run('unknown-no-session-start')).structuredContent.agent, 'gg-explorer-flash');
  assert.equal(createPresetOwnerRegistry(config).resolve('unknown-no-session-start'), null);
  assert.ok(pending.pending());
  const oldResult = (await run(old)).structuredContent;
  assert.equal(oldResult.agent, 'gg-explorer-flash');
  assert.ok(pending.pending(), 'old enrollment cannot steal');
  assert.match((await signed(selected, 'team_history', { for_planning: true })).content[0].text, /conversation: explorer\./);
  assert.equal(pending.pending(), null, 'signed planning binds even if no worker is launched');
  const selectedResult = (await run(selected)).structuredContent;
  assert.equal(selectedResult.agent, 'gg-explorer-pro');
  const selectedConfig = createScopedPresetEditor({ project: root, stateDir, conversationId: selected }).read();
  assert.equal(selectedConfig.active, 'Selected native');
  assert.equal(selectedConfig.presets.find(p => p.id === selectedConfig.active).bindings.explorer.tier, 'pro');
  assert.equal(selectedResult.started, false);
  assert.equal(pending.pending(), null);
  assert.equal(createScopedPresetEditor({ project: root, stateDir, conversationId: rival }).read().active, 'Baseline');
  assert.match(rosterBeforePlanning(rival, 1), /NEW tasks: explorer, reviewer, oracle\./);
  const editor = createScopedPresetEditor({ project: root, stateDir, conversationId: selected });
  editor.apply({ action: 'save', revision: editor.read().revision, preset: 'Solo',
    bindings: Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'disabled' }])) });
  assert.match(rosterBeforePlanning(selected, 2), /NEW tasks: none\./);
  assert.match((await signed(selected, 'team_history')).content[0].text, /conversation: none\./);
  editor.apply({ action: 'select', revision: editor.read().revision, preset: 'Selected native' });
  start('next-fresh');
  assert.equal((await run('next-fresh')).structuredContent.agent, 'gg-explorer-flash');
  assert.equal((await run(selected)).structuredContent.agent, 'gg-explorer-pro');
  const registry = createPresetOwnerRegistry(config);
  const ownerFile = join(stateDir, 'preset-owners', registry.pendingIdentity(selected) + '.json');
  assert.ok(readFileSync(ownerFile).length);
  writeFileSync(ownerFile, 'broken');
  assert.match((await signed(selected, 'team_history')).content[0].text, /roster unavailable/);
});
