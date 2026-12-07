import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
export const tool = 'mcp_agent-team-global-dispatch_dispatch_team_run';
export const goal = 'Read README.md and report its synthetic project code.';
export function load(directory) {
  for (const p of [directory, join(directory, 'config.json'), join(directory, 'ledger')]) {
    const s = lstatSync(p);
    if (s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077)) throw Error('Private state required');
  }
  const c = JSON.parse(readFileSync(join(directory, 'config.json')));
  if (!/^[a-f0-9]{64}$/.test(c.key) || c.roots.length !== 2 ||
      new Set(c.roots).size !== 2 || c.roots.some(p => realpathSync(p) !== p)) throw Error('Invalid configuration');
  return { ...c, key: Buffer.from(c.key, 'hex'), ledger: join(directory, 'ledger'), toolName: tool, directory };
}
export function fixedArgs(a = {}, stamped = false) {
  if (!a || typeof a !== 'object' || Array.isArray(a) ||
      Object.keys(a).some(k => k !== 'toolSummary' && (!stamped || k !== 'stamp')) ||
      (Object.hasOwn(a, 'toolSummary') && (typeof a.toolSummary !== 'string' ||
        !a.toolSummary.trim() || Array.from(a.toolSummary).length > 80 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(a.toolSummary)))) throw Error('arguments_invalid');
  return { goal, role: 'explorer', files: ['README.md'],
    ...(stamped ? { stamp: a.stamp } : {}) };
}
export function workspaceReason(c, paths) {
  if (!c) return 'configuration_unavailable';
  if (!Array.isArray(paths) || paths.length !== 1) return 'workspace_missing_or_ambiguous';
  try {
    if (typeof paths[0] !== 'string' || realpathSync(paths[0]) !== paths[0] ||
        !c.roots.includes(paths[0])) return 'workspace_not_allowed';
  } catch { return 'workspace_not_allowed'; }
  return null;
}
