import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildTestApp, signed } from './helpers.js';
import { sampleOrder } from './fixtures.js';

function post(app, payload, opts) {
  const { body, headers } = signed(payload, opts);
  return request(app).post('/webhooks/orders').set(headers).send(body);
}

test('webhook: pedido nuevo -> 202 PENDING y queda guardado con su erp_payload', async () => {
  const { app, repo } = buildTestApp();
  const res = await post(app, sampleOrder());
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { order_id: 'TD-100482', status: 'PENDING' });

  const row = repo.findById('TD-100482');
  assert.equal(row.status, 'PENDING');
  assert.equal(row.attempts, 0);
  assert.equal(JSON.parse(row.erp_payload).totalNet, 202300);
  assert.match(row.payload_hash, /^[0-9a-f]{64}$/);
});

test('webhook: reenvío con el mismo contenido -> 200 duplicate, sin encolar de nuevo', async () => {
  const { app, db } = buildTestApp();
  await post(app, sampleOrder());
  const res = await post(app, sampleOrder());
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { order_id: 'TD-100482', status: 'PENDING', duplicate: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
});

test('webhook: mismo order_id con contenido distinto -> 409 y no se sobrescribe', async () => {
  const { app, repo } = buildTestApp();
  await post(app, sampleOrder());
  const before = repo.findById('TD-100482');
  const res = await post(app, sampleOrder({ shipping: 99999 }));
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: 'order_conflict' });
  assert.deepEqual(repo.findById('TD-100482'), before);
});

test('webhook: mismo pedido re-serializado (otro orden de claves + indentación) -> 200 duplicate', async () => {
  const { app } = buildTestApp();
  await post(app, sampleOrder());

  const reorder = (v) => Array.isArray(v) ? v.map(reorder)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reorder(v[k])])) : v;
  const reserialized = JSON.stringify(reorder(sampleOrder()), null, 2) + '\n';
  assert.notEqual(reserialized, JSON.stringify(sampleOrder()));

  const res = await post(app, reserialized);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { order_id: 'TD-100482', status: 'PENDING', duplicate: true });
});

test('webhook: mismo order_id con qty distinta -> 409', async () => {
  const { app } = buildTestApp();
  await post(app, sampleOrder());
  const changed = sampleOrder();
  changed.items[0].qty = 3;
  changed.order_discount = 0;
  const res = await post(app, changed);
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: 'order_conflict' });
});

test('webhook: firma ausente o inválida -> 401 y no se guarda nada', async () => {
  const { app, db } = buildTestApp();
  const body = JSON.stringify(sampleOrder());
  const noSig = await request(app).post('/webhooks/orders').set('Content-Type', 'application/json').send(body);
  assert.equal(noSig.status, 401);
  assert.deepEqual(noSig.body, { error: 'invalid_signature' });

  const bad = await post(app, sampleOrder(), { secret: 'otro-secreto' });
  assert.equal(bad.status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
});

test('webhook: la firma se valida antes de parsear (JSON roto sin firma -> 401, no 400)', async () => {
  const { app } = buildTestApp();
  const res = await request(app).post('/webhooks/orders').set('Content-Type', 'application/json').send('{roto');
  assert.equal(res.status, 401);
});

test('webhook: JSON mal formado firmado -> 400 invalid_payload', async () => {
  const { app } = buildTestApp();
  const res = await post(app, '{"order_id": ');
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_payload');
  assert.ok(Array.isArray(res.body.details));
});

test('webhook: falla de validación -> 400 con details', async () => {
  const { app } = buildTestApp();
  const res = await post(app, sampleOrder({ items: [] }));
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_payload');
  assert.ok(res.body.details.some((d) => d.path === 'items'));
});

test('webhook: body > 100 kb -> 413', async () => {
  const { app } = buildTestApp();
  const res = await post(app, sampleOrder({ payment_method: 'x'.repeat(110 * 1024) }));
  assert.equal(res.status, 413);
});

test('webhook: anti-replay con X-Timestamp (dentro y fuera de la ventana)', async () => {
  const nowMs = 1_800_000_000_000;
  const { app } = buildTestApp({ now: () => nowMs, webhook: { requireTimestamp: true } });
  const ok = await post(app, sampleOrder(), { timestamp: nowMs / 1000 - 10 });
  assert.equal(ok.status, 202);
  const old = await post(app, sampleOrder({ order_id: 'TD-2' }), { timestamp: nowMs / 1000 - 3600 });
  assert.equal(old.status, 401);
  const noTs = await post(app, sampleOrder({ order_id: 'TD-3' }));
  assert.equal(noTs.status, 401);
});
