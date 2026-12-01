import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classify, backoffCeiling, backoffDelay, nextRetryDelay, parseRetryAfter, describeError,
} from '../src/domain/retryPolicy.js';

const cfg = { baseMs: 1000, maxMs: 60000 };

test('retryPolicy: el techo del backoff crece exponencialmente y queda acotado', () => {
  const ceilings = [1, 2, 3, 4, 5, 6, 7, 8, 9, 100, 5000].map((n) => backoffCeiling(n, cfg));
  assert.deepEqual(ceilings.slice(0, 7), [1000, 2000, 4000, 8000, 16000, 32000, 60000]);
  for (let i = 1; i < ceilings.length; i++) assert.ok(ceilings[i] >= ceilings[i - 1]);
  assert.ok(ceilings.every((c) => c <= cfg.maxMs));
});

test('retryPolicy: full jitter en [0, techo]', () => {
  assert.equal(backoffDelay(3, { ...cfg, random: () => 0 }), 0);
  assert.equal(backoffDelay(3, { ...cfg, random: () => 0.999999 }), 4000);
  for (let i = 0; i < 500; i++) {
    const d = backoffDelay(5, cfg);
    assert.ok(Number.isInteger(d) && d >= 0 && d <= 16000);
  }
});

test('retryPolicy: clasificación de errores (ODD §7)', () => {
  for (const status of [500, 502, 503, 504, 408, 429]) assert.equal(classify({ ok: false, kind: 'http', status }), 'retry', `${status}`);
  for (const status of [400, 401, 403, 404, 409, 422]) assert.equal(classify({ ok: false, kind: 'http', status }), 'fail', `${status}`);
  assert.equal(classify({ ok: false, kind: 'timeout' }), 'retry');
  assert.equal(classify({ ok: false, kind: 'network' }), 'retry');
  assert.equal(classify({ ok: false, kind: 'invalid_response' }), 'retry');
  assert.equal(classify({ ok: true, erpId: 'x' }), 'success');
  assert.equal(classify({ ok: false, kind: 'http', status: 418 }), 'fail');
  assert.equal(classify({ ok: false, kind: 'http', status: 507 }), 'retry');
});

test('retryPolicy: Retry-After en segundos o fecha HTTP', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  assert.equal(parseRetryAfter('30', now), 30000);
  assert.equal(parseRetryAfter('Tue, 01 Dec 2026 12:00:10 GMT', now), 10000);
  assert.equal(parseRetryAfter('Tue, 01 Dec 2026 11:00:00 GMT', now), 0);
  assert.equal(parseRetryAfter('mañana', now), undefined);
  assert.equal(parseRetryAfter(null, now), undefined);
});

test('retryPolicy: se respeta Retry-After (nunca se espera menos)', () => {
  assert.equal(nextRetryDelay(1, { ...cfg, random: () => 0.5, retryAfterMs: 30000 }), 30000);
  assert.equal(nextRetryDelay(7, { ...cfg, random: () => 0.999999, retryAfterMs: 5000 }), 60000);
  assert.equal(nextRetryDelay(1, { ...cfg, random: () => 0 }), 0);
});

test('retryPolicy: Retry-After absurdo (1 día) se recorta a RETRY_AFTER_MAX_MS', () => {
  const oneDay = 86_400_000;
  assert.equal(nextRetryDelay(1, { ...cfg, random: () => 0.5, retryAfterMs: oneDay }), 3_600_000);
  assert.equal(nextRetryDelay(1, { ...cfg, random: () => 0.5, retryAfterMs: oneDay, retryAfterMaxMs: 120_000 }), 120_000);
  // Por debajo del tope se respeta tal cual.
  assert.equal(nextRetryDelay(1, { ...cfg, random: () => 0.5, retryAfterMs: 1_800_000 }), 1_800_000);
});

test('retryPolicy: describeError da un código corto, no un stack', () => {
  assert.equal(describeError({ ok: false, kind: 'http', status: 503 }), 'http_503');
  assert.equal(describeError({ ok: false, kind: 'timeout' }), 'timeout');
  assert.equal(describeError({ ok: false, kind: 'network', message: 'ECONNREFUSED' }), 'network: ECONNREFUSED');
});
