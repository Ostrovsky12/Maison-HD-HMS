-- KEP keys (seal and cashiers) uploaded per legal entity, with the result of
-- the last check against the certificate and the DPS fiscal server.
CREATE TABLE IF NOT EXISTS "prro_signer_keys" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "legal_entity_id" integer NOT NULL REFERENCES "legal_entities"("id"),
  "label" varchar(255) NOT NULL,
  "role" varchar(16) NOT NULL DEFAULT 'cashier',
  "cashier_user_id" integer REFERENCES "users"("id"),
  "key_file_name" varchar(255),
  "key_container" text NOT NULL,
  "key_password" text NOT NULL,
  "certificates" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "subject_name" varchar(500),
  "drfo" varchar(10),
  "edrpou" varchar(8),
  "cert_serial" varchar(128),
  "issuer" varchar(500),
  "valid_from" timestamptz,
  "valid_to" timestamptz,
  "status" varchar(16) NOT NULL DEFAULT 'unchecked',
  "check_result" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "checked_at" timestamptz,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by" integer REFERENCES "users"("id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "prro_signer_keys_entity_idx" ON "prro_signer_keys" ("organization_id", "legal_entity_id", "is_active");
