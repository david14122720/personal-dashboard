# Round 8 — savings accounts, Total and Saldo disponible

Owner wants to mark accounts as savings in Ajustes (red, optional, several allowed)
and bring back the removed Suscripciones spot in Dashboard and Finanzas as two
figures: «Total» (everything, savings included) and «Saldo disponible» (everything
minus the savings accounts).

## Specs

S1 — In Ajustes' accounts section (create/delete accounts) the owner can choose which accounts are savings accounts; several may be marked (answer: «Varias cuentas de ahorros»), and the choice is voluntary: with no savings account marked nothing changes and everything stays as now. Owner: «quiero que en el apartado de ajustes el que me permite añadir o borrar cuentas tambien me pueda hacer elejir que cuanta quiero que sea de ahorros» + «tambien que esa eleccion sea voluntaria si no hay una cuenta de ahorros no pase nada y todo este como ahora».

S2 — A savings account is shown in red so it stands out, in Ajustes and in the Finanzas account cards. Owner: «y esa se ponga de color rojo para que resalte por favor»; placement answer: «Ajustes y tarjetas de Finanzas (recomendado)».

S3 — Where Suscripciones was removed in Dashboard and Finanzas, the KPI row now shows «Total» and «Saldo disponible»: Total includes everything including the savings accounts; Saldo disponible shows what the owner has minus the savings accounts. Owner: «quiero que la parte que quitaste de suscripciones en el dashboar y en finanzas ahora me salga como total y saldo disponible, en el total si salga todo junto con lo que tengo de la cuenta de ahorros y otra de saldo disponible que solo me muestre lo que tengo pero menos lo de esa cuenta seleccionada como cuenta de ahorros»; layout answer: ««Total» + «Saldo disponible» (recomendado)» (the current total tile is renamed «Total» and the new tile is added; both screens keep four tiles).

## Tasks

T1 (S1) — Backend preferences: `GET /api/me` exposes `preferences.savings_account_ids` (stored in `user_preferences.extra` JSONB, no schema migration); `PATCH /api/me/preferences` accepts the optional `savings_account_ids` array, validates every id is a UUID of an account owned by the caller (422 otherwise, nothing written), dedupes, accepts `[]` to clear and omission to preserve; tests. Route: worker. Commit:
T2 (S1, S2) — Frontend data: `PreferencesWire.savings_account_ids`, patch helper, `toAccountCards` savings flag, `toAvailableBalance`; Ajustes `BankAccountsSection` per-account savings toggle (aria-pressed), red row/badge, cleans deleted ids; tests. Route: worker. Commit:
T3 (S2, S3) — Frontend KPIs and cards: Dashboard and Finanzas show «Total» (renamed current total tile) and «Saldo disponible» (total minus savings, same-currency rule) in a 4-tile grid; Finanzas account tiles highlight savings in red; i18n keys; tests. Route: worker. Commit:
T4 — Full matrix, independent verification where required, delivery to main and owner report. Route: inline. Commit:

## Log

- L1 (owner original request, verbatim): «vale amigo pero antes vamos hacer otra cosa; quiero que en el apartado de ajustes el que me permite añadir o borrar cuentas tambien me pueda hacer elejir que cuanta quiero que sea de ahorros y esa se ponga de color rojo para que resalte por favor y el saldo de esa cuenta que yo elija como de ahorros ese saldo no salga en disponible, y quiero que la parte que quitaste de suscripciones en el dashboar y en finanzas ahora me salga como total y saldo disponible, en el total si salga todo junto con lo que tengo de la cuenta de ahorros y otra de saldo disponible que solo me muestre lo que tengo pero menos lo de esa cuenta seleccionada como cuenta de ahorros, tambien que esa eleccion sea voluntaria si no hay una cuenta de ahorros no pase nada y todo este como ahora» + «si tienes dudas preguntame ahora vale sino sigue».
- L2 (owner answers to the pre-change questions, verbatim): savings count → «Varias cuentas de ahorros»; red placement → «Ajustes y tarjetas de Finanzas (recomendado)»; KPI layout → ««Total» + «Saldo disponible» (recomendado)».
- L3 (design decision). Savings selection is user preference, not an account column: `user_preferences.extra` is an existing JSONB extension point, so no schema migration is needed (production DB untouched). `GET /me` returns `preferences.savings_account_ids`; `PATCH /me/preferences` validates ownership of every id. The frontend derives `isSavings` from preferences intersected with the active accounts list, so stale ids (e.g. after a delete) never paint anything, and account deletion removes the id. Both KPIs keep the existing same-currency rule: Total and Saldo disponible sum only accounts in the user currency; a foreign-currency savings account is excluded from Total already, so it does not alter Saldo disponible.
