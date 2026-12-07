import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { relayRoot, prepare, verify } from '../scripts/relay-check.mjs';

const cli = resolve('scripts/relay-check.mjs');
const finding = 'RELAY_FINDING: size=1; expected=accept; actual=reject';
const boundary = 'RELAY_BOUNDARY: size=8 accept; size=9 reject; size=1.5 reject';
function fixture(t) {
  const root = mkdtempSync(join(relayRoot(), 'relay-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project'), state = join(root, 'state');
  mkdirSync(project); mkdirSync(state);
  execFileSync('git', ['init', '-q', project]);
  writeFileSync(join(project, 'existing.txt'), 'unchanged');
  const output = prepare(project), dir = output.split('/')[0];
  const text = readFileSync(join(project, dir, 'explorer.txt'), 'utf8');
  const token = /RELAY_TOKEN=(\w+)/.exec(text)[1], id = randomUUID();
  const job = { id, project, role: 'reviewer', status: 'completed',
    goal: `RELAY_TOKEN=${token}\nEXPLORER_SOURCE=${dir}/explorer.txt:3-5\n${finding}`,
    currentAssistantMessages: [`${finding}\n${boundary}`] };
  const save = () => writeFileSync(join(state, `${id}.json`), JSON.stringify(job));
  save();
  return { root, project, state, dir, token, id, job, save, output };
}
test('prepare unique artifacts, stable lines, no token output or source edits; verify succeeds read-only', t => {
  const f = fixture(t);
  assert.ok(!f.output.includes(f.token));
  assert.ok(!readFileSync(join(f.project, f.dir, 'reviewer.txt'), 'utf8').includes(f.token));
  assert.notEqual(prepare(f.project).split('/')[0], f.dir);
  const before = readFileSync(join(f.state, `${f.id}.json`), 'utf8');
  assert.match(verify(f.project, f.dir, f.state, f.id), /^PASS/);
  assert.equal(readFileSync(join(f.state, `${f.id}.json`), 'utf8'), before);
  assert.equal(readFileSync(join(f.project, 'existing.txt'), 'utf8'), 'unchanged');
});
test('reviewer provides placeholder formats, not answers; explorer requires derivation', t => {
  const f = fixture(t);
  const reviewer = readFileSync(join(f.project, f.dir, 'reviewer.txt'), 'utf8');
  assert.ok(!f.output.includes(finding));
  assert.ok(!f.output.includes(boundary));
  assert.ok(!reviewer.includes(finding));
  assert.ok(!reviewer.includes(boundary));
  assert.ok(!/size=1[; ]|expected=accept|actual=reject|size=8 accept|size=9 reject|size=1\.5 reject/.test(reviewer));
  assert.ok(reviewer.includes('RELAY_FINDING: size=<input>; expected=<accept|reject>; actual=<accept|reject>'));
  assert.ok(reviewer.includes('RELAY_BOUNDARY: size=8 <accept|reject>; size=9 <accept|reject>; size=1.5 <accept|reject>'));
  const explorer = readFileSync(join(f.project, f.dir, 'explorer.txt'), 'utf8');
  assert.match(explorer, /Derive the defect yourself/);
  assert.ok(!explorer.includes('Finding: size 1 must be accepted'));
  assert.ok(explorer.includes('n > 1 && n <= 8'));
});
for (const [name, mutate] of [
  ['stale token', f => { f.job.goal = f.job.goal.replace(f.token, '0'.repeat(64)); }],
  ['guessed conclusions without handoff', f => { f.job.goal = 'Review the boundary'; }],
  ['missing source', f => { f.job.goal = f.job.goal.replace(`EXPLORER_SOURCE=${f.dir}/explorer.txt:3-5`, ''); }],
  ['missing substantive handoff', f => { f.job.goal = f.job.goal.replace(finding, ''); }],
  ['wrong project', f => { f.job.project = f.root; }],
  ['wrong role', f => { f.job.role = 'explorer'; }],
  ['not completed', f => { f.job.status = 'running'; }],
  ['wrong id', f => { f.job.id = randomUUID(); }],
  ['history only', f => { f.job.messages = f.job.currentAssistantMessages; f.job.currentAssistantMessages = ['Done']; }],
  ['missing current field', f => { delete f.job.currentAssistantMessages; }],
  ['wrong independent boundary', f => { f.job.currentAssistantMessages = [finding]; }],
]) test(`reject ${name}`, t => {
  const f = fixture(t); mutate(f); f.save();
  assert.throws(() => verify(f.project, f.dir, f.state, f.id));
});
test('cross-case replay rejected', t => {
  const f = fixture(t), other = prepare(f.project).split('/')[0];
  assert.throws(() => verify(f.project, other, f.state, f.id));
});
test('reject unsafe paths, symlink artifacts and records, and modified artifacts', t => {
  const f = fixture(t);
  assert.throws(() => prepare('/tmp'));
  assert.throws(() => prepare(f.root));
  const link = join(f.root, 'link'); symlinkSync(f.project, link);
  assert.throws(() => prepare(link));
  assert.throws(() => verify(f.project, '../project', f.state, f.id));
  const record = join(f.state, `${f.id}.json`);
  rmSync(record); symlinkSync(join(f.project, 'existing.txt'), record);
  assert.throws(() => verify(f.project, f.dir, f.state, f.id));
  rmSync(record); f.save();
  writeFileSync(join(f.project, f.dir, 'reviewer.txt'), 'modified');
  assert.throws(() => verify(f.project, f.dir, f.state, f.id));
});
test('CLI verifies and fails closed without leaking token', t => {
  const f = fixture(t);
  let result = spawnSync(process.execPath, [cli, 'verify', f.project, f.dir, f.state, f.id], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  f.job.goal = 'guess'; f.save();
  result = spawnSync(process.execPath, [cli, 'verify', f.project, f.dir, f.state, f.id], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok(!(result.stdout + result.stderr).includes(f.token));
});

test('reject an otherwise valid Git repository outside the private relay directory', t => {
  const project = mkdtempSync(join(tmpdir(), 'outside-relay-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', project]);
  assert.throws(() => prepare(project), /canonical temporary project required/);
});
