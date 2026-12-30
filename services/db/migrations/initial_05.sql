-- Keep existing signed payloads and queue status intact during the terminology change.
ALTER TABLE m3ter_payloads RENAME CONSTRAINT register_range TO account_range;
ALTER INDEX unique_meter_register RENAME TO unique_meter_account;
ALTER INDEX pending_registers RENAME TO pending_accounts;
