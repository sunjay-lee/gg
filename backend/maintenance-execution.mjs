import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { preflightMaintenance } from './maintenance-preflight.mjs';

const exec = promisify(execFile);

/**
 * Trusted local library only: trusted stores, confirmation function, repositories
 * and maintenance window are host responsibilities. Not CLI/MCP authorization,
 * human authentication, or protection against malicious Git configuration.
 * Never replay, infer attribution after interruption, or automatically roll back.
 */
export async function executeMaintenance(options) {
  const {withWorkspaceLock} = await import('./workspace-lock.mjs');
  return withWorkspaceLock(options.request.project, () => executeLocked(options));
}
async function executeLocked({ taskStore, operationStore, request, confirmExecution }) {
  const keys = ['requestKey', 'action', 'taskId', 'commonGitDir', 'worktreeGitDir',
    'project', 'branch', 'expectedOld', 'targetOid'];
  const binding = Object.freeze(Object.fromEntries(keys.map(key => [key, request[key]])));
  if (!['apply', 'revert'].includes(binding.action)) throw new Error('Invalid action');
  if (typeof binding.taskId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(binding.taskId)) {
    throw new Error('Invalid task ID');
  }
  if (operationStore.getOperation(binding.requestKey)) throw new Error('Request already recorded; no replay');
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' });
  const git = async args => (await exec('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...args],
  { cwd: binding.project, env, maxBuffer: 16 * 1024 * 1024 })).stdout;
  const preflight = () => preflightMaintenance({
    project: binding.project, expectedCommonGitDir: binding.commonGitDir,
    expectedWorktreeGitDir: binding.worktreeGitDir, expectedBranchRef: binding.branch,
    expectedOld: binding.expectedOld, targetCommit: binding.targetOid,
  });
  async function checkTask() {
    const task = taskStore.getTask({ project: binding.project, id: binding.taskId });
    if (!task || task.project !== binding.project || task.id !== binding.taskId ||
        task.status !== 'completed' || task.approval !== 'approved' ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(task.checkpoint_baseline ?? '') ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(task.checkpoint_commit ?? '')) {
      throw new Error('Approved same-project candidate required');
    }
    const B = task.checkpoint_baseline;
    const C = task.checkpoint_commit;
    const ref = `refs/gg/candidate-checkpoints/${binding.taskId}`;
    if (await git(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref]) !== `${ref} ${C} \n`) {
      throw new Error('Task pin mismatch');
    }
    for (const commit of [B, C]) {
      if ((await git(['cat-file', '-t', commit])).trim() !== 'commit') throw new Error('Invalid candidate commit');
    }
    const parents = (await git(['cat-file', '-p', C])).split('\n\n', 1)[0]
      .split('\n').filter(line => line.startsWith('parent '));
    if (parents.length !== 1 || parents[0] !== `parent ${B}`) throw new Error('Candidate parent mismatch');
    if (binding.action === 'apply') {
      if (binding.expectedOld !== B || binding.targetOid !== C) throw new Error('Apply binding mismatch');
    } else {
      const rollbackRef = `refs/gg/revert-checkpoints/${binding.taskId}`;
      if (await git(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', rollbackRef]) !==
          `${rollbackRef} ${binding.targetOid} \n`) throw new Error('Rollback pin mismatch');
      if (!operationStore.listOperations({ commonGitDir: binding.commonGitDir }).some(op =>
        op.phase === 'succeeded' && op.action === 'apply' && op.taskId === binding.taskId &&
        op.project === binding.project && op.worktreeGitDir === binding.worktreeGitDir &&
        op.branch === binding.branch && op.expectedOld === B && op.targetOid === C)) {
        throw new Error('No recorded successful apply for this exact target');
      }
      if (binding.expectedOld !== C ||
          (await git(['rev-parse', `${binding.targetOid}^{tree}`])).trim() !==
          (await git(['rev-parse', `${B}^{tree}`])).trim()) {
        throw new Error('Revert binding/tree mismatch');
      }
    }
  }
  await preflight();
  await checkTask();
  if (typeof confirmExecution !== 'function' || await confirmExecution(binding) !== true) {
    throw new Error('Explicit trusted host execution confirmation required');
  }
  const intent = operationStore.beginIntent(binding);
  if (!intent.created) throw new Error('Request already recorded; no replay');
  const transition = (from, to) => {
    if (!operationStore.transition({ requestKey: binding.requestKey, from, to })) {
      throw new Error(`Operation state conflict: ${from} -> ${to}`);
    }
  };
  try {
    await preflight();
    await checkTask();
  } catch (error) {
    transition('intent', 'not_applied');
    throw error;
  }
  transition('intent', 'started'); // Durable write-ahead CAS before invoking Git.
  try {
    await git(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', binding.targetOid]);
    if ((await git(['symbolic-ref', 'HEAD'])).trim() !== binding.branch ||
        (await git(['rev-parse', 'HEAD'])).trim() !== binding.targetOid ||
        await git(['diff', '--cached', '--no-ext-diff', binding.targetOid, '--']) ||
        await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])) {
      throw new Error('Postcondition mismatch');
    }
    transition('started', 'succeeded');
    return operationStore.getOperation(binding.requestKey);
  } catch (error) {
    transition('started', 'interrupted');
    throw error;
  }
}
