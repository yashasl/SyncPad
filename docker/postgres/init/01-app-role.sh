#!/bin/sh
# Runs once, when the Postgres volume is first initialised (as the postgres superuser).
# Creates the least-privilege role the server uses and a schema it owns. The server never
# receives the superuser password.
set -eu

: "${APP_DB_USER:?APP_DB_USER is required}"
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD is required}"

# psql substitutes :"name" (identifier) and :'name' (literal) safely; the heredoc is quoted
# so the shell does not expand anything inside it.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_user="$APP_DB_USER" -v app_password="$APP_DB_PASSWORD" -v db="$POSTGRES_DB" <<'EOSQL'
CREATE ROLE :"app_user" LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO :"app_user";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA syncpad AUTHORIZATION :"app_user";
ALTER ROLE :"app_user" IN DATABASE :"db" SET search_path = syncpad;
EOSQL
