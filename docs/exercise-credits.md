# Exercise Catalog Credits and License

Attribution and license summary for the exercise catalog data used by the
Exercise module. Technical details, normalized values, and exact upstream
checksums live in
[`backend/data/free-exercise-db/PROVENANCE.md`](../backend/data/free-exercise-db/PROVENANCE.md).

## Dataset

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

## License

- The dataset data is released under **The Unlicense** (public domain
  dedication). The upstream license text is vendored verbatim at
  [`backend/data/free-exercise-db/LICENSE`](../backend/data/free-exercise-db/LICENSE).
- The upstream dataset is **adapted from**
  [wrkout/exercises.json](https://github.com/wrkout/exercises.json); keep that
  attribution when crediting the data.
- The project's Spanish optional fields (`name_es`, `instructions_es`) and
  per-user custom exercises (`source = 'custom'`) are separate rows/edits; the
  importer preserves them and never overwrites custom rows.

## Images are not covered by the dataset license

- Upstream explicitly warns that the exercise images come from another project
  and **must not be assumed to be public domain**. They are **not relicensed**
  by this repository.
- Images are **never copied or vendored** here. The importer stores only remote
  URLs pinned to the upstream commit under
  `https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050df22ecb2f202e73363c6d0059d8a478de055/exercises/<upstream-path>`
  (for example `3_4_Sit-Up/0.jpg`).
- 14 of the 887 exercises have no images. The UI treats images as optional and
  renders a stable placeholder when an image is missing or fails to load, so
  the module works without images or network access to the image host.

## Required credit line

When displaying the catalog in the app or in documentation, use:

> Exercise data from **yuhonas/free-exercise-db** (The Unlicense), adapted from
> **wrkout/exercises.json**. Images are remote third-party URLs and are not
> relicensed by this project.

The data credit is also recorded in
[`backend/data/free-exercise-db/PROVENANCE.md`](../backend/data/free-exercise-db/PROVENANCE.md)
and in the module README [`exercise-module.md`](exercise-module.md). The
Biblioteca screen renders a visible credit footer with the source attribution,
the remote-only images note, and a link to the upstream repository.
