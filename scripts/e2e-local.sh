#!/usr/bin/env bash
# Local end-to-end run on a throwaway Vara dev node:
#   build the program -> start `gear --dev` -> start a temporary Postgres (unless DATABASE_URL is set)
#   -> deploy the program (//Alice is the issuer and admin, //Alice//noria-spender the voucher spender)
#   -> start the API (it issues the voucher itself) -> run api/scripts/e2e.ts (checks + load test)
#   -> run api/scripts/e2e-reconnect.ts (cuts the API's node connection through a proxy, checks recovery).
#
# Requirements: Rust toolchain with cargo-sails' targets, Node 22, `gear` node binary (v2.1.1 or newer,
# same runtime as Vara mainnet), and Postgres client/server tools (initdb, pg_ctl) when DATABASE_URL is unset.
#
# Options (environment): GEAR_BIN, RPC_PORT (9944), API_PORT (8080), PG_PORT (55432), DATABASE_URL,
#   STEADY_EVENTS (10), LOAD_EVENTS (1000), LOAD_CONCURRENCY (50), MAX_INFLIGHT (128), E2E_WORK_DIR (temp dir),
#   CONSOLE_SMOKE=1 to also run the web console browser smoke test (api/scripts/console-smoke.ts; needs Chromium:
#   `npx playwright-core install chromium` in api/, or CHROME_PATH), SMOKE_SCREENSHOTS (default $E2E_WORK_DIR/console).
#   PROXY_PORT (RPC_PORT+6) and PROXY_CONTROL_PORT (RPC_PORT+7) for the outage proxy,
#   RECONNECT_CHECK (1; 0 skips it), OUTAGE_SECONDS (45), OUTAGE_MODES (refuse,blackhole).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${E2E_WORK_DIR:-$(mktemp -d -t noria-vara-attest-e2e.XXXXXX)}"
mkdir -p "$WORK"
GEAR_BIN="${GEAR_BIN:-gear}"
RPC_PORT="${RPC_PORT:-9944}"
API_PORT="${API_PORT:-8080}"
PG_PORT="${PG_PORT:-55432}"
PROXY_PORT="${PROXY_PORT:-$((RPC_PORT + 6))}"
PROXY_CONTROL_PORT="${PROXY_CONTROL_PORT:-$((RPC_PORT + 7))}"
API_TOKEN="e2e-local-token-0123456789abcdef"
PIDS=()
PG_STARTED=""

cleanup() {
  for pid in "${PIDS[@]:-}"; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  done
  if [ -n "$PG_STARTED" ]; then pg_ctl -D "$WORK/pg" stop -m fast >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

wait_for() { # <label> <seconds> <command...>
  local label="$1" seconds="$2"
  shift 2
  for _ in $(seq 1 "$seconds"); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "timed out waiting for $label" >&2
  return 1
}

# True once the node answers RPC and has produced block #2 (gas estimation needs a block author).
node_ready() {
  curl -sf -H 'Content-Type: application/json' \
    -d '{"id":1,"jsonrpc":"2.0","method":"chain_getHeader","params":[]}' "http://127.0.0.1:$RPC_PORT" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.exit(parseInt(JSON.parse(s).result.number,16)>=2?0:1))'
}

echo "== work dir: $WORK"

echo "== building the program"
(cd "$ROOT/program" && cargo build --release)
WASM="$ROOT/program/target/wasm32-gear/release/noria_attest.opt.wasm"
if ! diff -q "$ROOT/program/target/wasm32-gear/release/noria_attest.idl" "$ROOT/api/idl/noria_attest.idl"; then
  echo "api/idl/noria_attest.idl is out of date; copy the freshly built IDL into api/idl/" >&2
  exit 1
fi

echo "== starting the Vara dev node ($("$GEAR_BIN" --version))"
"$GEAR_BIN" --dev --tmp --rpc-port "$RPC_PORT" --port $((RPC_PORT + 1000)) --no-prometheus --no-telemetry \
  >"$WORK/gear.log" 2>&1 &
PIDS+=("$!")
wait_for "the Vara node" 90 node_ready
RPC="ws://127.0.0.1:$RPC_PORT"

if [ -z "${DATABASE_URL:-}" ]; then
  echo "== starting a temporary Postgres on port $PG_PORT"
  initdb -D "$WORK/pg" -U postgres --auth=trust >/dev/null
  pg_ctl -D "$WORK/pg" -o "-p $PG_PORT -k $WORK -c listen_addresses=127.0.0.1" -l "$WORK/pg.log" start >/dev/null
  PG_STARTED=1
  wait_for "Postgres" 30 pg_isready -h 127.0.0.1 -p "$PG_PORT"
  createdb -h 127.0.0.1 -p "$PG_PORT" -U postgres attest
  DATABASE_URL="postgres://postgres@127.0.0.1:$PG_PORT/attest"
fi

if [ ! -d "$ROOT/api/node_modules" ]; then
  echo "== installing API dependencies"
  (cd "$ROOT/api" && npm ci --no-audit --no-fund)
fi

export VARA_NETWORK=local VARA_RPC_URL="$RPC" ISSUER_SEED="//Alice" SPENDER_SEED="//Alice//noria-spender"

echo "== deploying the program"
(cd "$ROOT/api" && node --import tsx scripts/admin.ts deploy --wasm "$WASM" --out "$WORK/deploy.json")
PROGRAM_ID="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).program_id)' "$WORK/deploy.json")"
(cd "$ROOT/api" && VARA_PROGRAM_ID="$PROGRAM_ID" node --import tsx scripts/admin.ts info)
(cd "$ROOT/api" && node --import tsx scripts/admin.ts balance)

echo "== starting the outage proxy (API -> 127.0.0.1:$PROXY_PORT -> node :$RPC_PORT)"
(cd "$ROOT/api" && PROXY_PORT="$PROXY_PORT" TARGET_PORT="$RPC_PORT" CONTROL_PORT="$PROXY_CONTROL_PORT" \
  exec node --import tsx scripts/rpc-proxy.ts) >"$WORK/proxy.log" 2>&1 &
PIDS+=("$!")
wait_for "the outage proxy" 30 curl -sf "http://127.0.0.1:$PROXY_CONTROL_PORT/mode"

echo "== starting the API on port $API_PORT"
export DATABASE_URL API_TOKENS="$API_TOKEN" VARA_PROGRAM_ID="$PROGRAM_ID" \
  EMPLOYEE_ID_HASH_SECRET="e2e-local-secret-0123456789abcdef" PORT="$API_PORT" HOST=127.0.0.1 \
  GAS_PAYMENT_MODE="${GAS_PAYMENT_MODE:-voucher}" MAX_INFLIGHT="${MAX_INFLIGHT:-128}" \
  RATE_LIMIT_WRITES_PER_MINUTE=100000 RATE_LIMIT_READS_PER_MINUTE=100000
(cd "$ROOT/api" && VARA_RPC_URL="ws://127.0.0.1:$PROXY_PORT" exec node --import tsx src/index.ts) >"$WORK/api.log" 2>&1 &
PIDS+=("$!")
# /health answers before the bridge has its Vara connection; the checks need the chain.
wait_for "the API" 90 sh -c "curl -sf -H 'Authorization: Bearer $API_TOKEN' 'http://127.0.0.1:$API_PORT/v1/status' | grep -q '\"connected\":true'"

echo "== running end-to-end checks"
(cd "$ROOT/api" && API_URL="http://127.0.0.1:$API_PORT" API_TOKEN="$API_TOKEN" \
  STEADY_EVENTS="${STEADY_EVENTS:-10}" LOAD_EVENTS="${LOAD_EVENTS:-1000}" LOAD_CONCURRENCY="${LOAD_CONCURRENCY:-50}" \
  E2E_REPORT="$WORK/e2e-report.json" node --import tsx scripts/e2e.ts) | tee "$WORK/e2e.log"

if [ "${CONSOLE_SMOKE:-0}" = "1" ]; then
  echo "== browser smoke test of the web console"
  (cd "$ROOT/api" && API_URL="http://127.0.0.1:$API_PORT" API_TOKEN="$API_TOKEN" \
    SMOKE_SCREENSHOTS="${SMOKE_SCREENSHOTS:-$WORK/console}" node --import tsx scripts/console-smoke.ts) |
    tee "$WORK/console-smoke.log"
fi

if [ "${RECONNECT_CHECK:-1}" != "0" ]; then
  echo "== reconnect check (outages of ${OUTAGE_SECONDS:-45}s: ${OUTAGE_MODES:-refuse,blackhole})"
  (cd "$ROOT/api" && API_URL="http://127.0.0.1:$API_PORT" API_TOKEN="$API_TOKEN" \
    PROXY_CONTROL_URL="http://127.0.0.1:$PROXY_CONTROL_PORT" E2E_REPORT="$WORK/reconnect-report.json" \
    node --import tsx scripts/e2e-reconnect.ts) | tee "$WORK/reconnect.log"
fi

echo "== report: $WORK/e2e-report.json, $WORK/reconnect-report.json (logs: $WORK/api.log, $WORK/gear.log, $WORK/proxy.log)"
