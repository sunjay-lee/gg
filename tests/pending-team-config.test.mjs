import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, lstatSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { installedTemplateLibrary } from '../backend/team-template-store.mjs';
import { availableDispatchRoles, createPendingTeamConfig, createPendingTeamFirstDispatchGate, rememberPendingTeamSessionStart } from '../backend/pending-team-config.mjs';
import { requiredRoleIds } from '../plugin/mcp/roles.mjs';
import { createPresetOwnerRegistry } from '../backend/preset-owner-registry.mjs';
import { createScopedPresetEditor } from '../backend/scoped-preset-editor.mjs';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createConversationRunRouter } from '../backend/conversation-run-router.mjs';
import { issueConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';

const team = (model = null) => ({ preset: 'Chosen team',
  bindings: Object.fromEntries(requiredRoleIds.map(id => [id, { provider: 'codex', model }])) });
function setup(t) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'pending-team-')));
  let time = 1000;
  // Object identity stands in for a trusted host capability, never JSON/text.
  const credentials = new Map();
  const enroll = (scope, extra = {}) => {
    const token = {};
    credentials.set(token, { scope, enrollmentId: `enrollment:${scope}`,
      newConversation: true, alreadyBound: false, ...extra });
    return token;
  };
  const opened = [];
  const open = () => {
    const store = createPendingTeamConfig({ stateDir, now: () => time,
      verifyEnrollment: token => credentials.get(token) });
    opened.push(store); return store;
  };
  t.after(() => {
    for (const s of opened) { try { s.close(); } catch {} }
    rmSync(stateDir, { recursive: true, force: true });
  });
  return { open, enroll, credentials, stateDir, tick: n => { time += n; } };
}
test('pre-chat configuration preserves explicit subscription effort through durable claim', t => {
  const { open, enroll } = setup(t), initial = open(), config = team('sample-model');
  config.bindings.explorer.effort = 'low';
  initial.stage(config);
  initial.close();
  assert.deepEqual(open().claim(enroll('new-chat')).snapshot.bindings.explorer, config.bindings.explorer);
});
test('first-turn handoff stays private and same-chat follow-up retries until ACK', t => {
  const { open, enroll, credentials } = setup(t), s = open();
  const a = enroll('chat-a'), b = enroll('chat-b');
  const input = team();
  s.stage(input); input.bindings.explorer.model = 'changed';
  const claimed = s.claim(a);
  assert.equal(claimed.snapshot.bindings.explorer.model, null);
  assert.throws(() => { claimed.snapshot.bindings.explorer.model = 'mutated'; }, TypeError);
  assert.equal(s.pending(), null);
  assert.equal(s.claim(b), null);
  credentials.get(a).newConversation = false;
  assert.deepEqual(s.claim(a), claimed);
  assert.throws(() => s.ack(b, claimed.id), /Unknown/);
  s.ack(a, claimed.id); s.ack(a, claimed.id);
  assert.deepEqual(s.claim(a), { id: claimed.id, scope: 'chat-a', acknowledged: true, snapshot: null });
  s.stage(team('next'));
  assert.equal(s.claim(a).acknowledged, true);
  assert.equal(s.claim(b).snapshot.bindings.oracle.model, 'next');
});
test('explicit replace, stale cancel and bounded abandonment expiry', t => {
  const { open, tick } = setup(t), s = open();
  const first = s.stage(team());
  const replacement = s.stage(team('replacement'), { ttlMs: 10 });
  assert.equal(s.cancel(first.id), false);
  assert.equal(s.pending().id, replacement.id);
  tick(10);
  assert.equal(s.pending(), null);
  const next = s.stage(team());
  assert.equal(s.cancel(next.id), true);
  assert.equal(s.pending(), null);
  for (const ttlMs of [0, -1, Infinity, 86400001])
    assert.throws(() => s.stage(team(), { ttlMs }), /expiry/);
});
test('verified enrollment rejects text echoes, active and bound chats, and reused scopes', t => {
  const { open, enroll } = setup(t), s = open();
  const pending = s.stage(team());
  assert.throws(() => s.claim({ scope: 'invented', newConversation: true }), /Verified/);
  assert.equal(s.claim(enroll('active', { newConversation: false })), null);
  assert.equal(s.claim(enroll('bound', { alreadyBound: true })), null);
  assert.equal(s.pending().id, pending.id);
  const a = enroll('new');
  s.claim(a);
  assert.throws(() => s.claim(enroll('new', { enrollmentId: 'different' })), /already enrolled/);
});
test('restart before claim, after durable claim, before and after receiver ACK', t => {
  const { open, enroll, tick, stateDir } = setup(t);
  const a = enroll('target'), b = enroll('other');
  let s = open();
  const pending = s.stage(team(), { ttlMs: 20 });
  s.close(); s = open();
  assert.equal(s.pending().id, pending.id);
  const delivery = s.claim(a);
  s.close(); tick(100); s = open();
  assert.equal(s.pending(), null);
  assert.equal(s.claim(b), null);
  assert.deepEqual(s.claim(a), delivery);
  // Receiver's durable idempotency key survives an apply-before-ACK crash.
  const applied = new Map();
  const apply = h => { if (!applied.has(h.id)) applied.set(h.id, h.snapshot); };
  apply(delivery);
  s.close(); s = open();
  apply(s.claim(a));
  assert.equal(applied.size, 1);
  s.ack(a, delivery.id);
  s.close(); s = open();
  assert.equal(s.claim(a).acknowledged, true);
  assert.equal(s.claim(a).snapshot, null);
  assert.equal(lstatSync(join(stateDir, 'pending-team.sqlite')).mode & 0o077, 0);
});
test('two store instances race for one selection without duplicate delivery', t => {
  const { open, enroll } = setup(t), one = open(), two = open();
  one.stage(team());
  assert.ok(two.claim(enroll('winner')));
  assert.equal(one.claim(enroll('loser')), null);
});
test('exact role/provider shapes reject unknown and extra identifiers', t => {
  const { open } = setup(t), s = open();
  for (const change of [
    v => { v.bindings.oracle.provider = 'guessed'; },
    v => { delete v.bindings.oracle; },
    v => { v.bindings.extra = { provider: 'codex', model: null }; },
    v => { v.bindings.oracle = { provider: 'antigravity', tier: 'guessed' }; },
    v => { v.bindings.oracle.model = 'text with spaces'; },
    v => { v.preset = 'default'; },
  ]) {
    const v = team(); change(v);
    assert.throws(() => s.stage(v), /Invalid team/);
  }
  const valid = team();
  valid.bindings.oracle = { provider: 'antigravity', tier: 'inherit' };
  s.stage(valid);
  assert.deepEqual(s.pending().snapshot, valid);
});

function integration(t) {
  const base = setup(t);
  const project = join(base.stateDir, 'workspace');
  mkdirSync(project);
  const config = { stateDir: base.stateDir, key: 'a'.repeat(64), projects: [project] };
  const registry = createPresetOwnerRegistry(config);
  const gate = () => {
    const instance = createPendingTeamFirstDispatchGate(config);
    return { accept: context => instance.accept({ tool: 'team_run', ...context }) };
  };
  const id = '11111111-1111-4111-8111-111111111111';
  const other = '22222222-2222-4222-8222-222222222222';
  const editor = conversationId => createScopedPresetEditor({ project, stateDir: base.stateDir, conversationId });
  const start = conversationId => rememberPendingTeamSessionStart(config, { conversationId, workspacePaths: [project] });
  // Use real clock for the gate's shared pending database.
  const pending = createPendingTeamConfig({ stateDir: base.stateDir, verifyEnrollment: token => token });
  t.after(() => pending.close());
  return { ...base, project, config, registry, gate, id, other, editor, start, pending };
}
test('new hook enrollment plus explicit host UUID applies once; edits and follow-ups survive compaction', t => {
  const { project, stateDir, gate, id, editor, start, pending } = integration(t);
  pending.stage(team('original'), { targetConversationId: id });
  start(id);
  assert.deepEqual(gate().accept({ root: project, conversationId: id }), { applied: true });
  assert.equal(pending.pending(), null);
  const e = editor(id);
  assert.equal(e.read().active, 'Chosen team');
  e.apply({ action: 'save', ...team('edited'), revision: e.read().revision });
  // Restarted gate, repeated hook and first signed dispatch must not reapply.
  start(id);
  assert.deepEqual(gate().accept({ root: project, conversationId: id }), { applied: false });
  assert.equal(e.read().presets.find(p => p.id === 'Chosen team').bindings.oracle.model, 'edited');
  const db = new DatabaseSync(join(stateDir, 'pending-team.sqlite'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM handoffs').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM observed').get().n, 0);
  db.close();
  pending.stage(team('late'), { targetConversationId: id });
  gate().accept({ root: project, conversationId: id });
  assert.ok(pending.pending());
  assert.equal(e.read().presets.find(p => p.id === 'Chosen team').bindings.oracle.model, 'edited');
});
test('mismatched target and unknown existing dispatch cannot take selection; fresh enrollment can', t => {
  const { project, gate, id, other, start, pending, registry } = integration(t);
  pending.stage(team(), { targetConversationId: id });
  start(other);
  assert.deepEqual(gate().accept({ root: project, conversationId: other }), { applied: false });
  assert.ok(pending.pending());
  // No SessionStart evidence for intended UUID: signed dispatch is insufficient.
  assert.deepEqual(gate().accept({ root: project, conversationId: id }), { applied: false });
  assert.equal(registry.resolve(id), null);
  assert.deepEqual(gate().accept({ root: project, conversationId: id }), { applied: false });
  assert.ok(pending.pending());
  const fresh = '33333333-3333-4333-8333-333333333333';
  pending.stage(team());
  start(fresh);
  assert.deepEqual(gate().accept({ root: project, conversationId: fresh }), { applied: true });
  assert.equal(pending.pending(), null);
});
test('unknown signed scope gate creates no owner authority or pending lifecycle across restart', t => {
  const { project, gate, id, pending, registry, stateDir, config } = integration(t);
  const staged = pending.stage(team());
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(gate().accept({ root: project, conversationId: id }), { applied: false });
    assert.equal(createPresetOwnerRegistry(config).resolve(id), null);
    assert.equal(registry.pendingIdentity(id), null);
    assert.equal(registry.isPendingClosed(id), false);
    assert.equal(pending.pending().id, staged.id);
    const db = new DatabaseSync(join(stateDir, 'pending-team.sqlite'));
    assert.equal(db.prepare('SELECT count(*) AS n FROM observed WHERE scope=?').get(id).n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM handoffs WHERE scope=?').get(id).n, 0);
    db.close();
  }
});
test('already-bound and late staged scopes remain closed', t => {
  const { project, gate, id, other, start, pending, editor } = integration(t);
  start(id);
  const e = editor(id);
  e.apply({ action: 'save', ...team('existing'), revision: e.read().revision });
  pending.stage(team('pending'), { targetConversationId: id });
  assert.equal(gate().accept({ root: project, conversationId: id }).applied, false);
  assert.equal(e.read().presets.find(p => p.id === 'Chosen team').bindings.oracle.model, 'existing');
  start(other);
  gate().accept({ root: project, conversationId: other }); // wrong target closes it
  pending.stage(team('late'), { targetConversationId: other });
  assert.equal(gate().accept({ root: project, conversationId: other }).applied, false);
  assert.ok(pending.pending());
});
test('durable receiver receipt recovers apply-before-ACK without undoing intervening edits', t => {
  const { project, gate, id, start, pending, editor, registry } = integration(t);
  start(id);
  const credential = { scope: id, conversationId: id,
    enrollmentId: registry.pendingIdentity(id), newConversation: true, alreadyBound: false };
  pending.stage(team('initial'), { targetConversationId: id });
  const h = pending.claim(credential, { firstDispatch: true, requireTarget: true });
  editor(id).receivePending(h); // simulated crash before pending ACK
  const e = editor(id);
  e.apply({ action: 'save', ...team('after-crash-edit'), revision: e.read().revision });
  assert.equal(gate().accept({ root: project, conversationId: id }).applied, false);
  assert.equal(e.read().presets.find(p => p.id === 'Chosen team').bindings.oracle.model, 'after-crash-edit');
  assert.equal(gate().accept({ root: project, conversationId: id }).applied, false);
});
test('SessionStart snapshots generation only and history does not burn first-run eligibility', t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pending-hook-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'state'), ledger = join(base, 'ledger');
  const pluginStateDir = join(base, 'account'), project = join(base, 'project');
  for (const p of [stateDir, ledger, pluginStateDir, project]) mkdirSync(p, { mode: 0o700 });
  assert.equal(spawnSync('git', ['init', project], { encoding: 'utf8' }).status, 0);
  const path = join(base, 'config.json');
  writeFileSync(path, JSON.stringify({ version: 1, key: 'b'.repeat(64), stateDir, ledger,
    projects: [project], experimentalTeamHistory: true, pluginAccount: true,
    modelPolicy: 'account-catalog', pluginStateDir }), { mode: 0o600 });
  const pending = createPendingTeamConfig({ stateDir, verifyEnrollment: () => null });
  t.after(() => pending.close());
  const id = '44444444-4444-4444-8444-444444444444';
  const child = '55555555-5555-4555-8555-555555555555';
  pending.stage(team('private-model'), { targetConversationId: id });
  const hook = conversationId => spawnSync(process.execPath,
    ['plugin/global/session-start.mjs', '--config', path], {
      input: JSON.stringify({ hookEventName: 'SessionStart', conversationId, workspacePaths: [project] }),
      encoding: 'utf8',
    });
  assert.equal(hook(child).status, 0);
  assert.ok(pending.pending());
  const result = hook(id);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.ok(!result.stdout.includes('private-model'));
  assert.ok(pending.pending());
  const editor = createScopedPresetEditor({ project, stateDir, conversationId: id });
  assert.equal(editor.read().active, 'default');
  const config = { stateDir, key: 'b'.repeat(64), projects: [project] };
  const gate = createPendingTeamFirstDispatchGate(config);
  assert.equal(gate.accept({ root: project, conversationId: id, tool: 'team_history' }).applied, false);
  assert.ok(pending.pending());
  assert.equal(gate.accept({ root: project, conversationId: id, tool: 'team_run' }).applied, true);
  assert.equal(editor.read().active, 'Chosen team');
  assert.equal(hook(id).status, 0);
  assert.equal(editor.read().presets.find(p => p.id === 'Chosen team').bindings.oracle.model, 'private-model');
});
test('router verifies signature first and gates receiver conflicts before worker launch', async t => {
  const { project, stateDir, config, start, id, pending } = integration(t);
  const ledger = join(stateDir, 'ledger'); mkdirSync(ledger, { mode: 0o700 });
  const toolNames = Object.fromEntries(['team_run', 'team_status', 'team_continue']
    .map(k => [k, `mcp_test_${k}`]));
  const dispatchConfig = { key: Buffer.from(config.key, 'hex'), ledger, roots: [project], toolNames };
  const codexBin = realpathSync(process.execPath);
  const router = createConversationRunRouter({ dispatchConfig, stateDir, codexBin,
    allowedCodexBins: [codexBin], model: 'pinned-model' });
  t.after(() => router.close());
  const staged = pending.stage(team('conflicting-model'), { targetConversationId: id });
  start(id);
  const context = { conversationId: id, workspacePaths: [project],
    toolName: toolNames.team_run, args: { role: 'explorer', goal: 'test' } };
  await assert.rejects(router.dispatch(context)); // unsigned cannot consume
  assert.equal(pending.pending().id, staged.id);
  const stamp = issueConversationToolDispatch(dispatchConfig, context);
  await assert.rejects(router.dispatch({ ...context, args: { ...context.args, stamp } }));
  assert.equal(pending.pending(), null); // target-scoped durable handoff, not lost
  const db = new DatabaseSync(join(stateDir, 'pending-team.sqlite'));
  assert.equal(db.prepare('SELECT acked FROM handoffs WHERE scope=?').get(id).acked, 0);
  db.close();
  const childKey = createHash('sha256').update(JSON.stringify([project, id])).digest('hex');
  assert.equal(existsSync(join(stateDir, childKey)), false);
});
test('enrolled generation cannot consume replacement, cancellation, expiry or later stage', t => {
  for (const mode of ['replace', 'cancel', 'expire', 'later']) {
    const { project, id, start, pending, gate, editor, stateDir } = integration(t);
    const first = mode === 'later' ? null : pending.stage(team('first'));
    start(id);
    if (mode === 'replace' || mode === 'later') pending.stage(team('second'));
    if (mode === 'cancel') pending.cancel(first.id);
    if (mode === 'expire') {
      const db = new DatabaseSync(join(stateDir, 'pending-team.sqlite'));
      db.prepare('UPDATE pending SET expires=0').run(); db.close();
    }
    // Hook replay/restart cannot refresh enrollment to a later generation.
    start(id);
    for (const tool of ['team_history', 'team_status', 'team_continue'])
      assert.equal(gate().accept({ root: project, conversationId: id, tool }).applied, false);
    assert.equal(gate().accept({ root: project, conversationId: id }).applied, false);
    assert.equal(editor(id).read().active, 'default');
    if (mode === 'replace' || mode === 'later') assert.ok(pending.pending());
  }
});
test('first eligible coordinator run wins one shared generation across restart', t => {
  const { project, id, other, start, pending, gate, editor } = integration(t);
  pending.stage(team('one-window'));
  start(id); start(other);
  assert.equal(gate().accept({ root: project, conversationId: id, tool: 'team_history' }).applied, false);
  assert.equal(gate().accept({ root: project, conversationId: other }).applied, true);
  assert.equal(gate().accept({ root: project, conversationId: id }).applied, false);
  assert.equal(editor(id).read().active, 'default');
  assert.equal(editor(other).read().active, 'Chosen team');
});

test('new chats snapshot the global default, an empty library starts coordinator-only, and one-shot selections take precedence', t => {
  const { config, project, start, editor, gate, pending } = integration(t);
  const library = installedTemplateLibrary(config.stateDir, 'catalog-model');
  const dispatch = (id, roles) => {
    start(id);
    assert.deepEqual(availableDispatchRoles(config,project,id), roles);
    gate().accept({root:project,conversationId:id,tool:'team_history',forPlanning:true});
    assert.deepEqual(availableDispatchRoles(config,project,id), roles);
    assert.ok(editor(id).hasConversationState());
  };
  const snapshot = id => {
    const view=editor(id).read();
    return view.presets.find(p=>p.id===view.active);
  };
  dispatch('first', ['explorer','reviewer','oracle']);
  const initial = snapshot('first');
  const off = {provider:'disabled'}, native = {provider:'antigravity',tier:'flash'};
  const bindings = {explorer:native,reviewer:off,oracle:off};
  let catalog = library.create({name:'Solo',bindings,revision:library.list().revision});
  catalog = library.setDefault('Solo',catalog.revision);
  const secondProject=join(config.stateDir,'another-project');
  mkdirSync(secondProject);
  const multi={...config,projects:[project,secondProject]};
  rememberPendingTeamSessionStart(multi,{conversationId:'other-project-chat',workspacePaths:[secondProject]});
  createPendingTeamFirstDispatchGate(multi).accept({root:secondProject,conversationId:'other-project-chat',tool:'team_run'});
  assert.deepEqual(availableDispatchRoles(multi,secondProject,'other-project-chat'),['explorer']);
  dispatch('solo',['explorer']);
  catalog = library.update({name:'Solo',bindings:{...bindings,explorer:off,oracle:native},revision:catalog.revision});
  dispatch('edited',['oracle']);
  assert.deepEqual(snapshot('solo').bindings.explorer,native);
  pending.stage(team('one-time'));
  dispatch('staged',['explorer','reviewer','oracle']);
  assert.equal(snapshot('staged').id,'Chosen team');
  catalog = library.setDefault(null,catalog.revision);
  dispatch('cleared',[]);
  catalog = library.setDefault('Solo',catalog.revision);
  catalog = library.delete({name:'Solo',revision:catalog.revision,confirm:true});
  assert.equal(library.list(project).defaultTemplate,null);
  dispatch('deleted',[]);
  library.delete({name:'mixed-team',revision:catalog.revision,confirm:true});
  assert.deepEqual(installedTemplateLibrary(config.stateDir).list(project).templates,[]);
  dispatch('empty',[]);
  assert.deepEqual(snapshot('first'),initial);
  assert.equal(snapshot('empty').id,'仅主管');
});
