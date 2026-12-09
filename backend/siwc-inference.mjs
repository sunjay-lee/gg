/**
 * Trusted backend adapter. Caller supplies only explicitly scoped plaintext and
 * the selected account's freshly loaded SIWC catalog and subscription token.
 * No history, thread identity, tools, retries, or fallback are inferred.
 */
import { inferenceFetch } from './inference-transport.mjs';
import { reportActivity } from '../plugin/mcp/task-activity.mjs';
const ENDPOINT = 'https://api.openai.com/v1/responses';
const usageCodes = new Set([
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_usage_unavailable',
]);

export async function runSiwcInference({
  accessToken, catalog, selectedSlug, input, effort, signal, fetchImpl = inferenceFetch,
  timeoutMs, maxResponseBytes = 4_194_304,
} = {}) {
  const requestedModel = typeof selectedSlug === 'string' ? selectedSlug : null;
  const fail = (status, reason) => ({ status, reason, requestedModel, reportedModel: null, answer: null });
  if (typeof accessToken !== 'string' || !accessToken
      || /[\s\x00-\x1f\x7f]/u.test(accessToken)) return fail('unavailable', 'missing_or_invalid_token');
  if (catalog?.status !== 'ready' || !Array.isArray(catalog.models)
      || typeof selectedSlug !== 'string' || !selectedSlug.trim()
      || !catalog.models.some((model) => model?.slug === selectedSlug)) {
    return fail('error', 'invalid_selection');
  }
  if (effort !== undefined && (typeof effort !== 'string'
      || !/^[A-Za-z0-9_-]{1,32}$/u.test(effort)
      || !catalog.models.find(model => model?.slug === selectedSlug)?.efforts?.includes(effort))) {
    return fail('error', 'invalid_effort');
  }
  if (typeof input !== 'string' || !input.trim()
      || Buffer.byteLength(input, 'utf8') > 65_536 || input.includes('\0')) {
    return fail('error', 'invalid_input');
  }
  if (typeof fetchImpl !== 'function' || (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000)) || !Number.isInteger(maxResponseBytes)
      || maxResponseBytes < 1 || maxResponseBytes > 8_388_608) {
    return fail('error', 'invalid_configuration');
  }
  const controller = new AbortController();
  let timer;
  let reader;
  const deadline = new Promise((_, reject) => {
    if (timeoutMs !== undefined) timer = setTimeout(() => { controller.abort(); reject(new Error()); }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, (async () => {
      const response = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
          model: selectedSlug, input: [{ role: 'user', content: input }],
          store: false, stream: true,
          ...(effort === undefined ? {} : { reasoning: { effort } }),
        }),
        redirect: 'error', credentials: 'omit', cache: 'no-store', signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      });
      if (response.redirected || (response.url && response.url !== ENDPOINT)) return fail('error', 'unexpected_endpoint');
      if (response.status === 401 || response.status === 403) return fail('unavailable', 'access_unavailable');
      if (response.status !== 200) return fail('error', 'http_error');
      // The public SIWC endpoint can omit Content-Type on a valid streamed
      // response. Missing metadata is not evidence of a non-SSE body: validate
      // the bounded stream and mandatory terminal event below instead.
      const contentType = response.headers?.get('content-type');
      if ((contentType && !/^text\/event-stream(?:;|$)/iu.test(contentType))
          || !response.body?.getReader) return fail('error', 'invalid_response');
      const length = response.headers.get('content-length');
      if (length && (!/^\d+$/u.test(length) || Number(length) > maxResponseBytes)) return fail('error', 'response_too_large');
      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let pending = '';
      let bytes = 0;
      let terminal = null;
      let terminalFailure = null;
      function event(block) {
        const lines = block.split('\n');
        const data = lines.filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /u, '')).join('\n');
        if (!data || data === '[DONE]') return;
        const value = JSON.parse(data);
        if (!value || typeof value.type !== 'string') throw new Error();
        if (typeof value.delta === 'string' && value.delta && value.type.endsWith('.delta')) reportActivity('模型正在返回内容');
        if (value.type === 'response.failed' || value.type === 'error') {
          const code = value.response?.error?.code ?? value.code ?? value.error?.code;
          terminalFailure = fail('failed', usageCodes.has(code) ? code : 'response_failed');
        } else if (value.type === 'response.incomplete') {
          terminalFailure = fail('incomplete', 'response_incomplete');
        } else if (value.type === 'response.completed') {
          if (terminal) throw new Error();
          const result = value.response;
          if (result?.status !== 'completed' || !Array.isArray(result.output)
              || typeof result.model !== 'string' || !result.model) throw new Error();
          const parts = [];
          for (const item of result.output) {
            if (item.type !== 'message') continue;
            if (item.role !== 'assistant' || !Array.isArray(item.content)) throw new Error();
            for (const part of item.content) {
              if (part.type === 'output_text') {
                if (typeof part.text !== 'string') throw new Error();
                parts.push(part.text);
              }
            }
          }
          terminal = { status: 'completed', requestedModel, reportedModel: result.model, answer: parts.join(''),
            ...(effort === undefined ? {} : { requestedEffort: effort }) };
        }
      }
      while (true) {
        const { done, value } = await reader.read();
        if (done) { pending += decoder.decode(); break; }
        bytes += value.byteLength;
        if (bytes > maxResponseBytes) return fail('error', 'response_too_large');
        pending += decoder.decode(value, { stream: true });
        // Normalize CRLF only once both characters are present.
        pending = pending.replace(/\r\n/gu, '\n');
        let boundary;
        while ((boundary = pending.indexOf('\n\n')) !== -1) {
          event(pending.slice(0, boundary));
          pending = pending.slice(boundary + 2);
        }
      }
      // A truncated SSE frame is not a successfully terminated stream.
      if (pending.trim()) return fail('error', 'interrupted_stream');
      return terminalFailure ?? terminal ?? fail('error', 'missing_completion');
    })()]);
  } catch {
    return fail('error', controller.signal.aborted ? 'timeout' : 'request_or_stream_failed');
  } finally {
    clearTimeout(timer);
    controller.abort();
    try { void Promise.resolve(reader?.cancel()).catch(() => {}); } catch {}
  }
}
