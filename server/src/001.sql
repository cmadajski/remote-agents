BEGIN IMMEDIATE;
CREATE TABLE agents (
  id TEXT PRIMARY KEY, projectId TEXT NOT NULL, modelId TEXT NOT NULL, title TEXT NOT NULL,
  runId TEXT NOT NULL, latestSeq INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
) STRICT;
CREATE TABLE runs (
  id TEXT PRIMARY KEY, agentId TEXT NOT NULL REFERENCES agents(id),
  state TEXT NOT NULL CHECK (state IN ('queued','starting','running','cancel_requested',
    'succeeded','failed','cancelled','interrupted')),
  createdAt TEXT NOT NULL, startedAt TEXT, endedAt TEXT, failure TEXT
) STRICT;
CREATE UNIQUE INDEX active_agent ON runs(agentId) WHERE endedAt IS NULL;
CREATE TABLE events (
  agentId TEXT NOT NULL REFERENCES agents(id), seq INTEGER NOT NULL,
  runId TEXT NOT NULL REFERENCES runs(id), timestamp TEXT NOT NULL,
  type TEXT NOT NULL, payload TEXT NOT NULL CHECK (json_valid(payload)),
  PRIMARY KEY (agentId, seq)
) STRICT;
CREATE TABLE idempotency_keys (
  key TEXT PRIMARY KEY, request TEXT NOT NULL, agentId TEXT NOT NULL REFERENCES agents(id)
) STRICT;
PRAGMA user_version = 1;
COMMIT;
