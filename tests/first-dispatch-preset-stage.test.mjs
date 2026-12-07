import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, cpSync, statSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { stage } from '../verification/first-dispatch-preset/stage.mjs';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const hash = p => createHash('sha256').update(readFileSync(p)).digest('hex');

test('disposable staged stdio: refused click, verified signed history, unchanged UI, restart and rejection', { timeout: 20000 }, async t => {
  const project = mkdtempSync(join(tmpdir(), 'acceptance-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', project]);
  const originalCLI = hash('plugin/global/cli.mjs');
  const s = stage(resolve('.'), { project });
  t.after(() => rmSync(s.root, { recursive: true, force: true }));
  assert.equal(hash(join(s.dest, 'plugin/global/ui/team-history.html')), hash('plugin/global/ui/team-history.html'));
  assert.equal(hash('plugin/global/cli.mjs'), originalCLI);
  assert.equal(statSync(s.evidence).mode & 0o777, 0o600);
  assert.equal(statSync(s.root).mode & 0o777, 0o700);
  const spec = Object.values(JSON.parse(readFileSync(join(s.dest, 'mcp_config.json'))).mcpServers)[0];
  function start() {
    const child = spawn(spec.command, spec.args.map(v => v.replaceAll('${PLUGIN_ROOT}', s.dest)), {
      env: { ...process.env, HOME: s.home },
    });
    t.after(() => child.kill());
    let id = 0, stderr = '';
    child.stderr.on('data', b => { stderr += b; });
    const waiting = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
      const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); waiting.delete(msg.id);
    });
    const call = (name, args = {}, uuid = A) => new Promise(resolve => {
      const n = ++id; waiting.set(n, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call',
        params: { name, arguments: args, _meta: { conversationId: uuid, prompt: 'SECRET_PROMPT' } } }) + '\n');
    });
    return { child, call, stderr: () => stderr };
  }
  const fullName = 'mcp_agent-team-global_team_team_history';
  const rules = JSON.parse(readFileSync(join(s.dest, 'hooks.json')))['agent-team-global'].PreToolUse;
  const command = rules.find(r => new RegExp(r.matcher).test(fullName)).hooks[0].command.replaceAll('${PLUGIN_ROOT}', s.dest);
  const signed = uuid => JSON.parse(execFileSync('/bin/sh', ['-c', command], {
    env: { ...process.env, HOME: s.home }, encoding: 'utf8',
    input: JSON.stringify({ hookEventName: 'PreToolUse', workspacePaths: [project],
      conversationId: uuid, toolCall: { name: fullName, args: {} } }),
  })).overwrite;
  const rows = () => readFileSync(s.evidence, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const p = start();
  assert.equal((await p.call('team_history')).result.structuredContent.view, 'welcome');
  assert.ok((await p.call('team_preset_begin', { action: 'edit' })).error);
  assert.deepEqual(rows().map(r => r.kind), ['manual-open', 'explicit-click']);
  const bad = { stamp: Buffer.from(JSON.stringify({ root: project, conversationId: A, token: 'forged' })).toString('base64url') };
  assert.ok((await p.call('team_history', bad)).error);
  assert.equal(rows().length, 2);
  const proof = signed(A);
  const reply = (await p.call('team_history', proof)).result;
  assert.ok(reply._meta['gg/teamHistory']);
  assert.equal(reply._meta['gg/paneContext'], undefined);
  assert.equal(rows()[2].kind, 'verified-first-turn');
  assert.equal(rows()[2].tags.manual, rows()[2].tags.firstTurn);
  assert.equal(rows()[2].expectedProject, true);
  assert.ok((await p.call('team_history', proof)).error);
  await p.call('team_history', signed(A));
  assert.equal(rows().length, 3); // first verified dispatch only, not each history read
  // Interleaved stale A click followed by B's independently signed turn.
  await p.call('team_preset_begin', { action: 'edit' }, A);
  await p.call('team_history', signed(B), B);
  assert.notEqual(rows()[2].tags.firstTurn, rows()[4].tags.firstTurn);
  assert.notEqual(rows()[4].tags.manual, rows()[4].tags.firstTurn);
  const text = readFileSync(s.evidence, 'utf8');
  for (const secret of [A, B, project, 'SECRET_PROMPT', 'stamp', 'conversationId']) assert.equal(text.includes(secret), false);
  const old = rows()[2].tags.firstTurn;
  p.child.stdin.end();
  await new Promise(resolve => p.child.once('exit', resolve));
  assert.equal(p.stderr(), '');
  const q = start();
  await q.call('team_history', signed(A));
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].tags.manual, null);
  assert.notEqual(rows()[0].tags.firstTurn, old);
  await q.call('team_history', {}, undefined);
  // Explicitly absent candidate metadata (null) is never tagged as equal.
  await q.call('team_preset_begin', { action: 'edit' }, null);
  assert.equal(rows().at(-1).tags.manual, null);
  for (let i = 0; i < 260; i++) await q.call('team_history');
  assert.equal(rows().length, 256);
  assert.ok(statSync(s.evidence).size < 100_000);
  q.child.stdin.end();
});

test('changed source anchors rejected before stage creation or source edits', t => {
  const source = mkdtempSync(join(tmpdir(), 'acceptance-source-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  for (const name of ['plugin', 'backend']) cpSync(name, join(source, name), { recursive: true });
  const cli = join(source, 'plugin/global/cli.mjs');
  writeFileSync(cli, readFileSync(cli, 'utf8').replace('result = presets.begin(', 'result = changedBegin('));
  const before = hash(cli);
  const stages = () => readdirSync(tmpdir()).filter(n => n.startsWith('first-dispatch-stage-')).sort();
  const existing = stages();
  assert.throws(() => stage(source, { project: source }), /anchor/);
  assert.deepEqual(stages(), existing);
  assert.equal(hash(cli), before);
});
