-- Software PRRO on the DPS fiscal-server protocol (ЄВПЕЗ): continuous local
-- numbering per register, VAT profile, test mode, offline sessions and the
-- per-register submission lease. Forward-only; existing documents are kept.
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "cash_desk_number" varchar(64);
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "testing" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "vat_payer" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "vat_number" varchar(12);
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "tax_letters" jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "accommodation_vat" varchar(8) NOT NULL DEFAULT '7';
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "next_local_number" integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "mode" varchar(16) NOT NULL DEFAULT 'online';
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "offline_session_id" varchar(32);
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "offline_seed" varchar(64);
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "offline_next_number" integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "offline_started_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "offline_last_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "offline_month" varchar(7);
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "offline_month_minutes" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "pending_reconcile_document_id" integer;
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "lease_token" varchar(64);
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "lease_until" timestamptz;
--> statement-breakpoint
ALTER TABLE "prro_registers" ADD COLUMN IF NOT EXISTS "last_sync_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "uid" varchar(36);
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "testing" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "offline" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "offline_session_id" varchar(32);
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "prev_doc_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "signed_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "delivered_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "fiscal_content" jsonb;
--> statement-breakpoint
ALTER TABLE "fiscal_documents" ADD COLUMN IF NOT EXISTS "original_document_id" integer;
--> statement-breakpoint
-- Local numbers are now assigned at submission. Documents that never reached
-- DPS give their provisional numbers back; numbers of accepted or possibly
-- accepted documents are kept as they are.
UPDATE "fiscal_documents" SET "local_number" = NULL
 WHERE "local_number" IS NOT NULL
   AND "status" NOT IN ('fiscalized', 'completed', 'outcome_unknown', 'submitting');
--> statement-breakpoint
UPDATE "fiscal_documents" SET "local_number" = NULL WHERE "local_number" IS NOT NULL AND "local_number" <= 0;
--> statement-breakpoint
UPDATE "fiscal_documents" d SET "local_number" = NULL
  FROM (
    SELECT "id", row_number() OVER (
      PARTITION BY "organization_id", "register_id", "local_number" ORDER BY "fiscalized_at" NULLS LAST, "id"
    ) AS "rn"
    FROM "fiscal_documents" WHERE "local_number" IS NOT NULL
  ) dup
 WHERE d."id" = dup."id" AND dup."rn" > 1 AND d."status" <> 'fiscalized';
--> statement-breakpoint
UPDATE "prro_registers" r SET "next_local_number" = GREATEST(r."next_local_number", COALESCE(m."max_local", 0) + 1)
  FROM (
    SELECT "register_id", max("local_number") AS "max_local" FROM "fiscal_documents"
     WHERE "register_id" IS NOT NULL GROUP BY "register_id"
  ) m
 WHERE m."register_id" = r."id";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "fiscal_documents_register_local_uq"
  ON "fiscal_documents" ("organization_id", "register_id", "local_number")
  WHERE "local_number" IS NOT NULL;
