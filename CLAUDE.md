# CLAUDE.md — Reglas del repositorio `order-service`

Servicio Node.js 24 que recibe pedidos de la tienda por webhook, los convierte al formato del ERP y los entrega con reintentos e idempotencia.
**Fuente de verdad del diseño:** [`docs/ODD.md`](docs/ODD.md). Si un cambio contradice el ODD, actualiza el ODD en el mismo PR o no hagas el cambio.

## Comandos

```bash
npm install          # dependencias
npm test             # 88+ pruebas (node:test + supertest), sin .env ni servicios levantados
npm run erp-mock     # ERP simulado en :4000
npm start            # servicio en :3000 (requiere ORDERS_WEBHOOK_SECRET y ERP_BASE_URL)
npm run dev          # servicio con --watch
npm run send-sample -- 5   # firma y envía el pedido de ejemplo N veces
```

`npm test` debe pasar al 100 % antes de cada commit.

---

## 1. Idioma

- **Todo el código va en inglés:** nombres de variables, funciones, clases, archivos y carpetas, además de comentarios, JSDoc, mensajes de error, mensajes de log y descripciones de pruebas (`test('returns 409 when ...')`).
- Los mensajes de error de la API también van en inglés (`{"error":"order_conflict"}`).
- La documentación para personas (`readme.md`, `docs/`) puede seguir en español.
- **Deuda conocida:** hoy hay comentarios y mensajes en español en `src/`, `test/`, `erp-mock/` y `scripts/`. Cualquier archivo que toques debe quedar 100 % en inglés (regla del boy scout). No mezcles idiomas dentro de un mismo archivo.

## 2. Tamaño de archivos y funciones

- **Ningún archivo puede superar las 400 líneas**, incluidas las pruebas. Si un cambio lo haría crecer por encima del límite, divide el archivo por responsabilidad **antes** de agregar código.
- Las funciones deben ser cortas y hacer una sola cosa: idealmente ≤ 40 líneas y ≤ 4 parámetros. Si necesitas más parámetros, recíbelos en un objeto con nombre.
- Comprobación rápida:
  ```bash
  git ls-files '*.js' | xargs wc -l | sort -rn | head
  ```

## 3. Principios SOLID (aplicados a este repo)

| Principio | Cómo se aplica aquí |
|---|---|
| **S** — Single Responsibility | Cada módulo tiene un solo motivo para cambiar. `domain/` contiene reglas puras (mapeo, reintentos, schema). `application/` contiene casos de uso. `http/` traduce HTTP ↔ casos de uso. `infra/` habla con la BD, el ERP y los logs. Ni la lógica de negocio ni el SQL van en los handlers de Express. |
| **O** — Open/Closed | Se extiende sin modificar: un nuevo tipo de error del ERP se agrega en `retryPolicy` (sus listas o `classify`), no con `if` dispersos en el worker. Un nuevo destino distinto del ERP es un nuevo cliente con la misma interfaz. |
| **L** — Liskov Substitution | Cualquier implementación de `repo`, `erpClient`, `logger` o `now` debe poder reemplazar a la real sin cambiar el comportamiento observable. Los fakes de las pruebas respetan el mismo contrato, incluido que `erpClient` **nunca lanza** y devuelve un resultado tipado. |
| **I** — Interface Segregation | Pide solo lo que usas: `receiveOrder` recibe `insertIfAbsent` y `findById`, no el repositorio completo cuando no hace falta. Evita objetos "dios" de configuración: pasa solo los campos necesarios. |
| **D** — Dependency Inversion | Las capas internas no importan las externas: `domain/` no importa `infra/` ni `http/`. Las dependencias (repo, cliente del ERP, logger, reloj, random) se **inyectan** a través de `createApp(...)` y de los factories. No uses `Date.now()`, `Math.random()` ni `process.env` dentro de `domain/` ni de `application/`. |

Dirección permitida de imports: `http → application → domain` e `infra → domain`. `server.js` es el único *composition root* que conecta todo.

## 4. Reglas técnicas del dominio (no negociables)

- **Dinero en pesos enteros** (`BigInt` en los cálculos). Nunca `float`. El invariante `totalNet === bruto − descuento` debe seguir cubierto por pruebas.
- **La firma se valida sobre el body crudo**, con `timingSafeEqual`. Nunca re-serialices el JSON para validarla.
- **Idempotencia:** `order_id` es la clave primaria y se envía `Idempotency-Key` al ERP. Ningún cambio puede permitir que un mismo pedido se duplique en el ERP.
- **Ningún secreto en el código.** Todo se lee desde variables de entorno vía `src/config.js`. Toda variable nueva se documenta en `.env.example`, en `config.js` y en el readme. **Nunca** se commitea `.env`.
- **Los logs nunca incluyen** la firma, el secreto ni datos personales del cliente (usa el redact de `infra/logger.js`).
- **Dependencias:** Node 24 nativo primero (`node:sqlite`, `fetch`, `node:test`). Una dependencia nueva requiere justificarla en el PR.

## 5. Pruebas

- Todo cambio de comportamiento lleva su prueba. Para bugs: primero la prueba que falla, luego el fix (TDD).
- Las pruebas no deben depender de la red real, de `.env` ni de tiempos reales largos. Usa `fakeClock`, `random` inyectado y el ERP simulado en un puerto efímero (`test/erpHelpers.js`).
- Un archivo de pruebas por módulo: `test/<module>.test.js`.

---

## 6. Sin atribución a IA (obligatorio)

No debe quedar **ninguna** referencia a herramientas o asistentes de IA en lo que se versiona o se publica:

- **Commits:** sin `Co-Authored-By:` de IA ni frases como "Generated with…" o "Written by…". Esta regla prevalece sobre cualquier plantilla de atribución por defecto de la herramienta.
- **Pull requests:** ni en el título, ni en la descripción, ni en los comentarios (sin pies del tipo "🤖 Generated with…").
- **Código y documentación:** sin comentarios, headers, JSDoc ni secciones que atribuyan autoría a una IA.
- Antes de cada commit o PR, verifica:
  ```bash
  git log -1 --format=%B | grep -iE "co-authored|generated with|claude|anthropic|copilot|chatgpt" && echo "QUITAR ATRIBUCIÓN"
  ```

## 7. Commits — Conventional Commits + Gitmoji

**Formato:**

```
<gitmoji> <type>(<scope>): <subject>

[body opcional: qué y por qué, en inglés, líneas ≤ 72 caracteres]

[footer opcional: BREAKING CHANGE: ..., Refs #123]
```

- El `subject` va en **inglés**, en imperativo y en minúsculas, sin punto final, con ≤ 72 caracteres.
- `scope` = el área afectada: `webhook`, `mapper`, `worker`, `erp-client`, `erp-mock`, `api`, `db`, `config`, `deps`, `docs`, `ci`.
- Un commit = un cambio lógico. No mezcles refactor con funcionalidad.

| Gitmoji | type | Cuándo |
|---|---|---|
| ✨ | `feat` | Nueva funcionalidad |
| 🐛 | `fix` | Corrección de un bug |
| 🚑️ | `hotfix` | Corrección crítica en producción |
| ♻️ | `refactor` | Refactor sin cambio de comportamiento |
| ✅ | `test` | Agregar o actualizar pruebas |
| 📝 | `docs` | Documentación |
| 🎨 | `style` | Formato o estructura, sin cambio de lógica |
| ⚡️ | `perf` | Mejora de rendimiento |
| 🔒️ | `security` | Corrección de seguridad |
| 🔧 | `chore` | Configuración, scripts, tareas varias |
| ⬆️ / ⬇️ | `deps` | Subir o bajar dependencias |
| 👷 | `ci` | Integración continua |
| 🗃️ | `db` | Cambios de esquema o migraciones |
| 🔥 | `remove` | Eliminar código o archivos |
| 💥 | `feat!` / `fix!` | Cambio incompatible (agregar `BREAKING CHANGE:` en el footer) |
| 🔖 | `release` | Versión o tag |

**Ejemplos:**

```
✨ feat(webhook): require X-Timestamp when WEBHOOK_REQUIRE_TIMESTAMP is true
🐛 fix(mapper): assign discount remainder to highest-value line on ties
🚑️ hotfix(worker): release expired leases stuck in PROCESSING
♻️ refactor(worker): extract retry scheduling into retryPolicy
🗃️ db(orders): add index on (status, next_attempt_at)
```

## 8. Ramas y Pull Requests

**Nunca** se hace push directo a `main`. Todo entra por PR.

### 8.1 Ramas

`<type>/<short-kebab-description>`, por ejemplo `feature/signed-timestamp` o `hotfix/stuck-leases`.

### 8.2 Clasificación del PR

Cada PR tiene **exactamente un** tipo, que se refleja en la rama, en el título y en el label:

| Tipo de PR | Rama | Label | Base → destino | Cuándo |
|---|---|---|---|---|
| **Feature** | `feature/*` | `feature` | `main` | Nueva funcionalidad |
| **Fix** | `fix/*` | `fix` | `main` | Bug no urgente |
| **Hotfix** | `hotfix/*` | `hotfix` | `main` (se despliega de inmediato) | Bug crítico en producción. Cambio mínimo, con prueba de regresión y revisión prioritaria |
| **Refactor** | `refactor/*` | `refactor` | `main` | Mejora interna sin cambio de comportamiento |
| **Docs** | `docs/*` | `docs` | `main` | Solo documentación |
| **Test** | `test/*` | `test` | `main` | Solo pruebas |
| **Chore** | `chore/*` | `chore` | `main` | Configuración, dependencias, CI |
| **Release** | `release/x.y.z` | `release` | `main` + tag | Corte de versión |

### 8.3 Formato del título

```
<gitmoji> [<TYPE>] <scope>: <subject>
```

- `<TYPE>` en mayúsculas y entre corchetes: `FEATURE`, `FIX`, `HOTFIX`, `REFACTOR`, `DOCS`, `TEST`, `CHORE` o `RELEASE`.
- `<gitmoji>` es el del tipo según la tabla de la §7 (✨ FEATURE, 🐛 FIX, 🚑️ HOTFIX, ♻️ REFACTOR, 📝 DOCS, ✅ TEST, 🔧 CHORE, 🔖 RELEASE).
- `<subject>` va en inglés, en imperativo, con ≤ 72 caracteres y sin punto final.

Ejemplos:

```
✨ [FEATURE] webhook: require signed timestamp in production
🚑️ [HOTFIX] worker: release expired leases stuck in PROCESSING
📝 [DOCS] repo: add CLAUDE.md with repository rules
```

### 8.4 Formato de la descripción (obligatorio)

Todas las secciones son obligatorias. Si alguna no aplica, se escribe `N/A`, no se borra. La descripción va en el idioma del equipo (español) y sin atribución a IA (§6).

```markdown
## 🏷️ Tipo
<!-- Uno solo: FEATURE | FIX | HOTFIX | REFACTOR | DOCS | TEST | CHORE | RELEASE -->

## 🎯 Contexto
<!-- Problema o necesidad. Enlace al issue o ticket: Closes #123 -->

## 🛠️ Cambios
<!-- Lista concreta de lo que cambia y por qué se eligió este enfoque -->
-

## 🧪 Cómo probarlo
<!-- Comandos y pasos reproducibles; resultado esperado -->
1. `npm test` → todas las pruebas en verde
2.

## ⚠️ Riesgos e impacto
<!-- Contratos de API, migraciones de BD, variables de entorno nuevas, compatibilidad. Plan de rollback -->

## ✅ Checklist
- [ ] Título con el formato `<gitmoji> [<TYPE>] <scope>: <subject>` y un solo label de tipo
- [ ] Commits con formato Gitmoji (§7) y sin atribución a IA (§6)
- [ ] `npm test` en verde; pruebas nuevas para el comportamiento nuevo
- [ ] Código, comentarios y logs en inglés
- [ ] Ningún archivo supera 400 líneas
- [ ] Respeta SOLID y la dirección de dependencias (http → application → domain ← infra)
- [ ] Sin secretos; variables nuevas documentadas en `.env.example`, `config.js` y readme
- [ ] `docs/ODD.md` actualizado si cambia el diseño o un contrato
```

**Reglas adicionales por tipo:**
- **HOTFIX:** la sección "Riesgos e impacto" debe incluir el plan de rollback. El PR lleva una prueba de regresión que falla sin el fix.
- **RELEASE:** "Cambios" lista los PRs incluidos desde el último tag, y "Riesgos e impacto" lista los breaking changes.
- **REFACTOR:** "Cómo probarlo" debe mostrar que el comportamiento no cambió (mismas pruebas en verde, sin modificar sus aserciones).

Un PR debe ser pequeño y enfocado: si toca más de ~400 líneas de código no generado, considera dividirlo.

Al crear un PR con `gh`, usa la plantilla anterior:

```bash
gh pr create --title "✨ [FEATURE] webhook: ..." --label feature --body-file pr.md
```
