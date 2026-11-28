-- Pilot 5: utility meters (water, electricity, gas, heat) per point with total/sub-meter balance
-- The same statements run at startup (ensurePilotSchema, group "utility_meters").
-- Idempotent: safe to run repeatedly.

CREATE TABLE IF NOT EXISTS utility_meters (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    property_id INTEGER,
    parent_meter_id INTEGER REFERENCES utility_meters(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    resource VARCHAR(20) NOT NULL,
    point VARCHAR(30) NOT NULL DEFAULT 'other',
    unit VARCHAR(20) NOT NULL,
    serial_number TEXT,
    multiplier NUMERIC(12,4) NOT NULL DEFAULT 1,
    tariff NUMERIC(12,4),
    reading_interval_days INTEGER NOT NULL DEFAULT 30,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

CREATE INDEX IF NOT EXISTS utility_meters_org_idx ON utility_meters (organization_id, is_active);

CREATE TABLE IF NOT EXISTS meter_readings (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    meter_id INTEGER NOT NULL REFERENCES utility_meters(id) ON DELETE CASCADE,
    reading_date DATE NOT NULL,
    value NUMERIC(16,3) NOT NULL,
    is_reset BOOLEAN NOT NULL DEFAULT FALSE,
    photo_url TEXT,
    note TEXT,
    user_id INTEGER,
    corrected_by_user_id INTEGER,
    corrected_at TIMESTAMPTZ,
    previous_value NUMERIC(16,3),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

CREATE UNIQUE INDEX IF NOT EXISTS meter_readings_meter_date_uq ON meter_readings (meter_id, reading_date);

CREATE INDEX IF NOT EXISTS meter_readings_org_date_idx ON meter_readings (organization_id, reading_date);

