import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatgptLogin } from '../backend/chatgpt-login.mjs';

function fixture(initial = null) {
  const calls = [];
  let account = initial;
  let response = { type: 'chatgpt', loginId: 'own', authUrl: 'https://auth.openai.com/authorize?secret=private' };
  const adapter = createChatgptLogin({ transport: { async request(method, params) {
    calls.push([method, params]);
    if (method === 'account/read') return { account, requiresOpenaiAuth: true };
    if (method === 'account/login/start') return response;
    if (method === 'account/login/cancel') return { status: 'canceled' };
    throw new Error('unexpected');
  } } });
  return { adapter, calls, setAccount: value => { account = value; },
    setResponse: value => { response = value; } };
}

test('explicit gesture; exact official methods; duplicate start does not redisclose URL', async () => {
  const { adapter, calls } = fixture();
  await assert.rejects(adapter.start(), /gesture/);
  assert.equal(calls.length, 0);
  const [first, second] = await Promise.all([
    adapter.start({ userGesture: true }), adapter.start({ userGesture: true }),
  ]);
  assert.match(first.authUrl, /^https:\/\/auth.openai.com/);
  assert.equal(second.authUrl, undefined);
  assert.deepEqual(calls, [
    ['account/read', { refreshToken: false }],
    ['account/login/start', { type: 'chatgpt' }],
  ]);
  assert.deepEqual(adapter.status(), { account: 'signedOut', phase: 'pending' });
});

test('existing ChatGPT skips login; API key and other accounts block replacement', async () => {
  for (const type of ['chatgpt', 'apiKey', 'amazonBedrock']) {
    const { adapter, calls } = fixture({ type, email: 'private@example.test', planType: 'pro' });
    const result = await adapter.start({ userGesture: true });
    assert.equal(result.authUrl, undefined);
    assert.equal(calls.length, 1);
    assert.deepEqual(Object.keys(result.status), ['account', 'phase']);
  }
});

test('correlates completion, ignores stale failure, re-reads actual account', async () => {
  const { adapter, calls, setAccount } = fixture();
  await adapter.start({ userGesture: true });
  await adapter.notify('account/login/completed', { loginId: 'other', success: true });
  assert.equal(calls.length, 2);
  setAccount({ type: 'chatgpt', email: 'secret', token: 'secret' });
  await adapter.notify('account/login/completed', { loginId: 'own', success: true });
  assert.deepEqual(adapter.status(), { account: 'chatgpt', phase: 'complete' });
  await adapter.notify('account/login/completed', { loginId: 'own', success: false, error: 'secret' });
  assert.equal(adapter.status().phase, 'complete');
  assert.equal(calls.length, 3);
});

test('success without authenticated account fails; failure is sanitized and re-read', async () => {
  for (const success of [true, false]) {
    const { adapter, calls } = fixture();
    await adapter.start({ userGesture: true });
    await adapter.notify('account/login/completed', { loginId: 'own', success, error: 'secret' });
    assert.deepEqual(adapter.status(), { account: 'signedOut', phase: 'failed' });
    assert.equal(calls.at(-1)[0], 'account/read');
  }
});

test('cancel only own flow; duplicate cancel and stale completion are harmless', async () => {
  const { adapter, calls } = fixture();
  await adapter.cancel();
  await adapter.start({ userGesture: true });
  await Promise.all([adapter.cancel(), adapter.cancel()]);
  await adapter.notify('account/login/completed', { loginId: 'own', success: true });
  assert.equal(calls.filter(([method]) => method === 'account/login/cancel').length, 1);
  assert.deepEqual(calls.at(-1), ['account/login/cancel', { loginId: 'own' }]);
  assert.equal(adapter.status().phase, 'canceled');
});

test('rejects nonofficial URLs without exposing server data', async () => {
  for (const authUrl of ['http://auth.openai.com/a', 'https://auth.openai.com.evil.test',
    'https://user@auth.openai.com', 'https://auth.openai.com:444', 'not a URL']) {
    const { adapter, setResponse, calls } = fixture();
    setResponse({ type: 'chatgpt', loginId: 'own', authUrl });
    await assert.rejects(adapter.start({ userGesture: true }), { message: 'Account operation failed' });
    assert.deepEqual(calls.at(-1), ['account/login/cancel', { loginId: 'own' }]);
    assert.equal(JSON.stringify(adapter.status()).includes(authUrl), false);
  }
});

test('transport errors are sanitized', async () => {
  const adapter = createChatgptLogin({ transport: { async request() { throw new Error('token/email/url'); } } });
  await assert.rejects(adapter.start({ userGesture: true }), { message: 'Account operation failed' });
  assert.deepEqual(adapter.status(), { account: 'unknown', phase: 'error' });
});

test('completion received while start response is in flight is correlated after start', async () => {
  let release;
  let announce;
  const started = new Promise(resolve => { announce = resolve; });
  const response = new Promise(resolve => { release = resolve; });
  let reads = 0;
  const adapter = createChatgptLogin({ transport: { async request(method) {
    if (method === 'account/read') {
      return { requiresOpenaiAuth: true, account: reads++ ? { type: 'chatgpt' } : null };
    }
    if (method === 'account/login/start') { announce(); return response; }
    throw new Error('unexpected');
  } } });
  const start = adapter.start({ userGesture: true });
  await started;
  const completed = adapter.notify('account/login/completed', { loginId: 'own', success: true });
  release({ type: 'chatgpt', loginId: 'own', authUrl: 'https://auth.openai.com/authorize' });
  await start;
  await completed;
  assert.deepEqual(adapter.status(), { account: 'chatgpt', phase: 'complete' });
});
