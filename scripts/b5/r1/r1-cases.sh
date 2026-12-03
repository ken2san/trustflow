#!/usr/bin/env bash
# R1 cases for B5 (local Docker only). Usage: r1-cases.sh a|bc|d|e|f|h1|h2
# Needs: the b5-r1 stack running, and tcp-proxy.py relaying 54399 -> 54322.
set -uo pipefail
source "$(dirname "$0")/r1-lib.sh"
APPLY="$R1_REPO/scripts/b5/b5-apply.sh"
CASE=${1:?case}
export B5_LOG_DIR="$B5_R1_DIR/logs/$CASE"
rm -rf "$B5_LOG_DIR"; mkdir -p "$B5_LOG_DIR"
use_caps() {
  r1_add "$R1_REPO/supabase/migrations/$R1_CAPS"
  export B5_EXPECT_FILE=$R1_CAPS B5_EXPECT_SHA256
  B5_EXPECT_SHA256=$(sha "$R1_REPO/supabase/migrations/$R1_CAPS")
  [[ $(git -C "$R1_REPO" hash-object "$B5_R1_DIR/supabase/migrations/$R1_CAPS") == \
     $(git -C "$R1_REPO" rev-parse "HEAD:supabase/migrations/$R1_CAPS") ]] || { echo "caps file differs from HEAD"; exit 1; }
}
use_throwaway() {   # $1 file name, $2 SQL
  printf '%s\n' "$2" > "$B5_LOG_DIR/$1"; r1_add "$B5_LOG_DIR/$1"
  export B5_EXPECT_FILE=$1 B5_EXPECT_SHA256; B5_EXPECT_SHA256=$(sha "$B5_LOG_DIR/$1")
}
issue() {   # $1 contract id -> the RPC's result, called as service_role
  admin -c "set role service_role" -c "select public.issue_entry_agent_credential(gen_random_uuid(), '$1',
    '11111111-1111-1111-1111-111111111111', 'owner_account', md5(random()::text) || md5(random()::text),
    array['read'], now() + interval '1 day', null)" 2>&1 | tail -1
}
live_a() { admin -c "select count(*) from public.entry_agent_credentials where contract_id = 'aaaaaaaa-0000-0000-0000-00000000000a' and revoked_at is null and expires_at > now()"; }

case $CASE in
a)  # The settings the real migration session runs with, seen from inside it.
  r1_reset
  use_throwaway 20261201110000_r1_session_check.sql "do \$\$ begin
  raise exception 'R1A lock_timeout=% statement_timeout=% user=% app=% iso=%',
    current_setting('lock_timeout'), current_setting('statement_timeout'), current_user,
    current_setting('application_name'), current_setting('transaction_isolation');
end \$\$;"
  "$APPLY" preflight && "$APPLY" revoke && "$APPLY" gate; "$APPLY" push; echo "exit $?"
  grep -o 'R1A [^"]*' "$B5_LOG_DIR"/b5-push-*.cli | head -1
  ;;
bc)  # (c) 3c blocks on an old call held before its insert; (b) once that call
     # commits a 6th live row, 3c passes and the push fails with TF016.
  r1_reset; use_caps
  "$APPLY" preflight || exit 1
  r1_hold holder supabase_admin
  r1_send holder "begin; select 1 from public.contracts where id = 'aaaaaaaa-0000-0000-0000-00000000000a' for update;"
  r1_hold old postgres
  r1_send old "set role service_role;"
  r1_send old "select public.issue_entry_agent_credential(gen_random_uuid(), 'aaaaaaaa-0000-0000-0000-00000000000a', '11111111-1111-1111-1111-111111111111', 'owner_account', md5('old1') || md5('OLD1'), array['read'], now() + interval '1 day', null);"
  sleep 2
  echo "old call waiting: $(admin -c "select wait_event_type || ':' || state from pg_stat_activity where application_name = 'r1-old'")"
  "$APPLY" revoke || exit 1
  echo "--- (c) 3c with a 15 s limit, old call held:"
  B5_GATE_TIMEOUT=15 "$APPLY" gate; echo "gate exit $? (expected 1)"
  r1_send holder "commit;"
  sleep 2
  echo "old call result: $(tail -1 "$B5_LOG_DIR/hold-old.out")"
  r1_close holder; r1_close old; sleep 1
  echo "pair A live after the old call: $(live_a)"
  echo "--- (b) 3c again, then the push:"
  "$APPLY" gate || exit 1
  "$APPLY" push; echo "push exit $? (expected 2, unapplied)"
  grep -o 'TF016\|over the cap[^"]*' "$B5_LOG_DIR"/b5-push-*.cli | sort -u
  echo "pair A live: $(live_a); issue EXECUTE for service_role: $(admin -c "select has_function_privilege('service_role', 'public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)', 'EXECUTE')")"
  ;;
d)  # (d) after 3b a new call is refused; a clean push restores EXECUTE and the
    # caps hold. (g) every CLI connection of the push carries its tag.
  r1_reset; use_caps
  "$APPLY" preflight && "$APPLY" revoke || exit 1
  echo "new call after 3b: $(issue aaaaaaaa-0000-0000-0000-00000000000a)"
  "$APPLY" gate || exit 1
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ); sleep 1
  "$APPLY" push; rc=$?; echo "push exit $rc (expected 0)"
  sleep 1; docker logs --since "$since" "$R1_DB" 2>&1 | grep 'connection authorized' > "$B5_LOG_DIR/connections.log"
  tag=$(cat "$B5_LOG_DIR/last-tag")
  echo "--- (g) connections authorized during the push window:"
  sed -E 's/^([^ ]+) [^[]*\[([0-9]+)\].*user=([^ ]+).*application_name=([^ ]+).*/\1 pid=\2 user=\3 app=\4/' "$B5_LOG_DIR/connections.log"
  echo "via the relay (the CLI): $(grep -vc '^127.0.0.1' "$B5_LOG_DIR/connections.log"), of them tagged: $(grep -v '^127.0.0.1' "$B5_LOG_DIR/connections.log" | grep -c "application_name=$tag")"
  echo "untagged postgres-role connections outside the script's names: $(grep 'user=postgres' "$B5_LOG_DIR/connections.log" | grep -v "application_name=$tag" | grep -vc 'application_name=b5-\(monitor\|script\|dry\)')"
  echo "monitor lines naming the tag: $(grep -c "$tag" "$B5_LOG_DIR/$tag.monitor")"
  (( rc == 0 )) || exit 1
  echo "--- caps after the push:"
  echo "pair A (5 live): $(issue aaaaaaaa-0000-0000-0000-00000000000a)"
  echo "pair B (10 in window): $(issue bbbbbbbb-0000-0000-0000-00000000000b)"
  cp "$B5_LOG_DIR/after.snapshot" "$B5_R1_DIR/expected-readback"
  ;;
e)  # (e) the pinned file, unmodified, rolls back whole when section 5 raises
    # TF017: the old list's owner is moved first to a role that can see every
    # row (so the visibility check passes) but does not own the issue function.
  r1_reset; use_caps
  admin -c "create role r1_owner nologin bypassrls" -c "grant r1_owner to postgres" \
        -c "grant create, usage on schema public to r1_owner" \
        -c "alter function public.list_entry_agent_credentials(uuid,uuid) owner to r1_owner" > /dev/null || exit 1
  "$APPLY" preflight && "$APPLY" revoke && "$APPLY" gate || exit 1
  cat_before=$(r1_catalog)
  "$APPLY" push; echo "push exit $? (expected 2, unapplied)"
  grep -o 'ERROR: [^(]*(SQLSTATE [A-Z0-9]*)' "$B5_LOG_DIR"/b5-push-*.cli | sort -u
  echo "after == post-revoke snapshot: $(cmp -s "$B5_LOG_DIR/revoked.snapshot" "$B5_LOG_DIR/after.snapshot" && echo yes || echo NO)"
  echo "catalog digest equal: $([[ $cat_before == "$(r1_catalog)" ]] && echo yes || echo NO)"
  echo "bounded exists: $(admin -c "select to_regprocedure('public.list_entry_agent_credentials_bounded(uuid,uuid)') is not null")"
  ;;
f)  # (f) a lock timeout on a separate, unapplied throwaway version.
  r1_reset
  # Inside a DO block, as the caps file does: the CLI's batch is an implicit
  # transaction, where a top-level LOCK TABLE fails with 25P01 (T267).
  use_throwaway 20261201130000_r1_lock_timeout.sql "do \$\$ begin
  lock table public.entry_agent_credentials in access exclusive mode;
end \$\$;"
  "$APPLY" preflight || exit 1
  cat_before=$(r1_catalog)
  r1_hold holder supabase_admin
  r1_send holder "begin; lock table public.entry_agent_credentials in access exclusive mode;"
  sleep 1
  start=$SECONDS; "$APPLY" push; echo "push exit $? after $((SECONDS - start)) s (expected 2, unapplied)"
  grep -o 'ERROR: [^(]*(SQLSTATE [A-Z0-9]*)' "$B5_LOG_DIR"/b5-push-*.cli | sort -u
  r1_send holder "rollback;"; r1_close holder; sleep 1
  echo "catalog digest equal: $([[ $cat_before == "$(r1_catalog)" ]] && echo yes || echo NO)"
  echo "history rows for 2026-12: $(admin -c "select count(*) from supabase_migrations.schema_migrations where version like '202612%'")"
  ;;
h1|h2)  # (h) an interrupted push traced to its end (T353 section 2).
    # The push is made to wait on a lock; then h1 SIGKILLs the CLI, h2 freezes
    # the relay (a silent network drop). The lock is released right after.
  r1_reset; use_caps
  "$APPLY" preflight && "$APPLY" revoke && "$APPLY" gate || exit 1
  r1_hold holder supabase_admin
  r1_send holder "begin; lock table public.entry_agent_credentials in share mode;"
  sleep 1
  [[ $CASE == h2 ]] && export B5_PUSH_TIMEOUT=20
  "$APPLY" push > "$B5_LOG_DIR/push.out" 2>&1 &
  apply=$!
  for _ in $(seq 40); do
    waiting=$(admin -c "select pid from pg_stat_activity where application_name like 'b5-push-%' and wait_event_type = 'Lock'")
    [[ -n $waiting ]] && break; sleep 0.1
  done
  echo "push backend waiting on the lock: pid ${waiting:-none}"
  if [[ $CASE == h1 ]]; then
    kill -KILL "$(cat "$B5_LOG_DIR/last-cli")"; echo "CLI SIGKILLed"
  else
    kill -STOP "$(cat "$B5_R1_DIR/proxy.pid")"; echo "relay frozen (SIGSTOP)"
  fi
  sleep 0.3
  r1_send holder "commit;"; echo "lock released"
  sleep 2
  echo "server side 2 s later: $(admin -c "select pid || ' ' || coalesce(state, '') || ' xact=' || coalesce(xact_start::text, '-') from pg_stat_activity where application_name like 'b5-push-%'")"
  wait $apply; rc=$?
  r1_close holder
  cat "$B5_LOG_DIR/push.out"; echo "apply exit $rc"
  if [[ $CASE == h2 ]]; then
    kill -CONT "$(cat "$B5_R1_DIR/proxy.pid")"
  fi
  ;;
*) echo "unknown case"; exit 64 ;;
esac
