-- =============================================================================
-- Nissan runs dealer management (approval to suspension); AutoHub reads only.
--
--   * Nissan Financial Services (NFS) and Nissan New Zealand (NNZ) approve,
--     return, reject, edit, restrict (stop purchasing), suspend and reinstate
--     dealerships, and restrict single dealer users. AutoHub administrators
--     keep read access (enforced by the API's permissions).
--   * dealer_user_restrictions: one dealer user may not use Buy Now.
--   * Who stopped or suspended a dealership is kept by organisation (role).
--   * notifications.user_id: a notification for one user only.
--   * Nissan staff read dealer users and the dealer audit trail.
--
-- Rollback (Prisma has no down migrations), in this order:
--   DROP POLICY users_select_nissan ON "users";
--   DROP POLICY audit_logs_select_nissan ON "audit_logs";
--   restore notifications_select / notifications_insert from 20261215140000;
--   restore app.guard_dealer_self_update() from 20261215140000;
--   DROP TABLE "dealer_user_restrictions";
--   ALTER TABLE "notifications" DROP COLUMN "user_id";
--   ALTER TABLE "dealers" DROP CONSTRAINT "dealers_purchasing_stop_role_chk",
--     DROP CONSTRAINT "dealers_suspension_chk", DROP COLUMN "purchasing_stopped_by_role",
--     DROP COLUMN "suspended_at", DROP COLUMN "suspended_by_user_id", DROP COLUMN "suspended_by_name",
--     DROP COLUMN "suspended_by_role", DROP COLUMN "suspension_reason";
--   The new NotificationType values cannot be dropped in place; they are unused after a rollback.
-- Nothing here drops or narrows existing data.
-- =============================================================================

-- 1. Notification types -----------------------------------------------------------
ALTER TYPE "NotificationType" ADD VALUE 'DEALER_APPROVAL_PROGRESS';
ALTER TYPE "NotificationType" ADD VALUE 'DEALER_SUSPENDED';
ALTER TYPE "NotificationType" ADD VALUE 'DEALER_REINSTATED';
ALTER TYPE "NotificationType" ADD VALUE 'DEALER_USER_RESTRICTED';
ALTER TYPE "NotificationType" ADD VALUE 'DEALER_USER_RESTRICTION_LIFTED';

-- 2. Dealers: who stopped purchases, and the Nissan suspension -----------------------
ALTER TABLE "dealers"
  ADD COLUMN "purchasing_stopped_by_role" "UserRole",
  ADD COLUMN "suspended_at" TIMESTAMPTZ(3),
  ADD COLUMN "suspended_by_user_id" UUID,
  ADD COLUMN "suspended_by_name" VARCHAR(120),
  ADD COLUMN "suspended_by_role" "UserRole",
  ADD COLUMN "suspension_reason" VARCHAR(500);

-- A SUSPENDED dealership from before these columns has no suspension details; a new
-- suspension always has a time, a name and a reason, and only while SUSPENDED.
ALTER TABLE "dealers"
  ADD CONSTRAINT "dealers_purchasing_stop_role_chk" CHECK (
    ("purchasing_stopped_by_role" IS NULL OR "purchasing_stopped_at" IS NOT NULL)
    AND ("purchasing_stopped_by_role" IS NULL OR "purchasing_stopped_by_role" IN ('NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ'))
  ),
  ADD CONSTRAINT "dealers_suspension_chk" CHECK (
    ("suspended_at" IS NULL) = ("suspended_by_name" IS NULL)
    AND ("suspended_at" IS NULL) = ("suspension_reason" IS NULL)
    AND ("suspended_at" IS NOT NULL OR ("suspended_by_user_id" IS NULL AND "suspended_by_role" IS NULL))
    AND ("suspended_at" IS NULL OR "status" = 'SUSPENDED')
    AND ("suspended_by_role" IS NULL OR "suspended_by_role" IN ('NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ'))
  );

-- 3. Dealer user restrictions -------------------------------------------------------
CREATE TABLE "dealer_user_restrictions" (
  "id" UUID NOT NULL,
  "dealer_id" UUID NOT NULL,
  "email" VARCHAR(254) NOT NULL,
  "user_name" VARCHAR(120) NOT NULL,
  "reason" VARCHAR(500) NOT NULL,
  "restricted_by_role" "UserRole" NOT NULL,
  "restricted_by_user_id" UUID,
  "restricted_by_name" VARCHAR(120) NOT NULL,
  "restricted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "dealer_user_restrictions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "dealer_user_restrictions_email_chk" CHECK ("email" = lower(btrim("email")) AND "email" <> ''),
  CONSTRAINT "dealer_user_restrictions_reason_chk" CHECK (btrim("reason") <> ''),
  CONSTRAINT "dealer_user_restrictions_role_chk" CHECK ("restricted_by_role" IN ('NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ'))
);

CREATE UNIQUE INDEX "dealer_user_restrictions_dealer_id_email_key" ON "dealer_user_restrictions"("dealer_id", "email");
CREATE INDEX "dealer_user_restrictions_restricted_by_user_id_idx" ON "dealer_user_restrictions"("restricted_by_user_id");

ALTER TABLE "dealer_user_restrictions"
  ADD CONSTRAINT "dealer_user_restrictions_dealer_id_fkey" FOREIGN KEY ("dealer_id") REFERENCES "dealers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "dealer_user_restrictions_restricted_by_user_id_fkey" FOREIGN KEY ("restricted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Nissan staff add and lift; staff and Nissan read all; a dealer user reads only its own
-- (Buy Now state). Buy Now checks it in SYSTEM scope (autohub_auth).
GRANT SELECT, INSERT, DELETE ON "dealer_user_restrictions" TO autohub_app;
GRANT SELECT ON "dealer_user_restrictions" TO autohub_auth;

ALTER TABLE "dealer_user_restrictions" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY dealer_user_restrictions_select ON "dealer_user_restrictions" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR app.is_nissan_staff()
    OR (
      app.is_dealer()
      AND "dealer_id" = app.ctx_dealer_id()
      AND "email" = (SELECT u."email" FROM "users" u WHERE u."id" = app.ctx_user_id())
    )
  );
-- Recorded as the caller, under the caller's own organisation.
CREATE POLICY dealer_user_restrictions_insert ON "dealer_user_restrictions" FOR INSERT
  WITH CHECK (
    app.is_nissan_staff()
    AND "restricted_by_role"::text = app.ctx_role()
    AND "restricted_by_user_id" = app.ctx_user_id()
  );
CREATE POLICY dealer_user_restrictions_delete ON "dealer_user_restrictions" FOR DELETE
  USING (app.is_nissan_staff());

-- 4. Notifications for one user ------------------------------------------------------
ALTER TABLE "notifications" ADD COLUMN "user_id" UUID;
CREATE INDEX "notifications_user_id_idx" ON "notifications"("user_id");
ALTER TABLE "notifications"
  ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DROP POLICY "notifications_select" ON "notifications";
CREATE POLICY notifications_select ON "notifications" FOR SELECT
  USING (
    app.is_system()
    OR app.is_admin()
    OR (
      app.ctx_role() IS NOT NULL
      AND ("target_role" IS NULL OR "target_role"::text = app.ctx_role())
      AND ("dealer_id" IS NULL OR "dealer_id" = app.ctx_dealer_id() OR app.is_nissan_staff())
      AND ("user_id" IS NULL OR "user_id" = app.ctx_user_id())
      AND NOT ("type" = 'STOCK_NEW' AND app.is_dealer() AND NOT app.dealer_may_browse())
    )
  );

-- Nissan staff tell a dealership (or one of its users), AutoHub and each other about
-- their decisions, in the same transaction.
DROP POLICY "notifications_insert" ON "notifications";
CREATE POLICY notifications_insert ON "notifications" FOR INSERT
  WITH CHECK (
    app.is_system()
    OR app.is_admin()
    OR (
      app.is_nissan_staff()
      AND (
        ("target_role" = 'DEALER' AND "dealer_id" IS NOT NULL)
        OR ("target_role" IN ('AUTOHUB_ADMIN', 'NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ') AND "user_id" IS NULL)
      )
    )
  );

-- 5. Nissan reads the dealer audit trail and the people in it ------------------------
CREATE POLICY audit_logs_select_nissan ON "audit_logs" FOR SELECT
  USING (app.is_nissan_staff() AND "target_type" = 'dealer' AND "action" LIKE 'dealers.%');

-- Dealer users (the users panel), and whoever acted on a dealership (names in the trail).
CREATE POLICY users_select_nissan ON "users" FOR SELECT
  USING (
    app.is_nissan_staff()
    AND (
      "dealer_id" IS NOT NULL
      OR EXISTS (
        SELECT 1 FROM "audit_logs" a
         WHERE a."actor_user_id" = "users"."id"
           AND a."target_type" = 'dealer'
           AND a."action" LIKE 'dealers.%'
      )
    )
  );

-- 6. Dealer update guard --------------------------------------------------------------
-- Administrators and SYSTEM may change anything. Nissan staff manage the dealership
-- (details, compliance centre, review, stop, suspension) but never its identity, record
-- only their own organisation's approval, and attribute a stop or suspension to their
-- own organisation. A dealer may change contact details once approved, or the returned
-- application while it is open.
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
     OR NEW."terms_accepted_version" IS DISTINCT FROM OLD."terms_accepted_version"
     OR NEW."terms_accepted_at" IS DISTINCT FROM OLD."terms_accepted_at"
     OR NEW."email_verified" IS DISTINCT FROM OLD."email_verified"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'Only AutoHub administrators may modify protected dealership fields'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF app.is_nissan_staff() THEN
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
    IF NEW."purchasing_stopped_by_role" IS DISTINCT FROM OLD."purchasing_stopped_by_role"
       AND NEW."purchasing_stopped_by_role" IS NOT NULL
       AND NEW."purchasing_stopped_by_role"::text <> v_role THEN
      RAISE EXCEPTION 'A purchase stop is recorded under your own organisation'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW."suspended_by_role" IS DISTINCT FROM OLD."suspended_by_role"
       AND NEW."suspended_by_role" IS NOT NULL
       AND NEW."suspended_by_role"::text <> v_role THEN
      RAISE EXCEPTION 'A suspension is recorded under your own organisation'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  -- Dealer (the only other role with an UPDATE policy on dealers).
  IF NEW."cvs_option" IS DISTINCT FROM OLD."cvs_option"
     OR NEW."compliance_centre_id" IS DISTINCT FROM OLD."compliance_centre_id"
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
     OR NEW."purchasing_stop_reason" IS DISTINCT FROM OLD."purchasing_stop_reason"
     OR NEW."purchasing_stopped_by_role" IS DISTINCT FROM OLD."purchasing_stopped_by_role"
     OR NEW."suspended_at" IS DISTINCT FROM OLD."suspended_at"
     OR NEW."suspended_by_user_id" IS DISTINCT FROM OLD."suspended_by_user_id"
     OR NEW."suspended_by_name" IS DISTINCT FROM OLD."suspended_by_name"
     OR NEW."suspended_by_role" IS DISTINCT FROM OLD."suspended_by_role"
     OR NEW."suspension_reason" IS DISTINCT FROM OLD."suspension_reason" THEN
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
