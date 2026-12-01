// Arranque: app HTTP + worker sobre la misma BD, con apagado ordenado.
import { loadConfig } from './config.js';
import { createLogger } from './infra/logger.js';
import { openDb } from './infra/db.js';
import { createOrderRepository } from './infra/orderRepository.js';
import { createErpClient } from './infra/erpClient.js';
import { createDispatchWorker } from './application/dispatchWorker.js';
import { createApp } from './app.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  // Sin logger todavía (LOG_LEVEL podría ser inválido): stderr y salida con error (D8).
  console.error(`[order-service] ${err.message}`);
  process.exit(1);
}

const logger = createLogger({ level: config.logLevel });
const db = openDb(config.dbPath);
const repo = createOrderRepository(db);

const erpClient = createErpClient({
  baseUrl: config.erpBaseUrl,
  apiKey: config.erpApiKey,
  timeoutMs: config.erpTimeoutMs,
});

const worker = createDispatchWorker({
  repo,
  erpClient,
  logger: logger.child({ component: 'worker' }),
  concurrency: config.workerConcurrency,
  maxAttempts: config.erpMaxAttempts,
  retryBaseMs: config.retryBaseMs,
  retryMaxMs: config.retryMaxMs,
  retryAfterMaxMs: config.retryAfterMaxMs,
  // El lease debe cubrir con margen la llamada más lenta posible.
  leaseMs: Math.max(30000, config.erpTimeoutMs * 3),
  pollIntervalMs: 1000,
});

const app = createApp({
  repo,
  logger,
  webhook: {
    secret: config.webhookSecret,
    toleranceSec: config.webhookToleranceSec,
    requireTimestamp: config.webhookRequireTimestamp,
  },
});

const server = app.listen(config.port, () => {
  logger.info({ port: config.port, db: config.dbPath, erp: config.erpBaseUrl }, 'order-service escuchando');
  worker.start();
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) {
    logger.warn({ signal }, 'segunda señal: salida inmediata');
    process.exit(1);
  }
  shuttingDown = true;
  logger.info({ signal }, 'apagando: dejo de aceptar peticiones y espero los envíos en curso');
  const forceTimer = setTimeout(() => {
    logger.error('apagado excedió 15 s; salida forzada (los leases vencidos se recuperan al reiniciar)');
    process.exit(1);
  }, 15000);
  forceTimer.unref();

  await new Promise((resolve) => server.close(resolve));
  await worker.stop();
  db.close();
  logger.info('apagado completo');
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
