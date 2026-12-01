import { createHmac, timingSafeEqual } from 'node:crypto';

// Verificación HMAC-SHA256 del webhook sobre el body CRUDO (D6, ODD §4.1, §9, §13 Q5).
//  - Sin X-Timestamp: firma = hex(HMAC(secret, rawBody))  (contrato original)
//  - Con X-Timestamp (epoch en s): firma = hex(HMAC(secret, `${ts}.${rawBody}`)), dentro de la ventana de tolerancia
//  - requireTimestamp=true: X-Timestamp obligatorio
//  - El header puede venir con o sin el prefijo "sha256="

const HEX_SHA256 = /^[0-9a-f]{64}$/i;
const EPOCH_SECONDS = /^\d{1,12}$/;

export function computeSignature(secret, rawBody, timestamp) {
  const hmac = createHmac('sha256', secret);
  if (timestamp !== undefined && timestamp !== null) hmac.update(`${timestamp}.`);
  hmac.update(rawBody);
  return hmac.digest('hex');
}

/**
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function checkSignature({
  secret, rawBody, signatureHeader, timestampHeader,
  toleranceSec = 300, requireTimestamp = false, nowMs = Date.now(),
}) {
  if (!signatureHeader) return { ok: false, reason: 'missing_signature' };

  let timestamp;
  if (timestampHeader !== undefined && timestampHeader !== '') {
    if (!EPOCH_SECONDS.test(timestampHeader)) return { ok: false, reason: 'invalid_timestamp' };
    timestamp = timestampHeader;
    const skewSec = Math.abs(Math.floor(nowMs / 1000) - Number(timestamp));
    if (skewSec > toleranceSec) return { ok: false, reason: 'timestamp_out_of_window' };
  } else if (requireTimestamp) {
    return { ok: false, reason: 'missing_timestamp' };
  }

  const provided = signatureHeader.trim().replace(/^sha256=/i, '');
  // Chequeo de formato/longitud antes de timingSafeEqual (que lanza si las longitudes difieren).
  if (!HEX_SHA256.test(provided)) return { ok: false, reason: 'malformed_signature' };

  const expected = Buffer.from(computeSignature(secret, rawBody, timestamp), 'hex');
  const actual = Buffer.from(provided, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

/** Middleware Express. Requiere que req.body sea el Buffer crudo (express.raw). */
export function verifySignature({ secret, toleranceSec, requireTimestamp, now = Date.now, logger }) {
  if (!secret) throw new Error('verifySignature: falta el secreto');
  return (req, res, next) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = checkSignature({
      secret,
      rawBody,
      signatureHeader: req.get('x-signature'),
      timestampHeader: req.get('x-timestamp'),
      toleranceSec,
      requireTimestamp,
      nowMs: now(),
    });
    if (!result.ok) {
      logger?.warn({ reason: result.reason, ip: req.ip }, 'webhook rechazado: firma inválida');
      return res.status(401).json({ error: 'invalid_signature' });
    }
    req.rawBody = rawBody;
    next();
  };
}
