import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { openDb, migrate } from '../src/infra/db.js';
import { createLogger } from '../src/infra/logger.js';

test('db: crea la tabla orders y el índice (status, next_attempt_at)', () => {
  const db = openDb(':memory:');
  const cols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  for (const c of ['order_id', 'payload_hash', 'source_payload', 'erp_payload', 'status', 'attempts',
    'next_attempt_at', 'locked_until', 'last_error', 'erp_id', 'created_at', 'updated_at']) {
    assert.ok(cols.includes(c), `falta la columna ${c}`);
  }
  const idx = db.prepare('PRAGMA index_info(idx_orders_status_next)').all().map((c) => c.name);
  assert.deepEqual(idx, ['status', 'next_attempt_at']);
  db.close();
});

test('db: la migración es idempotente', () => {
  const db = openDb(':memory:');
  migrate(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  db.close();
});

test('logger: oculta customer.name, customer.email y X-Signature', () => {
  const lines = [];
  const dest = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
  const logger = createLogger({ level: 'info', destination: dest });
  logger.info({
    customer: { name: 'Ana Prueba', email: 'ana@x.com' },
    order: { customer: { name: 'Ana Prueba', email: 'ana@x.com' } },
    headers: { 'x-signature': 'abc123def' },
  }, 'test');
  const out = lines.join('');
  assert.ok(!out.includes('Ana Prueba'));
  assert.ok(!out.includes('ana@x.com'));
  assert.ok(!out.includes('abc123def'));
  assert.ok(out.includes('[REDACTED]'));
});
