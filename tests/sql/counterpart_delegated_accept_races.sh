#!/usr/bin/env bash
# Disposable local-only two-session suite for R11-4: the counterpart one-shot
# accept (20261209130000) under concurrent normal operations. Requires the
# trustflow-localdb container (127.0.0.1 only), deno, jq and perl; never targets
# a URL or a hosted project. Synthetic fixtures only.
#
# OVERLAP IS OBSERVED, NOT INFERRED FROM TIME (Codex R11-4 NO-GO 1). Session A
# reads its SQL from a FIFO the driver controls: the driver sends A's operation
# inside an open transaction, waits for A's result line AND for A to be "idle in
# transaction", then starts session B, then waits until PostgreSQL itself
# reports B blocked by A (pg_blocking_pids(B) contains A's pid). Only then does
# the driver send A's COMMIT. Both sessions must exit 0.
#
# THE EXPECTED OUTCOME IS DECLARED BY THE SCENARIO (NO-GO 2): the winner's
# request (its event id and hash, its grant) or the guest's, and the exact
# contract / invite / account / guest-access state that follows; for a refused
# race, the acceptance fields must equal their snapshot from before the race.
#
# FIXTURE HYGIENE (NO-GO 3): a unique database name checked absent before
# creation; cleanup touches only what this run created; the migrations to apply
# are pinned and checked before any is applied.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
run="$$_$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
db="trustflow_r114_${run}"
dump="/tmp/${db}.dump"
work="$(mktemp -d "${TMPDIR:-/tmp}/trustflowr114.XXXXXX")"
created_db=0
created_dump=0
bg_pids=()
cleanup() {
  local p
  # Bash 3.2 (macOS /bin/bash) treats an empty "${a[@]}" as unbound under
  # set -u; the +-expansion yields nothing for zero children instead.
  for p in ${bg_pids[@]+"${bg_pids[@]}"}; do kill "$p" 2>/dev/null || true; done
  if [[ $created_db == 1 ]]; then
    docker exec "$container" dropdb -U supabase_admin --if-exists --force "$db" >/dev/null 2>&1 || echo "Could not drop disposable database $db" >&2
  fi
  if [[ $created_dump == 1 ]]; then
    docker exec "$container" rm -f "$dump" "$dump.list" || echo "Could not remove $dump in the container" >&2
  fi
  [[ -n "$work" && -d "$work" && "$work" == */trustflowr114.* ]] && rm -rf "$work"
}
trap cleanup EXIT
pass=0
fail() { echo "FAIL $*" >&2; exit 1; }
expect() { [[ "$2" == "$1" ]] || fail "$3: expected [$1], got [$2]"; pass=$((pass + 1)); }
psql_db() { docker exec -i "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 "$@"; }
q() { psql_db -c "$1"; }

# ── Fixture: unique, owned, pinned ──────────────────────────────────────────
[[ "$(docker exec "$container" psql -X -qAt -U supabase_admin -d postgres -c "select count(*) from pg_database where datname = '$db'")" == 0 ]] \
  || fail "fixture: $db already exists (not ours; not touched)"
docker exec "$container" createdb -U supabase_admin -O postgres "$db"
created_db=1
echo "fixture: database $db (owned by this run)"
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
[[ "$(cat "$work/excluded")" == "$reviewed" ]] || fail 'fixture: event triggers differ from the reviewed set'
awk '!($4 == "EVENT" && $5 == "TRIGGER")' "$work/toc.full" > "$work/toc.list"
docker cp "$work/toc.list" "$container:$dump.list"
docker exec "$container" pg_restore -U supabase_admin -d "$db" --exit-on-error -L "$dump.list" "$dump"

# The pinned base and the exact migrations allowed on top of it. Anything
# else (a new file, a missing one, another base) stops the run before apply.
base=20261118010000
pinned='20261118214020_entry_agent_credentials.sql
20261120090000_create_entry_contract.sql
20261120180000_close_contract_client_insert.sql
20261122130000_events_v5_authority_columns.sql
20261124120000_entry_agent_resolver.sql
20261124130000_delegated_owner_append.sql
20261124231214_delegated_owner_read.sql
20261125214511_drop_v5_check.sql
20261201120000_entry_credential_caps.sql
20261209120000_counterpart_accept_canonical.sql
20261209130000_counterpart_delegated_accept.sql'
last="$(docker exec "$container" psql -X -qAt -U postgres -d postgres -c 'select max(version) from supabase_migrations.schema_migrations')"
[[ "$last" == "$base" ]] || fail "fixture: local history ends at [$last], pinned base is $base"
ls supabase/migrations | awk -v b="$base" 'substr($0,1,14) > b' > "$work/newer"
[[ "$(cat "$work/newer")" == "$pinned" ]] || { diff <(printf '%s\n' "$pinned") "$work/newer" >&2 || true; fail 'fixture: migrations after the base differ from the pinned list'; }
while read -r m; do
  psql_db -1 -f - < "supabase/migrations/$m" > /dev/null || fail "migration $m"
done < "$work/newer"
q "update private.v5_write_gate set open = true" > /dev/null
echo "fixture: $db created by this run; base $base + $(wc -l < "$work/newer" | tr -d ' ') pinned migrations applied; v5 gate opened in $db only"

owner=11111111-1111-4111-8111-111111111111
cp=22222222-2222-4222-8222-222222222222
psql_db > /dev/null <<SQL
insert into auth.users(id,email,is_anonymous,email_confirmed_at) values
 ('$owner','owner-r114@example.test',false,clock_timestamp()),
 ('$cp','CP-r114@Example.test',false,clock_timestamp());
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
-- The acceptance-relevant state of one deal, as one comparable line.
create function t.state(p_id uuid) returns text language sql as \$f\$
  select concat_ws('|', c.invite_token, coalesce(c.invite_token_used_at::text, '-'), coalesce(c.counterpart_account_id::text, '-'),
    coalesce(c.hirer_email, '-'), c.state, (c.guest_access_token is null)::text, (c.guest_access_token_expires_at is null)::text,
    (select count(*) from public.events e where e.contract_id = c.id::text))
  from public.contracts c where c.id = p_id
\$f\$;
SQL

# Fault injection for tests/sql/counterpart_delegated_accept_races_cleanup_check.sh:
# fail after the whole fixture exists but before any race (no child yet).
[[ "${TF_FIXTURE_FAULT:-}" != after_fixture ]] || fail 'FAULT-INJECTED: after_fixture'

cid() { printf 'c0000000-0000-4000-8000-%012d' "$1"; }
inv() { printf 'a0000000-0000-4000-8000-%012d' "$1"; }
gid() { printf 'b0000000-0000-4000-8000-%012d' "$1"; }
deal() { q "select t.mk('$(cid "$1")', '$(inv "$1")')" > /dev/null; }
grant() { expect issued "$(q "select t.grant('$(gid "$2")', '$(cid "$1")', 'secret-$2', '$(inv "$1")')")" "issue grant $2"; }

# Requests are built BEFORE the race by the real TS builders, from the row as
# read then (as the Edge route would have read it). Each writes one SQL line.
agent_sql() { # agent_sql <deal> <grant> <out-file>
  q "select to_jsonb(c) from public.contracts c where c.id = '$(cid "$1")'" > "$work/c.json"
  jq -n --slurpfile c "$work/c.json" --arg i "$cp" --arg g "$(gid "$2")" \
    '{contract: $c[0], issuerId: $i, issuerEmail: "CP-r114@Example.test", credentialId: $g, counterpartyName: "Agent", tip: null}' \
    | deno run --no-lock --quiet tests/sql/counterpart_accept_proposal.ts build > "$work/p-$2.json"
  local xmin; xmin="$(q "select xmin::text from public.contracts where id = '$(cid "$1")'")"
  echo "select 'agent:' || (public.accept_invitation_delegated('$(inv "$1")', '$(gid "$2")', encode(sha256(convert_to('secret-$2', 'UTF8')), 'hex'), '$xmin', '$(jq -r .digest "$work/p-$2.json")', \$n\$Agent\$n\$, \$e\$$(jq -c .event "$work/p-$2.json")\$e\$::jsonb)->>'status');" > "$3"
}
guest_sql() { # guest_sql <deal> <out-file>
  q "select to_jsonb(c) from public.contracts c where c.id = '$(cid "$1")'" > "$work/c.json"
  jq -n --slurpfile c "$work/c.json" '{contract: $c[0], email: "guest-r114@example.test", tip: null}' \
    | deno run --no-lock --quiet tests/sql/counterpart_accept_proposal.ts guest > "$work/g-$1.json"
  local xmin; xmin="$(q "select xmin::text from public.contracts where id = '$(cid "$1")'")"
  echo "select 'guest:' || (public.accept_invitation('$(inv "$1")', 'guest-r114@example.test', '$(printf 'd0000000-0000-4000-8000-%012d' "$1")', clock_timestamp() + interval '30 days', '$xmin', 'GENESIS', \$e\$$(jq -c .event "$work/g-$1.json")\$e\$::jsonb)->>'status');" > "$2"
}
receipt() { # receipt <deal> <grant>
  q "select public.counterpart_accept_receipt('$(inv "$1")', '$(gid "$2")', encode(sha256(convert_to('secret-$2', 'UTF8')), 'hex'), '$(jq -r .digest "$work/p-$2.json")', \$n\$Agent\$n\$)"
}

# race <label> <A-sql-file> <B-sql-file>
# Sets A and B to each session's result line. Fails unless: A's result arrived
# with A idle in transaction; B was then observed blocked by A's pid; after
# A's COMMIT both sessions exited 0; neither printed a deadlock.
race() {
  local label="$1" appa="r114a_${run}_$RANDOM" appb="r114b_${run}_$RANDOM"
  local fifo="$work/a.fifo" i ok apid bpid ast bst
  rm -f "$fifo"; mkfifo "$fifo"
  docker exec -i -e PGAPPNAME="$appa" "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 < "$fifo" > "$work/a.out" 2>&1 &
  apid=$!; bg_pids+=("$apid")
  exec 3> "$fifo"
  { echo 'begin;'; cat "$2"; } >&3
  ok=0
  for i in $(seq 1 100); do
    if [[ -s "$work/a.out" ]] && [[ "$(q "select state from pg_stat_activity where application_name = '$appa' and datname = current_database()")" == 'idle in transaction' ]]; then ok=1; break; fi
    sleep 0.1
  done
  [[ $ok == 1 ]] || { exec 3>&-; fail "$label: A did not reach 'idle in transaction' with its result ($(cat "$work/a.out"))"; }
  docker exec -i -e PGAPPNAME="$appb" "$container" psql -X -qAt -U postgres -d "$db" -v ON_ERROR_STOP=1 < "$3" > "$work/b.out" 2>&1 &
  bpid=$!; bg_pids+=("$bpid")
  ok=0
  for i in $(seq 1 100); do
    if [[ "$(q "select exists (select 1 from pg_stat_activity a, pg_stat_activity b
          where a.application_name = '$appa' and b.application_name = '$appb'
            and a.datname = current_database() and b.datname = current_database()
            and a.pid = any (pg_blocking_pids(b.pid)))")" == t ]]; then ok=1; break; fi
    sleep 0.1
  done
  [[ $ok == 1 ]] || { exec 3>&-; fail "$label: B was never observed blocked by A (B: $(cat "$work/b.out"))"; }
  echo 'commit;' >&3
  exec 3>&-
  ast=0; wait "$apid" || ast=$?
  bst=0; wait "$bpid" || bst=$?
  # Both children are reaped: stop tracking them, so cleanup never signals a
  # PID the system may have reused.
  bg_pids=()
  [[ $ast == 0 && $bst == 0 ]] || fail "$label: session exit A=$ast B=$bst (A: $(cat "$work/a.out") B: $(cat "$work/b.out"))"
  ! grep -qi deadlock "$work/a.out" "$work/b.out" || fail "$label: deadlock"
  A="$(cat "$work/a.out")"; B="$(cat "$work/b.out")"
  echo "  $label: A=[$A] held its lock; B observed blocked by A; after A's commit B=[$B]; both exited 0"
}

# The one coherent acceptance the scenario expects, by its declared winner.
accepted_by_agent() { # accepted_by_agent <deal> <winning grant> <expected invite n> <label>
  local p="$work/p-$2.json"
  expect "$(inv "$3")|set|$cp|cp-r114@example.test|TERMS_ACCEPTED|true|true|1" \
    "$(q "select regexp_replace(t.state('$(cid "$1")'), '^([^|]*)\|[^|-][^|]*\|', '\1|set|')")" "$4: contract, invite, account, guest access"
  expect "$(jq -r .event.id "$p")|$(jq -r .event.event_hash "$p")|$(gid "$2")|counterpart_account|$cp|5|acceptance:$(cid "$1")|GENESIS" \
    "$(q "select concat_ws('|', id, event_hash, credential_id, issuer_kind, actor_id, hash_version, idempotency_key, prev_event_hash)
          from public.events where contract_id = '$(cid "$1")'")" "$4: the single event is the declared winner's request"
  q "select to_jsonb(e) from public.events e where e.contract_id = '$(cid "$1")'" > "$work/row.json"
  q "select to_jsonb(c) from public.contracts c where c.id = '$(cid "$1")'" > "$work/c.json"
  expect "match|true|true|true" "$(jq -n --slurpfile r "$work/row.json" --slurpfile p "$p" --slurpfile c "$work/c.json" \
    '{row: $r[0], proposal: $p[0].event, contract: $c[0]}' | deno run --no-lock --quiet tests/sql/counterpart_accept_proposal.ts verify)" \
    "$4: TS verifies it (v5 hash, payload hash, payload = winner's proposal, verified reader)"
}
unchanged() { # unchanged <deal> <state before> <label>
  expect "$2" "$(q "select t.state('$(cid "$1")')")" "$3: acceptance fields unchanged, no event"
}

# ── R1. The same request twice (a retry while the first is in flight) ────────
deal 1; grant 1 1; agent_sql 1 1 "$work/r1.sql"
race 'R1 accept vs the same accept' "$work/r1.sql" "$work/r1.sql"
expect 'agent:accepted' "$A" 'R1 A'; expect 'agent:already_used' "$B" 'R1 B'
accepted_by_agent 1 1 1 R1
expect "replayed|$(jq -r .event.id "$work/p-1.json")" "$(receipt 1 1 | jq -r '.status + "|" + .event.id')" 'R1 the retry gets the declared acceptance as its receipt'

# ── R2. Two grants of the same account ──────────────────────────────────────
deal 2; grant 2 21; grant 2 22; agent_sql 2 21 "$work/r2a.sql"; agent_sql 2 22 "$work/r2b.sql"
race 'R2 accept (grant 21) vs accept (grant 22)' "$work/r2a.sql" "$work/r2b.sql"
expect 'agent:accepted' "$A" 'R2 A'; expect 'agent:already_used' "$B" 'R2 B'
accepted_by_agent 2 21 2 R2
expect replayed "$(receipt 2 21 | jq -r .status)" 'R2 winner receipt'
expect not_found "$(receipt 2 22 | jq -r .status)" 'R2 loser has no receipt'

# ── R3/R4. Agent vs guest, both orders ──────────────────────────────────────
deal 3; grant 3 3; guest_sql 3 "$work/g3.sql"; agent_sql 3 3 "$work/a3.sql"
race 'R3 guest vs agent' "$work/g3.sql" "$work/a3.sql"
expect 'guest:accepted' "$A" 'R3 A'; expect 'agent:already_used' "$B" 'R3 B'
expect "$(inv 3)|set|-|guest-r114@example.test|TERMS_ACCEPTED|false|false|1" \
  "$(q "select regexp_replace(t.state('$(cid 3)'), '^([^|]*)\|[^|-][^|]*\|', '\1|set|')")" 'R3 contract is the guest'"'"'s (guest access issued, no account bound)'
expect "$(jq -r .event.id "$work/g-3.json")|$(jq -r .event.event_hash "$work/g-3.json")|guest:guest-r114@example.test|4||" \
  "$(q "select concat_ws('|', id, event_hash, actor_id, hash_version, coalesce(credential_id::text,''), coalesce(issuer_kind,'')) from public.events where contract_id = '$(cid 3)'")" 'R3 the single event is the guest'"'"'s request'
expect not_found "$(receipt 3 3 | jq -r .status)" 'R3 agent has no receipt'
deal 4; grant 4 4; agent_sql 4 4 "$work/a4.sql"; guest_sql 4 "$work/g4.sql"
race 'R4 agent vs guest' "$work/a4.sql" "$work/g4.sql"
expect 'agent:accepted' "$A" 'R4 A'; expect 'guest:already_used' "$B" 'R4 B'
accepted_by_agent 4 4 4 R4

# ── R5/R6. Accept vs revoke, both orders ────────────────────────────────────
deal 5; grant 5 5; agent_sql 5 5 "$work/a5.sql"
echo "select 'revoked:' || (public.revoke_entry_agent_credential('$(cid 5)', '$(gid 5)', '$cp')->>'status');" > "$work/v5.sql"
before="$(q "select t.state('$(cid 5)')")"
race 'R5 revoke vs accept' "$work/v5.sql" "$work/a5.sql"
expect 'revoked:revoked' "$A" 'R5 A'; expect 'agent:revoked' "$B" 'R5 B'
unchanged 5 "$before" R5
deal 6; grant 6 6; agent_sql 6 6 "$work/a6.sql"
echo "select 'revoked:' || (public.revoke_entry_agent_credential('$(cid 6)', '$(gid 6)', '$cp')->>'status');" > "$work/v6.sql"
race 'R6 accept vs revoke' "$work/a6.sql" "$work/v6.sql"
expect 'agent:accepted' "$A" 'R6 A'; expect 'revoked:revoked' "$B" 'R6 B'
accepted_by_agent 6 6 6 R6
expect revoked "$(receipt 6 6 | jq -r .status)" 'R6 receipt refused once revoked'

# ── R7/R8. Accept vs invite reissue, both orders ────────────────────────────
deal 7; grant 7 7; agent_sql 7 7 "$work/a7.sql"
echo "with u as (update public.contracts set invite_token = '$(inv 70)' where id = '$(cid 7)' returning 1) select 'updated:' || count(*) from u;" > "$work/i7.sql"
before="$(q "select t.state('$(cid 7)')")"
race 'R7 reissue vs accept' "$work/i7.sql" "$work/a7.sql"
expect 'updated:1' "$A" 'R7 A'; expect 'agent:invite_unknown' "$B" 'R7 B'
unchanged 7 "${before/$(inv 7)/$(inv 70)}" 'R7 (only the invite value changed)'
deal 8; grant 8 8; agent_sql 8 8 "$work/a8.sql"
echo "with u as (update public.contracts set invite_token = '$(inv 80)' where id = '$(cid 8)' returning 1) select 'updated:' || count(*) from u;" > "$work/i8.sql"
race 'R8 accept vs reissue' "$work/a8.sql" "$work/i8.sql"
expect 'agent:accepted' "$A" 'R8 A'; expect 'updated:1' "$B" 'R8 B'
accepted_by_agent 8 8 80 R8

# ── R9/R10. Accept vs account email change, both orders ─────────────────────
deal 9; grant 9 9; agent_sql 9 9 "$work/a9.sql"
echo "with u as (update auth.users set email = 'moved-r114@example.test' where id = '$cp' returning 1) select 'updated:' || count(*) from u;" > "$work/e9.sql"
before="$(q "select t.state('$(cid 9)')")"
race 'R9 email change vs accept' "$work/e9.sql" "$work/a9.sql"
expect 'updated:1' "$A" 'R9 A'; expect 'agent:account_email' "$B" 'R9 B'
unchanged 9 "$before" R9
q "update auth.users set email = 'CP-r114@Example.test' where id = '$cp'" > /dev/null
deal 10; grant 10 10; agent_sql 10 10 "$work/a10.sql"
echo "with u as (update auth.users set email = 'moved-r114@example.test' where id = '$cp' returning 1) select 'updated:' || count(*) from u;" > "$work/e10.sql"
race 'R10 accept vs email change' "$work/a10.sql" "$work/e10.sql"
expect 'agent:accepted' "$A" 'R10 A'; expect 'updated:1' "$B" 'R10 B'
accepted_by_agent 10 10 10 'R10 (email at accept time recorded)'
q "update auth.users set email = 'CP-r114@Example.test' where id = '$cp'" > /dev/null

expect 0 "$(q "select count(*) from private.v5_write_tickets")" 'no write ticket left behind'

# ── Negative controls: each guard must be able to fail ──────────────────────
# Run in subshells with the EXIT trap cleared, so a control's failure cannot
# trigger this run's cleanup; their FAIL output is expected and discarded.
# (1) Two sessions that never contend: the overlap guard must refuse to call it a race.
echo "select 'updated:' || 1;" > "$work/n1.sql"
if ( trap - EXIT; race 'control: no contention' "$work/n1.sql" "$work/n1.sql" ) > /dev/null 2>&1; then
  fail 'negative control: a race with no blocking was accepted'
fi
pass=$((pass + 1)); echo '  PASS control: a pair that never blocks is refused as a race'
# (2) The declared-winner check must fail for the loser's request (deal 2, grant 22).
if ( trap - EXIT; accepted_by_agent 2 22 2 'control: wrong winner' ) > /dev/null 2>&1; then
  fail 'negative control: the loser was accepted as the declared winner'
fi
pass=$((pass + 1)); echo '  PASS control: the declared-winner check refuses the losing request'
echo "ALL PASS ($pass checks)"
