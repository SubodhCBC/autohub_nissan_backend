-- NFS Japan shared-drive vehicle import ("Nissan NZ Used Import Programme: Vehicle Data and Photo
-- File Specification" v1.0). Each batch folder (vehicles_<batch>.csv + photos_<batch>.zip) is loaded
-- into DRAFT vehicles; what was accepted, rejected or flagged is kept per batch for the report.
--
-- * vehicles: new body_type, yard_location and nfs_reference columns from the vehicle file; the batch
--   that last wrote the vehicle; and an import_flag an admin clears after checking (e.g. photo_count
--   did not match the photos supplied).
-- * vehicles: auction_grade becomes optional (it is optional in the file), interior / exterior grade
--   accept E, and fuel type accepts 'Plug-in Hybrid'. Existing rows already satisfy the wider checks.
-- * New admin-only tables vehicle_import_batches and vehicle_import_issues (RLS below).
-- No vehicles policy or grant changes: the column-agnostic vehicles grants and policies cover the new
-- columns.

-- 1. Enums --------------------------------------------------------------------------
CREATE TYPE "VehicleImportBatchStatus" AS ENUM ('PROCESSING', 'COMPLETED', 'REJECTED', 'FAILED');
CREATE TYPE "VehicleImportIssueScope" AS ENUM ('BATCH', 'VEHICLE', 'PHOTO');
CREATE TYPE "VehicleImportIssueOutcome" AS ENUM ('REJECTED', 'FLAGGED');

-- 2. Tables -------------------------------------------------------------------------
CREATE TABLE "vehicle_import_batches" (
  "id" UUID NOT NULL,
  "batch_name" VARCHAR(32) NOT NULL,
  "status" "VehicleImportBatchStatus" NOT NULL DEFAULT 'PROCESSING',
  "vehicle_rows" INTEGER NOT NULL DEFAULT 0,
  "vehicles_created" INTEGER NOT NULL DEFAULT 0,
  "vehicles_updated" INTEGER NOT NULL DEFAULT 0,
  "vehicles_rejected" INTEGER NOT NULL DEFAULT 0,
  "vehicles_flagged" INTEGER NOT NULL DEFAULT 0,
  "photos_received" INTEGER NOT NULL DEFAULT 0,
  "photos_loaded" INTEGER NOT NULL DEFAULT 0,
  "photos_rejected" INTEGER NOT NULL DEFAULT 0,
  "report_file_name" VARCHAR(255),
  "started_by_user_id" UUID,
  "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at" TIMESTAMPTZ(3),

  CONSTRAINT "vehicle_import_batches_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vehicle_import_issues" (
  "id" UUID NOT NULL,
  "batch_id" UUID NOT NULL,
  "sort_order" INTEGER NOT NULL,
  "scope" "VehicleImportIssueScope" NOT NULL,
  "outcome" "VehicleImportIssueOutcome" NOT NULL,
  "line" INTEGER,
  "chassis_number" VARCHAR(64),
  "file_name" VARCHAR(255),
  "column_name" VARCHAR(64),
  "message" VARCHAR(500) NOT NULL,
  "vehicle_id" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "vehicle_import_issues_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "vehicle_import_batches_batch_name_key" ON "vehicle_import_batches"("batch_name");
CREATE INDEX "vehicle_import_batches_status_started_at_idx" ON "vehicle_import_batches"("status", "started_at");
CREATE INDEX "vehicle_import_batches_started_by_user_id_idx" ON "vehicle_import_batches"("started_by_user_id");
CREATE INDEX "vehicle_import_issues_batch_id_sort_order_idx" ON "vehicle_import_issues"("batch_id", "sort_order");
CREATE INDEX "vehicle_import_issues_vehicle_id_idx" ON "vehicle_import_issues"("vehicle_id");

ALTER TABLE "vehicle_import_batches" ADD CONSTRAINT "vehicle_import_batches_started_by_user_id_fkey"
  FOREIGN KEY ("started_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vehicle_import_issues" ADD CONSTRAINT "vehicle_import_issues_batch_id_fkey"
  FOREIGN KEY ("batch_id") REFERENCES "vehicle_import_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- A deleted vehicle leaves its issues (chassis number and message stay readable).
ALTER TABLE "vehicle_import_issues" ADD CONSTRAINT "vehicle_import_issues_vehicle_id_fkey"
  FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 3. vehicles: new columns and wider value checks -----------------------------------
ALTER TABLE "vehicles"
  ADD COLUMN "body_type"       VARCHAR(16),
  ADD COLUMN "yard_location"   VARCHAR(200),
  ADD COLUMN "nfs_reference"   VARCHAR(64),
  ADD COLUMN "import_batch_id" UUID,
  ADD COLUMN "import_flag"     VARCHAR(200),
  ALTER COLUMN "auction_grade" DROP NOT NULL;

CREATE INDEX "vehicles_import_batch_id_idx" ON "vehicles"("import_batch_id");
-- Batches are never deleted in practice; if one is, its vehicles stay and lose the link.
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_import_batch_id_fkey"
  FOREIGN KEY ("import_batch_id") REFERENCES "vehicle_import_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_body_type_chk" CHECK (
  "body_type" IS NULL OR "body_type" IN ('Hatchback', 'Sedan', 'SUV', 'Wagon', 'MPV', 'Van', 'Ute', 'Kei')
);

ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_auction_grade_chk";
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_auction_grade_chk" CHECK (
  "auction_grade" IS NULL OR "auction_grade" ~ '^(R|RA|S|[1-6](\.5)?)$'
);

ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_interior_grade_chk";
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_interior_grade_chk" CHECK (
  "interior_grade" IS NULL OR "interior_grade" IN ('A', 'B', 'C', 'D', 'E')
);
ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_exterior_grade_chk";
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_exterior_grade_chk" CHECK (
  "exterior_grade" IS NULL OR "exterior_grade" IN ('A', 'B', 'C', 'D', 'E')
);

ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_fuel_type_chk";
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_fuel_type_chk" CHECK (
  "fuel_type" IN ('Gasoline', 'Diesel', 'Hybrid', 'Plug-in Hybrid', 'Electric', 'Petrol', 'e-Power', '100% Electric')
);

-- 4. Integrity of the import tables ----------------------------------------------------
ALTER TABLE "vehicle_import_batches" ADD CONSTRAINT "vehicle_import_batches_batch_name_chk"
  CHECK ("batch_name" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}_B[0-9]{2}$');
ALTER TABLE "vehicle_import_batches" ADD CONSTRAINT "vehicle_import_batches_counts_chk" CHECK (
  "vehicle_rows" >= 0 AND "vehicles_created" >= 0 AND "vehicles_updated" >= 0
  AND "vehicles_rejected" >= 0 AND "vehicles_flagged" >= 0
  AND "photos_received" >= 0 AND "photos_loaded" >= 0 AND "photos_rejected" >= 0
);
ALTER TABLE "vehicle_import_batches" ADD CONSTRAINT "vehicle_import_batches_times_chk"
  CHECK ("completed_at" IS NULL OR "completed_at" >= "started_at");
-- Only a running batch has no completion time.
ALTER TABLE "vehicle_import_batches" ADD CONSTRAINT "vehicle_import_batches_completed_chk"
  CHECK (("status" = 'PROCESSING') = ("completed_at" IS NULL));

ALTER TABLE "vehicle_import_issues" ADD CONSTRAINT "vehicle_import_issues_line_chk"
  CHECK ("line" IS NULL OR "line" >= 1);
ALTER TABLE "vehicle_import_issues" ADD CONSTRAINT "vehicle_import_issues_message_chk"
  CHECK (length(btrim("message")) > 0);
-- Only a vehicle that was loaded can be flagged.
ALTER TABLE "vehicle_import_issues" ADD CONSTRAINT "vehicle_import_issues_flagged_chk"
  CHECK ("outcome" = 'REJECTED' OR "scope" = 'VEHICLE');

-- 5. Least-privilege grants (autohub_auth inherits autohub_app) ----------------------
-- A batch's status and counts are updated as it is processed; issues are append-only.
-- Nothing is ever deleted through the app.
GRANT SELECT, INSERT, UPDATE ON "vehicle_import_batches" TO autohub_app;
GRANT SELECT, INSERT ON "vehicle_import_issues" TO autohub_app;

-- 6. Row-Level Security: AutoHub admins (and SYSTEM, for the scheduled worker) only ----
ALTER TABLE "vehicle_import_batches" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "vehicle_import_issues"  ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY vehicle_import_batches_admin ON "vehicle_import_batches" FOR ALL
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY vehicle_import_issues_admin ON "vehicle_import_issues" FOR ALL
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());
