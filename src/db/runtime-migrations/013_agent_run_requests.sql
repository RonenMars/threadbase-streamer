-- A request reserves a session id but does not expose it until approval.
-- The deadline is always created_at + 30 minutes, including after restart.
ALTER TABLE agent_runs ADD COLUMN request_id TEXT;
ALTER TABLE agent_runs ADD COLUMN failure_code TEXT;
ALTER TABLE agent_runs ADD COLUMN failure_reason TEXT;
CREATE UNIQUE INDEX agent_runs_request_id ON agent_runs(request_id);
CREATE INDEX agent_runs_pending ON agent_runs(created_at) WHERE status = 'awaiting_approval';
