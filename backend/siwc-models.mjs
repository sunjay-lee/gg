/**
 * Trusted backend only: supply the selected account's subscription access token.
 * Refresh on account switches; this adapter deliberately has no cache or Codex fallback.
 * https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
 */
const ENDPOINT = 'https://api.openai.com/v1/models';
const failure = (status, reason) => Object.freeze({ status, reason, models: Object.freeze([]) });

export async function fetchSiwcModels({
  accessToken, fetchImpl = globalThis.fetch, timeoutMs = 10_000,
  maxResponseBytes = 1_048_576,
} = {}) {
  if (typeof accessToken !== 'string' || !accessToken.trim()
      || /[\s\x00-\x1f\x7f]/u.test(accessToken)) {
    return failure('unavailable', 'missing_or_invalid_token');
  }
  if (typeof fetchImpl !== 'function'
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000
      || !Number.isInteger(maxResponseBytes) || maxResponseBytes < 1
      || maxResponseBytes > 4_194_304) {
    return failure('error', 'invalid_configuration');
  }
  const controller = new AbortController();
  let reader;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, (async () => {
      const response = await fetchImpl(ENDPOINT, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      });
      // Also reject redirect-following or cross-origin injected transports.
      if (response.redirected || (response.url && response.url !== ENDPOINT)) {
        return failure('error', 'unexpected_endpoint');
      }
      if (response.status === 401 || response.status === 403) {
        return failure('unavailable', 'access_unavailable');
      }
      if (response.status !== 200) return failure('error', 'http_error');
      const length = response.headers?.get('content-length');
      if (length && (!/^\d+$/u.test(length) || Number(length) > maxResponseBytes)) {
        return failure('error', 'response_too_large');
      }
      if (!response.body?.getReader) return failure('error', 'invalid_response');
      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let text = '';
      let bytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxResponseBytes) return failure('error', 'response_too_large');
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      const payload = JSON.parse(text);
      if (!payload || !Array.isArray(payload.models)) return failure('error', 'invalid_response');
      const models = [];
      const seen = new Set();
      for (const model of payload.models) {
        if (!model || typeof model !== 'object') return failure('error', 'invalid_response');
        if (model.visibility !== 'list') continue;
        if (typeof model.slug !== 'string' || !model.slug.trim()
            || typeof model.display_name !== 'string' || !model.display_name.trim()
            || seen.has(model.slug)) return failure('error', 'invalid_response');
        seen.add(model.slug);
        let efforts;
        if (model.supported_reasoning_levels !== undefined) {
          if (!Array.isArray(model.supported_reasoning_levels)
              || model.supported_reasoning_levels.length > 32) return failure('error', 'invalid_response');
          efforts = [];
          for (const level of model.supported_reasoning_levels) {
            if (typeof level?.effort !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/u.test(level.effort)
                || efforts.includes(level.effort)) return failure('error', 'invalid_response');
            efforts.push(level.effort);
          }
          Object.freeze(efforts);
        }
        models.push(Object.freeze({ slug: model.slug, display_name: model.display_name,
          ...(efforts === undefined ? {} : { efforts }) }));
      }
      return Object.freeze({ status: 'ready', models: Object.freeze(models) });
    })()]);
  } catch {
    // Never expose upstream messages, bodies, URLs, or credentials.
    return failure('error', controller.signal.aborted ? 'timeout' : 'request_failed');
  } finally {
    clearTimeout(timer);
    controller.abort();
    // Do not let a broken transport's cancellation hold up the bounded result.
    try { void Promise.resolve(reader?.cancel()).catch(() => {}); } catch {}
  }
}

/** Persist the slug, never a display label or array index. No automatic fallback. */
export function selectSiwcModel(catalog, slug) {
  return catalog?.status === 'ready' && typeof slug === 'string'
    ? catalog.models.find((model) => model.slug === slug) ?? null : null;
}
