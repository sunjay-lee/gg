import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, readFile, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const exec = promisify(execFile);
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

/**
 * Trusted local repositories/stores, under a maintenance window only. Not a
 * hostile Git-config sandbox, execution authorization, or automatic application.
 * The only source writes are imported objects and a create-only task retention
 * ref. No source checkout, index, HEAD, user branch, or FETCH_HEAD updates.
 */
export async function prepareRevert({ taskStore, project, taskId, baseline, candidateCommit }) {
  if (typeof project !== 'string' || !path.isAbsolute(project) || await realpath(project) !== project) {
    throw new Error('Expected canonical project');
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskId ?? '') ||
      !oid(baseline) || !oid(candidateCommit)) throw new Error('Expected task UUID and full B/C OIDs');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TEMPLATE_DIR: '', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'Prepared rollback', GIT_AUTHOR_EMAIL: 'rollback@example.invalid',
    GIT_COMMITTER_NAME: 'Prepared rollback', GIT_COMMITTER_EMAIL: 'rollback@example.invalid' });
  const git = async (cwd, args) => (await exec('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
    '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args],
  { cwd, env, maxBuffer: 32 * 1024 * 1024 })).stdout;
  const source = args => git(project, args);
  if (await realpath((await source(['rev-parse', '--show-toplevel'])).trim()) !== project ||
      (await source(['rev-parse', '--is-shallow-repository'])).trim() !== 'false') {
    throw new Error('Expected complete project worktree');
  }
  const candidateRef = `refs/gg/candidate-checkpoints/${taskId}`;
  const revertRef = `refs/gg/revert-checkpoints/${taskId}`;
  async function checkTask() {
    const task = taskStore.getTask({ project, id: taskId });
    if (!task || task.project !== project || task.id !== taskId || task.status !== 'completed' ||
        task.approval !== 'approved' || task.checkpoint_baseline !== baseline ||
        task.checkpoint_commit !== candidateCommit) throw new Error('Exact approved same-project B/C required');
    if (await source(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', candidateRef]) !==
        `${candidateRef} ${candidateCommit} \n`) throw new Error('Candidate pin mismatch');
    for (const commit of [baseline, candidateCommit]) {
      if ((await source(['cat-file', '-t', commit])).trim() !== 'commit') throw new Error('Expected commit');
    }
    const parents = (await source(['cat-file', '-p', candidateCommit])).split('\n\n', 1)[0]
      .split('\n').filter(line => line.startsWith('parent '));
    if (parents.length !== 1 || parents[0] !== `parent ${baseline}`) throw new Error('Candidate parent mismatch');
  }
  async function verify(run, R) {
    if (!oid(R) || (await run(['cat-file', '-t', R])).trim() !== 'commit') throw new Error('Invalid rollback commit');
    const parents = (await run(['cat-file', '-p', R])).split('\n\n', 1)[0]
      .split('\n').filter(line => line.startsWith('parent '));
    if (parents.length !== 1 || parents[0] !== `parent ${candidateCommit}` ||
        (await run(['rev-parse', `${R}^{tree}`])).trim() !==
        (await run(['rev-parse', `${baseline}^{tree}`])).trim()) throw new Error('Rollback parent/tree mismatch');
  }
  async function existing() {
    // lstat also detects dangling symbolic refs that for-each-ref omits.
    const location = (await source(['rev-parse', '--path-format=absolute', '--git-path', revertRef])).trim();
    let loose = false;
    try { await lstat(location); loose = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const rows = await source(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', revertRef]);
    if (!rows && !loose) return null;
    const match = rows.match(new RegExp(`^${revertRef} ([0-9a-f]{40}|[0-9a-f]{64}) \\n$`));
    if (!match) throw new Error('Existing rollback ref is symbolic or invalid; never overwrite');
    await verify(source, match[1]);
    return match[1];
  }
  const result = async (R, reused) => Object.freeze({
    project, taskId, baseline, candidateCommit, revertCommit: R, revertRef, reused,
    diff: await source(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary',
      candidateCommit, R, '--']),
    notice: 'Prepared objects and retention ref only; no execution authorization or application.',
  });
  await checkTask();
  const prior = await existing();
  if (prior) return result(prior, true);
  const base = await realpath(tmpdir());
  const relative = path.relative(project, base);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('Private clone must be outside source project');
  }
  const container = await mkdtemp(path.join(base, 'gg-prepare-revert-'));
  const clone = path.join(container, 'clone');
  try {
    await git(container, ['clone', '--no-local', '--no-hardlinks', '--no-checkout',
      '--no-tags', '--template=', '--', project, clone]);
    const local = args => git(clone, args);
    await local(['fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules',
      '--no-auto-maintenance', '--refmap=', '--', project, candidateCommit]);
    await local(['checkout', '--detach', candidateCommit]);
    await local(['revert', '--no-edit', candidateCommit]);
    const R = (await local(['rev-parse', 'HEAD'])).trim();
    await verify(local, R);
    await checkTask();
    const raced = await existing();
    if (raced) return result(raced, true);
    const refs = await source(['for-each-ref', '--format=%(refname) %(objectname) %(symref)']);
    const fetchPath = (await source(['rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD'])).trim();
    const fetchHead = async () => readFile(fetchPath).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const beforeFetch = await fetchHead();
    // Explicit raw OID and empty refmap: object-only import, no remote tracking
    // refs, tags or FETCH_HEAD. Never use a destination refspec here.
    await source(['fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules',
      '--no-auto-maintenance', '--refmap=', '--', clone, R]);
    const afterFetch = await fetchHead();
    if (await source(['for-each-ref', '--format=%(refname) %(objectname) %(symref)']) !== refs ||
        (beforeFetch === null ? afterFetch !== null : afterFetch === null || !beforeFetch.equals(afterFetch))) {
      throw new Error('Import changed refs/FETCH_HEAD or concurrent writer observed; no rollback attempted');
    }
    await verify(source, R);
    await checkTask();
    const last = await existing();
    if (last) return result(last, true);
    // Native create-only CAS, never dereference a symbolic destination. All
    // source ref activity must remain excluded by the caller's maintenance window.
    await source(['update-ref', '--no-deref', revertRef, R, '0'.repeat(R.length)]);
    return result(R, false);
  } finally {
    // Only this call's freshly allocated private clone container is removed.
    await rm(container, { recursive: true, force: true });
  }
}
