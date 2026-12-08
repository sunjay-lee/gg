import { createSiwcAccountStore } from './siwc-account-store.mjs';
import { createSiwcTokens } from './siwc-tokens.mjs';
import { startSiwcLoopback } from './siwc-loopback.mjs';
import { fetchSiwcModels } from './siwc-models.mjs';
import { runSiwcInference } from './siwc-inference.mjs';

const unavailable = reason => ({ status: 'unavailable', reason });
const stored = c => ({
  access_token: c.accessToken, refresh_token: c.refreshToken,
  id_token: c.idToken, token_type: 'Bearer', expires_at: c.expiresAt, scopes: c.scopes,
});

/**
 * Instantiate once per plugin runtime. All injectables are trusted backend
 * capabilities, never request parameters. openAuthorization receives a secret
 * URL for a system browser only. Without that capability, connectStart returns
 * authorizationUrl exclusively to a trusted server-side redirect adapter.
 * Neither connectStart result form is an MCP DTO. No callback/code is exposed.
 * connectStart is an explicit-consent LOCAL UI operation, never a model tool.
 */
export function createSiwcSessionController({
  pluginStateDir, agentName, openAuthorization,
  store = createSiwcAccountStore({ pluginStateDir }),
  tokens = createSiwcTokens(), startLoopback = startSiwcLoopback,
  fetchModels = fetchSiwcModels, inference = runSiwcInference,
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  let generation = 0, attempt = null, disconnecting = false, closed = false;
  const current = () => store.readSession();
  function same(g, session) {
    const c = current();
    return !closed && !disconnecting && g === generation && c?.revision === session.revision && c?.id === session.id &&
      c.credentials?.access_token === session.credentials.access_token;
  }
  async function authorized(g) {
    let session = current();
    if (closed || disconnecting || !session?.credentials) return null;
    if (session.credentials.expires_at <= now() + 30) {
      const { selected } = store.beginAuthorization(session.id);
      await store.refresh(session.id, async c => stored(await tokens.refresh({
        identity: selected, refreshToken: c.refresh_token,
        idToken: c.id_token, scopes: c.scopes,
      })));
      if (g !== generation || disconnecting) return null;
      session = current();
    }
    return session?.credentials?.scopes.includes('chatgpt.tokens.use.direct') ? session : null;
  }
  return Object.freeze({
    status() {
      const s = store.snapshot();
      const c = current()?.credentials;
      return { status: closed ? 'closed' : disconnecting ? 'disconnecting' : c ? 'connected' : 'signed_out',
        sharing: !!c?.scopes.includes('chatgpt.tokens.use.direct'), ...s };
    },
    async connectStart({ consent = false, accountId } = {}) {
      if (!consent || disconnecting || closed) {
        return unavailable('explicit_local_consent_required');
      }
      const g = ++generation;
      attempt?.cancel();
      let listener;
      try {
        const pending = store.beginAuthorization(accountId);
        listener = await startLoopback({ hostId: pending.hostId, agentName, selected: pending.selected });
        if (g !== generation || disconnecting) { listener.cancel(); return unavailable('stale'); }
        attempt = listener;
        // Attach before opening: browser opening can itself race a callback.
        const completion = (async () => {
          try {
            const callback = await listener.completion;
            if (g !== generation || callback.status !== 'code') return unavailable('authorization_incomplete');
            const result = await tokens.exchange({ callback });
            if (g !== generation || disconnecting) return unavailable('stale');
            store.commitAuthorization(pending.ticket, result.identity, stored(result));
            return { status: 'connected' };
          } catch { return unavailable('authorization_failed'); }
          finally { if (attempt === listener) attempt = null; }
        })();
        if (typeof openAuthorization === 'function') {
          await openAuthorization(listener.authorizationUrl);
          return { status: 'pending', completion };
        }
        // BACKEND ONLY: trusted control-page adapter may redirect the browser.
        // Never serialize this object into MCP/model-facing DTOs.
        return { status: 'pending', authorizationUrl: listener.authorizationUrl, completion };
      } catch {
        if (g === generation) generation++;
        listener?.cancel();
        return unavailable('authorization_failed');
      }
    },
    async explorerResponse(registration, options) {
      const g = generation;
      const session = await authorized(g);
      if (!session || registration !== session.id || !same(g, session)) throw Error('Explorer authorization unavailable');
      const catalog = await fetchModels({ accessToken: session.credentials.access_token });
      const model = catalog.models?.find(row => row.slug === options.model);
      if (!model || (options.effort !== undefined && !model.efforts?.includes(options.effort)) || !same(g,session))
        throw Error('Explorer model or account changed');
      const { explorerResponse } = await import('./explorer-app-server.mjs');
      const data = await explorerResponse({ ...options, onPreview: options.onPreview && (delta => {
        if (!same(g, session)) throw Error('Explorer account changed');
        options.onPreview(delta);
      }), token: session.credentials.access_token });
      if (!same(g, session)) throw Error('Explorer account changed');
      return data;
    },
    async catalog() {
      const g = generation;
      try {
        const session = await authorized(g);
        if (!session || !same(g, session)) return { ...unavailable('authorization_required'), models: [] };
        const result = await fetchModels({ accessToken: session.credentials.access_token });
        return same(g, session) ? result : { ...unavailable('stale'), models: [] };
      } catch { return { ...unavailable('catalog_unavailable'), models: [] }; }
    },
    async run(selectedSlug, input, { expectedRegistrationId, effort, signal } = {}) {
      const g = generation;
      try {
        const session = await authorized(g);
        if (!session || !same(g, session)) return unavailable('authorization_required');
        if (expectedRegistrationId !== undefined && expectedRegistrationId !== session.id) {
          return unavailable('registration_mismatch');
        }
        // Always fresh, never reuse a previous account's catalog or a fallback.
        const catalog = await fetchModels({ accessToken: session.credentials.access_token });
        if (!same(g, session)) return unavailable('stale');
        const result = await inference({ accessToken: session.credentials.access_token,
          catalog, selectedSlug, input, ...(signal ? { signal } : {}), ...(effort === undefined ? {} : { effort }) });
        return same(g, session) ? (result.status === 'completed'
          ? { ...result, registrationId: session.id } : result) : unavailable('stale');
      } catch { return unavailable('request_failed'); }
    },
    async disconnect() {
      if (closed) return unavailable('closed');
      if (disconnecting) return unavailable('disconnect_in_progress');
      disconnecting = true;
      generation++;
      attempt?.cancel(); attempt = null;
      try {
        // Snapshot ONLY this plugin's tokens before deleting locally. Clear
        // immediately, including pending callbacks; remote failure cannot undo it.
        const session = current();
        store.disconnect(session.id ?? undefined, { expectedRevision: session.revision });
        let confirmed = false;
        if (session.credentials) {
          try { confirmed = (await tokens.revoke({ clientId: session.credentials.clientId,
            refreshToken: session.credentials.refresh_token })).status === 'confirmed'; }
          catch {}
        }
        return { status: 'signed_out', localDisconnected: true,
          upstreamRevocation: confirmed ? 'confirmed' : 'not_confirmed' };
      } catch { return unavailable('local_disconnect_failed'); }
      finally { disconnecting = false; }
    },
    close() {
      closed = true;
      generation++;
      attempt?.cancel(); attempt = null;
      // Runtime shutdown is NOT user signout: keep persisted registrations/tokens.
      return { status: 'closed' };
    },
  });
}
