import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runScopedSiwc, activeInstructions } from '../plugin/mcp/siwc-run.mjs';
import { createConversationRunRouter } from '../backend/conversation-run-router.mjs';
import { issueConversationToolDispatch } from '../backend/conversation-tool-dispatch.mjs';
import { presetStore } from '../plugin/mcp/presets.mjs';
import { validTeamSnapshot } from '../plugin/mcp/presets.mjs';

const previous = {
  executor: 'siwc', persistentThread: false, siwcRegistrationId: 'verified-registration',
  messages: ['PRIVATE COMPATIBILITY LOG'],
  retainedDialogue: { turns: [{ status: 'completed', goal: { text: 'retained goal' },
    assistantReply: { items: [{ text: 'retained canonical reply' }] } }] },
};
test('preset effort survives snapshot and continuation exactly; omission stays omitted', async () => {
  const bindings = Object.fromEntries(['explorer', 'reviewer', 'oracle'].map(role => [role,
    { provider: 'codex', model: 'exact-slug', effort: 'low' }]));
  assert.equal(validTeamSnapshot({ preset: 'effort', bindings }), true);
  assert.equal(validTeamSnapshot({ preset: 'effort', bindings: {
    ...bindings, explorer: { provider: 'antigravity', tier: 'flash', effort: 'low' },
  } }), false);
  await runScopedSiwc({ previous: { ...previous, requestedEffort: 'low' },
    selectedSlug: 'exact-slug', effort: 'low', goal: 'next', snapshot: '', role: 'explorer',
    controller: { async run(_, __, options) {
      assert.equal(options.effort, 'low');
      return { status: 'completed', registrationId: 'verified-registration' };
    } },
  });
  await assert.rejects(runScopedSiwc({ previous: { ...previous, requestedEffort: 'low' },
    selectedSlug: 'exact-slug', effort: 'high', controller: { run() { assert.fail(); } } }));
});
test('trusted controller receives selected slug, scoped plaintext and retained context only', async () => {
  let calls = 0;
  const result = await runScopedSiwc({
    controller: { async run(slug, input, options) {
      calls++;
      assert.equal(slug, 'exact-slug');
      assert.deepEqual(options, { expectedRegistrationId: 'verified-registration' });
      assert.match(input, /retained canonical reply/u);
      assert.match(input, /FILE bounded.txt/u);
      assert.doesNotMatch(input, /PRIVATE COMPATIBILITY LOG/u);
      return { status: 'completed', registrationId: 'verified-registration', answer: 'answer' };
    } },
    previous, selectedSlug: 'exact-slug', goal: 'next goal', snapshot: 'FILE bounded.txt\ntext', role: 'reviewer',
  });
  assert.equal(calls, 1);
  assert.equal(result.answer, 'answer');
});

test('large candidate follow-up keeps the complete current packet within the transcript byte budget', async () => {
  const snapshot='候'.repeat(21000);
  const prior={...previous,retainedDialogue:{turns:[{status:'completed',goal:{text:'old'},assistantReply:{items:[{text:'older-reply'.repeat(1200)}]}}]}};
  await runScopedSiwc({ previous:prior,selectedSlug:'exact-slug',role:'reviewer',goal:'Audit',snapshot,
    controller:{ async run(_,input) {
      assert.ok(Buffer.byteLength(input)<=65536);
      assert.ok(input.endsWith(snapshot));
      assert.doesNotMatch(input,/older-reply/);
      return {status:'completed',registrationId:'verified-registration'};
    } },
  });
});

test('no migration, model substitution, oversized input, or unproven account continuation', async () => {
  const base = { selectedSlug: 'exact-slug', goal: 'goal', snapshot: '', role: 'explorer',
    controller: { run() { assert.fail('must not call'); } } };
  for (const bad of [{ ...previous, executor: 'codex', threadId: 'legacy' },
    { ...previous, siwcRegistrationId: undefined }]) {
    await assert.rejects(runScopedSiwc({ ...base, previous: bad }));
  }
  await assert.rejects(runScopedSiwc({ ...base, selectedSlug: null }));
  await assert.rejects(runScopedSiwc({ ...base, snapshot: 'x'.repeat(65_536) }));
  for (const registrationId of [undefined, 'other-registration']) {
    await assert.rejects(runScopedSiwc({ ...base, previous,
      controller: { async run() { return { status: 'completed', registrationId }; } } }));
  }
});

test('router SIWC opt-in uses scoped jobs, no Codex fallback; native Gemini and legacy history survive', async t => {
  // Store deliberately rejects any "opencode" ancestry. This synthetic empty
  // plugin directory contains no credentials and cannot issue network requests.
  const dir = mkdtempSync('/tmp/siwc-scoped-fixture-');
  const root = join(dir, 'project'), stateDir = join(dir, 'jobs'), ledger = join(dir, 'ledger'),
    siwcStateDir = join(dir, 'plugin-private');
  for (const path of [root, stateDir, ledger, siwcStateDir]) mkdirSync(path, { mode: 0o700 });
  const toolNames = Object.fromEntries(['team_run', 'team_status', 'team_continue'].map(k => [k, `mcp_${k}`]));
  const config = { key: Buffer.alloc(32, 9), roots: [root], ledger, toolNames };
  const router = createConversationRunRouter({
    dispatchConfig: config, stateDir, siwcStateDir, model: 'exact-slug', waitMs: 1000,
    codexBin: '/never-run-this-codex',
  });
  t.after(async () => { await router.close(); rmSync(dir, { recursive: true, force: true }); });
  const signed = (conversationId, tool, args) => {
    const context = { workspacePaths: [root], conversationId, toolName: toolNames[tool], args };
    return { ...context, args: { ...args, stamp: issueConversationToolDispatch(config, context) } };
  };
  const first = (await router.dispatch(signed('A', 'team_run', {
    goal: 'empty account must fail closed', role: 'explorer', files: [],
  }))).structuredContent;
  assert.equal(first.executor, 'siwc');
  assert.equal(first.status, 'failed');
  assert.equal(first.persistentThread, false);
  assert.equal(first.continuationMode, 'retained_transcript');
  assert.equal(first.threadId, undefined);
  assert.equal(first.siwcRegistrationId, undefined);
  await assert.rejects(router.dispatch(signed('B', 'team_status', { job_id: first.id })));
  const scope = createHash('sha256').update('agent-team/conversation/v1\0').update('A').digest('hex');
  presetStore(root, stateDir, scope).save({ preset: 'native', bindings: {
    explorer: { provider: 'antigravity', tier: 'flash' },
    reviewer: { provider: 'codex', model: 'exact-slug' },
    oracle: { provider: 'codex', model: 'exact-slug' },
  } });
  const native = (await router.dispatch(signed('A', 'team_run', {
    goal: 'native', role: 'explorer', files: [],
  }))).structuredContent;
  assert.equal(native.dispatch, 'host_required');
  assert.equal(native.started, false);
  const id = '11111111-1111-4111-8111-111111111111';
  const legacy = { id, project: root, conversationScope: scope, status: 'completed',
    executor: 'codex', threadId: 'legacy-thread', persistentThread: true, role: 'explorer',
    messages: ['Legacy preserved'], updatedAt: new Date().toISOString() };
  writeFileSync(join(stateDir, `${id}.json`), JSON.stringify(legacy), { mode: 0o600 });
  assert.equal((await router.dispatch(signed('A', 'team_status', { job_id: id }))).structuredContent.messages[0], 'Legacy preserved');
  await assert.rejects(router.dispatch(signed('A', 'team_continue', {
    job_id: id, goal: 'do not migrate', role: 'explorer', files: [],
  })));
  writeFileSync(join(stateDir, `${id}.json`), JSON.stringify({
    ...legacy, executor: 'siwc', persistentThread: false, siwcRegistrationId: 'backend-only-proof',
  }), { mode: 0o600 });
  const publicStatus = await router.dispatch(signed('A', 'team_status', { job_id: id }));
  assert.equal(JSON.stringify(publicStatus).includes('backend-only-proof'), false);
  presetStore(root, stateDir, scope).save({ preset: 'effort', bindings: Object.fromEntries(
    ['explorer', 'reviewer', 'oracle'].map(role => [role, { provider: 'codex', model: 'exact-slug', effort: 'low' }]),
  ) });
  const bin = realpathSync(process.execPath);
  const legacyRouter = createConversationRunRouter({
    dispatchConfig: config, stateDir, codexBin: bin, allowedCodexBins: [bin],
  });
  try {
    await assert.rejects(legacyRouter.dispatch(signed('A', 'team_run', {
      goal: 'must refuse effort on legacy path', role: 'reviewer', files: [],
    })));
  } finally { await legacyRouter.close(); }
});

test('active updates replace stale inference with ordered instructions on the same scoped snapshot', async () => {
  const instructions = activeInstructions('original');
  const requests = [];
  let release;
  const controller = { async run(model, input, options) {
    requests.push({ model, input, options });
    if (requests.length === 1) await new Promise(resolve => { release = resolve; });
    return { status: 'completed', registrationId: 'verified-registration',
      answer: input.includes('latest') ? 'corrected' : 'stale' };
  }};
  const work = instructions.generate((goal, signal) => runScopedSiwc({ previous,
    selectedSlug: 'pinned', role: 'explorer', snapshot: 'fixed source', goal, signal, controller }));
  instructions.amend('first correction');
  instructions.amend('latest');
  assert.equal(requests[0].options.signal.aborted, true);
  release();
  assert.equal((await work).result.answer, 'corrected');
  assert.equal(requests.length, 2);
  assert.match(requests[1].input, /original[\s\S]*first correction[\s\S]*latest[\s\S]*fixed source/);
  assert.equal(requests[1].options.expectedRegistrationId, 'verified-registration');
  assert.throws(() => instructions.amend('too late'));
});
