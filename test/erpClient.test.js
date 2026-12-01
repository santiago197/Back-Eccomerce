import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createErpClient } from '../src/infra/erpClient.js';
import { mapToErp } from '../src/domain/mapToErp.js';
import { sampleOrder } from './fixtures.js';
import { startErpMock } from './erpHelpers.js';

const payload = mapToErp(sampleOrder());

test('erpClient: éxito -> {ok, erpId} y envía Idempotency-Key = externalId', async () => {
  let seen;
  const fetch = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ erpId: 'ERP-1', externalId: 'TD-100482' }), { status: 201 });
  };
  const client = createErpClient({ baseUrl: 'http://erp.local/', apiKey: 'k', fetch });
  const r = await client.send(payload);
  assert.equal(r.ok, true);
  assert.equal(r.erpId, 'ERP-1');
  assert.equal(seen.url, 'http://erp.local/erp/orders');
  assert.equal(seen.init.headers['Idempotency-Key'], 'TD-100482');
  assert.equal(seen.init.headers.Authorization, 'Bearer k');
  assert.deepEqual(JSON.parse(seen.init.body), payload);
});

test('erpClient: HTTP 429 con Retry-After', async () => {
  const fetch = async () => new Response('{}', { status: 429, headers: { 'Retry-After': '7' } });
  const r = await createErpClient({ baseUrl: 'http://erp.local', fetch }).send(payload);
  assert.deepEqual({ ok: r.ok, kind: r.kind, status: r.status, retryAfterMs: r.retryAfterMs },
    { ok: false, kind: 'http', status: 429, retryAfterMs: 7000 });
});

test('erpClient: 2xx sin erpId -> invalid_response', async () => {
  const fetch = async () => new Response('ok', { status: 200 });
  const r = await createErpClient({ baseUrl: 'http://erp.local', fetch }).send(payload);
  assert.equal(r.kind, 'invalid_response');
});

test('erpClient: timeout real contra el mock lento -> kind timeout', async () => {
  const erp = await startErpMock({ failureRate: 0, getDelayMs: () => 300 });
  try {
    const r = await createErpClient({ baseUrl: erp.baseUrl, timeoutMs: 50 }).send(payload);
    assert.equal(r.ok, false);
    assert.equal(r.kind, 'timeout');
  } finally {
    await erp.close();
  }
});

test('erpClient: error de red (puerto cerrado) -> kind network, sin lanzar', async () => {
  const erp = await startErpMock({ failureRate: 0 });
  const baseUrl = erp.baseUrl;
  await erp.close();
  const r = await createErpClient({ baseUrl, timeoutMs: 2000 }).send(payload);
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'network');
  assert.ok(!r.message.includes('\n'), 'mensaje corto, sin stack');
});
