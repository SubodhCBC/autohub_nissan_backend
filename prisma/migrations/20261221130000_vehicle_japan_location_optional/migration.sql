-- =============================================================================
-- vehicles.japan_location becomes optional.
--
-- A vehicle list uploaded from /admin/upload (POST /vehicle-imports/commit) usually has no
-- Japan location: the NPS list has none. Such vehicles are saved with japan_location NULL
-- ("not set yet"), and the landed price uses a location charge of 0 until the admin sets one.
-- A blank string is not a valid "no location": the CHECK keeps NULL the only way to say it.
--
-- Rollback (Prisma has no down migrations): first give every NULL row a location, e.g.
--   UPDATE "vehicles" SET "japan_location" = '<a Settings location>' WHERE "japan_location" IS NULL;
--   ALTER TABLE "vehicles" DROP CONSTRAINT "vehicles_japan_location_chk";
--   ALTER TABLE "vehicles" ALTER COLUMN "japan_location" SET NOT NULL;
-- Nothing here changes existing rows: they all have a location already.
-- =============================================================================

ALTER TABLE "vehicles" ALTER COLUMN "japan_location" DROP NOT NULL;

ALTER TABLE "vehicles"
  ADD CONSTRAINT "vehicles_japan_location_chk"
  CHECK ("japan_location" IS NULL OR btrim("japan_location") <> '');
