#!/usr/bin/env bash
# B5: apply the credential caps migration (runbook .ada/claude-report-353.md).
# The same script runs in R1 (local Docker) and in production; only the
# environment below differs. It never prints the password.
#
#   b5-apply.sh preflight | revoke | gate | push | readback | snapshot | after | all
#
# Environment:
#   PGPASSWORD          the database password (read by psql and the CLI; never printed)
#   B5_CLI_HOST/PORT    where the Supabase CLI connects (production: the direct host, 5432)
#   B5_DB_NAME          default postgres;   B5_DB_USER  default postgres
#   B5_SSLMODE          production: require; R1: disable
#   B5_PSQL             psql command prefix (default: psql)
#   B5_PSQL_CONNINFO    psql conninfo without password or application_name
#   B5_WORKDIR          the Supabase project dir holding exactly the pinned migrations
#   B5_EXPECT_FILE      the one migration file the dry run must list
#   B5_EXPECT_SHA256    its sha256
#   B5_GATE_TIMEOUT     3c limit in seconds (default 120)
#   B5_PUSH_TIMEOUT     push limit in seconds (default 300)
#   B5_LOG_DIR          where logs go (default ./b5-logs)
#   B5_EXPECT_READBACK  optional file: the readback a successful apply must equal
set -euo pipefail

CLI_VERSION=2.105.0
ISSUE='public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)'
LIST='public.list_entry_agent_credentials(uuid,uuid)'
BOUNDED='public.list_entry_agent_credentials_bounded(uuid,uuid)'
# Session settings for the migration session, URL-encoded. Compared byte for
# byte between R1 and production.
URL_OPTIONS='options=-c%20lock_timeout%3D5s%20-c%20statement_timeout%3D2min'

: "${PGPASSWORD:?PGPASSWORD must be set}"
: "${B5_CLI_HOST:?}" "${B5_CLI_PORT:?}" "${B5_SSLMODE:?}" "${B5_PSQL_CONNINFO:?}"
: "${B5_WORKDIR:?}" "${B5_EXPECT_FILE:?}" "${B5_EXPECT_SHA256:?}"
DB_NAME=${B5_DB_NAME:-postgres}
DB_USER=${B5_DB_USER:-postgres}
GATE_TIMEOUT=${B5_GATE_TIMEOUT:-120}
PUSH_TIMEOUT=${B5_PUSH_TIMEOUT:-300}
LOG_DIR=${B5_LOG_DIR:-./b5-logs}
read -r -a PSQL <<< "${B5_PSQL:-psql}"
[[ $DB_USER =~ ^[a-z_]+$ ]] || { echo "STOP: unexpected DB user"; exit 1; }
mkdir -p "$LOG_DIR"

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$LOG_DIR/b5.log" >&2; }
stop() { log "STOP: $*"; exit "${2:-1}"; }

# One psql session per call, named so the monitor can tell it apart.
q() {
  local app=$1; shift
  "${PSQL[@]}" "$B5_PSQL_CONNINFO application_name=$app" -X -q -At -v ON_ERROR_STOP=1 "$@"
}

# The CLI URL without the password; the CLI reads PGPASSWORD.
cli_url() {
  printf 'postgresql://%s@%s:%s/%s?sslmode=%s&%s&application_name=%s' \
    "$DB_USER" "$B5_CLI_HOST" "$B5_CLI_PORT" "$DB_NAME" "$B5_SSLMODE" "$URL_OPTIONS" "$1"
}

# What a successful or failed apply is judged by: history, each function's
# body digest, owner and grants, and the table's indexes.
snapshot() {
  q b5-script <<SQL
select 'history|' || coalesce(string_agg(version, ',' order by version), '')
  from supabase_migrations.schema_migrations where version >= '20261201000000';
select f.label || '|' || coalesce(md5(p.prosrc), 'absent') || '|' || coalesce(pg_get_userbyid(p.proowner), '-')
  || '|' || coalesce(p.proacl::text, '-')
  || '|' || case when p.oid is null then '-' else
       has_function_privilege('service_role', p.oid, 'EXECUTE')::text || ','
       || has_function_privilege('anon', p.oid, 'EXECUTE')::text || ','
       || has_function_privilege('authenticated', p.oid, 'EXECUTE')::text end
  from (values (1, 'issue', '$ISSUE'), (2, 'list', '$LIST'), (3, 'bounded', '$BOUNDED')) f(n, label, sig)
  left join pg_proc p on p.oid = to_regprocedure(f.sig)
  order by f.n;
select 'indexes|' || string_agg(indexname, ',' order by indexname)
  from pg_indexes where schemaname = 'public' and tablename = 'entry_agent_credentials';
SQL
}

# The session that reads pg_stat_activity must see every backend's row.
monitor_visible() {
  [[ $(q b5-monitor -c "select (r.rolsuper or pg_has_role(current_user, 'pg_read_all_stats', 'MEMBER'))
        from pg_roles r where r.rolname = current_user") == t ]]
}

preflight() {
  log "preflight"
  local v; v=$(supabase --version 2>/dev/null | tail -1)
  [[ $v == "$CLI_VERSION" ]] || stop "supabase CLI is $v, not $CLI_VERSION"
  log "option string: $URL_OPTIONS sslmode=$B5_SSLMODE; flags: db push --db-url <url> --workdir <pinned> --yes"
  local f="$B5_WORKDIR/supabase/migrations/$B5_EXPECT_FILE"
  [[ -f $f ]] || stop "missing $f"
  [[ $(shasum -a 256 "$f" | cut -d' ' -f1) == "$B5_EXPECT_SHA256" ]] || stop "$B5_EXPECT_FILE differs from the pinned file"
  local show
  show=$(q b5-script -c "set lock_timeout = '5s'" -c "set statement_timeout = '2min'" \
    -c "select current_setting('lock_timeout') || ',' || current_setting('statement_timeout') || ',' || current_setting('default_transaction_isolation') || ',' || current_user")
  [[ $show == "5s,2min,read committed,$DB_USER" ]] || stop "session check: $show"
  monitor_visible || stop "this role cannot see every backend (needs superuser or pg_read_all_stats)"
  local dry
  dry=$(supabase db push --dry-run --db-url "$(cli_url b5-dry)" --workdir "$B5_WORKDIR" 2>&1) || stop "dry run failed"
  printf '%s\n' "$dry" >> "$LOG_DIR/dry-run.log"
  local listed; listed=$(printf '%s\n' "$dry" | grep -oE '[0-9]{14}_[a-z0-9_]+\.sql' | sort -u)
  [[ $listed == "$B5_EXPECT_FILE" ]] || stop "dry run lists: ${listed:-nothing}"
  snapshot > "$LOG_DIR/before.snapshot"
  log "preflight passed; snapshot saved"
}

revoke() {
  log "3b: revoke EXECUTE on issue from service_role"
  q b5-script -c "revoke execute on function $ISSUE from service_role"
  [[ $(q b5-script -c "select has_function_privilege('service_role', '$ISSUE', 'EXECUTE')") == f ]] \
    || stop "EXECUTE still granted after 3b"
  # The state an unapplied push must leave behind.
  snapshot > "$LOG_DIR/revoked.snapshot"
}

gate() {
  local t_r; t_r=$(q b5-script -c "select clock_timestamp()")
  log "3c: t_R = $t_r"
  local deadline=$((SECONDS + GATE_TIMEOUT)) open
  while :; do
    monitor_visible || stop "3c: backend visibility not proven"
    [[ $(q b5-script -c "select has_function_privilege('service_role', '$ISSUE', 'EXECUTE')") == f ]] \
      || stop "3c: EXECUTE is granted again"
    open=$(q b5-script -c "select pid || ' ' || usename || ' ' || coalesce(application_name, '') || ' ' || coalesce(state, '')
      from pg_stat_activity where pid <> pg_backend_pid() and xact_start <= '$t_r'::timestamptz")
    [[ -z $open ]] && { log "3c passed"; return 0; }
    log "3c waiting on: $(tr '\n' ';' <<< "$open")"
    (( SECONDS < deadline )) || stop "3c not clear within ${GATE_TIMEOUT}s"
    sleep 5
  done
}

# Every backend the push could own: its tag, or the CLI's role starting after
# T0 under a name this script does not use.
watch_query() {
  cat <<SQL
select 'B|' || pid || '|' || backend_start || '|' || datname || '|' || usename || '|'
  || coalesce(application_name, '') || '|' || coalesce(state, '') || '|' || coalesce(xact_start::text, '')
from pg_stat_activity
where pid <> pg_backend_pid()
  and (application_name = '$1'
       or (usename = '$DB_USER' and backend_start >= '$2'::timestamptz
           and coalesce(application_name, '') not in ('b5-monitor', 'b5-script', 'b5-dry')))
SQL
}

push() {
  local tag; tag="b5-push-$(uuidgen | tr 'A-Z' 'a-z')"
  local mlog="$LOG_DIR/$tag.monitor" clog="$LOG_DIR/$tag.cli"
  monitor_visible || stop "monitor cannot see every backend"
  local t0; t0=$(q b5-monitor -c "select clock_timestamp()")
  log "push: tag $tag, T0 $t0 (database clock)"
  ( while :; do
      printf 'T|%s|vis=%s\n' "$(date -u +%H:%M:%S.%N)" "$(monitor_visible && echo t || echo f)"
      q b5-monitor -c "$(watch_query "$tag" "$t0")" || echo "E|monitor query failed"
      sleep 0.5
    done ) >> "$mlog" 2>&1 &
  local mon=$!
  supabase db push --db-url "$(cli_url "$tag")" --workdir "$B5_WORKDIR" --yes > "$clog" 2>&1 &
  local cli=$!
  log "push: CLI pid $cli"
  printf '%s\n' "$cli" > "$LOG_DIR/last-cli"
  local rc=0 deadline=$((SECONDS + PUSH_TIMEOUT))
  while kill -0 "$cli" 2>/dev/null && (( SECONDS < deadline )); do sleep 1; done
  if kill -0 "$cli" 2>/dev/null; then
    log "push: CLI still running after ${PUSH_TIMEOUT}s; ending it"
    kill -TERM "$cli" 2>/dev/null || true; sleep 5; kill -KILL "$cli" 2>/dev/null || true
  fi
  wait "$cli" || rc=$?
  sleep 1; kill "$mon" 2>/dev/null || true; wait "$mon" 2>/dev/null || true
  printf '%s\n' "$tag" > "$LOG_DIR/last-tag"
  printf '%s\n' "$t0" > "$LOG_DIR/last-t0"
  if (( rc == 0 )) && grep -q 'Finished supabase db push' "$clog"; then
    log "push: finished"
    readback
  else
    log "push: abnormal end (exit $rc); outcome unknown until proven"
    after_abnormal "$tag" "$t0" "$cli"
  fi
}

# T353 section 2: the run is over only when the CLI is dead, the monitor still
# sees everything, no backend of this push remains, and no prepared
# transaction exists. Only then is the snapshot read. Never retries.
after_abnormal() {
  local tag=$1 t0=$2 cli=$3
  if kill -0 "$cli" 2>/dev/null || ps -p "$cli" > /dev/null 2>&1; then
    stop "UNKNOWN: the CLI process $cli is still alive" 3
  fi
  log "after: CLI process $cli has ended"
  monitor_visible || stop "UNKNOWN: monitor visibility not proven" 3
  local pairs left deadline=$((SECONDS + 180))
  pairs=$(grep '^B|' "$LOG_DIR/$tag.monitor" 2>/dev/null | cut -d'|' -f2,3 | sort -u || true)
  log "after: backends seen by the monitor: $(tr '\n' ';' <<< "${pairs:-none}")"
  while :; do
    left=$(q b5-monitor -c "$(watch_query "$tag" "$t0")")
    if [[ -n $pairs ]]; then
      while IFS='|' read -r pid start; do
        left+=$(q b5-monitor -c "select 'B|' || pid || '|' || backend_start from pg_stat_activity
          where pid = $pid and backend_start = '$start'::timestamptz")
      done <<< "$pairs"
    fi
    [[ -z $left ]] && break
    log "after: still present: $(tr '\n' ';' <<< "$left")"
    (( SECONDS < deadline )) || stop "UNKNOWN: a backend of this push is still present; ending it needs Kenji's separate approval" 3
    sleep 15
  done
  local prepared
  prepared=$(q b5-monitor -c "select gid from pg_prepared_xacts where database = current_database()")
  [[ -z $prepared ]] || stop "UNKNOWN: prepared transaction(s): $prepared" 3
  log "after: no backend, no prepared transaction; reading a new snapshot"
  snapshot > "$LOG_DIR/after.snapshot"
  classify
}

classify() {
  local s="$LOG_DIR/after.snapshot" h b idx ref="$LOG_DIR/revoked.snapshot"
  [[ -f $ref ]] || ref="$LOG_DIR/before.snapshot"
  h=$(grep '^history|' "$s" | cut -d'|' -f2)
  b=$(grep '^bounded|' "$s" | cut -d'|' -f2)
  idx=$(grep -c 'entry_agent_credentials_pair_created' "$s" || true)
  if [[ $h == *20261201120000* && $b != absent && $idx == 1 ]]; then
    stop "OUTCOME applied: a new resume approval is needed for step 5" 2
  elif [[ $h != *20261201120000* && $b == absent && $idx == 0 ]] && cmp -s "$ref" "$s"; then
    stop "OUTCOME unapplied: re-run (re-gated) or RB-Grant, each its own approval" 2
  else
    stop "OUTCOME mixed: touch nothing, escalate" 2
  fi
}

readback() {
  snapshot > "$LOG_DIR/after.snapshot"
  cat "$LOG_DIR/after.snapshot" >&2
  local s="$LOG_DIR/after.snapshot"
  grep -q '^history|.*20261201120000' "$s" || stop "readback: no history row" 2
  grep -q '^issue|.*|true,false,false$' "$s" || stop "readback: issue EXECUTE not service_role only" 2
  grep -q '^list|.*|true,false,false$' "$s" || stop "readback: list EXECUTE not service_role only" 2
  grep -q '^bounded|.*|true,false,false$' "$s" || stop "readback: bounded EXECUTE not service_role only" 2
  grep -q 'entry_agent_credentials_pair_created' "$s" || stop "readback: index missing" 2
  if [[ -n ${B5_EXPECT_READBACK:-} ]]; then
    # Digest, owner and per-role EXECUTE, not the raw ACL text.
    cmp -s <(grep -v -e '^history|' -e '^#' "$B5_EXPECT_READBACK" | cut -d'|' -f1-3,5) \
           <(grep -v '^history|' "$s" | cut -d'|' -f1-3,5) \
      || stop "readback differs from the recorded expectation" 2
  fi
  log "readback passed"
}

case ${1:-} in
  preflight) preflight ;;
  revoke) revoke ;;
  gate) gate ;;
  push) push ;;
  readback) readback ;;
  snapshot) snapshot ;;
  # Re-check an abnormal end later, e.g. after a separately approved termination.
  after) after_abnormal "$(cat "$LOG_DIR/last-tag")" "$(cat "$LOG_DIR/last-t0")" "$(cat "$LOG_DIR/last-cli")" ;;
  all) preflight; revoke; gate; push ;;
  *) echo "usage: $0 preflight|revoke|gate|push|readback|snapshot|after|all" >&2; exit 64 ;;
esac
