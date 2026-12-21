# Dashboard Navigation

Persistent-shell, keep-alive navigation for every `/dashboard/*` route of the
personal dashboard. The user-facing task (S1–S6) is
[`odd/tasks/spa-navigation.md`](../odd/tasks/spa-navigation.md) and the
normative requirements live in
[`openspec/specs/frontend-dashboard/spec.md`](../openspec/specs/frontend-dashboard/spec.md).

## Architecture

The persistent dashboard layout is
[`frontend/app/dashboard/layout.tsx`](../frontend/app/dashboard/layout.tsx):

`SessionGate` → `DashboardNavigation` → `AppShell` → `DashboardWorkspace`

- **SessionGate** ([`SessionGate.tsx`](../frontend/app/dashboard/SessionGate.tsx))
  holds a neutral loading placeholder until its single `GET /me` probe settles,
  then seeds SWR's `dashboard/me` key with that same payload before rendering
  the shell.
- **DashboardNavigation**
  ([`DashboardNavigation.tsx`](../frontend/components/layout/DashboardNavigation.tsx))
  owns the normalized route, URL/history synchronization, per-route titles,
  scroll policy and route-scoped SWR revalidation. It exposes
  `useDashboardPathname()` and `useDashboardNavigate()` to the shell, the
  workspace and module sub-navigation (for example
  [`ExerciseSubNav.tsx`](../frontend/components/exercise/ExerciseSubNav.tsx)).
- **AppShell** ([`AppShell.tsx`](../frontend/components/layout/AppShell.tsx))
  renders the desktop sidebar, mobile header and bottom tab bar, top bar, skip
  link and `#main-content` landmark once for the whole dashboard session.
- **DashboardWorkspace**
  ([`DashboardWorkspace.tsx`](../frontend/components/layout/DashboardWorkspace.tsx))
  hosts the route panes. Every route `page.tsx` under `frontend/app/dashboard/`
  is an empty placeholder (`return null`); the workspace selects the visible
  pane from the normalized pathname.

Pathnames are normalized to their slashless form except the dashboard root,
which is `/dashboard/`; query strings and hashes are preserved in the URL but
do not affect pane or title selection.

## Dashboard Route Map

All 16 dashboard routes (six sidebar sections plus subroutes):

| Route | Pane component | Title key | Tab title |
| --- | --- | --- | --- |
| `/dashboard/` | `DashboardHome` | `dashboard.panelTitle` | `Panel Personal` |
| `/dashboard/finance` | `FinanceScreens` | `nav.finance` | `Finanzas · Panel Personal` |
| `/dashboard/finance/compare` | `CompareScreen` | `compare.tabTitle` | `Comparar · Panel Personal` |
| `/dashboard/productivity` | `ProductivityScreens` | `nav.productivity` | `Productividad · Panel Personal` |
| `/dashboard/habitos` | `HabitsDashboard` | `nav.habits` | `Hábitos · Panel Personal` |
| `/dashboard/ejercicio` | `ExerciseScreen` | `nav.exercise` | `Ejercicio · Panel Personal` |
| `/dashboard/ejercicio/semana` | `WeekScreen` | `exercise.subnav.semana` | `Semana · Panel Personal` |
| `/dashboard/ejercicio/historial` | `HistoryScreen` | `exercise.subnav.historial` | `Historial · Panel Personal` |
| `/dashboard/ejercicio/biblioteca` | `LibraryScreen` | `exercise.subnav.biblioteca` | `Biblioteca · Panel Personal` |
| `/dashboard/ejercicio/progreso` | `ProgressScreen` | `exercise.subnav.progreso` | `Progreso · Panel Personal` |
| `/dashboard/ejercicio/perfil` | `ProfileScreen` | `exercise.subnav.perfil` | `Perfil · Panel Personal` |
| `/dashboard/ajustes` | `SettingsScreen` (`active="general"`) | `nav.general` | `Ajustes · Panel Personal` |
| `/dashboard/ajustes/tokens` | `SettingsScreen` (`active="tokens"`) | `tokens.title` | `Tokens de API · Panel Personal` |
| `/dashboard/ajustes/sesiones` | `SettingsScreen` (`active="sessions"`) | `settings.tabSessions` | `Sesiones · Panel Personal` |
| `/dashboard/progreso` | `ProgressScreens` | `progress.title` | `Progreso · Panel Personal` |
| `/dashboard/reportes` | `ReportsScreens` | `reports.title` | `Reportes · Panel Personal` |

An unknown `/dashboard/*` path has no mapped pane: the workspace renders an
empty safe pane with the root title `Panel Personal`.

## Keep-Alive Panes And Skeleton

- Every pane is lazy-loaded (`React.lazy` + `Suspense`). A first visit shows a
  discreet, screenshot-safe structure skeleton (`WorkspaceSkeleton`,
  `role="status"`, `aria-busy="true"`, `common.loading` label) instead of a
  blank screen.
- Visited routes stay mounted in `DashboardWorkspace`. Inactive panes carry
  the `hidden` attribute and `aria-hidden="true"`; the active pane uses
  `className="contents"`. Local component state, running timers (for example an
  active exercise session), half-filled forms and internal state survive
  section switches, and returning to a visited section shows its existing
  content immediately.
- When navigation hides the pane that contained `document.activeElement`,
  focus moves to `#main-content` (adding `tabindex="-1"` if needed) with
  `preventScroll`, so focus never stays on an inaccessible hidden subtree.

## Synchronous Client Navigation

`DashboardNavigation` installs a capture-phase `click` listener on `document`:

- It intercepts plain primary-button clicks without modifier keys on
  same-origin `/dashboard` / `/dashboard/*` anchors.
- It skips `data-no-spa` anchors, `download` links, links with a `target` other
  than `_self`, hash-only links, `mailto:`/`tel:`/`javascript:` links, external
  origins and non-dashboard paths; those keep native browser behavior or full
  navigation.
- On interception it calls `preventDefault()` and `stopPropagation()`, writes
  the destination with `history.pushState` (or `history.replaceState` for
  `navigate(href, { replace: true })`), and updates the pathname context in the
  same event. No Next route payload is fetched and the document is not
  reloaded; the active nav item (`aria-current="page"`) and the workspace pane
  switch synchronously.
- `useDashboardNavigate()` provides programmatic navigation with the same
  same-origin dashboard semantics and falls back to `window.location.assign`
  outside the provider; non-dashboard or cross-origin targets always use full
  navigation.
- `popstate` handles browser back/forward: it saves the current entry's scroll
  offset, reads or derives the destination history-entry key from history
  state (`__dashboardNavEntry`), queues the saved scroll position and updates
  the pathname. A separate effect adopts unexpected Next `usePathname` changes
  as no-ops when they echo local state.

## URLs, Back/Forward, Reload, Deep Links

- Every section keeps its own real URL; navigation between sections updates
  the address bar without a document reload. Query strings and hashes are
  preserved in the URL.
- Back and forward trigger `popstate` and switch the pane without a reload.
- F5 and direct links perform one full document load (served by Axum's SPA
  fallback from the static export), then mount the persistent layout once and
  render the correct route, tab title, active nav item and pane.
- F5 and direct loads start fresh: kept-alive timers, forms and scroll map are
  not persisted across documents.
- An unknown dashboard path renders the shell with an empty pane and root
  title `Panel Personal`.

## Scroll Policy

`DashboardNavigation` sets `window.history.scrollRestoration = "manual"` while
mounted and restores the previous value on unmount. It keeps an in-memory
per-history-entry scroll map:

- Entering a section by click or `navigate()` saves the current entry's scroll
  offset, creates the new entry at scroll `0` and scrolls to the top after the
  destination pane is visible.
- Back/forward saves the current entry's offset and restores the target
  entry's saved offset after the pane is visible (initial value `0` for entries
  without a saved position).
- F5 and direct links use the browser's fresh document scroll (top).

Observed in L3: Finance scrolled to 450 px → Productivity started at 0 →
Back restored Finance at 450 with the shell intact → Forward returned to 0;
clicking another section while scrolled reset to 0.

## Tab Titles

`dashboardTitleForPathname()` computes `document.title`:

- Root `/dashboard/`: `Panel Personal` from `dashboard.panelTitle`.
- Every other known route: `${label} · Panel Personal`, where `label` comes
  from the route's key in `DASHBOARD_TITLE_KEYS` (table above; the two
  title-specific keys are `dashboard.panelTitle` and `compare.tabTitle`).
- Unknown routes: the root title `Panel Personal`.

The provider restores the previous document title when it unmounts.

## Background SWR Revalidation On Revisit

`DashboardNavigation` tracks visited routes (initialized with the initial
route):

- First visit: no background revalidation is triggered; the newly mounted
  pane's own SWR hooks perform their normal initial reads.
- Revisit: only previously visited routes call `mutate()` with that route's
  predicate from `DASHBOARD_REVALIDATION_FILTERS`. Each predicate matches only
  SWR keys owned by that route's mounted pane. The keep-alive pane already
  displays its cached content, so no spinner is shown while the refresh runs.
- Shell keys (`dashboard/me`) are deliberately absent from every predicate, so
  section switches never revalidate session identity.
- Observed in L3: revisiting Finance showed the same pane node and its text
  immediately with 7 background `GET`s and no spinner; revisiting Dashboard
  issued 9 background `GET`s.

## Auth And Session

- `SessionGate` lives once in the persistent dashboard layout, so it probes
  `GET /me` once per dashboard layout mount and seeds `ME_KEY`
  (`dashboard/me`) with `revalidate: false` before the shell mounts. Section
  navigation does not remount the gate or re-probe the session, and the route
  revalidation filters never include `dashboard/me`.
- Login, logout, protected routes and session expiry are unchanged: logout
  posts `/logout` (bounded by 3 s) and redirects to `/login/`; any 401 performs
  the existing single-flight redirect to `/login/`; an expired session reload
  lands on `/login/`; re-login lands on `/dashboard/`.
  These are full navigations, so the next dashboard load remounts the layout
  and its gate.

## Keyboard, Mobile And Visual

- The skip link targets `#main-content`; sidebar rail items, mobile tab items
  and `ExerciseSubNav` items carry `aria-current="page"` for the active
  destination (the exercise subnav uses exact path matching so Hoy does not
  light up on another subroute).
- Keyboard navigation uses the native links: focus ring styles are unchanged
  and activating a focused nav link with Enter switches sections with the
  shell intact. When focus was inside the pane being hidden, it moves to
  `#main-content`.
- Mobile keeps the existing layout: fixed mobile header, five-destination
  bottom tab bar, Ajustes reachable from the mobile avatar link and desktop
  rail, 44 px targets and no horizontal overflow at 390×844. Visual styling is
  unchanged by the navigation refactor.

## Known Limits

- **Direct-fetch settings panels**: `/dashboard/ajustes/tokens` and
  `/dashboard/ajustes/sesiones` have route filters that intentionally return
  `false`, because `ApiTokensPanel` and `SessionsPanel` fetch directly rather
  than through SWR: their revisits revalidate no SWR keys. The `MfaPanel` shown
  on `/dashboard/ajustes` also fetches directly (`getMfaStatus`), so it has no
  SWR cache keys to revalidate; the General route filter only covers the SWR
  keys owned by that route's mounted sections (accounts and categories). In
  all cases the mounted data stays visible on revisit, with no background
  refresh.
- **Unknown routes**: any unmapped `/dashboard/*` path renders a safe empty
  pane with the root title `Panel Personal`.
- **Residual performance loads (reported, not changed)**:
  - Initial direct loads of Dashboard and Finance decode about 1143 KB and
    1131 KB of JS across 17 and 15 files respectively; other sections decode
    about 646–696 KB.
  - Fresh-load API calls per section: Dashboard 12, Finance 10, Exercise 6,
    productivity/habits/settings 7–8.
  - No bundle or API-call changes were made for these residuals.

## Measurements And Verification (L2/L3)

From the feature log in
[`odd/tasks/spa-navigation.md`](../odd/tasks/spa-navigation.md):

- **Baseline L2 (before the refactor)**: production build already issued 0
  `document` requests across section changes, but the shell and gate were
  mounted per route, so the shell DOM nodes were lost on 6/6 transitions,
  `GET /me` repeated and the full-screen loading gate flashed. Production URL
  changed in 57–123 ms and content appeared in 83–156 ms. Dev first visits took
  404–1293 ms (URL) / 467–1453 ms (content) because of route compilation and
  dev chunks; dev revisits took 71–115 ms / 108–174 ms. `document.title` stayed
  the root constant on every section.
- **After change L3 (prod build `a60dc7b`, local backend + throwaway
  PostgreSQL/Playwright Chromium)**: all 6 section clicks reached active nav +
  visible pane/skeleton in 22.9–74.9 ms (click to 2 rAF), with 0 document
  requests and the same `aside`/`header` DOM nodes 6/6. Titles resolved per
  route (`Panel Personal` at root, `Finanzas · Panel Personal` etc.) with
  correct `aria-current`. Form draft and same input node survived a section
  round trip; scroll restoration, keyboard Enter, direct load/F5 on all 6
  sections and `/dashboard/ejercicio/semana/`, mobile 390×844 tabs
  (24.5–105.3 ms, same mobile header/tab bar nodes, no horizontal overflow),
  the exercise timer and paused state across switches, and the auth flows
  (logout, unauthenticated dashboard, expired session reload, re-login) all
  matched expectations.
- **Dev after change**: click to active nav + pane/skeleton 47.1–162.4 ms with
  the shell intact and 0 document requests; first content remains delayed by
  Turbopack compilation.
