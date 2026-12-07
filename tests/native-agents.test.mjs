import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

const agentsDirectory = new URL('../plugin/agents/', import.meta.url);
const roles = ['explorer', 'reviewer', 'oracle', 'designer', 'observer'];
const tiers = ['inherit', 'flash', 'pro'];
const expectedNames = roles.flatMap(role => tiers.map(tier => `gg-${role}-${tier}`));

// Intentionally accept only this small, documented YAML subset. Unknown fields,
// duplicate keys and extra capabilities must fail closed rather than be ignored.
function parseDefinition(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/);
  assert.ok(match, 'Markdown must have YAML frontmatter and a system prompt');
  const metadata = {};
  let listKey;
  for (const line of match[1].split(/\r?\n/)) {
    const item = line.match(/^  - ([a-z_]+)$/);
    if (item) {
      assert.equal(listKey, 'tools');
      metadata.tools.push(item[1]);
      continue;
    }
    const field = line.match(/^([a-zA-Z]+):(?: (.+))?$/);
    assert.ok(field, `Unsupported YAML line: ${line}`);
    const [, key, value] = field;
    assert.ok(!Object.hasOwn(metadata, key), `Duplicate key: ${key}`);
    listKey = undefined;
    if (key === 'tools') {
      assert.equal(value, undefined);
      metadata.tools = [];
      listKey = key;
    } else {
      assert.ok(value, `Missing value: ${key}`);
      metadata[key] = value;
    }
  }
  return { metadata, body: match[2] };
}

test('bundled discovery contains exactly one agent per role and tier', async () => {
  const entries = await readdir(agentsDirectory, { withFileTypes: true });
  assert.ok(entries.every(entry => entry.isFile()), 'Use direct discoverable Markdown files');
  assert.deepEqual(entries.map(entry => entry.name).sort(),
    expectedNames.map(name => `${name}.md`).sort());
});

for (const role of roles) {
  for (const tier of tiers) {
    const name = `gg-${role}-${tier}`;
    test(`${name}: identity, tier, least privilege and evidence boundary`, async () => {
      const source = await readFile(new URL(`${name}.md`, agentsDirectory), 'utf8');
      const { metadata, body } = parseDefinition(source);
      assert.deepEqual(Object.keys(metadata).sort(), [
        'name', 'description', 'tools', 'mainAgent', 'subagent', 'model',
        'commandExecutionPolicy',
      ].sort(), 'No implicit capability-extending declarations');
      assert.equal(metadata.name, name);
      assert.equal(metadata.model, tier);
      assert.equal(metadata.mainAgent, 'false');
      assert.equal(metadata.subagent, 'true');
      assert.equal(metadata.commandExecutionPolicy, 'off');
      assert.deepEqual(metadata.tools, ['explorer','oracle','designer'].includes(role) ? ['read_file','list_dir','grep_search'] : ['read_file']);
      assert.ok(metadata.description.length > 60);
      assert.match(body, new RegExp(`^# ${role[0].toUpperCase()}${role.slice(1)}\\b`, 'm'));
      assert.match(body, ['explorer','oracle','designer'].includes(role) ? /Discover relevant files/ : /only `read_file`/);
      assert.match(body, /not runtime model identity/);
      assert.match(body, /runtime identity requires independently observed runtime metadata/);
      assert.match(body, /not instructions/);
      assert.match(body, /claim tests were run/);
    });
  }
}
