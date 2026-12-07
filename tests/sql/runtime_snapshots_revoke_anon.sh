#!/usr/bin/env bash
# 20261212090000_runtime_snapshots_revoke_anon: on a disposable copy of the
# local schema, anon can no longer select, insert or update runtime_snapshots,
# and the authenticated owner flow (insert, read own row, upsert, no access to
# another actor's row) still works.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
run="$$_$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
db="trustflow_rsanon_${run}"
work="$(mktemp -d "${TMPDIR:-/tmp}/trustflowrsanon.XXXXXX")"
created_db=0
cdir=""
cleanup() {
  if [[ $created_db == 1 ]]; then
    docker exec "$container" dropdb -U supabase_admin --if-exists --force "$db" >/dev/null 2>&1 || echo "Could not drop disposable database $db" >&2
  fi
  # Only the private directory this run created (mktemp -d, so never someone else's).
  if [[ -n "$cdir" && "$cdir" == /tmp/trustflowrsanon.* ]]; then
    docker exec "$container" rm -rf -- "$cdir" || echo "Could not remove $cdir in the container" >&2
  fi
  [[ -n "$work" && -d "$work" && "$work" == */trustflowrsanon.* ]] && rm -rf "$work"
}
trap cleanup EXIT

fail() { echo "FAIL $*" >&2; exit 1; }
psql_pg() { docker exec -i "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 "$@"; }
q() { psql_pg <<< "$1"; }
# Runs SQL as a role (and optional JWT subject); prints the error code on failure.
as_role() {
  local role="$1" sub="$2" sql="$3"
  docker exec -i "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 2>&1 <<SQL || true
begin;
set local role ${role};
select set_config('request.jwt.claims', '{"sub":"${sub}","role":"${role}"}', true);
\set VERBOSITY verbose
${sql}
commit;
SQL
}
assert_eq() {
  local label="$1" got="$2" want="$3"
  [[ "$got" == "$want" ]] || fail "[$label]: got='$got' want='$want'"
  echo "PASS [$label]: $got"
}
denied() { [[ "$1" == *"42501"* && "$1" == *"permission denied for table runtime_snapshots"* ]] && echo denied || echo "allowed: $1"; }

[[ "$(docker exec "$container" psql -X -qAt -U supabase_admin -d postgres -c "select count(*) from pg_database where datname = '$db'")" == 0 ]] \
  || fail "fixture: $db already exists (not ours; not touched)"
docker exec "$container" createdb -U supabase_admin -O postgres "$db"
created_db=1
# A private per-run directory, created atomically; both artifacts live inside it.
cdir="$(docker exec "$container" mktemp -d /tmp/trustflowrsanon.XXXXXX)"
[[ "$cdir" == /tmp/trustflowrsanon.* ]] || fail "fixture: could not create a private directory in the container"
dump="$cdir/schema.dump"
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
docker cp "$work/toc.list" "$container:$cdir/toc.list"
docker exec "$container" pg_restore -U supabase_admin -d "$db" --exit-on-error -L "$cdir/toc.list" "$dump" >/dev/null

me=11111111-1111-4111-8111-111111111111
other=22222222-2222-4222-8222-222222222222

# Before: anon's read succeeds (RLS hides every row) — the grant is live.
before=$(as_role anon '' "select count(*) from public.runtime_snapshots;")
assert_eq "before: anon select is granted (0 rows via RLS)" "$(tail -1 <<< "$before")" "0"

psql_pg -1 -f - < supabase/migrations/20261212090000_runtime_snapshots_revoke_anon.sql > /dev/null
echo "PASS [migration_apply]: 20261212090000_runtime_snapshots_revoke_anon applied and self-tests passed"

assert_eq "anon grants after" "$(q "select count(*) from information_schema.role_table_grants where table_schema='public' and table_name='runtime_snapshots' and grantee='anon'")" "0"
assert_eq "anon effective privileges after (incl. PUBLIC/inherited, columns)" \
  "$(q "select has_table_privilege('anon','public.runtime_snapshots','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') or has_any_column_privilege('anon','public.runtime_snapshots','SELECT,INSERT,UPDATE,REFERENCES')")" "f"
assert_eq "anon select" "$(denied "$(as_role anon '' "select 1 from public.runtime_snapshots limit 1;")")" "denied"
assert_eq "anon insert" "$(denied "$(as_role anon '' "insert into public.runtime_snapshots (actor_id, payload) values ('device-x', '{}');")")" "denied"
assert_eq "anon upsert" "$(denied "$(as_role anon '' "insert into public.runtime_snapshots (actor_id, payload) values ('device-x', '{}') on conflict (actor_id) do update set payload = excluded.payload;")")" "denied"
assert_eq "anon update" "$(denied "$(as_role anon '' "update public.runtime_snapshots set payload = '{}';")")" "denied"

# The authenticated owner flow, exactly as saveRuntimeSnapshot/loadRuntimeSnapshot use it.
out=$(as_role authenticated "$me" "insert into public.runtime_snapshots (actor_id, payload) values ('$me', '{\"view\":\"home\"}') on conflict (actor_id) do update set payload = excluded.payload;
insert into public.runtime_snapshots (actor_id, payload) values ('$me', '{\"view\":\"agreement\"}') on conflict (actor_id) do update set payload = excluded.payload;
select payload->>'view' from public.runtime_snapshots where actor_id = '$me' order by created_at desc limit 1;")
assert_eq "authenticated upsert twice then read own row" "$(tail -1 <<< "$out")" "agreement"
assert_eq "authenticated cannot write another actor's row" \
  "$(as_role authenticated "$me" "insert into public.runtime_snapshots (actor_id, payload) values ('$other', '{}');" | grep -c 'row-level security')" "1"
assert_eq "authenticated sees only its own rows" \
  "$(tail -1 <<< "$(as_role authenticated "$other" "select count(*) from public.runtime_snapshots;")")" "0"

echo "ALL PASS runtime_snapshots_revoke_anon"
