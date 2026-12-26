-- `?parent=<id>` (the sub-agent list and the count mobile polls every 15 s per
-- open conversation screen) filtered parent_conversation_id with no index, so
-- every poll scanned conversation_meta.
CREATE INDEX IF NOT EXISTS idx_meta_parent ON conversation_meta(parent_conversation_id);
