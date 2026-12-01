// Política de reintentos (ODD §7, D4). Funciones puras: sin reloj ni aleatoriedad global implícita.

export const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
export const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 409, 422]);

/**
 * Clasifica el resultado de ErpClient.send.
 * @param {{ok: true} | {ok: false, kind: 'http'|'timeout'|'network'|'invalid_response', status?: number}} result
 * @returns {'success' | 'retry' | 'fail'}
 */
export function classify(result) {
  if (result.ok) return 'success';
  switch (result.kind) {
    case 'timeout': // resultado ambiguo: se reintenta con la misma Idempotency-Key
    case 'network':
    case 'invalid_response': // 2xx sin erpId: reintentar es seguro gracias a la idempotencia del ERP
      return 'retry';
    case 'http':
      if (RETRYABLE_STATUSES.has(result.status)) return 'retry';
      if (NON_RETRYABLE_STATUSES.has(result.status)) return 'fail';
      // Fuera de las listas explícitas: 5xx se considera transitorio, el resto (4xx) no.
      return result.status >= 500 ? 'retry' : 'fail';
    default:
      return 'fail';
  }
}

/** Techo del backoff para el intento n (1-based): min(base · 2^(n-1), max). */
export function backoffCeiling(attempt, { baseMs, maxMs }) {
  const exp = Math.min(Math.max(attempt, 1) - 1, 52); // evita Infinity con intentos muy altos
  return Math.min(baseMs * 2 ** exp, maxMs);
}

/** Full jitter: uniforme en [0, techo]. */
export function backoffDelay(attempt, { baseMs, maxMs, random = Math.random }) {
  return Math.floor(random() * (backoffCeiling(attempt, { baseMs, maxMs }) + 1));
}

export const DEFAULT_RETRY_AFTER_MAX_MS = 3_600_000;

/**
 * Espera antes del siguiente intento. Si el ERP envió Retry-After se respeta (nunca se espera menos que
 * el jitter), pero con tope: min(max(jitter, retryAfter), retryAfterMaxMs), para que un valor absurdo
 * no deje el pedido "dormido" indefinidamente.
 */
export function nextRetryDelay(attempt, {
  baseMs, maxMs, random = Math.random, retryAfterMs, retryAfterMaxMs = DEFAULT_RETRY_AFTER_MAX_MS,
}) {
  const jittered = backoffDelay(attempt, { baseMs, maxMs, random });
  if (retryAfterMs === undefined) return jittered;
  return Math.min(Math.max(jittered, retryAfterMs), retryAfterMaxMs);
}

/**
 * Retry-After: segundos (entero) o fecha HTTP. Devuelve ms >= 0, o undefined si no es válido.
 */
export function parseRetryAfter(value, nowMs = Date.now()) {
  if (value === undefined || value === null || value === '') return undefined;
  const v = String(value).trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const date = Date.parse(v);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - nowMs);
}

/** Etiqueta corta del error para last_error y logs. */
export function describeError(result) {
  if (result.ok) return null;
  if (result.kind === 'http') return `http_${result.status}`;
  if (result.kind === 'network') return `network: ${result.message ?? 'error'}`;
  return result.kind;
}
