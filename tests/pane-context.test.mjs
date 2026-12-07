import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { makeObserver } from '../verification/pane-context/diagnostics.mjs';
import { stage } from '../verification/pane-context/stage.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
test('bounded allowlisted own names and salted correlation never expose private strings', async () => {
  const observe = makeObserver('stage-A', hash);
  const hostile = Object.create({ sessionId: 'inherited-private' });
  Object.assign(hostile, { conversationId: 'private-ID', 'private prompt key': 'secret', token: 'credential', hostContext: { viewId: 'private-view' } });
  Object.defineProperty(hostile, 'sessionId', { get() { throw Error('must not execute'); } });
  const output = await observe(hostile);
  assert.equal(output[0].tag, (await observe({ conversationId: 'private-ID' }))[0].tag);
  assert.notEqual(output[0].tag, (await makeObserver('stage-B', hash)({ conversationId: 'private-ID' }))[0].tag);
  assert.ok(!/private|secret|credential|inherited/.test(JSON.stringify(output)));
  assert.ok((await observe({ hostContext: { hostContext: { hostContext: { hostContext: hostile } } } })).length <= 24);
  const nested = await observe({ 'PRIVATE_NAMESPACE': [{ 'vendor.private/conversation_id': 'private-ID', 'PRIVATE_PROMPT': 'secret' }] });
  assert.equal(nested[0].name, 'extension.extension.conversationId');
  assert.equal(nested[0].tag, output[0].tag);
  assert.equal((await observe({ 'vendor:session-id': 'private-ID' }))[0].name, 'sessionId');
  assert.ok(!/PRIVATE|vendor|secret/.test(JSON.stringify(nested)));
  const cycle = {}; cycle.cycle = cycle;
  assert.deepEqual(await observe(cycle), []);
});

test('staged actual hook/MCP plus independent A/B split views: metadata only, no extra requests', { timeout: 20000 }, async t => {
  // Repository package is an offline source fixture; stage CLI accepts the installed package.
  const project = mkdtempSync(join(tmpdir(), 'pane-context-existing-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', project]);
  writeFileSync(join(project, 'synthetic.txt'), 'synthetic fixture\n');
  function inventory(path) {
    return readdirSync(path, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)).map(entry =>
      [entry.name, entry.isDirectory() ? inventory(join(path, entry.name)) : hash(readFileSync(join(path, entry.name)))]);
  }
  const before = inventory(project);
  assert.throws(() => stage(resolve('.'), { project: '.' }), /canonical/);
  const staged = stage(resolve('.'), { project });
  t.after(() => rmSync(staged.root, { recursive: true, force: true }));
  const privateConfig = JSON.parse(readFileSync(join(staged.home, '.config/agent-team-global/config.json')));
  assert.deepEqual(privateConfig.projects, [project]);
  assert.deepEqual(inventory(project), before);
  const pkg = staged.dest;
  const spec = Object.values(JSON.parse(readFileSync(join(pkg, 'mcp_config.json'))).mcpServers)[0];
  const child = spawn(spec.command, spec.args.map(s => s.replaceAll('${PLUGIN_ROOT}', pkg)));
  t.after(() => child.kill());
  let stderr = '', next = 0;
  child.stderr.on('data', b => stderr += b);
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id);
  });
  const call = params => new Promise(resolve => {
    const id = ++next; waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }) + '\n');
  });
  const requestMeta = { conversationId: 'private-A', prompt: 'PRIVATE_PROMPT', 'PRIVATE_KEY': 'Bearer PRIVATE_CREDENTIAL' };
  const manual = (await call({ name: 'team_history', arguments: {}, _meta: requestMeta })).result;
  assert.equal(manual.structuredContent.view, 'welcome');
  assert.equal(manual._meta['gg/paneContext'].baseline, undefined);
  assert.ok(!/private-A|PRIVATE_/.test(JSON.stringify(manual)));
  const fullName = 'mcp_agent-team-global_team_team_history';
  const rules = JSON.parse(readFileSync(join(pkg, 'hooks.json')))['agent-team-global'].PreToolUse;
  const command = rules.find(r => new RegExp(r.matcher).test(fullName)).hooks[0].command.replaceAll('${PLUGIN_ROOT}', pkg);
  async function signed(label, owner) {
    const proof = JSON.parse(execFileSync('/bin/sh', ['-c', command], { input: JSON.stringify({
      hookEventName: 'PreToolUse', workspacePaths: [project], conversationId: owner,
      toolCall: { name: fullName, args: {} },
    }), encoding: 'utf8' }));
    assert.equal(proof.decision, 'allow');
    return { name: 'team_history', arguments: proof.overwrite, _meta: { ...requestMeta, conversationId: owner } };
  }
  const aRequest = await signed('A', 'private-A');
  const a = (await call(aRequest)).result;
  const b = (await call(await signed('B', 'private-B'))).result;
  assert.ok(a._meta['gg/teamHistory']);
  const da = a._meta['gg/paneContext'], db = b._meta['gg/paneContext'];
  assert.equal(da.baseline[0].tag, da.request[0].tag);
  assert.notEqual(da.baseline[0].tag, db.baseline[0].tag);
  assert.ok(!/private-A|private-B|PRIVATE_/.test(JSON.stringify([da, db, a.content, b.content])));
  assert.ok((await call(aRequest)).error);
  const bad = await call({ name: 'team_history', arguments: { stamp: Buffer.from(JSON.stringify({ root: project, conversationId: 'private-A', token: 'forged' })).toString('base64url') } });
  assert.ok(bad.error); assert.equal(bad.result, undefined);
  const html = readFileSync(join(pkg, 'plugin/global/ui/team-history.html'), 'utf8');
  // Execute only injected diagnostics in independent VM views; fallback behavior is tested by global-history-ui.
  const injected = html.split('<script>\n')[1].split("const root=document.querySelector")[0];
  function view() {
    const listeners = [], pre = {};
    const parent = {};
    runInNewContext(injected, { crypto: webcrypto, TextEncoder, parent,
      window: { addEventListener: (_, fn) => listeners.push(fn) },
      document: { createElement: () => Object.assign(pre, { setAttribute() {} }), querySelector: () => ({ append() {} }) },
    });
    return { pre, send: data => listeners[0]({ source: parent, data: { jsonrpc: '2.0', ...data } }) };
  }
  const views = [view(), view(), view()];
  for (const [i, v] of views.entries()) {
    const owner = i === 1 ? 'private-B' : 'private-A';
    v.send({ id: 1, result: { hostContext: { 'private.namespace': { 'vendor/conversation_id': owner }, viewId: 'split-' + i, prompt: 'PRIVATE_PROMPT' } } });
    v.send({ method: 'ui/notifications/host-context-changed', params: { hostContext: { conversationId: owner } } });
    v.send({ method: 'ui/notifications/tool-input', params: { _meta: { conversationId: owner,
      'gg/paneContext': { baseline: [{ name: 'conversationId', tag: 'f'.repeat(24) }] } } } });
    v.send({ method: 'ui/notifications/tool-result', params: { _meta: (i === 1 ? b : a)._meta } });
  }
  // Drain async WebCrypto without sending any host request.
  for (const v of views) {
    const deadline = Date.now() + 3000;
    while (!v.pre.textContent?.includes('"baseline"') && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 10));
    const events = JSON.parse(v.pre.textContent);
    assert.equal(events.length, 4);
    assert.equal(events[2].baseline, undefined);
    assert.equal(events[2].request, undefined);
    assert.ok(!/private-A|private-B|PRIVATE_|split-/.test(v.pre.textContent));
    assert.equal(events[0].rows[0].tag, events[3].baseline[0].tag);
  }
  assert.notEqual(views[0].pre.textContent, views[2].pre.textContent);
  assert.equal(stderr, '');
  child.stdin.end();
  assert.deepEqual(inventory(project), before);
});
