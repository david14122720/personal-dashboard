#!/usr/bin/env bash
# Idempotent import of the pinned free-exercise-db catalog into exercise_catalog.
#
# Dataset: https://github.com/yuhonas/free-exercise-db
# Pinned commit: d050df22ecb2f202e73363c6d0059d8a478de055
# License: Unlicense (data only; images are referenced by pinned remote URL,
# never copied into the repo). Provenance:
# backend/data/free-exercise-db/PROVENANCE.md
#
# Requires DATABASE_URL and an applied schema (migration 0025_exercise_module.sql).
# Safe to run repeatedly: rows are upserted by id with source='free-exercise-db';
# existing name_es / instructions_es / active values and custom rows are preserved.
# The bundled Spanish seed (exercises.es.json) fills only NULL translation
# columns via COALESCE, so explicit owner/RepDB translations always win.
#
# Usage:
#   DATABASE_URL=postgres://... scripts/import-exercise-catalog.sh [--data <path>]
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
backend_dir="$script_dir/../backend"
data_path="$backend_dir/data/free-exercise-db/exercises.json"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --data)
            if [[ $# -lt 2 ]]; then
                echo "error: --data requires a path" >&2
                exit 1
            fi
            data_path="$2"
            shift 2
            ;;
        -h|--help)
            echo "usage: DATABASE_URL=postgres://... $0 [--data <path>]"
            exit 0
            ;;
        *)
            echo "error: unknown argument: $1" >&2
            echo "usage: DATABASE_URL=postgres://... $0 [--data <path>]" >&2
            exit 2
            ;;
    esac
done

if [[ -z "${DATABASE_URL:-}" ]]; then
    echo "error: DATABASE_URL is required (postgres://user:password@host:port/database)" >&2
    exit 1
fi

if [[ ! -f "$data_path" ]]; then
    echo "error: dataset file not found: $data_path" >&2
    exit 1
fi

exec cargo run --quiet --locked --manifest-path "$backend_dir/Cargo.toml" \
    --bin import_exercise_catalog -- --data "$data_path"
