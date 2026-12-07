import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSiwcSessionController } from '../backend/siwc-session-controller.mjs';
import { fetchSiwcModels } from '../backend/siwc-models.mjs';
import { runSiwcInference } from '../backend/siwc-inference.mjs';
import { createSiwcAccountStore } from '../backend/siwc-account-store.mjs';

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siwc-controller-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let authorize, revokeStatus = 'confirmed', models = ['allowed'], calls = 0, efforts;
  const requests = [];
  const revoked = [];
  const transport = async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer mock-access');
    if (url.endsWith('/models')) return Response.json({ models: models.map(slug =>
      ({ slug, display_name: slug, visibility: 'list',
        ...(efforts === undefined ? {} : { supported_reasoning_levels: efforts.map(effort => ({ effort })) }) })) });
    calls++;
    requests.push(JSON.parse(init.body));
    assert.equal(JSON.parse(init.body).model, 'allowed');
    return new Response(`data: ${JSON.stringify({ type: 'response.completed',
      response: { status: 'completed', model: 'allowed',
        output: [{ type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: 'offline answer' }] }] } })}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } });
  };
  const controller = createSiwcSessionController({
    pluginStateDir: dir, agentName: 'Test plugin',
    // Actual loopback and authorization preparation; fake token exchange is the
    // explicit offline cryptographic boundary (no real accounts or credentials).
    openAuthorization: async value => {
      authorize = new URL(value);
      const callback = new URL(authorize.searchParams.get('redirect_uri'));
      callback.search = new URLSearchParams({ state: authorize.searchParams.get('state'),
        code: 'mock-code', client_id: 'mock-issued-client' });
      await fetch(callback);
    },
    tokens: {
      async exchange({ callback }) {
        const identity = await callback.bindIdentity(async requirements => ({
          iss: requirements.issuer, aud: requirements.audience,
          sub: 'mock-verified-subject', nonce: requirements.nonce, exp: 9999999999,
        }));
        return { identity, accessToken: 'mock-access', refreshToken: 'mock-refresh',
          idToken: 'mock-id', expiresAt: 9999999999, scopes: ['chatgpt.tokens.use.direct'] };
      },
      async revoke(c) { revoked.push(c); return { status: revokeStatus }; },
    },
    fetchModels: args => fetchSiwcModels({ ...args, fetchImpl: transport }),
    inference: args => runSiwcInference({ ...args, fetchImpl: transport }),
    ...options,
  });
  return { controller, dir, revoked, requests, calls: () => calls,
    setEfforts: value => { efforts = value; },
    setModels: value => { models = value; },
    unconfirm: () => { revokeStatus = 'unconfirmed'; } };
}
async function connect(c, accountId) {
  const pending = await c.connectStart({ consent: true, accountId });
  assert.equal(pending.status, 'pending');
  assert.deepEqual(await pending.completion, { status: 'connected' });
}

test('independent plugin state ignores unrelated existing HOME credentials', async t => {
  const { controller: c, dir } = setup(t);
  const home = path.join(dir, 'unrelated-home');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const auth = path.join(home, '.codex', 'auth.json');
  fs.writeFileSync(auth, '{"access_token":"unrelated-secret"}');
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.equal(c.status().status, 'signed_out');
    assert.equal((await c.catalog()).status, 'unavailable');
    assert.equal((await c.run('allowed', 'hello')).status, 'unavailable');
    assert.equal((await c.connectStart()).status, 'unavailable');
    await connect(c);
    assert.equal(c.status().sharing, true);
    assert.doesNotMatch(JSON.stringify(c.status()), /mock-access|mock-refresh|mock-id|mock-issued|mock-verified/);
    assert.equal(fs.readFileSync(auth, 'utf8'), '{"access_token":"unrelated-secret"}');
  } finally {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
  }
});

test('controller validates effort against fresh catalog and forwards only explicit choice', async t => {
  const f = setup(t);
  await connect(f.controller);
  f.setEfforts(['low', 'high']);
  assert.equal((await f.controller.run('allowed', 'synthetic', { effort: 'low' })).status, 'completed');
  assert.deepEqual(f.requests[0].reasoning, { effort: 'low' });
  f.setEfforts(['high']);
  assert.equal((await f.controller.run('allowed', 'synthetic', { effort: 'low' })).reason, 'invalid_effort');
  assert.equal(f.calls(), 1);
  assert.equal((await f.controller.run('allowed', 'synthetic')).status, 'completed');
  assert.equal(Object.hasOwn(f.requests[1], 'reasoning'), false);
});

test('catalog, locked selection, inference and no stale catalog fallback', async t => {
  const f = setup(t);
  await connect(f.controller);
  assert.equal((await f.controller.catalog()).models[0].slug, 'allowed');
  assert.equal((await f.controller.run('locked', 'hello')).reason, 'invalid_selection');
  assert.equal(f.calls(), 0);
  assert.equal((await f.controller.run('allowed', 'hello')).answer, 'offline answer');
  f.setModels([]);
  assert.equal((await f.controller.run('allowed', 'hello')).reason, 'invalid_selection');
  assert.equal(f.calls(), 1);
});

test('plugin-only revocation outcomes and local clear', async t => {
  const f = setup(t);
  await connect(f.controller);
  assert.equal((await f.controller.disconnect()).upstreamRevocation, 'confirmed');
  assert.deepEqual(f.revoked, [{ clientId: 'mock-issued-client', refreshToken: 'mock-refresh' }]);
  assert.equal(f.controller.status().status, 'signed_out');
  assert.doesNotMatch(fs.readFileSync(path.join(f.dir, 'siwc-accounts.json'), 'utf8'), /mock-access|mock-refresh|mock-id"/);
  await connect(f.controller, f.controller.status().accounts[0].id);
  f.unconfirm();
  assert.equal((await f.controller.disconnect()).upstreamRevocation, 'not_confirmed');
  assert.equal((await f.controller.run('allowed', 'hello')).reason, 'authorization_required');
});

test('disconnect ignores outstanding inference results', async t => {
  let finish;
  const f = setup(t, { inference: () => new Promise(resolve => { finish = resolve; }) });
  await connect(f.controller);
  const pending = f.controller.run('allowed', 'hello');
  // Wait for the injected inference entry without network or clock polling.
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  await f.controller.disconnect();
  finish({ status: 'completed', answer: 'stale answer' });
  assert.deepEqual(await pending, { status: 'unavailable', reason: 'stale' });
});

test('expected registration enforced and successful attribution is backend-only opaque ID', async t => {
  const f = setup(t);
  await connect(f.controller);
  const id = f.controller.status().activeId;
  assert.equal((await f.controller.run('allowed', 'hi', {
    expectedRegistrationId: 'different-registration',
  })).reason, 'registration_mismatch');
  assert.equal(f.calls(), 0);
  const result = await f.controller.run('allowed', 'hi', { expectedRegistrationId: id });
  assert.equal(result.registrationId, id);
  assert.equal(result.status, 'completed');
});

test('backend redirect mode and close cancel pending without deleting credentials', async t => {
  const f = setup(t);
  await connect(f.controller);
  const c = createSiwcSessionController({ pluginStateDir: f.dir, agentName: 'Test plugin' });
  assert.equal((await c.connectStart()).status, 'unavailable');
  const pending = await c.connectStart({ consent: true, accountId: c.status().activeId });
  assert.equal(new URL(pending.authorizationUrl).hostname, 'auth.openai.com');
  assert.deepEqual(c.close(), { status: 'closed' });
  assert.equal((await pending.completion).status, 'unavailable');
  assert.equal(f.controller.status().status, 'connected');
  assert.equal((await c.run('allowed', 'hello')).status, 'unavailable');
  assert.equal((await c.connectStart({ consent: true })).status, 'unavailable');
  assert.equal(f.revoked.length, 0);
});

function addRegistration(store, clientId) {
  const p = store.beginAuthorization();
  return store.commitAuthorization(p.ticket, {
    hostId: p.hostId, issuer: 'https://auth.openai.com', subject: 'other-subject', clientId,
  }, { access_token: 'other-access', refresh_token: 'other-refresh', id_token: 'other-id',
    token_type: 'Bearer', expires_at: 9999999999, scopes: ['chatgpt.tokens.use.direct'] });
}

test('selected-only disconnect preserves other registration and rejects cross-process pending callback', async t => {
  const f = setup(t);
  await connect(f.controller);
  const first = f.controller.status().activeId;
  const store = createSiwcAccountStore({ pluginStateDir: f.dir });
  const other = addRegistration(store, 'other-client');
  const pending = store.beginAuthorization(other.id);
  await f.controller.disconnect();
  assert.equal(store.readCredentials(other.id), null);
  assert.equal(store.readCredentials(first).access_token, 'mock-access');
  assert.deepEqual(f.revoked, [{ clientId: 'other-client', refreshToken: 'other-refresh' }]);
  assert.throws(() => store.commitAuthorization(pending.ticket, {
    ...pending.selected, hostId: pending.hostId,
  }, { access_token: 'stale', refresh_token: 'stale', id_token: 'stale',
    token_type: 'Bearer', expires_at: 9999999999, scopes: [] }));
});

test('cross-process revision changes suppress in-flight results even for same access token', async t => {
  let finish;
  const f = setup(t, { inference: () => new Promise(resolve => { finish = resolve; }) });
  await connect(f.controller);
  const pending = f.controller.run('allowed', 'hello');
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  const store = createSiwcAccountStore({ pluginStateDir: f.dir });
  const session = store.readSession();
  const p = store.beginAuthorization(session.id);
  store.commitAuthorization(p.ticket, { ...p.selected, hostId: p.hostId }, session.credentials);
  finish({ status: 'completed', answer: 'stale' });
  assert.equal((await pending).reason, 'stale');
});
