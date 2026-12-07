import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { stage } from '../verification/global-dispatch/stage.mjs';
import { fixedArgs } from '../verification/global-dispatch/runtime.mjs';

test('display metadata is optional at adapter ingress and never business data', () => {
  const summary = 'Private human display text';
  assert.deepEqual(fixedArgs({ toolSummary: summary }), fixedArgs({}));
  assert.deepEqual(fixedArgs({ toolSummary: summary, stamp: 'proof' }, true),
    fixedArgs({ stamp: 'proof' }, true));
  for (const toolSummary of ['', ' ', 'x'.repeat(81), '\ntext', 1, null]) {
    assert.throws(() => fixedArgs({ toolSummary }), /arguments_invalid/);
  }
  for (const extra of ['goal', 'role', 'files', 'root', 'other']) {
    assert.throws(() => fixedArgs({ toolSummary: summary, [extra]: 'untrusted' }), /arguments_invalid/);
    assert.throws(() => fixedArgs({ stamp: 'proof', [extra]: 'untrusted' }, true), /arguments_invalid/);
  }
});

test('staged private package: hook/stdin and MCP A/B simulation, not native execution', () => {
  const s = stage();
  const json = p => JSON.parse(readFileSync(join(s.package, p)));
  const manifest = json('plugin.json');
  assert.equal(manifest.name, 'agent-team-global-dispatch');
  assert.match(readFileSync(join(s.package, 'rules/synthetic-dispatch.md'), 'utf8'),
    /^---\ntrigger: manual\n---\n/);
  assert.deepEqual(readdirSync(join(s.package, 'agents')), ['gg-explorer-flash.md']);
  assert.equal(readFileSync(join(s.package, 'agents/gg-explorer-flash.md'), 'utf8'),
    readFileSync(new URL('../plugin/agents/gg-explorer-flash.md', import.meta.url), 'utf8'));
  const cfg = json('mcp_config.json');
  assert.deepEqual(Object.keys(cfg.mcpServers), ['dispatch']);
  const server = cfg.mcpServers.dispatch;
  assert.deepEqual(server.tools, { team_run: { eager: true } });
  const h = json('hooks.json')[manifest.name].PreToolUse;
  assert.equal(h.length, 1);
  assert.equal(h[0].matcher, '^' + s.tool + '$');
  assert.ok(!readdirSync(s.package).includes('private'));
  for (const p of ['private', 'private/config.json', 'private/ledger']) assert.equal(statSync(join(s.base, p)).mode & 0o077, 0);
  const codes = s.projects.map(p => readFileSync(join(p, 'README.md'), 'utf8'));
  assert.notEqual(...codes);
  const args = {};
  function hook(root, a = args, context = {}) {
    const r = spawnSync('/bin/sh', ['-c', h[0].hooks[0].command], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: s.tool, args: a }, workspacePaths: [root], ...context }),
      encoding: 'utf8',
    });
    assert.equal(r.status, 0); assert.equal(r.stderr, '');
    return JSON.parse(r.stdout);
  }
  function rpc(method, params) {
    const r = spawnSync(server.command, server.args, {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n', encoding: 'utf8', env: { ...process.env, ...server.env },
    });
    assert.equal(r.status, 0); assert.equal(r.stderr, '');
    for (const code of codes) assert.ok(!r.stdout.includes(code.trim()));
    return JSON.parse(r.stdout);
  }
  assert.deepEqual(rpc('tools/list').result.tools.map(t => t.name), ['team_run']);
  const schema = rpc('tools/list').result.tools[0].inputSchema;
  assert.deepEqual(Object.keys(schema.properties), ['stamp']);
  assert.ok(!Object.hasOwn(schema.properties, 'toolSummary'));
  assert.ok(!(schema.required ?? []).includes('toolSummary'));
  const hostSchema = {
    ...schema,
    properties: { ...schema.properties, toolSummary: { type: 'string' } },
    required: [...(schema.required ?? []), 'toolSummary'],
  };
  assert.equal(new Set(hostSchema.required).size, hostSchema.required.length);
  assert.equal(hostSchema.required.filter(name => name === 'toolSummary').length, 1);
  assert.equal(hook('/tmp').decision, 'deny');
  assert.equal(hook('/tmp').reason, 'workspace_not_allowed');
  assert.equal(hook(undefined).reason, 'workspace_not_allowed');
  assert.equal(hook(undefined, {}, { workspacePaths: [] }).reason, 'workspace_missing_or_ambiguous');
  assert.deepEqual(hook(undefined, {}, { hookEventName: undefined }), { decision: 'allow' });
  assert.deepEqual(hook(undefined, {}, { toolCall: { name: 'native_tool' } }), { decision: 'allow' });
  assert.equal(hook(s.projects[0], { files: ['README.md'] }).reason, 'arguments_invalid');
  assert.equal(hook(s.projects[0], { ...args, role: 'reviewer' }).decision, 'deny');
  assert.ok(rpc('tools/call', { name: 'team_run', arguments: args }).error);
  for (const root of s.projects) {
    const toolSummary = 'Private acceptance display metadata';
    const signed = { ...args, ...hook(root, { toolSummary }).overwrite };
    assert.deepEqual(Object.keys(signed), ['stamp']);
    assert.ok(!JSON.stringify(JSON.parse(Buffer.from(signed.stamp.split('.')[0], 'base64url'))).includes(toolSummary));
    assert.ok(rpc('tools/call', { name: 'team_run', arguments: { ...signed, stamp: signed.stamp + 'x' } }).error);
    assert.equal(rpc('tools/call', { name: 'team_run', arguments: { ...signed, goal: 'bad' } }).error.message, 'arguments_invalid');
    const result = rpc('tools/call', { name: 'team_run',
      arguments: root === s.projects[0] ? { ...signed, toolSummary } : signed }).result;
    assert.ok(!JSON.stringify(result).includes(toolSummary));
    assert.equal(result.structuredContent.project, root);
    assert.equal(result.structuredContent.started, false);
    assert.equal(result.structuredContent.dispatch, 'host_required');
    assert.equal(result.structuredContent.agent, 'gg-explorer-flash');
    assert.ok(rpc('tools/call', { name: 'team_run', arguments: signed }).error);
  }
  assert.deepEqual(readdirSync(join(s.base, 'private/server-state')), ['presets']);
  assert.equal(readdirSync(join(s.base, 'private/ledger')).length, 2);
  for (const filename of readdirSync(join(s.base, 'private/ledger'))) {
    assert.equal(readFileSync(join(s.base, 'private/ledger', filename), 'utf8'), 'consumed\n');
  }
});
