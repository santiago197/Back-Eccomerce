// ERP simulado (ODD §4.3): lento, poco confiable e idempotente por externalId / Idempotency-Key.
import express from 'express';
import pino from 'pino';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const erpOrderSchema = z
  .object({
    externalId: z.string().trim().min(1),
    lines: z
      .array(
        z.object({
          item: z.string().trim().min(1),
          quantity: z.int().positive(),
          netUnitPrice: z.int().nonnegative(),
        }),
      )
      .min(1),
    totalNet: z.int().nonnegative(),
    shippingCost: z.int().nonnegative(),
  })
  .refine((o) => o.lines.reduce((s, l) => s + l.quantity * l.netUnitPrice, 0) === o.totalNet, {
    message: 'totalNet no coincide con la suma de las líneas',
    path: ['totalNet'],
  });

/**
 * @param {object} [opts]
 * @param {number} [opts.failureRate=0.3]   probabilidad de responder 503
 * @param {number} [opts.maxDelayMs=8000]   latencia máxima aleatoria
 * @param {() => number} [opts.random]      fuente de aleatoriedad (inyectable en tests)
 * @param {(ctx: {callNumber: number}) => number} [opts.getDelayMs] latencia por llamada (inyectable en tests)
 * @param {string} [opts.apiKey]            si se define, exige Authorization: Bearer <apiKey>
 */
export function createErpMockApp({
  failureRate = 0.3,
  maxDelayMs = 8000,
  random = Math.random,
  getDelayMs,
  apiKey,
  logger = pino({ level: 'silent' }),
} = {}) {
  const byExternalId = new Map(); // externalId -> { erpId, externalId, order, receivedAt }
  const byIdempotencyKey = new Map(); // Idempotency-Key -> externalId
  const stats = { calls: 0, failures: 0, created: 0, deduplicated: 0, rejected: 0 };
  const delayFor = getDelayMs ?? (() => Math.floor(random() * (maxDelayMs + 1)));

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.post('/erp/orders', async (req, res) => {
    const callNumber = ++stats.calls;
    if (apiKey && req.get('authorization') !== `Bearer ${apiKey}`) {
      return res.status(401).json({ error: 'unauthorized' });
    }

    const parsed = erpOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      stats.rejected++;
      return res.status(422).json({
        error: 'invalid_order',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const order = parsed.data;
    const idemKey = req.get('idempotency-key');
    const delayMs = delayFor({ callNumber });

    if (random() < failureRate) {
      stats.failures++;
      await sleep(delayMs);
      logger.info({ externalId: order.externalId, delayMs }, 'ERP mock: 503 simulado');
      return res.status(503).json({ error: 'service_unavailable' });
    }

    // Se registra ANTES de la latencia: si el cliente corta por timeout, el pedido ya quedó
    // procesado (resultado ambiguo, ODD §7). Un reintento con la misma clave recibe el mismo erpId.
    const knownId = byExternalId.has(order.externalId)
      ? order.externalId
      : idemKey && byIdempotencyKey.get(idemKey);
    let record = knownId ? byExternalId.get(knownId) : undefined;
    const isNew = !record;
    if (isNew) {
      record = { erpId: `ERP-${randomUUID()}`, externalId: order.externalId, order, receivedAt: new Date().toISOString() };
      byExternalId.set(order.externalId, record);
      stats.created++;
    } else {
      stats.deduplicated++;
    }
    if (idemKey) byIdempotencyKey.set(idemKey, record.externalId);

    await sleep(delayMs);
    logger.info({ externalId: record.externalId, erpId: record.erpId, isNew, delayMs }, 'ERP mock: pedido recibido');
    return res.status(isNew ? 201 : 200).json({ erpId: record.erpId, externalId: record.externalId });
  });

  app.get('/erp/orders', (req, res) => {
    res.json({ count: byExternalId.size, stats, orders: [...byExternalId.values()] });
  });

  return { app, orders: byExternalId, stats };
}

// Ejecución directa: `npm run erp-mock`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
  const logger = pino({ level: process.env.LOG_LEVEL || 'info', base: { service: 'erp-mock' } });
  const port = num(process.env.ERP_MOCK_PORT, 4000);
  const failureRate = num(process.env.ERP_FAILURE_RATE, 0.3);
  const maxDelayMs = num(process.env.ERP_MAX_DELAY_MS, 8000);
  const { app } = createErpMockApp({ failureRate, maxDelayMs, apiKey: process.env.ERP_API_KEY || undefined, logger });
  const server = app.listen(port, () => logger.info({ port, failureRate, maxDelayMs }, 'ERP mock escuchando'));
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
