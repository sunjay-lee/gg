import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createSiwcTokens } from '../backend/siwc-tokens.mjs';
import { prepareSiwcAuthorization } from '../backend/siwc-authorization.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' };
const claims = { iss: 'https://auth.openai.com', aud: 'oaiapp_fixture', sub: 'account', exp: 2000, nonce: 'nonce' };
function jwt(overrides = {}, header = {}) {
  const encode = x => Buffer.from(JSON.stringify(x)).toString('base64url');
  const input = `${encode({ alg: 'RS256', kid: 'fixture', ...header })}.${encode({ ...claims, ...overrides })}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}
const response = x => new Response(JSON.stringify(x));
const requirements = { audience: claims.aud, nonce: claims.nonce };
test('generated RSA identity and rejected claim/key/signature variants', async () => {
  const api = createSiwcTokens({ now: () => 1000, fetchImpl: async () => response({ keys: [jwk] }) });
  assert.equal((await api.verifyIdentity(jwt(), requirements)).sub, 'account');
  for (const bad of [
    jwt({ iss: 'https://evil.invalid' }), jwt({ aud: 'other' }), jwt({ exp: 999 }),
    jwt({ nonce: 'wrong' }), jwt({ sub: '' }), jwt({ nbf: 1001 }),
    jwt({ aud: [claims.aud, 'other'] }), jwt({}, { alg: 'HS256' }),
    jwt({}, { kid: 'missing' }), jwt({}, { crit: ['unknown'] }),
    `${jwt().split('.').slice(0, 2).join('.')}.AAAA`,
  ]) await assert.rejects(api.verifyIdentity(bad, requirements), /SIWC token operation rejected/);
});

test('exchange integrates nonce/account binding and token-granted scopes only', async () => {
  const attempt = prepareSiwcAuthorization({
    hostId: 'urn:uuid:fixture', agentName: 'Fixture',
    redirectUri: 'http://127.0.0.1:1455/auth/callback',
    selected: { issuer: claims.iss, subject: claims.sub, clientId: claims.aud },
  });
  const url = new URL(attempt.authorizationUrl);
  const callback = attempt.acceptCallback(`http://127.0.0.1:1455/auth/callback?code=fixture&state=${url.searchParams.get('state')}&scope=chatgpt.tokens.use.direct`);
  const calls = [];
  const api = createSiwcTokens({
    now: () => 1000,
    fetchImpl: async (endpoint, options) => {
      calls.push({ endpoint, options });
      return response(endpoint.endsWith('jwks.json') ? { keys: [jwk] } : {
        access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer',
        expires_in: 3600, scope: 'openid',
        id_token: jwt({ nonce: url.searchParams.get('nonce') }),
      });
    },
  });
  const result = await api.exchange({ callback });
  assert.equal(result.identity.subject, claims.sub);
  assert.equal(result.sharing, false);
  assert.equal(result.expiresAt, 4600);
  assert.equal(calls[0].endpoint, 'https://auth.openai.com/api/accounts/oauth/token');
  assert.equal(new URLSearchParams(calls[0].options.body).get('client_id'), claims.aud);
  assert.ok(calls.every(c => c.options.redirect === 'error'));
});

test('refresh rotation, scope retention/reduction and identity substitution rejection', async () => {
  const identity = { issuer: claims.iss, subject: claims.sub, clientId: claims.aud };
  const previous = { identity, refreshToken: 'old', scopes: ['chatgpt.tokens.use.direct'] };
  let payload = { access_token: 'access', refresh_token: 'new', token_type: 'Bearer', expires_in: 60 };
  const api = createSiwcTokens({ now: () => 1000, fetchImpl: async (url, options) => {
    if (url.endsWith('jwks.json')) return response({ keys: [jwk] });
    const form = new URLSearchParams(options.body);
    assert.equal(form.get('refresh_token'), 'old');
    assert.equal(form.has('scope'), false);
    return response(payload);
  } });
  assert.equal((await api.refresh(previous)).refreshToken, 'new');
  assert.equal((await api.refresh(previous)).sharing, true);
  payload = { ...payload, scope: 'openid' };
  assert.equal((await api.refresh(previous)).sharing, false);
  payload = { ...payload, id_token: jwt({ sub: 'different' }) };
  await assert.rejects(api.refresh(previous), /SIWC token operation rejected/);
});

test('bounded failures redact upstream secrets and reject redirects/oversize/duplicate keys', async () => {
  for (const fetchImpl of [
    async () => { throw new Error('SECRET'); },
    async () => new Response('SECRET', { status: 302 }),
    async () => response({ keys: [jwk, jwk] }),
    async () => new Response('x'.repeat(300000)),
    async () => new Promise(() => {}),
  ]) {
    const api = createSiwcTokens({ fetchImpl, timeoutMs: 20, now: () => 1000 });
    await assert.rejects(api.verifyIdentity(jwt(), requirements),
      error => error.message === 'SIWC token operation rejected');
  }
});

const discovery = 'https://auth.openai.com/.well-known/openid-configuration';
const revocation = 'https://auth.openai.com/api/accounts/oauth/revoke';
const revokeInput = { clientId: claims.aud, refreshToken: 'fixture-refresh-secret' };
test('revoke validates discovery and posts only plugin credentials; empty 200 confirms', async () => {
  const calls = [];
  const api = createSiwcTokens({ fetchImpl: async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    if (url === discovery) return response({ issuer: claims.iss, revocation_endpoint: revocation });
    assert.equal(url, revocation);
    assert.equal(options.method, 'POST');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), {
      client_id: claims.aud, token: revokeInput.refreshToken, token_type_hint: 'refresh_token',
    });
    return new Response(null, { status: 200 });
  } });
  assert.deepEqual(await api.revoke(revokeInput), { status: 'confirmed' });
  assert.deepEqual(calls, [discovery, revocation]);
});

test('revoke fails closed before sending credentials to untrusted discovery destinations', async () => {
  for (const metadata of [
    { issuer: 'https://evil.invalid', revocation_endpoint: revocation },
    { issuer: claims.iss, revocation_endpoint: 'http://auth.openai.com/api/accounts/oauth/revoke' },
    { issuer: claims.iss, revocation_endpoint: `${revocation}?secret=1` },
    { issuer: claims.iss, revocation_endpoint: 'https://evil.invalid/revoke' },
    { issuer: claims.iss },
  ]) {
    let calls = 0;
    const api = createSiwcTokens({ fetchImpl: async url => {
      calls++;
      assert.equal(url, discovery);
      return response(metadata);
    } });
    assert.deepEqual(await api.revoke(revokeInput), { status: 'unconfirmed' });
    assert.equal(calls, 1);
  }
});

test('revoke gives sanitized unconfirmed on redirects, errors and bounded timeout; never retries', async () => {
  for (const transport of [
    async () => new Response('SECRET', { status: 302 }),
    async () => new Response('SECRET', { status: 503 }),
    async () => new Response('SECRET', { status: 400 }),
    async () => { throw new Error('SECRET'); },
    async () => new Promise(() => {}),
    async () => ({ status: 200, redirected: true }),
    async () => ({ status: 200, url: 'https://evil.invalid' }),
  ]) {
    let calls = 0;
    const api = createSiwcTokens({ timeoutMs: 20, fetchImpl: async url => {
      calls++;
      return url === discovery
        ? response({ issuer: claims.iss, revocation_endpoint: revocation }) : transport();
    } });
    assert.deepEqual(await api.revoke(revokeInput), { status: 'unconfirmed' });
    assert.equal(calls, 2);
  }
  const api = createSiwcTokens({ fetchImpl: async () => assert.fail('must not fetch') });
  assert.deepEqual(await api.revoke({ ...revokeInput, clientId: 'dynamic_agent_client' }),
    { status: 'unconfirmed' });
});
