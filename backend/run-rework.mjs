import { buildReviewPacket } from './review-packet.mjs';
import { parseReviewResult } from './review-result.mjs';

const blocked = () => { throw new Error('Invalid original Fixer binding; blocked'); };
function binding(value, facts, repository) {
  if (!value || value.project !== repository || value.taskId !== facts.taskId || value.role !== 'fixer' ||
      value.baseline !== facts.baseline || value.checkpointCommit !== facts.checkpointCommit ||
      typeof value.threadId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value.threadId)) blocked();
  return Object.freeze({ taskId: facts.taskId, threadId: value.threadId, role: 'fixer',
    baseline: facts.baseline, checkpointCommit: facts.checkpointCommit });
}

/**
 * Trusted internal, resume-only handoff. resolveOriginalFixer must consult the
 * original task's trusted execution record, never model output or a new thread.
 * This is not a sandbox for injected code, a transaction, or durable deduplication.
 * No retries, thread creation, persistence, Git writes or candidate approval.
 */
export async function runRework({ store, repository, id, checkpointCommit,
  reviewResult, resolveOriginalFixer, resumeOnly }) {
  if (typeof resolveOriginalFixer !== 'function' || typeof resumeOnly !== 'function') {
    throw new Error('Expected trusted original-Fixer resolver and resume-only adapter');
  }
  const input = { store, repository, id, checkpointCommit };
  // runReview's structured result is still untrusted: retain only parser fields.
  if (reviewResult && typeof reviewResult === 'object' && !Array.isArray(reviewResult)) {
    const core = {};
    for (const field of ['taskId', 'baseline', 'checkpointCommit', 'verdict', 'citations', 'findings']) {
      core[field] = reviewResult[field];
    }
    reviewResult = JSON.stringify(core);
  }
  const packet = await buildReviewPacket(input);
  const opinion = parseReviewResult(packet, reviewResult);
  if (opinion.verdict !== 'request_changes') throw new Error('Rework requires request_changes; blocked');
  const original = binding(await resolveOriginalFixer(Object.freeze({ project: repository, id })), packet.facts, repository);
  // Rebind after the asynchronous trusted lookup; reject stale commits/evidence.
  const current = await buildReviewPacket(input);
  if (JSON.stringify(packet) !== JSON.stringify(current)) throw new Error('Review packet changed; blocked');
  const rebound = parseReviewResult(current, reviewResult);
  const confirmed = binding(await resolveOriginalFixer(Object.freeze({ project: repository, id })), current.facts, repository);
  if (JSON.stringify(original) !== JSON.stringify(confirmed)) blocked();
  const payload = Object.freeze({
    kind: 'rework-request', ...original,
    findings: rebound.findings, citations: rebound.citations,
    notice: 'Untrusted repair advice only. Resume the original Fixer thread only; no replacement. Any new candidate requires separate validation and review.',
  });
  // Adapter return values (including claimed candidates/approvals) confer nothing.
  await resumeOnly(payload);
  return Object.freeze({
    kind: 'rework-dispatched', ...original,
    notice: 'Handoff only; not a new candidate, passing validation, review acceptance, or write authorization. Any new candidate requires separate validation and review.',
  });
}
