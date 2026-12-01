import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createErpMockApp } from '../erp-mock/server.js';
import { mapToErp } from '../src/domain/mapToErp.js';
import { sampleOrder } from './fixtures.js';

const erpOrder = mapToErp(sampleOrder());
const send = (app, body, key = body.externalId) =>
  request(app).post('/erp/orders').set('Idempotency-Key', key ?? '').send(body);

test('erp-mock: pedido nuevo -> 201 {erpId, externalId}', async () => {
  const { app } = createErpMockApp({ failureRate: 0, getDelayMs: () => 0 });
  const res = await send(app, erpOrder);
  assert.equal(res.status, 201);
  assert.match(res.body.erpId, /^ERP-[0-9a-f-]{36}$/);
  assert.equal(res.body.externalId, 'TD-100482');
});

test('erp-mock: reenvío con el mismo externalId -> 200 con el mismo erpId, sin duplicar', async () => {
  const { app } = createErpMockApp({ failureRate: 0, getDelayMs: () => 0 });
  const first = await send(app, erpOrder);
  const second = await send(app, erpOrder);
  assert.equal(second.status, 200);
  assert.equal(second.body.erpId, first.body.erpId);
  const list = await request(app).get('/erp/orders');
  assert.equal(list.body.count, 1);
  assert.equal(list.body.orders[0].externalId, 'TD-100482');
});

test('erp-mock: deduplica también por Idempotency-Key', async () => {
  const { app, orders } = createErpMockApp({ failureRate: 0, getDelayMs: () => 0 });
  const first = await send(app, erpOrder, 'KEY-1');
  const again = await send(app, { ...erpOrder, externalId: 'OTRO' }, 'KEY-1');
  assert.equal(again.status, 200);
  assert.equal(again.body.erpId, first.body.erpId);
  assert.equal(orders.size, 1);
});

test('erp-mock: payload inválido -> 422', async () => {
  const { app } = createErpMockApp({ failureRate: 0, getDelayMs: () => 0 });
  assert.equal((await send(app, { externalId: 'X', lines: [] })).status, 422);
  assert.equal((await send(app, { ...erpOrder, totalNet: 1 })).status, 422);
  assert.equal((await send(app, { ...erpOrder, lines: [{ item: 'A', quantity: 1, netUnitPrice: 1.5 }] })).status, 422);
});

test('erp-mock: ERP_FAILURE_RATE=1 -> siempre 503 y no registra nada', async () => {
  const { app, orders } = createErpMockApp({ failureRate: 1, getDelayMs: () => 0 });
  for (let i = 0; i < 3; i++) assert.equal((await send(app, erpOrder)).status, 503);
  assert.equal(orders.size, 0);
});

test('erp-mock: la tasa de fallo usa la fuente aleatoria inyectada', async () => {
  const seq = [0.1, 0.9]; // 0.1 < 0.3 -> 503; 0.9 -> éxito
  const { app } = createErpMockApp({ failureRate: 0.3, random: () => seq.shift(), getDelayMs: () => 0 });
  assert.equal((await send(app, erpOrder)).status, 503);
  assert.equal((await send(app, erpOrder)).status, 201);
});

test('erp-mock: aplica la latencia configurada', async () => {
  const { app } = createErpMockApp({ failureRate: 0, getDelayMs: () => 120 });
  const t0 = performance.now();
  await send(app, erpOrder);
  assert.ok(performance.now() - t0 >= 100);
});

test('erp-mock: con apiKey exige Authorization Bearer', async () => {
  const { app } = createErpMockApp({ failureRate: 0, getDelayMs: () => 0, apiKey: 'k' });
  assert.equal((await send(app, erpOrder)).status, 401);
  const ok = await request(app).post('/erp/orders').set('Authorization', 'Bearer k').send(erpOrder);
  assert.equal(ok.status, 201);
});
