import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseOrder } from '../src/domain/orderSchema.js';
import { sampleOrder } from './fixtures.js';

const paths = (r) => r.error.issues.map((i) => i.path.join('.'));

test('orderSchema: acepta el pedido de ejemplo del readme', () => {
  const r = parseOrder(sampleOrder());
  assert.equal(r.success, true);
  assert.equal(r.data.order_id, 'TD-100482');
});

test('orderSchema: order_id vacío', () => {
  const r = parseOrder(sampleOrder({ order_id: '  ' }));
  assert.equal(r.success, false);
  assert.ok(paths(r).includes('order_id'));
});

test('orderSchema: items vacío', () => {
  const r = parseOrder(sampleOrder({ items: [] }));
  assert.equal(r.success, false);
  assert.ok(paths(r).includes('items'));
});

test('orderSchema: qty debe ser entero > 0', () => {
  for (const qty of [0, -1, 1.5, '2']) {
    const r = parseOrder(sampleOrder({ items: [{ sku: 'A', qty, unit_price: 100 }] }));
    assert.equal(r.success, false, `qty=${qty}`);
    assert.ok(paths(r).includes('items.0.qty'));
  }
});

test('orderSchema: montos enteros >= 0 (pesos enteros)', () => {
  assert.equal(parseOrder(sampleOrder({ shipping: -1 })).success, false);
  assert.equal(parseOrder(sampleOrder({ order_discount: -5 })).success, false);
  assert.equal(parseOrder(sampleOrder({ items: [{ sku: 'A', qty: 1, unit_price: 99.5 }] })).success, false);
});

test('orderSchema: order_discount no puede superar el bruto', () => {
  const r = parseOrder(sampleOrder({ order_discount: 224801 }));
  assert.equal(r.success, false);
  assert.ok(paths(r).includes('order_discount'));
  assert.equal(parseOrder(sampleOrder({ order_discount: 224800 })).success, true);
});

test('orderSchema: currency de 3 letras y created_at ISO-8601', () => {
  assert.equal(parseOrder(sampleOrder({ currency: 'PESOS' })).success, false);
  assert.equal(parseOrder(sampleOrder({ created_at: '18/11/2026' })).success, false);
  assert.equal(parseOrder(sampleOrder({ created_at: '2026-11-18T20:42:10Z' })).success, true);
});

test('orderSchema: rechaza pedidos cuyo bruto supera el rango entero seguro', () => {
  const r = parseOrder(sampleOrder({ order_discount: 0, items: [{ sku: 'A', qty: 1000, unit_price: Number.MAX_SAFE_INTEGER }] }));
  assert.equal(r.success, false);
});
