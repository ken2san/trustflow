#!/usr/bin/env bash
# Disposable local-only SQL unit + two-session race suite for Migration 12a
# (`read_delegated_counterpart_deal`, Row 12 R12-2).
# Requires the local `trustflow-localdb` container; never targets a URL or hosted project.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
run="$$_$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
db="trustflow_cpread_${run}"
dump="/tmp/${db}.dump"
work="$(mktemp -d "${TMPDIR:-/tmp}/trustflowcpread.XXXXXX")"
created_db=0
created_dump=0
bg_pids=()
cleanup() {
  local p
  for p in ${bg_pids[@]+"${bg_pids[@]}"}; do
    kill "$p" 2>/dev/null || true
    wait "$p" 2>/dev/null || true
  done
  if [[ $created_db == 1 ]]; then
    docker exec "$container" dropdb -U supabase_admin --if-exists --force "$db" >/dev/null 2>&1 || echo "Could not drop disposable database $db" >&2
  fi
  if [[ $created_dump == 1 ]]; then
    docker exec "$container" rm -f "$dump" "$dump.list" || echo "Could not remove $dump in the container" >&2
  fi
  [[ -n "$work" && -d "$work" && "$work" == */trustflowcpread.* ]] && rm -rf "$work"
}
trap cleanup EXIT

fail() { echo "FAIL $*" >&2; exit 1; }
psql_pg() { docker exec -i "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 "$@"; }
q() { psql_pg <<< "$1"; }
start_bg() {
  local app="$1" sql="$2"
  docker exec -e PGAPPNAME="$app" "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 -c "$sql" > "$work/$app" 2>&1 &
  LAST_BG_PID=$!
  bg_pids+=("$LAST_BG_PID")
}
wait_bg() {
  local pid="$1" label="$2" rc=0 p
  local next=()
  wait "$pid" || rc=$?
  for p in ${bg_pids[@]+"${bg_pids[@]}"}; do
    [[ "$p" == "$pid" ]] || next+=("$p")
  done
  bg_pids=(${next[@]+"${next[@]}"})
  [[ $rc == 0 ]] || fail "$label exited non-zero ($rc): $(cat "$work/$label")"
}
until_true() {
  local label="$1" sql="$2" i
  for i in {1..200}; do [[ "$(q "$sql")" == t ]] && return 0; sleep .05; done
  fail "timed out waiting for: $label"
}
assert_eq() {
  local label="$1" got="$2" want="$3"
  if [[ "$got" != "$want" ]]; then
    fail "[$label]: got='$got' want='$want'"
  fi
  echo "PASS [$label]: $got"
}

[[ "$(docker exec "$container" psql -X -qAt -U supabase_admin -d postgres -c "select count(*) from pg_database where datname = '$db'")" == 0 ]] \
  || fail "fixture: $db already exists (not ours; not touched)"
docker exec "$container" createdb -U supabase_admin -O postgres "$db"
created_db=1
docker exec "$container" test ! -e "$dump" || fail "fixture: $dump already exists in the container (not ours)"
docker exec "$container" pg_dump -U supabase_admin -d postgres --schema-only -Fc -f "$dump"
created_dump=1
docker exec "$container" pg_restore -l "$dump" > "$work/toc.full"
reviewed='ensure_rls
issue_graphql_placeholder
issue_pg_cron_access
issue_pg_graphql_access
issue_pg_net_access
pgrst_ddl_watch
pgrst_drop_watch'
awk '$4 == "EVENT" && $5 == "TRIGGER" { print $7 }' "$work/toc.full" | sort > "$work/excluded"
if [[ "$(cat "$work/excluded")" != "$reviewed" ]]; then
  echo 'fixture: event triggers differ from the reviewed set' >&2; exit 1
fi
awk '!($4 == "EVENT" && $5 == "TRIGGER")' "$work/toc.full" > "$work/toc.list"
docker cp "$work/toc.list" "$container:$dump.list"
docker exec "$container" pg_restore -U supabase_admin -d "$db" --exit-on-error -L "$dump.list" "$dump" >/dev/null

echo "fixture: applying migrations through 20261211120000_delegated_counterpart_read"
for m in 20261118214020_entry_agent_credentials \
         20261120090000_create_entry_contract \
         20261120180000_close_contract_client_insert \
         20261122130000_events_v5_authority_columns \
         20261124120000_entry_agent_resolver \
         20261124130000_delegated_owner_append \
         20261124231214_delegated_owner_read \
         20261125214511_drop_v5_check \
         20261201120000_entry_credential_caps \
         20261209120000_counterpart_accept_canonical \
         20261209130000_counterpart_delegated_accept \
         20261211120000_delegated_counterpart_read; do
  psql_pg -1 -f - < "supabase/migrations/$m.sql" > /dev/null
done
echo "PASS [migration_apply]: 20261211120000_delegated_counterpart_read applied and self-tests passed"

owner=11111111-1111-4111-8111-111111111111
cp1=22222222-2222-4222-8222-222222222222
cp2=33333333-3333-4333-8333-333333333333
c_acc=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1
c_pre=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2
c_gst=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3
c_oth=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4

g_ok=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1
g_pre=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2
g_own=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3
g_scp=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4
g_rev=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5
g_exp=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb6
g_for=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb7
g_cp2=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb8
g_unacc=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9
g_gst=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb10

h_ok=$(printf 'a%.0s' {1..64})
h_pre=$(printf 'b%.0s' {1..64})
h_own=$(printf 'c%.0s' {1..64})
h_scp=$(printf 'd%.0s' {1..64})
h_rev=$(printf 'e%.0s' {1..64})
h_exp=$(printf 'f%.0s' {1..64})
h_for=$(printf '1%.0s' {1..64})
h_cp2=$(printf '2%.0s' {1..64})
h_unacc=$(printf '3%.0s' {1..64})
h_gst=$(printf '4%.0s' {1..64})
h_bad=$(printf '9%.0s' {1..64})

psql_pg > /dev/null <<SQL
insert into auth.users (id, email, is_anonymous, email_confirmed_at) values
  ('$owner', 'owner@example.test', false, clock_timestamp()),
  ('$cp1', 'cp1@example.test', false, clock_timestamp()),
  ('$cp2', 'cp2@example.test', false, clock_timestamp());

insert into public.contracts (id, earner_user_id, project_name, dod, amount_jpy, performed_by, state, invite_token_used_at, counterpart_account_id, invited_hirer_email, hirer_email) values
  ('$c_acc', '$owner', 'Accepted Deal', '["deliver"]', 1000, 'creator', 'TERMS_ACCEPTED', clock_timestamp(), '$cp1', 'cp1@example.test', 'cp1@example.test'),
  ('$c_pre', '$owner', 'Pre-Accept Deal', '["deliver"]', 1000, 'creator', 'AWAITING_ACCEPTANCE', null, null, 'cp1@example.test', null),
  ('$c_gst', '$owner', 'Guest Accepted Deal', '["deliver"]', 1000, 'creator', 'TERMS_ACCEPTED', clock_timestamp(), null, 'guest@example.test', 'guest@example.test'),
  ('$c_oth', '$owner', 'Other Bound Deal', '["deliver"]', 1000, 'creator', 'TERMS_ACCEPTED', clock_timestamp(), '$cp2', 'cp2@example.test', 'cp2@example.test');

insert into public.entry_agent_credentials (id, contract_id, issuer_id, issuer_kind, secret_hash, invite_hash, scopes, expires_at, revoked_at) values
  ('$g_ok',    '$c_acc', '$cp1',   'counterpart_account', '$h_ok',    null,              array['read'], clock_timestamp() + interval '1 hour', null),
  ('$g_pre',   '$c_acc', '$cp1',   'counterpart_account', '$h_pre',   repeat('8', 64),   array['read','accept'], clock_timestamp() + interval '1 hour', null),
  ('$g_own',   '$c_acc', '$owner', 'owner_account',       '$h_own',   null,              array['read'], clock_timestamp() + interval '1 hour', null),
  ('$g_scp',   '$c_acc', '$cp1',   'counterpart_account', '$h_scp',   null,              array['performance.accepted'], clock_timestamp() + interval '1 hour', null),
  ('$g_rev',   '$c_acc', '$cp1',   'counterpart_account', '$h_rev',   null,              array['read'], clock_timestamp() + interval '1 hour', clock_timestamp()),
  ('$g_exp',   '$c_acc', '$cp1',   'counterpart_account', '$h_exp',   null,              array['read'], clock_timestamp() + interval '1 millisecond', null),
  ('$g_for',   '$c_oth', '$cp2',   'counterpart_account', '$h_for',   null,              array['read'], clock_timestamp() + interval '1 hour', null),
  ('$g_cp2',   '$c_acc', '$cp2',   'counterpart_account', '$h_cp2',   null,              array['read'], clock_timestamp() + interval '1 hour', null),
  ('$g_unacc', '$c_pre', '$cp1',   'counterpart_account', '$h_unacc', null,              array['read'], clock_timestamp() + interval '1 hour', null),
  ('$g_gst',   '$c_gst', '$cp1',   'counterpart_account', '$h_gst',   null,              array['read'], clock_timestamp() + interval '1 hour', null);

-- Insert a counterpart v5 event directly via superuser (bypassing gate for read-only test fixture)
alter table public.events disable trigger user;
insert into public.events (id, type, contract_id, actor_id, payload, created_at, event_hash, prev_event_hash, hash_version, payload_hash, dod_hash, agreement_hash, credential_id, issuer_kind)
values (
  gen_random_uuid(), 'performance.accepted', '$c_acc', '$cp1',
  '{"step":1,"note":"ok","_actor_role":"counterpart_account","_role_in_agreement":"receiver","_auth_method":"entry_agent_grant","_authentication":{"assurance":"bearer_capability","credential":"entry_agent_grant","method":null,"aal":null,"seconds_since_authentication":null,"recent_authentication":false,"act_bound_authentication":false,"act_binding_mechanism":null}}'::jsonb,
  clock_timestamp(), repeat('7', 64), 'GENESIS', 5, repeat('1', 64), repeat('3', 64), repeat('5', 64), '$g_ok', 'counterpart_account'
);
alter table public.events enable trigger user;

create schema tf_cp;
create function tf_cp.read_status(p_contract uuid, p_cred uuid, p_hash text) returns text language sql as \$\$
  select r->>'status' || case when r ? 'events' or r ? 'contract' or r ? 'read_boundary' then '+data' else '' end
  from (select public.read_delegated_counterpart_deal(p_contract, p_cred, p_hash) r) s \$\$;
SQL

# Ensure g_exp is expired
sleep 0.05

# 1. Positive post-accept read + projection + _actor_role='counterpart_account' preserved
assert_eq "positive_post_accept_read" "$(q "select tf_cp.read_status('$c_acc', '$g_ok', '$h_ok')")" "ok+data"
assert_eq "no_sensitive_contract_keys" "$(q "select (r->'contract' ?| array['invite_token','guest_access_token','hirer_email','invited_hirer_email','earner_user_id','counterpart_account_id']) from (select public.read_delegated_counterpart_deal('$c_acc', '$g_ok', '$h_ok') r) s")" "f"
assert_eq "counterpart_actor_role_preserved" "$(q "select r->'events'->0->'payload'->>'_actor_role' from (select public.read_delegated_counterpart_deal('$c_acc', '$g_ok', '$h_ok') r) s")" "counterpart_account"
assert_eq "canonical_inputs_complete" "$(q "select r->'events'->0->>'canonical_inputs_complete' from (select public.read_delegated_counterpart_deal('$c_acc', '$g_ok', '$h_ok') r) s")" "true"
assert_eq "no_idempotency_key_carried" "$(q "select (r->'events'->0 ? 'idempotency_key') from (select public.read_delegated_counterpart_deal('$c_acc', '$g_ok', '$h_ok') r) s")" "f"

# 2. OD-3 A: post-accept email change does NOT break account-ID bound read
q "update auth.users set email = 'new-cp1@example.test' where id = '$cp1';" >/dev/null
assert_eq "od3_email_drift_still_ok" "$(q "select tf_cp.read_status('$c_acc', '$g_ok', '$h_ok')")" "ok+data"

# 3. Negative / refusal matrix (every refusal returns {status} alone, zero data)
assert_eq "od1_pre_accept_refused" "$(q "select tf_cp.read_status('$c_pre', '$g_unacc', '$h_unacc')")" "not_accepted"
assert_eq "od2_pre_accept_grant_cutoff" "$(q "select tf_cp.read_status('$c_acc', '$g_pre', '$h_pre')")" "invite_generation"
assert_eq "guest_accepted_deal_refused" "$(q "select tf_cp.read_status('$c_gst', '$g_gst', '$h_gst')")" "account_bound"
assert_eq "wrong_bound_counterpart_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_cp2', '$h_cp2')")" "account_bound"
assert_eq "owner_grant_cross_issuer_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_own', '$h_own')")" "issuer_kind"
assert_eq "foreign_deal_grant_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_for', '$h_for')")" "grant_unknown"
assert_eq "wrong_secret_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_ok', '$h_bad')")" "secret_mismatch"
assert_eq "malformed_secret_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_ok', 'not-hex')")" "malformed"
assert_eq "missing_read_scope_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_scp', '$h_scp')")" "scope"
assert_eq "revoked_grant_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_rev', '$h_rev')")" "revoked"
assert_eq "expired_grant_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_exp', '$h_exp')")" "expired"

# Unconfirmed account refused
q "update auth.users set email_confirmed_at = null where id = '$cp1';" >/dev/null
assert_eq "unconfirmed_account_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_ok', '$h_ok')")" "account"
q "update auth.users set email_confirmed_at = clock_timestamp() where id = '$cp1';" >/dev/null

# Banned account refused
q "update auth.users set banned_until = clock_timestamp() + interval '1 hour' where id = '$cp1';" >/dev/null
assert_eq "banned_account_refused" "$(q "select tf_cp.read_status('$c_acc', '$g_ok', '$h_ok')")" "account"
q "update auth.users set banned_until = null where id = '$cp1';" >/dev/null

# 4. Privilege checks: anon/authenticated denied, service_role allowed
assert_eq "anon_denied" "$(q "select has_function_privilege('anon', 'public.read_delegated_counterpart_deal(uuid,uuid,text)', 'EXECUTE')")" "f"
assert_eq "authenticated_denied" "$(q "select has_function_privilege('authenticated', 'public.read_delegated_counterpart_deal(uuid,uuid,text)', 'EXECUTE')")" "f"
assert_eq "service_role_allowed" "$(q "select has_function_privilege('service_role', 'public.read_delegated_counterpart_deal(uuid,uuid,text)', 'EXECUTE')")" "t"

# 5. Isolation guard: REPEATABLE READ raises TF005
rr_err=$(psql_pg <<SQL 2>&1 || true
begin isolation level repeatable read;
select public.read_delegated_counterpart_deal('$c_acc', '$g_ok', '$h_ok');
rollback;
SQL
)
echo "$rr_err" | grep -q "READ COMMITTED" || { echo "FAIL [repeatable_read_guard]: $rr_err" >&2; exit 1; }
echo "PASS [repeatable_read_guard]: rejected non-READ COMMITTED"

# ── Two-session lock-serialized races (observed via pg_blocking_pids, scoped to current_database()) ──

# Race 1: revoke holds contract lock -> read queues -> revoke commits -> both exit 0 and read returns revoked (no data)
g_r1=cccccccc-cccc-4ccc-8ccc-ccccccccccc1
h_r1=$(printf '5%.0s' {1..64})
q "insert into public.entry_agent_credentials (id, contract_id, issuer_id, issuer_kind, secret_hash, invite_hash, scopes, expires_at)
   values ('$g_r1', '$c_acc', '$cp1', 'counterpart_account', '$h_r1', null, array['read'], clock_timestamp() + interval '1 hour');" >/dev/null

start_bg race1_rev "begin; select public.revoke_entry_agent_credential('$c_acc', '$g_r1', '$cp1'); select pg_sleep(0.5); commit;"
p_rev=$LAST_BG_PID
until_true "race1_rev_holds_lock" "select exists(select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where a.datname = current_database() and a.application_name = 'race1_rev' and l.relation = 'public.contracts'::regclass and l.granted)"
start_bg race1_read "select tf_cp.read_status('$c_acc', '$g_r1', '$h_r1');"
p_read=$LAST_BG_PID
until_true "race1_read_blocked_by_rev" "select exists(select 1 from pg_stat_activity r join pg_stat_activity v on v.datname = current_database() and v.application_name = 'race1_rev' where r.datname = current_database() and r.application_name = 'race1_read' and v.pid = any(pg_blocking_pids(r.pid)))"
wait_bg "$p_rev" "race1_rev"
wait_bg "$p_read" "race1_read"
assert_eq "race1_revoke_blocks_read" "$(cat "$work/race1_read")" "revoked"

# Race 2: grant expires while read waits on contract lock -> read samples clock AFTER lock -> both exit 0 and read returns expired (no data)
g_r2=cccccccc-cccc-4ccc-8ccc-ccccccccccc2
h_r2=$(printf '6%.0s' {1..64})
q "insert into public.entry_agent_credentials (id, contract_id, issuer_id, issuer_kind, secret_hash, invite_hash, scopes, expires_at)
   values ('$g_r2', '$c_acc', '$cp1', 'counterpart_account', '$h_r2', null, array['read'], clock_timestamp() + interval '350 milliseconds');" >/dev/null

start_bg race2_hold "begin; select id from public.contracts where id = '$c_acc' for update; select pg_sleep(0.6); commit;"
p_hold=$LAST_BG_PID
until_true "race2_hold_lock" "select exists(select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where a.datname = current_database() and a.application_name = 'race2_hold' and l.relation = 'public.contracts'::regclass and l.granted)"
start_bg race2_read "select tf_cp.read_status('$c_acc', '$g_r2', '$h_r2');"
p_read2=$LAST_BG_PID
until_true "race2_read_blocked" "select exists(select 1 from pg_stat_activity r join pg_stat_activity h on h.datname = current_database() and h.application_name = 'race2_hold' where r.datname = current_database() and r.application_name = 'race2_read' and h.pid = any(pg_blocking_pids(r.pid)))"
wait_bg "$p_hold" "race2_hold"
wait_bg "$p_read2" "race2_read"
assert_eq "race2_expiry_under_lock" "$(cat "$work/race2_read")" "expired"

echo "=== ALL R12-2 SQL UNIT & RACE TESTS PASSED ==="
