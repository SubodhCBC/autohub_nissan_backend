-- =============================================================================
-- Security baseline
--   1. Least-privileged application role (`autohub_app`)
--   2. Request-context helpers read by RLS policies
--   3. Data integrity constraints
--   4. Explicit grants (no default privileges)
--   5. Row-Level Security — ENABLED + FORCED, fail-closed
--   6. Append-only audit log
--   7. Atomic, shared rate-limit counter
--
-- RULE FOR EVERY FUTURE MIGRATION THAT ADDS A TABLE:
--   GRANT only the verbs the app needs, then ENABLE + FORCE ROW LEVEL SECURITY
--   and add policies. test/security/rls.e2e-spec.ts fails if a table is missed.
-- =============================================================================

-- 1. Application role ---------------------------------------------------------
-- Created WITHOUT LOGIN and WITHOUT a password, so no secret ever lives in a
-- migration. Enable login once per environment (README → "Database roles").
-- In Azure, the Container App's managed identity is granted this role instead.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autohub_app') THEN
    CREATE ROLE autohub_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO autohub_app;

-- 2. Request-context helpers ----------------------------------------------------
-- DatabaseService sets these per transaction with set_config(..., is_local => true).
-- Unset settings resolve to NULL, so every policy below denies by default.
CREATE SCHEMA app;
REVOKE ALL ON SCHEMA app FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO autohub_app;

CREATE FUNCTION app.ctx_role() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(pg_catalog.current_setting('app.role', true), '') $$;

CREATE FUNCTION app.ctx_user_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(pg_catalog.current_setting('app.user_id', true), '')::uuid $$;

CREATE FUNCTION app.ctx_dealer_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(pg_catalog.current_setting('app.dealer_id', true), '')::uuid $$;

-- Trusted server-side flows that run before a user is known (sign-in, refresh).
CREATE FUNCTION app.is_system() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(app.ctx_role() = 'SYSTEM', false) $$;

CREATE FUNCTION app.is_admin() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(app.ctx_role() = 'AUTOHUB_ADMIN', false) $$;

-- Platform staff with programme-wide read access.
CREATE FUNCTION app.is_staff() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(app.ctx_role() IN ('AUTOHUB_ADMIN', 'READONLY_AUDITOR'), false) $$;

-- 3. Integrity constraints ------------------------------------------------------
-- Dealer roles always belong to exactly one dealership; platform roles never do.
ALTER TABLE "users" ADD CONSTRAINT "users_dealer_scope_chk" CHECK (
  ("role" IN ('DEALER_APPLICANT', 'DEALER_USER', 'DEALER_ADMIN')) = ("dealer_id" IS NOT NULL)
);
-- Emails are compared case-insensitively; the app normalises, the database enforces.
ALTER TABLE "users" ADD CONSTRAINT "users_email_normalised_chk" CHECK ("email" = lower(btrim("email")));
ALTER TABLE "users" ADD CONSTRAINT "users_failed_login_count_chk" CHECK ("failed_login_count" >= 0);
ALTER TABLE "stored_files" ADD CONSTRAINT "stored_files_size_chk" CHECK ("size_bytes" > 0);

-- 4. Grants (explicit, least privilege) ----------------------------------------
GRANT SELECT, INSERT, UPDATE ON "dealers", "users", "mfa_factors", "sessions", "refresh_tokens",
  "auth_challenges", "stored_files" TO autohub_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "mfa_recovery_codes" TO autohub_app;
GRANT SELECT, INSERT ON "audit_logs" TO autohub_app; -- no UPDATE / DELETE, ever
GRANT SELECT, INSERT, UPDATE, DELETE ON "rate_limit_buckets" TO autohub_app; -- no tenant data, no RLS

-- 5. Row-Level Security ---------------------------------------------------------
ALTER TABLE "dealers"            ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "users"              ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "mfa_factors"        ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "mfa_recovery_codes" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "sessions"           ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "refresh_tokens"     ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "auth_challenges"    ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs"         ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "stored_files"       ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- dealers: staff see all; dealer users see only their own dealership.
CREATE POLICY dealers_select ON "dealers" FOR SELECT
  USING (app.is_system() OR app.is_staff() OR "id" = app.ctx_dealer_id());
CREATE POLICY dealers_insert ON "dealers" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY dealers_update ON "dealers" FOR UPDATE
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());

-- users: everyone sees themselves; dealer admins see their dealership's users;
-- staff see all. Only administrators (or SYSTEM auth flows) write.
CREATE POLICY users_select ON "users" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR "id" = app.ctx_user_id()
    OR (app.ctx_role() = 'DEALER_ADMIN' AND "dealer_id" = app.ctx_dealer_id())
  );
CREATE POLICY users_insert ON "users" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY users_update ON "users" FOR UPDATE
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());

-- Credential material is only ever touched by the authentication flows.
CREATE POLICY mfa_factors_system ON "mfa_factors" FOR ALL
  USING (app.is_system()) WITH CHECK (app.is_system());
CREATE POLICY mfa_recovery_codes_system ON "mfa_recovery_codes" FOR ALL
  USING (app.is_system()) WITH CHECK (app.is_system());
CREATE POLICY refresh_tokens_system ON "refresh_tokens" FOR ALL
  USING (app.is_system()) WITH CHECK (app.is_system());
CREATE POLICY auth_challenges_system ON "auth_challenges" FOR ALL
  USING (app.is_system()) WITH CHECK (app.is_system());

-- sessions: managed by auth flows; a user may list their own.
CREATE POLICY sessions_system ON "sessions" FOR ALL
  USING (app.is_system()) WITH CHECK (app.is_system());
CREATE POLICY sessions_select_own ON "sessions" FOR SELECT
  USING ("user_id" = app.ctx_user_id());

-- audit_logs: any scoped context may append; only staff may read.
CREATE POLICY audit_logs_insert ON "audit_logs" FOR INSERT
  WITH CHECK (app.ctx_role() IS NOT NULL);
CREATE POLICY audit_logs_select ON "audit_logs" FOR SELECT
  USING (app.is_staff());

-- stored_files: owner, same dealership, or staff may read. Uploads are always
-- attributed to the caller; scan-status updates come from SYSTEM only.
CREATE POLICY stored_files_select ON "stored_files" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR "owner_user_id" = app.ctx_user_id()
    OR ("dealer_id" IS NOT NULL AND "dealer_id" = app.ctx_dealer_id())
  );
CREATE POLICY stored_files_insert ON "stored_files" FOR INSERT
  WITH CHECK (
    app.is_system()
    OR ("owner_user_id" = app.ctx_user_id() AND "dealer_id" IS NOT DISTINCT FROM app.ctx_dealer_id())
  );
CREATE POLICY stored_files_update ON "stored_files" FOR UPDATE
  USING (app.is_system()) WITH CHECK (app.is_system());

-- 6. Append-only audit log ------------------------------------------------------
-- Blocks UPDATE/DELETE/TRUNCATE for EVERY role, including the owner. Retention
-- purges (Phase 2) will run as a dedicated, audited maintenance job.
CREATE FUNCTION app.reject_audit_mutation() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER audit_logs_append_only
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION app.reject_audit_mutation();
CREATE TRIGGER audit_logs_no_truncate
  BEFORE TRUNCATE ON "audit_logs"
  FOR EACH STATEMENT EXECUTE FUNCTION app.reject_audit_mutation();

-- 7. Rate limiting ---------------------------------------------------------------
-- One atomic round trip per request, shared by every replica. Mirrors the
-- semantics of @nestjs/throttler's in-memory storage: a fixed window of
-- `p_ttl_ms`; once hits exceed `p_limit` the key is blocked for `p_block_ms`
-- and blocked requests are not counted. Times are returned in seconds.
CREATE FUNCTION app.rate_limit_hit(p_key text, p_ttl_ms integer, p_limit integer, p_block_ms integer)
  RETURNS TABLE (total_hits integer, seconds_to_expire integer, is_blocked boolean, seconds_to_block_expire integer)
  LANGUAGE plpgsql
  AS $$
DECLARE
  v_now    timestamptz := clock_timestamp();
  v_bucket "rate_limit_buckets"%ROWTYPE;
BEGIN
  INSERT INTO "rate_limit_buckets" ("key", "hits", "window_ends_at", "blocked_until")
  VALUES (p_key, 0, v_now + make_interval(secs => p_ttl_ms / 1000.0), NULL)
  ON CONFLICT ("key") DO NOTHING;

  SELECT * INTO v_bucket FROM "rate_limit_buckets" WHERE "key" = p_key FOR UPDATE;

  IF v_bucket.blocked_until IS NULL OR v_bucket.blocked_until <= v_now THEN
    -- Start a new window when the old one (or a finished block) has expired.
    IF v_bucket.window_ends_at <= v_now OR v_bucket.blocked_until IS NOT NULL THEN
      v_bucket.hits := 0;
      v_bucket.window_ends_at := v_now + make_interval(secs => p_ttl_ms / 1000.0);
      v_bucket.blocked_until := NULL;
    END IF;

    v_bucket.hits := v_bucket.hits + 1;
    IF v_bucket.hits > p_limit THEN
      v_bucket.blocked_until := v_now + make_interval(secs => p_block_ms / 1000.0);
    END IF;

    UPDATE "rate_limit_buckets"
       SET "hits" = v_bucket.hits,
           "window_ends_at" = v_bucket.window_ends_at,
           "blocked_until" = v_bucket.blocked_until
     WHERE "key" = p_key;
  END IF;

  RETURN QUERY SELECT
    v_bucket.hits,
    greatest(0, ceil(extract(epoch FROM v_bucket.window_ends_at - v_now)))::integer,
    coalesce(v_bucket.blocked_until > v_now, false),
    coalesce(greatest(0, ceil(extract(epoch FROM v_bucket.blocked_until - v_now)))::integer, 0);
END
$$;

-- Housekeeping for expired buckets (called periodically by the app).
CREATE FUNCTION app.rate_limit_purge() RETURNS integer
  LANGUAGE sql
  AS $$
  WITH deleted AS (
    DELETE FROM "rate_limit_buckets"
     WHERE "window_ends_at" < clock_timestamp() - interval '1 hour'
       AND ("blocked_until" IS NULL OR "blocked_until" < clock_timestamp())
    RETURNING 1
  )
  SELECT count(*)::integer FROM deleted
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.ctx_role(), app.ctx_user_id(), app.ctx_dealer_id(),
  app.is_system(), app.is_admin(), app.is_staff(),
  app.rate_limit_hit(text, integer, integer, integer), app.rate_limit_purge()
TO autohub_app;
