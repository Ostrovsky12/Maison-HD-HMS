-- Pilot 4: technical journal (append-only logs, archive) and recurring maintenance with custom intervals
-- The same statements run at startup (ensurePilotSchema, group "maintenance_journal").
-- Idempotent: safe to run repeatedly.

ALTER TABLE IF EXISTS maintenance_schedules ADD COLUMN IF NOT EXISTS interval_days INTEGER;

ALTER TABLE IF EXISTS maintenance_schedules ADD COLUMN IF NOT EXISTS open_request_id INTEGER;

ALTER TABLE IF EXISTS maintenance_schedules ADD COLUMN IF NOT EXISTS last_generated_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS maintenance_requests ADD COLUMN IF NOT EXISTS photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS maintenance_requests ADD COLUMN IF NOT EXISTS archived_by_user_id INTEGER;

CREATE INDEX IF NOT EXISTS maintenance_schedules_due_idx ON maintenance_schedules (is_active, next_due_at);

CREATE OR REPLACE FUNCTION maintenance_logs_append_only() RETURNS trigger AS $$
   BEGIN
     IF current_setting('maison.allow_log_purge', true) = 'on' THEN
       RETURN COALESCE(OLD, NEW);
     END IF;
     RAISE EXCEPTION 'maintenance_logs is append-only (%)', TG_OP USING ERRCODE = 'insufficient_privilege';
   END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS maintenance_logs_append_only ON maintenance_logs;

CREATE TRIGGER maintenance_logs_append_only BEFORE UPDATE OR DELETE ON maintenance_logs
     FOR EACH ROW EXECUTE FUNCTION maintenance_logs_append_only();

