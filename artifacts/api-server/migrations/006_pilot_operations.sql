-- Pilot: operations tables (maintenance, comments, lost & found, inspections, ESG) and one housekeeping_tasks shape.
-- The same statements run at startup (ensurePilotSchema, group "operations").
-- Idempotent: safe to run repeatedly.

DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'maintenance_category') THEN
       CREATE TYPE maintenance_category AS ENUM ('plumbing', 'electrical', 'hvac', 'carpentry', 'cleaning', 'painting', 'elevator', 'pool', 'garden', 'security', 'it', 'furniture', 'appliances', 'structural', 'other');
     END IF;
   END $$;

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'plumbing';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'electrical';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'hvac';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'carpentry';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'cleaning';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'painting';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'elevator';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'pool';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'garden';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'security';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'it';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'furniture';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'appliances';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'structural';

ALTER TYPE maintenance_category ADD VALUE IF NOT EXISTS 'other';

DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'maintenance_priority') THEN
       CREATE TYPE maintenance_priority AS ENUM ('low', 'medium', 'high', 'critical');
     END IF;
   END $$;

ALTER TYPE maintenance_priority ADD VALUE IF NOT EXISTS 'low';

ALTER TYPE maintenance_priority ADD VALUE IF NOT EXISTS 'medium';

ALTER TYPE maintenance_priority ADD VALUE IF NOT EXISTS 'high';

ALTER TYPE maintenance_priority ADD VALUE IF NOT EXISTS 'critical';

DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'maintenance_status') THEN
       CREATE TYPE maintenance_status AS ENUM ('open', 'in_progress', 'pending_parts', 'escalated', 'resolved', 'cancelled');
     END IF;
   END $$;

ALTER TYPE maintenance_status ADD VALUE IF NOT EXISTS 'open';

ALTER TYPE maintenance_status ADD VALUE IF NOT EXISTS 'in_progress';

ALTER TYPE maintenance_status ADD VALUE IF NOT EXISTS 'pending_parts';

ALTER TYPE maintenance_status ADD VALUE IF NOT EXISTS 'escalated';

ALTER TYPE maintenance_status ADD VALUE IF NOT EXISTS 'resolved';

ALTER TYPE maintenance_status ADD VALUE IF NOT EXISTS 'cancelled';

DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'schedule_frequency') THEN
       CREATE TYPE schedule_frequency AS ENUM ('daily', 'weekly', 'biweekly', 'monthly', 'quarterly', 'semiannual', 'annual', 'custom');
     END IF;
   END $$;

ALTER TYPE schedule_frequency ADD VALUE IF NOT EXISTS 'daily';

ALTER TYPE schedule_frequency ADD VALUE IF NOT EXISTS 'weekly';

ALTER TYPE schedule_frequency ADD VALUE IF NOT EXISTS 'biweekly';

ALTER TYPE schedule_frequency ADD VALUE IF NOT EXISTS 'monthly';

ALTER TYPE schedule_frequency ADD VALUE IF NOT EXISTS 'quarterly';

ALTER TYPE schedule_frequency ADD VALUE IF NOT EXISTS 'semiannual';

ALTER TYPE schedule_frequency ADD VALUE IF NOT EXISTS 'annual';

ALTER TYPE schedule_frequency ADD VALUE IF NOT EXISTS 'custom';

CREATE TABLE IF NOT EXISTS maintenance_requests (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    property_id INTEGER,
    unit_id INTEGER,
    title TEXT NOT NULL,
    description TEXT,
    category maintenance_category NOT NULL DEFAULT 'other',
    priority maintenance_priority NOT NULL DEFAULT 'medium',
    status maintenance_status NOT NULL DEFAULT 'open',
    reported_by_user_id INTEGER,
    reported_by_guest_name TEXT,
    assigned_to_user_id INTEGER,
    estimated_duration_min INTEGER,
    actual_duration_min INTEGER,
    estimated_cost NUMERIC(12,2),
    actual_cost NUMERIC(12,2),
    parts_cost NUMERIC(12,2),
    labor_cost NUMERIC(12,2),
    vendor_name TEXT,
    vendor_invoice TEXT,
    notes TEXT,
    resolution_notes TEXT,
    due_date TIMESTAMPTZ,
    guest_rating INTEGER,
    guest_feedback TEXT,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    recurring_schedule_id INTEGER,
    started_at TIMESTAMPTZ,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

CREATE INDEX IF NOT EXISTS maintenance_requests_org_status_idx ON maintenance_requests (organization_id, status);

CREATE TABLE IF NOT EXISTS maintenance_logs (
    id SERIAL PRIMARY KEY,
    request_id INTEGER NOT NULL,
    user_id INTEGER,
    action VARCHAR(40) NOT NULL,
    old_status maintenance_status,
    new_status maintenance_status,
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

CREATE INDEX IF NOT EXISTS maintenance_logs_request_idx ON maintenance_logs (request_id, created_at);

CREATE TABLE IF NOT EXISTS maintenance_schedules (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    property_id INTEGER,
    unit_id INTEGER,
    title TEXT NOT NULL,
    description TEXT,
    category maintenance_category NOT NULL DEFAULT 'other',
    frequency schedule_frequency NOT NULL DEFAULT 'monthly',
    estimated_duration_min INTEGER,
    estimated_cost NUMERIC(12,2),
    assigned_to_user_id INTEGER,
    vendor_name TEXT,
    checklist JSONB NOT NULL DEFAULT '[]'::jsonb,
    next_due_at TIMESTAMPTZ,
    last_performed_at TIMESTAMPTZ,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    advance_notice_days INTEGER NOT NULL DEFAULT 3,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

CREATE TABLE IF NOT EXISTS internal_comments (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER,
    entity_type VARCHAR(40) NOT NULL,
    entity_id INTEGER NOT NULL,
    user_id INTEGER,
    user_name TEXT,
    text TEXT NOT NULL,
    photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

ALTER TABLE internal_comments ADD COLUMN IF NOT EXISTS organization_id INTEGER;

CREATE INDEX IF NOT EXISTS internal_comments_entity_idx ON internal_comments (entity_type, entity_id);

CREATE TABLE IF NOT EXISTS lost_found_items (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    property_id INTEGER,
    unit_id INTEGER,
    found_date DATE NOT NULL DEFAULT CURRENT_DATE,
    found_by_user_id INTEGER,
    category VARCHAR(40) NOT NULL DEFAULT 'other',
    description TEXT,
    color TEXT,
    brand TEXT,
    storage_location TEXT,
    status VARCHAR(30) NOT NULL DEFAULT 'found',
    guest_name TEXT,
    guest_contact TEXT,
    notes TEXT,
    photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
    claimed_at TIMESTAMPTZ,
    claimed_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

CREATE TABLE IF NOT EXISTS room_inspections (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    property_id INTEGER,
    unit_id INTEGER NOT NULL,
    inspector_id INTEGER,
    inspection_type VARCHAR(40) NOT NULL DEFAULT 'routine',
    status VARCHAR(30) NOT NULL DEFAULT 'pending',
    score INTEGER,
    notes TEXT,
    checklist JSONB NOT NULL DEFAULT '[]'::jsonb,
    issues JSONB NOT NULL DEFAULT '[]'::jsonb,
    photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    approved_by_id INTEGER,
    approved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

CREATE TABLE IF NOT EXISTS esg_metrics (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL,
    metric_date DATE NOT NULL,
    category VARCHAR(50) NOT NULL,
    metric_name VARCHAR(100) NOT NULL,
    value NUMERIC(12,2) NOT NULL,
    unit VARCHAR(30) NOT NULL,
    notes TEXT,
    recorded_at TIMESTAMP NOT NULL DEFAULT NOW()
  );

CREATE TABLE IF NOT EXISTS esg_goals (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL,
    category VARCHAR(50) NOT NULL,
    metric_name VARCHAR(100) NOT NULL,
    target_value NUMERIC(12,2) NOT NULL,
    target_unit VARCHAR(30) NOT NULL,
    target_year SMALLINT NOT NULL DEFAULT 2025,
    current_value NUMERIC(12,2),
    notes TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  );

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS organization_id INTEGER;

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS assigned_to_id INTEGER;

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS booking_id INTEGER;

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS estimated_minutes INTEGER DEFAULT 30;

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS start_time TIMESTAMP;

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS end_time TIMESTAMP;

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS verified_by_id INTEGER;

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP;

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS verification_notes TEXT;

ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS notes TEXT;

DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'housekeeping_tasks' AND column_name = 'assigned_to') THEN
       UPDATE housekeeping_tasks SET assigned_to_id = assigned_to WHERE assigned_to_id IS NULL AND assigned_to IS NOT NULL;
     END IF;
     IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'housekeeping_tasks' AND column_name = 'task_type') THEN
       ALTER TABLE housekeeping_tasks ADD COLUMN task_type VARCHAR(50) DEFAULT 'cleaning';
     END IF;
   END $$;

UPDATE housekeeping_tasks ht SET organization_id = p.organization_id
     FROM units u JOIN properties p ON p.id = u.property_id
    WHERE ht.organization_id IS NULL AND u.id = ht.unit_id;

CREATE OR REPLACE FUNCTION housekeeping_tasks_fill_org() RETURNS trigger AS $$
   BEGIN
     IF NEW.organization_id IS NULL THEN
       SELECT p.organization_id INTO NEW.organization_id
         FROM units u JOIN properties p ON p.id = u.property_id WHERE u.id = NEW.unit_id;
     END IF;
     RETURN NEW;
   END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS housekeeping_tasks_fill_org ON housekeeping_tasks;

CREATE TRIGGER housekeeping_tasks_fill_org BEFORE INSERT ON housekeeping_tasks
     FOR EACH ROW EXECUTE FUNCTION housekeeping_tasks_fill_org();

CREATE INDEX IF NOT EXISTS housekeeping_tasks_org_status_idx ON housekeeping_tasks (organization_id, status);

