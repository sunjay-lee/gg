#!/usr/bin/env node
import { constants, lstatSync, realpathSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname, join, parse, isAbsolute } from 'node:path';
import { userInfo } from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { TaskStore } from '../backend/task-store.mjs';
import { OperationStore } from '../backend/operation-store.mjs';
import { preflightMaintenance } from '../backend/maintenance-preflight.mjs';
import { executeMaintenance } from '../backend/maintenance-execution.mjs';
import { prepareRevert } from '../backend/prepare-revert.mjs';

// Trusted local operators/repositories only, not authentication or a malicious
// Git-config sandbox. Same-UID software can forge a PTY or modify these databases.
const safe = value => String(value).replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g,
  c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const exec = promisify(execFile);

function ancestors(location) {
  for (let current = dirname(location); ; current = dirname(current)) {
    const s = lstatSync(current);
    // Permit root-owned sticky /tmp as an ancestor of private test fixtures.
    const stickyRoot = s.uid === 0 && (s.mode & 0o1000);
    if (s.isSymbolicLink() || !s.isDirectory() || ((s.mode & 0o022) && !stickyRoot)) {
      throw new Error('Unsafe directory ancestry');
    }
    if (current === parse(current).root) break;
  }
}
function privatePath(location, directory = false) {
  ancestors(location);
  const s = lstatSync(location);
  if (s.isSymbolicLink() || !(directory ? s.isDirectory() : s.isFile()) ||
      s.uid !== process.getuid() || (s.mode & 0o077) || (!directory && s.nlink !== 1)) {
    throw new Error('Expected private owned non-symlink directory/file');
  }
  return s;
}
function database(location) {
  privatePath(dirname(location), true);
  const identity = privatePath(location);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { privatePath(location + suffix); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return identity;
}
function sameDatabase(location, identity) {
  const now = database(location);
  if (now.dev !== identity.dev || now.ino !== identity.ino) throw new Error('Database replaced');
}
function ledgerPath(commonGitDir, create = true) {
  // OS account home, NOT HOME/XDG/CLI configuration. One permanent namespace
  // and one filename per canonical common dir; no alternate-ledger option.
  const home = userInfo().homedir;
  if (!isAbsolute(home) || realpathSync(home) !== home) throw new Error('Unsafe account home');
  ancestors(join(home, 'sentinel'));
  const root = join(home, '.gg-maintenance-operations');
  if (create) try { mkdirSync(root, { mode: 0o700 }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  privatePath(root, true);
  const filename = join(root, createHash('sha256').update(commonGitDir).digest('hex') + '.sqlite');
  if (create) try {
    const fd = openSync(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
      constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  database(filename);
  return filename;
}

async function main() {
  const args = process.argv.slice(2);
  const options = {};
  const flags = ['--db', '--repo', '--task', '--action', '--branch', '--old', '--target'];
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if ((!flags.includes(key) && key !== '--execute') || Object.hasOwn(options, key)) {
      throw new Error('Unknown/duplicate option; --yes and environment confirmation are unsupported');
    }
    options[key] = key === '--execute' ? true : args[++i];
  }
  for (const key of flags) {
    if (typeof options[key] !== 'string' || !options[key] || options[key].startsWith('--')) {
      throw new Error(`Required explicit option: ${key}`);
    }
  }
  const action = options['--action'];
  if (!['apply', 'prepare-revert', 'revert'].includes(action)) throw new Error('Expected apply, prepare-revert or revert action');
  if (options['--execute'] && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error('Execution requires real stdin and stdout TTYs; pipes refused');
  }
  const project = options['--repo'];
  const dbPath = options['--db'];
  for (const location of [project, dbPath]) {
    if (!isAbsolute(location) || realpathSync(location) !== location) throw new Error('Explicit canonical absolute paths required');
  }
  const identity = database(dbPath);
  const taskStore = Object.create(TaskStore.prototype);
  taskStore.db = new DatabaseSync(dbPath, { readOnly: true });
  let operations;
  try {
    sameDatabase(dbPath, identity);
    const task = taskStore.getTask({ project, id: options['--task'] });
    if (!task || task.status !== 'completed' || task.approval !== 'approved' ||
        (action === 'revert' ? task.checkpoint_commit !== options['--old'] :
          task.checkpoint_baseline !== options['--old'] || task.checkpoint_commit !== options['--target'])) {
      throw new Error('Same-project completed approved candidate and exact old/target required');
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
    Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' });
    const git = async args => (await exec('git', ['-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false', ...args], { cwd: project, env, maxBuffer:64*1024*1024 })).stdout.trim();
    const commonGitDir = realpathSync(await git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
    const worktreeGitDir = realpathSync(await git(['rev-parse', '--absolute-git-dir']));
    if (action !== 'prepare-revert') await preflightMaintenance({ project, expectedCommonGitDir: commonGitDir,
      expectedWorktreeGitDir: worktreeGitDir, expectedBranchRef: options['--branch'],
      expectedOld: options['--old'], targetCommit: options['--target'] });
    const pin = `refs/gg/candidate-checkpoints/${task.id}`;
    if (await git(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', pin]) !== `${pin} ${task.checkpoint_commit}`) {
      throw new Error('Exact non-symbolic task pin required');
    }
    let filename;
    let ledgerIdentity;
    if (action !== 'apply') {
      // A missing ledger is a refusal, never evidence of an earlier apply.
      filename = ledgerPath(commonGitDir, false);
      ledgerIdentity = database(filename);
      operations = new OperationStore(filename, { readOnly: true });
      if (!operations.listOperations({ commonGitDir }).some(op =>
        op.action === 'apply' && op.phase === 'succeeded' && op.taskId === task.id &&
        op.project === project && op.worktreeGitDir === worktreeGitDir &&
        op.branch === options['--branch'] && op.expectedOld === task.checkpoint_baseline &&
        op.targetOid === task.checkpoint_commit)) throw new Error('No recorded successful apply for this exact target');
      if (await git(['symbolic-ref', 'HEAD']) !== options['--branch'] ||
          await git(['rev-parse', 'HEAD']) !== task.checkpoint_commit) throw new Error('Original branch advanced or changed');
      if (action === 'revert') {
        const rollbackPin = `refs/gg/revert-checkpoints/${task.id}`;
        if (await git(['for-each-ref', '--format=%(refname) %(objectname) %(symref)', rollbackPin]) !==
            `${rollbackPin} ${options['--target']}`) throw new Error('Exact non-symbolic rollback pin required');
        if (await git(['rev-parse', `${options['--target']}^{tree}`]) !==
            await git(['rev-parse', `${task.checkpoint_baseline}^{tree}`])) throw new Error('Rollback tree mismatch');
      }
    }
    const diff = action === 'revert' ? await git(['diff', '--no-ext-diff', '--no-textconv',
      '--no-renames', '--binary', options['--old'], options['--target'], '--']) : task.checkpoint_diff.startsWith('gg-diff-sha256:')
        ? await (await import('../backend/engineering-fixer.mjs')).confirmedDiff(project,task)
        : task.checkpoint_diff;
    process.stdout.write(`READ-ONLY PREVIEW (unless separately confirmed)\nWorktree: ${safe(project)}\nCommon Git dir: ${safe(commonGitDir)}\nWorktree Git dir: ${safe(worktreeGitDir)}\nAction: ${action}\nBranch: ${safe(options['--branch'])}\nOld: ${safe(options['--old'])}\nTarget: ${safe(options['--target'])}\nTask: ${safe(task.id)}\nGoal: ${safe(task.goal)}\n${action === 'revert' ? 'Exact C -> R diff' : 'Stored reviewed diff'} (not proof of tests):\n${safe(diff)}\nMaintenance window required: exclude concurrent writers throughout execution. Instantaneous checks are not authorization or human authentication. Trusted local repositories only; malicious Git configuration is not sandboxed.\n`);
    if (action === 'prepare-revert') {
      process.stdout.write('PREPARATION WRITES objects and a task-specific rollback retention ref; never the target worktree/index/HEAD/user branch. R is not applied. Requires its own --execute and confirmation.\n');
      if (!options['--execute']) return;
      const phrase = `prepare-revert ${options['--branch']} ${options['--old']} ${options['--target']}`;
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      let answer;
      try { answer = await rl.question(`Type exactly ${safe(JSON.stringify(phrase))}: `); }
      finally { rl.close(); }
      if (answer !== phrase) throw new Error('Separate preparation confirmation required');
      sameDatabase(dbPath, identity);
      sameDatabase(filename, ledgerIdentity);
      if (await git(['symbolic-ref', 'HEAD']) !== options['--branch'] ||
          await git(['rev-parse', 'HEAD']) !== task.checkpoint_commit) throw new Error('Original branch advanced or changed');
      const prepared = await prepareRevert({ taskStore, project, taskId: task.id,
        baseline: task.checkpoint_baseline, candidateCommit: task.checkpoint_commit });
      process.stdout.write(`Prepared only; NOT applied.\nRollback ref: ${safe(prepared.revertRef)}\nR: ${safe(prepared.revertCommit)}\nExact C -> R diff:\n${safe(prepared.diff)}\n`);
      return;
    }
    if (!options['--execute']) return;
    const request = Object.freeze({
      // Stable across repeated invocations: no random key that bypasses replay protection.
      requestKey: createHash('sha256').update(JSON.stringify([
        action, project, commonGitDir, worktreeGitDir, options['--branch'],
        options['--old'], options['--target'], task.id,
      ])).digest('hex'),
      action, project, commonGitDir, worktreeGitDir, taskId: task.id,
      branch: options['--branch'], expectedOld: options['--old'], targetOid: options['--target'],
    });
    // Construct the durable ledger before executor confirmation, never in preview.
    operations?.close();
    operations = undefined;
    filename = ledgerPath(commonGitDir, action === 'apply');
    ledgerIdentity = database(filename);
    const priorMask = process.umask(0o077);
    try { operations = new OperationStore(filename); } finally { process.umask(priorMask); }
    sameDatabase(filename, ledgerIdentity);
    const result = await executeMaintenance({
      taskStore, operationStore: operations, request,
      confirmExecution: async binding => {
        const phrase = `${binding.action} ${binding.branch} ${binding.expectedOld} ${binding.targetOid}`;
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        let answer;
        try { answer = await rl.question(`Type exactly ${safe(JSON.stringify(phrase))}: `); }
        finally { rl.close(); }
        sameDatabase(dbPath, identity);
        sameDatabase(filename, ledgerIdentity);
        return answer === phrase;
      },
    });
    process.stdout.write(`Operation: ${safe(result.phase)}\n`);
  } finally {
    operations?.close();
    taskStore.close();
  }
}

main().catch(error => {
  process.stderr.write(`Maintenance refused: ${safe(error.message)}\n`);
  process.exitCode = 1;
});
