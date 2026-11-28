-- Bank feed: incoming IBAN transfers matched to invoices.
-- The same statements run at startup (ensureBankFeedSchema).
CREATE TABLE IF NOT EXISTS bank_feed_sources (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  legal_entity_id INTEGER,
  provider VARCHAR(40) NOT NULL DEFAULT 'privatbank_notifier',
  name VARCHAR(120) NOT NULL DEFAULT 'Bank feed',
  public_key VARCHAR(64) NOT NULL UNIQUE,
  secret TEXT NOT NULL,
  account_iban VARCHAR(40),
  notify_guest BOOLEAN NOT NULL DEFAULT true,
  is_enabled BOOLEAN NOT NULL DEFAULT true,
  last_event_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bank_feed_sources_org_idx ON bank_feed_sources(organization_id);
ALTER TABLE bank_feed_sources ADD COLUMN IF NOT EXISTS api_token TEXT;
ALTER TABLE bank_feed_sources ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMPTZ;
ALTER TABLE bank_feed_sources ADD COLUMN IF NOT EXISTS sync_status VARCHAR(20);
ALTER TABLE bank_feed_sources ADD COLUMN IF NOT EXISTS sync_error TEXT;

CREATE TABLE IF NOT EXISTS bank_transactions (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES bank_feed_sources(id) ON DELETE CASCADE,
  external_id VARCHAR(128) NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  currency VARCHAR(3) NOT NULL DEFAULT 'UAH',
  account_iban VARCHAR(40),
  payer_name TEXT,
  payer_iban VARCHAR(40),
  payer_tax_id VARCHAR(20),
  purpose TEXT,
  booked_at TIMESTAMPTZ,
  match_status VARCHAR(20) NOT NULL DEFAULT 'needs_review',
  match_reason VARCHAR(60),
  invoice_id INTEGER,
  suggested_invoice_id INTEGER,
  payment_id INTEGER,
  guest_notified_at TIMESTAMPTZ,
  resolved_by_id INTEGER,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT bank_transactions_source_external_uq UNIQUE (source_id, external_id)
);
CREATE INDEX IF NOT EXISTS bank_transactions_org_status_idx ON bank_transactions(organization_id, match_status);
