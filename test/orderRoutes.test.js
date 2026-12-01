import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { buildTestApp, signed, fakeClock } from './helpers.js';
import { sampleOrder } from './fixtures.js';

async function seed(app, overrides) {
  const { body, headers } = signed(sampleOrder(overrides));
  const res = await request(app).post('/webhooks/orders').set(headers).send(body);
  assert.equal(res.status, 202);
}

function forceStatus(db, orderId, status, extra = {}) {
  db.prepare('UPDATE orders SET status = ?, attempts = ?, last_error = ? WHERE order_id = ?')
    .run(status, extra.attempts ?? 8, extra.last_error ?? 'max_attempts_exceeded: http_503', orderId);
}

test('GET /health -> 200 {status:"ok", db:"ok"}', async () => {
  const { app } = buildTestApp();
  const res = await request(app).get('/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: 'ok', db: 'ok' });
});

test('GET /health -> 503 si la BD no responde', async () => {
  const { app, db } = buildTestApp();
  db.close();
  const res = await request(app).get('/health');
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { status: 'error', db: 'error' });
});

test('GET /orders/:id -> 200 con los campos del ODD §4.2, sin datos del cliente', async () => {
  const clock = fakeClock(Date.parse('2026-12-01T12:00:00Z'));
  const { app } = buildTestApp({ now: clock.now });
  await seed(app);
  const res = await request(app).get('/orders/TD-100482');
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), [
    'attempts', 'created_at', 'erp_id', 'erp_payload', 'last_error', 'next_attempt_at', 'order_id', 'status', 'updated_at',
  ]);
  assert.equal(res.body.status, 'PENDING');
  assert.equal(res.body.erp_payload.totalNet, 202300);
  assert.equal(res.body.created_at, '2026-12-01T12:00:00.000Z');
  assert.equal(res.body.next_attempt_at, '2026-12-01T12:00:00.000Z');
  assert.ok(!JSON.stringify(res.body).includes('demo@example.com'));
});

test('GET /orders/:id -> 404 si no existe', async () => {
  const { app } = buildTestApp();
  const res = await request(app).get('/orders/NOPE');
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: 'order_not_found' });
});

test('GET /orders?status= filtra y pagina (limit <= 100)', async () => {
  let t = 1_800_000_000_000;
  const { app, db } = buildTestApp({ now: () => t++ });
  for (let i = 0; i < 5; i++) await seed(app, { order_id: `O-${i}` });
  forceStatus(db, 'O-1', 'FAILED');
  forceStatus(db, 'O-3', 'FAILED');

  const failed = await request(app).get('/orders?status=FAILED');
  assert.equal(failed.status, 200);
  assert.deepEqual(failed.body.orders.map((o) => o.order_id), ['O-3', 'O-1']);
  assert.equal(failed.body.next_offset, null);

  const page1 = await request(app).get('/orders?limit=2');
  assert.deepEqual(page1.body.orders.map((o) => o.order_id), ['O-4', 'O-3']);
  assert.equal(page1.body.next_offset, 2);
  const page3 = await request(app).get('/orders?limit=2&offset=4');
  assert.deepEqual(page3.body.orders.map((o) => o.order_id), ['O-0']);
  assert.equal(page3.body.next_offset, null);
});

test('GET /orders valida status, limit y offset', async () => {
  const { app } = buildTestApp();
  assert.equal((await request(app).get('/orders?status=PERDIDO')).status, 400);
  assert.equal((await request(app).get('/orders?limit=101')).status, 400);
  assert.equal((await request(app).get('/orders?limit=0')).status, 400);
  assert.equal((await request(app).get('/orders?limit=abc')).status, 400);
  assert.equal((await request(app).get('/orders?offset=-1')).status, 400);
  assert.equal((await request(app).get('/orders?limit=100')).status, 200);
});

test('POST /orders/:id/retry desde FAILED -> 202 y vuelve a PENDING con attempts=0', async () => {
  const { app, db, repo } = buildTestApp();
  await seed(app);
  forceStatus(db, 'TD-100482', 'FAILED');
  const res = await request(app).post('/orders/TD-100482/retry');
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { order_id: 'TD-100482', status: 'PENDING' });
  const row = repo.findById('TD-100482');
  assert.equal(row.status, 'PENDING');
  assert.equal(row.attempts, 0);
  assert.equal(row.locked_until, null);
});

test('POST /orders/:id/retry en cualquier otro estado -> 409; inexistente -> 404', async () => {
  const { app, db } = buildTestApp();
  await seed(app);
  for (const status of ['PENDING', 'PROCESSING', 'RETRYING', 'SENT']) {
    forceStatus(db, 'TD-100482', status);
    const res = await request(app).post('/orders/TD-100482/retry');
    assert.equal(res.status, 409, status);
    assert.equal(res.body.status, status);
  }
  assert.equal((await request(app).post('/orders/NOPE/retry')).status, 404);
});

test('server.js aborta al arrancar si faltan los secretos obligatorios', () => {
  const serverPath = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const env = { ...process.env };
  delete env.ORDERS_WEBHOOK_SECRET;
  delete env.ERP_BASE_URL;
  const r = spawnSync(process.execPath, [serverPath], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ORDERS_WEBHOOK_SECRET/);
});
