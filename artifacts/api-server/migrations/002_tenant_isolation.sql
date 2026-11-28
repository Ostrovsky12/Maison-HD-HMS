-- =============================================================================
-- MIGRATION 002: Tenant isolation for night audits, KPI snapshots, forecasts
-- Idempotent: safe to run multiple times. The API server applies the same
-- statements at startup (src/lib/tenant-isolation-schema.ts).
--
-- Legacy rows keep organization_id = NULL and are hidden from every tenant.
-- KPI snapshots and forecasts are derived data and can be regenerated per
-- organization from the Analytics page.
-- =============================================================================

-- Night audits: one organization per audit.
ALTER TABLE IF EXISTS night_audits
  ADD COLUMN IF NOT EXISTS organization_id INTEGER
    CONSTRAINT night_audits_organization_id_organizations_id_fk REFERENCES organizations(id) ON DELETE CASCADE;
UPDATE night_audits na SET organization_id = u.organization_id
  FROM users u
  WHERE na.organization_id IS NULL AND na.performed_by_id = u.id AND u.organization_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_night_audits_org_date ON night_audits (organization_id, audit_date DESC NULLS LAST);

-- KPI history: was globally unique per date (one row shared by all tenants).
ALTER TABLE IF EXISTS kpi_history ADD COLUMN IF NOT EXISTS organization_id INTEGER;
ALTER TABLE IF EXISTS kpi_history DROP CONSTRAINT IF EXISTS kpi_history_date_unique;
ALTER TABLE IF EXISTS kpi_history DROP CONSTRAINT IF EXISTS kpi_history_date_key;
CREATE UNIQUE INDEX IF NOT EXISTS kpi_history_org_date_unique ON kpi_history (organization_id, date);

-- Forecasts: same problem as KPI history.
ALTER TABLE IF EXISTS forecasts ADD COLUMN IF NOT EXISTS organization_id INTEGER;
ALTER TABLE IF EXISTS forecasts DROP CONSTRAINT IF EXISTS forecasts_forecast_date_unique;
ALTER TABLE IF EXISTS forecasts DROP CONSTRAINT IF EXISTS forecasts_forecast_date_key;
CREATE UNIQUE INDEX IF NOT EXISTS forecasts_org_date_unique ON forecasts (organization_id, forecast_date);
