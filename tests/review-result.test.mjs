import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReviewResult, MAX_REVIEW_RESULT_BYTES } from '../backend/review-result.mjs';

const packet = () => ({
  kind: 'review-input',
  facts: { taskId: '01234567-1234-4123-8123-0123456789ab', status: 'completed',
    baseline: 'a'.repeat(40), checkpointCommit: 'b'.repeat(40) },
  reviewData: { diff: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new\n' },
});
const result = (p = packet()) => ({
  taskId: p.facts.taskId, baseline: p.facts.baseline, checkpointCommit: p.facts.checkpointCommit,
  verdict: 'accept', citations: [], findings: [],
});
const parse = (value, p = packet()) => parseReviewResult(p, JSON.stringify(value));
const evidence = { kind: 'diff', startLine: 6, endLine: 6, quote: '+new' };

test('accept is immutable opinion, not approval or execution authority', () => {
  const output = parse(result());
  assert.equal(output.verdict, 'accept');
  assert.match(output.notice, /not execution authorization, passing tests, or human approval/);
  assert.ok(Object.isFrozen(output));
  assert.ok(Object.isFrozen(output.findings));
});

test('exact fact and actual changed-line evidence bind actionable findings', () => {
  const value = result();
  value.verdict = 'request_changes';
  value.citations = [evidence, { kind: 'fact', field: 'status', value: 'completed' }];
  value.findings = [{ problem: 'The replacement drops the old behavior.',
    action: 'Restore the required behavior in the replacement.', citations: [0] }];
  const output = parse(value);
  assert.equal(output.findings.length, 1);
  assert.ok(Object.isFrozen(output.findings[0].citations));
});

test('reject old commits, abbreviated IDs, different tasks and newer packet versions', () => {
  for (const field of ['taskId', 'baseline', 'checkpointCommit']) {
    const value = result();
    value[field] = value[field].slice(0, 8);
    assert.throws(() => parse(value), /blocked/);
  }
  const newer = packet();
  newer.facts.checkpointCommit = 'c'.repeat(40);
  assert.throws(() => parse(result(), newer), /blocked/);
  newer.facts.baseline = 'd'.repeat(40);
  assert.throws(() => parse(result(), newer), /blocked/);
});

test('reject fabricated quotes, guessed paths, header-only and forged fact evidence', () => {
  for (const citation of [
    { ...evidence, quote: '+invented' },
    { kind: 'diff', path: 'a.js', quote: '+new' },
    { kind: 'diff', startLine: 3, endLine: 3, quote: '+++ b/a.js' },
    { ...evidence, startLine: 999, endLine: 999 },
    { kind: 'fact', field: 'testsPassed', value: true },
    { kind: 'fact', field: 'checkpointCommit', value: 'c'.repeat(40) },
  ]) {
    assert.throws(() => parse({ ...result(), citations: [citation] }), /blocked/);
  }
});

test('request_changes requires actionable text and valid evidence binding', () => {
  const base = { ...result(), verdict: 'request_changes', citations: [evidence] };
  for (const findings of [
    [], [{ problem: 'Broken', action: 'Fix it', citations: [] }],
    [{ problem: 'Broken', action: '', citations: [0] }],
    [{ problem: 'Broken', action: 'Fix it', citations: [1] }],
    [{ problem: 'Broken', action: 'Fix it', citations: [0, 0] }],
  ]) assert.throws(() => parse({ ...base, findings }), /blocked/);
  assert.throws(() => parse({ ...base, verdict: 'accept',
    findings: [{ problem: 'Broken', action: 'Fix it', citations: [0] }] }), /blocked/);
});

test('strict schema and byte/count limits fail closed', () => {
  for (const value of [
    { ...result(), approved: true }, { ...result(), verdict: 'approved' },
    { ...result(), citations: Array(33).fill(evidence) },
    { ...result(), citations: [{ ...evidence, extra: true }] },
    null, [],
  ]) assert.throws(() => parse(value), /blocked/);
  for (const output of ['{', ' '.repeat(MAX_REVIEW_RESULT_BYTES + 1),
    '中'.repeat(MAX_REVIEW_RESULT_BYTES / 2), result()]) {
    assert.throws(() => parseReviewResult(packet(), output), /blocked/);
  }
});
