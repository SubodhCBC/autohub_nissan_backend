-- CreateTable
CREATE TABLE "mail_outbox" (
    "id" UUID NOT NULL,
    "payload_ciphertext" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),
    "failed_at" TIMESTAMPTZ(3),
    "last_error" VARCHAR(300),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mail_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "mail_outbox_next_attempt_at_idx" ON "mail_outbox"("next_attempt_at");

-- CreateIndex
CREATE INDEX "auth_challenges_expires_at_idx" ON "auth_challenges"("expires_at");

-- CreateIndex
CREATE INDEX "refresh_tokens_expires_at_idx" ON "refresh_tokens"("expires_at");

-- CreateIndex
CREATE INDEX "sessions_expires_at_idx" ON "sessions"("expires_at");

-- =============================================================================
-- Hand-written hardening (production readiness audit)
--
--   H3  SYSTEM scope is bound to a separate database role. `autohub_app` (the
--       role behind every user-scoped request) can no longer grant itself
--       SYSTEM by calling set_config('app.role', 'SYSTEM'), and it has no
--       privileges at all on credential material.
--   M5  One-statement session lookup for the authentication guard.
--   C1  RLS for the mail outbox.
--   M7  DELETE grants for the maintenance purge (auth role only).
-- =============================================================================

-- 1. Authentication role -----------------------------------------------------
-- Used ONLY by DatabaseService.asSystem() (sign-in, refresh, reset, the auth
-- guard, background workers). Created NOLOGIN without a password, like
-- autohub_app; enable login per environment (README → Local setup).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autohub_auth') THEN
    CREATE ROLE autohub_auth NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- autohub_auth inherits every grant of autohub_app; the reverse is never true.
GRANT autohub_app TO autohub_auth;

-- 2. SYSTEM scope requires membership of autohub_auth --------------------------
-- set_config('app.role', 'SYSTEM') from the app role is now inert.
CREATE OR REPLACE FUNCTION app.is_system() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$
    SELECT coalesce(app.ctx_role() = 'SYSTEM', false)
       AND pg_catalog.pg_has_role(current_user, 'autohub_auth', 'MEMBER')
  $$;

-- 3. Credential material: auth role only ---------------------------------------
REVOKE ALL ON "mfa_factors", "mfa_recovery_codes", "refresh_tokens", "auth_challenges" FROM autohub_app;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON "mfa_factors", "mfa_recovery_codes", "refresh_tokens", "auth_challenges" TO autohub_auth;

-- users: the app role never sees or writes password hashes and lockout state.
REVOKE SELECT, INSERT, UPDATE ON "users" FROM autohub_app;
GRANT SELECT ("id", "email", "full_name", "role", "status", "dealer_id", "mfa_enabled_at",
              "last_login_at", "created_at", "updated_at") ON "users" TO autohub_app;
-- failed_login_count is included because Prisma always writes its default (0).
GRANT INSERT ("id", "email", "full_name", "role", "status", "dealer_id", "failed_login_count", "created_at", "updated_at")
  ON "users" TO autohub_app;
GRANT UPDATE ("full_name", "role", "status", "dealer_id", "updated_at") ON "users" TO autohub_app;
GRANT SELECT, INSERT, UPDATE ON "users" TO autohub_auth;

-- sessions: users may list their own; only the auth flows create, revoke or purge.
REVOKE INSERT, UPDATE ON "sessions" FROM autohub_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "sessions" TO autohub_auth;

-- 4. Mail outbox ----------------------------------------------------------------
-- Any scoped context may enqueue (INSERT without RETURNING); only the delivery
-- worker (SYSTEM) may read, update or delete.
GRANT INSERT ON "mail_outbox" TO autohub_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "mail_outbox" TO autohub_auth;
ALTER TABLE "mail_outbox" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY mail_outbox_insert ON "mail_outbox" FOR INSERT
  WITH CHECK (app.ctx_role() IS NOT NULL);
CREATE POLICY mail_outbox_system ON "mail_outbox" FOR ALL
  USING (app.is_system()) WITH CHECK (app.is_system());

-- 5. One-statement session lookup (authentication guard) -----------------------
-- The function takes the SYSTEM scope for its own duration and then restores
-- the caller's scope, so the guard needs one round trip and no explicit
-- transaction. It still runs as the CALLER (SECURITY INVOKER): from any role
-- other than autohub_auth, app.is_system() is false and it returns nothing.
--
-- set_config() is used instead of a `SET app.role = ...` function clause:
-- attaching a custom (placeholder) setting to a function needs SUPERUSER, which
-- managed PostgreSQL (Azure Flexible Server, Neon) never grants. On an error
-- the transaction aborts, which discards the transaction-local setting too.
CREATE FUNCTION app.session_principal(p_session_id uuid, p_user_id uuid, p_idle_timeout_ms bigint)
  RETURNS TABLE (
    user_id uuid,
    email text,
    role "UserRole",
    status "UserStatus",
    dealer_id uuid,
    dealer_status "DealerStatus"
  )
  LANGUAGE plpgsql VOLATILE
  AS $$
#variable_conflict use_column
DECLARE
  v_caller_role text := pg_catalog.current_setting('app.role', true);
BEGIN
  PERFORM pg_catalog.set_config('app.role', 'SYSTEM', true);
  RETURN QUERY
    SELECT u."id", u."email"::text, u."role", u."status", u."dealer_id", d."status"
      FROM "sessions" s
      JOIN "users" u ON u."id" = s."user_id"
      LEFT JOIN "dealers" d ON d."id" = u."dealer_id"
     WHERE s."id" = p_session_id
       AND s."user_id" = p_user_id
       AND s."revoked_at" IS NULL
       AND s."expires_at" > pg_catalog.clock_timestamp()
       AND s."last_active_at" + make_interval(secs => p_idle_timeout_ms / 1000.0) > pg_catalog.clock_timestamp();
  PERFORM pg_catalog.set_config('app.role', coalesce(v_caller_role, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.session_principal(uuid, uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.session_principal(uuid, uuid, bigint) TO autohub_auth;
