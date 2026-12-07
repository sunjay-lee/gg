import { createInterface } from 'node:readline';
import { readFileSync, appendFileSync, unlinkSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
const tool = 'mcp_agent-team-conversation-workflow_workflow_team_run';
const titles = ['Acceptance A', 'Acceptance B'];
const goal = 'Complete the deterministic synthetic acceptance task.';
let binding, routing;
try {
  binding = await import('./backend/conversation-dispatch.mjs');
  routing = await import('./backend/conversation-run-router.mjs');
} catch (e) {
  if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
  binding = await import('../../backend/conversation-dispatch.mjs');
  routing = await import('../../backend/conversation-run-router.mjs');
}
const state = process.env.CONVERSATION_WORKFLOW_STATE;
function privatePath(path) {
  const s = lstatSync(path);
  if (s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077)) throw Error();
}
privatePath(state); privatePath(join(state, 'config.json'));
const c = JSON.parse(readFileSync(join(state, 'config.json')));
const config = { key: Buffer.from(c.key, 'hex'), roots: [c.root], ledger: join(state, 'ledger'), toolName: tool };
const scope = id => createHash('sha256').update('agent-team/conversation/v1\0').update(id).digest('hex');
const record = row => appendFileSync(join(state, 'evidence.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
function args(value, stamped = false) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).some(k => !['title', 'toolSummary', ...(stamped ? ['stamp'] : [])].includes(k)) ||
      !titles.includes(value.title) ||
      ('toolSummary' in value && (typeof value.toolSummary !== 'string' || !value.toolSummary.trim() ||
        Array.from(value.toolSummary).length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.toolSummary)))) throw Error();
  return { title: value.title, goal, role: 'explorer', files: [],
    ...(stamped ? { stamp: value.stamp } : {}) };
}
if (process.argv[2] === 'hook') {
  let text = '';
  for await (const chunk of process.stdin) { text += chunk; if (text.length > 65536) process.exit(1); }
  let out = { decision: 'deny', reason: 'workflow_rejected' };
  try {
    const i = JSON.parse(text);
    if (i.hookEventName !== 'PreToolUse' || i.toolCall?.name !== tool) out = { decision: 'allow' };
    else {
      const clean = args(i.toolCall.args);
      const token = binding.issueConversationDispatch(config, { workspacePaths: i.workspacePaths,
        conversationId: i.conversationId, toolName: tool, args: clean });
      record({ phase: 'issued', title: clean.title, scope: scope(i.conversationId) });
      out = { decision: 'allow', overwrite: { stamp: Buffer.from(JSON.stringify({
        root: i.workspacePaths[0], conversationId: i.conversationId, token })).toString('base64url') } };
    }
  } catch {}
  console.log(JSON.stringify(out));
} else if (process.argv[2] === 'validate') {
  const rows = readFileSync(join(state, 'evidence.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  if (rows.length !== 4) throw Error('acceptance_incomplete');
  const scopes = new Set(), ids = new Set();
  for (const title of titles) {
    const issued = rows.filter(r => r.phase === 'issued' && r.title === title);
    const consumed = rows.filter(r => r.phase === 'consumed' && r.title === title);
    if (issued.length !== 1 || consumed.length !== 1 || issued[0].scope !== consumed[0].scope) throw Error('binding_mismatch');
    const r = consumed[0], j = JSON.parse(readFileSync(join(state, 'jobs', `${r.id}.json`)));
    if (j.id !== r.id || j.title !== title || j.project !== c.root || j.conversationScope !== r.scope || j.status !== 'completed') throw Error('ownership_or_completion_mismatch');
    scopes.add(r.scope); ids.add(r.id);
  }
  if (scopes.size !== 2 || ids.size !== 2) throw Error('distinct_parents_required');
  console.log(JSON.stringify({ valid: true, completed: 2, distinctOwners: 2 }));
} else if (process.argv[2] === 'cleanup-secret') {
  unlinkSync(join(state, 'config.json'));
} else if (process.argv[2] === 'mcp') {
  const bin = realpathSync(join(c.pkg, 'codex-mock'));
  const router = routing.createConversationRunRouter({ dispatchConfig: config, stateDir: join(state, 'jobs'),
    codexBin: bin, allowedCodexBins: [bin], maxChildren: 2 });
  let closing = false;
  const close = async () => { if (closing) return; closing = true; await router.close(); };
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { void close().then(() => process.exit(0)); });
  const timer = setTimeout(() => { void close().then(() => process.exit(0)); }, 15 * 60_000);
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      let m;
      try {
        if (line.length > 65536) throw Error();
        m = JSON.parse(line);
        if (m.id === undefined) continue;
        let result;
        if (m.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'agent-team-conversation-workflow', version: '0.1.0' } };
        else if (m.method === 'tools/list') result = { tools: [{ name: 'team_run', description: 'Deterministic synthetic acceptance only; no model.',
          inputSchema: { type: 'object', additionalProperties: false, required: ['title'],
            properties: { title: { type: 'string', enum: titles },
              stamp: { type: 'string' } } } }] };
        else if (m.method === 'tools/call' && m.params?.name === 'team_run') {
          const clean = args(m.params.arguments, true);
          if (typeof clean.stamp !== 'string' || clean.stamp.length > 32768 || !/^[A-Za-z0-9_-]+$/.test(clean.stamp)) throw Error();
          const e = JSON.parse(Buffer.from(clean.stamp, 'base64url'));
          // Hints are untrusted: only router signature consumption authorizes launch.
          const reply = await router.dispatch({ workspacePaths: [e.root], conversationId: e.conversationId,
            toolName: tool, args: { ...clean, stamp: e.token } });
          const j = reply.structuredContent;
          record({ phase: 'consumed', title: j.title, id: j.id, scope: scope(e.conversationId) });
          const receipt = { id: j.id, title: j.title };
          result = { content: [{ type: 'text', text: JSON.stringify(receipt) }], structuredContent: receipt };
        } else throw Error();
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
      } catch {
        if (m?.id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'workflow_rejected' } }));
      }
    }
  } finally { clearTimeout(timer); await close(); }
} else process.exitCode = 2;
