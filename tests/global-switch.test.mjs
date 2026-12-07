import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

const root = new URL('../verification/global-switch/', import.meta.url);
const phrase = 'GLOBAL_SWITCH_ACCEPT_7C91';
const marker = 'GS_PROBE_ACTIVE_E4B2D9';

async function filesAt(url, prefix = '') {
  const files = [];
  for (const entry of await readdir(url, { withFileTypes: true })) {
    const path = `${prefix}${entry.name}`;
    assert.ok(!entry.isSymbolicLink(), `No symlinks allowed: ${path}`);
    if (entry.isDirectory()) {
      files.push(...await filesAt(new URL(`${entry.name}/`, url), `${path}/`));
    } else {
      assert.ok(entry.isFile(), `Only regular files allowed: ${path}`);
      files.push(path);
    }
  }
  return files.sort();
}

test('probe has an explicit static file whitelist and minimal manifest', async () => {
  assert.deepEqual(await filesAt(root), [
    'README.md', 'plugin.json', 'rules/global-switch.md',
  ]);
  const manifest = JSON.parse(await readFile(new URL('plugin.json', root), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), [
    'description', 'displayName', 'name', 'version',
  ]);
  assert.equal(manifest.name, 'global-switch-probe');
  assert.equal(manifest.version, '0.1.0');
  for (const value of Object.values(manifest)) {
    assert.equal(typeof value, 'string');
    assert.ok(value.length > 0);
  }
});

test('rule declares only always_on and bounds the exact-message trigger', async () => {
  const rule = await readFile(new URL('rules/global-switch.md', root), 'utf8');
  assert.ok(rule.startsWith('---\ntrigger: always_on\n---\n'));
  assert.equal((rule.match(/^trigger:/gm) ?? []).length, 1);
  assert.equal((rule.match(new RegExp(phrase, 'g')) ?? []).length, 1);
  assert.equal((rule.match(new RegExp(marker, 'g')) ?? []).length, 1);
  assert.notEqual(phrase, marker);
  for (const required of [
    'main conversation', 'never to delegated',
    'entire current user message is exactly', 'case-sensitive',
    'without trimming whitespace', 'quoted/embedded',
    'single line and nothing else', 'do not change ordinary conversation behavior',
    'do not append or disclose', 'do not invoke MCP, agents, hooks, file reads or',
    'writes, external services, or additional model calls',
    'does not override higher-priority instructions',
  ]) {
    assert.ok(rule.includes(required), `Missing rule boundary: ${required}`);
  }
});

test('operator acceptance payload excludes expected answer', async () => {
  const readme = await readFile(new URL('README.md', root), 'utf8');
  const payload = readme.match(/Acceptance message[\s\S]*?```text\n([^\n]+)\n```/);
  assert.ok(payload);
  assert.equal(payload[1], phrase);
  assert.ok(!payload[1].includes(marker));
  assert.ok(readme.includes('Static tests and validation do not prove host activation'));
});

test('operator procedure uses one approved user-level copy across both projects', async () => {
  const readme = await readFile(new URL('README.md', root), 'utf8');
  for (const required of [
    'Current status: not installed',
    'separate, explicit user approval',
    '~/.gemini/config/plugins/global-switch-probe',
    'Do not create project-local copies',
    "Desktop's **Installed** UI",
    'same global state',
    'fresh main conversation in each project',
    'plugin validate . --strict',
  ]) {
    assert.ok(readme.includes(required), `Missing deployment boundary: ${required}`);
  }
  assert.ok(!readme.includes('agy validate --strict'));
  assert.ok(!readme.includes('project-local plugin selection'));
});
