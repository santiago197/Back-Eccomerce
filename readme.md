Construye un servicio pequeño que reciba pedidos de una tienda online, los convierta al formato de un ERP y los envíe. Puedes usar tu herramienta de IA habitual y el lenguaje que prefieras. Cuéntame en voz alta qué decides y por qué. Puedes hacerme preguntas."

Requisitos

Endpoint POST /webhooks/orders que recibe el pedido en JSON.
Valida la firma del webhook: cabecera X-Signature con el HMAC-SHA256 del cuerpo, usando un secreto compartido.
Convierte el pedido al formato del ERP.
Envía el pedido al ERP. El ERP es un servicio simulado: el candidato puede escribir un mock sencillo con ayuda de la IA, que falle cerca del 30% de las veces con error 503 y a veces tarde en responder.
La tienda puede enviar el mismo pedido más de una vez: no debe duplicarse en el ERP.
Si el ERP falla, el servicio reintenta con una política razonable y deja visible el estado del pedido.
Ningún secreto va escrito en el código: se leen de variables de entorno (por ejemplo, ORDERS_WEBHOOK_SECRET).


Pedido de la tienda (ejemplo)

{
  "order_id": "TD-100482",
  "created_at": "2026-11-18T15:42:10-05:00",
  "currency": "COP",
  "customer": { "name": "Cliente Demo", "email": "demo@example.com" },
  "items": [
    { "sku": "CAM-001", "qty": 2, "unit_price": 89900 },
    { "sku": "GOR-014", "qty": 1, "unit_price": 45000 }
  ],
  "order_discount": 22500,
  "shipping": 12000,
  "payment_method": "credit_card"
}

###Formato que espera el ERP

{
  "externalId": "TD-100482",
  "lines": [
    { "item": "CAM-001", "quantity": 2, "netUnitPrice": 0 },
    { "item": "GOR-014", "quantity": 1, "netUnitPrice": 0 }
  ],
  "totalNet": 0,
  "shippingCost": 12000
}

---

# Solución: `order-service`

Servicio en **Node.js 24** que recibe pedidos de la tienda por webhook, valida la firma HMAC, los convierte al formato del ERP y los entrega de forma **confiable e idempotente**, con reintentos y estado consultable. Incluye un **ERP simulado** que falla el 30 % de las veces y a veces tarda en responder.

> El documento de diseño completo (decisiones, contratos, máquina de estados, reglas de negocio) está en [`docs/ODD.md`](docs/ODD.md). Este README resume cómo usarlo, qué se construyó y por qué.

## Contenido

1. [Inicio rápido](#1-inicio-rápido)
2. [Configuración](#2-configuración)
3. [Pruebas](#3-pruebas)
4. [Especificación de la API](#4-especificación-de-la-api)
5. [Conversión al formato del ERP](#5-conversión-al-formato-del-erp)
6. [Estados del pedido y reintentos](#6-estados-del-pedido-y-reintentos)
7. [Arquitectura](#7-arquitectura)
8. [Decisiones y por qué](#8-decisiones-y-por-qué)
9. [Cómo se construyó](#9-cómo-se-construyó)
10. [Limitaciones y siguientes pasos](#10-limitaciones-y-siguientes-pasos)

---

## 1. Inicio rápido

**Requisitos:** Node.js **24** o superior. El servicio usa funciones nativas de Node (`node:sqlite`, `fetch`, `--env-file`, `node:test`), así que no hay que compilar módulos nativos ni instalar una base de datos.

### 1.1 Instalar y configurar

```bash
npm install
cp .env.example .env        # En PowerShell: Copy-Item .env.example .env
```

Edita `.env` y define **como mínimo** `ORDERS_WEBHOOK_SECRET` (un valor largo y aleatorio). `ERP_BASE_URL` ya viene apuntando al mock local. Si falta alguna de las dos, el servicio se niega a arrancar y explica qué falta.

Para generar un secreto:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 1.2 Levantar el ERP simulado y el servicio (dos terminales)

```bash
npm run erp-mock    # ERP simulado en :4000 (30 % de 503, latencia de 0 a 8 s, deduplica por externalId)
npm start           # order-service en :3000 (webhook, API de consulta y worker de envío)
```

`npm run dev` arranca el servicio con recarga automática.

### 1.3 Enviar el pedido de ejemplo

```bash
npm run send-sample -- 5                    # firma (HMAC-SHA256) y envía el pedido del enunciado 5 veces
npm run send-sample -- 5 --parallel         # los 5 envíos a la vez
npm run send-sample -- 1 --timestamp        # firma con X-Timestamp (anti-replay)
npm run send-sample -- 1 --order-id TD-200001
```

El primer envío responde `202`. Los reenvíos responden `200 {"duplicate": true}`. Al final, el script imprime un resumen por código HTTP.

### 1.4 Ver el resultado

```bash
curl localhost:3000/orders/TD-100482                 # estado, intentos, último error, erp_id y payload enviado
curl "localhost:3000/orders?status=FAILED"           # bandeja de pedidos fallidos
curl -X POST localhost:3000/orders/TD-100482/retry   # reintento manual (solo desde FAILED)
curl localhost:3000/health
curl localhost:4000/erp/orders                       # lo que recibió el ERP: un registro por pedido
```

---

## 2. Configuración

Todas las variables se leen del entorno (o de `.env`). **Ningún secreto está en el código**, y `.env` está en `.gitignore`.

| Variable | Por defecto | Descripción |
|---|---|---|
| `ORDERS_WEBHOOK_SECRET` | — (**obligatoria**) | Secreto compartido para el HMAC del webhook |
| `ERP_BASE_URL` | — (**obligatoria**) | URL base del ERP, por ejemplo `http://localhost:4000` |
| `ERP_API_KEY` | vacío | Si se define, se envía como `Authorization: Bearer` |
| `PORT` | `3000` | Puerto del servicio |
| `WEBHOOK_TOLERANCE_SEC` | `300` | Ventana de validez de `X-Timestamp` |
| `WEBHOOK_REQUIRE_TIMESTAMP` | `false` | Si es `true`, `X-Timestamp` es obligatorio |
| `ERP_TIMEOUT_MS` | `5000` | Timeout de cada llamada al ERP |
| `ERP_MAX_ATTEMPTS` | `8` | Intentos antes de marcar el pedido como `FAILED` |
| `RETRY_BASE_MS` / `RETRY_MAX_MS` | `1000` / `60000` | Base y tope del backoff exponencial |
| `RETRY_AFTER_MAX_MS` | `3600000` | Tope para la espera que pida el ERP con `Retry-After` |
| `WORKER_CONCURRENCY` | `5` | Envíos simultáneos al ERP |
| `DB_PATH` | `./data/orders.db` | Archivo SQLite |
| `LOG_LEVEL` | `info` | Nivel de log de pino |
| `ERP_MOCK_PORT` | `4000` | Puerto del ERP simulado |
| `ERP_FAILURE_RATE` | `0.3` | Probabilidad de que el mock responda `503` |
| `ERP_MAX_DELAY_MS` | `8000` | Latencia máxima del mock |

---

## 3. Pruebas

### 3.1 Pruebas automáticas

```bash
npm test
```

Son **88 pruebas** con `node:test` y `supertest`. Usan SQLite en memoria, levantan el ERP simulado en puertos efímeros e inyectan el reloj, así que **no necesitan `.env` ni servicios corriendo** y tardan unos 2-3 segundos.

| Archivo | Pruebas | Qué cubre |
|---|---|---|
| `config.test.js` | 5 | Falla si faltan secretos; valida enteros, booleanos y la URL |
| `infra.test.js` | 3 | Migraciones de la BD y redact de datos personales en los logs |
| `orderSchema.test.js` | 8 | Validación del pedido de la tienda |
| `mapToErp.test.js` | 10 | Pedido TD-100482 exacto, residuo del descuento, división de línea y 2000 pedidos aleatorios donde siempre `totalNet = bruto − descuento` |
| `verifySignature.test.js` | 11 | Firma válida o inválida, prefijo `sha256=`, longitudes distintas, ventana de `X-Timestamp` |
| `webhook.test.js` | 11 | 202, 200 duplicado (también re-serializado), 409, 401 (sin guardar nada), 400, 413 |
| `erpMock.test.js` | 8 | 503, latencia, deduplicación por `externalId` e `Idempotency-Key`, 422 |
| `retryPolicy.test.js` | 7 | Backoff con jitter, clasificación de errores, `Retry-After` y su tope |
| `erpClient.test.js` | 5 | Timeout, errores de red, `Idempotency-Key`, respuestas inválidas |
| `dispatchWorker.test.js` | 11 | `SENT`, `FAILED`, timeout seguido de éxito con 1 solo registro, concurrencia, lease vencido y lease perdido |
| `orderRoutes.test.js` | 9 | Consulta, listado y paginación, reintento manual, health, arranque sin `.env` |

### 3.2 Prueba manual de punta a punta

Con el mock y el servicio levantados (sección 1.2):

| Escenario | Cómo reproducirlo | Resultado esperado |
|---|---|---|
| **Duplicados** | `npm run send-sample -- 5 --parallel` | 1×`202` y 4×`200 duplicate`; `GET /erp/orders` muestra **1** registro |
| **Firma inválida** | `curl -X POST localhost:3000/webhooks/orders -H "X-Signature: abc" -d "{}"` | `401 {"error":"invalid_signature"}` |
| **ERP caído** | Arranca el mock con `ERP_FAILURE_RATE=1` y envía un pedido nuevo (`--order-id TD-X1`) | Pasa por `RETRYING` y termina en `FAILED` (`max_attempts_exceeded: http_503`). `POST /orders/TD-X1/retry` lo devuelve a `PENDING` |
| **ERP lento** | `ERP_MAX_DELAY_MS=3000` en el mock y `ERP_TIMEOUT_MS=1000` en el servicio | Algunos intentos se cortan por tiempo y se reintentan. El ERP muestra `deduplicated ≥ 1` y sigue con **1** registro por pedido |

Estos tres escenarios se verificaron durante el desarrollo (sección 9).

---

## 4. Especificación de la API

### 4.1 `POST /webhooks/orders`

**Headers**

| Header | Obligatorio | Valor |
|---|---|---|
| `X-Signature` | Sí | `hex(HMAC-SHA256(ORDERS_WEBHOOK_SECRET, rawBody))`, con o sin el prefijo `sha256=` |
| `X-Timestamp` | No (salvo con `WEBHOOK_REQUIRE_TIMESTAMP=true`) | Epoch en segundos. Si se envía, la firma se calcula sobre `` `${timestamp}.${rawBody}` `` y debe estar dentro de `WEBHOOK_TOLERANCE_SEC` |

Ejemplo para calcular la firma:

```bash
BODY='{"order_id":"TD-1",...}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$ORDERS_WEBHOOK_SECRET" | awk '{print $NF}')
curl -X POST localhost:3000/webhooks/orders -H "Content-Type: application/json" -H "X-Signature: sha256=$SIG" -d "$BODY"
```

**Respuestas**

| Código | Cuándo | Body |
|---|---|---|
| `202` | Pedido nuevo, guardado y en cola | `{"order_id","status":"PENDING"}` |
| `200` | Reenvío del mismo pedido (aunque venga re-serializado) | `{"order_id","status":<actual>,"duplicate":true}` |
| `400` | JSON roto o pedido inválido | `{"error":"invalid_payload","details":[...]}` |
| `401` | Firma ausente o inválida, o timestamp fuera de la ventana | `{"error":"invalid_signature"}` |
| `409` | Mismo `order_id` con contenido distinto; no se sobrescribe | `{"error":"order_conflict"}` |
| `413` | Body mayor a 100 kb | — |

### 4.2 Consulta y operación

| Método y ruta | Respuesta |
|---|---|
| `GET /orders/:id` | `200 {order_id, status, attempts, last_error, next_attempt_at, erp_id, erp_payload, created_at, updated_at}` o `404`. No expone los datos del cliente |
| `GET /orders?status=&limit=&offset=` | `200 {orders, limit, offset, next_offset}`. `limit` va de 1 a 100 (20 por defecto) y los resultados se ordenan del más reciente al más antiguo |
| `POST /orders/:id/retry` | `202` si el pedido estaba en `FAILED` (vuelve a `PENDING` con `attempts=0`), `409` en cualquier otro estado, `404` si no existe |
| `GET /health` | `200 {"status":"ok","db":"ok"}` o `503` |

Las fechas se devuelven en ISO-8601 UTC.

### 4.3 ERP simulado (`erp-mock/server.js`)

| Método y ruta | Comportamiento |
|---|---|
| `POST /erp/orders` | Con probabilidad `ERP_FAILURE_RATE` responde `503` sin registrar nada. Si no, registra el pedido **antes** de la latencia aleatoria (así simula el caso ambiguo de un timeout) y responde `201 {erpId, externalId}`. Si ya conoce el `externalId` o la `Idempotency-Key`, responde `200` con el **mismo** `erpId`. Un payload inválido, incluido un `totalNet` que no cuadra, recibe `422` |
| `GET /erp/orders` | `{count, stats, orders}`, para comprobar que no hay duplicados |

---

## 5. Conversión al formato del ERP

| ERP | Tienda | Regla |
|---|---|---|
| `externalId` | `order_id` | Copia |
| `lines[].item` | `items[].sku` | Copia |
| `lines[].quantity` | `items[].qty` | Copia (salvo división de línea, ver abajo) |
| `lines[].netUnitPrice` | `unit_price` − descuento prorrateado | Neto de descuento, en **pesos enteros** |
| `totalNet` | Σ `quantity × netUnitPrice` | Sin envío. Siempre igual a bruto − descuento |
| `shippingCost` | `shipping` | Copia |

**Reparto de `order_discount`:**

1. Cada línea recibe `floor(descuento × bruto_línea / bruto_total)`.
2. Los pesos que sobran van a la **línea de mayor valor** (en empate, la primera).
3. Si el neto de una línea no se divide exacto entre sus unidades, **la línea se divide en dos** del mismo SKU: `qty−1` unidades al precio base y 1 unidad que absorbe el residuo.
4. Toda la aritmética es entera (`BigInt`). Si el total no cuadrara, el servicio lanza un error en vez de enviar un monto incorrecto.

**Ejemplo del enunciado (TD-100482):**

| SKU | qty | Bruto | Descuento | Neto línea | `netUnitPrice` |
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

**Ejemplo de división de línea:** si el neto de una línea es 100 001 y tiene 3 unidades, la línea sale como `2 × 33 333` + `1 × 33 335`.

---

## 6. Estados del pedido y reintentos

```
PENDING ──► PROCESSING ──2xx──────────────────────► SENT ✅
               │
               ├─ 503/5xx/408/429/timeout/red ──► RETRYING ──(espera)──► PROCESSING
               │                                     │
               │                         intentos agotados
               │                                     ▼
               └─ 4xx (422, 400, …) ─────────────► FAILED ❌ ──POST /retry──► PENDING
```

- **Backoff exponencial con full jitter:** espera aleatoria entre 0 y `min(RETRY_BASE_MS·2^(n−1), RETRY_MAX_MS)`. Si el ERP envía `Retry-After`, se respeta, con un tope de `RETRY_AFTER_MAX_MS`.
- **Errores que se reintentan:** 500, 502, 503, 504, 408, 429, timeout, errores de red y respuestas 2xx sin `erpId`. **No se reintentan** los 4xx, porque repetir no los arregla.
- **Con 8 intentos y un 30 % de fallos**, la probabilidad de agotar todos los intentos es de ≈ 0,3⁸ ≈ 0,007 %.
- **Cada pedido lo toma un solo worker.** La reserva es un único `UPDATE … RETURNING`, que guarda un *lease* con vencimiento. Si el servicio se cae a mitad de un envío, el pedido se retoma cuando vence el lease. Un worker que perdió el lease no puede sobrescribir el resultado.
- **`last_error`** guarda solo códigos cortos (`http_503`, `timeout`, `network: ECONNREFUSED`, `max_attempts_exceeded: http_503`), nunca stack traces.

---

## 7. Arquitectura

```
 Tienda ──POST /webhooks/orders──► [verifySignature] → [receiveOrder] → SQLite (orders)
                                                                          │
                                       Worker (dispatchWorker) ◄──────────┘
                                         claim → erpClient (timeout + Idempotency-Key) ──► ERP
                                         SENT | RETRYING | FAILED ──► SQLite
                     GET /orders/:id, GET /orders, POST /retry, GET /health ◄── SQLite
```

```
src/
  config.js               configuración desde el entorno; falla si faltan secretos
  app.js                  arma Express con las dependencias inyectadas (lo usan los tests)
  server.js               arranque: HTTP + worker, apagado ordenado con SIGINT/SIGTERM
  http/                   verifySignature, webhookRoutes, orderRoutes
  application/            receiveOrder (idempotente), dispatchWorker (envío con reintentos)
  domain/                 orderSchema (Zod), mapToErp, retryPolicy, canonicalJson (funciones puras)
  infra/                  db (node:sqlite + migraciones), orderRepository, erpClient, logger (pino)
erp-mock/server.js        ERP simulado
scripts/send-sample.js    firma y envía el pedido de ejemplo
test/                     88 pruebas (node:test + supertest)
docs/ODD.md               documento de diseño
```

**Dependencias:** `express@5`, `zod@4`, `pino`. Dev: `supertest`, `pino-pretty`. Nada más: la base de datos, el cliente HTTP y el test runner son nativos de Node 24.

---

## 8. Decisiones y por qué

| Decisión | Por qué |
|---|---|
| **Recibir y enviar por separado.** El webhook guarda el pedido y responde 202; un worker lo entrega | El ERP tarda y falla el 30 % de las veces. Si la tienda esperara, se le agotaría el tiempo y reenviaría el pedido, lo que genera más duplicados |
| **Outbox persistente en SQLite** | Si el proceso se cae no se pierde ningún pedido. No requiere infraestructura extra. Para más volumen se cambia por Postgres + una cola sin tocar el dominio |
| **Idempotencia en dos capas:** `order_id` como clave primaria + `Idempotency-Key` hacia el ERP | La primera absorbe los reenvíos de la tienda. La segunda cubre el caso difícil: el ERP procesó el pedido, pero nuestra llamada se cortó por tiempo |
| **Duplicados detectados sobre el pedido validado en forma canónica** (claves ordenadas) | Un reenvío con otro orden de claves o con otros espacios es el mismo pedido y no debe dar un 409 falso |
| **Firma validada sobre el body crudo**, antes de parsear el JSON | Re-serializar el JSON cambia los bytes y rompería el HMAC. Además, no se gasta CPU en peticiones no autenticadas |
| **`timingSafeEqual` y la misma respuesta 401 para todos los fallos de firma** | Evita ataques de tiempo y no le da pistas a un atacante; el motivo concreto queda en el log |
| **Dinero en pesos enteros con `BigInt`** | Sin errores de punto flotante; el total cuadra siempre al peso |
| **Fallar al arrancar si falta un secreto** | Es mejor no arrancar que arrancar inseguro |
| **Logs JSON con redact** del nombre, el email y la firma | Trazabilidad por `order_id` sin filtrar datos personales |
| **Arquitectura por capas** con dependencias inyectables | Las reglas de dinero y de reintentos son funciones puras probadas de forma aislada; el reloj y el ERP se pueden falsear en las pruebas |

### Decisiones de negocio (resueltas con el cliente)

| # | Pregunta | Decisión |
|---|---|---|
| Q1 | ¿`netUnitPrice` es neto de descuento o de IVA? | Neto de **descuento**, sin desglosar IVA |
| Q2 | ¿Qué pasa si el descuento no se divide exacto? | Prorrateo en pesos enteros, residuo a la línea de mayor valor y división de línea si hace falta |
| Q3 | ¿Mismo `order_id` con contenido distinto? | `409`, sin sobrescribir |
| Q4 | ¿El ERP necesita cliente, moneda o pago? | No; solo el formato definido. El pedido original se guarda para auditoría |
| Q5 | ¿Anti-replay? | `X-Timestamp` firmado, opcional, y obligatorio con `WEBHOOK_REQUIRE_TIMESTAMP=true` |
| Q6 | ¿`totalNet` incluye el envío? | No; el envío va en `shippingCost` |

---

## 9. Cómo se construyó

El trabajo siguió un flujo de diseño primero, entregas incrementales y validación de cada decisión de negocio:

1. **Diseño primero.** A partir del enunciado se escribió el [`docs/ODD.md`](docs/ODD.md): decisiones de arquitectura, contratos, estados, política de reintentos, reglas de conversión y una lista de preguntas abiertas para el negocio. Después se instalaron las dependencias y se preparó `package.json`.
2. **Preguntas resueltas.** El cliente respondió las preguntas Q1–Q6 directamente en el ODD. El caso borde del redondeo (cuando el residuo no se divide entre las unidades) se resolvió dividiendo la línea.
3. **Implementación incremental.** El trabajo se dividió en siete tareas en orden, cada una con sus pruebas:
   - T0: configuración, logger y BD
   - T1: validación y conversión al ERP, con TDD
   - T2: firma y webhook
   - T3: ERP simulado
   - T4: cliente del ERP, política de reintentos y worker
   - T5: API de consulta y arranque
   - T6: script de ejemplo y documentación
4. **Revisión tarea por tarea.** Antes de aprobar cada entrega se volvieron a correr las pruebas y se revisó el código contra el ODD. Ajustes que salieron de esas revisiones:
   - El hash de duplicados pasó a calcularse sobre la forma canónica del pedido, para evitar 409 falsos con reenvíos re-serializados.
   - Se agregó un tope a la espera de `Retry-After`, para que un valor absurdo del ERP no deje un pedido dormido indefinidamente.
   - Se corrigió el script de pruebas para Node 24 y un cierre abrupto del script de ejemplo en Windows.
5. **Verificación final de punta a punta** con el servicio y el ERP simulado levantados de verdad:
   - **ERP al 30 % de fallos:** 5 envíos dieron 1×202 y 4×200 duplicados. El pedido quedó en `SENT` con el payload exacto y el ERP con **1** registro.
   - **ERP siempre caído:** el pedido terminó en `FAILED` con `max_attempts_exceeded: http_503`. El reintento manual lo devolvió a `PENDING` y repetir el reintento dio 409.
   - **ERP más lento que el timeout:** el primer intento se cortó por tiempo, pero el ERP ya lo había guardado. El reintento obtuvo el mismo `erpId` (`deduplicated: 1`) y el ERP siguió con **1** registro.
   - En todos los casos, una firma inválida dio 401, un conflicto dio 409 y `/health` respondió ok.

---

## 10. Limitaciones y siguientes pasos

- **Una sola instancia con SQLite.** El claim con lease ya admite varios workers, pero para escalar horizontalmente conviene pasar a Postgres o a una cola gestionada (SQS o RabbitMQ).
- **La API de consulta no tiene autenticación.** Antes de exponerla fuera de la red interna habría que protegerla (API key u OAuth).
- **Métricas.** Hoy hay logs estructurados. El siguiente paso son métricas Prometheus (`orders_received_total`, `erp_calls_total{result}`, latencia del ERP) y alertas sobre la cantidad de pedidos en `FAILED`.
- **Anti-replay.** Activar `WEBHOOK_REQUIRE_TIMESTAMP=true` en producción cuando la tienda envíe `X-Timestamp`.
- **Retención.** Definir una política de borrado o anonimización de `source_payload`, que contiene datos personales del cliente.
# Back-Eccomerce
# Back-Eccomerce
