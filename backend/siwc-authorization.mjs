import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const dynamicClient = 'dynamic_agent_client';
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const text = value => typeof value === 'string' && value.length > 0
  && value.length <= 4096 && !/[\p{Cc}\p{Cf}]/u.test(value);
const reject = () => { throw new Error('Authorization rejected'); };
function issued(value) {
  if (!text(value) || value === dynamicClient) reject();
  return value;
}
function callbackUri(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
      !url.port || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/auth/callback' || url.href !== value) reject();
  return value;
}

/**
 * Pure preparation only: no listener, browser, networking, storage or tokens.
 * Trusted controller must obtain explicit user consent and start its loopback
 * listener BEFORE using authorizationUrl. Never expose/log the attempt or URL.
 * hostId is chosen/persisted by that controller, not derived from account data.
 * selected is a previously VERIFIED {clientId, issuer, subject} registration.
 * No hints accepted here: this layer deliberately retains no ID token/email.
 */
export function prepareSiwcAuthorization({ hostId, agentName, redirectUri, selected } = {}) {
  if (!text(hostId) || !text(agentName)) reject();
  callbackUri(redirectUri);
  const returning = selected === undefined ? null : {
    clientId: issued(selected?.clientId), issuer: selected?.issuer, subject: selected?.subject,
  };
  if (returning && (returning.issuer !== issuer || !text(returning.subject))) reject();
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL(`${issuer}/api/accounts/authorize`);
  const params = {
    client_id: returning?.clientId ?? dynamicClient,
    ext_agent_host_id: hostId,
    response_type: 'code', redirect_uri: redirectUri, scope, resource,
    state, nonce, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    ...(!returning ? { agent_name_hint: agentName } : {}),
  };
  url.search = new URLSearchParams(params).toString();
  let consumed = false;
  return Object.freeze({
    authorizationUrl: url.href,
    /**
     * Full absolute callback URL from the trusted listener. State/URI bind this
     * one-shot attempt. Returns exchange inputs, NOT an authenticated identity.
     * Callback scope is intentionally ignored: only token-granted scopes count.
     */
    acceptCallback(value) {
      if (consumed) reject();
      let callback;
      try { callback = new URL(value); } catch { reject(); }
      if (`${callback.origin}${callback.pathname}` !== redirectUri || callback.hash ||
          callback.username || callback.password) reject();
      for (const key of ['state', 'code', 'client_id', 'error']) {
        if (callback.searchParams.getAll(key).length > 1) reject();
      }
      const received = callback.searchParams.get('state');
      if (!text(received) || Buffer.byteLength(received) !== Buffer.byteLength(state) ||
          !timingSafeEqual(Buffer.from(received), Buffer.from(state))) reject();
      consumed = true;
      if (callback.searchParams.has('error')) return Object.freeze({ status: 'denied' });
      const code = callback.searchParams.get('code');
      if (!text(code)) reject();
      const supplied = callback.searchParams.get('client_id');
      const clientId = returning ? returning.clientId : issued(supplied);
      if (returning && supplied !== null && supplied !== clientId) reject();
      return Object.freeze({
        status: 'code',
        exchange: Object.freeze({
          grant_type: 'authorization_code', client_id: clientId, code,
          code_verifier: verifier, redirect_uri: redirectUri, resource,
        }),
        /**
         * TRUST BOUNDARY: caller supplies a real cryptographic ID-token
         * validator, not a JWT decoder or callback claims. It must verify the
         * signature with OpenAI JWKS and these requirements. This helper neither
         * fetches JWKS nor accepts/exchanges tokens. Claims checks below are
         * defense in depth, not a substitute for signature verification.
         */
        async bindIdentity(validateIdentity, nowSeconds = Math.floor(Date.now() / 1000)) {
          if (typeof validateIdentity !== 'function' || !Number.isFinite(nowSeconds)) reject();
          let claims;
          try {
            claims = await validateIdentity(Object.freeze({ issuer, audience: clientId, nonce }));
          } catch { reject(); }
          const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
          if (claims?.iss !== issuer || !audiences.includes(clientId) ||
              claims?.nonce !== nonce || !Number.isFinite(claims?.exp) ||
              claims.exp <= nowSeconds || !text(claims?.sub)) reject();
          if (returning && claims.sub !== returning.subject) reject();
          // This binding alone does NOT authorize inference. A separate layer
          // must check token-granted chatgpt.tokens.use.direct before plan use.
          return Object.freeze({ issuer, subject: claims.sub, clientId, hostId });
        },
      });
    },
  });
}
