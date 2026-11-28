-- Pilot 6: POS dish cancellation audit columns and sequential receipt counters
-- The same statements run at startup (ensurePilotSchema, group "pos_fixes").
-- Idempotent: safe to run repeatedly.

ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancelled_by INTEGER;

ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancel_approved_by INTEGER;

ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancel_approved_staff_id INTEGER;

CREATE TABLE IF NOT EXISTS document_counters (
  organization_id INTEGER NOT NULL,
  kind VARCHAR(40) NOT NULL,
  year INTEGER NOT NULL,
  last_value INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, kind, year)
);

