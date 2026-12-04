#!/usr/bin/env bash
# Isolated setup-failure check for tests/sql/counterpart_delegated_accept_races.sh
# (Codex R11-4 re-review). Local only: the trustflow-localdb container.
#
# Runs the race suite under macOS /bin/bash (3.2, where an empty "${a[@]}" is
# unbound under set -u) with TF_FIXTURE_FAULT=after_fixture, so it fails after
# its whole fixture exists but before any race has started a child. Then:
#   - the run failed with the injected fault, and NOT with "unbound variable";
#   - its own database, its own container dump and its own work directory are gone;
#   - a sentinel database and a sentinel container file, created here with the
#     same name prefix, are untouched: the run removed only what it created.
# The sentinels are removed at the end, only if this check created them.
set -euo pipefail
cd "$(dirname "$0")/../.."
container="${TF_FIXTURE_CONTAINER:-trustflow-localdb}"
tag="$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
sentinel_db="trustflow_r114_sentinel_${tag}"
sentinel_file="/tmp/trustflow_r114_sentinel_${tag}.dump"
iso="$(mktemp -d "${TMPDIR:-/tmp}/trustflowr114check.XXXXXX")"
made_db=0
made_file=0
cleanup() {
  if [[ $made_db == 1 ]]; then
    docker exec "$container" dropdb -U supabase_admin --if-exists --force "$sentinel_db" >/dev/null 2>&1 || echo "Could not drop $sentinel_db" >&2
  fi
  if [[ $made_file == 1 ]]; then
    docker exec "$container" rm -f "$sentinel_file" || echo "Could not remove $sentinel_file" >&2
  fi
  [[ -n "$iso" && -d "$iso" && "$iso" == */trustflowr114check.* ]] && rm -rf "$iso"
}
trap cleanup EXIT
fail() { echo "FAIL $*" >&2; exit 1; }
[[ -x /bin/bash && "$(/bin/bash -c 'echo ${BASH_VERSINFO[0]}')" == 3 ]] || fail 'this check needs macOS /bin/bash 3.2'

[[ "$(docker exec "$container" psql -X -qAt -U supabase_admin -d postgres -c "select count(*) from pg_database where datname = '$sentinel_db'")" == 0 ]] \
  || fail "sentinel $sentinel_db already exists"
docker exec "$container" createdb -U supabase_admin "$sentinel_db"; made_db=1
docker exec "$container" test ! -e "$sentinel_file" || fail "sentinel $sentinel_file already exists"
docker exec "$container" sh -c "echo sentinel > '$sentinel_file'"; made_file=1

status=0
TMPDIR="$iso" TF_FIXTURE_FAULT=after_fixture /bin/bash tests/sql/counterpart_delegated_accept_races.sh > "$iso/run.out" 2>&1 || status=$?
[[ $status != 0 ]] || fail 'the faulted run exited 0'
grep -q 'FAULT-INJECTED: after_fixture' "$iso/run.out" || fail "the run failed for another reason: $(tail -3 "$iso/run.out")"
! grep -q 'unbound variable' "$iso/run.out" || fail "cleanup hit an unbound variable: $(grep 'unbound' "$iso/run.out")"
db="$(sed -n 's/^fixture: database \(trustflow_r114_[0-9a-f_]*\) (owned by this run)$/\1/p' "$iso/run.out")"
[[ -n "$db" ]] || fail 'the run never reported its database'

[[ "$(docker exec "$container" psql -X -qAt -U supabase_admin -d postgres -c "select count(*) from pg_database where datname = '$db'")" == 0 ]] \
  || fail "the run left its database $db"
docker exec "$container" test ! -e "/tmp/${db}.dump" || fail "the run left its dump /tmp/${db}.dump"
docker exec "$container" test ! -e "/tmp/${db}.dump.list" || fail "the run left /tmp/${db}.dump.list"
[[ -z "$(find "$iso" -maxdepth 1 -name 'trustflowr114.*' -print)" ]] || fail 'the run left its work directory'
[[ "$(docker exec "$container" psql -X -qAt -U supabase_admin -d postgres -c "select count(*) from pg_database where datname = '$sentinel_db'")" == 1 ]] \
  || fail 'the run removed a database it did not create'
docker exec "$container" test -e "$sentinel_file" || fail 'the run removed a container file it did not create'
echo "PASS faulted run under /bin/bash $(/bin/bash -c 'echo $BASH_VERSION'): failed with the injected fault, no unbound variable; removed its own database $db, dump and work directory; left the sentinel database and file untouched"
