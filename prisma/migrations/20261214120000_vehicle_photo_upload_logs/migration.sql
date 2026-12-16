-- Bulk-image upload logs: one row per finished batch (up to 5 chassis .zip files) and one per
-- .zip with its outcome (ATTACHED / WAITING / NO_NEW / EMPTY), as the admin's browser reported it
-- after uploading the photos through POST /vehicles/photos.

-- 1. Tables ---------------------------------------------------------------------
CREATE TABLE "vehicle_photo_upload_logs" (
  "id" UUID NOT NULL,
  "started_at" TIMESTAMPTZ(3) NOT NULL,
  "completed_at" TIMESTAMPTZ(3) NOT NULL,
  "uploaded_by_user_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "vehicle_photo_upload_logs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vehicle_photo_upload_log_items" (
  "id" UUID NOT NULL,
  "log_id" UUID NOT NULL,
  "sort_order" INTEGER NOT NULL,
  "file_name" VARCHAR(255) NOT NULL,
  "chassis" VARCHAR(64) NOT NULL,
  "result" VARCHAR(16) NOT NULL,
  "photos" INTEGER NOT NULL,
  "added" INTEGER NOT NULL,
  "ignored" INTEGER NOT NULL,
  "vehicle_id" UUID,
  "reason" VARCHAR(200),
  "uploaded_at" TIMESTAMPTZ(3),
  "images" JSONB NOT NULL DEFAULT '[]',

  CONSTRAINT "vehicle_photo_upload_log_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "vehicle_photo_upload_logs_uploaded_by_user_id_idx" ON "vehicle_photo_upload_logs"("uploaded_by_user_id");
CREATE INDEX "vehicle_photo_upload_log_items_log_id_sort_order_idx" ON "vehicle_photo_upload_log_items"("log_id", "sort_order");
CREATE INDEX "vehicle_photo_upload_log_items_vehicle_id_idx" ON "vehicle_photo_upload_log_items"("vehicle_id");

ALTER TABLE "vehicle_photo_upload_logs" ADD CONSTRAINT "vehicle_photo_upload_logs_uploaded_by_user_id_fkey"
  FOREIGN KEY ("uploaded_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vehicle_photo_upload_log_items" ADD CONSTRAINT "vehicle_photo_upload_log_items_log_id_fkey"
  FOREIGN KEY ("log_id") REFERENCES "vehicle_photo_upload_logs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- A deleted vehicle leaves its log rows (the chassis and counts stay readable).
ALTER TABLE "vehicle_photo_upload_log_items" ADD CONSTRAINT "vehicle_photo_upload_log_items_vehicle_id_fkey"
  FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 2. Integrity ------------------------------------------------------------------
ALTER TABLE "vehicle_photo_upload_logs" ADD CONSTRAINT "vehicle_photo_upload_logs_times_chk"
  CHECK ("completed_at" >= "started_at");
ALTER TABLE "vehicle_photo_upload_log_items" ADD CONSTRAINT "vehicle_photo_upload_log_items_result_chk"
  CHECK ("result" IN ('ATTACHED', 'WAITING', 'NO_NEW', 'EMPTY'));
ALTER TABLE "vehicle_photo_upload_log_items" ADD CONSTRAINT "vehicle_photo_upload_log_items_counts_chk"
  CHECK ("photos" >= 0 AND "added" >= 0 AND "ignored" >= 0 AND "added" <= "photos");
ALTER TABLE "vehicle_photo_upload_log_items" ADD CONSTRAINT "vehicle_photo_upload_log_items_images_chk"
  CHECK (jsonb_typeof("images") = 'array');

-- 3. Least-privilege grants: the log is append-only, so no UPDATE or DELETE -----
GRANT SELECT, INSERT ON "vehicle_photo_upload_logs", "vehicle_photo_upload_log_items" TO autohub_app;

-- 4. Row-Level Security: AutoHub admins (and SYSTEM) only ------------------------
ALTER TABLE "vehicle_photo_upload_logs"      ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "vehicle_photo_upload_log_items" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY vehicle_photo_upload_logs_admin ON "vehicle_photo_upload_logs" FOR ALL
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY vehicle_photo_upload_log_items_admin ON "vehicle_photo_upload_log_items" FOR ALL
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());
