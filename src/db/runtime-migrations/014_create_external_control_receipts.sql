-- Durable receipts for Connect live input ("external control", phase 2).
--
-- A receipt is written as `pending` before keys are sent to the tmux pane and
-- moved to `accepted` (tmux took the command), `rejected` (refused before
-- anything was sent) or `unknown` (sent, outcome not known: a timeout, or a
-- streamer that died mid-dispatch). Nothing ever retries a pending or unknown
-- receipt: an Enter that may already have landed must not land twice.
--
-- The key is device + binding + operation id, so one device cannot read or
-- collide with another's operations, and an operation id never carries over to
-- a new binding (new pid, pane, server or conversation).
--
-- runtime.db, like the grants: a cache reset must not make a pending operation
-- look new again. No input text is stored, only its hash.
CREATE TABLE IF NOT EXISTS external_control_receipts (
  device_id     TEXT NOT NULL,
  binding_id    TEXT NOT NULL,
  operation_id  TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  action_type   TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'rejected', 'unknown')),
  reject_code   TEXT,
  revision      INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  PRIMARY KEY (device_id, binding_id, operation_id)
);

CREATE INDEX IF NOT EXISTS idx_external_control_receipts_expiry
  ON external_control_receipts (expires_at);
