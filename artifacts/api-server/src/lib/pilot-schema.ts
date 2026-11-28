/**
 * Additive, idempotent schema for the pilot release (invoices, acts, VAT,
 * operations). Mirrors migrations/005_*.sql and later. Each statement runs on
 * its own so a missing legacy table cannot block the rest.
 */
import { pool } from "@workspace/db";
import { DOCUMENT_COUNTERS_SQL } from "./document-numbering.js";
import { DOCUMENT_SETTINGS_SQL } from "./act-from-invoice.js";
import { MAINTENANCE_SCHEDULE_STATEMENTS } from "./maintenance-schedule.js";
import { UTILITY_METER_STATEMENTS } from "./utility-meters.js";

export const INVOICE_ACT_STATEMENTS: string[] = [
  DOCUMENT_COUNTERS_SQL,
  DOCUMENT_SETTINGS_SQL,
  // Requisites read by invoices/acts (exist on most production DBs already).
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS short_name VARCHAR(255)`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS full_name TEXT`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS ipn VARCHAR(20)`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS vat_number VARCHAR(20)`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS is_vat_payer BOOLEAN DEFAULT false`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS director VARCHAR(255)`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS accountant VARCHAR(255)`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS phone VARCHAR(50)`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS email VARCHAR(255)`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS legal_address TEXT`,
  `ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS actual_address TEXT`,
  // Act → invoice link and duplicate protection.
  `ALTER TABLE IF EXISTS accounting_documents ADD COLUMN IF NOT EXISTS source_invoice_id INTEGER`,
  `ALTER TABLE IF EXISTS accounting_documents ADD COLUMN IF NOT EXISTS source_invoice_kind TEXT`,
  // Backfill links for acts made from accounting invoices before this release.
  `UPDATE accounting_documents a SET source_invoice_id = a.parent_doc_id, source_invoice_kind = 'accounting_document'
     WHERE a.doc_type = 'act' AND a.source_invoice_id IS NULL AND a.parent_doc_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM accounting_documents p WHERE p.id = a.parent_doc_id AND p.doc_type = 'invoice')`,
  // If historic duplicates exist the index is skipped; the advisory lock in
  // createActFromInvoice still prevents new ones.
  `DO $$ BEGIN
     CREATE UNIQUE INDEX IF NOT EXISTS accounting_documents_one_act_per_invoice
       ON accounting_documents (organization_id, source_invoice_kind, source_invoice_id)
       WHERE doc_type = 'act' AND status <> 'cancelled' AND source_invoice_id IS NOT NULL;
   EXCEPTION WHEN unique_violation THEN
     RAISE NOTICE 'duplicate acts per invoice exist; unique index not created';
   END $$`,
  `CREATE INDEX IF NOT EXISTS invoices_org_booking_idx ON invoices (organization_id, booking_id)`,
];


const enumDo = (name: string, values: string[]) => `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = '${name}') THEN
       CREATE TYPE ${name} AS ENUM (${values.map((v) => `'${v}'`).join(", ")});
     END IF;
   END $$`;
const enumValues = (name: string, values: string[]) =>
  values.map((v) => `ALTER TYPE ${name} ADD VALUE IF NOT EXISTS '${v}'`);

export const MAINTENANCE_CATEGORIES = [
  "plumbing", "electrical", "hvac", "carpentry", "cleaning", "painting", "elevator", "pool",
  "garden", "security", "it", "furniture", "appliances", "structural", "other",
];
export const MAINTENANCE_PRIORITIES = ["low", "medium", "high", "critical"];
export const MAINTENANCE_STATUSES = ["open", "in_progress", "pending_parts", "escalated", "resolved", "cancelled"];
export const SCHEDULE_FREQUENCIES = ["daily", "weekly", "biweekly", "monthly", "quarterly", "semiannual", "annual", "custom"];

/**
 * Operations tables that the routes used but nothing created (audit blockers
 * 5 and 6), plus one reconciled housekeeping_tasks shape.
 */
export const OPERATIONS_STATEMENTS: string[] = [
  enumDo("maintenance_category", MAINTENANCE_CATEGORIES),
  ...enumValues("maintenance_category", MAINTENANCE_CATEGORIES),
  enumDo("maintenance_priority", MAINTENANCE_PRIORITIES),
  ...enumValues("maintenance_priority", MAINTENANCE_PRIORITIES),
  enumDo("maintenance_status", MAINTENANCE_STATUSES),
  ...enumValues("maintenance_status", MAINTENANCE_STATUSES),
  enumDo("schedule_frequency", SCHEDULE_FREQUENCIES),
  ...enumValues("schedule_frequency", SCHEDULE_FREQUENCIES),
  `CREATE TABLE IF NOT EXISTS maintenance_requests (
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
  )`,
  `CREATE INDEX IF NOT EXISTS maintenance_requests_org_status_idx ON maintenance_requests (organization_id, status)`,
  `CREATE TABLE IF NOT EXISTS maintenance_logs (
    id SERIAL PRIMARY KEY,
    request_id INTEGER NOT NULL,
    user_id INTEGER,
    action VARCHAR(40) NOT NULL,
    old_status maintenance_status,
    new_status maintenance_status,
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS maintenance_logs_request_idx ON maintenance_logs (request_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS maintenance_schedules (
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
  )`,
  `CREATE TABLE IF NOT EXISTS internal_comments (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER,
    entity_type VARCHAR(40) NOT NULL,
    entity_id INTEGER NOT NULL,
    user_id INTEGER,
    user_name TEXT,
    text TEXT NOT NULL,
    photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE internal_comments ADD COLUMN IF NOT EXISTS organization_id INTEGER`,
  `CREATE INDEX IF NOT EXISTS internal_comments_entity_idx ON internal_comments (entity_type, entity_id)`,
  `CREATE TABLE IF NOT EXISTS lost_found_items (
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
  )`,
  `CREATE TABLE IF NOT EXISTS room_inspections (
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
  )`,
  `CREATE TABLE IF NOT EXISTS esg_metrics (
    id SERIAL PRIMARY KEY,
    organization_id INTEGER NOT NULL,
    metric_date DATE NOT NULL,
    category VARCHAR(50) NOT NULL,
    metric_name VARCHAR(100) NOT NULL,
    value NUMERIC(12,2) NOT NULL,
    unit VARCHAR(30) NOT NULL,
    notes TEXT,
    recorded_at TIMESTAMP NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS esg_goals (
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
  )`,
  // ── housekeeping_tasks: one shape for the startup DDL, Drizzle and raw SQL ──
  // Canonical assignee column is assigned_to_id (Drizzle); legacy assigned_to is copied over.
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS organization_id INTEGER`,
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS assigned_to_id INTEGER`,
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS booking_id INTEGER`,
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS estimated_minutes INTEGER DEFAULT 30`,
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS start_time TIMESTAMP`,
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS end_time TIMESTAMP`,
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS verified_by_id INTEGER`,
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP`,
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS verification_notes TEXT`,
  `ALTER TABLE IF EXISTS housekeeping_tasks ADD COLUMN IF NOT EXISTS notes TEXT`,
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'housekeeping_tasks' AND column_name = 'assigned_to') THEN
       UPDATE housekeeping_tasks SET assigned_to_id = assigned_to WHERE assigned_to_id IS NULL AND assigned_to IS NOT NULL;
     END IF;
     IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'housekeeping_tasks' AND column_name = 'task_type') THEN
       ALTER TABLE housekeeping_tasks ADD COLUMN task_type VARCHAR(50) DEFAULT 'cleaning';
     END IF;
   END $$`,
  `UPDATE housekeeping_tasks ht SET organization_id = p.organization_id
     FROM units u JOIN properties p ON p.id = u.property_id
    WHERE ht.organization_id IS NULL AND u.id = ht.unit_id`,
  // Every insert path (Drizzle, raw SQL, legacy DDL with NOT NULL organization_id)
  // gets the tenant from the unit, so checkout cleaning tasks are never lost.
  `CREATE OR REPLACE FUNCTION housekeeping_tasks_fill_org() RETURNS trigger AS $$
   BEGIN
     IF NEW.organization_id IS NULL THEN
       SELECT p.organization_id INTO NEW.organization_id
         FROM units u JOIN properties p ON p.id = u.property_id WHERE u.id = NEW.unit_id;
     END IF;
     RETURN NEW;
   END $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS housekeeping_tasks_fill_org ON housekeeping_tasks`,
  `CREATE TRIGGER housekeeping_tasks_fill_org BEFORE INSERT ON housekeeping_tasks
     FOR EACH ROW EXECUTE FUNCTION housekeeping_tasks_fill_org()`,
  `CREATE INDEX IF NOT EXISTS housekeeping_tasks_org_status_idx ON housekeeping_tasks (organization_id, status)`,
];

/** Technician role, maintenance notifications, out-of-order rooms (lib/department-notify.ts). */
export const DEPARTMENT_NOTIFY_STATEMENTS: string[] = [
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'role') THEN
       ALTER TYPE role ADD VALUE IF NOT EXISTS 'technician';
     END IF;
     IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'notification_type') THEN
       ALTER TYPE notification_type ADD VALUE IF NOT EXISTS 'maintenance';
     END IF;
   END $$`,
  `ALTER TABLE IF EXISTS maintenance_requests ADD COLUMN IF NOT EXISTS blocks_room BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE IF EXISTS maintenance_requests ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`,
];

export const PILOT_SCHEMA_GROUPS: Record<string, string[]> = {
  invoices_acts: INVOICE_ACT_STATEMENTS,
  operations: OPERATIONS_STATEMENTS,
  departments: DEPARTMENT_NOTIFY_STATEMENTS,
  maintenance_journal: MAINTENANCE_SCHEDULE_STATEMENTS,
  utility_meters: UTILITY_METER_STATEMENTS,
  pos_fixes: [
    `ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancel_reason TEXT`,
    `ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`,
    `ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancelled_by INTEGER`,
    `ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancel_approved_by INTEGER`,
    `ALTER TABLE IF EXISTS fb_order_items ADD COLUMN IF NOT EXISTS cancel_approved_staff_id INTEGER`,
    // POS receipt numbers come from document_counters (kind 'fb_receipt').
    DOCUMENT_COUNTERS_SQL,
  ],
};

export async function ensurePilotSchema(
  log: { warn: (o: any, m: string) => void },
  db: { query: (q: string) => Promise<unknown> } = pool,
) {
  for (const [group, statements] of Object.entries(PILOT_SCHEMA_GROUPS)) {
    for (const statement of statements) {
      try {
        await db.query(statement);
      } catch (err: any) {
        log.warn({ group, msg: err?.message }, "pilot schema step failed (continuing)");
      }
    }
  }
}
