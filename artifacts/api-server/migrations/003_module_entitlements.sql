-- =============================================================================
-- MIGRATION 003: Module entitlements (plan + add-ons − disabled)
-- Idempotent. Also applied at API startup (src/lib/tenant-isolation-schema.ts).
--
-- Existing tenants keep modules_configured = false and keep their current
-- access; at startup backfillModuleConfig() (src/lib/entitlements.ts) fills
-- module_addons / modules_disabled so that their effective modules stay
-- exactly the same, then sets modules_configured = true.
-- =============================================================================

ALTER TABLE IF EXISTS organizations ADD COLUMN IF NOT EXISTS module_addons TEXT[] NOT NULL DEFAULT '{}'::text[];
ALTER TABLE IF EXISTS organizations ADD COLUMN IF NOT EXISTS modules_disabled TEXT[] NOT NULL DEFAULT '{}'::text[];
ALTER TABLE IF EXISTS organizations ADD COLUMN IF NOT EXISTS modules_configured BOOLEAN NOT NULL DEFAULT false;

-- New plan "pos": restaurant / café without hotel PMS.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'plan') THEN
    ALTER TYPE plan ADD VALUE IF NOT EXISTS 'pos';
  END IF;
END $$;
