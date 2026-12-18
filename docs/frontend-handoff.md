# Frontend handoff: connecting the portal to the backend API

For the team moving the Next.js portal (`SubodhCBC/autohub_nissan`) from `localStorage` state to this API. This guide covers what to call from each screen and what to change in the browser code. Field-by-field rules are in [frontend-integration-reference.md](frontend-integration-reference.md), §7–8.

**Live API description:** in development (`API_DOCS_ENABLED=true`), Swagger UI is at `http://localhost:4000/docs` and the JSON at `/docs-json`. Every route lists its request body, its success response and the shared error response. Generate a typed client from `/docs-json` (for example with `openapi-typescript`) instead of writing the types by hand.

## 1. Calling the API

| Topic | Rule |
| --- | --- |
| Base path | `/api/v1/...`. Health probes `/health` and `/ready` sit outside that prefix. |
| Auth header | `Authorization: Bearer <accessToken>`. Keep the token in memory only, never in `localStorage`. |
| Refresh | `POST /api/v1/auth/refresh` with `credentials: 'include'`. The refresh token lives in an HttpOnly cookie that JavaScript never reads. Refresh in a single flight across tabs (`BroadcastChannel` or a lock): two refreshes with the same cookie look like token theft and end the session. |
| Errors | Always `{ statusCode, error, message, requestId }`. `message` can be an array for validation errors. Show `requestId` in error toasts so support can find the log line. |
| Dates | ISO 8601 strings in UTC. Format them in `Pacific/Auckland` in the UI. |
| Money | Plain numbers: NZD to 2 decimals, JPY as whole yen. The API never sends formatted strings. |
| Permissions | Not sent to the client. `GET /users/me` returns `{ id, email, fullName, role, status, lastLoginAt, createdAt }`. The server checks every route and answers 403 when the user may not do something. |

**Sign-in.** Call `POST /auth/login`. On a correct password it emails a 6-digit code and returns `{ next: "OTP_VERIFY", challengeToken, challengeExpiresAt, codeExpiresAt }`. Show a code screen, then:

- `POST /auth/login/verify` with `{ challengeToken, code }` returns the session plus the refresh cookie.
- "Resend code": `POST /auth/login/resend` with `{ challengeToken }`. It answers 429 (with the wait in the message) if asked again within a minute.
- A wrong email or password answers 401 "Invalid email or password". With the correct password, a suspended account or a dealer user of a suspended dealership gets 403 with a message saying so; show `message` as sent.
- A 401 on verify means the code or the sign-in expired or was used up (5 wrong codes): send the user back to the password step. Password reset is `forgot` → `verify-code` → `reset`. All flows are listed in the [README](../README.md#sign-in-flow-for-the-frontend).

## 2. Lists: paging, sorting, filters, counts

All list screens use numbered pages, to match the existing `Pagination` component.

```
GET /api/v1/vehicles?page=2&limit=10&sort=price&dir=asc&fuelType=Gasoline,Hybrid
→ { items: [...], total: 134, page: 2, nextCursor: null }
```

- `page` starts at 1. `limit` is the page size: 1–100, default 25, and the screens use 10.
- Multi-value filters are comma-separated and match any value. Ranges are inclusive.
- `dir` defaults to the column's first direction, so it can be left out.
- Without `page`, a list returns cursor pages (`nextCursor`), which is useful for infinite scroll. That mode supports the default sort only.

| Screen | List call | Counts call | Notes |
| --- | --- | --- | --- |
| Admin vehicles | `GET /vehicles` | `GET /vehicles/counts` (status selector, missing photos). `GET /vehicles/facets` (advanced filter options with counts). | `status` is the status users see: AVAILABLE means live, and an ended listing counts as WITHDRAWN. Period: `periodBy=published\|sold&from&to`. Sort: `vehicle, status, km, updated, price`; the default is latest activity. |
| Dealer stock | `GET /vehicles` | same | The server returns live listings only for dealers. Sort: `newest` (default in the UI), `endingSoon`, `price` + `dir`. `maxHoursLeft` is the "time left" filter. |
| Admin purchases | `GET /purchases` | `GET /purchases/counts` (`byStatus`, `byView`) | `view=ATTENTION\|ON_TRACK\|DELIVERED`, `invoiceNeeded=true`, period `from/to` on purchase time, advanced filters `model, minYear, maxYear, fulfilment, region, hasInvoice, minPrice, maxPrice, dealerId`. Sort: `vehicle, dealer, stage, purchased, price`. |
| Dealer purchases | `GET /purchases` | `GET /purchases/counts` | Rows are limited to the dealer's own dealership. `buyer=` filters by who bought. Sort adds `fulfilment` and `eta`. |
| Heiwa purchases | `GET /purchases` | `GET /purchases/counts` | `ATTENTION` follows Heiwa's rule: still PURCHASE_CONFIRMED. Sort adds `dealer` and `fob`. |
| Admin dealers | `GET /dealers` (rows include `purchaseCount`) | `GET /dealers/counts` (`byTab`, `awaitingReview`, `setupIssues`) | `tab=PENDING\|RETURNED\|APPROVED\|RESTRICTED\|SUSPENDED\|REJECTED` (`APPROVED` keeps suspended and restricted; their counts are `restricted` and `byStatus.SUSPENDED`, not in `byTab`), period `from/to` on approval time. Order is fixed, as in the UI. |
| Audit log | `GET /audit-logs` | `GET /audit-logs/counts` (`byCategory`) | `category` uses the UI's categories; each row carries `category`, `actor { fullName, email }` and `changes: [{ field, label, from, to }]` (what each value was before and what it became; empty when nothing was edited). Show `label: from → to`; `null` means "not set". `search` also matches the actor's name and email. `actorRole=SYSTEM` selects background jobs. Export: `GET /audit-logs/export` (adds category, actor name and email, and a `changes` column). |
| Upload logs | `GET /vehicles/photo-uploads` | — | Paged by batch, not by image row. Open one batch with `GET /vehicles/photo-uploads/:id` for photo links. |
| Notifications | `GET /notifications` | — | Returns `unreadCount`. `POST /notifications/:id/read` and `POST /notifications/read-all`. |
| Admin dashboard | `GET /dashboard/summary?preset=7D\|30D\|90D\|12M\|CUSTOM&from&to` | — | Day and month boundaries are New Zealand time; CUSTOM dates are NZ calendar days, To day included, in either order. Each `monthlySeries` item has `from`/`to` for opening that month's lists. `attentionTotal` and `endingSoonCounts` (`all`, `within6h`, `within24h`) are full counts; the lists are capped (20 and 200). Ending-soon rows carry `totalBuyPriceNZD` and `imageUrl`. `members` `{ total, active, restricted, suspended }` counts dealer users by Buy Now access right now (not the period): users who have activated, at approved or suspended dealerships, each in the first bucket that applies: suspended (user or dealership), restricted (dealership stopped or the user's own restriction), active. CSV: `GET /dashboard/export`. |
| Header search | `GET /search?q=` | — | Results grouped per portal, six per group by default. A group the user cannot see is absent from the response. |

Search on vehicles and purchases covers the same fields as the UI's search boxes. Purchase search matches every word in the query.

The search modal's empty-query shortcuts use counts: "purchases needing an update" is `byView.ATTENTION` from `GET /purchases/counts`, and "dealers to approve" is `awaitingReview` from `GET /dealers/counts`.

## 3. Double clicks and retries: `Idempotency-Key`

On **Buy Now** (`POST /purchases/buy-now`), **dealer registration** (`POST /dealers/register`) and **vehicle batch upload** (`POST /vehicles/batch`), send a header made when the user clicks:

```
Idempotency-Key: <crypto.randomUUID()>
```

Reuse the same key when retrying the same click, for example after a network error. A new user action gets a new key. Responses:

| Case | Response |
| --- | --- |
| Same key, same body | The first response again, with header `Idempotent-Replayed: true`. Nothing runs twice. |
| Same key, different body | 422 |
| First request still running | 409. Retry after a moment. |
| Request failed | The key is freed, so a retry runs again. |

Keys last 24 hours. The header is optional; without it the routes behave as before.

## 4. Photos, files and limits

Read limits from `GET /settings/public` → `limits`. Do not hard-code them.

| Limit | Value |
| --- | --- |
| `maxVehicleImages` | 12 photos per vehicle |
| `maxZipsPerUploadBatch` | 5 .zip files per bulk batch |

`MAX_PHOTOS_PER_VEHICLE = 6` in `batch-upload-engine.ts` is unused and can go.

**Uploading files.** Upload with `POST /files` (one file) or `POST /files/batch` (up to 20 files, multipart field `files`). Then refer to files by `storedFileId`. A file is usable once its `status` is `CLEAN`. To show one, use the `url` in API responses or `GET /files/:id/download-url`; these signed links expire after 5 minutes, so do not store them.

**Bulk images, per .zip.**

1. Unzip in the browser.
2. Upload the photos with `POST /files/batch`.
3. Send `POST /vehicles/photos` with `{ groups: [{ key: chassis, archiveName, storedFileIds }] }`. Photos for an unknown chassis go to the auto-match queue.
4. When the batch is done, send `POST /vehicles/photo-uploads` with the per-.zip results. Use `storedFileId` instead of the prototype's `sig`.

## 5. NPS vehicle sheet

- **Stock ID.** Leave `stockId` out and the server assigns `NIS-<year>-<number>`. Remove `nextStockIds` from the browser.
- **Required fields:** `fuelType`, plus `firstRegistration` or `year`, plus `auctionCondition` or `auctionGrade`. `firstRegistration` sets `year`, and `auctionCondition` sets `auctionGrade`.
- **Units.** Convert the sheet's units before sending: `odometerKm` in km and `carCostJPY` in yen.
- **Empty cells.** An empty string in an optional field means "not given". On a batch update it keeps the stored value. On `PATCH /vehicles/:id`, `""` or `null` clears the field.
- **Batch upsert.** `POST /vehicles/batch` with `upsert: true` follows the batch engine's rules: rows without a Stock ID match on chassis, withdrawn vehicles are updated, and a sold vehicle returns 409 `Row N: …`.
- **Memo.** `memo` is returned to Autohub staff only.

## 6. Going live: CORS and cookies

The backend team sets these once the portal's address is known:

| Setting | Value |
| --- | --- |
| `CORS_ALLOWED_ORIGINS` | The portal's exact origin(s), e.g. `https://portal.nissan-autohub.co.nz`. https only, no localhost in production. |
| `COOKIE_SAME_SITE` | `strict` when the portal and API share a site (e.g. `portal.example.co.nz` + `api.example.co.nz`, or Next.js rewrites `/api` to the API). `none` only if they are on different sites. |

The frontend needs `credentials: 'include'` on the refresh, logout and login calls. The browser sends the `Origin` header itself.

Exposed response headers: `X-Request-Id`, `Retry-After` (on 429), `Content-Disposition` (CSV downloads) and `Idempotent-Replayed`.

**Recommended:** proxy `/api` through Next.js rewrites. The portal and API then share an origin, so CORS is not needed and the cookie stays `SameSite=Strict`.

## 7. Not in the API yet

- **Email outbox viewer** (`/admin/emails`, hidden by `EMAIL_OUTBOX_ENABLED = false`): no list route yet.
