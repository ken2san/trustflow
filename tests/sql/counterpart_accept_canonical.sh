#!/usr/bin/env bash
# Disposable local-only TS<->SQL parity suite for R11-2
# (20261209120000_counterpart_accept_canonical). Requires the trustflow-localdb
# container (127.0.0.1 only) and deno; never targets a URL or a hosted project.
#
# One database is cloned from the local schema (schema only, the reviewed event
# triggers left out, as entry_credential_caps.sh), the migrations after the
# container's history are applied in order, then the R11-2 migration (its own
# apply-time self-test runs). TypeScript computes every expectation; PostgreSQL
# answers the same questions; tests/sql/counterpart_accept_vectors.ts compares.
# The database is dropped on exit, pass or fail.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
db="trustflow_r112_$$"
dump="/tmp/${db}.dump"
work="$(mktemp -d "${TMPDIR:-/tmp}/trustflowr112.XXXXXX")"
cleanup() {
  docker exec "$container" dropdb -U supabase_admin --if-exists --force "$db" >/dev/null 2>&1 || echo "Could not drop disposable database $db" >&2
  docker exec "$container" rm -f "$dump" "$dump.list" || true
  rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "FAIL $*" >&2; exit 1; }
psql_db() { docker exec -i "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 "$@"; }

docker exec "$container" createdb -U supabase_admin -O postgres "$db"
docker exec "$container" pg_dump -U supabase_admin -d postgres --schema-only -Fc -f "$dump"
docker exec "$container" pg_restore -l "$dump" > "$work/toc.full"
reviewed='ensure_rls
issue_graphql_placeholder
issue_pg_cron_access
issue_pg_graphql_access
issue_pg_net_access
pgrst_ddl_watch
pgrst_drop_watch'
awk '$4 == "EVENT" && $5 == "TRIGGER" { print $7 }' "$work/toc.full" | sort > "$work/excluded"
[[ "$(cat "$work/excluded")" == "$reviewed" ]] || fail 'fixture: event triggers differ from the reviewed set'
awk '!($4 == "EVENT" && $5 == "TRIGGER")' "$work/toc.full" > "$work/toc.list"
docker cp "$work/toc.list" "$container:$dump.list"
docker exec "$container" pg_restore -U supabase_admin -d "$db" --exit-on-error -L "$dump.list" "$dump"

# Every migration newer than the container's recorded history, in order, each
# in one transaction; then R11-2 (whose self-test aborts its apply on drift).
last="$(docker exec "$container" psql -X -qAt -U postgres -d postgres -c 'select max(version) from supabase_migrations.schema_migrations')"
[[ "$last" =~ ^[0-9]{14}$ ]] || fail "fixture: unreadable migration history ($last)"
applied=0
for f in supabase/migrations/*.sql; do
  v="$(basename "$f" | cut -c1-14)"
  [[ "$v" > "$last" ]] || continue
  psql_db -1 -f - < "$f" > /dev/null || fail "migration $(basename "$f")"
  applied=$((applied + 1))
done
echo "fixture: applied $applied migrations after $last (the last is R11-2, self-test passed)"
[[ "$(ls supabase/migrations/*.sql | tail -1)" == *20261209120000_counterpart_accept_canonical.sql ]] \
  || fail 'R11-2 is not the newest migration'

# R11-2 grants: nothing reachable by a client role, PUBLIC or service_role.
psql_db <<'SQL' > "$work/grants"
select f || ':' || r from unnest(array[
  'private.stable_stringify(jsonb)', 'private.sha256_stable(jsonb)',
  'private.agreement_snapshot_v1(public.contracts)', 'private.shown_terms_v2(public.contracts)',
  'private.normalized_email(text)', 'private.valid_counterparty_name(text)']) f,
  unnest(array['anon', 'authenticated', 'service_role', 'public']) r
where has_function_privilege(r, f, 'EXECUTE') or has_schema_privilege(r, 'private', 'USAGE');
SQL
[[ ! -s "$work/grants" ]] || fail "client-reachable helper: $(cat "$work/grants")"
echo 'PASS no R11-2 helper is executable by anon, authenticated, service_role or PUBLIC'

deno run --no-lock --quiet --allow-read --allow-write tests/sql/counterpart_accept_vectors.ts sql "$work/expect.json" > "$work/vectors.sql"
psql_db < "$work/vectors.sql" > "$work/results.txt"
deno run --no-lock --quiet --allow-read tests/sql/counterpart_accept_vectors.ts check "$work/expect.json" "$work/results.txt"

# Negative controls: a green run must be able to go red.
# (1) The checker catches one altered digest character in the SQL results.
perl -pe 'if (!$done && s/"sha": "./"sha": "X/) { $done = 1 }' "$work/results.txt" > "$work/tampered.txt"
cmp -s "$work/results.txt" "$work/tampered.txt" && fail 'negative control did not alter the results'
if deno run --no-lock --quiet --allow-read tests/sql/counterpart_accept_vectors.ts check "$work/expect.json" "$work/tampered.txt" 2>/dev/null; then
  fail 'checker accepted a tampered result'
fi
echo 'PASS checker refuses a tampered SQL result'
# (2) The migration's self-test aborts the apply when the number rule regresses
#     to the old 15-digit cap (Codex T285), and the rollback leaves the real
#     functions in place.
{
  echo 'drop function private.sha256_stable(jsonb); drop function private.stable_stringify(jsonb);'
  echo 'drop function private.agreement_snapshot_v1(public.contracts); drop function private.shown_terms_v2(public.contracts);'
  echo 'drop function private.normalized_email(text); drop function private.valid_counterparty_name(text);'
  sed 's/\[1-9\]\[0-9\]{0,15}/[1-9][0-9]{0,14}/' supabase/migrations/20261209120000_counterpart_accept_canonical.sql
} > "$work/mutant.sql"
grep -q '{0,14}' "$work/mutant.sql" || fail 'mutant did not change the number rule'
if psql_db -1 -f - < "$work/mutant.sql" > "$work/mutant.out" 2>&1; then fail 'mutated rule applied'; fi
grep -q 'SELF-TEST FAILED' "$work/mutant.out" || fail "mutant failed for another reason: $(tail -2 "$work/mutant.out")"
[[ "$(psql_db -c "select private.stable_stringify('[9007199254740991]'::jsonb)")" == '[9007199254740991]' ]] \
  || fail 'rollback did not restore the functions'
echo 'PASS self-test aborts a regressed number rule; rollback keeps the real functions'
echo 'ALL PASS'
