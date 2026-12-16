-- Direct-to-storage photo uploads, and NFS Japan imports run from the portal.
--
-- * file_upload_intents: the server signs a short-lived, create-only SAS URL for one blob in the
--   quarantine container; the browser PUTs the photo there and asks the server to check it. On
--   success a stored_files row with the same id is written. Owner-only under RLS; the maintenance
--   job deletes intents (and any blob an abandoned one left) once they are old.
-- * stored_files: image_width / image_height, so later checks (the import's 1600 x 1200 rule) need
--   not download the photo again. Null for documents and for rows from before this migration.
--
-- Rollback (Prisma has no down migrations): DROP TABLE "file_upload_intents";
-- DROP TYPE "FileUploadIntentOutcome"; ALTER TABLE "stored_files" DROP COLUMN "image_width",
-- DROP COLUMN "image_height". Nothing else references them.

-- 1. stored_files: image size -------------------------------------------------------
ALTER TABLE "stored_files"
  ADD COLUMN "image_width"  INTEGER,
  ADD COLUMN "image_height" INTEGER;

ALTER TABLE "stored_files" ADD CONSTRAINT "stored_files_image_size_chk" CHECK (
  ("image_width" IS NULL AND "image_height" IS NULL)
  OR ("image_width" > 0 AND "image_height" > 0)
);

-- 2. file_upload_intents --------------------------------------------------------------
CREATE TYPE "FileUploadIntentOutcome" AS ENUM ('STORED', 'REJECTED');

CREATE TABLE "file_upload_intents" (
  "id" UUID NOT NULL,
  "owner_user_id" UUID NOT NULL,
  "container" VARCHAR(63) NOT NULL,
  "blob_name" VARCHAR(255) NOT NULL,
  "original_name" VARCHAR(255) NOT NULL,
  "declared_content_type" VARCHAR(100) NOT NULL,
  "declared_size_bytes" INTEGER NOT NULL,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "completed_at" TIMESTAMPTZ(3),
  "outcome" "FileUploadIntentOutcome",
  "rejection_reason" VARCHAR(200),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "file_upload_intents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "file_upload_intents_blob_name_key" ON "file_upload_intents"("blob_name");
CREATE INDEX "file_upload_intents_owner_user_id_created_at_idx" ON "file_upload_intents"("owner_user_id", "created_at");
CREATE INDEX "file_upload_intents_expires_at_idx" ON "file_upload_intents"("expires_at");

-- An intent means nothing without its user; deleting a user takes their open intents with it.
ALTER TABLE "file_upload_intents" ADD CONSTRAINT "file_upload_intents_owner_user_id_fkey"
  FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "file_upload_intents" ADD CONSTRAINT "file_upload_intents_size_chk"
  CHECK ("declared_size_bytes" > 0);
ALTER TABLE "file_upload_intents" ADD CONSTRAINT "file_upload_intents_times_chk"
  CHECK ("expires_at" > "created_at");
-- Completed exactly when it has an outcome; only a rejection carries a reason, and always does.
ALTER TABLE "file_upload_intents" ADD CONSTRAINT "file_upload_intents_outcome_chk" CHECK (
  ("completed_at" IS NULL) = ("outcome" IS NULL)
  AND coalesce("outcome" = 'REJECTED', false) = ("rejection_reason" IS NOT NULL)
);

-- 3. Least-privilege grants (autohub_auth inherits autohub_app) ------------------------
-- Users create and complete their own intents; only SYSTEM (maintenance) deletes them. Completing
-- is the only update, so only its columns are writable: the blob an intent points at never changes.
GRANT SELECT, INSERT, DELETE ON "file_upload_intents" TO autohub_app;
GRANT UPDATE ("completed_at", "outcome", "rejection_reason") ON "file_upload_intents" TO autohub_app;

-- 4. Row-Level Security ---------------------------------------------------------------
ALTER TABLE "file_upload_intents" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY file_upload_intents_select ON "file_upload_intents" FOR SELECT
  USING (app.is_system() OR "owner_user_id" = app.ctx_user_id());
CREATE POLICY file_upload_intents_insert ON "file_upload_intents" FOR INSERT
  WITH CHECK (app.is_system() OR "owner_user_id" = app.ctx_user_id());
CREATE POLICY file_upload_intents_update ON "file_upload_intents" FOR UPDATE
  USING (app.is_system() OR "owner_user_id" = app.ctx_user_id())
  WITH CHECK (app.is_system() OR "owner_user_id" = app.ctx_user_id());
CREATE POLICY file_upload_intents_delete ON "file_upload_intents" FOR DELETE
  USING (app.is_system());
