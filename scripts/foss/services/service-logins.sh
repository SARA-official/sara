#!/bin/sh
set -eu

# The Supabase image creates these logins without a password. This runs once, when the database is new.
psql -X -v ON_ERROR_STOP=1 --no-password --username supabase_admin --dbname "$POSTGRES_DB" <<'SQL'
\getenv role_password POSTGRES_PASSWORD
SET log_statement = 'none';
ALTER ROLE authenticator WITH PASSWORD :'role_password';
ALTER ROLE supabase_auth_admin WITH PASSWORD :'role_password';
ALTER ROLE supabase_storage_admin WITH PASSWORD :'role_password';
SQL
