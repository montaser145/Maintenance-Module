#!/usr/bin/env bash
# Build a disposable local database from the migrations and run every SQL test.
#
#   supabase/tests/run-local.sh [database-name]
#
# Needs a local PostgreSQL 15+ (psql, with the pgcrypto extension available)
# and a role that may create databases; connection settings come from the
# usual PG* variables (PGHOST, PGPORT, PGUSER …). The database is dropped and
# recreated on every run — never point this at a database you want to keep.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
db="${1:-maintenance_test}"
run() { psql -v ON_ERROR_STOP=1 -q -d "$db" "$@"; }

case "$db" in
  postgres | template0 | template1) echo "refusing to recreate the database '$db'" >&2; exit 2 ;;
esac

psql -q -d postgres -c "DROP DATABASE IF EXISTS \"$db\"" -c "CREATE DATABASE \"$db\""

# 1. Make a bare PostgreSQL look like an empty Supabase project.
run -f "$here/local-supabase.sql"

# 2. Every migration, in order — exactly what a new Supabase project gets.
for file in "$here"/../migrations/*.sql; do
  run -f "$file" >/dev/null 2>&1 || { echo "FAILED  migration $(basename "$file")"; run -f "$file"; exit 1; }
done
echo "migrations applied: $(find "$here/../migrations" -name '*.sql' | wc -l | tr -d ' ')"

# 3. A second pass must change nothing and fail nowhere.
for file in "$here"/../migrations/*.sql; do
  run -f "$file" >/dev/null 2>&1 || { echo "FAILED  second run of $(basename "$file")"; run -f "$file"; exit 1; }
done
echo "migrations are re-runnable"

# 4. The tests. Each one rolls back what it writes.
failed=0
for test in security core service_role cmms_wave1 cmms_wave2 cmms_wave3 cmms_1b_sla_events; do
  if out="$(run -f "$here/$test.sql" 2>&1)"; then
    echo "ok      $test"
  else
    echo "FAILED  $test"
    echo "$out" | grep -v '^NOTICE' | head -20
    failed=1
  fi
done
exit "$failed"
