#!/usr/bin/env bash
# Disposable local-only SQL unit, TS<->SQL canonical parity, and two-session
# race suite for Migration 12b (`append_delegated_counterpart_event`, Row 12 R12-4).
# Requires `trustflow-localdb` container and `deno`; never targets a URL or hosted project.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
run="$$_$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
db="trustflow_cpappend_${run}"
dump_dir="/tmp/${db}"
dump="${dump_dir}/schema.dump"
dump_list="${dump_dir}/schema.dump.list"
work="$(mktemp -d "${TMPDIR:-/tmp}/trustflowcpappend.XXXXXX")"
created_db=0
created_dump_dir=0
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
  if [[ $created_dump_dir == 1 ]]; then
    docker exec "$container" rm -rf "$dump_dir" || echo "Could not remove $dump_dir in the container" >&2
  fi
  [[ -n "$work" && -d "$work" && "$work" == */trustflowcpappend.* ]] && rm -rf "$work"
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

echo "fixture: applying migrations through 20261211130000_delegated_counterpart_append"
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
         20261211130000_delegated_counterpart_append; do
  psql_pg -1 -f - < "supabase/migrations/$m.sql" > /dev/null
done
echo "PASS [migration_apply]: 20261211130000_delegated_counterpart_append applied and self-tests passed"

owner=11111111-1111-4111-8111-111111111111
cp1=22222222-2222-4222-8222-222222222222
c_creator=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1
c_cp=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2
c_pre=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3
c_gst=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4

g_ok1=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1
g_ok2=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2
g_cp_perf=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3
g_pre=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4
g_own=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5
g_read=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb6
g_acc=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb7
g_rev=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb8
g_exp=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9
g_unacc=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb10
g_gst=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb11

h_ok1=$(printf 'a%.0s' {1..64})
h_ok2=$(printf 'b%.0s' {1..64})
h_cp_perf=$(printf 'c%.0s' {1..64})
h_pre=$(printf 'd%.0s' {1..64})
h_own=$(printf 'e%.0s' {1..64})
h_read=$(printf 'f%.0s' {1..64})
h_acc=$(printf '1%.0s' {1..64})
h_rev=$(printf '2%.0s' {1..64})
h_exp=$(printf '3%.0s' {1..64})
h_unacc=$(printf '4%.0s' {1..64})
h_gst=$(printf '5%.0s' {1..64})

# Helper to build a real TS canonical v5 proposal via deno using _shared/delegatedEvent.ts
build_proposal() {
  local contract_id="$1" performed_by="$2" type="$3" cred_id="$4" prev_hash="$5" idem_key="$6" note="$7"
  deno eval --no-lock "
    import { buildDelegatedCounterpartEventV5 } from './supabase/functions/_shared/delegatedEvent.ts';
    const contract = {
      id: '$contract_id',
      project_name: 'R12-4 Deal',
      dod: ['Deliver work'],
      amount_minor: 1000,
      currency: 'JPY',
      deadline: '2026-12-31',
      performed_by: '$performed_by',
      state: 'TERMS_ACCEPTED',
      invite_token_used_at: '2026-12-05T10:00:00.000Z',
      earner_user_id: '$owner',
      earner_display_name: 'Owner',
      counterpart_account_id: '$cp1',
    };
    const prop = await buildDelegatedCounterpartEventV5({
      type: '$type',
      contract,
      issuerId: '$cp1',
      credentialId: '$cred_id',
      clientPayload: { step: 1, note: '$note' },
      prevEventHash: '$prev_hash' === 'GENESIS' ? null : '$prev_hash',
      idempotencyKey: '$idem_key' === '' ? null : '$idem_key',
      acceptedVersion: 1,
      now: () => new Date(Date.now() - 2000),
    });
    console.log(JSON.stringify(prop));
  "
}

psql_pg > /dev/null <<SQL
insert into auth.users (id, email, is_anonymous, email_confirmed_at) values
  ('$owner', 'owner@example.test', false, clock_timestamp()),
  ('$cp1', 'cp1@example.test', false, clock_timestamp());

insert into public.contracts (id, earner_user_id, earner_display_name, project_name, dod, amount_minor, currency, deadline, performed_by, state, invite_token_used_at, counterpart_account_id, invited_hirer_email, hirer_email) values
  ('$c_creator', '$owner', 'Owner', 'R12-4 Deal', '["Deliver work"]', 1000, 'JPY', '2026-12-31', 'creator', 'AWAITING_CONFIRMATION', '2026-12-05T10:00:00Z', '$cp1', 'cp1@example.test', 'cp1@example.test'),
  ('$c_cp',      '$owner', 'Owner', 'R12-4 Deal', '["Deliver work"]', 1000, 'JPY', '2026-12-31', 'counterparty', 'TERMS_ACCEPTED', '2026-12-05T10:00:00Z', '$cp1', 'cp1@example.test', 'cp1@example.test'),
  ('$c_pre',     '$owner', 'Owner', 'R12-4 Deal', '["Deliver work"]', 1000, 'JPY', '2026-12-31', 'creator', 'AWAITING_ACCEPTANCE', null, null, 'cp1@example.test', null),
  ('$c_gst',     '$owner', 'Owner', 'R12-4 Deal', '["Deliver work"]', 1000, 'JPY', '2026-12-31', 'creator', 'TERMS_ACCEPTED', '2026-12-05T10:00:00Z', null, 'guest@example.test', 'guest@example.test');

insert into public.entry_agent_credentials (id, contract_id, issuer_id, issuer_kind, secret_hash, invite_hash, scopes, expires_at, revoked_at) values
  ('$g_ok1',     '$c_creator', '$cp1',   'counterpart_account', '$h_ok1',     null,            array['performance.accepted','performance.asserted','payment.reported'], clock_timestamp() + interval '1 hour', null),
  ('$g_ok2',     '$c_creator', '$cp1',   'counterpart_account', '$h_ok2',     null,            array['performance.accepted','payment.reported'], clock_timestamp() + interval '1 hour', null),
  ('$g_cp_perf', '$c_cp',      '$cp1',   'counterpart_account', '$h_cp_perf', null,            array['performance.asserted','performance.accepted'], clock_timestamp() + interval '1 hour', null),
  ('$g_pre',     '$c_creator', '$cp1',   'counterpart_account', '$h_pre',     repeat('8', 64), array['performance.accepted'], clock_timestamp() + interval '1 hour', null),
  ('$g_own',     '$c_creator', '$owner', 'owner_account',       '$h_own',     null,            array['performance.accepted'], clock_timestamp() + interval '1 hour', null),
  ('$g_read',    '$c_creator', '$cp1',   'counterpart_account', '$h_read',    null,            array['read'], clock_timestamp() + interval '1 hour', null),
  ('$g_acc',     '$c_creator', '$cp1',   'counterpart_account', '$h_acc',     null,            array['accept'], clock_timestamp() + interval '1 hour', null),
  ('$g_rev',     '$c_creator', '$cp1',   'counterpart_account', '$h_rev',     null,            array['performance.accepted'], clock_timestamp() + interval '1 hour', clock_timestamp()),
  ('$g_exp',     '$c_creator', '$cp1',   'counterpart_account', '$h_exp',     null,            array['performance.accepted'], clock_timestamp() + interval '1 millisecond', null),
  ('$g_unacc',   '$c_pre',     '$cp1',   'counterpart_account', '$h_unacc',   null,            array['performance.accepted'], clock_timestamp() + interval '1 hour', null),
  ('$g_gst',     '$c_gst',     '$cp1',   'counterpart_account', '$h_gst',     null,            array['performance.accepted'], clock_timestamp() + interval '1 hour', null);

-- Seed coherent acceptance events with full immutable _agreement snapshots and real agreement_hash
alter table public.events disable trigger user;
with snaps as (
  select
    c.id::text as contract_id,
    case when c.id = '$c_creator'::uuid then '$g_ok1'::uuid else '$g_cp_perf'::uuid end as cred_id,
    jsonb_build_object(
      'snapshot_version', 1,
      'project_name', c.project_name,
      'dod', coalesce(c.dod, '[]'::jsonb),
      'amount', coalesce(c.amount_minor, c.amount_jpy),
      'currency', c.currency,
      'deadline', c.deadline,
      'performed_by', coalesce(c.performed_by, 'creator'),
      'offered_by', c.earner_display_name
    ) as agr
  from public.contracts c
  where c.id in ('$c_creator'::uuid, '$c_cp'::uuid)
)
insert into public.events (id, type, contract_id, actor_id, payload, created_at, event_hash, prev_event_hash, hash_version, payload_hash, dod_hash, agreement_hash, credential_id, issuer_kind)
select
  gen_random_uuid(),
  'dod.consent_recorded',
  s.contract_id,
  '$cp1',
  jsonb_build_object('_agreement', s.agr),
  '2026-12-05T10:00:00Z',
  repeat('1', 64),
  'GENESIS',
  5,
  encode(pg_catalog.sha256(pg_catalog.convert_to(private.stable_stringify(jsonb_build_object('_agreement', s.agr)), 'UTF8')), 'hex'),
  encode(pg_catalog.sha256(pg_catalog.convert_to(private.stable_stringify('["Deliver work"]'::jsonb), 'UTF8')), 'hex'),
  encode(pg_catalog.sha256(pg_catalog.convert_to(private.stable_stringify(s.agr), 'UTF8')), 'hex'),
  s.cred_id,
  'counterpart_account'
from snaps s;
alter table public.events enable trigger user;
SQL

sleep 0.05

call_append() {
  local contract_id="$1" cred_id="$2" secret_hash="$3" prop_json="$4"
  local perf inputs ev
  perf=$(printf '%s' "$prop_json" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.performedBy)")
  inputs=$(printf '%s' "$prop_json" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.hashedInputs))")
  ev=$(printf '%s' "$prop_json" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.event))")
  psql_pg <<SQL
select r->>'status' || case when r ? 'event' then '+event' else '' end
from (
  select public.append_delegated_counterpart_event(
    '$contract_id'::uuid,
    '$cred_id'::uuid,
    '$secret_hash',
    '$perf',
    \$in\$${inputs}\$in\$::jsonb,
    \$ev\$${ev}\$ev\$::jsonb
  ) r
) s;
SQL
}

# 1. Closed v5_write_gate refuses append
tip1=$(printf '1%.0s' {1..64})
p_closed=$(build_proposal "$c_creator" "creator" "performance.accepted" "$g_ok1" "$tip1" "k-closed" "hello")
assert_eq "closed_gate_refused" "$(call_append "$c_creator" "$g_ok1" "$h_ok1" "$p_closed")" "gate_closed"

# 2. Direct v5 INSERT without ticket raises TF011
tf011_err=$(psql_pg <<SQL 2>&1 || true
insert into public.events (id, type, contract_id, actor_id, payload, created_at, event_hash, prev_event_hash, hash_version, payload_hash, dod_hash, agreement_hash, credential_id, issuer_kind)
values (gen_random_uuid(), 'performance.accepted', '$c_creator', '$cp1', '{}'::jsonb, clock_timestamp(), repeat('a', 64), '$tip1', 5, repeat('b', 64), repeat('c', 64), repeat('d', 64), '$g_ok1', 'counterpart_account');
SQL
)
echo "$tf011_err" | grep -q "has no write ticket" || fail "direct_insert_tf011: $tf011_err"
echo "PASS [direct_insert_tf011]: raised TF011"

# Open gate for positive & race tests
q "update private.v5_write_gate set open = true;" >/dev/null

# 3. Positive TS<->SQL parity append on performed_by='creator' (counterpart is receiver -> performance.accepted)
p_ok=$(build_proposal "$c_creator" "creator" "performance.accepted" "$g_ok1" "$tip1" "k-idem-1" "approved-1")
assert_eq "positive_append_creator_deal" "$(call_append "$c_creator" "$g_ok1" "$h_ok1" "$p_ok")" "appended+event"
assert_eq "positive_creator_agreement_continuity" "$(q "select (select agreement_hash from public.events where contract_id = '$c_creator' and idempotency_key = 'k-idem-1') = (select agreement_hash from public.events where contract_id = '$c_creator' and type = 'dod.consent_recorded' order by created_at asc, id asc limit 1)")" "t"

# 4. Same grant + same key + SAME payload -> replayed+event (no extra row)
assert_eq "same_grant_same_payload_replay" "$(call_append "$c_creator" "$g_ok1" "$h_ok1" "$p_ok")" "replayed+event"

# 5. Same grant + same key + DIFFERENT payload -> idempotency_key_in_use (no event disclosed)
p_diff=$(build_proposal "$c_creator" "creator" "performance.accepted" "$g_ok1" "$tip1" "k-idem-1" "DIFFERENT-NOTE")
assert_eq "same_grant_diff_payload_conflict" "$(call_append "$c_creator" "$g_ok1" "$h_ok1" "$p_diff")" "idempotency_key_in_use"

# 6. Cross-grant idempotency collision -> idempotency_key_in_use (never discloses g_ok1's event)
p_cross=$(build_proposal "$c_creator" "creator" "performance.accepted" "$g_ok2" "$tip1" "k-idem-1" "approved-1")
assert_eq "cross_grant_collision_no_disclosure" "$(call_append "$c_creator" "$g_ok2" "$h_ok2" "$p_cross")" "idempotency_key_in_use"

# 7. Positive TS<->SQL parity append on performed_by='counterparty' (counterpart is performer -> performance.asserted)
p_cp=$(build_proposal "$c_cp" "counterparty" "performance.asserted" "$g_cp_perf" "$tip1" "k-cp-1" "delivered-1")
assert_eq "positive_append_counterparty_deal" "$(call_append "$c_cp" "$g_cp_perf" "$h_cp_perf" "$p_cp")" "appended+event"
assert_eq "positive_cp_agreement_continuity" "$(q "select (select agreement_hash from public.events where contract_id = '$c_cp' and idempotency_key = 'k-cp-1') = (select agreement_hash from public.events where contract_id = '$c_cp' and type = 'dod.consent_recorded' order by created_at asc, id asc limit 1)")" "t"

# 7b. Accepted-agreement continuity fail-closed: divergent accepted _agreement snapshot -> agreement_unavailable
c_div=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5
g_div=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb12
h_div=$(printf '9%.0s' {1..64})
psql_pg > /dev/null <<SQL
insert into public.contracts (id, earner_user_id, earner_display_name, project_name, dod, amount_minor, currency, deadline, performed_by, state, invite_token_used_at, counterpart_account_id, invited_hirer_email, hirer_email)
values ('$c_div', '$owner', 'Owner', 'R12-4 Deal', '["Deliver work"]', 1000, 'JPY', '2026-12-31', 'creator', 'AWAITING_CONFIRMATION', '2026-12-05T10:00:00Z', '$cp1', 'cp1@example.test', 'cp1@example.test');
insert into public.entry_agent_credentials (id, contract_id, issuer_id, issuer_kind, secret_hash, invite_hash, scopes, expires_at)
values ('$g_div', '$c_div', '$cp1', 'counterpart_account', '$h_div', null, array['performance.accepted'], clock_timestamp() + interval '1 hour');
alter table public.events disable trigger user;
insert into public.events (id, type, contract_id, actor_id, payload, created_at, event_hash, prev_event_hash, hash_version, payload_hash, dod_hash, agreement_hash, credential_id, issuer_kind)
values (gen_random_uuid(), 'dod.consent_recorded', '$c_div', '$cp1',
  '{"_agreement":{"snapshot_version":1,"project_name":"R12-4 Deal","dod":["Deliver work"],"amount":999,"currency":"JPY","deadline":"2026-12-31","performed_by":"creator","offered_by":"Owner"}}'::jsonb,
  '2026-12-05T10:00:00Z', repeat('1', 64), 'GENESIS', 5, repeat('2', 64), repeat('3', 64), repeat('4', 64), '$g_div', 'counterpart_account');
alter table public.events enable trigger user;
SQL
p_div=$(build_proposal "$c_div" "creator" "performance.accepted" "$g_div" "$tip1" "k-div-1" "should-fail-closed")
assert_eq "divergent_accepted_snapshot_refused" "$(call_append "$c_div" "$g_div" "$h_div" "$p_div")" "agreement_unavailable"

# 8. Wrong party for event type (performance.asserted on performed_by='creator', performance.accepted on performed_by='counterparty')
tip_after=$(q "select event_hash from public.events where contract_id = '$c_creator' order by created_at desc, id desc limit 1")
p_wrong1=$(build_proposal "$c_creator" "creator" "performance.asserted" "$g_ok1" "$tip_after" "k-wrong1" "nope")
assert_eq "wrong_party_creator_deal" "$(call_append "$c_creator" "$g_ok1" "$h_ok1" "$p_wrong1")" "wrong_party_for_event_type"

tip_cp_after=$(q "select event_hash from public.events where contract_id = '$c_cp' order by created_at desc, id desc limit 1")
p_wrong2=$(build_proposal "$c_cp" "counterparty" "performance.accepted" "$g_cp_perf" "$tip_cp_after" "k-wrong2" "nope")
assert_eq "wrong_party_counterparty_deal" "$(call_append "$c_cp" "$g_cp_perf" "$h_cp_perf" "$p_wrong2")" "wrong_party_for_event_type"

# 9. Scope & allowlist refusals: read scope, accept scope, dod.consent_recorded, access.reissued
p_read=$(build_proposal "$c_creator" "creator" "performance.accepted" "$g_read" "$tip_after" "k-read" "nope")
assert_eq "read_scope_refused" "$(call_append "$c_creator" "$g_read" "$h_read" "$p_read")" "scope"
p_acc=$(build_proposal "$c_creator" "creator" "performance.accepted" "$g_acc" "$tip_after" "k-acc" "nope")
assert_eq "accept_scope_refused" "$(call_append "$c_creator" "$g_acc" "$h_acc" "$p_acc")" "scope"

# Allowlist refusal directly via resolve_counterpart_append_grant for dod.consent_recorded and access.reissued
assert_eq "consent_allowlist_refused" "$(q "select status from private.resolve_counterpart_append_grant('$c_creator', '$g_ok1', '$h_ok1', 'dod.consent_recorded', true)")" "allowlist"
assert_eq "reissue_allowlist_refused" "$(q "select status from private.resolve_counterpart_append_grant('$c_creator', '$g_ok1', '$h_ok1', 'access.reissued', true)")" "allowlist"

# 10. Generation, pre-accept, guest-accepted, cross-issuer, revoked, expired, OD-3 A email drift
p_pre=$(build_proposal "$c_creator" "creator" "performance.accepted" "$g_pre" "$tip_after" "k-pre" "nope")
assert_eq "od2_pre_accept_grant_cutoff" "$(call_append "$c_creator" "$g_pre" "$h_pre" "$p_pre")" "invite_generation"
assert_eq "pre_accept_deal_refused" "$(q "select status from private.resolve_counterpart_append_grant('$c_pre', '$g_unacc', '$h_unacc', 'performance.accepted', true)")" "not_accepted"
assert_eq "guest_accepted_deal_refused" "$(q "select status from private.resolve_counterpart_append_grant('$c_gst', '$g_gst', '$h_gst', 'performance.accepted', true)")" "account_bound"
assert_eq "owner_grant_refused" "$(q "select status from private.resolve_counterpart_append_grant('$c_creator', '$g_own', '$h_own', 'performance.accepted', true)")" "issuer_kind"
assert_eq "revoked_grant_refused" "$(q "select status from private.resolve_counterpart_append_grant('$c_creator', '$g_rev', '$h_rev', 'performance.accepted', true)")" "revoked"
assert_eq "expired_grant_refused" "$(q "select status from private.resolve_counterpart_append_grant('$c_creator', '$g_exp', '$h_exp', 'performance.accepted', true)")" "expired"

# OD-3 A: email drift post-accept still appends
q "update auth.users set email = 'drifted-cp1@example.test' where id = '$cp1';" >/dev/null
p_drift=$(build_proposal "$c_creator" "creator" "payment.reported" "$g_ok1" "$tip_after" "k-drift-1" "paid-after-email-change")
assert_eq "od3_email_drift_still_appends" "$(call_append "$c_creator" "$g_ok1" "$h_ok1" "$p_drift")" "appended+event"

# 11. Privilege checks
assert_eq "anon_denied" "$(q "select has_function_privilege('anon', 'public.append_delegated_counterpart_event(uuid,uuid,text,text,jsonb,jsonb)', 'EXECUTE')")" "f"
assert_eq "authenticated_denied" "$(q "select has_function_privilege('authenticated', 'public.append_delegated_counterpart_event(uuid,uuid,text,text,jsonb,jsonb)', 'EXECUTE')")" "f"
assert_eq "service_role_allowed" "$(q "select has_function_privilege('service_role', 'public.append_delegated_counterpart_event(uuid,uuid,text,text,jsonb,jsonb)', 'EXECUTE')")" "t"

# ── Two-session lock-serialized races (observed via pg_blocking_pids, reaped via wait_bg) ──

tip_race=$(q "select event_hash from public.events where contract_id = '$c_creator' order by created_at desc, id desc limit 1")

# Race 1: revoke-vs-append
g_r1=cccccccc-cccc-4ccc-8ccc-ccccccccccc1
h_r1=$(printf '7%.0s' {1..64})
q "insert into public.entry_agent_credentials (id, contract_id, issuer_id, issuer_kind, secret_hash, invite_hash, scopes, expires_at)
   values ('$g_r1', '$c_creator', '$cp1', 'counterpart_account', '$h_r1', null, array['payment.reported'], clock_timestamp() + interval '1 hour');" >/dev/null
p_r1=$(build_proposal "$c_creator" "creator" "payment.reported" "$g_r1" "$tip_race" "k-race1" "race1")
r1_in=$(printf '%s' "$p_r1" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.hashedInputs))")
r1_ev=$(printf '%s' "$p_r1" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.event))")

start_bg race1_rev "begin; select public.revoke_entry_agent_credential('$c_creator', '$g_r1', '$cp1'); select pg_sleep(0.5); commit;"
p_rev1=$LAST_BG_PID
until_true "race1_rev_lock" "select exists(select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where a.datname = current_database() and a.application_name = 'race1_rev' and l.relation = 'public.contracts'::regclass and l.granted)"
start_bg race1_app "select public.append_delegated_counterpart_event('$c_creator'::uuid, '$g_r1'::uuid, '$h_r1', 'creator', \$in\$${r1_in}\$in\$::jsonb, \$ev\$${r1_ev}\$ev\$::jsonb)->>'status';"
p_app1=$LAST_BG_PID
until_true "race1_app_blocked" "select exists(select 1 from pg_stat_activity r join pg_stat_activity v on v.datname = current_database() and v.application_name = 'race1_rev' where r.datname = current_database() and r.application_name = 'race1_app' and v.pid = any(pg_blocking_pids(r.pid)))"
wait_bg "$p_rev1" "race1_rev"
wait_bg "$p_app1" "race1_app"
assert_eq "race1_revoke_vs_append" "$(cat "$work/race1_app")" "revoked"

# Race 2: replay-vs-revoke (already-committed event of g_ok1 replayed while g_ok1 is revoked under lock -> must return revoked!)
r2_in=$(printf '%s' "$p_ok" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.hashedInputs))")
r2_ev=$(printf '%s' "$p_ok" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.event))")

start_bg race2_rev "begin; select public.revoke_entry_agent_credential('$c_creator', '$g_ok1', '$cp1'); select pg_sleep(0.5); commit;"
p_rev2=$LAST_BG_PID
until_true "race2_rev_lock" "select exists(select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where a.datname = current_database() and a.application_name = 'race2_rev' and l.relation = 'public.contracts'::regclass and l.granted)"
start_bg race2_rep "select public.append_delegated_counterpart_event('$c_creator'::uuid, '$g_ok1'::uuid, '$h_ok1', 'creator', \$in\$${r2_in}\$in\$::jsonb, \$ev\$${r2_ev}\$ev\$::jsonb)->>'status';"
p_rep2=$LAST_BG_PID
until_true "race2_rep_blocked" "select exists(select 1 from pg_stat_activity r join pg_stat_activity v on v.datname = current_database() and v.application_name = 'race2_rev' where r.datname = current_database() and r.application_name = 'race2_rep' and v.pid = any(pg_blocking_pids(r.pid)))"
wait_bg "$p_rev2" "race2_rev"
wait_bg "$p_rep2" "race2_rep"
assert_eq "race2_replay_vs_revoke" "$(cat "$work/race2_rep")" "revoked"

# Race 3: expiry-while-waiting on contracts FOR UPDATE (prove grant is LIVE while blocked, then expires before release)
g_r3=cccccccc-cccc-4ccc-8ccc-ccccccccccc3
h_r3=$(printf '8%.0s' {1..64})
q "insert into public.entry_agent_credentials (id, contract_id, issuer_id, issuer_kind, secret_hash, invite_hash, scopes, expires_at)
   values ('$g_r3', '$c_creator', '$cp1', 'counterpart_account', '$h_r3', null, array['payment.reported'], clock_timestamp() + interval '1.2 seconds');" >/dev/null
p_r3=$(build_proposal "$c_creator" "creator" "payment.reported" "$g_r3" "$tip_race" "k-race3" "race3")
r3_in=$(printf '%s' "$p_r3" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.hashedInputs))")
r3_ev=$(printf '%s' "$p_r3" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.event))")

start_bg race3_hold "begin; select id from public.contracts where id = '$c_creator' for update; select pg_sleep(1.8); commit;"
p_hold3=$LAST_BG_PID
until_true "race3_hold_lock" "select exists(select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where a.datname = current_database() and a.application_name = 'race3_hold' and l.relation = 'public.contracts'::regclass and l.granted)"
start_bg race3_app "select public.append_delegated_counterpart_event('$c_creator'::uuid, '$g_r3'::uuid, '$h_r3', 'creator', \$in\$${r3_in}\$in\$::jsonb, \$ev\$${r3_ev}\$ev\$::jsonb)->>'status';"
p_app3=$LAST_BG_PID
until_true "race3_app_blocked" "select exists(select 1 from pg_stat_activity r join pg_stat_activity h on h.datname = current_database() and h.application_name = 'race3_hold' where r.datname = current_database() and r.application_name = 'race3_app' and h.pid = any(pg_blocking_pids(r.pid)))"
assert_eq "race3_live_while_blocked" "$(q "select clock_timestamp() < expires_at from public.entry_agent_credentials where id = '$g_r3'")" "t"
wait_bg "$p_hold3" "race3_hold"
wait_bg "$p_app3" "race3_app"
assert_eq "race3_expiry_under_lock" "$(cat "$work/race3_app")" "expired"

echo "=== ALL R12-4 SQL UNIT, PARITY & RACE TESTS PASSED ==="
