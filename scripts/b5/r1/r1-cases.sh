#!/usr/bin/env bash
# R1 cases for B5 option A (local Docker only): the write is psql -1 on the
# verify-full definition. Each case exits nonzero on any wrong exit code,
# SQLSTATE, outcome, readback or tag.
#   r1-cases.sh vf|a|bc|d|1c|e|hi|col|f|h1|h2|h3|3b|3b-alive|3b-drop|3b-mismatch|3c-stop|launch-gap|run-alive|child-gap
# Needs the b5-r1 stack running; r1_relay starts the relay on 127.0.0.1:54399.
set -uo pipefail
source "$(dirname "$0")/r1-lib.sh"
r1_relay
CASE=${1:?case}
A='aaaaaaaa-0000-0000-0000-00000000000a'
B='bbbbbbbb-0000-0000-0000-00000000000b'
ISSUE='public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)'
GO="$B5_R1_DIR/go"
rm -f "$GO" "$B5_R1_DIR/hook-go"

# Run the entry in the foreground; ENTRY_RUN is the run directory it created (if any).
entry() {
  local prev rc=0; prev=$(run_list)
  "$R1_ENTRY" "$@" > "$B5_R1_DIR/entry.out" 2>&1 || rc=$?
  ENTRY_RUN=$(comm -13 <(printf '%s\n' "$prev") <(run_list) | head -1)
  return "$rc"
}
issue() {   # $1 contract -> the RPC's result (or the error line), as service_role
  admin -c "set role service_role" -c "select public.issue_entry_agent_credential(gen_random_uuid(), '$1',
    '11111111-1111-1111-1111-111111111111', 'owner_account', md5(random()::text) || md5(random()::text),
    array['read'], now() + interval '1 day', null)" 2>&1 | tail -1
}
live_a() { admin -c "select count(*) from public.entry_agent_credentials where contract_id = '$A' and revoked_at is null and expires_at > now()"; }
execute_granted() { admin -c "select has_function_privilege('service_role', '$ISSUE', 'EXECUTE')"; }
history_has() { admin -c "select count(*) from supabase_migrations.schema_migrations where version = '$1'"; }
bounded_absent() { [[ $(admin -c "select to_regprocedure('public.list_entry_agent_credentials_bounded(uuid,uuid)') is null") == t ]]; }
expect_exit() {   # $1 actual, $2 expected, $3 what
  [[ $1 == "$2" ]] || { tail -6 "$B5_R1_DIR/entry.out"; fail "$3: exit $1, expected $2"; }
  pass "$3: exit $1"
}
expect_outcome() { [[ $(rec "$1" outcome) == "$2" ]] || fail "outcome '$(rec "$1" outcome)', expected $2"; pass "outcome $2"; }
expect_sqlstate() { grep -qx "sqlstate|$2" "$1/apply.facts" || fail "SQLSTATE $2 not reported ($(tr '\n' ' ' < "$1/apply.facts"))"; pass "SQLSTATE $2"; }
expect_stop() { grep -qF "STOP: $2" "$1/run.log" || fail "not stopped with: $2"; pass "stopped: $2"; }
# Start the entry in the background; RUN is its own new run directory.
start_bg() { local prev; prev=$(run_list); "$R1_ENTRY" "$@" > "$B5_R1_DIR/entry.out" 2>&1 & BG=$!; RUN=$(this_run "$prev"); }
wait_log() { until grep -q "$2" "$1/run.log" 2>/dev/null; do kill -0 "$BG" 2>/dev/null || fail "the entry ended before: $2"; sleep 0.2; done; }
until_apply_waiting() {   # $1 tag
  for _ in $(seq 100); do
    [[ -n $(admin -c "select pid from pg_stat_activity where application_name = '$1' and wait_event_type = 'Lock'") ]] && return 0
    sleep 0.1
  done
  fail "the apply never waited on the lock"
}

case $CASE in
vf)  # Only the right CA and host pass; the production entry refuses before any connection.
  # Every production-entry call below stops before the entry's first psql call
  # (its psql version check): an unpinned copy at the pin check, the pinned entry
  # at the CA-file check, under an empty HOME that holds no CA and no worktree.
  # Never call the production entry here in a way that can reach psql.
  r1_reset
  ps=(docker run --rm -i --network host -e PGPASSWORD=postgres -v "$B5_R1_DIR/tls:$B5_R1_DIR/tls:ro" postgres:17 psql)
  ok="host=127.0.0.1 port=54399 dbname=postgres user=postgres sslmode=verify-full sslrootcert=$B5_R1_DIR/tls/ca.crt"
  [[ $("${ps[@]}" "$ok" -XwAtc 'select 1' 2>&1) == 1 ]] || fail "psql with the right CA and host"; pass "psql: right CA and host accepted"
  "${ps[@]}" "${ok/ca.crt/other-ca.crt}" -XwAtc 'select 1' > /dev/null 2>&1 && fail "psql accepted an unrelated CA"; pass "psql: unrelated CA refused"
  "${ps[@]}" "${ok/host=127.0.0.1/host=localhost}" -XwAtc 'select 1' > /dev/null 2>&1 && fail "psql accepted a wrong host"; pass "psql: host not in the certificate refused"
  # A fresh, unique HOME (Codex T272); each precondition is checked before the
  # call that relies on it, so a failed setup can never let a call reach psql.
  nohome=$(mktemp -d "$B5_R1_DIR/vf-home.XXXXXX") || fail "cannot create the scratch HOME"
  [[ -d $nohome && -z $(ls -A "$nohome") ]] || fail "the scratch HOME is not a new empty directory"
  sed 's/^readonly B5_CA_SHA256=.*/readonly B5_CA_SHA256=UNPINNED/' "$R1_REPO/scripts/b5/b5-production.sh" > "$nohome/unpinned.sh" \
    || fail "cannot write the unpinned copy"
  grep -qx 'readonly B5_CA_SHA256=UNPINNED' "$nohome/unpinned.sh" || fail "the unpinned copy is not unpinned"
  no_ca() { [[ ! -e $nohome/.b5/supabase-prod-ca.crt ]] || fail "a CA file exists in the scratch HOME; not running the pinned entry"; }
  out=$(HOME=$nohome PGPASSWORD=unused bash "$nohome/unpinned.sh" run --evidence /dev/null 2>&1); rc=$?
  [[ $rc == 1 && $out == *'CA sha256 is not pinned'* ]] || fail "production entry with an unpinned CA: exit $rc"
  pass "production entry: refuses while the CA is unpinned (exit 1, before any connection)"
  no_ca
  out=$(HOME=$nohome PGPASSWORD=unused "$R1_REPO/scripts/b5/b5-production.sh" run --evidence /dev/null 2>&1); rc=$?
  [[ $rc == 1 && $out == *"STOP: no CA file at $nohome/.b5/"* ]] || fail "production entry without its CA file: exit $rc"
  pass "production entry: the pin passes its format check; refuses without the CA file (exit 1, before any connection)"
  no_ca
  out=$(HOME=$nohome PGPASSWORD=unused "$R1_REPO/scripts/b5/b5-production.sh" after /nonexistent 2>&1); rc=$?
  [[ $rc == 1 && $out == *"STOP: no CA file at $nohome/.b5/"* ]] || fail "production after without its CA file: exit $rc"
  pass "production entry: after also refuses without the CA file"
  rm -rf "$nohome" || fail "cannot remove the scratch HOME $nohome"
  ev=$(r1_evidence)
  entry preflight; run=$ENTRY_RUN
  sed -i '' 's/^ca_sha256|.*/ca_sha256|0000000000000000000000000000000000000000000000000000000000000000/' "$run/record"
  # Docker's own pg_isready healthcheck connects every few seconds; it is not counted.
  conns=$(docker logs "$R1_DB" 2>&1 | grep 'connection authorized' | grep -vc 'application_name=pg_isready')
  entry after="$run"; rc=$?
  expect_exit "$rc" 3 "after with a run record naming another CA"; expect_stop "$run" "the run record's CA is not the pinned one"
  sleep 1
  [[ $(docker logs "$R1_DB" 2>&1 | grep 'connection authorized' | grep -vc 'application_name=pg_isready') == "$conns" ]] || fail "after connected before checking the CA"
  pass "after stopped before any connection"
  ;;
a)  # The settings inside the real apply transaction.
  r1_reset
  r1_throwaway 20261201110000_r1_session_check.sql "do \$\$ begin
  raise exception 'R1A lock_timeout=% statement_timeout=% user=% app=% iso=% ssl=%',
    current_setting('lock_timeout'), current_setting('statement_timeout'), current_user,
    current_setting('application_name'), current_setting('transaction_isolation'),
    (select ssl from pg_stat_ssl where pid = pg_backend_pid());
end \$\$;"
  ev=$(r1_evidence)
  entry all="$ev"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 2 "throwaway apply"; expect_outcome "$run" unapplied; expect_sqlstate "$run" P0001
  want="R1A lock_timeout=5s statement_timeout=2min user=postgres app=$(rec "$run" tag) iso=read committed ssl=t"
  grep -qF "$want" "$run/apply.raw" || fail "session settings: $(grep -o 'R1A[^(]*' "$run/apply.raw" | head -1)"
  pass "in the apply transaction: $want"
  [[ $(history_has 20261201110000) == 0 ]] || fail "history row"; pass "no history row"
  ;;
bc)  # (c) 3c blocks on an old call held before its insert; (b) it commits a 6th
     # live row after 3b, 3c passes, and the apply fails with TF016.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  r1_hold holder supabase_admin
  r1_send holder "begin; select 1 from public.contracts where id = '$A' for update;"
  r1_hold old postgres
  r1_send old "set role service_role;"
  r1_send old "select public.issue_entry_agent_credential(gen_random_uuid(), '$A', '11111111-1111-1111-1111-111111111111', 'owner_account', md5('old1') || md5('OLD1'), array['read'], now() + interval '1 day', null);"
  sleep 2
  [[ $(admin -c "select wait_event_type from pg_stat_activity where application_name = 'r1-old'") == Lock ]] || fail "the old call is not waiting"
  B5_R1_GATE_TIMEOUT=15 start_bg preflight evidence="$ev" revoke gate wait="$GO" apply
  until grep -q 'STOP\|waiting for' "$RUN/run.log" 2>/dev/null; do sleep 0.5; done
  wait $BG; rc=$?
  expect_exit "$rc" 1 "(c) 3c with the old call held"
  w=$(grep '3c: waiting on' "$RUN/run.log" | tail -1)
  [[ $w == *r1-holder* && $w == *r1-old* ]] || fail "(c) 3c did not name both open transactions"
  pass "(c) 3c named the holder and the old call, and stopped"
  r1_send holder "commit;"; sleep 2
  grep -q '"status": "issued"' "$B5_R1_DIR/hold-old.out" || fail "the old call did not issue"
  r1_close holder; r1_close old; sleep 1
  [[ $(live_a) == 6 ]] || fail "pair A live = $(live_a)"; pass "the old call issued after 3b: pair A has 6 live"
  # The stopped run left EXECUTE revoked; preflight requires the expected
  # pre-state, so R1 restores the grant before the next run.
  admin -c "grant execute on function $ISSUE to service_role" > /dev/null
  ev=$(r1_evidence)
  entry all="$ev"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 2 "(b) apply"; expect_outcome "$run" unapplied; expect_sqlstate "$run" TF016
  [[ $(execute_granted) == f ]] || fail "EXECUTE restored"; pass "EXECUTE still revoked"
  ;;
d)  # (d) after 3b a new call is refused; a clean run is applied and equal to the
    # fixed expectation; the caps hold; tag coverage; the CLI sees the version as applied.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  start_bg preflight evidence="$ev" revoke wait="$GO" gate apply
  wait_log "$RUN" 'waiting for'
  [[ $(issue "$A") == *'permission denied for function issue_entry_agent_credential'* ]] || fail "a new call after 3b was not refused"
  pass "a new call after 3b: permission denied"
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ); sleep 1; touch "$GO"
  wait $BG; rc=$?
  expect_exit "$rc" 0 "clean run"; expect_outcome "$RUN" applied
  tag=$(rec "$RUN" tag)
  docker logs --since "$since" "$R1_DB" 2>&1 | grep 'connection authorized: user=postgres' > "$RUN/connections.log"
  tagged=$(grep -c "application_name=$tag\b" "$RUN/connections.log")
  other=$(grep -v "application_name=$tag\b" "$RUN/connections.log" | grep -cv -E 'application_name=(b5-monitor|b5-script|pg_isready|b5-revoke-[0-9a-f-]+)\b')
  [[ $tagged == 1 && $other == 0 ]] || fail "tag coverage: $tagged tagged, $other other"
  pass "tag coverage: one apply connection, tagged; no other"
  [[ $(issue "$A") == *'"kind": "live", "status": "limit"'* ]] || fail "pair A not refused with kind live"; pass "pair A (5 live): limit, live"
  [[ $(issue "$B") == *'"kind": "window"'* ]] || fail "pair B not refused with kind window"; pass "pair B (10 in window): limit, window"
  url="postgresql://postgres@127.0.0.1:54399/postgres?sslmode=require"
  ml=$(cd /tmp && PGPASSWORD=postgres supabase migration list --db-url "$url" --workdir "$B5_R1_DIR" 2>&1)
  printf '%s\n' "$ml" > "$RUN/migration-list.txt"
  grep -qE '20261201120000 +\| +20261201120000' <<< "$ml" || fail "migration list does not show 20261201120000 as applied"
  pass "CLI migration list (local only): 20261201120000 local and remote"
  dr=$(cd /tmp && PGPASSWORD=postgres supabase db push --dry-run --db-url "$url" --workdir "$B5_R1_DIR" 2>&1)
  printf '%s\n' "$dr" > "$RUN/dry-run.txt"
  [[ $dr == *'Remote database is up to date'* && $dr != *'Would push'* ]] || fail "db push --dry-run would re-apply"
  pass "CLI db push --dry-run (local only): up to date, nothing to push"
  ;;
1c)  # Stale evidence, another target, changed jobs: each stops before any write.
  r1_reset; r1_caps
  ev=$(r1_evidence "$(date -u -v-2d +%Y-%m-%dT%H:%M:%SZ)")
  entry all="$ev"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 1 "stale evidence"; expect_stop "$run" "1c: the evidence is not from the last 24 h"
  ev=$(r1_evidence); sed -i '' 's/^target|host=127.0.0.1/target|host=db.example/' "$ev"
  entry all="$ev"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 1 "evidence for another target"; expect_stop "$run" "1c: the evidence is for another target"
  ev=$(r1_evidence)
  admin -c "select cron.schedule('r1-noop', '0 0 1 1 *', 'select 1')" > /dev/null || fail "pg_cron job"
  entry all="$ev"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 1 "jobs changed after step 1"; expect_stop "$run" "1c: differs from the step 1 evidence"
  grep -q '^job|.*|0 0 1 1 \*|' "$run/1c.records" || fail "the new job is not in the records"; pass "the new job is listed, redacted"
  admin -c "select cron.unschedule('r1-noop')" > /dev/null
  ev=$(r1_evidence); sed -i '' 's/^vis|PASS$/vis|kenji_admin|PASS/' "$ev"
  entry preflight evidence="$ev"; rc=$?
  expect_exit "$rc" 0 "an admin's evidence taken as another role"
  ev=$(r1_evidence); echo 'vis|PASS' >> "$ev"
  entry preflight evidence="$ev"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 1 "evidence with two visibility rows"; expect_stop "$run" "1c: the evidence does not carry exactly one visibility row"
  ev=$(r1_evidence); echo 'verdict|PASS|someone-else' >> "$ev"
  entry preflight evidence="$ev"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 1 "evidence with two verdicts"; expect_stop "$run" "1c: the evidence needs exactly one admin PASS verdict"
  # Production's state (T374): pg_cron preloaded, extension never created.
  admin -c "drop extension pg_cron" > /dev/null
  entry onec; rc=$?
  expect_exit "$rc" 0 "1c records with the extension absent"
  [[ $(grep -E '^(cron_db|cron|ext|vis|job)\|' "$B5_R1_DIR/entry.out") == $'cron_db|postgres\ncron|no-extension' ]] \
    || fail "records with the extension absent: $(tr '\n' ' ' < "$B5_R1_DIR/entry.out")"
  pass "records: cron_db|postgres, cron|no-extension (no visibility row, no jobs)"
  ev=$(r1_evidence)
  entry preflight evidence="$ev"; rc=$?
  expect_exit "$rc" 0 "evidence and 4-pre both without the extension"
  ev2="$B5_R1_DIR/evidence-vis"; { cat "$ev"; echo 'vis|PASS'; } > "$ev2"
  entry preflight evidence="$ev2"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 1 "a visibility row while the extension is absent"; expect_stop "$run" "1c: the evidence does not carry exactly one visibility row"
  admin -c "create extension pg_cron" > /dev/null
  entry preflight evidence="$ev"; rc=$?; run=$ENTRY_RUN
  # Now 4-pre's own records carry a visibility row the evidence lacks: the first check that differs.
  expect_exit "$rc" 1 "extension created after step 1"; expect_stop "$run" "1c: the evidence does not carry exactly one visibility row"
  [[ $(execute_granted) == t ]] || fail "a write happened"; pass "no write: EXECUTE untouched"
  ;;
e)  # (e) a changed owner is caught by preflight before any write; injected
    # after 3c instead, the pinned file rolls back whole on section 5's TF017.
  r1_reset; r1_caps
  own() {
    admin -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'r1_owner') then create role r1_owner nologin bypassrls; end if; end \$\$" \
          -c "grant r1_owner to postgres" -c "grant create, usage on schema public to r1_owner" \
          -c "grant select on public.entry_agent_credentials to r1_owner" \
          -c "alter function public.list_entry_agent_credentials(uuid,uuid) owner to r1_owner" > /dev/null || fail "owner change"
  }
  own
  entry preflight; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 1 "preflight with a changed owner"; expect_stop "$run" "the current state is not the expected pre-B5 state"
  r1_reset; r1_caps
  ev=$(r1_evidence)
  start_bg preflight evidence="$ev" revoke gate wait="$GO" apply
  wait_log "$RUN" 'waiting for'
  own; touch "$GO"
  wait $BG; rc=$?
  expect_exit "$rc" 2 "apply with the owner changed after 3c"; expect_sqlstate "$RUN" TF017
  grep -q 'credential functions do not share one owner' "$RUN/apply.raw" || fail "TF017 message"; pass "TF017: credential functions do not share one owner"
  bounded_absent && [[ $(history_has 20261201120000) == 0 ]] || fail "something applied"; pass "nothing of the migration applied, no history row"
  expect_outcome "$RUN" mixed
  d=$(diff "$RUN/post-revoke.snapshot" "$RUN/after.snapshot" | grep '^[<>]' || true)
  [[ $(grep -c . <<< "$d") == 2 && $(grep '^>' <<< "$d") == '> list|'*'|r1_owner|r1_owner:EXECUTE:false,'* ]] || fail "the difference is not only the injected owner"
  pass "mixed only because of the injected owner change (the list row differs; nothing else)"
  ;;
hi)  # A failing history INSERT rolls back the DDL and the EXECUTE restore.
  r1_reset; r1_caps
  admin -c "create function public.r1_refuse_history() returns trigger language plpgsql as \$\$ begin
      raise exception 'R1: history insert refused' using errcode = 'R1H01'; end \$\$" \
        -c "create trigger r1_refuse before insert on supabase_migrations.schema_migrations for each row
      when (new.version = '20261201120000') execute function public.r1_refuse_history()" > /dev/null || fail "trigger setup"
  ev=$(r1_evidence)
  entry all="$ev"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 2 "apply"; expect_outcome "$run" unapplied; expect_sqlstate "$run" R1H01
  [[ $(execute_granted) == f ]] || fail "EXECUTE restored"; pass "EXECUTE restore rolled back (still revoked)"
  bounded_absent || fail "bounded exists"; pass "DDL rolled back (no bounded function, no history row: $(history_has 20261201120000))"
  ;;
col)  # A history collision: before the run it stops 4-pre; inside the transaction it fails everything.
  r1_reset; r1_caps
  admin -c "insert into supabase_migrations.schema_migrations (version, name, statements) values ('20261201120000', 'r1_fake', '{}')" > /dev/null
  ev=$(r1_evidence)
  entry all="$ev"; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 1 "collision before the run"; expect_stop "$run" "the history is not exactly the pinned versions"
  [[ $(execute_granted) == t ]] || fail "a write happened"; pass "no write"
  r1_reset; r1_caps
  ev=$(r1_evidence)
  start_bg preflight evidence="$ev" revoke gate wait="$GO" apply
  wait_log "$RUN" 'waiting for'
  admin -c "insert into supabase_migrations.schema_migrations (version, name, statements) values ('20261201120000', 'r1_fake', '{}')" > /dev/null
  touch "$GO"; wait $BG; rc=$?
  expect_exit "$rc" 2 "collision inside the transaction"; expect_sqlstate "$RUN" B5V02; expect_outcome "$RUN" mixed
  bounded_absent || fail "bounded exists"; pass "nothing of the migration applied; the foreign row makes it mixed, so it escalates"
  ;;
f)  # (f) a lock timeout on a separate, unapplied throwaway version.
  r1_reset
  r1_throwaway 20261201130000_r1_lock_timeout.sql "do \$\$ begin
  lock table public.entry_agent_credentials in access exclusive mode;
end \$\$;"
  ev=$(r1_evidence)
  start_bg preflight evidence="$ev" revoke gate wait="$GO" apply
  wait_log "$RUN" 'waiting for'
  r1_hold holder supabase_admin
  r1_send holder "begin; lock table public.entry_agent_credentials in access exclusive mode;"; sleep 1; touch "$GO"
  wait_log "$RUN" 'apply: abnormal end'
  r1_send holder "rollback;"; r1_close holder
  wait $BG; rc=$?
  expect_exit "$rc" 2 "apply"; expect_outcome "$RUN" unapplied; expect_sqlstate "$RUN" 55P03
  [[ $(history_has 20261201130000) == 0 ]] || fail "history row"; pass "no history row"
  ;;
h1|h2|h3)  # Interrupted apply: h1 kills psql while it waits on the lock; h2 drops
           # the network before commit; h3 drops it during the commit.
  r1_reset; r1_caps
  if [[ $CASE == h3 ]]; then   # a commit that takes 4 s, so the drop lands inside it
    admin -c "create function public.r1_slow_commit() returns trigger language plpgsql as \$\$ begin perform pg_sleep(4); return null; end \$\$" \
          -c "create constraint trigger r1_slow after insert on supabase_migrations.schema_migrations
        deferrable initially deferred for each row execute function public.r1_slow_commit()" > /dev/null || fail "trigger setup"
  fi
  ev=$(r1_evidence)
  [[ $CASE != h1 ]] && export B5_R1_APPLY_TIMEOUT=20
  start_bg preflight evidence="$ev" revoke gate wait="$GO" apply
  wait_log "$RUN" 'waiting for'
  tag=$(rec "$RUN" tag)
  if [[ $CASE == h3 ]]; then
    touch "$GO"
    in_commit() { [[ $(admin -c "select count(*) from pg_stat_activity where application_name = '$tag' and wait_event = 'PgSleep'") == 1 ]]; }
    for _ in $(seq 150); do in_commit && break; sleep 0.1; done
    in_commit || fail "never inside the commit"
    docker pause b5-r1-relay > /dev/null; pass "relay paused during the commit"
  else
    r1_hold holder supabase_admin
    r1_send holder "begin; lock table public.entry_agent_credentials in share mode;"; sleep 1; touch "$GO"
    until_apply_waiting "$tag"
    if [[ $CASE == h1 ]]; then
      c=$(docker ps --no-trunc --format '{{.ID}} {{.Command}}' | grep "application_name=$tag" | cut -d' ' -f1)
      [[ -n $c ]] || fail "the apply's psql container"
      docker kill "$c" > /dev/null; pass "psql killed while waiting on the lock"
    else
      docker pause b5-r1-relay > /dev/null; pass "relay paused before the commit"
    fi
    sleep 0.3; r1_send holder "commit;"; r1_close holder
  fi
  wait $BG; rc=$?
  if [[ $CASE == h1 ]]; then
    expect_exit "$rc" 2 "after psql was killed"; expect_outcome "$RUN" unapplied
    grep -q '^apply_ended|' "$RUN/record" && grep -q '^candidates_gone|' "$RUN/record" || fail "the end was not proven before judging"
    pass "psql's end and the backend's end proven before the snapshot"
  else
    expect_exit "$rc" 3 "after the drop"
    grep -q '^monitor_lost|' "$RUN/record" || fail "monitoring loss not recorded"; pass "monitoring lost: outcome unknown, nothing judged"
    [[ -z $(rec "$RUN" outcome) ]] || fail "an outcome was judged after the loss"
    docker unpause b5-r1-relay > /dev/null; sleep 3
    entry after="$RUN"; rc=$?
    expect_exit "$rc" 2 "re-check after the network is back"
    if [[ $CASE == h2 ]]; then expect_outcome "$RUN" unapplied; else expect_outcome "$RUN" applied; fi
  fi
  ;;
3b)  # A drop while 3b waits: everything after stops until the revoked state is compared.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  start_bg preflight evidence="$ev" wait="$GO" revoke gate apply
  wait_log "$RUN" 'waiting for'
  r1_hold holder supabase_admin
  r1_send holder "begin; grant execute on function $ISSUE to anon;"; sleep 1; touch "$GO"
  for _ in $(seq 100); do
    [[ -n $(admin -c "select pid from pg_stat_activity where application_name like 'b5-revoke-%' and wait_event_type = 'Lock'") ]] && break
    sleep 0.1
  done
  [[ -n $(admin -c "select pid from pg_stat_activity where application_name like 'b5-revoke-%' and wait_event_type = 'Lock'") ]] || fail "the REVOKE never waited"
  docker pause b5-r1-relay > /dev/null; pass "relay paused while 3b waits"
  wait $BG; rc=$?
  expect_exit "$rc" 3 "3b without confirmation"
  grep -q '^revoke_unknown|' "$RUN/record" || fail "3b not marked unknown"; pass "3b marked unknown"
  [[ -z $(grep -E '^(gate_passed|apply_pid)\|' "$RUN/record") ]] || fail "a later step ran"; pass "3c and the apply never ran"
  r1_send holder "rollback;"; r1_close holder
  docker unpause b5-r1-relay > /dev/null; sleep 3
  entry after="$RUN"; rc=$?
  expect_exit "$rc" 2 "revoked-state comparison"; expect_outcome "$RUN" revoke_unapplied
  grep -q '^revoke_ended|' "$RUN/record" && grep -q '^revoke_candidates_gone|' "$RUN/record" || fail "the end was not proven before comparing"
  pass "the REVOKE's end and its backend's end proven before the comparison"
  ;;
3b-alive)  # While the original REVOKE is still alive, after must say UNKNOWN.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  start_bg preflight evidence="$ev" wait="$GO" revoke gate apply
  wait_log "$RUN" 'waiting for'
  r1_hold holder supabase_admin
  r1_send holder "begin; grant execute on function $ISSUE to anon;"; sleep 1; touch "$GO"
  for _ in $(seq 100); do
    [[ -n $(admin -c "select pid from pg_stat_activity where application_name like 'b5-revoke-%' and wait_event_type = 'Lock'") ]] && break
    sleep 0.1
  done
  [[ -n $(admin -c "select pid from pg_stat_activity where application_name like 'b5-revoke-%' and wait_event_type = 'Lock'") ]] || fail "the REVOKE never waited"
  # The entry dies (as a crashed terminal would); its REVOKE psql lives on.
  kill -KILL "$BG" 2>/dev/null; wait "$BG" 2>/dev/null
  [[ -z $(rec "$RUN" revoked) && -z $(rec "$RUN" revoke_unknown) ]] || fail "the killed entry recorded a 3b result"
  p=$(rec "$RUN" revoke_pid); kill -0 "${p%%|*}" 2>/dev/null || fail "the REVOKE's psql is not alive"
  pass "entry killed; the original REVOKE psql is alive and waiting"
  entry after="$RUN"; rc=$?
  expect_exit "$rc" 3 "after while the REVOKE is alive"; expect_stop "$RUN" "UNKNOWN: the original REVOKE's psql is still alive"
  [[ -z $(rec "$RUN" outcome) ]] || fail "an outcome was judged"; pass "no outcome judged"
  r1_send holder "rollback;"; r1_close holder
  ;;
3b-drop|3b-mismatch)  # psql's REVOKE exits normally; then the network drops (3b-drop)
                     # or the state changes (3b-mismatch) before the read-back.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  B5_R1_HOOK=after_revoke_psql start_bg preflight evidence="$ev" revoke gate apply
  wait_log "$RUN" 'hook after_revoke_psql: waiting'
  [[ -n $(rec "$RUN" revoke_exit) && -n $(rec "$RUN" revoke_psql_ok) ]] || fail "psql did not exit normally"
  if [[ $CASE == 3b-drop ]]; then
    docker pause b5-r1-relay > /dev/null; pass "REVOKE psql exited normally; relay paused before the read-back"
  else
    admin -c "grant execute on function $ISSUE to anon" > /dev/null; pass "REVOKE psql exited normally; an extra grant before the read-back"
  fi
  touch "$B5_R1_DIR/hook-go"
  wait $BG; rc=$?
  expect_exit "$rc" 3 "read-back $([[ $CASE == 3b-drop ]] && echo failed || echo mismatched)"
  [[ -n $(rec "$RUN" revoke_unknown) && -z $(rec "$RUN" revoked) ]] || fail "3b recorded as done"; pass "3b not recorded as done"
  [[ -z $(grep -E '^(gate_passed|apply_pid)\|' "$RUN/record") ]] || fail "a later step ran"; pass "3c and the apply never ran"
  [[ $CASE == 3b-drop ]] && { docker unpause b5-r1-relay > /dev/null; sleep 3; }
  entry after="$RUN"; rc=$?
  expect_exit "$rc" 2 "after"
  if [[ $CASE == 3b-drop ]]; then expect_outcome "$RUN" revoke_applied; else expect_outcome "$RUN" revoke_mixed; fi
  ;;
3c-stop)  # 3c stops on an open transaction after the REVOKE committed.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  r1_hold holder supabase_admin
  r1_send holder "begin; select 1;"
  sleep 1
  B5_R1_GATE_TIMEOUT=10 entry preflight evidence="$ev" revoke gate apply; rc=$?; run=$ENTRY_RUN
  expect_exit "$rc" 1 "3c with an open transaction"; expect_stop "$run" "3c: not clear within 10s"
  [[ -n $(rec "$run" revoked) && -z $(rec "$run" apply_pid) ]] || fail "not a 3c stop after a confirmed REVOKE"; pass "the REVOKE was confirmed; the apply never started"
  r1_send holder "rollback;"; r1_close holder
  entry after="$run"; rc=$?
  expect_exit "$rc" 2 "after"; expect_outcome "$run" revoke_applied
  grep -q '^revoke_ended|' "$run/record" && grep -q '^revoke_candidates_gone|' "$run/record" || fail "the end was not proven before comparing"
  pass "the REVOKE's end and its backend's end proven before the comparison"
  ;;
launch-gap)  # The entry dies between psql's launch and its pid record: after
             # never classifies (T269 option a), before or after the orphan commits.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  B5_R1_HOOK=after_apply_launch start_bg preflight evidence="$ev" revoke gate wait="$GO" apply
  wait_log "$RUN" 'waiting for'
  r1_hold holder supabase_admin
  r1_send holder "begin; lock table public.entry_agent_credentials in share mode;"; sleep 1; touch "$GO"
  wait_log "$RUN" 'hook after_apply_launch: waiting'
  kill -KILL "$BG"; wait "$BG" 2>/dev/null
  [[ -n $(rec "$RUN" apply_launch_intent) && -z $(rec "$RUN" apply_pid) && -z $(rec "$RUN" runner_exit) ]] || fail "not the launch gap"
  pass "entry killed after the launch, before apply_pid was recorded"
  entry after="$RUN"; rc=$?
  expect_exit "$rc" 3 "after while the orphaned apply waits"; expect_stop "$RUN" "UNKNOWN: the apply was launched without a recorded identity"
  r1_send holder "commit;"; r1_close holder
  for _ in $(seq 60); do pgrep -f "application_name=$(rec "$RUN" tag) " > /dev/null || break; sleep 0.5; done
  pkill -f 'application_name=b5-monitor ' 2>/dev/null; sleep 1   # the dead entry's orphaned monitor
  [[ $(history_has 20261201120000) == 1 ]] || fail "the orphan did not commit"; pass "the orphan committed after the parent died"
  entry after="$RUN"; rc=$?
  expect_exit "$rc" 3 "after once the orphan has committed"
  [[ -z $(rec "$RUN" outcome) ]] || fail "an outcome was judged"; pass "still UNKNOWN: no automatic verdict, Kenji decides"
  ;;
run-alive)  # after while the original run is still alive must be UNKNOWN.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  B5_R1_HOOK=after_apply_launch start_bg preflight evidence="$ev" revoke gate apply
  wait_log "$RUN" 'hook after_apply_launch: waiting'
  entry after="$RUN"; rc=$?
  expect_exit "$rc" 3 "after while the original run is alive"
  grep -q 'STOP: UNKNOWN: the original run is still alive' "$RUN/run.log" || fail "not stopped on the live run"
  pass "stopped: the original run is still alive"
  touch "$B5_R1_DIR/hook-go"
  wait $BG; rc=$?
  expect_exit "$rc" 0 "the original run, once released"; expect_outcome "$RUN" applied
  ;;
child-gap)  # The parent dies after the child exists but before the child execs
            # psql: no tag in any argv, no DB connection. after must not classify;
            # released, the child would still write, which is why.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  B5_R1_HOOK="after_apply_launch child_pre_exec" start_bg preflight evidence="$ev" revoke gate apply
  wait_log "$RUN" 'hook child_pre_exec: waiting'
  wait_log "$RUN" 'hook after_apply_launch: waiting'
  tag=$(rec "$RUN" tag)
  kill -KILL "$BG"; wait "$BG" 2>/dev/null
  [[ -n $(rec "$RUN" apply_launch_intent) && -z $(rec "$RUN" apply_pid) ]] || fail "not the child gap"
  pgrep -f "application_name=$tag " > /dev/null && fail "the tag is already in an argv"
  [[ $(admin -c "select count(*) from pg_stat_activity where application_name = '$tag'") == 0 ]] || fail "already connected"
  pass "parent killed; the child exists, no tag in any argv, no DB connection"
  entry after="$RUN"; rc=$?
  expect_exit "$rc" 3 "after in the child gap"; expect_stop "$RUN" "UNKNOWN: the apply was launched without a recorded identity"
  [[ -z $(rec "$RUN" outcome) ]] || fail "an outcome was judged"; pass "no verdict"
  touch "$B5_R1_DIR/hook-go"
  for _ in $(seq 60); do [[ $(history_has 20261201120000) == 1 ]] && break; sleep 0.5; done
  [[ $(history_has 20261201120000) == 1 ]] || fail "the released child did not write"
  pass "released, the orphaned child exec'd psql and committed: classifying would have been wrong"
  for _ in $(seq 60); do pgrep -f "application_name=$tag " > /dev/null || break; sleep 0.5; done
  pkill -f 'application_name=b5-monitor ' 2>/dev/null; sleep 1
  entry after="$RUN"; rc=$?
  expect_exit "$rc" 3 "after once the child has written"
  [[ -z $(rec "$RUN" outcome) ]] || fail "an outcome was judged"; pass "still UNKNOWN: Kenji decides"
  ;;
*) echo "unknown case"; exit 64 ;;
esac
