import { createServer } from 'node:http';
import { prepareSiwcAuthorization } from './siwc-authorization.mjs';

const acknowledgement = 'Request received. Return to the application. Sign-in has not been validated.';
const failure = () => new Error('Loopback authorization unavailable');
const bounded = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;

/**
 * Trusted controller only. Start after explicit UI consent. Never log or
 * broadcast authorizationUrl or completion (contains code/PKCE verifier).
 * No browser, token exchange, identity validation, or persistence occurs here.
 */
export async function startSiwcLoopback({
  hostId, agentName, selected, timeoutMs = 120000, maxRequests = 32,
} = {}) {
  if (!bounded(timeoutMs, 25, 300000) || !bounded(maxRequests, 1, 128)) throw failure();
  let attempt, timer, settled = false, requests = 0;
  let resolveCompletion;
  const completion = new Promise(resolve => { resolveCompletion = resolve; });
  const server = createServer({ maxHeaderSize: 8192 }, (request, response) => {
    const acknowledge = () => {
      response.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer', Connection: 'close',
      });
      response.end(acknowledgement);
      request.resume();
    };
    acknowledge(); // Never reflect URL, errors, codes, or success assertions.
    if (settled) return;
    if (++requests > maxRequests) return finish({ status: 'limited' });
    const target = request.url;
    if (request.method !== 'GET' || typeof target !== 'string' ||
        Buffer.byteLength(target) > 8192 || !target.startsWith('/auth/callback?') ||
        request.headers.host !== authority ||
        request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'host').length !== 1 ||
        request.headers['transfer-encoding'] !== undefined ||
        (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) return;
    try {
      const result = attempt.acceptCallback(`http://${authority}${target}`);
      finish(result);
    } catch {
      // Wrong-state/URI noise must not silently consume a valid attempt. The
      // helper consumes matching-state malformed responses; terminate those.
      const state = new URL(attempt.authorizationUrl).searchParams.get('state');
      let matching = false;
      try { matching = new URL(target, `http://${authority}`).searchParams.get('state') === state; } catch {}
      if (matching) finish({ status: 'rejected' });
    }
  });
  server.headersTimeout = 5000;
  server.maxConnections = 8;
  server.requestTimeout = 5000;
  server.timeout = 5000;
  server.keepAliveTimeout = 1;
  server.maxRequestsPerSocket = 1;
  server.on('timeout', socket => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  let authority;
  function finish(result) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close(() => resolveCompletion(result));
    server.closeIdleConnections();
    // Bound shutdown even for hostile/incomplete connections. Allow the
    // ordinary acknowledgement to flush before closing active sockets.
    const shutdown = setTimeout(() => server.closeAllConnections(), 50);
    shutdown.unref();
  }
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve);
    });
    authority = `127.0.0.1:${server.address().port}`;
    attempt = prepareSiwcAuthorization({
      hostId, agentName, selected, redirectUri: `http://${authority}/auth/callback`,
    });
    server.on('error', () => finish({ status: 'unavailable' }));
    timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
    return Object.freeze({
      authorizationUrl: attempt.authorizationUrl,
      completion,
      cancel: () => finish({ status: 'canceled' }),
    });
  } catch {
    server.close();
    server.closeAllConnections();
    throw failure();
  }
}
