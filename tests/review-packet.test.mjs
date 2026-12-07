import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { buildReviewPacket } from '../backend/review-packet.mjs';

const exec = promisify(execFile);
async function fixture(t, file = 'file', content = 'candidate\n', options = {}) {
  const repository = await realpath(await mkdtemp(path.join(tmpdir(), 'gg-review-')));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const git = async (...args) => (await exec('git', ['-C', repository, ...args], { maxBuffer: 8 * 1024 * 1024 })).stdout;
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repository, 'file'), 'baseline\n');
  if (options.attributes) await writeFile(path.join(repository, '.gitattributes'), '* diff\n');
  if (options.oldContent) await writeFile(path.join(repository, 'file'), options.oldContent);
  await git('add', '.');
  await git('commit', '-m', 'base');
  const baseline = (await git('rev-parse', 'HEAD')).trim();
  await mkdir(path.dirname(path.join(repository, file)), { recursive: true });
  if (options.deleteOld) await rm(path.join(repository, file));
  else await writeFile(path.join(repository, file), content);
  await git('add', '.');
  const tree = (await git('write-tree')).trim();
  const checkpointCommit = (await git('commit-tree', tree, '-p', baseline, '-m', 'candidate')).trim();
  const id = '12345678-1234-4123-8123-123456789abc';
  const task = { id, project: repository, goal: 'Review change', status: 'completed',
    checkpoint_baseline: baseline, checkpoint_commit: checkpointCommit,
    checkpoint_diff: await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', baseline, checkpointCommit, '--'),
    fixer_session: 'PRIVATE_SESSION', credentials: 'PRIVATE_CREDENTIAL' };
  const pin = `refs/gg/candidate-checkpoints/${id}`;
  await git('update-ref', pin, checkpointCommit);
  const input = { repository, id, checkpointCommit, store: { getTask: () => task } };
  return { repository, git, input, task, pin, baseline, tree };
}

test('immutable input excludes drift, persisted diff, sessions and credentials; no writes', async t => {
  const { repository, git, input } = await fixture(t);
  await writeFile(path.join(repository, 'file'), 'WORKTREE_PRIVATE\n');
  await writeFile(path.join(repository, 'untracked'), 'UNTRACKED_PRIVATE\n');
  const index = await readFile(path.join(repository, '.git/index'));
  const refs = await git('show-ref');
  const packet = await buildReviewPacket(input);
  assert.match(packet.reviewData.diff, /\+candidate/);
  assert.match(packet.reviewData.diff, /-baseline/);
  assert.match(packet.notice, /not reviewed or approved/);
  assert.doesNotMatch(JSON.stringify(packet), /PRIVATE|FORGED/);
  assert.deepEqual(await readFile(path.join(repository, '.git/index')), index);
  assert.equal(await git('show-ref'), refs);
});

test('rejects mismatch, missing and symbolic task pins', async t => {
  const { git, input, pin, baseline } = await fixture(t);
  await assert.rejects(buildReviewPacket({ ...input, checkpointCommit: baseline }), /Checkpoint mismatch/);
  await git('update-ref', pin, baseline);
  await assert.rejects(buildReviewPacket(input), /pin mismatch/);
  await git('update-ref', '-d', pin);
  await assert.rejects(buildReviewPacket(input), /pin mismatch/);
  await git('update-ref', 'refs/gg/alias', input.checkpointCommit);
  await git('symbolic-ref', pin, 'refs/gg/alias');
  await assert.rejects(buildReviewPacket(input), /pin mismatch/);
});

test('rejects wrong project/status, root and parent', async t => {
  const { input, task, git, tree, pin } = await fixture(t);
  task.status = 'running';
  await assert.rejects(buildReviewPacket(input), /completed task/);
  task.status = 'completed';
  task.project = '/other';
  await assert.rejects(buildReviewPacket(input), /completed task/);
  task.project = input.repository;
  await assert.rejects(buildReviewPacket({ ...input, repository: `${input.repository}/.` }), /canonical/);
  input.checkpointCommit = task.checkpoint_commit = (await git('commit-tree', tree, '-m', 'root')).trim();
  await git('update-ref', pin, input.checkpointCommit);
  await assert.rejects(buildReviewPacket(input), /parent mismatch/);
});

for (const file of ['.env', 'secrets.txt', 'nested/token.txt', 'vendor/file', 'key.pem']) {
  test(`blocks sensitive path ${file}`, async t => {
    const { input } = await fixture(t, file);
    await assert.rejects(buildReviewPacket(input), /sensitive/);
  });
}
test('blocks binary content', async t => {
  const { input } = await fixture(t, 'file', Buffer.from([0, 1, 2, 3]));
  await assert.rejects(buildReviewPacket(input), /Binary/);
});
test('blocks NUL even when baseline attributes force text diff', async t => {
  const { input } = await fixture(t, 'file', Buffer.from([65, 0, 66]), { attributes: true });
  await assert.rejects(buildReviewPacket(input), /Binary review content/);
});
test('blocks invalid UTF-8 without NUL', async t => {
  const { input } = await fixture(t, 'file', Buffer.from([65, 0xff, 66]), { attributes: true });
  await assert.rejects(buildReviewPacket(input), /Invalid UTF-8/);
});
test('blocks deleted old binary blob', async t => {
  const { input } = await fixture(t, 'file', '', {
    attributes: true, oldContent: Buffer.from([65, 0, 66]), deleteOld: true,
  });
  await assert.rejects(buildReviewPacket(input), /Binary review content/);
});
test('blocks saved-diff mismatch and workspace attribute drift', async t => {
  const { input, task, repository } = await fixture(t);
  const saved = task.checkpoint_diff;
  task.checkpoint_diff = 'FORGED';
  await assert.rejects(buildReviewPacket(input), /diff mismatch/);
  task.checkpoint_diff = saved;
  await writeFile(path.join(repository, '.gitattributes'), '* -diff\n');
  await assert.rejects(buildReviewPacket(input), /Binary|diff mismatch/);
});
test('blocks oversized raw blob before reading content', async t => {
  const { input } = await fixture(t, 'file', 'x'.repeat(1024 * 1024 + 1));
  await assert.rejects(buildReviewPacket(input), /blob scan size limit/);
});
test('blocks oversized diff and packet without truncation', async t => {
  const { input } = await fixture(t, 'file', 'x'.repeat(70000));
  await assert.rejects(buildReviewPacket(input), /size limit exceeded/);
  const small = await fixture(t);
  await assert.rejects(buildReviewPacket({ ...small.input, maxBytes: 500 }), /size limit exceeded/);
});
