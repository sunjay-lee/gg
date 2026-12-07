import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, realpathSync, readdirSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { maintenanceFixture } from './helpers/maintenance-fixture.mjs';
import { TaskStore } from '../backend/task-store.mjs';

const cli = fileURLToPath(new URL('../scripts/maintenance.mjs', import.meta.url));
function fixture(t) {
  const f = maintenanceFixture();
  const state = mkdtempSync(join(tmpdir(), 'maintenance-cli-'));
  t.after(() => { f.cleanup(); rmSync(state, { recursive: true, force: true }); });
  const home = join(state, 'account-home');
  mkdirSync(home, { mode: 0o700 });
  // Test-only builtin shim, not a production env/argument escape hatch. Every
  // spawned CLI resolves its OS account home to this disposable fixture.
  const preload = join(state, 'isolated-account.mjs');
  writeFileSync(preload, `import os from 'node:os';
    import { syncBuiltinESMExports } from 'node:module';
    const original = os.userInfo;
    os.userInfo = (...args) => ({ ...original(...args), homedir: ${JSON.stringify(home)} });
    syncBuiltinESMExports();`);
  const db = join(state, 'tasks.sqlite');
  const project = realpathSync(f.git('rev-parse', '--show-toplevel'));
  const store = new TaskStore(db);
  const task = store.createTask({ project, requestKey: 'fixture', goal: 'safe\x1b[2Jgoal' });
  store.transitionTask({ project, id: task.id, from: 'queued', to: 'running' });
  store.completeTask({ project, id: task.id, checkpoint: { baseline: f.B, commit: f.C, diff: '+candidate\n\x1b[31m' } });
  store.recordApproval({ project, id: task.id, decision: 'approved', checkpointCommit: f.C });
  store.close();
  chmodSync(db, 0o600);
  f.git('update-ref', `refs/gg/candidate-checkpoints/${task.id}`, f.C);
  const args = ['--db', db, '--repo', project, '--task', task.id, '--action', 'apply',
    '--branch', 'refs/heads/maintenance', '--old', f.B, '--target', f.C];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_OPTIONS'));
  const command = [process.execPath, '--import', preload, cli];
  const argumentsFor = changes => args.map((value, index) =>
    index % 2 === 1 && Object.hasOwn(changes, args[index - 1]) ? changes[args[index - 1]] : value);
  const run = (extra = [], overrides = {}, changes = {}) => spawnSync(command[0], [...command.slice(1), ...argumentsFor(changes), ...extra],
    { encoding: 'utf8', env: { ...env, ...overrides } });
  const phrase = `apply refs/heads/maintenance ${f.B} ${f.C}`;
  const pty = (answer = phrase, changes = {}) => spawnSync('python3', ['-c', `
import os, pty, subprocess, select, sys, time, errno
master, slave = pty.openpty()
p = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
output = b''
sent = False
deadline = time.monotonic() + 15
while time.monotonic() < deadline:
    ready, _, _ = select.select([master], [], [], 0.1)
    if ready:
        try:
            chunk = os.read(master, 65536)
        except OSError as e:
            if e.errno == errno.EIO: break
            raise
        if not chunk: break
        output += chunk
        if not sent and b'Type exactly ' in output:
            os.write(master, (sys.argv[1] + '\\n').encode())
            sent = True
    if p.poll() is not None and not ready: break
else:
    p.kill()
    p.wait()
    sys.stdout.buffer.write(output)
    sys.exit(124)
os.close(master)
sys.stdout.buffer.write(output)
sys.exit(p.wait())
`, answer, ...command, ...argumentsFor(changes), '--execute'], { env, encoding: 'utf8', timeout: 20000 });
  return { f, home, state, db, run, pty, taskId: task.id };
}

test('default preview is read-only and terminal data is escaped', t => {
  const { f, home, db, run } = fixture(t);
  const before = readFileSync(db);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  for (const label of ['Worktree:', 'Branch:', 'Old:', 'Target:', 'Task:', 'diff', 'Maintenance window']) {
    assert.ok(result.stdout.includes(label));
  }
  assert.ok(result.stdout.includes('\\u001b'));
  assert.equal(result.stdout.includes('\x1b'), false);
  assert.deepEqual(readFileSync(db), before);
  assert.equal(existsSync(join(home, '.gg-maintenance-operations')), false);
  assert.equal(f.git('rev-parse', 'HEAD'), f.B);
});

test('pipes, --yes, and environment confirmation cannot execute', t => {
  const { f, home, run } = fixture(t);
  for (const result of [run(['--execute']), run(['--yes']),
    run(['--execute'], { GG_CONFIRM: 'yes', HOME: '/untrusted', XDG_STATE_HOME: '/untrusted' })]) {
    assert.equal(result.status, 1);
  }
  assert.equal(f.git('rev-parse', 'HEAD'), f.B);
  assert.equal(existsSync(join(home, '.gg-maintenance-operations')), false);
});

test('PTY requires exact phrase; confirmed apply uses a fixed private ledger', t => {
  const { f, home, pty, db } = fixture(t);
  const before = readFileSync(db);
  const cancelled = pty('yes');
  assert.equal(cancelled.status, 1, cancelled.stdout + cancelled.stderr);
  assert.equal(f.git('rev-parse', 'HEAD'), f.B);
  const result = pty();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Operation: succeeded/);
  assert.equal(f.git('rev-parse', 'HEAD'), f.C);
  assert.deepEqual(readFileSync(db), before, 'TaskStore was opened read-only');
  const root = join(home, '.gg-maintenance-operations');
  assert.equal(readdirSync(root).filter(name => name.endsWith('.sqlite')).length, 1);
  // Restore B only in our fixture to prove same request cannot select a fresh log.
  f.git('reset', '--hard', f.B);
  const repeated = pty();
  assert.equal(repeated.status, 1, repeated.stdout + repeated.stderr);
  assert.match(repeated.stdout, /no replay/);
  assert.equal(f.git('rev-parse', 'HEAD'), f.B);
});

test('unsafe private DB mode is refused', t => {
  const { db, run, f } = fixture(t);
  chmodSync(db, 0o644);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /private/);
  assert.equal(f.git('rev-parse', 'HEAD'), f.B);
});

test('symlink ledger namespace is refused, not followed', t => {
  const { home, state, pty, f } = fixture(t);
  const alternate = join(state, 'alternate');
  mkdirSync(alternate, { mode: 0o700 });
  symlinkSync(alternate, join(home, '.gg-maintenance-operations'));
  const result = pty();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(readdirSync(alternate).length, 0);
  assert.equal(f.git('rev-parse', 'HEAD'), f.B);
});

test('symlink ledger database is refused without changing its destination', t => {
  const { home, state, pty, f } = fixture(t);
  const root = join(home, '.gg-maintenance-operations');
  mkdirSync(root, { mode: 0o700 });
  const common = realpathSync(f.git('rev-parse', '--path-format=absolute', '--git-common-dir'));
  const filename = createHash('sha256').update(common).digest('hex') + '.sqlite';
  const destination = join(state, 'canary');
  writeFileSync(destination, 'do not touch\n', { mode: 0o600 });
  symlinkSync(destination, join(root, filename));
  const result = pty();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(readFileSync(destination, 'utf8'), 'do not touch\n');
  assert.equal(f.git('rev-parse', 'HEAD'), f.B);
});

test('PTY apply → explicit preparation → read-only revert preview → separately confirmed revert', t => {
  const { f, pty, run, taskId, db } = fixture(t);
  const beforeDB = readFileSync(db);
  let result = pty();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const prepareOptions = { '--action': 'prepare-revert' };
  const rollbackRef = `refs/gg/revert-checkpoints/${taskId}`;
  result = run([], {}, prepareOptions);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PREPARATION WRITES/);
  assert.throws(() => f.git('rev-parse', '--verify', rollbackRef));
  result = pty('yes', prepareOptions);
  assert.equal(result.status, 1);
  assert.throws(() => f.git('rev-parse', '--verify', rollbackRef));
  result = pty(`prepare-revert refs/heads/maintenance ${f.B} ${f.C}`, prepareOptions);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Prepared only; NOT applied/);
  const R = f.git('rev-parse', rollbackRef);
  assert.equal(f.git('rev-parse', 'HEAD'), f.C);
  assert.equal(f.read('tracked.txt'), 'candidate\n');
  const changes = { '--action': 'revert', '--old': f.C, '--target': R };
  result = run([], {}, changes);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Exact C -> R diff/);
  assert.equal(f.git('rev-parse', 'HEAD'), f.C);
  result = run(['--execute'], {}, changes);
  assert.equal(result.status, 1);
  result = pty(`apply refs/heads/maintenance ${f.C} ${R}`, changes);
  assert.equal(result.status, 1);
  assert.equal(f.git('rev-parse', 'HEAD'), f.C);
  const fake = f.git('commit-tree', `${f.B}^{tree}`, '-p', f.C, '-m', 'fake same-tree R');
  result = run([], {}, { ...changes, '--target': fake });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /rollback pin/);
  result = pty(`revert refs/heads/maintenance ${f.C} ${R}`, changes);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(f.git('rev-list', '--first-parent', 'HEAD'), `${R}\n${f.C}\n${f.B}`);
  assert.equal(f.read('tracked.txt'), 'base\n');
  assert.equal(f.git('status', '--porcelain=v1'), '');
  assert.equal(f.git('diff', '--cached', f.B), '');
  assert.equal(f.git('symbolic-ref', 'HEAD'), 'refs/heads/maintenance');
  assert.deepEqual(readFileSync(db), beforeDB);
});

test('CLI does not attribute an external apply; advancing original branch blocks revert', t => {
  const { f, run, pty, taskId } = fixture(t);
  f.git('merge', '--ff-only', f.C);
  let result = run([], {}, { '--action': 'prepare-revert' });
  assert.equal(result.status, 1);
  f.git('reset', '--hard', f.B);
  result = pty();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  result = pty(`prepare-revert refs/heads/maintenance ${f.B} ${f.C}`, { '--action': 'prepare-revert' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const R = f.git('rev-parse', `refs/gg/revert-checkpoints/${taskId}`);
  f.git('commit', '--allow-empty', '-m', 'external advancement');
  const external = f.git('rev-parse', 'HEAD');
  result = run([], {}, { '--action': 'revert', '--old': f.C, '--target': R });
  assert.equal(result.status, 1);
  assert.equal(f.git('rev-parse', 'HEAD'), external);
});
