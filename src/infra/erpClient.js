import { parseRetryAfter } from '../domain/retryPolicy.js';

/**
 * Cliente del ERP (ODD §4.3, §7, D3). Nunca lanza: devuelve un resultado tipado.
 *   {ok: true,  status, erpId, durationMs}
 *   {ok: false, kind: 'http', status, retryAfterMs?, durationMs}
 *   {ok: false, kind: 'timeout' | 'network' | 'invalid_response', message?, status?, durationMs}
 */
export function createErpClient({ baseUrl, apiKey, timeoutMs = 5000, fetch: fetchImpl = globalThis.fetch, now = Date.now }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/erp/orders`;

  return {
    async send(erpPayload) {
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        // 2.ª capa de idempotencia: el ERP devuelve el erpId existente si ya procesó el pedido.
        'Idempotency-Key': erpPayload.externalId,
      };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      try {
        // El mismo signal cubre la conexión y la lectura del body.
        const signal = AbortSignal.timeout(timeoutMs);
        const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(erpPayload), signal });
        const text = await res.text();

        if (res.status >= 200 && res.status < 300) {
          let body;
          try { body = JSON.parse(text); } catch { /* se trata abajo */ }
          if (!body || typeof body.erpId !== 'string' || !body.erpId) {
            return { ok: false, kind: 'invalid_response', status: res.status, durationMs: elapsed() };
          }
          return { ok: true, status: res.status, erpId: body.erpId, durationMs: elapsed() };
        }
        return {
          ok: false,
          kind: 'http',
          status: res.status,
          retryAfterMs: parseRetryAfter(res.headers.get('retry-after'), now()),
          durationMs: elapsed(),
        };
      } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          return { ok: false, kind: 'timeout', durationMs: elapsed() };
        }
        const cause = err?.cause?.code ?? err?.code ?? err?.message ?? 'error';
        return { ok: false, kind: 'network', message: String(cause), durationMs: elapsed() };
      }
    },
  };
}
