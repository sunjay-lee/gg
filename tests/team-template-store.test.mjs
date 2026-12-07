import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, realpathSync, chmodSync, readdirSync, lstatSync, existsSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { createTeamTemplateStore } from '../backend/team-template-store.mjs';
import { createScopedPresetEditor } from '../backend/scoped-preset-editor.mjs';
import { requiredRoleIds } from '../plugin/mcp/roles.mjs';

const bindings = model => Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model }]));
function setup(t) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'team-template-')));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const project = join(stateDir, 'project'); mkdirSync(project);
  const library = createTeamTemplateStore({ stateDir, ownerId: 'local-owner' });
  const conversation = () => createScopedPresetEditor({ project, stateDir, conversationId: randomUUID() });
  return { stateDir, project, library, conversation };
}
test('detached whole-team selections isolate conversations, library updates and previous bindings', t => {
  const { library, conversation, project } = setup(t);
  const original = bindings(null);
  library.save({ name: 'Reusable team', bindings: original, revision: library.list().revision });
  const a = conversation(), b = conversation();
  const select = editor => editor.apply({ action: 'save', ...library.snapshot('Reusable team'), revision: editor.read().revision });
  select(a); select(b);
  const earlierJobBindings = structuredClone(a.read().presets.find(p => p.id === 'Reusable team').bindings);
  a.apply({ action: 'save', preset: 'Reusable team', bindings: bindings('local'), revision: a.read().revision });
  assert.deepEqual(b.read().presets.find(p => p.id === 'Reusable team').bindings, original);
  assert.deepEqual(library.get('Reusable team').bindings, original);
  assert.deepEqual(earlierJobBindings, original);
  const c = conversation();
  select(c);
  assert.deepEqual(c.read().presets.find(p => p.id === 'Reusable team').bindings, original);
  library.save({ name: 'Reusable team', bindings: bindings('updated'), revision: library.list().revision });
  assert.deepEqual(b.read().presets.find(p => p.id === 'Reusable team').bindings, original);
  assert.deepEqual(c.read().presets.find(p => p.id === 'Reusable team').bindings, original);
  assert.deepEqual(readdirSync(project), []);
});
test('owner isolation, deterministic revisions and stale explicit saves', t => {
  const { stateDir, library } = setup(t);
  const peer = createTeamTemplateStore({ stateDir, ownerId: 'local-owner' });
  const other = createTeamTemplateStore({ stateDir, ownerId: 'other-owner' });
  const before = library.list();
  assert.deepEqual(peer.list(), before);
  library.save({ name: 'Team', bindings: bindings(null), revision: before.revision });
  assert.throws(() => peer.save({ name: 'Team', bindings: bindings('stale'), revision: before.revision }), /Stale/);
  assert.deepEqual(library.get('Team').bindings, bindings(null));
  assert.deepEqual(other.list().templates, []);
  const copy = library.snapshot('Team');
  copy.bindings.explorer.model = 'mutated';
  assert.equal(library.get('Team').bindings.explorer.model, null);
  assert.throws(() => library.get('missing'), /Unknown/);
});
test('confirmed CAS deletion leaves detached snapshots/defaults unchanged', t => {
  const { library, conversation, stateDir } = setup(t);
  library.seedBuiltIn({ bindings: bindings(null), revision: library.list().revision });
  library.save({ name: 'Custom', bindings: bindings('exact'), revision: library.list().revision });
  const editor = conversation(), inherited = conversation();
  editor.apply({ action: 'save', ...library.snapshot('Custom'), revision: editor.read().revision });
  const privateBefore = editor.read(), inheritedBefore = inherited.read();
  const earlierJob = structuredClone(privateBefore.presets);
  const before = library.list();
  for (const args of [
    { name: 'Custom', revision: before.revision, confirm: false },
    { name: 'Custom', revision: before.revision },
    { name: 'missing', revision: before.revision, confirm: true },
    { name: 'Custom', revision: 'stale', confirm: true },
    { name: 'Custom', revision: before.revision, confirm: true, extra: true },
  ]) assert.throws(() => library.delete(args));
  assert.deepEqual(library.list(), before);
  const peer = createTeamTemplateStore({ stateDir, ownerId: 'local-owner' });
  const after = library.delete({ name: 'Custom', revision: before.revision, confirm: true });
  assert.deepEqual(after.templates.map(t => t.id), ['mixed-team']);
  assert.notEqual(after.revision, before.revision);
  assert.throws(() => peer.delete({ name: 'Custom', revision: before.revision, confirm: true }), /Stale/);
  assert.deepEqual(editor.read(), privateBefore);
  assert.deepEqual(inherited.read(), inheritedBefore);
  assert.deepEqual(privateBefore.presets, earlierJob);
  assert.throws(() => library.snapshot('Custom'), /Unknown/);
});
test('shared validation forbids extra data, default mutation and invalid bindings; private storage', t => {
  const { stateDir, library } = setup(t);
  const before = library.list();
  for (const name of ['default', 'Default', 'DEFAULT', 'Mixed-Team', 'MIXED-TEAM']) {
    for (const method of ['save', 'create', 'update']) assert.throws(() =>
      library[method]({ name, bindings: bindings(null), revision: before.revision }), /Protected/);
    assert.throws(() => library.delete({ name, revision: before.revision, confirm: true }));
  }
  for (const args of [
    { name: 'default', bindings: bindings(null) },
    { name: '../path', bindings: bindings(null) },
    { name: 'Team', bindings: { ...bindings(null), job: 'secret' } },
    { name: 'Team', bindings: { ...bindings(null), explorer: { provider: 'codex', model: null, credentials: 'secret' } } },
    { name: 'Team', bindings: bindings(null), jobs: [] },
    { name: 'Team', bindings: {} },
  ]) assert.throws(() => library.save({ ...args, revision: before.revision }));
  assert.deepEqual(library.list(), before);
  library.save({ name: 'Team', bindings: bindings(null), revision: before.revision });
  function check(path) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name), stat = lstatSync(child);
      assert.equal(stat.mode & 0o077, 0);
      if (entry.isDirectory()) check(child);
    }
  }
  check(join(stateDir, 'team-templates'));
  chmodSync(stateDir, 0o755);
  assert.throws(() => createTeamTemplateStore({ stateDir, ownerId: 'owner' }), /private/);
});

test('named definitions retain partial overrides, resolve bases/defaults, and keep snapshots detached', t => {
  const { library, conversation, stateDir } = setup(t);
  library.seedBuiltIn({ bindings: bindings('install'), revision: library.list().revision });
  library.create({ name: 'Base', bindings: bindings('base'), revision: library.list().revision });
  const definition = { base: 'Base', agents: { reviewer: { provider: 'antigravity', tier: 'pro' } } };
  library.create({ name: 'Child', definition, revision: library.list().revision });
  assert.deepEqual(library.get('Child').definition, definition);
  assert.equal(library.get('Child').bindings.explorer.model, 'base');
  const editor = conversation();
  editor.apply({ action: 'save', ...library.snapshot('Child'), revision: editor.read().revision });
  const before = editor.read();
  library.update({ name: 'Base', bindings: bindings('updated'), revision: library.list().revision });
  assert.equal(library.get('Child').bindings.explorer.model, 'updated');
  assert.deepEqual(editor.read(), before);
  library.update({ name: 'Child', definition: { base: 'Base', agents: {} }, revision: library.list().revision });
  assert.equal(library.get('Child').bindings.reviewer.model, 'updated');
  library.update({ name: 'Child', definition: { base: null, agents: {} }, revision: library.list().revision });
  assert.deepEqual(library.get('Child').bindings, bindings('install'));
  const reopened = createTeamTemplateStore({ stateDir, ownerId: 'local-owner', builtInBindings: bindings('install') });
  assert.deepEqual(reopened.list(), library.list());
  assert.deepEqual(reopened.get('Child').definition, { base: null, agents: {} });
});

test('definition graph rejects dangling/cyclic/unknown-role writes and preserves child settings on deletion', t => {
  const { library } = setup(t);
  library.create({ name: 'Base', bindings: bindings(null), revision: library.list().revision });
  library.create({ name: 'Child', definition: { base: 'Base', agents: {} }, revision: library.list().revision });
  const before = library.list();
  for (const definition of [
    { base: 'Child', agents: {} }, { base: 'missing', agents: {} },
    { base: null, agents: { orchestrator: { provider: 'codex', model: null } } },
    { base: null, agents: { reviewer: { provider: 'unknown', model: null } } },
    { base: null, agents: {}, extra: true },
  ]) {
    assert.throws(() => library.update({ name: 'Base', definition, revision: before.revision }));
    assert.deepEqual(library.list(), before);
  }
  const prior = library.get('Child').bindings;
  library.delete({ name: 'Base', revision: before.revision, confirm: true });
  assert.deepEqual(library.get('Child').bindings, prior);
  assert.equal(library.get('Child').definition.base, null);
  assert.throws(() => library.update({ name: 'Child', definition: { base: 'Base', agents: {} },
    bindings: bindings(null), revision: before.revision }));
});

test('legacy full-binding library is read without migration; explicit write migrates with stable CAS', t => {
  const { stateDir, library } = setup(t);
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const owner = hash(['agent-team/template-owner/v1', 'local-owner']);
  const directory = join(stateDir, 'team-templates', owner);
  const legacy = presetStore(`agent-team/template-owner/v1:${owner}`, directory);
  legacy.save({ preset: 'Legacy', bindings: bindings('legacy') });
  const target = join(stateDir, 'team-templates', 'owners', 'local-owner', 'templates.json');
  const before = library.list();
  assert.equal(existsSync(target), false);
  assert.deepEqual(library.get('Legacy').bindings, bindings('legacy'));
  assert.equal(existsSync(target), false);
  library.create({ name: 'Derived', definition: { base: 'Legacy', agents: {} }, revision: before.revision });
  assert.equal(existsSync(target), true);
  assert.equal(library.get('Derived').bindings.explorer.model, 'legacy');
  assert.throws(() => library.update({ name: 'Legacy', bindings: bindings('stale'), revision: before.revision }), /Stale/);
});

test('primary human JSON is provisioned once, hot reloads edits/replacements, and fails closed until repair', t => {
  const { stateDir } = setup(t);
  const options = { stateDir, ownerId: `local-user:${process.getuid()}`, builtInBindings: bindings('install') };
  const library = createTeamTemplateStore(options);
  const target = join(stateDir, 'team-templates', 'templates.json');
  assert.equal(existsSync(target), true);
  assert.deepEqual(JSON.parse(readFileSync(target)), { version: 2, templates: { 'mixed-team': { base: null, agents: bindings('install') } } });
  const text = value => JSON.stringify(value, null, 2) + '\n';
  const human = { version: 1, templates: { Human: { base: 'mixed-team',
    agents: { reviewer: { provider: 'antigravity', tier: 'pro' } } } } };
  const before = library.list();
  writeFileSync(target, text(human), { mode: 0o600 });
  assert.equal(library.get('Human').bindings.explorer.model, 'install');
  assert.throws(() => library.create({ name: 'Mouse', bindings: bindings(null), revision: before.revision }), /Stale/);
  const replacement = `${target}.replacement`;
  human.templates.Human.agents = {};
  writeFileSync(replacement, text(human), { mode: 0o600 }); renameSync(replacement, target);
  assert.equal(library.get('Human').bindings.reviewer.model, 'install');
  for (const invalid of ['{', text({ version: 1, templates: {
    Human: { base: 'Human', agents: {} },
  } }), text({ version: 1, templates: { 'Mixed-Team': { base: null, agents: {} } } })]) {
    writeFileSync(target, invalid);
    const reopened = createTeamTemplateStore(options); // Invalid data must not block unrelated startup.
    assert.throws(() => reopened.list());
    assert.throws(() => library.create({ name: 'Never overwrite', bindings: bindings(null), revision: before.revision }));
    assert.equal(readFileSync(target, 'utf8'), invalid);
  }
  writeFileSync(target, text(human));
  assert.equal(library.get('Human').bindings.reviewer.model, 'install');
  assert.deepEqual(createTeamTemplateStore(options).list(), library.list());
});

test('v1 mixed-team can be edited, deleted last and recreated after reopening', t => {
  const { stateDir } = setup(t);
  const options = { stateDir, ownerId: 'local-user:'+process.getuid(), builtInBindings: bindings('install') };
  const library = createTeamTemplateStore(options);
  const target = join(stateDir,'team-templates','templates.json');
  writeFileSync(target,JSON.stringify({version:1,templates:{}}));
  library.update({name:'mixed-team',bindings:bindings('edited'),revision:library.list().revision});
  assert.deepEqual(createTeamTemplateStore(options).get('mixed-team').bindings,bindings('edited'));
  library.delete({name:'mixed-team',confirm:true,revision:library.list().revision});
  const reopened=createTeamTemplateStore(options);
  assert.deepEqual(reopened.list().templates,[]);
  reopened.create({name:'mixed-team',definition:{base:null,agents:{}},revision:reopened.list().revision});
  assert.deepEqual(reopened.get('mixed-team').bindings,bindings('install'));
});

test('optional roles inherit, can be disabled in a derived template, and remain absent from older presets', t=>{
 const {library,conversation}=setup(t), base=bindings('chosen');
 const agents={designer:{provider:'codex',model:'ui-model'},observer:{provider:'antigravity',tier:'pro'}};
 library.create({name:'Core',bindings:base,revision:library.list().revision});
 assert.equal(library.get('Core').bindings.designer,undefined);
 library.create({name:'Extended',definition:{base:'Core',agents},revision:library.list().revision});
 library.create({name:'Solo',definition:{base:'Extended',agents:Object.fromEntries(['reviewer','oracle','observer','designer'].map(role=>[role,{provider:'disabled'}]))},revision:library.list().revision});
 const editor=conversation();editor.apply({action:'save',...library.snapshot('Solo'),revision:editor.read().revision});
 const chosen=editor.read().presets.find(p=>p.id==='Solo').bindings;
 assert.deepEqual(Object.keys(chosen).filter(role=>chosen[role].provider!=='disabled'),['explorer']);
 library.create({name:'Incomplete',definition:{base:'Solo',agents:{fixer:{provider:'codex',model:'fixer-model'}}},revision:library.list().revision});
 assert.throws(()=>editor.apply({action:'save',...library.snapshot('Incomplete'),revision:editor.read().revision}),/Reviewer/);
 assert.equal(editor.read().active,'Solo');
});

test('legacy project choices resolve to a shared default only when they agree', t => {
  const {stateDir}=setup(t);
  const store=createTeamTemplateStore({stateDir,ownerId:`local-user:${process.getuid()}`,builtInBindings:bindings('install')});
  const file=join(stateDir,'team-templates','templates.json');
  const data=JSON.parse(readFileSync(file));
  data.templates.Custom={base:null,agents:{}};
  data.defaults={all:'mixed-team',['a'.repeat(64)]:'Custom',['b'.repeat(64)]:'Custom'};
  writeFileSync(file,JSON.stringify(data));
  assert.equal(store.list().defaultTemplate,'Custom');
  data.defaults['b'.repeat(64)]=null;
  writeFileSync(file,JSON.stringify(data));
  assert.equal(store.list().defaultTemplate,null);
  store.setDefault('Custom',store.list().revision);
  assert.deepEqual(JSON.parse(readFileSync(file)).defaults,{all:'Custom'});
});
