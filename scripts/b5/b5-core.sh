# B5 core (runbook .ada/claude-report-353.md; option A after Codex T265).
# The write is one `psql -X -w -1` on the pinned verify-full definition: the
# pinned migration and its history row in one transaction. No Supabase CLI.
# Sourced only by an entry (b5-production.sh or r1/b5-r1.sh), which fixes the
# target as readonly constants; nothing here reads a target, client or option
# from the environment except PGPASSWORD.
#
# Exit codes: 0 applied and verified; 1 stopped, no write by this run or a
# precondition failed; 2 outcome determined after an abnormal end (applied /
# unapplied / mixed, or 3b's own outcome); 3 outcome unknown.
[[ ${B5_ENTRY:-} == production || ${B5_ENTRY:-} == r1 ]] || { echo "b5-core: source it from an entry" >&2; exit 64; }
set +x
set -euo pipefail
umask 077

readonly B5_ISSUE='public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)'
readonly B5_LIST='public.list_entry_agent_credentials(uuid,uuid)'
readonly B5_BOUNDED='public.list_entry_agent_credentials_bounded(uuid,uuid)'
readonly B5_SESSION_OPTIONS='-c lock_timeout=5s -c statement_timeout=2min'
readonly B5_KNOWN_APPS="'b5-monitor','b5-script'${B5_EXTRA_KNOWN_APPS:-}"
readonly B5_EVIDENCE_MAX_AGE=86400

unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGSSLMODE PGSSLROOTCERT PGSERVICE \
  PGSERVICEFILE PGOPTIONS PGAPPNAME PGPASSFILE PGSSLCERT PGSSLKEY PGTARGETSESSIONATTRS PGCHANNELBINDING
: "${PGPASSWORD:?PGPASSWORD must be set}"
for v in B5_HOST B5_PORT B5_DB B5_USER B5_CA B5_CA_SHA256 B5_WORKDIR B5_MIGRATION B5_MIGRATION_SHA256 \
         B5_STATEMENTS B5_STATEMENTS_SHA256 B5_PIN B5_RUN_ROOT B5_EXPECT_PRE B5_EXPECT_APPLIED \
         B5_GATE_TIMEOUT B5_APPLY_TIMEOUT; do
  [[ -n ${!v:-} ]] || { echo "b5-core: $v not fixed by the entry" >&2; exit 64; }
done
[[ ${#B5_PSQL[@]} -gt 0 ]] || { echo "b5-core: B5_PSQL not fixed by the entry" >&2; exit 64; }
[[ $B5_USER =~ ^[a-z_]+$ && $B5_DB =~ ^[a-z_]+$ && $B5_PORT =~ ^[0-9]+$ && $B5_HOST =~ ^[A-Za-z0-9.-]+$ ]] \
  || { echo "b5-core: malformed target" >&2; exit 64; }
[[ $B5_CA =~ ^/[A-Za-z0-9._/-]+$ ]] || { echo "b5-core: malformed CA path" >&2; exit 64; }
[[ $B5_MIGRATION =~ ^([0-9]{14})_([a-z0-9_]+)\.sql$ ]] || { echo "b5-core: malformed migration name" >&2; exit 64; }
readonly B5_VERSION=${BASH_REMATCH[1]} B5_NAME=${BASH_REMATCH[2]}
readonly B5_TARGET="host=$B5_HOST port=$B5_PORT dbname=$B5_DB user=$B5_USER sslmode=verify-full"

B5_RUN_DIR=''
B5_MON_PID=0
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$B5_RUN_DIR/run.log" >&2; }
record() { printf '%s|%s\n' "$1" "$2" >> "$B5_RUN_DIR/record"; }
rec() { grep "^$1|" "$B5_RUN_DIR/record" | tail -1 | cut -d'|' -f2-; }
stop() { log "STOP: $1"; record stop "$(date -u +%FT%TZ) $1"; exit "${2:-1}"; }

# The one connection definition, for every session of the run.
conninfo() {   # $1 application_name, $2 optional dbname (1c only)
  printf "host=%s port=%s dbname=%s user=%s sslmode=verify-full sslrootcert=%s connect_timeout=10 application_name=%s options='%s'" \
    "$B5_HOST" "$B5_PORT" "${2:-$B5_DB}" "$B5_USER" "$B5_CA" "$1" "$B5_SESSION_OPTIONS"
}
# A pause point R1 can override to act between two steps; a no-op here and in production.
b5_hook() { :; }

# psql, never prompting; callers check the exit code explicitly.
q() {   # $1 application_name; $2 dbname or ''; the rest go to psql
  local app=$1 db=$2; shift 2
  "${B5_PSQL[@]}" "$(conninfo "$app" "$db")" -X -w -q -At -v ON_ERROR_STOP=1 "$@"
}

start_run() {
  B5_TAG="b5-apply-$(uuidgen | tr 'A-Z' 'a-z')"
  B5_RUN_DIR="$B5_RUN_ROOT/$(date -u +%Y%m%dT%H%M%SZ)-$B5_TAG"
  mkdir -p "$B5_RUN_DIR"
  record entry "$B5_ENTRY"
  record target "$B5_TARGET"
  record pin "$B5_PIN"
  record migration "$B5_MIGRATION $B5_MIGRATION_SHA256"
  record ca_sha256 "$B5_CA_SHA256"
  record tag "$B5_TAG"
  # This entry process: after must prove it has ended (it is the only thing
  # that could still launch the apply).
  record runner_pid "$$|$(ps -o lstart= -p "$$" 2>/dev/null | tr -s ' ')"
  trap on_exit EXIT
  record psql "$(command -v "${B5_PSQL[0]}") $("${B5_PSQL[@]}" --version 2>/dev/null | head -1)"
  record started "$(date -u +%FT%TZ)"
  log "run $B5_RUN_DIR"
}

# Versions the history must hold before the write: every pinned migration but the target.
expected_versions() {
  local f out=()
  for f in "$B5_WORKDIR"/supabase/migrations/*.sql; do
    f=${f##*/}
    [[ $f =~ ^([0-9]{14})_ ]] || continue
    [[ ${BASH_REMATCH[1]} == "$B5_VERSION" ]] || out+=("${BASH_REMATCH[1]}")
  done
  (IFS=,; echo "${out[*]}")
}

# Target, TLS, role, isolation and both timeouts, on the pinned definition.
session_check() {
  local s
  s=$(q b5-script '' -c "select current_database() || ',' || current_user || ',' || (select ssl from pg_stat_ssl where pid = pg_backend_pid())
    || ',' || current_setting('transaction_isolation') || ',' || current_setting('lock_timeout') || ',' || current_setting('statement_timeout')") \
    || stop "cannot connect with the pinned definition"
  [[ $s == "$B5_DB,$B5_USER,true,read committed,5s,2min" ]] || stop "session check: $s"
  record session "$s"
}

preflight() {
  log "4-pre: preflight"
  [[ $(shasum -a 256 "$B5_CA" | cut -d' ' -f1) == "$B5_CA_SHA256" ]] || stop "the CA file is not the pinned one"
  [[ $(shasum -a 256 "$B5_WORKDIR/supabase/migrations/$B5_MIGRATION" | cut -d' ' -f1) == "$B5_MIGRATION_SHA256" ]] || stop "$B5_MIGRATION is not the pinned file"
  [[ $(shasum -a 256 "$B5_STATEMENTS" | cut -d' ' -f1) == "$B5_STATEMENTS_SHA256" ]] || stop "the statements file is not the pinned one"
  session_check
  local have want
  have=$(q b5-script '' -c "select coalesce(string_agg(version, ',' order by version), '') from supabase_migrations.schema_migrations") \
    || stop "cannot read the history"
  want=$(expected_versions)
  [[ $have == "$want" ]] || stop "the history is not exactly the pinned versions before $B5_VERSION"
  snapshot > "$B5_RUN_DIR/pre.snapshot" || stop "cannot read the pre snapshot"
  cmp -s <(grep -v '^#' "$B5_EXPECT_PRE") "$B5_RUN_DIR/pre.snapshot" || stop "the current state is not the expected pre-B5 state"
  log "4-pre: passed"
}

# 1c (T353 section 1, Codex T265 point 2). Redacted; fails closed.
onec_records() {
  local cron_db pre ext cols v jobs
  cron_db=$(q b5-script '' -c "select coalesce(current_setting('cron.database_name', true), '')") || stop "1c: cannot read cron.database_name"
  if [[ -z $cron_db ]]; then
    pre=$(q b5-script '' -c "select position('pg_cron' in current_setting('shared_preload_libraries')) > 0") \
      || stop "1c: pg_cron's absence cannot be proven (shared_preload_libraries unreadable)"
    [[ $pre == f ]] || stop "1c: pg_cron is preloaded but cron.database_name is empty"
    echo "cron|not-loaded"; return
  fi
  [[ $cron_db =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || stop "1c: cron.database_name is not a plain database name"
  echo "cron_db|$cron_db"
  ext=$(q b5-script "$cron_db" -c "select coalesce((select extversion from pg_extension where extname = 'pg_cron'), '')") || stop "1c: cannot read $cron_db"
  if [[ -z $ext ]]; then
    # Preloaded but never created in cron_db (production's state, T374): with no
    # cron.job table no job can exist. Recorded as its own state; creating the
    # extension later changes the records, so 4-pre's comparison stops.
    v=$(q b5-script "$cron_db" -c "select to_regclass('cron.job') is null") || stop "1c: cannot prove cron.job is absent in $cron_db"
    [[ $v == t ]] || stop "1c: pg_cron's extension is absent in $cron_db but cron.job exists"
    echo "cron|no-extension"; return 0
  fi
  echo "ext|$ext"
  cols=$(q b5-script "$cron_db" -c "select string_agg(attname, ',' order by attname) from pg_attribute
    where attrelid = 'cron.job'::regclass and attnum > 0 and not attisdropped
      and attname in ('jobid','schedule','command','nodename','nodeport','database','username','active')") || stop "1c: cannot read cron.job's columns"
  [[ $cols == active,command,database,jobid,nodename,nodeport,schedule,username ]] || stop "1c: cron.job's columns are not as expected"
  v=$(q b5-script "$cron_db" -c "select current_user || '|' || case when has_table_privilege('cron.job', 'SELECT') and (not c.relrowsecurity
      or r.rolsuper or r.rolbypassrls or (pg_has_role(current_user, c.relowner, 'USAGE') and not c.relforcerowsecurity))
      then 'PASS' else 'FAIL' end from pg_class c join pg_roles r on r.rolname = current_user where c.oid = 'cron.job'::regclass") \
    || stop "1c: cannot read the visibility row"
  [[ $v == "$B5_USER|PASS" ]] || stop "1c: no PASS visibility for $B5_USER ($v)"
  # The role is checked above; the record carries only the verdict, so an
  # admin's evidence taken as another role compares equal (Codex T266).
  echo "vis|PASS"
  jobs=$(q b5-script "$cron_db" -c "select concat_ws('|', 'job', jobid, username, database, nodename, nodeport, schedule,
      encode(sha256(convert_to(command, 'UTF8')), 'hex')) from cron.job where active") || stop "1c: cannot list the jobs"
  [[ -n $jobs ]] && printf '%s\n' "$jobs" | LC_ALL=C sort
  return 0
}
onec_check() {   # $1 the step 1 evidence file
  log "4-pre: 1c"
  [[ -f $1 ]] || stop "1c: no step 1 evidence file"
  onec_records > "$B5_RUN_DIR/1c.records"
  [[ $(grep '^target|' "$1") == "target|$B5_TARGET" ]] || stop "1c: the evidence is for another target"
  local taken now
  taken=$(grep '^taken|' "$1" | cut -d'|' -f2)
  taken=$(date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$taken" +%s 2>/dev/null || date -u -d "$taken" +%s 2>/dev/null || echo 0)
  now=$(date -u +%s)
  (( taken > 0 && taken <= now && now - taken <= B5_EVIDENCE_MAX_AGE )) || stop "1c: the evidence is not from the last 24 h"
  [[ $(grep -c '^verdict|' "$1") == 1 ]] && grep -qE '^verdict\|PASS\|[^|]+$' "$1" || stop "1c: the evidence needs exactly one admin PASS verdict"
  # Visibility, checked on each side on its own: one PASS when pg_cron's
  # extension is there, none when it is not loaded or not created.
  local want_vis=0; grep -q '^ext|' "$B5_RUN_DIR/1c.records" && want_vis=1
  [[ $(grep -c '^vis|' "$B5_RUN_DIR/1c.records") == "$want_vis" ]] || stop "1c: my visibility check is not exactly one PASS"
  [[ $(grep -c '^vis|' "$1") == "$want_vis" ]] || stop "1c: the evidence does not carry exactly one visibility row"
  (( want_vis == 0 )) || grep -qE '^vis\|([^|]+\|)?PASS$' "$1" || stop "1c: the evidence's visibility row is not PASS"
  cmp -s <(grep -v -e '^#' -e '^target|' -e '^taken|' -e '^verdict|' "$1" | sed -E 's/^vis\|([^|]+\|)?PASS$/vis|PASS/' | LC_ALL=C sort) \
         <(LC_ALL=C sort "$B5_RUN_DIR/1c.records") || stop "1c: differs from the step 1 evidence"
  log "4-pre: 1c matches the step 1 evidence"
}

# A psql run in the background as itself (its real pid and start time are
# recorded), with a deadline; its end is recorded only when our wait returns.
tracked_psql() {   # $1 key, $2 application_name, $3 seconds; rest: psql args; stdin passes through
  local key=$1 app=$2 secs=$3 pid rc=0 n=0; shift 3
  "${B5_PSQL[@]}" "$(conninfo "$app")" -X -w -q -At -v ON_ERROR_STOP=1 "$@" &
  pid=$!
  record "${key}_pid" "$pid|$(ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ')"
  while kill -0 "$pid" 2>/dev/null && (( n < secs * 5 )); do sleep 0.2; n=$((n + 1)); done
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true; sleep 2; kill -KILL "$pid" 2>/dev/null || true; rc=124
  fi
  wait "$pid" || { (( rc == 124 )) || rc=$?; }
  record "${key}_exit" "$rc $(date -u +%FT%TZ)"
  return "$rc"
}

# The state 3b must leave: the pre snapshot with only the issue function's
# service_role EXECUTE gone (its definition, owner and other ACL entries kept).
expected_post_revoke() {
  sed -E '/^issue\|/{ s/,service_role:EXECUTE:false//; s/\|service_role:EXECUTE:false,/|/; s/service_role=true\/false/service_role=false\/false/; }' "$B5_RUN_DIR/pre.snapshot"
}

revoke() {
  log "3b: revoke EXECUTE on issue from service_role"
  local tag; tag="b5-revoke-$(uuidgen | tr 'A-Z' 'a-z')"
  record revoke_tag "$tag"
  if ! tracked_psql revoke "$tag" 30 -c "revoke execute on function $B5_ISSUE from service_role"; then
    record revoke_unknown "$(date -u +%FT%TZ)"
    stop "UNKNOWN: 3b did not confirm; nothing more runs until the revoked state is compared (after RUN_DIR)" 3
  fi
  record revoke_psql_ok "$(date -u +%FT%TZ)"
  b5_hook after_revoke_psql
  # 3b counts as done only once the read-back equals the exact expected state.
  if ! snapshot > "$B5_RUN_DIR/post-revoke.snapshot"; then
    record revoke_unknown "$(date -u +%FT%TZ)"
    stop "UNKNOWN: 3b's read-back failed; nothing more runs until the revoked state is compared (after RUN_DIR)" 3
  fi
  if ! cmp -s <(expected_post_revoke) "$B5_RUN_DIR/post-revoke.snapshot"; then
    record revoke_unknown "$(date -u +%FT%TZ)"
    stop "UNKNOWN: 3b's read-back is not the exact expected state; nothing more runs until it is compared (after RUN_DIR)" 3
  fi
  record revoked "$(date -u +%FT%TZ)"
}

# 0 visible, 1 not, 2 the query failed.
visible() {
  local v; v=$(q b5-monitor '' -c "select (r.rolsuper or pg_has_role(current_user, 'pg_read_all_stats', 'USAGE')) from pg_roles r where r.rolname = current_user") || return 2
  [[ $v == t ]] && return 0 || return 1
}

gate() {
  local t_r open x; t_r=$(q b5-script '' -c "select clock_timestamp()") || stop "3c: cannot read t_R"
  record t_r "$t_r"; log "3c: t_R $t_r"
  local deadline=$((SECONDS + B5_GATE_TIMEOUT))
  while :; do
    visible || stop "3c: backend visibility not proven"
    x=$(q b5-script '' -c "select has_function_privilege('service_role', '$B5_ISSUE', 'EXECUTE')") || stop "3c: cannot read EXECUTE"
    [[ $x == f ]] || stop "3c: EXECUTE is granted again"
    open=$(q b5-script '' -c "select pid || ' ' || usename || ' ' || coalesce(application_name, '') || ' ' || coalesce(state, '')
      from pg_stat_activity where pid <> pg_backend_pid() and xact_start <= '$t_r'::timestamptz") || stop "3c: cannot read the backends"
    [[ -z $open ]] && { log "3c: passed"; record gate_passed "$(date -u +%FT%TZ)"; return 0; }
    log "3c: waiting on $(tr '\n' ';' <<< "$open")"
    (( SECONDS < deadline )) || stop "3c: not clear within ${B5_GATE_TIMEOUT}s"
    sleep 5
  done
}

# One read-only snapshot: exact history rows; each function's definition
# digest, owner, raw ACL with grant options, and effective EXECUTE (and WITH
# GRANT OPTION) per role; index definitions and validity; the old list's shape
# and the bounded list's keys, both called as service_role.
snapshot() {
  q b5-script '' <<SQL
begin isolation level repeatable read read only;
select 'history|' || coalesce(string_agg(version || ':' || coalesce(name, '') || ':' || md5(array_to_string(statements, E'\n')), ',' order by version), '')
  from supabase_migrations.schema_migrations where version >= '20261201000000';
select f.label || '|' || case when p.oid is null then 'absent' else
    md5(pg_get_functiondef(p.oid)) || '|' || pg_get_userbyid(p.proowner) || '|' ||
    (select string_agg(case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end || ':' || a.privilege_type
       || ':' || a.is_grantable, ',' order by 1) from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a) || '|' ||
    (select string_agg(r || '=' || has_function_privilege(r, p.oid, 'EXECUTE')::text || '/'
       || has_function_privilege(r, p.oid, 'EXECUTE WITH GRANT OPTION')::text, ',' order by r)
       from unnest(array['anon', 'authenticated', 'postgres', 'service_role']) r) end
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

judge() {   # $1 normal|abnormal
  snapshot > "$B5_RUN_DIR/after.snapshot" || stop "UNKNOWN: the readback snapshot failed" 3
  record judged "$(date -u +%FT%TZ)"
  if cmp -s <(grep -v '^#' "$B5_EXPECT_APPLIED") "$B5_RUN_DIR/after.snapshot"; then
    record outcome applied
    [[ $1 == normal ]] && { log "readback: applied, equal to the expectation"; return 0; }
    stop "OUTCOME applied: a new resume approval is needed for step 5" 2
  elif [[ -f $B5_RUN_DIR/post-revoke.snapshot ]] && cmp -s "$B5_RUN_DIR/post-revoke.snapshot" "$B5_RUN_DIR/after.snapshot"; then
    record outcome unapplied
    stop "OUTCOME unapplied: B5 stops here; RB-Grant only, under its own Kenji OK" 2
  else
    record outcome mixed
    stop "OUTCOME mixed: touch nothing, escalate" 2
  fi
}

# The transaction psql runs with -1: session checks, the history lock and
# version set, the pinned file's bytes, then its history row.
apply_script() {
  local want json; want=$(expected_versions); json=$(cat "$B5_STATEMENTS")
  [[ $json != *'$b5json$'* ]] || stop "the statements file contains the quote tag"
  cat <<SQL
\\set VERBOSITY verbose
reset all;
set local lock_timeout = '5s';
set local statement_timeout = '2min';
do \$b5\$ begin
  if current_setting('transaction_isolation') <> 'read committed' or current_setting('lock_timeout') <> '5s'
     or current_setting('statement_timeout') <> '2min' or current_user <> '$B5_USER' or current_database() <> '$B5_DB'
     or current_setting('application_name') <> '$B5_TAG'
     or not coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false) then
    raise exception 'B5: the apply session is not as pinned' using errcode = 'B5S01';
  end if;
end \$b5\$;
lock table supabase_migrations.schema_migrations in exclusive mode;
do \$b5\$ begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '$B5_VERSION') then
    raise exception 'B5: version $B5_VERSION is already in the history' using errcode = 'B5V02';
  end if;
  if (select coalesce(string_agg(version, ',' order by version), '') from supabase_migrations.schema_migrations) <> '$want' then
    raise exception 'B5: the history is not exactly the pinned versions' using errcode = 'B5V01';
  end if;
end \$b5\$;
SQL
  cat "$B5_WORKDIR/supabase/migrations/$B5_MIGRATION"
  cat <<SQL

insert into supabase_migrations.schema_migrations (version, name, statements)
select '$B5_VERSION', '$B5_NAME', array(select jsonb_array_elements_text(\$b5json\$$json\$b5json\$::jsonb));
SQL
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

monitor_sound() {
  local m=$B5_RUN_DIR/monitor last
  kill -0 "$B5_MON_PID" 2>/dev/null || { echo "monitor process ended"; return 1; }
  grep -q '^H|.*|false$' "$m" && { echo "monitor lost visibility"; return 1; }
  grep -qE '^B\|\||^B\|[0-9]+\|\|' "$m" && { echo "a backend row lacks pid or backend_start"; return 1; }
  last=$(stat -f %m "$m" 2>/dev/null || stat -c %Y "$m")
  (( $(date +%s) - last <= 3 )) || { echo "no heartbeat for over 3 s"; return 1; }
  return 0
}
on_exit() {
  local rc=$?
  stop_monitor
  [[ -n $B5_RUN_DIR && -f $B5_RUN_DIR/record ]] && record runner_exit "$rc $(date -u +%FT%TZ)"
  return 0
}
stop_monitor() {
  [[ ${B5_MON_PID:-0} != 0 ]] || return 0
  kill -TERM "$B5_MON_PID" 2>/dev/null || true
  for _ in $(seq 10); do kill -0 "$B5_MON_PID" 2>/dev/null || break; sleep 0.5; done
  kill -KILL "$B5_MON_PID" 2>/dev/null || true
  wait "$B5_MON_PID" 2>/dev/null || true
  B5_MON_PID=0
}

# psql's facts: exit code and SQLSTATEs (VERBOSITY verbose), never its text.
apply_facts() {   # $1 raw file
  local codes; codes=$(grep -oE 'ERROR:  [0-9A-Z]{5}:' "$1" | grep -oE '[0-9A-Z]{5}' | sort -u || true)
  if [[ -n $codes ]]; then printf '%s\n' "$codes" | sed 's/^/sqlstate|/'; fi > "$B5_RUN_DIR/apply.facts"
  if [[ ${B5_KEEP_RAW:-0} == 1 ]]; then mv "$1" "$B5_RUN_DIR/apply.raw"; else rm -f "$1"; fi
}

apply() {
  visible || stop "the monitor role lacks effective pg_read_all_stats"
  local t0; t0=$(q b5-monitor '' -c "select clock_timestamp()") || stop "cannot read T0"
  record t0 "$t0"
  apply_script > "$B5_RUN_DIR/apply.sql"
  record apply_sql_sha256 "$(shasum -a 256 "$B5_RUN_DIR/apply.sql" | cut -d' ' -f1)"
  monitor_query "$B5_TAG" "$t0" | "${B5_PSQL[@]}" "$(conninfo b5-monitor)" -X -w -q -At > "$B5_RUN_DIR/monitor" 2>&1 &
  B5_MON_PID=$!
  local n=0
  for _ in $(seq 20); do n=$(grep -c '^H|.*|true$' "$B5_RUN_DIR/monitor" || true); (( n >= 2 )) && break; sleep 0.5; done
  (( n >= 2 )) || stop "the monitor did not start"
  record monitor_started "$(date -u +%FT%TZ)"
  log "apply: tag $B5_TAG, T0 $t0, monitor running"
  local raw; raw=$(mktemp "$B5_RUN_DIR/.raw.XXXXXX")
  # From here on, after treats this run as one that may have written.
  record apply_launch_intent "$(date -u +%FT%TZ)"
  # The child keeps its pid and start time through exec, so apply_pid names
  # psql itself once recorded.
  { b5_hook child_pre_exec; exec "${B5_PSQL[@]}" "$(conninfo "$B5_TAG")" -X -w -1 -q -v ON_ERROR_STOP=1 -f -; } \
    < "$B5_RUN_DIR/apply.sql" > "$raw" 2>&1 &
  local pid=$!
  b5_hook after_apply_launch
  record apply_pid "$pid|$(ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ')"
  local rc=0 lost='' why deadline=$((SECONDS + B5_APPLY_TIMEOUT))
  while kill -0 "$pid" 2>/dev/null && (( SECONDS < deadline )); do
    [[ -z $lost ]] && { why=$(monitor_sound) || lost=$why; }
    sleep 0.5
  done
  if kill -0 "$pid" 2>/dev/null; then
    log "apply: psql still running after ${B5_APPLY_TIMEOUT}s; ending it"
    kill -TERM "$pid" 2>/dev/null || true; sleep 5; kill -KILL "$pid" 2>/dev/null || true
  fi
  wait "$pid" || rc=$?
  record apply_exit "$rc $(date -u +%FT%TZ)"
  apply_facts "$raw"
  [[ -z $lost ]] && { why=$(monitor_sound) || lost=$why; }
  if [[ -n $lost ]]; then
    record monitor_lost "$lost"
    stop_monitor
    stop "UNKNOWN: monitoring was lost ($lost); nothing more runs" 3
  fi
  if (( rc == 0 )); then
    log "apply: psql committed"
    local g=0; candidates_gone 30 || g=$?
    stop_monitor
    (( g == 0 )) || stop "UNKNOWN: a backend of this run is still present or could not be checked" 3
    judge normal
  else
    log "apply: abnormal end (psql exit $rc)"
    after_abnormal
  fi
}

# Has the run's psql for $1 (apply|revoke) ended? 0 ended (proven), 1 alive, 2 unknown.
proc_ended() {
  [[ -n $(rec "${1}_exit") ]] && return 0   # this run's own wait returned
  local p pid start now err
  p=$(rec "${1}_pid"); pid=${p%%|*}; start=${p#*|}
  [[ $pid =~ ^[0-9]+$ && -n $start ]] || return 2
  if err=$(kill -0 "$pid" 2>&1); then
    now=$(ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ') || return 2
    [[ -n $now ]] || return 2
    [[ $now == "$start" ]] && return 1 || return 0   # same start: alive; else a reused pid
  fi
  [[ $err == *"No such process"* ]] && return 0 || return 2
}

# No backend with the tag, none of the logged (pid, backend_start) pairs, no
# untagged backend of the role since T0, and no prepared transaction.
# 0 gone, 1 still present at the deadline, 2 a query failed.
candidates_gone() {   # $1 seconds to wait
  local tag t0 pairs left one prep pid start
  tag=$(rec tag); t0=$(rec t0)
  [[ -n $tag && -n $t0 ]] || return 2
  pairs=$(grep '^B|' "$B5_RUN_DIR/monitor" 2>/dev/null | cut -d'|' -f2,3 | sort -u || true)
  record seen_backends "$(tr '\n' ';' <<< "${pairs:-none}")"
  local deadline=$((SECONDS + $1)) v
  while :; do
    v=0; visible || v=$?
    (( v == 0 )) || return 2
    left=$(q b5-monitor '' -c "select pid || '|' || backend_start || '|' || coalesce(application_name, '') from pg_stat_activity
      where pid <> pg_backend_pid() and (application_name = '$tag' or (usename = '$B5_USER'
        and backend_start >= '$t0'::timestamptz and coalesce(application_name, '') not in ($B5_KNOWN_APPS)))") || return 2
    if [[ -n $pairs ]]; then
      while IFS='|' read -r pid start; do
        one=$(q b5-monitor '' -c "select pid || '|' || backend_start from pg_stat_activity where pid = $pid and backend_start = '$start'::timestamptz") || return 2
        left+=$one
      done <<< "$pairs"
    fi
    [[ -z $left ]] && break
    log "still present: $(tr '\n' ';' <<< "$left")"
    (( SECONDS < deadline )) || return 1
    sleep 15
  done
  prep=$(q b5-monitor '' -c "select coalesce(string_agg(gid, ','), '') from pg_prepared_xacts where database = current_database()") || return 2
  [[ -z $prep ]] || { log "prepared transaction(s): $prep"; return 1; }
  record candidates_gone "$(date -u +%FT%TZ)"
  return 0
}

# 0 no local process carries the tag; 1 one does; 2 cannot tell.
tag_process_gone() {
  local out rc=0
  out=$(pgrep -f -- "application_name=$1( |'|$)" 2>/dev/null) || rc=$?
  (( rc == 1 )) && return 0
  (( rc == 0 )) && { log "a local process still carries $1: $(tr '\n' ' ' <<< "$out")"; return 1; }
  return 2
}

after_abnormal() {
  local e=0
  if [[ -n $(rec apply_pid) ]]; then
    proc_ended apply || e=$?
    (( e == 0 )) || { (( e == 1 )) && stop "UNKNOWN: the run's psql is still alive" 3; stop "UNKNOWN: the psql's end cannot be proven" 3; }
  else
    # Launched, but its identity was never recorded: the child may not even
    # carry the tag yet, so nothing here can prove it will never write (T269).
    stop "UNKNOWN: the apply was launched without a recorded identity; no automatic verdict, Kenji decides" 3
  fi
  e=0; tag_process_gone "$(rec tag)" || e=$?
  (( e == 0 )) || { (( e == 1 )) && stop "UNKNOWN: a process of this run's apply is still alive" 3; stop "UNKNOWN: cannot search the processes for this run's tag" 3; }
  record apply_ended "$(date -u +%FT%TZ)"
  log "after: the run's psql has ended"
  local g=0; candidates_gone 180 || g=$?
  stop_monitor
  (( g == 0 )) || { (( g == 1 )) && stop "UNKNOWN: a backend of this run is still present; ending it needs Kenji's separate approval" 3; stop "UNKNOWN: a monitoring or prepared-transaction query failed" 3; }
  log "after: no backend, no prepared transaction; reading a new snapshot"
  judge abnormal
}

# After a 3b that did not confirm: prove the REVOKE's psql has ended and
# nothing of it remains, then compare a new snapshot with the pre state and
# the exact post-revoke state. Nothing else runs.
compare_revoke() {
  local e=0 tag left prep deadline=$((SECONDS + 180)) v
  proc_ended revoke || e=$?
  (( e == 0 )) || { (( e == 1 )) && stop "UNKNOWN: the original REVOKE's psql is still alive" 3; stop "UNKNOWN: the REVOKE's end cannot be proven" 3; }
  record revoke_ended "$(date -u +%FT%TZ)"
  tag=$(rec revoke_tag); [[ -n $tag ]] || stop "UNKNOWN: no REVOKE tag recorded" 3
  while :; do
    v=0; visible || v=$?
    (( v == 0 )) || stop "UNKNOWN: monitoring visibility not proven" 3
    left=$(q b5-monitor '' -c "select pid || '|' || backend_start from pg_stat_activity where application_name = '$tag'") \
      || stop "UNKNOWN: cannot read the backends" 3
    [[ -z $left ]] && break
    log "REVOKE backend still present: $(tr '\n' ';' <<< "$left")"
    (( SECONDS < deadline )) || stop "UNKNOWN: the REVOKE's backend is still present; ending it needs Kenji's separate approval" 3
    sleep 15
  done
  prep=$(q b5-monitor '' -c "select coalesce(string_agg(gid, ','), '') from pg_prepared_xacts where database = current_database()") \
    || stop "UNKNOWN: cannot read prepared transactions" 3
  [[ -z $prep ]] || stop "UNKNOWN: prepared transaction(s) exist" 3
  record revoke_candidates_gone "$(date -u +%FT%TZ)"
  snapshot > "$B5_RUN_DIR/after-revoke.snapshot" || stop "UNKNOWN: cannot read the state" 3
  if cmp -s "$B5_RUN_DIR/pre.snapshot" "$B5_RUN_DIR/after-revoke.snapshot"; then
    record outcome revoke_unapplied; stop "3b OUTCOME unapplied: nothing changed; B5 stops here" 2
  fi
  if cmp -s <(expected_post_revoke) "$B5_RUN_DIR/after-revoke.snapshot"; then
    record outcome revoke_applied; stop "3b OUTCOME applied: only service_role's EXECUTE on issue is gone; B5 stops here; RB-Grant only, under its own Kenji OK" 2
  fi
  record outcome revoke_mixed; stop "3b OUTCOME mixed: touch nothing, escalate" 2
}

# Re-judge this entry's earlier run (read-only), e.g. after an approved termination.
resume_after() {   # $1 run dir
  [[ -f $1/record ]] || { echo "STOP: no run record in $1" >&2; exit 3; }
  B5_RUN_DIR=${1%/}
  [[ $(rec entry) == "$B5_ENTRY" && $(rec target) == "$B5_TARGET" && $(rec pin) == "$B5_PIN" \
     && $(rec migration) == "$B5_MIGRATION $B5_MIGRATION_SHA256" && -n $(rec tag) ]] \
    || stop "UNKNOWN: the run record is not this entry's run (target, pin, migration, tag)" 3
  [[ $(rec ca_sha256) == "$B5_CA_SHA256" ]] || stop "the run record's CA is not the pinned one" 3
  [[ $(shasum -a 256 "$B5_CA" | cut -d' ' -f1) == "$B5_CA_SHA256" ]] || stop "the CA file is not the pinned one" 3
  log "after: re-checking run $(rec tag)"
  [[ -n $(rec tag) && -n $(rec runner_pid) ]] || stop "UNKNOWN: the run record lacks its tag or runner identity" 3
  # The original run must be over: while it lives it could still launch the apply.
  if [[ -z $(rec runner_exit) ]]; then
    local r=0; proc_ended runner || r=$?
    (( r == 0 )) || { (( r == 1 )) && stop "UNKNOWN: the original run is still alive" 3; stop "UNKNOWN: the original run's end cannot be proven" 3; }
  fi
  session_check
  # A launched (or about to be launched) apply goes to the apply path, never the 3b-only path.
  if [[ -z $(rec apply_launch_intent) ]]; then
    # The REVOKE started but no apply was launched (an unconfirmed or unread
    # 3b, a stop at 3c, a run that died): the strict 3b comparison.
    [[ -n $(rec revoke_pid) ]] && compare_revoke
    stop "UNKNOWN: this run never started a write; nothing to judge" 3
  fi
  grep -q '^monitor_lost|' "$B5_RUN_DIR/record" && log "after: this run lost monitoring; re-proving from new connections"
  after_abnormal
}

# The only write path.
run_all() {   # $1 the step 1 evidence file
  preflight
  onec_check "$1"
  revoke
  gate
  apply
}
