# AutoHub Dealer Order Platform — API

Backend for the AutoHub × Nissan NZ used-import dealer platform.
NestJS 12 · TypeScript · PostgreSQL (Prisma 7) · Azure Blob Storage.

The client has suffered a breach before, so this service is built **private by
default and zero-trust**. Every layer assumes the one in front of it can fail:
the API checks permissions, and the database enforces tenant isolation again
with row-level security even if an API check is missed.

---

## Contents

- [Security model](#security-model)
- [Project layout](#project-layout)
- [Local setup](#local-setup)
- [Using Neon instead of local Postgres](#using-neon-instead-of-local-postgres)
- [First admin](#first-admin)
- [Sign-in flow (for the frontend)](#sign-in-flow-for-the-frontend)
- [Testing](#testing)
- [Deploying to Azure](#deploying-to-azure)
- [Known limits and next work](#known-limits-and-next-work)

---

## Security model

| Concern | Control |
| --- | --- |
| **Passwords** | argon2id (19 MiB, t=2, p=1) + server-side pepper. NIST 800-63B policy: at least 12 characters, deny-list, must not contain the user's name or email. A dummy hash is checked for unknown emails, so response timing does not reveal which accounts exist. |
| **Second factor** | Mandatory for **every** role, on **every** sign-in: after the password is verified, a 6-digit code is emailed (valid 5 min, single use, stored only as an HMAC bound to its challenge). A password alone never yields a session. Each sign-in allows 5 wrong codes in total, including resent codes; a resend is allowed once a minute; a new sign-in retires the pending one. Sign-in and password-reset codes are separate and never accept each other. The email warns the owner to change the password if they did not just sign in. |
| **Sessions** | Ed25519 access JWT (15 min, `typ: at+jwt`, identifiers only: `sub`, `sid`). The session and user are reloaded on **every** request, so logout, suspension and role changes take effect immediately. Rotating refresh token in an `HttpOnly; Secure; SameSite=Strict` cookie scoped to `/api/v1/auth`. A reused refresh token revokes the whole session. Idle timeout 8 h, absolute timeout 24 h. |
| **Brute force** | After 5 wrong passwords or sign-in codes, the *client* (IP) is blocked for that account for 15 min; the account itself locks only after 20 failures from all clients, so one attacker cannot lock the owner out. Concurrent attempts are serialised on the user row, so parallel guesses cannot overrun the budget. One-time challenges allow 5 attempts, and emailed reset codes allow at most 10 wrong guesses per account per 24 h across all reissued codes (the owner is emailed when that cap is hit). Rate limits are kept in Postgres, so they hold across replicas: 300/min by default, 10 per 15 min on sensitive auth routes (then blocked for 15 min), 30 single uploads/hour and 60 batch uploads (up to 20 files each)/hour. |
| **Enumeration** | Login and forgot-password answer identically for known and unknown emails. A file belonging to another tenant returns 404, not 403. |
| **CSRF** | The cookie is `SameSite=Strict`, and cookie-reading routes also require an allow-listed `Origin`. |
| **Authorization (RBAC)** | Routes declare permissions, never roles (`@RequirePermissions`). Role → permission matrix in [permissions.ts](src/modules/authorization/permissions.ts), taken from USER_ROLES.md §3. Deny by default: a route with no decorator is rejected. Denials are audited. |
| **Tenant isolation (RLS)** | Every tenant table has `ENABLE` + `FORCE ROW LEVEL SECURITY`. Policies read a per-transaction context (`app.role`, `app.user_id`, `app.dealer_id`). With no context set, nothing is visible to scoped roles (fail-closed). The app runs on a single `DATABASE_URL` pool, and every `DatabaseService` transaction immediately drops privileges via `SET LOCAL ROLE "autohub_app"` (`asCurrentUser`: no `BYPASSRLS`, no access to refresh tokens, challenges, the legacy MFA tables, or `users.password_hash`) or `SET LOCAL ROLE "autohub_auth"` (`asSystem`). |
| **Audit** | Append-only `audit_logs`: no UPDATE/DELETE grant, plus a trigger that blocks even the owner. Covers sign-in, sign-in codes, lockout, password changes, token reuse, access denials, user admin and file actions. |
| **Files** | Size limit → magic-byte allow-list (JPEG, PNG, WebP, PDF; the client's MIME type is ignored) → images re-encoded (EXIF/GPS and appended payloads stripped, decompression-bomb limit) → PDFs with JavaScript, launch actions or embedded files rejected (best effort: `#xx` name escapes are decoded and compressed object streams inflated) → SHA-256 → **quarantine** container → Defender for Storage → Event Grid → scan-result webhook → **clean** container (or `INFECTED`, never downloadable). Downloads use a 5-minute, read-only, HTTPS-only user-delegation SAS. In production there is no account key: access is through managed identity (`ManagedIdentityCredential`). **Direct uploads** (admin bulk vehicle photos only): the server records an upload intent and signs a 15-minute, **create-only** SAS for one blob name it picks in quarantine; the browser PUTs the photo; `POST /files/complete` checks the blob (size equals the declared size and the upload limit, real type JPEG/PNG/WebP, full decode), replaces the browser's headers with the detected type and `attachment`, and only then writes the `stored_files` row. These photos are **not re-encoded**, so their EXIF metadata stays (accepted trade-off: yard photos, admin uploads). A scan result that arrives before completion gets a 503 so Event Grid redelivers it. |
| **Secrets** | Nothing is hard-coded. All secrets come from the environment and are validated at startup ([env.schema.ts](src/config/env.schema.ts)). In Azure they are Key Vault references. Development-only settings (console mail, scan bypass, Azurite, insecure cookies, API docs, non-TLS DB) are **rejected** when `NODE_ENV=production`, and so is a deployment that cannot resolve real client IPs (no `FRONT_DOOR_ID` and no proxy hops) or has no scan-webhook secret. The JWT key pair is self-tested at startup. |
| **HTTP hardening** | helmet, strict CORS allow-list, `Cache-Control: no-store`, 100 kB JSON limit, request ids, a uniform error shape that never leaks internals, logs with secrets redacted, server timeouts, and an Azure Front Door origin lock (`X-Azure-FDID`). |

### Request pipeline

```
request ─► RequestContext (request id, client IP; 400 in production if the IP is unknown)
        ─► AuthenticationGuard   verify JWT → load session + user in ONE statement (401 if anything is off)
        ─► ThrottlerGuard        per user, or per IP when signed out (429 + Retry-After)
        ─► PermissionsGuard      role → permission matrix (403 + audit)
        ─► controller → service  db.asCurrentUser(tx => …)  ← sets app.role / user_id / dealer_id
        ─► PostgreSQL RLS        the final word on which rows exist for this caller
```

`DatabaseService` offers two scopes:

- `asCurrentUser`: the normal path, dropping to `SET LOCAL ROLE "autohub_app"` with `app.role`, `app.user_id`, and `app.dealer_id` for the current transaction.
- `asSystem`: drops to `SET LOCAL ROLE "autohub_auth"` with `app.role = 'SYSTEM'` on the same `DATABASE_URL` pool for flows that run before a user is known (sign-in, refresh, password reset), atomic Buy Now locks, and background workers.

Outbound email goes through a **transactional outbox**: services call `mail.enqueue(tx, …)` inside their transaction, and `MailOutboxWorker` delivers (Azure Communication Services in production) with retries and backoff. Messages are stored AES-256-GCM encrypted. A request never waits on the mail provider, so timing does not reveal whether an account exists and a mail outage never fails a committed change.

---

## Project layout

```
prisma/
  schema.prisma                 data model
  migrations/                   SQL migrations (the security baseline is hand-written and reviewed)
src/
  bootstrap/configure-app.ts    HTTP hardening shared by main.ts and the e2e tests
  config/                       env schema (Zod) → typed, frozen AppConfig
  common/                       request context, crypto helpers, pagination, error filter
  database/                     Prisma + RLS transaction scopes
  modules/
    auth/                       login + emailed sign-in code, refresh, logout, password change/reset
    authorization/              permission matrix, decorators, guard
    sessions/                   session + refresh-token lifecycle
    users/                      profile, user administration
    audit/                      append-only audit trail + read API
    files/ storage/             upload pipeline, direct (SAS) uploads, scan-result webhook, Blob Storage, signed URLs
    rate-limit/                 Postgres-backed throttler storage
    mail/                       encrypted outbox, delivery worker, ACS / console transports
    maintenance/                hourly purge of expired sessions, tokens, challenges, sent mail
    health/                     /health (liveness) and /ready (DB pool + Blob Storage)
    dealers/                    public registration; Nissan (NFS/NNZ) approval, return, reject, restrict, suspend, user restrictions; dealer profile
    settings/ pricing/          programme settings and the landed-price engine (Components A, B, C)
    vehicles/                   stock, batch import and upsert, publish / withdraw, 72 h auto-withdraw worker,
                                bulk photos by chassis / VIN, the saved auto-match queue and the upload log
    vehicle-import/             NFS Japan batch imports run from the portal (vehicle file + zip entry list → drafts, report)
    search/                     header quick search across vehicles, purchases and dealers
    purchases/                  atomic Buy Now, Party A/B emails, 6-step tracking, purchase documents
    notifications/              in-app notifications with per-user read state
    dashboard/                  admin summary and CSV export
  instrumentation.ts            Azure Monitor (OpenTelemetry), loaded with --import
  cli/create-admin.ts           bootstrap the first administrator
test/                           e2e suites (real Postgres + Azurite)
scripts/generate-secrets.mjs    generates local keys
scripts/setup-local.mjs         writes a local .env / enables the DB roles (localhost only)
Dockerfile                      runtime image (non-root) and `migrate` target
.github/workflows/              CI (ci.yml) and gated migrations (migrate.yml)
```

---

## Local setup

Requirements: Node 22.12+, npm 11.21+ (`npm install -g npm@11`), Docker (Azurite only), a Neon dev branch.

```bash
npm install

# 1. Environment: writes .env with fresh random secrets
npm run setup:env                   # (or: cp .env.example .env && npm run secrets:generate)

# 2. Database: set DATABASE_URL in .env (or NEON_DATABASE_URL for Neon) and apply migrations:
npm run setup:neon                  # or: npm run db:migrate

# 3. Azurite (blob storage emulator, bound to 127.0.0.1 only)
docker compose up -d

# 4. Run
npm run start:dev                   # http://localhost:4000/api/v1, health at /health and /ready
```

Offline alternative (and what CI uses): `docker compose --profile postgres up -d`
starts a throwaway Postgres 17 on 127.0.0.1:15432; then `npm run db:migrate`
with the local `DATABASE_URL` that `npm run setup:env` writes.

Swagger is served at `/docs` when `API_DOCS_ENABLED=true` (local only; this is refused in production).

| Script | Purpose |
| --- | --- |
| `npm run db:migrate:dev` | create a new migration from `schema.prisma` changes |
| `npm run db:status` | show pending migrations |
| `npm run typecheck` / `npm run lint` | tsc / oxlint (type-aware) |
| `npm test` / `npm run test:e2e` | unit / end-to-end tests |
| `npm run test:e2e:cov` | e2e tests with the coverage gate (as CI runs them) |

---

## Using Neon instead of local Postgres

1. Point `DATABASE_URL` in `.env` at the Neon **direct** (non-pooled) host with `?sslmode=verify-full`.
2. Run `npm run db:migrate` (or `npm run setup:neon`).

---

## First admin

There is no sign-up and no default account. Create the first AutoHub admin from a trusted shell:

```bash
npm run admin:create -- --email admin@autohub.co.nz --name "Jane Admin"
```

The account is created as `PENDING_ACTIVATION` with **no password**. To activate it, use *Forgot password*: the emailed 6-digit code proves the inbox, and the admin then sets a password. Every sign-in then asks for a code emailed to that inbox. Admins then invite everyone else with `POST /api/v1/users`.

---

## Sign-in flow (for the frontend)

All routes are under `/api/v1`. Send the access token as `Authorization: Bearer <token>`. The refresh token lives only in the cookie; JavaScript never sees it.

```
POST /auth/login                  {email, password}         → {next: "OTP_VERIFY", challengeToken, challengeExpiresAt, codeExpiresAt}
                                                               (a 6-digit code is emailed)
POST /auth/login/verify           {challengeToken, code}    → session
POST /auth/login/resend           {challengeToken}          → {codeExpiresAt}   (429 if asked again within a minute)

session = {accessToken, tokenType, expiresIn, user{id, email, fullName, role, status, lastLoginAt, createdAt}}  + Set-Cookie ah_refresh

POST /auth/refresh                (cookie + Origin header)  → new session, new cookie
POST /auth/logout | /auth/logout-all
POST /auth/password/change        {currentPassword, newPassword}
POST /auth/password/forgot        {email}                   → 202 always
POST /auth/password/verify-code   {email, code}             → {resetToken, expiresAt}
POST /auth/password/reset         {resetToken, newPassword}
GET  /users/me                    → profile (no permissions: the server decides access per route)
PATCH /users/:id                  {fullName?, role?, dealerId?}  (admin; not your own role)
DELETE /users/:id                 204; 409 if the user has purchases, files or queued photos
```

Frontend notes:

- **Refresh must be single-flight.** Two tabs refreshing with the same cookie at the same time look like token theft, and the session gets revoked. Use one in-flight refresh promise, plus a `BroadcastChannel`/lock across tabs.
- Keep the access token in memory only (never `localStorage`).
- The password minimum is **12** characters, and an emailed sign-in code is required on every sign-in for all roles.
- Errors always look like `{statusCode, error, message, requestId}`. Show the `requestId` to users for support.

---

## Testing

```bash
npm test            # unit: env rules (incl. production boot), encryption, JWT forgery + rotation, password policy,
                    #       permission matrix, file inspection, Prisma error mapping
npm run test:e2e    # needs the database from `npm run setup:neon` (dev/test branch only) and `docker compose up -d`
```

The e2e suites boot the real application against real Postgres and Azurite:

- **auth**: enumeration, mandatory emailed sign-in code (single use, replay, 5-attempt budget, resend cooldown, new sign-in retires the old one, reset codes rejected), refresh rotation and reuse revocation, CSRF origin check, lockout, password reset, rate limiting.
- **access-control**: RBAC denials (audited), dealer isolation, suspension cuts off live tokens, admin user edit (role change applies on the next request) and delete (refused for accounts with purchases or files), EXIF stripping (checked on the bytes downloaded through the signed URL), cross-tenant file access returns 404, disguised executables rejected.
- **database-security**: connects **as `autohub_app` directly**, as SQL injection would. Checks that every tenant table has RLS forced, no context means no rows, a claimed SYSTEM scope is ignored, credential tables and password hashes are out of reach, cross-tenant writes are refused, the mail outbox is write-only, the audit log is append-only (even for the owner), and there is no DDL or migration-table access. It also checks that the SYSTEM scope works for `autohub_auth`.
- **auth** also covers per-client blocking without account lockout and concurrent wrong passwords.
- **malware-scan**: quarantine → Event Grid handshake → clean release (exactly once) / infected, webhook authentication.
- **account-recovery**: reset-code daily cap on a pending account, activation followed by a code sign-in, list filters, the maintenance purge and its lock.
- **dealers**: registration → return → resubmit → per-organisation approval (also two at the same moment), restrict / lift, suspend / reinstate, per-user restriction, Nissan sections, AutoHub read-only, and the approval trail with CSV export.
- **settings-pricing**: public settings expose registration metadata only, internal Japan pricing and email config are hidden from dealers and Heiwa Auto, only AutoHub admins update settings (audited). The landed-price formula itself is unit-tested.
- **vehicles**: batch photo upload, batch publish, dealer price hiding, 72 h auto-withdraw, NPS sheet fields (server stock IDs, memo hidden from dealers, auction-grade and history filters, chassis-only upsert including withdrawn vehicles).
- **purchases**: concurrent Buy Now (exactly one winner), Party A/B emails with CC, Heiwa read-only access, document and vessel gates on the 6-step tracking.
- **notifications-dashboard-audit**: per-user read state, admin dashboard and audit CSV export.
- **api-contract**: numbered pages with totals, sort keys (price sorted in SQL, matching the prices returned), multi-value filters, counts and facets for vehicles, purchases, dealers, audit and users; `Idempotency-Key` replay on Buy Now, registration and batch upload.
- **openapi**: the generated document has response schemas and the shared error response on every route.
- **search-upload-logs**: global search per portal (dealers see live listings and their own purchases, never the memo; Heiwa sees purchases only), the bulk-image upload log (consistency checks, admin-only) and the published photo limits.

The e2e suite is the coverage gate (`test:e2e:cov`: statements 75 %, branches 60 %, functions 80 %, lines 78 %). The local database keeps rows from earlier runs (audit rows can never be deleted), so tests must not assume an empty table. Against a remote Neon branch a full run takes about 8 minutes and the slowest tests take up to 50 s, which is why the e2e timeout is 120 s.

On Windows, run Vitest from a shell whose working directory has an **uppercase** drive letter (PowerShell, cmd, VS Code's default terminal). Git Bash reports the directory as `e:/…`, Vitest then loads its runner twice and every file fails at collection with `Cannot read properties of undefined (reading 'config')`.

---

## Deploying to Azure

Target: Azure Container Apps behind Front Door (WAF), PostgreSQL Flexible Server (private endpoint), Blob Storage with Defender for Storage, and Key Vault.

- **Image:** `docker build -t autohub-api .` (runtime: production dependencies and compiled JS only, runs as `node`, files read-only). `docker build --target migrate` builds the migration job image.
- **Identity:** managed identity (`ManagedIdentityCredential`; set `AZURE_CLIENT_ID` for a user-assigned identity) for Blob Storage (`Storage Blob Data Contributor` on the two containers, plus `Storage Blob Delegator` for SAS) and Communication Services (`Communication and Email Service Owner` or a custom role allowing email send). Set `AZURE_STORAGE_ACCOUNT_URL`; do not set a connection string.
- **Secrets:** Container Apps secrets as Key Vault references for `DATABASE_URL`, `JWT_PRIVATE_KEY`, `PASSWORD_PEPPER`, `TOKEN_HASH_KEY`, `FIELD_ENCRYPTION_KEY` and `SCAN_WEBHOOK_SECRET`.
- **Mail:** `MAIL_TRANSPORT=acs`, `ACS_ENDPOINT`, and `MAIL_FROM` on a verified ACS domain. Engagement tracking is disabled per message.
- **Malware scanning:** enable Defender for Storage malware scanning on the account, send scan results to an Event Grid custom topic, and subscribe `https://<front-door-host>/api/v1/internal/malware-scan-events` (Event Grid schema, max 10 events per batch) with a delivery header `X-AutoHub-Scan-Secret` = `SCAN_WEBHOOK_SECRET` marked as secret.
- **Network:** set `FRONT_DOOR_ID` so only your Front Door instance can reach the origin (production refuses to start without it or `TRUST_PROXY_HOPS`).
- **Database pool:** size `DATABASE_POOL_MAX` per replica so that `(replicas × pool)` stays under the server's connection limit.
- **Migrations:** run the `Migrate database` workflow (or the `migrate` image as a Container Apps job) before rolling out an image that needs the new schema.
- **Observability:** set `APPLICATIONINSIGHTS_CONNECTION_STRING`. HTTP, PostgreSQL and Azure SDK calls are traced; each request span carries `autohub.request_id`, the same id users see in error responses. Logs are JSON in production.
- **Storage:** lifecycle rule to delete quarantine blobs older than 7 days. Blob soft delete and versioning on. A Blob service **CORS rule** for direct uploads: allowed origin = the portal's origin, method `PUT`, allowed headers `x-ms-blob-type,content-type,x-ms-version,x-ms-client-request-id`, max age 3600.

### Operations

- **Retention:** an hourly job (one replica at a time, via an advisory lock) deletes refresh tokens and challenges 48 h after expiry, sessions 30 days after expiry or revocation, sent mail after 7 days, and direct-upload intents 7 days after completion (never-completed ones 2 h after their link expired, together with any blob they left). `audit_logs` is append-only for every role and is **not** purged by the app: archive it to Log Analytics / immutable storage on your compliance schedule; deleting old rows requires a reviewed owner migration that temporarily drops the append-only trigger.
- **Undeliverable mail:** after 8 attempts a message is parked (`mail_outbox.failed_at`) and an error is logged; alert on that log line.

---

## Known limits and next work

- **The second factor is the user's email inbox.** Whoever controls the mailbox and knows the password can sign in, so the mailbox must itself be protected (the organisation's own MFA on email). An emailed code is weaker than an authenticator app against phishing and mailbox compromise; it was chosen for simpler onboarding.
- **Dealer management is Nissan's.** NFS and NNZ approve, edit, restrict and suspend dealerships; AutoHub admins only read them. This is enforced by API permissions; RLS still lets the admin role update dealers.
- **Admin actions need no second approval.** Creating, suspending or reactivating an AutoHub admin emails every other active admin instead.
- **Infrastructure as code** (Container Apps, Front Door, PostgreSQL, Storage, Key Vault, ACS, Event Grid) is not in this repository yet.
- **OpenAPI** documents the request and response body of every route (response schemas are Zod mirrors of the response interfaces, checked by `tsc`; an e2e test fails if a route that returns a body has none).
- **Not built yet for the frontend** ([docs/frontend-integration-reference.md](docs/frontend-integration-reference.md) §7.5): the email outbox viewer.
- **Files are deleted only when released.** Photos dropped from the auto-match queue, photos an NFS import replaced, and uploads an NFS import did not use are deleted (row and blob) a day later by the maintenance job; other unreferenced uploads are kept, because dealer documents have no join table to prove they are unused.
- **NFS Japan imports run from the portal by hand** (`/vehicle-imports`): an admin picks the batch folder's files, the browser opens the zip(s) and uploads the photos directly, and the report is downloaded as CSV. Watching the shared drive, moving batches to `Processed` and placing reports in `Errors` are not automated.
- **Frontend handoff:** [docs/frontend-handoff.md](docs/frontend-handoff.md) is the guide for wiring the portal to this API (lists, counts, idempotency, uploads, CORS and cookies).
