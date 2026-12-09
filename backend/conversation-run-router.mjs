import {hostEnvironment} from './host-command.mjs';
import { workspaceCapabilities } from './workspace-policy.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consumeConversationDispatch } from './conversation-dispatch.mjs';
import { consumeConversationToolDispatch } from './conversation-tool-dispatch.mjs';
import { supportsBackgroundWait } from '../plugin/mcp/roles.mjs';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { collectTeamHistory } from './team-history.mjs';
import { readModelCatalog } from '../plugin/global/model-catalog.mjs';
import { availableDispatchRoles, createPendingTeamFirstDispatchGate } from './pending-team-config.mjs';

const server = fileURLToPath(new URL('../plugin/mcp/server.mjs', import.meta.url));
const failure = () => new Error('Conversation dispatch unavailable');
export const defaultConversationLimit = 4;
export const defaultPendingLimit = 4;

export class TeamCapacityError extends Error {
  constructor(dispatch, message) {
    super(message);
    this.dispatch = dispatch;
  }
}
function privateDirectory(path) {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw failure();
  const s = lstatSync(path);
  if (!s.isDirectory() || (s.mode & 0o077) || (process.getuid && s.uid !== process.getuid())) throw failure();
}

// Local trusted-host adapter, not an MCP server or model-facing tool registry.
// Context must come from the host; envelope routing hints alone confer no rights.
export function createConversationRunRouter({
  dispatchConfig, stateDir, codexBin, allowedCodexBins, codexHome, siwcStateDir, appServerBin, model, modelPolicy = 'pinned',
  maxChildren = defaultConversationLimit, maxPending = defaultPendingLimit, timeoutMs = 10_000, waitMs = 0,
}) {
  privateDirectory(stateDir);
  if (siwcStateDir !== undefined) privateDirectory(siwcStateDir);
  if (!['pinned', 'account-catalog'].includes(modelPolicy) || (siwcStateDir === undefined && modelPolicy === 'account-catalog' && (!codexHome || !model))) throw failure();
  if (codexHome !== undefined) {
    privateDirectory(codexHome);
    if (typeof model !== 'string' || !model.trim()) throw failure();
  }
  if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 128 || /[\r\n\0]/.test(model))) throw failure();
  if ((siwcStateDir === undefined && (!isAbsolute(codexBin) || realpathSync(codexBin) !== codexBin ||
      !allowedCodexBins?.includes(codexBin) || !lstatSync(codexBin).isFile())) ||
      !Number.isInteger(maxChildren) || maxChildren < 1 || maxChildren > 32 ||
      !Number.isInteger(maxPending) || maxPending < 1 || maxPending > 32 ||
       !Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 60_000 ||
       !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 15_000) throw failure();
  // Snapshot host configuration; subsequent caller mutations cannot widen trust.
  const config = { ...dispatchConfig, key: Buffer.from(dispatchConfig.key), roots: [...dispatchConfig.roots],
    ...(dispatchConfig.toolNames ? { toolNames: { ...dispatchConfig.toolNames } } : {}) };
  const children = new Map();
  const pendingTeamGate = createPendingTeamFirstDispatchGate({
    stateDir, key: config.key, currentWorkspace:config.currentWorkspace, projects: config.roots, model, modelPolicy,
  });
  const sleepers = new Set();
  let closed = false;
  let allocations = Promise.resolve();
  // 分配和回收串行，实际工具调用并行。持有引用覆盖子请求之间的空隙。
  function acquire(root, conversationId, key) {
    const allocation = allocations.then(async () => {
      if (closed) throw failure();
      let entry = children.get(key);
      if (!entry && children.size >= maxChildren) {
        for (const candidate of children.values()) {
          if (candidate.users || !(await candidate.idle())) continue;
          await candidate.stop();
          break;
        }
        if (closed) throw failure();
        if (children.size >= maxChildren) throw new TeamCapacityError('conversation_capacity',
          `团队当前可用的 ${maxChildren} 个对话进程均在使用，请稍后重试。`);
      }
      entry ??= launch(root, conversationId, key);
      children.delete(key);
      children.set(key, entry);
      entry.users++;
      return entry;
    });
    allocations = allocation.catch(() => {});
    return allocation;
  }
  function launch(root, conversationId, key) {
    const dir = join(stateDir, key);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    privateDirectory(dir);
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    privateDirectory(home);
    const child = spawn(process.execPath, [server], {
      cwd: root, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      // No inherited NODE_OPTIONS, agent config, background socket, or Codex home.
       env: { PATH: '/usr/bin:/bin', HOME: home,
         ...(siwcStateDir !== undefined ? { AGENT_TEAM_SIWC_STATE_DIR: siwcStateDir, ...(appServerBin ? {GG_APP_SERVER_BIN:appServerBin} : {}), ...(config.toolNames?.team_explorer_wait ? {AGENT_TEAM_EXPLORER_APP:"1",GG_HOST_COMMANDS:"1",GG_HOST_ENV:JSON.stringify(hostEnvironment())} : {}) }
           : { CODEX_HOME: codexHome ?? home, CODEX_BIN: codexBin }),
         ...(model !== undefined ? { AGENT_TEAM_CODEX_MODEL: model } : {}),
          AGENT_TEAM_PROJECT_ROOT: root, ...(config.currentWorkspace ? {GG_CURRENT_WORKSPACE:"1"} : {}),
         ...(config.toolNames?.team_history ? { AGENT_TEAM_HISTORY_READER: '1' } : {}),
        AGENT_TEAM_CONVERSATION_ID: conversationId, AGENT_TEAM_STATE_DIR: stateDir },
    });
    const pending = new Map();
    let next = 0, buffer = '', dead = false, stopping;
    let exited;
    const exit = new Promise(resolve => { exited = resolve; });
    const rejectAll = () => {
      dead = true;
      for (const p of pending.values()) { clearTimeout(p.timer); p.cleanup?.(); p.reject(failure()); }
      pending.clear();
    };
    const kill = signal => { if (child.pid) { try { process.kill(-child.pid, signal); } catch {} } };
    function stop() {
      if (stopping) return stopping;
      rejectAll();
      kill('SIGTERM');
      stopping = new Promise(resolve => setTimeout(resolve, 150)).then(async () => {
        kill('SIGKILL');
        await exit;
        if (children.get(key) === entry) children.delete(key);
      });
      return stopping;
    }
    child.on('error', () => { rejectAll(); exited(); void stop(); });
    child.on('exit', () => { rejectAll(); exited(); void stop(); });
    child.stdin.on('error', () => { void stop(); });
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 1_048_576) { void stop(); return; }
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        try {
          const message = JSON.parse(line);
          const p = pending.get(message.id);
          if (!p) continue;
          pending.delete(message.id); clearTimeout(p.timer); p.cleanup?.();
          if (message.error || !message.result || (message.result.isError && !['files_not_found', 'observer_media_required', 'candidate_unavailable'].includes(message.result.structuredContent?.dispatch))) p.reject(failure());
          else p.resolve(message.result);
        } catch { void stop(); return; }
      }
    });
    const entry = {
      stop,
      users: 0,
      async idle() {
        if (dead || pending.size) return false;
        const reply = await entry.call('gg/worker-idle', {});
        return reply.idle === true;
      },
      call(tool, args, signal) {
        signal?.throwIfAborted();
        const waits = [...pending.values()].filter(p => p.wait).length;
        const wait = tool === 'team_explorer_wait';
        if (dead) return Promise.reject(failure());
        const used = wait ? waits : pending.size - waits;
        const limit = maxPending + (tool === 'team_explorer_cancel' ? 1 : 0);
        if (used >= limit) return Promise.reject(new TeamCapacityError('request_capacity',
          wait ? '当前对话的后台等待请求已满，请等待已有回执。' : '当前对话的工具请求正在处理中，请稍后重试。'));
        return new Promise((resolve, reject) => {
          const id = ++next;
          const timer = wait ? undefined : setTimeout(() => {
            if (tool === 'gg/worker-idle') { pending.delete(id); resolve({ idle: false }); }
            else void stop();
          }, timeoutMs);
          const detach = () => {
            pending.delete(id);
            child.stdin.write(JSON.stringify({jsonrpc:'2.0', method:'notifications/cancelled', params:{requestId:id}}) + '\n');
            reject(signal.reason);
          };
          signal?.addEventListener('abort', detach, {once:true});
          pending.set(id, { resolve, reject, timer, wait, cleanup: signal && (() => signal.removeEventListener('abort', detach)) });
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: tool === 'gg/worker-idle' ? tool : 'tools/call',
            params: { name: tool, arguments: args } }) + '\n');
        });
      },
    };
    return entry;
  }
  return Object.freeze({
    async dispatch(context, { onHistoryReader, signal } = {}) {
      let entry;
      try {
        if (closed || Buffer.byteLength(JSON.stringify(context)) > 65_536) throw failure();
        const verified = config.toolNames ? consumeConversationToolDispatch(config, context)
          : { ...consumeConversationDispatch(config, context), tool: 'team_run' };
        // The first signed planning or dispatch action binds the staged configuration.
        // Ordinary history/status/continue never burn eligibility. This grants no tool,
        // workspace or main-role authority.
        let planningFailed = false;
        try {
          pendingTeamGate.accept({ root: verified.root, conversationId: verified.conversationId,
            tool: verified.tool, forPlanning: verified.args.for_planning });
        } catch (error) {
          if (verified.tool !== 'team_history') throw error;
          planningFailed = true;
        }
         if (siwcStateDir === undefined && model !== undefined && verified.tool === 'team_run') {
          const scope = createHash('sha256').update('agent-team/conversation/v1\0').update(verified.conversationId).digest('hex');
          const selected = presetStore(verified.root, stateDir, scope).binding(verified.args.role);
          // A named preset must not silently replace the launcher's exact model.
          if (selected.provider === 'codex') {
            if (modelPolicy === 'account-catalog') {
              const catalog = await readModelCatalog({ codexBin, codexHome, root: verified.root });
              if (catalog.status !== 'ready' || !catalog.models.some(m => m.selectable && m.id === (selected.model ?? model))) throw failure();
              if (JSON.stringify(presetStore(verified.root, stateDir, scope).binding(verified.args.role)) !== JSON.stringify(selected)) throw failure();
            } else if (selected.model !== null && selected.model !== model) throw failure();
          }
        }
        const key = createHash('sha256').update(JSON.stringify([verified.root, verified.conversationId])).digest('hex');
        entry = await acquire(verified.root, verified.conversationId, key);
        // One verified semantic action. Subsequent reads are a lexical capability
        // over this exact project/conversation and the job returned by that action, never
        // caller-supplied identity or a newly minted host signature.
        if (verified.tool === 'team_history') {
          const readFrom = async owner => {
            const reply = await collectTeamHistory((tool, args) => owner.call(tool, args),{summary:typeof onHistoryReader==='function'});
            if (config.currentWorkspace) reply.workspaceCapabilities = workspaceCapabilities(verified.root);
            return reply;
          };
          const reply = await readFrom(entry);
          if (typeof onHistoryReader === 'function') await onHistoryReader(async () => {
            const owner = await acquire(verified.root, verified.conversationId, key);
            try { return await readFrom(owner); } finally { owner.users--; }
          });
          let dispatchRoles = null;
          try {
            if (!planningFailed) dispatchRoles = availableDispatchRoles({ stateDir, key: config.key, currentWorkspace:config.currentWorkspace, projects: config.roots, model },
              verified.root, verified.conversationId);
          } catch {} // 名单读取失败不能遮蔽已获准查看的任务历史。
          return { ...reply, dispatchRoles };
        }
        let reply = await entry.call(verified.tool, verified.args, verified.tool === 'team_explorer_wait' ? signal : undefined);
        if ((config.toolNames?.team_explorer_wait && supportsBackgroundWait(reply.structuredContent)) || reply.structuredContent?.executor === 'explorer-app' || reply.structuredContent?.updateDelivery || !config.toolNames || !waitMs || ['job_capacity', 'scope_expansion_denied', 'host_required', 'update_deferred', 'role_disabled', 'configuration_required', 'files_not_found', 'observer_media_required', 'candidate_unavailable'].includes(reply.structuredContent?.dispatch)) return reply;
        const id = verified.tool === 'team_status' ? verified.args.job_id : reply.structuredContent?.id;
        if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw failure();
        const deadline = Date.now() + waitMs;
        while (!closed && reply.structuredContent?.status === 'running' && Date.now() < deadline) {
          await new Promise(resolve => {
            const wake = () => { clearTimeout(timer); sleepers.delete(wake); resolve(); };
            const timer = setTimeout(wake, Math.min(200, deadline - Date.now()));
            sleepers.add(wake);
          });
          if (closed) throw failure();
          reply = await entry.call('team_status', { job_id: id });
        }
        if (closed) throw failure();
        if (reply.structuredContent?.status === 'running') {
          reply = { ...reply, structuredContent: { ...reply.structuredContent,
            waitTimedOut: true, nextAction: 'Still running after bounded wait. Results are not automatically pushed. Request team_status with this job_id and fresh host authorization to retrieve the result.' } };
        }
        return reply;
      } catch (error) {
        if (error instanceof TeamCapacityError) throw error;
        throw failure();
      } finally { if (entry) entry.users--; }
    },
    async close() {
      closed = true;
      for (const wake of [...sleepers]) wake();
      await Promise.all([...children.values()].map(entry => entry.stop()));
    },
  });
}
