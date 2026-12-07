import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const random = () => randomBytes(32).toString('base64url');
const same = (a, b) => typeof a === 'string' && typeof b === 'string'
  && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const safeStatus = value => ['signedOut', 'connected', 'pending', 'unknown'].includes(value) ? value : 'unknown';
const fail = () => new Error('Private control page unavailable');

function page(nonce, csrf) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Account confirmation</title></head>
<body><main><h1>Account confirmation</h1>
<p>This private page confirms disconnect only. No account action has been taken.</p>
<p id="status">Awaiting your confirmation.</p>
<p>Disconnect removes this application's connection. Running work may be affected. It does not delete your ChatGPT account.</p>
<button id="disconnect" type="button">Disconnect…</button>
</main><script nonce="${nonce}">
'use strict';
let csrf = '${csrf}', busy = false;
history.replaceState(null, '', '/');
const status = document.getElementById('status');
async function post(path, data) {
  const response = await fetch(path, {method:'POST', credentials:'same-origin',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify(data), redirect:'error'});
  if (!response.ok) throw Error('unavailable');
  return response.json();
}
async function action(event) {
  if (!event.isTrusted) return;
  if (busy || !csrf) return;
  if (!confirm('Disconnect this application? Running work may be affected. Your ChatGPT account will not be deleted.')) return;
  busy = true;
  try {
    const result = await post('/action', {action:'disconnect', csrf, confirm:true});
    csrf = null;
    status.textContent = 'Status: ' + result.status;
    status.textContent += result.upstreamRevocation === 'confirmed'
      ? '. Upstream revocation confirmed.'
      : '. Disconnected locally; upstream revocation was not confirmed.';
  } catch { csrf = null; status.textContent = 'Controls unavailable. Reopen from the application.'; }
  finally { busy = false; }
}
document.getElementById('disconnect').onclick = action;
</script></body></html>`;
}

/**
 * Manual trusted-panel link, never a model tool. Controller is injected:
 * status() -> signedOut|connected|pending|unknown;
 * disconnect() -> {localDisconnected: true,
 *   upstreamRevocation: 'confirmed'|'not_confirmed'} on local success.
 * Controller owns credentials and safe
 * application-only disconnect semantics. It must not clear shared Codex auth.
 * disconnect is invoked only after explicit page confirmation; this gate
 * does not prove human presence against local malware or a leaked capability.
 * GET /confirm/<capability> consumes the link, sets a session cookie and
 * renders CSRF, but never calls the controller or changes an account.
 * GET / is neutral. Login is deliberately not supported here.
 * Never log controlPageUrl, request bodies, cookies or CSRF.
 */
export async function startSiwcControlPage({ controller, timeoutMs = 120000, maxRequests = 128 } = {}) {
  if (!controller || ['status', 'disconnect'].some(name => typeof controller[name] !== 'function')
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 25 || timeoutMs > 300000
      || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 256) throw fail();
  let bootstrap = random(), csrf = null, session = null, origin, host, timer, expiresAt = 0;
  let closed = false, busy = false, count = 0;
  const sockets = new Set();
  const status = async () => {
    try { return safeStatus(await controller.status()); } catch { return 'unknown'; }
  };
  const server = createServer({ maxHeaderSize: 8192 }, async (request, response) => {
    const headers = {
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
      'Cross-Origin-Resource-Policy': 'same-origin', Connection: 'close',
    };
    const reply = (code, value, extra = {}) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(code, { ...headers, 'Content-Type': 'application/json', ...extra });
      response.end(JSON.stringify(value));
    };
    const denied = () => { request.resume(); reply(403, { status: 'unavailable' }); };
    if (closed || Date.now() >= expiresAt || ++count > maxRequests) { denied(); close(); return; }
    if (request.headers.host !== host ||
        request.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === 'host').length !== 1) return denied();
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
      response.end('<!doctype html><meta charset="utf-8"><title>Account confirmation</title><p>Open a fresh disconnect confirmation link from the application. No account action has been taken.</p>');
      return;
    }
    if (request.method === 'GET' && typeof request.url === 'string' &&
        /^\/confirm\/[A-Za-z0-9_-]{43}$/.test(request.url) && same(request.url.slice(9), bootstrap)) {
      bootstrap = null;
      session = random(); csrf = random();
      const nonce = random();
      response.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': `siwc_control=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000))}`,
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` });
      response.end(page(nonce, csrf));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/action'
        || request.headers.origin !== origin || request.headers['content-type'] !== 'application/json'
        || request.headers['transfer-encoding'] !== undefined ||
        !/^\d{1,4}$/.test(request.headers['content-length'] ?? '') ||
        Number(request.headers['content-length']) > 2048) return denied();
    let data;
    try {
      let body = '', bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 2048) return denied();
        body += chunk.toString('utf8');
      }
      data = JSON.parse(body);
      if (!data || Array.isArray(data) || typeof data !== 'object') return denied();
    } catch { return denied(); }
    if (closed || Date.now() >= expiresAt) { denied(); close(); return; }
    if (busy) return reply(409, { status: 'unavailable' });
    if (!session || request.headers.cookie !== `siwc_control=${session}` || !same(data.csrf, csrf) ||
        data.action !== 'disconnect' ||
        Object.keys(data).some(key => !['action', 'csrf', 'confirm'].includes(key)) ||
        data.confirm !== true) return denied();
    csrf = null; busy = true; // Consume before calling injected code.
    try {
      const result = await controller.disconnect();
      if (result?.localDisconnected !== true) throw fail();
      const upstreamRevocation = result?.upstreamRevocation === 'confirmed' ? 'confirmed' : 'not_confirmed';
      const current = await status();
      if (closed) return denied();
      reply(200, { status: current, localDisconnected: true, upstreamRevocation });
    } catch { reply(503, { status: 'unknown' }); }
    finally { busy = false; }
  });
  function close() {
    if (closed) return;
    closed = true;
    bootstrap = csrf = session = null;
    clearTimeout(timer);
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  server.maxConnections = 8;
  server.headersTimeout = 5000; server.requestTimeout = 5000;
  server.timeout = 5000; server.keepAliveTimeout = 1; server.maxRequestsPerSocket = 1;
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('timeout', socket => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve);
    });
    host = `127.0.0.1:${server.address().port}`; origin = `http://${host}`;
    server.on('error', close);
    expiresAt = Date.now() + timeoutMs;
    timer = setTimeout(close, timeoutMs);
    return Object.freeze({
      controlPageUrl: `${origin}/confirm/${bootstrap}`,
      isAvailable: () => !closed && bootstrap !== null && Date.now() < expiresAt,
      close,
    });
  } catch { close(); throw fail(); }
}
