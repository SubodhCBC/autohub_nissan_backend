-- Idempotency keys for POST routes marked @Idempotent() (Buy Now, dealer registration, vehicle batch).
-- A retry with the same `Idempotency-Key` and body gets the first response again instead of running
-- twice. Responses are stored encrypted (they can hold personal data) and purged after expiry.

CREATE TABLE "idempotency_keys" (
  "id" UUID NOT NULL,
  "scope" VARCHAR(80) NOT NULL,
  "owner" VARCHAR(64) NOT NULL,
  "key" VARCHAR(128) NOT NULL,
  "request_hash" CHAR(64) NOT NULL,
  "state" VARCHAR(16) NOT NULL,
  "response_status" INTEGER,
  "response_ciphertext" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "completed_at" TIMESTAMPTZ(3),

  CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "idempotency_keys_scope_owner_key_key" ON "idempotency_keys"("scope", "owner", "key");
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys"("expires_at");

ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_state_chk"
  CHECK ("state" IN ('IN_PROGRESS', 'COMPLETED'));
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_key_chk"
  CHECK ("key" ~ '^[A-Za-z0-9_.:-]{8,128}$');
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_completed_chk"
  CHECK ("state" = 'IN_PROGRESS' OR ("response_status" IS NOT NULL AND "response_ciphertext" IS NOT NULL));

-- autohub_app: a signed-in user's own keys (RLS below). autohub_auth inherits autohub_app and, as
-- SYSTEM, handles the public registration route and the maintenance purge.
GRANT SELECT, INSERT, UPDATE, DELETE ON "idempotency_keys" TO autohub_app;

ALTER TABLE "idempotency_keys" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

CREATE POLICY idempotency_keys_owner ON "idempotency_keys" FOR ALL
  USING (app.is_system() OR "owner" = app.ctx_user_id()::text)
  WITH CHECK (app.is_system() OR "owner" = app.ctx_user_id()::text);
