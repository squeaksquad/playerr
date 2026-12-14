-- What AI agents did through the MCP endpoint (src/mcp.ts), per admin:
-- one row per tool call. args has any password replaced; results aren't kept.
CREATE TABLE mcp_calls (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  admin TEXT NOT NULL,
  client_id TEXT,
  client TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  error TEXT
);
CREATE INDEX mcp_calls_admin_at ON mcp_calls (admin, at);
