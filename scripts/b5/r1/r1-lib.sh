# R1 only: sourced by the R1 case runs. Local Docker, never a hosted host.
# B5_R1_DIR: the scratch Supabase project (project_id b5-r1) holding the base migrations.
: "${B5_R1_DIR:?}"
R1_REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
R1_CAPS=20261201120000_entry_credential_caps.sql
R1_DB=supabase_db_b5-r1
export PGPASSWORD=postgres   # the local stack's fixed development password
export B5_CLI_HOST=127.0.0.1 B5_CLI_PORT=54399 B5_SSLMODE=require
export B5_PSQL="docker exec -i -e PGPASSWORD $R1_DB psql"
export B5_PSQL_CONNINFO="host=127.0.0.1 port=5432 dbname=postgres user=postgres sslmode=require"
export B5_WORKDIR=$B5_R1_DIR
[[ $B5_CLI_HOST == 127.0.0.1 ]] || { echo "R1 refuses a non-local host"; exit 1; }

admin() { docker exec -i "$R1_DB" psql -U supabase_admin -d postgres -X -At -v ON_ERROR_STOP=1 "$@"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

# Back to the pre-B5 state: only the base migrations, a fresh database, the seed.
r1_reset() {
  rm -f "$B5_R1_DIR"/supabase/migrations/202612*.sql
  (cd /tmp && supabase db reset --local --workdir "$B5_R1_DIR" > /dev/null 2>&1)
  until admin -c 'select 1' > /dev/null 2>&1; do sleep 1; done
  r1_tls
  admin -c "alter system set log_connections = on" -c "select pg_reload_conf()" > /dev/null
  admin < "$R1_REPO/scripts/b5/r1/seed.sql" > /dev/null
}

# TLS on the local server with a throwaway self-signed certificate, so the CLI
# takes the same sslmode=require path as production (it refuses plain TCP to a
# non-local port).
r1_tls() {
  local c="$B5_R1_DIR/tls"
  if [[ ! -f $c/server.key ]]; then
    mkdir -p "$c"
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=b5-r1-local \
      -keyout "$c/server.key" -out "$c/server.crt" > /dev/null 2>&1
  fi
  docker cp "$c/server.crt" "$R1_DB:/var/lib/postgresql/data/r1-server.crt" > /dev/null
  docker cp "$c/server.key" "$R1_DB:/var/lib/postgresql/data/r1-server.key" > /dev/null
  docker exec -u root "$R1_DB" sh -c 'chown postgres:postgres /var/lib/postgresql/data/r1-server.* && chmod 600 /var/lib/postgresql/data/r1-server.key'
  admin -c "alter system set ssl_cert_file = '/var/lib/postgresql/data/r1-server.crt'" \
        -c "alter system set ssl_key_file = '/var/lib/postgresql/data/r1-server.key'" \
        -c "alter system set ssl = on" -c "select pg_reload_conf()" > /dev/null
}

# Put one migration file next to the base ones, byte for byte.
r1_add() { cp "$1" "$B5_R1_DIR/supabase/migrations/"; }

# A session kept open on a FIFO: r1_hold NAME ROLE; r1_send NAME "sql"; r1_close NAME.
r1_hold() {
  local d="$B5_LOG_DIR/hold-$1"; mkfifo "$d.in"
  docker exec -i -e PGPASSWORD "$R1_DB" psql "host=127.0.0.1 port=5432 dbname=postgres user=$2 application_name=r1-$1" \
    -X -At < "$d.in" > "$d.out" 2>&1 &
  eval "exec {R1_FD_$1}>\"$d.in\""
}
r1_send() { local fd="R1_FD_$1"; printf '%s\n' "$2" >&"${!fd}"; }
r1_close() { local fd="R1_FD_$1"; printf '\\q\n' >&"${!fd}"; eval "exec ${!fd}>&-"; }

r1_catalog() {
  admin -c "select md5(string_agg(x, '' order by x)) from (
    select pg_get_functiondef(p.oid) || pg_get_userbyid(p.proowner) || coalesce(p.proacl::text, '') as x
      from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
    union all select indexdef from pg_indexes where schemaname = 'public'
    union all select version from supabase_migrations.schema_migrations) s"
}
