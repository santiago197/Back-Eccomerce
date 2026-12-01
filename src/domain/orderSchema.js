import { z } from 'zod';

// Pedido tal como lo envía la tienda (ODD §8, "Validaciones de entrada").
// Montos en pesos enteros (D5); z.int() exige un entero seguro.
const money = z.int().nonnegative();

const itemSchema = z.object({
  sku: z.string().trim().min(1),
  qty: z.int().positive(),
  unit_price: money,
});

export const orderSchema = z
  .object({
    order_id: z.string().trim().min(1).max(200),
    created_at: z.iso.datetime({ offset: true }),
    currency: z.string().regex(/^[A-Za-z]{3}$/, 'Debe ser un código de 3 letras'),
    customer: z
      .object({
        name: z.string().optional(),
        email: z.string().optional(),
      })
      .optional(),
    items: z.array(itemSchema).min(1),
    order_discount: money.default(0),
    shipping: money.default(0),
    payment_method: z.string().optional(),
  })
  .superRefine((order, ctx) => {
    // Bruto con BigInt para detectar desbordes antes de que lleguen al mapeo.
    const gross = order.items.reduce((s, it) => s + BigInt(it.qty) * BigInt(it.unit_price), 0n);
    if (gross > BigInt(Number.MAX_SAFE_INTEGER)) {
      ctx.addIssue({ code: 'custom', path: ['items'], message: 'El bruto del pedido excede el rango entero seguro' });
      return;
    }
    if (BigInt(order.order_discount) > gross) {
      ctx.addIssue({ code: 'custom', path: ['order_discount'], message: 'order_discount no puede superar el bruto del pedido' });
    }
  });

/** @returns {{success: true, data: object} | {success: false, error: z.ZodError}} */
export function parseOrder(input) {
  return orderSchema.safeParse(input);
}

/** Convierte los issues de Zod en un formato estable para la respuesta 400. */
export function formatIssues(error) {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}
