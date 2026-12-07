import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { stageGlobal } from '../scripts/stage-global.mjs';
import { issueConversationToolDispatch, consumeConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';
import { requiredRoleIds } from '../plugin/mcp/roles.mjs';
import { presetApplyTool, createPresetControl } from '../plugin/global/preset-control.mjs';
import { createPendingTeamConfig } from '../backend/pending-team-config.mjs';

test('published apply schema has exact disjoint action shapes', () => {
  const schema = presetApplyTool.inputSchema;
  assert.equal(schema.required, undefined);
  // Evaluate the published schema's complete vocabulary: object/string types,
  // const, required, additionalProperties and oneOf.
  function valid(s, value) {
    if (s.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) return false;
    if (s.type === 'string' && typeof value !== 'string') return false;
    if ('const' in s && value !== s.const) return false;
    if (s.required?.some(k => !Object.hasOwn(value, k))) return false;
    if (s.additionalProperties === false && Object.keys(value).some(k => !Object.hasOwn(s.properties, k))) return false;
    if (s.properties && Object.entries(s.properties).some(([k, child]) => Object.hasOwn(value, k) && !valid(child, value[k]))) return false;
    return !s.oneOf || s.oneOf.filter(branch => valid(branch, value)).length === 1;
  }
  const base = { token: 'token', preset: 'Team' };
  const shared = { ...base, action: 'save_template', catalogRevision: 'catalog', bindings: {} };
  assert.ok(valid(schema, shared));
  assert.ok(valid(schema, { ...base, action: 'delete_template', catalogRevision: 'catalog', confirm: true }));
  assert.equal(valid(schema, { ...base, action: 'delete_template', catalogRevision: 'catalog', confirm: false }), false);
  assert.ok(valid(schema, { ...base, action: 'save', revision: 'conversation', bindings: {} }));
  assert.ok(valid(schema, { ...base, action: 'save_draft', revision: 'conversation', bindings: {} }));
  assert.ok(valid(schema, { ...base, action: 'select', revision: 'conversation' }));
  for (const bad of [
    { ...shared, revision: 'wrong' }, { ...shared, unexpected: true },
    { ...shared, bindings: undefined }, { ...base, action: 'save_template', revision: 'wrong', bindings: {} },
    { ...base, action: 'save', catalogRevision: 'wrong', bindings: {} },
    { ...base, action: 'select', revision: 'conversation', bindings: {} },
  ]) assert.equal(valid(schema, bad), false);
});

test('pending staging is exact, independent, catalog-checked, expiring and CAS-cancelled', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'pending-control-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let time = 1000, calls = 0;
  const store = createPendingTeamConfig({ stateDir, verifyEnrollment: () => null, now: () => time });
  const control = createPresetControl({ roots: [], stateDir, pendingStore: store, siwcController: {
    catalog: async () => { calls++; return { status: 'ready', models: [{ slug: 'exact' }] }; },
  } });
  t.after(() => { control.close(); store.close(); });
  const bindings = Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model: 'exact' }]));
  const stage = { action: 'stage', preset: 'Next team', bindings, confirm: true };
  const before = control.catalog();
  for (const args of [
    { ...stage, confirm: false }, { ...stage, root: stateDir }, { action: 'status', extra: true },
    { ...stage, bindings: { ...bindings, reviewer: { provider: 'codex', model: null } } },
    { ...stage, bindings: { ...bindings, reviewer: { provider: 'codex', model: 'unsupported' } } },
  ]) await assert.rejects(control.pendingConfig(args));
  const first = (await control.pendingConfig(stage))._meta['gg/pendingTeam'].pending;
  const second = (await control.pendingConfig(stage))._meta['gg/pendingTeam'].pending;
  assert.notEqual(first.id, second.id);
  await assert.rejects(control.pendingConfig({ action: 'cancel', id: first.id, confirm: true }), /changed or expired/);
  assert.equal((await control.pendingConfig({ action: 'status' }))._meta['gg/pendingTeam'].pending.id, second.id);
  assert.deepEqual(control.catalog(), before);
  assert.ok(calls >= 3);
  time += 300001;
  assert.deepEqual((await control.pendingConfig({ action: 'status' }))._meta['gg/pendingTeam'], { pending: null });
  await assert.rejects(control.pendingConfig({ action: 'cancel', id: second.id, confirm: true }));
});

test('pending legacy configuration never substitutes null or discovers an unrelated account', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'pending-legacy-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createPendingTeamConfig({ stateDir, verifyEnrollment: () => null });
  const control = createPresetControl({ roots: [], stateDir, pendingStore: store, model: 'pinned',
    codexBin: '/must-not-spawn' });
  t.after(() => { control.close(); store.close(); });
  const bindings = Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model: 'pinned' }]));
  await control.pendingConfig({ action: 'stage', preset: 'Exact pinned', bindings, confirm: true });
  await assert.rejects(control.pendingConfig({ action: 'stage', preset: 'Wrong',
    bindings: { ...bindings, reviewer: { provider: 'codex', model: null } }, confirm: true }));
});

test('shared management is cold, explicit, expiring, one-shot and CAS create/update/delete only', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'shared-manage-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let time = 1000;
  const control = createPresetControl({ roots: [], stateDir, now: () => time, ttlMs: 100,
    modelPolicy: 'account-catalog', codexBin: '/never-spawn' });
  t.after(() => control.close());
  const native = Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'antigravity', tier: 'inherit' }]));
  const begin = () => control.templateBegin({ action: 'manage' })._meta['gg/templateEditor'];
  for (const args of [{}, { action: 'manage', root: stateDir }, { action: 'edit' }])
    assert.throws(() => control.templateBegin(args));
  const first = begin();
  const base = { token: first.token, action: 'create', preset: 'Reusable', bindings: native,
    catalogRevision: first.catalog.revision, confirm: true };
  const created = (await control.templateApply(base))._meta['gg/templateCatalog'];
  await assert.rejects(control.templateApply(base));
  for (const change of [
    { action: 'create' }, { action: 'update', preset: 'missing' },
    { action: 'update', catalogRevision: first.catalog.revision },
    { confirm: false }, { root: stateDir },
    { bindings: Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model: 'legacy' }])) },
  ]) {
    const editor = begin();
    await assert.rejects(control.templateApply({ ...base, token: editor.token,
      catalogRevision: created.revision, ...change }));
    assert.deepEqual(control.catalog(), created);
  }
  const update = begin();
  const updated = (await control.templateApply({ ...base, token: update.token, action: 'update',
    catalogRevision: update.catalog.revision }))._meta['gg/templateCatalog'];
  const expired = begin(); time += 101;
  await assert.rejects(control.templateApply({ ...base, token: expired.token, action: 'update',
    catalogRevision: updated.revision }));
  const deletion = begin();
  const deleted = (await control.templateApply({ token: deletion.token, action: 'delete', preset: 'Reusable',
    catalogRevision: deletion.catalog.revision, confirm: true }))._meta['gg/templateCatalog'];
  assert.deepEqual(deleted.templates.map(p => p.id), ['mixed-team']);
});

test('template definition XOR payload resolves inherited models/effort and scoped draft preserves supported effort', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'definition-control-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const owner = randomUUID(), meta = { conversationId: owner };
  const control = createPresetControl({ roots: [stateDir], stateDir, modelPolicy: 'account-catalog',
    siwcController: { catalog: async () => ({ status: 'ready', models: [{ slug: 'exact', efforts: ['high'] }] }) } });
  t.after(() => control.close());
  const begin = () => control.templateBegin({ action: 'manage' })._meta['gg/templateEditor'];
  const bindings = Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model: 'exact', effort: 'high' }]));
  const first = begin();
  const base = await control.templateApply({ token: first.token, action: 'create', preset: 'Base', bindings,
    catalogRevision: first.catalog.revision, confirm: true });
  const childEditor = begin();
  const definition = { base: 'Base', agents: { explorer: { provider: 'antigravity', tier: 'flash' } } };
  const child = await control.templateApply({ token: childEditor.token, action: 'create', preset: 'Child', definition,
    catalogRevision: childEditor.catalog.revision, confirm: true });
  const resolved = child._meta['gg/templateCatalog'].templates.find(t => t.id === 'Child');
  assert.deepEqual(resolved.definition, definition);
  assert.equal(resolved.bindings.reviewer.effort, 'high');
  for (const bad of [
    { bindings, definition },
    { definition: { base: 'Base', agents: { reviewer: { provider: 'codex', model: 'exact', effort: 'unsupported' } } } },
    { definition: { base: 'Missing', agents: {} } },
  ]) {
    const editor = begin();
    await assert.rejects(control.templateApply({ token: editor.token, action: 'update', preset: 'Child',
      catalogRevision: editor.catalog.revision, confirm: true, ...bad }));
  }
  control.enroll({ root: stateDir, conversationId: owner }, meta);
  const scoped = control.begin({ action: 'edit' }, meta)._meta['gg/presetEditor'];
  const draft = await control.apply({ token: scoped.token, action: 'save_draft', preset: 'Effort draft',
    revision: scoped.revision, bindings }, meta);
  assert.deepEqual(draft._meta['gg/presetEditor'].draft.bindings, bindings);
  const next = control.begin({ action: 'edit' }, meta)._meta['gg/presetEditor'];
  await assert.rejects(control.apply({ token: next.token, action: 'save', preset: 'Bad effort',
    revision: next.revision, bindings: { ...bindings, reviewer: { ...bindings.reviewer, effort: 'unsupported' } } }, meta));
  assert.ok(base._meta['gg/templateCatalog'].templates.some(t => t.id === 'Base'));
});

test('external JSON edit racing asynchronous UI catalog validation wins; stale UI cannot overwrite', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'human-mouse-cas-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const human = { version: 1, templates: { Human: { base: 'mixed-team', agents: {} } } };
  const control = createPresetControl({ roots: [], stateDir, modelPolicy: 'account-catalog',
    siwcController: { catalog: async () => {
      writeFileSync(join(stateDir, 'team-templates', 'templates.json'), JSON.stringify(human, null, 2));
      return { status: 'ready', models: [{ slug: 'exact' }] };
    } } });
  t.after(() => control.close());
  const editor = control.templateBegin({ action: 'manage' })._meta['gg/templateEditor'];
  await assert.rejects(control.templateApply({ token: editor.token, action: 'create', preset: 'Mouse',
    bindings: Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model: 'exact' }])),
    catalogRevision: editor.catalog.revision, confirm: true }), /Stale/);
  assert.deepEqual(control.catalog().templates.map(p => p.id), ['mixed-team', 'Human']);
});

test('template deletion consumes scoped editor capability, returns updated catalog without model discovery', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'delete-template-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const owner = randomUUID(), meta = { conversationId: owner };
  const control = createPresetControl({ roots: [stateDir], stateDir, modelPolicy: 'account-catalog',
    siwcController: { catalog: () => assert.fail('delete must not discover models') } });
  t.after(() => control.close());
  control.enroll({ root: stateDir, conversationId: owner }, meta);
  const begin = () => control.begin({ action: 'edit' }, meta)._meta['gg/presetEditor'];
  const first = begin();
  const native = Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'antigravity', tier: 'inherit' }]));
  await control.apply({ token: first.token, action: 'save_template', preset: 'Custom',
    catalogRevision: control.catalog().revision, bindings: native }, meta);
  const editor = begin(), before = control.catalog();
  const edit = { token: editor.token, action: 'delete_template', preset: 'Custom',
    catalogRevision: before.revision, confirm: true };
  assert.throws(() => control.apply(edit, { conversationId: randomUUID() }));
  const reply = await control.apply(edit, meta);
  assert.deepEqual(reply._meta['gg/templateCatalog'].templates.map(p => p.id), ['mixed-team']);
  assert.notEqual(reply._meta['gg/templateCatalog'].revision, before.revision);
  assert.throws(() => control.apply(edit, meta));
  const protectedEditor = begin();
  await control.apply({ ...edit, token: protectedEditor.token, preset: 'mixed-team',
    catalogRevision: control.catalog().revision }, meta);
  assert.deepEqual(control.catalog().templates, []);
});

test('old scoped save_template rejects reserved aliases; custom templates still save', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'reserved-template-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const owner = randomUUID(), meta = { conversationId: owner };
  const control = createPresetControl({ roots: [stateDir], stateDir });
  t.after(() => control.close());
  control.enroll({ root: stateDir, conversationId: owner }, meta);
  const bindings = Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'antigravity', tier: 'inherit' }]));
  const before = control.catalog();
  for (const preset of ['Mixed-Team', 'MIXED-TEAM', 'default', 'Default', 'DEFAULT']) {
    const token = control.begin({ action: 'edit' }, meta)._meta['gg/presetEditor'].token;
    assert.throws(() => control.apply({ token, action: 'save_template', preset,
      catalogRevision: before.revision, bindings }, meta), /Protected/);
    assert.deepEqual(control.catalog(), before);
  }
  const token = control.begin({ action: 'edit' }, meta)._meta['gg/presetEditor'].token;
  const saved = await control.apply({ token, action: 'save_template', preset: 'Custom',
    catalogRevision: before.revision, bindings }, meta);
  assert.deepEqual(saved._meta['gg/templateCatalog'].templates.find(p => p.id === 'Custom').bindings, bindings);
  assert.deepEqual(saved._meta['gg/templateCatalog'].templates.find(p => p.id === 'mixed-team'),
    before.templates.find(p => p.id === 'mixed-team'));
});

test('registry config-only legacy editor cannot launch Codex validation or inherit signed authority', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'config-only-preset-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const owner = randomUUID(), meta = { conversationId: owner };
  const control = createPresetControl({ roots: [], stateDir, model: 'legacy', modelPolicy: 'pinned',
    codexBin: '/must-not-be-executed', resolveOwner: id => id === owner
      ? { project: stateDir, conversationId: owner, configOnly: true } : null });
  t.after(() => control.close());
  const editor = control.begin({ action: 'edit' }, meta)._meta['gg/presetEditor'];
  await assert.rejects(control.apply({ token: editor.token, action: 'save', preset: 'Codex',
    revision: editor.revision,
    bindings: Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model: 'legacy' }])),
  }, meta), /Independent SIWC required/);
  const draftEditor = control.begin({ action: 'edit' }, meta)._meta['gg/presetEditor'];
  const beforeCatalog = control.catalog();
  const draftBindings = Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'antigravity', tier: 'inherit' }]));
  const draftReply = await control.apply({ token: draftEditor.token, action: 'save_draft', preset: 'Private draft',
    revision: draftEditor.revision, bindings: draftBindings }, meta);
  assert.deepEqual(draftReply._meta['gg/presetEditor'].draft, { preset: 'Private draft', bindings: draftBindings });
  assert.deepEqual(draftReply._meta['gg/templateCatalog'], beforeCatalog);
  assert.throws(() => control.enroll({ root: stateDir, conversationId: owner }, meta));
});

test('installed signed-history enrollment and one-use app capability isolate A/B and preserve earlier bindings', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'global-preset-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project'), stateDir = join(root, 'state'), ledger = join(root, 'ledger');
  for (const dir of [project, stateDir, ledger]) mkdirSync(dir, { mode: 0o700 });
  const dest = join(root, 'installed');
  stageGlobal(dest, join(root, 'config.json'), dest, undefined, { experimentalTeamHistory: true });
  const { createPresetControl, presetApplyTool } = await import(pathToFileURL(join(dest, 'plugin/global/preset-control.mjs')));
  const { presetStore } = await import(pathToFileURL(join(dest, 'plugin/mcp/presets.mjs')));
  const names = Object.fromEntries(['team_run', 'team_status', 'team_continue', 'team_history'].map(n => [n, `mcp_test_${n}`]));
  const config = { key: randomBytes(32), roots: [project], ledger, toolNames: names };
  const a = randomUUID(), b = randomUUID(), meta = { conversationId: a };
  let clock = 1000;
  const control = createPresetControl({ roots: [project], stateDir, model: 'exact', now: () => clock, ttlMs: 100 });
  const signed = id => {
    const context = { workspacePaths: [project], conversationId: id, toolName: names.team_history, args: {} };
    const stamp = issueConversationToolDispatch(config, context);
    return consumeConversationToolDispatch(config, { ...context, args: { stamp } });
  };
  const scope = signed(a);
  assert.throws(() => control.enroll(scope, { conversationId: b }));
  assert.throws(() => control.begin({action:'edit'},meta));
  control.enroll(scope,meta);
  const first = control.begin({action:'edit'},meta)._meta['gg/presetEditor'];
  assert.deepEqual(presetApplyTool._meta.ui.visibility, ['app']);
  assert.equal(first.model, 'exact');
  const edit = { token: first.token, action: 'save', preset: 'private', revision: first.revision,
    bindings: Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model: 'exact' }])) };
  for (const [args, metadata] of [
    [{ ...edit, token: undefined }, meta], [{ ...edit, token: 'old-observer-token' }, meta],
    [edit, { conversationId: b }], [edit, { 'host/conversationId': a }],
    [edit, { conversationId: a.toUpperCase() }],
  ]) assert.throws(() => control.apply(args, metadata));
  const conversationScope = createHash('sha256').update('agent-team/conversation/v1\0').update(a).digest('hex');
  const childStore = presetStore(project, stateDir, conversationScope);
  const earlierTaskBinding = childStore.binding('explorer');
  const applied = control.apply(edit, meta)._meta['gg/presetEditor'];
  assert.notEqual(first.token, applied.token);
  assert.equal(childStore.binding('explorer').model, 'exact');
  assert.equal(earlierTaskBinding.model, null);
  assert.throws(() => control.apply(edit, meta));
  control.enroll(signed(b), {conversationId:b});
  const other = control.begin({action:'edit'}, { conversationId: b })._meta['gg/presetEditor'];
  assert.equal(other.active, 'default');
  assert.equal(presetStore(project, stateDir).binding('explorer').preset, 'default');
  assert.throws(() => control.apply({ ...edit, token: applied.token, revision: applied.revision, bindings: {} }, meta));
  assert.equal(childStore.binding('explorer').preset, 'private');
  const catalog = control.catalog();
  const team = catalog.templates[0];
  const choose = (id, metadata, model) => {
    const draft=control.begin({action:'edit'},metadata)._meta['gg/presetEditor'];
    const detached=structuredClone(team.bindings);
    if (model) detached.reviewer={provider:'codex',model};
    return control.apply({token:draft.token,action:'save',preset:team.id,bindings:detached,revision:draft.revision},metadata);
  };
  choose(a,meta,'exact');
  choose(b,{conversationId:b});
  const bScope=createHash('sha256').update('agent-team/conversation/v1\0').update(b).digest('hex');
  assert.equal(presetStore(project,stateDir,bScope).binding('reviewer').model,'exact');
  const local=control.begin({action:'edit'},meta)._meta['gg/presetEditor'];
  const override=structuredClone(team.bindings);
  override.reviewer={provider:'antigravity',tier:'inherit'};
  control.apply({token:local.token,action:'save',preset:team.id,bindings:override,revision:local.revision},meta);
  assert.equal(childStore.binding('reviewer').provider,'antigravity');
  assert.equal(presetStore(project,stateDir,bScope).binding('reviewer').provider,'codex');
  const beforeLibrarySave=childStore.binding('reviewer');
  const confirmation=control.begin({action:'edit'},meta)._meta['gg/presetEditor'];
  const saved=control.apply({token:confirmation.token,action:'save_template',preset:'Shared edited team',
    bindings:override,catalogRevision:catalog.revision},meta);
  assert.equal(saved._meta['gg/templateCatalog'].templates.length,2);
  assert.deepEqual(childStore.binding('reviewer'),beforeLibrarySave);
  const stale=control.begin({action:'edit'},meta)._meta['gg/presetEditor'];
  assert.throws(()=>control.apply({token:stale.token,action:'save_template',preset:'Shared edited team',
    bindings:team.bindings,catalogRevision:catalog.revision},meta),/Stale/);
  assert.equal(control.catalog().templates.find(t=>t.id==='Shared edited team').bindings.reviewer.provider,'antigravity');
  control.enroll(signed(a),meta);
  const fresh = control.begin({action:'edit'},meta)._meta['gg/presetEditor'];
  clock += 100;
  assert.throws(() => control.apply({ token: fresh.token, action: 'select', preset: 'default', revision: fresh.revision }, meta));
  control.close();
});

test('template actions bind the project and revision, and clearing the default keeps the template editable', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'project-default-'));
  t.after(() => rmSync(stateDir, { recursive:true, force:true }));
  const roots = ['project-a','project-b'].map(name => join(stateDir,name));
  const ids = [randomUUID(),randomUUID()];
  const control = createPresetControl({stateDir,roots,resolveOwner: id => ({project:roots[ids.indexOf(id)]})});
  t.after(()=>control.close());
  const meta = i => ({conversationId:ids[i]});
  const begin = i => control.templateBegin({action:'manage'},meta(i))._meta['gg/templateEditor'];
  const args = (e,action) => ({action,preset:'mixed-team',catalogRevision:e.catalog.revision,token:e.token,confirm:true});
  const stale=begin(0);
  await assert.rejects(control.templateApply(args(begin(0),'clear_default'),meta(1)));
  await control.templateApply(args(begin(0),'clear_default'),meta(0));
  await assert.rejects(control.templateApply(args(stale,'set_default'),meta(0)),/Stale/);
  assert.equal(control.defaultPreset(meta(0)).id,'仅主管');
  assert.equal(begin(1).catalog.defaultTemplate,null);
  const selected=await control.templateApply(args(begin(0),'set_default'),meta(0));
  assert.equal(selected._meta['gg/templateCatalog'].defaultTemplate,'mixed-team');
  assert.equal(begin(1).catalog.defaultTemplate,'mixed-team');
});
