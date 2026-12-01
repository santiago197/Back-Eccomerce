// Transformación pura Tienda -> ERP (ODD §8). Toda la aritmética de dinero es entera (BigInt).
//
// 1. gross_i = qty_i * unit_price_i, G = Σ gross_i, D = order_discount
// 2. discount_i = floor(D * gross_i / G)
// 3. r = D - Σ discount_i se suma a la línea de mayor gross (empate -> la primera)
// 4. lineNet_i = gross_i - discount_i, unit_i = floor(lineNet_i / qty_i), rem_i = lineNet_i - unit_i * qty_i
// 5. rem_i = 0 -> una línea; rem_i > 0 -> {qty_i-1 @ unit_i} + {1 @ unit_i + rem_i}
// 6. totalNet = Σ quantity * netUnitPrice === G - D (se verifica aquí mismo)

const toNumber = (big) => {
  const n = Number(big);
  if (!Number.isSafeInteger(n)) throw new RangeError(`Monto fuera del rango entero seguro: ${big}`);
  return n;
};

/**
 * @param {{order_id: string, items: {sku: string, qty: number, unit_price: number}[], order_discount?: number, shipping?: number}} order
 *   Pedido ya validado por orderSchema.
 */
export function mapToErp(order) {
  const items = order.items.map((it) => ({
    sku: it.sku,
    qty: BigInt(it.qty),
    gross: BigInt(it.qty) * BigInt(it.unit_price),
  }));
  const G = items.reduce((s, it) => s + it.gross, 0n);
  const D = BigInt(order.order_discount ?? 0);
  if (D < 0n || D > G) throw new RangeError('order_discount fuera de rango (0..bruto)');

  const discounts = items.map((it) => (G === 0n ? 0n : (D * it.gross) / G)); // BigInt "/" trunca = floor (>= 0)
  const remainder = D - discounts.reduce((s, d) => s + d, 0n);
  if (remainder > 0n) {
    let maxIdx = 0;
    for (let i = 1; i < items.length; i++) if (items[i].gross > items[maxIdx].gross) maxIdx = i;
    discounts[maxIdx] += remainder;
  }

  const lines = [];
  items.forEach((it, i) => {
    const lineNet = it.gross - discounts[i];
    const unit = lineNet / it.qty;
    const rem = lineNet - unit * it.qty;
    if (rem === 0n) {
      lines.push({ item: it.sku, quantity: toNumber(it.qty), netUnitPrice: toNumber(unit) });
    } else {
      // rem > 0 implica qty >= 2, así que qty - 1 >= 1.
      lines.push({ item: it.sku, quantity: toNumber(it.qty - 1n), netUnitPrice: toNumber(unit) });
      lines.push({ item: it.sku, quantity: 1, netUnitPrice: toNumber(unit + rem) });
    }
  });

  const totalNet = lines.reduce((s, l) => s + BigInt(l.quantity) * BigInt(l.netUnitPrice), 0n);
  if (totalNet !== G - D) {
    throw new Error(`Invariante violado: totalNet ${totalNet} !== G - D ${G - D}`);
  }

  return {
    externalId: order.order_id,
    lines,
    totalNet: toNumber(totalNet),
    shippingCost: toNumber(BigInt(order.shipping ?? 0)),
  };
}
