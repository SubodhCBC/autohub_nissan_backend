-- Bulk vehicle photos: a saved auto-match queue for photos whose chassis / VIN has no
-- vehicle yet, and an index for matching vehicles by compact chassis key.
--
-- The browser extracts photo .zip archives and uploads the JPEGs through
-- POST /files/batch; the backend only ever sees stored file ids grouped by chassis key.

-- 1. Tables ---------------------------------------------------------------------
CREATE TABLE "vehicle_photo_queue_entries" (
  "id" UUID NOT NULL,
  "chassis_key" VARCHAR(64) NOT NULL,
  "display_key" VARCHAR(64) NOT NULL,
  "archive_name" VARCHAR(255) NOT NULL,
  "saved_by_user_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "vehicle_photo_queue_entries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vehicle_photo_queue_files" (
  "id" UUID NOT NULL,
  "entry_id" UUID NOT NULL,
  "stored_file_id" UUID NOT NULL,
  "sort_order" INTEGER NOT NULL DEFAULT 0,

  CONSTRAINT "vehicle_photo_queue_files_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "vehicle_photo_queue_entries_chassis_key_key" ON "vehicle_photo_queue_entries"("chassis_key");
CREATE UNIQUE INDEX "vehicle_photo_queue_files_entry_id_stored_file_id_key" ON "vehicle_photo_queue_files"("entry_id", "stored_file_id");
CREATE INDEX "vehicle_photo_queue_files_stored_file_id_idx" ON "vehicle_photo_queue_files"("stored_file_id");

ALTER TABLE "vehicle_photo_queue_entries" ADD CONSTRAINT "vehicle_photo_queue_entries_saved_by_user_id_fkey"
  FOREIGN KEY ("saved_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vehicle_photo_queue_files" ADD CONSTRAINT "vehicle_photo_queue_files_entry_id_fkey"
  FOREIGN KEY ("entry_id") REFERENCES "vehicle_photo_queue_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "vehicle_photo_queue_files" ADD CONSTRAINT "vehicle_photo_queue_files_stored_file_id_fkey"
  FOREIGN KEY ("stored_file_id") REFERENCES "stored_files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2. Integrity ------------------------------------------------------------------
-- The key is the compact form the API computes: uppercase letters and digits only.
ALTER TABLE "vehicle_photo_queue_entries" ADD CONSTRAINT "vehicle_photo_queue_entries_chassis_key_chk"
  CHECK ("chassis_key" ~ '^[A-Z0-9]{1,64}$');

-- Matching photos to vehicles compares this same compact form of vin_chassis.
CREATE INDEX "vehicles_vin_chassis_compact_idx" ON "vehicles" ((regexp_replace(upper("vin_chassis"), '[^A-Z0-9]', '', 'g')));

-- 3. Least-privilege grants (autohub_auth inherits autohub_app) -------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON "vehicle_photo_queue_entries", "vehicle_photo_queue_files" TO autohub_app;

-- 4. Row-Level Security: AutoHub admins (and SYSTEM) only ------------------------
ALTER TABLE "vehicle_photo_queue_entries" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "vehicle_photo_queue_files"   ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY vehicle_photo_queue_entries_admin ON "vehicle_photo_queue_entries" FOR ALL
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY vehicle_photo_queue_files_admin ON "vehicle_photo_queue_files" FOR ALL
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());
