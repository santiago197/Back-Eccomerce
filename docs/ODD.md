
Referencia: https://github.com/Gentleman-Programming/gentle-ai/tree/main

# ODD — Servicio de integración de pedidos Tienda → ERP

| Campo | Valor |
|---|---|
| Estado | Borrador v1 |
| Fecha | 2026-12-01 |
| Stack | Node.js 24 · Express 5 · SQLite (`node:sqlite`) · Zod · Pino |
| Alcance | Recibir pedidos por webhook, transformarlos al formato del ERP, entregarlos de forma confiable e idempotente |

---

## 1. Contexto y objetivo

La tienda online notifica pedidos por webhook. El ERP es lento y poco confiable (≈30 % de errores 503 y latencias altas). Hay que garantizar que:

1. Solo se aceptan pedidos auténticos (firma HMAC).
2. Cada pedido llega **exactamente una vez de forma efectiva** al ERP, aunque la tienda lo reenvíe o el ERP falle.
3. Si el ERP falla, se reintenta y el estado del pedido se puede consultar en todo momento.
4. No hay secretos en el código.

**Fuera de alcance:** actualizar o cancelar pedidos ya enviados, autenticación del API de consulta, multi-tenant y despliegue en la nube.

---

## 2. Decisiones de arquitectura (y por qué)

| # | Decisión | Alternativa descartada | Por qué |
|---|---|---|---|
| D1 | **Recibir y procesar por separado**: el webhook guarda el pedido y responde `202`; un worker lo envía al ERP | Llamar al ERP dentro del request | El ERP puede tardar varios segundos y falla el 30 % de las veces. Si el webhook esperara al ERP, la tienda vería timeouts y reenviaría el pedido, lo que generaría más duplicados. |
| D2 | **Outbox persistente en SQLite** (`node:sqlite`, nativo en Node 24) | Cola en memoria / Redis / RabbitMQ | Si el proceso se cae, no se pierden pedidos. No hace falta infraestructura extra ni compilar módulos nativos en Windows. Si el volumen crece, se cambia por Postgres + cola gestionada sin tocar el dominio. |
| D3 | **Idempotencia en dos capas**: `order_id` como PK en nuestra BD + cabecera `Idempotency-Key: <order_id>` al ERP | Deduplicar solo en memoria | La 1.ª capa absorbe los reenvíos de la tienda. La 2.ª cubre el caso difícil: el ERP procesó el pedido pero se agotó el tiempo de espera de nuestra llamada, y el reintento no debe crear un duplicado. |
| D4 | **Reintentos con backoff exponencial + jitter**, con un número máximo de intentos y estado `FAILED` (dead letter) | Reintentos inmediatos e infinitos | Evita castigar a un ERP que ya está degradado y deja el fallo visible en vez de ocultarlo. |
| D5 | **Dinero en enteros (unidades menores)** | `float` | Evita errores de redondeo. COP se maneja en pesos enteros en el ejemplo. |
| D6 | **Validar la firma sobre el body crudo** (`express.raw`) | Volver a serializar el JSON parseado | Un `JSON.stringify` puede cambiar espacios u orden de claves, y entonces el HMAC no coincidiría. |
| D7 | **Arquitectura por capas** (http → application → domain ← infra) | Todo en `index.js` | El mapeo y las reglas de dinero quedan como funciones puras y fáciles de probar. El cliente del ERP y la BD se pueden reemplazar. |
| D8 | Configuración por variables de entorno (`node --env-file=.env`) y **fallar al arrancar** si falta algún secreto | Valores por defecto en el código | Es un requisito explícito. Además es mejor fallar rápido que arrancar inseguro. |

---

## 3. Vista de componentes

```
            ┌───────────────────────── order-service (:3000) ─────────────────────────┐
 Tienda ──► │ POST /webhooks/orders                                                   │
 (HMAC)     │   1. verifySignature (raw body, timingSafeEqual)                        │
            │   2. validate (Zod)                                                     │
            │   3. upsert idempotente en `orders` (status=PENDING) ──► 202 / 200 / 409│
            │                                                                         │
            │ Worker (loop cada 1 s)                                                  │
            │   claim pedidos due (lease) → mapToErp → ErpClient.send ─────────────────┼──► ERP mock (:4000)
            │   éxito → SENT | error transitorio → RETRYING | agotado/4xx → FAILED     │    POST /erp/orders
            │                                                                         │    30 % 503, latencia 0–8 s,
            │ GET /orders/:id · GET /orders?status= · POST /orders/:id/retry · /health │    dedup por externalId
            └──────────────────────────────── SQLite (data/orders.db) ────────────────┘
```

### Estructura de carpetas

```
src/
  config.js                 # lee y valida env vars (falla si faltan)
  server.js                 # arranque: app http + worker
  app.js                    # construcción de Express (inyectable para tests)
  http/
    webhookRoutes.js        # POST /webhooks/orders
    orderRoutes.js          # consulta y reintento manual
    verifySignature.js      # middleware HMAC
  domain/
    orderSchema.js          # Zod schema del pedido de la tienda
    mapToErp.js             # transformación pura + prorrateo de descuento
    retryPolicy.js          # cálculo de backoff y clasificación de errores
  application/
    receiveOrder.js         # caso de uso: recibir (idempotente)
    dispatchWorker.js       # caso de uso: enviar pendientes al ERP
  infra/
    db.js                   # node:sqlite + migraciones
    orderRepository.js
    erpClient.js            # fetch + timeout + Idempotency-Key
    logger.js               # pino
erp-mock/
  server.js                 # ERP simulado
test/
  *.test.js                 # node:test + supertest
```

---

## 4. Contratos de API

### 4.1 `POST /webhooks/orders`

**Headers:** `Content-Type: application/json`, `X-Signature: <hex(HMAC-SHA256(rawBody, ORDERS_WEBHOOK_SECRET))>`.
Se acepta con o sin el prefijo `sha256=`.

| Caso | Respuesta |
|---|---|
| Firma ausente o inválida | `401 {"error":"invalid_signature"}` (no se procesa ni se guarda) |
| JSON mal formado o falla la validación | `400 {"error":"invalid_payload","details":[...]}` |
| Pedido nuevo | `202 {"order_id","status":"PENDING"}` |
| Reenvío con el **mismo** contenido (mismo hash del body) | `200 {"order_id","status":<estado actual>,"duplicate":true}` (no se encola de nuevo) |
| Mismo `order_id` con **contenido distinto** | `409 {"error":"order_conflict"}` + log `warn`. No se sobrescribe: el ERP no admite modificaciones (pregunta abierta Q3) |
| Body > 100 kb | `413` |

> La firma se valida **antes** de parsear el JSON, para no gastar CPU en peticiones no autenticadas.

### 4.2 Consulta de estado

- `GET /orders/:orderId` → `200 { order_id, status, attempts, last_error, next_attempt_at, erp_id, erp_payload, created_at, updated_at }` · `404` si no existe.
- `GET /orders?status=FAILED` → lista paginada (`limit` ≤ 100).
- `POST /orders/:orderId/retry` → solo si el estado es `FAILED`. Vuelve a `PENDING` con `attempts=0` y responde `202`. En cualquier otro estado responde `409`.
- `GET /health` → `200 {status:"ok", db:"ok"}`.

### 4.3 ERP (mock) — `POST /erp/orders`

- Header `Idempotency-Key`. Si ya conoce el `externalId`, responde `200` con el mismo `erpId` (no duplica).
- 30 % de las veces responde `503` (configurable con `ERP_FAILURE_RATE`).
- Latencia aleatoria de 0 a 8 s (`ERP_MAX_DELAY_MS`), de modo que algunas llamadas superan nuestro timeout de 5 s.
- Una petición válida y nueva responde `201 {"erpId":"ERP-<uuid>","externalId"}`.
- Un payload inválido responde `422` (error no reintentable).
- `GET /erp/orders` lista lo recibido, para comprobar que no hay duplicados.

---

## 5. Modelo de datos

Tabla `orders`:

| Columna | Tipo | Notas |
|---|---|---|
| `order_id` | TEXT PK | Clave de idempotencia |
| `payload_hash` | TEXT | sha256 del pedido **validado en forma canónica** (claves ordenadas, defaults aplicados, campos desconocidos descartados). Así, un reenvío re-serializado cuenta como duplicado y no como conflicto. La firma sí se valida sobre el body crudo. |
| `source_payload` | TEXT (JSON) | Pedido original |
| `erp_payload` | TEXT (JSON) | Resultado del mapeo (para auditoría) |
| `status` | TEXT | Ver §6 |
| `attempts` | INTEGER | Intentos realizados |
| `next_attempt_at` | INTEGER (epoch ms) | Cuándo puede reintentarse |
| `locked_until` | INTEGER (epoch ms) | Lease del worker |
| `last_error` | TEXT | Último error (código o mensaje) |
| `erp_id` | TEXT | Id devuelto por el ERP |
| `created_at` / `updated_at` | INTEGER | |

Índice: `(status, next_attempt_at)`.

---

## 6. Máquina de estados

```
            receive
   (nuevo) ────────► PENDING ──claim──► PROCESSING ──2xx──────────────► SENT ✅
                        ▲                   │
                        │                   ├─ 503/5xx/timeout/red ─► RETRYING ──(due)──┐
                        │                   │                             │             │
                        │                   │                  attempts ≥ MAX           │
                        │                   │                             ▼             │
                        │                   └─ 4xx (≠408/429) ────────► FAILED ❌       │
                        │                                                 │             │
                        └──────────── POST /orders/:id/retry ─────────────┘             │
                                     PROCESSING ◄──────────claim─────────────────────────┘
```

- **Claim atómico:** `UPDATE ... SET status='PROCESSING', locked_until=now+30s WHERE status IN ('PENDING','RETRYING') AND next_attempt_at<=now AND (locked_until IS NULL OR locked_until<now)`. Es seguro aunque se levanten varias instancias.
- **Recuperación tras un crash:** un pedido en `PROCESSING` con el lease vencido se puede volver a reclamar. El reenvío es seguro gracias a `Idempotency-Key`.

---

## 7. Política de reintentos

| Parámetro | Valor por defecto | Variable de entorno |
|---|---|---|
| Timeout por llamada | 5 000 ms | `ERP_TIMEOUT_MS` |
| Intentos máximos | 8 | `ERP_MAX_ATTEMPTS` |
| Backoff | `min(base · 2^(n-1), max)` con *full jitter* | `RETRY_BASE_MS=1000`, `RETRY_MAX_MS=60000` |
| Concurrencia del worker | 5 pedidos en paralelo | `WORKER_CONCURRENCY` |

**Clasificación de errores:**

- *Reintentable:* `503`, `502`, `504`, `500`, `408`, `429` (se respeta `Retry-After`), timeout (`AbortSignal.timeout`) y errores de red.
- *No reintentable:* `400`, `401`, `403`, `404`, `409` y `422`. El pedido pasa a `FAILED` de inmediato porque reintentar no lo arregla.
- *Timeout = resultado ambiguo:* el ERP pudo haber procesado el pedido. Se reintenta con la misma `Idempotency-Key`, y el ERP devuelve el `erpId` existente.

Con 8 intentos y una probabilidad de fallo de 0,3, la probabilidad de agotar los reintentos por 503 es de ≈ 0,3⁸ ≈ 0,007 %. La ventana total es de unos 3 a 4 minutos.

---

## 8. Reglas de transformación (Tienda → ERP)

| ERP | Origen | Regla |
|---|---|---|
| `externalId` | `order_id` | Copia directa |
| `lines[].item` | `items[].sku` | Copia directa |
| `lines[].quantity` | `items[].qty` | Entero > 0 |
| `lines[].netUnitPrice` | `unit_price` − descuento prorrateado | **Neto de descuento** (sin desglosar IVA), en **pesos enteros** |
| `totalNet` | Σ `quantity × netUnitPrice` | Mercancía neta de descuento, **sin** envío. Siempre igual a la suma de las líneas |
| `shippingCost` | `shipping` | Copia directa |

**Prorrateo de `order_discount`** (decisiones Q1, Q2 y Q6: proporcional al valor de cada línea, en pesos sin decimales, con el residuo en la línea de mayor valor):

1. `gross_i = qty_i × unit_price_i`, `G = Σ gross_i`, `D = order_discount`.
2. `discount_i = floor(D × gross_i / G)`, calculado con aritmética entera (`BigInt` o `Math.floor` sobre enteros seguros).
3. Residuo del descuento: `r = D − Σ discount_i` se suma a la **línea de mayor `gross_i`** (en caso de empate, la primera en el orden del pedido).
4. `lineNet_i = gross_i − discount_i`, `unit_i = floor(lineNet_i / qty_i)` y `rem_i = lineNet_i − unit_i × qty_i`.
5. Si `rem_i = 0`, se genera una sola línea `{item, quantity: qty_i, netUnitPrice: unit_i}`.
   Si `rem_i > 0`, **se divide la línea** en dos con el mismo SKU (decisión del negocio):
   `{quantity: qty_i − 1, netUnitPrice: unit_i}` + `{quantity: 1, netUnitPrice: unit_i + rem_i}`.
6. `totalNet = Σ quantity × netUnitPrice`. Invariante verificado en el código y en las pruebas: `totalNet === G − D` exacto y todos los precios enteros ≥ 0.

Ejemplo de división: `lineNet = 100001` y `qty = 3` → `{quantity: 2, netUnitPrice: 33333}` + `{quantity: 1, netUnitPrice: 33335}` = 100001.

**Ejemplo con el pedido TD-100482:**

| SKU | qty | gross | descuento | lineNet | netUnitPrice |
|---|---|---|---|---|---|
| CAM-001 | 2 | 179 800 | 17 996 | 161 804 | 80 902 |
| GOR-014 | 1 | 45 000 | 4 504 | 40 496 | 40 496 |
| **Total** | | 224 800 | 22 500 | **202 300** | |

```json
{
  "externalId": "TD-100482",
  "lines": [
    { "item": "CAM-001", "quantity": 2, "netUnitPrice": 80902 },
    { "item": "GOR-014", "quantity": 1, "netUnitPrice": 40496 }
  ],
  "totalNet": 202300,
  "shippingCost": 12000
}
```

**Validaciones de entrada (Zod):** `order_id` no vacío; `items` con al menos 1 elemento; `qty` entero > 0; `unit_price`, `order_discount` y `shipping` ≥ 0; `order_discount` ≤ bruto; `currency` de 3 letras; `created_at` en ISO-8601. Los campos `customer`, `payment_method` y `currency` se guardan, pero el ERP no los recibe en el formato dado (Q4).

---

## 9. Seguridad

- Variables obligatorias: `ORDERS_WEBHOOK_SECRET` y `ERP_BASE_URL`. Opcional: `ERP_API_KEY`. El servicio aborta al arrancar si falta alguna obligatoria.
- `.env` está en `.gitignore`. Se versiona un `.env.example` sin valores reales.
- La comparación del HMAC usa `crypto.timingSafeEqual` y verifica primero la longitud.
- Límite de body de 100 kb.
- Los logs no incluyen la firma, el secreto ni los datos personales del cliente (redact de `customer.email` y `customer.name` en pino).
- Anti-replay (Q5): `X-Timestamp` firmado con una ventana de `WEBHOOK_TOLERANCE_SEC`, y `WEBHOOK_REQUIRE_TIMESTAMP` para exigirlo. Ver §13.

---

## 10. Observabilidad

- Logs JSON (pino) con `order_id`, `attempt`, `status`, `erp_status` y `duration_ms` en cada transición.
- El estado de cada pedido se consulta por API (§4.2). `GET /orders?status=FAILED` funciona como bandeja de dead letters.
- (Futuro) Métricas Prometheus: `orders_received_total`, `erp_calls_total{result}`, `orders_failed_total` y la latencia del ERP.

---

## 11. Configuración (`.env.example`)

```
PORT=3000
ORDERS_WEBHOOK_SECRET=
WEBHOOK_TOLERANCE_SEC=300
WEBHOOK_REQUIRE_TIMESTAMP=false
ERP_BASE_URL=http://localhost:4000
ERP_API_KEY=
ERP_TIMEOUT_MS=5000
ERP_MAX_ATTEMPTS=8
RETRY_BASE_MS=1000
RETRY_MAX_MS=60000
RETRY_AFTER_MAX_MS=3600000
WORKER_CONCURRENCY=5
DB_PATH=./data/orders.db
LOG_LEVEL=info
# ERP mock
ERP_MOCK_PORT=4000
ERP_FAILURE_RATE=0.3
ERP_MAX_DELAY_MS=8000
```

---

## 12. Estrategia de pruebas (`node --test` + supertest)

| Nivel | Casos clave |
|---|---|
| Unit — `mapToErp` | Ejemplo TD-100482 → valores exactos; descuento 0; una sola línea; residuo del descuento a la línea de mayor valor (y empate → la primera); división de línea cuando `lineNet % qty ≠ 0`; descuento = bruto; invariante `totalNet === G − D` sobre pedidos aleatorios (property test) |
| Unit — `retryPolicy` | Backoff creciente y acotado; clasificación 503 → reintentar, 422 → fallar; `Retry-After` |
| Unit — `verifySignature` | Firma válida, inválida, ausente, con prefijo `sha256=`, longitud distinta |
| Integración — webhook | 202 nuevo, 200 duplicado, 409 conflicto, 401, 400 |
| Integración — worker + mock | Con `ERP_FAILURE_RATE=1` → termina en `FAILED`; con 0 → `SENT`; timeout y luego éxito → un solo registro en el ERP |
| E2E manual | Script `scripts/send-sample.js` que firma y envía el pedido de ejemplo N veces → el ERP tiene 1 registro |

---

## 13. Decisiones de negocio (preguntas resueltas)

| # | Pregunta | Decisión |
|---|---|---|
| Q1 | ¿`netUnitPrice` es neto de descuento o neto de IVA? | **Neto de descuento**, sin desglosar IVA. El residuo del redondeo va a la línea de mayor valor y la suma de las líneas netas debe coincidir con `totalNet`. |
| Q2 | ¿Qué pasa si el descuento no se divide exacto entre unidades? | Prorrateo proporcional al valor de cada línea, **en pesos sin decimales**. Si el neto de una línea no es divisible entre su `qty`, **la línea se divide** en dos (`qty−1` al precio base + 1 unidad con el residuo). Ver §8. |
| Q3 | ¿Un mismo `order_id` con contenido distinto? | **409 Conflict**, sin sobrescribir, y queda registrado en el log. |
| Q4 | ¿El ERP necesita el cliente, la moneda o el método de pago? | **No.** El ERP recibe solo el formato definido. Esos campos se guardan en `source_payload` para auditoría. |
| Q5 | ¿Anti-replay con timestamp firmado? | **Se implementa.** Si llega `X-Timestamp` (epoch en segundos), la firma se calcula sobre `` `${timestamp}.${rawBody}` `` y se rechaza (401) si se sale de la ventana `WEBHOOK_TOLERANCE_SEC` (300 por defecto). Sin `X-Timestamp`, la firma es el HMAC del body (contrato original). Con `WEBHOOK_REQUIRE_TIMESTAMP=true`, el timestamp pasa a ser obligatorio (recomendado en producción, cuando la tienda lo soporte). |
| Q6 | ¿`totalNet` incluye el envío? | **No.** `totalNet` es la suma de las líneas netas; el envío va en `shippingCost`. |

---

## 14. Plan de implementación

1. Configuración, logger, BD y migración.
2. `orderSchema` y `mapToErp` con sus pruebas (TDD).
3. Middleware HMAC y endpoint del webhook con idempotencia.
4. ERP mock.
5. `erpClient`, `retryPolicy` y el worker con lease.
6. Endpoints de consulta y reintento manual.
7. Script E2E y README de uso.
