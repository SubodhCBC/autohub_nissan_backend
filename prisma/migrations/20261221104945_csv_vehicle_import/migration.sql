-- =============================================================================
-- Vehicle list import from /admin/upload (POST /vehicle-imports/extract and /commit).
--
--   * vehicle_import_batches.source / file_name: a committed vehicle list is recorded as an
--     import batch (CSV_UPLOAD) next to the NFS Japan folders, so it shows in
--     GET /vehicle-imports and its vehicles carry import_batch_id. Its batch_name is made by
--     the server (csv_<yyyymmdd>_<hhmmss>_<4 hex>); the folder-name rule stays for NFS_FOLDER.
--   * vehicle_import_translations: cache of Japanese → English cell translations by
--     (field, source text), so the same text is translated once across files and admins.
--   * vehicle_import_column_synonyms: extra column headers, added by SQL, on top of the
--     built-in list in the code.
--
-- Rollback (Prisma has no down migrations), in this order:
--   DELETE FROM "vehicle_import_batches" WHERE "source" = 'CSV_UPLOAD';  -- vehicles keep their data; import_batch_id becomes NULL
--   ALTER TABLE "vehicle_import_batches" DROP CONSTRAINT "vehicle_import_batches_source_chk";
--   ALTER TABLE "vehicle_import_batches" ADD CONSTRAINT "vehicle_import_batches_batch_name_chk"
--     CHECK ("batch_name" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}_B[0-9]{2}$');
--   ALTER TABLE "vehicle_import_batches" DROP COLUMN "source", DROP COLUMN "file_name";
--   DROP TABLE "vehicle_import_translations"; DROP TABLE "vehicle_import_column_synonyms";
--   DROP TYPE "VehicleImportSource";
-- Nothing here drops or narrows existing data: existing batches become NFS_FOLDER.
-- =============================================================================

-- 1. Import batches: where a batch came from ----------------------------------------
CREATE TYPE "VehicleImportSource" AS ENUM ('NFS_FOLDER', 'CSV_UPLOAD');

ALTER TABLE "vehicle_import_batches"
  ADD COLUMN "source"    "VehicleImportSource" NOT NULL DEFAULT 'NFS_FOLDER',
  ADD COLUMN "file_name" VARCHAR(255);

-- The folder-name rule now applies to NFS folders only; a vehicle list has a server-made name
-- and always its file name.
ALTER TABLE "vehicle_import_batches" DROP CONSTRAINT "vehicle_import_batches_batch_name_chk";
ALTER TABLE "vehicle_import_batches" ADD CONSTRAINT "vehicle_import_batches_source_chk" CHECK (
  ("source" = 'NFS_FOLDER' AND "batch_name" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}_B[0-9]{2}$' AND "file_name" IS NULL)
  OR ("source" = 'CSV_UPLOAD' AND "batch_name" ~ '^csv_[0-9]{8}_[0-9]{6}_[0-9a-f]{4}$'
      AND "file_name" IS NOT NULL AND length(btrim("file_name")) > 0)
);

-- 2. Translation cache -----------------------------------------------------------------
CREATE TABLE "vehicle_import_translations" (
    "id" UUID NOT NULL,
    "field" VARCHAR(32) NOT NULL,
    "source_text" VARCHAR(500) NOT NULL,
    "translated_text" VARCHAR(1000) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vehicle_import_translations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "vehicle_import_translations_field_chk" CHECK ("field" IN (
      'model', 'grade', 'color', 'meter', 'remarks', 'memo', 'japanLocation',
      'transmission', 'fuelType', 'vehicleHistory', 'welfareVehicle', 'inspectionExpiry'
    )),
    CONSTRAINT "vehicle_import_translations_text_chk"
      CHECK (length(btrim("source_text")) > 0 AND length(btrim("translated_text")) > 0)
);

-- The unique key is also the lookup index (field, source_text).
CREATE UNIQUE INDEX "vehicle_import_translations_field_source_text_key"
  ON "vehicle_import_translations"("field", "source_text");

-- 3. Extra column headers ----------------------------------------------------------------
CREATE TABLE "vehicle_import_column_synonyms" (
    "id" UUID NOT NULL,
    "field" VARCHAR(32) NOT NULL,
    "synonym" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vehicle_import_column_synonyms_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "vehicle_import_column_synonyms_field_chk" CHECK ("field" IN (
      'lotNo', 'vinChassis', 'model', 'modelCode', 'grade', 'doors', 'transmission', 'color',
      'fuelType', 'odometerKm', 'meter', 'firstRegistration', 'inspectionExpiry', 'welfareVehicle',
      'vehicleHistory', 'auctionCondition', 'carCostJPY', 'japanLocation', 'remarks', 'memo'
    )),
    -- Stored normalised, as the code compares it: lower case, no spaces.
    CONSTRAINT "vehicle_import_column_synonyms_synonym_chk"
      CHECK ("synonym" = lower("synonym") AND "synonym" !~ '\s' AND length("synonym") > 0)
);

CREATE UNIQUE INDEX "vehicle_import_column_synonyms_synonym_key" ON "vehicle_import_column_synonyms"("synonym");

-- 4. Least-privilege grants (autohub_auth inherits autohub_app) ----------------------
-- Translations are added and read, never changed or deleted through the app.
GRANT SELECT, INSERT ON "vehicle_import_translations" TO autohub_app;
-- Synonyms are maintained by SQL; the app only reads them.
GRANT SELECT ON "vehicle_import_column_synonyms" TO autohub_app;

-- 5. Row-Level Security: AutoHub admins only ------------------------------------------
ALTER TABLE "vehicle_import_translations"    ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "vehicle_import_column_synonyms" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY vehicle_import_translations_select ON "vehicle_import_translations" FOR SELECT
  USING (app.is_system() OR app.is_admin());
CREATE POLICY vehicle_import_translations_insert ON "vehicle_import_translations" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY vehicle_import_column_synonyms_select ON "vehicle_import_column_synonyms" FOR SELECT
  USING (app.is_system() OR app.is_admin());
