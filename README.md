# noria-vara-attest

An HTTP bridge that anchors HR time events (clock-ins, breaks, clock-outs) from the NorIA ERP on the
[Vara Network](https://vara.network/). NorIA posts each event to the bridge. The bridge hashes it,
records the hash in a small Gear program on Vara, and answers with chain references (block, extrinsic,
Subscan link) that anyone can check later. One project-funded wallet pays all gas through a Vara gas
voucher. Employees and NorIA never hold VARA or keys.

It implements the "HR attendance blockchain bridge, Vara integration spec" (called "the spec" below).
Everything you need to run it on Vara mainnet is in this repository: the program, the bridge, the
deploy and wallet commands, and this guide. You bring a funded wallet, an RPC endpoint (the public one
works), a Postgres database and a host.

| Part | What it is |
|---|---|
| `program/` | The on-chain program (Rust, [Sails](https://github.com/gear-tech/sails), tested with gtest). Append-only. |
| `api/` | The bridge service (TypeScript, Node 22, Hono, sails-js, @gear-js/api, Postgres), plus `npm run admin` for wallets and deployment. |
| `scripts/e2e-local.sh` | One command that runs everything against a throwaway local Vara node. |

**What has been verified.** On Vara mainnet (2026-12-02): a deploy with a 40 VARA issuer and the
smoke-test budget below, and 21 events through the bridge, all `finalized`. Those runs checked the spec
example's hash, idempotent resends, `409`, list filters, `/verify`, a crash and restart, and the cost
(0.2412 VARA per event). On a local Vara node (`gear` v2.1.1, the same runtime version as mainnet): the
full end-to-end suite, a 1000-event load test, and a drill in which the issuer ran out of VARA and was
refilled. Not run yet: testnet, and the Docker image or compose file (there was no Docker on the build
machine).

## Contents

1. [How it works](#how-it-works)
2. [Requirements](#requirements)
3. [Quick start on a local dev node](#quick-start-on-a-local-dev-node)
4. [Run it on Vara mainnet or testnet](#run-it-on-vara-mainnet-or-testnet)
5. [Configuration reference](#configuration-reference)
6. [Costs](#costs)
7. [Monitoring](#monitoring)
8. [Runbook: VARA running out](#runbook-vara-running-out)
9. [NorIA integration](#noria-integration)
10. [API reference](#api-reference)
11. [Hashing](#hashing)
12. [The Vara program](#the-vara-program)
13. [Reliability](#reliability)
14. [Security](#security)
15. [Troubleshooting](#troubleshooting)
16. [Tests and measured results](#tests-and-measured-results)
17. [Repository layout](#repository-layout)
18. [Choices where the spec is open](#choices-where-the-spec-is-open)

## How it works

```
 NorIA ERP                      Bridge API (api/)                          Vara network
 ---------                      -----------------                          ------------
 POST /v1/saveevent --Bearer--> 1. validate the body, reject biometric fields
                                2. payload_hash = SHA-256(RFC 8785 canonical JSON)
                                3. store in Postgres (idempotency_key is unique)
                                4. dispatcher (one nonce queue per signer)
                                   spender signs RecordTimeEvent,
                                   sent with gearVoucher.call ---------->  gas voucher pays fee + gas
                                                                              |
                                                                              v
                                                                           NoriaAttest program
                                                                           stores the hash, emits
                                5. read the reply, wait for finality <---  TimeEventRecorded
                <--200/202----  6. answer: block, extrinsic, Subscan link

 GET /v1/events, /v1/events/{id}   -> Postgres index (filters, paging)
 GET /v1/events/{id}/verify        -> Sails query GetRecord at the finalized block -> program state

 Funding manager: the issuer wallet (funded by the project) issues the spender's voucher,
 tops it up, prolongs it, and reports balances on GET /v1/status.
```

Two accounts, both configured only through the environment:

- **Issuer** (`ISSUER_SEED`): the wallet the project funds with VARA. It deploys the program, is its
  admin, and pays for everything by funding the voucher.
- **Spender** (`SPENDER_SEED`): a service account with no VARA. It signs each `RecordTimeEvent`
  message and is the program's registered writer. The voucher, which only works for this program,
  pays its fees and gas.

What goes on chain for each event is only: the idempotency key, the payload hash, the event time, a
keyed hash of the employee id, and a small event type code. Names, employee numbers, devices and the
rest of the payload stay in NorIA and in the bridge's Postgres index.

Writes are idempotent at three levels. NorIA sends an `idempotency_key`. The bridge's database has a
unique index on it. The program itself refuses a second hash for the same key. Sending the same event
twice always gives the same `event_id` and writes the chain once.

`POST /v1/saveevent` waits up to `SAVE_WAIT_TIMEOUT_MS` (30 s) for the event to be included and
finalized, then answers `200` with `finalized` (or `confirmed` if finality is still pending). If the time
runs out first it answers `202 pending` with a `poll_url`, and a background worker keeps going with
retries and backoff. A caller can ask for the `202` straight away with the header
`Prefer: respond-async`.

## Requirements

| Tool | Needed for | Notes |
|---|---|---|
| Rust via `rustup` | building the program | `program/rust-toolchain.toml` pins stable and the `wasm32v1-none` target; rustup installs them on first build. |
| [Binaryen](https://github.com/WebAssembly/binaryen) `wasm-opt` on `PATH` | building the program | `brew install binaryen` or a release from GitHub. |
| Node.js 22 and npm | the bridge and `npm run admin` | |
| PostgreSQL 14 or newer | the bridge's index | Any managed or local Postgres. Migrations run when the bridge starts. |
| Vara node `gear` v2.1.1 or newer | local runs only | From [get.gear.rs](https://get.gear.rs) (for example `gear-v2.1.1-aarch64-apple-darwin.tar.xz`), or the `ghcr.io/gear-tech/node:v2.1.1` image. |
| Docker (optional) | running the bridge as a container | Untested so far, see above. |

## Quick start on a local dev node

### One command

```sh
GEAR_BIN=/path/to/gear scripts/e2e-local.sh
```

The script builds the program, starts `gear --dev` with a temporary chain, starts a temporary Postgres
(needs `initdb` and `pg_ctl` on `PATH`; or set `DATABASE_URL` to use yours), deploys the program with
`//Alice` as issuer and admin, starts the API, and runs `api/scripts/e2e.ts`. That script checks the
whole API (the spec section 10 example, idempotency, 409, 400, 401, list, get and verify), sends 10
events one at a time the way NorIA would, and then sends 1000 events at once to measure throughput and
cost. `LOAD_EVENTS=0` skips the load test. The report goes to `e2e-report.json` in the work directory
the script prints. Other options are listed at the top of the script.

The API reaches the node through a small proxy (`api/scripts/rpc-proxy.ts`). After the checks above,
`api/scripts/e2e-reconnect.ts` uses it to cut the connection twice (refused connections, then a
silent link) and checks that the bridge recovers without a restart (see
[Reliability](#reliability)); its report is `reconnect-report.json`. Set `RECONNECT_CHECK=0` to skip
it.

### Step by step

Run from the repository root:

```sh
# 1. Build (and test) the program
cargo test --release --manifest-path program/Cargo.toml --workspace
# -> program/target/wasm32-gear/release/noria_attest.opt.wasm

# 2. Start a local Vara node (leave it running; wait a few seconds for the first blocks)
gear --dev --tmp --rpc-port 9944 &

# 3. Start Postgres with an "attest" database: either
docker compose up -d postgres
#    or, with a local Postgres:   createdb attest   (and adjust DATABASE_URL below)

# 4. Install the bridge and deploy the program (//Alice is a dev-only account)
cd api
npm ci
export VARA_NETWORK=local VARA_RPC_URL=ws://127.0.0.1:9944
export ISSUER_SEED=//Alice SPENDER_SEED=//Alice//noria-spender
npm run admin -- deploy
# -> { "program_id": "0x...", "cost_vara": "3.01...", ... }

# 5. Configure and start the API
export VARA_PROGRAM_ID=0x...        # the program_id printed above
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/attest
export API_TOKENS=local-dev-token-0123456789
export EMPLOYEE_ID_HASH_SECRET=local-dev-secret-change-me-0123456789
npm run dev                         # issues the voucher on start, listens on :8080

# 6. In a second shell, from the repository root: send the spec example
curl -s localhost:8080/v1/saveevent -H 'Authorization: Bearer local-dev-token-0123456789' \
  -H 'Content-Type: application/json' -d @docs/example-event.json
```

The answer is `200 finalized` after about 12 seconds, with `payload_hash`
`355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e`. On a local node `explorer_url` is a
Polkadot.js Apps link to the block.

`docker compose --profile node up -d` starts Postgres, the API and a local Vara dev node together (the
API reads `.env`, so `cp .env.example .env` first). The program still has to be deployed before the
API can start (step 4, with `VARA_RPC_URL=ws://127.0.0.1:9944`).

## Run it on Vara mainnet or testnet

This is the path for a real network. Every command below runs from `api/` unless it says otherwise.
Testnet works the same way with `VARA_NETWORK=testnet`; its VARA is free from the faucet in
[Gear IDEA](https://idea.gear-tech.io/).

### What you need

| Input | Example | Goes into |
|---|---|---|
| RPC endpoint (`wss://`) | `wss://rpc.vara.network` (the mainnet default) or your provider's URL | `VARA_RPC_URL` (leave empty for the default) |
| Issuer wallet mnemonic | 12 or 24 words, created in step 2 | `ISSUER_SEED`, **secret** |
| Spender wallet mnemonic | 12 words, created in step 2 | `SPENDER_SEED`, **secret** |
| VARA for the issuer | 40 VARA for a smoke test, see [Choose a budget](#choose-a-budget) | sent to the issuer address |
| Bearer token for NorIA | `openssl rand -hex 32` | `API_TOKENS`, **secret** |
| Employee hash key | `openssl rand -hex 32` | `EMPLOYEE_ID_HASH_SECRET`, **secret** |
| Postgres database | `postgres://user:pass@db-host:5432/attest` | `DATABASE_URL`, **secret** |
| A host with HTTPS | reverse proxy or the platform's TLS in front of port 8080 | |

Seeds and secrets live only in environment variables: a `.env` file on the server (ignored by git) or
the hosting platform's secret store. Never commit them, and never paste them into tickets or chat.

`ISSUER_SEED` and `SPENDER_SEED` take a mnemonic or a secret URI. A wallet that lives in an encrypted
keystore (for example a `vara-wallet` account, a name plus a passphrase) cannot be used directly:
export its mnemonic, or create new accounts with `npm run admin -- new-account`.

### Choose a budget

The chain keeps an **existential deposit of 1 VARA** in every account: in the issuer and in the voucher.
That VARA cannot pay for gas, so the budget settings leave room for it. The bridge never spends the
issuer below `ISSUER_RESERVE_VARA` (and never below 1.5 VARA), and stops sending when the voucher holds
less than 1 VARA plus one message. Each message in flight is budgeted at what the chain holds for it:
a 0.2 VARA fee allowance plus its gas limit at the chain's value per gas, and never less than 0.5 VARA.
A first attempt on a small log comes to 0.5 VARA; a retry with an 8x gas limit to about 0.95 VARA.

| | Smoke test (issuer funded with 40 VARA) | Production (about 1000 events a day) |
|---|---|---|
| `VOUCHER_TARGET_BALANCE_VARA` | `12` | `300` (default) |
| `VOUCHER_MIN_BALANCE_VARA` | `4` | `100` (default) |
| `ISSUER_RESERVE_VARA` | `11` | `10` (default) |
| Deploy the program (once) | 3.0107 VARA (measured on mainnet) | 3.0107 VARA |
| Issue the voucher (once) | 0.063 VARA in fees (measured on mainnet); each top-up about the same | same |
| Stays behind, not spendable | 11 VARA in the issuer, 1 to 1.5 VARA in the voucher | 10 VARA in the issuer, 1 VARA in the voucher |
| Events covered | **about 100** (24.9 VARA usable at 0.2412 VARA per event on mainnet; a local rehearsal of this profile recorded exactly 100) | 241 to 330 VARA per 1000 events, see [Costs](#costs) |
| Fund the issuer with | 40 VARA | at least 313 VARA plus the days of traffic you want covered, for example about 10,000 VARA for 30 days |

This smoke profile is the one the mainnet test ran with. The deploy leaves about 37 VARA; the bridge
issues a 12 VARA voucher, leaving about 24.9 VARA in the issuer. When the voucher drops below 4 VARA it
is topped back up to 12 from what the issuer holds above its 11 VARA reserve. When neither can pay one
more message, `/v1/status` shows `exhausted: true` and new events get `503 voucher_exhausted` until you
send more VARA (see the [runbook](#runbook-vara-running-out)). The 11 VARA reserve is deliberately
generous; it is not lost, it stays in the issuer.

Rules for other budgets: `VOUCHER_TARGET_BALANCE_VARA` at most the wallet minus the deploy (3.1) minus
`ISSUER_RESERVE_VARA` minus about 0.1 for fees; `VOUCHER_MIN_BALANCE_VARA` above 1.5 and below the
target; `ISSUER_RESERVE_VARA` of at least 1.5. A tighter setting spends more of the same 40 VARA: a
local drill with target `30`, minimum `5` and reserve `2` recorded 135 events before it stopped.

To move from the smoke test to production, send more VARA to the issuer, change the three values above,
and restart the bridge. The program and the voucher stay the same.

With the default production values and only 40 VARA, the bridge cannot issue the 300 VARA voucher:
it starts, reports `exhausted: true` with the reason in `last_error`, and answers `503` until the issuer
is funded or the smoke values are set.

### Step 1: build the program and install the bridge

From the repository root:

```sh
cargo build --release --manifest-path program/Cargo.toml
# -> program/target/wasm32-gear/release/noria_attest.opt.wasm
cd api && npm ci
```

### Step 2: create the two wallets

```sh
npm run admin -- new-account     # the issuer
npm run admin -- new-account     # the spender
```

Each prints a `mnemonic` and a Vara `address` (starting with `kG`). Store both mnemonics in your secret
manager right away; they are shown only once. Any Vara or Substrate wallet works too (SubWallet, Talisman,
the Polkadot.js extension, `subkey generate`); the bridge accepts any mnemonic or secret URI. The same
account also has a generic Substrate address starting with `5`; both formats name the same account.

Put the secrets in a `.env` file in the repository root (it is in `.gitignore`), starting from the
example:

```sh
cp ../.env.example ../.env
```

Edit `../.env`. Quote the mnemonics, since they contain spaces:

```sh
VARA_NETWORK=mainnet
VARA_RPC_URL=                      # empty: wss://rpc.vara.network. Or your provider's wss:// URL.
ISSUER_SEED="word1 word2 ... word12"
SPENDER_SEED="word1 word2 ... word12"
VOUCHER_TARGET_BALANCE_VARA=12     # smoke profile; see "Choose a budget"
VOUCHER_MIN_BALANCE_VARA=4
ISSUER_RESERVE_VARA=11
API_TOKENS=replace-with-the-output-of-openssl-rand-hex-32
EMPLOYEE_ID_HASH_SECRET=replace-with-another-openssl-rand-hex-32
DATABASE_URL=postgres://user:pass@db-host:5432/attest
```

Always put the user name in `DATABASE_URL`. Without one, the Postgres client falls back to `$USER`,
which service managers such as systemd and launchd may not set.

Load it into the shell for the next steps:

```sh
set -a; . ../.env; set +a
```

### Step 3: fund the issuer

Send VARA to the **issuer** address from an exchange or a wallet. Do not fund the spender: it needs
0 VARA, on mainnet too, because the voucher pays for all of its messages. Then check:

```sh
npm run admin -- balance
```

```json
{
  "network": "mainnet",
  "rpc_url": "wss://rpc.vara.network",
  "runtime": "vara 20101",
  "current_block": 12345678,
  "existential_deposit_vara": "1",
  "accounts": [
    { "role": "issuer", "address": "kG...", "free_vara": "40" },
    { "role": "spender", "address": "kG...", "free_vara": "0" }
  ],
  "vouchers": []
}
```

`vouchers` lists the spender's vouchers for `VARA_PROGRAM_ID` once the program exists and the bridge has
issued one. `npm run admin -- balance <address>...` checks any addresses without needing a seed.

### Step 4: deploy the program

```sh
npm run admin -- deploy
```

```json
{
  "program_id": "0x3b76...a73a",
  "block_hash": "0x85c6...980e",
  "admin": "kG... (the issuer)",
  "writers": ["kG... (the spender)"],
  "network": "mainnet",
  "cost_vara": "3.0107088532"
}
```

The issuer becomes the program admin and the spender its only writer. Keep the output. Put the
`program_id` into `.env` as `VARA_PROGRAM_ID`, reload it (`set -a; . ../.env; set +a`), and check:

```sh
npm run admin -- info
# -> { "admin": "0x<issuer>", "writers": ["0x<spender>"], "total_records": 0 }
```

Deploy once per network. A second `deploy` creates a second, empty program; the bridge only uses
the one in `VARA_PROGRAM_ID`. `--wasm <path>` deploys another build, `--writer <address>` (repeatable)
sets other writers, `--out <file>` also writes the result to a file.

### Step 5: run the bridge

Pick one of the three ways. Each reads the same variables.

**Node directly** (from `api/`, with `.env` loaded):

```sh
npm run build
npm start                 # node dist/src/index.js; use a process manager (systemd, pm2) to keep it up
```

**Docker** (from the repository root; untested so far):

```sh
docker build -t noria-vara-attest-api api
set -a; . ./.env; set +a
docker run -d --name noria-vara-attest --restart unless-stopped -p 8080:8080 \
  -e PORT -e API_TOKENS -e DATABASE_URL -e VARA_NETWORK -e VARA_RPC_URL -e VARA_PROGRAM_ID \
  -e GAS_PAYMENT_MODE -e ISSUER_SEED -e SPENDER_SEED -e EMPLOYEE_ID_HASH_SECRET \
  -e VOUCHER_TARGET_BALANCE_VARA -e VOUCHER_MIN_BALANCE_VARA -e ISSUER_RESERVE_VARA \
  noria-vara-attest-api
```

`-e NAME` without a value passes the variable from your shell, so the quoted mnemonics arrive intact
(`docker run --env-file` would keep the quotes as part of the value). `DATABASE_URL` must be reachable
from inside the container. The image runs as a non-root user and has a health check on `/health`. The
admin commands are in the image too: `docker run --rm -e VARA_NETWORK -e VARA_RPC_URL -e ISSUER_SEED
-e SPENDER_SEED noria-vara-attest-api node dist/scripts/admin.js balance`.

**docker compose** (from the repository root; untested so far): `docker compose up -d --build` runs
Postgres and the bridge, reading `.env` (compose removes the quotes around values). The compose file
sets `DATABASE_URL` to its own Postgres. That database uses the password `postgres` and only listens on
`127.0.0.1`; use a managed database for production.

On start the bridge connects, checks that the program exists and that the spender is a writer, issues
the voucher (or finds the one it issued before), and listens on port 8080. Its log shows
`voucher issued` and `listening`.

### Step 6: send a first real event and check it

Use `docs/smoke-event.json`. It is a fake punch with a key NorIA never uses, so it cannot block a real
time entry later. (The program keeps every key forever, so do not send the spec example
`docs/example-event.json` to mainnet: it would reserve `noria:hr:time_entry:99102:v1`.)

```sh
curl -s https://<your-bridge-host>/v1/saveevent \
  -H "Authorization: Bearer $API_TOKENS" -H 'Content-Type: application/json' \
  -d @../docs/smoke-event.json
```

Expect `"status": "finalized"` after 11 to 18 seconds (16 s median on mainnet), `payload_hash`
`14b00d340e3e6dd98ea940a87efb7696a3ce1cec23ffaedcca9e1244dc2267c5`, and
`chain.explorer_url` like `https://vara.subscan.io/extrinsic/0x...`. Open the link in a browser: Subscan
shows the `gearVoucher.call` extrinsic signed by the spender (it can take a minute to be indexed). Then:

```sh
curl -s https://<your-bridge-host>/v1/events/<event_id>/verify -H "Authorization: Bearer $API_TOKENS"
# -> "valid": true, all six checks true
curl -s https://<your-bridge-host>/v1/status -H "Authorization: Bearer $API_TOKENS"
# -> funding.voucher_balance_vara a little under 12, exhausted: false
```

To send another smoke event, change `idempotency_key` (for example `...:smoke-test:2:v1`).

### Step 7: hand it to NorIA

Give NorIA the base URL and one token from `API_TOKENS` (spec section 2:
`NORIA_HR_BLOCKCHAIN_API_URL` and `NORIA_HR_BLOCKCHAIN_API_KEY`), set up [monitoring](#monitoring), and
read [NorIA integration](#noria-integration).

## Configuration reference

All settings come from environment variables. The bridge never writes them to disk or to its logs.
`.env.example` has a starting point.

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `API_TOKENS` | required | yes | Comma-separated bearer tokens, at least 16 characters each. One per client (NorIA). Add a new token before removing an old one to rotate. |
| `DATABASE_URL` | required | yes | Postgres connection string, with an explicit user (`postgres://user:pass@host:5432/db`). Migrations run on start. |
| `VARA_PROGRAM_ID` | required | no | The deployed program id (`0x` + 64 hex). |
| `ISSUER_SEED` | required | yes | Mnemonic or secret URI (not a keystore name) of the project-funded wallet. Admin of the program; pays for the voucher (voucher mode) or for every message (direct mode). |
| `SPENDER_SEED` | required in voucher mode | yes | Mnemonic or secret URI of the service account that signs messages and spends the voucher. Needs 0 VARA. Must be a writer of the program. |
| `EMPLOYEE_ID_HASH_SECRET` | required | yes | At least 32 characters. Key for `employee_id_hash`. Keep it stable: changing it changes every later hash. |
| `VARA_NETWORK` | `local` | no | `local`, `testnet` or `mainnet`. Picks the default RPC and explorer. |
| `VARA_RPC_URL` | per network | no | `ws://127.0.0.1:9944`, `wss://testnet.vara.network`, `wss://rpc.vara.network`. Set it to use your own provider. |
| `EXPLORER_URL_TEMPLATE` | per network | no | Template for `explorer_url` with `{extrinsic_hash}`, `{block_hash}`, `{block_number}`. Mainnet: `https://vara.subscan.io/extrinsic/{extrinsic_hash}`; testnet: `https://vara-testnet.subscan.io/extrinsic/{extrinsic_hash}`; local: Polkadot.js Apps for the block. `none` gives `null`. |
| `GAS_PAYMENT_MODE` | `voucher` | no | `voucher` or `direct`. See [How it works](#how-it-works) and the [runbook](#runbook-vara-running-out). |
| `VOUCHER_TARGET_BALANCE_VARA` | `300` | no | Balance a new or topped-up voucher gets. See [Choose a budget](#choose-a-budget). |
| `VOUCHER_MIN_BALANCE_VARA` | `100` | no | Top up when the voucher drops below this. Must be lower than the target. |
| `VOUCHER_DURATION_BLOCKS` | `403200` | no | Voucher lifetime (about 14 days at 3 s blocks). |
| `VOUCHER_RENEW_BEFORE_BLOCKS` | `28800` | no | Prolong when fewer blocks than this are left (about 1 day). |
| `ISSUER_RESERVE_VARA` | `10` | no | VARA the issuer always keeps. The bridge keeps at least the existential deposit plus the 0.5 VARA minimum message budget (1.5 VARA on Vara) even if this is lower. |
| `SAVE_WAIT_TIMEOUT_MS` | `30000` | no | How long `POST /v1/saveevent` waits before answering `202`. |
| `MAX_INFLIGHT` | `64` | no | Messages in flight at once. |
| `MAX_ATTEMPTS` | `30` | no | Attempts per event before it is marked failed. |
| `RETRY_BASE_MS` / `RETRY_MAX_MS` | `2000` / `300000` | no | Exponential backoff between attempts (with jitter). |
| `RATE_LIMIT_WRITES_PER_MINUTE` | `300` | no | Writes per tenant (`tenant_id`) per minute. |
| `RATE_LIMIT_READS_PER_MINUTE` | `1200` | no | Reads per token per minute. |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | no | HTTP listener. |

`npm run admin` reads `VARA_NETWORK`, `VARA_RPC_URL`, `ISSUER_SEED`, `SPENDER_SEED` and
`VARA_PROGRAM_ID`; the other variables only matter to the bridge. Invalid values stop the bridge at
start with `invalid configuration` and the reason.

## Costs

Every event is one `RecordTimeEvent` message: a transaction fee plus the gas the program uses.

**Measured on Vara mainnet** (2026-12-02, 21 events, from on-chain balance changes): **0.2412 VARA per
event** on average (0.2403 to 0.2426), program deploy 3.0107 VARA, voucher issue 0.063 VARA in fees.
That matches the local dev node (0.2408), whose runtime version is the one mainnet runs (spec 20101):
the fee for one voucher message is 0.1474 VARA on both, gas costs 10^-10 VARA per unit on both
(`valuePerGas` 100), and the fee multiplier on mainnet was 1.0 (no congestion surcharge).

The program's gas grows a little with the size of its log. That part is measured with gtest
([below](#gas-per-event-as-the-log-grows)), not yet on mainnet:

| Part | VARA per event |
|---|---|
| Transaction fee (the same for every event) | 0.147 |
| Gas, empty log | 0.094 |
| Gas, once the log holds 10,000 or more records | about 0.16 to 0.18 |
| **Total, first days** | **about 0.24 (0.2412 measured on mainnet)** |
| **Total, from then on** | **about 0.31 to 0.33** |

At about 1000 events a day:

| Period | VARA |
|---|---|
| Per day | about 241 at first, about 310 to 330 once the log holds more than 10,000 records (about 10 days in) |
| Per 30 days | about 7,240 at first, up to about 10,000 |
| Per year | about **115,000**, plus 3 VARA once to deploy |

- The voucher balance (`VOUCHER_TARGET_BALANCE_VARA`) and the issuer reserve are not spent: they are
  floats. The voucher's balance returns to the issuer when the voucher expires and the bridge revokes it.
- The gas limit sent with each message is 2 times the node's estimate (4 and 8 times on retries).
  Unused gas is refunded, so the limit does not change the cost.
- The fixed fee is about half of the cost. Recording several events in one message would pay it once;
  that would need a batch call in the program and is not part of the spec, so it is not built.

## Monitoring

- `GET /health` (no token): `200 {"status":"ok"}` when the database is reachable, `503` otherwise. Use it
  for the load balancer or container health check.
- `GET /v1/status` (token): the state to alert on.

| Field | Alert when |
|---|---|
| `accepting_events` | `false`: new events are refused with `503`. |
| `funding.exhausted` | `true`: no VARA left to pay gas. Follow the runbook now. |
| `funding.low_balance` | `true`: the voucher is below `VOUCHER_MIN_BALANCE_VARA` and the issuer cannot top it up. Fund the issuer soon. |
| `funding.issuer_balance_vara` | below a few days of use (see [Costs](#costs)). |
| `chain.connected` | `false`: the Vara node does not answer (see [Reliability](#reliability)). The `funding` values are then the last ones read, and `funding.checked_at` is the time of the last check attempt, not of the last successful read. |
| `funding.last_error` | not `null`: the reason, in words. |
| `queue.failed` | above `0`: events gave up after `MAX_ATTEMPTS`; see the runbook. |
| `queue.queued` | keeps growing: events are waiting for retries (funding, RPC trouble). |
| `best_block`, `finalized_block` | `finalized_block` stops moving: the RPC node or the network has a problem. |

`funding` also shows the issuer and spender addresses, `voucher_id`, `voucher_balance_vara`,
`voucher_expires_at_block` and `issuer_reserve_vara` (what the issuer always keeps). From any machine,
`npm run admin -- balance <issuer address>` shows the balance without any secret, and Subscan shows
the issuer's history at
`https://vara.subscan.io/account/<issuer address>`.

For automated checks, use `/v1/status`, `/v1/events/{id}/verify` or `npm run admin -- balance`, which
read the chain over RPC. Subscan's web pages are fine for people, but its API now refuses requests
without an API key (`403`), so scripts that call Subscan need a Subscan API key.

The bridge logs one JSON object per line to stdout. `gas funding low` (level `warn`) is logged on every
balance check while funding is low or exhausted.

## Runbook: VARA running out

Signs: `/v1/status` shows `funding.low_balance: true` or `funding.exhausted: true`, the logs say
`gas funding low`, and NorIA gets `503 voucher_exhausted`.

1. Check `GET /v1/status`: `funding.issuer` is the issuer address, `issuer_balance_vara` and
   `voucher_balance_vara` the balances, `last_error` the reason.
2. Send VARA to the issuer address (`funding.issuer`). Plan for the [cost per day](#costs) times the
   days you want covered, plus `VOUCHER_TARGET_BALANCE_VARA` and `ISSUER_RESERVE_VARA`.
3. Nothing else is needed. The bridge checks again at least once a minute (and at once on the next
   request or `/v1/status` call), tops up or issues the voucher, and `/v1/status` shows
   `exhausted: false`. Queued events go out at their next retry, at most `RETRY_MAX_MS` (5 minutes)
   plus up to 20% jitter later, so about 6 minutes.
4. NorIA retries its `503`s with the same `idempotency_key`, and each gets its normal answer. A `503`
   without an `event_id` means nothing was stored. With an `event_id` the event is stored and queued.
   Events that ran out of retries (about two hours with the defaults) are marked `failed`; posting them
   again once funding is back revives them.
5. If the voucher was revoked or expired while the bridge was off, the bridge issues a new one by
   itself. If the spender was removed as a writer, run `npm run admin -- add-writer <spender address>`
   with the issuer's seed.
6. Emergency: set `GAS_PAYMENT_MODE=direct` and restart to pay from the issuer directly. The issuer is
   the program admin, which may also write.

This was rehearsed on a local node with a 40 VARA issuer and the smoke profile: after 100 events the
bridge reported `exhausted: true` and answered `503` without storing anything. 10 more VARA sent to the
issuer were picked up within seconds with no restart, the voucher was topped up, and the queued events
went out at their next retry.

## NorIA integration

NorIA calls the bridge with `Authorization: Bearer <token>` (spec section 2). For each punch:

1. Build the spec section 3.1 body. `idempotency_key` is `noria:hr:time_entry:{time_entry_id}:v1`.
   Datetimes in UTC with a `Z` suffix.
2. `POST /v1/saveevent`. Store `event_id`, `payload_hash`, `status` and `chain` on the `TimeEntry`
   (`metadata.blockchain`).
3. Handle the answer:

| HTTP | What NorIA does |
|---|---|
| `200` `finalized` or `confirmed` | Done. `confirmed` becomes `finalized` a few blocks later; read it back with `GET /v1/events/{event_id}` if needed. |
| `202` `pending` | Poll `poll_url` (`GET /v1/events/{event_id}`) until `finalized`. |
| `400 invalid_payload` | Fix the body (`details` lists each problem). Do not retry unchanged. |
| `401` | Wrong token. |
| `409 idempotency_conflict` | This key was already used with a different payload. Do not retry. The original stays the record of truth; a corrected punch needs a new key (for example `...:v2`) and `replaces_time_entry_id`. |
| `429` | Retry after `Retry-After` seconds. |
| `502 chain_submission_failed` | Retry later with the same key and body (`retryable: true`). |
| `503 voucher_exhausted` | Retry later with the same key and body; tell operations. |

Resending the same key with the same body is always safe: it returns the same `event_id`.

4. To show a proof, call `GET /v1/events/{event_id}/verify` (spec section 6.3) and link
   `chain.explorer_url`.
5. To check a hash on NorIA's side, recompute `payload_hash` from the exact body NorIA sent, with the
   algorithm and test vectors in [Hashing](#hashing).

## API reference

Every `/v1` route needs `Authorization: Bearer <token>`. Errors share one shape:

```json
{ "status": "failed", "code": "chain_submission_failed", "message": "...", "retryable": true }
```

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `invalid_payload` | Body does not match the spec. `details` lists each problem. Do not retry. |
| 401 | `unauthorized` | Missing or unknown token. |
| 404 | `not_found` | No such event. |
| 409 | `idempotency_conflict` | The key was already used with a different payload (`payload_hash` is the stored one, `submitted_payload_hash` yours). |
| 429 | `rate_limited` | Too many requests; see `Retry-After`. |
| 502 | `chain_submission_failed` | The chain write has not worked yet. The bridge keeps retrying; posting again is safe. `retryable: false` only if the program refused the event. |
| 503 | `bridge_starting` | The bridge has just started and has no connection to the Vara node yet. Nothing was stored. Retry. |
| 503 | `voucher_exhausted` | No VARA left to pay gas. Alert operations (see the runbook). Without an `event_id` nothing was stored. With one, the event is stored: it is queued and retried, or, if it already ran out of retries, it is revived on the next post once funding is back. Posting again is safe. |

### POST /v1/saveevent

Body: spec section 3.1. Datetimes must be UTC with a `Z` suffix. Unknown extra fields are kept and
are part of the hash. Fields whose names look like biometric data (`fingerprint`, `face_embedding`,
`iris`, ...) are rejected anywhere in the body.

```sh
curl -s http://localhost:8080/v1/saveevent \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d @docs/example-event.json
```

`200` (written and final):

```json
{
  "status": "finalized",
  "network": "vara",
  "event_id": "93662ae6-ea29-4969-89ba-851a48f01918",
  "idempotency_key": "noria:hr:time_entry:99102:v1",
  "payload_hash": "355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e",
  "submitted_at": "2026-12-02T09:22:44.028Z",
  "confirmed_at": "2026-12-02T09:22:45.043Z",
  "finalized_at": "2026-12-02T09:22:57.112Z",
  "chain": {
    "block_number": 112,
    "block_hash": "0xdf7f287f7457f625c61b4130b431f296ce3f604ac44391a248d731e8838bb0a7",
    "extrinsic_hash": "0x051dcd7ed909e0b2ebb04972392cc0f321a8b30c7da882c96a3a74c7dcb7c479",
    "message_id": "0x85874bce0fc2684fed51ea101345bda96f395d44114066bbf9ff949f707de68a",
    "program_id": "0x3b7614976a83991eec69c51cf8f549de53a6ac60e295e0c883f29cfbfb4fa73a",
    "explorer_url": "https://vara.subscan.io/extrinsic/0x051dcd7ed909e0b2ebb04972392cc0f321a8b30c7da882c96a3a74c7dcb7c479"
  },
  "verification": {
    "merkle_root": null,
    "inclusion_proof": null
  }
}
```

This is a real answer from a local node run with `VARA_NETWORK=mainnet` (the drill described under
[Tests](#tests-and-measured-results)), so `explorer_url` has the mainnet Subscan form. With
`VARA_NETWORK=local` it is a Polkadot.js Apps link to the block.

- `status`: `finalized` once the block is final (finality follows a few blocks behind; about 10
  seconds), `confirmed` if it is in a block that is not final yet, `pending` with HTTP `202` while
  the bridge is still working.
- `chain.block_number`, `block_hash`, `extrinsic_hash`: where the message went in.
  `message_id` is the Gear message id, `program_id` the program.
- `verification.merkle_root` and `inclusion_proof` are always `null`. See
  [Choices](#choices-where-the-spec-is-open).

Same key and same payload again: `200` with the same `event_id`. Same key, different payload: `409`.

`202` (still working, or `Prefer: respond-async`):

```json
{
  "status": "pending",
  "network": "vara",
  "event_id": "1d19a117-3730-459c-a517-ab2c0259da3c",
  "idempotency_key": "noria:hr:time_entry:99103:v1",
  "payload_hash": "...",
  "poll_url": "/v1/events/1d19a117-3730-459c-a517-ab2c0259da3c"
}
```

`409`:

```json
{
  "status": "failed",
  "code": "idempotency_conflict",
  "message": "this idempotency_key was already used with a different payload",
  "retryable": false,
  "event_id": "4f4a0764-4e59-47b6-8064-13085081af28",
  "idempotency_key": "noria:hr:time_entry:99102:v1",
  "payload_hash": "355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e",
  "submitted_payload_hash": "..."
}
```

### GET /v1/events/{event_id}

The stored event with its chain references, the on-chain fields, the original payload, the number of
attempts and the last error (if any). Use it as the `poll_url`.

### GET /v1/events

| Query | Meaning |
|---|---|
| `time_entry_id` | NorIA `TimeEntry.id` |
| `idempotency_key` | Exact match |
| `employee_user_id` | NorIA employee `user_id` |
| `tenant_id` | Tenant |
| `from`, `to` | Range on `occurred_at`. A date (`2026-12-02`) or a UTC datetime. A date in `to` includes that whole day. |
| `status` | `pending`, `confirmed`, `finalized` or `failed` |
| `network` | `vara` |
| `limit`, `cursor` | Page size 1 to 200 (default 50); pass `next_cursor` to get the next page. |

```json
{
  "results": [
    {
      "event_id": "...", "status": "finalized", "idempotency_key": "noria:hr:time_entry:99102:v1",
      "payload_hash": "...", "tenant_id": "vann-sport-pueblito", "time_entry_id": 99102,
      "employee_user_id": "441", "event_kind": "time_punch", "event_type": "break_start",
      "occurred_at": "2026-12-02T15:04:12.000Z",
      "chain": { "block_number": 5, "block_hash": "0x...", "extrinsic_hash": "0x...", "explorer_url": "..." }
    }
  ],
  "next_cursor": null
}
```

Newest first.

### GET /v1/events/{event_id}/verify

Reads the record from the program state (Sails query `Attest/GetRecord`) at the latest finalized
block and compares it with a fresh hash of the stored payload. `valid` is `true` only when every
check passes.

```json
{
  "valid": true,
  "payload_hash_on_chain": "355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e",
  "payload_hash_recomputed": "355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e",
  "anchored_at_block": 6,
  "program_state_root": "0xb88947968e2e37b34e17a071a5c8d818096a75d1d6baddf413863be36e4f46c9",
  "gear_block_height": 6,
  "notes": "Program 0x08d5107905fbad76706993ccdc0f80474631c075ae1eff17712f00460af2405a read with the Sails query Attest/GetRecord (Gear RPC gear_calculateReplyForHandle) at finalized block #6 (0x5fb3a10a3213c19c79d5d851aa68fa7e06c0471e4787f0fe3ee74058d6a98eba). The on-chain payload hash equals the SHA-256 recomputed from the stored payload (RFC 8785 canonical JSON). program_state_root is the state root of block #6, where the record was written; the record's recorded_at_block (6) is Gear's block counter, which pallet-gear holds at that block.",
  "event_id": "4f4a0764-4e59-47b6-8064-13085081af28",
  "idempotency_key": "noria:hr:time_entry:99102:v1",
  "program_id": "0x08d5107905fbad76706993ccdc0f80474631c075ae1eff17712f00460af2405a",
  "vara_network": "local",
  "checked_at_block": {
    "number": 6,
    "hash": "0x5fb3a10a3213c19c79d5d851aa68fa7e06c0471e4787f0fe3ee74058d6a98eba"
  },
  "checks": {
    "stored_hash_matches_payload": true,
    "onchain_record_found": true,
    "chain_hash_matches_payload": true,
    "employee_id_hash_matches": true,
    "event_type_code_matches": true,
    "occurred_at_matches": true,
    "anchored_block_matches_gear_height": true
  },
  "onchain_record": {
    "seq": 1,
    "payload_hash": "0x355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e",
    "occurred_at_unix": 1796223852,
    "employee_id_hash": "0xbb86af1402155f7e449501fad4e236415051f804019dda4db630c2eda6659d5c",
    "event_type_code": 259,
    "recorded_at_block": 6,
    "recorded_at_ms": 1796199393004
  }
}
```

`program_state_root` is the state root of the block where the record was written
(`anchored_at_block`). The program's `record.recorded_at_block` (also `gear_block_height`) is
Gear's own block counter, not the block number: on Vara mainnet it is 700 lower. The
`anchored_block_matches_gear_height` check confirms that Gear's counter at `anchored_at_block`
equals it. `payload_hash_on_chain`
and `payload_hash_recomputed` are plain hex like `payload_hash`.
After upgrading to this version, legacy events confirmed via retry or delayed execution may verify
as invalid: re-check them with `GET /v1/events/{id}/verify`; for any with
`anchored_block_matches_gear_height: false` (all other checks true) the record itself is intact.
Candidates: `SELECT event_id FROM events WHERE attempts > 1 AND gear_block_height IS NOT NULL`.

### GET /v1/status and GET /health

See [Monitoring](#monitoring).

`/health` does not depend on the Vara node. `/v1/status` shows the gas mode, the Vara connection
(`chain`: `connected`, `last_ok_at`, `unhealthy_since`, `reconnects`, and a fixed `last_error` text
while the node does not answer; the cause of a chain error is only in the process log), the issuer
and voucher balances, whether funding is low or exhausted, the queue by status, the latest and
finalized block, and the number of records in the program. While the node does not answer, the
blocks and the record count are left out; before the first connection (see
[Reliability](#reliability)), the funding values are left out too.

### Web console and OpenAPI

The bridge serves a web console at `/` on the same origin as the API, so its URL is all a reader needs.
It has:

- **Overview**: what the system does, the network, the program id (with its Subscan page on testnet and
  mainnet), and live status: chain head, records in the program, voucher and issuer balances, and an
  estimate of the events left at the measured cost per event.
- **API reference**: every endpoint with its parameters, examples and error codes, rendered from
  `GET /openapi.json` (OpenAPI 3.1, no token needed). Each endpoint has a "Send request" panel that calls
  the live API and shows the raw request, the status and the JSON answer, plus a curl command.
- **Record a punch**: builds a valid saveevent body with a fresh idempotency key
  (`console:hr:time_entry:{id}:v1`, so it never collides with NorIA's keys) and follows it from pending to
  finalized, with the block, extrinsic and explorer link. On mainnet it asks for a confirmation first.
- **Events** (the list filters and paging) and **Verify** (the `valid` verdict, the on-chain and
  recomputed payload hashes, the anchoring block, Gear block height and state root).

The overview and the reference work without a token. For the rest, paste a bearer token from
`API_TOKENS` once; it is kept in the browser's local storage (with a Clear button) and sent only to this
bridge. Nothing secret is built into the page, and a Content-Security-Policy lets it load and call only
its own origin. The console is plain HTML, CSS and JavaScript in `api/web/` with no build step; the
bridge reads it at start, so restart the bridge after editing it. `scripts/e2e-local.sh` with
`CONSOLE_SMOKE=1` runs a browser smoke test of every screen (`api/scripts/console-smoke.ts`, Playwright
with a local Chromium: `npx playwright-core install chromium` in `api/`, or set `CHROME_PATH`).
Screenshots of each screen, from that test on a local node, are in [`docs/console/`](docs/console/).

## Hashing

### payload_hash

`payload_hash` = lowercase hex SHA-256 of the UTF-8 bytes of the JSON body, serialized with the
JSON Canonicalization Scheme, [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) (JCS):

- Object keys sorted by their UTF-16 code units (the same as plain sorting for ASCII keys).
- No whitespace between tokens.
- Strings in the shortest JSON escaping (only `"`, `\` and control characters escaped; other
  characters as UTF-8).
- Numbers in the ECMAScript form (`1`, not `1.0`; `1e+21`). NorIA's fields are integers, so this
  only matters for numbers inside `metadata`.
- **No salt.** Datetimes are hashed exactly as sent, and the bridge requires them in UTC with a `Z`.

The hash covers the whole body exactly as sent, including `null` fields and extra fields. To check a
proof, hash the same JSON you sent.

In Python, for bodies made of strings, integers, booleans and nulls with ASCII keys (all NorIA
payloads), this gives the same bytes:

```python
import hashlib, json
canonical = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
payload_hash = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
```

For floats or non-ASCII keys use an RFC 8785 library (for example `rfc8785` on PyPI).

Test vectors (also in `api/test/canonical.test.ts`):

| Input | Canonical JSON | SHA-256 |
|---|---|---|
| `{"b":2,"a":1}` | `{"a":1,"b":2}` | `43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777` |
| `{"occurred_at":"2026-12-02T15:04:12.000Z","z":[3,1.5,-0,1e21],"é":"ñ","a":{"y":null,"x":true}}` | `{"a":{"x":true,"y":null},"occurred_at":"2026-12-02T15:04:12.000Z","z":[3,1.5,0,1e+21],"é":"ñ"}` | `144db592974a24bcb6036859dbcbaaa1d236d4451b0e618fdafded35cde2ca58` |
| Spec section 10 example ([`docs/example-event.json`](docs/example-event.json)) | see below | `355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e` |
| Smoke event ([`docs/smoke-event.json`](docs/smoke-event.json)) | | `14b00d340e3e6dd98ea940a87efb7696a3ce1cec23ffaedcca9e1244dc2267c5` |

Canonical form of the spec section 10 example:

```
{"device":{"device_code":"CHEC-PB-01","device_id":7},"employee":{"display_name":"María López","employee_number":"1042","user_id":441},"event_kind":"time_punch","event_type":"break_start","idempotency_key":"noria:hr:time_entry:99102:v1","is_void":false,"metadata":{"branch_auto_day":false},"network":"vara","occurred_at":"2026-12-02T15:04:12.000Z","operating_unit_id":3,"record_status":"active","recorded_at":"2026-12-02T15:04:12.450Z","source":"digitalpersona","tenant_id":"vann-sport-pueblito","time_entry_id":99102}
```

The bridge rejects bodies that two implementations could hash differently: integers beyond
2^53 - 1, lone UTF-16 surrogates and NUL characters.

### employee_id_hash

The program stores a keyed hash of the employee, never the id itself:

```
tenant_key       = HMAC-SHA256(key = EMPLOYEE_ID_HASH_SECRET, msg = "noria-vara-attest/employee-id/v1/" + tenant_id)
employee_id_hash = HMAC-SHA256(key = tenant_key, msg = str(employee.user_id))
```

Employee ids are small numbers, so a plain hash could be reversed by trying them all. With the
secret (kept only in the bridge), the same employee always gets the same hash within a tenant, so
records can be grouped per employee, but nobody can tell who it is from the chain. The spec names
`employee_id_hash` but does not say how to compute it, so this fills a gap and is not a deviation.

Test vector: secret `local-dev-secret-change-me-0123456789`, tenant `vann-sport-pueblito`, `user_id`
`441` gives `79f5a3e676576f06e1549c3426531b45002a8b60f328b8c750ae2cb6a2315d5f`.

### event_type_code and occurred_at_unix

`event_type_code = kind * 256 + type` (a `u16`), from these tables. Unknown types use `0`.

| `event_kind` | kind | | `event_type` | type |
|---|---|---|---|---|
| `time_punch` | 1 | | `clock_in` | 1 |
| `time_punch_void` | 2 | | `clock_out` | 2 |
| `reader_access_mark` | 3 | | `break_start` | 3 |
| `schedule_publish` | 4 | | `break_end` | 4 |
| `schedule_amendment` | 5 | | `entrada` | 5 |
| | | | `salida` | 6 |
| | | | `salida_descanso` | 7 |
| | | | `entrada_descanso` | 8 |

For example `time_punch` + `break_start` is `259`. `occurred_at_unix` is `occurred_at` in whole Unix
seconds (rounded down).

## The Vara program

`program/` is a Sails program with one service, `Attest`. The full interface is in
[`api/idl/noria_attest.idl`](api/idl/noria_attest.idl).

```
RecordTimeEvent(idempotency_key, payload_hash: H256, occurred_at_unix: u64,
                employee_id_hash: H256, event_type_code: u16) -> RecordOutcome throws AttestError
GetRecord(idempotency_key) -> Option<TimeEventRecord>          (query)
Info() -> AttestInfo                                            (query)
AddWriter(ActorId) / RemoveWriter(ActorId)                      (admin only)
event TimeEventRecorded { seq, idempotency_key, payload_hash, occurred_at_unix, employee_id_hash, event_type_code }
```

- Append only: records are never changed or deleted, not even by the admin. Each gets `seq`, a 1-based
  counter, and the Gear block height and time it was written (`recorded_at_block`, `recorded_at_ms`;
  on mainnet `recorded_at_block` is not the block number, see
  [`/verify`](#get-v1eventsevent_idverify)).
- Same key and same hash: succeeds with `already_recorded: true` and writes nothing.
- Same key, different hash: fails with `HashMismatch` (the bridge turns this into `409`).
- Only the admin (the deployer) and registered writers may record. The bridge's sender is a writer.
  `npm run admin -- add-writer <address>` and `remove-writer <address>` change writers (issuer seed
  and `VARA_PROGRAM_ID` needed).
- A key is 1 to 128 bytes. NorIA keys look like `noria:hr:time_entry:{time_entry_id}:v1`, so
  `time_entry_id` is in every `TimeEventRecorded` event and the bridge's index can be checked
  against the chain.
- Records are stored in a map keyed by SHA-256 of the idempotency key. Fixed-size keys keep the gas
  per event nearly flat as the log grows (see [measured results](#tests-and-measured-results)).
  `GetRecord` takes the plain key and hashes it the same way.
- Each record takes roughly 200 bytes of program memory: 1000 events a day is about 75 MB a year.

Build and test: `cargo test --release --manifest-path program/Cargo.toml --workspace`. The build
also regenerates the IDL; CI checks that `api/idl/noria_attest.idl` matches it. A gas benchmark
that fills the log is kept out of the normal run:
`cargo test --release --test gas_growth -- --ignored --nocapture` (in `program/`, add
`GAS_GROWTH_MAX=400000` for the long version).

## Reliability

- **One serialized queue per signer.** Every transaction from an account goes through one queue that
  assigns nonces in order, so many messages can be in flight at once without nonce clashes. On a
  rejected transaction the queue reads the nonce from the chain again.
- **Retries.** Failed attempts (node unreachable, transaction dropped, out of gas, funding) are
  retried with exponential backoff and jitter, up to `MAX_ATTEMPTS`. Because the program is
  idempotent, a retry can never record an event twice or with a different hash.
- **Gas budget.** The funding manager counts every message in flight at what the chain holds for it:
  a 0.2 VARA fee allowance plus its gas limit times the chain's value per gas (`gearBank.gasMultiplier`),
  and at least 0.5 VARA. Retries raise the gas limit (2x, 4x, then 8x the estimate), so they count
  more. When the rest of the voucher is held by messages that have not reached a block yet, new
  messages wait for them instead of being sent into a block where they would fail and still pay the
  fee. A message whose budget the voucher cannot hold even with nothing else in flight is not sent;
  it is retried later as `voucher_exhausted`.
- **Finality.** A background loop marks events `finalized` once their block is final, and requeues
  any event whose block was replaced by a fork.
- **Lost node connection.** The bridge probes the Vara node every 5 s. If the node does not answer
  for 30 s (a network or DNS outage, a node restart), the bridge opens a new connection, retrying
  with backoff up to once a minute, for as long as the outage lasts. No process restart or supervisor
  is needed for this. (The polkadot provider's own reconnect can stall for good after failed
  attempts on Node's WebSocket.) While the node is down, `/v1/status` shows `chain.connected: false`,
  queued events wait without using up attempts, and new events are accepted and queued. Once the node answers again,
  funding is re-read and the queue resumes. Transactions that were waiting on the old connection are
  retried, and the program's idempotency keeps them from being recorded twice.
  `scripts/e2e-local.sh` checks this by cutting the API's connection through a proxy for 45 s.
- **Node unreachable at start.** The bridge listens at once and keeps trying to connect, with the
  same backoff. Until the first connection, `/health` answers as usual, `/v1/status` shows
  `chain.connected: false`, and every other `/v1` route answers `503 bridge_starting`. This also
  holds for a well-formed `VARA_RPC_URL` that points at the wrong host: the bridge keeps retrying
  and does not exit. Configuration errors still end the process at start with a non-zero exit code:
  a `VARA_RPC_URL` that is not a `ws://` or `wss://` URL, a missing or invalid
  `api/idl/noria_attest.idl`, a `VARA_PROGRAM_ID` that does not exist on the network, or a sender
  that is not the program's admin or a writer. The admin commands (`npm run admin`) make one attempt
  and exit with the connection error.
- **Restarts.** Events in flight when the process stops are picked up again on start. Nothing is
  lost: an event is stored in Postgres before anything is sent.
- **One instance.** Only one bridge process may send for a database (a Postgres advisory lock enforces
  this), because one signer means one nonce sequence. 1000 events a day is far below what one
  instance handles (the load test recorded 46 events per second).

## Security

- **Secrets.** `ISSUER_SEED` controls the funds and the program's admin rights. `SPENDER_SEED` can
  write records. `EMPLOYEE_ID_HASH_SECRET` protects employee identities on chain. `API_TOKENS` and
  `DATABASE_URL` guard the API and the index. Keep all of them in the environment or a secret store
  only. `.env` is in `.gitignore`; only `.env.example`, with placeholders, is in the repository, which
  is public.
- **Keep the issuer lean.** Fund it with what the coming days or weeks need rather than a year at
  once, and alert on its balance.
- **Only hashes go on chain.** The chain is public and permanent: it holds the payload hash, a keyed
  employee hash, the event time, an event type code and the idempotency key. Biometric-looking fields
  are refused with `400`.
- **Postgres holds personal data** (names, employee numbers, devices) and the original payloads, which
  are needed to show that a hash matches. Restrict access, encrypt at rest and back it up.
- **Transport.** Expose the bridge only through HTTPS. Tokens are compared in constant time. Writes
  are rate limited per tenant and reads per token. Use one token per client and rotate by adding the
  new token before removing the old one.
- **Program rights.** The admin can add and remove writers but cannot change or delete records.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Bridge exits with `invalid configuration` | The message names the variable. See [Configuration reference](#configuration-reference). |
| `program 0x... does not exist on mainnet` | `VARA_PROGRAM_ID` is from another network or mistyped, or `VARA_RPC_URL` points at another chain. |
| `kG... is not the admin or a writer of program ...` | `SPENDER_SEED` is not the account the program was deployed for. `npm run admin -- add-writer <spender address>` with the issuer's seed, or fix the seed. |
| `another bridge instance already holds the database lock` | A second bridge uses the same database. Run exactly one. |
| `exhausted: true` right after start, `last_error` says it cannot fund a new voucher | The issuer holds less than `VOUCHER_TARGET_BALANCE_VARA` plus the reserve. Fund it, or use the [smoke profile](#choose-a-budget). |
| Deploy fails with `Inability to pay some fees` | The issuer has too little VARA. `npm run admin -- balance`. |
| `1010: Invalid Transaction: Inability to pay some fees` in the bridge log | The voucher or issuer is empty. Follow the [runbook](#runbook-vara-running-out). |
| Connection errors to the RPC from `admin`, or the bridge answers `503 bridge_starting` and `/v1/status` shows `chain.connected: false` | `VARA_RPC_URL` is wrong or the endpoint is down (see [Reliability](#reliability)). Try `curl -s -H 'Content-Type: application/json' -d '{"id":1,"jsonrpc":"2.0","method":"system_chain","params":[]}' https://rpc.vara.network` (prints `Vara Network`), or use another provider. |
| `status` stays `confirmed` for minutes | Finality is stalled on the RPC node; the bridge marks events `finalized` when it resumes. |
| Subscan says the extrinsic is not found | Indexing lags by up to a minute or two. On a local node, links go to Polkadot.js Apps instead. |
| `gas estimation failed` on a fresh local node | The dev node needs a couple of blocks first. Wait a few seconds. |
| Program build fails | Install `wasm-opt` (Binaryen) and let rustup install the `wasm32v1-none` target. |
| `api/idl/noria_attest.idl is out of date` | The program interface changed. Copy `program/target/wasm32-gear/release/noria_attest.idl` to `api/idl/`. |

## Tests and measured results

### Program

`cargo test --release --workspace` in `program/` runs 5 gtests and 2 unit tests: a writer appends
an event and it is emitted; sending the same key and hash again is a no-op; a different hash for the
same key is rejected; only the admin and writers can record and manage writers; empty and too-long
keys are rejected.

### API

`npm test` in `api/` runs the hashing test vectors (RFC 8785 examples and the spec example), body
validation (including impossible calendar dates), the rate limiter, token matching and cursors, the
configuration (network presets, budget profiles) and account generation, the funding manager against
a fake chain (existential deposit, top-ups, messages in flight, direct mode, the re-read after a
reconnect), the node connection watchdog with fake clients (rebuild after an outage, backoff, first
connection), plus HTTP tests against a
real Postgres with a fake chain: the 200 response shape, an idempotent resend, 409, 202 with
`poll_url`, 502 then recovery, 503 (before storing and after), an on-chain conflict, 400, 401, 429
per tenant, list filters and paging, get and 404, and `/verify` (valid, tampered chain record, edited
payload), and that `/openapi.json` lists exactly the routes and error codes the API serves and the
console is served with its security headers. Set `TEST_DATABASE_URL` to run the HTTP tests against
Postgres; without it they are skipped.

### End to end on a local Vara node

`scripts/e2e-local.sh` with the `gear` v2.1.1 dev node, run on 2026-12-02 on a laptop on the code in this
repository:

| Check | Result |
|---|---|
| Deploy the program | 3.01 VARA |
| Spec section 10 example | `200 finalized` after 12.8 s, `payload_hash` `355f70c0...2180e` as computed locally |
| Same key, same payload | `200`, same `event_id` |
| Same key, different payload | `409 idempotency_conflict` |
| Bad datetime / biometric field / no token | `400` / `400` / `401` |
| Get, list with each filter | found |
| `/verify` | `valid: true`, all six checks pass |
| Steady traffic: 10 saves, one at a time, each waiting for finality | 12.0 s per save, 0.2409 VARA per event |
| Load: 1000 events from 50 parallel clients (`Prefer: respond-async`) | all accepted in 0.46 s (p95 59 ms); all in blocks after 22 s and finalized after 34 s; 46 events per second on chain over 12 blocks; 0 retries, 0 failures; the voucher was topped up 3 times by itself; 0.2718 VARA per event |

Costs are what the issuer and the voucher lost together. The chain's fee multiplier stayed at 1.0.

### Smoke test on Vara mainnet

Run on 2026-12-02 from this repository's code: an issuer funded with 40 VARA, a new spender with 0 VARA,
the smoke profile from [Choose a budget](#choose-a-budget).

| Check | Result |
|---|---|
| Deploy the program | 3.0107 VARA |
| Issue the voucher (12 VARA) | 0.063 VARA in fees |
| Spec section 10 example | `200 finalized` in 16.2 s; `payload_hash` `355f70c0...2180e`, the same as an independent recompute |
| Same key, same payload / different payload | `200` with the same `event_id` / `409 idempotency_conflict` |
| 20 more events (5 event kinds, 8 event types, 2 tenants, voids, replaced records) | all `200 finalized`, every hash matches a local recompute |
| Synchronous save time | 11.2 to 17.6 s, median 16.1 s (no `202` with the 30 s default) |
| Get, list with 7 filters, `/verify`, no token | found, found, `valid: true`, `401` |
| `kill -9` of the bridge | restarted by its service manager, found and reused the voucher |
| Cost per event | 0.2412 VARA average (0.2403 to 0.2426) |

### 40 VARA drills on a local Vara node

Following [Run it on Vara mainnet or testnet](#run-it-on-vara-mainnet-or-testnet) step by step, with a
fresh local node as a stand-in (`VARA_NETWORK=mainnet`, `VARA_RPC_URL=ws://127.0.0.1:9944`): two new
accounts from `admin new-account`, exactly 40 VARA sent to the issuer, then events until the money
ran out.

| | Smoke profile (12 / 4 / 11) | Tighter budget (30 / 5 / 2) |
|---|---|---|
| Deploy | 3.0107 VARA | 3.0107 VARA |
| After the voucher was issued | issuer 24.9263 VARA (the same as on mainnet) | issuer 6.93 VARA, voucher 30 |
| First event | `200 finalized`, Subscan-form `explorer_url`, `/verify` valid | same |
| Events until the money ran out | **100** finalized | **135** finalized |
| At the end | issuer 10.95, voucher 1.14 VARA; `exhausted: true`; new events `503` without `event_id` | issuer 1.95, voucher 1.07 VARA; same |
| 10 VARA sent to the issuer | picked up within seconds, no restart; voucher topped up; queued events resumed | same |

The first drill found two problems that are fixed: the bridge did not count the 1 VARA existential
deposit that stays in the voucher (it kept accepting events it could not pay for), and a burst after a
refill could send more messages than the voucher could pay, each failing in its block but still paying
the fee (20 such failures in that burst; 1 in the whole smoke-profile run after the fix).

### Gas per event as the log grows

Gas for one `RecordTimeEvent`, averaged over 20 events, measured with gtest
(`program/tests/gas_growth.rs`). The first version stored records under their string keys; the
current one stores them under SHA-256 of the key:

| Records already stored | String keys | Hashed keys (current) |
|---:|---:|---:|
| 0 | 0.94 B | 0.94 B |
| 1,000 | 1.37 B | 1.48 B |
| 10,000 | 2.03 B | 1.76 B |
| 40,000 | 2.53 B | 1.57 B |
| 100,000 | 2.52 B | 1.83 B |
| 200,000 | | 1.67 B |
| 400,000 | | 1.66 B |

One gas unit costs 10^-10 VARA (`valuePerGas` is 100 at 10^12 units per VARA), so 1.7 B gas is
0.17 VARA.

## Repository layout

```
.
├── README.md                  this guide
├── AGENTS.md                  orientation for coding agents
├── .env.example               configuration template (placeholders only)
├── docker-compose.yml         Postgres + bridge (+ local Vara node with --profile node)
├── docs/
│   ├── example-event.json     spec section 10 example (hash test vector; local use only)
│   ├── smoke-event.json       first event for a real network
│   └── console/               screenshots of the web console
├── scripts/e2e-local.sh       full local run: build, node, Postgres, deploy, API, checks, load test
├── program/                   Sails program (Rust)
│   ├── app/src/lib.rs         the Attest service: RecordTimeEvent, GetRecord, Info, writers
│   ├── src/lib.rs, build.rs   wasm entry and IDL generation
│   ├── client/                generated Rust client (used by the tests)
│   └── tests/                 gtest suites (gtest.rs, gas_growth.rs)
└── api/                       bridge (TypeScript, Node 22)
    ├── src/
    │   ├── index.ts           startup: config, database, chain, funding, dispatcher, HTTP
    │   ├── app.ts             HTTP routes
    │   ├── openapi.ts         the OpenAPI document served at /openapi.json
    │   ├── console.ts         serves the web console (web/) at /
    │   ├── config.ts          environment variables
    │   ├── networks.ts        local / testnet / mainnet presets (RPC, explorer)
    │   ├── canonical.ts       RFC 8785, payload_hash, employee_id_hash, event_type_code
    │   ├── validation.ts      request body rules
    │   ├── chain.ts           Vara access: messages, vouchers, queries, signer queue
    │   ├── connection.ts      node connection watchdog: probe, rebuild with backoff
    │   ├── dispatcher.ts      queue, retries, finality
    │   ├── funding.ts         voucher issue, top-up, prolong, exhaustion
    │   ├── db.ts              Postgres index
    │   └── http-util.ts, log.ts, paths.ts
    ├── scripts/
    │   ├── admin.ts           npm run admin: new-account, balance, deploy, info, add-writer, remove-writer
    │   ├── e2e.ts             end-to-end checks and load test (used by scripts/e2e-local.sh)
    │   ├── e2e-reconnect.ts   node outage and recovery check (used by scripts/e2e-local.sh)
    │   ├── rpc-proxy.ts       proxy in front of the node that e2e-reconnect.ts uses to cut the connection
    │   ├── console-smoke.ts   browser smoke test of the web console (CONSOLE_SMOKE=1 in e2e-local.sh)
    │   └── migrate.ts         npm run migrate (the bridge also migrates on start)
    ├── migrations/            SQL
    ├── idl/noria_attest.idl   program interface used by the bridge
    ├── web/                   web console: plain HTML, CSS and JavaScript, no build step
    ├── test/                  node:test suites
    └── Dockerfile
```

## Choices where the spec is open

- **merkle_root and inclusion_proof are `null`.** Each event is its own message and is stored
  under its key in the program, so there is no batch tree to prove membership in. The proof is the
  program state itself: `/verify` reads the record from the chain and compares hashes, and anyone
  can repeat that with the IDL and a public RPC node.
- **program_state_root** is the state root of the block where the record was written
  (`anchored_at_block`, a block number; the program's `recorded_at_block` is Gear's block counter).
- **409 only for a different payload.** The same key with the same payload returns `200` and the
  same event (the spec's NorIA logic treats that case as success anyway).
- **Responses carry extra fields** (`network`, `idempotency_key`, `attempts`, on-chain values,
  `checks` in `/verify`). The spec's fields are all present with the spec's names and meaning.
- **Rejected input.** Biometric-looking field names, integers beyond 2^53 - 1, lone surrogates and
  NUL characters get `400`, so that no biometric data reaches the chain and every hash can be
  reproduced.
- **`Prefer: respond-async`** is optional; without it the bridge waits for the result as the spec
  describes.
