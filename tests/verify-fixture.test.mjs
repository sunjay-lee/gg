import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TaskStore } from '../backend/task-store.mjs';
import { verifyFixture } from '../backend/verify-fixture.mjs';

async function fixture(t, content = '{"value":"right"}', link = false) {
  const dir = await mkdtemp(path.join(tmpdir(), 'gg-verify-fixture-'));
  const repository = await realpath(dir);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repository, encoding: 'utf8',
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
  }).trim();
  const store = new TaskStore(':memory:');
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  git('init', '-q');
  await writeFile(path.join(dir, 'expected.json'), '{"value":"before"}');
  git('add', '.'); git('commit', '-qm', 'base');
  const baseline = git('rev-parse', 'HEAD');
  if (link) {
    await rm(path.join(dir, 'expected.json'));
    await symlink('missing', path.join(dir, 'expected.json'));
  } else await writeFile(path.join(dir, 'expected.json'), content);
  git('add', '.'); git('commit', '-qm', 'checkpoint');
  const checkpointCommit = git('rev-parse', 'HEAD');
  const task = store.createTask({ project: repository, requestKey: 'fixture', goal: 'synthetic fixture' });
  store.transitionTask({ project: repository, id: task.id, from: 'queued', to: 'running' });
  store.completeTask({ project: repository, id: task.id, checkpoint: { baseline, commit: checkpointCommit, diff: '' } });
  const ref = `refs/gg/candidate-checkpoints/${task.id}`;
  git('update-ref', ref, checkpointCommit);
  return { store, repository, taskId: task.id, checkpointCommit, baseline, git, ref };
}

test('fixed passing assertion uses immutable SHA and leaves repository untouched', async t => {
  const input = await fixture(t);
  await writeFile(path.join(input.repository, 'expected.json'), '{"value":"wrong"}');
  const before = [input.git('status', '--porcelain=v1'), input.git('show-ref'), input.git('ls-files', '--stage')];
  const report = await verifyFixture(input);
  assert.equal(report.status, 'passed');
  assert.equal(report.baseline, input.baseline);
  assert.equal(report.checks[0].actual, 'right');
  assert.deepEqual([input.git('status', '--porcelain=v1'), input.git('show-ref'), input.git('ls-files', '--stage')], before);
  assert.equal(input.store.getTask({ project: input.repository, id: input.taskId }).approval, 'pending');
});

test('valid evidence with wrong value fails rather than invalidates', async t => {
  const input = await fixture(t, '{"value":"no"}');
  assert.equal((await verifyFixture(input)).status, 'failed');
});

test('rejects mismatched task pin and requested SHA', async t => {
  const input = await fixture(t);
  assert.equal((await verifyFixture({ ...input, checkpointCommit: input.baseline })).status, 'invalid_evidence');
  input.git('update-ref', input.ref, input.baseline);
  assert.equal((await verifyFixture(input)).status, 'invalid_evidence');
});

test('rejects a symbolic task pin even when it resolves to the exact checkpoint', async t => {
  const input = await fixture(t);
  const target = 'refs/gg/fixture-symbolic-target';
  input.git('update-ref', target, input.checkpointCommit);
  input.git('symbolic-ref', input.ref, target);
  assert.equal(input.git('rev-parse', input.ref), input.checkpointCommit);
  const report = await verifyFixture(input);
  assert.equal(report.status, 'invalid_evidence');
  assert.equal(report.checks[0].actual, 'Task checkpoint pin mismatch');
});

test('rejects symlink, malformed JSON and oversized blob', async t => {
  for (const [content, link] of [['', true], ['not json', false], [' '.repeat(65537), false]]) {
    const input = await fixture(t, content, link);
    assert.equal((await verifyFixture(input)).status, 'invalid_evidence');
  }
});

test('rejects another repository/task binding', async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  assert.equal((await verifyFixture({ ...a, repository: b.repository })).status, 'invalid_evidence');
  assert.equal((await verifyFixture({ ...a, taskId: b.taskId })).status, 'invalid_evidence');
});
