/**
 * Source-only trusted-controller adapter, NOT a model tool or HTTP endpoint.
 * The caller must gate start({ userGesture: true }) on an explicit UI action;
 * the boolean is an assertion, not authentication. Never expose this object to
 * untrusted tools. Only that trusted caller receives authUrl and may explicitly
 * open it; do not log, persist, broadcast, or automatically open it.
 *
 * transport.request(method, params) is an initialized official Codex app-server
 * connection. Forward account/login/completed notifications to notify().
 * No token handling, logout, account replacement, or wider-access guarantee.
 */
export function createChatgptLogin({ transport }) {
  if (typeof transport?.request !== 'function') throw new TypeError('Transport required');
  let account = 'unknown';
  let phase = 'idle';
  let pending = null;
  let tail = Promise.resolve();
  const snapshot = () => Object.freeze({ account, phase });
  const serial = (operation) => {
    const result = tail.then(operation).catch(() => {
      phase = 'error';
      throw new Error('Account operation failed');
    });
    tail = result.catch(() => {});
    return result;
  };
  async function readAccount() {
    account = 'unknown';
    const response = await transport.request('account/read', { refreshToken: false });
    if (!response || typeof response.requiresOpenaiAuth !== 'boolean') {
      account = 'unknown';
      throw new Error('Invalid account response');
    }
    const value = response.account;
    account = value === null || value === undefined ? 'signedOut'
      : value.type === 'chatgpt' ? 'chatgpt'
        : value.type === 'apiKey' ? 'apiKey' : 'unsupported';
    return snapshot();
  }
  function officialUrl(value) {
    if (typeof value !== 'string') return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'auth.openai.com'
        && !url.username && !url.password && !url.port;
    } catch { return false; }
  }
  return Object.freeze({
    status: () => snapshot(),
    refresh: () => serial(readAccount),
    start: ({ userGesture } = {}) => {
      if (userGesture !== true) return Promise.reject(new Error('Explicit UI gesture required'));
      return serial(async () => {
        if (pending) return { status: snapshot() };
        await readAccount();
        if (account === 'chatgpt') {
          phase = 'idle';
          return { status: snapshot() };
        }
        if (account !== 'signedOut') {
          phase = 'blocked';
          return { status: snapshot() };
        }
        phase = 'starting';
        const response = await transport.request('account/login/start', { type: 'chatgpt' });
        if (response?.type !== 'chatgpt' || typeof response.loginId !== 'string'
            || !response.loginId) throw new Error('Invalid login response');
        pending = response.loginId;
        if (!officialUrl(response.authUrl)) {
          // Only cancel the ID returned by our own start request.
          await transport.request('account/login/cancel', { loginId: pending });
          pending = null;
          throw new Error('Invalid login URL');
        }
        phase = 'pending';
        return { status: snapshot(), authUrl: response.authUrl };
      });
    },
    cancel: () => serial(async () => {
      if (!pending) return snapshot();
      await transport.request('account/login/cancel', { loginId: pending });
      pending = null;
      phase = 'canceled';
      return snapshot();
    }),
    notify: (method, params) => {
      // Copy only correlation fields; never retain server error strings.
      const id = params?.loginId;
      const success = params?.success;
      if (method !== 'account/login/completed' || typeof id !== 'string'
          || typeof success !== 'boolean') return Promise.resolve(snapshot());
      return serial(async () => {
        if (!pending || pending !== id) return snapshot();
        pending = null;
        phase = success ? 'complete' : 'failed';
        await readAccount();
        // A success notification alone is not proof of authenticated state.
        if (success && account !== 'chatgpt') phase = 'failed';
        return snapshot();
      });
    },
  });
}
