import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm, stat, symlink, rename, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCandidate, previewCandidate, checkpointCandidate, discardCandidate } from '../backend/candidate.mjs';

const exec = promisify(execFile);
async function fixture(t) {
  const repo = await mkdtemp(path.join(tmpdir(), 'gg-candidate-test-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args) => (await exec('git', ['-C', repo, ...args])).stdout;
  await git('init');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Test');
  await writeFile(path.join(repo, 'tracked.txt'), 'committed\n');
  await git('add', '.');
  await git('commit', '-m', 'baseline');
  return { repo, git };
}

test('committed detached baseline excludes dirty files; preview and rejection preserve user worktree/index', async t => {
  const { repo, git } = await fixture(t);
  await writeFile(path.join(repo, 'tracked.txt'), 'staged\n');
  await git('add', 'tracked.txt');
  await writeFile(path.join(repo, 'tracked.txt'), 'unstaged\n');
  await writeFile(path.join(repo, 'user-only.txt'), 'private\n');
  const before = await git('status', '--porcelain=v1', '-uall');
  const index = await readFile(path.join(repo, '.git/index'));
  const candidate = await createCandidate(repo);
  t.after(async () => { try { await discardCandidate(candidate); } catch {} });
  assert.equal(candidate.baseline, (await git('rev-parse', 'HEAD')).trim());
  assert.equal(path.relative(repo, candidate.path).startsWith('..'), true);
  assert.equal((await stat(path.dirname(candidate.path))).mode & 0o777, 0o700);
  assert.equal(await readFile(path.join(candidate.path, 'tracked.txt'), 'utf8'), 'committed\n');
  await assert.rejects(readFile(path.join(candidate.path, 'user-only.txt')), { code: 'ENOENT' });
  await assert.rejects(exec('git', ['-C', candidate.path, 'symbolic-ref', 'HEAD']));
  await writeFile(path.join(candidate.path, 'tracked.txt'), 'candidate\n');
  await writeFile(path.join(candidate.path, 'new text.txt'), 'new text\n');
  await symlink(path.join(repo, 'user-only.txt'), path.join(candidate.path, 'external-link'));
  // A configured external diff/textconv must not execute.
  const sentinel = path.join(repo, 'executed');
  await git('config', 'diff.external', `touch ${sentinel}`);
  await git('config', 'diff.evil.textconv', `touch ${sentinel}`);
  await writeFile(path.join(candidate.path, '.gitattributes'), '*.txt diff=evil\n');
  const candidateIndex = await exec('git', ['-C', candidate.path, 'rev-parse', '--git-path', 'index']);
  const indexPath = path.resolve(candidate.path, candidateIndex.stdout.trim());
  const originalCandidateIndex = await readFile(indexPath);
  const preview = await previewCandidate(candidate);
  assert.match(preview.diff, /-committed/);
  assert.match(preview.diff, /\+candidate/);
  assert.match(preview.diff, /\+new text/);
  assert.doesNotMatch(preview.diff, /\+private/);
  assert.deepEqual(await readFile(indexPath), originalCandidateIndex);
  await assert.rejects(stat(sentinel), { code: 'ENOENT' });
  await discardCandidate(candidate);
  await assert.rejects(stat(candidate.path), { code: 'ENOENT' });
  await assert.rejects(discardCandidate(candidate), /Unknown/);
  assert.equal(await git('status', '--porcelain=v1', '-uall'), before);
  assert.deepEqual(await readFile(path.join(repo, '.git/index')), index);
  assert.equal(await readFile(path.join(repo, 'tracked.txt'), 'utf8'), 'unstaged\n');
  assert.equal(await readFile(path.join(repo, 'user-only.txt'), 'utf8'), 'private\n');
  assert.equal((await git('worktree', 'list')).includes(candidate.path), false);
});

test('rejects arbitrary or forged paths and replaced directories without deleting them', async t => {
  const { repo } = await fixture(t);
  await assert.rejects(discardCandidate({ path: repo }), /Unknown/);
  const candidate = await createCandidate(repo);
  await assert.rejects(discardCandidate({ ...candidate, path: repo }), /Unknown/);
  const moved = `${candidate.path}-moved`;
  await rename(candidate.path, moved);
  await symlink(repo, candidate.path);
  await assert.rejects(discardCandidate(candidate), /identity changed/);
  await assert.rejects(previewCandidate(candidate), /identity changed/);
  assert.equal(await readFile(path.join(repo, 'tracked.txt'), 'utf8'), 'committed\n');
  // Restore the exact owned directory so module cleanup remains safe.
  await rm(candidate.path);
  await rename(moved, candidate.path);
  await discardCandidate(candidate);
});

test('immutable checkpoints preserve HEADs and both indexes, exclude unrelated/ignored data, and clean private indexes', async t => {
  const { repo, git } = await fixture(t);
  await writeFile(path.join(repo, 'tracked.txt'), 'user staged\n');
  await git('add', 'tracked.txt');
  await writeFile(path.join(repo, 'private.txt'), 'user secret\n');
  const candidate = await createCandidate(repo);
  t.after(async () => { try { await discardCandidate(candidate); } catch {} });
  const cg = async (...args) => (await exec('git', ['-C', candidate.path, ...args])).stdout;
  const head = await git('rev-parse', 'HEAD');
  const branch = await git('symbolic-ref', 'HEAD');
  const mainIndex = await readFile(path.join(repo, '.git/index'));
  await writeFile(path.join(candidate.path, 'new.txt'), 'first\n');
  await cg('add', 'new.txt');
  await writeFile(path.join(candidate.path, '.gitignore'), 'ignored.txt\n');
  await writeFile(path.join(candidate.path, 'ignored.txt'), 'hidden\n');
  const indexPath = (await cg('rev-parse', '--git-path', 'index')).trim();
  const index = await readFile(path.resolve(candidate.path, indexPath));
  const first = await checkpointCandidate(candidate);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(first.baseline, head.trim());
  assert.equal((await git('rev-parse', `${first.commit}^`)).trim(), first.baseline);
  assert.match(first.diff, /\+first/);
  assert.doesNotMatch(first.diff, /user secret|user staged|\+hidden|diff --git a\/ignored.txt/);
  assert.equal(await git('ls-tree', '--name-only', first.commit), '.gitignore\nnew.txt\ntracked.txt\n');
  await writeFile(path.join(candidate.path, 'new.txt'), 'second\n');
  await rm(path.join(candidate.path, 'tracked.txt'));
  const second = await checkpointCandidate(candidate);
  assert.notEqual(second.commit, first.commit);
  assert.match(second.diff, /\+second/);
  assert.match(second.diff, /-committed/);
  assert.equal(await git('show', `${first.commit}:new.txt`), 'first\n');
  assert.equal(await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', first.baseline, first.commit, '--'), first.diff);
  assert.deepEqual(await readFile(path.resolve(candidate.path, indexPath)), index);
  assert.deepEqual(await readFile(path.join(repo, '.git/index')), mainIndex);
  assert.equal(await git('rev-parse', 'HEAD'), head);
  assert.equal(await git('symbolic-ref', 'HEAD'), branch);
  assert.equal((await cg('rev-parse', 'HEAD')).trim(), first.baseline);
  await symlink(path.join(repo, 'private.txt'), path.join(candidate.path, 'link'));
  await assert.rejects(checkpointCandidate(candidate), /Unsupported candidate entry/);
  assert.deepEqual(await readdir(path.dirname(candidate.path)), ['worktree']);
  await assert.rejects(checkpointCandidate({ ...candidate }), /Unknown/);
  await discardCandidate(candidate);
});

test('checkpoints reject unsupported baseline symlinks and gitlinks', async t => {
  const { repo, git } = await fixture(t);
  await symlink('tracked.txt', path.join(repo, 'link'));
  await git('add', 'link');
  await git('commit', '-m', 'symlink baseline');
  const linkCandidate = await createCandidate(repo);
  try {
    await assert.rejects(checkpointCandidate(linkCandidate), /Unsupported baseline entry/);
    assert.deepEqual(await readdir(path.dirname(linkCandidate.path)), ['worktree']);
  } finally { await discardCandidate(linkCandidate); }
  await git('rm', 'link');
  const oid = (await git('rev-parse', 'HEAD')).trim();
  await git('update-index', '--add', '--cacheinfo', '160000', oid, 'module');
  await git('commit', '-m', 'gitlink baseline');
  const moduleCandidate = await createCandidate(repo);
  try {
    await assert.rejects(checkpointCandidate(moduleCandidate), /Unsupported baseline entry/);
  } finally { await discardCandidate(moduleCandidate); }
});
