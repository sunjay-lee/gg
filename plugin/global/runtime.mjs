import {readWorkspacePolicy} from '../../backend/workspace-policy.mjs';
import { lstatSync, realpathSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { validDelivery, deliverySchema, resumeDeliverySchema, allowedProjectPath, allowedReadPath, writerErrors, writerDescription, writerLimits, supportsBackgroundWait, roleIds, retryReviewSchema, verifyFilesSchema, validTaskInput, validReplaceFiles, validVerifyFiles, validReviewTarget, reviewTargetSchema } from '../mcp/roles.mjs';
export const toolNames = Object.freeze(Object.fromEntries(['run', 'status', 'continue'].map(n => [`team_${n}`, `mcp_agent-team-global_team_team_${n}`])));
export const explorerWaitTool = {
  name: 'team_explorer_wait', description: 'Wait once for the specified plugin job and turn (including Fixer, implementation Designer and Reviewer).',
  inputSchema: { type:'object', additionalProperties:false, required:['job_id','turn'], properties:{
    job_id:{type:'string',maxLength:36}, turn:{type:'integer',minimum:1}, wait_minutes:{type:'integer',minimum:1,maximum:1440}, stamp:{type:'string',maxLength:32768} } },
};
export const explorerCancelTool = {
  ...explorerWaitTool, name:'team_explorer_cancel',
  inputSchema:{...explorerWaitTool.inputSchema,properties:Object.fromEntries(Object.entries(explorerWaitTool.inputSchema.properties).filter(([k])=>k!=='wait_minutes'))},
  description:'Cancel the specified job turn.',
};
const explorerControl = name => name === 'team_explorer_wait' || name === 'team_explorer_cancel';
export const historyToolName = 'mcp_agent-team-global_team_team_history';
export const historyUri = 'ui://agent-team-global/team-history.html';
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const fail = () => { throw Error('global_request_rejected'); };
export const pluginConnectTool = Object.freeze({
  name: 'team_account_connect_start',
  description: 'Begin ChatGPT authorization after an explicit connect click in the plugin panel.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  _meta: { ui: { visibility: ['app'] } },
});

// App visibility is not proof of a gesture. This only prepares a temporary
// attempt; account mutation requires external consent and a verified callback.
export function createPluginConnect({ controller, now = Date.now, cooldownMs = 30000 }) {
  let pending = false, nextLaunch = -Infinity, closed = false;
  return Object.freeze({
    async start(args) {
      if (!object(args) || Object.keys(args).length || closed || pending ||
          now() < nextLaunch || typeof controller?.connectStart !== 'function') fail();
      pending = true;
      nextLaunch = now() + cooldownMs;
      let retained = false;
      try {
        const attempt = await controller.connectStart({ consent: true });
        if (closed || attempt?.status !== 'pending' ||
            typeof attempt.authorizationUrl !== 'string' || attempt.authorizationUrl.length > 16384 ||
            !attempt.completion || typeof attempt.completion.then !== 'function') fail();
        const url = new URL(attempt.authorizationUrl);
        if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/api/accounts/authorize'
            || url.username || url.password || url.hash) fail();
        retained = true;
        void Promise.resolve(attempt.completion).catch(() => {}).finally(() => { pending = false; });
        return { content: [], _meta: { 'gg/pluginLogin': { authorizationUrl: attempt.authorizationUrl } } };
      } catch { fail(); } finally { if (!retained) pending = false; }
    },
    close() { closed = true; },
  });
}
// Single public DTO boundary. Backend/controller retain official model slugs.
export function siwcModelCatalogDto(catalog, { modelPolicy = 'account-catalog', model } = {}) {
  const models = Array.isArray(catalog?.models) ? catalog.models.map(m => ({
    id: m.slug, label: m.display_name, selectable: true, hidden: false,
    ...(Array.isArray(m.efforts) && m.efforts.length && m.efforts.length <= 32 &&
      m.efforts.every(x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(x)) ? { efforts: [...m.efforts] } : {}),
  })) : [];
  return { status: catalog?.status ?? 'unavailable', source: 'siwc', modelPolicy, models,
    ...(models.some(m => m.id === model) ? { defaultModel: model } : {}) };
}
export const templateCatalogReadTool = {
  name: 'team_template_catalog_read', description: 'Read the current shared template definitions; no edit permission is issued.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  _meta: { ui: { visibility: ['app'] } },
};
export function templateCatalogMeta(presets, meta) {
  try { return { 'gg/templateCatalog': presets.catalog(meta) }; }
  catch { return { 'gg/templateCatalogError': 'template_file_unavailable' }; }
}
function privatePath(p, directory) {
  if (typeof p !== 'string' || !isAbsolute(p) || realpathSync(p) !== p) fail();
  const s = lstatSync(p);
  if (s.uid !== process.getuid() || (s.mode & 0o777) !== (directory ? 0o700 : 0o600) ||
      (directory ? !s.isDirectory() : !s.isFile())) fail();
}
export function readConfig(path, targetPolicy) {
  privatePath(path, false); privatePath(dirname(path), true);
  if (lstatSync(path).size > 65536) fail();
  const c = JSON.parse(readFileSync(path, 'utf8'));
   if (!object(c) || Object.keys(c).some(k => !['version','key','ledger','stateDir','projects','workspacePolicy','appServerBin','codexBin','model','codexHome','modelPolicy','experimentalTaskPane','experimentalTeamHistory','pluginAccount','pluginStateDir'].includes(k)) ||
      ('modelPolicy' in c && !['pinned', 'account-catalog'].includes(c.modelPolicy)) ||
      ('experimentalTaskPane' in c && typeof c.experimentalTaskPane !== 'boolean') ||
      ('experimentalTeamHistory' in c && typeof c.experimentalTeamHistory !== 'boolean') ||
      (c.experimentalTaskPane === true && c.experimentalTeamHistory === true) ||
      c.version !== 1 || typeof c.key !== 'string' || !/^[a-f0-9]{64}$/i.test(c.key) ||
      !Array.isArray(c.projects) || (c.workspacePolicy !== undefined && (!c.pluginAccount || c.workspacePolicy !== 'current')) || (!c.projects.length && !c.workspacePolicy) || c.projects.length > 64) fail();
   for (const p of [c.ledger, c.stateDir]) {
    privatePath(p, true);
    if (dirname(p) !== dirname(path)) fail();
   }
   if ('pluginAccount' in c && typeof c.pluginAccount !== 'boolean') fail();
   if ('appServerBin' in c && (!c.pluginAccount || typeof c.appServerBin !== 'string' || !isAbsolute(c.appServerBin) || realpathSync(c.appServerBin) !== c.appServerBin || !lstatSync(c.appServerBin).isFile())) fail();
   if (c.pluginAccount) {
     if (!c.experimentalTeamHistory || c.modelPolicy !== 'account-catalog') fail();
     if ('codexBin' in c || 'codexHome' in c) fail();
     privatePath(c.pluginStateDir, true);
     if (dirname(c.pluginStateDir) !== dirname(path) ||
         [c.stateDir, c.ledger].includes(c.pluginStateDir)) fail();
   } else if ('pluginStateDir' in c) fail();
  const storedPolicy = readWorkspacePolicy(dirname(path), c.workspacePolicy ?? 'allowlist');
  const currentWorkspace = c.pluginAccount && (targetPolicy ?? storedPolicy) === 'current';
  if (!currentWorkspace && !c.projects.length) throw Error('白名单为空，请使用 current 策略。');
  for (const root of currentWorkspace ? [] : c.projects) {
    if (typeof root !== 'string' || !isAbsolute(root) || realpathSync(root) !== root ||
        execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 3000 }).trim() !== root) fail();
  }
   if (!c.pluginAccount && (typeof c.codexBin !== 'string' || !isAbsolute(c.codexBin) || realpathSync(c.codexBin) !== c.codexBin || !lstatSync(c.codexBin).isFile() ||
       typeof c.codexHome !== 'string' || !isAbsolute(c.codexHome) || realpathSync(c.codexHome) !== c.codexHome ||
       typeof c.model !== 'string')) fail();
   if (c.model !== undefined && (typeof c.model !== 'string' || !c.model.trim() || c.model.length > 128 || /[\x00-\x1f]/.test(c.model) ||
       (c.pluginAccount && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(c.model)))) fail();
  return { ...c, currentWorkspace, dispatchConfig: { currentWorkspace, stateDir:c.stateDir, key: Buffer.from(c.key, 'hex'), roots: [...c.projects], ledger: c.ledger,
    toolNames: { ...toolNames, ...(currentWorkspace ? {team_external:'mcp_agent-team-global_team_team_external'} : {}), ...(c.pluginAccount ? {team_explorer_wait:"mcp_agent-team-global_team_team_explorer_wait",team_explorer_cancel:"mcp_agent-team-global_team_team_explorer_cancel"} : {}), ...(c.experimentalTeamHistory ? { team_history: historyToolName } : {}) } } };
}
export function cleanHistoryArgs(value, stamped = false, allowPlanning = false) {
  if (!object(value) || Object.keys(value).some(k => !['toolSummary', ...(allowPlanning ? ['for_planning'] : []), ...(stamped ? ['stamp'] : [])].includes(k))) fail();
  if ('evidence_id' in value && (typeof value.evidence_id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.evidence_id)))fail();
  if ('toolSummary' in value && !text(value.toolSummary, 80)) fail();
  if (stamped && (typeof value.stamp !== 'string' || value.stamp.length > 32768 || !/^[A-Za-z0-9_-]+$/.test(value.stamp))) fail();
  if ('for_planning' in value && typeof value.for_planning !== 'boolean') fail();
  return { ...(stamped ? { stamp: value.stamp } : {}), ...('for_planning' in value ? { for_planning: value.for_planning } : {}) };
}
export function historyReceipt(reply) {
  const bundle = reply?.structuredContent;
  if (reply?.isError || !object(bundle) || Buffer.byteLength(JSON.stringify(bundle)) > 262144) fail();
  const roster = Array.isArray(reply.dispatchRoles) && reply.dispatchRoles.every(id => roleIds.includes(id))
    ? ' Available specialists for new work in this conversation: ' + (reply.dispatchRoles.join(', ') || 'none') + '.'
    : reply.dispatchRoles === null ? ' Current roster unavailable. Do not delegate until it is known.' : '';
  const capabilities = reply.workspaceCapabilities;
  const workspace = capabilities ? ' Workspace '+JSON.stringify(capabilities)+'. Implement in place by default. For a preview only use delivery=draft. Commands run as the local user. For an outside data file use team_external on the original job; resume that job with the returned evidence. Respect a declined request. Use delivery=candidate only for explicitly requested Git candidates.' : '';
  return { content: [{ type: 'text', text: 'Authorized team history is available in the auxiliary pane.' + roster + workspace + (capabilities && Array.isArray(reply.dispatchRoles) ? ' Bindings: '+JSON.stringify(bundle.roles.filter(r=>reply.dispatchRoles.includes(r.id)).map(({id,source,model,tier,effort})=>({id,source,model,tier,effort}))) : '') }],
    _meta: { 'gg/teamHistory': bundle, ...(capabilities ? {'gg/workspaceCapabilities':capabilities} : {}) } };
}
export const historyTool = {
  name: 'team_history',
  description: 'Open this conversation’s team panel. First planning call: for_planning=true to bind the roster.',
  inputSchema: { type: 'object', additionalProperties: false, properties: { for_planning: { type: 'boolean' }, stamp: { type: 'string', maxLength: 32768 } } },
  _meta: { ui: { resourceUri: historyUri, visibility: ['model'] },
    'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: '团队' }] } },
};
const text = (v, max) => typeof v === 'string' && v.trim() && v.length <= max && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v);
export function cleanArgs(name, value, stamped = false) {
  if (!object(value) || (!Object.hasOwn(toolNames, name) && !explorerControl(name))) fail();
  const allowed = explorerControl(name) ? ['job_id','turn',...(name==='team_explorer_wait'?['wait_minutes']:[])] : name === 'team_status' ? ['job_id','evidence_id'] : ['goal','role','files','replace_files','candidate','auto_route', ...(name === 'team_run' ? ['title','implementation','delivery'] : ['job_id','amend','verify_files','retry_review','delivery'])];
  if (Object.keys(value).some(k => ![...allowed, 'toolSummary', ...(stamped ? ['stamp'] : [])].includes(k))) fail();
  if ('evidence_id' in value && (typeof value.evidence_id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.evidence_id)))fail();
  if ('toolSummary' in value && !text(value.toolSummary, 80)) fail();
  if ('wait_minutes' in value && (!Number.isInteger(value.wait_minutes) || value.wait_minutes<1 || value.wait_minutes>1440)) fail();
  if (explorerControl(name) && (!Number.isSafeInteger(value.turn) || value.turn < 1)) fail();
  if (name !== 'team_status' && !explorerControl(name)) {
    if (!validTaskInput(value) || !roleIds.includes(value.role)) fail();
    if ('delivery' in value && !validDelivery(value,name==='team_continue')) fail();
    if ('replace_files' in value && !validReplaceFiles(value.role, value.replace_files)) fail();
    if ('implementation' in value && (value.role !== 'designer' || value.implementation !== true)) fail();
    if ('amend' in value && typeof value.amend !== 'boolean') fail();
    if ('verify_files' in value && !validVerifyFiles(value.role, value.verify_files)) fail();
    if ('candidate' in value && (value.role !== 'reviewer' || 'files' in value || !validReviewTarget(value.candidate))) fail();
    if ('auto_route' in value && typeof value.auto_route !== 'boolean') fail();
    if ('files' in value && (!Array.isArray(value.files)||value.files.some(f=>!text(f,1024)||!(['explorer','oracle','reviewer','designer'].includes(value.role)&&!value.implementation
      ?allowedReadPath(f,true):allowedProjectPath(f))))) fail();
    if (name === 'team_run' && !text(value.title, 80)) fail();
  }
  if (name !== 'team_run' && (typeof value.job_id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.job_id))) fail();
  if (stamped && (typeof value.stamp !== 'string' || value.stamp.length > 32768 || !/^[A-Za-z0-9_-]+$/.test(value.stamp))) fail();
  return Object.fromEntries([...allowed, ...(stamped ? ['stamp'] : [])].filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));
}
export function envelope(stamp) {
  const e = JSON.parse(Buffer.from(stamp, 'base64url').toString('utf8'));
  if (!object(e) || Object.keys(e).sort().join() !== 'conversationId,root,token' ||
      !text(e.root, 4096) || !isAbsolute(e.root) || !text(e.conversationId, 4096) || !text(e.token, 24000)) fail();
  return e;
}
export function sanitize(value) {
  return value.replace(/(?:Bearer\s+)[^\s]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\b(api[_-]?key|token|password|secret)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .replace(/(^|[\s("'=])\/[^\s"'<>]+/g, '$1[path]');
}
function assistantText(value) {
  // Public relay markers and relative source references are task evidence, not
  // credentials. Redact only recognizable credentials and absolute host paths.
  return value.replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/(^|[\s("'=])\/[^\s"'<>]+/g, '$1[path]');
}
const specialistVoiceBoundary = '[Internal specialist data above is raw working notes for the coordinator—not a draft reply. Digest the facts and answer the user in your own natural voice; do not mirror specialist phrasing, boilerplate headings, raw receipt field names, or full IDs/SHAs unless asked or needed for explicit apply confirmation.]';
// 后台唤回携带结论和验证摘要，完整的本轮命令回执仍可用 team_status 查看。
function compactEngineeringAnswer(text,job){
  try{
    const result=JSON.parse(text);
    if(!object(result))return text;
    // 原地回执另有结构化命令、版本和输出。优先保留专家结论，避免长命令挤掉正文。
    if(job.inPlace && result.deliveryState==='in_place' && typeof result.summary==='string' &&
       result.evidence && job.verificationReceipts?.some(r=>r.evidenceId===result.evidence))
      return result.summary;
    const check=result.verification??result.check??result;
    if(!object(check)||typeof check.command!=='string')return text;
    for(const key of ['command','stdout','stderr']){
      const value=check[key];
      if(typeof value==='string'&&value.length>512){
        check[key]=value.slice(0,240)+' … '+value.slice(-240);
        check.detail='team_status';
      }
    }
    return JSON.stringify(result);
  }catch{return text;}
}
export function receipt(reply, name) {
  const j = reply?.structuredContent;
  if (!object(j)) fail();
  if (j.dispatch === 'host_required' && typeof j.task === 'string' && Buffer.byteLength(j.task) > 65536) fail();
  const out = {};
  const keys = ['job_capacity', 'scope_expansion_denied', 'update_deferred', 'role_disabled', 'configuration_required', 'files_not_found', 'observer_media_required', 'candidate_unavailable'].includes(j.dispatch) ? ['dispatch','started','role','instructions'] : j.dispatch === 'host_required'
    ? ['dispatch','started','executor','role','agent','tool','task','title','instructions']
    : ['id','status','title','role','model','requestedModel'];
  for (const k of keys) if (typeof j[k] === 'string') out[k] = k === 'task' && j.dispatch === 'host_required' ? j[k] : j[k].slice(0, 16000);
  else if (typeof j[k] === 'boolean') out[k] = j[k];
  if (name === 'team_continue' && ['revised_generation','turn_steered'].includes(j.updateDelivery))
    out.updateDelivery = j.updateDelivery;
  if (supportsBackgroundWait(j)) out.turn = j.retainedDialogue?.turns?.at(-1)?.sequence;
  if (j.retainedDialogue?.turns?.at(-1)?.rebuiltThread)out.rebuiltThread=true;
  if(j.inPlace){
    out.deliveryState='in_place';
    out.fileTracking='File tools only. Changes persist even on cancellation or failure.';
    if(j.liveBackup)out.backup=j.liveBackup;
    if(j.status==='completed'){
      out.verificationScope='Only the reported checks. Assess their coverage against the requested outcome.';
      if(j.deliveryEvidence?.verified)out.evidenceId=j.deliveryEvidence.check;
      else out.validationHint='No confirmed check on the final state. Inspect the gap before concluding.';
    }
  }
  if (j.delivery === 'direct') out.delivery = j.holdDraft?'draft':'direct';
  if (j.status==='completed' && j.delivery==='direct' && j.externalRead && out.turn) {
    out.nextStep={action:'request_external_read',tool:'team_external',arguments:{job_id:j.id,turn:out.turn,operation:'read',...j.externalRead}};
    out.nextAction='Request native approval, then continue this same job with the exact returned data as evidence. On denial stop this external request.';
  }
  if (j.status==='completed' && j.accessRequest && out.turn){
    const {operation,path,reason}=j.accessRequest;
    out.nextStep={action:'request_access',tool:'team_external',arguments:{job_id:j.id,turn:out.turn,operation,path,reason}};
    out.nextAction='Check necessity and scope. Request native approval only if justified. Return approved evidence to this same job. Stop on denial.';
  }
  if (out.turn && j.status === 'running') {
    out.nextStep = { action: 'wait', tool: 'team_explorer_wait', arguments: { job_id: j.id, turn: out.turn } };
    out.nextAction = 'Call team_explorer_wait once with this id as job_id and this turn. End the supervisor turn while it runs. Verify the returned evidence on wake.';

  }
  if (name === 'team_explorer_wait' && j.status === 'running' && j.waitOutcome === 'silence_reminder') {
    out.waitOutcome = j.waitOutcome;
    out.connectionState = 'local_worker_attached';
    out.silentSeconds = j.silentSeconds;
    out.lastProgressSummary = sanitize(j.lastProgressSummary).slice(0,160);
    out.nextAction = 'This turn is still running. Choose whether to wait again on the same job and turn, or discuss stopping. Do not redispatch.';
  }
  if (name==='team_status' && j.status==='running' && j.activityState==='silent') {
    out.activityState='silent';
    out.silentSeconds=j.silentSeconds;
    out.lastProgressSummary=sanitize(j.lastProgressSummary).slice(0,160);
  }
  if(j.dispatch==='host_required') out.nextStep={action:'invoke_native',tool:j.tool,agent:j.agent,taskField:'task'};

  const fixerTarget = { fixer_job_id: j.id, commit: j.candidate?.commit };
  if (['fixer','designer'].includes(j.role) && j.status === 'completed' && !j.resolutionRequired && validReviewTarget(fixerTarget)) out.candidate = fixerTarget;
  if (['fixer','designer'].includes(j.role) && j.status === 'failed' && validReviewTarget(fixerTarget)) {
    out.retainedCandidate = fixerTarget;
    out.validationHint = 'Retry team_continue on this same job. Omit files to keep the original write scope. ' +
      (j.role === 'fixer' ? 'For read-only checks, verify_files is optional. ' : '') +
      'You can also validate the retained SHA in a detached checkout before approval. Working-tree Explorer results cover only the current tree.';
  }
  if(j.role==='reviewer'){
    out.advisoryOnly=true;out.updatesFormalReview=false;
    if(validReviewTarget(j.reviewTarget))out.reviewTarget=j.reviewTarget;
  }
  if(out.candidate && j.candidate.engineering){
    out.deliveryState='candidate';
    const {commit,review,verification}=j.candidate;
    const verdict=review?.commit===commit?review.verdict:'unavailable';
    out.formalReviewVerdict=verdict;
    out.verificationStatus=verification?.commit===commit&&verification.status==='completed'?'passed':'unverified';
    // 只表达技术审查结果；用户批准和基线检查仍由应用流程独立完成。
    out.applyReady=verdict==='accept'&&out.verificationStatus==='passed'&&review.complete===true;
    out.requiresUserApproval=true;
    if(verdict==='unavailable')out.reviewRecovery={tool:'team_continue',arguments:{job_id:j.id,role:j.role,retry_review:commit}};
  }
  if(j.engineering && j.delivery==='direct' && j.status!=='running'){
    out.verificationStatus=!j.inPlace&&j.status==='completed'&&!j.resolutionRequired&&Array.isArray(j.artifacts)?'passed':'unverified';
    if(j.status==='completed'&&j.deliveryEvidence){
      const evidence=j.deliveryEvidence;
      out.deliveryState=evidence.state;
      if(evidence.writebackChecked)out.writebackChecked=true;
      out.checkedSource=evidence.verified?evidence.source:undefined;
      out.changedPaths=evidence.paths.slice(0,32).filter(path=>path.length<=512);
      out.changedCount=evidence.paths.length;
      if(evidence.unresolved?.length)out.unresolvedChecks=evidence.unresolved.slice(-4);
      if(evidence.verified)out.verificationStatus='passed';
    }
    if(j.draftRetained||['direct_unverified_draft','direct_draft_conflict'].includes(j.failureCode)){
      out.draftRetained=true;
      out.validationHint=j.holdDraft?'Draft saved. Only when the user requests delivery use team_continue on this job with delivery=direct and a goal.':'Resume this job with team_continue after resolving any conflict. Recheck the restored draft before delivery.';
    }
  }
  if (!j.archivedCheck && (name === 'team_status' || j.status !== 'running') && Array.isArray(j.currentAssistantMessages) && j.currentAssistantMessages.every(s => typeof s === 'string'))
    out.currentAssistantMessages = j.currentAssistantMessages.slice(-100).map(s => {
      const brief=name==='team_explorer_wait'&&(j.engineering||j.engineeringReview);
      return assistantText((brief?compactEngineeringAnswer(s,j):s).slice(0,8000));
    });
  if (['explorer-app','siwc'].includes(j.executor) && (j.archivedCheck||['completed','failed'].includes(j.status)) && Array.isArray(j.verificationReceipts)) {
    const turn = j.retainedDialogue?.turns?.at(-1)?.sequence;
    const update=j.retainedDialogue?.turns?.at(-1)?.goalCuts?.length??0;
    const checks = j.archivedCheck?[j.archivedCheck]:j.verificationReceipts.filter(r => r?.turn === turn &&
      (['verify_python','project_command'].includes(r.tool)||r.tool==='run_build_or_test'&&(r.update??0)===update)).slice(-4);
    if (checks.length) out.verification = checks.map(r => ({
      ...(r.evidenceId?{evidenceId:r.evidenceId,turn:r.turn,previousEvidenceId:r.previousEvidenceId}:{}),status:r.status,exitCode:r.exitCode,elapsedMs:r.elapsedMs,
      ...(r.reason?{reason:sanitize(r.reason.slice(0,80))}:{}),
      ...(r.warning?{warning:sanitize(r.warning.slice(0,120))}:{}),
      ...(r.tool==='run_build_or_test'?{actor:r.actor,source:r.source,update:r.update,verifies:r.verifies?assistantText(r.verifies):undefined,command:assistantText(r.command.slice(0,j.archivedCheck?8192:1024))}:{}),
      ...(r.tool==='project_command'?{view:r.view,sourceMode:r.sourceMode,revision:r.revision,command:assistantText(r.command.slice(0,j.archivedCheck?8192:1024))}:{}),
      files:r.inputs.slice(0,32).map(input => input.path.slice(0,256)),stdout:assistantText(r.stdout.slice(0,name==='team_explorer_wait'?512:2048)),
      ...(r.stderr ? {stderr:assistantText(r.stderr.slice(0,512))} : {}),
    }));
  }
  if (j.waitTimedOut === true && j.status === 'running') {
    out.waitTimedOut = true;
    out.nextStep={action:'query',tool:'team_status',arguments:{job_id:j.id}};
    out.nextAction = 'Still running after bounded wait. Results are not automatically pushed. Call team_status with this job_id and fresh host authorization.';
  }
  if (j.status === 'failed') {
    const diagnostics = Array.isArray(j.messages) ? j.messages.filter(s => typeof s === 'string' && /(?:failed|failure|error|exited|deadline|interrupted)/i.test(s) && !/^---|dispatch_source=|P0:/.test(s)) : [];
    out.error = sanitize((diagnostics.at(-1) || 'Codex job failed; no further diagnostic available.').slice(0, 2000));
    if (j.executor === 'siwc') {
      const code = typeof j.failureCode === 'string' && /^[a-z_]{1,60}$/.test(j.failureCode) ? j.failureCode : null;
      out.error = code ? `ChatGPT 订阅请求失败（${code}），未切换模型。`
        : 'ChatGPT 订阅请求失败；旧任务未记录具体原因，未切换模型。';
      if (['candidate_diff_limit','candidate_file_limit'].includes(code)) { out.error=code==='candidate_diff_limit'?'候选差异超过 48000 字节。':'候选文件超过 16000 字节。'; out.writeLimits=writerLimits; }
      if (Object.hasOwn(writerErrors,code)) out.error=writerErrors[code];
      if (code==='candidate_stale') { delete out.retainedCandidate; delete out.validationHint; }
      if (code === 'input_too_large') out.error = '任务目标与当前快照合计超过 64 KiB。请缩短目标或减少文件；候选审查请保留指定提交。';
    }
  }
  if(j.status==='failed' && (j.executor==='explorer-app' && j.persistentThread && j.threadId ||
      j.inPlace && j.engineering && j.siwcRegistrationId)){

    const turn=j.retainedDialogue?.turns?.at(-1);
    out.recovery={tool:'team_continue',job_id:j.id,role:j.role,
      instructions:'Resume the same job with the remaining goal. Check for side effects before repeating work. These observations are partial, not a completed answer.',
      partial:turn?.preview?sanitize(turn.preview.slice(-800)):undefined,
      recent:turn?.activity?.slice(-6).map(e=>sanitize(e.text.slice(0,320)))};
  }
  // 单查旧证据时不带回新一轮的交付结论、操作建议或其他证据编号。
  if(j.archivedCheck && name==='team_status'){
    const evidence={id:out.id,role:out.role,status:out.status,turn:out.turn,verification:out.verification,recovery:out.recovery};
    return {content:[{type:'text',text:JSON.stringify(evidence)}],structuredContent:evidence};
  }
  // Bound the complete duplicated JSON response, including escaped text.
  while (Buffer.byteLength(JSON.stringify(out)) > 110_000 && out.currentAssistantMessages?.length)
    out.currentAssistantMessages.shift();
  const content = [{ type: 'text', text: JSON.stringify(out) }];
  if (out.currentAssistantMessages?.length) content.push({ type: 'text', text: specialistVoiceBoundary });
  return { content, structuredContent: out, ...(reply.isError ? { isError: true } : {}) };
}
export const taskPaneUri = 'ui://agent-team-global/task-snapshot.html';
export function isManualPaneLaunch(value) {
  if (!object(value) || Object.keys(value).some(k => k !== 'toolSummary')) return false;
  if ('toolSummary' in value && !text(value.toolSummary, 80)) fail();
  return true;
}
export function manualPaneWelcome() {
  const welcome = { view: 'welcome', message: 'No task is selected. Ask the host for a freshly authorized team_status result. This pane cannot look up jobs or display a previous conversation.' };
  return { content: [{ type: 'text', text: welcome.message }], structuredContent: welcome };
}
export function paneTools(enabled) {
  return tools.map(t => enabled && t.name === 'team_status' ? { ...t,
      description: t.description + ' Empty manual pane launch shows static welcome only; task results still require job_id and a fresh signed stamp.',
      inputSchema: { ...t.inputSchema, required: [] },
    _meta: {
      ui: { resourceUri: taskPaneUri, visibility: ['model'] },
      'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: '任务结果' }] },
    },
  } : t);
}
export function withTaskSnapshot(result, goal) {
  const j = result.structuredContent;
  const snapshot = { ...j, capturedAt: new Date().toISOString(),
    ...(typeof goal === 'string' ? { goal: assistantText(Array.from(goal).slice(0, 1000).join('')),
      ...(Array.from(goal).length > 1000 ? { goalTruncated: true } : {}) } : {}),
    ...(j.currentAssistantMessages ? { currentAssistantMessages: [...j.currentAssistantMessages] } : {}) };
  for (const key of ['goal', 'error']) if (typeof snapshot[key] === 'string') {
    const points = Array.from(snapshot[key]);
    const marker = '\n[… truncated …]';
    while (Buffer.byteLength(JSON.stringify(points.join('') + marker)) > 2400) points.pop();
    if (points.length < Array.from(snapshot[key]).length) {
      snapshot[key] = points.join('') + marker;
      snapshot[key === 'goal' ? 'goalTruncated' : 'truncated'] = true;
    }
  }
  const bytes = () => Buffer.byteLength(JSON.stringify(snapshot));
  while (bytes() > 8000 && snapshot.currentAssistantMessages?.length > 1) {
    snapshot.currentAssistantMessages.shift();
    snapshot.truncated = true;
  }
  if (bytes() > 8000 && snapshot.currentAssistantMessages?.length === 1) {
    snapshot.truncated = true;
    const points = Array.from(snapshot.currentAssistantMessages[0]);
    const marker = '\n[… truncated; bounded task snapshot …]';
    let low = 0, high = points.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      snapshot.currentAssistantMessages[0] = points.slice(0, middle).join('') + marker;
      if (bytes() <= 8000) low = middle;
      else high = middle - 1;
    }
    snapshot.currentAssistantMessages[0] = points.slice(0, low).join('') + marker;
  }
  // Static resource has no identity or lookup capability; only this authorized
  // result carries data. Total snapshot duplication stays below 32 KiB.
  // Keep the ordinary text/structured result intact: unsupported UI clients
  // still receive the same useful answer, rather than a pane-only placeholder.
  return { ...result, _meta: { 'gg/taskSnapshot': snapshot } };
}
export const tools = Object.keys(toolNames).map(name => ({
  name, description: ({
    team_run: 'Dispatch an enabled role. Follow nextStep. '+writerDescription,
    team_status: 'Read job status or retrieve a prior check by evidence_id.',
    team_continue: 'Continue this job and role. For active correction send text only with amend=true.',
  })[name],
  inputSchema: { type: 'object', additionalProperties: false,
    required: name === 'team_status' ? ['job_id'] : name === 'team_run' ? ['title','goal','role'] : ['job_id','role'],
    properties: {
      ...(name === 'team_status' ? {evidence_id:{type:'string',maxLength:36}} : {}),
      ...(name === 'team_continue' ? { delivery:resumeDeliverySchema, amend: { type: 'boolean' }, verify_files: verifyFilesSchema, retry_review: retryReviewSchema } : {}),
      ...(name !== 'team_status' ? { replace_files:{type:'array',items:{type:'string'},description:'Optional explicit restriction on existing files in direct mode. Omit for discovery.'}, goal: { type: 'string', minLength: 1, maxLength: 16000 }, role: { type: 'string', enum: roleIds }, auto_route: { type: 'boolean' }, candidate: reviewTargetSchema, files: { type: 'array', description: 'Optional workspace paths. Hints for investigation/direct, exact scope for Git candidates. Observer: images/PDFs.', items: { type: 'string', maxLength: 1024 } } } : {}),
      ...(name === 'team_run' ? { delivery: deliverySchema, implementation: {const:true,description:'Designer: implement UI changes.'}, title: { type: 'string', maxLength: 80 } } : { job_id: { type: 'string', maxLength: 36 } }),
      stamp: { type: 'string', maxLength: 32768 },
    } },
}));
