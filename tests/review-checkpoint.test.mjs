import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { TaskStore } from '../backend/task-store.mjs';

const cli = resolve('scripts/review-checkpoint.mjs');
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'checkpoint-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const db = join(root, 'tasks.sqlite');
  const store = new TaskStore(db);
  const task = store.createTask({ project: repo, requestKey: 'synthetic', goal: 'goal\u001b[2J' });
  const ref = { project: repo, id: task.id };
  store.transitionTask({ ...ref, from: 'queued', to: 'running' });
  store.completeTask({ ...ref, checkpoint: {
    baseline: 'a'.repeat(40), commit: 'b'.repeat(40), diff: 'diff --git a/x b/x\n+\u001b[31mEVIL\rtext\n+last\n',
  } });
  store.close();
  chmodSync(db, 0o600);
  const args = [cli, '--db', db, '--repo', repo, '--task', task.id, '--sha', 'b'.repeat(40)];
  const state = () => {
    const s = new TaskStore(db);
    try { return s.getTask(ref); } finally { s.close(); }
  };
  return { root, db, args, state };
}
const run = (args, input = '') => spawnSync(process.execPath, args, { input, encoding: 'utf8' });

test('real CLI read-only complete preview escapes controls and pipe cannot decide', t => {
  const f = fixture(t);
  const before = f.state();
  let result = run(f.args);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Baseline: a{40}/);
  assert.match(result.stdout, /Commit: b{40}/);
  assert.match(result.stdout, /\+last/);
  assert.match(result.stdout, /\\u001b\[31mEVIL\\u000dtext/);
  assert.ok(!result.stdout.includes('\u001b'));
  for (const decision of ['approve', 'reject']) {
    result = run([...f.args, '--decide'], `${decision} ${'b'.repeat(40)}\n`);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TTY/);
  }
  result = run([...f.args, '--yes']);
  assert.equal(result.status, 1);
  assert.deepEqual(f.state(), before);
});

test('existing private SQLite only; reject unsafe files and stale SHA', t => {
  const f = fixture(t);
  const before = f.state();
  const changed = (flag, value) => f.args.map((arg, i) => f.args[i - 1] === flag ? value : arg);
  assert.equal(run(changed('--db', join(f.root, 'missing'))).status, 1);
  const fake = join(f.root, 'fake');
  writeFileSync(fake, 'not sqlite', { mode: 0o600 });
  assert.equal(run(changed('--db', fake)).status, 1);
  const link = join(f.root, 'link');
  symlinkSync(f.db, link);
  assert.equal(run(changed('--db', link)).status, 1);
  chmodSync(f.db, 0o644);
  assert.equal(run(f.args).status, 1);
  chmodSync(f.db, 0o600);
  writeFileSync(f.db + '-wal', '', { mode: 0o644 });
  assert.equal(run(f.args).status, 1);
  rmSync(f.db + '-wal');
  chmodSync(f.root, 0o755);
  assert.equal(run(f.args).status, 1);
  chmodSync(f.root, 0o700);
  assert.equal(run(changed('--sha', 'c'.repeat(40))).status, 1);
  assert.deepEqual(f.state(), before);
});

const python = String.raw`
import os, pty, subprocess, select, sys, time
master, slave = pty.openpty()
p = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
output = b''
deadline = time.monotonic() + 10
sent = False
while time.monotonic() < deadline:
    ready, _, _ = select.select([master], [], [], max(0, deadline-time.monotonic()))
    if not ready: break
    try: data = os.read(master, 65536)
    except OSError: break
    if not data: break
    output += data
    if not sent and b'anything else cancels): ' in output:
        os.write(master, sys.argv[1].encode() + b'\n')
        sent = True
if p.poll() is None:
    try: p.wait(timeout=2)
    except subprocess.TimeoutExpired: p.kill(); p.wait(); sys.exit(99)
os.close(master)
sys.stdout.buffer.write(output)
sys.exit(p.returncode)
`;
test('real PTY human SHA-bound approval/rejection and invalid cancellation', t => {
  const available = spawnSync('python3', ['-c', 'import pty']);
  if (available.status !== 0) { t.skip('python3 stdlib pty unavailable'); return; }
  for (const [answer, expected] of [
    [`approve ${'b'.repeat(40)}`, 'approved'],
    [`reject ${'b'.repeat(40)}`, 'rejected'],
    [`approve ${'c'.repeat(40)}`, 'pending'],
    ['yes', 'pending'], ['', 'pending'], ['\x04', 'pending'],
  ]) {
    const f = fixture(t);
    const result = spawnSync('python3', ['-c', python, answer, process.execPath, ...f.args, '--decide'],
      { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(f.state().approval, expected);
    if (expected !== 'pending') assert.match(result.stdout, /not verified or applied/);
  }
});

test('real CLI records checks only against the exact clean candidate checkout and displays per-SHA outcomes', t => {
  const f=fixture(t),repo=join(f.root,'repo');
  const git=(...args)=>{const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim()};
  git('init','-q','-b','main');
  const commit=msg=>git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm',msg);
  writeFileSync(join(repo,'note'),'base');git('add','.');commit('base');const base=git('rev-parse','HEAD');
  writeFileSync(join(repo,'note'),'candidate');git('add','.');commit('candidate');const sha=git('rev-parse','HEAD');
  const checkout=join(f.root,'verify');git('worktree','add','-q','--detach',checkout,sha);
  const store=new TaskStore(f.db);const task=store.createTask({project:repo,requestKey:'check',goal:'measure'});const ref={project:repo,id:task.id};
  store.transitionTask({...ref,from:'queued',to:'running'});
  store.completeTask({...ref,checkpoint:{baseline:base,commit:sha,diff:'verified test fixture'}});store.close();
  const args=[cli,'--repo',repo,'--db',f.db,'--sha',sha,'--task',task.id];
  const attempt=(path,...cmd)=>run([...args,'--worktree',path,'--check','actual measurement','--',...cmd]);
  assert.match(run(args).stdout,/not_run/);
  assert.equal(attempt(repo,'true').status,1);
  assert.equal(attempt(checkout,process.execPath,'-e','console.log("GG_EVIDENCE height=44")').status,0);
  assert.equal(attempt(checkout,'false').status,1);
  assert.equal(run([...args,'--check','other browser','--skip','unavailable']).status,0);
  writeFileSync(join(checkout,'note'),'changed');
  assert.equal(attempt(checkout,'true').status,1);
  const result=run(args);
  for(const value of [sha,'passed','failed','skipped','height=44']) assert.ok(result.stdout.includes(value),value);
  assert.match(run(f.args).stdout,/not_run/);
});
