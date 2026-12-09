import { roles as registeredRoles } from '../plugin/mcp/roles.mjs';
// Only the verified router's lexical scoped-child reader may supply these data.
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const secret = /(?:bearer\s+\S+|\b(?:api[_-]?key|password|secret|token)\s*[:=]\s*\S+|sk-[\w-]{12,}|-----BEGIN [^-]*PRIVATE KEY-----)/gi;
const bytes = value => Buffer.byteLength(JSON.stringify(value));
export async function collectTeamHistory(call,{summary=false}={}) {
  let truncated = false, losses = 0;
  function text(value, limit = 4096) {
    if (typeof value !== 'string') { truncated = true; losses++; return ''; }
    const safe = value.replace(secret, () => { truncated = true; losses++; return '[redacted]'; });
    if (bytes(safe) <= limit) return safe;
    truncated = true; losses++;
    let low = 0, high = Math.min(safe.length, limit);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (bytes(safe.slice(0, mid)) <= limit) low = mid;
      else high = mid - 1;
    }
    if (low && /[\uD800-\uDBFF]/.test(safe[low - 1])) low--;
    return safe.slice(0, low);
  }
  const panel = (await call('team_panel', {})).structuredContent;
  if (!panel || !Array.isArray(panel.jobs) || !Array.isArray(panel.presets)) throw new Error('History unavailable');
  const selected = panel.presets.find(p => p.id === panel.preset);
  if (!selected || !Array.isArray(selected.roles)) throw new Error('History unavailable');
  const roles = selected.roles.slice(0, 16).map(r => ({
    id: text(r.id, 128), label: text(r.label, 256),
    model: r.source === 'host' || r.source === 'antigravity' || r.model === null ? null : text(r.model, 256),
    ...(['host', 'codex', 'antigravity', 'disabled'].includes(r.source) ? { source: r.source } : {}),
    ...(r.source === 'codex' && ['minimal','low','medium','high','xhigh'].includes(r.binding?.effort) ? {effort:r.binding.effort} : {}),
    ...(r.source === 'antigravity' && ['inherit', 'flash', 'pro'].includes(r.binding?.tier) ? { tier: r.binding.tier } : {}),
  }));
  const bundle = { version: 1, capturedAt: new Date().toISOString(), preset: text(panel.preset, 256),
    roles, tasks: [], truncated: false };
  const seen = new Set();
  if (panel.jobs.length > 16 || selected.roles.length > 16) truncated = true;
  for (const row of panel.jobs.slice(0, 16)) {
    if (!uuid.test(row.id) || seen.has(row.id)) { truncated = true; continue; }
    seen.add(row.id);
    const job = summary ? row : (await call('team_history_status', { job_id: row.id })).structuredContent;
    if (!job || job.id !== row.id) throw new Error('History unavailable');
    // 已移除的可选角色仍可能有本对话的历史任务；缺省只影响今后派工。
    const former = registeredRoles.find(role => role.id === job.role);
    if (former && !roles.some(role => role.id === former.id)) {
      roles.push({ ...former, model: null, source: 'disabled' });
    }
    const before = losses;
    const task = { id: row.id, role: text(job.role, 128), title: text(job.title, 512),
      status: text(job.status, 64), ...(typeof job.model === 'string' ? { model: text(job.model, 256) } : {}),
      ...(job.status === 'running' && typeof job.requestedModel === 'string' ? { requestedModel: text(job.requestedModel, 256) } : {}),
      turns: [], truncated: false };
    if(summary){
      bundle.tasks.push({...task,paged:true,revision:text(job.updatedAt || '',64)});
      continue;
    }
    const d = job.retainedDialogue;
    let incomplete = !d || d.version !== 1 || !Array.isArray(d.turns);
    if (!incomplete) {
      incomplete = !!(d.truncated || d.legacyHistoryMissing || d.omittedTurns || d.turns.length > 32);
      let sequence = 0;
      for (const turn of d.turns.slice(0, 32)) {
        if (!Number.isSafeInteger(turn.sequence) || turn.sequence <= sequence ||
            turn.goal?.type !== 'goal' || typeof turn.goal.text !== 'string' ||
            turn.assistantReply?.type !== 'assistant_reply' || !Array.isArray(turn.assistantReply.items)) {
          incomplete = true; continue;
        }
        sequence = turn.sequence;
        const answers = [];
        for (const item of turn.assistantReply.items.slice(0, 64)) {
          if (typeof item.text !== 'string') { incomplete = true; continue; }
          answers.push(text(item.text, 8192));
          if (item.truncated) incomplete = true;
        }
        if (turn.goal.truncated || turn.assistantReply.truncated || turn.assistantReply.items.length > 64) incomplete = true;
        const projected = { answers,
          ...(turn.preview && turn.status !== 'completed' ? {preview:text(turn.preview,8192)} : {}),
          ...(['running', 'completed', 'failed', 'cancelled'].includes(turn.status) ? { status: turn.status } : {}) };
        const separator = '\nSupervisor update:\n', cuts = turn.goalCuts;
        if (Array.isArray(cuts) && cuts.length && cuts.length <= 64 && cuts.every(cut => Array.isArray(cut) && cut.length === 2) && cuts.every(([offset, after], i) =>
          Number.isSafeInteger(offset) && offset >= (i ? cuts[i-1][0] + separator.length : 0) &&
          turn.goal.text.startsWith(separator, offset) && Number.isSafeInteger(after) &&
          after >= (i ? cuts[i-1][1] : 0) && after <= answers.length)) {
          projected.goal = text(turn.goal.text.slice(0, cuts[0][0]), 8192);
          projected.updates = cuts.map(([offset, after], i) => ({ after,
            text: text(turn.goal.text.slice(offset + separator.length, cuts[i+1]?.[0]), 8192) }));
        } else {
          projected.goal = text(turn.goal.text, 8192);
          // 明确标记正文中保留的分隔行，让侧栏只解码缺少事件字段的旧快照。
          if (projected.goal.includes(separator)) projected.updates = [];
        }
        const phases = turn.assistantReply.items.slice(0,64).filter(item => typeof item.text === 'string')
          .map(item => ['commentary','final_answer'].includes(item.phase) ? item.phase : null);
        if (phases.some(Boolean)) projected.phases = phases;
        if (bytes(task) + bytes(projected) > 32768) { incomplete = true; break; }
        task.turns.push(projected);
      }
    }
    task.truncated = incomplete || losses !== before;
    if (bytes(bundle) + bytes(task) > 196608) { truncated = true; break; }
    bundle.tasks.push(task);
    if (task.truncated) truncated = true;
  }
  bundle.truncated = truncated;
  return { content: [], structuredContent: bundle };
}
