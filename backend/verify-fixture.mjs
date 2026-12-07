import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { TaskStore } from './task-store.mjs';

const exec = promisify(execFile);
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_BYTES = 64 * 1024;
const scope = 'Only the fixed synthetic expected.json fixture; not general code testing or apply authorization.';

/** Trusted local caller supplies the store, never a model-supplied task snapshot. */
export async function verifyFixture({ store, repository, taskId, checkpointCommit }) {
  const report = {
    status: 'invalid_evidence', repository, taskId, baseline: null,
    checkpointCommit, scope, checks: [],
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
  const git = async args => (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repository, env, maxBuffer: MAX_BYTES + 8192,
  })).stdout;
  try {
    if (!(store instanceof TaskStore) || !uuid.test(taskId) || !oid(checkpointCommit)) {
      throw new Error('Invalid local store, task ID or exact checkpoint OID');
    }
    const root = await realpath((await git(['rev-parse', '--show-toplevel'])).trim());
    if (root !== repository) throw new Error('Repository must be its canonical root');
    const task = store.getTask({ project: root, id: taskId });
    if (!task || task.project !== root || task.status !== 'completed' ||
        task.checkpoint_commit !== checkpointCommit || !oid(task.checkpoint_baseline)) {
      throw new Error('Stored task/checkpoint binding mismatch');
    }
    report.baseline = task.checkpoint_baseline;
    const ref = `refs/gg/candidate-checkpoints/${taskId}`;
    const pins = await git(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref]);
    if (pins !== `${ref} ${checkpointCommit} \n`) {
      throw new Error('Task checkpoint pin mismatch');
    }
    for (const commit of [checkpointCommit, report.baseline]) {
      if ((await git(['cat-file', '-t', commit])).trim() !== 'commit') throw new Error('Not a commit object');
    }
    const commit = await git(['cat-file', 'commit', checkpointCommit]);
    const parents = commit.split('\n\n')[0].split('\n').filter(line => line.startsWith('parent '));
    if (parents.length !== 1 || parents[0] !== `parent ${report.baseline}`) {
      throw new Error('Checkpoint baseline mismatch');
    }
    const entry = await git(['ls-tree', '-z', checkpointCommit, '--', 'expected.json']);
    const match = /^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\texpected\.json\0$/.exec(entry);
    if (!match) throw new Error('Fixture must be a regular Git blob');
    const blob = match[2];
    const size = Number((await git(['cat-file', '-s', blob])).trim());
    if (!Number.isSafeInteger(size) || size > MAX_BYTES || size < 0) throw new Error('Fixture exceeds size limit');
    const content = await git(['cat-file', 'blob', blob]);
    let value;
    try { value = JSON.parse(content); } catch { throw new Error('Fixture is not valid JSON'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== 1 || typeof value.value !== 'string' ||
        Buffer.byteLength(value.value) > 4096) throw new Error('Invalid fixture schema');
    const passed = value.value === 'right';
    report.checks.push({
      id: 'fixture.value.equals-right', blob, expected: 'right', actual: value.value,
      result: passed ? 'passed' : 'failed',
    });
    report.status = passed ? 'passed' : 'failed';
  } catch (error) {
    report.checks.push({ id: 'fixture.evidence', result: 'invalid_evidence', actual: error.message });
  }
  return report;
}
