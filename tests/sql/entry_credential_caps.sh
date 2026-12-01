#!/usr/bin/env bash
# Disposable local-only proof for 20261201120000_entry_credential_caps (T322, B1).
# Requires the trustflow-localdb container and the installed supabase CLI; never
# targets a hosted project. Grant rows cannot be deleted (TF008), so every
# scenario gets its own database cloned from one fixture template.
#
# Through the real CLI (`supabase db push --db-url`):
#   * a pair over 5 live, or over 10 in the current window, aborts the whole
#     migration (TF016): no history row, old functions unchanged, no new RPC;
#   * a FORCE RLS table makes the owner unable to prove visibility (TF017);
#   * an old-path issue still uncommitted when the push starts is waited for
#     and then counted (the recheck runs after the lock);
#   * a failure after the RPC replacement rolls everything back, so the lock,
#     the checks and the replacements share one transaction;
#   * a clean apply records exactly one history row.
# Then, on the applied database: caps, retry_at, revoke/window, expiry, future
# rows, issuer independence, list order and bounds, TF015, permissions, the old
# array shape, two-session races, and that a list does not wait on an issue.
#
# Access: a throwaway login role (member of postgres) with a generated password
# passed only via PGPASSWORD, dropped on exit. No secret file is read.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
port="${TF_FIXTURE_PORT:-54322}"
tmpl="trustflow_capstmpl_$$"
role="tf_caps_probe_$$"
dump="/tmp/${tmpl}.dump"
work="$(mktemp -d "${TMPDIR:-/tmp}/trustflowcaps.XXXXXX")"
M=supabase/migrations/20261201120000_entry_credential_caps.sql
dbs=()
cleanup() {
  for d in "${dbs[@]}" "$tmpl"; do
    docker exec "$container" dropdb -U supabase_admin --if-exists --force "$d" >/dev/null 2>&1 || echo "Could not drop $d" >&2
  done
  docker exec "$container" psql -X -qAt -U supabase_admin -d postgres -c "drop role if exists $role" >/dev/null 2>&1 || echo "Could not drop role $role" >&2
  docker exec "$container" rm -f "$dump" "$dump.list" || true
  rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "FAIL $*" >&2; exit 1; }
expect() { [[ "$2" == "$1" ]] || fail "$3: expected [$1], got [$2]"; }
psql_db() { local d="$1"; shift; docker exec -i "$container" psql -X -qAt -U postgres -d "$d" -v ON_ERROR_STOP=1 "$@"; }

# ── Fixture template: schema-only restore (as drop_v5_check_cli.sh), then prior migrations ──
docker exec "$container" createdb -U supabase_admin -O postgres "$tmpl"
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
docker exec "$container" pg_restore -U supabase_admin -d "$tmpl" --exit-on-error -L "$dump.list" "$dump"
for m in 20261118214020_entry_agent_credentials 20261120090000_create_entry_contract \
         20261120180000_close_contract_client_insert 20261122130000_events_v5_authority_columns \
         20261124120000_entry_agent_resolver 20261124130000_delegated_owner_append \
         20261124231214_delegated_owner_read; do
  psql_db "$tmpl" -1 -f - < "supabase/migrations/$m.sql" > /dev/null
done
owner=11111111-1111-4111-8111-111111111111
guest=22222222-2222-4222-8222-222222222222
other=33333333-3333-4333-8333-333333333333
k1=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
k2=aaaaaaaa-bbbb-4bbb-8bbb-aaaaaaaaaaaa
invite=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb
psql_db "$tmpl" > /dev/null <<SQL
insert into auth.users(id,email,is_anonymous,email_confirmed_at) values
 ('$owner','owner-caps@example.test',false,clock_timestamp()),
 ('$guest','guest-caps@example.test',false,clock_timestamp()),
 ('$other','other-caps@example.test',false,clock_timestamp());
insert into public.contracts(id,earner_user_id,project_name,dod,amount_jpy,invited_hirer_email,invite_token,invite_token_expires_at) values
 ('$k1','$owner','caps','["t"]',1,'guest-caps@example.test','$invite',clock_timestamp()+interval '1 day'),
 ('$k2','$owner','caps2','["t"]',1,null,null,null);
-- Seed helper: a grant row written directly (bypassing the RPC), for states
-- the caps would refuse. Test-only; the migration never calls it.
create function public.tf_seed(p_contract uuid, p_issuer uuid, p_kind text, p_created timestamptz,
  p_expires timestamptz, p_revoked timestamptz default null, p_id uuid default gen_random_uuid())
returns uuid language sql as \$\$
  insert into public.entry_agent_credentials(id,contract_id,issuer_id,issuer_kind,secret_hash,scopes,created_at,expires_at,revoked_at)
  values (p_id,p_contract,p_issuer,p_kind,encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),
          array['read'],p_created,p_expires,p_revoked) returning id
\$\$;
SQL
echo 'PASS fixture: template with prior migrations and seed helper'

# Sets $CLONE (not via $(...): a subshell would lose the cleanup list).
clone() { CLONE="trustflow_caps_${1}_$$"; docker exec "$container" createdb -U supabase_admin -O postgres -T "$tmpl" "$CLONE"; dbs+=("$CLONE"); }

# ── The CLI ──
mkdir -p "$work/cli/supabase/migrations" "$work/late/supabase/migrations"
cp "$M" "$work/cli/supabase/migrations/"
# A copy that fails after the RPC replacement and the index.
{ cat "$M"; printf '\ndo $$ begin raise exception %s using errcode = %s; end $$;\n' "'late failure'" "'P0001'"; } \
  > "$work/late/supabase/migrations/$(basename "$M")"
pw="$(openssl rand -hex 24)"
docker exec -i "$container" psql -X -qAt -U supabase_admin -d postgres -v ON_ERROR_STOP=1 > /dev/null <<SQL
create role $role login password '$pw' in role postgres;
SQL
push() {  # $1 db, $2 workdir; prints CLI output, returns its status
  (cd "$2" && PGPASSWORD="$pw" supabase db push --db-url "postgresql://$role@127.0.0.1:$port/$1?sslmode=disable" --yes 2>&1)
}
state() {  # history rows | new RPC exists | old list is the original SQL body | index exists
  psql_db "$1" <<'SQL'
select (case when to_regclass('supabase_migrations.schema_migrations') is null then 0
  else (select count(*) from supabase_migrations.schema_migrations where version = '20261201120000') end)
  || '|' || (to_regprocedure('public.list_entry_agent_credentials_bounded(uuid,uuid)') is not null)
  || '|' || (select l.lanname = 'sql' from pg_proc p join pg_language l on l.oid = p.prolang
             where p.oid = 'public.list_entry_agent_credentials(uuid,uuid)'::regprocedure)
  || '|' || (to_regclass('public.entry_agent_credentials_pair_created') is not null)
SQL
}
untouched='0|false|true|false'

clone live6; d=$CLONE
psql_db "$d" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 day') from generate_series(1,6)" > /dev/null
out=$(push "$d" "$work/cli") && fail "CLI applied with 6 live: $out"
grep -q TF016 <<< "$out" || fail "6 live: no TF016 in: $out"
expect "$untouched" "$(state "$d")" '6 live leaves everything untouched'
echo 'PASS CLI refuses a pair with 6 live (TF016); nothing applied'

clone win11; d=$CLONE
psql_db "$d" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 day',clock_timestamp()) from generate_series(1,11)" > /dev/null
out=$(push "$d" "$work/cli") && fail "CLI applied with 11 in window: $out"
grep -q TF016 <<< "$out" || fail "11 in window: no TF016 in: $out"
expect "$untouched" "$(state "$d")" '11 in window leaves everything untouched'
echo 'PASS CLI refuses a pair with 11 in the current window, all revoked (TF016); nothing applied'

clone future; d=$CLONE
psql_db "$d" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '2 hours',clock_timestamp()+interval '90 minutes') from generate_series(1,11)" > /dev/null
out=$(push "$d" "$work/cli") && fail "CLI applied with 11 future-dated: $out"
grep -q TF016 <<< "$out" || fail "future: no TF016 in: $out"
echo 'PASS CLI counts future-dated rows in the window (TF016)'

clone old; d=$CLONE
psql_db "$d" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()-interval '30 hours',clock_timestamp()-interval '25 hours') from generate_series(1,30)" > /dev/null
psql_db "$d" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 day') from generate_series(1,5)" > /dev/null
out=$(push "$d" "$work/late") && fail "late failure applied: $out"
grep -q 'late failure' <<< "$out" || fail "late: unexpected output: $out"
expect "$untouched" "$(state "$d")" 'a failure after the replacement rolls all of it back'
echo 'PASS CLI: a failure after the RPC replacement and index rolls everything back (one transaction)'
psql_db "$d" -c "alter table public.entry_agent_credentials force row level security" > /dev/null
out=$(push "$d" "$work/cli") && fail "CLI applied under FORCE RLS: $out"
grep -q TF017 <<< "$out" || fail "FORCE RLS: no TF017 in: $out"
expect "$untouched" "$(state "$d")" 'FORCE RLS leaves everything untouched'
psql_db "$d" -c "alter table public.entry_agent_credentials no force row level security" > /dev/null
echo 'PASS CLI refuses when the role cannot see every row (FORCE RLS, TF017)'

# An old-path issue (the original RPC) still uncommitted when the push starts:
# the migration waits on its lock, then counts the committed 6th live grant.
docker exec -e PGAPPNAME=tf_caps_hold "$container" psql -X -qAt -U postgres -d "$d" -v ON_ERROR_STOP=1 -c \
  "begin; select public.issue_entry_agent_credential(gen_random_uuid(),'$k1','$owner','owner_account',encode(sha256('x6'::bytea),'hex'),array['read'],clock_timestamp()+interval '1 day',null); select pg_sleep(4); commit" \
  > "$work/holder" 2>&1 &
holder=$!
for i in {1..100}; do
  [[ "$(psql_db "$d" <<< "select count(*) from pg_stat_activity where application_name='tf_caps_hold' and wait_event='PgSleep'")" == 1 ]] && break
  sleep .05
done
start=$(date +%s)
out=$(push "$d" "$work/cli") && fail "CLI applied over an in-flight 6th: $out"
waited=$(( $(date +%s) - start ))
wait "$holder" || { cat "$work/holder" >&2; fail 'holder failed'; }
grep -q TF016 <<< "$out" || fail "in-flight: no TF016 in: $out"
(( waited >= 2 )) || fail "the push did not wait for the in-flight issue (${waited}s)"
expect "$untouched" "$(state "$d")" 'in-flight 6th leaves everything untouched'
echo "PASS CLI waits (${waited}s) for an in-flight old-path issue, then counts it (TF016)"

# A REPEATABLE READ migration transaction is refused before the lock (TF005):
# its recount could miss an issue committed while it waited.
clone rr; d=$CLONE
docker exec "$container" psql -X -qAt -U supabase_admin -d postgres -c "alter role $role set default_transaction_isolation = 'repeatable read'" > /dev/null
out=$(push "$d" "$work/cli") && fail "CLI applied under REPEATABLE READ: $out"
docker exec "$container" psql -X -qAt -U supabase_admin -d postgres -c "alter role $role reset default_transaction_isolation" > /dev/null
grep -q TF005 <<< "$out" || fail "REPEATABLE READ: no TF005 in: $out"
expect "$untouched" "$(state "$d")" 'REPEATABLE READ leaves everything untouched'
echo 'PASS CLI refuses a REPEATABLE READ migration transaction (TF005); nothing applied'

# Ownership mutations: the CLI role ($role) differs from the old functions'
# owner (postgres). Without the ALTER OWNER the self-test aborts; without both,
# the migration applies and the old list breaks for service_role (the defect).
mkdir -p "$work/noalter/supabase/migrations" "$work/noown/supabase/migrations"
sed "s/^  execute format('alter function public.list_entry_agent_credentials_bounded(uuid,uuid) owner to %I',$/  perform format('%I',/" "$M" \
  > "$work/noalter/supabase/migrations/$(basename "$M")"
grep -q "perform format('%I'," "$work/noalter/supabase/migrations/$(basename "$M")" || fail 'noalter mutation not applied'
clone noalter; d=$CLONE
out=$(push "$d" "$work/noalter") && fail "applied without ALTER OWNER: $out"
grep -q TF017 <<< "$out" || fail "noalter: no TF017 in: $out"
expect "$untouched" "$(state "$d")" 'noalter leaves everything untouched'
echo 'PASS mutation: without the ALTER OWNER the migration aborts (TF017); nothing applied'
python3 - "$M" "$work/noown/supabase/migrations/$(basename "$M")" <<'PY'
import re, sys
s = open(sys.argv[1]).read()
s = re.sub(r"-- 5\. Ownership\..*?end \$\$;\n", "", s, flags=re.S)
s = re.sub(r"-- 7\. Self-test.*\Z", "", s, flags=re.S)
assert 'alter function' not in s and 'Self-test' not in s
open(sys.argv[2], 'w').write(s)
PY
clone noown; d=$CLONE
out=$(push "$d" "$work/noown") || fail "noown apply failed: $out"
# Locally (as on Supabase) postgres is a member of service_role and inherits
# its grant, which hides the defect. Remove that inherited path in this
# database only (a function grant): the old list then breaks.
expect "$role" "$(psql_db "$d" <<< "select pg_get_userbyid(proowner) from pg_proc where oid = 'public.list_entry_agent_credentials_bounded(uuid,uuid)'::regprocedure")" 'noown: CLI role owns the new list'
docker exec "$container" psql -X -qAt -U supabase_admin -d "$d" -v ON_ERROR_STOP=1 -c "revoke execute on function public.list_entry_agent_credentials_bounded(uuid,uuid) from service_role" > /dev/null
[[ "$(psql_db "$d" <<< "select has_function_privilege('service_role','public.list_entry_agent_credentials_bounded(uuid,uuid)','EXECUTE')")" == f ]] || fail 'noown: revoke did not take'
out=$(psql_db "$d" 2>&1 <<< "set role service_role; select jsonb_typeof(public.list_entry_agent_credentials('$k1','$owner'))") && fail "old list worked without the ownership fix: $out"
grep -q 'permission denied for function list_entry_agent_credentials_bounded' <<< "$out" || fail "noown: unexpected: $out"
echo 'PASS mutation: without the ownership fix the new list belongs to the CLI role, and the old list works only through postgres being in service_role (revoke that grant: permission denied): the T240 defect'

# Clean apply on a database at the caps exactly (5 live, 10 in window).
clone apply; d=$CLONE
psql_db "$d" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 day') from generate_series(1,5)" > /dev/null
psql_db "$d" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()-interval '2 hours',clock_timestamp()+interval '1 day',clock_timestamp()) from generate_series(1,5)" > /dev/null
out=$(push "$d" "$work/cli") || fail "clean apply failed: $out"
expect '1|true|false|true' "$(state "$d")" 'clean apply'
echo 'PASS CLI applies at exactly 5 live / 10 in window: one history row, new RPC, old list replaced, index'
# Applied by $role, not by the old owner: every function belongs to the old
# owner, and the old list, the new list and issue all work for service_role.
expect "postgres|postgres|postgres" "$(psql_db "$d" <<< "select string_agg(pg_get_userbyid(proowner), '|' order by proname) from pg_proc where oid in ('public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)'::regprocedure,'public.list_entry_agent_credentials(uuid,uuid)'::regprocedure,'public.list_entry_agent_credentials_bounded(uuid,uuid)'::regprocedure)")" 'owners'
[[ "$(psql_db "$d" <<< "select count(*) from pg_proc where proowner = (select oid from pg_roles where rolname = '$role')")" == 0 ]] || fail "the CLI role owns a function"
expect "array|10" "$(psql_db "$d" <<< "set role service_role; select jsonb_typeof(r) || '|' || jsonb_array_length(r) from (select public.list_entry_agent_credentials('$k1','$owner') r) x")" 'old list via service_role'
expect "5|0" "$(psql_db "$d" <<< "set role service_role; select (r->>'live_count') || '|' || (r->>'inactive_omitted') from (select public.list_entry_agent_credentials_bounded('$k1','$owner') r) x")" 'new list via service_role'
expect limit "$(psql_db "$d" <<< "set role service_role; select public.issue_entry_agent_credential(gen_random_uuid(),'$k1','$owner','owner_account',repeat('9',64),array['read'],clock_timestamp()+interval '1 day',null)->>'status'")" 'issue via service_role'
docker exec "$container" psql -X -qAt -U supabase_admin -d "$d" -v ON_ERROR_STOP=1 -c "revoke execute on function public.list_entry_agent_credentials_bounded(uuid,uuid) from service_role" > /dev/null
[[ "$(psql_db "$d" <<< "select has_function_privilege('service_role','public.list_entry_agent_credentials_bounded(uuid,uuid)','EXECUTE')")" == f ]] || fail 'apply: revoke did not take'
expect array "$(psql_db "$d" <<< "set role service_role; select jsonb_typeof(public.list_entry_agent_credentials('$k1','$owner'))")" 'old list without the inherited grant'
echo 'PASS CLI apply by a non-owner role: all three functions owned by postgres; old list, new list and issue work for service_role, and the old list still works with the inherited service_role grant removed'

# ── Behaviour on an applied database (fresh clone, migration via psql -1) ──
clone behave; A=$CLONE
psql_db "$A" -1 -f - < "$M" > /dev/null
iss() {  # $1 contract, $2 issuer, $3 kind, $4 invite-or-null; prints the status object
  psql_db "$A" <<< "select public.issue_entry_agent_credential(gen_random_uuid(),'$1','$2','$3',encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),array['read'],clock_timestamp()+interval '1 day',$4)::text"
}
st() { sed -E 's/.*"status": "([a-z_]+)".*/\1/' <<< "$1"; }
for i in 1 2 3 4 5; do expect issued "$(st "$(iss "$k2" "$owner" owner_account null)")" "live issue $i"; done
r=$(iss "$k2" "$owner" owner_account null)
expect limit "$(st "$r")" '6th live'; grep -q '"kind": "live"' <<< "$r" || fail "6th: kind not live: $r"
echo 'PASS issue: the 6th live grant is refused (kind live, retry_at null)'
psql_db "$A" -c "select public.revoke_entry_agent_credential('$k2',(select id from public.entry_agent_credentials where contract_id='$k2' order by created_at limit 1),'$owner')" > /dev/null
expect issued "$(st "$(iss "$k2" "$owner" owner_account null)")" 'issue after a revoke'
echo 'PASS revoke frees a live slot'
for i in 1 2 3 4; do
  psql_db "$A" -c "select public.revoke_entry_agent_credential('$k2',(select id from public.entry_agent_credentials where contract_id='$k2' and revoked_at is null order by created_at limit 1),'$owner')" > /dev/null
  expect issued "$(st "$(iss "$k2" "$owner" owner_account null)")" "revoke-then-issue $i"
done
expect 10 "$(psql_db "$A" <<< "select count(*) from public.entry_agent_credentials where contract_id='$k2'")" 'ten issued'
r=$(iss "$k2" "$owner" owner_account null)
expect limit "$(st "$r")" '11th in window'; grep -q '"kind": "window"' <<< "$r" || fail "11th: kind not window: $r"
oldest=$(psql_db "$A" <<< "select (min(created_at)+interval '24 hours')::text from public.entry_agent_credentials where contract_id='$k2'")
expect "$oldest" "$(psql_db "$A" <<< "select ('$r'::jsonb->>'retry_at')::timestamptz::text")" 'retry_at with n=10'
echo 'PASS window: revoked grants still count; the 11th is refused; retry_at = oldest + 24 h (n = 10)'
psql_db "$A" -c "select public.tf_seed('$k2','$owner','owner_account',clock_timestamp()+interval '1 hour',clock_timestamp()+interval '2 hours',clock_timestamp()+interval '90 minutes')" > /dev/null
r=$(iss "$k2" "$owner" owner_account null)
second=$(psql_db "$A" <<< "select (created_at+interval '24 hours')::text from public.entry_agent_credentials where contract_id='$k2' order by created_at, id offset 1 limit 1")
expect "$second" "$(psql_db "$A" <<< "select ('$r'::jsonb->>'retry_at')::timestamptz::text")" 'retry_at with n=11'
echo 'PASS retry_at = second oldest + 24 h with n = 11, a future-dated row counting'

# Issuer independence: the counterpart on the same deal is unaffected by the owner's caps.
psql_db "$A" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 day') from generate_series(1,5)" > /dev/null
expect limit "$(st "$(iss "$k1" "$owner" owner_account null)")" 'owner at cap on k1'
expect issued "$(st "$(iss "$k1" "$guest" counterpart_account "'$invite'")")" 'counterpart independent'
echo 'PASS issuer independence: owner at its cap, the counterpart on the same deal still issues'

# Expiry boundary: live is expires_at > t. A grant past expiry by 1 ms is not live.
clone expiry; E=$CLONE; psql_db "$E" -1 -f - < "$M" > /dev/null
psql_db "$E" -c "select public.tf_seed('$k2','$owner','owner_account',clock_timestamp()-interval '2 hours',clock_timestamp()-interval '1 millisecond') from generate_series(1,5)" > /dev/null
psql_db "$E" -c "select public.tf_seed('$k2','$owner','owner_account',clock_timestamp()-interval '30 hours',clock_timestamp()+interval '1 day') from generate_series(1,4)" > /dev/null
expect "4|5" "$(psql_db "$E" <<< "select (r->>'live_count') || '|' || (select count(*) from jsonb_array_elements(r->'grants') g where g->>'revoked_at' is null and (g->>'expires_at')::timestamptz <= clock_timestamp()) from (select public.list_entry_agent_credentials_bounded('$k2','$owner') r) x")" 'expired is not live'
r=$(psql_db "$E" <<< "select public.issue_entry_agent_credential(gen_random_uuid(),'$k2','$owner','owner_account',repeat('e',64),array['read'],clock_timestamp()+interval '1 day',null)->>'status'")
expect issued "$r" '5th live with 5 just-expired'
grep -q 'and revoked_at is null and expires_at > v_now' "$M" || fail 'live predicate is not strict'
echo 'PASS expiry: grants expired by 1 ms are not live (strict expires_at > t); a 5th live still issues'

# List: order, bounds, a just-revoked old grant, inactive_omitted, determinism.
clone list; L=$CLONE; psql_db "$L" -1 -f - < "$M" > /dev/null
psql_db "$L" -c "select public.tf_seed('$k2','$owner','owner_account',clock_timestamp()-interval '29 days',clock_timestamp()-interval '28 days') from generate_series(1,25)" > /dev/null
oldlive=$(psql_db "$L" <<< "select public.tf_seed('$k2','$owner','owner_account',clock_timestamp()-interval '20 days',clock_timestamp()+interval '5 days')")
psql_db "$L" -c "select public.revoke_entry_agent_credential('$k2','$oldlive','$owner')" > /dev/null
res=$(psql_db "$L" <<< "select r::text from (select public.list_entry_agent_credentials_bounded('$k2','$owner') r) x")
expect "0|0|6|20" "$(psql_db "$L" <<< "select (r->>'live_count')||'|'||(r->>'live_omitted')||'|'||(r->>'inactive_omitted')||'|'||jsonb_array_length(r->'grants') from (select '$res'::jsonb r) x")" 'list counts'
expect true "$(psql_db "$L" <<< "select exists (select 1 from jsonb_array_elements('$res'::jsonb->'grants') g where g->>'id' = '$oldlive')::text")" 'just-revoked old grant shown'
expect true "$(psql_db "$L" <<< "select (array(select (g->>'created_at')||(g->>'id') from jsonb_array_elements('$res'::jsonb->'grants') g) = array(select (g->>'created_at')||(g->>'id') from jsonb_array_elements('$res'::jsonb->'grants') g order by (g->>'created_at')::timestamptz, g->>'id'))::text")" 'created_at, id order'
same=$(psql_db "$L" <<< "select count(distinct r::text) from (select public.list_entry_agent_credentials_bounded('$k2','$owner') r from generate_series(1,5)) x")
expect 1 "$same" 'deterministic selection'
echo 'PASS list: a just-revoked old grant is shown; 20 inactive; inactive_omitted exact (6); created_at,id order; deterministic'
expect "$(psql_db "$L" <<< "select jsonb_array_length('$res'::jsonb->'grants')")" "$(psql_db "$L" <<< "select jsonb_array_length(public.list_entry_agent_credentials('$k2','$owner'))")" 'old RPC same rows'
keys=$(psql_db "$L" <<< "select string_agg(k, ',' order by k) from (select distinct jsonb_object_keys(g) k from jsonb_array_elements(public.list_entry_agent_credentials('$k2','$owner')) g) x")
expect 'contract_id,created_at,expires_at,id,issuer_kind,revoked_at,scopes' "$keys" 'old array element keys'
expect array "$(psql_db "$L" <<< "select jsonb_typeof(public.list_entry_agent_credentials('$k2','$owner'))")" 'old RPC returns an array'
echo 'PASS old list RPC: same bounded rows, a JSON array, the original seven keys'
psql_db "$L" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 day') from generate_series(1,51)" > /dev/null
expect 1 "$(psql_db "$L" <<< "select public.list_entry_agent_credentials_bounded('$k1','$owner')->>'live_omitted'")" 'live_omitted'
psql_db "$L" <<SQL > /dev/null
do \$\$ begin
  begin perform public.list_entry_agent_credentials('$k1','$owner'); raise exception 'no TF015';
  exception when sqlstate 'TF015' then null; end;
end \$\$;
SQL
size=$(psql_db "$L" <<< "select octet_length(public.list_entry_agent_credentials_bounded('$k1','$owner')::text)")
(( size < 262144 )) || fail "largest list is $size bytes"
echo "PASS overflow: 51 live gives live_omitted 1 and the old RPC raises TF015; the largest list (50 live) is $size bytes"

# Permissions.
perm=$(psql_db "$A" <<'SQL'
select string_agg(r || ':' || f || ':' || has_function_privilege(r, f, 'EXECUTE')::text, ' ' order by r, f)
from unnest(array['anon','authenticated','service_role']) r,
     unnest(array['public.list_entry_agent_credentials_bounded(uuid,uuid)','public.list_entry_agent_credentials(uuid,uuid)',
       'public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)']) f
SQL
)
grep -q 'anon:[^ ]*:true\|authenticated:[^ ]*:true' <<< "$perm" && fail "client can execute: $perm"
[[ "$(grep -o 'service_role:[^ ]*:true' <<< "$perm" | wc -l | tr -d ' ')" == 3 ]] || fail "service_role lacks execute: $perm"
pub=$(psql_db "$A" <<< "select count(*) from pg_proc p, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid in ('public.list_entry_agent_credentials_bounded(uuid,uuid)'::regprocedure,'public.list_entry_agent_credentials(uuid,uuid)'::regprocedure,'public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)'::regprocedure) and a.grantee = 0")
expect 0 "$pub" 'PUBLIC execute'
echo 'PASS permissions: anon/authenticated cannot execute any of the three; service_role can; no PUBLIC grant'

# Two-session races (READ COMMITTED, contract lock): exactly one of two wins.
race() {  # $1 db $2 contract $3 label: two concurrent issues, prints sorted statuses
  local db="$1" k="$2"
  for n in a b; do
    docker exec "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 -c \
      "begin; select public.issue_entry_agent_credential(gen_random_uuid(),'$k','$owner','owner_account',encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),array['read'],clock_timestamp()+interval '1 day',null)->>'status'; select pg_sleep(1); commit" \
      > "$work/race_$n" 2>&1 &
  done
  wait
  grep -hv '^$' "$work/race_a" "$work/race_b" | sort | tr '\n' ' '
}
clone race; R=$CLONE; psql_db "$R" -1 -f - < "$M" > /dev/null
psql_db "$R" -c "select public.tf_seed('$k2','$owner','owner_account',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 day') from generate_series(1,4)" > /dev/null
expect 'issued limit ' "$(race "$R" "$k2")" 'concurrent 5th/6th live'
expect 5 "$(psql_db "$R" <<< "select count(*) from public.entry_agent_credentials where contract_id='$k2' and revoked_at is null")" 'five live after race'
psql_db "$R" -c "select public.tf_seed('$k1','$owner','owner_account',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 day',clock_timestamp()) from generate_series(1,9)" > /dev/null
expect 'issued limit ' "$(race "$R" "$k1")" 'concurrent 10th/11th in window'
expect 10 "$(psql_db "$R" <<< "select count(*) from public.entry_agent_credentials where contract_id='$k1'")" 'ten in window after race'
echo 'PASS races: concurrent 6th live and 11th in window, exactly one issued each time'

# A list does not wait on a concurrent issue's locks.
docker exec -e PGAPPNAME=tf_caps_issue "$container" psql -X -qAt -U postgres -d "$R" -v ON_ERROR_STOP=1 -c \
  "begin; select public.issue_entry_agent_credential(gen_random_uuid(),'$k2','$guest','counterpart_account',repeat('f',64),array['read'],clock_timestamp()+interval '1 day','$invite'); select pg_sleep(3); commit" \
  > "$work/issuer" 2>&1 &
iss_pid=$!
for i in {1..100}; do
  [[ "$(psql_db "$R" <<< "select count(*) from pg_stat_activity where application_name='tf_caps_issue' and wait_event='PgSleep'")" == 1 ]] && break
  sleep .05
done
out=$(psql_db "$R" <<< "set statement_timeout = '500ms'; select jsonb_typeof(public.list_entry_agent_credentials_bounded('$k2','$owner'))")
expect object "$out" 'list during an open issue'
wait "$iss_pid"
echo 'PASS a list returns within 500 ms while an issue holds the contract lock'

echo 'ALL PASS'
