# B5 core (runbook .ada/claude-report-353.md, fixes from Codex T264).
# Sourced only by an entry: b5-production.sh or r1/b5-r1.sh. The entry fixes
# the target as readonly constants before sourcing; nothing here reads a
# target, client or option from the environment except PGPASSWORD.
#
# Exit codes: 0 applied and verified; 1 stopped before any write, or a
# precondition failed; 2 outcome determined after an abnormal end (applied /
# unapplied / mixed); 3 outcome unknown.
[[ ${B5_ENTRY:-} == production || ${B5_ENTRY:-} == r1 ]] || { echo "b5-core: source it from an entry" >&2; exit 64; }
set +x
set -euo pipefail
umask 077
unset B5_QDB

readonly B5_CLI_VERSION=2.105.0
readonly B5_ISSUE='public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)'
readonly B5_LIST='public.list_entry_agent_credentials(uuid,uuid)'
readonly B5_BOUNDED='public.list_entry_agent_credentials_bounded(uuid,uuid)'
readonly B5_VERSION=20261201120000
# The migration session's settings: the same text in the psql conninfo and the CLI URL.
readonly B5_SESSION_OPTIONS='-c lock_timeout=5s -c statement_timeout=2min'
readonly B5_SESSION_OPTIONS_URL='-c%20lock_timeout%3D5s%20-c%20statement_timeout%3D2min'
readonly B5_KNOWN_APPS="'b5-monitor','b5-script','b5-dry'${B5_EXTRA_KNOWN_APPS:-}"

# Nothing in the environment may redirect psql or carry a password into a
# definition; PGPASSWORD alone carries the password.
unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGSSLMODE PGSSLROOTCERT PGSERVICE \
  PGSERVICEFILE PGOPTIONS PGAPPNAME PGPASSFILE PGSSLCERT PGSSLKEY PGTARGETSESSIONATTRS
: "${PGPASSWORD:?PGPASSWORD must be set}"
for v in B5_HOST B5_PORT B5_DB B5_USER B5_CA B5_CA_SHA256 B5_WORKDIR B5_MIGRATION B5_MIGRATION_SHA256 \
         B5_RUN_ROOT B5_EXPECT_APPLIED B5_GATE_TIMEOUT B5_PUSH_TIMEOUT; do
  [[ -n ${!v:-} ]] || { echo "b5-core: $v not fixed by the entry" >&2; exit 64; }
done
[[ ${#B5_PSQL[@]} -gt 0 ]] || { echo "b5-core: B5_PSQL not fixed by the entry" >&2; exit 64; }
[[ $B5_USER =~ ^[a-z_]+$ && $B5_DB =~ ^[a-z_]+$ && $B5_PORT =~ ^[0-9]+$ && $B5_HOST =~ ^[A-Za-z0-9.-]+$ ]] \
  || { echo "b5-core: malformed target" >&2; exit 64; }
[[ $B5_CA =~ ^/[A-Za-z0-9._/-]+$ ]] || { echo "b5-core: malformed CA path" >&2; exit 64; }

B5_RUN_DIR=''
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$B5_RUN_DIR/run.log" >&2; }
record() { printf '%s|%s\n' "$1" "$2" >> "$B5_RUN_DIR/record"; }
stop() { log "STOP: $1"; record stop "$(date -u +%FT%TZ) $1"; exit "${2:-1}"; }

# The one connection definition. psql gets it as a conninfo, the CLI as a URL.
conninfo() {   # $1 application_name, $2 optional dbname override
  printf "host=%s port=%s dbname=%s user=%s sslmode=verify-full sslrootcert=%s application_name=%s options='%s'" \
    "$B5_HOST" "$B5_PORT" "${2:-$B5_DB}" "$B5_USER" "$B5_CA" "$1" "$B5_SESSION_OPTIONS"
}
cli_url() {   # $1 application_name
  printf 'postgresql://%s@%s:%s/%s?sslmode=verify-full&sslrootcert=%s&options=%s&application_name=%s' \
    "$B5_USER" "$B5_HOST" "$B5_PORT" "$B5_DB" "$B5_CA" "$B5_SESSION_OPTIONS_URL" "$1"
}
q() {   # $1 application_name; the rest go to psql. Output is our own query rows.
  local app=$1; shift
  "${B5_PSQL[@]}" "$(conninfo "$app" "${B5_QDB:-}")" -X -q -At -v ON_ERROR_STOP=1 "$@"
}

# The CLI's raw output never reaches a log: only allowlisted facts are kept.
# R1 keeps the raw file for its assertions; production deletes it.
cli_facts() {   # $1 label, $2 raw file
  {
    grep -q 'Finished supabase db push' "$2" && echo 'finished|yes' || echo 'finished|no'
    { grep -oE 'SQLSTATE [0-9A-Z]{5}' "$2" || true; } | sort -u | sed 's/^SQLSTATE /sqlstate|/'
    { grep -oE '[0-9]{14}_[a-z0-9_]+\.sql' "$2" || true; } | sort -u | sed 's/^/file|/'
  } > "$B5_RUN_DIR/$1.facts"
  if [[ ${B5_KEEP_RAW:-0} == 1 ]]; then mv "$2" "$B5_RUN_DIR/$1.raw"; else rm -f "$2"; fi
}

start_run() {
  B5_TAG="b5-push-$(uuidgen | tr 'A-Z' 'a-z')"
  B5_RUN_DIR="$B5_RUN_ROOT/$(date -u +%Y%m%dT%H%M%SZ)-$B5_TAG"
  mkdir -p "$B5_RUN_DIR"
  local cli; cli=$(command -v supabase)
  record entry "$B5_ENTRY"
  record target "host=$B5_HOST port=$B5_PORT dbname=$B5_DB user=$B5_USER sslmode=verify-full"
  record ca_sha256 "$B5_CA_SHA256"
  record migration "$B5_MIGRATION $B5_MIGRATION_SHA256"
  record tag "$B5_TAG"
  record cli "$cli $(supabase --version 2>/dev/null | tail -1) sha256=$(shasum -a 256 "$(readlink -f "$cli")" | cut -d' ' -f1)"
  record started "$(date -u +%FT%TZ)"
  log "run $B5_RUN_DIR"
}

preflight() {
  log "4-pre: preflight"
  [[ $(supabase --version 2>/dev/null | tail -1) == "$B5_CLI_VERSION" ]] || stop "supabase CLI is not $B5_CLI_VERSION"
  [[ $(shasum -a 256 "$B5_CA" | cut -d' ' -f1) == "$B5_CA_SHA256" ]] || stop "the CA file is not the pinned one"
  local f="$B5_WORKDIR/supabase/migrations/$B5_MIGRATION"
  [[ -f $f && $(shasum -a 256 "$f" | cut -d' ' -f1) == "$B5_MIGRATION_SHA256" ]] || stop "$B5_MIGRATION is not the pinned file"
  local s
  s=$(q b5-script -c "select current_setting('lock_timeout') || ',' || current_setting('statement_timeout') || ','
    || current_setting('default_transaction_isolation') || ',' || current_user || ',' || current_database()
    || ',' || (select ssl from pg_stat_ssl where pid = pg_backend_pid())") || stop "cannot connect with the pinned definition"
  [[ $s == "5s,2min,read committed,$B5_USER,$B5_DB,true" ]] || stop "session check: $s"
  record session "$s"
  local dry; dry=$(mktemp "$B5_RUN_DIR/.raw.XXXXXX")
  supabase db push --dry-run --db-url "$(cli_url b5-dry)" --workdir "$B5_WORKDIR" > "$dry" 2>&1 || { cli_facts dry "$dry"; stop "dry run failed"; }
  cli_facts dry "$dry"
  [[ $(grep '^file|' "$B5_RUN_DIR/dry.facts") == "file|$B5_MIGRATION" ]] || stop "the dry run does not list exactly $B5_MIGRATION"
  log "4-pre: passed"
}

# 1c (T353 section 1) against the pinned target, redacted: no command text.
onec() {
  local cron_db pre ext
  cron_db=$(q b5-script -c "select coalesce(current_setting('cron.database_name', true), '')")
  echo "target|$B5_DB"
  if [[ -z $cron_db ]]; then
    pre=$(q b5-script -c "select case when position('pg_cron' in current_setting('shared_preload_libraries')) > 0 then 'yes' else 'no' end" 2>/dev/null || echo unreadable)
    echo "cron_db|-"; echo "preload|$pre"; return
  fi
  echo "cron_db|$cron_db"
  ext=$(B5_QDB=$cron_db q b5-script -c "select coalesce((select extversion from pg_extension where extname = 'pg_cron'), 'absent')")
  echo "ext|$ext"
  [[ $ext == absent ]] && return
  B5_QDB=$cron_db q b5-script <<'SQL'
select 'columns|' || string_agg(attname, ',' order by attname) from pg_attribute
  where attrelid = 'cron.job'::regclass and attnum > 0 and not attisdropped
    and attname in ('jobid','schedule','command','nodename','nodeport','database','username','active');
select 'vis|' || current_user || '|' || concat_ws(',', r.rolsuper, r.rolbypassrls, c.relrowsecurity, c.relforcerowsecurity,
         pg_has_role(current_user, c.relowner, 'USAGE'), has_table_privilege('cron.job', 'SELECT')) || '|'
       || case when has_table_privilege('cron.job', 'SELECT') and (not c.relrowsecurity or r.rolsuper or r.rolbypassrls
            or (pg_has_role(current_user, c.relowner, 'USAGE') and not c.relforcerowsecurity)) then 'PASS' else 'FAIL' end
  from pg_class c join pg_roles r on r.rolname = current_user where c.oid = 'cron.job'::regclass;
select 'job|' || concat_ws('|', jobid, username, database, nodename, nodeport, schedule,
         encode(sha256(convert_to(command, 'UTF8')), 'hex'))
  from cron.job where active order by jobid;
SQL
}
onec_check() {   # $1 the step 1 evidence file (redacted records + verdict|PASS)
  log "4-pre: 1c"
  onec > "$B5_RUN_DIR/1c.records"
  local r="$B5_RUN_DIR/1c.records"
  grep -q '^preload|unreadable' "$r" && stop "1c: pg_cron's presence cannot be proven"
  grep -q '^vis|.*|FAIL$' "$r" && stop "1c: this role cannot see every cron.job row"
  if grep -q '^ext|' "$r" && ! grep -q '^ext|absent' "$r"; then
    grep -qx 'columns|active,command,database,jobid,nodename,nodeport,schedule,username' "$r" || stop "1c: cron.job columns are not as expected"
  fi
  [[ -f $1 ]] || stop "1c: no step 1 evidence file"
  grep -qx 'verdict|PASS' "$1" || stop "1c: the step 1 evidence has no PASS verdict"
  cmp -s <(grep -v -e '^#' -e '^verdict|' "$1") "$r" || stop "1c: differs from the step 1 evidence"
  log "4-pre: 1c matches the step 1 evidence"
}

revoke() {
  log "3b: revoke EXECUTE on issue from service_role"
  q b5-script -c "revoke execute on function $B5_ISSUE from service_role" || stop "3b failed"
  record revoked "$(date -u +%FT%TZ)"
  [[ $(q b5-script -c "select has_function_privilege('service_role', '$B5_ISSUE', 'EXECUTE')") == f ]] || stop "EXECUTE still granted after 3b"
  snapshot > "$B5_RUN_DIR/post-revoke.snapshot" || stop "cannot read the post-revoke snapshot"
}

visible() {
  [[ $(q b5-monitor -c "select (r.rolsuper or pg_has_role(current_user, 'pg_read_all_stats', 'USAGE')) from pg_roles r where r.rolname = current_user") == t ]]
}

gate() {
  local t_r; t_r=$(q b5-script -c "select clock_timestamp()")
  record t_r "$t_r"; log "3c: t_R $t_r"
  local deadline=$((SECONDS + B5_GATE_TIMEOUT)) open
  while :; do
    visible || stop "3c: backend visibility not proven"
    [[ $(q b5-script -c "select has_function_privilege('service_role', '$B5_ISSUE', 'EXECUTE')") == f ]] || stop "3c: EXECUTE is granted again"
    open=$(q b5-script -c "select pid || ' ' || usename || ' ' || coalesce(application_name, '') || ' ' || coalesce(state, '')
      from pg_stat_activity where pid <> pg_backend_pid() and xact_start <= '$t_r'::timestamptz")
    [[ -z $open ]] && { log "3c: passed"; record gate_passed "$(date -u +%FT%TZ)"; return 0; }
    log "3c: waiting on $(tr '\n' ';' <<< "$open")"
    (( SECONDS < deadline )) || stop "3c: not clear within ${B5_GATE_TIMEOUT}s"
    sleep 5
  done
}

# One read-only snapshot: exact history rows, each function's full definition,
# owner and effective ACL, index definitions and validity, the old list's shape
# and the bounded list's keys (both called as service_role).
snapshot() {
  q b5-script <<SQL
begin isolation level repeatable read read only;
select 'history|' || coalesce(string_agg(version || ':' || coalesce(name, '') || ':' || md5(array_to_string(statements, E'\n')), ',' order by version), '')
  from supabase_migrations.schema_migrations where version >= '20261201000000';
select f.label || '|' || case when p.oid is null then 'absent' else
    md5(pg_get_functiondef(p.oid)) || '|' || pg_get_userbyid(p.proowner) || '|' ||
    (select string_agg(case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end || ':' || a.privilege_type, ',' order by 1)
       from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a) end
  from (values (1, 'issue', '$B5_ISSUE'), (2, 'list', '$B5_LIST'), (3, 'bounded', '$B5_BOUNDED')) f(n, label, sig)
  left join pg_proc p on p.oid = to_regprocedure(f.sig) order by f.n;
select 'index|' || c.relname || '|' || md5(pg_get_indexdef(i.indexrelid)) || '|' || i.indisvalid || ',' || i.indisready
  from pg_index i join pg_class c on c.oid = i.indexrelid
  where i.indrelid = 'public.entry_agent_credentials'::regclass order by c.relname;
set local role service_role;
select 'list_shape|' || jsonb_typeof(public.list_entry_agent_credentials('00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000'));
select to_regprocedure('$B5_BOUNDED') is not null as has_bounded \gset
\if :has_bounded
select 'bounded_shape|' || (select string_agg(k, ',' order by k) from jsonb_object_keys(
  public.list_entry_agent_credentials_bounded('00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000')) k);
\else
select 'bounded_shape|absent';
\endif
commit;
SQL
}

# applied: equal to the fixed expectation; unapplied: equal to this run's
# post-revoke snapshot; anything else: mixed.
judge() {   # $1 normal|abnormal
  snapshot > "$B5_RUN_DIR/after.snapshot" || stop "UNKNOWN: the readback snapshot failed" 3
  record judged "$(date -u +%FT%TZ)"
  if cmp -s <(grep -v '^#' "$B5_EXPECT_APPLIED") "$B5_RUN_DIR/after.snapshot"; then
    record outcome applied
    [[ $1 == normal ]] && { log "readback: applied, equal to the expectation"; return 0; }
    stop "OUTCOME applied: a new resume approval is needed for step 5" 2
  elif [[ -f $B5_RUN_DIR/post-revoke.snapshot ]] && cmp -s "$B5_RUN_DIR/post-revoke.snapshot" "$B5_RUN_DIR/after.snapshot"; then
    record outcome unapplied
    stop "OUTCOME unapplied: re-run (re-gated) or RB-Grant, each its own approval" 2
  else
    record outcome mixed
    stop "OUTCOME mixed: touch nothing, escalate" 2
  fi
}

monitor_query() {   # $1 tag, $2 T0
  cat <<SQL
select 'H|' || clock_timestamp() || '|' || (select (r.rolsuper or pg_has_role(current_user, 'pg_read_all_stats', 'USAGE'))
  from pg_roles r where r.rolname = current_user)
union all
select 'B|' || coalesce(pid::text, '') || '|' || coalesce(backend_start::text, '') || '|' || coalesce(datname, '') || '|'
  || coalesce(usename, '') || '|' || coalesce(application_name, '') || '|' || coalesce(state, '') || '|' || coalesce(xact_start::text, '')
from pg_stat_activity
where pid <> pg_backend_pid()
  and (application_name = '$1' or (usename = '$B5_USER' and backend_start >= '$2'::timestamptz
       and coalesce(application_name, '') not in ($B5_KNOWN_APPS)))
\watch 0.5
SQL
}

# Monitoring is sound only while heartbeats keep coming with visibility and
# every row carries its identity fields.
monitor_sound() {
  local m=$B5_RUN_DIR/monitor last
  kill -0 "$B5_MON_PID" 2>/dev/null || { echo "monitor process ended"; return 1; }
  grep -q '^H|.*|false$' "$m" && { echo "monitor lost visibility"; return 1; }
  grep -qE '^B\|\||^B\|[0-9]+\|\|' "$m" && { echo "a backend row lacks pid or backend_start"; return 1; }
  last=$(stat -f %m "$m" 2>/dev/null || stat -c %Y "$m")
  (( $(date +%s) - last <= 3 )) || { echo "no heartbeat for over 3 s"; return 1; }
  return 0
}

push() {
  visible || stop "the monitor role lacks effective pg_read_all_stats"
  B5_T0=$(q b5-monitor -c "select clock_timestamp()")
  record t0 "$B5_T0"
  monitor_query "$B5_TAG" "$B5_T0" | "${B5_PSQL[@]}" "$(conninfo b5-monitor)" -X -q -At > "$B5_RUN_DIR/monitor" 2>&1 &
  B5_MON_PID=$!
  trap stop_monitor EXIT
  local n=0
  for _ in $(seq 20); do n=$(grep -c '^H|.*|true$' "$B5_RUN_DIR/monitor" || true); (( n >= 2 )) && break; sleep 0.5; done
  (( n >= 2 )) || stop "the monitor did not start"
  record monitor_started "$(date -u +%FT%TZ)"
  log "push: tag $B5_TAG, T0 $B5_T0, monitor running"
  local raw; raw=$(mktemp "$B5_RUN_DIR/.raw.XXXXXX")
  supabase db push --db-url "$(cli_url "$B5_TAG")" --workdir "$B5_WORKDIR" --yes > "$raw" 2>&1 &
  B5_CLI_PID=$!
  B5_CLI_START=$(ps -o lstart= -p "$B5_CLI_PID" 2>/dev/null | tr -s ' ')
  record cli_pid "$B5_CLI_PID|$B5_CLI_START"
  local rc=0 lost='' deadline=$((SECONDS + B5_PUSH_TIMEOUT)) why
  while kill -0 "$B5_CLI_PID" 2>/dev/null && (( SECONDS < deadline )); do
    [[ -z $lost ]] && { why=$(monitor_sound) || lost=$why; }
    sleep 0.5
  done
  if kill -0 "$B5_CLI_PID" 2>/dev/null; then
    log "push: CLI still running after ${B5_PUSH_TIMEOUT}s; ending it"
    kill -TERM "$B5_CLI_PID" 2>/dev/null || true; sleep 5; kill -KILL "$B5_CLI_PID" 2>/dev/null || true
  fi
  wait "$B5_CLI_PID" || rc=$?
  record cli_exit "$rc $(date -u +%FT%TZ)"
  cli_facts push "$raw"
  [[ -z $lost ]] && { why=$(monitor_sound) || lost=$why; }
  if [[ -n $lost ]]; then
    record monitor_lost "$lost"
    stop_monitor
    stop "UNKNOWN: monitoring was lost ($lost); nothing more runs" 3
  fi
  if (( rc == 0 )) && grep -qx 'finished|yes' "$B5_RUN_DIR/push.facts"; then
    log "push: the CLI reports finished"
    candidates_gone normal || { stop_monitor; stop "UNKNOWN: a backend of this push is still present" 3; }
    stop_monitor
    judge normal
  else
    log "push: abnormal end (exit $rc)"
    after_abnormal
  fi
}

stop_monitor() {
  [[ ${B5_MON_PID:-0} != 0 ]] || return 0
  kill -TERM "$B5_MON_PID" 2>/dev/null || true
  for _ in $(seq 10); do kill -0 "$B5_MON_PID" 2>/dev/null || break; sleep 0.5; done
  kill -KILL "$B5_MON_PID" 2>/dev/null || true
  wait "$B5_MON_PID" 2>/dev/null || true
  B5_MON_PID=0
}

# The CLI process of this run, by pid and start time (a reused pid differs).
cli_alive() {
  local pid start; IFS='|' read -r pid start <<< "$(grep '^cli_pid|' "$B5_RUN_DIR/record" | tail -1 | cut -d'|' -f2-)"
  [[ -n $pid && $(ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ') == "$start" ]]
}

# No backend with the tag, none of the logged (pid, backend_start) pairs, no
# untagged backend of the role since T0, and no prepared transaction.
candidates_gone() {   # $1 normal|abnormal: how long to wait
  local tag t0 pairs left limit=180
  tag=$(grep '^tag|' "$B5_RUN_DIR/record" | cut -d'|' -f2)
  t0=$(grep '^t0|' "$B5_RUN_DIR/record" | cut -d'|' -f2)
  [[ $1 == normal ]] && limit=30
  pairs=$(grep '^B|' "$B5_RUN_DIR/monitor" 2>/dev/null | cut -d'|' -f2,3 | sort -u || true)
  record seen_backends "$(tr '\n' ';' <<< "${pairs:-none}")"
  local deadline=$((SECONDS + limit))
  while :; do
    visible || { log "monitoring visibility not proven"; return 1; }
    left=$(q b5-monitor -c "select pid || '|' || backend_start || '|' || coalesce(application_name, '') from pg_stat_activity
      where pid <> pg_backend_pid() and (application_name = '$tag' or (usename = '$B5_USER'
        and backend_start >= '$t0'::timestamptz and coalesce(application_name, '') not in ($B5_KNOWN_APPS)))")
    if [[ -n $pairs ]]; then
      while IFS='|' read -r pid start; do
        left+=$(q b5-monitor -c "select pid || '|' || backend_start from pg_stat_activity where pid = $pid and backend_start = '$start'::timestamptz")
      done <<< "$pairs"
    fi
    [[ -z $left ]] && break
    log "still present: $(tr '\n' ';' <<< "$left")"
    (( SECONDS < deadline )) || return 1
    sleep 15
  done
  [[ -z $(q b5-monitor -c "select gid from pg_prepared_xacts where database = current_database()") ]] \
    || { log "a prepared transaction exists"; return 1; }
  record candidates_gone "$(date -u +%FT%TZ)"
  return 0
}

after_abnormal() {
  cli_alive && stop "UNKNOWN: the original CLI process is still alive" 3
  record cli_ended "$(date -u +%FT%TZ)"
  log "after: the original CLI has ended"
  candidates_gone abnormal || { stop_monitor 2>/dev/null; stop "UNKNOWN: a backend of this push is still present; ending it needs Kenji's separate approval" 3; }
  stop_monitor 2>/dev/null || true
  log "after: no backend, no prepared transaction; reading a new snapshot"
  judge abnormal
}

# Re-judge an earlier run (read-only), e.g. after an approved termination.
resume_after() {   # $1 run dir
  B5_RUN_DIR=$1
  [[ -f $B5_RUN_DIR/record ]] || { echo "no run record in $1" >&2; exit 64; }
  B5_MON_PID=0
  log "after: re-checking run $(grep '^tag|' "$B5_RUN_DIR/record" | cut -d'|' -f2)"
  # Even after a monitoring loss: everything is re-proven from new connections.
  grep -q '^monitor_lost|' "$B5_RUN_DIR/record" && log "after: this run lost monitoring; re-proving from new connections"
  after_abnormal
}

# The only write path: every precondition before 3b, then 3b, 3c and the push.
run_all() {   # $1 the step 1 evidence file
  preflight
  onec_check "$1"
  revoke
  gate
  push
}
