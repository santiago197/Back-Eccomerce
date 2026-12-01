import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapToErp } from '../src/domain/mapToErp.js';
import { sampleOrder } from './fixtures.js';

const order = (items, order_discount = 0, shipping = 0) =>
  sampleOrder({ order_id: 'T-1', items, order_discount, shipping });

test('mapToErp: TD-100482 produce los valores exactos del ODD §8', () => {
  assert.deepEqual(mapToErp(sampleOrder()), {
    externalId: 'TD-100482',
    lines: [
      { item: 'CAM-001', quantity: 2, netUnitPrice: 80902 },
      { item: 'GOR-014', quantity: 1, netUnitPrice: 40496 },
    ],
    totalNet: 202300,
    shippingCost: 12000,
  });
});

test('mapToErp: no envía customer, currency ni payment_method al ERP (Q4)', () => {
  const erp = mapToErp(sampleOrder());
  assert.deepEqual(Object.keys(erp).sort(), ['externalId', 'lines', 'shippingCost', 'totalNet']);
});

test('mapToErp: descuento 0 deja los precios intactos', () => {
  const erp = mapToErp(order([{ sku: 'A', qty: 3, unit_price: 1000 }, { sku: 'B', qty: 1, unit_price: 7 }], 0, 500));
  assert.deepEqual(erp.lines, [
    { item: 'A', quantity: 3, netUnitPrice: 1000 },
    { item: 'B', quantity: 1, netUnitPrice: 7 },
  ]);
  assert.equal(erp.totalNet, 3007);
  assert.equal(erp.shippingCost, 500);
});

test('mapToErp: una sola línea recibe todo el descuento', () => {
  const erp = mapToErp(order([{ sku: 'A', qty: 2, unit_price: 5000 }], 1000));
  assert.deepEqual(erp.lines, [{ item: 'A', quantity: 2, netUnitPrice: 4500 }]);
  assert.equal(erp.totalNet, 9000);
});

test('mapToErp: el residuo del descuento va a la línea de mayor gross', () => {
  // G = 300, D = 100 -> floor(100*100/300)=33 (A), floor(100*200/300)=66 (B); r = 1 -> B (mayor gross).
  const erp = mapToErp(order([{ sku: 'A', qty: 1, unit_price: 100 }, { sku: 'B', qty: 1, unit_price: 200 }], 100));
  assert.deepEqual(erp.lines, [
    { item: 'A', quantity: 1, netUnitPrice: 67 },
    { item: 'B', quantity: 1, netUnitPrice: 133 },
  ]);
  assert.equal(erp.totalNet, 200);
});

test('mapToErp: en empate de gross el residuo va a la primera línea', () => {
  // G = 300, D = 100 -> 33 cada una; r = 1 -> A (primera de las empatadas).
  const erp = mapToErp(order([
    { sku: 'A', qty: 1, unit_price: 100 },
    { sku: 'B', qty: 1, unit_price: 100 },
    { sku: 'C', qty: 1, unit_price: 100 },
  ], 100));
  assert.deepEqual(erp.lines.map((l) => l.netUnitPrice), [66, 67, 67]);
  assert.equal(erp.totalNet, 200);
});

test('mapToErp: divide la línea cuando lineNet % qty != 0 (100001 / 3 -> 2@33333 + 1@33335)', () => {
  const erp = mapToErp(order([{ sku: 'X', qty: 3, unit_price: 33337 }], 10)); // 100011 - 10 = 100001
  assert.deepEqual(erp.lines, [
    { item: 'X', quantity: 2, netUnitPrice: 33333 },
    { item: 'X', quantity: 1, netUnitPrice: 33335 },
  ]);
  assert.equal(erp.totalNet, 100001);
});

test('mapToErp: descuento igual al bruto deja todo en 0', () => {
  const erp = mapToErp(order([{ sku: 'A', qty: 2, unit_price: 300 }, { sku: 'B', qty: 3, unit_price: 77 }], 831));
  assert.equal(erp.totalNet, 0);
  for (const l of erp.lines) assert.equal(l.netUnitPrice, 0);
});

test('mapToErp: pedido con bruto 0 y descuento 0 no divide entre cero', () => {
  const erp = mapToErp(order([{ sku: 'FREE', qty: 2, unit_price: 0 }], 0));
  assert.deepEqual(erp.lines, [{ item: 'FREE', quantity: 2, netUnitPrice: 0 }]);
  assert.equal(erp.totalNet, 0);
});

// Generador pseudoaleatorio determinista (mulberry32) para que el property test sea reproducible.
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('mapToErp (property): totalNet === G − D, precios enteros >= 0 y cantidades conservadas', () => {
  const rand = rng(20261201);
  const int = (min, max) => min + Math.floor(rand() * (max - min + 1));
  for (let i = 0; i < 2000; i++) {
    const n = int(1, 6);
    const items = Array.from({ length: n }, (_, k) => ({
      sku: `S${int(0, 3)}-${k}`, qty: int(1, 12), unit_price: int(0, 2_000_000),
    }));
    const G = items.reduce((s, it) => s + it.qty * it.unit_price, 0);
    const D = int(0, G);
    const erp = mapToErp(order(items, D, int(0, 50000)));

    const sum = erp.lines.reduce((s, l) => s + l.quantity * l.netUnitPrice, 0);
    assert.equal(erp.totalNet, G - D, `caso ${i}`);
    assert.equal(sum, erp.totalNet, `caso ${i}`);
    for (const l of erp.lines) {
      assert.ok(Number.isSafeInteger(l.netUnitPrice) && l.netUnitPrice >= 0, `caso ${i}`);
      assert.ok(Number.isSafeInteger(l.quantity) && l.quantity > 0, `caso ${i}`);
    }
    const qtyBySku = (arr, key, q) => arr.reduce((m, x) => m.set(x[key], (m.get(x[key]) ?? 0) + x[q]), new Map());
    assert.deepEqual(qtyBySku(erp.lines, 'item', 'quantity'), qtyBySku(items, 'sku', 'qty'), `caso ${i}`);
  }
});
