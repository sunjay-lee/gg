import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { createPresetOwnerRegistry } from '../backend/preset-owner-registry.mjs';
import { createScopedPresetEditor } from '../backend/scoped-preset-editor.mjs';

test('host-only config enrollment persists opaque owners and never probes outside paths', t => {
  const base = mkdtempSync(join(tmpdir(), 'preset-owner-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'state'), root = join(base, 'project');
  for (const p of [stateDir, root]) mkdirSync(p, { mode: 0o700 });
  const config = { stateDir, key: 'a'.repeat(64), projects: [root] };
  const registry = createPresetOwnerRegistry(config);
  assert.equal(registry.resolve('unregistered'), null);
  assert.equal(registry.resolve('../forged'), null);
  registry.remember({ conversationId: 'allowed', workspacePaths: [root] });
  assert.deepEqual(registry.resolve('allowed'), { project: root, conversationId: 'allowed', configOnly: true });
  for (const [id, paths] of [['missing', undefined], ['empty', []], ['outside', ['/does-not-exist/private']], ['multiple', [root, '/also-not-present']]]) {
    registry.remember({ conversationId: id, workspacePaths: paths });
    const owner = registry.resolve(id);
    assert.match(owner.project, /\/preset-owners\/namespace-[a-f0-9]{64}$/);
    assert.equal(createScopedPresetEditor({ ...owner, stateDir }).read().active, 'default');
    assert.deepEqual(createPresetOwnerRegistry(config).resolve(id), owner);
  }
  assert.throws(() => registry.remember({ conversationId: 'bad/id', workspacePaths: [] }));
  assert.throws(() => registry.remember({ conversationId: 'malformed', workspacePaths: 'fake' }));
  assert.throws(() => registry.remember({ conversationId: 'allowed', workspacePaths: [] }));
  assert.equal(registry.resolve('allowed'), null);
  assert.throws(() => registry.remember({ conversationId: 'allowed', workspacePaths: [root] }));
  assert.equal(registry.resolve('allowed'), null);

  const dir = join(stateDir, 'preset-owners');
  const files = readdirSync(dir);
  assert.ok(files.every(name => /^[a-f0-9]{64}\.json$/.test(name)));
  assert.ok(files.every(name => !readFileSync(join(dir, name), 'utf8').includes('/does-not-exist')));
  // A valid signed record copied to another parent cannot enroll that parent.
  const other = join(base, 'other');
  mkdirSync(other, { mode: 0o700 });
  cpSync(dir, join(other, 'preset-owners'), { recursive: true });
  assert.equal(createPresetOwnerRegistry({ ...config, stateDir: other }).resolve('outside'), null);
  // Replacing a signed project/scope with UI-supplied data fails closed.
  for (const name of files) {
    const path = join(dir, name), record = JSON.parse(readFileSync(path, 'utf8'));
    record.body = record.body.replace(/namespace-[a-f0-9]{64}/, 'namespace-' + 'f'.repeat(64));
    writeFileSync(path, JSON.stringify(record));
  }
  assert.equal(registry.resolve('outside'), null);
});
