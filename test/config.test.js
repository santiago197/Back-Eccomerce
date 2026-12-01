import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

const base = { ORDERS_WEBHOOK_SECRET: 's3cret', ERP_BASE_URL: 'http://localhost:4000' };

test('config: falla si falta ORDERS_WEBHOOK_SECRET', () => {
  assert.throws(() => loadConfig({ ERP_BASE_URL: 'http://x' }), /ORDERS_WEBHOOK_SECRET/);
});

test('config: falla si falta ERP_BASE_URL', () => {
  assert.throws(() => loadConfig({ ORDERS_WEBHOOK_SECRET: 'x' }), /ERP_BASE_URL/);
});

test('config: falla con un secreto vacío o solo espacios', () => {
  assert.throws(() => loadConfig({ ...base, ORDERS_WEBHOOK_SECRET: '   ' }), /ORDERS_WEBHOOK_SECRET/);
});

test('config: aplica valores por defecto del ODD §11', () => {
  const c = loadConfig(base);
  assert.equal(c.port, 3000);
  assert.equal(c.erpTimeoutMs, 5000);
  assert.equal(c.erpMaxAttempts, 8);
  assert.equal(c.retryBaseMs, 1000);
  assert.equal(c.retryMaxMs, 60000);
  assert.equal(c.retryAfterMaxMs, 3600000);
  assert.equal(c.workerConcurrency, 5);
  assert.equal(c.webhookToleranceSec, 300);
  assert.equal(c.webhookRequireTimestamp, false);
  assert.equal(c.erpApiKey, undefined);
  assert.equal(c.erpBaseUrl, 'http://localhost:4000');
});

test('config: rechaza enteros y booleanos inválidos', () => {
  assert.throws(() => loadConfig({ ...base, ERP_TIMEOUT_MS: 'abc' }), /ERP_TIMEOUT_MS/);
  assert.throws(() => loadConfig({ ...base, WEBHOOK_REQUIRE_TIMESTAMP: 'quizas' }), /WEBHOOK_REQUIRE_TIMESTAMP/);
});
