-- Old signatures cover deltas. They cannot be converted into signed totals.
DO $$ BEGIN
  IF EXISTS (SELECT FROM m3ter_payloads) OR EXISTS (SELECT FROM node_identity) THEN
    RAISE EXCEPTION 'Dénoncer requires a fresh database and new rollup. Retain the old database separately.';
  END IF;
END $$;
ALTER TABLE m3ter_payloads DROP COLUMN nonce,
  ALTER COLUMN energy TYPE NUMERIC(20,0),
  ADD CONSTRAINT register_range CHECK (energy BETWEEN 1 AND 18446744073709551615);
CREATE UNIQUE INDEX unique_meter_register ON m3ter_payloads(m3ter_id,energy);
CREATE INDEX pending_registers ON m3ter_payloads(m3ter_id,energy DESC) WHERE NOT is_verified;
