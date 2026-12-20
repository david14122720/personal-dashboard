#!/usr/bin/env bash
# Idempotent exercise media + Spanish translation enrichment import (T11).
#
# Runs scripts/enrich-exercise-media.mjs (pinned RepDB + exercemus raw GitHub
# JSON fetches, vendored free-exercise-db JSON, no image/video downloads) and
# pipes its JSON plan into backend/src/bin/import_exercise_media.rs, which
# upserts global media rows and COALESCEs Spanish translations while preserving
# owner translations/manual media. Prints the DB coverage summary at the end.
#
# Requires DATABASE_URL and migration 0027 applied. Never logs DATABASE_URL.
#
# Usage:
#   DATABASE_URL=postgres://... scripts/import-exercise-media.sh
#   DATABASE_URL=postgres://... scripts/import-exercise-media.sh --data <plan.json>
#   DATABASE_URL=postgres://... scripts/import-exercise-media.sh \
#       [--repdb-data <path>] [--exercemus-data <path>] [--timeout-ms <ms>]
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
backend_dir="$script_dir/../backend"
data_path=""
node_args=()

usage() {
    cat <<'EOF'
usage: DATABASE_URL=postgres://... scripts/import-exercise-media.sh [options]

Options:
  --data <plan.json>       Import an existing enrichment JSON plan (offline
                           internal use; skips the Node enrichment pipeline)
  --repdb-data <path>      Forward a local RepDB exercises.json to the Node
                           pipeline instead of the pinned fetch (offline/testing)
  --exercemus-data <path>  Forward a local exercemus minified-exercises.json to
                           the Node pipeline instead of the pinned fetch
  --timeout-ms <ms>        Forward the per-request fetch timeout to Node
  -h, --help               Show this help
EOF
}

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
        --repdb-data|--exercemus-data|--timeout-ms)
            if [[ $# -lt 2 ]]; then
                echo "error: $1 requires a value" >&2
                exit 1
            fi
            node_args+=("$1" "$2")
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "error: unknown argument: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

if [[ -z "${DATABASE_URL:-}" ]]; then
    echo "error: DATABASE_URL is required (postgres://user:password@host:port/database)" >&2
    exit 1
fi

if [[ -n "$data_path" ]]; then
    if [[ ${#node_args[@]} -gt 0 ]]; then
        echo "error: --data cannot be combined with enrichment pipeline options" >&2
        exit 2
    fi
    if [[ ! -f "$data_path" ]]; then
        echo "error: enrichment plan file not found: $data_path" >&2
        exit 1
    fi
    exec cargo run --quiet --locked --manifest-path "$backend_dir/Cargo.toml" \
        --bin import_exercise_media -- --data "$data_path"
fi

if ! command -v node >/dev/null 2>&1; then
    echo "error: node is required to run scripts/enrich-exercise-media.mjs" >&2
    exit 1
fi

# Pipe the plan directly: Node writes JSON to stdout and its human-readable
# matching plan to stderr; the Rust importer reads stdin and prints coverage.
node "$script_dir/enrich-exercise-media.mjs" "${node_args[@]}" \
    | cargo run --quiet --locked --manifest-path "$backend_dir/Cargo.toml" \
        --bin import_exercise_media
