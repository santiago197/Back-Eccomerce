// Lee y valida la configuración desde variables de entorno (ODD §9, §11).
// Falla al arrancar si falta un secreto obligatorio: mejor fallar rápido que arrancar inseguro (D8).

const REQUIRED = ['ORDERS_WEBHOOK_SECRET', 'ERP_BASE_URL'];

function intVar(env, name, def, { min = 0 } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`Config inválida: ${name} debe ser un entero >= ${min} (valor: "${raw}")`);
  }
  return n;
}

function boolVar(env, name, def) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  if (/^(true|1|yes)$/i.test(raw)) return true;
  if (/^(false|0|no)$/i.test(raw)) return false;
  throw new Error(`Config inválida: ${name} debe ser true/false (valor: "${raw}")`);
}

export function loadConfig(env = process.env) {
  const missing = REQUIRED.filter((k) => !env[k] || !env[k].trim());
  if (missing.length > 0) {
    throw new Error(`Faltan variables de entorno obligatorias: ${missing.join(', ')}`);
  }
  let erpBaseUrl;
  try {
    erpBaseUrl = new URL(env.ERP_BASE_URL).toString().replace(/\/+$/, '');
  } catch {
    throw new Error('Config inválida: ERP_BASE_URL no es una URL válida');
  }

  return Object.freeze({
    port: intVar(env, 'PORT', 3000),
    webhookSecret: env.ORDERS_WEBHOOK_SECRET,
    webhookToleranceSec: intVar(env, 'WEBHOOK_TOLERANCE_SEC', 300, { min: 1 }),
    webhookRequireTimestamp: boolVar(env, 'WEBHOOK_REQUIRE_TIMESTAMP', false),
    erpBaseUrl,
    erpApiKey: env.ERP_API_KEY || undefined,
    erpTimeoutMs: intVar(env, 'ERP_TIMEOUT_MS', 5000, { min: 1 }),
    erpMaxAttempts: intVar(env, 'ERP_MAX_ATTEMPTS', 8, { min: 1 }),
    retryBaseMs: intVar(env, 'RETRY_BASE_MS', 1000, { min: 1 }),
    retryMaxMs: intVar(env, 'RETRY_MAX_MS', 60000, { min: 1 }),
    retryAfterMaxMs: intVar(env, 'RETRY_AFTER_MAX_MS', 3600000, { min: 1 }),
    workerConcurrency: intVar(env, 'WORKER_CONCURRENCY', 5, { min: 1 }),
    dbPath: env.DB_PATH || './data/orders.db',
    logLevel: env.LOG_LEVEL || 'info',
  });
}
