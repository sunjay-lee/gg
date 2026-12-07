#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { load, hook, verify } from './binding.mjs';

const mode = process.argv[2];
let config;
try { config = load(process.env.BINDING_CHECK_STATE); } catch {}
if (mode === 'hook') {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 1048576) { text = ''; break; }
  }
  let output = { decision: 'allow' };
  try { output = hook(JSON.parse(text), config); } catch {}
  process.stdout.write(JSON.stringify(output));
} else if (mode === 'mcp') {
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  for await (const line of createInterface({ input: process.stdin })) {
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.method === 'initialize') {
      send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'agent-team-binding-check', version: '0.1.0' } } });
    } else if (m.method === 'tools/list') {
      send({ id: m.id, result: { tools: [{ name: 'binding_check', description: 'Synthetic one-use workspace binding check; no project access.', inputSchema: { type: 'object', properties: { stamp: { type: 'string' } }, additionalProperties: false } }] } });
    } else if (m.method === 'tools/call') {
      const label = m.params?.name === 'binding_check' && !!config && verify(config, m.params?.arguments?.stamp);
      send({ id: m.id, result: { isError: !label, content: [{ type: 'text', text: JSON.stringify(label ? { valid: true, label } : { valid: false }) }] } });
    } else if (m.id !== undefined && m.method) {
      send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
    }
  }
} else {
  process.stderr.write('Usage: BINDING_CHECK_STATE=<private temporary directory> agent-team-binding-check hook|mcp\n');
  process.exitCode = 2;
}
