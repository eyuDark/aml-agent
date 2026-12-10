-- Tracks every notification attempt by idempotency key, so a retried job or a re-run digest never
-- re-sends a message that already went out (see src/notify/telegram.ts).
CREATE TABLE notifications (
  key        TEXT PRIMARY KEY,
  channel    TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('sent','skipped','failed')),
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at    TIMESTAMPTZ
);
