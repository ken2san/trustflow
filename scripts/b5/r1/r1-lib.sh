# R1 only: sourced by r1-cases.sh. Local Docker, never a hosted host.
: "${B5_R1_DIR:?}"
R1_REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
R1_CAPS=20261201120000_entry_credential_caps.sql
R1_CAPS_SHA256=68c615edb114f29692b996adc6516171036273e0c1b5b29ca8b980a792fe6bfd   # b709e52
R1_DB=supabase_db_b5-r1
R1_ENTRY="$R1_REPO/scripts/b5/r1/b5-r1.sh"
export B5_R1_DIR

admin() { docker exec -i "$R1_DB" psql -U supabase_admin -d postgres -X -q -At -v ON_ERROR_STOP=1 "$@"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
fail() { echo "FAIL: $*"; exit 1; }
pass() { echo "PASS: $*"; }
last_run() { ls -td "$B5_R1_DIR"/runs/*/ 2>/dev/null | head -1; }
# The run directory a just-started entry creates: the one that was not there
# before it started ($1: the listing taken before). Not by mtime, which ties.
run_list() { ls -d "$B5_R1_DIR"/runs/*/ 2>/dev/null | sort; }
this_run() {
  local r
  until r=$(comm -13 <(printf '%s\n' "$1") <(run_list) | head -1) && [[ -n $r ]]; do sleep 0.2; done
  echo "$r"
}
rec() { grep "^$2|" "$1/record" | tail -1 | cut -d'|' -f2-; }

# A local CA and a server certificate valid for IP 127.0.0.1 only, so
# verify-full checks both the chain and the name. A second, unrelated CA is
# for the refusal checks.
r1_tls() {
  local c="$B5_R1_DIR/tls"
  if [[ ! -f $c/ca.crt ]]; then
    mkdir -p "$c"
    for ca in ca other-ca; do
      printf '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=b5-r1-%s\n[v3]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n' "$ca" > "$c/$ca.cnf"
      openssl req -x509 -newkey rsa:2048 -nodes -days 3 -config "$c/$ca.cnf" -keyout "$c/$ca.key" -out "$c/$ca.crt" > /dev/null 2>&1
    done
    openssl req -newkey rsa:2048 -nodes -subj /CN=b5-r1-server -keyout "$c/server.key" -out "$c/server.csr" > /dev/null 2>&1
    printf 'basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n' > "$c/server.ext"
    openssl x509 -req -in "$c/server.csr" -CA "$c/ca.crt" -CAkey "$c/ca.key" -CAcreateserial -days 3 \
      -extfile "$c/server.ext" -out "$c/server.crt" > /dev/null 2>&1
    chmod 644 "$c"/*.crt
  fi
  docker cp "$c/server.crt" "$R1_DB:/var/lib/postgresql/data/r1-server.crt" > /dev/null
  docker cp "$c/server.key" "$R1_DB:/var/lib/postgresql/data/r1-server.key" > /dev/null
  docker exec -u root "$R1_DB" sh -c 'chown postgres:postgres /var/lib/postgresql/data/r1-server.* && chmod 600 /var/lib/postgresql/data/r1-server.key'
  admin -c "alter system set ssl_cert_file = '/var/lib/postgresql/data/r1-server.crt'" \
        -c "alter system set ssl_key_file = '/var/lib/postgresql/data/r1-server.key'" \
        -c "alter system set ssl = on" -c "select pg_reload_conf()" > /dev/null
}

# The relay container, published on 127.0.0.1:54399 (started once, kept).
r1_relay() {
  [[ $(docker inspect -f '{{.State.Running}}' b5-r1-relay 2>/dev/null) == true ]] && return
  docker run -d --rm --name b5-r1-relay --network supabase_network_b5-r1 -p 127.0.0.1:54399:54399 \
    -v "$R1_REPO/scripts/b5/r1:/r:ro" postgres:17 perl /r/tcp-relay.pl 54399 "$R1_DB" 5432 > /dev/null
  sleep 1
}

# Back to the pre-B5 state: only the base migrations, a fresh database, the seed.
r1_reset() {
  rm -f "$B5_R1_DIR"/supabase/migrations/202612*.sql
  (cd /tmp && supabase db reset --local --workdir "$B5_R1_DIR" > /dev/null 2>&1)
  until admin -c 'select 1' > /dev/null 2>&1; do sleep 1; done
  r1_tls
  admin -c "alter system set log_connections = on" -c "select pg_reload_conf()" > /dev/null
  admin < "$R1_REPO/scripts/b5/r1/seed.sql" > /dev/null
  # pg_cron is preloaded here with cron.database_name = postgres; 1c requires
  # the extension in that database (Codex T265), as production must show.
  admin -c "create extension if not exists pg_cron" > /dev/null
}

# The caps file exactly as pinned at b709e52, checked against the pinned sha256.
r1_caps() {
  git -C "$R1_REPO" show "b709e52:supabase/migrations/$R1_CAPS" > "$B5_R1_DIR/supabase/migrations/$R1_CAPS"
  [[ $(sha "$B5_R1_DIR/supabase/migrations/$R1_CAPS") == "$R1_CAPS_SHA256" ]] || fail "the caps file is not the pinned one"
}
r1_throwaway() {   # $1 file name, $2 SQL; exports the R1 migration and statements overrides
  local f="$B5_R1_DIR/supabase/migrations/$1"
  printf '%s\n' "$2" > "$f"
  python3 -I -c 'import json,sys; print(json.dumps([open(sys.argv[1]).read()]))' "$f" > "$B5_R1_DIR/throwaway-statements.json"
  export B5_R1_MIGRATION=$1 B5_R1_MIGRATION_SHA256 B5_R1_STATEMENTS="$B5_R1_DIR/throwaway-statements.json" B5_R1_STATEMENTS_SHA256
  B5_R1_MIGRATION_SHA256=$(sha "$f"); B5_R1_STATEMENTS_SHA256=$(sha "$B5_R1_STATEMENTS")
}

# Step 1's 1c evidence, as Kenji or an admin would record it: the target, when
# it was taken, the redacted records, and the admin's verdict.
r1_evidence() {   # $1 optional "taken" override
  local e="$B5_R1_DIR/evidence"
  {
    echo "target|host=127.0.0.1 port=54399 dbname=postgres user=postgres sslmode=verify-full"
    echo "taken|${1:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
    "$R1_ENTRY" onec 2>/dev/null || fail "1c records"
    echo 'verdict|PASS|r1-admin'
  } > "$e"
  echo "$e"
}

# A session kept open on a FIFO: r1_hold NAME ROLE; r1_send NAME "sql"; r1_close NAME.
r1_hold() {
  local d="$B5_R1_DIR/hold-$1"; rm -f "$d.in"; mkfifo "$d.in"
  docker exec -i "$R1_DB" psql -U "$2" -d postgres -X -At -v application_name="r1-$1" \
    -c "set application_name = 'r1-$1'" -f - < "$d.in" > "$d.out" 2>&1 &
  eval "exec {R1_FD_$1}>\"$d.in\""
}
r1_send() { local fd="R1_FD_$1"; printf '%s\n' "$2" >&"${!fd}"; }
r1_close() { local fd="R1_FD_$1"; printf '\\q\n' >&"${!fd}"; eval "exec ${!fd}>&-"; }
