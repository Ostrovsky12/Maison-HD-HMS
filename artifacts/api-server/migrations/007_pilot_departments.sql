-- Pilot: technician role, maintenance notifications, out-of-order rooms, archived requests.
-- The same statements run at startup (ensurePilotSchema, group "departments").
-- Idempotent: safe to run repeatedly.

DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'role') THEN
       ALTER TYPE role ADD VALUE IF NOT EXISTS 'technician';
     END IF;
     IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'notification_type') THEN
       ALTER TYPE notification_type ADD VALUE IF NOT EXISTS 'maintenance';
     END IF;
   END $$;

ALTER TABLE IF EXISTS maintenance_requests ADD COLUMN IF NOT EXISTS blocks_room BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE IF EXISTS maintenance_requests ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

