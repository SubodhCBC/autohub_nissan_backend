-- NPS vehicle sheet (the Nissan vehicle list): new vehicle fields, relaxed value checks.
--
-- * Transmission is now a sheet code (FAT, DAT, CAT, 5FMT, CVT, or any \d{0,2}[FDC](AT|MT) code);
--   fuel is Gasoline / Diesel / Hybrid / Electric; auction grades add S and 1–2.5.
--   Values written before the sheet (Automatic, Petrol, e-Power …) stay valid, so no row is rewritten.
-- * Transmission (optional on the sheet), drive type, engine cc and the interior / exterior grades
--   are optional.
-- * The year check no longer ends at 2027; the API bounds it by the current year.
-- * `memo` is an internal Autohub note. Row security cannot hide one column per role, so the API
--   leaves it out of every dealer and Heiwa Auto response (see vehicle.response.ts).
-- No new table, so RLS and grants are unchanged: the vehicles policies and the column-agnostic
-- table grants already cover the new columns.

ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_transmission_chk";
ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_fuel_type_chk";
ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_drive_type_chk";
ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_auction_grade_chk";
ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_interior_grade_chk";
ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_exterior_grade_chk";
ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_engine_cc_chk";
ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_year_chk";

ALTER TABLE "vehicles"
  ALTER COLUMN "transmission" DROP NOT NULL,
  ALTER COLUMN "drive_type" DROP NOT NULL,
  ALTER COLUMN "engine_cc" DROP NOT NULL,
  ALTER COLUMN "engine_cc" DROP DEFAULT,
  ALTER COLUMN "interior_grade" DROP NOT NULL,
  ALTER COLUMN "exterior_grade" DROP NOT NULL;

ALTER TABLE "vehicles"
  ADD COLUMN "lot_no"             VARCHAR(32),
  ADD COLUMN "model_code"         VARCHAR(64),
  ADD COLUMN "doors"              SMALLINT,
  ADD COLUMN "meter"              VARCHAR(64),
  ADD COLUMN "first_registration" VARCHAR(7),
  ADD COLUMN "inspection_expiry"  VARCHAR(16),
  ADD COLUMN "welfare_vehicle"    VARCHAR(16),
  ADD COLUMN "vehicle_history"    VARCHAR(32),
  ADD COLUMN "auction_condition"  VARCHAR(8),
  ADD COLUMN "remarks"            VARCHAR(1000),
  ADD COLUMN "memo"               VARCHAR(2000);

ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_year_chk" CHECK ("year" BETWEEN 1990 AND 2100);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_engine_cc_chk" CHECK ("engine_cc" IS NULL OR "engine_cc" >= 0);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_transmission_chk" CHECK (
  "transmission" IS NULL
  OR "transmission" IN ('Automatic', 'CVT', 'e-Power Drive', 'Manual')
  OR "transmission" ~ '^[0-9]{0,2}[FDC](AT|MT)$'
);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_fuel_type_chk" CHECK (
  "fuel_type" IN ('Gasoline', 'Diesel', 'Hybrid', 'Electric', 'Petrol', 'e-Power', '100% Electric')
);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_drive_type_chk" CHECK (
  "drive_type" IS NULL OR "drive_type" IN ('2WD', '4WD', 'e-4ORCE AWD')
);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_auction_grade_chk" CHECK ("auction_grade" ~ '^(R|RA|S|[1-6](\.5)?)$');
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_interior_grade_chk" CHECK (
  "interior_grade" IS NULL OR "interior_grade" IN ('A', 'B', 'C', 'D')
);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_exterior_grade_chk" CHECK (
  "exterior_grade" IS NULL OR "exterior_grade" IN ('A', 'B', 'C', 'D')
);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_doors_chk" CHECK ("doors" IS NULL OR "doors" BETWEEN 1 AND 6);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_first_registration_chk" CHECK (
  "first_registration" IS NULL OR "first_registration" ~ '^[0-9]{4}(\.(0[1-9]|1[0-2]))?$'
);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_inspection_expiry_chk" CHECK (
  "inspection_expiry" IS NULL
  OR "inspection_expiry" = 'Deregistered'
  OR "inspection_expiry" ~ '^[0-9]{4}(\.(0[1-9]|1[0-2]))?$'
);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_welfare_vehicle_chk" CHECK (
  "welfare_vehicle" IS NULL OR "welfare_vehicle" IN ('Taxable', 'Non-taxable')
);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_vehicle_history_chk" CHECK (
  "vehicle_history" IS NULL OR "vehicle_history" IN ('General', 'Rental', 'Lease (business use)')
);
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_auction_condition_chk" CHECK (
  "auction_condition" IS NULL OR "auction_condition" ~ '^(R|RA|S|[1-6](\.5)?)( [A-E]{1,2})?$'
);
