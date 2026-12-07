import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, lstat, readdir, rmdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const exec = promisify(execFile);
const owned = new WeakMap();
const pins = new WeakMap();
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
env.GIT_TERMINAL_PROMPT = '0';
env.GIT_OPTIONAL_LOCKS = '0';

async function git(cwd, args, ok = [0], extraEnv = {}) {
  try {
    const { stdout } = await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd, env: { ...env, ...extraEnv }, maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    if (ok.includes(error.code)) return error.stdout;
    throw error;
  }
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/**
 * Snapshot semantics: only committed HEAD is visible. Staged, unstaged and
 * untracked user files are NOT copied; no stash, reset or user-index writes.
 * The returned object is a process-local capability, not a serializable ID.
 * A worktree is NOT a security sandbox.
 */
export async function createCandidate(repo) {
  const repository = await realpath((await git(repo, ['rev-parse', '--show-toplevel'])).trim());
  const baseline = (await git(repository, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  const base = await realpath(tmpdir());
  if (inside(repository, base)) throw new Error('Temporary directory must be outside the repository');
  const container = await mkdtemp(path.join(base, 'gg-candidate-'));
  const candidatePath = path.join(container, 'worktree');
  try {
    await git(repository, ['worktree', 'add', '--detach', candidatePath, baseline]);
  } catch (error) {
    // Only an empty container can be removed on a failed Git operation.
    if ((await readdir(container)).length === 0) await rmdir(container);
    throw error;
  }
  const handle = Object.freeze({
    repository, baseline, path: candidatePath,
    semantics: 'committed HEAD only; uncommitted user changes are excluded',
  });
  owned.set(handle, {
    container, containerStat: await lstat(container), worktreeStat: await lstat(candidatePath),
    gitDirectory: (await git(candidatePath, ['rev-parse', '--absolute-git-dir'])).trim(),
  });
  return handle;
}

async function validate(candidate) {
  const record = owned.get(candidate);
  if (!record) throw new Error('Unknown or discarded candidate');
  for (const [location, original] of [[record.container, record.containerStat], [candidate.path, record.worktreeStat]]) {
    const current = await lstat(location);
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== original.dev || current.ino !== original.ino) {
      throw new Error('Candidate directory identity changed');
    }
  }
  const gitDirectory = (await git(candidate.path, ['rev-parse', '--absolute-git-dir'])).trim();
  if (gitDirectory !== record.gitDirectory) throw new Error('Candidate Git directory changed');
  return record;
}

/** Verify this process owns the live handle without reading candidate file contents. */
export async function assertLiveCandidate(candidate) {
  await validate(candidate);
}

/** Read-only baseline diff, including ordinary untracked text; never stages files. */
export async function previewCandidate(candidate) {
  await validate(candidate);
  const options = ['--no-ext-diff', '--no-textconv', '--no-renames', '--binary'];
  let diff = await git(candidate.path, ['diff', ...options, candidate.baseline, '--']);
  const untracked = (await git(candidate.path, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  for (const file of untracked) {
    // Do not follow untracked symlinks (including symlinked ancestor directories).
    let current = candidate.path;
    let regular = true;
    const parts = file.split('/');
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) {
        regular = false;
        break;
      }
    }
    if (regular) diff += await git(candidate.path, ['diff', '--no-index', ...options, '--', '/dev/null', file], [0, 1]);
  }
  return { baseline: candidate.baseline, path: candidate.path, diff };
}

/**
 * Trusted synthetic repositories only, not a security sandbox. Capture regular
 * baseline files plus non-ignored untracked files, never the candidate index.
 * No filters, hooks, refs or HEAD updates. Returned objects are immutable, but
 * Commits are unpinned until pinCandidateCheckpoint is called.
 */
export async function checkpointCandidate(candidate) {
  const record = await validate(candidate);
  const temporary = await mkdtemp(path.join(record.container, 'checkpoint-'));
  const privateEnv = {
    GIT_INDEX_FILE: path.join(temporary, 'index'),
    GIT_AUTHOR_NAME: 'Candidate checkpoint',
    GIT_AUTHOR_EMAIL: 'candidate@example.invalid',
    GIT_COMMITTER_NAME: 'Candidate checkpoint',
    GIT_COMMITTER_EMAIL: 'candidate@example.invalid',
  };
  const run = args => git(candidate.path, args, [0], privateEnv);
  try {
    const entries = (await run(['ls-tree', '-r', '-z', candidate.baseline])).split('\0').filter(Boolean);
    const files = new Set();
    for (const entry of entries) {
      const [metadata, file] = [entry.slice(0, entry.indexOf('\t')), entry.slice(entry.indexOf('\t') + 1)];
      if (!/^100(644|755) blob /.test(metadata)) throw new Error(`Unsupported baseline entry: ${file}`);
      files.add(file);
    }
    await run(['read-tree', candidate.baseline]);
    for (const file of (await run(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)) {
      files.add(file);
    }
    for (const file of files) {
      const parts = file.split('/');
      if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
        throw new Error(`Unsupported candidate path: ${file}`);
      }
      let location = candidate.path;
      let missing = false;
      let stat;
      for (let i = 0; i < parts.length; i++) {
        location = path.join(location, parts[i]);
        try { stat = await lstat(location); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          missing = true;
          break;
        }
        if (stat.isSymbolicLink() || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) {
          throw new Error(`Unsupported candidate entry: ${file}`);
        }
      }
      if (missing) {
        await run(['update-index', '--force-remove', '--', file]);
      } else {
        const oid = (await run(['hash-object', '--no-filters', '-w', '--', file])).trim();
        await run(['update-index', '--add', '--cacheinfo', stat.mode & 0o111 ? '100755' : '100644', oid, file]);
      }
    }
    const tree = (await run(['write-tree'])).trim();
    const commit = (await run(['commit-tree', tree, '-p', candidate.baseline, '-m', 'Candidate checkpoint'])).trim();
    const diff = await run(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', candidate.baseline, commit, '--']);
    return Object.freeze({ baseline: candidate.baseline, commit, diff });
  } finally {
    // Only this invocation's freshly created private index directory is removed.
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * Private retention refs live for the lifetime of saved task history, independent
 * of worktrees. No automatic expiry/orphan collection: crash leftovers require
 * explicit operator reconciliation with durable history.
 * Create-only CAS rejects even an existing identical ref (no ownership acquired).
 */
export async function pinCandidateCheckpoint(candidate, taskId, commit) {
  await validate(candidate);
  if (typeof taskId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(taskId)) {
    throw new Error('Invalid task UUID');
  }
  if (typeof commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    throw new Error('Invalid checkpoint OID');
  }
  const exact = (await git(candidate.repository, ['rev-parse', '--verify', `${commit}^{commit}`])).trim();
  if (exact !== commit) throw new Error('Checkpoint must be an exact commit OID');
  const ref = `refs/gg/candidate-checkpoints/${taskId}`;
  await git(candidate.repository, ['update-ref', '--no-deref', ref, commit, '0'.repeat(commit.length)]);
  const pin = Object.freeze({ taskId, commit, ref });
  pins.set(pin, candidate.repository);
  return pin;
}

/** Roll back only this process's newly created pin, with task + original OID CAS. */
export async function releaseCandidateCheckpoint(pin, taskId, commit) {
  const repository = pins.get(pin);
  if (!repository || pin.taskId !== taskId || pin.commit !== commit) {
    throw new Error('Checkpoint pin ownership mismatch');
  }
  await git(repository, ['update-ref', '--no-deref', '-d', pin.ref, commit]);
  pins.delete(pin);
}

/** Reject only a live capability created by this module; arbitrary paths fail. */
export async function discardCandidate(candidate) {
  const record = await validate(candidate);
  // Git removes only the registered worktree. Never recursively rm a caller path.
  await git(candidate.repository, ['worktree', 'remove', '--force', candidate.path]);
  owned.delete(candidate);
  // Refuse to remove unexpected siblings or content.
  if ((await readdir(record.container)).length === 0) {
    await rmdir(record.container);
  }
}
