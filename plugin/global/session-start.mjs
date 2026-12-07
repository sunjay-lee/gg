import { probeEvent } from './lifecycle-probe.mjs';
import { readConfig } from './runtime.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { availableDispatchRoles, rememberPendingTeamSessionStart } from '../../backend/pending-team-config.mjs';

// Trusted host hook only; stdin is not cryptographic proof of host provenance.
// Enrollment grants configuration access only, never history/dispatch authority.
const message = 'MAIN orchestrator only, not a delegated subagent: at the first opportunity in this conversation, before dispatching work, open the intended workspace server’s declared team_history tool, with for_planning=true to bind the selected roster before making a plan, even when there are zero tasks. Use its exact current declaration; if unavailable or ambiguous, report the limitation rather than guessing. Do not supply a job, parent, or conversation identifier. If already opened for this conversation, do not needlessly duplicate that first open; refresh after completing requested work and related follow-ups. This reminder is not an on-enter UI mechanism, does not itself open a panel, and grants no permissions.';

try {
  const [flag, path, ...extra] = process.argv.slice(2);
  if (flag !== '--config' || !path || extra.length) throw Error();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw Error();
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!['SessionStart', 'PreInvocation'].includes(input?.hookEventName) ||
      typeof input.conversationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.conversationId) ||
      (input.workspacePaths !== undefined && !Array.isArray(input.workspacePaths))) throw Error();
  const config = readConfig(path);
  probeEvent(config.stateDir,input.hookEventName,{conversation:input.conversationId,metadata:input});
  if (config.experimentalTeamHistory !== true) throw Error();
  // Official SessionStart means NEW, before first invocation; it does not say
  // main versus delegated child. Never invent a main:true field or use text.
  // Snapshot CURRENT pending generation only. No claim, close, binding, or grant
  // occurs here; only a later independently signed team_run can consume it.
  const starting = input.hookEventName === 'SessionStart';
  if (starting) rememberPendingTeamSessionStart(config, input);
  // 账号版的编排指令属于所选主代理。SessionStart 只登记当前对话，绝不写入模型上下文。
  if (config.pluginAccount === true) process.exit(0);
  if (input.workspacePaths?.length !== 1 || !config.projects.includes(input.workspacePaths[0])) throw Error();
  let instruction = message;
  if (!starting) {
    const root = input.workspacePaths[0];
    const key = createHash('sha256').update(JSON.stringify([root, input.conversationId])).digest('hex');
    const cache = join(config.stateDir, key + '.role-context');
    try {
      const roles = availableDispatchRoles(config, root, input.conversationId);
      instruction = 'MAIN orchestrator only. Current complete specialist roster for NEW tasks: ' +
        (roles.join(', ') || 'none') + '. This replaces every earlier roster. On the first planning turn call team_history with for_planning=true to confirm this roster before assigning or proceeding solo. Plan only with listed roles; never probe omitted roles. When empty, handle work yourself.';
    } catch {
      instruction = 'MAIN orchestrator only. Current specialist roster unavailable. Read signed team_history before delegating; if unavailable work without delegation.';
    }
    let previous;
    try { previous = readFileSync(cache, 'utf8'); } catch {}
    if (input.invocationNum !== 0 && instruction === previous) process.exit(0);
    try {
      const temp = cache + '.' + randomUUID();
      writeFileSync(temp, instruction, { mode: 0o600, flag: 'wx' });
      renameSync(temp, cache);
    } catch {} // 缓存仅用于减少重复消息，写入失败仍须向模型传递名单。
  }
  process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: instruction } }] }) + '\n');
} catch {
  // Invalid, unscoped, or disabled launches are deliberately silent no-ops.
}
