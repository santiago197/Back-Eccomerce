import { createHash } from 'node:crypto';
import { parseOrder, formatIssues } from '../domain/orderSchema.js';
import { mapToErp } from '../domain/mapToErp.js';
import { canonicalJson } from '../domain/canonicalJson.js';

// Caso de uso: recibir un pedido de forma idempotente (ODD §4.1, D3, Q3).
// La firma ya se validó antes de llegar aquí.
//
// Resultado:
//   { kind: 'invalid',   details }
//   { kind: 'created',   orderId, status: 'PENDING' }
//   { kind: 'duplicate', orderId, status }            mismo payload_hash: no se encola de nuevo
//   { kind: 'conflict',  orderId }                    mismo order_id, contenido distinto: no se sobrescribe

export function receiveOrder({ rawBody, repo, logger, now = Date.now() }) {
  let json;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { kind: 'invalid', details: [{ path: '', message: 'JSON mal formado' }] };
  }

  const parsed = parseOrder(json);
  if (!parsed.success) return { kind: 'invalid', details: formatIssues(parsed.error) };

  const order = parsed.data;
  const orderId = order.order_id;
  // Hash sobre la forma canónica del pedido validado (no sobre los bytes crudos): un reenvío legítimo
  // re-serializado (otro orden de claves o espacios) es un duplicado, no un conflicto.
  // La firma HMAC sí se valida sobre los bytes crudos (verifySignature).
  const payloadHash = createHash('sha256').update(canonicalJson(order)).digest('hex');
  // El mapeo es puro y determinista: se guarda desde ya para auditoría y para que la consulta lo muestre.
  const erpPayload = mapToErp(order);

  const inserted = repo.insertIfAbsent({
    orderId,
    payloadHash,
    sourcePayload: rawBody.toString('utf8'),
    erpPayload: JSON.stringify(erpPayload),
    now,
  });

  if (inserted) {
    logger?.info({ order_id: orderId, status: 'PENDING' }, 'pedido recibido');
    return { kind: 'created', orderId, status: 'PENDING' };
  }

  const existing = repo.findById(orderId);
  if (existing.payload_hash === payloadHash) {
    logger?.info({ order_id: orderId, status: existing.status }, 'pedido duplicado ignorado');
    return { kind: 'duplicate', orderId, status: existing.status };
  }

  logger?.warn({ order_id: orderId, status: existing.status }, 'conflicto: mismo order_id con contenido distinto');
  return { kind: 'conflict', orderId };
}
