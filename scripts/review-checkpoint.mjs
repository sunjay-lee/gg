#!/usr/bin/env node
import { constants, lstatSync, openSync, closeSync, readSync, fstatSync, realpathSync } from 'node:fs';
import { resolve, dirname, parse } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline/promises';
import { approvalEvidence, recordCheck, evidenceFor } from '../backend/candidate-evidence.mjs';
import { TaskStore } from '../backend/task-store.mjs';

// This is a trusted local human entry point, not a service/API authorization layer.
// TTY checks prevent accidental use/ordinary pipes; they do not prove a natural
// person is present. Same-UID programs can create PTYs or access SQLite directly.
// Only trusted operators may execute this CLI. Never grant remote models execution
// access on the strength of these checks.
const safe = value => String(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
  c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function privateStat(path, directory = false) {
  const s = lstatSync(path);
  if (s.isSymbolicLink() || !(directory ? s.isDirectory() : s.isFile()) ||
      s.uid !== process.getuid() || (s.mode & 0o077) || (!directory && s.nlink !== 1)) {
    throw new Error('database directory/files must be private, owned, non-symlink ordinary files');
  }
  return s;
}

function validateDatabase(path) {
  let ancestor = dirname(path);
  while (true) {
    if (lstatSync(ancestor).isSymbolicLink()) throw new Error('symlink directory forbidden');
    if (ancestor === parse(ancestor).root) break;
    ancestor = dirname(ancestor);
  }
  privateStat(dirname(path), true);
  const stat = privateStat(path);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { privateStat(path + suffix); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('database changed');
    const header = Buffer.alloc(16);
    if (readSync(fd, header, 0, 16, 0) !== 16 ||
        !header.equals(Buffer.from('SQLite format 3\0'))) throw new Error('not an existing SQLite database');
  } finally { closeSync(fd); }
  return stat;
}

async function main() {
  const args = process.argv.slice(2);
  const boundary=args.indexOf('--');
  const command=boundary<0?[]:args.splice(boundary).slice(1);
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!['--db', '--repo', '--task', '--sha', '--decide','--worktree','--check','--skip'].includes(key) || key in options) {
      throw new Error('usage: --db FILE --repo ABSOLUTE_ROOT --task UUID --sha SHA [--decide]');
    }
    options[key] = key === '--decide' ? true : args[++i];
  }
  for (const key of ['--db', '--repo', '--task', '--sha']) {
    if (typeof options[key] !== 'string' || !options[key]) throw new Error(`missing ${key}`);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options['--task']) ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(options['--sha'])) throw new Error('invalid UUID/SHA');
  const checking=Object.hasOwn(options,'--check');
  if (checking && (options['--decide'] || (!options['--skip'] && !options['--worktree'])) ||
      !checking && (command.length || options['--skip'] || options['--worktree'])) throw Error('Invalid check options');
  const project = options['--repo'];
  if (resolve(project) !== project || realpathSync(project) !== project) throw new Error('repo must be an explicit canonical absolute path');
  const path = resolve(options['--db']);
  const identity = validateDatabase(path);
  // Avoid TaskStore's create/migrate constructor: previews must be strictly read-only.
  const store = Object.create(TaskStore.prototype);
  store.db = new DatabaseSync(path, { readOnly: !options['--decide'] && !checking });
  try {
    const ref = { project, id: options['--task'] };
    const task = store.getTask(ref);
    let preview = store.getPreview(ref);
    if (!preview || preview.commit !== options['--sha']) throw new Error('candidate absent or SHA mismatch');
    if(preview.diff.startsWith('gg-diff-sha256:')){
      const {confirmedDiff}=await import('../backend/engineering-fixer.mjs');
      preview={...preview,diff:await confirmedDiff(project,task)};
    }
    if (checking) {
      const check=await recordCheck(store.db,{project,task:ref.id,sha:preview.commit,worktree:options['--worktree'],label:options['--check'],skip:options['--skip'],command});
      process.stdout.write(safe(JSON.stringify(check))+'\n');
      if(check.status==='failed') process.exitCode=1;
      return;
    }
    const snapshot=await approvalEvidence(store.db,project,ref.id,preview);
    const checks=JSON.stringify(evidenceFor(store.db,ref.id,preview.commit));
    process.stdout.write('Candidate evidence: '+safe(JSON.stringify(snapshot))+'\n');
    const original = JSON.stringify(task);
    process.stdout.write(`Repository: ${safe(project)}\nTask: ${safe(ref.id)}\nTarget (goal): ${safe(task.goal)}\nBaseline: ${safe(preview.baseline)}\nCommit: ${safe(preview.commit)}\nApproval: ${safe(task.approval)}\nFull diff:\n${safe(preview.diff)}\n`);
    if (!options['--decide']) return;
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('decisions require interactive input and output TTYs');
    if (task.approval !== 'pending') throw new Error('decision already recorded');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answer;
    try {
      answer = await rl.question(`Record only, NOT verification or apply. Type "approve ${preview.commit}" or "reject ${preview.commit}" (anything else cancels): `);
    } catch { return; } finally { rl.close(); }
    const decision = answer === `approve ${preview.commit}` ? 'approved'
      : answer === `reject ${preview.commit}` ? 'rejected' : null;
    if (!decision) { process.stdout.write('Cancelled; unchanged.\n'); return; }
    const current = validateDatabase(path);
    if (identity.dev !== current.dev || identity.ino !== current.ino) throw new Error('database replaced');
    store.db.exec('BEGIN IMMEDIATE');
    try {
      if (JSON.stringify(evidenceFor(store.db,ref.id,preview.commit))!==checks || JSON.stringify(store.getTask(ref)) !== original) throw new Error('task changed; review again');
      if (!store.recordApproval({ ...ref, decision, checkpointCommit: preview.commit })) throw new Error('stale decision');
      store.db.exec('COMMIT');
    } catch (error) { store.db.exec('ROLLBACK'); throw error; }
    process.stdout.write(`Recorded ${decision}; not verified or applied.\n`);
  } finally { store.close(); }
}

main().catch(error => {
  process.stderr.write(`Review refused: ${safe(error.message)}\n`);
  process.exitCode = 1;
});
