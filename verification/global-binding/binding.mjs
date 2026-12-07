import { readFileSync, realpathSync, statSync, openSync, closeSync } from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

export const tool = 'mcp_agent-team-binding-check_binding_binding_check';
function privatePath(path, directory = false) {
  const s = statSync(path);
  if (s.uid !== process.getuid() || (s.mode & 0o077) || (directory ? !s.isDirectory() : !s.isFile())) throw Error('private state required');
}
export function load(directory) {
  privatePath(directory, true);
  const file = join(directory, 'config.json');
  privatePath(file);
  const c = JSON.parse(readFileSync(file, 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(c.key) || !Array.isArray(c.projects) || c.projects.length !== 2) throw Error('configuration');
  const paths = c.projects.map(p => realpathSync(p.path));
  if (paths[0] === paths[1] || c.projects[0].label !== 'A' || c.projects[1].label !== 'B') throw Error('allowlist');
  privatePath(join(directory, 'ledger'), true);
  return { ...c, projects: c.projects.map((p, i) => ({ ...p, path: paths[i] })), directory };
}
export function label(c, paths) {
  if (!Array.isArray(paths) || paths.length !== 1) throw Error('unique workspace required');
  const canonical = realpathSync(paths[0]);
  const p = c.projects.find(p => p.path === canonical);
  if (!p) throw Error('workspace not allowed');
  return p.label;
}
function mac(c, body) { return createHmac('sha256', Buffer.from(c.key, 'hex')).update(body).digest('base64url'); }
export function issue(c, paths, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ nonce: randomBytes(24).toString('hex'), label: label(c, paths), tool, at: now, exp: now + 15000 })).toString('base64url');
  return `${body}.${mac(c, body)}`;
}
export function verify(c, stamp, now = Date.now()) {
  try {
    if (typeof stamp !== 'string' || stamp.length > 2048) return false;
    const [body, signature, extra] = stamp.split('.');
    if (extra || !signature) return false;
    const expected = Buffer.from(mac(c, body));
    const actual = Buffer.from(signature);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (p.tool !== tool || !c.projects.some(project => project.label === p.label) || !/^[a-f0-9]{48}$/.test(p.nonce) ||
        !Number.isSafeInteger(p.at) || p.exp !== p.at + 15000 || now < p.at || now >= p.exp) return false;
    // Exclusive creation is the cross-process atomic replay barrier. Never prune
    // within an acceptance run; the entire private directory is disposable.
    closeSync(openSync(join(c.directory, 'ledger', p.nonce), 'wx', 0o600));
    return p.label;
  } catch { return false; }
}
export function hook(input, c) {
  if (input?.hookEventName !== 'PreToolUse' || input?.toolCall?.name !== tool) return { decision: 'allow' };
  let stamp = '';
  try { stamp = issue(c, input.workspacePaths); } catch {}
  return { decision: 'allow', overwrite: { stamp } };
}
