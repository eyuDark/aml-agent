-- AML Alert Analyst Agent: core schema.
-- Money: BIGINT minor units. Timestamps: TIMESTAMPTZ. IDs: TEXT (UUIDs or deterministic keys).

CREATE TABLE customers (
  id                           TEXT PRIMARY KEY,
  name                         TEXT NOT NULL,
  segment                      TEXT NOT NULL,
  wallet_address               TEXT NOT NULL UNIQUE,
  onboarding_risk              TEXT NOT NULL CHECK (onboarding_risk IN ('low','medium','high')),
  expected_monthly_volume_minor BIGINT NOT NULL,
  employer_name                TEXT,
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE customer_identifiers (
  customer_id TEXT NOT NULL REFERENCES customers(id),
  type        TEXT NOT NULL CHECK (type IN ('device','phone','address')),
  value_hash  TEXT NOT NULL,
  PRIMARY KEY (customer_id, type, value_hash)
);
CREATE INDEX customer_identifiers_value ON customer_identifiers (type, value_hash);

-- One row per webhook delivery; delivery_id is the provider's notification ID (or a payload hash).
CREATE TABLE webhook_events (
  id                BIGSERIAL PRIMARY KEY,
  provider          TEXT NOT NULL,
  environment       TEXT NOT NULL,
  delivery_id       TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  payment_key       TEXT,
  signature_valid   BOOLEAN NOT NULL,
  payload           JSONB NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at      TIMESTAMPTZ,
  processing_status TEXT NOT NULL DEFAULT 'received' CHECK (processing_status IN ('received','processed','ignored','failed')),
  UNIQUE (provider, environment, delivery_id)
);

-- One row per customer-side leg of a payment. A wallet-to-wallet transfer between two customers
-- produces an 'out' row for the sender and an 'in' row for the receiver, sharing payment_key.
CREATE TABLE transactions (
  id                  TEXT PRIMARY KEY,
  provider            TEXT NOT NULL,
  payment_key         TEXT NOT NULL,
  customer_id         TEXT NOT NULL REFERENCES customers(id),
  direction           TEXT NOT NULL CHECK (direction IN ('in','out')),
  counterparty_name   TEXT NOT NULL,
  counterparty_address TEXT NOT NULL,
  amount_minor        BIGINT NOT NULL CHECK (amount_minor > 0),
  fee_minor           BIGINT NOT NULL DEFAULT 0,
  currency            TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending','complete','failed')),
  status_rank         INT NOT NULL,
  status_updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  occurred_at         TIMESTAMPTZ NOT NULL,
  memo                TEXT,
  UNIQUE (provider, payment_key, customer_id, direction)
);
CREATE INDEX transactions_customer_time ON transactions (customer_id, occurred_at);

CREATE TABLE rule_versions (
  id           TEXT PRIMARY KEY,               -- e.g. 'velocity_spike@2'
  rule_id      TEXT NOT NULL,
  version      INT NOT NULL,
  config       JSONB NOT NULL,
  active       BOOLEAN NOT NULL DEFAULT false,
  approved_by  TEXT NOT NULL,
  approved_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (rule_id, version)
);
CREATE UNIQUE INDEX rule_versions_one_active ON rule_versions (rule_id) WHERE active;

CREATE TABLE network_clusters (
  id             TEXT PRIMARY KEY,
  features       JSONB NOT NULL,
  policy_version INT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('suspected','confirmed','dismissed')),
  detected_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE cluster_members (
  cluster_id  TEXT NOT NULL REFERENCES network_clusters(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  PRIMARY KEY (cluster_id, customer_id)
);

CREATE TABLE alerts (
  id              TEXT PRIMARY KEY,
  dedupe_key      TEXT NOT NULL UNIQUE,
  customer_id     TEXT NOT NULL REFERENCES customers(id),
  cluster_id      TEXT REFERENCES network_clusters(id),
  rule_version_id TEXT NOT NULL REFERENCES rule_versions(id),
  severity        TEXT NOT NULL CHECK (severity IN ('low','medium','high')),
  status          TEXT NOT NULL CHECK (status IN ('open','investigating','cleared','escalated','closed')),
  summary         TEXT NOT NULL,
  evidence        JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sla_due_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX alerts_status ON alerts (status, created_at);

CREATE TABLE alert_transactions (
  alert_id       TEXT NOT NULL REFERENCES alerts(id),
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  PRIMARY KEY (alert_id, transaction_id)
);

CREATE TABLE screening_subjects (
  id              TEXT PRIMARY KEY,
  normalized_name TEXT NOT NULL,
  entity_type     TEXT NOT NULL,
  country         TEXT NOT NULL DEFAULT '',
  UNIQUE (normalized_name, entity_type, country)
);

CREATE TABLE screening_results (
  id             TEXT PRIMARY KEY,
  subject_id     TEXT NOT NULL REFERENCES screening_subjects(id),
  provider       TEXT NOT NULL,
  run_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  best_score     REAL NOT NULL,
  candidate_refs JSONB NOT NULL,
  review_status  TEXT NOT NULL CHECK (review_status IN ('clear','pending_review','confirmed_match','dismissed'))
);

CREATE TABLE risk_scores (
  customer_id     TEXT PRIMARY KEY REFERENCES customers(id),
  score           INT NOT NULL CHECK (score BETWEEN 0 AND 100),
  weights_version INT NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE risk_score_events (
  id           BIGSERIAL PRIMARY KEY,
  customer_id  TEXT NOT NULL REFERENCES customers(id),
  component    TEXT NOT NULL,
  delta        INT NOT NULL,
  evidence_ref TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ai_analyses (
  id              TEXT PRIMARY KEY,
  alert_id        TEXT NOT NULL REFERENCES alerts(id),
  model           TEXT NOT NULL,
  prompt_version  INT NOT NULL,
  narrative       TEXT NOT NULL,
  risk_factors    JSONB NOT NULL,
  mitigating_factors JSONB NOT NULL,
  recommendation  TEXT NOT NULL CHECK (recommendation IN ('clear','escalate','needs_info')),
  confidence_note TEXT NOT NULL,
  validated       BOOLEAN NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE cases (
  id                       TEXT PRIMARY KEY,
  disposition              TEXT NOT NULL CHECK (disposition IN ('pending','auto_cleared','cleared','escalated','sar_approved','sar_rejected')),
  clearance_policy_version INT,
  sar_draft                TEXT,
  decided_by               TEXT,
  decided_at               TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE case_alerts (
  case_id  TEXT NOT NULL REFERENCES cases(id),
  alert_id TEXT NOT NULL REFERENCES alerts(id),
  PRIMARY KEY (case_id, alert_id)
);

CREATE TABLE backtest_runs (
  id              TEXT PRIMARY KEY,
  rule_id         TEXT NOT NULL,
  base_version_id TEXT NOT NULL REFERENCES rule_versions(id),
  proposed_config JSONB NOT NULL,
  window_from     TIMESTAMPTZ NOT NULL,
  window_to       TIMESTAMPTZ NOT NULL,
  results         JSONB NOT NULL,
  created_by      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE job_runs (
  id          BIGSERIAL PRIMARY KEY,
  queue       TEXT NOT NULL,
  job_key     TEXT NOT NULL,
  attempt     INT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','dead_lettered')),
  error       TEXT,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  UNIQUE (queue, job_key, attempt)
);

CREATE TABLE audit_events (
  id           BIGSERIAL PRIMARY KEY,
  entity       TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  actor        TEXT NOT NULL,          -- 'agent' or a user identifier
  action       TEXT NOT NULL,
  evidence_ref TEXT,
  details      JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_entity ON audit_events (entity, entity_id, created_at);

-- Audit log is append-only.
CREATE FUNCTION audit_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
