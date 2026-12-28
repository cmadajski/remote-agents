BEGIN IMMEDIATE;
-- All v1 agents were scratch. Scope is immutable across subsequent runs.
ALTER TABLE agents ADD COLUMN executionProfileId TEXT NOT NULL DEFAULT 'scratch';
ALTER TABLE agents ADD COLUMN environmentId TEXT;
CREATE TABLE reviews (
  agentId TEXT NOT NULL REFERENCES agents(id), runId TEXT NOT NULL REFERENCES runs(id),
  revision TEXT NOT NULL, decision TEXT NOT NULL CHECK (decision IN ('approve','reject','request_changes','keep_working')),
  commitMessage TEXT NOT NULL, recordedAt TEXT NOT NULL,
  PRIMARY KEY (agentId, revision)
) STRICT;
PRAGMA user_version = 2;
COMMIT;
