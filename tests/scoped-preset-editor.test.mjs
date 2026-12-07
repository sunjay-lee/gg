import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createScopedPresetEditor } from '../backend/scoped-preset-editor.mjs';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { requiredRoleIds } from '../plugin/mcp/roles.mjs';

const bindings = model => Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model }]));
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'preset-editor-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project'), stateDir = join(root, 'state');
  mkdirSync(project); mkdirSync(stateDir, { mode: 0o700 });
  const context = { project, stateDir, conversationId: randomUUID() };
  return { ...context, editor: extra => createScopedPresetEditor({ ...context, ...extra }) };
}
test('inherits project then snapshots privately, isolated A/B and exact child scope', t => {
  const f = fixture(t), project = presetStore(f.project, f.stateDir);
  project.save({ preset: 'shared', bindings: bindings(null) });
  const a = f.editor(), b = f.editor({ conversationId: randomUUID() });
  assert.equal(a.read().active, 'shared');
  const initial = a.read();
  const saved = a.apply({ action: 'save', preset: 'private', bindings: bindings('exact'), revision: initial.revision });
  assert.equal(saved.active, 'private');
  assert.deepEqual(b.read(), initial);
  const scope = createHash('sha256').update('agent-team/conversation/v1\0').update(f.conversationId).digest('hex');
  assert.equal(presetStore(f.project, f.stateDir, scope).binding('explorer').model, 'exact');
  project.save({ preset: 'later', bindings: bindings(null) });
  assert.equal(a.read().active, 'private');
  assert.equal(b.read().active, 'later');
  assert.deepEqual(readdirSync(f.project), []);
  assert.deepEqual(Object.keys(saved).sort(), ['active', 'presets', 'revision']);
});
test('stale drafts and default mutations rejected by actual store', t => {
  const f = fixture(t), a = f.editor(), other = f.editor();
  const before = a.read();
  assert.deepEqual(a.read(), before);
  other.apply({ action: 'save', preset: 'new', bindings: bindings(null), revision: before.revision });
  assert.throws(() => a.apply({ action: 'select', preset: 'default', revision: before.revision }), /Stale/);
  const fresh = a.read();
  assert.throws(() => a.apply({ action: 'save', preset: 'default', bindings: bindings('x'), revision: fresh.revision }), /Invalid model preset/);
  assert.throws(() => a.apply({ action: 'save', preset: 'bad', bindings: {}, revision: fresh.revision }), /Invalid model preset/);
  assert.deepEqual(a.read(), fresh);
  assert.equal(presetStore(f.project, f.stateDir).binding('explorer').preset, 'default');
});
test('exact model policy on save and select; null delegates to launcher, not actual model evidence', t => {
  const f = fixture(t), unrestricted = f.editor();
  unrestricted.apply({ action: 'save', preset: 'conflict', bindings: bindings('other'), revision: unrestricted.read().revision });
  const pinned = f.editor({ model: 'Exact' });
  assert.throws(() => pinned.apply({ action: 'select', preset: 'conflict', revision: pinned.read().revision }), /conflicts/);
  assert.throws(() => pinned.apply({ action: 'save', preset: 'case', bindings: bindings('exact'), revision: pinned.read().revision }), /conflicts/);
  for (const model of ['Exact', null]) {
    const result = pinned.apply({ action: 'save', preset: 'allowed', bindings: bindings(model), revision: pinned.read().revision });
    assert.equal(result.presets.find(p => p.id === 'allowed').bindings.explorer.model, model);
  }
  pinned.apply({ action: 'select', preset: 'default', revision: pinned.read().revision });
});
test('validates trusted context and private state directory', t => {
  const f = fixture(t);
  assert.throws(() => f.editor({ project: '.' }));
  // SessionStart host identifiers need not be UUIDs; separators/control bytes
  // outside the bounded host-ID alphabet are still rejected.
  assert.equal(f.editor({ conversationId: 'host:A-1' }).read().active, 'default');
  assert.throws(() => f.editor({ conversationId: 'bad/id' }));
  assert.throws(() => f.editor({ model: 'x\n' }));
  chmodSync(f.stateDir, 0o755);
  assert.throws(() => f.editor(), /private/);
});
test('independent draft survives reopen without changing active bindings or other scopes', t => {
  const f = fixture(t), a = f.editor(), b = f.editor({ conversationId: randomUUID() });
  const active = a.apply({ action: 'save', preset: 'same', bindings: bindings('old'), revision: a.read().revision });
  const beforeB = b.read();
  const draft = { preset: 'same', bindings: bindings('new') };
  const saved = a.apply({ action: 'save_draft', ...draft, revision: active.revision });
  assert.deepEqual(saved.draft, draft);
  assert.equal(saved.active, 'same');
  assert.deepEqual(saved.presets, active.presets);
  assert.notEqual(saved.revision, active.revision);
  assert.deepEqual(f.editor().read(), saved);
  assert.deepEqual(b.read(), beforeB);
  const scope = createHash('sha256').update('agent-team/conversation/v1\0').update(f.conversationId).digest('hex');
  assert.equal(presetStore(f.project, f.stateDir, scope).binding('explorer').model, 'old');
  for (const action of ['save', 'save_draft']) {
    assert.throws(() => a.apply({ action, ...draft, revision: active.revision }), /Stale/);
  }
  const replacement = { preset: 'different', bindings: bindings('latest') };
  const updated = a.apply({ action: 'save_draft', ...replacement, revision: saved.revision });
  assert.deepEqual(updated.draft, replacement);
  assert.deepEqual(updated.presets, active.presets);
  assert.throws(() => a.apply({ action: 'save', ...draft, revision: saved.revision }), /Stale/);
  const applied = a.apply({ action: 'save', ...replacement, revision: updated.revision });
  assert.equal(applied.active, 'different');
  assert.equal(Object.hasOwn(applied, 'draft'), false);
  assert.deepEqual(f.editor().read(), applied);
});
test('draft uses save validation and cannot mutate state on rejection', t => {
  const f = fixture(t), a = f.editor({ model: 'exact' }), before = a.read();
  for (const preset of ['default', '__proto__', 'bad/name']) {
    assert.throws(() => a.apply({ action: 'save_draft', preset, bindings: bindings(null), revision: before.revision }), /Invalid model preset/);
  }
  assert.throws(() => a.apply({ action: 'save_draft', preset: 'valid', bindings: {}, revision: before.revision }), /Invalid model preset/);
  assert.throws(() => a.apply({ action: 'save_draft', preset: 'valid', bindings: bindings('other'), revision: before.revision }), /conflicts/);
  assert.deepEqual(a.read(), before);
});
