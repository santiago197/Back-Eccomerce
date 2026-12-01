import { openDb } from '../src/infra/db.js';
import { createOrderRepository } from '../src/infra/orderRepository.js';
import { createLogger } from '../src/infra/logger.js';
import { createApp } from '../src/app.js';
import { computeSignature } from '../src/http/verifySignature.js';

export const TEST_SECRET = 'test-webhook-secret';
export const silentLogger = createLogger({ level: 'silent' });

/** Reloj manual para pruebas: now() devuelve un epoch ms que se avanza con advance(). */
export function fakeClock(start = 1_800_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, set: (ms) => { t = ms; } };
}

export function buildTestApp({ webhook = {}, now = Date.now, ...rest } = {}) {
  const db = openDb(':memory:');
  const repo = createOrderRepository(db);
  const app = createApp({
    repo,
    logger: silentLogger,
    webhook: { secret: TEST_SECRET, toleranceSec: 300, requireTimestamp: false, ...webhook },
    now,
    ...rest,
  });
  return { app, db, repo };
}

/** Body JSON + firma lista para supertest. */
export function signed(payload, { secret = TEST_SECRET, timestamp } = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json', 'X-Signature': computeSignature(secret, Buffer.from(body), timestamp) };
  if (timestamp !== undefined) headers['X-Timestamp'] = String(timestamp);
  return { body, headers };
}
