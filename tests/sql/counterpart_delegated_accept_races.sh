#!/usr/bin/env bash
# Disposable local-only two-session suite for R11-4: the counterpart one-shot
# accept (20261209130000) under concurrent normal operations. Requires the
# trustflow-localdb container (127.0.0.1 only), deno, jq and perl; never targets
# a URL or a hosted project. Synthetic fixtures only.
#
# Each race: session A runs its operation inside an open transaction and holds
# it for 3 s; session B starts 1 s later and runs the competing operation. B is
# required to have WAITED (>= 1 s), proving the two really overlapped. Then the
# outcome is checked: exactly one acceptance per deal, no fork, no ticket left,
# the contract consistent with the winner, and no deadlock in either session.
#
# Races (as planned in T391, R11-4): accept vs accept (a retry of the same
# request, and two grants of one account); accept vs guest accept, both orders;
# accept vs revoke, both orders; accept vs invite reissue, both orders; accept
# vs an account email change, both orders.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
db="trustflow_r114_$$"
dump="/tmp/${db}.dump"
work="$(mktemp -d "${TMPDIR:-/tmp}/trustflowr114.XXXXXX")"
cleanup() {
  docker exec "$container" dropdb -U supabase_admin --if-exists --force "$db" >/dev/null 2>&1 || echo "Could not drop disposable database $db" >&2
  docker exec "$container" rm -f "$dump" "$dump.list" || true
  rm -rf "$work"
}
trap cleanup EXIT
pass=0
fail() { echo "FAIL $*" >&2; exit 1; }
expect() { [[ "$2" == "$1" ]] || fail "$3: expected [$1], got [$2]"; pass=$((pass + 1)); }
psql_db() { docker exec -i "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 "$@"; }
q() { psql_db -c "$1"; }
ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time() * 1000'; }

# ── Fixture (as tests/sql/counterpart_delegated_accept.sh) ───────────────────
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
last="$(docker exec "$container" psql -X -qAt -U postgres -d postgres -c 'select max(version) from supabase_migrations.schema_migrations')"
[[ "$last" =~ ^[0-9]{14}$ ]] || fail "fixture: unreadable migration history ($last)"
for f in supabase/migrations/*.sql; do
  [[ "$(basename "$f" | cut -c1-14)" > "$last" ]] || continue
  psql_db -1 -f - < "$f" > /dev/null || fail "migration $(basename "$f")"
done
q "update private.v5_write_gate set open = true" > /dev/null
echo "fixture: migrations after $last applied; v5 gate opened in $db only"

owner=11111111-1111-4111-8111-111111111111
cp=22222222-2222-4222-8222-222222222222
psql_db > /dev/null <<SQL
insert into auth.users(id,email,is_anonymous,email_confirmed_at) values
 ('$owner','owner-r114@example.test',false,clock_timestamp()),
 ('$cp','cp-r114@example.test',false,clock_timestamp());
create schema t;
create function t.mk(p_id uuid, p_invite uuid) returns void language sql as \$f\$
  insert into public.contracts(id, earner_user_id, project_name, dod, amount_minor, currency, deadline,
    performed_by, earner_display_name, invited_hirer_email, invite_token, invite_token_expires_at)
  values (p_id, '$owner', 'R11-4 race deal', '["Deliver"]', 1000, 'CAD', '2026-12-20', 'creator', 'Owner',
    'cp-r114@example.test', p_invite, clock_timestamp() + interval '1 day')
\$f\$;
create function t.grant(p_id uuid, p_contract uuid, p_secret text, p_invite text) returns text language sql as \$f\$
  select public.issue_entry_agent_credential(p_id, p_contract, '$cp', 'counterpart_account',
    encode(sha256(convert_to(p_secret, 'UTF8')), 'hex'), array['read','accept'], clock_timestamp() + interval '1 day', p_invite)->>'status'
\$f\$;
SQL

cid() { printf 'c0000000-0000-4000-8000-%012d' "$1"; }
inv() { printf 'a0000000-0000-4000-8000-%012d' "$1"; }
gid() { printf 'b0000000-0000-4000-8000-%012d' "$1"; }
deal() { q "select t.mk('$(cid "$1")', '$(inv "$1")')" > /dev/null; }
grant() { expect issued "$(q "select t.grant('$(gid "$2")', '$(cid "$1")', 'secret-$2', '$(inv "$1")')")" "issue grant $2"; }

# The agent's request, built by the real TS builder from the row as read NOW
# (before the race, as the Edge route would have read it): SQL text in a file.
agent_sql() { # agent_sql <deal> <grant> <out-file>
  q "select to_jsonb(c) from public.contracts c where c.id = '$(cid "$1")'" > "$work/c.json"
  jq -n --slurpfile c "$work/c.json" --arg i "$cp" --arg g "$(gid "$2")" \
    '{contract: $c[0], issuerId: $i, issuerEmail: "cp-r114@example.test", credentialId: $g, counterpartyName: "Agent", tip: null}' \
    | deno run --no-lock --quiet tests/sql/counterpart_accept_proposal.ts build > "$work/p-$2.json"
  local xmin; xmin="$(q "select xmin::text from public.contracts where id = '$(cid "$1")'")"
  echo "select 'agent:' || (public.accept_invitation_delegated('$(inv "$1")', '$(gid "$2")',
    encode(sha256(convert_to('secret-$2', 'UTF8')), 'hex'), '$xmin', '$(jq -r .digest "$work/p-$2.json")',
    \$n\$Agent\$n\$, \$e\$$(jq -c .event "$work/p-$2.json")\$e\$::jsonb)->>'status');" > "$3"
}
guest_sql() { # guest_sql <deal> <out-file>: the legacy guest accept, built by the real TS builder
  q "select to_jsonb(c) from public.contracts c where c.id = '$(cid "$1")'" > "$work/c.json"
  jq -n --slurpfile c "$work/c.json" '{contract: $c[0], email: "guest-r114@example.test", tip: null}' \
    | deno run --no-lock --quiet tests/sql/counterpart_accept_proposal.ts guest > "$work/g.json"
  local xmin; xmin="$(q "select xmin::text from public.contracts where id = '$(cid "$1")'")"
  echo "select 'guest:' || (public.accept_invitation('$(inv "$1")', 'guest-r114@example.test', gen_random_uuid()::text,
    clock_timestamp() + interval '30 days', '$xmin', 'GENESIS', \$e\$$(jq -c .event "$work/g.json")\$e\$::jsonb)->>'status');" > "$2"
}
receipt() { # receipt <deal> <grant>
  q "select public.counterpart_accept_receipt('$(inv "$1")', '$(gid "$2")',
       encode(sha256(convert_to('secret-$2', 'UTF8')), 'hex'), '$(jq -r .digest "$work/p-$2.json")', \$n\$Agent\$n\$)"
}

# race <label> <A-sql-file> <B-sql-file>: A holds its transaction 3 s; B starts 1 s in.
race() {
  { echo 'begin;'; cat "$2"; echo "select pg_sleep(3); commit;"; } > "$work/a.sql"
  psql_db < "$work/a.sql" > "$work/a.out" 2>&1 &
  local apid=$!
  sleep 1
  local t0 t1; t0="$(ms)"
  psql_db < "$3" > "$work/b.out" 2>&1 || true
  t1="$(ms)"
  wait "$apid" || true
  ! grep -qi deadlock "$work/a.out" "$work/b.out" || fail "$1: deadlock"
  [[ $((t1 - t0)) -ge 1000 ]] || fail "$1: B did not wait for A ($((t1 - t0)) ms): no overlap"
  A="$(grep -E '^(agent|guest|revoked|updated):' "$work/a.out" || cat "$work/a.out")"
  B="$(grep -E '^(agent|guest|revoked|updated):' "$work/b.out" || cat "$work/b.out")"
  echo "  $1: A=[$A] B=[$B] (B waited $((t1 - t0)) ms)"
}
one_acceptance() { # one_acceptance <deal> <expected hash_version> <label>
  expect "1|$2" "$(q "select count(*) || '|' || max(hash_version) from public.events
     where contract_id = '$(cid "$1")' and type = 'dod.consent_recorded'")" "$3: exactly one acceptance"
  expect 0 "$(q "select count(*) from (select prev_event_hash from public.events where contract_id = '$(cid "$1")'
     group by prev_event_hash having count(*) > 1) f")" "$3: no fork"
}
untouched() { # untouched <deal> <label>
  expect "|0|0" "$(q "select coalesce(invite_token_used_at::text,'') || '|' || (counterpart_account_id is not null)::int
      || '|' || (select count(*) from public.events e where e.contract_id = c.id::text) from public.contracts c where c.id = '$(cid "$1")'")" "$2: nothing written"
}

# ── R1. The same request twice (a retry while the first is in flight) ────────
deal 1; grant 1 1
agent_sql 1 1 "$work/r1.sql"
race 'R1 accept vs the same accept' "$work/r1.sql" "$work/r1.sql"
expect 'agent:accepted' "$A" 'R1 first'; expect 'agent:already_used' "$B" 'R1 retry'
expect "replayed|$(q "select id from public.events where contract_id = '$(cid 1)'")" "$(receipt 1 1 | jq -r '.status + "|" + .event.id')" 'R1 retry gets the receipt of the one acceptance'
one_acceptance 1 5 R1

# ── R2. Two grants of the same account accept at once ───────────────────────
deal 2; grant 2 21; grant 2 22
agent_sql 2 21 "$work/r2a.sql"; agent_sql 2 22 "$work/r2b.sql"
race 'R2 accept vs accept (two grants)' "$work/r2a.sql" "$work/r2b.sql"
expect 'agent:accepted' "$A" 'R2 first grant'; expect 'agent:already_used' "$B" 'R2 second grant'
expect replayed "$(receipt 2 21 | jq -r .status)" 'R2 winner receipt'
expect not_found "$(receipt 2 22 | jq -r .status)" 'R2 the other grant has no receipt'
one_acceptance 2 5 R2

# ── R3/R4. Agent vs guest acceptance, both orders ───────────────────────────
deal 3; grant 3 3
guest_sql 3 "$work/g3.sql"; agent_sql 3 3 "$work/a3.sql"
race 'R3 guest first, agent second' "$work/g3.sql" "$work/a3.sql"
expect 'guest:accepted' "$A" 'R3 guest'; expect 'agent:already_used' "$B" 'R3 agent'
expect not_found "$(receipt 3 3 | jq -r .status)" 'R3 agent has no receipt for a guest acceptance'
expect "guest-r114@example.test|" "$(q "select hirer_email || '|' || coalesce(counterpart_account_id::text,'') from public.contracts where id = '$(cid 3)'")" 'R3 contract is the guest'"'"'s'
one_acceptance 3 4 R3
deal 4; grant 4 4
agent_sql 4 4 "$work/a4.sql"; guest_sql 4 "$work/g4.sql"
race 'R4 agent first, guest second' "$work/a4.sql" "$work/g4.sql"
expect 'agent:accepted' "$A" 'R4 agent'; expect 'guest:already_used' "$B" 'R4 guest'
expect "cp-r114@example.test|$cp|true" "$(q "select hirer_email || '|' || counterpart_account_id || '|' || (guest_access_token is null) from public.contracts where id = '$(cid 4)'")" 'R4 contract is the account'"'"'s, no guest token'
one_acceptance 4 5 R4

# ── R5/R6. Accept vs revoke, both orders ────────────────────────────────────
deal 5; grant 5 5
echo "select 'revoked:' || (public.revoke_entry_agent_credential('$(cid 5)', '$(gid 5)', '$cp')->>'status');" > "$work/v5.sql"
agent_sql 5 5 "$work/a5.sql"
race 'R5 revoke first, accept second' "$work/v5.sql" "$work/a5.sql"
expect 'revoked:revoked' "$A" 'R5 revoke'; expect 'agent:revoked' "$B" 'R5 accept refused after the revoke'
untouched 5 R5
deal 6; grant 6 6
agent_sql 6 6 "$work/a6.sql"
echo "select 'revoked:' || (public.revoke_entry_agent_credential('$(cid 6)', '$(gid 6)', '$cp')->>'status');" > "$work/v6.sql"
race 'R6 accept first, revoke second' "$work/a6.sql" "$work/v6.sql"
expect 'agent:accepted' "$A" 'R6 accept'; expect 'revoked:revoked' "$B" 'R6 revoke completes after'
expect revoked "$(receipt 6 6 | jq -r .status)" 'R6 receipt refused once revoked; the acceptance stands'
one_acceptance 6 5 R6

# ── R7/R8. Accept vs invite reissue, both orders ────────────────────────────
deal 7; grant 7 7
echo "with u as (update public.contracts set invite_token = '$(inv 70)' where id = '$(cid 7)' returning 1) select 'updated:' || count(*) from u;" > "$work/i7.sql"
agent_sql 7 7 "$work/a7.sql"
race 'R7 reissue first, accept second' "$work/i7.sql" "$work/a7.sql"
expect 'updated:1' "$A" 'R7 reissue'; expect 'agent:invite_unknown' "$B" 'R7 accept with the replaced invite'
untouched 7 R7
deal 8; grant 8 8
agent_sql 8 8 "$work/a8.sql"
echo "with u as (update public.contracts set invite_token = '$(inv 80)' where id = '$(cid 8)' returning 1) select 'updated:' || count(*) from u;" > "$work/i8.sql"
race 'R8 accept first, reissue second' "$work/a8.sql" "$work/i8.sql"
expect 'agent:accepted' "$A" 'R8 accept'; expect 'updated:1' "$B" 'R8 reissue completes after'
expect "$cp|true" "$(q "select counterpart_account_id || '|' || (invite_token_used_at is not null) from public.contracts where id = '$(cid 8)'")" 'R8 acceptance stands'
one_acceptance 8 5 R8

# ── R9/R10. Accept vs an account email change, both orders ──────────────────
deal 9; grant 9 9
echo "with u as (update auth.users set email = 'moved-r114@example.test' where id = '$cp' returning 1) select 'updated:' || count(*) from u;" > "$work/e9.sql"
agent_sql 9 9 "$work/a9.sql"
race 'R9 email change first, accept second' "$work/e9.sql" "$work/a9.sql"
expect 'updated:1' "$A" 'R9 email change'; expect 'agent:account_email' "$B" 'R9 accept sees the new email (C3)'
untouched 9 R9
q "update auth.users set email = 'cp-r114@example.test' where id = '$cp'" > /dev/null
deal 10; grant 10 10
agent_sql 10 10 "$work/a10.sql"
echo "with u as (update auth.users set email = 'moved-r114@example.test' where id = '$cp' returning 1) select 'updated:' || count(*) from u;" > "$work/e10.sql"
race 'R10 accept first, email change second' "$work/a10.sql" "$work/e10.sql"
expect 'agent:accepted' "$A" 'R10 accept'; expect 'updated:1' "$B" 'R10 email change completes after'
expect 'cp-r114@example.test' "$(q "select hirer_email from public.contracts where id = '$(cid 10)'")" 'R10 records the email at accept time'
one_acceptance 10 5 R10
q "update auth.users set email = 'cp-r114@example.test' where id = '$cp'" > /dev/null

# ── Consistency of every resulting record ───────────────────────────────────
expect 0 "$(q "select count(*) from private.v5_write_tickets")" 'no write ticket left behind'
for d in 1 2 4 6 8 10; do
  q "select to_jsonb(e) from public.events e where e.contract_id = '$(cid "$d")' and e.type = 'dod.consent_recorded'" > "$work/row.json"
  q "select to_jsonb(c) from public.contracts c where c.id = '$(cid "$d")'" > "$work/c.json"
  g="$(jq -r .credential_id "$work/row.json" | sed 's/.*-0*//')"
  expect "match|true|true|true" "$(jq -n --slurpfile r "$work/row.json" --slurpfile p "$work/p-$g.json" --slurpfile c "$work/c.json" \
    '{row: $r[0], proposal: $p[0].event, contract: $c[0]}' | deno run --no-lock --quiet tests/sql/counterpart_accept_proposal.ts verify)" \
    "deal $d: the stored acceptance verifies in TS and equals the winner's proposal"
done
echo "ALL PASS ($pass checks)"
