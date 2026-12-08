-- Move "MFA enabled" from mfa_factors to users.
--
-- mfa_factors holds the encrypted TOTP secret and stays readable by the SYSTEM
-- scope only. A user's MFA status is not sensitive and must be readable under
-- the normal users policies (own profile, dealer admin, staff).

ALTER TABLE "users" ADD COLUMN "mfa_enabled_at" TIMESTAMPTZ(3);

-- FORCE ROW LEVEL SECURITY also applies to the owner (unless it has BYPASSRLS),
-- so copy existing data under the SYSTEM scope.
SELECT set_config('app.role', 'SYSTEM', false);

UPDATE "users" AS u
   SET "mfa_enabled_at" = f."enabled_at"
  FROM "mfa_factors" AS f
 WHERE f."user_id" = u."id" AND f."enabled_at" IS NOT NULL;

SELECT set_config('app.role', '', false);

ALTER TABLE "mfa_factors" DROP COLUMN "enabled_at";
