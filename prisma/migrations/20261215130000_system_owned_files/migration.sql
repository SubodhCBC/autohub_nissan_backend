-- Files stored by the system itself (photos loaded from the NFS Japan shared drive by the scheduled
-- import) have no uploading user: owner_user_id becomes optional.
--
-- RLS is unchanged. Inserting a row without an owner already needs SYSTEM scope: the insert policy
-- otherwise requires owner_user_id = app.ctx_user_id(), which NULL never satisfies. Such files are
-- readable by SYSTEM, platform staff, and through the vehicle images that reference them, exactly
-- like any other vehicle photo.

ALTER TABLE "stored_files" ALTER COLUMN "owner_user_id" DROP NOT NULL;
