# noria-vara-attest

An HTTP bridge that anchors HR time events (clock-ins, breaks, clock-outs) from the NorIA ERP on the
[Vara Network](https://vara.network/). A client posts each event to the bridge. The bridge hashes it,
records the hash in a small Gear program on Vara, and answers with chain references (block, extrinsic,
Subscan link) that anyone can check later. One project-funded wallet pays all gas through a Vara gas
voucher. Employees and client systems never hold VARA or keys.

It implements the "HR attendance blockchain bridge, Vara integration spec" (called "the spec" below).

| Part | What it is |
|---|---|
| `program/` | The on-chain program (Rust, [Sails](https://github.com/gear-tech/sails), tested with gtest). Append-only. |
| `api/` | The bridge (TypeScript, Node 22, Hono, sails-js, Postgres), its web console, and `npm run admin` for wallets and deployment. |
| `scripts/e2e-local.sh` | One command that runs everything against a throwaway local Vara node. |

Two networks are supported: **Vara mainnet** and a **local `gear --dev` node**.

**Status.** The reference deployment runs on [Railway](https://railway.com/) from `main` against Vara
mainnet; its program is
[`0xb025e1fd…4830b5f1`](https://vara.subscan.io/account/0xb025e1fdfc5bd5465fe495ef8d23c045698d5d9c89c23dfc8ed944504830b5f1).
Verified on mainnet: deploy, 21 events (all `finalized`), idempotent resends, `409`, `/verify`, a crash
and restart, and the cost (0.2412 VARA per event). Verified on a local node (`gear` v2.1.1, the runtime
version mainnet runs): every command in this guide's local quick start, the end-to-end suite, a
1000-event load test, a node outage and recovery, running out of VARA and refilling, and withdrawing
funds. Not run: the `docker run` and `docker compose` commands on a workstation (the image itself is
built and run by Railway).

## Contents

1. [How it works](#how-it-works)
2. [Integrate in 15 minutes](#integrate-in-15-minutes)
3. [Run it locally](#run-it-locally)
4. [Run it on Vara mainnet](#run-it-on-vara-mainnet)
5. [Hosting](#hosting)
6. [Operations](#operations): [tokens](#api-tokens), [wallet](#the-sponsor-wallet-fund-top-up-withdraw),
   [voucher size](#size-the-voucher), [monitoring](#monitoring), [runbook](#runbook-vara-running-out)
7. [Configuration reference](#configuration-reference)
8. [Costs](#costs)
9. [API reference](#api-reference)
10. [Web console](#web-console)
11. [Hashing](#hashing)
12. [The Vara program](#the-vara-program)
13. [Reliability](#reliability)
14. [Security](#security)
15. [Troubleshooting](#troubleshooting)
16. [Tests and measured results](#tests-and-measured-results)
17. [Repository layout](#repository-layout)
18. [Choices where the spec is open](#choices-where-the-spec-is-open)

## How it works

```mermaid
flowchart LR
  client["Client system<br/>(NorIA ERP)"]

  subgraph bridge["Bridge: api/"]
    direction TB
    api["HTTP API and console<br/>validate, hash, idempotency"]
    disp["Dispatcher<br/>signs as the spender<br/>queue, retries, finality"]
    fund["Funding manager<br/>signs as the issuer"]
    db[("Postgres<br/>events and payloads")]
  end

  subgraph vara["Vara network"]
    direction TB
    program["Attest program<br/>append-only records"]
    voucher["Gas voucher<br/>holds the VARA for gas"]
  end

  client -- "HTTPS,<br/>Bearer token" --> api
  api --- db
  api --> disp
  disp -- "RecordTimeEvent" --> program
  api -. "verify" .-> program
  fund -- "issue, top up" --> voucher
  voucher -. "pays" .-> program
```

What happens to one event:

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (NorIA)
  participant B as Bridge API
  participant DB as Postgres
  participant D as Dispatcher
  participant V as Vara (voucher + program)

  C->>B: POST /v1/saveevent (Bearer token)
  B->>B: validate and hash the body
  B->>DB: store (idempotency_key is unique)
  Note over B,DB: known key, same hash: same event_id<br/>known key, other hash: 409
  B->>D: queue the event
  D->>V: RecordTimeEvent, signed by the spender
  Note over V: voucher pays fee and gas<br/>program stores the hash
  V-->>D: included in a block: reply + TimeEventRecorded
  D->>DB: confirmed (block, extrinsic, message id)
  V-->>D: block finalized (about 10 s later)
  D->>DB: finalized
  alt settled within SAVE_WAIT_TIMEOUT_MS (30 s)
    B-->>C: 200 finalized (or confirmed) + chain references
  else still working
    B-->>C: 202 pending + poll_url
    C->>B: GET /v1/events/{event_id} until finalized
  end
```

- **Two accounts**, both set only through the environment. The **issuer** (`ISSUER_SEED`) is the
  wallet the project funds: it deploys the program, is its admin, and funds the voucher. The
  **spender** (`SPENDER_SEED`) holds no VARA: it signs each `RecordTimeEvent` and is the program's
  registered writer. The voucher works only for this program and pays the spender's fees and gas.
- **On chain, per event:** the idempotency key, the payload hash, the event time, a keyed hash of the
  employee id, and an event type code. Names, employee numbers, devices and the rest of the payload
  stay in the client system and in the bridge's Postgres.
- **Idempotent at three levels:** the client sends an `idempotency_key`; Postgres has a unique index on
  it; the program refuses a second hash for the same key. Sending an event twice always gives the same
  `event_id` and one chain write.
- **Answer timing:** `POST /v1/saveevent` waits up to 30 s for the event to be included and finalized
  (11 to 18 s on mainnet). Past that it answers `202` and a background worker keeps going. The header
  `Prefer: respond-async` asks for the `202` at once.

An event's `status`:

```mermaid
stateDiagram-v2
  direction LR
  [*] --> pending: accepted and stored
  pending --> confirmed: in a block
  confirmed --> finalized: block final
  confirmed --> pending: block replaced by a fork
  pending --> failed: refused by the program, or out of attempts
  failed --> pending: posted again (out of attempts only)
  finalized --> [*]
```

## Integrate in 15 minutes

For a client system (NorIA, or anything that speaks HTTP). You need two values from the bridge's
operator: the **base URL** and **one bearer token** (spec section 2: `NORIA_HR_BLOCKCHAIN_API_URL` and
`NORIA_HR_BLOCKCHAIN_API_KEY`). To try it without an operator, [run it locally](#run-it-locally): base
URL `http://localhost:8080`, token `local-dev-token-0123456789`.

**1. Look around.** Open the base URL in a browser: the [web console](#web-console) shows the network,
the program and live status, and lets you send every call after you paste the token.
`GET /openapi.json` (no token) is the machine-readable contract.

**2. Record an event.** One `POST` per punch, with the spec section 3.1 body:

```sh
export NORIA_HR_BLOCKCHAIN_API_URL=http://localhost:8080
export NORIA_HR_BLOCKCHAIN_API_KEY=local-dev-token-0123456789

curl -s "$NORIA_HR_BLOCKCHAIN_API_URL/v1/saveevent" \
  -H "Authorization: Bearer $NORIA_HR_BLOCKCHAIN_API_KEY" -H 'Content-Type: application/json' \
  -d '{
    "idempotency_key": "noria:hr:time_entry:99102:v1",
    "network": "vara",
    "event_kind": "time_punch",
    "event_type": "break_start",
    "occurred_at": "2026-12-02T15:04:12.000Z",
    "recorded_at": "2026-12-02T15:04:12.450Z",
    "tenant_id": "vann-sport-pueblito",
    "operating_unit_id": 3,
    "employee": { "user_id": 441, "employee_number": "1042", "display_name": "María López" },
    "time_entry_id": 99102,
    "source": "digitalpersona",
    "device": { "device_id": 7, "device_code": "CHEC-PB-01" },
    "record_status": "active",
    "is_void": false,
    "metadata": { "branch_auto_day": false }
  }'
```

Rules that matter: `idempotency_key` is `noria:hr:time_entry:{time_entry_id}:v1` (1 to 128 bytes);
datetimes are UTC with a `Z`; extra fields are allowed and are part of the hash; field names that look
biometric (`fingerprint`, `face_embedding`, ...) are refused. The program keeps every key forever, so
on a real network send only real events (or [`docs/smoke-event.json`](docs/smoke-event.json)).

**3. Handle the answer.** Every error has the shape
`{ "status": "failed", "code", "message", "retryable" }`.

| HTTP | Body | What the client does |
|---|---|---|
| `200` | `status` `finalized` or `confirmed`, `event_id`, `payload_hash`, `chain` | Done. Store `event_id`, `payload_hash`, `status` and `chain` on the time entry (`metadata.blockchain`). `confirmed` becomes `finalized` a few blocks later. |
| `202` | `status` `pending`, `event_id`, `poll_url` | Stored and queued. Store `event_id`, then `GET` the `poll_url` every few seconds until `finalized`. |
| `400` | `invalid_payload`, `details` | Fix the body; `details` lists each problem. Do not retry unchanged. |
| `401` | `unauthorized` | Wrong or missing token. |
| `409` | `idempotency_conflict` | This key was already used with a different payload. Do not retry. The original stays the record of truth; a corrected punch needs a new key (for example `...:v2`) and `replaces_time_entry_id`. |
| `429` | `rate_limited` | Wait `Retry-After` seconds, then retry. |
| `502` | `chain_submission_failed` | The chain write has not worked yet. Retry later with the same key and body while `retryable` is `true`. |
| `503` | `voucher_exhausted` or `bridge_starting` | Retry later with the same key and body. `voucher_exhausted` means the bridge is out of VARA: tell its operator. |

Resending the same key with the same body is always safe: it returns the same `event_id`. Give the
HTTP call a timeout above 30 s, since a synchronous save waits for finality.

**4. Show the proof.** `GET /v1/events/{event_id}/verify` re-reads the record from the Vara program
and compares it with the stored payload: `valid: true` when every check passes. Link
`chain.explorer_url` (the extrinsic on Subscan) next to it.

**5. Recompute the hash yourself.** `payload_hash` is the lowercase hex SHA-256 of the body in
[RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) canonical JSON, with no salt. The body above
(also in [`docs/example-event.json`](docs/example-event.json)) hashes to
`355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e`. More vectors are in
[Hashing](#hashing).

### Client code

Both clients do the same thing: hash locally, post, follow `poll_url` on `202`, retry only what is
retryable (including a dropped connection or a proxy error page while the bridge restarts), and
verify. They are examples to adapt: test them against your own bridge before production use.

TypeScript or JavaScript (Node 18 or newer, built-in `fetch`; Node 22.18 or newer runs the `.ts` file
directly, and without the type annotations it is plain JavaScript):

```ts
import { createHash } from 'node:crypto';

const BASE = process.env.NORIA_HR_BLOCKCHAIN_API_URL!; // https://<your-bridge-host>
const KEY = process.env.NORIA_HR_BLOCKCHAIN_API_KEY!; // the bearer token
const headers = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** RFC 8785 canonical JSON. Array.sort() orders keys by UTF-16 code unit, as the RFC requires. */
function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

/** The payload_hash the bridge returns for this body. */
export const payloadHash = (body: unknown) => createHash('sha256').update(canonical(body), 'utf8').digest('hex');

/**
 * One HTTP call. A dropped connection or an answer that is not JSON (a proxy error page while the
 * bridge restarts) comes back as a retryable failure, like the bridge's own 429 and 503.
 */
async function call(path: string, init: RequestInit = {}) {
  try {
    const res = await fetch(BASE + path, { ...init, headers });
    const body = await res.json();
    return { status: res.status, body, wait: Number(res.headers.get('retry-after') ?? 0) };
  } catch (err) {
    return { status: 0, body: { code: 'unreachable', message: String(err), retryable: true }, wait: 0 };
  }
}

/** Follows poll_url (`/v1/events/{event_id}`) until the event is finalized, or throws after timeoutMs. */
export async function poll(pollUrl: string, timeoutMs = 600_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    const { status, body: event, wait } = await call(pollUrl);
    if (status !== 200) {
      // a 429, a 503 or no answer says nothing about the event: wait and ask again
      if (!event.retryable) throw new Error(`${status} ${event.code}: ${event.message}`);
      await sleep(1000 * (wait || 3));
      continue;
    }
    if (event.status === 'finalized') return event;
    if (event.status === 'failed') throw new Error(`${event.error.code}: ${event.error.message}`);
    await sleep(3000); // pending or confirmed: finality follows a few blocks behind
  }
  throw new Error(`not finalized within ${timeoutMs} ms`);
}

/** Records one event. Safe to call again with the same body: the same key gives the same event_id. */
export async function saveEvent(body: Record<string, unknown>) {
  for (let attempt = 1; ; attempt++) {
    const { status, body: out, wait } = await call('/v1/saveevent', { method: 'POST', body: JSON.stringify(body) });
    if ((status === 200 || status === 202) && out.payload_hash !== payloadHash(body)) {
      throw new Error('payload_hash differs from ours');
    }
    if (status === 200) return out; // confirmed or finalized: store event_id, payload_hash, chain
    if (status === 202) return poll(out.poll_url); // pending: the bridge keeps working
    if (!out.retryable || attempt >= 6) throw new Error(`${status} ${out.code}: ${out.message}`); // 400, 401, 409
    await sleep(1000 * (wait || 2 ** attempt));
  }
}

/** The bridge re-reads the record from the Vara program and compares hashes. */
export async function verify(eventId: string) {
  return (await fetch(`${BASE}/v1/events/${eventId}/verify`, { headers })).json();
}
```

Python 3 with [`requests`](https://pypi.org/project/requests/):

```python
import hashlib, json, os, time
import requests

BASE = os.environ["NORIA_HR_BLOCKCHAIN_API_URL"]  # https://<your-bridge-host>
HEADERS = {"Authorization": "Bearer " + os.environ["NORIA_HR_BLOCKCHAIN_API_KEY"]}


def payload_hash(body) -> str:
    """The payload_hash the bridge returns for this body (RFC 8785 canonical JSON, then SHA-256).

    Exact for strings, integers, booleans and nulls with ASCII keys, which covers the saveevent body.
    For floats or non-ASCII keys use rfc8785.dumps(body) from the rfc8785 package instead.
    """
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def call(method, path, **kwargs):
    """One HTTP call. A dropped connection or an answer that is not JSON (a proxy error page while the
    bridge restarts) comes back as a retryable failure, like the bridge's own 429 and 503."""
    try:
        res = requests.request(method, BASE + path, headers=HEADERS, timeout=60, **kwargs)
        return res.status_code, res.json(), float(res.headers.get("Retry-After", 0))
    except (requests.RequestException, ValueError) as err:
        return 0, {"code": "unreachable", "message": str(err), "retryable": True}, 0


def poll(poll_url, timeout=600):
    """Follows poll_url (/v1/events/{event_id}) until the event is finalized, or raises after timeout s."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        status, event, wait = call("GET", poll_url)
        if status != 200:
            # a 429, a 503 or no answer says nothing about the event: wait and ask again
            if not event.get("retryable"):
                raise RuntimeError(f'{status} {event["code"]}: {event["message"]}')
            time.sleep(wait or 3)
            continue
        if event["status"] == "finalized":
            return event
        if event["status"] == "failed":
            raise RuntimeError(f'{event["error"]["code"]}: {event["error"]["message"]}')
        time.sleep(3)  # pending or confirmed: finality follows a few blocks behind
    raise TimeoutError(f"not finalized within {timeout} s")


def save_event(body):
    """Records one event. Safe to call again with the same body: the same key gives the same event_id."""
    attempt = 0
    while True:
        attempt += 1
        status, out, wait = call("POST", "/v1/saveevent", json=body)
        if status in (200, 202) and out["payload_hash"] != payload_hash(body):
            raise RuntimeError("payload_hash differs from ours")
        if status == 200:
            return out  # confirmed or finalized: store event_id, payload_hash, chain
        if status == 202:
            return poll(out["poll_url"])  # pending: the bridge keeps working
        if not out.get("retryable") or attempt >= 6:
            raise RuntimeError(f'{status} {out["code"]}: {out["message"]}')  # 400, 401, 409
        time.sleep(wait or 2**attempt)


def verify(event_id):
    """The bridge re-reads the record from the Vara program and compares hashes."""
    return requests.get(f"{BASE}/v1/events/{event_id}/verify", headers=HEADERS, timeout=30).json()
```

Use either one like this. `/verify` reads the finalized block, so an event that `save_event` returned
as `confirmed` can answer `valid: false` for a few blocks; wait for `finalized` before you verify:

```python
saved = save_event(body)  # {"status": "finalized" or "confirmed", "event_id": ..., "chain": {...}}
if saved["status"] != "finalized":
    saved = poll(f'/v1/events/{saved["event_id"]}')  # raises if not finalized within 10 minutes
assert verify(saved["event_id"])["valid"]  # the hash on Vara equals the hash of what you sent
```

```ts
let saved = await saveEvent(body); // { status: 'finalized' | 'confirmed', event_id, chain, ... }
if (saved.status !== 'finalized') saved = await poll(`/v1/events/${saved.event_id}`); // throws after 10 minutes
if (!(await verify(saved.event_id)).valid) throw new Error('not valid on Vara');
```

### Generate a client instead

`/openapi.json` is an OpenAPI 3.1 document with every route, schema, example and error code:

```sh
npx openapi-typescript "$NORIA_HR_BLOCKCHAIN_API_URL/openapi.json" -o noria-attest.d.ts
npx @openapitools/openapi-generator-cli generate -g python -o noria_attest_client \
  -i "$NORIA_HR_BLOCKCHAIN_API_URL/openapi.json"      # any other generator works too; needs Java
```

A generated client covers the HTTP calls. Keep the `payload_hash` function from above if you want to
check hashes on your side.

## Run it locally

Needs: Rust via `rustup` (`program/rust-toolchain.toml` pins stable and the `wasm32v1-none` target),
[Binaryen](https://github.com/WebAssembly/binaryen) `wasm-opt` on `PATH` (`brew install binaryen`),
Node.js 22, PostgreSQL 14 or newer, and the Vara node `gear` v2.1.1 or newer from
[get.gear.rs](https://get.gear.rs) (for example `gear-v2.1.1-aarch64-apple-darwin.tar.xz`) or the
`ghcr.io/gear-tech/node:v2.1.1` image.

### One command

```sh
GEAR_BIN=/path/to/gear scripts/e2e-local.sh
```

It builds the program, starts `gear --dev` on a temporary chain, starts a temporary Postgres (needs
`initdb` and `pg_ctl` on `PATH`; or set `DATABASE_URL`), deploys the program with `//Alice` as issuer,
starts the API, and runs `api/scripts/e2e.ts`: the whole API (spec section 10 example, idempotency,
409, 400, 401, list, get, verify), 10 events one at a time, then 1000 at once to measure throughput and
cost. After that `api/scripts/e2e-reconnect.ts` cuts the API's connection to the node twice through a
small proxy (`api/scripts/rpc-proxy.ts`) and checks that the bridge recovers without a restart.
Reports go to `e2e-report.json` and `reconnect-report.json` in the work directory the script prints.
`LOAD_EVENTS=0` skips the load test, `RECONNECT_CHECK=0` the outage check, `CONSOLE_SMOKE=1` adds a
browser test of the web console. Other options are at the top of the script.

### Step by step

Run from the repository root, with `gear` on `PATH`:

```sh
# 1. Build and test the program
cargo test --release --manifest-path program/Cargo.toml --workspace
# -> program/target/wasm32-gear/release/noria_attest.opt.wasm

# 2. Start a local Vara node (leave it running; it needs a few seconds for its first blocks)
gear --dev --tmp --rpc-port 9944 &

# 3. Create a Postgres database called "attest": with Docker
docker compose up -d postgres
#    or with a local Postgres:   createdb attest   (then DATABASE_URL below is postgres://$USER@127.0.0.1:5432/attest)

# 4. Install the bridge and deploy the program (//Alice is a dev-only account)
cd api
npm ci
export VARA_NETWORK=local VARA_RPC_URL=ws://127.0.0.1:9944
export ISSUER_SEED=//Alice SPENDER_SEED=//Alice//noria-spender
npm run admin -- deploy --out /tmp/noria-deploy.json
# -> { "program_id": "0x...", "block_number": 4, "cost_vara": "3.01...", ... }

# 5. Configure and start the API
export VARA_PROGRAM_ID=$(node -p 'require("/tmp/noria-deploy.json").program_id')
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/attest
export API_TOKENS=local-dev-token-0123456789
export EMPLOYEE_ID_HASH_SECRET=local-dev-secret-change-me-0123456789
npm run dev                         # issues the voucher on start, listens on :8080

# 6. In a second shell, from the repository root: send the spec example
curl -s localhost:8080/v1/saveevent -H 'Authorization: Bearer local-dev-token-0123456789' \
  -H 'Content-Type: application/json' -d @docs/example-event.json
```

The answer is `200` with `"status": "finalized"` after 11 to 14 seconds and `payload_hash`
`355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e`. Then open
<http://localhost:8080/> for the console, or carry on with
[Integrate in 15 minutes](#integrate-in-15-minutes). On a local node `explorer_url` is a Polkadot.js
Apps link to the block.

`docker compose --profile node up -d` starts Postgres, the API and a local Vara node together (the API
reads `.env`, so `cp .env.example .env` first). The program still has to be deployed before the API can
start (step 4).

## Run it on Vara mainnet

Every command runs from `api/` unless it says otherwise.

| You bring | Example | Goes into |
|---|---|---|
| RPC endpoint (`wss://`) | `wss://rpc.vara.network` (the default) or your provider's URL | `VARA_RPC_URL` (empty for the default) |
| VARA for the issuer | 40 VARA for a smoke test; see [Size the voucher](#size-the-voucher) | sent to the issuer address |
| Postgres database | `postgres://user:pass@db-host:5432/attest` | `DATABASE_URL`, **secret** |
| A host with HTTPS | [Railway](#railway), or any host in front of port 8080 | |

The steps create the rest: two wallets (`ISSUER_SEED`, `SPENDER_SEED`), a bearer token (`API_TOKENS`)
and the employee hash key (`EMPLOYEE_ID_HASH_SECRET`). All four are **secrets**: keep them in a `.env`
file on the server (git-ignored) or the host's secret store, never in git, tickets or chat.

### Step 1: build the program and install the bridge

From the repository root:

```sh
cargo build --release --manifest-path program/Cargo.toml
# -> program/target/wasm32-gear/release/noria_attest.opt.wasm
cd api && npm ci
```

### Step 2: create the two wallets and the secrets

```sh
npm run admin -- new-account     # the issuer
npm run admin -- new-account     # the spender
openssl rand -hex 32             # a bearer token for API_TOKENS
openssl rand -hex 32             # EMPLOYEE_ID_HASH_SECRET
```

`new-account` prints a `mnemonic` and a Vara `address` (starting with `kG`). Store both mnemonics in
your secret manager now; they are shown once. Any Vara or Substrate wallet works too (SubWallet,
Talisman, the Polkadot.js extension): `ISSUER_SEED` and `SPENDER_SEED` take a mnemonic or a secret URI.
A wallet that only exists as an encrypted keystore (a name plus a passphrase) cannot be used: export
its mnemonic or create a new account.

Put them in `.env` in the repository root (`cp ../.env.example ../.env`), mnemonics quoted:

```sh
VARA_NETWORK=mainnet
VARA_RPC_URL=                      # empty: wss://rpc.vara.network
ISSUER_SEED="word1 word2 ... word12"
SPENDER_SEED="word1 word2 ... word12"
VOUCHER_TARGET_BALANCE_VARA=12     # the small-budget profile; see "Size the voucher"
VOUCHER_MIN_BALANCE_VARA=4
ISSUER_RESERVE_VARA=11
API_TOKENS=<output of openssl rand -hex 32>
EMPLOYEE_ID_HASH_SECRET=<output of openssl rand -hex 32>
DATABASE_URL=postgres://user:pass@db-host:5432/attest
```

Always put the user name in `DATABASE_URL`: without one the client falls back to `$USER`, which
service managers may not set. Load the file for the next steps: `set -a; . ../.env; set +a`.

### Step 3: fund the issuer

Send VARA to the **issuer** address from an exchange or a wallet. The spender needs 0 VARA, on mainnet
too. Then check:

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

`npm run admin -- balance <address>...` checks any address without a seed.

### Step 4: deploy the program

```sh
npm run admin -- deploy
```

```json
{
  "program_id": "0x3b76...a73a",
  "extrinsic_hash": "0x02ff...5805",
  "block_hash": "0x85c6...980e",
  "block_number": 12345690,
  "explorer_url": "https://vara.subscan.io/extrinsic/0x02ff...5805",
  "admin": "kG... (the issuer)",
  "writers": ["kG... (the spender)"],
  "network": "mainnet",
  "cost_vara": "3.0107088532"
}
```

The issuer becomes the program admin and the spender its only writer. Put `program_id` into `.env` as
`VARA_PROGRAM_ID`, reload it, and check with `npm run admin -- info` (prints the admin, the writers
and `total_records: 0`).

Deploy once. A second `deploy` creates a second, empty program; the bridge only uses the one in
`VARA_PROGRAM_ID`. Options: `--wasm <path>`, `--writer <address>` (repeatable), `--out <file>`.

### Step 5: run the bridge

See [Hosting](#hosting). On start the bridge listens, connects to Vara, checks that the program exists
and that the spender is a writer, and issues the voucher (or finds the one it issued before). Its log
shows `voucher issued` and `bridge ready`.

### Step 6: send a first real event and check it

Use `docs/smoke-event.json`: a fake punch with a key NorIA never uses. Do not send the spec example to
mainnet; it would reserve `noria:hr:time_entry:99102:v1` forever.

```sh
curl -s https://<your-bridge-host>/v1/saveevent \
  -H "Authorization: Bearer $API_TOKENS" -H 'Content-Type: application/json' \
  -d @../docs/smoke-event.json
```

Expect `"status": "finalized"` after 11 to 18 seconds, `payload_hash`
`14b00d340e3e6dd98ea940a87efb7696a3ce1cec23ffaedcca9e1244dc2267c5`, and a `chain.explorer_url` like
`https://vara.subscan.io/extrinsic/0x...` (Subscan shows the `gearVoucher.call` extrinsic signed by
the spender; indexing can take a minute). Then:

```sh
curl -s https://<your-bridge-host>/v1/events/<event_id>/verify -H "Authorization: Bearer $API_TOKENS"
# -> "valid": true
curl -s https://<your-bridge-host>/v1/status -H "Authorization: Bearer $API_TOKENS"
# -> funding.voucher_balance_vara a little under 12, exhausted: false
```

For another smoke event change `idempotency_key` (for example `...:smoke-test:2:v1`). Then give each
client its base URL and its own token ([API tokens](#api-tokens)) and set up
[monitoring](#monitoring).

## Hosting

The bridge is one long-running process plus a Postgres database. **Run exactly one instance per
database**: it holds a Postgres advisory lock, and a second process exits with
`another bridge instance already holds the database lock`. One signer means one nonce sequence.

### Railway

The reference deployment. Railway builds `api/Dockerfile` and redeploys on every push to `main`.

1. **Before the first deploy**, do steps 1 to 4 of [Run it on Vara mainnet](#run-it-on-vara-mainnet)
   from a workstation: the bridge needs `VARA_PROGRAM_ID` and a funded issuer to start.
2. **Create the service:** New Project, Deploy from GitHub repo, pick this repository and the `main`
   branch. In the service settings set **Root Directory** to `api` (Railway then finds the
   `Dockerfile` there).
3. **Add Postgres:** New, Database, PostgreSQL, in the same project.
4. **Set the variables** on the bridge service, then deploy the staged changes:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (a reference to the Postgres service) |
   | `VARA_NETWORK` | `mainnet` |
   | `VARA_PROGRAM_ID` | the `program_id` from the deploy |
   | `ISSUER_SEED`, `SPENDER_SEED` | the mnemonics, without quotes |
   | `API_TOKENS` | one token per client, comma-separated |
   | `EMPLOYEE_ID_HASH_SECRET` | 32 or more random characters |
   | `VOUCHER_TARGET_BALANCE_VARA`, `VOUCHER_MIN_BALANCE_VARA`, `ISSUER_RESERVE_VARA` | see [Size the voucher](#size-the-voucher) |
   | `VARA_RPC_URL` | only for your own RPC provider |

   Do not set `PORT`: Railway provides it and the bridge listens on it.
5. **Expose it:** Settings, Networking, Generate Domain. Railway terminates HTTPS.
6. **Keep one signer:** one replica, Serverless off, and **no health check path**. With a health
   check Railway keeps the old deployment running until the new one answers, and the new one cannot
   start while the old one holds the database lock. Without it, Railway starts the new container and
   then stops the old one; if the new one is faster than that, it exits once with the lock message and
   the restart policy (On Failure, the default) starts it again.
7. **Deploys:** every push to `main` builds and deploys. Turn on "Wait for CI" so a commit with a red
   CI run is not deployed. Events accepted before a restart are in Postgres and are picked up again.
8. **Rollback:** Deployments, the menu on an earlier deployment, Rollback. It restores that
   deployment's image and variables, within the plan's image retention window (72 hours on Hobby);
   after that use Redeploy, which rebuilds it. A rollback does not touch Postgres or the chain:
   applied migrations stay applied and anchored records stay anchored. Before rolling back across a
   change in `api/migrations/`, check that the older code can read the newer schema.
9. **Spend cap caveat:** a Railway hard usage limit takes every workload in the workspace offline when
   it is reached, the bridge and Postgres included, until the limit is raised. Clients then get
   connection errors, not `503`. Prefer a soft limit (an email alert), and keep any hard limit well
   above a month's usage. Railway's bill is separate from the VARA the issuer spends.

### Docker

From the repository root:

```sh
docker build -t noria-vara-attest-api api
set -a; . ./.env; set +a
docker run -d --name noria-vara-attest --restart unless-stopped -p 8080:8080 \
  -e PORT -e API_TOKENS -e DATABASE_URL -e VARA_NETWORK -e VARA_RPC_URL -e VARA_PROGRAM_ID \
  -e GAS_PAYMENT_MODE -e ISSUER_SEED -e SPENDER_SEED -e EMPLOYEE_ID_HASH_SECRET \
  -e VOUCHER_TARGET_BALANCE_VARA -e VOUCHER_MIN_BALANCE_VARA -e ISSUER_RESERVE_VARA \
  noria-vara-attest-api
```

`-e NAME` without a value passes the variable from your shell, so quoted mnemonics arrive intact
(`docker run --env-file` would keep the quotes as part of the value). `DATABASE_URL` must be reachable
from inside the container. The image runs as a non-root user with a health check on `/health`, and
carries the admin commands: `docker run --rm -e VARA_NETWORK -e ISSUER_SEED -e SPENDER_SEED
noria-vara-attest-api node dist/scripts/admin.js balance`.

`docker compose up -d --build` runs Postgres and the bridge from `.env` (compose strips the quotes).
Its Postgres uses the password `postgres` and listens only on `127.0.0.1`: fine for a workstation, use
a managed database for production.

### Node directly

From `api/`, with `.env` loaded:

```sh
npm run build
npm start                 # node dist/src/index.js; keep it up with systemd, pm2 or similar
```

Put a reverse proxy with HTTPS in front of port 8080.

## Operations

### API tokens

`API_TOKENS` holds the bearer tokens the bridge accepts: comma-separated, at least 16 characters each.
The bridge reads it at start, so every change needs a restart (on Railway: edit the variable, deploy
the staged change).

- **Issue:** `openssl rand -hex 32`, append it to `API_TOKENS`, restart, hand the token to the client
  over a secure channel. One token per client system, so each can be revoked alone.
- **Rotate:** add the new token next to the old one and restart; switch the client; remove the old
  token and restart. No request fails in between.
- **Revoke:** remove the token and restart. Its requests then get `401`.

A token is not bound to a tenant: any valid token can write and read every tenant's events on that
bridge. Clients that must not see each other's data need separate bridges, each with its own database
and wallets. Reads are rate limited per token and writes per `tenant_id`.

### The sponsor wallet: fund, top up, withdraw

The issuer is the only account that needs VARA. `GET /v1/status` shows its address (`funding.issuer`)
and balances; `npm run admin -- balance` shows the same from any machine.

```mermaid
flowchart TD
  check(["Funding check"]) --> has{{"Live voucher for the spender?"}}
  has -- "yes" --> low{{"Balance below MIN?"}}
  has -- "no" --> can{{"Issuer holds TARGET above its reserve?"}}
  low -- "yes" --> top["Top up towards TARGET<br/>from what the issuer holds above its reserve"]
  top --> one{{"Voucher holds 1 VARA plus one message?"}}
  can -- "yes" --> issue["Issue a voucher of TARGET"]
  low -- "no" --> send(["Send messages"])
  one -- "yes" --> send
  issue --> send
  one -- "no" --> out["exhausted: true<br/>new events get 503 voucher_exhausted"]
  can -- "no" --> out
  out -. "VARA arrives at the issuer" .-> check
```

`TARGET` and `MIN` are `VOUCHER_TARGET_BALANCE_VARA` and `VOUCHER_MIN_BALANCE_VARA`; the reserve is
`ISSUER_RESERVE_VARA`. The check runs before sending (when the last one is older than 15 s), at least
every 60 s, and on `GET /v1/status`. It also prolongs the voucher by `VOUCHER_DURATION_BLOCKS` when
fewer than `VOUCHER_RENEW_BEFORE_BLOCKS` are left.

**Fund or top up:** send VARA on the Vara network to the issuer address. Nothing else: the bridge
notices within a minute (within seconds while it is exhausted), issues or tops up the voucher, and
carries on. No restart. Never fund the spender or the voucher directly.

**Withdraw:** VARA sits in two places. What the issuer holds can be sent anywhere. What the voucher
holds returns to the issuer only when the voucher is revoked, and the chain allows that only once the
voucher has expired or the spender has declined it. With
[`vara-wallet`](https://github.com/gear-foundation/vara-wallet) (`npm install -g vara-wallet`):

```sh
export VARA_WS=wss://rpc.vara.network      # a local node: ws://127.0.0.1:9944

# 1. Stop the bridge, or it will issue a new voucher. Read voucher_id and the spender address from
#    /v1/status first, or list them:
vara-wallet voucher list <spender address> --program <program id>

# 2. The spender declines the voucher. The voucher pays the fee, so the spender still needs no VARA.
VARA_MNEMONIC="$SPENDER_SEED" vara-wallet tx gearVoucher call '"<voucher id>"' '{"DeclineVoucher":null}'

# 3. The issuer revokes it: the voucher's whole balance returns to the issuer.
VARA_MNEMONIC="$ISSUER_SEED" vara-wallet voucher revoke <spender address> <voucher id>

# 4. Send VARA out of the issuer. Leave at least 1 VARA, or use --all to empty the account.
VARA_MNEMONIC="$ISSUER_SEED" vara-wallet transfer <destination address> <amount>
```

For a seed that is a secret URI use `VARA_SEED` in place of `VARA_MNEMONIC`. Each step costs a few
hundredths of a VARA. Rehearsed on a local node: a revoke before step 2 is refused (`Voucher still
valid`), step 3 returned the voucher's 298.29 VARA, and a restarted bridge issued a new voucher by
itself. To take out only part of the funds, skip steps 2 and 3 and transfer what the issuer holds
above `ISSUER_RESERVE_VARA`. A voucher that expires while the bridge is off is revoked by the bridge
at its next start.

### Size the voucher

The chain keeps an **existential deposit of 1 VARA** in every account, the voucher included; it cannot
pay for gas. Each message in flight is budgeted at what the chain holds for it: a 0.2 VARA fee
allowance plus its gas limit at the chain's value per gas, and never less than 0.5 VARA. So the bridge
stops when the voucher holds less than 1.5 VARA, and never spends the issuer below
`ISSUER_RESERVE_VARA` (or below 1.5 VARA).

| | Small budget: 40 VARA, about 100 events | About 1000 events a day |
|---|---|---|
| `VOUCHER_TARGET_BALANCE_VARA` | `12` | `300` (default) |
| `VOUCHER_MIN_BALANCE_VARA` | `4` | `100` (default) |
| `ISSUER_RESERVE_VARA` | `11` | `10` (default) |
| Fund the issuer with | 40 VARA | 313 VARA plus 241 to 330 VARA per day of traffic; about 10,000 for 30 days |
| Stays behind, not spent | 11 VARA in the issuer, 1 to 1.5 in the voucher | 10 VARA in the issuer, 1 in the voucher |

The small-budget profile is the one the mainnet smoke test ran with: the deploy (3.01 VARA) leaves
about 37, the bridge issues a 12 VARA voucher, and tops it back up to 12 whenever it drops below 4,
from what the issuer holds above 11. It recorded 100 events in a local rehearsal.

For another volume: events a day times the [cost per event](#costs) is the daily spend. Set the target
to about one day of spend, the minimum to about a third of the target (above 1.5), and fund the issuer
with the deploy (3.01, once) plus the target plus the reserve plus the days you want covered. Each
issue or top-up costs about 0.06 VARA in fees. The target and the reserve are floats, not costs: they
come back on [withdrawal](#the-sponsor-wallet-fund-top-up-withdraw). To change the profile later, edit
the three values and restart; the program and the voucher stay.

**When the money runs low:**

| `/v1/status` | Meaning | Effect |
|---|---|---|
| `funding.low_balance: true` | The voucher is below the minimum and the issuer cannot bring it back to the target. | Events still go out. `gas funding low` is logged on every check. Fund the issuer soon. |
| `funding.exhausted: true`, `accepting_events: false` | The voucher cannot pay one more message and the issuer cannot top it up. | New events get `503 voucher_exhausted` and are **not** stored. Events stored earlier stay queued and are retried. |

With the default profile and too little VARA (say 40), the bridge cannot issue the 300 VARA voucher:
it starts, reports `exhausted: true` with the reason in `funding.last_error`, and answers `503` until
the issuer is funded or the small-budget values are set.

### Monitoring

- `GET /health` (no token) is **liveness only**: `200 {"status":"ok"}` while the process runs and
  reaches Postgres, `503` otherwise. It says nothing about the Vara node or the funding.
- `GET /v1/status` (token) is the state to alert on:

| Field | Alert when |
|---|---|
| `accepting_events` | `false`: new events are refused with `503`. |
| `chain.connected` | `false`: the Vara node does not answer (`chain.unhealthy_since` says since when). The bridge reconnects by itself; see [Reliability](#reliability). The `funding` values are then the last ones read (`funding.checked_at` is the last attempt), and blocks and record count are left out. Before the first connection `funding` is left out too. |
| `funding.exhausted` | `true`: no VARA left to pay gas. Follow the runbook now. |
| `funding.low_balance` | `true`: fund the issuer soon. |
| `funding.issuer_balance_vara` | below a few days of spend. |
| `funding.last_error` | not `null`: the reason, in words. |
| `queue.failed` | above `0`: events gave up after `MAX_ATTEMPTS`. |
| `queue.queued` | keeps growing: events are waiting (funding, node trouble). |
| `finalized_block` | stops moving while `chain.connected` is `true`: finality is stalled. |

`/v1/status` also carries `gas_payment_mode`, `inflight`, `best_block`, `program_records`, and under
`funding` the issuer and spender addresses, `voucher_id`, `voucher_balance_vara`,
`voucher_expires_at_block` and `issuer_reserve_vara`. `chain` holds `connected`, `last_ok_at`,
`unhealthy_since`, `reconnects` and a fixed `last_error` text; the cause of a chain error is only in
the process log.

For scripts, read the chain through `/v1/status`, `/verify` or `npm run admin -- balance <address>`
(no secret needed). Subscan's pages are fine for people (`https://vara.subscan.io/account/<address>`),
but its API refuses requests without an API key. The bridge logs one JSON object per line to stdout.

### Runbook: VARA running out

Signs: `funding.low_balance` or `funding.exhausted` on `/v1/status`, `gas funding low` in the log,
clients getting `503 voucher_exhausted`.

1. Read `/v1/status`: `funding.issuer` is the address to fund, `funding.last_error` the reason.
2. Send VARA to the issuer: the [daily spend](#costs) times the days to cover, plus the voucher target
   and the reserve if they are not there yet.
3. Wait. The bridge re-checks at least once a minute (at once on the next request while exhausted),
   tops up or issues the voucher, and reports `exhausted: false`. Queued events go out at their next
   retry, at most `RETRY_MAX_MS` (5 minutes) plus jitter later.
4. Clients retry their `503`s with the same key and body. A `503` without an `event_id` stored nothing;
   with one, the event is queued. Events that ran out of retries (about two hours with the defaults)
   are `failed`; posting them again revives them.
5. If the voucher was revoked or expired meanwhile, the bridge issues a new one. If the spender was
   removed as a writer: `npm run admin -- add-writer <spender address>` with the issuer's seed.
6. Emergency: `GAS_PAYMENT_MODE=direct` and a restart make the issuer pay each message itself (as the
   program admin it may write).

Rehearsed on a local node with 40 VARA and the small-budget profile: after 100 events the bridge
answered `503` without storing anything; 10 more VARA were picked up within seconds with no restart.

## Configuration reference

All settings are environment variables, read in `api/src/config.ts`. The bridge never writes them to
disk or to its logs. `.env.example` is a starting point. Invalid values stop the bridge at start with
`invalid configuration` and the reason.

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `API_TOKENS` | required | yes | Comma-separated bearer tokens, at least 16 characters each. See [API tokens](#api-tokens). |
| `DATABASE_URL` | required | yes | Postgres connection string with an explicit user. Migrations run on start. |
| `VARA_PROGRAM_ID` | required | no | The deployed program id (`0x` + 64 hex). |
| `ISSUER_SEED` | required | yes | Mnemonic or secret URI of the project-funded wallet: program admin, funds the voucher (or pays every message in direct mode). |
| `SPENDER_SEED` | required in voucher mode | yes | Mnemonic or secret URI of the account that signs messages and spends the voucher. Needs 0 VARA. Must be a writer of the program. |
| `EMPLOYEE_ID_HASH_SECRET` | required | yes | At least 32 characters. Key for `employee_id_hash`. Keep it stable: changing it changes every later hash. |
| `VARA_NETWORK` | `local` | no | `local` or `mainnet`. Picks the default RPC and explorer. |
| `VARA_RPC_URL` | per network | no | `ws://127.0.0.1:9944` (local), `wss://rpc.vara.network` (mainnet). Set it to use your own provider. Must be a `ws://` or `wss://` URL. |
| `EXPLORER_URL_TEMPLATE` | per network | no | Template for `explorer_url` with `{extrinsic_hash}`, `{block_hash}`, `{block_number}`. Mainnet: `https://vara.subscan.io/extrinsic/{extrinsic_hash}`; local: Polkadot.js Apps for the block. `none` gives `null`. |
| `GAS_PAYMENT_MODE` | `voucher` | no | `voucher`, or `direct` (the issuer pays every message itself). |
| `VOUCHER_TARGET_BALANCE_VARA` | `300` | no | Balance a new or topped-up voucher gets. See [Size the voucher](#size-the-voucher). |
| `VOUCHER_MIN_BALANCE_VARA` | `100` | no | Top up when the voucher drops below this. Must be lower than the target. |
| `VOUCHER_DURATION_BLOCKS` | `403200` | no | Voucher lifetime (about 14 days at 3 s blocks). |
| `VOUCHER_RENEW_BEFORE_BLOCKS` | `28800` | no | Prolong when fewer blocks than this are left (about 1 day). |
| `ISSUER_RESERVE_VARA` | `10` | no | VARA the issuer always keeps; never less than 1.5. |
| `SAVE_WAIT_TIMEOUT_MS` | `30000` | no | How long `POST /v1/saveevent` waits before answering `202`. |
| `MAX_INFLIGHT` | `64` | no | Messages in flight at once. |
| `MAX_ATTEMPTS` | `30` | no | Attempts per event before it is marked failed. |
| `RETRY_BASE_MS` / `RETRY_MAX_MS` | `2000` / `300000` | no | Exponential backoff between attempts, with jitter. |
| `RATE_LIMIT_WRITES_PER_MINUTE` | `300` | no | Writes per tenant (`tenant_id`) per minute. |
| `RATE_LIMIT_READS_PER_MINUTE` | `1200` | no | Reads per token per minute. |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | no | HTTP listener. |

`npm run admin` reads only `VARA_NETWORK`, `VARA_RPC_URL`, `ISSUER_SEED`, `SPENDER_SEED`,
`VARA_PROGRAM_ID` and `EXPLORER_URL_TEMPLATE`.

## Costs

Every event is one `RecordTimeEvent` message: a transaction fee plus the gas the program uses.

**Measured on Vara mainnet** (2026-12-02, 21 events, from on-chain balance changes): **0.2412 VARA per
event** (0.2403 to 0.2426), program deploy 3.0107 VARA, voucher issue 0.063 VARA in fees. The local
dev node gives the same (0.2408): the fee for one voucher message is 0.1474 VARA on both, gas costs
10^-10 VARA per unit on both, and mainnet's fee multiplier was 1.0.

The program's gas grows a little with its log (measured with gtest,
[below](#gas-per-event-as-the-log-grows), not yet on mainnet):

| Part | VARA per event |
|---|---|
| Transaction fee (the same for every event) | 0.147 |
| Gas, empty log | 0.094 |
| Gas, once the log holds 10,000 or more records | about 0.16 to 0.18 |
| **Total, first days** | **about 0.24** |
| **Total, from then on** | **about 0.31 to 0.33** |

| At about 1000 events a day | VARA |
|---|---|
| Per day | about 241 at first, 310 to 330 once the log holds more than 10,000 records (about 10 days in) |
| Per 30 days | about 7,240 at first, up to about 10,000 |
| Per year | about 115,000, plus 3 once to deploy |

The gas limit sent with each message is 2 times the node's estimate (4 and 8 times on retries); unused
gas is refunded, so the limit does not change the cost. The fixed fee is about half of the cost; a
batch call would pay it once for many events, but it is not part of the spec and is not built.

## API reference

The full contract, with schemas and examples, is `GET /openapi.json`; the [web console](#web-console)
renders it. Every `/v1` route needs `Authorization: Bearer <token>`.

| Route | Purpose |
|---|---|
| `POST /v1/saveevent` | Record an event. `Prefer: respond-async` answers `202` at once. |
| `GET /v1/events/{event_id}` | One event: status, chain references, on-chain fields, the payload, attempts, last error. This is the `poll_url`. |
| `GET /v1/events` | List, newest first, with filters and paging. |
| `GET /v1/events/{event_id}/verify` | Compare the stored payload with the record in the program. |
| `GET /v1/status` | Operational state. See [Monitoring](#monitoring). |
| `GET /health`, `GET /openapi.json`, `GET /` | Liveness, the OpenAPI document, the console. No token. |

Errors share one shape:

```json
{ "status": "failed", "code": "chain_submission_failed", "message": "...", "retryable": true }
```

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `invalid_payload` | The body does not match the spec. `details` lists each problem. Do not retry. |
| 400 | `invalid_request` | Bad query parameters on `GET /v1/events`. `details` lists them. |
| 401 | `unauthorized` | Missing or unknown token. |
| 404 | `not_found` | No such event or route. |
| 409 | `idempotency_conflict` | The key was already used with a different payload (`payload_hash` is the stored one, `submitted_payload_hash` yours). |
| 429 | `rate_limited` | Too many requests; see `Retry-After`. |
| 500 | `internal_error` | Unexpected error. Retry. |
| 502 | `chain_submission_failed` | The chain write has not worked yet. The bridge keeps retrying; posting again is safe. `retryable: false` only if the program refused the event. |
| 502 | `chain_query_failed` | `/verify` could not read the chain. Retry. |
| 503 | `bridge_starting` | The bridge has just started and has no connection to the Vara node yet. Nothing was stored. Retry. |
| 503 | `voucher_exhausted` | No VARA left to pay gas. Without an `event_id` nothing was stored; with one, the event is queued (or revived on the next post once funding is back). Posting again is safe. |

### POST /v1/saveevent

Body: spec section 3.1 (see the [example](#integrate-in-15-minutes)). At most 256 KiB. Datetimes must
be UTC with a `Z`. Unknown fields are kept and hashed. Biometric-looking field names are rejected
anywhere in the body.

`200`, from the local quick start above:

```json
{
  "status": "finalized",
  "network": "vara",
  "event_id": "3828432c-f5ef-4001-b0e2-9c55d1fd5bde",
  "idempotency_key": "noria:hr:time_entry:99102:v1",
  "payload_hash": "355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e",
  "submitted_at": "2026-12-03T01:46:39.969Z",
  "confirmed_at": "2026-12-03T01:46:42.027Z",
  "finalized_at": "2026-12-03T01:46:51.045Z",
  "chain": {
    "block_number": 11,
    "block_hash": "0xb168e004474bb884e2d85004d8bb00862ff7e7ca30dd116a4fd97dfa00533453",
    "extrinsic_hash": "0x4f0c1d6175665d1a328520eebbe4f1ea075dd1f303a22b24b6b7d07a44887a98",
    "message_id": "0x1d8c39f9ce6e1004ca366a024a8274ba72e698afc103ed031b3a149575d59d85",
    "program_id": "0x76d0704a37c9659518f0d26066528cdfd6ae9c279f63bd8f76b125b3f23a366b",
    "explorer_url": "https://polkadot.js.org/apps/?rpc=ws%3A%2F%2F127.0.0.1%3A9944#/explorer/query/0xb168e004474bb884e2d85004d8bb00862ff7e7ca30dd116a4fd97dfa00533453"
  },
  "verification": { "merkle_root": null, "inclusion_proof": null }
}
```

On mainnet `explorer_url` is `https://vara.subscan.io/extrinsic/<extrinsic_hash>`. `status` is
`finalized` once the block is final, `confirmed` while it is not. `message_id` is the Gear message id.
`verification` is always `null`s; see [Choices](#choices-where-the-spec-is-open).

`202` (still working, or `Prefer: respond-async`):

```json
{
  "status": "pending",
  "network": "vara",
  "event_id": "80f698b3-ef22-4f94-9404-2d3f3940ddbc",
  "idempotency_key": "noria:hr:time_entry:99103:v1",
  "payload_hash": "a8a8ce4dbe7cb2fbcac3e9424125d7bedd693d9a51829efe8ac3fbc98a6bc9d9",
  "poll_url": "/v1/events/80f698b3-ef22-4f94-9404-2d3f3940ddbc"
}
```

`409` adds `event_id`, `idempotency_key`, the stored `payload_hash` and your
`submitted_payload_hash`.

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

Answers `{ "results": [...], "next_cursor": "..." | null }`. Each result has `event_id`, `status`,
`idempotency_key`, `payload_hash`, `tenant_id`, `time_entry_id`, `employee_user_id`, `event_kind`,
`event_type`, `occurred_at`, and `chain` with `block_number`, `extrinsic_hash` and `explorer_url`.

### GET /v1/events/{event_id}/verify

```mermaid
sequenceDiagram
  participant C as Client or auditor
  participant B as Bridge API
  participant DB as Postgres
  participant V as Vara node

  C->>B: GET /v1/events/{event_id}/verify
  B->>DB: load the stored payload and anchoring block
  B->>B: recompute payload_hash, employee_id_hash, event_type_code
  B->>V: Attest/GetRecord(idempotency_key) at the latest finalized block
  V-->>B: on-chain record (hash, time, employee hash, type code)
  B->>V: state root and Gear block counter of the anchoring block
  V-->>B: program_state_root, gear_block_height
  B-->>C: valid = every check passed, plus both hashes and the record
```

The answer (shortened; from the local quick start):

```json
{
  "valid": true,
  "payload_hash_on_chain": "355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e",
  "payload_hash_recomputed": "355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e",
  "anchored_at_block": 11,
  "program_state_root": "0x45babb9e0c9699e232a4f5f5ed31955432f247721a267d28eca935279540f7ac",
  "gear_block_height": 11,
  "notes": "Program 0x76d0…366b read with the Sails query Attest/GetRecord ... at finalized block #13 ...",
  "event_id": "3828432c-f5ef-4001-b0e2-9c55d1fd5bde",
  "idempotency_key": "noria:hr:time_entry:99102:v1",
  "program_id": "0x76d0704a37c9659518f0d26066528cdfd6ae9c279f63bd8f76b125b3f23a366b",
  "vara_network": "local",
  "explorer_url": "https://polkadot.js.org/apps/?rpc=...#/explorer/query/0xb168…3453",
  "checked_at_block": { "number": 13, "hash": "0xb267bee93a86a90a09e51d6e649d8ced05b7396151e77d1d751343581f071d4c" },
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
    "employee_id_hash": "0x79f5a3e676576f06e1549c3426531b45002a8b60f328b8c750ae2cb6a2315d5f",
    "event_type_code": 259,
    "recorded_at_block": 11,
    "recorded_at_ms": 1796262402000
  }
}
```

`valid` is `true` only when all seven checks pass. `anchored_at_block` is the block number where the
record was written and `program_state_root` that block's state root. The program's own
`recorded_at_block` (also `gear_block_height`) is Gear's block counter, not the block number: they are
equal on a local node, and on Vara mainnet the counter is 700 lower. `anchored_block_matches_gear_height`
confirms that Gear's counter at `anchored_at_block` equals the record's.

## Web console

The bridge serves a console at `/`, on the same origin as the API, so its URL is all a reader needs.

- **Overview**: what the system does, the network, the program id (with its Subscan page on mainnet),
  and live status: chain head, records in the program, voucher and issuer balances, and an estimate of
  the events left at the measured cost.
- **API reference**: every endpoint with parameters, examples and error codes, rendered from
  `/openapi.json`. Each has a "Send request" panel that calls the live API and shows the request, the
  status, the JSON answer and a curl command.
- **Record a punch**: builds a valid body with a fresh key (`console:hr:time_entry:{id}:v1`, which
  never collides with NorIA's keys) and follows it from pending to finalized. On mainnet it asks for a
  confirmation first, because the write is real.
- **Events** (filters and paging) and **Verify** (the verdict, both hashes, the anchoring block).

The overview and the reference need no token. For the rest, paste a bearer token once; it is kept in
the browser's local storage (with a Clear button) and sent only to this bridge. Nothing secret is
built into the page, and a Content-Security-Policy lets it load and call only its own origin. The
console is plain HTML, CSS and JavaScript in `api/web/` with no build step; the bridge reads it at
start. Screenshots are in [`docs/console/`](docs/console/).

## Hashing

### payload_hash

`payload_hash` = lowercase hex SHA-256 of the UTF-8 bytes of the JSON body, serialized with the JSON
Canonicalization Scheme, [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) (JCS):

- Object keys sorted by their UTF-16 code units (plain sorting for ASCII keys).
- No whitespace between tokens.
- Strings in the shortest JSON escaping (only `"`, `\` and control characters escaped).
- Numbers in the ECMAScript form (`1`, not `1.0`; `1e+21`). The spec's fields are integers, so this
  only matters for numbers inside `metadata`.
- **No salt.** Datetimes are hashed exactly as sent.

The hash covers the whole body exactly as sent, including `null` fields and extra fields. To check a
proof, hash the same JSON you sent. Working code is in [Client code](#client-code).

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

The bridge rejects bodies that two implementations could hash differently: integers beyond 2^53 - 1,
lone UTF-16 surrogates and NUL characters.

### employee_id_hash

The program stores a keyed hash of the employee, never the id itself:

```
tenant_key       = HMAC-SHA256(key = EMPLOYEE_ID_HASH_SECRET, msg = "noria-vara-attest/employee-id/v1/" + tenant_id)
employee_id_hash = HMAC-SHA256(key = tenant_key, msg = str(employee.user_id))
```

Employee ids are small numbers, so a plain hash could be reversed by trying them all. With the secret
(kept only in the bridge), the same employee always gets the same hash within a tenant, so records can
be grouped per employee, but nobody can tell who it is from the chain. The spec names
`employee_id_hash` without saying how to compute it; this fills that gap.

Test vector: secret `local-dev-secret-change-me-0123456789`, tenant `vann-sport-pueblito`, `user_id`
`441` gives `79f5a3e676576f06e1549c3426531b45002a8b60f328b8c750ae2cb6a2315d5f`.

### event_type_code and occurred_at_unix

`event_type_code = kind * 256 + type` (a `u16`). Unknown kinds and types use `0`.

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

- **Append only.** Records are never changed or deleted, not even by the admin. Each gets `seq` (a
  1-based counter) and the Gear block height and time it was written.
- Same key and same hash: succeeds with `already_recorded: true` and writes nothing. Same key,
  different hash: fails with `HashMismatch` (the bridge turns this into `409`).
- Only the admin (the deployer) and registered writers may record.
  `npm run admin -- add-writer <address>` and `remove-writer <address>` change writers (issuer seed
  and `VARA_PROGRAM_ID` needed).
- A key is 1 to 128 bytes. NorIA keys contain the `time_entry_id`, so every `TimeEventRecorded` event
  can be matched to the bridge's index.
- Records are stored in a map keyed by SHA-256 of the idempotency key. Fixed-size keys keep the gas
  per event nearly flat as the log grows. Each record takes roughly 200 bytes of program memory: 1000
  events a day is about 75 MB a year.

Build and test: `cargo test --release --manifest-path program/Cargo.toml --workspace`. The build also
regenerates the IDL; CI checks that `api/idl/noria_attest.idl` matches it. The gas benchmark is kept
out of the normal run: `cargo test --release --test gas_growth -- --ignored --nocapture` (in
`program/`; `GAS_GROWTH_MAX=400000` for the long version).

## Reliability

- **One serialized queue per signer.** Every transaction from an account goes through one queue that
  assigns nonces in order, so many messages can be in flight without nonce clashes. On a rejected
  transaction the queue reads the nonce from the chain again.
- **Retries.** Failed attempts (transaction dropped, out of gas, funding) are retried with exponential
  backoff and jitter, up to `MAX_ATTEMPTS`. Because the program is idempotent, a retry can never
  record an event twice or with a different hash.
- **Gas budget.** The funding manager counts every message in flight at what the chain holds for it
  (see [Size the voucher](#size-the-voucher)). Retries raise the gas limit (2, 4, then 8 times the
  estimate), so they count more. When the rest of the voucher is held by messages not yet in a block,
  new messages wait instead of failing in their block and still paying the fee.
- **Finality.** A background loop marks events `finalized` once their block is final, and requeues any
  event whose block was replaced by a fork.
- **Lost node connection.** The bridge probes the Vara node every 5 s. If the node does not answer for
  30 s (a network or DNS outage, a node restart), the bridge opens a new connection, retrying with
  backoff up to once a minute for as long as the outage lasts. No restart is needed. Meanwhile
  `/v1/status` shows `chain.connected: false`, new events are accepted and queued, and queued events
  wait without using up attempts. When the node answers again, funding is re-read and the queue
  resumes; transactions that were waiting on the old connection are retried.
- **Node unreachable at start.** The bridge listens at once and keeps trying to connect. Until the
  first connection `/health` answers as usual, `/v1/status` shows `chain.connected: false`, and every
  other `/v1` route answers `503 bridge_starting`. Configuration errors still end the process at
  start: a `VARA_RPC_URL` that is not a `ws://` or `wss://` URL, a missing or invalid
  `api/idl/noria_attest.idl`, a `VARA_PROGRAM_ID` that does not exist on the network, or a sender that
  is not the program's admin or a writer. `npm run admin` makes one attempt and exits with the
  connection error.
- **Restarts.** Events in flight when the process stops are picked up again on start. Nothing is lost:
  an event is stored in Postgres before anything is sent.
- **One instance.** One bridge per database, enforced by a Postgres advisory lock. 1000 events a day
  is far below what one instance handles (the load test recorded 46 events per second).

## Security

- **Secrets.** `ISSUER_SEED` controls the funds and the program's admin rights. `SPENDER_SEED` can
  write records. `EMPLOYEE_ID_HASH_SECRET` protects employee identities on chain. `API_TOKENS` and
  `DATABASE_URL` guard the API and the index. Keep them in the environment or a secret store only.
  `.env` is git-ignored; only `.env.example`, with placeholders, is in this public repository.
- **Keep the issuer lean.** Fund it for the coming days or weeks, not a year, and alert on its
  balance.
- **Only hashes go on chain.** The chain is public and permanent: it holds the payload hash, a keyed
  employee hash, the event time, an event type code and the idempotency key. Biometric-looking fields
  are refused with `400`.
- **Postgres holds personal data** (names, employee numbers, devices) and the original payloads, which
  are needed to show that a hash matches. Restrict access, encrypt at rest and back it up.
- **Transport.** Expose the bridge only through HTTPS. Tokens are compared in constant time. Use one
  token per client ([API tokens](#api-tokens)).
- **Program rights.** The admin can add and remove writers but cannot change or delete records.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Bridge exits with `invalid configuration` | The message names the variable. See [Configuration reference](#configuration-reference). |
| `VARA_NETWORK must be one of local, mainnet` | Only those two are supported. |
| `program 0x... does not exist on mainnet` | `VARA_PROGRAM_ID` is mistyped or from another chain, or `VARA_RPC_URL` points at another chain. |
| `kG... is not the admin or a writer of program ...` | `SPENDER_SEED` is not the account the program was deployed for. `npm run admin -- add-writer <spender address>` with the issuer's seed, or fix the seed. |
| `another bridge instance already holds the database lock` | A second bridge uses the same database. Run exactly one. During a redeploy this can appear once while the old container stops; see [Railway](#railway). |
| `exhausted: true` right after start, `last_error` says it cannot fund a new voucher | The issuer holds less than the voucher target plus the reserve. Fund it, or use the [small-budget profile](#size-the-voucher). |
| Deploy fails with `Inability to pay some fees` | The issuer has too little VARA. `npm run admin -- balance`. |
| `1010: Invalid Transaction: Inability to pay some fees` in the bridge log | The voucher or issuer is empty. Follow the [runbook](#runbook-vara-running-out). |
| `chain.connected: false`, or `503 bridge_starting` | The Vara node does not answer; the bridge keeps reconnecting. Check `VARA_RPC_URL`: `curl -s -H 'Content-Type: application/json' -d '{"id":1,"jsonrpc":"2.0","method":"system_chain","params":[]}' https://rpc.vara.network` prints `Vara Network`. |
| `status` stays `confirmed` for minutes | Finality is stalled on the node; the bridge marks events `finalized` when it resumes. |
| Subscan says the extrinsic is not found | Indexing lags by a minute or two. On a local node, links go to Polkadot.js Apps instead. |
| `gas estimation failed` on a fresh local node | The dev node needs a couple of blocks first. Wait a few seconds. |
| `/verify` gives `anchored_block_matches_gear_height: false` with every other check true | An event recorded before the anchoring-block fix and confirmed on a retry. The record is intact. Candidates: `SELECT event_id FROM events WHERE attempts > 1 AND gear_block_height IS NOT NULL`. |
| Program build fails | Install `wasm-opt` (Binaryen) and let rustup install the `wasm32v1-none` target. |
| `api/idl/noria_attest.idl is out of date` | The program interface changed. Copy `program/target/wasm32-gear/release/noria_attest.idl` to `api/idl/`. |

## Tests and measured results

**Program.** `cargo test --release --workspace` in `program/` runs 5 gtests and 2 unit tests: a writer
appends an event and it is emitted; the same key and hash again is a no-op; a different hash for the
same key is rejected; only the admin and writers can record and manage writers; empty and too-long
keys are rejected.

**API.** `npm test` in `api/` runs the hashing test vectors, body validation, the rate limiter, token
matching and cursors, the configuration (network presets, budget profiles) and account generation, the
funding manager against a fake chain (existential deposit, top-ups, messages in flight, direct mode,
the re-read after a reconnect), the node connection watchdog with fake clients, and HTTP tests against
a real Postgres with a fake chain: every status code of `saveevent`, list filters and paging, get,
`/verify` (valid, tampered chain record, edited payload), `/openapi.json` against the routes the API
serves, and the console's security headers. The HTTP tests need `TEST_DATABASE_URL` and are skipped
without it.

**End to end on a local node** (`scripts/e2e-local.sh`, `gear` v2.1.1, a laptop):

| Check | Result |
|---|---|
| Deploy the program | 3.01 VARA |
| Spec section 10 example | `200 finalized` after 11 to 13 s, `payload_hash` `355f70c0...2180e` |
| Same key: same payload / different payload | `200` with the same `event_id` / `409 idempotency_conflict` |
| Bad datetime / biometric field / no token | `400` / `400` / `401` |
| Get, list with each filter, `/verify` | found, found, `valid: true` |
| 10 saves, one at a time, each waiting for finality | 12.0 s per save, 0.2409 VARA per event |
| 1000 events from 50 parallel clients (`Prefer: respond-async`) | all accepted in 0.46 s; all finalized after 34 s; 46 events per second on chain; 0 retries, 0 failures; 3 voucher top-ups; 0.2718 VARA per event |
| Node connection cut for 45 s (refused, then silent) | recovered without a restart |

**Smoke test on Vara mainnet** (2026-12-02; issuer funded with 40 VARA, spender with 0, the
small-budget profile):

| Check | Result |
|---|---|
| Deploy the program / issue the 12 VARA voucher | 3.0107 VARA / 0.063 VARA in fees |
| Spec section 10 example | `200 finalized` in 16.2 s; hash equal to an independent recompute |
| Same key: same payload / different payload | `200` with the same `event_id` / `409 idempotency_conflict` |
| 20 more events (5 kinds, 8 types, 2 tenants, voids, replaced records) | all `200 finalized`, every hash matches a local recompute |
| Synchronous save time | 11.2 to 17.6 s, median 16.1 s (no `202` with the 30 s default) |
| Get, list with 7 filters, `/verify`, no token | found, found, `valid: true`, `401` |
| `kill -9` of the bridge | restarted, found and reused the voucher |
| Cost per event | 0.2412 VARA average (0.2403 to 0.2426) |

**40 VARA drills on a local node** (the mainnet steps with `VARA_NETWORK=mainnet` and
`VARA_RPC_URL=ws://127.0.0.1:9944`, two new accounts, exactly 40 VARA, events until the money ran
out):

| | Small budget (12 / 4 / 11) | Tighter (30 / 5 / 2) |
|---|---|---|
| After the voucher was issued | issuer 24.93 VARA, as on mainnet | issuer 6.93, voucher 30 |
| Events until the money ran out | **100** finalized | **135** finalized |
| At the end | issuer 10.95, voucher 1.14; `exhausted: true`; new events `503` without `event_id` | issuer 1.95, voucher 1.07; same |
| 10 VARA sent to the issuer | picked up within seconds, no restart | same |

### Gas per event as the log grows

Gas for one `RecordTimeEvent`, averaged over 20 events, measured with gtest
(`program/tests/gas_growth.rs`). Records are stored under SHA-256 of their key; the first version used
the string keys:

| Records already stored | String keys | Hashed keys (current) |
|---:|---:|---:|
| 0 | 0.94 B | 0.94 B |
| 1,000 | 1.37 B | 1.48 B |
| 10,000 | 2.03 B | 1.76 B |
| 40,000 | 2.53 B | 1.57 B |
| 100,000 | 2.52 B | 1.83 B |
| 200,000 | | 1.67 B |
| 400,000 | | 1.66 B |

One gas unit costs 10^-10 VARA, so 1.7 B gas is 0.17 VARA.

## Repository layout

```
.
├── README.md                  this guide
├── AGENTS.md                  orientation for coding agents
├── .env.example               configuration template (placeholders only)
├── docker-compose.yml         Postgres + bridge (+ local Vara node with --profile node)
├── docs/
│   ├── example-event.json     spec section 10 example (hash test vector; local use only)
│   ├── smoke-event.json       first event for mainnet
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
    │   ├── networks.ts        local and mainnet presets (RPC, explorer)
    │   ├── canonical.ts       RFC 8785, payload_hash, employee_id_hash, event_type_code
    │   ├── validation.ts      request body rules
    │   ├── chain.ts           Vara access: messages, vouchers, queries, signer queue
    │   ├── connection.ts      node connection watchdog: probe, reconnect, backoff
    │   ├── dispatcher.ts      queue, retries, finality
    │   ├── funding.ts         voucher issue, top-up, prolong, exhaustion
    │   ├── db.ts              Postgres index
    │   └── http-util.ts, log.ts, paths.ts
    ├── scripts/
    │   ├── admin.ts           npm run admin: new-account, balance, deploy, info, add-writer, remove-writer
    │   ├── e2e.ts             end-to-end checks and load test (used by scripts/e2e-local.sh)
    │   ├── e2e-reconnect.ts   outage and recovery check, through rpc-proxy.ts
    │   ├── console-smoke.ts   browser smoke test of the web console (CONSOLE_SMOKE=1)
    │   └── migrate.ts         npm run migrate (the bridge also migrates on start)
    ├── migrations/            SQL
    ├── idl/noria_attest.idl   program interface used by the bridge
    ├── web/                   web console: plain HTML, CSS and JavaScript, no build step
    ├── test/                  node:test suites
    └── Dockerfile             the image Railway builds
```

## Choices where the spec is open

- **merkle_root and inclusion_proof are `null`.** Each event is its own message and is stored under
  its key in the program, so there is no batch tree to prove membership in. The proof is the program
  state itself: `/verify` reads the record from the chain and compares hashes, and anyone can repeat
  that with the IDL and a public RPC node.
- **program_state_root** is the state root of the block where the record was written
  (`anchored_at_block`, a block number; the program's `recorded_at_block` is Gear's block counter).
- **409 only for a different payload.** The same key with the same payload returns `200` and the same
  event (the spec's NorIA logic treats that case as success anyway).
- **Responses carry extra fields** (`network`, `idempotency_key`, `attempts`, on-chain values,
  `checks` in `/verify`). The spec's fields are all present with the spec's names and meaning.
- **Rejected input.** Biometric-looking field names, integers beyond 2^53 - 1, lone surrogates and NUL
  characters get `400`, so that no biometric data reaches the chain and every hash can be reproduced.
- **`Prefer: respond-async`** is optional; without it the bridge waits for the result as the spec
  describes.
