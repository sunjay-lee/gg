import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { load, fixedArgs, workspaceReason, tool } from './runtime.mjs';
import { issueDispatch } from './backend/dispatch-binding.mjs';
import { routeBoundDispatch } from './backend/route-bound-dispatch.mjs';

const directory = process.env.GLOBAL_DISPATCH_STATE;
let config;
try { config = load(directory); } catch {}
if (process.argv[2] === 'hook') {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 65536) { text = ''; break; }
  }
  let result = { decision: 'allow' };
  try {
    const i = JSON.parse(text);
    if (i.hookEventName !== 'PreToolUse' || i.toolCall?.name !== tool) result = { decision: 'allow' };
    else {
      result = { decision: 'deny', reason: 'Synthetic dispatch rejected' };
      const reason = workspaceReason(config, i.workspacePaths);
      if (reason) { result.reason = reason; throw Error(); }
      result.reason = 'arguments_invalid';
      const args = fixedArgs(i.toolCall.args);
      result.reason = 'signature_failed';
      const stamp = issueDispatch(config, { workspacePaths: i.workspacePaths, toolName: tool, args });
      result = { decision: 'allow', overwrite: { stamp } };
    }
  } catch {}
  process.stdout.write(JSON.stringify(result));
} else if (process.argv[2] === 'mcp') {
  const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  async function transport(root, request) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./plugin/mcp/server.mjs', import.meta.url))], {
      cwd: root, env: { PATH: '/usr/bin:/bin', HOME: directory, AGENT_TEAM_PROJECT_ROOT: root,
        AGENT_TEAM_STATE_DIR: join(directory, 'server-state'), CODEX_BIN: '/bin/false' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stderr.resume();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(Error('Timeout')); }, 5000);
      const finish = (err, value) => { clearTimeout(timer); child.stdin.end(); err ? reject(err) : resolve(value); };
      child.once('error', () => finish(Error('Transport failed')));
      child.once('exit', () => { clearTimeout(timer); reject(Error('Transport exited')); });
      createInterface({ input: child.stdout }).once('line', line => {
        try { finish(null, JSON.parse(line).result); } catch { finish(Error('Transport protocol')); }
      });
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: request }) + '\n');
    });
  }
  for await (const line of createInterface({ input: process.stdin })) {
    let m;
    try {
      m = JSON.parse(line);
      if (m.id === undefined) continue;
      let result;
      if (m.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'agent-team-global-dispatch', version: '0.1.0' } };
      else if (m.method === 'tools/list') result = { tools: [{ name: 'team_run', description: 'Synthetic native Explorer dispatch report; does not execute a subagent.',
        inputSchema: { type: 'object', additionalProperties: false,
          properties: { stamp: { type: 'string', description: 'Private hook-injected proof; omit when calling.' } } } }] };
      else if (m.method === 'tools/call') {
        if (m.params?.name !== 'team_run') throw Error();
        if (!config) throw Error('configuration_unavailable');
        const args = fixedArgs(m.params.arguments, true);
        result = await routeBoundDispatch(config, { toolName: tool, args }, transport);
        if (result?.structuredContent?.dispatch === 'host_required') {
          const d = result.structuredContent;
          d.instructions = `Explicitly invoke gg-explorer-flash, reading only ${join(d.project, 'README.md')} for this synthetic task. This is a role instruction, not an OS-enforced sandbox. Do not log the project code. No sub-session has been executed.`;
          result.content = [{ type: 'text', text: JSON.stringify(d) }];
        }
      } else throw Error();
      send({ id: m.id, result });
    } catch (e) { if (m?.id !== undefined) send({ id: m.id, error: { code: -32603,
      message: ['arguments_invalid', 'configuration_unavailable'].includes(e.message) ? e.message : 'dispatch_proof_or_transport_failed' } }); }
  }
} else process.exitCode = 2;
