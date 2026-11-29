Risk: item 2 (authorization/credentials: the browser session token moves from localStorage to an httpOnly cookie; this changes how the session is carried).
Risk: item 5 (delivery/environment: a new CI dependency-audit job in .github/workflows/ci.yml).

# endurecimiento-fase-2

Segunda pasada de endurecimiento, aprobada por el dueño sobre las decisiones pendientes de `endurecimiento-general`. Rama: `feat/endurecimiento-fase-2`, desde `feat/endurecimiento-general` (20feca7). Sin push, sin Dokploy, sin base de producción.

## Specs

- **S1** (verbatim, aprobación del dueño) «si has 2,3, 4, y 7 dale»
- **S2** (ítem 7, auditoría en CI). Un job de CI falla si hay vulnerabilidades de severidad alta en las dependencias de producción de `backend/` (`cargo audit`), `frontend/` (`pnpm audit --prod --audit-level=high`) y `mcp-dashboard/` (`npm audit --omit=dev --audit-level=high`). Línea base medida local: 0 vulnerabilidades altas; `chrono` 0.4.45 tiene una advertencia `unmaintained` (RUSTSEC-2026-0543) sin corrección disponible, que queda visible y no bloquea.
- **S3** (ítem 4, rate limit global). Un límite por IP sobre el subárbol `/api` (no sobre `/health`, `/ready` ni los estáticos), configurable por variable de entorno con un valor por defecto generoso. Responde 429 con `Retry-After`. Usa la misma resolución de IP que el limitador de login (`TRUSTED_PROXIES`).
- **S4** (ítem 3, CSP sin `unsafe-inline` en `script-src`). Decisión condicionada a un spike: si el build estático de Next no permite hashes o nonces sin romper la app, se detiene y se pregunta al dueño. No se relaja la CSP en silencio.
- **S5** (ítem 2, sesión en cookie httpOnly). El token de sesión del navegador deja de vivir en `localStorage` y viaja en cookie `HttpOnly; SameSite=Strict` (y `Secure` solo cuando la conexión sea HTTPS). Los tokens API `pd_...` del MCP siguen con `Authorization: Bearer`. Se agrega protección CSRF para los métodos no seguros.

## Tasks

| ID | Tarea | Specs | Ruta | Commit |
|---|---|---|---|---|
| T1 | Job de auditoría en CI (S2) | S2 | inline | pending |
| T2 | Rate limit global por IP en /api, RED/GREEN (S3) | S3 | inline | pending |
| T3 | Spike CSP con Next static export (S4) | S4 | inline | pending |
| T4 | CSP sin unsafe-inline si el spike lo permite (S4) | S4 | inline | pending |
| T5 | Cookie httpOnly de sesión + CSRF en backend (S5) | S5 | inline o worker | pending |
| T6 | Cliente frontend sin localStorage (S5) | S5 | inline o worker | pending |
| T7 | Verificación local completa (backend, frontend, mcp) | S2-S5 | inline | pending |
| T8 | Verify independiente del diff | S2-S5 | gentle-ai-verify | pending |

## Log

- L1 (2026-11-29, dueño, verbatim): «si has 2,3, 4, y 7 dale»
- L3 (decisiones del orquestador tras el mapa `mx1wgkyj-3-kak3`): (D1) CSRF: en requests autenticadas por cookie con método no seguro se exige `Origin` igual al host o `Sec-Fetch-Site: same-origin`; si no, 403. Requests con `Authorization` no cambian. (D2) Dual: `Authorization` se acepta en todas las rutas; la cookie solo se usa si no hay `Authorization`. (D3) La cookie es `HttpOnly; SameSite=Strict; Path=/`. `Secure` queda detrás de `COOKIE_SECURE` (default false), porque hoy la LAN corre en HTTP y una cookie Secure no se guardaría. (D4) CSP: hashes SHA-256 de los `<script>` inline calculados al arranque escaneando `STATIC_DIR`, sin nonces. Se elimina `'unsafe-inline'` de script-src. (D5) Rate limit: fixed window de 60 s por IP sobre todo `/api`, incluidas lecturas. Default `API_RATE_LIMIT_PER_MINUTE=600`, validado 1..=100000 al arranque. Responde 429 con `Retry-After`. (D6) Límite en memoria por proceso; se asume una sola réplica.
- L4 (orquestador, ampliación de superficie para T5-T6): el worker no pudo cerrar T5-T6 con 12 superficies porque `auth/csrf.rs` requiere `auth/mod.rs` y quitar los helpers de localStorage afecta 13 importadores y 7 tests de vitest. La ampliación sigue dentro del ítem 2 aprobado por el dueño. Contrato que cambia: `POST /api/login` deja de devolver `token` en el body (queda `expires_at`), y la sesión viaja solo en la cookie `pd_session`. Las API tokens `pd_...` y el MCP no cambian. Tests de localStorage se actualizan al flujo de cookie conservando su intención; no se debilitan.
- L5 (orquestador): el backend de T5 queda commiteado (ee18c56, 542/542). Para T6 se agrega `frontend/app/dashboard/page.tsx` a las superficies: es el gate de raíz del dashboard, parte del mismo ítem 2 aprobado.
- L2 (línea base): `cargo audit` en backend sale 0 con 1 advertencia permitida (chrono, unmaintained). `pnpm audit --prod` en frontend: sin vulnerabilidades. `npm audit --omit=dev` en mcp-dashboard: 0 vulnerabilidades. `npm audit` en frontend no sirve porque el proyecto usa pnpm-lock.yaml (ENOLOCK).
