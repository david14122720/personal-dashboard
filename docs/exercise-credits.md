# Exercise Catalog and Media Credits and Licenses

Attribution and license summary for the exercise catalog, body/translation
enrichment and visual media used by the Exercise module. Technical details,
normalized values and exact upstream checksums for the base catalog live in
[`backend/data/free-exercise-db/PROVENANCE.md`](../backend/data/free-exercise-db/PROVENANCE.md).
The module overview is [`exercise-module.md`](exercise-module.md); the agent
guide is [`exercise-coach.md`](exercise-coach.md).

## Source summary

| Source | What is used | License / terms | How it is stored |
| --- | --- | --- | --- |
| [yuhonas/free-exercise-db](https://github.com/yuhonas/free-exercise-db) | 887-exercise English catalog, equipment/muscles/levels/forces, bundled 887-entry / 3,788-step Spanish seed and remote pose images | Data: The Unlicense (public domain), adapted from `wrkout/exercises.json`. Images: upstream third-party rights are unclear; **personal use only, no redistribution** | Catalog JSON is vendored (`backend/data/free-exercise-db/exercises.json`); committed Spanish seed (`backend/data/free-exercise-db/exercises.es.json`); images are remote URLs only |
| [RepDB free tier](https://github.com/sergei-argutin/exercise-dataset) (`repdb.co`) | Start/peak WebP illustrations (512 px), Spanish names/instructions, MET metadata | **RepDB Free Tier License v1.0**: in-app use with visible attribution required; **no dataset redistribution**; **no AI derivation/training use** | Remote pinned URLs and matched Spanish fields only; dataset is never vendored |
| [exercemus/exercises](https://github.com/exercemus/exercises) (`minified` branch) | `minified-exercises.json`: embeddable YouTube videos, images and per-exercise license/author metadata (from wger and exercises.json) | Repository MIT plus **per-exercise licenses**, including **CC BY-SA** works that require attribution and author credit | Remote URLs only with stored `license` and `attribution_text`; dataset is never vendored |
| Manual media | YouTube, image, GIF or video URLs attached by the owner through the UI or MCP | Must be the user's own or a free license; the user states license/attribution when applicable | URL strings only (`source='manual'`); files are never copied |
| Forbidden sources | None | — | Never consulted or imported |

## free-exercise-db (base catalog + base images)

- **Source**: [yuhonas/free-exercise-db](https://github.com/yuhonas/free-exercise-db)
- **Pinned version**: commit `d050df22ecb2f202e73363c6d0059d8a478de055`
  (never `main`; commit date `2026-12-19T22:32:14Z`).
- **Vendored data**: [`backend/data/free-exercise-db/exercises.json`](../backend/data/free-exercise-db/exercises.json),
  byte-identical upstream JSON with **887 exercises**
  (SHA-256 `b805568ce29825b92e7e4c4561e9d17da0c17233b7fa6774caae9d89fcfd036d`).
- **Fields used**: `id`, `name`, `force`, `level`, `mechanic`, `equipment`,
  `primaryMuscles`, `secondaryMuscles`, `instructions`, `category`, `images`.
- **Importer**: [`backend/src/bin/import_exercise_catalog.rs`](../backend/src/bin/import_exercise_catalog.rs)
  via [`scripts/import-exercise-catalog.sh`](../scripts/import-exercise-catalog.sh),
  storing rows with `source = 'free-exercise-db'` and `user_id = NULL`.
- **Bundled Spanish seed**:
  [`backend/data/free-exercise-db/exercises.es.json`](../backend/data/free-exercise-db/exercises.es.json)
  (committed, not part of the pinned upstream file; 795,428 bytes,
  SHA-256 `82cfde1aab27d152002c393f492f94b0c05c5f6a57ddd333c4c17d5fa56c6102`)
  contains **887 names** and **3,788 Spanish instruction steps** with es-AR
  `name_es` and `instructions_es`. It is a generated Spanish rendering of the
  Unlicense data (LLM-assisted, schema/step-parity validated, **not upstream
  official**; no forbidden sources). `Iron_Cross` and `Side_Jackknife` carry
  **4 authored supplemental Spanish steps each** (original content, not
  upstream-official) because the upstream English instructions are empty; only
  those two explicit IDs bypass step-for-step parity, while every other
  exercise keeps exact parity with the normalized English instructions. Blank
  English steps are trimmed by catalog normalization. The importer validates
  all 887 IDs, non-empty names, no duplicates/unknown IDs, exact step parity
  outside the two explicit supplemental IDs and non-empty Spanish steps for
  those two; `--translations <path>` overrides the seed path (default
  `exercises.es.json`). `import_exercise_catalog` fills `name_es` only when
  `NULL` (`COALESCE`) and `instructions_es` when `NULL` or an empty array
  (`CASE WHEN instructions_es IS NULL OR cardinality(instructions_es) = 0`),
  so non-empty owner/RepDB translations always win and repeated imports stay
  idempotent.
- **Data license**: the dataset data is released under **The Unlicense**
  (public domain dedication); the upstream license text is vendored verbatim at
  [`backend/data/free-exercise-db/LICENSE`](../backend/data/free-exercise-db/LICENSE).
  The upstream dataset is **adapted from**
  [wrkout/exercises.json](https://github.com/wrkout/exercises.json); keep that
  attribution when crediting the data.
- **Images are not covered by the dataset license**: upstream explicitly warns
  that the exercise images come from another project and **must not be assumed
  to be public domain**. They are **not relicensed** by this repository and are
  **never copied or vendored** here — only remote URLs pinned to the upstream
  commit under
  `https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050df22ecb2f202e73363c6d0059d8a478de055/exercises/<upstream-path>`
  (for example `3_4_Sit-Up/0.jpg`) are stored. **Treat them as personal use
  only; do not redistribute the image files.** In `exercise_media`, the image
  rows store the Spanish constants
  `license = "Unlicense (datos); licencia de imágenes poco clara — solo uso personal, no redistribuir"`
  and
  `attribution_text = "Imágenes de yuhonas/free-exercise-db @ d050df22ecb2f202e73363c6d0059d8a478de055; derechos de imagen del upstream poco claros — solo uso personal, sin redistribución"`.
- **Counts**: 873 of the 887 exercises have 2 upstream images (1,746 global
  image rows after enrichment) and 14 have none upstream.
- **Spanish fields and precedence**: a fresh catalog import applies the
  bundled Spanish seed so all 887 dataset rows display Spanish; the UI
  prefers `name_es`/`instructions_es` and falls back to English only when
  Spanish is missing (for example a custom exercise without Spanish). The
  catalog importer fills `name_es` only when `NULL` and `instructions_es` when
  `NULL` or empty, preserving non-empty owner/RepDB translations; the media
  importer fills matched RepDB Spanish fields with `NULL`-only `COALESCE`.
  Run the catalog import before the media import (catalog import is
  idempotent) so empty instruction arrays receive the seed while non-empty
  owner/RepDB/seed translations are preserved. Per-user custom catalog
  exercises (`source = 'custom'`) support `name_es`/`instructions_es` and
  caller-owned manual `exercise_media` rows and are preserved by dataset
  imports.

## RepDB free tier (illustrations + Spanish instructions)

- **Source repository**: [sergei-argutin/exercise-dataset](https://github.com/sergei-argutin/exercise-dataset)
  (`https://repdb.co`).
- **Pinned version**: commit `240f80216db18050f19d9cd8402ca126476d2b96`.
- **License**: **RepDB Free Tier License v1.0** (upstream `LICENSE-DATA.md`
  and `ATTRIBUTION.md`).
- **Required visible attribution** (verbatim, stored in every RepDB media row):
  > Exercise data by RepDB (repdb.co)
- **Terms to respect**: use is permitted inside applications with visible
  attribution; the dataset must **not be redistributed as a dataset**, and it
  must not be used for **AI derivation/training** (no dataset/model derivation).
  The enrichment pipeline therefore stores only remote URLs pinned to the
  upstream commit and matched Spanish fields; it never vendors, copies or
  redistributes the RepDB dataset or images.
- **Fields used**: start/peak WebP 512 px illustration URLs, Spanish exercise
  name and instruction steps, and MET metadata when matched.
- **Matching rule**: only conservative `exact` or `high` matches are imported;
  ambiguous candidates are skipped rather than guessed.
- **Observed enrichment output** (27 migrations and 887 catalog rows):
  **1,960 global media rows** across
  all sources — 1,746 free-exercise-db images, 200 RepDB images and 14
  exercemus YouTube rows — with **878/887 exercises covered**, home-eligible
  **327/328**, confidence `exact = 1,926` / `high = 34`. The two RepDB matches
  recovered by conservative match-only aliases are exactly `Fan_Bike` → RepDB
  `air-bike` (1 image) and `Kettlebell_Overhead_Triceps_Extension` → RepDB
  `kettlebell-overhead-tricep-extension` (2 images), enabled by the **Fan
  Bike/Air Bike** name alias, the token **tricep/triceps** alias and the
  **air_bike → machine** equipment alias. Nine dataset exercises have no
  allowed media: `Aqua_Jogging`, `Kettlebell_Halo_With_Overhead_Extension`,
  `Kickboard_Swimming`, `Rowing_On_Water`, `Shadow_Boxing`,
  `Swimming_Backstroke`, `Swimming_Breaststroke`, `Swimming_Butterfly` and
  `Swimming_Freestyle`; they have no matching record in the pinned
  RepDB/exercemus sources and are not filled from forbidden sources. For
  example `Jumping_Jacks` (which has no free-exercise-db images) matched RepDB
  as `high` and received `name_es = "Saltos de Tijera"`, 5 Spanish instruction
  steps and 2 RepDB WebP media rows (start/peak); the seed now fills all 887
  dataset rows on catalog import while `COALESCE` and empty-array fill preserve
  prior non-empty RepDB/owner values. RepDB rows are never vendored.

## exercemus/exercises (videos and per-exercise licenses)

- **Source repository**: [exercemus/exercises](https://github.com/exercemus/exercises),
  branch `minified`, file `minified-exercises.json`.
- **Pinned version**: commit `8286156245c1ad0536e17e74e04d89036ab83876`.
- **License**: the repository is **MIT**, but each exercise carries its own
  license and author metadata (sourced from wger.de/exercises.json and
  exercises.json). Several entries are **CC BY-SA** and require attribution and
  author credit. Attribution always includes the source
  (`exercemus/exercises @ 8286156245c1ad0536e17e74e04d89036ab83876`) and the
  per-exercise author/license when present; when an entry has no per-exercise
  license metadata the fallback is `MIT (exercemus/exercises) + términos de la
  fuente original`. Visible strings stored on media rows are Spanish:
  `Video de <author>; Licencia: <label>[ — <url>]; Fuente: exercemus/exercises @ 8286156245c1ad0536e17e74e04d89036ab83876`
  (author segment omitted when absent); the `license` field stores the license
  label plus URL when present, or the fallback. With no per-exercise license
  metadata the attribution is `Sin metadatos de licencia por ejercicio; aplica la licencia MIT de exercemus/exercises y los términos de la fuente original`
  followed by
  `; Fuente: exercemus/exercises @ 8286156245c1ad0536e17e74e04d89036ab83876`.
- **Fields used**: embeddable YouTube video URLs (normalized to
  `https://www.youtube-nocookie.com/embed/<id>`), images when present, and
  per-exercise license/author metadata. The JSON dataset and media files are
  fetched at runtime from the pinned commit and are **not vendored**.
- **Matching/coverage**: matching is conservative (normalized name + equipment
  compatibility + primary-muscle overlap; ambiguous entries skipped). In the
  verification run, 14 of the 24 usable exercemus videos matched
  free-exercise-db exercises and became 14 global YouTube media rows.
- **Spanish fields**: the UI prefers `name_es`/`instructions_es` and falls back
  to English only when missing (for example custom exercises). The bundled
  catalog seed supplies Spanish for all 887 dataset rows on a fresh import;
  RepDB enrichment still fills matched Spanish fields with `COALESCE`, and
  every importer preserves existing owner/RepDB/seed translations.

## Manual media

- The owner (directly in the UI or through Hermes/MCP with
  `set_exercise_media` / `remove_exercise_media`) can attach YouTube, image,
  GIF or video URLs.
- Only `https://` URLs on the exact allowed host list are accepted
  (`youtube.com`, `www.youtube.com`, `m.youtube.com`, `youtu.be`,
  `youtube-nocookie.com`, `www.youtube-nocookie.com`, `cdn.jsdelivr.net`,
  `raw.githubusercontent.com`, `upload.wikimedia.org`); YouTube URLs are
  normalized to `youtube-nocookie.com/embed/<id>`.
- Manual media must carry the user's own license or a free license. Use the
  `license` and `attribution_text` fields when the license requires attribution;
  the schema supports both even though the current minimal UI form only asks
  for URL and optional type. Only the URL string is stored; the server never
  downloads or proxies it, and the browser loads it on demand.
- Manual rows are owner-scoped and stored with `source='manual'` /
  `match_confidence='manual'`; curated global rows cannot be deleted by users
  (403).

## Forbidden sources (never used)

The module and enrichment pipeline do **not** use and explicitly reject:

- `hasaneyldrm/exercises-dataset` (© Gym visual) GIFs/images.
- ExerciseDB GIFs/images.
- Search-engine images, scraped images or unofficial mirrors.

The enrichment script never consults them, and the importer rejects source
markers such as `hasaneyldrm`, `gym visual`, `gyvisual` and `exercisedb`.
Free-exercise-db, RepDB and exercemus are fetched only as pinned remote
references; no dataset images/videos are downloaded into the repository. The
bundled Spanish seed is generated only from the Unlicense free-exercise-db
catalog data and uses no forbidden source.

## Required credit lines and in-app visibility

Use these lines when crediting the sources in the app or documentation:

> **free-exercise-db:** Exercise data from **yuhonas/free-exercise-db** (The
> Unlicense), adapted from **wrkout/exercises.json**. Images are remote
> third-party URLs with unclear upstream image rights — personal use only, do
> not redistribute. In-app media rows store the Spanish constants
> `license = "Unlicense (datos); licencia de imágenes poco clara — solo uso personal, no redistribuir"`
> and
> `attribution_text = "Imágenes de yuhonas/free-exercise-db @ d050df22ecb2f202e73363c6d0059d8a478de055; derechos de imagen del upstream poco claros — solo uso personal, sin redistribución"`.
> The committed Spanish seed is a generated Spanish rendering of the same
> Unlicense data (887 names and 3,788 steps; LLM-assisted and step-parity
> validated outside the explicit `Iron_Cross`/`Side_Jackknife` supplemental
> sets, each 4 authored original steps; not upstream official).

> **RepDB:** Exercise data by RepDB (repdb.co) — RepDB Free Tier License v1.0.
> Remote illustrations and Spanish instructions only; no dataset redistribution
> and no AI derivation. This attribution stays verbatim in English.

> **exercemus/exercises:** YouTube demos and metadata from **exercemus/exercises**
> (MIT repository, per-exercise licenses including CC BY-SA; see each media
> row for its license and author attribution). Visible media strings are
> Spanish: `Video de <author>; Licencia: <label>[ — <url>]; Fuente: exercemus/exercises @ 8286156245c1ad0536e17e74e04d89036ab83876`,
> or without per-exercise metadata the fallback license
> `MIT (exercemus/exercises) + términos de la fuente original` and attribution
> `Sin metadatos de licencia por ejercicio; aplica la licencia MIT de exercemus/exercises y los términos de la fuente original; Fuente: exercemus/exercises @ 8286156245c1ad0536e17e74e04d89036ab83876`.

### In-app Créditos section

- The **Perfil** screen (`/dashboard/ejercicio/perfil/`) renders the dedicated
  **Créditos** section (`ExerciseCredits`) listing every source above with its
  license, attribution requirements and links to upstream repositories.
- **Visible attribution next to media**: `<ExerciseMedia>` renders the active
  media row's `attribution_text`, `source` and `license` as a visible caption
  on medium/large surfaces (and screen-reader-only on small cards, plus a
  title/aria summary). free-exercise-db and exercemus rows show the Spanish
  credit/license strings above; the RepDB visible attribution stays exactly
  "Exercise data by RepDB (repdb.co)" in English, and CC BY-SA author/license
  strings reach the user in Spanish.
- The **Biblioteca** footer keeps the visible free-exercise-db credit (source,
  remote-only/unclear image rights note, upstream link) and links to the full
  **Créditos** section in Perfil.
- The repository documentation (`exercise-credits.md`, `exercise-module.md`,
  `PROVENANCE.md`) carries the complete license and attribution record.
