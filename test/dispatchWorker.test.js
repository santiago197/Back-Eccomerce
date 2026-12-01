import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/infra/db.js';
import { createOrderRepository } from '../src/infra/orderRepository.js';
import { createErpClient } from '../src/infra/erpClient.js';
import { createDispatchWorker } from '../src/application/dispatchWorker.js';
import { receiveOrder } from '../src/application/receiveOrder.js';
import { sampleOrder } from './fixtures.js';
import { fakeClock, silentLogger } from './helpers.js';
import { startErpMock } from './erpHelpers.js';

function setup({ erpClient, clock = fakeClock(), ...workerOpts } = {}) {
  const db = openDb(':memory:');
  const repo = createOrderRepository(db);
  const worker = createDispatchWorker({
    repo, erpClient, logger: silentLogger, now: clock.now, random: () => 0.5,
    retryBaseMs: 10, retryMaxMs: 100, maxAttempts: 4, concurrency: 5, leaseMs: 30000, ...workerOpts,
  });
  const seed = (overrides = {}) => {
    const r = receiveOrder({ rawBody: Buffer.from(JSON.stringify(sampleOrder(overrides))), repo, now: clock.now() });
    assert.equal(r.kind, 'created');
    return r.orderId;
  };
  return { db, repo, worker, clock, seed };
}

/** Ejecuta ciclos avanzando el reloj hasta que no quede nada por procesar. */
async function drain({ worker, clock }, { stepMs = 1000, maxCycles = 50 } = {}) {
  for (let i = 0; i < maxCycles; i++) {
    await worker.runOnce();
    clock.advance(stepMs);
  }
}

test('worker + mock: ERP_FAILURE_RATE=0 -> SENT con el erpId del ERP', async () => {
  const erp = await startErpMock({ failureRate: 0 });
  try {
    const ctx = setup({ erpClient: createErpClient({ baseUrl: erp.baseUrl, timeoutMs: 2000 }) });
    const id = ctx.seed();
    assert.equal(await ctx.worker.runOnce(), 1);
    const row = ctx.repo.findById(id);
    assert.equal(row.status, 'SENT');
    assert.equal(row.attempts, 1);
    assert.equal(row.last_error, null);
    assert.equal(row.locked_until, null);
    assert.equal(row.erp_id, erp.orders.get(id).erpId);
    assert.deepEqual(erp.orders.get(id).order, JSON.parse(row.erp_payload));
  } finally {
    await erp.close();
  }
});

test('worker + mock: ERP_FAILURE_RATE=1 -> FAILED tras agotar los intentos', async () => {
  const erp = await startErpMock({ failureRate: 1 });
  try {
    const ctx = setup({ erpClient: createErpClient({ baseUrl: erp.baseUrl, timeoutMs: 2000 }), maxAttempts: 4 });
    const id = ctx.seed();

    await ctx.worker.runOnce();
    let row = ctx.repo.findById(id);
    assert.equal(row.status, 'RETRYING');
    assert.equal(row.last_error, 'http_503');
    assert.ok(row.next_attempt_at > ctx.clock.now() - 1);

    await drain(ctx);
    row = ctx.repo.findById(id);
    assert.equal(row.status, 'FAILED');
    assert.equal(row.attempts, 4);
    assert.equal(row.last_error, 'max_attempts_exceeded: http_503');
    assert.equal(erp.stats.calls, 4);
    assert.equal(erp.orders.size, 0);
  } finally {
    await erp.close();
  }
});

test('worker + mock: un timeout seguido de éxito deja UN solo registro en el ERP', async () => {
  // 1.ª llamada: el ERP registra el pedido pero tarda 300 ms (> timeout de 80 ms). 2.ª: responde al instante.
  const erp = await startErpMock({ failureRate: 0, getDelayMs: ({ callNumber }) => (callNumber === 1 ? 300 : 0) });
  try {
    const ctx = setup({ erpClient: createErpClient({ baseUrl: erp.baseUrl, timeoutMs: 80 }) });
    const id = ctx.seed();

    await ctx.worker.runOnce();
    let row = ctx.repo.findById(id);
    assert.equal(row.status, 'RETRYING');
    assert.equal(row.last_error, 'timeout');

    ctx.clock.advance(1000);
    await ctx.worker.runOnce();
    row = ctx.repo.findById(id);
    assert.equal(row.status, 'SENT');
    assert.equal(row.attempts, 2);

    assert.equal(erp.orders.size, 1);
    assert.equal(erp.stats.created, 1);
    assert.equal(erp.stats.deduplicated, 1);
    assert.equal(row.erp_id, erp.orders.get(id).erpId);
  } finally {
    await erp.close();
  }
});

test('worker: error no reintentable (422) -> FAILED de inmediato', async () => {
  let calls = 0;
  const erpClient = { send: async () => { calls++; return { ok: false, kind: 'http', status: 422 }; } };
  const ctx = setup({ erpClient });
  const id = ctx.seed();
  await ctx.worker.runOnce();
  const row = ctx.repo.findById(id);
  assert.equal(row.status, 'FAILED');
  assert.equal(row.attempts, 1);
  assert.equal(row.last_error, 'http_422');
  await drain(ctx, { maxCycles: 3 });
  assert.equal(calls, 1);
});

test('worker: respeta Retry-After y no reintenta antes de next_attempt_at', async () => {
  let calls = 0;
  const erpClient = { send: async () => { calls++; return { ok: false, kind: 'http', status: 429, retryAfterMs: 10000 }; } };
  const ctx = setup({ erpClient });
  const id = ctx.seed();
  const t0 = ctx.clock.now();
  await ctx.worker.runOnce();
  assert.equal(ctx.repo.findById(id).next_attempt_at, t0 + 10000);

  ctx.clock.advance(9999);
  assert.equal(await ctx.worker.runOnce(), 0);
  ctx.clock.advance(1);
  assert.equal(await ctx.worker.runOnce(), 1);
  assert.equal(calls, 2);
});

test('worker: Retry-After de 1 día se recorta al tope configurado', async () => {
  const erpClient = { send: async () => ({ ok: false, kind: 'http', status: 503, retryAfterMs: 86_400_000 }) };
  const ctx = setup({ erpClient, retryAfterMaxMs: 3_600_000 });
  const id = ctx.seed();
  const t0 = ctx.clock.now();
  await ctx.worker.runOnce();
  const row = ctx.repo.findById(id);
  assert.equal(row.status, 'RETRYING');
  assert.equal(row.next_attempt_at, t0 + 3_600_000);
});

test('worker: el claim es atómico, dos ticks no toman el mismo pedido', () => {
  const ctx = setup({ erpClient: { send: async () => ({ ok: true, erpId: 'x' }) } });
  ctx.seed();
  ctx.seed({ order_id: 'TD-2' });
  const now = ctx.clock.now();
  const a = ctx.repo.claimDue({ now, leaseMs: 30000, limit: 10 });
  const b = ctx.repo.claimDue({ now, leaseMs: 30000, limit: 10 });
  assert.equal(a.length, 2);
  assert.equal(b.length, 0);
  assert.ok(a.every((r) => r.status === 'PROCESSING' && r.attempts === 1 && r.locked_until === now + 30000));
});

test('worker: respeta WORKER_CONCURRENCY', async () => {
  let active = 0; let peak = 0;
  const erpClient = {
    send: async (p) => {
      active++; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return { ok: true, erpId: `ERP-${p.externalId}` };
    },
  };
  const ctx = setup({ erpClient, concurrency: 3 });
  for (let i = 0; i < 7; i++) ctx.seed({ order_id: `C-${i}` });
  assert.equal(await ctx.worker.runOnce(), 3);
  assert.equal(await ctx.worker.runOnce(), 3);
  assert.equal(await ctx.worker.runOnce(), 1);
  assert.equal(peak, 3);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM orders WHERE status='SENT'").get().n, 7);
});

test('worker: recupera un pedido en PROCESSING con el lease vencido (crash)', async () => {
  const ctx = setup({ erpClient: { send: async () => ({ ok: true, erpId: 'ERP-R' }) }, leaseMs: 30000 });
  const id = ctx.seed();
  // Un worker "muerto" reclamó el pedido y nunca terminó.
  ctx.repo.claimDue({ now: ctx.clock.now(), leaseMs: 30000, limit: 1 });

  ctx.clock.advance(29999);
  assert.equal(await ctx.worker.runOnce(), 0, 'lease vigente: nadie más lo toma');

  ctx.clock.advance(2);
  assert.equal(await ctx.worker.runOnce(), 1);
  const row = ctx.repo.findById(id);
  assert.equal(row.status, 'SENT');
  assert.equal(row.attempts, 2);
});

test('worker: un worker que perdió el lease no pisa el resultado de otro', async () => {
  const ctx = setup({ erpClient: { send: async () => ({ ok: true, erpId: 'x' }) } });
  const id = ctx.seed();
  const [stale] = ctx.repo.claimDue({ now: ctx.clock.now(), leaseMs: 10, limit: 1 });
  ctx.clock.advance(100);
  const [fresh] = ctx.repo.claimDue({ now: ctx.clock.now(), leaseMs: 30000, limit: 1 });
  assert.equal(ctx.repo.markFailed({ orderId: id, lease: stale.locked_until, error: 'x', now: ctx.clock.now() }), false);
  assert.equal(ctx.repo.markSent({ orderId: id, lease: fresh.locked_until, erpId: 'E', now: ctx.clock.now() }), true);
  assert.equal(ctx.repo.findById(id).status, 'SENT');
});

test('worker: start/stop espera los envíos en curso', async () => {
  let resolveSend;
  const erpClient = { send: () => new Promise((r) => { resolveSend = () => r({ ok: true, erpId: 'E' }); }) };
  const ctx = setup({ erpClient, pollIntervalMs: 5, clock: { now: Date.now } });
  const id = ctx.seed();
  ctx.worker.start();
  while (ctx.worker.inFlight === 0) await new Promise((r) => setTimeout(r, 5));
  const stopped = ctx.worker.stop();
  resolveSend();
  await stopped;
  assert.equal(ctx.repo.findById(id).status, 'SENT');
});
