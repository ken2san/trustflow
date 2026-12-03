#!/usr/bin/env bash
# R1 cases for B5 (local Docker only). Each case exits nonzero on any wrong
# exit code, SQLSTATE, outcome, readback or tag.
#   r1-cases.sh vf|a|bc|d|1c|e|f|h1|h2
# Needs: the b5-r1 stack running (r1_relay starts the relay on 127.0.0.1:54399).
set -uo pipefail
source "$(dirname "$0")/r1-lib.sh"
r1_relay
CASE=${1:?case}
A='aaaaaaaa-0000-0000-0000-00000000000a'
B='bbbbbbbb-0000-0000-0000-00000000000b'
ISSUE='public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)'

entry() { "$R1_ENTRY" "$@" > "$B5_R1_DIR/entry.out" 2>&1; }
issue() {   # $1 contract -> the RPC's result (or the error line), as service_role
  admin -c "set role service_role" -c "select public.issue_entry_agent_credential(gen_random_uuid(), '$1',
    '11111111-1111-1111-1111-111111111111', 'owner_account', md5(random()::text) || md5(random()::text),
    array['read'], now() + interval '1 day', null)" 2>&1 | tail -1
}
live_a() { admin -c "select count(*) from public.entry_agent_credentials where contract_id = '$A' and revoked_at is null and expires_at > now()"; }
execute_granted() { admin -c "select has_function_privilege('service_role', '$ISSUE', 'EXECUTE')"; }
expect_exit() {   # $1 actual, $2 expected, $3 what
  [[ $1 == "$2" ]] || { tail -5 "$B5_R1_DIR/entry.out"; fail "$3: exit $1, expected $2"; }
  pass "$3: exit $1"
}
expect_outcome() { [[ $(rec "$1" outcome) == "$2" ]] || fail "outcome $(rec "$1" outcome), expected $2"; pass "outcome $2"; }
expect_sqlstate() { grep -qx "sqlstate|$2" "$1/push.facts" || fail "SQLSTATE $2 not reported"; pass "SQLSTATE $2"; }
# During the push window: exactly one CLI connection, carrying the run's tag,
# and no other postgres-role connection outside the script's own names.
expect_tag_coverage() {   # $1 run dir, $2 docker logs since
  local tag logf="$1/connections.log"; tag=$(rec "$1" tag)
  docker logs --since "$2" "$R1_DB" 2>&1 | grep 'connection authorized: user=postgres' > "$logf"
  local tagged other
  tagged=$(grep -c "application_name=$tag\b" "$logf")
  other=$(grep -v "application_name=$tag\b" "$logf" | grep -cv -E 'application_name=(b5-monitor|b5-script|b5-dry|pg_isready)\b')
  [[ $tagged == 1 && $other == 0 ]] || fail "tag coverage: $tagged tagged, $other other"
  pass "tag coverage: one CLI connection, tagged; no other"
}

case $CASE in
vf)  # verify-full refuses an unrelated CA and a name the certificate lacks, for psql and the CLI.
  r1_reset
  ps=(docker run --rm -i --network host -e PGPASSWORD=postgres -v "$B5_R1_DIR/tls:$B5_R1_DIR/tls:ro" postgres:17 psql)
  ok="host=127.0.0.1 port=54399 dbname=postgres user=postgres sslmode=verify-full sslrootcert=$B5_R1_DIR/tls/ca.crt"
  [[ $("${ps[@]}" "$ok" -XAtc 'select 1' 2>&1) == 1 ]] || fail "psql with the right CA"; pass "psql: right CA and name accepted"
  "${ps[@]}" "${ok/ca.crt/other-ca.crt}" -XAtc 'select 1' > /dev/null 2>&1 && fail "psql accepted an unrelated CA"; pass "psql: unrelated CA refused"
  "${ps[@]}" "${ok/host=127.0.0.1/host=localhost}" -XAtc 'select 1' > /dev/null 2>&1 && fail "psql accepted a wrong name"; pass "psql: name not in the certificate refused"
  url="postgresql://postgres@127.0.0.1:54399/postgres?sslmode=verify-full&sslrootcert=$B5_R1_DIR/tls/ca.crt"
  r1_caps
  (cd /tmp && PGPASSWORD=postgres supabase db push --dry-run --db-url "$url" --workdir "$B5_R1_DIR" > /dev/null 2>&1) || fail "CLI with the right CA"
  pass "CLI: right CA and name accepted"
  (cd /tmp && PGPASSWORD=postgres supabase db push --dry-run --db-url "${url/ca.crt/other-ca.crt}" --workdir "$B5_R1_DIR" > /dev/null 2>&1) && fail "CLI accepted an unrelated CA"
  pass "CLI: unrelated CA refused"
  (cd /tmp && PGPASSWORD=postgres supabase db push --dry-run --db-url "${url/127.0.0.1/localhost}" --workdir "$B5_R1_DIR" > /dev/null 2>&1) && fail "CLI accepted a wrong name"
  pass "CLI: name not in the certificate refused"
  ;;
a)  # The settings inside the real migration session.
  r1_reset
  r1_throwaway 20261201110000_r1_session_check.sql "do \$\$ begin
  raise exception 'R1A lock_timeout=% statement_timeout=% user=% app=% iso=% ssl=%',
    current_setting('lock_timeout'), current_setting('statement_timeout'), current_user,
    current_setting('application_name'), current_setting('transaction_isolation'),
    (select ssl from pg_stat_ssl where pid = pg_backend_pid());
end \$\$;"
  entry preflight revoke gate push; rc=$?; run=$(last_run)
  expect_exit "$rc" 2 "throwaway push"; expect_outcome "$run" unapplied; expect_sqlstate "$run" P0001
  want="R1A lock_timeout=5s statement_timeout=2min user=postgres app=$(rec "$run" tag) iso=read committed ssl=t"
  grep -qF "$want" "$run/push.raw" || fail "session settings: $(grep -o 'R1A[^(]*' "$run/push.raw")"
  pass "session settings: $want"
  ;;
bc)  # (c) 3c blocks on an old call held before its insert; (b) it then commits a
     # 6th live row, 3c passes, and the push fails with TF016.
  r1_reset; r1_caps
  r1_hold holder supabase_admin
  r1_send holder "begin; select 1 from public.contracts where id = '$A' for update;"
  r1_hold old postgres
  r1_send old "set role service_role;"
  r1_send old "select public.issue_entry_agent_credential(gen_random_uuid(), '$A', '11111111-1111-1111-1111-111111111111', 'owner_account', md5('old1') || md5('OLD1'), array['read'], now() + interval '1 day', null);"
  sleep 2
  [[ $(admin -c "select wait_event_type from pg_stat_activity where application_name = 'r1-old'") == Lock ]] || fail "the old call is not waiting"
  B5_R1_GATE_TIMEOUT=15 entry preflight revoke gate; rc=$?; run=$(last_run)
  expect_exit "$rc" 1 "(c) 3c with the old call held"
  grep 'waiting on' "$run/run.log" | tail -1 | grep -q 'r1-holder' && grep 'waiting on' "$run/run.log" | tail -1 | grep -q 'r1-old' \
    || fail "(c) 3c did not name both open transactions"
  pass "(c) 3c named the holder and the old call"
  r1_send holder "commit;"; sleep 2
  grep -q '"status": "issued"' "$B5_R1_DIR/hold-old.out" || fail "the old call did not issue"
  r1_close holder; r1_close old; sleep 1
  [[ $(live_a) == 6 ]] || fail "pair A live = $(live_a)"; pass "the old call issued after 3b: pair A has 6 live"
  ev=$(r1_evidence)
  entry all="$ev"; rc=$?; run=$(last_run)
  expect_exit "$rc" 2 "(b) push"; expect_outcome "$run" unapplied; expect_sqlstate "$run" TF016
  [[ $(execute_granted) == f ]] || fail "EXECUTE restored"; pass "EXECUTE still revoked"
  ;;
d)  # (d) after 3b a new call is refused; a clean run restores EXECUTE, the readback
    # equals the fixed expectation, the caps hold; (g) tag coverage.
  r1_reset; r1_caps
  entry preflight revoke; rc=$?; expect_exit "$rc" 0 "3b alone"
  [[ $(issue "$A") == *'permission denied for function issue_entry_agent_credential'* ]] || fail "a new call after 3b was not refused"
  pass "a new call after 3b: permission denied"
  ev=$(r1_evidence)
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ); sleep 1
  entry all="$ev"; rc=$?; run=$(last_run)
  expect_exit "$rc" 0 "clean run"; expect_outcome "$run" applied
  expect_tag_coverage "$run" "$since"
  [[ $(issue "$A") == *'"kind": "live", "status": "limit"'* ]] || fail "pair A not refused with kind live"; pass "pair A (5 live): limit, live"
  [[ $(issue "$B") == *'"kind": "window"'* ]] || fail "pair B not refused with kind window"; pass "pair B (10 in window): limit, window"
  ;;
1c)  # A change to the jobs after step 1 stops the run before any write.
  r1_reset; r1_caps
  ev=$(r1_evidence)
  admin -c "create extension if not exists pg_cron" -c "select cron.schedule('r1-noop', '0 0 1 1 *', 'select 1')" > /dev/null || fail "pg_cron setup"
  entry all="$ev"; rc=$?; run=$(last_run)
  expect_exit "$rc" 1 "run with changed jobs"
  grep -q 'STOP: 1c: differs from the step 1 evidence' "$run/run.log" || fail "not stopped at 1c"
  [[ $(execute_granted) == t ]] || fail "a write happened"; pass "stopped at 1c, EXECUTE untouched"
  grep '^job|' "$run/1c.records" | grep -q '|0 0 1 1 \*|' || fail "the job is not in the records"; pass "the new job is listed, redacted"
  ;;
e)  # (e) the pinned file rolls back whole on section 5's TF017.
  r1_reset; r1_caps
  admin -c "create role r1_owner nologin bypassrls" -c "grant r1_owner to postgres" \
        -c "grant create, usage on schema public to r1_owner" -c "grant select on public.entry_agent_credentials to r1_owner" \
        -c "alter function public.list_entry_agent_credentials(uuid,uuid) owner to r1_owner" > /dev/null || fail "owner setup"
  ev=$(r1_evidence)
  entry all="$ev"; rc=$?; run=$(last_run)
  expect_exit "$rc" 2 "push"; expect_outcome "$run" unapplied; expect_sqlstate "$run" TF017
  grep -q 'credential functions do not share one owner' "$run/push.raw" || fail "TF017 message"; pass "TF017: credential functions do not share one owner"
  ;;
f)  # (f) a lock timeout on a separate, unapplied throwaway version.
  r1_reset
  r1_throwaway 20261201130000_r1_lock_timeout.sql "do \$\$ begin
  lock table public.entry_agent_credentials in access exclusive mode;
end \$\$;"
  go="$B5_R1_DIR/go"; rm -f "$go"
  prev=$(last_run 2>/dev/null || true)
  entry preflight revoke gate wait="$go" push & bg=$!
  run=$(this_run "$prev")
  until grep -q '3c: passed' "$run/run.log" 2>/dev/null; do sleep 0.5; done
  r1_hold holder supabase_admin
  r1_send holder "begin; lock table public.entry_agent_credentials in access exclusive mode;"; sleep 1; touch "$go"
  # Released once the push has failed, so the readback can read (a lock still
  # held there makes the readback fail, which the core reports as UNKNOWN).
  until grep -q 'push: abnormal end' "$run/run.log" 2>/dev/null; do kill -0 $bg 2>/dev/null || break; sleep 0.2; done
  r1_send holder "rollback;"; r1_close holder
  wait $bg; rc=$?
  expect_exit "$rc" 2 "push"; expect_outcome "$run" unapplied; expect_sqlstate "$run" 55P03
  [[ $(admin -c "select count(*) from supabase_migrations.schema_migrations where version like '202612%'") == 0 ]] || fail "history row"
  pass "no history row"
  ;;
h1|h2)  # (h) an interrupted push traced to its end: h1 SIGKILLs the CLI, h2
        # freezes the relay (a silent network drop, which also cuts the monitor).
  r1_reset; r1_caps
  ev=$(r1_evidence)
  go="$B5_R1_DIR/go"; rm -f "$go"
  [[ $CASE == h2 ]] && export B5_R1_PUSH_TIMEOUT=20
  prev=$(last_run 2>/dev/null || true)
  entry preflight evidence="$ev" revoke gate wait="$go" push & bg=$!
  run=$(this_run "$prev")
  until grep -q '3c: passed' "$run/run.log" 2>/dev/null; do sleep 0.5; done
  r1_hold holder supabase_admin
  r1_send holder "begin; lock table public.entry_agent_credentials in share mode;"; sleep 1; touch "$go"
  for _ in $(seq 60); do
    [[ -n $(admin -c "select pid from pg_stat_activity where application_name = '$(rec "$run" tag)' and wait_event_type = 'Lock'") ]] && break
    sleep 0.1
  done
  [[ -n $(admin -c "select pid from pg_stat_activity where application_name = '$(rec "$run" tag)' and wait_event_type = 'Lock'") ]] || fail "the push never waited on the lock"
  if [[ $CASE == h1 ]]; then kill -KILL "$(rec "$run" cli_pid | cut -d'|' -f1)"; else docker pause b5-r1-relay > /dev/null; fi
  sleep 0.3; r1_send holder "commit;"; r1_close holder
  wait $bg; rc=$?
  if [[ $CASE == h1 ]]; then
    expect_exit "$rc" 2 "after SIGKILL"; expect_outcome "$run" applied
    grep -q '^candidates_gone|' "$run/record" && grep -q '^cli_ended|' "$run/record" || fail "the end was not proven before judging"
    pass "CLI end and backend end proven before the snapshot"
  else
    docker unpause b5-r1-relay > /dev/null
    expect_exit "$rc" 3 "after a network drop"
    grep -q '^monitor_lost|' "$run/record" || fail "monitoring loss not recorded"; pass "monitoring loss: outcome unknown"
    [[ -z $(grep '^outcome|' "$run/record") ]] || fail "an outcome was judged after the loss"
    # Kenji's separate approval would cover the re-check; here the relay is
    # back, the backend ends with the CLI's closed connection.
    sleep 2
    entry after="$run"; rc=$?
    expect_exit "$rc" 2 "re-check"; expect_outcome "$run" applied
  fi
  ;;
*) echo "unknown case"; exit 64 ;;
esac
