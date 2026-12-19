#!/usr/bin/env bash
# PostgreSQL backup helper for Personal Dashboard (round 10, S10).
#
# Usage:
#   DATABASE_URL='postgres://<user>:<password>@<host>:5432/<database>' \
#     scripts/backup-db.sh [OUTPUT_DIR]
#
# - DATABASE_URL is required and is never printed or written to disk.
# - OUTPUT_DIR defaults to ./backups (keep it out of git and off production).
# - Refuses to run when pg_dump is not installed.
# - Writes a timestamped custom-format dump (pg_restore-compatible) with
#   owner-only permissions and prints only the resulting path on stdout.
set -euo pipefail
umask 077

die() {
  printf 'backup-db: %s\n' "$*" >&2
  exit 1
}

if [[ -z "${DATABASE_URL:-}" ]]; then
  die "DATABASE_URL is required (PostgreSQL connection URI); it is read from the environment and never printed"
fi

if ! command -v pg_dump >/dev/null 2>&1; then
  die "pg_dump not found in PATH; install PostgreSQL client tools (e.g. postgresql-client) and retry"
fi

if [[ "$#" -gt 1 ]]; then
  die "usage: DATABASE_URL=... $0 [OUTPUT_DIR]"
fi

OUTPUT_DIR="${1:-./backups}"
mkdir -p -- "$OUTPUT_DIR" || die "cannot create output directory: $OUTPUT_DIR"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
out_file="${OUTPUT_DIR%/}/personal-dashboard-${timestamp}.dump"
if [[ -e "$out_file" ]]; then
  die "refusing to overwrite existing dump: $out_file"
fi

# --format=custom supports selective restore; --no-owner/--no-privileges make
# the dump portable across roles and instances. Credentials travel only in the
# final argument and are never echoed by this script.
pg_dump --format=custom --no-owner --no-privileges --file="$out_file" "$DATABASE_URL"

chmod 600 -- "$out_file"
printf '%s\n' "$out_file"
