# AGENTS.md

Orientation for coding agents. Operator detail (deploying, budgets, runbook, API examples) is in
[README.md](README.md); read it before changing behaviour that operators rely on.

## What this is

An HTTP bridge that anchors NorIA ERP time events on Vara. NorIA posts an event to
`POST /v1/saveevent`. The bridge validates it, computes `payload_hash` (SHA-256 of RFC 8785 canonical
JSON), stores it in Postgres, and sends `RecordTimeEvent` to a Sails program on Vara. The spender
account signs; a gas voucher funded by the issuer account pays. Reads: `GET /v1/events`,
`GET /v1/events/{id}`, `GET /v1/events/{id}/verify` (re-reads the record from program state),
`GET /v1/status` (funding, queue and `chain.connected`). Without a token: `GET /health` (liveness
only: process and Postgres, not the Vara node), `GET /openapi.json` (OpenAPI 3.1, the contract for
clients) and the web console at `/`. Two networks: Vara mainnet and a local `gear --dev` node.

To integrate a client system, follow "Integrate in 15 minutes" in the README: it has the response
handling table and example curl, TypeScript and Python clients with the `payload_hash` computation.

## Layout

- `program/`: Rust Sails program (service `Attest`). Logic in `program/app/src/lib.rs`; gtests in
  `program/tests/`. The build writes `program/target/wasm32-gear/release/noria_attest.opt.wasm` and
  `noria_attest.idl`.
- `api/`: TypeScript bridge (Node 22, ESM). `src/index.ts` wires everything; `app.ts` routes;
  `openapi.ts` the document served at `/openapi.json` (a test checks it against the routes, so update
  both together); `console.ts` serves the web console from `api/web/` (plain HTML, CSS and JavaScript,
  no build step); `config.ts` env vars; `networks.ts` the `local` and `mainnet` presets;
  `canonical.ts` hashing; `validation.ts` body rules; `chain.ts` Vara access and the per-signer nonce
  queue; `connection.ts` the node connection watchdog (probe, reconnect with backoff);
  `dispatcher.ts` queue, retries, finality; `funding.ts` voucher issue/top-up/prolong and exhaustion;
  `db.ts` Postgres.
- `api/scripts/admin.ts`: `npm run admin -- new-account | balance | deploy | info | add-writer | remove-writer`.
- `api/idl/noria_attest.idl`: copy of the program IDL that the bridge loads. Must match the build.
- `scripts/e2e-local.sh`: full local run (build, `gear --dev`, temp Postgres, deploy, API,
  `api/scripts/e2e.ts`, then `api/scripts/e2e-reconnect.ts`, which cuts the node connection through
  `api/scripts/rpc-proxy.ts`; `CONSOLE_SMOKE=1` adds `api/scripts/console-smoke.ts`).
- `docs/example-event.json` (spec example, local only), `docs/smoke-event.json` (first real-network event).

## Build, test, run

```sh
cargo test --release --manifest-path program/Cargo.toml --workspace     # program + IDL
cp program/target/wasm32-gear/release/noria_attest.idl api/idl/          # only if the interface changed
(cd api && npm ci && npm run format:check && npm run typecheck && npm run build && npm test)
# HTTP tests need Postgres: TEST_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/postgres npm test
GEAR_BIN=/path/to/gear scripts/e2e-local.sh                              # end to end; LOAD_EVENTS=0 to skip the load test
```

CI (`.github/workflows/ci.yml`) runs `cargo fmt --check`, clippy with `-D warnings`, the program tests,
an IDL drift check, then prettier, typecheck, build and tests for `api/`. Run the same before you finish.
Use `gear` v2.1.1 or newer: it carries the runtime version mainnet runs.

## Invariants (do not break)

- **`payload_hash` has no salt**: lowercase hex SHA-256 of the RFC 8785 serialization of the body
  exactly as received, including `null` and unknown fields. NorIA recomputes it. The test vectors in
  `api/test/canonical.test.ts` are published in the README; they must not change.
- **Idempotency at three levels**: same `idempotency_key` + same payload gives the same `event_id` and
  one chain write; a different payload gives `409 idempotency_conflict` (bridge) and `HashMismatch`
  (program). Never weaken either check.
- **The program is append-only**: no update or delete, not even for the admin. Changing the program's
  on-chain behaviour or storage layout needs a new deployment; existing records stay in the old program.
- **`employee_id_hash`** is HMAC keyed by `EMPLOYEE_ID_HASH_SECRET` per tenant (see `canonical.ts`);
  only hashes and codes go on chain; biometric-looking fields are rejected.
- **One bridge instance per database** (Postgres advisory lock): one signer, one nonce sequence. A
  second process exits at start, so never add replicas or a deploy health check that keeps the old
  instance running until the new one answers.
- **`/health` stays liveness only.** Chain state belongs on `/v1/status`; a node outage must not make
  `/health` fail, because the bridge recovers its Vara connection by itself.
- **Every successful `Funding.prepare(budget)` is paired with exactly one `settle(budget)` of the same
  amount** (the dispatcher does it). The budget is `messageBudget(gasLimit)`: what the chain holds for
  the message (fee allowance plus gas limit times value per gas, at least 0.5 VARA). The chain keeps a 1 VARA existential deposit in the voucher and the issuer; funding code must
  not count it as spendable.

## Secrets and config

- All configuration is environment variables, read in `api/src/config.ts`; the full table is in the
  README ("Configuration reference"). Seeds are mnemonics or secret URIs.
- Never commit secrets: `.env` is git-ignored; only `.env.example` with placeholders is tracked. The
  repository is public. Do not put real addresses, tokens, program ids from private deployments,
  tunnel URLs or mnemonics in code, tests, docs or commit messages. The one exception is the public
  reference deployment's mainnet program id (and its Subscan link) in the README Status paragraph;
  tokens, URLs with credentials, tunnel URLs and mnemonics stay forbidden there too. `//Alice` dev keys are fine for
  local tests.

## Deploying to a network

`VARA_NETWORK=mainnet`, optional `VARA_RPC_URL`, `ISSUER_SEED`, `SPENDER_SEED`, then
`npm run admin -- balance`, `npm run admin -- deploy`, set `VARA_PROGRAM_ID`, start the bridge.
Step by step is in the README ("Run it on Vara mainnet"); budgets are under "Size the voucher", API
tokens and the wallet (fund, top up, withdraw) under "Operations". Do not send transactions to
mainnet unless the task explicitly asks for it; use a local `gear --dev` node as a stand-in
(`VARA_NETWORK=mainnet VARA_RPC_URL=ws://127.0.0.1:9944` exercises the mainnet preset against it).

The reference deployment runs on Railway and redeploys on every push to `main` (root directory `api`,
built from `api/Dockerfile`, Railway Postgres, one replica, no health check path; README "Railway").
A merge to `main` is therefore a production deploy against mainnet. Do not change that deployment or
its variables unless the task asks for it.

## Pitfalls

- A local dev node needs a couple of blocks before gas estimation works; `e2e-local.sh` waits for block 2.
- The dev node runs the runtime version mainnet runs (spec 20101); fees, gas price and the 1 VARA
  existential deposit match mainnet, but Gear's block height equals the block number only locally.
  On mainnet the program's `recorded_at_block` is lower than the real block number (README,
  `GET /v1/events/{event_id}/verify`); do not assume they are equal in new code or tests.
- With the default budget (`VOUCHER_TARGET_BALANCE_VARA=300`) a small wallet cannot issue a voucher and
  the bridge answers `503`; small wallets need the small-budget profile from the README ("Size the
  voucher").
- `docker run --env-file` keeps quotes in values; quoted mnemonics break. Pass `-e NAME` from the shell.
- `DATABASE_URL` without a user falls back to `$USER`, which service managers may not set.
- Subscan's API needs an API key now; check chain state over RPC (`/verify`, `admin balance`) instead.
- Changing the program interface means regenerating `program/client/` (the build does it), copying the
  IDL to `api/idl/`, and committing both; CI fails otherwise.
