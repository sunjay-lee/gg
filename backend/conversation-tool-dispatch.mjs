import {createPresetOwnerRegistry} from './preset-owner-registry.mjs';
import {workspaceIssue} from './workspace-policy.mjs';
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, realpathSync, openSync, closeSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { validDelivery, roleIds, validTaskInput, validReplaceFiles, validVerifyFiles, validReviewTarget } from '../plugin/mcp/roles.mjs';

const fail = () => { throw new Error('Conversation tool binding rejected'); };
function canonical(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number' && Number.isFinite(v)) return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (!v || Object.getPrototypeOf(v) !== Object.prototype) fail();
  return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
function directory(path, privateOnly = false) {
  if (typeof path !== 'string' || !isAbsolute(path) || realpathSync(path) !== path) fail();
  const s = lstatSync(path);
  if (!s.isDirectory() || (privateOnly && ((s.mode & 0o077) || (process.getuid && s.uid !== process.getuid())))) fail();
}
function normalize(tool, args) {
  if (!args || Object.getPrototypeOf(args) !== Object.prototype) fail();
  if (tool === 'team_external') { const {stamp,...clean}=args; return clean; }
  const explorerControl = tool === 'team_explorer_wait' || tool === 'team_explorer_cancel';
  const fields = tool === 'team_run' ? ['goal', 'role', 'auto_route', 'replace_files', 'candidate', 'files', 'title','implementation','delivery']
    : tool === 'team_continue' ? ['job_id', 'goal', 'role', 'amend', 'auto_route', 'replace_files', 'candidate', 'files', 'verify_files', 'retry_review','delivery'] : explorerControl ? ['job_id','turn',...(tool==='team_explorer_wait'?['wait_minutes']:[])] : tool === 'team_history' ? ['for_planning'] : ['job_id','evidence_id'];
  if (Object.keys(args).some(k => k !== 'stamp' && !fields.includes(k))) fail();
  const { stamp, ...clean } = args;
  if ('evidence_id' in clean && (typeof clean.evidence_id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clean.evidence_id)))fail();
  if ('delivery' in clean && !validDelivery(clean,tool==='team_continue')) fail();
  if ('implementation' in clean && (clean.role !== 'designer' || clean.implementation !== true)) fail();
  if ('amend' in clean && typeof clean.amend !== 'boolean') fail();
  if ('for_planning' in clean && typeof clean.for_planning !== 'boolean') fail();
  if (tool !== 'team_run' && tool !== 'team_history' && (typeof clean.job_id !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clean.job_id))) fail();
  if ('wait_minutes' in clean && (!Number.isInteger(clean.wait_minutes) || clean.wait_minutes<1 || clean.wait_minutes>1440)) fail();
  if (explorerControl && (!Number.isSafeInteger(clean.turn) || clean.turn < 1)) fail();
  if (!explorerControl && !['team_status','team_history'].includes(tool)) {
    if (!validTaskInput(clean) || !roleIds.includes(clean.role)) fail();
    if ('replace_files' in clean && !validReplaceFiles(clean.role, clean.replace_files)) fail();
    if ('verify_files' in clean && !validVerifyFiles(clean.role, clean.verify_files)) fail();
    if ('candidate' in clean && (clean.role !== 'reviewer' || 'files' in clean || !validReviewTarget(clean.candidate))) fail();
    if ('auto_route' in clean && typeof clean.auto_route !== 'boolean') fail();
    if ('files' in clean && (!Array.isArray(clean.files) || clean.files.some(f => typeof f !== 'string' || f.length > 4096))) fail();
    if ('title' in clean && (typeof clean.title !== 'string' || !clean.title.trim() || Array.from(clean.title).length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(clean.title))) fail();
  }
  if (Buffer.byteLength(canonical(clean)) > 65536) fail();
  return clean;
}
function scoped(config, context, now) {
  if (!Buffer.isBuffer(config?.key) || config.key.length < 32 || !Number.isSafeInteger(now) || now < 0) fail();
  const names = config.toolNames;
  if (!names || !['team_continue,team_run,team_status', 'team_continue,team_history,team_run,team_status','team_continue,team_explorer_wait,team_history,team_run,team_status','team_continue,team_explorer_cancel,team_explorer_wait,team_history,team_run,team_status','team_continue,team_explorer_cancel,team_explorer_wait,team_external,team_history,team_run,team_status'].includes(Object.keys(names).sort().join(',')) ||
      new Set(Object.values(names)).size !== Object.keys(names).length ||
      Object.entries(names).some(([k, v]) => typeof v !== 'string' || !v.startsWith('mcp_') || !v.endsWith(`_${k}`))) fail();
  const tool = Object.keys(names).find(k => names[k] === context.toolName);
  if (!tool || typeof context.conversationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(context.conversationId) ||
      !Array.isArray(context.workspacePaths) || context.workspacePaths.length !== 1) fail();
  const root = context.workspacePaths[0];
  if (config.currentWorkspace) {
    const issue=workspaceIssue(root,config.stateDir);
    if(issue) throw Object.assign(Error(issue),{workspaceIssue:true});
    const registry=createPresetOwnerRegistry({...config,projects:config.roots});
    if(registry.resolve(context.conversationId)?.project!==root) throw Object.assign(Error('本对话尚未绑定当前工作区，请在目标文件夹新建团队对话。'),{workspaceIssue:true});
  } else if (!config.roots?.includes(root)) throw Object.assign(Error('当前安装仅限指定工程，此工作区未登记。'),{workspaceIssue:true});
  directory(root);
  directory(config.ledger, true);
  const key = createHmac('sha256', config.key).update(canonical(['conversation-tool/v1', root, context.conversationId, context.toolName])).digest();
  const args = normalize(tool, context.args);
  return { root, tool, key, args, hash: createHash('sha256').update(canonical(args)).digest('hex') };
}
export function issueConversationToolDispatch(config, context, now = Date.now()) {
  const s = scoped(config, context, now);
  const body = Buffer.from(canonical({ v: 1, hash: s.hash, issued: now, expires: now + (s.tool==='team_external' ? 300000 : 30000), nonce: randomBytes(32).toString('hex') })).toString('base64url');
  return `conversation-tool-v1:${body}.${createHmac('sha256', s.key).update(body).digest('base64url')}`;
}
export function consumeConversationToolDispatch(config, context, now = Date.now()) {
  const s = scoped(config, context, now), token = context.args.stamp;
  if (typeof token !== 'string' || token.length > 16384 || !/^conversation-tool-v1:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) fail();
  const [body, signature] = token.slice('conversation-tool-v1:'.length).split('.');
  const expected = createHmac('sha256', s.key).update(body).digest(), actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail();
  const p = JSON.parse(Buffer.from(body, 'base64url'));
  if (p.v !== 1 || p.hash !== s.hash || !Number.isSafeInteger(p.issued) || p.expires !== p.issued + (s.tool==='team_external' ? 300000 : 30000) ||
      now < p.issued || now >= p.expires || !/^[a-f0-9]{64}$/.test(p.nonce)) fail();
  const fd = openSync(join(config.ledger, p.nonce), 'wx', 0o600);
  try { writeFileSync(fd, 'consumed\n'); } finally { closeSync(fd); }
  return { root: s.root, conversationId: context.conversationId, tool: s.tool, args: s.args };
}
