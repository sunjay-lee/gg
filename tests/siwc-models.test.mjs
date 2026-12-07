import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchSiwcModels, selectSiwcModel } from '../backend/siwc-models.mjs';

const token = 'fixture-secret';
const entry = (slug, display_name = slug, visibility = 'list') => ({ slug, display_name, visibility });
const fixture = (models) => async () => Response.json({ models });
const load = (fetchImpl, extra = {}) => fetchSiwcModels({ accessToken: token, fetchImpl, ...extra });

test('efforts derive only from advertised reasoning levels in server order', async () => {
  const model = { ...entry('reasoning'), supported_reasoning_levels: [
    { effort: 'low', description: 'not projected' }, { effort: 'MAX_2' },
  ] };
  const result = await load(fixture([model, entry('unknown')]));
  assert.deepEqual(result.models[0].efforts, ['low', 'MAX_2']);
  assert.equal(Object.hasOwn(result.models[1], 'efforts'), false);
  for (const levels of [[{ effort: '' }], [{ effort: 'low' }, { effort: 'low' }], 'low']) {
    assert.equal((await load(fixture([{ ...model, supported_reasoning_levels: levels }]))).status, 'error');
  }
});

test('official request, visibility, server order, and slug identity', async () => {
  const catalog = await load(async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/models');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    return Response.json({ models: [entry('z', 'Same'), entry('hidden', '', 'hide'), entry('a', 'Same')] });
  });
  assert.deepEqual(catalog.models, [{ slug: 'z', display_name: 'Same' }, { slug: 'a', display_name: 'Same' }]);
  assert.equal(selectSiwcModel(catalog, 'a').slug, 'a');
  assert.equal(selectSiwcModel(catalog, 'Same'), null);
  assert.equal(selectSiwcModel(catalog, 'missing'), null);
  const refreshed = await load(fixture([entry('a', 'Renamed'), entry('z')]));
  assert.equal(selectSiwcModel(refreshed, 'a').display_name, 'Renamed');
  assert.equal(selectSiwcModel(await load(fixture([])), 'a'), null);
});

test('empty is ready, missing token and denied access are unavailable', async () => {
  assert.deepEqual(await load(fixture([])), { status: 'ready', models: [] });
  const missing = await fetchSiwcModels({ fetchImpl: () => assert.fail('must not fetch') });
  assert.equal(missing.status, 'unavailable');
  for (const status of [401, 403]) assert.equal((await load(async () => new Response('', { status }))).status, 'unavailable');
});

test('fail closed on HTTP, redirects, malformed catalogs and duplicate identities', async () => {
  for (const response of [
    new Response('', { status: 302 }), new Response('', { status: 500 }),
    new Response('not json'), Response.json({ data: [] }),
    Response.json({ models: [entry('x'), entry('x')] }),
    Response.json({ models: [entry('', 'name')] }),
    Response.json({ models: [null] }),
    { status: 200, redirected: true },
    { status: 200, url: 'https://evil.example/v1/models' },
  ]) assert.equal((await load(async () => response)).status, 'error');
});

test('bounded streamed and declared response sizes', async () => {
  assert.equal((await load(fixture([entry('large')]), { maxResponseBytes: 8 })).reason, 'response_too_large');
  assert.equal((await load(async () => new Response('{}', {
    headers: { 'content-length': '99999999' },
  }))).reason, 'response_too_large');
});

test('deadline bounds fetch and body even when transport ignores abort', async () => {
  assert.equal((await load(() => new Promise(() => {}), { timeoutMs: 10 })).reason, 'timeout');
  const body = new ReadableStream({ start() {} });
  assert.equal((await load(async () => new Response(body), { timeoutMs: 10 })).reason, 'timeout');
});

test('no secret-bearing errors escape; no fallback requests or cached accounts', async () => {
  let calls = 0;
  const result = await load(async () => { calls++; throw new Error(token); });
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal(selectSiwcModel(result, 'x'), null);
  assert.equal((await load(fixture([entry('account-a')]))).models[0].slug, 'account-a');
  assert.deepEqual((await load(fixture([]))).models, []);
});

test('invalid limits and unsafe tokens do not reach transport', async () => {
  const fetchImpl = () => assert.fail('must not fetch');
  assert.equal((await load(fetchImpl, { timeoutMs: 0 })).status, 'error');
  assert.equal((await load(fetchImpl, { maxResponseBytes: Infinity })).status, 'error');
  assert.equal((await load(fetchImpl, { accessToken: 'bad\r\ntoken' })).status, 'unavailable');
});
