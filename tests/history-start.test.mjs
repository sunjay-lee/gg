import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { stageGlobal } from '../scripts/stage-global.mjs';
import { createPresetOwnerRegistry } from '../backend/preset-owner-registry.mjs';

test('staged SessionStart enrolls config only; history guidance remains allowlisted (no model)', t => {
  const base = mkdtempSync(join(tmpdir(), 'history-start-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project'), foreign = join(base, 'foreign'), state = join(base, 'private');
  for (const p of [state, join(state, 'ledger'), join(state, 'jobs'), join(base, 'home')])
    mkdirSync(p, { mode: 0o700 });
  for (const p of [root, foreign]) execFileSync('git', ['init', '-q', p]);
  const configPath = join(state, 'config.json');
  const config = { version: 1, key: 'a'.repeat(64), ledger: join(state, 'ledger'),
    stateDir: join(state, 'jobs'), projects: [root], codexBin: process.execPath,
    codexHome: join(base, 'home'), model: 'unused', experimentalTeamHistory: true };
  const save = () => writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  save();
  const pkg = join(base, 'history');
  stageGlobal(pkg, configPath, pkg, undefined, { experimentalTeamHistory: true });
  const hooks = JSON.parse(readFileSync(join(pkg, 'hooks.json')) )['agent-team-global'];
  assert.equal(hooks.SessionStart.length, 1);
  assert.deepEqual(Object.keys(hooks.SessionStart[0]).sort(), ['command', 'type']);
  assert.equal(hooks.SessionStart[0].type, 'command');
  const command = hooks.SessionStart[0].command;
  assert.ok(command.includes('/plugin/global/session-start.mjs'));
  assert.ok(!command.includes("cli.mjs"));
  const input = { hookEventName: 'SessionStart', workspacePaths: [root], conversationId: 'host:A-1' };
  const run = value => {
    const result = spawnSync('/bin/sh', ['-c', command], {
      input: typeof value === 'string' ? value : JSON.stringify(value), encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return result.stdout;
  };
  const output = run(input), parsed = JSON.parse(output);
  assert.deepEqual(Object.keys(parsed), ['injectSteps']);
  assert.equal(parsed.injectSteps.length, 1);
  assert.deepEqual(Object.keys(parsed.injectSteps[0]), ['systemMessage']);
  assert.deepEqual(Object.keys(parsed.injectSteps[0].systemMessage), ['systemMessage']);
  const message = parsed.injectSteps[0].systemMessage.systemMessage;
  assert.match(message, /MAIN orchestrator only, not a delegated subagent/);
  assert.match(message, /zero tasks/);
  assert.match(message, /not an on-enter UI mechanism/);
  assert.ok(!output.includes(root) && !output.includes(input.conversationId));
  assert.equal(run({ ...input, conversationId: 'other', transcriptPath: '/not/read', prompt: 'EVIL' }), output);
  for (const [conversationId, workspacePaths] of [['no-workspace', undefined], ['empty-workspace', []], ['outside-workspace', ['/never/read/this']]]) {
    assert.equal(run({ hookEventName: 'SessionStart', conversationId, workspacePaths }), '');
    const owner = createPresetOwnerRegistry(config).resolve(conversationId);
    assert.equal(owner.configOnly, true);
    assert.ok(owner.project.startsWith(join(config.stateDir, 'preset-owners', 'namespace-')));
  }
  for (const value of [
    { ...input, workspacePaths: [foreign] }, { ...input, workspacePaths: [root, foreign] },
    { ...input, workspacePaths: [] }, { ...input, workspacePaths: [`${root}/../project`] },
    { ...input, conversationId: '' }, { ...input, conversationId: 'bad\nid' },
    { ...input, conversationId: 'x'.repeat(129) }, { ...input, hookEventName: 'PreToolUse' },
    {}, 'not json', 'x'.repeat(65537),
  ]) assert.equal(run(value), '');
  config.experimentalTeamHistory = false; save();
  assert.equal(run(input), '');
  writeFileSync(configPath, 'invalid');
  assert.equal(run(input), '');
  for (const options of [{}, { experimentalTaskPane: true }]) {
    const dest = join(base, options.experimentalTaskPane ? 'pane' : 'limited');
    stageGlobal(dest, configPath, dest, undefined, options);
    assert.equal(JSON.parse(readFileSync(join(dest, 'hooks.json')))['agent-team-global'].SessionStart, undefined);
    assert.equal(existsSync(join(dest, 'plugin/global/session-start.mjs')), false);
  }
});
