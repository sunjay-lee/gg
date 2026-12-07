import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load, fixedArgs, tool, record, validateEvidence } from './runtime.mjs';

// Relative lookup supports both repository execution and the self-contained stage.
let binding;
try { binding = await import('./backend/conversation-dispatch.mjs'); }
catch (e) {
  if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
  binding = await import('../../backend/conversation-dispatch.mjs');
}
let config;
try { config = load(process.env.CONVERSATION_CHECK_STATE); } catch {}
if (process.argv[2] === 'hook') {
  let text = '', oversized = false;
  for await (const chunk of process.stdin) {
    if (text.length + chunk.length > 65536) oversized = true;
    if (!oversized) text += chunk;
  }
  let result = { decision: 'deny', reason: 'conversation_check_rejected' };
  try {
    if (oversized) throw Error();
    const i = JSON.parse(text);
    if (i.hookEventName !== 'PreToolUse' || i.toolCall?.name !== tool) result = { decision: 'allow' };
    else {
      const args = fixedArgs(i.toolCall.args);
      const token = binding.issueConversationDispatch(config, {
        workspacePaths: i.workspacePaths, conversationId: i.conversationId, toolName: tool, args,
      });
      // Identity here is untrusted until scoped signature verification at consume.
      const stamp = Buffer.from(JSON.stringify({ root: i.workspacePaths[0], conversationId: i.conversationId, token })).toString('base64url');
      result = { decision: 'allow', overwrite: { stamp } };
    }
  } catch {}
  process.stdout.write(JSON.stringify(result));
} else if (process.argv[2] === 'validate') {
  if (!config) throw Error('configuration_unavailable');
  const rows = validateEvidence(readFileSync(join(config.directory, 'evidence.jsonl'), 'utf8'));
  process.stdout.write(JSON.stringify({ valid: true, count: rows.length }) + '\n');
} else if (process.argv[2] === 'mcp') {
  for await (const line of createInterface({ input: process.stdin })) {
    let m;
    try {
      m = JSON.parse(line);
      if (m.id === undefined) continue;
      let result;
      if (m.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} },
        serverInfo: { name: 'agent-team-conversation-check', version: '0.1.0' } };
      else if (m.method === 'tools/list') result = { tools: [{ name: 'team_run',
        description: 'No-content synthetic conversation binding check; no model or dispatch.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {
          stamp: { type: 'string', description: 'Private hook proof; omit when calling.' },
        } } }] };
      else if (m.method === 'tools/call' && m.params?.name === 'team_run') {
        if (!config) throw Error();
        const args = fixedArgs(m.params.arguments, true);
        if (typeof args.stamp !== 'string' || args.stamp.length > 32768 ||
            !/^[A-Za-z0-9_-]+$/.test(args.stamp)) throw Error();
        const envelope = JSON.parse(Buffer.from(args.stamp, 'base64url').toString('utf8'));
        if (Object.keys(envelope).sort().join(',') !== 'conversationId,root,token') throw Error();
        const verified = binding.consumeConversationDispatch(config, {
          workspacePaths: [envelope.root], conversationId: envelope.conversationId,
          toolName: tool, args: { ...args, stamp: envelope.token },
        });
        const report = record(config, verified);
        result = { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report };
      } else throw Error();
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
    } catch {
      if (m?.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id,
        error: { code: -32603, message: 'conversation_check_rejected' } }) + '\n');
    }
  }
} else process.exitCode = 2;
