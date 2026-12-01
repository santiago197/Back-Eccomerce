// E2E manual (ODD §12): firma y envía el pedido de ejemplo del readme N veces.
//
//   npm run send-sample -- 5                 # 5 envíos secuenciales
//   npm run send-sample -- 5 --parallel      # 5 envíos simultáneos
//   npm run send-sample -- 3 --timestamp     # firma con X-Timestamp (anti-replay, ODD §13 Q5)
//   npm run send-sample -- 1 --order-id TD-200001
//
// Variables: ORDERS_WEBHOOK_SECRET (obligatoria), WEBHOOK_URL (por defecto http://localhost:$PORT/webhooks/orders).
import { createHmac } from 'node:crypto';
import { parseArgs } from 'node:util';

const SAMPLE_ORDER = {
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
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    parallel: { type: 'boolean', default: false },
    timestamp: { type: 'boolean', default: false },
    'order-id': { type: 'string' },
    url: { type: 'string' },
  },
});

const count = positionals[0] === undefined ? 1 : Number(positionals[0]);
if (!Number.isSafeInteger(count) || count < 1) {
  console.error('Uso: npm run send-sample -- <N> [--parallel] [--timestamp] [--order-id ID] [--url URL]');
  process.exit(1);
}
const secret = process.env.ORDERS_WEBHOOK_SECRET;
if (!secret) {
  console.error('Falta ORDERS_WEBHOOK_SECRET (defínela en .env o en el entorno).');
  process.exit(1);
}
const url = values.url ?? process.env.WEBHOOK_URL ?? `http://localhost:${process.env.PORT || 3000}/webhooks/orders`;
const body = JSON.stringify({ ...SAMPLE_ORDER, order_id: values['order-id'] ?? SAMPLE_ORDER.order_id });

async function sendOnce(i) {
  const headers = { 'Content-Type': 'application/json' };
  const hmac = createHmac('sha256', secret);
  if (values.timestamp) {
    const ts = String(Math.floor(Date.now() / 1000));
    headers['X-Timestamp'] = ts;
    hmac.update(`${ts}.`);
  }
  headers['X-Signature'] = `sha256=${hmac.update(body).digest('hex')}`;

  const started = performance.now();
  try {
    const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
    const text = await res.text();
    console.log(`#${i} -> ${res.status} ${text} (${Math.round(performance.now() - started)} ms)`);
    return res.status;
  } catch (err) {
    console.log(`#${i} -> error: ${err.cause?.code ?? err.message}`);
    return 0;
  }
}

console.log(`Enviando ${count} vez/veces a ${url}${values.parallel ? ' en paralelo' : ''}`);
const statuses = values.parallel
  ? await Promise.all(Array.from({ length: count }, (_, i) => sendOnce(i + 1)))
  : await (async () => { const out = []; for (let i = 1; i <= count; i++) out.push(await sendOnce(i)); return out; })();

const summary = statuses.reduce((m, s) => ({ ...m, [s]: (m[s] ?? 0) + 1 }), {});
console.log('Resumen por código HTTP:', summary);
const orderId = JSON.parse(body).order_id;
console.log(`Estado:     GET http://localhost:${process.env.PORT || 3000}/orders/${orderId}`);
console.log(`ERP (mock): GET ${process.env.ERP_BASE_URL || 'http://localhost:4000'}/erp/orders  -> debe haber 1 registro`);
// exitCode (no process.exit): en Windows, salir con sockets de fetch cerrándose dispara un assert de libuv.
process.exitCode = statuses.every((s) => s >= 200 && s < 300) ? 0 : 1;
