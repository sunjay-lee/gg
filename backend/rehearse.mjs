import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, rm, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const exec = promisify(execFile);
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

/** Trusted repositories only. Rehearsal evidence is not approval or an apply API. */
export async function rehearse({ store, repository, id, checkpointCommit, verifySyntheticFixture = false }) {
  if (typeof verifySyntheticFixture !== 'boolean') throw new Error('Expected boolean fixture opt-in');
  if (typeof repository !== 'string' || !path.isAbsolute(repository) ||
      await realpath(repository) !== repository) throw new Error('Expected canonical repository root');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ||
      !oid(checkpointCommit)) throw new Error('Invalid task or checkpoint');
  const task = store.getTask({ project: repository, id });
  if (!task || task.project !== repository || task.id !== id || task.status !== 'completed' ||
      task.checkpoint_commit !== checkpointCommit || !oid(task.checkpoint_baseline)) {
    throw new Error('Task checkpoint mismatch');
  }
  const baseline = task.checkpoint_baseline;
  const pin = `refs/gg/candidate-checkpoints/${id}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no',
    GIT_AUTHOR_NAME: 'GG Rehearsal', GIT_AUTHOR_EMAIL: 'rehearsal@example.invalid',
    GIT_COMMITTER_NAME: 'GG Rehearsal', GIT_COMMITTER_EMAIL: 'rehearsal@example.invalid',
    GIT_OPTIONAL_LOCKS: '0',
  });
  const git = async (cwd, args) => (await exec('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false',
    '-c', 'diff.external=', '-c', 'protocol.file.allow=always', ...args,
  ], { cwd, env, maxBuffer: 16 * 1024 * 1024 })).stdout;
  const checkPin = async () => {
    if (await git(repository, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', pin]) !==
        `${pin} ${checkpointCommit} \n`) throw new Error('Checkpoint pin mismatch');
  };
  await checkPin();
  const temporary = await mkdtemp(path.join(tmpdir(), 'gg-rehearse-'));
  try {
    const clone = path.join(temporary, 'repository');
    // --no-local forces transport copying: no hardlinks or alternates to source objects.
    await git(temporary, ['clone', '--no-local', '--no-hardlinks', '--no-checkout',
      '--template=', '--', repository, clone]);
    await git(clone, ['fetch', '--no-tags', '--no-recurse-submodules', repository,
      `+${pin}:refs/gg/rehearsal-checkpoint`]);
    if ((await git(clone, ['rev-parse', 'refs/gg/rehearsal-checkpoint'])).trim() !== checkpointCommit) {
      throw new Error('Fetched checkpoint pin mismatch');
    }
    await checkPin();
    for (const commit of [baseline, checkpointCommit]) {
      if ((await git(clone, ['cat-file', '-t', commit])).trim() !== 'commit') {
        throw new Error('Expected commit object');
      }
    }
    const parents = (await git(clone, ['cat-file', '-p', checkpointCommit]))
      .split('\n\n', 1)[0].split('\n').filter(line => line.startsWith('parent '));
    if (parents.length !== 1 || parents[0] !== `parent ${baseline}`) {
      throw new Error('Checkpoint parent mismatch');
    }
    const diff = await git(clone, ['diff', '--no-ext-diff', '--no-textconv', '--binary', baseline, checkpointCommit, '--']);
    await git(clone, ['checkout', '--detach', baseline]);
    await git(clone, ['merge', '--ff-only', '--no-edit', checkpointCommit]);
    if ((await git(clone, ['rev-parse', 'HEAD'])).trim() !== checkpointCommit) throw new Error('Fast-forward failed');
    let fixtureVerification;
    if (verifySyntheticFixture) {
      // Fixed trusted assertion only: never run repository code or caller commands.
      const head = (await git(clone, ['rev-parse', 'HEAD'])).trim();
      let file;
      try {
        file = await open(path.join(clone, 'expected.json'),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = await file.stat();
        const limit = 64 * 1024;
        if (!stat.isFile() || stat.size > limit) throw new Error('Expected regular fixture within 64 KiB');
        // Bound the read itself, not just the preceding stat.
        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > limit) throw new Error('Fixture exceeds 64 KiB');
        const value = JSON.parse(buffer.subarray(0, length).toString('utf8'));
        if (!value || Array.isArray(value) || typeof value !== 'object' ||
            Object.keys(value).length !== 1 || value.value !== 'right') {
          throw new Error('Expected exactly {"value":"right"}');
        }
        fixtureVerification = Object.freeze({ head, result: 'passed' });
      } catch (error) {
        fixtureVerification = Object.freeze({ head, result: 'failed', reason: error.message });
      } finally {
        await file?.close();
      }
    }
    // Assertion failures still take the normal revert and restoration-check path.
    await git(clone, ['revert', '--no-edit', checkpointCommit]);
    const revertCommit = (await git(clone, ['rev-parse', 'HEAD'])).trim();
    const baselineTree = (await git(clone, ['rev-parse', `${baseline}^{tree}`])).trim();
    const restoredTree = (await git(clone, ['rev-parse', 'HEAD^{tree}'])).trim();
    await git(clone, ['merge-base', '--is-ancestor', checkpointCommit, 'HEAD']);
    if (baselineTree !== restoredTree ||
        (await git(clone, ['rev-parse', 'HEAD^'])).trim() !== checkpointCommit ||
        await git(clone, ['status', '--porcelain=v1', '--untracked-files=all'])) {
      throw new Error('Restoration verification failed');
    }
    return Object.freeze({ ok: !fixtureVerification || fixtureVerification.result === 'passed',
      ...(fixtureVerification ? { fixtureVerification } : {}),
      baseline, checkpointCommit, revertCommit, baselineTree,
      restoredTree, originalRetained: true, diff,
      notice: 'Private-clone rehearsal only; not authorization or application to a user branch.' });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
