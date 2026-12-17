-- Fresh FUP quota cycle baseline when admin restores full speed mid-cycle.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_baseline_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_baseline_cycle_start DATE;
