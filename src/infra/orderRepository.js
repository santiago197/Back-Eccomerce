// Acceso a la tabla `orders` (ODD §5, §6). Cada transición de estado es una sola sentencia SQL atómica.

export const STATUSES = Object.freeze(['PENDING', 'PROCESSING', 'RETRYING', 'SENT', 'FAILED']);

export function createOrderRepository(db) {
  const stmts = {
    insert: db.prepare(`
      INSERT INTO orders (order_id, payload_hash, source_payload, erp_payload, status, attempts,
                          next_attempt_at, locked_until, last_error, erp_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'PENDING', 0, ?, NULL, NULL, NULL, ?, ?)
      ON CONFLICT(order_id) DO NOTHING`),
    findById: db.prepare('SELECT * FROM orders WHERE order_id = ?'),
    ping: db.prepare('SELECT 1 AS ok'),

    // Claim atómico con lease (ODD §6): un solo UPDATE ... RETURNING.
    //  - PENDING/RETRYING vencidos y sin lease vigente
    //  - PROCESSING con lease vencido (recuperación tras un crash; seguro gracias a Idempotency-Key)
    // `attempts` se incrementa al reclamar: un intento interrumpido por un crash también cuenta.
    claim: db.prepare(`
      UPDATE orders
         SET status = 'PROCESSING', locked_until = $lease, attempts = attempts + 1, updated_at = $now
       WHERE order_id IN (
               SELECT order_id FROM orders
                WHERE ((status IN ('PENDING', 'RETRYING') AND next_attempt_at <= $now) OR status = 'PROCESSING')
                  AND (locked_until IS NULL OR locked_until < $now)
                ORDER BY next_attempt_at
                LIMIT $limit)
      RETURNING *`),

    // Las transiciones desde PROCESSING exigen el mismo lease: un worker que perdió el lease no pisa a otro.
    markSent: db.prepare(`
      UPDATE orders SET status = 'SENT', erp_id = $erpId, last_error = NULL, locked_until = NULL, updated_at = $now
       WHERE order_id = $orderId AND status = 'PROCESSING' AND locked_until = $lease`),
    markRetry: db.prepare(`
      UPDATE orders SET status = 'RETRYING', next_attempt_at = $nextAttemptAt, last_error = $error,
                        locked_until = NULL, updated_at = $now
       WHERE order_id = $orderId AND status = 'PROCESSING' AND locked_until = $lease`),
    markFailed: db.prepare(`
      UPDATE orders SET status = 'FAILED', last_error = $error, locked_until = NULL, updated_at = $now
       WHERE order_id = $orderId AND status = 'PROCESSING' AND locked_until = $lease`),

    // Reintento manual (ODD §4.2): solo desde FAILED. Se conserva last_error como referencia.
    resetFailed: db.prepare(`
      UPDATE orders SET status = 'PENDING', attempts = 0, next_attempt_at = $now, locked_until = NULL, updated_at = $now
       WHERE order_id = $orderId AND status = 'FAILED'`),

    listAll: db.prepare(`
      SELECT * FROM orders ORDER BY created_at DESC, order_id LIMIT $limit OFFSET $offset`),
    listByStatus: db.prepare(`
      SELECT * FROM orders WHERE status = $status ORDER BY created_at DESC, order_id LIMIT $limit OFFSET $offset`),
  };

  return {
    /** Inserta un pedido nuevo en PENDING. Devuelve false si el order_id ya existía. */
    insertIfAbsent({ orderId, payloadHash, sourcePayload, erpPayload, now }) {
      const r = stmts.insert.run(orderId, payloadHash, sourcePayload, erpPayload, now, now, now);
      return r.changes === 1;
    },

    findById(orderId) {
      return stmts.findById.get(orderId);
    },

    ping() {
      return stmts.ping.get().ok === 1;
    },

    /** Reclama hasta `limit` pedidos listos. Devuelve las filas ya en PROCESSING (locked_until = lease). */
    claimDue({ now, leaseMs, limit }) {
      if (limit <= 0) return [];
      return stmts.claim.all({ now, lease: now + leaseMs, limit });
    },

    markSent({ orderId, lease, erpId, now }) {
      return stmts.markSent.run({ orderId, lease, erpId, now }).changes === 1;
    },

    markRetry({ orderId, lease, nextAttemptAt, error, now }) {
      return stmts.markRetry.run({ orderId, lease, nextAttemptAt, error, now }).changes === 1;
    },

    markFailed({ orderId, lease, error, now }) {
      return stmts.markFailed.run({ orderId, lease, error, now }).changes === 1;
    },

    /** FAILED -> PENDING con attempts=0. Devuelve false si el pedido no estaba en FAILED. */
    resetFailed({ orderId, now }) {
      return stmts.resetFailed.run({ orderId, now }).changes === 1;
    },

    list({ status, limit, offset = 0 }) {
      return status
        ? stmts.listByStatus.all({ status, limit, offset })
        : stmts.listAll.all({ limit, offset });
    },
  };
}
