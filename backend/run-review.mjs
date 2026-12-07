import { buildReviewPacket } from './review-packet.mjs';
import { parseReviewResult } from './review-result.mjs';

/**
 * Trusted internal orchestration, not a sandbox for in-process reviewer code.
 * The injected independent reviewer receives only the frozen review packet.
 * No retries, model selection, persistence, or approval occurs here.
 * Revalidation is a point-in-time check, not a transaction or a lock: callers
 * must not treat this opinion as authorization for subsequent writes.
 */
export async function runReview({ store, repository, id, checkpointCommit, reviewer }) {
  if (typeof reviewer !== 'function') throw new Error('Expected injected reviewer');
  // Capture the original identity, never a mutable caller options object.
  const input = { store, repository, id, checkpointCommit };
  const packet = await buildReviewPacket(input);
  const snapshot = JSON.stringify(packet);
  const output = await reviewer(packet);
  const current = await buildReviewPacket(input);
  if (JSON.stringify(current) !== snapshot) {
    throw new Error('Review packet changed while awaiting reviewer; blocked');
  }
  const opinion = parseReviewResult(current, output);
  return Object.freeze({
    ...opinion,
    notice: 'Version-bound reviewer opinion only; not a transaction, approval, execution authorization, passing tests, or automatic write.',
  });
}
