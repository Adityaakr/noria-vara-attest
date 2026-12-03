-- Off-chain index of time events anchored on Vara.
CREATE TABLE events (
  seq               BIGSERIAL UNIQUE,                 -- insertion order, used for pagination cursors
  event_id          UUID PRIMARY KEY,
  idempotency_key   TEXT NOT NULL UNIQUE,
  tenant_id         TEXT NOT NULL,
  network           TEXT NOT NULL,                    -- always "vara" (request field)
  vara_network      TEXT NOT NULL,                    -- local | mainnet (VARA_NETWORK)
  event_kind        TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  event_type_code   INTEGER NOT NULL,
  time_entry_id     BIGINT NOT NULL,
  employee_user_id  TEXT NOT NULL,
  employee_id_hash  TEXT NOT NULL,
  occurred_at       TIMESTAMPTZ NOT NULL,
  recorded_at       TIMESTAMPTZ NOT NULL,
  payload           JSONB NOT NULL,                   -- the request body exactly as hashed
  payload_hash      TEXT NOT NULL,                    -- SHA-256 hex of the RFC 8785 canonical JSON
  status            TEXT NOT NULL CHECK (status IN ('queued', 'submitting', 'confirmed', 'finalized', 'failed')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  error_code        TEXT,
  last_error        TEXT,
  program_id        TEXT NOT NULL,
  signer            TEXT,
  voucher_id        TEXT,
  extrinsic_hash    TEXT,
  block_number      BIGINT,
  block_hash        TEXT,
  message_id        TEXT,
  onchain_seq       BIGINT,
  anchored_block    BIGINT,                           -- block where the program first stored the key
  submitted_at      TIMESTAMPTZ,
  confirmed_at      TIMESTAMPTZ,
  finalized_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX events_time_entry_id_idx ON events (time_entry_id);
CREATE INDEX events_employee_user_id_idx ON events (employee_user_id);
CREATE INDEX events_occurred_at_idx ON events (occurred_at);
CREATE INDEX events_due_idx ON events (next_attempt_at) WHERE status = 'queued';
CREATE INDEX events_confirmed_idx ON events (block_number) WHERE status = 'confirmed';
