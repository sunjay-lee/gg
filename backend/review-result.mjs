export const MAX_REVIEW_RESULT_BYTES = 16 * 1024;

const fail = () => { throw new Error('Invalid review result; blocked'); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function keys(value, expected) {
  if (!object(value) || Object.keys(value).length !== expected.length ||
      !expected.every(key => Object.hasOwn(value, key))) fail();
}
function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail();
}

/**
 * Parse untrusted JSON against the caller's current, trusted buildReviewPacket.
 * No I/O or authority is granted. Callers must supply a fresh packet when a
 * checkpoint changes; this function cannot discover repository/DB freshness.
 *
 * Evidence is either {kind:"fact", field, value} (an exact packet fact), or
 * {kind:"diff", startLine, endLine, quote}, with 1-based inclusive positions
 * in reviewData.diff. Diff evidence must include an actual changed content
 * line in a hunk, not merely a guessed path or diff header.
 */
export function parseReviewResult(packet, output) {
  if (packet?.kind !== 'review-input' || !object(packet.facts) ||
      typeof packet.reviewData?.diff !== 'string') fail();
  if (typeof output !== 'string' ||
      Buffer.byteLength(output, 'utf8') > MAX_REVIEW_RESULT_BYTES) fail();
  let value;
  try { value = JSON.parse(output); } catch { fail(); }
  keys(value, ['taskId', 'baseline', 'checkpointCommit', 'verdict', 'citations', 'findings']);
  for (const field of ['taskId', 'baseline', 'checkpointCommit']) {
    if (typeof value[field] !== 'string' || value[field] !== packet.facts[field]) fail();
  }
  if (!['accept', 'request_changes'].includes(value.verdict) ||
      !Array.isArray(value.citations) || value.citations.length > 32 ||
      !Array.isArray(value.findings) || value.findings.length > 16) fail();
  const lines = packet.reviewData.diff.split('\n');
  const changed = new Set();
  let remainingOld = 0;
  let remainingNew = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      remainingOld = Number(hunk[1] ?? 1);
      remainingNew = Number(hunk[2] ?? 1);
    } else if (remainingOld || remainingNew) {
      if (line.startsWith('+') && remainingNew > 0) {
        changed.add(i + 1); remainingNew--;
      } else if (line.startsWith('-') && remainingOld > 0) {
        changed.add(i + 1); remainingOld--;
      } else if (line.startsWith(' ') && remainingOld > 0 && remainingNew > 0) {
        remainingOld--; remainingNew--;
      } else if (line !== '\\ No newline at end of file') {
        remainingOld = remainingNew = 0;
      }
    }
  }
  const citations = value.citations.map(citation => {
    if (citation?.kind === 'fact') {
      keys(citation, ['kind', 'field', 'value']);
      if (!['taskId', 'status', 'baseline', 'checkpointCommit'].includes(citation.field) ||
          citation.value !== packet.facts[citation.field]) fail();
    } else if (citation?.kind === 'diff') {
      keys(citation, ['kind', 'startLine', 'endLine', 'quote']);
      const { startLine: start, endLine: end, quote } = citation;
      text(quote, 4096);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 1 || end < start || end > lines.length || end - start >= 80 ||
          lines.slice(start - 1, end).join('\n') !== quote ||
          !Array.from(changed).some(line => line >= start && line <= end)) fail();
    } else fail();
    return Object.freeze({ ...citation });
  });
  if ((value.verdict === 'accept' && value.findings.length !== 0) ||
      (value.verdict === 'request_changes' && value.findings.length === 0)) fail();
  const findings = value.findings.map(finding => {
    keys(finding, ['problem', 'action', 'citations']);
    text(finding.problem, 2000);
    text(finding.action, 2000);
    if (!Array.isArray(finding.citations) || finding.citations.length === 0 ||
        finding.citations.length > 8 ||
        new Set(finding.citations).size !== finding.citations.length ||
        !finding.citations.every(index => Number.isSafeInteger(index) &&
          index >= 0 && index < citations.length)) fail();
    return Object.freeze({ ...finding, citations: Object.freeze([...finding.citations]) });
  });
  return Object.freeze({
    kind: 'review-result', taskId: value.taskId, baseline: value.baseline,
    checkpointCommit: value.checkpointCommit, verdict: value.verdict,
    citations: Object.freeze(citations), findings: Object.freeze(findings),
    notice: 'Reviewer opinion only; not execution authorization, passing tests, or human approval.',
  });
}
