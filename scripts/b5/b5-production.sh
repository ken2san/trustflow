#!/usr/bin/env bash
# B5 production entry (runbook .ada/claude-report-353.md; Codex T264).
# Every target value is fixed here; nothing selects R1's relay, certificate or
# psql. Run only under Kenji's approval for steps 4-pre to 4.
#
#   b5-production.sh run --evidence FILE   4-pre (incl. 1c vs step 1) -> 3b -> 3c -> 4
#   b5-production.sh after RUN_DIR         read-only re-check of an abnormal end
#
# Kenji supplies: PGPASSWORD (never in a URL or file), the CA file at B5_CA
# with the pinned sha256, the release worktree at the pinned commit, psql >= 15
# on PATH, and the step 1 1c evidence file (redacted records + verdict|PASS).
set +x
set -euo pipefail
unset B5_QDB B5_EXTRA_KNOWN_APPS B5_KEEP_RAW
readonly B5_ENTRY=production
readonly B5_HOST=db.fqgpzhwvvfsxswlnbbgg.supabase.co
readonly B5_PORT=5432
readonly B5_DB=postgres
readonly B5_USER=postgres
readonly B5_CA="$HOME/.b5/supabase-prod-ca.crt"
# Pinned when Kenji downloads the CA from the project's settings (step 1);
# the entry refuses to run while it is unset.
readonly B5_CA_SHA256=UNPINNED
readonly B5_PIN_COMMIT=b709e5253643588763f1041e2706a4c32121211e
readonly B5_PROD_BASE=f8668cc
readonly B5_WORKDIR="$HOME/code/project-trustflow-b5-release"
readonly B5_MIGRATION=20261201120000_entry_credential_caps.sql
readonly B5_MIGRATION_SHA256=68c615edb114f29692b996adc6516171036273e0c1b5b29ca8b980a792fe6bfd
readonly B5_RUN_ROOT="$HOME/.b5/runs"
readonly B5_GATE_TIMEOUT=120
readonly B5_PUSH_TIMEOUT=300
B5_EXPECT_APPLIED="$(cd "$(dirname "$0")" && pwd)/expected-applied.snapshot"
readonly B5_EXPECT_APPLIED
readonly B5_PSQL=(psql)
readonly B5_EXTRA_KNOWN_APPS='' B5_KEEP_RAW=0

[[ $B5_CA_SHA256 =~ ^[0-9a-f]{64}$ ]] || { echo "STOP: the CA sha256 is not pinned yet" >&2; exit 1; }
v=$(psql --version 2>/dev/null | grep -oE '[0-9]+' | head -1)
[[ ${v:-0} -ge 15 ]] || { echo "STOP: psql >= 15 is required on PATH" >&2; exit 1; }
# The release worktree: exactly the pinned commit, clean, and only the caps
# file added to the migrations since production's commit.
[[ $(git -C "$B5_WORKDIR" rev-parse HEAD 2>/dev/null) == "$B5_PIN_COMMIT" ]] || { echo "STOP: the release worktree is not at the pin" >&2; exit 1; }
[[ -z $(git -C "$B5_WORKDIR" status --porcelain) ]] || { echo "STOP: the release worktree is not clean" >&2; exit 1; }
[[ $(git -C "$B5_WORKDIR" diff --name-status "$B5_PROD_BASE" "$B5_PIN_COMMIT" -- supabase/migrations) == "A	supabase/migrations/$B5_MIGRATION" ]] \
  || { echo "STOP: the migration diff from production's commit is not exactly the caps file" >&2; exit 1; }

source "$(dirname "$0")/b5-core.sh"

case ${1:-} in
  run)
    [[ ${2:-} == --evidence && -n ${3:-} ]] || { echo "usage: $0 run --evidence FILE" >&2; exit 64; }
    start_run; run_all "$3" ;;
  after)
    [[ -n ${2:-} ]] || { echo "usage: $0 after RUN_DIR" >&2; exit 64; }
    resume_after "$2" ;;
  *) echo "usage: $0 run --evidence FILE | after RUN_DIR" >&2; exit 64 ;;
esac
