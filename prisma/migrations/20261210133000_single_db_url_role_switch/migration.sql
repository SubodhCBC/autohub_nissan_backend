-- Allow the single DATABASE_URL connection role (e.g. `neondb_owner` under
-- PostgreSQL 16+ CREATEROLE rules) to drop privileges per transaction via
-- `SET LOCAL ROLE "autohub_app"` and `SET LOCAL ROLE "autohub_auth"`.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper) THEN
    EXECUTE format('GRANT "autohub_app", "autohub_auth" TO %I WITH SET TRUE', current_user);
  END IF;
END
$$;
