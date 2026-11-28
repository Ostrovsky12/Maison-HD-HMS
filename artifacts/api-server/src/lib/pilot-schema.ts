/**
 * Additive, idempotent schema for the pilot release (invoices, acts, VAT,
 * operations). Mirrors migrations/005_*.sql and later. Each statement runs on
 * its own so a missing legacy table cannot block the rest.
 */
import { pool } from "@workspace/db";
import { DOCUMENT_COUNTERS_SQL } from "./document-numbering.js";
import { DOCUMENT_SETTINGS_SQL } from "./act-from-invoice.js";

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

export const PILOT_SCHEMA_GROUPS: Record<string, string[]> = {
  invoices_acts: INVOICE_ACT_STATEMENTS,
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
