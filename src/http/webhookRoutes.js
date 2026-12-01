import express from 'express';
import { verifySignature } from './verifySignature.js';
import { receiveOrder } from '../application/receiveOrder.js';

export const WEBHOOK_BODY_LIMIT = '100kb';

export function webhookRoutes({ repo, logger, webhook, now = Date.now }) {
  const router = express.Router();

  router.post(
    '/webhooks/orders',
    // Body crudo para que el HMAC se calcule sobre los bytes exactos (D6). Acepta cualquier Content-Type:
    // la firma se valida antes de parsear el JSON.
    express.raw({ type: () => true, limit: WEBHOOK_BODY_LIMIT }),
    verifySignature({ ...webhook, now, logger }),
    (req, res) => {
      const result = receiveOrder({ rawBody: req.rawBody, repo, logger, now: now() });
      switch (result.kind) {
        case 'invalid':
          return res.status(400).json({ error: 'invalid_payload', details: result.details });
        case 'created':
          return res.status(202).json({ order_id: result.orderId, status: result.status });
        case 'duplicate':
          return res.status(200).json({ order_id: result.orderId, status: result.status, duplicate: true });
        case 'conflict':
          return res.status(409).json({ error: 'order_conflict' });
        default:
          throw new Error(`Resultado desconocido: ${result.kind}`);
      }
    },
  );

  return router;
}
