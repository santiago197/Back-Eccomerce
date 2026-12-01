// Pedido de ejemplo del readme (TD-100482).
export const SAMPLE_ORDER = Object.freeze({
  order_id: 'TD-100482',
  created_at: '2026-11-18T15:42:10-05:00',
  currency: 'COP',
  customer: { name: 'Cliente Demo', email: 'demo@example.com' },
  items: [
    { sku: 'CAM-001', qty: 2, unit_price: 89900 },
    { sku: 'GOR-014', qty: 1, unit_price: 45000 },
  ],
  order_discount: 22500,
  shipping: 12000,
  payment_method: 'credit_card',
});

export function sampleOrder(overrides = {}) {
  return { ...structuredClone(SAMPLE_ORDER), ...overrides };
}
