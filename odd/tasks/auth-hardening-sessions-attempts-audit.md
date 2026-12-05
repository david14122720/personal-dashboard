# auth-hardening: sesiones, intentos distribuidos y registro de seguridad

Branch: `feat/auth-hardening-sessions-attempts-audit` · Delivery: commit + push a `main` (pedido explícito del dueño) · Forecast: ~400-700 líneas de implementación · Runner: `cargo test`

Risk: item 2 (authorization/credentials: S1-S3 cambian login, sesión e intentos en el archivo compartido de login; el «no bloquear antes de verificar la contraseña» de S2 describe el trade-off anti-bloqueo existente, no una instrucción del dueño; la entrega toca `main`).

Scope: this file tracks the feature implementation; the tracker writer itself only writes the tracker, not application code, tests, or delivery actions.

## Specs

- **S1** (verbatim, descripción 3) «3. **Sesiones:** el login no guarda el dispositivo o navegador, aunque la pantalla de sesiones puede mostrarlo. Eso dificulta reconocer accesos sospechosos.»
- **S2** (verbatim, descripción 4) «4. **Intentos distribuidos:** el límite por cuenta no bloquea intentos antes de verificar la contraseña; es una decisión deliberada para evitar que alguien te bloquee la cuenta.»
- **S3** (verbatim, descripción 5) «5. **Registro de seguridad:** no encontré eventos de login, cierre de sesión o creación de tokens para investigar accesos sospechosos.»
- **S4** (verbatim, pedido del dueño) «arregla 3, 4 y 5 vale dale amigo y verificalo bien, al final subel a github has comit y push a main vale»

## Tasks

| ID | Tarea | Specs | Ruta | Commit |
|---|---|---|---|---|
| T1 | Un único escritor acotado implementa S1-S3 sobre el archivo compartido de login (`backend/src/routes/login.rs`): metadatos de dispositivo/navegador en la sesión, intentos distribuidos y eventos de seguridad de login/logout/tokens. Secuencial; sin escritores paralelos sobre el mismo archivo. | S1-S3 | worker (un escritor) | done (commit pending) |
| T2 | Verificación independiente de seguridad del diff de T1 y, solo si no quedan hallazgos abiertos, entrega: commit y push a `main`. | S4 | gentle-ai-verify + entrega | in progress |

## Log

- L1 (2026-12-04, dueño, verbatim): «arregla 3, 4 y 5 vale dale amigo y verificalo bien, al final subel a github has comit y push a main vale»
- L2 (orquestador, plan): T1 queda pendiente y concentra S1-S3 en un solo escritor porque las tres tocan el archivo compartido de login. T2 queda pendiente y cubre la verificación independiente de seguridad y la entrega pedida en S4. Risk item 2 registrado: cambios de credenciales/autorización en login y sesión. El límite por cuenta que no bloquea antes de verificar la contraseña es el trade-off anti-bloqueo existente, no una instrucción del dueño: la implementación debe mitigar el guessing distribuido sin un bloqueo permanente del dueño y reportar explícitamente los límites residuales de denegación de servicio y de réplicas.
- L3 (2026-12-04, orquestador): desafío de supuestos de diseño (design assumption challenge) en curso; T1 pasa a in progress.
- L4 (2026-12-04, orquestador): gap de concurrencia detectado; retrasar solo las respuestas fallidas no limita el guessing en paralelo. El límite debe cubrir intentos concurrentes y el reporte debe declarar el residual de denegación de servicio y de réplicas.
- L5 (2026-12-04, orquestador, evidencia observada): el escritor reportó la suite completa de binarios con 573 ok, pero el verificador encontró 190 early returns de DB; 7 tests nuevos de integración de DB pasaron por separado contra postgres:15 desechable; el verificador independiente encontró que el filtro de log por defecto suprime eventos de seguridad, más saturación del mapa de cuentas y dudas de disponibilidad/exactitud del spec. Corrección de la implementación en curso.
- L6 (2026-12-04, orquestador, evidencia observada): 7/7 tests nuevos de integración PostgreSQL pasaron sobre PostgreSQL desechable; tras la corrección, el escritor reporta la suite de binarios con 579 passed y la salvedad de los early returns de DB; el padre ejecutó 3/3 tests de filtro de log y 2/2 de saturación; el verificador independiente dirigido pasó B1 y A3, sin bloqueadores. Salvedades legítimas: estado por proceso, un ataque sostenido puede extender indefinidamente el retraso del dueño, y los logs de proceso no son durables y un RUST_LOG restrictivo explícito puede ocultarlos.
