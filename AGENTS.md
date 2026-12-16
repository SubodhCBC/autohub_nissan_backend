# AGENTS.md

Guidance for AI coding agents working in this repository. Read [README.md](README.md) first: its security model is the contract every change must keep.

## Stack facts that differ from older NestJS

- NestJS 12, ESM only. Relative imports end in `.js`; use `import.meta.dirname`, not `__dirname`.
- Validation is Zod 4 through `StandardSchemaValidationPipe`: `@Body({ schema })`, `@Param('id', { schema })`, `@Query({ schema })`. Do not add `class-validator`.
- Prisma 7: the client is generated to `src/generated/prisma` (git-ignored) and uses the `@prisma/adapter-pg` driver adapter. Config lives in `prisma.config.ts`.
- Inside a `DatabaseService` transaction, `await` queries one by one; never `Promise.all` them on the same `tx`. A transaction is a single connection, so the queries only queue up, and `pg` warns that this pattern will break in `pg@9`.
- Tests run on Vitest (`vi.fn()`, not `jest.fn()`). Unit tests sit beside the code as `*.spec.ts`; e2e suites are `test/*.e2e-spec.ts`.
- Nest docs index: https://docs.nestjs.com/llms.txt. Skills for agents are in `.agents/skills/`.

## Non-negotiable rules

1. **Every route declares access**: `@RequirePermissions(...)`, `@AnyAuthenticatedUser()` or `@Public()`. A route without one is denied. Ask for permissions, never roles.
2. **Data access goes through `DatabaseService`.** Built on a single `DATABASE_URL` pool, `asCurrentUser` runs `SET LOCAL ROLE "autohub_app"` with per-transaction `app.role`, `app.user_id`, and `app.dealer_id` (tenant RLS enforced, no credential access); `asSystem` runs `SET LOCAL ROLE "autohub_auth"` with `app.role = 'SYSTEM'` only for pre-auth flows (sign-in, refresh, reset, registration, atomic Buy Now lock) and background workers. Never use the root Prisma client for tenant tables.
3. **New tables get RLS in the migration**: `ENABLE` + `FORCE ROW LEVEL SECURITY`, policies written against `app.*` helpers, and explicit least-privilege `GRANT`s to `autohub_app` and `autohub_auth`. New functions in `app` need `REVOKE ALL … FROM PUBLIC`. `test/database-security.e2e-spec.ts` verifies RLS policies and grants cleanly using `SET LOCAL ROLE`.
4. **Remember that `INSERT … RETURNING` is checked against the SELECT policy.** For write-only tables (like `audit_logs`), use `createMany`.
5. **No secrets in code, logs or errors.** New config goes through `src/config/env.schema.ts`, with a production refinement if the setting has an unsafe development value.
6. **Never return Prisma rows directly.** Map them to an explicit response type (for example `toUserResponse`). Select only the columns you need.
7. **Audit security-relevant actions** with `AuditService.record(tx, …)` inside the same transaction as the change.
8. **Do not add telemetry or SaaS SDKs** that ship data off the platform. Observability is Azure Monitor / Application Insights only (`src/instrumentation.ts`).
9. **Never send mail inline.** Use `MailService.enqueue(tx, …)` inside the transaction that causes the email; the outbox worker delivers it.

## Workflow

- `npm run typecheck && npm run lint && npm test` must pass. Run `npm run test:e2e` (requires `DATABASE_URL` set via `npm run setup:neon` or local Postgres, plus `docker compose up -d` for Azurite; CI uses `docker compose --profile postgres up -d && npm run db:migrate`) for any change touching auth, RLS, files or migrations.
- Schema change: edit `prisma/schema.prisma`, then `npm run db:migrate:dev -- --create-only`. Review the SQL, and add RLS, grants and data backfill by hand.
- Response shapes: when a response interface changes, update its schema in `src/common/openapi/response-schemas.ts` (`tsc` fails until they match) and give new routes `@ApiOk` / `@ApiCreated`.
- POST routes a double click or retry must not repeat (purchases, registrations, imports) get `@Idempotent()`.
- Lists the frontend pages through take `pageQuerySchema` (numbered pages with `total`); sorts other than the default need `page`.
- Cover changed behaviour with focused tests. Prefer a real-database e2e test for anything RLS-related; mocks cannot prove policies.
