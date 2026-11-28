-- Pilot: sequential document numbers, act ↔ invoice link, VAT requisites of legal entities, auto act setting.
-- The same statements run at startup (ensurePilotSchema, group "invoices_acts").
-- Idempotent: safe to run repeatedly.

CREATE TABLE IF NOT EXISTS document_counters (
  organization_id INTEGER NOT NULL,
  kind VARCHAR(40) NOT NULL,
  year INTEGER NOT NULL,
  last_value INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, kind, year)
);

CREATE TABLE IF NOT EXISTS org_document_settings (
  organization_id INTEGER PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  auto_act_on_checkout BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS short_name VARCHAR(255);

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS full_name TEXT;

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS ipn VARCHAR(20);

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS vat_number VARCHAR(20);

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS is_vat_payer BOOLEAN DEFAULT false;

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS director VARCHAR(255);

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS accountant VARCHAR(255);

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS phone VARCHAR(50);

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS email VARCHAR(255);

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS legal_address TEXT;

ALTER TABLE IF EXISTS legal_entities ADD COLUMN IF NOT EXISTS actual_address TEXT;

ALTER TABLE IF EXISTS accounting_documents ADD COLUMN IF NOT EXISTS source_invoice_id INTEGER;

ALTER TABLE IF EXISTS accounting_documents ADD COLUMN IF NOT EXISTS source_invoice_kind TEXT;

UPDATE accounting_documents a SET source_invoice_id = a.parent_doc_id, source_invoice_kind = 'accounting_document'
     WHERE a.doc_type = 'act' AND a.source_invoice_id IS NULL AND a.parent_doc_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM accounting_documents p WHERE p.id = a.parent_doc_id AND p.doc_type = 'invoice');

DO $$ BEGIN
     CREATE UNIQUE INDEX IF NOT EXISTS accounting_documents_one_act_per_invoice
       ON accounting_documents (organization_id, source_invoice_kind, source_invoice_id)
       WHERE doc_type = 'act' AND status <> 'cancelled' AND source_invoice_id IS NOT NULL;
   EXCEPTION WHEN unique_violation THEN
     RAISE NOTICE 'duplicate acts per invoice exist; unique index not created';
   END $$;

CREATE INDEX IF NOT EXISTS invoices_org_booking_idx ON invoices (organization_id, booking_id);

