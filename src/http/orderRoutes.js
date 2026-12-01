import express from 'express';
import { STATUSES } from '../infra/orderRepository.js';

// Consulta de estado y reintento manual (ODD §4.2). Fechas en ISO-8601 (UTC).
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export function toOrderView(row) {
  return {
    order_id: row.order_id,
    status: row.status,
    attempts: row.attempts,
    last_error: row.last_error,
    next_attempt_at: ['PENDING', 'RETRYING'].includes(row.status) ? iso(row.next_attempt_at) : null,
    erp_id: row.erp_id,
    erp_payload: row.erp_payload ? JSON.parse(row.erp_payload) : null,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 20;

function parseNonNegInt(value, def) {
  if (value === undefined || value === '') return def;
  return /^\d+$/.test(String(value)) ? Number(value) : NaN;
}

export function orderRoutes({ repo, logger, now = Date.now }) {
  const router = express.Router();

  router.get('/health', (req, res) => {
    try {
      repo.ping();
      res.json({ status: 'ok', db: 'ok' });
    } catch (err) {
      logger.error({ err }, 'health: la BD no responde');
      res.status(503).json({ status: 'error', db: 'error' });
    }
  });

  router.get('/orders', (req, res) => {
    const { status } = req.query;
    if (status !== undefined && !STATUSES.includes(status)) {
      return res.status(400).json({ error: 'invalid_query', details: [{ path: 'status', message: `Debe ser uno de ${STATUSES.join(', ')}` }] });
    }
    const limit = parseNonNegInt(req.query.limit, DEFAULT_LIMIT);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return res.status(400).json({ error: 'invalid_query', details: [{ path: 'limit', message: `Entero entre 1 y ${MAX_LIMIT}` }] });
    }
    const offset = parseNonNegInt(req.query.offset, 0);
    if (!Number.isSafeInteger(offset)) {
      return res.status(400).json({ error: 'invalid_query', details: [{ path: 'offset', message: 'Entero >= 0' }] });
    }

    // Se pide una fila de más para saber si hay otra página.
    const rows = repo.list({ status, limit: limit + 1, offset });
    const hasMore = rows.length > limit;
    res.json({
      orders: rows.slice(0, limit).map(toOrderView),
      limit,
      offset,
      next_offset: hasMore ? offset + limit : null,
    });
  });

  router.get('/orders/:orderId', (req, res) => {
    const row = repo.findById(req.params.orderId);
    if (!row) return res.status(404).json({ error: 'order_not_found' });
    res.json(toOrderView(row));
  });

  router.post('/orders/:orderId/retry', (req, res) => {
    const { orderId } = req.params;
    if (repo.resetFailed({ orderId, now: now() })) {
      logger.info({ order_id: orderId, status: 'PENDING' }, 'reintento manual solicitado');
      return res.status(202).json({ order_id: orderId, status: 'PENDING' });
    }
    const row = repo.findById(orderId);
    if (!row) return res.status(404).json({ error: 'order_not_found' });
    return res.status(409).json({ error: 'invalid_state', status: row.status, message: 'Solo se puede reintentar un pedido en FAILED' });
  });

  return router;
}
