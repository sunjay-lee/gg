import { createPublicKey, verify } from 'node:crypto';

// Official OSS sign-in / profiles-and-sessions docs and issuer discovery:
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
// https://auth.openai.com/.well-known/openid-configuration
const ISSUER = 'https://auth.openai.com';
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
const REVOCATION = `${ISSUER}/api/accounts/oauth/revoke`;
const RESOURCE = 'https://api.openai.com/v1';
const fail = () => { throw new Error('SIWC token operation rejected'); };
const text = value => typeof value === 'string' && value.length > 0
  && value.length <= 16384 && !/[\s\x00-\x1f\x7f]/u.test(value);
const client = value => text(value) && value !== 'dynamic_agent_client';

/**
 * Backend-only, stateless credential adapter. Never persist or log its results.
 * Caller serializes refreshes and atomically replaces credentials afterwards.
 * fetchImpl is a trusted test/transport seam, never user-controlled.
 */
export function createSiwcTokens({
  fetchImpl = globalThis.fetch, timeoutMs = 10000, maxResponseBytes = 262144,
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  if (typeof fetchImpl !== 'function' || typeof now !== 'function'
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000
      || !Number.isInteger(maxResponseBytes) || maxResponseBytes < 1
      || maxResponseBytes > 1048576) fail();

  async function request(url, form, revoke = false) {
    const controller = new AbortController();
    let timer, reader;
    try {
      return await Promise.race([
        new Promise((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error()); }, timeoutMs);
        }),
        (async () => {
          const response = await fetchImpl(url, {
            method: form ? 'POST' : 'GET', redirect: 'error',
            credentials: 'omit', cache: 'no-store', signal: controller.signal,
            headers: { Accept: 'application/json',
              ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
            ...(form ? { body: new URLSearchParams(form).toString() } : {}),
          });
          if (response.redirected || (response.url && response.url !== url)) fail();
          // Revocation success is an empty 200, including already-invalid tokens.
          // Never read or expose an error body.
          if (revoke) {
            try { void Promise.resolve(response.body?.cancel()).catch(() => {}); } catch {}
            return response.status === 200;
          }
          if (response.status !== 200) fail();
          const length = response.headers?.get('content-length');
          if (length && (!/^\d+$/u.test(length) || Number(length) > maxResponseBytes)) fail();
          if (!response.body?.getReader) fail();
          reader = response.body.getReader();
          const chunks = [];
          let size = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxResponseBytes) fail();
            chunks.push(Buffer.from(value));
          }
          return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        })(),
      ]);
    } catch { fail(); } finally {
      clearTimeout(timer);
      controller.abort();
      try { void Promise.resolve(reader?.cancel()).catch(() => {}); } catch {}
    }
  }

  async function verifyIdentity(idToken, { audience, nonce, subject } = {}) {
    try {
      if (!client(audience) || !text(idToken) || idToken.length > 16384) fail();
      const parts = idToken.split('.');
      if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/u.test(p))) fail();
      const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (header.alg !== 'RS256' || !text(header.kid) || header.crit !== undefined) fail();
      // No attacker-selected jku/x5u endpoints; retrieve fresh keys per validation.
      const keys = (await request(JWKS)).keys;
      if (!Array.isArray(keys) || keys.length > 100) fail();
      const matches = keys.filter(k => k.kid === header.kid);
      if (matches.length !== 1) fail();
      const jwk = matches[0];
      if (jwk.kty !== 'RSA' || (jwk.alg && jwk.alg !== 'RS256')
          || (jwk.use && jwk.use !== 'sig')
          || (jwk.key_ops && (!Array.isArray(jwk.key_ops) || !jwk.key_ops.includes('verify')))) fail();
      const key = createPublicKey({ key: jwk, format: 'jwk' });
      if (key.asymmetricKeyDetails?.modulusLength < 2048
          || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key,
            Buffer.from(parts[2], 'base64url'))) fail();
      const time = now();
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!Number.isFinite(time) || claims.iss !== ISSUER || !text(claims.sub)
          || !audiences.length || audiences.some(a => !text(a)) || !audiences.includes(audience)
          || (audiences.length > 1 && claims.azp !== audience)
          || (claims.azp !== undefined && claims.azp !== audience)
          || !Number.isFinite(claims.exp) || claims.exp <= time
          || (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > time))
          || (nonce !== undefined && (!text(nonce) || claims.nonce !== nonce))
          || (subject !== undefined && claims.sub !== subject)) fail();
      return Object.freeze(claims);
    } catch { fail(); }
  }

  function credentials(data, identity, previous) {
    if (!text(data?.access_token) || data.token_type?.toLowerCase() !== 'bearer'
        || !Number.isFinite(data.expires_in) || data.expires_in <= 0
        || (data.refresh_token !== undefined && !text(data.refresh_token))
        || (data.scope !== undefined && typeof data.scope !== 'string')) fail();
    // Missing scope on refresh retains the previously granted scopes (RFC 6749).
    const scopes = data.scope === undefined ? (previous?.scopes ?? [])
      : [...new Set(data.scope.split(' ').filter(Boolean))];
    if (!Array.isArray(scopes) || scopes.some(s => !text(s))) fail();
    return Object.freeze({
      identity, accessToken: data.access_token,
      refreshToken: data.refresh_token ?? previous?.refreshToken ?? null,
      idToken: data.id_token ?? previous?.idToken ?? null,
      expiresAt: now() + data.expires_in,
      scopes: Object.freeze([...scopes]),
      sharing: scopes.includes('chatgpt.tokens.use.direct'),
    });
  }

  return Object.freeze({
    verifyIdentity,
    /**
     * Local disconnect remains possible regardless of this best-effort result.
     * One bounded attempt: caller may retry unconfirmed with backoff while it
     * still holds credentials. No automatic retry delays or token persistence.
     */
    async revoke({ clientId, refreshToken } = {}) {
      try {
        if (!client(clientId) || !text(refreshToken)) fail();
        const metadata = await request(DISCOVERY);
        // Exact allowlist, not merely an HTTPS or same-origin check.
        if (metadata?.issuer !== ISSUER || metadata.revocation_endpoint !== REVOCATION) fail();
        const confirmed = await request(REVOCATION, {
          token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId,
        }, true);
        return Object.freeze({ status: confirmed ? 'confirmed' : 'unconfirmed' });
      } catch {
        return Object.freeze({ status: 'unconfirmed' });
      }
    },
    // callback is the successful result of prepareSiwcAuthorization.acceptCallback.
    async exchange({ callback } = {}) {
      try {
        const form = callback?.exchange;
        if (callback?.status !== 'code' || typeof callback.bindIdentity !== 'function'
            || form?.grant_type !== 'authorization_code' || !client(form.client_id)
            || !text(form.code) || !text(form.code_verifier) || form.resource !== RESOURCE) fail();
        const uri = new URL(form.redirect_uri);
        if (uri.protocol !== 'http:' || uri.hostname !== '127.0.0.1' || !uri.port
            || uri.pathname !== '/auth/callback' || uri.search || uri.hash
            || uri.username || uri.password) fail();
        const data = await request(TOKEN, {
          grant_type: form.grant_type, client_id: form.client_id, code: form.code,
          code_verifier: form.code_verifier, redirect_uri: form.redirect_uri, resource: RESOURCE,
        });
        const identity = await callback.bindIdentity(
          requirements => verifyIdentity(data.id_token, requirements), now());
        return credentials(data, identity);
      } catch { fail(); }
    },
    async refresh({ identity, refreshToken, scopes, idToken } = {}) {
      try {
        if (identity?.issuer !== ISSUER || !client(identity.clientId)
            || !text(identity.subject) || !text(refreshToken)
            || !Array.isArray(scopes) || scopes.some(s => !text(s))) fail();
        const data = await request(TOKEN, {
          grant_type: 'refresh_token', client_id: identity.clientId,
          refresh_token: refreshToken, resource: RESOURCE,
        });
        if (data.id_token !== undefined) await verifyIdentity(data.id_token, {
          audience: identity.clientId, subject: identity.subject,
        });
        return credentials(data, Object.freeze({ ...identity }), { refreshToken, scopes, idToken });
      } catch { fail(); }
    },
  });
}
