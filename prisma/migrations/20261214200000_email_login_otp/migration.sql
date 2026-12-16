-- Sign-in second factor moves from TOTP (authenticator app) to a 6-digit code
-- emailed on every sign-in. The code lives in auth_challenges like the password
-- reset code, under its own purpose so the two flows never accept each other's
-- codes. auth_challenges already has RLS (SYSTEM scope only) and its grants.
--
-- mfa_factors, mfa_recovery_codes and users.mfa_enabled_at are no longer used by
-- the application. They are left in place (no destructive change); drop them in a
-- later migration once the switch is confirmed in every environment.

ALTER TYPE "ChallengePurpose" ADD VALUE IF NOT EXISTS 'LOGIN_OTP';
