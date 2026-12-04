#!/usr/bin/env bash
# Disposable local-only suite for R11-3 (20261209130000_counterpart_delegated_accept):
# the resolver, the one-shot acceptance writer and the receipt.
# Requires the trustflow-localdb container (127.0.0.1 only), deno and jq; never
# targets a URL or a hosted project. One database is cloned from the local
# schema, every newer migration is applied (R11-2 and R11-3 self-tests run), the
# v5 gate is opened IN THIS DATABASE ONLY, and the database is dropped on exit.
#
# Proposals are built by the REAL TypeScript builder on rows the database
# returned (tests/sql/counterpart_accept_proposal.ts), so a pass proves the SQL
# writer rebuilds the TS acceptance byte for byte.
#
# Covers: a successful accept (every column, the stored event, TS verification
# and the R11-1 reader); the receipt (same intent, changed intent, after invite
# expiry, another grant, revoked grant); one refusal per authorization rule and
# per binding rule, each proven to write nothing; atomicity (a mismatch after
# the first write rolls everything back); the RPCs' grants. Races are R11-4.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
db="trustflow_r113_$$"
dump="/tmp/${db}.dump"
work="$(mktemp -d "${TMPDIR:-/tmp}/trustflowr113.XXXXXX")"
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

# ── Fixture: schema-only clone, newer migrations, gate open (local only) ────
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
echo "fixture: migrations after $last applied (R11-2 and R11-3 self-tests passed); v5 gate opened in $db only"

owner=11111111-1111-4111-8111-111111111111
cp=22222222-2222-4222-8222-222222222222
other=33333333-3333-4333-8333-333333333333
psql_db > /dev/null <<SQL
insert into auth.users(id,email,is_anonymous,email_confirmed_at) values
 ('$owner','owner-r113@example.test',false,clock_timestamp()),
 ('$cp','CP-r113@Example.test',false,clock_timestamp()),
 ('$other','other-r113@example.test',false,clock_timestamp());
create schema t;
-- A deal with its own invite, addressed (case-insensitively) to the counterpart.
create function t.mk(p_id uuid, p_invite uuid, p_performed text default 'creator') returns void language sql as \$f\$
  insert into public.contracts(id, earner_user_id, project_name, dod, amount_minor, currency, deadline,
    performed_by, earner_display_name, invited_hirer_email, invite_token, invite_token_expires_at)
  values (p_id, '$owner', 'R11-3 deal "Zoë" \\ 😀', '["Deliver the logo","Two revisions"]', 50000, 'CAD', '2026-12-20',
    p_performed, 'Owner Q', 'cp-r113@example.TEST', p_invite, clock_timestamp() + interval '1 day')
\$f\$;
-- A grant through the real issuance RPC (its own rules apply).
create function t.grant(p_id uuid, p_contract uuid, p_issuer uuid, p_kind text, p_secret text, p_scopes text[],
    p_invite text, p_ttl interval default interval '1 day') returns text language sql as \$f\$
  select public.issue_entry_agent_credential(p_id, p_contract, p_issuer, p_kind,
    encode(sha256(convert_to(p_secret, 'UTF8')), 'hex'), p_scopes, clock_timestamp() + p_ttl, p_invite)->>'status'
\$f\$;
SQL

n=0
# deal <n> [performed_by]: creates deal n with invite n, prints nothing.
cid() { printf 'c0000000-0000-4000-8000-%012d' "$1"; }
inv() { printf 'a0000000-0000-4000-8000-%012d' "$1"; }
gid() { printf 'b0000000-0000-4000-8000-%012d' "$1"; }
deal() { q "select t.mk('$(cid "$1")', '$(inv "$1")', '${2:-creator}')" > /dev/null; }
grant() { # grant <deal> <grant-n> [scopes] [issuer] [kind] [ttl]
  local scopes="${3:-}"; [[ -n "$scopes" ]] || scopes="'read','accept'"
  local kind="${5:-counterpart_account}" invite="'$(inv "$1")'"
  [[ "$kind" == owner_account ]] && invite=null
  q "select t.grant('$(gid "$2")', '$(cid "$1")', '${4:-$cp}', '$kind', 'secret-$2',
     array[$scopes], $invite, interval '${6:-1 day}')"
}
nothing_written() { # nothing_written <deal> <label>
  expect "|0|0" "$(q "select coalesce(invite_token_used_at::text,'') || '|' || (counterpart_account_id is not null)::int
      || '|' || (select count(*) from public.events e where e.contract_id = c.id::text) from public.contracts c where c.id = '$(cid "$1")'")" "$2: nothing written"
}

# propose <deal> <grant-n> [name] [created_at]: writes $work/p.json (the TS proposal) and $work/c.json (the row).
propose() {
  q "select to_jsonb(c) from public.contracts c where c.id = '$(cid "$1")'" > "$work/c.json"
  local tip; tip="$(q "select event_hash from public.events where contract_id = '$(cid "$1")' and event_hash is not null order by created_at desc, id desc limit 1")"
  jq -n --slurpfile c "$work/c.json" --arg i "$cp" --arg g "$(gid "$2")" --arg n "${3:-Agent of CP}" --arg tip "$tip" --arg at "${4:-}" \
    '{contract: $c[0], issuerId: $i, issuerEmail: "CP-r113@Example.test", credentialId: $g, counterpartyName: $n,
      tip: (if $tip == "" then null else $tip end)} + (if $at == "" then {} else {createdAt: $at} end)' \
    | deno run --no-lock --quiet tests/sql/counterpart_accept_proposal.ts build > "$work/p.json"
}
# call <deal> <grant-n> [secret] [name] [row-version override] [digest override]: accept with $work/p.json's event.
call() {
  local xmin; xmin="$(q "select xmin::text from public.contracts where id = '$(cid "$1")'")"
  local digest; digest="${6:-$(jq -r .digest "$work/p.json")}"
  local ev; ev="$(jq -c .event "$work/p.json")"
  q "select public.accept_invitation_delegated('$(inv "$1")', '$(gid "$2")',
       encode(sha256(convert_to('${3:-secret-$2}', 'UTF8')), 'hex'), '${5:-$xmin}', '$digest',
       \$n\$${4:-Agent of CP}\$n\$, \$e\$${ev}\$e\$::jsonb)->>'status'"
}
receipt() { # receipt <deal> <grant-n> [digest] [name]
  q "select public.counterpart_accept_receipt('$(inv "$1")', '$(gid "$2")',
       encode(sha256(convert_to('secret-$2', 'UTF8')), 'hex'), '${3:-$(jq -r .digest "$work/p.json")}',
       \$n\$${4:-Agent of CP}\$n\$)"
}

# ── 1. A successful accept ──────────────────────────────────────────────────
deal 1; expect issued "$(grant 1 1)" 'issue accept grant'
expect issued "$(grant 1 2 "'accept'")" 'a second pre-accept grant of the same account'
propose 1 1
expect accepted "$(call 1 1)" 'accept'
expect "$cp|cp-r113@example.test|TERMS_ACCEPTED|true|true|true" "$(q "select counterpart_account_id || '|' || hirer_email || '|' || state || '|' ||
  (invite_token_used_at is not null) || '|' || (guest_access_token is null) || '|' || (guest_access_token_expires_at is null)
  from public.contracts where id = '$(cid 1)'")" 'contract after accept'
q "select to_jsonb(e) from public.events e where e.contract_id = '$(cid 1)'" > "$work/row.json"
expect "5|counterpart_account|$(gid 1)|$cp|acceptance:$(cid 1)|GENESIS" "$(jq -r '[.hash_version, .issuer_kind, .credential_id, .actor_id, .idempotency_key, .prev_event_hash] | join("|")' "$work/row.json")" 'stored event columns'
q "select to_jsonb(c) from public.contracts c where c.id = '$(cid 1)'" > "$work/c.json"
expect "match|true|true|true" "$(jq -n --slurpfile r "$work/row.json" --slurpfile p "$work/p.json" --slurpfile c "$work/c.json" \
  '{row: $r[0], proposal: $p[0].event, contract: $c[0]}' | deno run --no-lock --quiet tests/sql/counterpart_accept_proposal.ts verify)" \
  'TS verifies the stored row (v5 hash, payload hash, payload = TS proposal, R11-1 verified reader)'
expect 0 "$(q "select count(*) from private.v5_write_tickets")" 'no ticket left behind'

# ── 2. Receipt ──────────────────────────────────────────────────────────────
expect "replayed|$(jq -r .id "$work/row.json")" "$(receipt 1 1 | jq -r '.status + "|" + .event.id')" 'receipt: same intent'
# The real receipt event satisfies exactly what the R11-5 route validates
# before answering 200 (it takes contract_id from this event).
expect "$(cid 1)|dod.consent_recorded|5|counterpart_account|$(gid 1)|acceptance:$(cid 1)" \
  "$(receipt 1 1 | jq -r '.event | [.contract_id, .type, (.hash_version|tostring), .issuer_kind, .credential_id, .idempotency_key] | join("|")')" \
  'receipt event has the shape the Edge route validates'
expect already_used "$(call 1 1)" 'accept again: already_used (the Edge then asks for the receipt)'
expect intent_mismatch "$(receipt 1 1 "$(printf 'f%.0s' {1..64})" | jq -r .status)" 'receipt: other digest'
expect intent_mismatch "$(receipt 1 1 '' 'Someone else' | jq -r .status)" 'receipt: other name'
q "update public.contracts set invite_token_expires_at = clock_timestamp() - interval '1 minute' where id = '$(cid 1)'" > /dev/null
expect replayed "$(receipt 1 1 | jq -r .status)" 'receipt after invite expiry'
expect not_found "$(receipt 1 2 | jq -r .status)" 'receipt: another grant of the same account'
expect issued "$(grant 1 15 "'accept'")" 'a grant issued after acceptance (no invite binding)'
expect invite_generation "$(receipt 1 15 | jq -r .status)" 'receipt: post-accept grant refused before lookup'
q "select public.revoke_entry_agent_credential('$(cid 1)', '$(gid 1)', '$cp')" > /dev/null
expect revoked "$(receipt 1 1 | jq -r .status)" 'receipt: revoked grant (not recoverable here)'

# ── 3. Authorization refusals: one per rule, nothing written ────────────────
deal 3; grant 3 3 > /dev/null; propose 3 3
expect secret_mismatch "$(call 3 3 wrong-secret)" 'wrong secret'
expect grant_unknown "$(call 3 99)" 'unknown grant'
expect malformed "$(q "select public.accept_invitation_delegated('not-a-uuid', '$(gid 3)', repeat('a',64), '1', repeat('a',64), null, '$(jq -c .event "$work/p.json")'::jsonb)->>'status'")" 'malformed invite'
nothing_written 3 'authorization refusals'

deal 4; expect issued "$(grant 4 4 "'read'" "$owner" owner_account)" 'owner grant'; propose 4 4
expect issuer_kind "$(call 4 4)" 'owner_account grant'; nothing_written 4 'owner grant'
deal 5; grant 5 5 "'read'" > /dev/null; propose 5 5
expect scope "$(call 5 5)" 'no accept scope'; nothing_written 5 'scope'
deal 6; grant 6 6 > /dev/null; q "select public.revoke_entry_agent_credential('$(cid 6)', '$(gid 6)', '$cp')" > /dev/null; propose 6 6
expect revoked "$(call 6 6)" 'revoked grant'; nothing_written 6 'revoked'
deal 7; grant 7 7 "'read','accept'" "$cp" counterpart_account '2 seconds' > /dev/null; propose 7 7; sleep 3
propose 7 7
expect expired "$(call 7 7)" 'expired grant'; nothing_written 7 'expired grant'
deal 8; grant 8 8 > /dev/null
# The owner reissues the invite after the grant was issued: the grant is bound
# to the old invite value, so accepting with the new one is refused.
q "update public.contracts set invite_token = '$(inv 80)' where id = '$(cid 8)'" > /dev/null
propose 8 8
expect invite_generation "$(q "select public.accept_invitation_delegated('$(inv 80)', '$(gid 8)',
  encode(sha256(convert_to('secret-8', 'UTF8')), 'hex'), (select xmin::text from public.contracts where id = '$(cid 8)'),
  '$(jq -r .digest "$work/p.json")', \$n\$Agent of CP\$n\$, \$e\$$(jq -c .event "$work/p.json")\$e\$::jsonb)->>'status'")" 'grant from an earlier invite generation'
nothing_written 8 'generation'
deal 9; grant 9 9 > /dev/null; propose 9 9
q "update auth.users set email = 'moved-r113@example.test' where id = '$cp'" > /dev/null
expect account_email "$(call 9 9)" 'account email no longer the invited one (C3)'
q "update auth.users set email = 'CP-r113@Example.test', email_confirmed_at = null where id = '$cp'" > /dev/null
expect account "$(call 9 9)" 'unconfirmed account'
q "update auth.users set email_confirmed_at = clock_timestamp() where id = '$cp'" > /dev/null
nothing_written 9 'account'
deal 10; grant 10 10 > /dev/null; propose 10 10
q "update public.contracts set counterpart_account_id = '$other' where id = '$(cid 10)'" > /dev/null
expect account_bound "$(call 10 10)" 'deal bound to another account'
q "update public.contracts set counterpart_account_id = null where id = '$(cid 10)'" > /dev/null
q "update private.v5_write_gate set open = false" > /dev/null
expect gate_closed "$(call 10 10)" 'v5 gate closed'
expect gate_closed "$(receipt 10 10 | jq -r .status)" 'receipt with the gate closed'
q "update private.v5_write_gate set open = true" > /dev/null
nothing_written 10 'bound / gate'

# ── 4. Invite and binding refusals, nothing written ─────────────────────────
deal 11; grant 11 11 > /dev/null; propose 11 11
q "update public.contracts set invite_token_expires_at = clock_timestamp() - interval '1 minute' where id = '$(cid 11)'" > /dev/null
expect expired "$(call 11 11)" 'invite expired'
q "update public.contracts set invite_token_expires_at = clock_timestamp() + interval '1 day' where id = '$(cid 11)'" > /dev/null
propose 11 11
expect contract_changed "$(call 11 11 '' 'Agent of CP' 1)" 'stale row version'
expect terms_changed "$(call 11 11 '' 'Agent of CP' '' "$(printf 'e%.0s' {1..64})")" 'shown-terms digest does not match the locked row'
for mut in '.event.payload.counterparty_email = "attacker@example.test"' '.event.payload._claimed_identity_verified = false' \
           '.event.actor_id = "33333333-3333-4333-8333-333333333333"' '.event.event_hash = ("0" * 64)' \
           '.event.payload_hash = ("0" * 64)' '.event.credential_id = "b0000000-0000-4000-8000-000000000011"' \
           '.event.idempotency_key = "other"' '.event.prev_event_hash = ("1" * 64)'; do
  propose 11 11; jq "$mut" "$work/p.json" > "$work/m.json"; mv "$work/m.json" "$work/p.json"
  got="$(call 11 11)"
  case "$mut" in *prev_event_hash*) want=chain_conflict ;; *) want=binding_mismatch ;; esac
  expect "$want" "$got" "tampered proposal: $mut"
done
propose 11 11 'Agent of CP' "$(date -u -v-2M +%Y-%m-%dT%H:%M:%S.000Z)"
expect clock_window "$(call 11 11)" 'created_at outside the 60 s window'
propose 11 11; expect binding_mismatch "$(call 11 11 '' "$(printf 'x%.0s' {1..201})")" 'name over 200 code points'
nothing_written 11 'binding refusals'
q "update public.contracts set invite_token_used_at = clock_timestamp() where id = '$(cid 11)'" > /dev/null
propose 11 11
expect already_used "$(call 11 11)" 'invite already consumed (e.g. by a guest)'
expect not_found "$(receipt 11 11 | jq -r .status)" 'receipt for a deal this account did not accept'

# ── 5. Atomicity: a mismatch after the first write rolls everything back ────
deal 12; grant 12 12 > /dev/null; propose 12 12
psql_db > /dev/null <<'SQL'
create function t.skew() returns trigger language plpgsql as $f$
begin new.hirer_email := 'skewed@example.test'; return new; end $f$;
create trigger t_skew before update on public.contracts for each row
  when (new.counterpart_account_id is not null and old.counterpart_account_id is null) execute function t.skew();
SQL
out="$(call 12 12 2>&1 || true)"
[[ "$out" == *TF941* || "$out" == *"not stored as decided"* ]] || fail "atomicity (contract): expected TF941, got [$out]"; pass=$((pass + 1))
q "drop trigger t_skew on public.contracts" > /dev/null
nothing_written 12 'contract mismatch rolled back'
psql_db > /dev/null <<'SQL'
create function t.payload_skew() returns trigger language plpgsql as $f$
begin new.payload := new.payload || '{"injected":true}'; return new; end $f$;
create trigger t_payload_skew before insert on public.events for each row
  when (new.issuer_kind = 'counterpart_account') execute function t.payload_skew();
SQL
propose 12 12
out="$(call 12 12 2>&1 || true)"
[[ "$out" == *TF941* || "$out" == *"stored differently"* ]] || fail "atomicity (event): expected TF941, got [$out]"; pass=$((pass + 1))
q "drop trigger t_payload_skew on public.events" > /dev/null
nothing_written 12 'event mismatch rolled back (invite not consumed, account not bound)'
expect 0 "$(q "select count(*) from private.v5_write_tickets")" 'no ticket after rollbacks'
propose 12 12; expect accepted "$(call 12 12)" 'the same deal accepts cleanly afterwards'
deal 13 counterparty; grant 13 13 > /dev/null; propose 13 13
expect accepted "$(call 13 13)" 'accept on a counterparty-performed deal'
expect '"performer"' "$(q "select payload->'_role_in_agreement' from public.events where contract_id = '$(cid 13)'")" 'role: counterparty performs'

# ── 6. Grants ────────────────────────────────────────────────────────────────
expect "false|false|true|false|false|true" "$(q "select has_function_privilege('anon','public.accept_invitation_delegated(text,uuid,text,text,text,text,jsonb)','EXECUTE')
  || '|' || has_function_privilege('authenticated','public.accept_invitation_delegated(text,uuid,text,text,text,text,jsonb)','EXECUTE')
  || '|' || has_function_privilege('service_role','public.accept_invitation_delegated(text,uuid,text,text,text,text,jsonb)','EXECUTE')
  || '|' || has_function_privilege('anon','public.counterpart_accept_receipt(text,uuid,text,text,text)','EXECUTE')
  || '|' || has_function_privilege('authenticated','public.counterpart_accept_receipt(text,uuid,text,text,text)','EXECUTE')
  || '|' || has_function_privilege('service_role','public.counterpart_accept_receipt(text,uuid,text,text,text)','EXECUTE')")" 'RPC grants: service_role only'
expect "false|false" "$(q "select has_function_privilege('service_role','private.resolve_counterpart_accept_grant(text,uuid,text)','EXECUTE')
  || '|' || has_function_privilege('authenticated','private.resolve_counterpart_accept_grant(text,uuid,text)','EXECUTE')")" 'resolver: owner only'
expect accepted "$(deal 14; grant 14 14 > /dev/null; propose 14 14
  xmin="$(q "select xmin::text from public.contracts where id = '$(cid 14)'")"
  q "set role service_role; select public.accept_invitation_delegated('$(inv 14)', '$(gid 14)',
     encode(sha256(convert_to('secret-14', 'UTF8')), 'hex'), '$xmin', '$(jq -r .digest "$work/p.json")',
     \$n\$Agent of CP\$n\$, \$e\$$(jq -c .event "$work/p.json")\$e\$::jsonb)->>'status'")" 'accept runs as service_role'

# ── 7. R11-5: a proposal built the way the Edge route builds it ─────────────
# From invite_acceptance_context's contract (not the full row), the issuer read
# by credential id + deal + secret hash as service_role, and the INVITED address
# under the frozen normalization (no auth.users read). The real writer must
# accept it byte for byte.
deal 16; grant 16 16 > /dev/null
q "set role service_role; select public.invite_acceptance_context('$(inv 16)')" > "$work/ctx.json"
expect ok "$(jq -r .status "$work/ctx.json")" 'Edge pre-read: context ok'
issuer="$(q "set role service_role; select issuer_id from public.entry_agent_credentials where id = '$(gid 16)'
  and contract_id = '$(cid 16)' and secret_hash = encode(sha256(convert_to('secret-16', 'UTF8')), 'hex')")"
expect "$cp" "$issuer" 'Edge pre-read: issuer by id + deal + secret hash, as service_role'
expect '' "$(q "set role service_role; select issuer_id from public.entry_agent_credentials where id = '$(gid 16)'
  and contract_id = '$(cid 16)' and secret_hash = encode(sha256(convert_to('wrong', 'UTF8')), 'hex')")" 'Edge pre-read: a wrong secret learns no issuer'
jq -n --slurpfile x "$work/ctx.json" --arg i "$issuer" --arg g "$(gid 16)" \
  '{contract: $x[0].contract, issuerId: $i, issuerEmail: $x[0].contract.invited_hirer_email, credentialId: $g,
    counterpartyName: "Agent of CP", tip: $x[0].chain_tip}' \
  | deno run --no-lock --quiet tests/sql/counterpart_accept_proposal.ts build > "$work/p.json"
expect accepted "$(q "set role service_role; select public.accept_invitation_delegated('$(inv 16)', '$(gid 16)',
  encode(sha256(convert_to('secret-16', 'UTF8')), 'hex'), '$(jq -r .row_version "$work/ctx.json")', '$(jq -r .digest "$work/p.json")',
  \$n\$Agent of CP\$n\$, \$e\$$(jq -c .event "$work/p.json")\$e\$::jsonb)->>'status'")" 'Edge-shaped proposal accepted by the real writer'
expect 'cp-r113@example.test' "$(q "select hirer_email from public.contracts where id = '$(cid 16)'")" 'Edge-shaped: recorded address = normalized invited = normalized account'

echo "ALL PASS ($pass checks)"
