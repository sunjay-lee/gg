import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { prepareSiwcAuthorization } from '../backend/siwc-authorization.mjs';

const options = { hostId: 'urn:uuid:host', agentName: 'Agent Team', redirectUri: 'http://127.0.0.1:54321/auth/callback' };
const prepare = extra => prepareSiwcAuthorization({ ...options, ...extra });
function callback(attempt, extra = {}) {
  const request = new URL(attempt.authorizationUrl);
  const url = new URL(options.redirectUri);
  url.search = new URLSearchParams({ state: request.searchParams.get('state'), code: 'private-code', client_id: 'oaiapp_issued', ...extra });
  return url.href;
}
const valid = requirements => ({ iss: requirements.issuer, aud: requirements.audience,
  nonce: requirements.nonce, sub: 'verified-subject', exp: 2000 });

test('first-time official dynamic registration; unique state/nonce/S256 and exact exchange inputs', async () => {
  const attempt = prepare(), second = prepare();
  const url = new URL(attempt.authorizationUrl);
  assert.equal(url.origin + url.pathname, 'https://auth.openai.com/api/accounts/authorize');
  for (const [key, value] of Object.entries({ client_id: 'dynamic_agent_client',
    ext_agent_host_id: options.hostId, agent_name_hint: options.agentName, response_type: 'code',
    redirect_uri: options.redirectUri, code_challenge_method: 'S256', resource: 'https://api.openai.com/v1' })) {
    assert.equal(url.searchParams.get(key), value);
  }
  assert.equal(url.searchParams.get('scope'), 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
  for (const key of ['state', 'nonce', 'code_challenge']) {
    assert.notEqual(url.searchParams.get(key), new URL(second.authorizationUrl).searchParams.get(key));
  }
  const result = attempt.acceptCallback(callback(attempt));
  assert.equal(result.exchange.client_id, 'oaiapp_issued');
  assert.equal(result.exchange.redirect_uri, options.redirectUri);
  assert.equal(createHash('sha256').update(result.exchange.code_verifier).digest('base64url'),
    url.searchParams.get('code_challenge'));
  assert.deepEqual(await result.bindIdentity(valid, 1000),
    { issuer: 'https://auth.openai.com', subject: 'verified-subject', clientId: 'oaiapp_issued', hostId: options.hostId });
  assert.throws(() => attempt.acceptCallback(callback(attempt)));
});

test('loopback and exact callback URI/state; malformed callbacks cannot consume valid attempt', () => {
  for (const redirectUri of ['http://localhost:54321/auth/callback', 'https://127.0.0.1:54321/auth/callback',
    'http://127.0.0.1/auth/callback', 'http://127.0.0.1:54321/callback', options.redirectUri + '?x=1']) {
    assert.throws(() => prepare({ redirectUri }));
  }
  const attempt = prepare();
  for (const value of [callback(attempt, { state: 'forged' }), callback(attempt).replace(':54321', ':54322'),
    callback(attempt) + '&state=duplicate', callback(attempt) + '&code=duplicate', callback(attempt) + '#fragment']) {
    assert.throws(() => attempt.acceptCallback(value));
  }
  assert.equal(attempt.acceptCallback(callback(attempt)).status, 'code');
});

test('validated OAuth error consumes attempt without code exchange; incomplete registration rejected', () => {
  const attempt = prepare();
  assert.deepEqual(attempt.acceptCallback(callback(attempt, { error: 'access_denied' })), { status: 'denied' });
  assert.throws(() => attempt.acceptCallback(callback(attempt)));
  for (const client_id of ['', 'dynamic_agent_client']) {
    const current = prepare();
    assert.throws(() => current.acceptCallback(callback(current, { client_id })));
  }
  const missing = prepare(), url = new URL(callback(missing));
  url.searchParams.delete('client_id');
  assert.throws(() => missing.acceptCallback(url.href));
});

test('returning registration retains exact issued ID and verified account identity', async () => {
  const selected = { clientId: 'oaiapp_saved', issuer: 'https://auth.openai.com', subject: 'verified-subject' };
  const attempt = prepare({ selected });
  const request = new URL(attempt.authorizationUrl);
  assert.equal(request.searchParams.get('client_id'), selected.clientId);
  assert.equal(request.searchParams.has('agent_name_hint'), false);
  const url = new URL(callback(attempt));
  url.searchParams.delete('client_id');
  const result = attempt.acceptCallback(url.href);
  assert.equal(result.exchange.client_id, selected.clientId);
  assert.equal((await result.bindIdentity(valid, 1000)).subject, selected.subject);
  await assert.rejects(result.bindIdentity(r => ({ ...valid(r), sub: 'other' }), 1000));
  const mismatch = prepare({ selected });
  assert.throws(() => mismatch.acceptCallback(callback(mismatch)));
  assert.throws(() => prepare({ selected: { ...selected, clientId: 'dynamic_agent_client' } }));
});

test('identity validator boundary rejects unsigned/invalid identity claims and sanitizes errors', async () => {
  const attempt = prepare(), result = attempt.acceptCallback(callback(attempt));
  for (const override of [{ iss: 'https://evil.test' }, { aud: 'other' }, { nonce: 'wrong' },
    { exp: 1000 }, { exp: undefined }, { sub: '' }]) {
    await assert.rejects(result.bindIdentity(r => ({ ...valid(r), ...override }), 1000), /Authorization rejected/);
  }
  await assert.rejects(result.bindIdentity(undefined), /Authorization rejected/);
  await assert.rejects(result.bindIdentity(() => { throw Error('PRIVATE_TOKEN'); }), { message: 'Authorization rejected' });
});
