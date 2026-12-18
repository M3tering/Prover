ALTER TABLE m3ter_payloads ADD COLUMN inherited_from TEXT;
CREATE TABLE displaced_fork_payloads (
    parent TEXT NOT NULL, payload JSONB NOT NULL
);
