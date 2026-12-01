import express from 'express';
import { webhookRoutes } from './http/webhookRoutes.js';
import { orderRoutes } from './http/orderRoutes.js';

/**
 * Construye la app Express con dependencias inyectadas (D7), para poder probarla sin red ni disco.
 * @param {object} deps
 * @param {ReturnType<import('./infra/orderRepository.js').createOrderRepository>} deps.repo
 * @param {import('pino').Logger} deps.logger
 * @param {{secret: string, toleranceSec?: number, requireTimestamp?: boolean}} deps.webhook
 * @param {() => number} [deps.now] reloj en epoch ms
 */
export function createApp({ repo, logger, webhook, now = Date.now }) {
  const app = express();
  app.disable('x-powered-by');

  app.use(webhookRoutes({ repo, logger, webhook, now }));
  app.use(orderRoutes({ repo, logger, now }));

  app.use((req, res) => res.status(404).json({ error: 'not_found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'payload_too_large' });
    }
    if (err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: 'bad_request' });
    }
    logger.error({ err }, 'error no controlado');
    return res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
