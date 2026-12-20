# free-exercise-db vendored catalog provenance

- **Dataset**: [yuhonas/free-exercise-db](https://github.com/yuhonas/free-exercise-db)
- **Pinned commit SHA**: `d050df22ecb2f202e73363c6d0059d8a478de055`
  (commit date `2026-12-19T22:32:14Z`, `Remove duplicate barbell step-up muscle (#51)`; pinned, never `main`)
- **Source file**: <https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050df22ecb2f202e73363c6d0059d8a478de055/dist/exercises.json>
- **Vendored file**: `exercises.json` (byte-identical upstream JSON, 887 exercises, 1,017,869 bytes)
- **Vendored file SHA-256**: `b805568ce29825b92e7e4c4561e9d17da0c17233b7fa6774caae9d89fcfd036d`
- **Data license**: [The Unlicense](http://unlicense.org/) — public domain. The upstream
  `LICENSE` text is vendored beside this note as `LICENSE`.
  Data adapted from <https://github.com/wrkout/exercises.json>.
- **Spanish translation seed**: `exercises.es.json` (793,912 bytes, SHA-256
  `819efaf2a86ba7e2a6f4914f51342ffe3867b5e5e307ae4645a440a5fa8088b2`)
  contains Spanish (es-AR, voseo) renderings of all 887 catalog names and
  3,780 instruction steps. It is an LLM-assisted translation of the Unlicense
  English data, validated for schema, exact exercise ids and step-for-step
  parity, and is **not** upstream-official. `Iron_Cross` and `Side_Jackknife`
  have zero steps because the English source has zero; blank source steps were
  dropped by normal catalog normalization (`Barbell_Squat_To_A_Bench` 7 steps,
  `Clean` 5 steps). Import applies translations only where `name_es` or
  `instructions_es` is NULL (`COALESCE`), so owner/RepDB translations always
  win. See `docs/exercise-credits.md`.
- **Images**: NOT vendored and NOT relicensed here. Upstream warns the images
  come from another project and must not be assumed public domain. The importer
  stores only remote URLs pinned to the commit above under
  `https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050df22ecb2f202e73363c6d0059d8a478de055/exercises/<upstream-path>`
  (for example `3_4_Sit-Up/0.jpg`). The UI must tolerate missing images.

## Real upstream values inspected (at the pinned commit)

Counts are over the 887 exercises in `exercises.json`.

- **equipment (12)**: `bands`, `barbell`, `body only`, `cable`, `dumbbell`,
  `e-z curl bar`, `exercise ball`, `foam roll`, `kettlebells`, `machine`,
  `medicine ball`, `other`
- **level (3)**: `beginner`, `intermediate`, `expert`
- **category (7)**: `cardio`, `olympic weightlifting`, `plyometrics`,
  `powerlifting`, `strength`, `stretching`, `strongman`
- **force (3)**: `pull`, `push`, `static`
- **mechanic (2)**: `compound`, `isolation`
- **muscles (17)**: `abdominals`, `abductors`, `adductors`, `biceps`,
  `calves`, `chest`, `forearms`, `glutes`, `hamstrings`, `lats`,
  `lower back`, `middle back`, `neck`, `quadriceps`, `shoulders`, `traps`,
  `triceps`
- **images**: 873 exercises have 2 images (`<id>/0.jpg`, `<id>/1.jpg`);
  14 have none (`images: []`).
- **instructions**: 2 exercises have an empty `instructions` array
  (`Iron_Cross`, `Side_Jackknife`); 2 have one blank entry inside the array
  (`Barbell_Squat_To_A_Bench`, `Clean`) which the importer trims away.

## Import and normalization rules

Run the idempotent importer (requires `DATABASE_URL` and an applied schema):

```sh
DATABASE_URL=postgres://... scripts/import-exercise-catalog.sh
```

The importer (`backend/src/bin/import_exercise_catalog.rs`) upserts by `id`
with `source = 'free-exercise-db'` and `user_id = NULL`:

- `id` is trimmed and preserved as the upstream opaque identifier.
- `name` is trimmed/collapsed; text is preserved in English.
- `force`, `level`, `mechanic`, `category` are trimmed + lowercased; empty or
  null becomes `NULL`.
- `equipment` is normalized to a lowercase token array. Upstream `body only`
  (no equipment needed) maps to the empty array `[]`; every other value maps
  to a one-element array such as `['dumbbell']`. That makes home-only a
  query-time subset check against `exercise_profile.equipment` and naturally
  includes no-equipment exercises (`c.equipment <@ profile.equipment`).
- `primaryMuscles` / `secondaryMuscles` are trimmed, lowercased, de-duplicated
  and stripped of empty entries.
- `instructions` are trimmed and blank entries dropped; order preserved.
- `images` relative paths are converted to the pinned remote raw GitHub URLs
  above. No image bytes are stored in this repository.
- Re-running the import updates dataset fields by id without duplicating rows
  and preserves existing `name_es`, `instructions_es` and `active` values set by
  the owner/agent. The bundled `exercises.es.json` seed (or `--translations
  <path>`) fills only NULL `name_es`/`instructions_es` via `COALESCE`, so an
  explicit translation/RepDB value is never overwritten. It never touches
  `custom` rows; an id collision with a non-dataset row fails the transaction
  instead of overwriting it.

Credit: exercise data from **yuhonas/free-exercise-db** (The Unlicense),
adapted from **wrkout/exercises.json**.
