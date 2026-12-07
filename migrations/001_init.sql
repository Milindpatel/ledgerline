-- ledgerline schema
-- The `events` table is the source of truth. Every other table except
-- idempotency_keys / webhook_* is a projection that can be rebuilt by
-- replaying events in `seq` order (see src/cli/rebuild-projections.ts).

CREATE TABLE IF NOT EXISTS events (
  seq          BIGSERIAL PRIMARY KEY,
  stream_id    UUID        NOT NULL,
  stream_type  TEXT        NOT NULL CHECK (stream_type IN ('account', 'transaction')),
  version      INTEGER     NOT NULL CHECK (version > 0),
  type         TEXT        NOT NULL,
  payload      JSONB       NOT NULL,
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT events_stream_version_uniq UNIQUE (stream_id, version)
);

-- Append-only: forbid UPDATE / DELETE on the event log.
CREATE OR REPLACE FUNCTION events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'events is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS events_no_mutation ON events;
CREATE TRIGGER events_no_mutation BEFORE UPDATE OR DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION events_append_only();

-- ---------- projections ----------

CREATE TABLE IF NOT EXISTS accounts (
  id             UUID PRIMARY KEY,
  code           TEXT        NOT NULL UNIQUE,
  name           TEXT        NOT NULL,
  type           TEXT        NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  currency       CHAR(3)     NOT NULL,
  allow_negative BOOLEAN     NOT NULL DEFAULT TRUE,
  status         TEXT        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  version        INTEGER     NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL
);

-- `balance` is signed: debits positive, credits negative.
CREATE TABLE IF NOT EXISTS account_balances (
  account_id  UUID PRIMARY KEY REFERENCES accounts(id),
  debits      BIGINT      NOT NULL DEFAULT 0 CHECK (debits >= 0),
  credits     BIGINT      NOT NULL DEFAULT 0 CHECK (credits >= 0),
  balance     BIGINT      NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
  id           UUID PRIMARY KEY,
  description  TEXT        NOT NULL,
  effective_at TIMESTAMPTZ NOT NULL,
  posted_at    TIMESTAMPTZ NOT NULL,
  reverses_id  UUID REFERENCES transactions(id),
  reversed_by  UUID REFERENCES transactions(id),
  metadata     JSONB       NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS transactions_effective_idx ON transactions (effective_at DESC, id);

CREATE TABLE IF NOT EXISTS postings (
  id             BIGSERIAL PRIMARY KEY,
  transaction_id UUID    NOT NULL REFERENCES transactions(id),
  account_id     UUID    NOT NULL REFERENCES accounts(id),
  amount         BIGINT  NOT NULL CHECK (amount <> 0),
  currency       CHAR(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS postings_account_idx ON postings (account_id, transaction_id);
CREATE INDEX IF NOT EXISTS postings_tx_idx ON postings (transaction_id);

-- ---------- operational tables (not projections) ----------

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key          TEXT PRIMARY KEY,
  request_hash TEXT        NOT NULL,
  status_code  INTEGER,
  response     JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id          UUID PRIMARY KEY,
  url         TEXT        NOT NULL,
  event_types TEXT[]      NOT NULL,
  secret      TEXT        NOT NULL,
  active      BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Transactional outbox: one row per (event, subscription), written in the
-- same DB transaction as the event itself.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id              BIGSERIAL PRIMARY KEY,
  subscription_id UUID        NOT NULL REFERENCES webhook_subscriptions(id),
  event_seq       BIGINT      NOT NULL REFERENCES events(seq),
  status          TEXT        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead')),
  attempts        INTEGER     NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  delivered_at    TIMESTAMPTZ,
  CONSTRAINT webhook_deliveries_uniq UNIQUE (subscription_id, event_seq)
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx
  ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS schema_migrations (
  name       TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
