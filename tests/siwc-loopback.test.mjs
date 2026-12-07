import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { startSiwcLoopback } from '../backend/siwc-loopback.mjs';

const config = { hostId: 'urn:uuid:test', agentName: 'Agent Team', timeoutMs: 2000 };
function callback(flow) {
  const authorization = new URL(flow.authorizationUrl);
  const url = new URL(authorization.searchParams.get('redirect_uri'));
  url.search = new URLSearchParams({ state: authorization.searchParams.get('state'),
    code: 'PRIVATE_CODE', client_id: 'oaiapp_test' });
  return url;
}
function send(url, { method = 'GET', path = url.pathname + url.search, headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, path, headers, agent: false }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ body, status: response.statusCode }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('listener is bound before URL is returned; one-shot callback and nonsecret acknowledgement', async t => {
  const flow = await startSiwcLoopback(config);
  t.after(() => flow.cancel());
  const url = callback(flow);
  assert.equal(url.hostname, '127.0.0.1');
  assert.notEqual(url.port, '');
  const browser = await send(url);
  assert.equal(browser.status, 200);
  assert.match(browser.body, /not been validated/);
  assert.doesNotMatch(browser.body, /PRIVATE_CODE|oaiapp_test/);
  const result = await flow.completion;
  assert.equal(result.status, 'code');
  assert.equal(result.exchange.code, 'PRIVATE_CODE');
  assert.equal(result.exchange.redirect_uri, url.origin + '/auth/callback');
  assert.equal(typeof result.bindIdentity, 'function');
  await assert.rejects(send(url));
  flow.cancel();
  assert.equal(await flow.completion, result);
});

test('wrong state, Host, method, path, absolute form, body and oversized URL are noise, not successful consumption', async t => {
  const flow = await startSiwcLoopback(config);
  t.after(() => flow.cancel());
  const url = callback(flow);
  const bad = new URL(url); bad.searchParams.set('state', 'wrong');
  const replies = [];
  replies.push(await send(bad));
  replies.push(await send(url, { headers: { Host: 'localhost:' + url.port } }));
  replies.push(await send(url, { method: 'POST' }));
  replies.push(await send(url, { path: '/other?' + url.searchParams }));
  replies.push(await send(url, { path: url.href }));
  replies.push(await send(url, { headers: { 'Content-Length': '1' } }));
  // The HTTP parser may reject oversized request lines before our handler.
  await assert.rejects(send(url, { path: '/auth/callback?noise=' + 'x'.repeat(8200) }));
  assert.ok(replies.every(reply => reply.body === replies[0].body));
  await send(url);
  assert.equal((await flow.completion).status, 'code');
});

test('OAuth denial and matching-state malformed callback terminate without identity validation', async () => {
  for (const mode of ['denied', 'rejected']) {
    const flow = await startSiwcLoopback(config);
    const url = callback(flow);
    if (mode === 'denied') url.searchParams.set('error', 'access_denied');
    else url.searchParams.delete('client_id');
    await send(url);
    assert.deepEqual(await flow.completion, { status: mode });
  }
});

test('competing callbacks settle only once and cancellation closes incomplete sockets', async () => {
  const flow = await startSiwcLoopback(config);
  const first = callback(flow), second = new URL(first);
  second.searchParams.set('code', 'OTHER_CODE');
  await Promise.allSettled([send(first), send(second)]);
  const result = await flow.completion;
  assert.equal(result.status, 'code');
  assert.ok(['PRIVATE_CODE', 'OTHER_CODE'].includes(result.exchange.code));
  flow.cancel();
  assert.equal(await flow.completion, result);
  const idle = await startSiwcLoopback(config);
  const url = callback(idle);
  const socket = connect({ host: '127.0.0.1', port: Number(url.port) });
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  socket.write('GET /auth/callback HTTP/1.1\r\n');
  const closed = new Promise(resolve => socket.once('close', resolve));
  idle.cancel();
  assert.deepEqual(await idle.completion, { status: 'canceled' });
  await closed;
});

test('cancel, deadline and request budget close listener; bounded configuration fails safely', async () => {
  for (const mode of ['canceled', 'timeout', 'limited']) {
    const flow = await startSiwcLoopback({ ...config, timeoutMs: mode === 'timeout' ? 25 : 2000, maxRequests: 1 });
    const url = callback(flow);
    if (mode === 'canceled') { flow.cancel(); flow.cancel(); }
    if (mode === 'limited') {
      url.searchParams.set('state', 'noise');
      await send(url);
      await send(url);
    }
    assert.deepEqual(await flow.completion, { status: mode });
    await assert.rejects(send(url));
  }
  for (const invalid of [{ timeoutMs: Infinity }, { timeoutMs: 0 }, { maxRequests: 129 }, { hostId: '' }]) {
    await assert.rejects(startSiwcLoopback({ ...config, ...invalid }), { message: 'Loopback authorization unavailable' });
  }
});
