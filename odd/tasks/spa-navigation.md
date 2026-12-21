# SPA navigation (persistent shell + keep-alive sections)

Branch `feat/spa-navigation`; feature-scale navigation refactor of the personal dashboard frontend.
Baseline `1987a36` (main). Acceptance covers the six sidebar sections plus every existing dashboard subroute.

## Specs

- **S1** — «El menú lateral y la barra superior se quedan quietos: no parpadean, no se recargan y conservan su estado (colapsado o expandido, scroll del menú). Solo cambia el área de contenido.» / «Al hacer clic en una sección, el ítem del menú se marca como activo al instante y el contenido nuevo aparece de inmediato, sin pantalla en blanco.»
- **S2** — «Si los datos de esa sección tardan, la sección ya aparece con su estructura y esqueletos o indicadores de carga discretos, en lugar de esperar a tenerlo todo para mostrar algo.» / «Si vuelvo a una sección que ya visité, aparece al instante con lo que ya tenía y se actualiza en segundo plano, sin spinner cada vez.»
- **S3** — «La navegación se siente inmediata: apunto a que la nueva sección se pinte en menos de ~200 ms (los datos pueden terminar de llegar después).»
- **S4** — «No se pierde lo que está en curso. Por ejemplo, una sesión de ejercicio con el temporizador corriendo o un formulario a medias, al pasar a otra sección y volver. Si en algún caso no se puede garantizar, dime cuáles quedaron así.»
- **S5** — «Cada sección sigue teniendo su propia URL: el botón atrás/adelante del navegador, recargar con F5 y abrir un enlace directo siguen funcionando y llevan a la sección correcta.» / «Login, logout, rutas protegidas y expiración de sesión funcionan igual.» / «El título de la pestaña es el correcto en cada sección. Al entrar a una sección, el contenido empieza arriba; al volver atrás, recupera donde estaba.» / «Todo lo existente (finanzas, productividad, hábitos, ejercicio y el MCP) sigue funcionando igual. El diseño visual no cambia y funciona igual en móvil.» / «Sigue siendo usable con teclado.»
- **S6** — «Antes de cambiar nada, descubre la causa real y dímelo en 3 a 5 líneas: ¿es una recarga completa del documento, o la navegación ya es de una sola página pero cada sección espera todos sus datos o carga demasiado al abrir? Mídelo en la versión de producción (build) y también en desarrollo, porque en desarrollo la primera visita a una sección puede ser más lenta por compilación. Dime qué diferencia hay.» / «Demuéstrame el resultado: al cambiar de sección, el navegador no vuelve a pedir el documento completo y el menú lateral y la barra superior no se reinician. Cuéntame cómo lo comprobaste. Prueba recorriendo todas las secciones, con atrás/adelante y recargando en cada una.» / «Si encuentras otras causas de lentitud (consultas pesadas al abrir una sección, archivos enormes), repórtalas, pero no las cambies sin avisarme salvo que sean necesarias para cumplir lo de arriba.»

## Tasks

- **T1** (S1-S4) Persistent `app/dashboard/layout.tsx` (SessionGate + AppShell once) and keep-alive section host for every dashboard route; remove per-route shell/gate wrappers; lazy first-visit with skeleton. Route: inline. Commit: `a60dc7b`.
- **T2** (S1-S5) Instant navigation/active state (native URL sync + back/forward), per-history scroll top/restore, section tab titles, background SWR revalidation on activation, mobile/keyboard/session behavior. Route: inline. Commit: `a60dc7b`.
- **T3** (S6) Tests: unit/component + live Playwright proof in prod build and dev (all sections, no document reload, shell DOM identity, instant active/paint, timers/forms kept, back/forward/F5/deep links, auth/logout/expiry, title/scroll, mobile/keyboard); report residual loads. Route: inline. Commit: `a60dc7b` (component tests); live proof L3.
- **T4** (S6) Docs/OpenSpec update, full verification matrix, independent verification, production refresh if needed, delivery to `main` with CI green, short final report. Route: worker docs + inline verification. Commit: docs `4e6e31b`; verify PASS L5; delivery push+CI L6.

## Log

### L1 — User request (verbatim)

# Problema: la app se recarga completa cada vez que cambio de sección

## Qué pasa hoy
Cuando navego entre las secciones del menú lateral (Dashboard, Finanzas, Productividad, Hábitos, Ejercicio, Ajustes), la página se recarga completa. Se siente como abrir una página nueva cada vez: el menú y el encabezado se vuelven a dibujar y hay una espera antes de ver el contenido. Se siente lento y poco fluido.

## Cómo quiero que funcione
Como una app moderna de una sola ventana (la sensación de Notion, Linear o el panel de Vercel):
1. El menú lateral y la barra superior se quedan quietos: no parpadean, no se recargan y conservan su estado (colapsado o expandido, scroll del menú). Solo cambia el área de contenido.
2. Al hacer clic en una sección, el ítem del menú se marca como activo al instante y el contenido nuevo aparece de inmediato, sin pantalla en blanco.
3. Si los datos de esa sección tardan, la sección ya aparece con su estructura y esqueletos o indicadores de carga discretos, en lugar de esperar a tenerlo todo para mostrar algo.
4. Si vuelvo a una sección que ya visité, aparece al instante con lo que ya tenía y se actualiza en segundo plano, sin spinner cada vez.
5. La navegación se siente inmediata: apunto a que la nueva sección se pinte en menos de ~200 ms (los datos pueden terminar de llegar después).
6. No se pierde lo que está en curso. Por ejemplo, una sesión de ejercicio con el temporizador corriendo o un formulario a medias, al pasar a otra sección y volver. Si en algún caso no se puede garantizar, dime cuáles quedaron así.

## Lo que NO debe cambiar
- Cada sección sigue teniendo su propia URL: el botón atrás/adelante del navegador, recargar con F5 y abrir un enlace directo siguen funcionando y llevan a la sección correcta.
- Login, logout, rutas protegidas y expiración de sesión funcionan igual.
- El título de la pestaña es el correcto en cada sección. Al entrar a una sección, el contenido empieza arriba; al volver atrás, recupera donde estaba.
- Todo lo existente (finanzas, productividad, hábitos, ejercicio y el MCP) sigue funcionando igual. El diseño visual no cambia y funciona igual en móvil.
- Sigue siendo usable con teclado.

## Cómo trabajar
1. Antes de cambiar nada, descubre la causa real y dímela en 3 a 5 líneas: ¿es una recarga completa del documento, o la navegación ya es de una sola página pero cada sección espera todos sus datos o carga demasiado al abrir? Mídelo en la versión de producción (build) y también en desarrollo, porque en desarrollo la primera visita a una sección puede ser más lenta por compilación. Dime qué diferencia hay.
2. Elige tú la mejor solución según el stack y la arquitectura actuales; yo no sé cuál es. Si necesitas tocar varias partes (layout, datos, navegación), hazlo, pero sin romper lo de arriba. Si algo requiere una decisión mía, pregúntame antes.
3. Demuéstrame el resultado: al cambiar de sección, el navegador no vuelve a pedir el documento completo y el menú lateral y la barra superior no se reinician. Cuéntame cómo lo comprobaste. Prueba recorriendo todas las secciones, con atrás/adelante y recargando en cada una.
4. Si encuentras otras causas de lentitud (consultas pesadas al abrir una sección, archivos enormes), repórtalas, pero no las cambies sin avisarme salvo que sean necesarias para cumplir lo de arriba.

## Criterios de aceptación
- Navegar entre las 6 secciones no recarga la página, ni parpadean el menú ni el encabezado.
- Volver a una sección ya visitada se siente instantáneo.
- Atrás/adelante, F5 y enlaces directos funcionan en todas las secciones.
- Nada de lo existente se rompe, incluidos el login y el módulo de Ejercicio con su temporizador.
- Me entregas un resumen corto: causa encontrada, qué cambió y cómo lo verificaste.

### L2 — Measured diagnosis (before first source write)

- No document reload: Playwright network trace on production build (`1987a36` served by backend, local) shows 0 `document` requests across Dashboard→Finanzas→Productividad→Hábitos→Ejercicio→Ajustes→Dashboard; `performance.getEntriesByType("navigation").length` stays 1.
- Why it feels like a reload: every route page (`app/dashboard/**/page.tsx` or its container) mounts its own `SessionGate` + `AppShell`. Each navigation unmounts the whole shell, shows the full-screen `Cargando…` gate while `GET /api/me` repeats, then mounts a fresh `AppShell` (collapsed state re-read, header date reset, scroll reset) before section content. Marked `aside`/`header` DOM nodes were lost on 6/6 transitions.
- Production build (fresh `pnpm build`, local backend): URL changed 57–123 ms, content visible 83–156 ms; still 0 document requests and shell lost each time. `GET /me` and route payload/data requests repeat.
- Dev (`next dev`, direct with API route fulfillment): first visits URL 404–1293 ms / content 467–1453 ms (route compile + dev chunks); revisits URL 71–115 ms / content 108–174 ms; shell still lost each time. Dev difference is compilation, not a different navigation model.
- Additional observation: `document.title` is currently the root constant `Panel Personal` on every section; tab titles must be defined per section without breaking the root title.
- **L3** (T3 live proof, observed). Prod build (`a60dc7b`, local backend + throwaway PostgreSQL/Playwright Chromium): 6 section clicks -> active/visible pane+skeleton in 22.9–74.9 ms (in-page click to 2 rAF), 0 document requests, `aside`/`header` same DOM nodes 6/6, titles `Finanzas · Panel Personal` etc. (root `Panel Personal`), `aria-current` correct. Revisit Finance: same pane node + 1440-char text immediately, 7 background GETs (no spinner); Dashboard revisit 9 background GETs. Form draft `borrador-…` preserved with same input node after switching to Finance and back. Scroll: Finance 450px -> enter Productivity at 0 -> Back restores 450 with shell intact -> Forward 0; clicking a section while scrolled resets to 0. Keyboard Enter on focused sidebar link navigates with shell intact. Direct load/F5 on all 6 sections and `/dashboard/ejercicio/semana/` shows correct path/title/active/content. Mobile 390×844: tab clicks 24.5–105.3 ms, mobile header/tab bar same nodes, 0 doc requests, no horizontal overflow. Exercise session (real routine+active session): timer `01:00` started, navigated to Finance 2.3 s and back -> same pane and same timer DOM node still running `00:57`, then `00:56`; paused state preserved after another switch. Auth: logout -> `/login/`, unauthenticated `/dashboard/finance/` -> `/login/`, expired session (`sessions.expires_at` past in throwaway DB) reload -> `/login/`, re-login -> `/dashboard/`. Dev (`next dev` after change): click->active/pane+skeleton 47.1–162.4 ms, shell intact, 0 doc requests (first content still delayed by Turbopack compilation). Other performance observations reported, not changed: initial dashboard/finance direct loads decode ~1143/1131 KB JS across 17/15 files (total out JS 2031 KB raw; largest chunks ~383 KB/229 KB/162 KB Next runtime/bootstrap), other sections ~646–696 KB; local fresh-load API calls Dashboard 12 (159 ms total), Finance 10 (160 ms), Exercise 6 (118 ms, context 65 ms max); productivity/habits/settings 7–8 calls (54–99 ms).
- **L4** (T4 docs + final local matrix, observed). Docs commit `4e6e31b`: `docs/navigation.md` (architecture, 16-route map/title keys, keep-alive, sync navigation, URLs/back/F5/deep links, scroll, route-scoped SWR revalidation, unchanged auth, known limits, measured perf), `openspec/specs/frontend-dashboard/spec.md` (+7 GIVEN/WHEN/THEN requirements), `openspec/specs/frontend-i18n/spec.md` (typed title keys); 9 links resolve, `git diff --check` clean. Lint fix commit `8e1d4eb` moves `pathnameRef` sync into effect (0 lint errors, 13 preexisting warnings). Final frontend matrix: 84 files / 1057 tests pass, `tsc --noEmit` 0, `pnpm lint` 0 errors, `pnpm build` 20 static pages. Slice boundary at delivery: 3,022 authored changed lines across 5 commits on `feat/spa-navigation` since `origin/main` (lock files excluded; docs+tests+lazy keep-alive implementation), past the ~400-line review slice; delivery ships the feature branch as one review unit after independent verification (high-risk item 2 auth/session/nav gate).
- **L5** (T4 independent verification + lint cleanup, observed). Independent `gentle-ai-verify` (`mxxfw1p5-6-100t`) returned **PASS** on S1 (persistent layout/16 route map/instant active/pane), S2 (skeleton + keep-alive + route-scoped SWR revalidation excluding `dashboard/me`), S3 (<200 ms evidence), S4 (timer/form preservation; direct-fetch Tokens/Sesiones/MFA known limit documented), S5 (URLs/back/forward/F5/deep links, unchanged login/logout/401/session expiry, click edge cases, focus handoff, hidden accessibility, 16 titles), S6 (docs/spec/measurements cross-checked); commands observed 84 files/1057 tests, tsc 0, lint 0 errors. Follow-up: `DashboardWorkspace` now records newly visited routes via render-time derived state instead of setState-in-effect, removing the one new warning (`pnpm lint` = 12 preexisting warnings, 0 errors; 50 layout/workspace/navigation tests pass; `pnpm build` 20 pages green). Delivery to `main` + CI run recorded in L6.
- **L6** (CI delivery attempt 1, observed + fix). Push `1987a36..1491514` run **50837985432** failed only in frontend `pnpm test` (backend/mcp/dependency-audit/secret-scan success): pre-existing race in `components/productivity/productivity.test.tsx` notes-search debounce test—it asserted UI disappearance against a stale `section` node after SWR switched to loading and raced MSW handler recording before the async response; it passed local/verifier runs but failed under CI parallel load. Fix in dedicated test-only commit: wait against current DOM for `Project plan` present, `Shopping list` absent and recorded `project` query together, then assert pinned/date on fresh DOM. Isolated 5/5 and full suite 84 files / 1057 tests pass; lint 0 errors/12 warnings. Re-push and CI retry in L7.
