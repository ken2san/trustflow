#!/usr/bin/env bash
# Disposable local-only SQL unit suite for Migration 12c
# (`reissue_guest_access` OD-4 A guard + `lookup_guest_contract_by_token` OD-5b RPC).
# Requires `trustflow-localdb` container; never targets a URL or hosted project.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
run="$$_$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
db="trustflow_r12c_${run}"
dump_dir="/tmp/${db}"
dump="${dump_dir}/schema.dump"
dump_list="${dump_dir}/schema.dump.list"
work="$(mktemp -d "${TMPDIR:-/tmp}/trustflowr12c.XXXXXX")"
created_db=0
created_dump_dir=0
cleanup() {
  if [[ $created_db == 1 ]]; then
    docker exec "$container" dropdb -U supabase_admin --if-exists --force "$db" >/dev/null 2>&1 || echo "Could not drop disposable database $db" >&2
  fi
  if [[ $created_dump_dir == 1 ]]; then
    docker exec "$container" rm -rf "$dump_dir" || echo "Could not remove $dump_dir in the container" >&2
  fi
  [[ -n "$work" && -d "$work" && "$work" == */trustflowr12c.* ]] && rm -rf "$work"
}
trap cleanup EXIT

fail() { echo "FAIL $*" >&2; exit 1; }
psql_pg() { docker exec -i "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 "$@"; }
q() { psql_pg <<< "$1"; }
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
docker exec "$container" mkdir "$dump_dir" || fail "fixture: $dump_dir already exists in the container (not ours)"
created_dump_dir=1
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
if [[ "$(cat "$work/excluded")" != "$reviewed" ]]; then
  fail "fixture: event triggers differ from the reviewed set"
fi
awk '!($4 == "EVENT" && $5 == "TRIGGER")' "$work/toc.full" > "$work/toc.list"
docker cp "$work/toc.list" "$container:$dump_list"
docker exec "$container" pg_restore -U supabase_admin -d "$db" --exit-on-error -L "$dump_list" "$dump" >/dev/null

echo "fixture: applying migrations through 20261211140000_row12_reissue_and_guest_lookup"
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
         20261211120000_delegated_counterpart_read \
         20261211130000_delegated_counterpart_append \
         20261211140000_row12_reissue_and_guest_lookup; do
  psql_pg -1 -f - < "supabase/migrations/$m.sql" > /dev/null
done
echo "PASS [migration_apply]: 20261211140000_row12_reissue_and_guest_lookup applied and self-tests passed"

owner=11111111-1111-4111-8111-111111111111
other=11111111-1111-4111-8111-111111111112
cp1=22222222-2222-4222-8222-222222222222
c_cp=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1
c_gst=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2
c_pre=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3
tok_gst=33333333-3333-4333-8333-333333333331
tok_new=33333333-3333-4333-8333-333333333332
tok_unk=33333333-3333-4333-8333-333333333339

psql_pg > /dev/null <<SQL
insert into auth.users (id, email, is_anonymous, email_confirmed_at) values
  ('$owner', 'owner@example.test', false, clock_timestamp()),
  ('$other', 'other@example.test', false, clock_timestamp()),
  ('$cp1',   'cp1@example.test',   false, clock_timestamp());

insert into public.contracts (id, earner_user_id, earner_display_name, project_name, dod, amount_minor, currency, deadline, performed_by, state, invite_token_used_at, counterpart_account_id, invited_hirer_email, hirer_email, guest_access_token, guest_access_token_expires_at) values
  ('$c_cp',  '$owner', 'Owner', 'CP Deal',    '["Deliver"]', 1000, 'JPY', '2026-12-31', 'creator', 'TERMS_ACCEPTED', '2026-12-05T10:00:00Z', '$cp1', 'cp1@example.test', 'cp1@example.test', null, null),
  ('$c_gst', '$owner', 'Owner', 'Guest Deal', '["Deliver"]', 2000, 'JPY', '2026-12-31', 'creator', 'TERMS_ACCEPTED', '2026-12-05T10:00:00Z', null,   'gst@example.test', 'gst@example.test', '$tok_gst', '2027-03-05T10:00:00Z'),
  ('$c_pre', '$owner', 'Owner', 'Pre Deal',   '["Deliver"]', 3000, 'JPY', '2026-12-31', 'creator', 'AWAITING_ACCEPTANCE', null, null, 'pre@example.test', null, null, null);
SQL

ev_cp=$(cat <<JSON
{"id":"44444444-4444-4444-8444-444444444441","type":"access.reissued","contract_id":"$c_cp","actor_id":"$owner","payload":{},"created_at":"2026-12-05T10:05:00.000Z","event_hash":"$(printf 'a%.0s' {1..64})","prev_event_hash":"GENESIS","hash_version":4,"dod_hash":"$(printf 'b%.0s' {1..64})","payload_hash":"$(printf 'c%.0s' {1..64})","agreement_hash":"$(printf 'd%.0s' {1..64})"}
JSON
)
ev_gst=$(cat <<JSON
{"id":"44444444-4444-4444-8444-444444444442","type":"access.reissued","contract_id":"$c_gst","actor_id":"$owner","payload":{},"created_at":"2026-12-05T10:05:00.000Z","event_hash":"$(printf 'e%.0s' {1..64})","prev_event_hash":"GENESIS","hash_version":4,"dod_hash":"$(printf 'b%.0s' {1..64})","payload_hash":"$(printf 'c%.0s' {1..64})","agreement_hash":"$(printf 'd%.0s' {1..64})"}
JSON
)

# 1. OD-4 A: reissue_guest_access refuses counterpart-account-bound deal
assert_eq "reissue_refuses_counterpart_bound" "$(q "select public.reissue_guest_access('$c_cp', '$owner', '$tok_new', '2027-03-05T10:05:00Z', 'GENESIS', '$ev_cp'::jsonb)->>'status'")" "counterpart_account_bound"
assert_eq "counterpart_bound_token_untouched" "$(q "select guest_access_token is null from public.contracts where id = '$c_cp'")" "t"
assert_eq "counterpart_bound_no_event_written" "$(q "select count(*) from public.events where contract_id = '$c_cp'")" "0"

# 2. reissue_guest_access still works on guest-accepted deal
assert_eq "reissue_allows_guest_deal" "$(q "select public.reissue_guest_access('$c_gst', '$owner', '$tok_new', '2027-03-05T10:05:00Z', 'GENESIS', '$ev_gst'::jsonb)->>'status'")" "reissued"
assert_eq "guest_deal_token_rotated" "$(q "select guest_access_token::text from public.contracts where id = '$c_gst'")" "$tok_new"
assert_eq "guest_deal_reissue_event_written" "$(q "select count(*) from public.events where contract_id = '$c_gst' and type = 'access.reissued'")" "1"

# 3. Pre-accept and non-owner refusals preserved
assert_eq "reissue_refuses_pre_accept" "$(q "select public.reissue_guest_access('$c_pre', '$owner', '$tok_new', '2027-03-05T10:05:00Z', 'GENESIS', '$ev_gst'::jsonb)->>'status'")" "not_accepted"
assert_eq "reissue_refuses_non_owner" "$(q "select public.reissue_guest_access('$c_gst', '$other', '$tok_new', '2027-03-05T10:05:00Z', 'GENESIS', '$ev_gst'::jsonb)->>'status'")" "not_owner"

# 4. REPEATABLE READ guard on reissue_guest_access
rr_err=$(psql_pg <<SQL 2>&1 || true
begin isolation level repeatable read;
select public.reissue_guest_access('$c_cp', '$owner', '$tok_new', '2027-03-05T10:05:00Z', 'GENESIS', '$ev_cp'::jsonb);
rollback;
SQL
)
echo "$rr_err" | grep -q "READ COMMITTED" || fail "reissue_repeatable_read: $rr_err"
echo "PASS [reissue_repeatable_read]: rejected non-READ COMMITTED"

# 5. OD-5b: lookup_guest_contract_by_token
assert_eq "lookup_old_token_null" "$(q "select public.lookup_guest_contract_by_token('$tok_gst'::uuid) is null")" "t"
assert_eq "lookup_unknown_token_null" "$(q "select public.lookup_guest_contract_by_token('$tok_unk'::uuid) is null")" "t"
assert_eq "lookup_null_token_null" "$(q "select public.lookup_guest_contract_by_token(null::uuid) is null")" "t"
assert_eq "lookup_new_token_id" "$(q "select public.lookup_guest_contract_by_token('$tok_new'::uuid)->>'id'")" "$c_gst"
assert_eq "lookup_exact_14_keys_no_secrets" "$(q "select (select array_agg(k order by k) from jsonb_object_keys(public.lookup_guest_contract_by_token('$tok_new'::uuid)) k) = array['amount_jpy','amount_minor','counterpart_account_id','currency','deadline','dod','earner_display_name','earner_user_id','guest_access_token_expires_at','hirer_email','id','performed_by','project_name','state']")" "t"

# 6. Privilege checks
assert_eq "reissue_anon_denied" "$(q "select has_function_privilege('anon', 'public.reissue_guest_access(uuid,uuid,text,timestamptz,text,jsonb)', 'EXECUTE')")" "f"
assert_eq "reissue_authenticated_denied" "$(q "select has_function_privilege('authenticated', 'public.reissue_guest_access(uuid,uuid,text,timestamptz,text,jsonb)', 'EXECUTE')")" "f"
assert_eq "reissue_service_role_allowed" "$(q "select has_function_privilege('service_role', 'public.reissue_guest_access(uuid,uuid,text,timestamptz,text,jsonb)', 'EXECUTE')")" "t"
assert_eq "lookup_anon_denied" "$(q "select has_function_privilege('anon', 'public.lookup_guest_contract_by_token(uuid)', 'EXECUTE')")" "f"
assert_eq "lookup_authenticated_denied" "$(q "select has_function_privilege('authenticated', 'public.lookup_guest_contract_by_token(uuid)', 'EXECUTE')")" "f"
assert_eq "lookup_service_role_allowed" "$(q "select has_function_privilege('service_role', 'public.lookup_guest_contract_by_token(uuid)', 'EXECUTE')")" "t"

echo "=== ALL R12-5 MIGRATION 12c SQL TESTS PASSED ==="
