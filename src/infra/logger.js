import pino from 'pino';

// Nunca se loguean la firma, el secreto ni los datos personales del cliente (ODD §9).
export const REDACT_PATHS = [
  'customer.name',
  'customer.email',
  '*.customer.name',
  '*.customer.email',
  'headers["x-signature"]',
  'req.headers["x-signature"]',
  '*.headers["x-signature"]',
  'signature',
  'secret',
];

export function createLogger({ level = 'info', destination } = {}) {
  const options = {
    level,
    base: { service: 'order-service' },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  };
  return destination ? pino(options, destination) : pino(options);
}
