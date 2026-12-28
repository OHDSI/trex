#!/usr/bin/env bash
# Applies the core schema migrations to a throwaway Postgres as a superuser and
# as the kind of admin role a managed service hands out.
# Usage: test_core_schema_roles.sh [postgres-image-tag]   (default 16)
set -euo pipefail
cd "$(dirname "$0")/.."

version="${1:-16}"
major="${version%%-*}"
errors="$(mktemp)"
container=""
cleanup() { if [ -n "$container" ]; then docker rm -f "$container" >/dev/null; fi; }
trap 'cleanup; rm -f "$errors"' EXIT

q() { docker exec -i "$container" psql -h 127.0.0.1 -U "$1" -d app -X -q -At -v ON_ERROR_STOP=1 "${@:2}"; }

expect() {
  if [ "$2" != "$3" ]; then echo "FAIL $1: expected '$3', got '$2'"; exit 1; fi
}

# Like main.rs: every statement in its own transaction, failures tolerated.
create_roles() {
  docker exec -i "$container" psql -h 127.0.0.1 -U "$1" -d app -X -q < src/pre_migration_roles.sql
}

# Like plugins/migration: history row and file in one simple-query message.
migrate() {
  q "$1" -c 'CREATE SCHEMA IF NOT EXISTS trexdb' -c 'CREATE TABLE IF NOT EXISTS trexdb.refinery_schema_history(
    version INT4 PRIMARY KEY, name VARCHAR(255), applied_on VARCHAR(255), checksum VARCHAR(255))' 2>/dev/null
  local file number
  for file in $(ls core/schema/V*.sql | sort -V); do
    number="$(basename "$file" | sed -E 's/^V([0-9]+)__.*/\1/')"
    if ! q "$1" -c "BEGIN ISOLATION LEVEL REPEATABLE READ;
        INSERT INTO trexdb.refinery_schema_history (version, name) VALUES ($number, 'x');
        $(cat "$file")
        ; COMMIT" >/dev/null 2>"$errors"; then
      echo "FAIL $file"; grep -v NOTICE "$errors"; exit 1
    fi
  done
}

run_case() {
  local name="$1" admin="$2" attributes="$3" bypassrls="$4"
  container="$(docker run -d --rm --network none -e POSTGRES_HOST_AUTH_METHOD=trust "postgres:$version")"
  for _ in $(seq 60); do
    if docker exec "$container" psql -h 127.0.0.1 -U postgres -qAtc 'SELECT 1' >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
  if [ "$admin" != postgres ]; then
    docker exec "$container" psql -h 127.0.0.1 -U postgres -qc "CREATE ROLE $admin LOGIN $attributes"
  fi
  docker exec "$container" psql -h 127.0.0.1 -U postgres -qc "CREATE DATABASE app OWNER $admin"

  create_roles "$admin" 2>/dev/null
  migrate "$admin"
  # A second boot: nothing fails except the plain CREATE ROLEs that already exist.
  expect "$name: second boot" "$(create_roles "$admin" 2>&1 | grep ERROR | grep -vc 'already exists' || true)" 0

  expect "$name: supabase_admin is dropped" "$(q "$admin" -c "SELECT count(*) FROM pg_roles WHERE rolname = 'supabase_admin'")" 0
  expect "$name: service_role BYPASSRLS" "$(q "$admin" -c "SELECT rolbypassrls FROM pg_roles WHERE rolname = 'service_role'")" "$bypassrls"

  # On stdin, because psql before 15 prints only the last result of a -c string.
  # GraphQL: authenticator switches role and an admin sees every row.
  q "$admin" -c "INSERT INTO trexdb.database (id, host, \"databaseName\") VALUES ('src', 'h', 'd')"
  expect "$name: admin rows" "$(q authenticator <<< "BEGIN; SET LOCAL ROLE service_role; SET LOCAL app.user_role = 'admin'; SELECT count(*) FROM trexdb.database; COMMIT;")" 1
  # Realtime: the server's own role switches to each request role.
  for role in anon authenticated service_role; do
    expect "$name: SET ROLE $role" "$(q "$admin" <<< "BEGIN; SET LOCAL ROLE $role; SELECT current_user; COMMIT;")" "$role"
  done

  cleanup; container=""
  echo "ok   postgres $version, $name"
}

run_case "superuser" postgres "" t
run_case "CREATEROLE CREATEDB" app_admin "CREATEROLE CREATEDB" f
# Before 16 only a superuser can pass BYPASSRLS on.
run_case "CREATEROLE CREATEDB BYPASSRLS" app_admin "CREATEROLE CREATEDB BYPASSRLS" "$([ "$major" -ge 16 ] && echo t || echo f)"
