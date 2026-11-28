/**
 * Additive, idempotent schema changes for tenant isolation.
 * Mirrors migrations/002_tenant_isolation.sql and 003_module_entitlements.sql. Each statement runs on its own
 * so one failure (e.g. a table that does not exist yet) does not block others.
 */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

export const TENANT_ISOLATION_STATEMENTS = [
  sql`ALTER TABLE IF EXISTS night_audits ADD COLUMN IF NOT EXISTS organization_id INTEGER CONSTRAINT night_audits_organization_id_organizations_id_fk REFERENCES organizations(id) ON DELETE CASCADE`,
  sql`UPDATE night_audits na SET organization_id = u.organization_id FROM users u
      WHERE na.organization_id IS NULL AND na.performed_by_id = u.id AND u.organization_id IS NOT NULL`,
  sql`CREATE INDEX IF NOT EXISTS idx_night_audits_org_date ON night_audits (organization_id, audit_date DESC NULLS LAST)`,
  sql`ALTER TABLE IF EXISTS kpi_history ADD COLUMN IF NOT EXISTS organization_id INTEGER`,
  sql`ALTER TABLE IF EXISTS kpi_history DROP CONSTRAINT IF EXISTS kpi_history_date_unique`,
  sql`ALTER TABLE IF EXISTS kpi_history DROP CONSTRAINT IF EXISTS kpi_history_date_key`,
  sql`CREATE UNIQUE INDEX IF NOT EXISTS kpi_history_org_date_unique ON kpi_history (organization_id, date)`,
  sql`ALTER TABLE IF EXISTS forecasts ADD COLUMN IF NOT EXISTS organization_id INTEGER`,
  sql`ALTER TABLE IF EXISTS forecasts DROP CONSTRAINT IF EXISTS forecasts_forecast_date_unique`,
  sql`ALTER TABLE IF EXISTS forecasts DROP CONSTRAINT IF EXISTS forecasts_forecast_date_key`,
  sql`CREATE UNIQUE INDEX IF NOT EXISTS forecasts_org_date_unique ON forecasts (organization_id, forecast_date)`,
  // Module entitlements (migrations/003_module_entitlements.sql)
  sql`ALTER TABLE IF EXISTS organizations ADD COLUMN IF NOT EXISTS module_addons TEXT[] NOT NULL DEFAULT '{}'::text[]`,
  sql`ALTER TABLE IF EXISTS organizations ADD COLUMN IF NOT EXISTS modules_disabled TEXT[] NOT NULL DEFAULT '{}'::text[]`,
  sql`ALTER TABLE IF EXISTS organizations ADD COLUMN IF NOT EXISTS modules_configured BOOLEAN NOT NULL DEFAULT false`,
  sql`DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'plan') THEN
          ALTER TYPE plan ADD VALUE IF NOT EXISTS 'pos';
        END IF;
      END $$`,
];

export async function ensureTenantIsolationSchema(log: { warn: (o: any, m: string) => void }) {
  for (const statement of TENANT_ISOLATION_STATEMENTS) {
    try {
      await db.execute(statement);
    } catch (err: any) {
      log.warn({ msg: err?.message }, "tenant isolation schema step failed (continuing)");
    }
  }
}
