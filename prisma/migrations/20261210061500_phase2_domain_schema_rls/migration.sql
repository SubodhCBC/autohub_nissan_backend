-- =============================================================================
-- Phase 2 domain schema, integrity constraints, grants & Row-Level Security
-- =============================================================================

-- 1. Enums --------------------------------------------------------------------
-- Rename NISSAN_JAPAN -> HEIWA_AUTO in-place so dependent objects
-- (e.g. app.session_principal returning "UserRole") stay valid.
ALTER TYPE "UserRole" RENAME VALUE 'NISSAN_JAPAN' TO 'HEIWA_AUTO';

CREATE TYPE "ComplianceCentreId" AS ENUM ('AKL', 'WLG', 'NSN', 'CHC');
CREATE TYPE "CvsOption" AS ENUM ('AUTOHUB_MANAGED', 'OWN_ACCOUNT');
CREATE TYPE "VehicleStatus" AS ENUM ('DRAFT', 'AVAILABLE', 'SOLD', 'WITHDRAWN');
CREATE TYPE "FulfilmentMethod" AS ENUM ('SELF_COLLECTION', 'AUTOHUB_DELIVERY');
CREATE TYPE "PurchaseStatus" AS ENUM (
  'PURCHASE_CONFIRMED',
  'EXPORT_PREPARATION',
  'VESSEL_BOOKED',
  'ARRIVED_NZ',
  'AT_COMPLIANCE',
  'READY_FOR_COLLECTION_DELIVERY'
);
CREATE TYPE "PurchaseDocumentType" AS ENUM (
  'AUCTION_SHEET',
  'EXPORT_CERTIFICATE',
  'BILL_OF_LADING',
  'COMPLIANCE_CERTIFICATE',
  'INVOICE_A_B',
  'INVOICE_C',
  'OTHER'
);
CREATE TYPE "NotificationType" AS ENUM (
  'STOCK_NEW',
  'LISTING_EXPIRED',
  'PURCHASE_CONFIRMED',
  'STATUS_UPDATED',
  'DOCUMENT_ADDED',
  'DEALER_APPLICATION',
  'DEALER_APPROVED',
  'DEALER_RETURNED',
  'DEALER_REJECTED'
);

-- 2. Alter dealers ------------------------------------------------------------
ALTER TABLE "dealers"
  ADD COLUMN "address" VARCHAR(300) NOT NULL DEFAULT '',
  ADD COLUMN "approved_at" TIMESTAMPTZ(3),
  ADD COLUMN "approved_by_name" VARCHAR(120),
  ADD COLUMN "approved_by_user_id" UUID,
  ADD COLUMN "compliance_centre_id" "ComplianceCentreId",
  ADD COLUMN "cvs_option" "CvsOption",
  ADD COLUMN "email_verified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "location" VARCHAR(100) NOT NULL DEFAULT '',
  ADD COLUMN "nzbn" VARCHAR(13),
  ADD COLUMN "primary_contact_email" VARCHAR(254) NOT NULL DEFAULT '',
  ADD COLUMN "primary_contact_name" VARCHAR(120) NOT NULL DEFAULT '',
  ADD COLUMN "primary_contact_phone" VARCHAR(40) NOT NULL DEFAULT '',
  ADD COLUMN "region" VARCHAR(100) NOT NULL DEFAULT '',
  ADD COLUMN "return_reason" VARCHAR(500),
  ADD COLUMN "returned_at" TIMESTAMPTZ(3),
  ADD COLUMN "terms_accepted_at" TIMESTAMPTZ(3),
  ADD COLUMN "terms_accepted_version" VARCHAR(64) NOT NULL DEFAULT '';

-- 3. Create Phase 2 tables ----------------------------------------------------
CREATE TABLE "programme_settings" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "pricing_config" JSONB NOT NULL,
  "component_c_config" JSONB NOT NULL,
  "email_config" JSONB NOT NULL,
  "listing_hours" INTEGER NOT NULL DEFAULT 72,
  "terms_version" VARCHAR(64) NOT NULL DEFAULT 'v1.1 (Dec 2026)',
  "updated_by_user_id" UUID,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "programme_settings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vehicles" (
  "id" UUID NOT NULL,
  "stock_id" VARCHAR(64) NOT NULL,
  "vin_chassis" VARCHAR(64) NOT NULL,
  "make" VARCHAR(64) NOT NULL DEFAULT 'Nissan',
  "model" VARCHAR(120) NOT NULL,
  "grade" VARCHAR(120) NOT NULL,
  "year" INTEGER NOT NULL,
  "odometer_km" INTEGER NOT NULL,
  "odometer_unit" VARCHAR(8) NOT NULL DEFAULT 'km',
  "transmission" VARCHAR(32) NOT NULL,
  "color" VARCHAR(64) NOT NULL,
  "fuel_type" VARCHAR(32) NOT NULL,
  "drive_type" VARCHAR(32) NOT NULL,
  "engine_cc" INTEGER NOT NULL DEFAULT 0,
  "fuel_economy" VARCHAR(64),
  "auction_grade" VARCHAR(8) NOT NULL,
  "interior_grade" VARCHAR(4) NOT NULL,
  "exterior_grade" VARCHAR(4) NOT NULL,
  "overall_condition" VARCHAR(120),
  "condition_summary" VARCHAR(1000),
  "inspection_date" DATE,
  "condition_report_url" VARCHAR(500),
  "location" VARCHAR(200) NOT NULL,
  "japan_location" VARCHAR(100) NOT NULL,
  "known_defects" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "car_cost_jpy" INTEGER NOT NULL,
  "stock_reference" VARCHAR(64),
  "status" "VehicleStatus" NOT NULL DEFAULT 'DRAFT',
  "published_at" TIMESTAMPTZ(3),
  "listing_expires_at" TIMESTAMPTZ(3),
  "withdrawn_automatic" BOOLEAN,
  "withdrawal_reason" VARCHAR(500),
  "withdrawn_at" TIMESTAMPTZ(3),
  "withdrawn_by" VARCHAR(120),
  "sold_at" TIMESTAMPTZ(3),
  "sold_to_dealer_id" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "vehicles_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vehicle_images" (
  "id" UUID NOT NULL,
  "vehicle_id" UUID NOT NULL,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "stored_file_id" UUID,
  "external_url" VARCHAR(1000),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "vehicle_images_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vehicle_charges" (
  "id" UUID NOT NULL,
  "vehicle_id" UUID NOT NULL,
  "label" VARCHAR(160) NOT NULL,
  "amount_nzd" DECIMAL(12,2) NOT NULL,
  "sort_order" INTEGER NOT NULL DEFAULT 0,

  CONSTRAINT "vehicle_charges_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vehicle_documents" (
  "id" UUID NOT NULL,
  "vehicle_id" UUID NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "doc_type" VARCHAR(64) NOT NULL,
  "stored_file_id" UUID,
  "external_url" VARCHAR(1000),
  "size_label" VARCHAR(32),
  "uploaded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "vehicle_documents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchases" (
  "id" UUID NOT NULL,
  "purchase_number" VARCHAR(32) NOT NULL,
  "vehicle_id" UUID NOT NULL,
  "dealer_id" UUID NOT NULL,
  "purchased_by_user_id" UUID NOT NULL,
  "purchased_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "price_snapshot" JSONB NOT NULL,
  "component_c" JSONB NOT NULL,
  "fulfilment" "FulfilmentMethod" NOT NULL,
  "delivery_address" VARCHAR(300) NOT NULL,
  "terms_version" VARCHAR(64) NOT NULL,
  "status" "PurchaseStatus" NOT NULL DEFAULT 'PURCHASE_CONFIRMED',
  "vessel_name" VARCHAR(160),
  "voyage_number" VARCHAR(64),
  "eta_date" DATE,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "purchases_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_status_steps" (
  "id" UUID NOT NULL,
  "purchase_id" UUID NOT NULL,
  "step_order" INTEGER NOT NULL,
  "status" "PurchaseStatus" NOT NULL,
  "label" VARCHAR(100) NOT NULL,
  "completed_at" TIMESTAMPTZ(3),
  "notes" VARCHAR(1000),
  "updated_by" VARCHAR(120),
  "updated_by_user_id" UUID,

  CONSTRAINT "purchase_status_steps_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_documents" (
  "id" UUID NOT NULL,
  "purchase_id" UUID NOT NULL,
  "stored_file_id" UUID NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "doc_type" "PurchaseDocumentType" NOT NULL,
  "uploaded_by_user_id" UUID NOT NULL,
  "uploaded_by_name" VARCHAR(120) NOT NULL,
  "uploaded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "purchase_documents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "notifications" (
  "id" UUID NOT NULL,
  "type" "NotificationType" NOT NULL,
  "title" VARCHAR(160) NOT NULL,
  "description" VARCHAR(500) NOT NULL,
  "target_role" "UserRole",
  "dealer_id" UUID,
  "link_url" VARCHAR(255),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "notification_reads" (
  "notification_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "read_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "notification_reads_pkey" PRIMARY KEY ("notification_id","user_id")
);

-- 4. Indexes & Foreign Keys ---------------------------------------------------
CREATE UNIQUE INDEX "dealers_nzbn_key" ON "dealers"("nzbn");
CREATE INDEX "dealers_status_idx" ON "dealers"("status");

CREATE INDEX "vehicles_status_listing_expires_at_idx" ON "vehicles"("status", "listing_expires_at");
CREATE INDEX "vehicles_sold_to_dealer_id_idx" ON "vehicles"("sold_to_dealer_id");
CREATE INDEX "vehicles_japan_location_idx" ON "vehicles"("japan_location");
-- Stock ID and VIN/chassis must be unique among non-withdrawn vehicles (case-insensitive).
CREATE UNIQUE INDEX "vehicles_active_stock_id_uidx" ON "vehicles"(lower("stock_id")) WHERE "status" <> 'WITHDRAWN';
CREATE UNIQUE INDEX "vehicles_active_vin_chassis_uidx" ON "vehicles"(upper("vin_chassis")) WHERE "status" <> 'WITHDRAWN';

CREATE INDEX "vehicle_images_vehicle_id_sort_order_idx" ON "vehicle_images"("vehicle_id", "sort_order");
CREATE INDEX "vehicle_images_stored_file_id_idx" ON "vehicle_images"("stored_file_id");
CREATE INDEX "vehicle_charges_vehicle_id_sort_order_idx" ON "vehicle_charges"("vehicle_id", "sort_order");
CREATE INDEX "vehicle_documents_vehicle_id_idx" ON "vehicle_documents"("vehicle_id");
CREATE INDEX "vehicle_documents_stored_file_id_idx" ON "vehicle_documents"("stored_file_id");

CREATE UNIQUE INDEX "purchases_purchase_number_key" ON "purchases"("purchase_number");
CREATE UNIQUE INDEX "purchases_vehicle_id_key" ON "purchases"("vehicle_id");
CREATE INDEX "purchases_dealer_id_purchased_at_idx" ON "purchases"("dealer_id", "purchased_at");
CREATE INDEX "purchases_status_idx" ON "purchases"("status");

CREATE INDEX "purchase_status_steps_purchase_id_step_order_idx" ON "purchase_status_steps"("purchase_id", "step_order");
CREATE UNIQUE INDEX "purchase_status_steps_purchase_id_status_key" ON "purchase_status_steps"("purchase_id", "status");
CREATE INDEX "purchase_documents_purchase_id_idx" ON "purchase_documents"("purchase_id");
CREATE INDEX "purchase_documents_stored_file_id_idx" ON "purchase_documents"("stored_file_id");

CREATE INDEX "notifications_created_at_idx" ON "notifications"("created_at");
CREATE INDEX "notifications_dealer_id_idx" ON "notifications"("dealer_id");
CREATE INDEX "notification_reads_user_id_idx" ON "notification_reads"("user_id");

ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_sold_to_dealer_id_fkey"
  FOREIGN KEY ("sold_to_dealer_id") REFERENCES "dealers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vehicle_images" ADD CONSTRAINT "vehicle_images_vehicle_id_fkey"
  FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "vehicle_images" ADD CONSTRAINT "vehicle_images_stored_file_id_fkey"
  FOREIGN KEY ("stored_file_id") REFERENCES "stored_files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vehicle_charges" ADD CONSTRAINT "vehicle_charges_vehicle_id_fkey"
  FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "vehicle_documents" ADD CONSTRAINT "vehicle_documents_vehicle_id_fkey"
  FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "vehicle_documents" ADD CONSTRAINT "vehicle_documents_stored_file_id_fkey"
  FOREIGN KEY ("stored_file_id") REFERENCES "stored_files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "purchases" ADD CONSTRAINT "purchases_vehicle_id_fkey"
  FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_dealer_id_fkey"
  FOREIGN KEY ("dealer_id") REFERENCES "dealers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_purchased_by_user_id_fkey"
  FOREIGN KEY ("purchased_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_status_steps" ADD CONSTRAINT "purchase_status_steps_purchase_id_fkey"
  FOREIGN KEY ("purchase_id") REFERENCES "purchases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "purchase_documents" ADD CONSTRAINT "purchase_documents_purchase_id_fkey"
  FOREIGN KEY ("purchase_id") REFERENCES "purchases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "purchase_documents" ADD CONSTRAINT "purchase_documents_stored_file_id_fkey"
  FOREIGN KEY ("stored_file_id") REFERENCES "stored_files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "notifications" ADD CONSTRAINT "notifications_dealer_id_fkey"
  FOREIGN KEY ("dealer_id") REFERENCES "dealers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "notification_reads" ADD CONSTRAINT "notification_reads_notification_id_fkey"
  FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "notification_reads" ADD CONSTRAINT "notification_reads_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 5. Domain integrity CHECK constraints --------------------------------------
ALTER TABLE "programme_settings" ADD CONSTRAINT "programme_settings_singleton_chk" CHECK ("id" = 1);
ALTER TABLE "programme_settings" ADD CONSTRAINT "programme_settings_listing_hours_chk" CHECK ("listing_hours" > 0);
ALTER TABLE "dealers" ADD CONSTRAINT "dealers_nzbn_format_chk" CHECK ("nzbn" IS NULL OR "nzbn" ~ '^\d{13}$');

ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_year_chk" CHECK ("year" BETWEEN 1990 AND 2027);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_odometer_chk" CHECK ("odometer_km" >= 0);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_engine_cc_chk" CHECK ("engine_cc" >= 0);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_car_cost_jpy_chk" CHECK ("car_cost_jpy" > 0);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_odometer_unit_chk" CHECK ("odometer_unit" IN ('km', 'mi'));
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_transmission_chk" CHECK ("transmission" IN ('Automatic', 'CVT', 'e-Power Drive', 'Manual'));
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_fuel_type_chk" CHECK ("fuel_type" IN ('Petrol', 'Hybrid', 'e-Power', '100% Electric'));
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_drive_type_chk" CHECK ("drive_type" IN ('2WD', '4WD', 'e-4ORCE AWD'));
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_auction_grade_chk" CHECK ("auction_grade" IN ('6', '5', '4.5', '4', '3.5', '3', 'R', 'RA'));
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_interior_grade_chk" CHECK ("interior_grade" IN ('A', 'B', 'C', 'D'));
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_exterior_grade_chk" CHECK ("exterior_grade" IN ('A', 'B', 'C', 'D'));

ALTER TABLE "vehicle_images" ADD CONSTRAINT "vehicle_images_source_chk"
  CHECK (("stored_file_id" IS NOT NULL) <> ("external_url" IS NOT NULL));
ALTER TABLE "vehicle_documents" ADD CONSTRAINT "vehicle_documents_source_chk"
  CHECK (("stored_file_id" IS NOT NULL) <> ("external_url" IS NOT NULL));
ALTER TABLE "vehicle_charges" ADD CONSTRAINT "vehicle_charges_amount_chk" CHECK ("amount_nzd" > 0);

-- 6. Sequence & RLS Helpers ---------------------------------------------------
CREATE SEQUENCE "app"."purchase_number_seq" START WITH 1 INCREMENT BY 1;
REVOKE ALL ON SEQUENCE "app"."purchase_number_seq" FROM PUBLIC;
GRANT USAGE, SELECT ON SEQUENCE "app"."purchase_number_seq" TO autohub_app;

CREATE FUNCTION app.is_heiwa() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(app.ctx_role() = 'HEIWA_AUTO', false) $$;

CREATE FUNCTION app.is_approved_dealer() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(app.ctx_role() IN ('DEALER_USER', 'DEALER_ADMIN'), false) $$;

REVOKE ALL ON FUNCTION app.is_heiwa(), app.is_approved_dealer() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_heiwa(), app.is_approved_dealer() TO autohub_app;

-- Protect immutable dealer columns when a dealer admin/applicant self-updates.
CREATE FUNCTION app.guard_dealer_self_update() RETURNS trigger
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
     OR NEW."compliance_centre_id" IS DISTINCT FROM OLD."compliance_centre_id"
     OR NEW."cvs_option" IS DISTINCT FROM OLD."cvs_option"
     OR NEW."terms_accepted_version" IS DISTINCT FROM OLD."terms_accepted_version"
     OR NEW."terms_accepted_at" IS DISTINCT FROM OLD."terms_accepted_at"
     OR NEW."email_verified" IS DISTINCT FROM OLD."email_verified"
     OR NEW."approved_at" IS DISTINCT FROM OLD."approved_at"
     OR NEW."approved_by_user_id" IS DISTINCT FROM OLD."approved_by_user_id"
     OR NEW."approved_by_name" IS DISTINCT FROM OLD."approved_by_name" THEN
    RAISE EXCEPTION 'Only AutoHub administrators may modify protected dealership fields'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_role = 'DEALER_ADMIN' THEN
    IF NEW."address" IS DISTINCT FROM OLD."address"
       OR NEW."location" IS DISTINCT FROM OLD."location"
       OR NEW."region" IS DISTINCT FROM OLD."region"
       OR NEW."status" IS DISTINCT FROM OLD."status"
       OR NEW."return_reason" IS DISTINCT FROM OLD."return_reason"
       OR NEW."returned_at" IS DISTINCT FROM OLD."returned_at" THEN
      RAISE EXCEPTION 'Dealer administrators may update primary contact fields only'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF v_role = 'DEALER_APPLICANT' THEN
    IF NEW."primary_contact_email" IS DISTINCT FROM OLD."primary_contact_email" THEN
      RAISE EXCEPTION 'Dealer applicants cannot change primary contact email during resubmission'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION app.guard_dealer_self_update() FROM PUBLIC;

CREATE TRIGGER dealers_self_update_guard
  BEFORE UPDATE ON "dealers"
  FOR EACH ROW EXECUTE FUNCTION app.guard_dealer_self_update();

-- 7. Least-privilege Grants (autohub_auth inherits autohub_app) ---------------
GRANT SELECT, INSERT, UPDATE ON "programme_settings", "vehicles", "purchases", "purchase_status_steps" TO autohub_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "vehicle_images", "vehicle_charges", "vehicle_documents", "notification_reads" TO autohub_app;
GRANT SELECT, INSERT, DELETE ON "purchase_documents" TO autohub_app;
GRANT SELECT, INSERT ON "notifications" TO autohub_app;
GRANT DELETE ON "users" TO autohub_app;

-- 8. Row-Level Security (ENABLE + FORCE) & Policies ---------------------------
ALTER TABLE "programme_settings"    ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "vehicles"              ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "vehicle_images"        ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "vehicle_charges"       ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "vehicle_documents"     ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "purchases"             ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "purchase_status_steps" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "purchase_documents"    ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "notifications"         ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE "notification_reads"    ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- dealers: extend SELECT for Heiwa (only dealers with purchases) & self-update for dealer admin/applicant.
DROP POLICY dealers_select ON "dealers";
CREATE POLICY dealers_select ON "dealers" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR "id" = app.ctx_dealer_id()
    OR (app.is_heiwa() AND EXISTS (SELECT 1 FROM "purchases" p WHERE p."dealer_id" = "dealers"."id"))
  );

CREATE POLICY dealers_update_contact ON "dealers" FOR UPDATE
  USING (app.ctx_role() = 'DEALER_ADMIN' AND "id" = app.ctx_dealer_id() AND "status" = 'APPROVED')
  WITH CHECK (app.ctx_role() = 'DEALER_ADMIN' AND "id" = app.ctx_dealer_id() AND "status" = 'APPROVED');

CREATE POLICY dealers_resubmit_applicant ON "dealers" FOR UPDATE
  USING (app.ctx_role() = 'DEALER_APPLICANT' AND "id" = app.ctx_dealer_id() AND "status" = 'RETURNED_FOR_INFO')
  WITH CHECK (
    app.ctx_role() = 'DEALER_APPLICANT'
    AND "id" = app.ctx_dealer_id()
    AND "status" = 'PENDING_APPROVAL'
    AND "return_reason" IS NULL
    AND "returned_at" IS NULL
  );

-- users: dealer admins may invite/toggle/delete DEALER_USER accounts inside their own dealership.
CREATE POLICY users_insert_dealer_admin ON "users" FOR INSERT
  WITH CHECK (
    app.ctx_role() = 'DEALER_ADMIN'
    AND "dealer_id" = app.ctx_dealer_id()
    AND "role" = 'DEALER_USER'
    AND "status" = 'PENDING_ACTIVATION'
  );

CREATE POLICY users_update_dealer_admin ON "users" FOR UPDATE
  USING (
    app.ctx_role() = 'DEALER_ADMIN'
    AND "dealer_id" = app.ctx_dealer_id()
    AND "id" <> app.ctx_user_id()
    AND "role" = 'DEALER_USER'
  )
  WITH CHECK (
    app.ctx_role() = 'DEALER_ADMIN'
    AND "dealer_id" = app.ctx_dealer_id()
    AND "id" <> app.ctx_user_id()
    AND "role" = 'DEALER_USER'
    AND "status" IN ('PENDING_ACTIVATION', 'ACTIVE', 'SUSPENDED')
  );

CREATE POLICY users_delete ON "users" FOR DELETE
  USING (
    app.is_system()
    OR (
      app.ctx_role() = 'DEALER_ADMIN'
      AND "dealer_id" = app.ctx_dealer_id()
      AND "id" <> app.ctx_user_id()
      AND "role" = 'DEALER_USER'
      AND "status" = 'PENDING_ACTIVATION'
    )
  );

-- programme_settings: any scoped authenticated caller may read; only admin or SYSTEM mutates.
CREATE POLICY programme_settings_select ON "programme_settings" FOR SELECT
  USING (app.ctx_role() IS NOT NULL);
CREATE POLICY programme_settings_insert ON "programme_settings" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY programme_settings_update ON "programme_settings" FOR UPDATE
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());

-- vehicles: staff see all; Heiwa sees SOLD vehicles; approved dealers see AVAILABLE or own SOLD.
CREATE POLICY vehicles_select ON "vehicles" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR (app.is_heiwa() AND "status" = 'SOLD')
    OR (
      app.is_approved_dealer()
      AND ("status" = 'AVAILABLE' OR ("status" = 'SOLD' AND "sold_to_dealer_id" = app.ctx_dealer_id()))
    )
  );
CREATE POLICY vehicles_insert ON "vehicles" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY vehicles_update ON "vehicles" FOR UPDATE
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());

-- vehicle child tables: inherit vehicles SELECT visibility; admin/SYSTEM write.
CREATE POLICY vehicle_images_select ON "vehicle_images" FOR SELECT
  USING (app.is_system() OR EXISTS (SELECT 1 FROM "vehicles" v WHERE v."id" = "vehicle_id"));
CREATE POLICY vehicle_images_write ON "vehicle_images" FOR ALL
  USING (app.is_system() OR app.is_admin()) WITH CHECK (app.is_system() OR app.is_admin());

CREATE POLICY vehicle_charges_select ON "vehicle_charges" FOR SELECT
  USING (app.is_system() OR EXISTS (SELECT 1 FROM "vehicles" v WHERE v."id" = "vehicle_id"));
CREATE POLICY vehicle_charges_write ON "vehicle_charges" FOR ALL
  USING (app.is_system() OR app.is_admin()) WITH CHECK (app.is_system() OR app.is_admin());

CREATE POLICY vehicle_documents_select ON "vehicle_documents" FOR SELECT
  USING (app.is_system() OR EXISTS (SELECT 1 FROM "vehicles" v WHERE v."id" = "vehicle_id"));
CREATE POLICY vehicle_documents_write ON "vehicle_documents" FOR ALL
  USING (app.is_system() OR app.is_admin()) WITH CHECK (app.is_system() OR app.is_admin());

-- purchases: staff and Heiwa see all; approved dealers see only their own dealership's purchases.
CREATE POLICY purchases_select ON "purchases" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR app.is_heiwa()
    OR (app.is_approved_dealer() AND "dealer_id" = app.ctx_dealer_id())
  );
CREATE POLICY purchases_insert ON "purchases" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY purchases_update ON "purchases" FOR UPDATE
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());

CREATE POLICY purchase_status_steps_select ON "purchase_status_steps" FOR SELECT
  USING (app.is_system() OR EXISTS (SELECT 1 FROM "purchases" p WHERE p."id" = "purchase_id"));
CREATE POLICY purchase_status_steps_insert ON "purchase_status_steps" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY purchase_status_steps_update ON "purchase_status_steps" FOR UPDATE
  USING (app.is_system() OR app.is_admin())
  WITH CHECK (app.is_system() OR app.is_admin());

CREATE POLICY purchase_documents_select ON "purchase_documents" FOR SELECT
  USING (app.is_system() OR EXISTS (SELECT 1 FROM "purchases" p WHERE p."id" = "purchase_id"));
CREATE POLICY purchase_documents_insert ON "purchase_documents" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());
CREATE POLICY purchase_documents_delete ON "purchase_documents" FOR DELETE
  USING (app.is_system() OR app.is_admin());

-- stored_files: extend SELECT so dealers & Heiwa can read clean files linked to visible vehicles/purchases.
DROP POLICY stored_files_select ON "stored_files";
CREATE POLICY stored_files_select ON "stored_files" FOR SELECT
  USING (
    app.is_system()
    OR app.is_staff()
    OR "owner_user_id" = app.ctx_user_id()
    OR ("dealer_id" IS NOT NULL AND "dealer_id" = app.ctx_dealer_id())
    OR EXISTS (SELECT 1 FROM "vehicle_images" vi WHERE vi."stored_file_id" = "stored_files"."id")
    OR EXISTS (SELECT 1 FROM "vehicle_documents" vd WHERE vd."stored_file_id" = "stored_files"."id")
    OR EXISTS (SELECT 1 FROM "purchase_documents" pd WHERE pd."stored_file_id" = "stored_files"."id")
  );

-- notifications & per-user read tracking.
CREATE POLICY notifications_select ON "notifications" FOR SELECT
  USING (
    app.is_system()
    OR app.is_admin()
    OR (
      app.ctx_role() IS NOT NULL
      AND (
        "target_role" IS NULL
        OR "target_role"::text = app.ctx_role()
        OR (app.is_approved_dealer() AND "target_role" IN ('DEALER_USER', 'DEALER_ADMIN'))
      )
      AND ("dealer_id" IS NULL OR "dealer_id" = app.ctx_dealer_id())
      AND NOT (app.ctx_role() = 'DEALER_APPLICANT' AND "type" = 'STOCK_NEW')
    )
  );
CREATE POLICY notifications_insert ON "notifications" FOR INSERT
  WITH CHECK (app.is_system() OR app.is_admin());

CREATE POLICY notification_reads_all ON "notification_reads" FOR ALL
  USING (
    app.is_system()
    OR ("user_id" = app.ctx_user_id() AND EXISTS (SELECT 1 FROM "notifications" n WHERE n."id" = "notification_id"))
  )
  WITH CHECK (
    app.is_system()
    OR ("user_id" = app.ctx_user_id() AND EXISTS (SELECT 1 FROM "notifications" n WHERE n."id" = "notification_id"))
  );
