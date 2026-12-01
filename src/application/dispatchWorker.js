import { classify, describeError, nextRetryDelay, DEFAULT_RETRY_AFTER_MAX_MS } from '../domain/retryPolicy.js';
import { mapToErp } from '../domain/mapToErp.js';
import { parseOrder } from '../domain/orderSchema.js';

// Caso de uso: enviar al ERP los pedidos pendientes (ODD §6, §7).
//   claim (lease) -> ErpClient.send -> SENT | RETRYING (backoff) | FAILED
export function createDispatchWorker({
  repo,
  erpClient,
  logger,
  now = Date.now,
  random = Math.random,
  concurrency = 5,
  maxAttempts = 8,
  retryBaseMs = 1000,
  retryMaxMs = 60000,
  retryAfterMaxMs = DEFAULT_RETRY_AFTER_MAX_MS,
  leaseMs = 30000,
  pollIntervalMs = 1000,
}) {
  const inFlight = new Set();
  let timer = null;
  let running = false;

  function erpPayloadOf(row) {
    if (row.erp_payload) return JSON.parse(row.erp_payload);
    const parsed = parseOrder(JSON.parse(row.source_payload));
    if (!parsed.success) throw new Error('source_payload inválido');
    return mapToErp(parsed.data);
  }

  async function processOne(row) {
    const orderId = row.order_id;
    const attempt = row.attempts; // ya incrementado por el claim
    const lease = row.locked_until;
    const log = logger.child({ order_id: orderId, attempt });

    if (attempt > maxAttempts) {
      // Solo ocurre al recuperar un lease vencido de un pedido que ya había agotado sus intentos.
      repo.markFailed({ orderId, lease, error: 'max_attempts_exceeded', now: now() });
      log.error({ status: 'FAILED' }, 'pedido sin intentos disponibles');
      return;
    }

    let result;
    try {
      result = await erpClient.send(erpPayloadOf(row));
    } catch (err) {
      result = { ok: false, kind: 'network', message: err?.message ?? String(err) };
    }

    const decision = classify(result);
    const ctx = { erp_status: result.status, duration_ms: result.durationMs };
    let applied;

    if (decision === 'success') {
      applied = repo.markSent({ orderId, lease, erpId: result.erpId, now: now() });
      log.info({ ...ctx, status: 'SENT', erp_id: result.erpId }, 'pedido enviado al ERP');
    } else if (decision === 'retry' && attempt < maxAttempts) {
      const delay = nextRetryDelay(attempt, {
        baseMs: retryBaseMs, maxMs: retryMaxMs, random, retryAfterMs: result.retryAfterMs, retryAfterMaxMs,
      });
      const error = describeError(result);
      if (result.retryAfterMs !== undefined && result.retryAfterMs > retryAfterMaxMs) {
        log.warn({ retry_after_ms: result.retryAfterMs, cap_ms: retryAfterMaxMs }, 'Retry-After excede el tope; se recorta');
      }
      applied = repo.markRetry({ orderId, lease, nextAttemptAt: now() + delay, error, now: now() });
      log.warn({ ...ctx, status: 'RETRYING', error, retry_in_ms: delay }, 'error transitorio del ERP, se reintentará');
    } else {
      const error = decision === 'retry'
        ? `max_attempts_exceeded: ${describeError(result)}`
        : describeError(result);
      applied = repo.markFailed({ orderId, lease, error, now: now() });
      log.error({ ...ctx, status: 'FAILED', error }, 'pedido FAILED');
    }

    if (!applied) log.warn('lease perdido: otro worker reclamó el pedido; se descarta este resultado');
  }

  function track(promise) {
    inFlight.add(promise);
    promise.finally(() => inFlight.delete(promise));
    return promise;
  }

  /** Reclama lo que quepa según la concurrencia y lanza los envíos. Devuelve sus promesas. */
  function dispatch() {
    const free = concurrency - inFlight.size;
    if (free <= 0) return [];
    const rows = repo.claimDue({ now: now(), leaseMs, limit: free });
    return rows.map((row) =>
      track(processOne(row).catch((err) => logger.error({ err, order_id: row.order_id }, 'error inesperado en el worker'))),
    );
  }

  function schedule() {
    if (!running) return;
    timer = setTimeout(() => {
      try { dispatch(); } catch (err) { logger.error({ err }, 'error al reclamar pedidos'); }
      schedule();
    }, pollIntervalMs);
  }

  return {
    /** Un ciclo completo (claim + esperar los envíos). Útil en tests. Devuelve cuántos pedidos procesó. */
    async runOnce() {
      const jobs = dispatch();
      await Promise.all(jobs);
      return jobs.length;
    },

    start() {
      if (running) return;
      running = true;
      logger.info({ concurrency, pollIntervalMs, leaseMs, maxAttempts }, 'worker iniciado');
      schedule();
    },

    /** Deja de reclamar y espera a que terminen los envíos en curso. */
    async stop() {
      running = false;
      clearTimeout(timer);
      await Promise.allSettled([...inFlight]);
      logger.info('worker detenido');
    },

    get inFlight() {
      return inFlight.size;
    },
  };
}
