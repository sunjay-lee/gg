import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath, lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

/**
 * Read-only, trusted synthetic repositories only; not a security sandbox.
 * Passing is an instantaneous observation, NOT authorization, evidence that
 * tests passed, or the sole protection for any future execution. No apply or
 * approval is performed. Callers must revalidate at the actual execution boundary.
 */
export async function preflightApply({ store, repository, id, expectedBranchRef, checkpointCommit }) {
  if (typeof repository !== 'string' || !path.isAbsolute(repository) ||
      await realpath(repository) !== repository) throw new Error('Expected canonical repository root');
  if (typeof id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    throw new Error('Invalid task UUID');
  }
  if (!oid(checkpointCommit)) throw new Error('Invalid checkpoint OID');
  if (typeof expectedBranchRef !== 'string' || !expectedBranchRef.startsWith('refs/heads/')) {
    throw new Error('Expected explicit local branch ref');
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' });
  const git = async args => (await exec('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'diff.external=', ...args,
  ], { cwd: repository, env, maxBuffer: 16 * 1024 * 1024 })).stdout;
  await git(['check-ref-format', expectedBranchRef]);
  if ((await git(['rev-parse', '--show-toplevel'])).trim() !== repository ||
      (await git(['rev-parse', '--is-bare-repository'])).trim() !== 'false') {
    throw new Error('Expected repository worktree root');
  }
  const task = store.getTask({ project: repository, id });
  if (!task || task.project !== repository || task.id !== id || task.status !== 'completed' ||
      task.approval !== 'approved') throw new Error('Task must be same-project completed and approved');
  if (task.checkpoint_commit !== checkpointCommit || !oid(task.checkpoint_baseline)) {
    throw new Error('Checkpoint mismatch');
  }
  const baseline = task.checkpoint_baseline;
  const pinRef = `refs/gg/candidate-checkpoints/${id}`;
  // show-ref returns the exact object, without tag peeling. Reject symbolic pins.
  const pins = await git(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', pinRef]);
  if (pins !== `${pinRef} ${checkpointCommit} \n`) throw new Error('Checkpoint pin mismatch');
  for (const commit of [baseline, checkpointCommit]) {
    if ((await git(['cat-file', '-t', commit])).trim() !== 'commit') throw new Error('Expected commit object');
  }
  const parents = (await git(['cat-file', '-p', checkpointCommit])).split('\n\n', 1)[0]
    .split('\n').filter(line => line.startsWith('parent '));
  if (parents.length !== 1 || parents[0] !== `parent ${baseline}`) throw new Error('Checkpoint parent mismatch');
  const headPath = (await git(['rev-parse', '--path-format=absolute', '--git-path', 'HEAD'])).trim();
  if ((await readFile(headPath, 'utf8')).trim() !== `ref: ${expectedBranchRef}` ||
      (await git(['symbolic-ref', 'HEAD'])).trim() !== expectedBranchRef) {
    throw new Error('HEAD branch mismatch');
  }
  if ((await git(['rev-parse', '--verify', 'HEAD'])).trim() !== baseline) throw new Error('HEAD baseline mismatch');
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
    'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG', 'index.lock']) {
    const location = (await git(['rev-parse', '--path-format=absolute', '--git-path', name])).trim();
    try { await lstat(location); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw new Error(`Git operation in progress: ${name}`);
  }
  if (await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])) {
    throw new Error('Worktree or index is dirty');
  }
  return Object.freeze({
    ok: true, repository, id, branchRef: expectedBranchRef, baseline, checkpointCommit,
    notice: 'Instantaneous check only; not authorization, not proof of passing tests, and not the sole protection for future execution.',
  });
}
