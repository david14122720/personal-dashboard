# endurecimiento-general

Pasada general de endurecimiento sobre `main` (`588bb4b`), probada solo en local. Sin push, sin Dokploy, sin tocar la base de producción. Mapa de superficie: explorer `mx1vadv2-1-mkql`.
Risk: item 5 (delivery/environment: `.dockerignore` changes the build context of the root `Dockerfile` that Dokploy builds from; the compose and `docker/backend.Dockerfile` changes are dev-only).
Alcance: cambios chicos y verificables en `backend/`, `docker-compose.yml`, `.dockerignore`. Lo que pide decisión humana queda en el informe, no en código.

## Specs

- **S1** (verbatim, pedido del dueño) «has un endurecimiento amigo planealo y ejecutalo amigo usa odd no toques produccion en dockploy solo al final dame un informe sencillo testea en local con lo que ya sabes»
- **S2** (config, mapa gap 8). `SESSION_TTL_HOURS` debe estar entre 1 y 720 (inclusive). Un valor fuera de rango o no numérico aborta el arranque con un mensaje que nombra la variable y el rango. Hoy acepta 0 (sesiones muertas al instante) y valores que pueden desbordar `chrono`.
- **S3** (contenedor, mapa gap 11). `.dockerignore` excluye `.env.*` completo, `*.pem`, `*.key`, `*.p12`, `*.pfx` y `secrets/`, igual que `.gitignore`. Ninguna de esas rutas entra al contexto de build.
- **S4** (compose, mapa gap 12). El servicio `backend` de `docker-compose.yml` corre con `security_opt: no-new-privileges:true` y `cap_drop: [ALL]`. El stack sigue arrancando y respondiendo `/health` en local.
- **S5** (límite de cuerpo, mapa gap 4). El límite de cuerpo del backend queda explícito en el router (2 MiB, mismo valor efectivo que hoy) con prueba de que un cuerpo mayor responde 413. Sin cambio de comportamiento.

## Tasks

| ID | Tarea | Specs | Ruta | Commit |
|---|---|---|---|---|
| T1 | RED/GREEN para validación de `SESSION_TTL_HOURS` | S2 | inline | pending |
| T2 | `.dockerignore` con `.env.*` y material de claves | S3 | inline | pending |
| T3 | `no-new-privileges` y `cap_drop` en compose, verificado en local | S4 | inline | pending |
| T4 | Límite de cuerpo explícito con prueba 413 | S5 | inline | pending |
| T5 | Verificación local completa: cargo test, clippy, frontend, mcp, compose config y up | S1-S5 | inline | pending |
| T6 | Verify independiente del diff completo | S1-S5 | gentle-ai-verify | pending |
| T7 | Informe final al dueño con pendientes de decisión | S1 | inline | pending |

## Log

- L1 (2026-11-27, dueño, verbatim): «has un endurecimiento amigo planealo y ejecutalo amigo usa odd no toques produccion en dockploy solo al final dame un informe sencillo testea en local con lo que ya sabes, usas tus skill y mcps que requieras vale, el endurecimento es general revisa de todo un poco por favor dale»
- L2 (decisión del orquestador, no requiere humano): el mapa del explorer confirma que TLS/HSTS, token en `localStorage`, CSP con `unsafe-inline`, rate limit global, revocación de tokens al cerrar sesión, enforcement de `scopes` y auditoría de dependencias en CI son cambios de contrato o de infraestructura. Quedan fuera de este cambio y pasan al informe como decisiones pendientes.
- L3 (decisión): base de pruebas en local con Postgres en contenedor Docker, no la base de Dokploy, porque el dueño pidió no tocar producción.
- L4 (incidente, diagnosticado): `docker compose up --build backend` fallaba también en `main`. Causa: `docker/backend.Dockerfile:8` tenía `COPY backend/Cargo.toml backend/Cargo.lock* ./Cargo.toml ./Cargo.lock` (cuatro argumentos; Docker tomó `./Cargo.toml` como fuente inexistente). Fix: `COPY backend/Cargo.toml backend/Cargo.lock* ./`. Afecta solo el build de desarrollo de compose; el `Dockerfile` raíz de Dokploy no se tocó.
- L5 (verificación local, sin Dokploy ni base de producción): backend `cargo test` 491/491 con `SESSION_TTL_HOURS=24` (los tests de TTL de login leen esa variable del entorno; prerrequisito existente). `clippy -D warnings` falla en archivos que este cambio no toca (`accounts.rs`, `movements.rs`, `sessions.rs`, `tests/migration_*`); ninguno en `config.rs` o `main.rs`. Frontend `vitest` 744/744. MCP `npm test` 55/55. `docker compose up backend`: contenedor `healthy`, `SecurityOpt=[no-new-privileges:true]`, `CapDrop=[ALL]`, usuario `appuser`, `/health` = `{"status":"ok"}`.
- L6 (impacto a vigilar): S2 rechaza `SESSION_TTL_HOURS` fuera de 1..=720 al arranque. Cualquier entorno con un valor mayor a 720 dejará de arrancar. Dokploy usa 24 (ver `hermes-purge.md` L12); revisar antes de cualquier deploy.
- L7 (bloqueo): T2 (`.dockerignore`) sin verificación de runtime. La política de seguridad rechazó crear archivos dummy de entorno y un directorio de secretos para la sonda de build. Pendiente de plan aprobado por el dueño.
