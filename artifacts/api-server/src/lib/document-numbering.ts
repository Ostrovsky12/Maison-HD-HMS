/**
 * Gap-tolerant, race-free document numbering.
 *
 * COUNT(*)+1 gave duplicate numbers under concurrent inserts and after deletes.
 * A per (organization, kind, year) counter row is incremented atomically with
 * INSERT … ON CONFLICT DO UPDATE … RETURNING. The first use of a counter is
 * seeded from the number of documents that already exist, so numbering
 * continues where the old scheme stopped.
 */

export type Queryable = { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> };

export const DOCUMENT_COUNTERS_SQL = `
CREATE TABLE IF NOT EXISTS document_counters (
  organization_id INTEGER NOT NULL,
  kind VARCHAR(40) NOT NULL,
  year INTEGER NOT NULL,
  last_value INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, kind, year)
);`;

export async function nextCounterValue(db: Queryable, orgId: number, kind: string, year: number, seed: () => Promise<number>): Promise<number> {
  const existing = await db.query(
    `UPDATE document_counters SET last_value = last_value + 1
     WHERE organization_id = $1 AND kind = $2 AND year = $3 RETURNING last_value`,
    [orgId, kind, year],
  );
  if (existing.rows.length) return Number(existing.rows[0].last_value);
  const start = Math.max(0, await seed()) + 1;
  const { rows } = await db.query(
    `INSERT INTO document_counters (organization_id, kind, year, last_value) VALUES ($1, $2, $3, $4)
     ON CONFLICT (organization_id, kind, year) DO UPDATE SET last_value = document_counters.last_value + 1
     RETURNING last_value`,
    [orgId, kind, year, start],
  );
  return Number(rows[0].last_value);
}

export async function peekCounterValue(db: Queryable, orgId: number, kind: string, year: number, seed: () => Promise<number>): Promise<number> {
  const { rows } = await db.query(
    `SELECT last_value FROM document_counters WHERE organization_id = $1 AND kind = $2 AND year = $3`,
    [orgId, kind, year],
  );
  if (rows.length) return Number(rows[0].last_value) + 1;
  return Math.max(0, await seed()) + 1;
}

export function formatInvoiceNumber(year: number, n: number): string {
  return `Р-${year}-${String(n).padStart(4, "0")}`;
}

/** Highest numeric suffix among existing hotel invoices of the year (Р-YYYY-NNNN). */
export async function seedInvoiceCounter(db: Queryable, orgId: number, year: number): Promise<number> {
  const { rows } = await db.query(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(invoice_number, '^.*-', ''), '')::int), 0) AS max_n
     FROM invoices
     WHERE organization_id = $1 AND invoice_number ~ $2`,
    [orgId, `^Р-${year}-[0-9]+$`],
  );
  return Number(rows[0]?.max_n || 0);
}

export async function nextInvoiceNumber(db: Queryable, orgId: number, date = new Date()): Promise<string> {
  const year = date.getFullYear();
  const n = await nextCounterValue(db, orgId, "hotel_invoice", year, () => seedInvoiceCounter(db, orgId, year));
  return formatInvoiceNumber(year, n);
}

export async function peekInvoiceNumber(db: Queryable, orgId: number, date = new Date()): Promise<string> {
  const year = date.getFullYear();
  const n = await peekCounterValue(db, orgId, "hotel_invoice", year, () => seedInvoiceCounter(db, orgId, year));
  return formatInvoiceNumber(year, n);
}
