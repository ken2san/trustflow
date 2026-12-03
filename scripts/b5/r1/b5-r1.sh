#!/usr/bin/env bash
# R1 entry (local Docker only). Fixes the local target and the R1-only parts
# (the relay port, the local CA, psql in a postgres:17 container) and allows
# the stages one by one, which the production entry does not.
#   b5-r1.sh STEP...   steps: preflight onec evidence=F revoke gate wait=F apply all=F after=RUN_DIR
# R1-only inputs: B5_R1_DIR; optional B5_R1_MIGRATION/_SHA256 and
# B5_R1_STATEMENTS/_SHA256 (throwaway files), B5_R1_GATE_TIMEOUT, B5_R1_APPLY_TIMEOUT.
set +x
set -euo pipefail
: "${B5_R1_DIR:?}"
R1_REPO=$(cd "$(dirname "$0")/../../.." && pwd)
readonly B5_ENTRY=r1 B5_HOST=127.0.0.1 B5_PORT=54399 B5_DB=postgres B5_USER=postgres B5_PIN=r1
readonly B5_CA="$B5_R1_DIR/tls/ca.crt"
B5_CA_SHA256=$(shasum -a 256 "$B5_CA" | cut -d' ' -f1); readonly B5_CA_SHA256
readonly B5_WORKDIR="$B5_R1_DIR"
B5_MIGRATION=${B5_R1_MIGRATION:-20261201120000_entry_credential_caps.sql}
B5_MIGRATION_SHA256=${B5_R1_MIGRATION_SHA256:-68c615edb114f29692b996adc6516171036273e0c1b5b29ca8b980a792fe6bfd}
B5_STATEMENTS=${B5_R1_STATEMENTS:-$R1_REPO/scripts/b5/caps-statements.json}
B5_STATEMENTS_SHA256=${B5_R1_STATEMENTS_SHA256:-d9fafb8cb0b9f4fcb5168b28d0b863664e0339f2a11410806c61f7bc32aa1d5a}
readonly B5_MIGRATION B5_MIGRATION_SHA256 B5_STATEMENTS B5_STATEMENTS_SHA256
readonly B5_RUN_ROOT="$B5_R1_DIR/runs"
B5_GATE_TIMEOUT=${B5_R1_GATE_TIMEOUT:-120}; B5_APPLY_TIMEOUT=${B5_R1_APPLY_TIMEOUT:-300}; readonly B5_GATE_TIMEOUT B5_APPLY_TIMEOUT
readonly B5_EXPECT_PRE="$R1_REPO/scripts/b5/expected-pre.snapshot"
readonly B5_EXPECT_APPLIED="$R1_REPO/scripts/b5/expected-applied.snapshot"
readonly B5_PSQL=(docker run --rm -i --init --network host -e PGPASSWORD -v "$B5_R1_DIR/tls:$B5_R1_DIR/tls:ro" postgres:17 psql)
# Docker's own healthcheck connects as postgres inside the local container.
readonly B5_EXTRA_KNOWN_APPS=",'pg_isready'" B5_KEEP_RAW=1
export PGPASSWORD=postgres   # the local stack's fixed development password
source "$R1_REPO/scripts/b5/b5-core.sh"
# R1 only: B5_R1_HOOK lists pause points (space-separated); each waits for hook-go.
b5_hook() {
  [[ " ${B5_R1_HOOK:-} " == *" $1 "* ]] || return 0
  log "hook $1: waiting"
  until [[ -e $B5_R1_DIR/hook-go ]]; do sleep 0.2; done
}

[[ ${1:-} == after=* ]] || start_run
for step in "$@"; do
  case $step in
    preflight|revoke|gate|apply) "$step" ;;
    onec) onec_records ;;
    evidence=*) onec_check "${step#evidence=}" ;;
    wait=*) log "waiting for ${step#wait=}"; until [[ -e ${step#wait=} ]]; do sleep 0.2; done ;;
    all=*) run_all "${step#all=}" ;;
    after=*) resume_after "${step#after=}" ;;
    *) echo "unknown step $step" >&2; exit 64 ;;
  esac
done
