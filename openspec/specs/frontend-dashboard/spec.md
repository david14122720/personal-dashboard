# Frontend Dashboard Specification

## Purpose

Static-export Next.js control center rendering aggregates as Recharts charts, with a telemetry-deck home, preferences persistence, and bearer-token session handling. Served same-origin by Axum via `STATIC_DIR` in production.

## Requirements

### Requirement: Telemetry Strip

The dashboard home MUST render a full-width Resumen strip whose KPIs all have surviving sources, exactly four: net worth (patrimonio), number of non-archived accounts (cuentas), monthly-equivalent cost of active subscriptions (suscripciones) and total balance (saldo total = Σ `accounts.balance` over non-archived accounts whose currency equals the user currency, per D1). Outstanding debt and total savings MUST be absent, no KPI whose source endpoint was removed MAY render, and no placeholder MAY stand in for one. Movements are shown in the dedicated sections below the strip, not as KPIs. Values MUST be formatted per user `locale`/`currency_code` preferences through the existing string-money coercion at the boundary. A card alert indicator MAY remain only if it keeps the backend enum mapping 1:1 (`alert_level` ∈ {`ok`, `warn`, `high`}); no LED MAY exist for `status` values of the removed budgeting feature.
(Previously: exactly five KPIs — net worth, accounts, monthly subscription cost, outstanding debt and total savings — with no total-balance item.)

#### Scenario: Four live KPIs render

- GIVEN populated accounts and subscriptions
- WHEN the home renders
- THEN patrimonio, cuentas, suscripciones and saldo total each show a value from a surviving source

#### Scenario: Debt and savings KPIs are gone

- GIVEN the rendered strip
- WHEN its items are inspected
- THEN neither a deudas nor an ahorros item is present, and no `GET /debts` or `/savings-goals` request is issued by the strip

#### Scenario: Total balance uses the user currency only

- GIVEN accounts in COP and one account in USD, user currency COP
- WHEN the strip renders
- THEN saldo total sums only the COP accounts and no conversion is applied

#### Scenario: Card alert mapping preserved

- GIVEN a card account with `alert_level: "warn"`
- WHEN the corresponding indicator renders
- THEN it displays the warn visual state without reinterpreting the enum

#### Scenario: Money formatting

- GIVEN preferences `locale: "es-CO"`, `currency_code: "COP"` and net worth `"1500000.00"`
- WHEN the strip renders
- THEN the value displays as `$ 1.500.000`

### Requirement: Recharts Aggregates

The dashboard home MUST NOT render the income-vs-expense flow chart nor the spend-by-category donut, because their only data sources were removed. Any surviving Recharts chart MUST use Recharts 3 with `next/dynamic(ssr:false)`, coerce decimal-string amounts at the API boundary only, render Spanish axis and month labels, reference theme tokens instead of hardcoded hex, and carry currency-formatted Spanish tooltips with reduced-motion suppression of draw-in. The Finance screen's movement-sourced category chart is a different artefact from the removed flow chart and donut: it MAY remain a token-coloured div-bar composition (no chart library is added by this change) and MUST NOT be mounted on the home. No removed visual MAY be resurrected as an empty shell.
(Previously: the clause applied "Recharts 3" to any surviving chart without distinguishing the div-bar category bars, and no movement-sourced category chart existed.)

#### Scenario: Flow and category charts absent

- GIVEN the dashboard home rendered
- WHEN the chart region is inspected
- THEN no income-vs-expense chart and no spend-by-category donut are present

#### Scenario: No request to a removed endpoint

- GIVEN any dashboard render
- WHEN the network activity is inspected
- THEN no request targets the removed transaction aggregate paths

#### Scenario: Surviving chart keeps the contract

- GIVEN a chart with a live source
- WHEN it renders
- THEN it is code-split when it uses Recharts, token-coloured, Spanish-labelled and free of hardcoded hex

#### Scenario: The div-bar category chart is not the removed donut

- GIVEN the Finance category chart rendered from movement aggregates
- WHEN its implementation is inspected
- THEN it is the existing div-bar composition, no chart dependency was added, and it is absent from the home

### Requirement: Bento Layout and Responsiveness

The dashboard MUST use a bento "instrument rack" layout that adapts from a desktop left rail to a mobile bottom tab bar. All interactive elements MUST be keyboard-accessible with visible focus. The layout MUST respect `prefers-reduced-motion`: when set, page-load orchestrations, `--animate-*` token-driven keyframes, and chart draw-in animations are suppressed.
(Previously: reduced-motion suppression covered only page-load orchestrations and chart draw-in; token-driven CSS animation did not exist yet.)

#### Scenario: Mobile navigation

- GIVEN a viewport width ≤ 768px
- WHEN the dashboard loads
- THEN navigation is exposed as a bottom tab bar

#### Scenario: Reduced motion

- GIVEN `prefers-reduced-motion: reduce`
- WHEN the dashboard loads
- THEN count-up, chart draw-in, and all `--animate-*` entrance keyframes are skipped

#### Scenario: Keyboard focus

- GIVEN a keyboard-only user
- WHEN they tab through the dashboard
- THEN every interactive element shows a visible focus indicator

### Requirement: Static Export Served by Axum

The frontend MUST build via Next.js `output: 'export'`. The backend Dockerfile MUST copy `frontend/out` into `STATIC_DIR`; Axum MUST serve those assets same-origin with the API fallback. In development, the frontend MAY run cross-origin; the API client MUST read its base URL from configuration.

#### Scenario: Production serving

- GIVEN a built `frontend/out` directory
- WHEN the backend container starts
- THEN `GET /` returns `index.html` and `GET /api/...` routes to the API

#### Scenario: SPA fallback

- GIVEN a request for `/dashboard/finance`
- WHEN no matching static file exists
- THEN Axum returns `index.html` so the client router handles the route

### Requirement: Session and 401 Contract

The client MUST store the bearer token in `localStorage`, attach it to every `/api/*` request, and on any 401 response perform a single-flight redirect to `/login` clearing the token. Concurrent 401s MUST dedupe so only one redirect occurs.

#### Scenario: Token attached

- GIVEN a stored token
- WHEN any `/api/*` request is made
- THEN the request includes `Authorization: Bearer <token>`

#### Scenario: Single-flight 401 redirect

- GIVEN three concurrent requests that all receive 401
- WHEN responses arrive
- THEN exactly one redirect to `/login` occurs and the token is cleared once
### Requirement: Futuristic Blue Token Theme

The palette MUST be defined as semantic blue/cyan OKLCH tokens plus `--animate-*` keyframes in Tailwind v4 `@theme`; components and charts MUST consume tokens, not raw hex.

#### Scenario: No hex leaks in charts

- GIVEN the chart component sources
- WHEN grepped for literal hex colors
- THEN zero matches remain outside token definitions

### Requirement: Navigation Route Integrity

Primary navigation MUST link only to existing sections; the dead `/dashboard/wealth/` item MUST be removed.

#### Scenario: Wealth item gone

- GIVEN an authenticated user on any dashboard page
- WHEN the navigation renders
- THEN no wealth entry appears

### Requirement: Retained Chart Contracts And Removed Visual Inventory (S3b)

The explicit visual inventory is extended: removed by name and MUST NOT be re-mounted or resurrected as empty shells: `FlowChart`, the expense `CategoryDonut` consumption, `BudgetBars`, `BudgetsList`, `BalanceChart`, `SavingsChart`, `MonthlyExpensesChart`, `MonthCompareChart`, the income-source donut reuse, the finance `PeriodSelector` and the `AnalysisSection` insight block — plus, by this change, the Savings goals/deposits blocks (forms, progress bar) and the Debts/payments blocks (forms, history, progress bar), and the old `CategoryBars` proxies (`chartExpenses` from subscriptions and `chartSavings` from savings goals). Retained and still binding: the telemetry strip structure (rewritten per D1), the Recharts composition pattern where used, the div-bar category chart re-pointed to movements, the token-only colour rule, the string-money coercion boundary, keyboard focus, `prefers-reduced-motion` and Spanish typed copy.
(Previously: the inventory named the parent change's removed visuals; the savings/debts blocks and the subscription/savings chart proxies were not yet retired.)

#### Scenario: Removed visuals are not present

- GIVEN the finance screen and the dashboard home
- WHEN their rendered blocks are inspected
- THEN none of the removed visuals is mounted, and no placeholder stands in for them

#### Scenario: Retained contracts still hold

- GIVEN the surviving chart or strip elements
- WHEN they are inspected
- THEN no hardcoded hex, no untyped copy and no animation under reduced motion is found

#### Scenario: A future change cannot read "intact" as "undeletable"

- GIVEN a reader of the canonical specification
- WHEN they look for the removed artefacts
- THEN the removal is stated by name, with the reason being the loss of their data source or the owner's scope decision

### Requirement: Finance Screen Source Integrity (S3b)

Every finance block, KPI or chart that remains rendered MUST have at least one surviving data source, and MUST NOT render a permanent empty state caused by a missing source. Data whose only origin was a removed capability MUST be deleted from the screen, along with its hooks, transforms and i18n keys, rather than displayed with zeros. The chart, the compare view and the history list MUST read the movements source; the retired savings and debts blocks MUST be absent with their hooks, transforms and keys.
(Previously: the requirement predated the movements source and did not name the savings/debts retirement.)

#### Scenario: No perpetual empty block

- GIVEN the finance screen and home rendered with real data
- WHEN the blocks are inspected
- THEN no block shows an empty state for a source that no longer exists

#### Scenario: Deleted chain is complete

- GIVEN a removed visual
- WHEN its supporting code is searched
- THEN its hook, transform and i18n keys were removed together

#### Scenario: Surviving chart has a live source

- GIVEN the category chart and the compare view
- WHEN their data is inspected
- THEN both aggregate `GET /movements` and no other source is read

### Requirement: Finance Single-View Composition

The Finance screen MUST remain a single view with no tabs and one `grid-cols-12` of equal cards: Accounts, Subscriptions (amount + Pay), Assets/net worth, Add expense/income, Movements history and Category chart, each `col-span-12 md:col-span-6` with the existing `h-full` `SectionShell` discipline so cards in the same row keep equal height. The Savings and Debts sections, their S5 blocks, forms, hooks and empty placeholders MUST be absent. The compare view stays a Finance sub-route (not in the primary nav) reachable from the chart. Add controls, the history filters and the Pay control MUST satisfy the keyboard/focus and 44×44 hit-area rules and use typed `finance.*` keys.

#### Scenario: Single view without tabs

- GIVEN the Finance screen rendered
- WHEN its layout is inspected
- THEN it is one grid of section cards and no tab control or tab router exists

#### Scenario: Equal cards

- GIVEN two cards in the same row at a desktop viewport
- WHEN their boxes are measured
- THEN both span `md:col-span-6` and render equal height

#### Scenario: Removed sections are absent

- GIVEN the Finance screen
- WHEN its sections are enumerated
- THEN no Savings and no Debts section, control or placeholder appears

#### Scenario: Compare view reachable

- GIVEN the Finance category chart
- WHEN the user follows its compare affordance
- THEN the compare sub-route opens and is not added to the primary navigation

### Requirement: Resumen Latest Movements And Upcoming Subscriptions Sections

The Resumen MUST render two sections below the strip: (a) «Últimos movimientos» — the latest **5** movements from `GET /movements` ordered `occurred_on DESC`, each showing direction, COP amount, Spanish date and its category/account; and (b) «Próximas suscripciones» — active subscriptions with a non-null `next_billing_on >= today`, ordered ascending, top 5, showing name, COP amount and due date plus the paid state. Each section MUST handle `loading`, `error` and `empty` independently in Spanish, MUST use typed `dashboard.*`/`finance.*` keys, MUST NOT create a new backend endpoint, and MUST refresh only its own SWR keys on retry. The movements section MUST link to Finance.

#### Scenario: Latest five movements

- GIVEN 12 movements for the user
- WHEN the Resumen renders
- THEN exactly the 5 most recent appear in `occurred_on` descending order

#### Scenario: Upcoming subscriptions

- GIVEN three active subscriptions, two with future due dates and one with a past due date
- WHEN the section renders
- THEN the two future ones appear ordered ascending by due date with their paid state

#### Scenario: Empty and error states

- GIVEN no movements or a failed movements fetch
- WHEN the section renders
- THEN a Spanish `EmptyState` or a Spanish error panel with retry appears and the strip keeps rendering

### Requirement: Finance Category Chart And Compare Split

The Finance category chart MUST render the movement aggregate as two series per category — `gasto` and `ingreso` — when both directions exist, and a single series otherwise; bars MUST use theme tokens, Spanish labels and COP formatting, and MUST NOT net the two directions. The compare view MUST show per-category expense and income side by side as separate figures, with no netting and no currency mixing (single-currency rule from `finance-movements`). The removed flow/donut visuals MUST NOT return through this chart.

#### Scenario: Two series render

- GIVEN category `C` with one expense and one income
- WHEN the chart renders
- THEN `C` shows a gasto bar and an ingreso bar as separate series

#### Scenario: Compare shows the split

- GIVEN categories with mixed directions
- WHEN the compare view renders
- THEN each category shows expense and income side by side with no netted figure

#### Scenario: No currency mixing

- GIVEN accounts in COP and USD, user currency COP
- WHEN the chart and compare aggregate
- THEN only COP movements participate and no converted value appears

### Requirement: Kind-Free Category UI

No UI in the app MAY render a category kind selector, kind badge, kind filter or kind-split list (D3). Every category picker and chart MUST present all owned categories together in one list, and the finance options passed to the expense/income modals, the subscription form and the chart MUST come from a single unfiltered category set rather than the previous `finance` + `subscription` split. The Settings custom-categories form MUST drop its kind control and version its localStorage schema (`pd-custom-categories` v2, no kind field), migrating existing entries by preserving `id`/`name` and dropping the kind without data loss; custom categories stay localStorage-only and remain excluded from API-backed movement/subscription selects (their ids are unknown to the API), with copy that says so honestly. The database enum, `kind` column and `UNIQUE(user_id, kind, name)` stay untouched.

#### Scenario: No kind control anywhere

- GIVEN the Finance selects, the Settings custom-categories form and the chart controls
- WHEN their inputs are inspected
- THEN no kind selector, badge or filter is present

#### Scenario: All categories visible together

- GIVEN owned categories of kinds `finance`, `subscription` and `habit`
- WHEN a category picker opens
- THEN all of them appear in one unfiltered list

#### Scenario: Custom categories schema migration

- GIVEN stored `pd-custom-categories` entries with a kind field
- WHEN the app loads after the change
- THEN the v2 schema is used, ids and names survive, the kind is dropped and no entry is lost

#### Scenario: Database shape untouched

- GIVEN the database after the change
- WHEN `categories` is inspected
- THEN the `kind` column, the enum and the unique constraint still exist unchanged

### Requirement: Persistent Dashboard Shell

Every dashboard route MUST render inside one persistent layout (`app/dashboard/layout.tsx`) that mounts `SessionGate`, `DashboardNavigation`, `AppShell` and a keep-alive `DashboardWorkspace` once; route `page.tsx` files MUST NOT mount their own shell or session gate. Navigating between dashboard sections MUST be client-side: capture-phase interception of same-origin dashboard anchors MUST update the URL via `history.pushState` (or `replaceState`) and switch the active pane in the same event, without fetching a Next route payload or reloading the document. The active navigation item (`aria-current="page"`) MUST update instantly, and the sidebar, top bar and mobile chrome MUST keep their DOM identity and state (collapsed/expanded, menu scroll).

#### Scenario: Persistent shell across section navigation

- GIVEN an authenticated dashboard session
- WHEN the user clicks between the six sidebar sections
- THEN no document request is issued, the `aside` and `header` DOM nodes remain identical, and the URL changes without a reload

#### Scenario: Shell state preserved

- GIVEN a collapsed or expanded sidebar and a scrolled menu
- WHEN the user changes sections
- THEN the shell keeps that state

#### Scenario: Instant active state

- GIVEN the user clicks a dashboard section
- WHEN the click is handled
- THEN that nav item is marked active in the same event before section data resolves

### Requirement: Instant First Visit And Skeleton

Each dashboard section MUST be lazy-loaded; on a first visit the destination pane MUST render its structure with a discreet skeleton (`role="status"`, `aria-busy="true"`) while the chunk loads instead of a blank screen. The skeleton MUST use the existing theme tokens and MUST NOT contain placeholder data.

#### Scenario: First visit shows structure immediately

- GIVEN a section that has not been visited in this session
- WHEN the user enters it
- THEN the active nav item and pane appear immediately and the pane shows its skeleton until the lazy chunk mounts

### Requirement: Keep-Alive Visited Panes And Background Revalidation

Visited dashboard routes MUST stay mounted and hidden (`hidden` and `aria-hidden="true"`) while another route is active, so running timers, local component state and in-progress forms survive section switches and a revisit shows existing content immediately without a spinner. On revisiting a previously visited route, the navigation provider MUST revalidate only the SWR keys matched by that route's predicate (`DASHBOARD_REVALIDATION_FILTERS`) in the background; shell keys (`dashboard/me`) MUST NOT be revalidated by section switches, and a first visit MUST NOT trigger the revisit filter. Panels that use direct fetches instead of SWR (`/dashboard/ajustes/tokens`, `/dashboard/ajustes/sesiones` and the MFA panel) MUST expose no SWR keys to revalidate and MUST keep their mounted data without a background refresh.

#### Scenario: Timer and form state survive

- GIVEN an exercise session timer running or a form draft typed
- WHEN the user switches to another section and returns
- THEN the same pane node reappears with the timer still running or the draft intact and no spinner

#### Scenario: Revisit revalidates only the route's SWR keys

- GIVEN a previously visited Finance section
- WHEN the user returns to it
- THEN its cached content is shown immediately, its Finance SWR keys revalidate in the background without a spinner, and `dashboard/me` is not revalidated

#### Scenario: First visit does not background-revalidate

- GIVEN a route not yet visited
- WHEN the user opens it
- THEN its pane mounts and fetches normally with no revisit mutation

#### Scenario: Direct-fetch panels stay mounted without SWR refresh

- GIVEN the Tokens, Sesiones or MFA panel
- WHEN the user revisits its section
- THEN no SWR key is revalidated for that panel and its mounted data stays

### Requirement: Dashboard URLs, History And Scroll Policy

Each dashboard route MUST keep its own URL (`/dashboard/...`). Browser back/forward, F5 reload and direct links MUST resolve to the correct route, active nav item, title and pane; unknown `/dashboard/*` routes MUST render a safe empty pane with the root title. Entry by click MUST start at the top of the page; back/forward MUST restore the scroll position saved for that history entry. The layout MUST set `history.scrollRestoration = "manual"` while mounted and maintain a per-history-entry scroll map.

#### Scenario: Back and forward restore routes

- GIVEN the user navigated Dashboard → Finance → Productivity
- WHEN Back and then Forward are used
- THEN each URL and pane is restored without a document reload

#### Scenario: Reload and direct links

- GIVEN any dashboard route
- WHEN the user reloads with F5 or opens it directly
- THEN the correct pane, active item and title render

#### Scenario: Scroll top on click entry

- GIVEN Finance scrolled to 450 px
- WHEN the user enters Productivity by clicking
- THEN the page starts at 0

#### Scenario: Scroll restored on back and forward

- GIVEN Finance at 450 px and then Productivity at 0
- WHEN Back is pressed
- THEN Finance restores 450

#### Scenario: Forward restores the target entry scroll

- GIVEN Finance at 450 px and then Productivity at 0
- WHEN Forward is pressed after Back
- THEN the page returns to 0

#### Scenario: Unknown route

- GIVEN `/dashboard/unknown`
- WHEN it loads
- THEN the shell renders with an empty pane and title `Panel Personal`

### Requirement: Per-Route Document Titles

The document title MUST be `Panel Personal` (from `dashboard.panelTitle`) on the dashboard root `/dashboard/`, `${label} · Panel Personal` on every known dashboard route where `label` comes from the route's typed title key (`nav.*`, `exercise.subnav.*`, `compare.tabTitle`, `tokens.title`, `settings.tabSessions`, `progress.title`, `reports.title`), and `Panel Personal` for unknown routes. The previously set title MUST be restored when the dashboard layout unmounts.

#### Scenario: Titles follow the active route

- GIVEN the user opens Finance, Compare, an Exercise subroute, Settings Tokens/Sessions, Progress or Reports
- WHEN the pane switches
- THEN `document.title` is `${label} · Panel Personal` and the root dashboard title is `Panel Personal`

#### Scenario: Unknown route title

- GIVEN an unmapped dashboard path
- WHEN it renders
- THEN the title is `Panel Personal`

### Requirement: Session Gate And Auth Flows Unchanged

`SessionGate` MUST mount once per dashboard layout mount and issue one session probe (`GET /me`), seeding `dashboard/me` before rendering children; section navigation MUST NOT remount the gate or re-probe the session. Login, logout, protected routes, 401 handling and session expiry MUST keep their existing full-redirect behavior to `/login/`: logout posts `/logout` then redirects, unauthenticated dashboard routes redirect to `/login/`, an expired session reload lands on `/login/`, and re-login lands on `/dashboard/`.

#### Scenario: Section switches do not re-probe

- GIVEN an authenticated dashboard
- WHEN the user switches sections
- THEN `SessionGate`'s probe does not run again and no revisit filter includes `dashboard/me`

#### Scenario: Auth flows preserved

- GIVEN logout, an unauthenticated dashboard load, an expired session reload or a re-login
- WHEN the flow completes
- THEN it ends on `/login/` or `/dashboard/` respectively, with the existing redirect behavior

### Requirement: Navigation Keyboard, Mobile And Visual Continuity

The persistent navigation MUST preserve keyboard usability, mobile behavior and visual design: navigation links MUST remain native focusable links with visible focus and `aria-current="page"` on the active destination; pressing Enter on a focused nav link MUST switch sections with the shell intact. When navigation hides the pane containing `document.activeElement`, focus MUST move to `#main-content` without scrolling. At 390×844 the mobile header and bottom tab bar MUST keep their DOM identity across tab switches with no horizontal overflow, and the existing responsive layout and visual styling MUST remain unchanged.

#### Scenario: Keyboard focus handoff

- GIVEN focus inside the pane being hidden
- WHEN the user navigates away
- THEN focus moves to `#main-content`

#### Scenario: Keyboard activation

- GIVEN a focused sidebar link
- WHEN Enter is pressed
- THEN the section opens with the shell intact

#### Scenario: Mobile continuity

- GIVEN a 390×844 viewport
- WHEN the user taps between tabs
- THEN the mobile header and tab bar keep their nodes, no document request is issued and no horizontal overflow appears
