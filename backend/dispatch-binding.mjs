import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { roleIds } from '../plugin/mcp/roles.mjs';

const fail = message => { throw new Error(message); };
const plain = value => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!plain(value)) fail('Expected JSON');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
function normalize(args) {
  if (!plain(args)) fail('Invalid team_run arguments');
  const allowed = new Set(['goal', 'role', 'auto_route', 'files', 'title', 'stamp']);
  if (Object.keys(args).some(key => !allowed.has(key))) fail('Unknown team_run field');
  if (typeof args.goal !== 'string' || !roleIds.includes(args.role)) fail('Invalid goal or role');
  if ('auto_route' in args && typeof args.auto_route !== 'boolean') fail('Invalid auto_route');
  if ('files' in args && (!Array.isArray(args.files) || args.files.length > 20 ||
    args.files.some(file => typeof file !== 'string'))) fail('Invalid files');
  if ('title' in args && (typeof args.title !== 'string' || !args.title.trim() ||
    Array.from(args.title).length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(args.title))) fail('Invalid title');
  const { stamp, ...rest } = args;
  return canonical(rest);
}
function canonicalRoot(root) {
  if (typeof root !== 'string' || !isAbsolute(root) || realpathSync(root) !== root ||
    !lstatSync(root).isDirectory()) fail('Expected absolute canonical workspace');
  return root;
}
function configuration(config) {
  if (!config || !Buffer.isBuffer(config.key) || config.key.length < 32) fail('Private key buffer required');
  const { ledger, toolName, roots: projects } = config;
  if (typeof toolName !== 'string' || !/^mcp_.+_team_run$/.test(toolName)) fail('Expected full eager tool name');
  if (!Array.isArray(projects) || projects.length === 0) fail('Project allowlist required');
  const roots = projects.map(canonicalRoot);
  if (typeof ledger !== 'string' || !isAbsolute(ledger) || realpathSync(ledger) !== ledger) fail('Private ledger required');
  const stat = lstatSync(ledger);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())) fail('Private ledger required');
  return { key: config.key, ledger, toolName, roots };
}
function mac(key, text) { return createHmac('sha256', key).update(text).digest(); }
function digest(args) { return createHash('sha256').update(normalize(args)).digest('hex'); }

// Call only from the trusted hook: workspace is host context, never a model argument.
// Both endpoints receive the same injected configuration; no environment/global state.
export function issueDispatch(config, { workspacePaths, toolName, args }, now = Date.now()) {
  const c = configuration(config);
  if (!Array.isArray(workspacePaths) || workspacePaths.length !== 1) fail('Expected a single workspace');
  const root = canonicalRoot(workspacePaths[0]);
  if (!c.roots.includes(root)) fail('Unknown workspace');
  if (toolName !== c.toolName) fail('Wrong tool');
  if (!Number.isSafeInteger(now) || now < 0) fail('Invalid time');
  const payload = { v: 1, root, tool: toolName, hash: digest(args),
    issued: now, expires: now + 30_000, nonce: randomBytes(32).toString('hex') };
  const body = Buffer.from(canonical(payload)).toString('base64url');
  return `${body}.${mac(c.key, body).toString('base64url')}`;
}

// Atomically spends the stamp before returning the registered root. Ledger entries
// intentionally persist; callers must not remove them during the acceptance window.
export function consumeDispatch(config, { toolName, args }, now = Date.now()) {
  const c = configuration(config);
  if (toolName !== c.toolName) fail('Wrong tool');
  const hash = digest(args);
  const token = args.stamp;
  if (typeof token !== 'string' || token.length > 16_384 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) fail('Invalid stamp');
  const [body, signature] = token.split('.');
  const expected = mac(c.key, body);
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail('Invalid stamp signature');
  let p;
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { fail('Invalid stamp payload'); }
  if (!plain(p) || p.v !== 1 || p.tool !== c.toolName || p.hash !== hash ||
    !c.roots.includes(p.root) || !/^[0-9a-f]{64}$/.test(p.nonce) ||
    !Number.isSafeInteger(now) || !Number.isSafeInteger(p.issued) ||
    p.expires !== p.issued + 30_000 || now < p.issued || now >= p.expires) fail('Dispatch binding mismatch or expired');
  canonicalRoot(p.root);
  const path = join(c.ledger, p.nonce);
  let fd;
  try { fd = openSync(path, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') fail('Dispatch replay'); throw error; }
  try { writeFileSync(fd, 'consumed\n'); } finally { closeSync(fd); }
  const { stamp, ...cleanArgs } = args;
  return { root: p.root, args: cleanArgs };
}
