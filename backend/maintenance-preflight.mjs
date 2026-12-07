import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath, readFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
  'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG'];

/**
 * Read-only maintenance-window observation, not execution permission.
 * No task approval is inferred. Revalidate at execution; concurrent writers can
 * invalidate this immediately. Native merge --no-overwrite-ignore must still
 * protect ignored-path collisions. This is not a sandbox for hostile repositories.
 *
 * Mirrors apply-preflight's Git checks without its task-store/approval API.
 */
export async function preflightMaintenance({
  project, expectedCommonGitDir, expectedWorktreeGitDir,
  expectedBranchRef, expectedOld, targetCommit,
}) {
  for (const value of [project, expectedCommonGitDir, expectedWorktreeGitDir]) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || await realpath(value) !== value) {
      throw new Error('Expected canonical project and Git directories');
    }
  }
  if (!oid(expectedOld) || !oid(targetCommit)) throw new Error('Expected full commit OIDs');
  if (typeof expectedBranchRef !== 'string' || !expectedBranchRef.startsWith('refs/heads/')) {
    throw new Error('Expected explicit local branch ref');
  }
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' });
  const git = async args => (await exec('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'diff.external=', ...args,
  ], { cwd: project, env, maxBuffer: 16 * 1024 * 1024 })).stdout;
  await git(['check-ref-format', expectedBranchRef]);
  if ((await git(['rev-parse', '--is-bare-repository'])).trim() !== 'false' ||
      await realpath((await git(['rev-parse', '--show-toplevel'])).trim()) !== project ||
      await realpath((await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()) !== expectedCommonGitDir ||
      await realpath((await git(['rev-parse', '--absolute-git-dir'])).trim()) !== expectedWorktreeGitDir) {
    throw new Error('Repository identity mismatch');
  }
  // Inspect both common and per-worktree administration, including ref locks.
  async function inspect(directory, refs = false) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.endsWith('.lock') || (!refs && operations.includes(entry.name))) {
        throw new Error(`Git lock or operation in progress: ${entry.name}`);
      }
      if (entry.isDirectory() && (refs || entry.name === 'refs')) {
        await inspect(path.join(directory, entry.name), true);
      }
    }
  }
  for (const directory of new Set([expectedCommonGitDir, expectedWorktreeGitDir])) await inspect(directory);
  for (const name of operations) {
    const location = (await git(['rev-parse', '--path-format=absolute', '--git-path', name])).trim();
    try { await lstat(location); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw new Error(`Git operation in progress: ${name}`);
  }
  for (const key of ['core.sparseCheckout', 'core.sparseCheckoutCone', 'index.sparse']) {
    const value = await git(['config', '--bool', '--get', key]).catch(error => {
      if (error.code === 1) return '';
      throw error;
    });
    if (value.trim() === 'true') throw new Error('Sparse checkout/index unsupported');
  }
  const entries = (await git(['ls-files', '-v', '-z'])).split('\0').filter(Boolean);
  if (entries.some(entry => /^[a-zS]/.test(entry))) throw new Error('Hidden index flags unsupported');
  if ((await git(['ls-files', '--stage', '-z'])).split('\0').some(entry => entry.startsWith('160000 '))) {
    throw new Error('Submodules unsupported');
  }
  if ((await readFile(path.join(expectedWorktreeGitDir, 'HEAD'), 'utf8')).trim() !== `ref: ${expectedBranchRef}` ||
      (await git(['symbolic-ref', 'HEAD'])).trim() !== expectedBranchRef ||
      (await git(['rev-parse', '--verify', 'HEAD'])).trim() !== expectedOld ||
      (await git(['rev-parse', '--verify', expectedBranchRef])).trim() !== expectedOld) {
    throw new Error('HEAD/branch identity mismatch');
  }
  for (const commit of [expectedOld, targetCommit]) {
    if ((await git(['cat-file', '-t', commit])).trim() !== 'commit') throw new Error('Expected commit object');
    if ((await git(['ls-tree', '-r', '-z', commit])).split('\0').some(entry => entry.startsWith('160000 '))) {
      throw new Error('Submodules unsupported');
    }
  }
  const parents = (await git(['cat-file', '-p', targetCommit])).split('\n\n', 1)[0]
    .split('\n').filter(line => line.startsWith('parent '));
  if (parents.length !== 1 || parents[0] !== `parent ${expectedOld}`) throw new Error('Target parent mismatch');
  if (await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])) {
    throw new Error('Worktree or index is dirty');
  }
  return Object.freeze({
    ok: true, project, commonGitDir: expectedCommonGitDir, worktreeGitDir: expectedWorktreeGitDir,
    branchRef: expectedBranchRef, expectedOld, targetCommit,
    notice: 'Instantaneous observation only; not execution permission. Revalidate under a maintenance window; native --no-overwrite-ignore remains required.',
  });
}
