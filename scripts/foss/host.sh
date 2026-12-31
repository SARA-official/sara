#!/usr/bin/env bash
# The parts of scripts/foss/start that look after the server: services, start at boot, backup, restore, update.
# Sourced by `start`, which has already checked the environment. Expects repo_root, fail and SARA_FOSS_STATE_DIR.

units=(core web worker gateway)
say() { printf '%s\n' "$*"; }
as_root() { if [[ "$(id -u)" == 0 ]]; then "$@"; else sudo "$@"; fi; }
url_part() { DATABASE_URL="$1" node -e 'const u = new URL(process.env.DATABASE_URL); process.stdout.write(process.argv[1] === "port" ? u.port || "5432" : decodeURIComponent(u.pathname.slice(1)))' "$2"; }

url_host() { node -e 'process.stdout.write(new URL(process.argv[1]).hostname)' "$1"; }

# --- the services in Docker ---------------------------------------------------------------------------------------

compose() {
  docker compose --env-file "$SARA_FOSS_STATE_DIR/install.env" --env-file "$SARA_FOSS_STATE_DIR/admin.env" \
    -f "$repo_root/scripts/foss/services/compose.yaml" "$@"
}
own_services() { grep -qs '^SARA_FOSS_DB_PASSWORD=' "$SARA_FOSS_STATE_DIR/admin.env"; }
# Copies, so that the containers do not depend on the folder of one version.
service_files() {
  mkdir -p "$SARA_FOSS_STATE_DIR/services"
  install -m 0644 "$repo_root/scripts/foss/services/kong.yml" "$SARA_FOSS_STATE_DIR/services/"
  install -m 0755 "$repo_root/scripts/foss/services/service-logins.sh" "$SARA_FOSS_STATE_DIR/services/"
  chmod 0755 "$SARA_FOSS_STATE_DIR/services"
}
start_services() {
  service_files
  compose up -d --wait --wait-timeout 600 || fail 'The services did not start. What they say: docker compose -p sara-foss logs'
  local path
  for path in auth/v1/health storage/v1/status; do
    for _ in $(seq 120); do curl -fs -o /dev/null "$SUPABASE_URL/$path" && continue 2; sleep 2; done
    fail "The service behind $SUPABASE_URL/$path does not answer. What the services say: docker compose -p sara-foss logs"
  done
}

# The container behind the database port, and its neighbours in the same Compose project.
find_containers() {
  local port; port="$(url_part "$DATABASE_URL" port)"
  db_container="$(docker ps -q --filter "publish=$port" | head -1)"
  [[ -n "$db_container" ]] || fail "No running container publishes the database port $port."
  db_image="$(docker inspect -f '{{.Config.Image}}' "$db_container")"
  compose_project="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$db_container")"
}
neighbour() { docker ps -aq --filter "label=com.docker.compose.project=$compose_project" --filter "label=com.docker.compose.service=$1" | head -1; }
find_storage() {
  storage_container="${SARA_FOSS_STORAGE_CONTAINER:-$(neighbour storage)}"
  [[ -n "$storage_container" ]] || fail 'The container of Supabase Storage was not found. Set SARA_FOSS_STORAGE_CONTAINER to its name.'
  docker inspect -f '{{range .Mounts}}{{.Destination}} {{end}}' "$storage_container" | grep -qw /var/lib/storage ||
    fail 'Supabase Storage keeps its files inside the container and not in a volume at /var/lib/storage. They would be missing in a backup. Give it that volume first.'
}
# As the database administrator, from inside the container. Statements come through standard input.
admin_sql() { docker exec -i "$db_container" psql -X -q -A -t -v ON_ERROR_STOP=1 -h 127.0.0.1 -U supabase_admin -d "$(url_part "$DATABASE_URL" database)"; }

# --- temporary access rules of the database -------------------------------------------------------------------------

hba_begin='# sara-foss temporary rules, begin'
hba_end='# sara-foss temporary rules, end'
hba_file() { printf 'SHOW hba_file;' | admin_sql; }
close_access() {
  local file left
  file="$(hba_file)" && docker exec -u 0 "$db_container" sh -c \
    'sed "/^$2\$/,/^$3\$/d" "$1" > /tmp/hba && cat /tmp/hba > "$1" && rm /tmp/hba' sh "$file" "$hba_begin" "$hba_end" &&
    printf '%s\n' "SET log_statement = 'none';" 'SELECT 1 FROM pg_reload_conf();' \
      "DO \$\$ BEGIN IF to_regrole('sara_migration_executor') IS NOT NULL THEN
         ALTER ROLE sara_migration_executor PASSWORD NULL VALID UNTIL 'infinity'; END IF; END \$\$;" | admin_sql >/dev/null &&
    left="$(printf "SELECT count(*) FROM pg_authid WHERE rolname = 'sara_migration_executor' AND rolpassword IS NOT NULL;" | admin_sql)" &&
    [[ "$left" == 0 ]] && ! docker exec "$db_container" grep -qF "$hba_begin" "$file" && return 0
  say 'ATTENTION: The temporary access for this run could not be removed from the database.' \
    'Run scripts/foss/start close-access once the database answers again. A password that is left over stops working after two hours.' >&2
  return 1
}
# The rules have to come first in the file.
open_access() {
  local file; file="$(hba_file)"
  printf '%s\n' "$hba_begin" "$@" "$hba_end" | docker exec -i -u 0 "$db_container" sh -c \
    '{ cat; cat "$1"; } > /tmp/hba && cat /tmp/hba > "$1" && rm /tmp/hba' sh "$file"
  printf 'SELECT 1 FROM pg_reload_conf();' | admin_sql >/dev/null
  sleep 1
}
# Runs "$@" in a subshell that takes the access away again however it ends.
with_access() (
  set -e
  trap 'code=$?; trap "" INT TERM HUP; close_access || code=1; exit "$code"' EXIT
  trap 'exit 130' INT TERM HUP
  "$@"
)

# --- migrate --------------------------------------------------------------------------------------------------------

run_migrations() {
  local password line
  password="$(openssl rand -hex 24)"
  local -x SARA_DB_V1_EXPECT_ROLE=sara_migration_executor
  local admin_url="$SARA_DB_V1_DATABASE_URL" values
  # The identity is read as the administrator, the text is built for the migration login.
  values="$(SARA_DB_V1_EXPECT_ROLE=supabase_admin node "$repo_root/scripts/foss/migration-target.mjs" migrate)" || fail 'The database did not answer.'
  while IFS= read -r line; do export "${line?}"; done <<<"$values"
  # shellcheck disable=SC2153
  open_access \
    'local all sara_migration_executor reject' \
    "host $SARA_DB_V1_EXPECT_DATABASE sara_migration_executor $CLIENT_ADDRESS/32 scram-sha-256" \
    'host all sara_migration_executor 0.0.0.0/0 reject' \
    'host all sara_migration_executor ::/0 reject'
  # Not in the log of the database, and dead after two hours even if this server loses power now.
  printf '%s\n' "SET log_statement = 'none';" \
    "DO \$\$ BEGIN EXECUTE format('ALTER ROLE sara_migration_executor PASSWORD %L VALID UNTIL %L', '$password', now() + interval '2 hours'); END \$\$;" | admin_sql
  SARA_DB_V1_DATABASE_URL="$(ADMIN_URL="$admin_url" NEW="$password" node -e '
    const u = new URL(process.env.ADMIN_URL); u.username = "sara_migration_executor"; u.password = process.env.NEW; process.stdout.write(u.href)')"
  export SARA_DB_V1_DATABASE_URL
  pnpm db:migrate
}
# One migration creates functions that belong to `postgres`, and the migration login cannot do that. An administrator
# runs its file once before (convergeOwnSignIns in scripts/db-v1/cli.mjs). Here that is the administrator's connection.
run_administrator_file() {
  local file script pending
  file="$(compgen -G "$repo_root/database/migrations/V*__own_sign_ins.sql" | head -1 || true)"
  [[ -n "$file" ]] || return 0
  script="$(basename "$file")"
  pending="$(printf '%s' "SELECT to_regprocedure('public.auth_own_sessions_end_v1(uuid,text,uuid)') IS NULL
    AND NOT EXISTS (SELECT 1 FROM sara_migrations.flyway_schema_history WHERE script = '$script' AND success);" | admin_sql)" || return 1
  [[ "$pending" == t ]] || return 0
  say "Preparing $script as administrator of the database."
  docker exec -i "$db_container" psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U supabase_admin \
    -d "$(url_part "$DATABASE_URL" database)" --single-transaction -f - < "$file"
}
# Supabase REST reloads its schema after every migration and can block one, so it pauses.
migrate_database() {
  [[ -n "${SARA_DB_V1_DATABASE_URL:-}" ]] || fail 'Set SARA_DB_V1_DATABASE_URL to the connection of supabase_admin.'
  find_containers
  local code=0
  paused_rest="$(neighbour rest)"
  trap '[[ -z "$paused_rest" ]] || docker start "$paused_rest" >/dev/null' EXIT
  trap 'exit 130' INT TERM HUP
  [[ -z "$paused_rest" ]] || docker stop "$paused_rest" >/dev/null
  run_administrator_file || fail 'The step that needs the administrator of the database failed. The reason is above.'
  set +e; with_access run_migrations; code=$?; set -e
  [[ -z "$paused_rest" ]] || docker start "$paused_rest" >/dev/null
  if [[ "$code" == 0 ]] && own_services; then ensure_avatar_bucket; fi
  return "$code"
}

# --- configure ------------------------------------------------------------------------------------------------------

configure() {
  local address="${1:-}" state="$SARA_FOSS_STATE_DIR" new
  if [[ -e "$state/install.env" ]]; then
    say "This installation already has its configuration in $state. Nothing in it was changed."
    [[ -z "$address" || "$address" == "$PUBLIC_URL" ]] || say "Its address is $PUBLIC_URL. The guide says how to change it: \"Change the address\"."
    ! own_services || start_services
    return 0
  fi
  umask 077
  mkdir -p "$state/keys"; chmod 0700 "$state"
  new="$(mktemp -d "$state/.new.XXXXXX")"
  if [[ -n "${DATABASE_URL:-}" ]]; then
    # An installation that has been running from exported variables. Take them over as they are.
    local name
    for name in "${installation_variables[@]}"; do [[ -z "${!name:-}" ]] || printf '%s=%s\n' "$name" "${!name}"; done > "$new/install.env"
    for name in "${administrator_variables[@]}"; do [[ -z "${!name:-}" ]] || printf '%s=%s\n' "$name" "${!name}"; done > "$new/admin.env"
    mv "$new/admin.env" "$state/admin.env"; mv "$new/install.env" "$state/install.env"; rmdir "$new"
    say "The variables of this shell are now stored in $state. No value was changed or created."
    return 0
  fi
  command -v docker >/dev/null && docker compose version >/dev/null 2>&1 || fail 'Docker with the Compose plugin was not found.'
  docker info >/dev/null 2>&1 || fail 'Docker does not answer. Is it running, and is this user in the group "docker"? After joining the group, sign in again.'
  local project="${SARA_FOSS_COMPOSE_PROJECT:-sara-foss}"
  [[ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$project")" ]] ||
    fail "Docker still holds data of an earlier installation (volumes of the project $project), but its passwords are not in $state. Restore a backup, or remove the old data on purpose with: docker compose -p $project down --volumes"
  ADDRESS="${address:-http://127.0.0.1:23110}" NEW="$new" STATE="$state" PROJECT="$project" node <<'JS'
const { createHmac, randomBytes } = require('node:crypto')
const { writeFileSync } = require('node:fs')
const { ADDRESS, NEW, STATE, PROJECT } = process.env
const hex = bytes => randomBytes(bytes).toString('hex')
const jwt = hex(32), db = hex(24), redis = hex(24), app = hex(24), platform = hex(24)
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const now = Math.floor(Date.now() / 1000)
const key = role => {
  const text = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ iss: 'supabase', role, iat: now, exp: now + 10 * 365 * 86400 })}`
  return `${text}.${createHmac('sha256', jwt).update(text).digest('base64url')}`
}
const anon = key('anon')
const file = (name, values) => writeFileSync(`${NEW}/${name}`, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 })
file('install.env', {
  SARA_DEPLOYMENT_MODE: 'foss', SARA_FOSS_PROFILE: 'regular', PUBLIC_URL: ADDRESS,
  // Below 32768, because Linux hands out the ports above to other programs.
  SARA_FOSS_WEB_PORT: 23110, SARA_FOSS_CORE_PORT: 23111, SARA_FOSS_WEB_UPSTREAM_PORT: 23112,
  SUPABASE_URL: 'http://127.0.0.1:23121', SUPABASE_ANON_KEY: anon, NEXT_PUBLIC_SUPABASE_ANON_KEY: anon,
  SUPABASE_SERVICE_ROLE_KEY: key('service_role'),
  SUPABASE_JWT_ISSUER: `${ADDRESS}/auth/v1`, SUPABASE_JWT_SECRET: jwt, SARA_AUTH_LEGACY_HS256_ENABLED: 'true',
  DATABASE_URL: `postgresql://sara_app:${app}@127.0.0.1:23122/postgres`,
  PLATFORM_ADMIN_DATABASE_URL: `postgresql://sara_platform_admin:${platform}@127.0.0.1:23122/postgres`,
  REDIS_URL: `redis://:${redis}@127.0.0.1:23179`,
  GENERAL_ENCRYPTION_KEYRING_FILE: `${STATE}/keys/general-keyring.json`, API_KEY_ENCRYPTION_KEYRING_FILE: `${STATE}/keys/api-keyring.json`,
})
file('admin.env', {
  SARA_FOSS_COMPOSE_PROJECT: PROJECT, SARA_FOSS_STATE_DIR: STATE, SARA_FOSS_DB_PORT: 23122, SARA_FOSS_SUPABASE_PORT: 23121, SARA_FOSS_REDIS_PORT: 23179,
  SARA_FOSS_DB_PASSWORD: db, SARA_FOSS_REDIS_PASSWORD: redis,
  SARA_DB_V1_DATABASE_URL: `postgresql://supabase_admin:${db}@127.0.0.1:23122/postgres`,
  SARA_DB_V1_EXPECT_DATABASE: 'postgres', SARA_DB_V1_EXPECT_ROLE: 'supabase_admin', SARA_DB_V1_EXPECT_SERVER_PORT: 5432,
})
for (const name of ['general', 'api']) writeFileSync(`${NEW}/${name}-keyring.json`, `${JSON.stringify({ active: 'v1', keys: { v1: hex(32) } })}\n`, { mode: 0o600 })
JS
  # install.env comes last: as long as it is missing, nothing counts as configured.
  mv -n "$new/general-keyring.json" "$new/api-keyring.json" "$state/keys/"; mv -n "$new/admin.env" "$state/"; mv -n "$new/install.env" "$state/"
  rmdir "$new" || fail "Files of an earlier configuration are in the way in $state. Nothing was overwritten."
  umask 022
  load_settings --again install.env admin.env
  say "Passwords and keys were created in $state. Only you can read them." 'Now the database and the other services start. The first time Docker loads the images, which can take ten minutes.'
  start_services
  say 'The services run. Next: scripts/foss/start fresh'
}

# After `fresh`: the two logins get the passwords from install.env.
ensure_avatar_bucket() {
  printf '%s\n' "INSERT INTO storage.buckets(id, name, public) VALUES ('avatars', 'avatars', false) ON CONFLICT (id) DO NOTHING;" | admin_sql
}
set_login_passwords() {
  find_containers
  { say "SET log_statement = 'none';"
    node -e 'for (const name of ["DATABASE_URL", "PLATFORM_ADMIN_DATABASE_URL"]) { const u = new URL(process.env[name]); console.log(`ALTER ROLE ${u.username} PASSWORD \x27${u.password}\x27;`) }'
  } | admin_sql
}

# --- start and stop -------------------------------------------------------------------------------------------------

# `up` sets this link, so that a cron job finds the running version after an update too.
running_folder() { [[ ! -d "$SARA_FOSS_STATE_DIR/current" ]] || (cd -- "$SARA_FOSS_STATE_DIR/current" && pwd -P); }
has_systemd() { [[ -d /run/systemd/system ]]; }
built_for() { cat "$repo_root/apps/web/.next/sara-public-url" 2>/dev/null || true; }
built_commit() { node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).build_commit' "$repo_root/apps/core/dist/runtime-build-metadata.json" 2>/dev/null || true; }
is_built() { [[ -s "$repo_root/apps/web/.next/BUILD_ID" && "$(built_for)" == "$PUBLIC_URL" && "$(built_commit)" == "$(git -C "$repo_root" rev-parse HEAD)" ]]; }

start_sara() {
  has_systemd || fail 'This server does not use systemd. Start core, web, worker and gateway yourself, each with scripts/foss/start <name>.'
  is_built || fail "This version is not built for $PUBLIC_URL yet. Run: scripts/foss/start build"
  ! own_services || start_services
  local unit
  for unit in "${units[@]}"; do
    printf '%s\n' '[Unit]' "Description=SARA $unit" 'After=network-online.target docker.service' 'Wants=network-online.target' 'StartLimitIntervalSec=0' '' \
      '[Service]' "User=$(id -un)" "WorkingDirectory=$repo_root" "Environment=\"HOME=$HOME\"" "Environment=\"PATH=$PATH\"" "Environment=\"SARA_FOSS_STATE_DIR=$SARA_FOSS_STATE_DIR\"" \
      "ExecStart=$repo_root/scripts/foss/start $unit" 'Restart=always' 'RestartSec=5' \
      $([[ "$unit" != gateway ]] || printf 'AmbientCapabilities=CAP_NET_BIND_SERVICE') '' '[Install]' 'WantedBy=multi-user.target' |
      as_root tee "/etc/systemd/system/sara-foss-$unit.service" >/dev/null
  done
  as_root systemctl daemon-reload
  as_root systemctl enable --quiet "${units[@]/#/sara-foss-}"
  as_root systemctl restart "${units[@]/#/sara-foss-}"
  ln -sfn "$repo_root" "$SARA_FOSS_STATE_DIR/current"
  say 'SARA starts. This takes up to three minutes.'
  for _ in $(seq 90); do
    if curl -fs -o /dev/null "http://127.0.0.1:$SARA_FOSS_CORE_PORT/health" && curl -fs -o /dev/null "http://127.0.0.1:$SARA_FOSS_WEB_UPSTREAM_PORT/login"; then
      # The first certificate takes a moment.
      for _ in $(seq 15); do curl -fs -o /dev/null --max-time 10 "$PUBLIC_URL/health" && break; sleep 2; done
      if curl -fs -o /dev/null --max-time 10 "$PUBLIC_URL/health"; then say "SARA runs at $PUBLIC_URL and starts by herself after a reboot."
      else
        say 'ATTENTION: SARA runs, but nobody can sign in yet, because this server does not reach her at her own address.'
        if curl -fsk -o /dev/null --max-time 10 "$PUBLIC_URL/health"; then say "$PUBLIC_URL answers with a certificate that this server does not trust. The guide says what to do: \"Change the address or the certificate\"."
        elif journalctl -u sara-foss-gateway --since -2min --no-pager 2>/dev/null | grep -q 'address already in use'; then say "Another program on this server uses the port of $PUBLIC_URL, often another web server. Stop it, SARA then takes the port by herself."
        else say "$PUBLIC_URL does not answer. Check the DNS record and that the ports 80 and 443 are open. Behind a router that does not lead back to this server, add the line \"127.0.0.1 $(url_host "$PUBLIC_URL")\" to /etc/hosts. What the gateway says: journalctl -u sara-foss-gateway"; fi
      fi
      return 0
    fi
    sleep 2
  done
  say 'SARA does not answer. What she says: journalctl -u sara-foss-core -n 50' >&2
  return 1
}
stop_sara() {
  has_systemd && [[ -e /etc/systemd/system/sara-foss-core.service ]] || return 0
  as_root systemctl stop "${units[@]/#/sara-foss-}"
}
# Core and the worker always hold database connections, also when nobody uses SARA.
wait_until_unused() {
  local told='' left
  for _ in $(seq 150); do
    left="$(printf "SELECT count(*) FROM pg_stat_activity WHERE usename IN ('sara_app', 'sara_platform_admin');" | admin_sql)"
    [[ "$left" != 0 ]] || return 0
    [[ -n "$told" ]] || say 'Core or the worker of the old version is still connected to the database. Stop core, worker, web and gateway there now. This command waits up to five minutes.'
    told=1; sleep 2
  done
  fail 'The old version still runs. Nothing was changed.'
}

# --- backup and restore ---------------------------------------------------------------------------------------------

backup_format='sara.foss-backup.v1'
copy_database() {
  # Only from inside the container, where the image trusts this login for all databases anyway.
  open_access 'host replication supabase_admin 127.0.0.1/32 trust'
  docker exec "$db_container" pg_basebackup -h 127.0.0.1 -U supabase_admin -D - -Ft -X fetch -c fast | gzip -1 > "$1"
}
make_backup() {
  local target="$1" staging
  find_containers; find_storage
  umask 077
  mkdir -p "$(dirname "$target")"
  mkdir "$target" 2>/dev/null || fail "$target already exists. A backup needs a new folder."
  [[ "$(stat -c '%a %u' "$target")" == "700 $(id -u)" ]] || { rmdir "$target"; fail "Other users could read a backup in $(dirname "$target"), and it contains the keys. Choose a folder on a normal Linux disk."; }
  say "Backup to $target"
  # The database first: every file it names is then still there when the files are copied.
  local code
  set +e; with_access copy_database "$target/database.tar.gz"; code=$?; set -e
  [[ "$code" == 0 ]] || fail "The backup of the database failed. The unfinished folder $target is useless, you can delete it."
  docker run --rm --network none --volumes-from "$storage_container:ro" --entrypoint tar "$db_image" \
    --xattrs --xattrs-include='*' -C /var/lib/storage -c . | gzip -1 > "$target/files.tar.gz" || fail "The backup of the files failed. The unfinished folder $target is useless, you can delete it."
  staging="$(mktemp -d "$target/.settings.XXXXXX")"
  tar -C "$SARA_FOSS_STATE_DIR" --exclude=./mail-filter/installed --exclude=./current -c . | tar -C "$staging" -x
  mkdir -p "$staging/keys"
  if [[ ! -e "$staging/install.env" ]]; then
    local name
    for name in "${installation_variables[@]}"; do [[ -z "${!name:-}" ]] || printf '%s=%s\n' "$name" "${!name}"; done > "$staging/install.env"
    for name in "${administrator_variables[@]}"; do [[ -z "${!name:-}" ]] || printf '%s=%s\n' "$name" "${!name}"; done > "$staging/admin.env"
  fi
  # The key files may lie anywhere. In the backup they have one place.
  cp "$GENERAL_ENCRYPTION_KEYRING_FILE" "$staging/keys/general-keyring.json"; cp "$API_KEY_ENCRYPTION_KEYRING_FILE" "$staging/keys/api-keyring.json"
  tar -C "$staging" -czf "$target/settings.tar.gz" . && rm -r "$staging"
  printf '%s\n' "format=$backup_format" "created=$(date -u +%FT%TZ)" "commit=${SARA_FOSS_BACKUP_COMMIT-$(git -C "$repo_root" rev-parse HEAD)}" "database_image=$db_image" > "$target/backup.info"
  (cd "$target" && sha256sum backup.info database.tar.gz files.tar.gz settings.tar.gz > SHA256SUMS)
  umask 022
  say "The backup is complete ($(du -sh "$target" | cut -f1))." \
    'ATTENTION: It contains the keys and passwords of this installation. Whoever has the folder can read everything. Keep it as safe as the server itself, and keep a copy on another machine.'
}
check_backup() {
  [[ -s "$1/backup.info" && "$(sed -n 's/^format=//p' "$1/backup.info")" == "$backup_format" ]] || fail "$1 is not a backup made by scripts/foss/start backup."
  (cd "$1" && sha256sum --quiet -c SHA256SUMS) || fail 'The backup is damaged. Nothing was changed.'
}
# Puts database and files of a backup into the containers. They keep their settings, only their content is replaced.
put_back() {
  local from="$1" container others
  mapfile -t others < <(docker ps -q --filter "label=com.docker.compose.project=$compose_project")
  [[ "$(sed -n 's/^database_image=//p' "$from/backup.info")" == "$db_image" ]] || fail 'The backup comes from another database version. Use the SARA version named in backup.info.'
  local not_back="ATTENTION: The data could not be put back completely, and the database is stopped. Look for the reason above, often a full disk. The backup in $from is unchanged. Then repeat: scripts/foss/start restore --replace $from"
  docker stop "${others[@]}" >/dev/null
  docker run --rm -i --network none --volumes-from "$db_container" --entrypoint sh "$db_image" -c \
    'd=/var/lib/postgresql/data; find $d -mindepth 1 -delete && tar -xpf - -C $d && chown postgres:postgres $d && chmod 700 $d' < <(gzip -dc "$from/database.tar.gz") || fail "$not_back"
  docker run --rm -i --network none --volumes-from "$storage_container" --entrypoint sh "$db_image" -c \
    'd=/var/lib/storage; find $d -mindepth 1 -delete && tar --xattrs --xattrs-include="*" -xpf - -C $d' < <(gzip -dc "$from/files.tar.gz") || fail "$not_back"
  docker start "$db_container" >/dev/null
  for _ in $(seq 150); do docker exec "$db_container" pg_isready -q -U postgres -h 127.0.0.1 && break; sleep 2; done
  # All of them, also REST, which pauses during a migration.
  mapfile -t others < <(docker ps -aq --filter "label=com.docker.compose.project=$compose_project")
  docker start "${others[@]}" >/dev/null
  # The copy was made while the temporary rule was open in the file, never in the data. Nothing to remove here.
}
restore() {
  local from replace='' state="$SARA_FOSS_STATE_DIR" commit old=''
  [[ "${1:-}" != --replace ]] || { replace=1; shift; }
  from="$(cd -- "${1:-/nonexistent}" 2>/dev/null && pwd -P)" || fail 'Usage: scripts/foss/start restore [--replace] <backup folder>'
  check_backup "$from"
  commit="$(sed -n 's/^commit=//p' "$from/backup.info")"
  [[ -z "$commit" ]] || git -C "$repo_root" merge-base --is-ancestor "$commit" HEAD 2>/dev/null ||
    fail "This folder holds an older SARA than the backup. Get the newest version (git pull) or exactly this one: git checkout $commit"
  if [[ -e "$state/install.env" ]]; then
    [[ -n "$replace" ]] || fail "This server already has an installation ($state). To replace all its data with the backup: scripts/foss/start restore --replace $from"
    stop_sara; find_containers; wait_until_unused
    old="$state.before-restore-$(date -u +%Y%m%dT%H%M%SZ)"; mv "$state" "$old"
  fi
  (umask 077; mkdir -p "$state"; tar -C "$state" -xzpf "$from/settings.tar.gz")
  # The state folder may have another path on this server.
  sed -i -e "s|^GENERAL_ENCRYPTION_KEYRING_FILE=.*|GENERAL_ENCRYPTION_KEYRING_FILE=$state/keys/general-keyring.json|" \
    -e "s|^API_KEY_ENCRYPTION_KEYRING_FILE=.*|API_KEY_ENCRYPTION_KEYRING_FILE=$state/keys/api-keyring.json|" "$state/install.env"
  sed -i -e "s|^SARA_FOSS_STATE_DIR=.*|SARA_FOSS_STATE_DIR=$state|" "$state/admin.env"
  load_settings --again install.env admin.env
  ! own_services || start_services
  find_containers; find_storage
  put_back "$from"
  migrate_database
  say "The backup of $(sed -n 's/^created=//p' "$from/backup.info") is back${old:+. The former settings are kept in $old}." \
    "Next: $(is_built || printf 'scripts/foss/start build, then ')scripts/foss/start up. The address is $PUBLIC_URL." \
    'The spam filter is not part of a backup. Install it again with: scripts/foss/start mail-filter'
}

# --- update ---------------------------------------------------------------------------------------------------------

# The version that ran before, again. One from before `up` existed has to be started by hand.
start_old() {
  if [[ -n "$1" && -x "$1/scripts/foss/start" ]] && grep -q '^  up)' "$1/scripts/foss/start"; then
    "$1/scripts/foss/start" up || say "The old version did not start. Its folder: $1" >&2
  else say "Start core, web, worker and gateway of the old version again${1:+ in $1}." >&2; fi
}
take_back() {
  # The way back is not interrupted halfway.
  trap '' INT TERM HUP
  say '' 'The update failed. The old version comes back now, with the data from before the update.' >&2
  stop_sara; find_containers; find_storage; put_back "$1"
  start_old "$2"
  say "The update did not happen. The reason is above. The backup stays in $1." >&2
  exit 1
}
update() {
  local running='' branch url next stopped backup self="$repo_root/scripts/foss/start"
  running="$(running_folder)"
  [[ -n "$running" || -z "${1:-}" ]] || running="$(cd -- "$1" 2>/dev/null && pwd -P)" || fail "There is no folder $1."
  [[ -n "${SARA_DB_V1_DATABASE_URL:-}" ]] || fail 'Set SARA_DB_V1_DATABASE_URL to the connection of supabase_admin, as for "start fresh".'
  if [[ "$running" == "$repo_root" ]]; then
    # The running version stays untouched: the new one gets a folder beside it and does the update itself.
    branch="$(git rev-parse --abbrev-ref '@{upstream}' 2>/dev/null)" || fail 'This folder follows no branch, so there is nothing to compare with. Run: git checkout main'
    git fetch --quiet "${branch%%/*}" || fail 'The newest version could not be loaded.'
    [[ "$(git rev-parse HEAD)" != "$(git rev-parse '@{upstream}')" ]] || { say 'This is already the newest version.'; return 0; }
    url="$(git remote get-url "${branch%%/*}")"
    next="$(dirname "$repo_root")/sara-$(git rev-parse --short=10 '@{upstream}')"
    [[ -d "$next" ]] || git clone --quiet --branch "${branch#*/}" "$url" "$next" || fail 'The new version could not be loaded.'
    say "The new version is in $next."
    exec "$next/scripts/foss/start" update
  fi
  if [[ -n "$running" && -d "$running" ]]; then
    git merge-base --is-ancestor "$(git -C "$running" rev-parse HEAD)" HEAD 2>/dev/null || fail "SARA runs from $running, and that version is newer than the one in this folder. Run the command there."
  fi
  [[ -z "$(git status --porcelain)" ]] || fail 'This folder has changed files. An update needs an unchanged version (git status shows them).'
  find_containers; find_storage
  say 'Step 1 of 4: build the new version. SARA keeps running.'
  pnpm install --frozen-lockfile
  is_built || "$repo_root/scripts/foss/start" build
  say 'Step 2 of 4: stop SARA and make a backup.'
  stopped=$SECONDS
  # Until the database changes, going back only means starting the old version again.
  trap 'trap "" INT TERM HUP; say "" "Stopped. Nothing was changed." >&2; start_old "$running"; exit 130' INT TERM HUP
  stop_sara
  (wait_until_unused) || { start_old "$running"; exit 1; }
  backup="${SARA_FOSS_BACKUP_DIR:-$HOME/sara-backups}/before-update-$(date -u +%Y%m%dT%H%M%SZ)"
  if ! SARA_FOSS_BACKUP_COMMIT="${running:+$(git -C "$running" rev-parse HEAD)}" "$self" backup "$backup"; then
    start_old "$running"
    fail 'The update did not happen, because there is no backup. Nothing was changed.'
  fi
  trap 'take_back "$backup" "$running"' INT TERM HUP
  say 'Step 3 of 4: migrate the database.'
  "$self" migrate || take_back "$backup" "$running"
  say 'Step 4 of 4: start the new version.'
  if ! has_systemd; then say "Start core, web, worker and gateway from $repo_root now. The way back is the backup in $backup."; return 0; fi
  "$self" up || take_back "$backup" "$running"
  trap - INT TERM HUP
  say "SARA is updated. She was away for $(( (SECONDS - stopped) / 60 )) minutes and $(( (SECONDS - stopped) % 60 )) seconds." \
    "From now on use this folder: $repo_root" \
    "Once you are satisfied, you can delete the old version${running:+ ($running)} and the backup ($backup)."
}
