# noria-vara-attest

An HTTP bridge that anchors HR time events (clock-ins, breaks, clock-outs) from the NorIA ERP on the
[Vara Network](https://vara.network/). NorIA posts each event to the bridge. The bridge hashes it,
records the hash in a small Gear program on Vara, and gives back chain references that anyone can
check later. Gas is paid by one wallet that the project owners fund. Employees and NorIA never hold
VARA or keys.

It implements the "HR attendance blockchain bridge, Vara integration spec" (called "the spec" below).

- `program/`: the on-chain program (Rust, [Sails](https://github.com/gear-tech/sails), tested with gtest).
- `api/`: the bridge service (TypeScript, Node 22, Hono, sails-js, @gear-js/api, Postgres).
- `scripts/e2e-local.sh`: one command that runs everything against a throwaway local Vara node.

## Contents

1. [How it works](#how-it-works)
2. [Local quick start](#local-quick-start)
3. [Configuration](#configuration)
4. [API reference](#api-reference)
5. [Hashing](#hashing)
6. [The Vara program](#the-vara-program)
7. [Gas: voucher and funding](#gas-voucher-and-funding)
8. [Runbook: VARA running out](#runbook-vara-running-out)
9. [Reliability](#reliability)
10. [Tests and measured results](#tests-and-measured-results)
11. [Deployment notes](#deployment-notes)
12. [Choices where the spec is open](#choices-where-the-spec-is-open)

## How it works

```
 NorIA ERP                         Bridge API (api/)                                Vara network
 ---------                         -----------------                                ------------
 POST /v1/saveevent  ---Bearer--->  1. validate the body, reject biometric fields
                                    2. payload_hash = SHA-256(RFC 8785 JSON)
                                    3. store in Postgres (idempotency_key is unique)
                                    4. dispatcher, one queue per signer:
                                       RecordTimeEvent ----- gearVoucher.call ------> NoriaAttest program
                                       (spender signs, voucher pays gas)              stores the hash,
                                    5. read the reply, wait for finality <---------- emits TimeEventRecorded
                    <--200/202---   6. answer with block, extrinsic, explorer link

 GET /v1/events ...  ------------>  Postgres index (filters, pagination)
 GET .../verify      ------------>  Sails query GetRecord at the finalized block ---> program state

                                    Funding manager: the issuer wallet (project funded)
                                    issues, tops up and prolongs the spender's voucher
```

What goes on chain for each event is only: the idempotency key, the payload hash, the event time,
a keyed hash of the employee id, and a small event type code. Names, employee numbers, devices and
the rest of the payload stay in NorIA and in the bridge's Postgres index.

Writes are idempotent at three levels. NorIA sends an `idempotency_key`. The bridge's database has a
unique index on it. The program itself refuses a second hash for the same key. Sending the same
event twice always gives the same `event_id` and writes the chain once.

By default `POST /v1/saveevent` waits up to `SAVE_WAIT_TIMEOUT_MS` (30 s) for the event to be
included and finalized, then answers `200` with `finalized` (or `confirmed` if finality is still
pending). If the time runs out first it answers `202 pending` with a `poll_url`, and a background
worker keeps going with retries and backoff. A caller can ask for the `202` straight away with the
header `Prefer: respond-async`.

## Local quick start

### Requirements

- Rust with `rustup` (the toolchain and the `wasm32v1-none` target come from `program/rust-toolchain.toml`)
  and [Binaryen](https://github.com/WebAssembly/binaryen) `wasm-opt` on the `PATH`.
- Node.js 22 and npm.
- PostgreSQL 14 or newer (or Docker).
- The Vara node binary `gear` v2.1.1 or newer, the same runtime as Vara mainnet. Download it from
  [get.gear.rs](https://get.gear.rs) (for example `gear-v2.1.1-aarch64-apple-darwin.tar.xz`) or use
  the `ghcr.io/gear-tech/node:v2.1.1` image.

### One command

```sh
GEAR_BIN=/path/to/gear scripts/e2e-local.sh
```

The script builds the program, starts `gear --dev` with a temporary chain, starts a temporary
Postgres (or uses `DATABASE_URL`), deploys the program with `//Alice` as the admin and funding
wallet, starts the API, and runs `api/scripts/e2e.ts`. That script checks the whole API (including
the spec section 10 example, idempotency, 409, list, get and verify), sends 10 events one at a time
the way NorIA would, and then sends 1000 events at once to measure throughput and cost. Set
`LOAD_EVENTS=0` to skip the load test. The report is written to
`e2e-report.json` in the work directory the script prints.

### Step by step

```sh
# 1. Build and test the program
cargo test --release --manifest-path program/Cargo.toml --workspace
# -> program/target/wasm32-gear/release/noria_attest.opt.wasm and noria_attest.idl

# 2. Start a local Vara node and Postgres
gear --dev --tmp --rpc-port 9944 &
docker compose up -d postgres            # or any Postgres; the API runs migrations on start

# 3. Deploy the program (ISSUER_SEED becomes admin; SPENDER_SEED's account becomes the writer)
cd api && npm ci
VARA_RPC_URL=ws://127.0.0.1:9944 ISSUER_SEED=//Alice SPENDER_SEED=//Alice//noria-spender \
  npm run admin -- deploy
# -> { "program_id": "0x...", ... }

# 4. Configure and start the API
cp ../.env.example .env                  # set VARA_PROGRAM_ID, VARA_RPC_URL=ws://127.0.0.1:9944, DATABASE_URL
set -a; . ./.env; set +a
npm run dev                              # issues the voucher on first start

# 5. Send an event
curl -s localhost:8080/v1/saveevent -H "Authorization: Bearer $API_TOKENS" \
  -H 'Content-Type: application/json' -d @../docs/example-event.json
```

`docker compose --profile node up -d` starts Postgres, the API and a local Vara dev node together.
The program still has to be deployed first (step 3, with `VARA_RPC_URL=ws://127.0.0.1:9944`).

## Configuration

All settings come from environment variables. Keys and secrets are only read from the environment
and are never written to disk or logs. `.env.example` has a starting point.

| Variable | Default | Meaning |
|---|---|---|
| `API_TOKENS` | required | Comma-separated bearer tokens, at least 16 characters each. One per client (NorIA). |
| `DATABASE_URL` | required | Postgres connection string. Migrations run on start. |
| `VARA_PROGRAM_ID` | required | The deployed program id (`0x` + 64 hex). |
| `ISSUER_SEED` | required | Mnemonic or secret URI of the project-funded wallet. Pays for the voucher (voucher mode) or for every message (direct mode). |
| `SPENDER_SEED` | required in voucher mode | Service account that signs messages and spends the voucher. Needs no VARA of its own. Must be a writer of the program. |
| `EMPLOYEE_ID_HASH_SECRET` | required | At least 32 characters. Key for `employee_id_hash`. Keep it stable and private. |
| `VARA_NETWORK` | `local` | `local`, `testnet` or `mainnet`. Picks the default RPC and explorer. |
| `VARA_RPC_URL` | per network | `ws://127.0.0.1:9944`, `wss://testnet.vara.network`, `wss://rpc.vara.network`. |
| `EXPLORER_URL_TEMPLATE` | per network | Template for `explorer_url` with `{extrinsic_hash}`, `{block_hash}`, `{block_number}`. Mainnet: `https://vara.subscan.io/extrinsic/{extrinsic_hash}`, testnet: `https://vara-testnet.subscan.io/extrinsic/{extrinsic_hash}`, local: Polkadot.js Apps for the block. `none` gives `null`. |
| `GAS_PAYMENT_MODE` | `voucher` | `voucher` or `direct`. See [Gas](#gas-voucher-and-funding). |
| `VOUCHER_TARGET_BALANCE_VARA` | `300` | Balance a new or topped-up voucher gets. |
| `VOUCHER_MIN_BALANCE_VARA` | `100` | Top up when the voucher drops below this. |
| `VOUCHER_DURATION_BLOCKS` | `403200` | Voucher lifetime (about 14 days at 3 s blocks). |
| `VOUCHER_RENEW_BEFORE_BLOCKS` | `28800` | Prolong when fewer blocks than this are left (about 1 day). |
| `ISSUER_RESERVE_VARA` | `10` | VARA the issuer always keeps (for its own fees). |
| `SAVE_WAIT_TIMEOUT_MS` | `30000` | How long `POST /v1/saveevent` waits before answering `202`. |
| `MAX_INFLIGHT` | `64` | Messages in flight at once. |
| `MAX_ATTEMPTS` | `30` | Attempts per event before it is marked failed. |
| `RETRY_BASE_MS` / `RETRY_MAX_MS` | `2000` / `300000` | Exponential backoff between attempts (with jitter). |
| `RATE_LIMIT_WRITES_PER_MINUTE` | `300` | Writes per tenant (`tenant_id`) per minute. |
| `RATE_LIMIT_READS_PER_MINUTE` | `1200` | Reads per token per minute. |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | HTTP listener. |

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
  "event_id": "4f4a0764-4e59-47b6-8064-13085081af28",
  "idempotency_key": "noria:hr:time_entry:99102:v1",
  "payload_hash": "355f70c06265d2e33acc413ef03c47c23a942b487ef88de5eca747553ad2180e",
  "submitted_at": "2026-12-02T08:16:31.659Z",
  "confirmed_at": "2026-12-02T08:16:33.014Z",
  "finalized_at": "2026-12-02T08:16:44.070Z",
  "chain": {
    "block_number": 6,
    "block_hash": "0x5fb3a10a3213c19c79d5d851aa68fa7e06c0471e4787f0fe3ee74058d6a98eba",
    "extrinsic_hash": "0x471f504b5bc1308e962d5027674f40eb769918eeaf8f51de8866379e521b3608",
    "message_id": "0x3a7a6df3d8c9d52544669dcdd32d7325bede819db74c2628bc04b01bff4f9099",
    "program_id": "0x08d5107905fbad76706993ccdc0f80474631c075ae1eff17712f00460af2405a",
    "explorer_url": "https://polkadot.js.org/apps/?rpc=ws%3A%2F%2F127.0.0.1%3A19944#/explorer/query/0x5fb3a10a3213c19c79d5d851aa68fa7e06c0471e4787f0fe3ee74058d6a98eba"
  },
  "verification": {
    "merkle_root": null,
    "inclusion_proof": null
  }
}
```

This is the real answer from the local end-to-end run (so `explorer_url` points at Polkadot.js Apps for
the local node; on mainnet and testnet it is a Subscan link).

- `status`: `finalized` once the block is final (finality follows a few blocks behind; about 10
  seconds on the dev node), `confirmed` if it is in a block that is not final yet, `pending` with HTTP `202` while the bridge is still working.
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

`/health` (no token) answers `200` when the database is reachable. `/v1/status` shows the gas mode,
the issuer and voucher balances, whether funding is low or exhausted, the queue by status, the
latest and finalized block, and the number of records in the program. Point monitoring at it.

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
- No salt. Datetimes are hashed exactly as sent, and the bridge requires them in UTC with a `Z`.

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

- Append only: records are never changed or deleted. Each gets `seq`, a 1-based counter, and the
  block height and time it was written.
- Same key and same hash: succeeds with `already_recorded: true` and writes nothing.
- Same key, different hash: fails with `HashMismatch` (the bridge turns this into `409`).
- Only the admin (the deployer) and registered writers may record. The bridge's sender is a writer.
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

## Gas: voucher and funding

Two accounts, both configured only through the environment:

- **Issuer** (`ISSUER_SEED`): the wallet the project owners fund with VARA. It deploys the program
  (and is its admin) and pays for everything.
- **Spender** (`SPENDER_SEED`): a service account with no VARA. It signs the `RecordTimeEvent`
  messages and is the program's writer.

In the default `voucher` mode the issuer gives the spender a
[gas voucher](https://wiki.vara.network/docs/api/vouchers) that only works for this program. Each
message is sent with `api.voucher.call`, so the voucher pays the fee and the gas. The funding manager
in the bridge:

- finds the existing voucher on start, or issues one with `VOUCHER_TARGET_BALANCE_VARA`;
- counts what each message may cost, checks balances every 15 seconds and whenever that count gets
  near `VOUCHER_MIN_BALANCE_VARA`, and tops the voucher up to the target from the issuer;
- prolongs the voucher before it expires, issues a new one if it is gone, and returns the balance of
  expired vouchers to the issuer;
- marks funding as exhausted when the voucher cannot pay for one more message and the issuer cannot
  top it up. New events then get `503 voucher_exhausted` without an `event_id` and are not stored.
  A `503 voucher_exhausted` with an `event_id` is for an event that is already stored. Events accepted
  before funding ran out keep being retried with backoff (for about two hours with the default
  `MAX_ATTEMPTS` and `RETRY_MAX_MS`). After that they are marked failed, and posting them again once
  funding is back revives them.

`GAS_PAYMENT_MODE=direct` skips the voucher: the issuer signs and pays for every message itself
(and must then be a writer; with `npm run admin -- deploy` it is the admin, which may also write).
Use it if vouchers are unavailable or for debugging. Funding is exhausted when the issuer's balance
minus `ISSUER_RESERVE_VARA` cannot pay one more message.

Cost per event was measured on a local dev node, which runs the same runtime as Vara mainnet. See
[Tests and measured results](#tests-and-measured-results). The gas limit sent with each message is
2 times the node's estimate (4 times and 8 times on retries). Unused gas is refunded, so the limit
does not change the cost.

## Runbook: VARA running out

Signs: `/v1/status` shows `funding.low_balance: true` or `funding.exhausted: true`, the logs say
`gas funding low`, and NorIA gets `503 voucher_exhausted`.

1. Check `GET /v1/status`: `funding.issuer` is the issuer address, `issuer_balance_vara` and
   `voucher_balance_vara` the balances, `last_error` the reason.
2. Send VARA to the issuer address (`funding.issuer`). Plan for the
   [cost per 1000 events](#deployment-notes) times the expected volume, plus
   `VOUCHER_TARGET_BALANCE_VARA` and `ISSUER_RESERVE_VARA`.
3. Nothing else is needed. The bridge checks again at least once a minute (and at once on the next
   request or `/v1/status` call), tops up or issues the voucher, and `/v1/status` shows
   `exhausted: false`. Queued events go out at their next retry, at most `RETRY_MAX_MS` (5 minutes)
   later.
4. NorIA retries its `503`s (same `idempotency_key`), and each gets its normal answer.
5. If the voucher was revoked or expired while the bridge was off, the bridge issues a new one by
   itself. If the spender was removed as a writer, run `npm run admin -- add-writer <spender address>`
   with the issuer's seed.
6. Emergency: set `GAS_PAYMENT_MODE=direct` and restart to pay from the issuer directly
   (the issuer must be the admin or a writer).

To avoid this, alert on `funding.low_balance` and keep the issuer balance above a few days of use.

## Reliability

- **One serialized queue per signer.** Every transaction from an account goes through one queue that
  assigns nonces in order, so many messages can be in flight at once without nonce clashes. On a
  rejected transaction the queue reads the nonce from the chain again.
- **Retries.** Failed attempts (node unreachable, transaction dropped, out of gas, funding) are
  retried with exponential backoff and jitter, up to `MAX_ATTEMPTS`. Because the program is
  idempotent, a retry can never record an event twice or with a different hash.
- **Finality.** A background loop marks events `finalized` once their block is final, and requeues
  any event whose block was replaced by a fork.
- **Restarts.** Events in flight when the process stops are picked up again on start. Nothing is
  lost: an event is stored in Postgres before anything is sent.
- **One instance.** Only one bridge process may send for a database (a Postgres advisory lock enforces
  this), because one signer means one nonce sequence. 1000 events a day is far below what one
  instance handles.

## Tests and measured results

### Program

`cargo test --release --workspace` in `program/` runs 5 gtests and 2 unit tests: a writer appends
an event and it is emitted; sending the same key and hash again is a no-op; a different hash for the
same key is rejected; only the admin and writers can record and manage writers; empty and too-long
keys are rejected.

### API

`npm test` in `api/` runs 39 tests: the hashing test vectors (RFC 8785 examples and the spec
example), body validation (including impossible calendar dates), the rate limiter, token matching and cursors, plus HTTP tests against a
real Postgres with a fake chain: the 200 response shape, an idempotent resend, 409, 202 with
`poll_url`, 502 then recovery, 503 (before storing and after), an on-chain conflict, 400, 401, 429
per tenant, list filters (including impossible dates) and paging, get and 404, and `/verify` (valid, tampered chain record, edited
payload). Set `TEST_DATABASE_URL` to run the HTTP tests; without it they are skipped.

### End to end on a local Vara node

`scripts/e2e-local.sh` with the `gear` v2.1.1 dev node (the runtime version of Vara mainnet), run on
2026-12-02 on a laptop:

| Check | Result |
|---|---|
| Deploy the program | 3.01 VARA |
| Spec section 10 example | `200 finalized` after 12.4 s, `payload_hash` `355f70c0...2180e` as computed locally |
| Same key, same payload | `200`, same `event_id` |
| Same key, different payload | `409 idempotency_conflict` |
| Bad datetime / biometric field / no token | `400` / `400` / `401` |
| Get, list with each filter | found |
| `/verify` | `valid: true`, all six checks pass |
| Steady traffic: 10 saves, one at a time, each waiting for finality | 12.0 s per save, 0.2408 VARA per event |
| Load: 1000 events from 50 parallel clients (`Prefer: respond-async`) | all accepted in 0.43 s (p95 66 ms); all in blocks after 25 s and finalized after 37 s; 40 events per second on chain over 13 blocks; 0 retries, 0 failures; the voucher was topped up 2 times by itself; 0.2723 VARA per event |

Costs are what the issuer and the voucher lost together. The chain's fee multiplier stayed at 1.0
throughout, so there was no congestion surcharge. The dev node finalizes a few blocks behind the
best block, which is most of the 12 seconds a synchronous save takes.

Expected NorIA volume is about 1000 events a day, less than one a minute. The load test sends that
in under a minute, so throughput is not a concern.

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
0.17 VARA. The load test above ran with up to 1,011 records, which is why it costs a little more per
event than the steady test that ran first.

## Deployment notes

The bridge is one Docker image (`api/Dockerfile`) plus Postgres. `docker-compose.yml` runs both
locally. For a hosted setup:

1. **Build** the image from `api/` (`docker build -t noria-vara-attest-api api`). It runs as a
   non-root user and exposes port 8080 with a health check on `/health`.
2. **Wallets.** Create two new accounts (for example with `subkey generate` or the Polkadot.js
   extension): the issuer and the spender. Fund only the issuer. Keep both seeds in the host's
   secret store and pass them as environment variables. Never commit them.
3. **Deploy the program** once per network with the issuer seed:

   ```sh
   docker run --rm -e VARA_NETWORK=mainnet -e ISSUER_SEED -e SPENDER_SEED \
     -v "$PWD/program/target/wasm32-gear/release:/wasm" noria-vara-attest-api \
     node dist/scripts/admin.js deploy --wasm /wasm/noria_attest.opt.wasm
   ```

   Deploying cost about 3 VARA on the dev node. Put the printed `program_id` in `VARA_PROGRAM_ID`.
4. **Run** the image with the [configuration](#configuration) above. Switch networks with
   `VARA_NETWORK=testnet` or `mainnet` (and a matching `VARA_PROGRAM_ID`); RPC and Subscan links
   follow. Testnet VARA is free from the [faucet](https://idea.gear-tech.io/).
5. **Expose** it only through HTTPS (a reverse proxy or the platform's TLS). Give NorIA one token in
   `API_TOKENS`; add a second token before removing the old one to rotate it.
6. **Monitor** `/health` and `/v1/status` (`funding.low_balance`, `queue.failed`).

Estimated cost (from the measurements above; check again on testnet before mainnet):

| Part | VARA per event |
|---|---|
| Transaction fee (fixed; the same for every event) | 0.147 |
| Gas, empty log | 0.094 |
| Gas, once the log holds 10,000 or more records | about 0.16 to 0.18 |
| **Total, first days** | **about 0.24 to 0.28** |
| **Total, from then on** | **about 0.31 to 0.33** |

- About **240 VARA per 1000 events** at first and about **320 VARA per 1000 events** once the log
  holds more than 10,000 records (about 10 days at 1000 events a day).
- A year at 1000 events a day: about **115,000 VARA**, plus 3 VARA once to deploy.
- The voucher balance (`VOUCHER_TARGET_BALANCE_VARA`) is not spent: it is a float that the issuer
  can take back when the voucher expires.
- The fixed transaction fee is about half of the cost. Recording several events in one message would
  pay it once for all of them; that would need a batch call in the program and is not part of the
  spec, so it is not built.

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
