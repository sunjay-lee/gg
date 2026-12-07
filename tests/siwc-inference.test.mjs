import test from 'node:test';
import assert from 'node:assert/strict';
import { runSiwcInference } from '../backend/siwc-inference.mjs';

const catalog = { status: 'ready', models: [{ slug: 'selected', display_name: 'Label' }] };
const frame = (value) => `data: ${JSON.stringify(value)}\n\n`;
const completed = { type: 'response.completed', response: {
  status: 'completed', model: 'server-revision',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Canonical answer' }] }],
} };
const response = (text) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });
const run = (text, extra = {}) => runSiwcInference({
  accessToken: 'fixture-secret', catalog, selectedSlug: 'selected', input: 'Scoped question',
  fetchImpl: async () => response(text), ...extra,
});

test('reasoning effort is explicit and catalog validated before request', async () => {
  const result = await run('', {
    effort: 'low', catalog: { status: 'ready', models: [{ slug: 'selected', efforts: ['low'] }] },
    fetchImpl: async (_, options) => {
      assert.deepEqual(JSON.parse(options.body).reasoning, { effort: 'low' });
      return response(frame(completed));
    },
  });
  assert.equal(result.requestedEffort, 'low');
  for (const effort of ['high', null, '', 'x'.repeat(33), 'low\n']) {
    assert.equal((await run('', { effort,
      fetchImpl: () => assert.fail('unadvertised effort must not fetch'),
    })).reason, 'invalid_effort');
  }
});

test('fixed eligible request and canonical terminal answer, not deltas or thread identity', async () => {
  let calls = 0;
  const result = await run('', { fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer fixture-secret');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(JSON.parse(options.body), {
      model: 'selected', input: [{ role: 'user', content: 'Scoped question' }], store: false, stream: true,
    });
    return response(frame({ type: 'response.output_text.delta', delta: 'Not canonical' }) + frame(completed));
  } });
  assert.equal(calls, 1);
  assert.deepEqual(result, { status: 'completed', requestedModel: 'selected', reportedModel: 'server-revision', answer: 'Canonical answer' });
});

test('late usage failure overrides deltas and completion; incomplete and explicit errors never succeed', async () => {
  for (const code of ['subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable']) {
    const result = await run(frame(completed) + frame({ type: 'response.failed', response: { error: { code } } }));
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, code);
    assert.equal(result.answer, null);
  }
  assert.equal((await run(frame({ type: 'response.incomplete' }))).status, 'incomplete');
  const result = await run(frame({ type: 'error', message: 'fixture-secret' }));
  assert.equal(result.status, 'failed');
  assert.equal(JSON.stringify(result).includes('fixture-secret'), false);
});

test('EOF, malformed and interrupted streams are not completion', async () => {
  for (const text of ['', 'data: [DONE]\n\n', frame({ type: 'response.output_text.delta', delta: 'partial' }),
    'data: invalid\n\n', frame(completed).trimEnd(), frame(completed) + 'data: {']) {
    assert.equal((await run(text)).status, 'error');
  }
});

test('observed public SIWC HTTP 200 without Content-Type still requires valid SSE completion', async () => {
  // Regression fixture: controlled gpt-6.2-sol request returned a readable,
  // nonredirected HTTP 200 with no Content-Type. Never infer success from HTTP.
  const withoutContentType = (text) => new Response(new TextEncoder().encode(text));
  const result = await run('', { fetchImpl: async () => withoutContentType(frame(completed)) });
  assert.deepEqual(result, {
    status: 'completed', requestedModel: 'selected', reportedModel: 'server-revision', answer: 'Canonical answer',
  });
  for (const text of ['', '{"output":"not SSE"}', 'data: invalid\n\n',
    frame({ type: 'response.output_text.delta', delta: 'partial' })]) {
    assert.equal((await run('', { fetchImpl: async () => withoutContentType(text) })).status, 'error');
  }
  const failed = await run('', { fetchImpl: async () => withoutContentType(frame(completed)
    + frame({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_unavailable' } } })) });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'subscription_sharing_usage_unavailable');
  assert.equal(failed.answer, null);
});

test('chunked UTF8, CRLF and comments are parsed', async () => {
  const text = ': keepalive\r\n\r\n' + frame(completed).replace(/\n/gu, '\r\n');
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  assert.equal((await run('', { fetchImpl: async () => new Response(body, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  }) })).status, 'completed');
});

test('rejects invalid selection and unbounded/nonplaintext input before fetch', async () => {
  for (const extra of [
    { catalog: { status: 'unavailable', models: [] } }, { selectedSlug: 'Label' },
    { input: { text: 'not plaintext' } }, { input: 'x'.repeat(65_537) },
    { input: '' }, { accessToken: 'bad\r\ntoken' }, { timeoutMs: 0 },
  ]) {
    const result = await run('', { ...extra, fetchImpl: () => assert.fail('no call') });
    assert.notEqual(result.status, 'completed');
  }
});

test('HTTP, redirects, secret exceptions, size bounds and timeout fail without retry', async () => {
  for (const reply of [new Response('', { status: 500 }), new Response('', { status: 302 }),
    new Response('{}'), { redirected: true, status: 200 },
    { status: 200, url: 'https://evil.example/' }]) {
    let calls = 0;
    assert.equal((await run('', { fetchImpl: async () => { calls++; return reply; } })).status, 'error');
    assert.equal(calls, 1);
  }
  assert.equal((await run('', { fetchImpl: async () => new Response('', { status: 401 }) })).status, 'unavailable');
  assert.equal((await run(frame(completed), { maxResponseBytes: 8 })).reason, 'response_too_large');
  assert.equal((await run('', { fetchImpl: () => new Promise(() => {}), timeoutMs: 10 })).reason, 'timeout');
  const body = new ReadableStream({ start() {} });
  assert.equal((await run('', { fetchImpl: async () => new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  }), timeoutMs: 10 })).reason, 'timeout');
  const result = await run('', { fetchImpl: async () => { throw new Error('fixture-secret'); } });
  assert.equal(JSON.stringify(result).includes('fixture-secret'), false);
});
