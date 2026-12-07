import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { runRework } from '../backend/run-rework.mjs';
import { buildReviewPacket } from '../backend/review-packet.mjs';
import { runReview } from '../backend/run-review.mjs';

const exec = promisify(execFile);
async function fixture(t) {
  const repository = await realpath(await mkdtemp(path.join(tmpdir(), 'gg-run-rework-')));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const git = async (...args) => (await exec('git', ['-C', repository, ...args])).stdout;
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repository, 'file'), 'base\n');
  await git('add', 'file');
  await git('commit', '-m', 'base');
  const baseline = (await git('rev-parse', 'HEAD')).trim();
  await writeFile(path.join(repository, 'file'), 'candidate\n');
  await git('add', 'file');
  const tree = (await git('write-tree')).trim();
  const checkpointCommit = (await git('commit-tree', tree, '-p', baseline, '-m', 'candidate')).trim();
  const id = '12345678-1234-4123-8123-123456789abc';
  const pin = `refs/gg/candidate-checkpoints/${id}`;
  await git('update-ref', pin, checkpointCommit);
  const task = { id, project: repository, status: 'completed', goal: 'Repair',
    checkpoint_baseline: baseline, checkpoint_commit: checkpointCommit,
    checkpoint_diff: await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--binary', baseline, checkpointCommit, '--'), private: 'SECRET' };
  const input = { repository, id, checkpointCommit, store: { getTask: () => ({ ...task }) } };
  const packet = await buildReviewPacket(input);
  const line = packet.reviewData.diff.split('\n').indexOf('+candidate') + 1;
  const review = { taskId: id, baseline, checkpointCommit, verdict: 'request_changes',
    citations: [{ kind: 'diff', startLine: line, endLine: line, quote: '+candidate' }],
    findings: [{ problem: 'Missing behavior', action: 'Restore behavior', citations: [0] }] };
  const original = { project: repository, taskId: id, baseline, checkpointCommit, role: 'fixer', threadId: 'original-thread' };
  return { input: { ...input, reviewResult: JSON.stringify(review),
    resolveOriginalFixer: async query => {
      assert.deepEqual(query, { project: repository, id });
      return { ...original };
    } }, review, original, task, git, pin };
}

test('resumes only the bound original Fixer with bounded advice, not capabilities or approval', async t => {
  const f = await fixture(t);
  const refs = await f.git('show-ref');
  const index = await readFile(path.join(f.input.repository, '.git/index'));
  const saved = JSON.stringify(f.task);
  let calls = 0;
  const result = await runRework({ ...f.input, resumeOnly: async (...args) => {
    calls++;
    assert.equal(args.length, 1);
    const [payload] = args;
    assert.deepEqual(Object.keys(payload).sort(), ['kind', 'taskId', 'threadId', 'role',
      'baseline', 'checkpointCommit', 'findings', 'citations', 'notice'].sort());
    assert.equal(payload.threadId, 'original-thread');
    assert.equal(payload.checkpointCommit, f.original.checkpointCommit);
    assert.ok(Object.isFrozen(payload));
    assert.ok(Object.isFrozen(payload.findings[0]));
    assert.doesNotMatch(JSON.stringify(payload), /SECRET|"repository"|"store"|"resumeOnly"/);
    return { approved: true, candidate: 'invented', threadId: 'replacement' };
  } });
  assert.equal(calls, 1);
  assert.equal(result.kind, 'rework-dispatched');
  assert.equal(result.candidate, undefined);
  assert.match(result.notice, /separate validation and review/);
  assert.equal(JSON.stringify(f.task), saved);
  assert.equal(await f.git('show-ref'), refs);
  assert.deepEqual(await readFile(path.join(f.input.repository, '.git/index')), index);
});

for (const bad of ['missing', 'role', 'project', 'thread', 'task', 'commit', 'changed-thread',
  'accept', 'old-sha', 'evidence', 'oversized', 'model-thread', 'stale-pin']) {
  test(`blocks ${bad} before dispatch without retry`, async t => {
    const f = await fixture(t);
    let lookups = 0;
    let calls = 0;
    if (bad === 'role') f.original.role = 'Reviewer';
    if (bad === 'project') f.original.project = '/wrong-project';
    if (bad === 'thread') f.original.threadId = '';
    if (bad === 'task') f.original.taskId = 'other';
    if (bad === 'commit') f.original.checkpointCommit = f.original.baseline;
    if (bad === 'accept') Object.assign(f.review, { verdict: 'accept', findings: [] });
    if (bad === 'old-sha') f.review.checkpointCommit = f.original.baseline;
    if (bad === 'evidence') f.review.citations[0].quote = '+invented';
    if (bad === 'oversized') f.review.findings[0].action = 'x'.repeat(2001);
    if (bad === 'model-thread') f.review.threadId = 'replacement';
    await assert.rejects(runRework({ ...f.input, reviewResult: JSON.stringify(f.review),
      resolveOriginalFixer: async () => {
        lookups++;
        if (bad === 'missing') return null;
        if (bad === 'stale-pin') await f.git('update-ref', f.pin, f.original.baseline);
        return { ...f.original,
          ...(bad === 'changed-thread' && lookups > 1 ? { threadId: 'replacement' } : {}) };
      },
      resumeOnly: async () => { calls++; },
    }), /blocked|mismatch/i);
    assert.equal(calls, 0);
    assert.ok(lookups <= 2);
  });
}

test('adapter failure is propagated once, with no fallback or replacement', async t => {
  const f = await fixture(t);
  let calls = 0;
  const error = new Error('resume failed');
  await assert.rejects(runRework({ ...f.input, resumeOnly: async () => {
    calls++;
    throw error;
  } }), actual => actual === error);
  assert.equal(calls, 1);
});

test('real runReview result is rebound directly without exposing extra output fields', async t => {
  const f = await fixture(t);
  const reviewResult = await runReview({ ...f.input, reviewer: async () => JSON.stringify(f.review) });
  let calls = 0;
  const result = await runRework({ ...f.input, reviewResult: {
    ...reviewResult, threadId: 'untrusted-replacement', store: 'untrusted',
  }, resumeOnly: async payload => {
    calls++;
    assert.equal(payload.threadId, 'original-thread');
    assert.equal(payload.store, undefined);
  } });
  assert.equal(calls, 1);
  assert.equal(result.kind, 'rework-dispatched');
});
