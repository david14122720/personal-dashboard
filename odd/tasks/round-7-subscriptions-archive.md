# Round 7 — remove the subscriptions UI, archive deleted categories

Owner asked to drop every subscription surface from the frontend while keeping the
database rows, and to make a category delete preserve the category of every row
that already referenced it.

## Specs

S1 — The subscriptions entity disappears from every visible surface of the app (Finanzas KPI card, subscription list and its quick link, Dashboard KPI card and widget, the dashboard subtitle, Ajustes section, the avisos bell, and the Reportes finance block; «Próximos pagos» keeps only events). Owner: «quiero que quietes las suscripciones de este panel amigo vale y de este tambien por favor tambien aqui eliminar las suscipcions totalmente porque solo ocupan espacio en el dashboard, ya no lo nesecito ya que simplemente lo puse en la categoria suscripciones vale». Scope answer: «Todo lo visible (recomendado)».

S2 — Nothing already stored is deleted or rewritten: the existing `subscriptions` rows and the backend `/subscriptions` endpoints stay as they are, so balances do not move. Owner: «recuerda no borrarlas de la base de datos las que ya estaban para que no se descuadre mi saldo vale».

S3 — Deleting a category never strips the category from a saved row: the category is archived (hidden from pickers), and every historical view — movement list, category pie, per-period charts, consolidated totals — keeps showing the row under that category's name. Owner: «quiero que una vez guardado no se le quite la categoria a la que pertencio porque cuando quira ver los gastos de otro mes u otro año y si el gasto ya no tiene esa categoria que se borro hace un dia no los podre ver amigo solucina eso».

## Tasks

T1 (S3) — Backend categories: `DELETE /categories/{id}` archives the owned category instead of hard-deleting; creating a category whose only same-name row is archived revives that row instead of failing 409; `GET /categories` accepts `?include_archived=true` (default keeps excluding archived) and `shape=brief` carries `is_archived`. Update backend tests and the finance-movements spec lines that describe ON DELETE SET NULL. Route: inline. Commit:
T2 (S3) — Frontend history lookups (movement history names, movements snapshot, expense/income pie, cycle chips) read categories including archived; pickers and settings keep reading active only. Route: inline. Commit:
T3 (S1, S2) — Remove the subscriptions UI from Finanzas and Ajustes (KPI tile, deck card, quick link, SubscriptionForms, SubscriptionsSection, unused API helpers/types/tests). Route: inline. Commit:
T4 (S1, S2) — Remove the subscriptions UI from Dashboard, avisos, Reportes and widgets (KPI, UpcomingSubs, UpcomingPayments subscription half, notification gating, reports finance tile, transforms, i18n, e2e). Route: inline. Commit:
T5 — Full matrix, independent verification where a high-risk item is named, delivery to main and owner report. Route: inline. Commit:

## Log

- L1 (owner original request, verbatim): «vale vamos hacer un cambio hoy vale [Image#1] quiero que quietes las suscripciones de este panel amigo vale y de este [Image#2] tambien por favor tambien aqui [Image#3] eliminar las suscipcions totalmente porque solo ocupan espacio en el dashboard, ya no lo nesecito ya que simplemente lo puse en la categoria suscripciones vale, recuerda no borrarlas de la base de datos las que ya estaban para que no se descuadre mi saldo vale y quiero que verifies otra cosa que cada ves que se borra una categoria no se borre del historial ni de nada de lo que ya estaba porque sino se puede descuadrar todo lo del año vale, si tienes dudas puedes hacerme preguntas antes de tocar nada vale dale».
- L2 (owner answers to the pre-change questions, verbatim): Q1 scope → «Todo lo visible (recomendado)»; Q2 category delete → «exacto y que ya no tenga esa categoria es lo que lo quita del consoliado amigo y descuadra el total y el historial, quiero que una vez guardado no se le quite la categoria a la que pertencio porque cuando quira ver los gastos de otro mes u otro año y si el gasto ya no tiene esa categoria que se borro hace un dia no los podre ver amigo solucina eso».
- L3 (map evidence): subscriptions surfaces — FinanceScreens.tsx, FinanceKpis.tsx, SubscriptionForms.tsx, DashboardHome.tsx, DashboardKpis.tsx, UpcomingSubs.tsx, UpcomingPayments.tsx, GeneralSettings.tsx, SubscriptionsSection.tsx, useNotifications.ts, NotificationList.tsx, ReportsScreens.tsx, transforms.ts, lib/api/finance.ts, lib/api/dashboard.ts, lib/finance/finance.ts, i18n es.ts, e2e specs. Category references — every FK to categories is ON DELETE SET NULL; no backend query INNER JOINs categories; `categories` already has `is_archived` and `UNIQUE(user_id, kind, name)` is total (archived names occupy the namespace); `GET /categories` filters `NOT is_archived`; movements carry only `category_id` and the frontend resolves names from the category list (unknown ids fall back to UUID / are dropped from pie slices). Backend `/subscriptions` routes stay untouched; no schema migration needed.
