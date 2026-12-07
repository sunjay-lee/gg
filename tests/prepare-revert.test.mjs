import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { maintenanceFixture } from './helpers/maintenance-fixture.mjs';
import { TaskStore } from '../backend/task-store.mjs';
import { prepareRevert } from '../backend/prepare-revert.mjs';

function setup(t, approved = true) {
  const f = maintenanceFixture();
  const state = mkdtempSync(join(tmpdir(), 'prepare-revert-store-'));
  const taskStore = new TaskStore(join(state, 'tasks.sqlite'));
  t.after(() => { taskStore.close(); f.cleanup(); rmSync(state, { recursive: true, force: true }); });
  const project = realpathSync(f.git('rev-parse', '--show-toplevel'));
  const task = taskStore.createTask({ project, requestKey: 'fixture', goal: 'revert' });
  const id = task.id;
  taskStore.transitionTask({ project, id, from: 'queued', to: 'running' });
  taskStore.completeTask({ project, id, checkpoint: { baseline: f.B, commit: f.C, diff: 'fixture' } });
  if (approved) taskStore.recordApproval({ project, id, decision: 'approved', checkpointCommit: f.C });
  const pin = `refs/gg/candidate-checkpoints/${id}`;
  const revertRef = `refs/gg/revert-checkpoints/${id}`;
  f.git('update-ref', pin, f.C);
  const input = { taskStore, project, taskId: id, baseline: f.B, candidateCommit: f.C };
  return { f, input, pin, revertRef, project };
}

function snapshot(project) {
  const files = {};
  function walk(directory, prefix = '') {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = prefix + entry.name;
      // Object import is allowed; all other source files must be unchanged.
      if (name === '.git/objects') continue;
      if (entry.isDirectory()) walk(join(directory, entry.name), `${name}/`);
      else files[name] = readFileSync(join(directory, entry.name)).toString('base64');
    }
  }
  walk(project);
  return files;
}

test('private clone prepares and pins exact C → R; source dirt/index/HEAD/refs/FETCH_HEAD preserved', async t => {
  const { f, input, project, revertRef } = setup(t);
  f.installHook();
  f.write('tracked.txt', 'external staged\n');
  f.git('add', 'tracked.txt');
  f.write('tracked.txt', 'external unstaged\n');
  f.write('ignored.txt', 'external ignored\n');
  f.write('.git/FETCH_HEAD', 'external fetch sentinel\n');
  const before = snapshot(project);
  const result = await prepareRevert(input);
  assert.equal(result.reused, false);
  assert.equal(f.git('rev-list', '--parents', '-n', '1', result.revertCommit), `${result.revertCommit} ${f.C}`);
  assert.equal(f.git('rev-parse', `${result.revertCommit}^{tree}`), f.git('rev-parse', `${f.B}^{tree}`));
  assert.equal(result.diff, f.git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', f.C, result.revertCommit) + '\n');
  const after = snapshot(project);
  const refPath = `.git/${revertRef}`;
  assert.equal(after[refPath], Buffer.from(`${result.revertCommit}\n`).toString('base64'));
  delete after[refPath];
  assert.deepEqual(after, before);
  const pinned = snapshot(project);
  const repeated = await prepareRevert(input);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.revertCommit, result.revertCommit);
  assert.deepEqual(snapshot(project), pinned);
});

for (const scenario of ['unapproved', 'wrong-B', 'wrong-C', 'wrong-pin', 'symbolic-pin',
  'existing-other', 'existing-symbolic', 'existing-dangling']) {
  test(`reject ${scenario} without source changes`, async t => {
    const { f, input, project, pin, revertRef } = setup(t, scenario !== 'unapproved');
    switch (scenario) {
      case 'wrong-B': input.baseline = f.C; break;
      case 'wrong-C': input.candidateCommit = f.R; break;
      case 'wrong-pin': f.git('update-ref', pin, f.B); break;
      case 'symbolic-pin':
        f.git('update-ref', 'refs/heads/pinned', f.C);
        f.git('symbolic-ref', pin, 'refs/heads/pinned'); break;
      case 'existing-other': f.git('update-ref', revertRef, f.C); break;
      case 'existing-symbolic':
        f.git('symbolic-ref', revertRef, 'refs/heads/candidate'); break;
      case 'existing-dangling':
        f.git('symbolic-ref', revertRef, 'refs/heads/missing'); break;
    }
    const before = snapshot(project);
    await assert.rejects(prepareRevert(input));
    assert.deepEqual(snapshot(project), before);
  });
}

test('valid pre-existing rollback is reused, including packed refs', async t => {
  const { f, input, revertRef, project } = setup(t);
  f.git('update-ref', revertRef, f.R);
  f.git('pack-refs', '--all');
  const before = snapshot(project);
  const result = await prepareRevert(input);
  assert.equal(result.reused, true);
  assert.equal(result.revertCommit, f.R);
  assert.deepEqual(snapshot(project), before);
});
