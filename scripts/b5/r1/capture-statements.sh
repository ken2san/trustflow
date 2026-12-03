#!/usr/bin/env bash
# R1 only, run once: let CLI 2.105.0 apply the pinned caps file to the local
# stack and save the `statements` array it records, which the psql route then
# writes verbatim (Codex T265). Output: scripts/b5/caps-statements.json
set -euo pipefail
source "$(dirname "$0")/r1-lib.sh"
r1_relay; r1_reset; r1_caps
[[ $(supabase --version 2>/dev/null | tail -1) == 2.105.0 ]] || fail "CLI is not 2.105.0"
(cd /tmp && PGPASSWORD=postgres supabase db push --yes --workdir "$B5_R1_DIR" \
  --db-url "postgresql://postgres@127.0.0.1:54399/postgres?sslmode=require" > /dev/null 2>&1) || fail "CLI push"
admin -c "select to_jsonb(statements) from supabase_migrations.schema_migrations where version = '20261201120000'" \
  > "$R1_REPO/scripts/b5/caps-statements.json"
admin -c "select 'statements=' || cardinality(statements) || ' md5=' || md5(array_to_string(statements, E'\n')) from supabase_migrations.schema_migrations where version = '20261201120000'"
