import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { startSiwcControlPage } from '../backend/siwc-control-page.mjs';

async function fixture(t, options = {}) {
  const calls = [];
  const controller = {
    status: async () => { calls.push('status'); return 'signedOut'; },
    disconnect: async () => { calls.push('disconnect'); return { localDisconnected: true, upstreamRevocation: 'not_confirmed' }; },
    ...options.controller,
  };
  const flow = await startSiwcControlPage({ timeoutMs: 2000, ...options, controller });
  t.after(flow.close);
  return { ...flow, url: new URL(flow.controlPageUrl), calls };
}
function send(url, { path = '/', method = 'GET', body, headers = {} } = {}) {
  const encoded = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(url.origin, { path, method, agent: false,
      headers: { ...(encoded ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded), Origin: url.origin } : {}), ...headers } }, res => {
      let text = ''; res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text,
        json: () => JSON.parse(text) }));
    });
    req.on('error', reject); req.end(encoded);
  });
}
async function open(flow, headers) {
  const response = await send(flow.url, { path: flow.url.pathname, headers });
  return { response, cookie: response.headers['set-cookie']?.[0].split(';')[0],
    csrf: response.text.match(/let csrf = '([A-Za-z0-9_-]{43})'/)?.[1] };
}
function action(flow, csrf, cookie, extra = {}, headers = {}) {
  return send(flow.url, { path: '/action', method: 'POST', headers: { Cookie: cookie, ...headers },
    body: { action: 'disconnect', csrf, confirm: true, ...extra } });
}

test('path capability works without fragment; neutral root has no controls; GET/prefetch never invokes controller', async t => {
  const flow = await fixture(t);
  assert.equal(flow.url.hostname, '127.0.0.1');
  assert.equal(flow.url.hash, '');
  assert.match(flow.url.pathname, /^\/confirm\/[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(flow.url.pathname.slice(9), 'base64url').length, 32);
  const root = await send(flow.url);
  assert.equal(root.status, 200);
  assert.doesNotMatch(root.text, /<button|<script|<form|csrf/);
  assert.equal(flow.isAvailable(), true);
  const { response, csrf, cookie } = await open(flow, { Purpose: 'prefetch' });
  assert.equal(response.status, 200);
  assert.ok(csrf && cookie);
  assert.equal(flow.isAvailable(), false);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  assert.match(response.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  assert.ok(!response.text.includes(flow.url.pathname.slice(9)));
  assert.match(response.text, /if \(!event.isTrusted\) return/);
  assert.match(response.text, /confirm\('Disconnect/);
  assert.doesNotMatch(response.text, /<iframe|src=|href=|location.assign|location.hash|Continue with ChatGPT/);
  assert.equal((await open(flow)).response.status, 403);
  assert.deepEqual(flow.calls, []);
});

test('explicit confirmation requires session cookie, CSRF, strict Origin; one-use action prevents replay', async t => {
  const flow = await fixture(t), { csrf, cookie } = await open(flow);
  for (const [token, session, extra, headers] of [
    [csrf, cookie, { confirm: false }, {}], ['forged', cookie, {}, {}],
    [csrf, 'forged', {}, {}], [csrf, cookie, {}, { Origin: 'https://evil.test' }],
    [csrf, cookie, {}, { Origin: '' }], [csrf, cookie, { action: 'connect' }, {}],
  ]) assert.equal((await action(flow, token, session, extra, headers)).status, 403);
  assert.deepEqual(flow.calls, []);
  const result = await action(flow, csrf, cookie);
  assert.deepEqual(result.json(), { status: 'signedOut', localDisconnected: true, upstreamRevocation: 'not_confirmed' });
  assert.equal((await action(flow, csrf, cookie)).status, 403);
  assert.deepEqual(flow.calls, ['disconnect', 'status']);
});

test('Host, origin-form exact routes and bounds reject noise without consuming link or mutating account', async t => {
  const flow = await fixture(t);
  for (const options of [
    { path: flow.url.pathname, headers: { Host: 'localhost:' + flow.url.port } },
    { path: flow.url.href }, { path: flow.url.pathname + '?extra=1' },
    { path: flow.url.pathname, method: 'HEAD' },
    { path: '/bootstrap', method: 'POST', body: { bootstrap: flow.url.pathname.slice(9) } },
    { path: '/action', method: 'POST', body: { csrf: 'x'.repeat(3000) } },
    { path: '/action', method: 'OPTIONS' },
  ]) assert.equal((await send(flow.url, options)).status, 403);
  assert.equal(flow.isAvailable(), true);
  assert.deepEqual(flow.calls, []);
  assert.equal((await open(flow)).response.status, 200);
});

test('disconnect distinguishes verified local success and upstream uncertainty; no false success for failed clear', async t => {
  for (const dto of [
    { localDisconnected: true, upstreamRevocation: 'confirmed' },
    { localDisconnected: true, upstreamRevocation: 'not_confirmed' },
    { localDisconnected: true, upstreamRevocation: 'PRIVATE_DIAGNOSTIC' },
    undefined, null, { status: 'unavailable', reason: 'local_disconnect_failed' },
    { localDisconnected: false, upstreamRevocation: 'confirmed' }, { upstreamRevocation: 'not_confirmed' },
  ]) {
    const flow = await fixture(t, { controller: {
      status: async () => ({ email: 'PRIVATE' }), disconnect: async () => dto,
    } });
    const { csrf, cookie, response } = await open(flow);
    assert.match(response.text, /Disconnected locally; upstream revocation was not confirmed/);
    const result = await action(flow, csrf, cookie);
    if (dto?.localDisconnected === true) {
      assert.equal(result.status, 200);
      assert.deepEqual(result.json(), { status: 'unknown', localDisconnected: true,
        upstreamRevocation: dto.upstreamRevocation === 'confirmed' ? 'confirmed' : 'not_confirmed' });
    } else {
      assert.equal(result.status, 503);
      assert.deepEqual(result.json(), { status: 'unknown' });
    }
    assert.doesNotMatch(result.text, /PRIVATE|local_disconnect_failed/);
  }
  const throwing = await fixture(t, { controller: { disconnect: async () => { throw Error('PRIVATE_TOKEN'); } } });
  const { csrf, cookie } = await open(throwing);
  assert.deepEqual((await action(throwing, csrf, cookie)).json(), { status: 'unknown' });
});

test('busy action, expiry, close and request budget prevent reuse and clean up listener', async t => {
  let release;
  const flow = await fixture(t, { controller: { disconnect: () => new Promise(resolve => { release = resolve; }) } });
  const { csrf, cookie } = await open(flow);
  const pending = action(flow, csrf, cookie);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await action(flow, csrf, cookie)).status, 409);
  release({ localDisconnected: true, upstreamRevocation: 'not_confirmed' });
  assert.equal((await pending).status, 200);
  flow.close(); flow.close();
  assert.equal(flow.isAvailable(), false);
  await assert.rejects(send(flow.url));
  const expiring = await fixture(t, { timeoutMs: 25 });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(expiring.isAvailable(), false);
  await assert.rejects(send(expiring.url));
  const limited = await fixture(t, { maxRequests: 1 });
  await send(limited.url);
  await send(limited.url).catch(() => {});
  assert.equal(limited.isAvailable(), false);
  await assert.rejects(startSiwcControlPage({ controller: {}, timeoutMs: Infinity }));
});
