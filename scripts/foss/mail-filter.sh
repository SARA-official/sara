#!/usr/bin/env bash
# The spam filter (Rspamd) of a self-hosted installation: scripts/foss/start mail-filter [status|stop]
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
state="$SARA_FOSS_STATE_DIR/mail-filter"
name="${SARA_FOSS_MAIL_FILTER_NAME:-sara-foss-mail-filter}"
port="${SARA_FOSS_MAIL_FILTER_PORT:-11333}"
# The version the hosted SARA uses: Rspamd 3.11.1, Apache-2.0. Docker pulls it from the Rspamd project.
image='rspamd/rspamd@sha256:116c2e05bb03073f5ff3b41f407fb5f9ac13ae726e8f8d0cd56231e97d49d7b7'
redis_image='redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe'

say() { printf '%s\n' "$*"; }
fail() { say "$*" >&2; exit 1; }
[[ "$port" =~ ^[0-9]{4,5}$ ]] && (( port >= 1024 && port <= 65534 )) || fail 'SARA_FOSS_MAIL_FILTER_PORT must be a port from 1024 to 65534.'
command -v docker >/dev/null || fail 'The spam filter runs in Docker, and docker was not found.'

# One GET over bash's own TCP support, so that no extra program is needed.
ping_filter() {
  (exec 3<>"/dev/tcp/127.0.0.1/$port" && printf 'GET /ping HTTP/1.0\r\n\r\n' >&3 && timeout 5 grep -q pong <&3) 2>/dev/null
}

exists() { [[ -n "$(docker ps -aq --filter "name=^/$1\$")" ]]; }

case "${1:-install}" in
  status)
    if ping_filter; then say "The spam filter answers on 127.0.0.1:$port."; exit 0; fi
    exists "$name" && fail "The spam filter is installed but does not answer on 127.0.0.1:$port. Start it with: scripts/foss/start mail-filter"
    fail 'The spam filter is not installed. Install it with: scripts/foss/start mail-filter'
    ;;
  stop)
    for container in "$name" "$name-redis"; do exists "$container" && docker stop "$container" >/dev/null; done
    rm -f "$state/installed"
    say 'The spam filter is stopped, what it has learned is kept. Run scripts/foss/start up: SARA then recognises spam only by a few words.'
    exit 0
    ;;
  install) ;;
  *) fail 'Usage: scripts/foss/start mail-filter [status|stop]' ;;
esac

mkdir -p "$state/local.d" && chmod 0755 "$state/local.d"
# The container reads the configuration as its own user, the password itself stays private.
install -m 0644 "$here"/mail-filter/*.conf "$here"/mail-filter/*.inc "$state/local.d/"
if [[ ! -s "$state/controller.password" ]]; then
  (umask 077; openssl rand -hex 24 > "$state/controller.password")
fi
hash="$(docker run --rm -i --network none --entrypoint sh "$image" -c 'read -r p; exec rspamadm pw -q -p "$p"' < "$state/controller.password" 2>/dev/null)"
[[ "$hash" == \$* ]] || fail 'The password for the spam filter could not be prepared.'
printf 'bind_socket = "0.0.0.0:11334";\npassword = "%s";\nenable_password = "%s";\n' "$hash" "$hash" > "$state/local.d/worker-controller.inc"
chmod 0644 "$state/local.d/worker-controller.inc"

docker network inspect "$name" >/dev/null 2>&1 || docker network create "$name" >/dev/null
if exists "$name-redis"; then
  docker start "$name-redis" >/dev/null
else
  docker run -d --name "$name-redis" --network "$name" --network-alias mail-filter-redis --restart unless-stopped \
    -v "$name-redis:/data" "$redis_image" redis-server --save 300 1 --appendonly yes >/dev/null
fi
# The filter holds no data of its own, so a new container always gets the current configuration.
exists "$name" && docker rm -f "$name" >/dev/null
docker run -d --name "$name" --network "$name" --restart unless-stopped --cap-drop ALL --security-opt no-new-privileges \
  -p "127.0.0.1:$port:11333" -p "127.0.0.1:$((port + 1)):11334" \
  -v "$state/local.d:/etc/rspamd/local.d:ro" -v "$name-state:/var/lib/rspamd" \
  --health-cmd 'bash -c "exec 3<>/dev/tcp/127.0.0.1/11333; printf \"GET /ping HTTP/1.0\r\n\r\n\" >&3; grep -q pong <&3"' \
  --health-interval 30s --health-timeout 5s --health-start-period 30s "$image" >/dev/null

for _ in $(seq 60); do
  if ping_filter; then
    printf '%s\n' "$port" > "$state/installed"
    say "The spam filter runs and answers on 127.0.0.1:$port. Run scripts/foss/start up so that SARA uses it."
    exit 0
  fi
  sleep 1
done
docker logs --tail 15 "$name" >&2 || true
fail 'The spam filter did not answer within 60 seconds. Its last messages are above.'
