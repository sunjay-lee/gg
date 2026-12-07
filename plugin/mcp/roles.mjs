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
export const verifyFilesSchema = {
  type: 'array', maxItems: 20, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 1024 },
  description: 'Fixer follow-up only: optional read-only candidate paths. Omit for discovery. Leave files unset to keep the original write scope.'
};
export function validReplaceFiles(role, paths) {
  return ['fixer','designer'].includes(role) && Array.isArray(paths) && paths.length <= 9 &&
    new Set(paths).size === paths.length && paths.every(name =>
      typeof name === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,119}$/u.test(name));
}
export function validFixerPaths(paths) {
  return Array.isArray(paths) && paths.length <= verifyFilesSchema.maxItems &&
    new Set(paths).size === paths.length && paths.every(path => typeof path === 'string' && path.length <= 1024 &&
      !/[\\:\x00-\x1f\x7f]|secret|credential|token|password|\.pem$|\.key$/iu.test(path) &&
      path.split('/').every(part => part && !part.startsWith('.') && !['vendor', 'node_modules'].includes(part)));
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
export const evidenceFeedback = 'If an assumption or suggested command conflicts with the evidence, identify the discrepancy and its source. Ask the coordinator for the smallest missing observation that would resolve it. On follow-up, use the new evidence to confirm or revise the finding. Claim execution only when actually observed.';
export const roleGuidance = {
  designer: 'Start with the audience and the interaction goal. Respect an existing design system. Inspect visual hierarchy, typography, color, spacing, responsive layout, focus, errors, and motion. Distinguish implementation from design review. Return actionable design specifications and scoped implementation suggestions with file references. Separate observed UI from inferences.',
  fixer: 'Prepare a bounded candidate for the explicitly selected files. Honor the original baseline and incorporate independent review findings on rework.',
  observer: 'Examine supplied visual evidence. Describe what is directly visible, its location and uncertainty. Report unreadable attachments instead of guessing from a filename or prompt.',
  explorer: 'Trace the relevant implementation and documentation. Return concrete file references, observed facts, and open questions. When a linked image or PDF could change the answer, identify the exact path and visual question for the coordinator. On follow-up reconcile the returned observation with the original text.',
  oracle: 'Advise on difficult debugging and architectural decisions. Compare alternatives, constraints and failure modes, then recommend the simplest defensible option.',
  reviewer: 'Independently verify claims against the supplied evidence. Report discrepancies, boundary cases and the checks supporting your conclusion.'
};
export const nativeTiers = ['inherit', 'flash', 'pro'];
export const bindingSchema = { oneOf: [
  { type: 'object', properties: { provider: { const: 'disabled' } }, required: ['provider'], additionalProperties: false },
  { type: 'object', properties: { provider: { const: 'codex' }, model: { type: ['string', 'null'], maxLength: 128 }, effort: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$', maxLength: 32 } }, required: ['provider', 'model'], additionalProperties: false },
  { type: 'object', properties: { provider: { const: 'antigravity' }, tier: { enum: nativeTiers } }, required: ['provider', 'tier'], additionalProperties: false }
] };

export const writerLimits = {maxFiles:20,maxFileBytes:16000,maxDiffBytes:48000,trackedUtf8Only:true,canCreate:false,canDelete:false};
export const writerDescription = 'Writers: edit up to 20 existing tracked UTF-8 files, 16000 bytes/file, 48000 bytes/diff. Omit files for discovery; no create/delete.';

// 只把本地识别的失败类别带入面板，原始异常可能含路径或进程输出。
export const writerErrors = Object.freeze({
  direct_invalid:'执行计划或输入不符合普通目录文本任务的要求。',
  direct_denied:'本机用户拒绝本轮执行。',
  direct_expired:'本轮执行授权已过期。',
  direct_changed:'文件在执行期间发生变化，已停止写回。',
  direct_exists:'输出名称已存在，请选择新的文件名。',
  direct_execution_failed:'脚本执行失败，请核对命令退出状态。',
  direct_missing_output:'脚本未生成全部声明的 UTF-8 文本输出。',
  workspace_busy:'同一工作区或父子目录已有写入任务，请待其结束后重试。',
  candidate_stale: '候选已换版或已有审批决定，请读取最新状态。',
  candidate_file_missing: '指定文件不在该候选的普通文件中。',
  invalid_verification_input: '补验需要候选中的合规文本文件和有效的检查程序。',
  scope_expansion_denied: '修改目标超出原任务的可编辑范围。',
  no_changes: '未产生代码变更；仅需验证时可在原候选上补验。',
  proposal_invalid: '候选提案格式无效。',
});
