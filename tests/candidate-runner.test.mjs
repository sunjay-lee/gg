import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TaskStore, MAX_CHECKPOINT_DIFF_BYTES } from '../backend/task-store.mjs';
import { CandidateRunner } from '../backend/candidate-runner.mjs';
import { checkpointCandidate, pinCandidateCheckpoint, releaseCandidateCheckpoint } from '../backend/candidate.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

async function fixture(t, executor) {
  const root = await mkdtemp(path.join(tmpdir(), 'gg-runner-test-'));
  const repo = path.join(root, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', repo]);
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await writeFile(path.join(repo, 'file.txt'), 'baseline\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  await writeFile(path.join(repo, 'file.txt'), 'user staged\n');
  git('add', '.');
  await writeFile(path.join(repo, 'file.txt'), 'user dirty\n');
  await writeFile(path.join(repo, 'private.txt'), 'private\n');
  const before = git('diff', 'HEAD');
  const index = git('diff', '--cached');
  const branch = git('symbolic-ref', 'HEAD');
  const head = git('rev-parse', 'HEAD');
  const store = new TaskStore(path.join(root, 'tasks.sqlite'));
  const runner = new CandidateRunner({ store, executor });
  const task = runner.createTask({ project: repo, requestKey: 'one', goal: 'test' });
  const input = { project: repo, id: task.id };
  t.after(async () => {
    store.close();
    // Fixture-owned temporary tree, never a caller repository.
    await rm(root, { recursive: true, force: true });
  });
  return {
    runner, store, task, input, repo, git,
    async unchanged() {
      assert.equal(git('symbolic-ref', 'HEAD'), branch);
      assert.equal(git('rev-parse', 'HEAD'), head);
      assert.equal(git('diff', 'HEAD'), before);
      assert.equal(git('diff', '--cached'), index);
      assert.equal(await readFile(path.join(repo, 'private.txt'), 'utf8'), 'private\n');
      assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
    },
  };
}

test('idempotent creation and atomic double dispatch; preview retained until discard', async t => {
  let calls = 0;
  let candidatePath;
  const gate = deferred();
  const f = await fixture(t, async ({ candidate }) => {
    candidatePath = candidate.path;
    calls++;
    assert.equal(await readFile(path.join(candidate.path, 'file.txt'), 'utf8'), 'baseline\n');
    await gate.promise;
    await writeFile(path.join(candidate.path, 'file.txt'), 'candidate\n');
  });
  assert.equal(f.runner.createTask({ project: f.repo, requestKey: 'one', goal: 'test' }).id, f.task.id);
  const first = f.runner.dispatch(f.input);
  const second = f.runner.dispatch(f.input);
  assert.equal(first, second);
  const competitor = new CandidateRunner({ store: f.store, executor: () => assert.fail('lost claim') });
  assert.equal((await competitor.dispatch(f.input)).candidateAvailable, false);
  gate.resolve();
  const result = await first;
  assert.equal(result.task.status, 'completed');
  assert.equal(result.candidateAvailable, true);
  assert.match(result.preview.commit, /^[0-9a-f]{40,64}$/);
  assert.equal(calls, 1);
  assert.match((await f.runner.preview(f.input)).diff, /\+candidate/);
  await writeFile(path.join(candidatePath, 'file.txt'), 'later mutation\n');
  assert.deepEqual(await f.runner.preview(f.input), result.preview);
  const reopenedStore = new TaskStore(path.join(path.dirname(f.repo), 'tasks.sqlite'));
  t.after(() => reopenedStore.close());
  const restarted = new CandidateRunner({ store: reopenedStore, executor: () => assert.fail('restart rerun') });
  assert.equal((await restarted.dispatch(f.input)).candidateAvailable, false);
  assert.deepEqual(await restarted.preview(f.input), result.preview);
  await assert.rejects(restarted.discard(f.input), /No live candidate/);
  await f.runner.discard(f.input);
  f.git('gc', '--prune=now');
  assert.equal(f.git('cat-file', '-t', result.preview.commit).trim(), 'commit');
  assert.equal(f.git('rev-parse', `refs/gg/candidate-checkpoints/${f.task.id}`).trim(), result.preview.commit);
  assert.deepEqual(await restarted.preview(f.input), result.preview);
  assert.deepEqual(await f.runner.preview(f.input), result.preview);
  await f.unchanged();
});

test('completion CAS loss and exception roll back only newly created pins', async t => {
  for (const throws of [false, true]) {
    await t.test(String(throws), async t => {
      const f = await fixture(t, async ({ candidate }) => {
        await writeFile(path.join(candidate.path, 'file.txt'), 'checkpoint\n');
      });
      f.store.completeTask = () => {
        assert.match(f.git('show-ref'), /refs\/gg\/candidate-checkpoints\//);
        if (throws) throw new Error('SQLite failure');
        return false;
      };
      if (throws) await assert.rejects(f.runner.dispatch(f.input), /SQLite failure/);
      else assert.equal((await f.runner.dispatch(f.input)).candidateAvailable, false);
      assert.doesNotMatch(f.git('show-ref'), /refs\/gg\/candidate-checkpoints\//);
      await f.unchanged();
    });
  }
});

test('cancellation at completion rolls back pin; changed pin rollback errors surface', async t => {
  for (const changed of [false, true]) {
    await t.test(String(changed), async t => {
      const f = await fixture(t, async () => {});
      const ref = `refs/gg/candidate-checkpoints/${f.task.id}`;
      f.store.completeTask = () => {
        f.store.transitionTask({ ...f.input, from: 'running', to: 'cancelled' });
        if (changed) {
          // Use a different existing commit to make the rollback CAS fail.
          const tree = f.git('rev-parse', 'HEAD^{tree}').trim();
          const oid = f.git('commit-tree', tree, '-p', 'HEAD', '-m', 'foreign').trim();
          f.git('update-ref', ref, oid);
        }
        return false;
      };
      if (changed) {
        await assert.rejects(f.runner.dispatch(f.input));
        assert.match(f.git('show-ref'), /refs\/gg\/candidate-checkpoints\//);
      } else {
        assert.equal((await f.runner.dispatch(f.input)).candidateAvailable, false);
        assert.doesNotMatch(f.git('show-ref'), /refs\/gg\/candidate-checkpoints\//);
      }
      assert.equal(f.runner.getTask(f.input).status, 'cancelled');
      await f.unchanged();
    });
  }
});

test('pin validates identity, refuses existing refs, and release uses original OID CAS', async t => {
  const f = await fixture(t, async ({ candidate, task }) => {
    const checkpoint = await checkpointCandidate(candidate);
    await assert.rejects(pinCandidateCheckpoint(candidate, '../heads/main', checkpoint.commit), /UUID/);
    await assert.rejects(pinCandidateCheckpoint(candidate, task.id, 'HEAD'), /OID/);
    const pin = await pinCandidateCheckpoint(candidate, task.id, checkpoint.commit);
    await assert.rejects(pinCandidateCheckpoint(candidate, task.id, checkpoint.commit));
    await assert.rejects(releaseCandidateCheckpoint(pin, task.id, candidate.baseline), /mismatch/);
    await assert.rejects(releaseCandidateCheckpoint({ ...pin }, task.id, checkpoint.commit), /mismatch/);
    f.git('update-ref', pin.ref, candidate.baseline, checkpoint.commit);
    await assert.rejects(releaseCandidateCheckpoint(pin, task.id, checkpoint.commit));
    assert.equal(f.git('rev-parse', pin.ref).trim(), candidate.baseline);
    f.git('update-ref', pin.ref, checkpoint.commit, candidate.baseline);
    await releaseCandidateCheckpoint(pin, task.id, checkpoint.commit);
    // Simulate an orphan from a crash: the runner must refuse to replace it.
    f.git('update-ref', pin.ref, candidate.baseline);
  });
  await assert.rejects(f.runner.dispatch(f.input));
  assert.equal(f.git('rev-parse', `refs/gg/candidate-checkpoints/${f.task.id}`).trim(), f.git('rev-parse', 'HEAD').trim());
  await f.unchanged();
});

test('cancel waits for cooperative stop and late success cannot complete', async t => {
  const started = deferred();
  const stop = deferred();
  let signal;
  const f = await fixture(t, async ({ candidate, signal: s }) => {
    signal = s;
    started.resolve();
    await stop.promise;
    await writeFile(path.join(candidate.path, 'late.txt'), 'late\n');
  });
  const running = f.runner.dispatch(f.input);
  await started.promise;
  let settled = false;
  const cancelling = f.runner.cancel(f.input).then(value => { settled = true; return value; });
  assert.equal(signal.aborted, true);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(f.runner.getTask(f.input).status, 'cancelled');
  stop.resolve();
  assert.equal((await running).candidateAvailable, false);
  assert.equal((await cancelling).status, 'cancelled');
  await f.unchanged();
});

test('executor exception and preview exception fail without main-tree pollution', async t => {
  for (const previewFailure of [false, true]) {
    await t.test(previewFailure ? 'preview failure' : 'executor failure', async t => {
      const f = await fixture(t, async ({ candidate }) => {
        await writeFile(path.join(candidate.path, 'file.txt'), 'isolated\n');
        if (!previewFailure) throw new Error('executor failed');
        // A non-regular entry is rejected by checkpoint capture.
        await rm(path.join(candidate.path, 'file.txt'));
        await (await import('node:fs/promises')).mkdir(path.join(candidate.path, 'file.txt'));
      });
      await assert.rejects(f.runner.dispatch(f.input));
      assert.equal(f.runner.getTask(f.input).status, 'failed');
      await f.unchanged();
    });
  }
});

test('oversized checkpoint fails and cleans up without persisting partial completion', async t => {
  const f = await fixture(t, async ({ candidate }) => {
    await writeFile(path.join(candidate.path, 'large.txt'), 'x'.repeat(MAX_CHECKPOINT_DIFF_BYTES + 1));
  });
  await assert.rejects(f.runner.dispatch(f.input), /byte limit/);
  const task = f.runner.getTask(f.input);
  assert.equal(task.status, 'failed');
  assert.equal(task.checkpoint_commit, null);
  await assert.rejects(f.runner.preview(f.input), /No completed checkpoint/);
  await f.unchanged();
});

test('cleanup errors are surfaced and live handle can be retried after repair', async t => {
  let location;
  const f = await fixture(t, async ({ candidate }) => {
    location = candidate.path;
    await rename(location, `${location}-moved`);
    throw new Error('executor failed');
  });
  await assert.rejects(f.runner.dispatch(f.input), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.match(error.errors[0].message, /executor failed/);
    return true;
  });
  assert.equal(f.runner.getTask(f.input).status, 'failed');
  await rename(`${location}-moved`, location);
  await f.runner.discard(f.input);
  await f.unchanged();
});

test('cancellation with executor rejection stays cancelled and cleans up', async t => {
  const started = deferred();
  const f = await fixture(t, async ({ signal }) => {
    started.resolve();
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('cooperative abort')), { once: true });
    });
  });
  const dispatched = f.runner.dispatch(f.input);
  // Observe both rejection paths immediately.
  const checked = assert.rejects(dispatched, /cooperative abort/);
  await started.promise;
  await assert.rejects(f.runner.cancel(f.input), /cooperative abort/);
  await checked;
  assert.equal(f.runner.getTask(f.input).status, 'cancelled');
  await f.unchanged();
});
