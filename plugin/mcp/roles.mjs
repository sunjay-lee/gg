// 三个历史角色是旧快照的必需键；新增角色缺省时不参与派工。
export const requiredRoleIds = ['explorer', 'reviewer', 'oracle'];
export const roles = [
  { id: 'explorer', label: 'Explorer' },
  { id: 'reviewer', label: 'Reviewer' },
  { id: 'oracle', label: 'Oracle' },
  { id: 'designer', label: 'Designer' },
  { id: 'fixer', label: 'Fixer' },
  { id: 'observer', label: 'Observer' }
];
export const roleIds = roles.map(r => r.id);
// 原生子代理的完成通知由宿主管理；这里只处理插件持有的执行实例。
export function supportsBackgroundWait(job) {
  return job?.executor === 'explorer-app' || (job?.executor === 'siwc' &&
    (job.role === 'fixer' || job.role === 'reviewer' || (job.role === 'designer' && job.implementation === true)));
}
const jobPattern = '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$';
const commitPattern = '^(?:[0-9a-f]{40}|[0-9a-f]{64})$';
export const retryReviewSchema = {
  type: 'string', pattern: commitPattern,
  description: 'Retry an unavailable independent review of this exact candidate SHA. Omit goal and attachments. For new requirements send goal instead.'
};
export function validTaskInput(args) {
  if (!('retry_review' in args)) return typeof args.goal === 'string' && !!args.goal.trim() && args.goal.length <= 16000;
  return ['fixer','designer'].includes(args.role) && typeof args.retry_review === 'string' &&
    new RegExp(commitPattern).test(args.retry_review) &&
    !['goal','amend','files','verify_files','replace_files','candidate'].some(key => key in args);
}
export const verifyFilesSchema = {
  type: 'array', maxItems: 20, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 1024 },
  description: 'Fixer follow-up only: optional read-only candidate paths. Omit for discovery. Leave files unset to keep the original write scope.'
};
export function allowedProjectPath(path) {
  return typeof path === 'string' && path.length<=4096 && !/[\\\p{Cc}]/u.test(path)
    && path.split('/').every(part=>part && (!part.startsWith('.') ||
      /^\.(?:github|gitlab|circleci|clang-format|clang-tidy|editorconfig|gitignore|dockerignore|prettierrc|eslintrc|pre-commit-config|cmake-format)(?:\.(?:json|ya?ml|js|cjs|toml))?$/i.test(part))
      && !['node_modules','vendor','__pycache__','venv'].includes(part)
      && !/^(?:.*[._-])?(?:secrets?|credentials?|tokens?|passwords?|api[_-]?key|id_(?:rsa|ed25519|ecdsa|dsa))(?:\..*)?$|\.(?:pem|key|p12|pfx|kdbx)$/i.test(part));
}
// 只读寻址和交付范围分离。隐藏工程目录可显式访问，账号、VCS 与插件私有目录除外。
export function allowedReadPath(path,directory=false){
  if(typeof path!=='string'||path.length>4096)return false;
  const parts=path.split('/');
  return parts.every((part,i)=>{
    if(allowedProjectPath(part))return true;
    if(!part.startsWith('.')||(!directory&&i===parts.length-1)||part.startsWith('..'))return false;
    return !/^\.(?:git|svn|hg|gg_team|ssh|gnupg|aws|azure|kube|config|codex|gemini|docker|npm|pki|netrc|env|venv|local|cache|secrets?|credentials?)(?:$|[._-])/i.test(part)
      && allowedProjectPath(part.slice(1));
  });
}
export function validReplaceFiles(role,paths){
  return ['fixer','designer'].includes(role)&&Array.isArray(paths)&&new Set(paths).size===paths.length&&
    paths.every(p=>allowedProjectPath(p)&&!p.includes(':'));
}
export function validFixerPaths(paths){
  return Array.isArray(paths)&&paths.length<=verifyFilesSchema.maxItems&&new Set(paths).size===paths.length&&
    paths.every(p=>allowedProjectPath(p)&&p.length<=1024&&!p.includes(':'));
}
export function validVerifyFiles(role, paths) {
  return role === 'fixer' && validFixerPaths(paths);
}
export const reviewTargetSchema = {
  type: 'object', additionalProperties: false, required: ['fixer_job_id', 'commit'],
  description: 'Reviewer: use receipt job ID and exact commit; omit files. Follow-ups retain target.',
  properties: { fixer_job_id: { type: 'string', pattern: jobPattern }, commit: { type: 'string', pattern: commitPattern } },
};
export function validReviewTarget(target) {
  return target && Object.getPrototypeOf(target) === Object.prototype &&
    Object.keys(target).sort().join() === 'commit,fixer_job_id' &&
    typeof target.fixer_job_id === 'string' && new RegExp(jobPattern).test(target.fixer_job_id) &&
    typeof target.commit === 'string' && new RegExp(commitPattern).test(target.commit);
}
export function supportsRoleProvider(role, provider) {
  if (!roleIds.includes(role)) return false;
  if (provider === 'disabled') return true;
  if (role === 'observer') return provider === 'antigravity';
  if (role === 'fixer') return provider === 'codex';
  return provider === 'antigravity' || provider === 'codex';
}
export const evidenceFeedback = 'Use relevant handoffs and check their version. If an assumption or suggested command conflicts with the evidence, identify the discrepancy and its source. Ask the coordinator for the smallest missing observation that would resolve it. On follow-up, use the new evidence to confirm or revise the finding. Separate observed results, inferences and gaps. Cite evidenceId for executed checks.';
export const roleGuidance = {
  designer: 'Start with the audience and the interaction goal. Respect an existing design system. Inspect visual hierarchy, typography, color, spacing, responsive layout, focus, errors, and motion. Distinguish implementation from design review. Return actionable design specifications and scoped implementation suggestions with file references. Separate observed UI from inferences.',
  fixer: 'Prepare a bounded candidate for the explicitly selected files. Honor the original baseline and incorporate independent review findings on rework.',
  observer: 'Examine supplied visual evidence. Describe what is directly visible, its location and uncertainty. Report unreadable attachments instead of guessing from a filename or prompt.',
  explorer: 'Trace the relevant implementation and documentation. Return concrete file references, observed facts, and open questions. When a linked image or PDF could change the answer, identify the exact path and visual question for the coordinator. On follow-up reconcile the returned observation with the original text.',
  oracle: 'Advise on difficult debugging and architectural decisions. Compare alternatives, constraints and failure modes, then recommend the simplest defensible option.',
  reviewer: 'Independently verify claims against the supplied evidence. Separate blocking defects within the user scope from optional improvements. Cite checks and remaining gaps.'
};
export const nativeTiers = ['inherit', 'flash', 'pro'];
export const bindingSchema = { oneOf: [
  { type: 'object', properties: { provider: { const: 'disabled' } }, required: ['provider'], additionalProperties: false },
  { type: 'object', properties: { provider: { const: 'codex' }, model: { type: ['string', 'null'], maxLength: 128 }, effort: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$', maxLength: 32 } }, required: ['provider', 'model'], additionalProperties: false },
  { type: 'object', properties: { provider: { const: 'antigravity' }, tier: { enum: nativeTiers } }, required: ['provider', 'tier'], additionalProperties: false }
] };

export const writerLimits = {maxFiles:20,maxFileBytes:16000,maxDiffBytes:48000,trackedUtf8Only:true,canCreate:false,canDelete:false};
export const deliverySchema={enum:['candidate','direct','draft'],description:'Omit for in-place work. Use draft for preview only, candidate for explicitly requested Git candidates.'};
export const resumeDeliverySchema={enum:['draft','direct'],description:'Ordinary folder only. Draft stays held unless the user requests delivery: then choose direct on this job.'};
export function validDelivery(args,continuing){
  const writer=args.role==='fixer'||args.role==='designer'&&(continuing||args.implementation===true);
  return writer&&!args.amend&&!('retry_review' in args)&&(continuing?resumeDeliverySchema:deliverySchema).enum.includes(args.delivery);
}
export const writerDescription = 'Fixer or implementing Designer: omit files for autonomous discovery. Use delivery=draft for draft-only requests, including ordinary folders.';

// 只把本地识别的失败类别带入面板，原始异常可能含路径或进程输出。
export const writerErrors = Object.freeze({
  direct_recovery:'写回时文件发生竞争，请检查任务 backup 目录中的原件。',
  unsafe_cache:'任务目录不可用，请检查目录身份和权限。',
  direct_cross_device:'写回暂存与目标不在同一文件系统，已停止。',
  direct_draft_missing:'原任务草稿已清除，未写回。请确认需求后重新创建草稿。',
  direct_draft_conflict:'原文件与草稿基线冲突。已保留草稿，没有覆盖用户文件。',
  direct_unverified_draft:'验证未完成或失败未解释。草稿已保存，请回原任务续问并重新验证，尚未写回。',
  direct_unverified:'最后一次修改后没有成功的验证，未交付。请在原任务验证最终改动。',
  direct_invalid:'执行计划或输入不符合普通目录文本任务的要求。',
  direct_denied:'本机用户拒绝本轮执行。',
  direct_expired:'本轮执行授权已过期。',
  direct_changed:'文件在执行期间发生变化，已停止写回。',
  direct_exists:'输出名称已存在，请选择新的文件名。',
  direct_execution_failed:'脚本执行失败，请核对命令退出状态。',
  direct_missing_output:'脚本未生成全部声明的 UTF-8 文本输出。',
  workspace_busy:'同一工作区或父子目录已有写入任务，请待其结束后重试。',
  oversized_build_input:'工程含超过 64 MiB 的单个构建输入，请检查大文件依赖。',
  engineering_rpc:'工程执行器未完成本轮调用，请核对账号、模型及 App Server 状态。',
  engineering_identity:'模型或线程身份有变化，已终止本轮。',
  candidate_stale: '候选已换版或已有审批决定，请读取最新状态。',
  candidate_file_missing: '指定文件不在该候选的普通文件中。',
  invalid_verification_input: '补验需要候选中的合规文本文件和有效的检查程序。',
  scope_expansion_denied: '修改目标超出原任务的可编辑范围。',
  no_changes: '未产生代码变更；仅需验证时可在原候选上补验。',
  proposal_invalid: '候选提案格式无效。',
});
