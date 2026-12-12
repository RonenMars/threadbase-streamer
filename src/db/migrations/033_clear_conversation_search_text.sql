-- Search bodies stored before scanner 0.28.6 were built by the old extraction:
-- no Codex custom tool input, no Copilot tool results, JSON escapes glued into
-- words, base64 image data, and Claude tool output twice. A stat-cache hit seeds
-- the scanner from this table instead of reparsing, so those bodies would never
-- change. With the table empty, buildStatCache drops every entry and the next
-- scan reparses each file once, storing fresh bodies.
DELETE FROM conversation_search_text;
