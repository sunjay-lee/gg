import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { stage } from '../verification/first-message-host/stage.mjs';

const fixture = '<!doctype html><html><body>synthetic fixture only</body></html>';
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'first-message-stage-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
test('stages a unique private plugin with fixture source and no hooks or eager/model tools', t => {
  const a = stage(temporary(t), { htmlSource: fixture });
  const b = stage(temporary(t), { htmlSource: fixture });
  assert.notEqual(a.name, b.name);
  assert.equal(statSync(a.plugin).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(a.plugin, 'app.html'), 'utf8'), fixture);
  assert.deepEqual(readdirSync(a.home), []);
  assert.deepEqual(readdirSync(a.plugin).sort(), ['README.md', 'app.html', 'mcp_config.json', 'plugin.json', 'server.mjs']);
  const config = JSON.parse(readFileSync(join(a.plugin, 'mcp_config.json')));
  assert.deepEqual(config.mcpServers.probe, { command: process.execPath, args: [join(a.plugin, 'server.mjs')] });
  assert.match(a.validationCommand, /HOME=.*plugin validate .* --strict$/);
  assert.match(a.hook, /omitted/);
});
test('explicit HTML path is copied and nonempty staging roots are rejected without mutation', t => {
  const source = temporary(t);
  const path = join(source, 'fixture.html');
  writeFileSync(path, fixture);
  const staged = stage(temporary(t), { htmlPath: path });
  assert.equal(readFileSync(join(staged.plugin, 'app.html'), 'utf8'), fixture);
  assert.throws(() => stage(source, { htmlSource: fixture }), /empty temporary/);
  assert.deepEqual(readdirSync(source), ['fixture.html']);
  assert.throws(() => stage(temporary(t), { htmlSource: 'invalid' }), /Expected probe HTML/);
});
test('stdio supports only manual empty open and exact packaged resource; no caller data echoed', t => {
  const a = stage(temporary(t), { htmlSource: fixture });
  const requests = [
    ['initialize', { protocolVersion: '2025-03-26' }],
    ['tools/list', {}],
    ['tools/call', { name: 'open_probe', arguments: {} }],
    ['tools/call', { name: 'open_probe', arguments: { secret: 'DO_NOT_ECHO' } }],
    ['resources/read', { uri: a.uri }],
    ['resources/read', { uri: 'file:///DO_NOT_ECHO' }],
    ['tools/call', { name: 'run_model', arguments: {} }],
  ].map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }));
  const run = spawnSync(process.execPath, [join(a.plugin, 'server.mjs')], {
    input: requests.map(x => JSON.stringify(x)).join('\n') + '\n', encoding: 'utf8',
    env: { HOME: a.home }, timeout: 5000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  assert.doesNotMatch(run.stdout, /DO_NOT_ECHO/);
  const replies = run.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(replies.length, requests.length);
  const tool = replies[1].result.tools[0];
  const cfg = JSON.parse(readFileSync(join(a.plugin, 'mcp_config.json')));
  const manifest = JSON.parse(readFileSync(join(a.plugin, 'plugin.json')));
  assert.match(`mcp_${manifest.name}_${Object.keys(cfg.mcpServers)[0]}_${tool.name}`, /^[a-zA-Z0-9_-]{1,64}$/);
  assert.deepEqual(tool._meta.ui.visibility, ['app']);
  assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  assert.equal(replies[2].result.content[0].type, 'text');
  for (const i of [3, 5, 6]) assert.equal(replies[i].error.code, -32601);
  assert.equal(replies[4].result.contents[0].text, fixture);
  assert.deepEqual(replies[4].result.contents[0]._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
  assert.deepEqual(readdirSync(a.home), []);
});
