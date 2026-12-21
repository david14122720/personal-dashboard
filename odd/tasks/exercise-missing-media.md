# Exercise media and Spanish descriptions for custom/catalog gaps

Branch `fix/exercise-missing-media` from `757ad15` (main). Audit/fix missing exercise images and Spanish descriptions for owner custom items and catalog gaps.

## Specs

- **S1** — «hay algunos ejerciciso que no tienen imagen ni descripccion en español investiga porque y corrigelo»
- **S2** — «y mira si otros tienen el mismo problema»

## Tasks

- **T1** (S1-S2) Diagnose root cause and audit catalog/custom data. Route: inline/explorer. Commit: pending.
- **T2** (S2) Recover catalog media where pinned allowed sources have matches (enrichment aliases/tests), fill the two empty Spanish instruction sets in the seed with importer support/tests. Route: worker. Commit: pending.
- **T3** (S1) Fix owner's custom workout items by promoting exact custom catalog exercises with Spanish instructions and allowed reference media and linking items. Route: inline production data. Commit: pending (evidence only; data in DB).
- **T4** (S1-S2) Docs/OpenSpec updates, full verification, production refresh, independent verification if high-risk data change, delivery CI, final report. Route: inline/worker. Commit: pending.

## Log

### L1 — User request (verbatim)

si genial funciona pero amigo mira hay algunos ejerciciso que no tienen imagen ni descripccion en español investiga porque y corrigelo y mira si otros tienen el mismo problema [Image#2]

### L2 — Diagnosis (before source writes)

- Production owner routine `Tirón espalda y biceps (suave) — 20 min` (source `agent`, done) has 2 of 24 workout items stored with `custom_name` and `exercise_id=NULL`: "Lat Pulldown con banda anclada arriba" (pos 3) and "Curl de biceps con banda" (pos 4). All other 22 items reference catalog ids. UI resolves media/instructions only via `useExerciseCatalogDetail(item.exercise_id)`: with NULL it never requests catalog detail, renders an inert thumbnail placeholder, and omits the instructions block. That is the exact cause of the screenshot.
- Catalog audit (production 887 active `free-exercise-db` rows; 0 custom/0 user media rows): all 887 have non-empty `name_es`; 885 have non-empty `instructions_es`; 2 (`Iron_Cross`, `Side_Jackknife`) have 0 English and 0 Spanish steps upstream; 11 active rows have zero `exercise_media`: Aqua_Jogging, Fan_Bike, Kettlebell_Halo_With_Overhead_Extension, Kettlebell_Overhead_Triceps_Extension, Kickboard_Swimming, Rowing_On_Water, Shadow_Boxing, Swimming_Backstroke, Swimming_Breaststroke, Swimming_Butterfly, Swimming_Freestyle.
- Pinned RepDB (`240f802…`) / exercemus (`8286156…`) fetched read-only to /tmp and audited: RepDB has `air-bike` ("Bicicleta de Aire", equipment `air_bike`, images) = Fan Bike synonym and `kettlebell-overhead-tricep-extension` (kettlebell, images) matching `Kettlebell_Overhead_Triceps_Extension` semantically; enrichment misses them because `air_bike` is not aliased to `machine`/name "fan bike"≠"air bike" and token `tricep`≠`triceps`. Remaining 9 missing-media exercises (swimming strokes, aqua jogging, kickboard, rowing on water, shadow boxing, kettlebell halo with overhead extension) have no matching record in either pinned allowed source; no media will be invented from forbidden sources.
- Custom exercises created via catalog API (`source='custom'`, owner-scoped) do support `name_es`/`instructions_es` and `exercise_media` manual rows, but bare workout `custom_name` items do not create/link a catalog row (RoutineEditModal / MCP accept `custom_name` directly). Legacy catalog `images[]` is also never displayed because the API always serializes `media: []` and UI chooses media whenever defined.
- Fix plan: (a) enrichment aliases recover Fan_Bike and Kettlebell_Overhead_Triceps_Extension -> 878/887 with media, remaining 9 documented; (b) author Spanish instructions for Iron_Cross and Side_Jackknife in the translation seed and let the importer fill empty `instructions_es` arrays for those explicitly allowlisted upstream-empty rows while preserving non-empty owner translations; (c) promote the owner's two custom items to exact owner custom catalog exercises with Spanish instructions + closest allowed reference media and link `workout_items.exercise_id`, clearing `custom_name`; (d) update docs/spec/tests, refresh production, report residual 9 without licensed media and bare-custom_name behavior.
