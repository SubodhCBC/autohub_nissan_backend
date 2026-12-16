-- =============================================================================
-- Nissan dealer approval and the ability to stop purchases (User Stories v2)
--
--   * A dealership has one kind of login, DEALER. DEALER_APPLICANT, DEALER_USER
--     and DEALER_ADMIN are folded into it; what a dealer may do now follows the
--     dealership's status, not the login's role. Dealership team users go away.
--   * Nissan Financial Services and Nissan New Zealand staff get their own
--     roles. Both must approve a dealership before it can buy, and either can
--     stop (and resume) an approved dealership's purchases.
--   * A dealership awaiting approval may browse stock but not buy.
-- =============================================================================

-- 1. Drop what depends on the old role values or on the role columns ----------
DROP POLICY "users_delete" ON "users";
DROP POLICY "users_insert_dealer_admin" ON "users";
DROP POLICY "users_update_dealer_admin" ON "users";
DROP POLICY "users_select" ON "users";
DROP POLICY "notifications_select" ON "notifications";
DROP POLICY "notifications_insert" ON "notifications";
DROP POLICY "dealers_select" ON "dealers";
DROP POLICY "dealers_update_contact" ON "dealers";
DROP POLICY "dealers_resubmit_applicant" ON "dealers";
DROP POLICY "vehicles_select" ON "vehicles";
DROP POLICY "purchases_select" ON "purchases";
ALTER TABLE "users" DROP CONSTRAINT "users_dealer_scope_chk";
DROP FUNCTION app.session_principal(uuid, uuid, bigint);
DROP FUNCTION app.is_approved_dealer();

-- 2. New role type; every dealer login becomes DEALER --------------------------
-- Audit history keeps who acted: the actor's user id is unchanged, only the role
-- label of former dealer logins reads DEALER.
CREATE TYPE "UserRole_new" AS ENUM (
  'DEALER',
  'AUTOHUB_ADMIN',
  'HEIWA_AUTO',
  'READONLY_AUDITOR',
  'NISSAN_FINANCIAL_SERVICES',
  'NISSAN_NZ'
);

ALTER TABLE "users" ALTER COLUMN "role" TYPE "UserRole_new" USING (
  CASE WHEN "role"::text IN ('DEALER_APPLICANT', 'DEALER_USER', 'DEALER_ADMIN') THEN 'DEALER' ELSE "role"::text END
)::"UserRole_new";
ALTER TABLE "notifications" ALTER COLUMN "target_role" TYPE "UserRole_new" USING (
  CASE WHEN "target_role"::text IN ('DEALER_APPLICANT', 'DEALER_USER', 'DEALER_ADMIN') THEN 'DEALER' ELSE "target_role"::text END
)::"UserRole_new";
ALTER TABLE "audit_logs" ALTER COLUMN "actor_role" TYPE "UserRole_new" USING (
  CASE WHEN "actor_role"::text IN ('DEALER_APPLICANT', 'DEALER_USER', 'DEALER_ADMIN') THEN 'DEALER' ELSE "actor_role"::text END
)::"UserRole_new";

DROP TYPE "UserRole";
ALTER TYPE "UserRole_new" RENAME TO "UserRole";

ALTER TABLE "users" ADD CONSTRAINT "users_dealer_scope_chk" CHECK (("role" = 'DEALER') = ("dealer_id" IS NOT NULL));

-- 3. Notifications for stopping and resuming purchases ---------------------------
ALTER TYPE "NotificationType" ADD VALUE 'DEALER_PURCHASING_STOPPED';
ALTER TYPE "NotificationType" ADD VALUE 'DEALER_PURCHASING_RESUMED';

-- 4. Dealer approval and stop columns ---------------------------------------------
ALTER TABLE "dealers"
  ADD COLUMN "nfs_approved_at" TIMESTAMPTZ(3),
  ADD COLUMN "nfs_approved_by_user_id" UUID,
  ADD COLUMN "nfs_approved_by_name" VARCHAR(120),
  ADD COLUMN "nnz_approved_at" TIMESTAMPTZ(3),
  ADD COLUMN "nnz_approved_by_user_id" UUID,
  ADD COLUMN "nnz_approved_by_name" VARCHAR(120),
  ADD COLUMN "purchasing_stopped_at" TIMESTAMPTZ(3),
  ADD COLUMN "purchasing_stopped_by_user_id" UUID,
  ADD COLUMN "purchasing_stopped_by_name" VARCHAR(120),
  ADD COLUMN "purchasing_stop_reason" VARCHAR(500);

ALTER TABLE "dealers"
  ADD CONSTRAINT "dealers_nfs_approval_chk" CHECK (
    ("nfs_approved_at" IS NULL) = ("nfs_approved_by_name" IS NULL)
    AND ("nfs_approved_at" IS NOT NULL OR "nfs_approved_by_user_id" IS NULL)
  ),
  ADD CONSTRAINT "dealers_nnz_approval_chk" CHECK (
    ("nnz_approved_at" IS NULL) = ("nnz_approved_by_name" IS NULL)
    AND ("nnz_approved_at" IS NOT NULL OR "nnz_approved_by_user_id" IS NULL)
  ),
  ADD CONSTRAINT "dealers_purchasing_stop_chk" CHECK (
    ("purchasing_stopped_at" IS NULL) = ("purchasing_stopped_by_name" IS NULL)
    AND ("purchasing_stopped_at" IS NOT NULL OR ("purchasing_stopped_by_user_id" IS NULL AND "purchasing_stop_reason" IS NULL))
  );

-- 5. Party email addresses for the two Nissan approvers ---------------------------
-- Placeholders, like the other party addresses: an administrator sets the real ones.
UPDATE "programme_settings"
   SET "email_config" = jsonb_build_object(
         'nissanFinancialServices', jsonb_build_object('name', 'Nissan Financial Services', 'email', 'dealer-approvals@nissan-financial-services.example'),
         'nissanNz', jsonb_build_object('name', 'Nissan New Zealand', 'email', 'dealer-approvals@nissan-nz.example')
       ) || "email_config";

-- 6. RLS helpers -------------------------------------------------------------------
CREATE FUNCTION app.is_dealer() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(app.ctx_role() = 'DEALER', false) $$;

CREATE FUNCTION app.is_nissan_staff() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(app.ctx_role() IN ('NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ'), false) $$;

-- A dealer may browse stock while its application is open and once approved;
-- not when rejected or suspended. Buying is decided in the Buy Now transaction.
CREATE FUNCTION app.dealer_may_browse() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$
    SELECT app.is_dealer() AND EXISTS (
      SELECT 1 FROM "dealers" d
       WHERE d."id" = app.ctx_dealer_id()
         AND d."status" IN ('PENDING_APPROVAL', 'RETURNED_FOR_INFO', 'APPROVED')
    )
  $$;

REVOKE ALL ON FUNCTION app.is_dealer(), app.is_nissan_staff(), app.dealer_may_browse() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_dealer(), app.is_nissan_staff(), app.dealer_may_browse() TO autohub_app;

-- 7. Session principal, unchanged apart from the recreated role type ---------------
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

-- 8. Dealer self-update guard -------------------------------------------------------
-- Administrators and SYSTEM may change anything. Nissan staff may change only the
-- review and stop columns, and only their own organisation's approval. A dealer may
-- change contact details once approved, or the returned application while it is open.
CREATE OR REPLACE FUNCTION app.guard_dealer_self_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  v_role text := app.ctx_role();
BEGIN
  IF v_role IS NULL OR app.is_system() OR app.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."dealer_code" IS DISTINCT FROM OLD."dealer_code"
     OR NEW."legal_name" IS DISTINCT FROM OLD."legal_name"
     OR NEW."nzbn" IS DISTINCT FROM OLD."nzbn"
     OR NEW."cvs_option" IS DISTINCT FROM OLD."cvs_option"
     OR NEW."terms_accepted_version" IS DISTINCT FROM OLD."terms_accepted_version"
     OR NEW."terms_accepted_at" IS DISTINCT FROM OLD."terms_accepted_at"
     OR NEW."email_verified" IS DISTINCT FROM OLD."email_verified"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'Only AutoHub administrators may modify protected dealership fields'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF app.is_nissan_staff() THEN
    IF NEW."address" IS DISTINCT FROM OLD."address"
       OR NEW."location" IS DISTINCT FROM OLD."location"
       OR NEW."region" IS DISTINCT FROM OLD."region"
       OR NEW."primary_contact_name" IS DISTINCT FROM OLD."primary_contact_name"
       OR NEW."primary_contact_email" IS DISTINCT FROM OLD."primary_contact_email"
       OR NEW."primary_contact_phone" IS DISTINCT FROM OLD."primary_contact_phone" THEN
      RAISE EXCEPTION 'Nissan staff may only review dealerships and stop or resume their purchases'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF (NEW."status" = 'SUSPENDED') IS DISTINCT FROM (OLD."status" = 'SUSPENDED') THEN
      RAISE EXCEPTION 'Only AutoHub administrators may suspend or reinstate a dealership'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_role <> 'NISSAN_FINANCIAL_SERVICES' AND (
         NEW."nfs_approved_at" IS DISTINCT FROM OLD."nfs_approved_at"
         OR NEW."nfs_approved_by_user_id" IS DISTINCT FROM OLD."nfs_approved_by_user_id"
         OR NEW."nfs_approved_by_name" IS DISTINCT FROM OLD."nfs_approved_by_name")
       AND NEW."nfs_approved_at" IS NOT NULL THEN
      RAISE EXCEPTION 'Only Nissan Financial Services may record its approval'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_role <> 'NISSAN_NZ' AND (
         NEW."nnz_approved_at" IS DISTINCT FROM OLD."nnz_approved_at"
         OR NEW."nnz_approved_by_user_id" IS DISTINCT FROM OLD."nnz_approved_by_user_id"
         OR NEW."nnz_approved_by_name" IS DISTINCT FROM OLD."nnz_approved_by_name")
       AND NEW."nnz_approved_at" IS NOT NULL THEN
      RAISE EXCEPTION 'Only Nissan New Zealand may record its approval'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  -- Dealer (the only other role with an UPDATE policy on dealers).
  IF NEW."compliance_centre_id" IS DISTINCT FROM OLD."compliance_centre_id"
     OR NEW."approved_at" IS DISTINCT FROM OLD."approved_at"
     OR NEW."approved_by_user_id" IS DISTINCT FROM OLD."approved_by_user_id"
     OR NEW."approved_by_name" IS DISTINCT FROM OLD."approved_by_name"
     OR NEW."nfs_approved_at" IS DISTINCT FROM OLD."nfs_approved_at"
     OR NEW."nfs_approved_by_user_id" IS DISTINCT FROM OLD."nfs_approved_by_user_id"
     OR NEW."nfs_approved_by_name" IS DISTINCT FROM OLD."nfs_approved_by_name"
     OR NEW."nnz_approved_at" IS DISTINCT FROM OLD."nnz_approved_at"
     OR NEW."nnz_approved_by_user_id" IS DISTINCT FROM OLD."nnz_approved_by_user_id"
     OR NEW."nnz_approved_by_name" IS DISTINCT FROM OLD."nnz_approved_by_name"
     OR NEW."purchasing_stopped_at" IS DISTINCT FROM OLD."purchasing_stopped_at"
     OR NEW."purchasing_stopped_by_user_id" IS DISTINCT FROM OLD."purchasing_stopped_by_user_id"
     OR NEW."purchasing_stopped_by_name" IS DISTINCT FROM OLD."purchasing_stopped_by_name"
     OR NEW."purchasing_stop_reason" IS DISTINCT FROM OLD."purchasing_stop_reason" THEN
    RAISE EXCEPTION 'Only AutoHub administrators may modify protected dealership fields'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD."status" = 'RETURNED_FOR_INFO' THEN
    IF NEW."primary_contact_email" IS DISTINCT FROM OLD."primary_contact_email" THEN
      RAISE EXCEPTION 'Dealer applicants cannot change primary contact email during resubmission'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW."address" IS DISTINCT FROM OLD."address"
     OR NEW."location" IS DISTINCT FROM OLD."location"
     OR NEW."region" IS DISTINCT FROM OLD."region"
     OR NEW."status" IS DISTINCT FROM OLD."status"
     OR NEW."return_reason" IS DISTINCT FROM OLD."return_reason"
     OR NEW."returned_at" IS DISTINCT FROM OLD."returned_at" THEN
    RAISE EXCEPTION 'Dealers may update primary contact fields only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END
$$;

-- 9. Policies -----------------------------------------------------------------------
-- users: dealers no longer manage team accounts.
CREATE POLICY users_select ON "users" FOR SELECT
  USING (app.is_system() OR app.is_staff() OR "id" = app.ctx_user_id());
CREATE POLICY users_delete ON "users" FOR DELETE
  USING (app.is_system());

-- dealers: Nissan staff read every dealership and update the review / stop columns.
CREATE POLICY dealers_select ON "dealers" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR app.is_nissan_staff()
    OR "id" = app.ctx_dealer_id()
    OR (app.is_heiwa() AND EXISTS (SELECT 1 FROM "purchases" p WHERE p."dealer_id" = "dealers"."id"))
  );
CREATE POLICY dealers_update_nissan ON "dealers" FOR UPDATE
  USING (app.is_nissan_staff())
  WITH CHECK (app.is_nissan_staff());
CREATE POLICY dealers_update_contact ON "dealers" FOR UPDATE
  USING (app.is_dealer() AND "id" = app.ctx_dealer_id() AND "status" = 'APPROVED')
  WITH CHECK (app.is_dealer() AND "id" = app.ctx_dealer_id() AND "status" = 'APPROVED');
CREATE POLICY dealers_resubmit_applicant ON "dealers" FOR UPDATE
  USING (app.is_dealer() AND "id" = app.ctx_dealer_id() AND "status" = 'RETURNED_FOR_INFO')
  WITH CHECK (
    app.is_dealer()
    AND "id" = app.ctx_dealer_id()
    AND "status" = 'PENDING_APPROVAL'
    AND "return_reason" IS NULL
    AND "returned_at" IS NULL
  );

-- vehicles: dealers awaiting approval browse the same live stock as approved ones.
CREATE POLICY vehicles_select ON "vehicles" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR (app.is_heiwa() AND "status" = 'SOLD')
    OR (
      app.dealer_may_browse()
      AND ("status" = 'AVAILABLE' OR ("status" = 'SOLD' AND "sold_to_dealer_id" = app.ctx_dealer_id()))
    )
  );

-- purchases: a dealer sees its own dealership's purchases, whatever its status now.
CREATE POLICY purchases_select ON "purchases" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR app.is_heiwa()
    OR (app.is_dealer() AND "dealer_id" = app.ctx_dealer_id())
  );

-- notifications: a notification for a staff role may name a dealership it is about.
CREATE POLICY notifications_select ON "notifications" FOR SELECT
  USING (
    app.is_system()
    OR app.is_admin()
    OR (
      app.ctx_role() IS NOT NULL
      AND ("target_role" IS NULL OR "target_role"::text = app.ctx_role())
      AND ("dealer_id" IS NULL OR "dealer_id" = app.ctx_dealer_id() OR app.is_nissan_staff())
      AND NOT ("type" = 'STOCK_NEW' AND app.is_dealer() AND NOT app.dealer_may_browse())
    )
  );
-- Nissan staff tell a dealership about their decision in the same transaction.
CREATE POLICY notifications_insert ON "notifications" FOR INSERT
  WITH CHECK (
    app.is_system()
    OR app.is_admin()
    OR (app.is_nissan_staff() AND "target_role" = 'DEALER' AND "dealer_id" IS NOT NULL)
  );
