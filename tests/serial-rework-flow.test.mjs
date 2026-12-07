import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, realpath, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { TaskStore } from '../backend/task-store.mjs';
import { FixerBindingStore } from '../backend/fixer-binding-store.mjs';
import { runReview } from '../backend/run-review.mjs';
import { runRework } from '../backend/run-rework.mjs';
import { buildReviewPacket } from '../backend/review-packet.mjs';
import { parseReviewResult } from '../backend/review-result.mjs';

const exec = promisify(execFile);

test('synthetic serial C1 review → original-thread handoff → independently verified and reviewed C2', async t => {
  // All host work below is deterministic test simulation, not a real Fixer call.
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'gg-serial-rework-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repository = path.join(directory, 'project');
  await mkdir(repository);
  const git = async (...args) => (await exec('git', ['-C', repository, ...args])).stdout;
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Synthetic host');
  await git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repository, 'answer.txt'), 'baseline\n');
  await git('add', 'answer.txt');
  await git('commit', '-m', 'baseline');
  const baseline = (await git('rev-parse', 'HEAD')).trim();
  const originalIndex = await readFile(path.join(repository, '.git/index'));
  const originalBranch = await git('symbolic-ref', 'HEAD');
  const store = new TaskStore(path.join(directory, 'tasks.sqlite'));
  const bindings = new FixerBindingStore(path.join(directory, 'bindings.sqlite'));
  t.after(() => store.close());
  t.after(() => bindings.close());

  // Produce detached commit objects with an isolated index, never checking out
  // candidates or updating the project's branch, index, or worktree.
  async function syntheticCandidate(version, content) {
    const task = store.createTask({ project: repository, requestKey: version,
      goal: 'The answer must be exactly 42 followed by a newline.' });
    assert.equal(store.transitionTask({ project: repository, id: task.id,
      from: 'queued', to: 'running' }), true);
    const blobFile = path.join(directory, `${version}.txt`);
    await writeFile(blobFile, content);
    const blob = (await git('hash-object', '-w', blobFile)).trim();
    const isolatedGit = async (...args) => (await exec('git', ['-C', repository, ...args],
      { env: { ...process.env, GIT_INDEX_FILE: path.join(directory, `${version}.index`) } })).stdout;
    await isolatedGit('read-tree', baseline);
    await isolatedGit('update-index', '--cacheinfo', `100644,${blob},answer.txt`);
    const tree = (await isolatedGit('write-tree')).trim();
    const commit = (await git('commit-tree', tree, '-p', baseline, '-m', version)).trim();
    const pin = `refs/gg/candidate-checkpoints/${task.id}`;
    await git('update-ref', pin, commit);
    const diff = await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--binary', baseline, commit, '--');
    assert.equal(store.completeTask({ project: repository, id: task.id,
      checkpoint: { baseline, commit, diff } }), true);
    return { input: { store, repository, id: task.id, checkpointCommit: commit }, commit, pin };
  }
  const c1 = await syntheticCandidate('C1', '41\n');
  bindings.recordOriginalFixer({ project: repository, taskId: c1.input.id,
    role: 'fixer', threadId: 'original-fixer-thread', baseline, checkpointCommit: c1.commit });
  const firstOpinion = await runReview({ ...c1.input, reviewer: async packet => {
    const line = packet.reviewData.diff.split('\n').indexOf('+41') + 1;
    assert.ok(line > 0);
    return JSON.stringify({ ...packet.facts, status: undefined, verdict: 'request_changes',
      citations: [{ kind: 'diff', startLine: line, endLine: line, quote: '+41' }],
      findings: [{ problem: 'The candidate answer is 41 instead of the required 42.',
        action: 'Replace 41 with 42 in answer.txt, preserving the final newline.', citations: [0] }] });
  } });
  assert.equal(firstOpinion.verdict, 'request_changes');
  let received;
  const handoff = await runRework({ ...c1.input, reviewResult: firstOpinion,
    resolveOriginalFixer: query => bindings.resolveOriginalFixer(query),
    resumeOnly: async payload => {
      assert.equal(received, undefined);
      received = payload;
      assert.equal(payload.threadId, 'original-fixer-thread');
      assert.equal(payload.role, 'fixer');
      assert.equal(payload.checkpointCommit, c1.commit);
      assert.equal(payload.citations[0].quote, '+41');
      assert.match(payload.findings[0].action, /Replace 41 with 42/);
      for (const forbidden of ['store', 'repository', 'workspace', 'execute']) {
        assert.equal(Object.hasOwn(payload, forbidden), false);
      }
      return { accepted: true, approved: true }; // Receipt is not validation.
    } });
  assert.equal(handoff.kind, 'rework-dispatched');
  assert.equal(handoff.approved, undefined);
  assert.equal(handoff.candidate, undefined);
  assert.match(handoff.notice, /separate validation and review/);
  assert.ok(received);

  // Only the synthetic trusted host now creates C2, separately from the adapter.
  const c2 = await syntheticCandidate('C2', '42\n');
  assert.notEqual(c2.input.id, c1.input.id);
  assert.notEqual(c2.commit, c1.commit);
  // Independent verification reads actual pinned Git objects, not the receipt.
  assert.equal((await git('rev-parse', c2.pin)).trim(), c2.commit);
  assert.equal((await git('cat-file', '-t', c2.commit)).trim(), 'commit');
  assert.equal((await git('rev-list', '--parents', '-n', '1', c2.commit)).trim(),
    `${c2.commit} ${baseline}`);
  assert.equal(await git('show', `${c2.commit}:answer.txt`), '42\n');
  assert.equal(await git('show', `${c1.commit}:answer.txt`), '41\n');
  assert.equal(await git('diff', '--name-only', baseline, c2.commit, '--'), 'answer.txt\n');
  const c2Packet = await buildReviewPacket(c2.input);
  const oldCore = Object.fromEntries(['taskId', 'baseline', 'checkpointCommit', 'verdict',
    'citations', 'findings'].map(key => [key, firstOpinion[key]]));
  assert.throws(() => parseReviewResult(c2Packet, JSON.stringify(oldCore)), /blocked/);
  await assert.rejects(runRework({ ...c2.input, reviewResult: firstOpinion,
    resolveOriginalFixer: () => { throw new Error('must reject before lookup'); },
    resumeOnly: () => { throw new Error('must not dispatch old verdict'); } }), /blocked/);
  const secondOpinion = await runReview({ ...c2.input, reviewer: async packet => {
    assert.equal(packet.facts.checkpointCommit, c2.commit);
    assert.match(packet.reviewData.diff, /^\+42$/m);
    assert.doesNotMatch(packet.reviewData.diff, /^\+41$/m);
    return JSON.stringify({ taskId: packet.facts.taskId, baseline,
      checkpointCommit: c2.commit, verdict: 'accept', citations: [], findings: [] });
  } });
  assert.equal(secondOpinion.verdict, 'accept');
  assert.equal(secondOpinion.checkpointCommit, c2.commit);
  for (const candidate of [c1, c2]) {
    assert.equal((await git('rev-parse', candidate.pin)).trim(), candidate.commit);
    assert.equal(store.getTask({ project: repository, id: candidate.input.id }).approval, 'pending');
  }
  assert.equal(await git('symbolic-ref', 'HEAD'), originalBranch);
  assert.equal((await git('rev-parse', 'HEAD')).trim(), baseline);
  assert.equal(await readFile(path.join(repository, 'answer.txt'), 'utf8'), 'baseline\n');
  assert.deepEqual(await readFile(path.join(repository, '.git/index')), originalIndex);
  assert.equal(await git('status', '--porcelain'), '');
});
