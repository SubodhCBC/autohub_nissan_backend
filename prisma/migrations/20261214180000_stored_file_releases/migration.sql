-- Purge of photos dropped from the auto-match queue. Removing (or consuming) a queue entry records
-- its files here; the hourly maintenance job deletes each file and its blob 24 h later unless a
-- vehicle image, vehicle document, purchase document or queue entry references it by then.
-- Only released files are ever deleted: dealer documents and other uploads are never swept.

CREATE TABLE "stored_file_releases" (
  "stored_file_id" UUID NOT NULL,
  "released_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "stored_file_releases_pkey" PRIMARY KEY ("stored_file_id")
);

CREATE INDEX "stored_file_releases_released_at_idx" ON "stored_file_releases"("released_at");

ALTER TABLE "stored_file_releases" ADD CONSTRAINT "stored_file_releases_stored_file_id_fkey"
  FOREIGN KEY ("stored_file_id") REFERENCES "stored_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Admins record releases (inside the queue transaction); only SYSTEM reads and deletes them.
GRANT SELECT, INSERT, DELETE ON "stored_file_releases" TO autohub_app;

ALTER TABLE "stored_file_releases" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY stored_file_releases_insert ON "stored_file_releases" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY stored_file_releases_system ON "stored_file_releases" FOR ALL
  USING (app.is_system()) WITH CHECK (app.is_system());

-- The purge deletes stored_files rows as SYSTEM; no other scope may delete files.
GRANT DELETE ON "stored_files" TO autohub_app;
CREATE POLICY stored_files_delete ON "stored_files" FOR DELETE
  USING (app.is_system());
