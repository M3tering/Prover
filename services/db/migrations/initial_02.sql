ALTER TABLE node_identity ADD COLUMN bootstrap_rollup TEXT;
UPDATE node_identity SET bootstrap_rollup=rollup;
CREATE TABLE rollup_forks (
  name TEXT PRIMARY KEY, parent TEXT NOT NULL, child TEXT NOT NULL UNIQUE,
  tx_hash TEXT NOT NULL UNIQUE, signed_tx TEXT NOT NULL, block_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','active','failed'))
);
CREATE UNIQUE INDEX one_pending_fork ON rollup_forks(status) WHERE status='pending';
