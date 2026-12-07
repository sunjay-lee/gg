import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rehearse } from '../backend/rehearse.mjs';

const exec = promisify(execFile);
async function fixture(t) {
  const repository = await realpath(await mkdtemp(path.join(tmpdir(), 'gg-rehearse-test-')));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const git = async (...args) => (await exec('git', ['-C', repository, ...args])).stdout;
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repository, 'file'), 'baseline\n');
  await git('add', '.');
  await git('commit', '-m', 'base');
  const baseline = (await git('rev-parse', 'HEAD')).trim();
  await writeFile(path.join(repository, 'file'), 'candidate\n');
  await git('add', '.');
  const tree = (await git('write-tree')).trim();
  const checkpointCommit = (await git('commit-tree', tree, '-p', baseline, '-m', 'candidate')).trim();
  await git('reset', '--hard', baseline);
  const id = '01234567-0123-4123-8123-0123456789ab';
  const pin = `refs/gg/candidate-checkpoints/${id}`;
  await git('update-ref', pin, checkpointCommit);
  // Keep both index and user files dirty: neither is an input to the rehearsal.
  await writeFile(path.join(repository, 'file'), 'staged user data\n');
  await git('add', 'file');
  await writeFile(path.join(repository, 'file'), 'unstaged user data\n');
  await writeFile(path.join(repository, 'untracked'), 'user data\n');
  const task = { project: repository, id, status: 'completed',
    checkpoint_baseline: baseline, checkpoint_commit: checkpointCommit };
  const input = { repository, id, checkpointCommit, store: { getTask: () => task } };
  const snapshot = async () => ({
    refs: await git('show-ref'), head: await readFile(path.join(repository, '.git/HEAD'), 'utf8'),
    index: await readFile(path.join(repository, '.git/index')),
    file: await readFile(path.join(repository, 'file'), 'utf8'),
    untracked: await readFile(path.join(repository, 'untracked'), 'utf8'),
  });
  return { git, input, pin, baseline, task, snapshot };
}

test('explicitly fetches private checkpoint, previews diff and proves reversal without source writes', async t => {
  const { input, snapshot } = await fixture(t);
  const before = await snapshot();
  const result = await rehearse(input);
  assert.equal(result.ok, true);
  assert.match(result.diff, /-baseline\n\+candidate/);
  assert.equal(result.baselineTree, result.restoredTree);
  assert.equal(result.originalRetained, true);
  assert.notEqual(result.revertCommit, result.checkpointCommit);
  assert.match(result.notice, /not authorization/);
  assert.deepEqual(await snapshot(), before);
});

test('rejects mismatched and symbolic pins without changing source', async t => {
  const { input, git, pin, baseline, snapshot } = await fixture(t);
  await git('update-ref', pin, baseline);
  let before = await snapshot();
  await assert.rejects(rehearse(input), /pin mismatch/);
  assert.deepEqual(await snapshot(), before);
  await git('update-ref', '-d', pin);
  await git('symbolic-ref', pin, 'refs/heads/main');
  before = await snapshot();
  await assert.rejects(rehearse(input), /pin mismatch/);
  assert.deepEqual(await snapshot(), before);
});

test('rejects incorrect parent after clone and leaves source intact', async t => {
  const { input, git, pin, task, snapshot } = await fixture(t);
  const tree = (await git('rev-parse', `${input.checkpointCommit}^{tree}`)).trim();
  const root = (await git('commit-tree', tree, '-m', 'wrong parent')).trim();
  task.checkpoint_commit = input.checkpointCommit = root;
  await git('update-ref', pin, root);
  const before = await snapshot();
  await assert.rejects(rehearse(input), /parent mismatch/);
  assert.deepEqual(await snapshot(), before);
});
