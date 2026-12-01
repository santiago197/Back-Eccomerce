import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSignature, computeSignature } from '../src/http/verifySignature.js';

const secret = 'test-secret';
const rawBody = Buffer.from('{"order_id":"A-1"}');
const nowMs = 1_800_000_000_000;
const nowSec = nowMs / 1000;
const check = (opts) => checkSignature({ secret, rawBody, nowMs, ...opts });

test('firma válida (hex del HMAC del body)', () => {
  assert.deepEqual(check({ signatureHeader: computeSignature(secret, rawBody) }), { ok: true });
});

test('firma válida con prefijo sha256= y en mayúsculas', () => {
  const sig = computeSignature(secret, rawBody).toUpperCase();
  assert.equal(check({ signatureHeader: `sha256=${sig}` }).ok, true);
});

test('firma ausente', () => {
  assert.deepEqual(check({ signatureHeader: undefined }), { ok: false, reason: 'missing_signature' });
});

test('firma inválida (otro secreto)', () => {
  const r = check({ signatureHeader: computeSignature('otro', rawBody) });
  assert.deepEqual(r, { ok: false, reason: 'signature_mismatch' });
});

test('firma con longitud distinta o no hex: no lanza, responde inválida', () => {
  assert.equal(check({ signatureHeader: 'abcd' }).ok, false);
  assert.equal(check({ signatureHeader: computeSignature(secret, rawBody) + '00' }).ok, false);
  assert.equal(check({ signatureHeader: 'z'.repeat(64) }).ok, false);
});

test('body alterado invalida la firma', () => {
  const sig = computeSignature(secret, rawBody);
  assert.equal(checkSignature({ secret, rawBody: Buffer.from('{"order_id":"A-2"}'), signatureHeader: sig, nowMs }).ok, false);
});

test('X-Timestamp: firma sobre `${ts}.${rawBody}` dentro de la ventana', () => {
  const ts = String(nowSec - 100);
  assert.equal(check({ signatureHeader: computeSignature(secret, rawBody, ts), timestampHeader: ts }).ok, true);
});

test('X-Timestamp: la firma del body solo no vale si llega timestamp', () => {
  const ts = String(nowSec);
  assert.equal(check({ signatureHeader: computeSignature(secret, rawBody), timestampHeader: ts }).ok, false);
});

test('X-Timestamp fuera de la ventana -> rechazo', () => {
  const ts = String(nowSec - 301);
  const r = check({ signatureHeader: computeSignature(secret, rawBody, ts), timestampHeader: ts, toleranceSec: 300 });
  assert.deepEqual(r, { ok: false, reason: 'timestamp_out_of_window' });
  const future = String(nowSec + 301);
  assert.equal(check({ signatureHeader: computeSignature(secret, rawBody, future), timestampHeader: future }).ok, false);
});

test('X-Timestamp no numérico -> rechazo', () => {
  assert.deepEqual(check({ signatureHeader: computeSignature(secret, rawBody, 'abc'), timestampHeader: 'abc' }),
    { ok: false, reason: 'invalid_timestamp' });
});

test('WEBHOOK_REQUIRE_TIMESTAMP=true exige X-Timestamp', () => {
  const r = check({ signatureHeader: computeSignature(secret, rawBody), requireTimestamp: true });
  assert.deepEqual(r, { ok: false, reason: 'missing_timestamp' });
  const ts = String(nowSec);
  assert.equal(check({ signatureHeader: computeSignature(secret, rawBody, ts), timestampHeader: ts, requireTimestamp: true }).ok, true);
});
