import { appendFileSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';

export const tool = 'mcp_agent-team-conversation-check_check_team_run';
export function load(directory) {
  for (const [path, directoryExpected] of [[directory, true], [join(directory, 'config.json'), false],
    [join(directory, 'ledger'), true], [join(directory, 'evidence.jsonl'), false]]) {
    const s = lstatSync(path);
    if (s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077) ||
        s.isDirectory() !== directoryExpected || (!directoryExpected && !s.isFile())) throw Error('private_state_required');
  }
  if (realpathSync(directory) !== directory) throw Error('private_state_required');
  const c = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(c.key) || !Array.isArray(c.roots) || c.roots.length !== 1 ||
      realpathSync(c.roots[0]) !== c.roots[0] || !lstatSync(c.roots[0]).isDirectory()) throw Error('invalid_config');
  return { ...c, key: Buffer.from(c.key, 'hex'), toolName: tool, ledger: join(directory, 'ledger'), directory };
}
export function fixedArgs(a = {}, stamped = false) {
  if (!a || Object.getPrototypeOf(a) !== Object.prototype ||
      Object.keys(a).some(k => k !== 'toolSummary' && !(stamped && k === 'stamp')) ||
      ('toolSummary' in a && (typeof a.toolSummary !== 'string' || !a.toolSummary.trim() ||
        Array.from(a.toolSummary).length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(a.toolSummary)))) throw Error('arguments_invalid');
  return { goal: 'Validate synthetic conversation binding only.', role: 'explorer',
    ...(stamped ? { stamp: a.stamp } : {}) };
}
export function validateEvidence(text) {
  if (text === '') return [];
  if (!text.endsWith('\n')) throw Error('invalid_evidence');
  return text.slice(0, -1).split('\n').map((line, index) => {
    const r = JSON.parse(line);
    if (!r || Object.keys(r).sort().join(',') !== 'count,tag,valid' ||
        r.valid !== true || r.count !== index + 1 || !/^[a-f0-9]{24}$/.test(r.tag)) throw Error('invalid_evidence');
    return r;
  });
}
export function record(config, verified) {
  const tag = createHmac('sha256', config.key)
    .update(JSON.stringify(['conversation-check/tag/v1', verified.root, verified.conversationId]))
    .digest('hex').slice(0, 24);
  const path = join(config.directory, 'evidence.jsonl');
  const count = validateEvidence(readFileSync(path, 'utf8')).length + 1;
  appendFileSync(path, JSON.stringify({ count, valid: true, tag }) + '\n');
  return { valid: true, tag };
}
