#!/usr/bin/env bash
# One real start of Core (src/index.ts, the full server.ts) on an isolated database, with the setup
# and import commands run twice before it and the read routes of /api/work called through HTTP.
#   pnpm test-db run --mode schema-v1 -- bash apps/core/src/tests/work/boot-check.sh <empty dir> <redis url> [port]
set -Eeuo pipefail
OUT="$1"; export REDIS_URL="$2"; export PORT="${3:-3977}" HOST=127.0.0.1
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
[[ "$SARA_TEST_DATABASE_IDENTITY" == sara-local-postgres-test-v1 ]]
export DATABASE_URL="$SARA_TEST_ADMIN_DATABASE_URL?options=-c%20role%3Dsara_app"
export SARA_RUNTIME_ENVIRONMENT=dev NODE_ENV=development SUPABASE_JWT_ISSUER=http://127.0.0.1/auth/v1 SUPABASE_URL=http://127.0.0.1:1
export SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE=true API_KEY_ENCRYPTION_KEY="$(openssl rand -hex 32)" ENCRYPTION_KEY="$(openssl rand -hex 32)"
unset SARA_INTEGRATION_TESTS SARA_UNIT_TESTS
pnpm exec tsx src/tests/work/boot-seed.ts "$OUT"
[[ -z "${IMPORT_FILE:-}" ]] || cp "$IMPORT_FILE" "$OUT/import.json" # a real file instead of the made-up one
tenant="$(node -p "require('$OUT/people.json')[0].tenantId")"
for run in 1 2; do
  echo "== setup, run $run"; pnpm exec tsx src/scripts/work-setup.ts --tenant "$tenant"
  echo "== import, run $run"; pnpm exec tsx src/scripts/work-orders-import.ts --tenant "$tenant" "$OUT/import.json"
done
pnpm exec tsx src/index.ts > "$OUT/core.log" 2>&1 &
core=$!
trap 'kill $core 2>/dev/null || true' EXIT
# /health says 503 here, because there is no Supabase; an answer is enough to know that it listens.
for _ in $(seq 1 200); do curl -sS -o /dev/null "http://127.0.0.1:$PORT/health" 2>/dev/null && break; kill -0 $core || { tail -40 "$OUT/core.log"; exit 1; }; sleep 1; done
echo "== Core is up: $(curl -sS "http://127.0.0.1:$PORT/health" | cut -c1-400)"
OUT="$OUT" node --input-type=module -e '
import { readFileSync } from "node:fs"
const [own, foreign] = JSON.parse(readFileSync(process.env.OUT + "/people.json"))
const base = "http://127.0.0.1:" + process.env.PORT
const get = async (path, who) => { const t = performance.now()
  const r = await fetch(base + path, { headers: who ? { authorization: "Bearer " + who.token, "x-sara-tenant-id": who.tenantId } : {} })
  const body = await r.text(); return { status: r.status, ms: performance.now() - t, size: body.length, body: body && JSON.parse(body) } }
const [project] = (await get("/api/work/order-projects", own)).body.items
const p = "/api/work/projects/" + project.id
const orders = (await get(p + "/orders", own)).body, topics = (await get(p + "/topics", own)).body
const busiest = topics.items.filter((n) => n.isMainPlace).sort((a, b) => b.counts.inbox - a.counts.inbox)[0]
console.log(JSON.stringify({ project: project.prefix, orders: orders.total, places: topics.items.length }))
for (const path of ["/api/work/projects", "/api/work/order-projects", p + "/overview", p + "/topics", p + "/orders?state=inbox", p + "/orders?topic=" + busiest.id + "&below=1",
  p + "/milestones", "/api/work/topics/" + busiest.id, "/api/work/topics/" + busiest.id + "/stand", "/api/work/orders/" + orders.items[0].id]) {
  const times = []; let last
  for (let i = 0; i < 12; i += 1) { last = await get(path, own); times.push(last.ms) }
  times.sort((a, b) => a - b)
  const [none, other] = [await get(path), await get(path, foreign)]
  console.log([last.status, "median " + times[6].toFixed(0) + " ms", "slowest " + times[11].toFixed(0) + " ms", (last.size / 1024).toFixed(0) + " KB",
    "no login " + none.status, "other tenant " + other.status, path.replaceAll(/[0-9a-f-]{36}/g, ":id")].join(" | "))
}'
