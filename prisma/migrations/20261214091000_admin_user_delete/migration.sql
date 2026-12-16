-- Autohub administrators may delete user accounts (DELETE /users/:id), never their own.
--
-- The service only deletes accounts with no business history: purchases, uploaded files and saved
-- photo-queue entries reference users with ON DELETE RESTRICT, so such a delete fails and the API
-- answers 409 (suspend the account instead). Sessions, refresh tokens, MFA material, auth
-- challenges and notification reads cascade. Foreign-key actions bypass row security, so the
-- cascade does not need policies on those credential tables. `autohub_app` already holds
-- DELETE on "users" (20261210061500); this adds the matching row policy.

CREATE POLICY users_delete_admin ON "users" FOR DELETE
  USING (app.is_admin() AND "id" <> app.ctx_user_id());
