# Control Deck — Design System Sync

Sincronización de solo lectura del sistema visual existente de Control Deck, hecha para las propuestas del módulo **Ejercicio** (`odd/tasks/exercise-module.md`, T0 / S9). No se editó ningún archivo fuente del proyecto.

## Sources read

- `frontend/app/globals.css` — `@theme` tokens (Tailwind v4 CSS-first), `.light` overrides, utilities (`deck-panel`, `glow-*`, `bg-grid-pattern`), base layer (`:focus-visible`, reduced motion).
- `frontend/app/layout.tsx` — `next/font` declarations: `Space_Grotesk`, `Inter`, `IBM_Plex_Mono`, `Plus_Jakarta_Sans` and the CSS variables they feed.
- `frontend/components/ui/deckStyles.ts` — shared component recipes (`panel`, `kpiTile`, `primaryCta`, `ghostButton`, `fieldInput`, pills, empty states, chart/KPI/row recipes, 44px touch-target rules).
- `frontend/components/layout/AppShell.tsx` — canonical shell chrome classes (desktop rail 256px / collapsed 72px, topbar 64px, mobile tab bar 64px, active/idle nav recipes).
- `odd/design/stitch-control-deck/DESIGN-SPEC.md` — Stitch token mapping, D7 palette rule, D9 light-mode scope, shell chrome notes.
- `odd/design/stitch-control-deck/html/dashboard-desktop.html` — canonical desktop prototype look/voice.
- `odd/design/stitch-control-deck/html/dashboard-mobile.html` — canonical mobile prototype look/voice.

Notes:

- Dark-first product. `.light` only overrides three color tokens today; light mode is out of scope per DESIGN-SPEC D9.
- `@theme` in Tailwind v4 is the source of truth; `--font-*`, `--text-*`, `--spacing-*`, and `--animate-*` live there alongside colors. Radius and shadows have no custom properties in the sources: they come from Tailwind utility recipes (`rounded-*`, `shadow-*`) and the `.glow-*` / `.deck-panel*` utilities.
- The sources mix repo tokens with raw Tailwind palette classes (`sky-*`, `slate-*`, `emerald-*`, `amber-*`, `rose-*`); the tables below record the repo custom properties requested by the sync. Artboards for this brief use the custom-property palette and token values only.

## Colors

### Surfaces

| Token | Value | Usage | Source |
| --- | --- | --- | --- |
| `--color-deck` | `#0a0e18` | App/page background (`bg-deck`), shell workspace | `frontend/app/globals.css` |
| `--color-abyss` | `#0a0e18` | Deep surface alias of `--color-deck` | `frontend/app/globals.css` |
| `--color-hull` | `#1e293b` | Legacy surface token; overridden in `.light` | `frontend/app/globals.css` |
| `--color-elevated` | `#171b26` | Elevated surface alias | `frontend/app/globals.css` |
| `--color-container` | `#1c1f2a` | Mobile Material-3 `surface-container` mapped to repo token (DESIGN-SPEC D7) | `frontend/app/globals.css` |
| `--color-container-high` | `#262a35` | Mobile `surface-container-high` (pending/future cells, muted chips) | `frontend/app/globals.css` |
| `--color-container-highest` | `#313540` | Mobile `surface-container-highest` (badges, tracks) | `frontend/app/globals.css` |
| `--color-container-lowest` | `#0a0e18` | Mobile `surface-container-lowest` | `frontend/app/globals.css` |
| `--color-container-low` | `#171b26` | Mobile `surface-container-low` (card surface in mobile prototype) | `frontend/app/globals.css` |
| `--color-panel` | `#0f1422` | Sidebar, topbar, list-row and filter-control surfaces (`bg-panel`) | `frontend/app/globals.css` |
| `--color-panel-soft` | `#171b26` | Alias of `--color-elevated` for elevated panels | `frontend/app/globals.css` |
| `--color-card` | `#151a28` | Deck card/panel surface (`panel`, `kpiTile`, `habitCard`) | `frontend/app/globals.css` |
| `--color-card-hover` | `#1a2133` | Card hover surface | `frontend/app/globals.css` |
| `--color-hair` | `#1f273d` | Default hairline border/divider (`border-hair`) | `frontend/app/globals.css` |
| `--color-hair-strong` | `#2a3552` | Stronger hover border (`hover:border-hair-strong`) | `frontend/app/globals.css` |

### Text

| Token | Value | Usage | Source |
| --- | --- | --- | --- |
| `--color-instrument` | `#f8fafc` | Primary text, values, titles (`text-instrument`) | `frontend/app/globals.css` |
| `--color-muted` | `#94a3b8` | Secondary text, subtitles, metadata | `frontend/app/globals.css` |
| `--color-faint` | `#64748b` | De-emphasized captions/labels | `frontend/app/globals.css` |
| `--color-instrument-dim` | `#bdc8d1` | Dimmed instrument text | `frontend/app/globals.css` |

### Brand and state

| Token | Value | Usage | Source |
| --- | --- | --- | --- |
| `--color-signal` | `#38bdf8` | Primary cyan accent; focus outline; active nav/chart series | `frontend/app/globals.css` |
| `--color-signal-soft` | `#8ed5ff` | Soft signal accent (mobile `primary`) | `frontend/app/globals.css` |
| `--color-signal-deep` | `#0070f3` | Deep signal stop in gradient fills (`from-signal-deep`) | `frontend/app/globals.css` |
| `--color-flow` | `#22c55e` | Positive/flow accent (completed/flow fills) | `frontend/app/globals.css` |
| `--color-flow-soft` | `#4ade80` | Positive text/value variant | `frontend/app/globals.css` |
| `--color-alert` | `#f43f5e` | Error/destructive accent | `frontend/app/globals.css` |
| `--color-alert-soft` | `#ffb4ab` | Alert text on tinted alert surfaces | `frontend/app/globals.css` |
| `--color-warn` | `#f59e0b` | Warning accent | `frontend/app/globals.css` |
| `--color-warn-soft` | `#facc15` | Warning text/highlight | `frontend/app/globals.css` |
| `--color-violet` | `#a78bfa` | Violet accent token defined in `@theme` | `frontend/app/globals.css` |
| `--color-sky` | `#38bdf8` | Sky alias of `--color-signal` | `frontend/app/globals.css` |

### Light overrides (`.light`)

| Token | Value | Usage | Source |
| --- | --- | --- | --- |
| `--color-deck` | `#f1f5f9` | `.light` page background override | `frontend/app/globals.css` |
| `--color-hull` | `#e2e8f0` | `.light` hull override | `frontend/app/globals.css` |
| `--color-instrument` | `#0b0f19` | `.light` primary text override | `frontend/app/globals.css` |

## Typography

### Font families

`layout.tsx` loads four self-hosted Next fonts with `display: "swap"`: `Space_Grotesk` → `--font-display`, `Inter` → `--font-body`, `IBM_Plex_Mono` → `--font-mono`, and `Plus_Jakarta_Sans` → `--font-deck-display` (`preload: false`, used only on login + habits per comment).

| Token | Value | Usage | Source |
| --- | --- | --- | --- |
| `--font-display` | `"Plus Jakarta Sans", "Space Grotesk", ui-sans-serif, system-ui, sans-serif` | Global display stack (headlines, product/chart titles) | `frontend/app/globals.css` |
| `--font-body` | `"Inter", ui-sans-serif, system-ui, sans-serif` | Body/UI stack (`body` default) | `frontend/app/globals.css` |
| `--font-mono` | `"JetBrains Mono", "IBM Plex Mono", ui-monospace, monospace` | Mono labels, metrics, timestamps, code | `frontend/app/globals.css` |
| `--font-deck-display` | `"Plus Jakarta Sans", "Space Grotesk", ui-sans-serif, system-ui, sans-serif` | Control Deck display face (login + habits surfaces) | `frontend/app/globals.css` |

Loaded families in `frontend/app/layout.tsx`: `Space_Grotesk` (latin, variable `--font-display`), `Inter` (latin, `--font-body`), `IBM_Plex_Mono` weights 400/500/600 (latin, `--font-mono`), `Plus_Jakarta_Sans` (latin, `--font-deck-display`, `preload: false`). `frontend/app/globals.css` declares `--font-deck-display` with the offline fallback stack.

### Type scale (Stitch `fontSize` map, ported verbatim)

| Token | Value | Role | Source |
| --- | --- | --- | --- |
| `--text-display-lg` | `40px` | Largest display size | `frontend/app/globals.css` |
| `--text-display-lg--line-height` | `48px` | Display line height | `frontend/app/globals.css` |
| `--text-display-lg--letter-spacing` | `-0.02em` | Display tracking | `frontend/app/globals.css` |
| `--text-display-lg--font-weight` | `700` | Display weight | `frontend/app/globals.css` |
| `--text-headline-xl` | `32px` | Desktop page title | `frontend/app/globals.css` |
| `--text-headline-xl--line-height` | `40px` | Page-title line height | `frontend/app/globals.css` |
| `--text-headline-xl--letter-spacing` | `-0.02em` | Page-title tracking | `frontend/app/globals.css` |
| `--text-headline-xl--font-weight` | `700` | Page-title weight | `frontend/app/globals.css` |
| `--text-headline-xl-mobile` | `24px` | Mobile page title | `frontend/app/globals.css` |
| `--text-headline-xl-mobile--line-height` | `32px` | Mobile-title line height | `frontend/app/globals.css` |
| `--text-headline-xl-mobile--letter-spacing` | `-0.01em` | Mobile-title tracking | `frontend/app/globals.css` |
| `--text-headline-xl-mobile--font-weight` | `700` | Mobile-title weight | `frontend/app/globals.css` |
| `--text-headline-lg` | `24px` | Section/hero heading | `frontend/app/globals.css` |
| `--text-headline-lg--line-height` | `32px` | Heading line height | `frontend/app/globals.css` |
| `--text-headline-lg--letter-spacing` | `-0.01em` | Heading tracking | `frontend/app/globals.css` |
| `--text-headline-lg--font-weight` | `600` | Heading weight | `frontend/app/globals.css` |
| `--text-headline-md` | `20px` | Card heading | `frontend/app/globals.css` |
| `--text-headline-md--line-height` | `28px` | Card-heading line height | `frontend/app/globals.css` |
| `--text-headline-md--letter-spacing` | `-0.01em` | Card-heading tracking | `frontend/app/globals.css` |
| `--text-headline-md--font-weight` | `600` | Card-heading weight | `frontend/app/globals.css` |
| `--text-metric-val` | `28px` | KPI/metric value | `frontend/app/globals.css` |
| `--text-metric-val--line-height` | `32px` | Metric line height | `frontend/app/globals.css` |
| `--text-metric-val--letter-spacing` | `-0.02em` | Metric tracking | `frontend/app/globals.css` |
| `--text-metric-val--font-weight` | `700` | Metric weight | `frontend/app/globals.css` |
| `--text-body-lg` | `16px` | Large body copy | `frontend/app/globals.css` |
| `--text-body-lg--line-height` | `24px` | Large body line height | `frontend/app/globals.css` |
| `--text-body-lg--font-weight` | `400` | Large body weight | `frontend/app/globals.css` |
| `--text-body-md` | `14px` | Default body copy | `frontend/app/globals.css` |
| `--text-body-md--line-height` | `20px` | Default body line height | `frontend/app/globals.css` |
| `--text-body-md--font-weight` | `400` | Default body weight | `frontend/app/globals.css` |
| `--text-body-sm` | `12px` | Small body copy | `frontend/app/globals.css` |
| `--text-body-sm--line-height` | `16px` | Small body line height | `frontend/app/globals.css` |
| `--text-body-sm--letter-spacing` | `0.01em` | Small body tracking | `frontend/app/globals.css` |
| `--text-body-sm--font-weight` | `400` | Small body weight | `frontend/app/globals.css` |
| `--text-label-lg` | `14px` | Emphasized label | `frontend/app/globals.css` |
| `--text-label-lg--line-height` | `20px` | Label line height | `frontend/app/globals.css` |
| `--text-label-lg--letter-spacing` | `0.01em` | Label tracking | `frontend/app/globals.css` |
| `--text-label-lg--font-weight` | `600` | Label weight | `frontend/app/globals.css` |
| `--text-label-md` | `12px` | Control label | `frontend/app/globals.css` |
| `--text-label-md--line-height` | `16px` | Control-label line height | `frontend/app/globals.css` |
| `--text-label-md--letter-spacing` | `0.02em` | Control-label tracking | `frontend/app/globals.css` |
| `--text-label-md--font-weight` | `500` | Control-label weight | `frontend/app/globals.css` |
| `--text-label-caps` | `11px` | Uppercase eyebrow/label | `frontend/app/globals.css` |
| `--text-label-caps--line-height` | `14px` | Caps-label line height | `frontend/app/globals.css` |
| `--text-label-caps--letter-spacing` | `0.08em` | Caps-label tracking | `frontend/app/globals.css` |
| `--text-label-caps--font-weight` | `700` | Caps-label weight | `frontend/app/globals.css` |

Utility add-ons in `frontend/app/globals.css`: `.label-caps` = 11px / 700 / 14px / 0.08em uppercase; `.tnum` = `font-variant-numeric: tabular-nums`.

## Spacing

| Token | Value | Usage | Source |
| --- | --- | --- | --- |
| `--spacing-space-xs` | `0.25rem` | 4px spacing unit | `frontend/app/globals.css` |
| `--spacing-space-sm` | `0.5rem` | 8px spacing unit | `frontend/app/globals.css` |
| `--spacing-space-md` | `1rem` | 16px spacing unit | `frontend/app/globals.css` |
| `--spacing-space-lg` | `1.5rem` | 24px spacing unit | `frontend/app/globals.css` |
| `--spacing-space-xl` | `2rem` | 32px spacing unit | `frontend/app/globals.css` |
| `--spacing-gutter` | `1.25rem` | Mobile gutter (20px) | `frontend/app/globals.css` |
| `--spacing-gutter-desktop` | `1.5rem` | Desktop gutter (24px) | `frontend/app/globals.css` |

## Radius

No radius custom properties exist in the sources; values below are the Tailwind scale used by the recipes and the explicit CSS declarations.

| Value | Usage | Source |
| --- | --- | --- |
| `1rem` | `.deck-panel`, `.deck-panel-focus` (`border-radius: 1rem`); `loginCard` (`rounded-2xl`) | `frontend/app/globals.css`, `frontend/components/ui/deckStyles.ts` |
| `0.75rem` | `rounded-xl`: `panel`, `kpiTile`, `accountTile`, `calendarPanel`, `habitCard`, `cardRow`, `emptyState` | `frontend/components/ui/deckStyles.ts` |
| `0.5rem` | `rounded-lg`: `primaryCta`, `ghostButton`, `fieldInput`, `filterField`, `segmentedTrack`, `headerAction`, `listRow`, `calendarNavGroup` | `frontend/components/ui/deckStyles.ts` |
| `0.375rem` | `rounded-md`: `kpiIconChip`, `kpiIconChipSignal`, `legendSwatchPending`, `matrixCellPending` | `frontend/components/ui/deckStyles.ts` |
| `0.25rem` | `rounded`: `countPill`, `rowChip`, `legendSwatchDone`, `habitDayCell`, `matrixCell` | `frontend/components/ui/deckStyles.ts` |
| `9999px` | `rounded-full`: streak/filter pills, progress tracks, avatars; `.custom-scrollbar` thumb | `frontend/app/globals.css`, `frontend/components/ui/deckStyles.ts` |

## Shadows

| Recipe | Value | Source |
| --- | --- | --- |
| `.deck-panel-focus` | `box-shadow: 0 8px 32px -4px rgb(0 0 0 / 0.6)` | `frontend/app/globals.css` |
| `.glow-cyan` | `box-shadow: 0 0 16px -2px rgb(56 189 248 / 0.45)` | `frontend/app/globals.css` |
| `.glow-cyan-soft` | `box-shadow: 0 0 20px -3px rgb(56 189 248 / 0.25)` | `frontend/app/globals.css` |
| `.glow-cyan-sm` | `box-shadow: 0 0 15px -3px rgba(56, 189, 248, 0.25)` | `frontend/app/globals.css` |
| `.glow-cyan-btn` | `box-shadow: 0 0 20px -2px rgba(56, 189, 248, 0.4)` | `frontend/app/globals.css` |
| `primaryCta` | `shadow-lg shadow-sky-500/30` + `.glow-cyan-btn` | `frontend/components/ui/deckStyles.ts` |
| `kpiTile` / `panel` | `shadow-sm` | `frontend/components/ui/deckStyles.ts` |
| `calendarCellToday` | `shadow-[0_0_16px_rgba(56,189,248,0.18)]` | `frontend/components/ui/deckStyles.ts` |
| `cardPillActive` | `shadow-[0_0_10px_rgba(56,189,248,0.25)]` | `frontend/components/ui/deckStyles.ts` |
| `weeklyBarFill` | `shadow-[0_0_12px_rgba(56,189,248,0.4)]` | `frontend/components/ui/deckStyles.ts` |
| `achievementIconTile` | `shadow-[0_0_16px_rgba(16,185,129,0.3)]` | `frontend/components/ui/deckStyles.ts` |
| `loginCard` | `shadow-2xl shadow-black/60` | `frontend/components/ui/deckStyles.ts` |

## Motion

### Animate custom properties

| Token | Value | Usage | Source |
| --- | --- | --- | --- |
| `--animate-fade-in` | `fade-in 0.4s ease-out` | Fade-in entrance utility/animation token | `frontend/app/globals.css` |
| `--animate-slide-up` | `slide-up 0.5s ease-out` | Slide-up entrance utility/animation token | `frontend/app/globals.css` |
| `--animate-glow-pulse` | `glow-pulse 2.4s ease-in-out infinite` | Looping glow/status pulse | `frontend/app/globals.css` |

### Keyframes

| Keyframe | Frames | Source |
| --- | --- | --- |
| `fade-in` | `from { opacity: 0 } to { opacity: 1 }` | `frontend/app/globals.css` |
| `slide-up` | `from { transform: translateY(0.5rem); opacity: 0 } to { transform: translateY(0); opacity: 1 }` | `frontend/app/globals.css` |
| `glow-pulse` | `0%, 100% { opacity: 1 } 50% { opacity: 0.55 }` | `frontend/app/globals.css` |

### Transitions and reduced motion

- Recipe transitions found in `frontend/components/ui/deckStyles.ts`: `transition-all`, `transition-colors`, `transition-transform`, `transition-opacity`; login-specific `duration-150 ease-in-out` (`loginField`), `duration-200` (`loginCta`) and press feedback `active:scale-95` / `active:scale-90`.
- No stagger token or custom easing custom property is defined in the sources. Easing curves in tokens: `ease-out` (`fade-in`, `slide-up`), `ease-in-out` (`glow-pulse`).
- Reduced motion in `frontend/app/globals.css`:

```css
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
```

- Base `:focus-visible` in `frontend/app/globals.css`: `outline: 2px solid var(--color-signal); outline-offset: 2px;`

## Component rules

All recipes live in `frontend/components/ui/deckStyles.ts`; class strings below are verbatim excerpts mapped to the tokens above.

### Shell (`frontend/components/layout/AppShell.tsx`, canonical `dashboard-desktop.html`)

- Desktop sidebar: `w-64` (256px) sticky `h-screen`, `border-r border-hair`, `bg-panel`; collapsed rail `md:w-[72px]`; brand block `h-16`, `border-b border-hair`; version badge `rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-sky-400`.
- Nav item: active `border-sky-500/30 bg-sky-500/10 font-medium text-instrument` + `text-sky-300` label + `w-1.5 h-1.5 rounded-full bg-sky-400 shadow-[0_0_8px_#38bdf8]` dot; idle `border-transparent text-slate-400 hover:bg-card hover:text-instrument`.
- Desktop topbar: sticky `h-16`, `border-b border-hair`, `bg-deck/80 backdrop-blur-md`; breadcrumb `Panel › <section>`, mono date pill (`rounded-lg border border-hair bg-panel px-3 py-1.5 font-mono text-xs`).
- Mobile chrome: fixed top bar `h-14` (`bg-deck/80 backdrop-blur-md border-b border-hair`); bottom tab bar `fixed inset-x-0 bottom-0`, `h-16`, `bg-panel/85 backdrop-blur-xl`, 5 items, each `min-h-[44px] min-w-[56px]`, icon 22px + `text-label-caps`; active `text-signal font-semibold`, idle `text-instrument/70`.
- Main workspace padding: `px-4 pb-32 pt-[calc(3.5rem+env(safe-area-inset-top,0px))] md:px-6 md:pb-10 md:pt-6 xl:px-8`; prototype content max width `1600px`.

### Panels and cards

| Recipe | Rule / classes | Source |
| --- | --- | --- |
| `panel` | `bg-card border border-hair rounded-xl p-5 shadow-sm` — standard panel shell | `frontend/components/ui/deckStyles.ts` |
| `kpiTile` | `bg-card border border-hair hover:border-hair-strong p-4 rounded-xl transition-all shadow-sm` | `frontend/components/ui/deckStyles.ts` |
| `sectionHeader` / `sectionTitle` | header row `flex items-center justify-between pb-3 border-b border-hair`; title `text-base font-semibold text-instrument`; subtitle `mt-0.5 text-xs text-muted` | `frontend/components/ui/deckStyles.ts` |
| `listRow` | `flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-lg bg-panel border border-hair hover:border-slate-700 transition-colors` | `frontend/components/ui/deckStyles.ts` |
| `listRowMobile` | `p-3 rounded-lg bg-container flex items-center justify-between gap-2 active:bg-container-high transition-colors` | `frontend/components/ui/deckStyles.ts` |
| `emptyState` | dashed frame `mt-4 p-8 rounded-xl border border-dashed border-hair bg-panel/40`, centered icon ball + title + hint | `frontend/components/ui/deckStyles.ts` |
| `deck-panel` / `.deck-panel-focus` | glass surfaces with `backdrop-filter: blur(16px/24px)`, `border: 1px solid rgb(255 255 255 / 0.06)`, `border-radius: 1rem`; focus adds the deep shadow | `frontend/app/globals.css` |

### Buttons and links

| Recipe | Rule / classes | Source |
| --- | --- | --- |
| `primaryCta` | `flex items-center gap-2 px-3.5 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold transition-all glow-cyan-btn shadow-lg shadow-sky-500/30` | `frontend/components/ui/deckStyles.ts` |
| `ghostButton` | `relative flex min-h-11 items-center gap-2 px-3 py-1.5 rounded-lg bg-panel hover:bg-card border border-hair text-xs font-medium text-slate-300 transition-colors` | `frontend/components/ui/deckStyles.ts` |
| `headerAction` / `headerActionSignal` | min-h-11 rounded-lg border border-hair bg-card (or `border-sky-500/40 bg-sky-500/15 text-sky-300 glow-cyan-sm`); `focus-visible:ring-2 focus-visible:ring-signal` | `frontend/components/ui/deckStyles.ts` |
| `signalAction` | min-h-11 `rounded-lg border border-sky-500/40 bg-sky-500/15 px-3.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 glow-cyan-sm`; disabled `opacity-50` | `frontend/components/ui/deckStyles.ts` |
| `dangerAction` | min-h-11 rounded-lg border border-hair bg-card text-muted; hover `border-alert/60 text-alert-soft` | `frontend/components/ui/deckStyles.ts` |
| `cardFooterLink` | `inline-flex min-h-11 items-center gap-1.5 text-xs font-semibold text-sky-400 hover:text-sky-300 transition-colors group` | `frontend/components/ui/deckStyles.ts` |
| `heroCta` | min-h-11 rounded-xl gradient `from-[#38BDF8] to-[#4F7CFF]`, `font-display text-sm font-semibold text-slate-950`, glow shadow, `active:scale-95` | `frontend/components/ui/deckStyles.ts` |
| Touch/focus rule | Primary controls keep `min-h-11` / 44px targets where they are real controls; visible focus uses the global 2px signal outline or `focus-visible:ring-2 focus-visible:ring-signal`. | `frontend/app/globals.css`, `frontend/components/ui/deckStyles.ts` |

### Inputs and filters

| Recipe | Rule / classes | Source |
| --- | --- | --- |
| `fieldInput` | `min-h-11 w-full rounded-lg border border-hair bg-deck px-3 text-sm text-instrument transition-colors placeholder:text-slate-500 focus:border-signal focus:outline-none focus:ring-2 focus:ring-signal/30` | `frontend/components/ui/deckStyles.ts` |
| `filterField` | `mt-1 min-h-11 w-full cursor-pointer appearance-none rounded-lg border border-hair bg-card px-3 py-2 text-xs text-instrument focus:border-signal focus:ring-2 focus:ring-signal/30` | `frontend/components/ui/deckStyles.ts` |
| `fieldLabel` | `text-[11px] font-bold uppercase tracking-wider text-faint` | `frontend/components/ui/deckStyles.ts` |
| `filterTray` / `filterLabel` | `grid gap-2.5 rounded-xl border border-hair bg-deck/60 p-2.5`; label `text-[11px] font-bold uppercase tracking-wider text-faint` | `frontend/components/ui/deckStyles.ts` |
| `filterTabActive` / `filterTabIdle` | active `min-h-11 rounded-full bg-sky-500 px-3.5 text-xs font-semibold text-slate-950 shadow-[0_0_12px_rgba(56,189,248,0.3)]`; idle `rounded-full border border-hair bg-card text-slate-400` | `frontend/components/ui/deckStyles.ts` |
| `segmentedTrack` / `segmentedActive` / `segmentedInactive` | track `bg-panel border border-hair p-1 rounded-lg`; active `bg-sky-500/15 text-sky-400 border border-sky-500/30`; inactive `text-slate-400 hover:text-slate-200` | `frontend/components/ui/deckStyles.ts` |

### Pills, badges and KPI values

| Recipe | Rule / classes | Source |
| --- | --- | --- |
| `signalPill` | `inline-flex items-center rounded-full border border-sky-500/30 bg-sky-500/15 px-2.5 py-0.5 font-mono text-[11px] font-bold uppercase tracking-[0.08em] text-sky-300` | `frontend/components/ui/deckStyles.ts` |
| `countPill` | `text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-400` | `frontend/components/ui/deckStyles.ts` |
| `kpiChipAlert` / `kpiChipNeutral` | alert `rounded-full bg-alert/15 px-2 py-0.5 font-mono text-[11px] font-bold uppercase tracking-[0.08em] text-alert-soft`; neutral `bg-card-hover text-muted` | `frontend/components/ui/deckStyles.ts` |
| `streakPill` + variants | base `flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-xs`; cold `bg-slate-800/80 text-slate-400 border-slate-700/60`; warm `bg-amber-500/10 text-amber-300 border-amber-500/30`; hot `bg-sky-500/10 text-sky-300 border-sky-500/30` | `frontend/components/ui/deckStyles.ts` |
| `kpiLabelRow` / `monoMicroLabel` | `text-xs text-muted mb-2 font-mono uppercase tracking-wider` with icon chip `p-1.5 rounded-md bg-slate-800 text-slate-400` or signal `bg-sky-500/10 text-sky-400 border border-sky-500/20` | `frontend/components/ui/deckStyles.ts` |
| `kpiValue` / `kpiValueSignal` / `kpiValueFlow` | `text-xl font-bold font-mono tracking-tight text-instrument sm:text-2xl`; accent values `text-sky-400` / `text-flow-soft` | `frontend/components/ui/deckStyles.ts` |
| `kpiFooter` / `kpiFooterFlow` | `mt-2 text-[11px] text-slate-500 flex items-center gap-1.5`; positive `text-emerald-400/90` | `frontend/components/ui/deckStyles.ts` |
| `todayChip` / `weeklyAveragePill` | mono uppercase signal pill `rounded-full bg-sky-500/15 px-2.5 py-1 font-mono text-[11px] font-bold tracking-[0.08em] text-sky-300` | `frontend/components/ui/deckStyles.ts` |

## Self-check (for artboards)

Artboards in `design/exercise-module/` and `design/system.html` were checked against this file:

- Colors: use only the custom-property values above (with alpha mixes derived from those tokens for tinted surfaces).
- Fonts: only `--font-display`, `--font-body`, and `--font-mono` stacks (system fallbacks inline; no remote fonts).
- Rules: semantic landmarks, `lang="es"`, visible `:focus-visible`, WCAG AA text contrast, `prefers-reduced-motion` guard, honest 44px touch targets on controls, no external URLs.
