# Frontend Integration Reference (`SubodhCBC/autohub_nissan`)

Reference specification for building Phase 2 domain modules and aligning API contracts between this backend (`autohub_nissan_backend`) and the Next.js frontend prototype ([SubodhCBC/autohub_nissan](https://github.com/SubodhCBC/autohub_nissan)). Sections 1–6 were written against commit `b75c044`; section 7 covers what changed up to commit `16598c5` (10 Dec 2026), and section 8 the NPS vehicle sheet up to `6809f16` (11 Dec 2026).

> **Current Frontend Status:** Prototype-only (`Next.js 16.4.6`, `React 19.3`, `Tailwind CSS v4`, `TypeScript`). All domain state currently lives in `localStorage` (`lib/programme-context.tsx`), uploaded invoice blobs in browser `IndexedDB` (`lib/file-store.ts`), and tab session state in `sessionStorage` (`lib/auth-context.tsx`). There is no API client layer yet.

---

## 1. Roles, Portals & Access Matrix

### 1.1 Frontend Roles vs Current Backend `UserRole` Enum

| Frontend Role (`lib/types.ts`) | Portal Routes (`lib/portal-routes.ts`) | Purpose | Backend Status (`prisma/schema.prisma`) |
| --- | --- | --- | --- |
| `DEALER_APPLICANT` | `/dealer/profile` | Registered dealer awaiting approval or `RETURNED_FOR_INFO` resubmission | Exists in `UserRole` |
| `DEALER_USER` | `/dealer/stocks`, `/dealer/vehicles/[id]`, `/dealer/purchases`, `/dealer/purchases/[id]`, `/dealer/profile` | Approved dealer staff: browse 72h stock, Buy Now, track own dealership's purchases | Exists in `UserRole` |
| `DEALER_ADMIN` | Same as `DEALER_USER` + team management on `/dealer/profile` (Users tab) | Same as `DEALER_USER` + edit primary contact and invite/toggle/remove users of their own dealership | Exists in `UserRole` |
| `AUTOHUB_ADMIN` | `/admin/dashboard`, `/admin/vehicles`, `/admin/add-vehicle`, `/admin/upload`, `/admin/purchases`, `/admin/dealers`, `/admin/settings`, `/admin/audit`, `/admin/users` (soon), `/admin/emails` (hidden flag) | Full platform ops: dealer review, compliance centres, vehicles, pricing & settings, purchase tracking, invoices, audit | Exists in `UserRole` |
| `HEIWA_AUTO` | `/heiwa/purchases`, `/heiwa/purchases/[id]` | Party B (Japan export desk, read-only): views purchased vehicles, purchasing dealer/consignee details, 6-step timeline & documents | **Missing in backend** (`UserRole` currently has `NISSAN_JAPAN` and `READONLY_AUDITOR`) |
| *(No login)* Nissan Japan (Party A) | None | Receives automated purchase confirmation email; invoices Heiwa Auto outside the portal | Backend has `NISSAN_JAPAN` enum value unused by frontend |

### 1.2 Alignment Gaps to Resolve in Backend

> **Status (11 Dec 2026):** all four gaps below are resolved in the Phase 2 code. `HEIWA_AUTO` replaced `NISSAN_JAPAN` with read-only permissions, dealer-admin team and contact routes live under `/dealers/me/*`, and the legacy reservation, allocation and milestone permissions are gone. The mail transport now supports `cc` and `html` (§6.2). Section 7 lists the gaps that remain open.

1. **`HEIWA_AUTO` role:** Decide whether to add `HEIWA_AUTO` to `UserRole` (replacing or alongside `NISSAN_JAPAN`) and configure its permissions (`OrdersReadAll`, `FilesRead`, `StockBrowse` — read-only) in `src/modules/authorization/permissions.ts` and `app.is_staff()` / RLS policies.
2. **Dealer user management (`DEALER_ADMIN`):** Currently `prisma/migrations/20261207121000_security_baseline/migration.sql` restricts `users_insert` and `users_update` to `app.is_system() OR app.is_admin()`. Supporting `Permission.DealerUsersManage` from `/dealer/profile` requires scoping dealer-admin user creation/toggling strictly to `dealer_id = app.ctx_dealer_id()` and `role = 'DEALER_USER'` (never elevating to `AUTOHUB_ADMIN` or touching another dealership).
3. **Dealer profile updates (`DEALER_ADMIN`):** `dealers_update` RLS policy currently allows only `app.is_system() OR app.is_admin()`. Updating primary contact (`primaryContactName`, `primaryContactEmail`, `primaryContactPhone`) by a `DEALER_ADMIN` or resubmitting a `RETURNED_FOR_INFO` application by `DEALER_APPLICANT` will require narrow, field-validated backend endpoints and matching RLS rules.
4. **Permissions matrix cleanup (`src/modules/authorization/permissions.ts`):** Phase 1 contains legacy Phase-2 placeholders (`ReservationsCreate`, `AdditionalCostsDecide`, `AdditionalCostsPropose`, `AllocationsManage`, `MilestonesUpdateJapan`). Based on client answers reflected in the frontend, the platform is **Buy Now only** (no reserve/hold), **Component C is indicative only** (no dealer acceptance step), and **CVS responsibility is recorded only** (handled outside the portal).

---

## 2. Authentication & Session Contract Alignment

The backend Phase 1 auth pipeline (`src/modules/auth/`) already implements the production security model; the frontend prototype (`components/login/LoginPage.tsx`, `lib/auth-context.tsx`) simulates login + hardcoded OTP `849201`.

When connecting the frontend to `/api/v1/auth/*`:
- **Sign-in flow:** `POST /auth/login` → emails a 6-digit code and returns `{ next: "OTP_VERIFY", challengeToken, challengeExpiresAt, codeExpiresAt }`.
  - `POST /auth/login/verify` `{ challengeToken, code }` → returns `{ accessToken, tokenType, expiresIn, user }` + `Set-Cookie: ah_refresh` (`HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`).
  - `POST /auth/login/resend` `{ challengeToken }` → `{ codeExpiresAt }`; 429 within a minute of the last code.
  - The code is valid 5 minutes; the sign-in (`challengeToken`) 10 minutes and 5 wrong codes in total. After that, start again at `/auth/login`.
  - Errors: `401 "Invalid email or password"` for an unknown email, a wrong password or a locked account. With the **correct** password, a suspended account gets `403 "Your account has been suspended. Please contact your administrator."` and a dealer user whose dealership is suspended gets `403 "Your dealership has been suspended. Please contact Nissan or AutoHub to have it reinstated."`. Show `message` as sent.
  - `user` no longer has `mfaEnabled`, and `POST /users/:id/mfa/reset` is gone (no authenticator to reset).
- **Frontend rules required by backend:**
  - Keep `accessToken` in memory only (never `localStorage` or `sessionStorage`).
  - Refresh (`POST /auth/refresh`) must be **single-flight across tabs** (e.g. `BroadcastChannel` / Web Lock), because concurrent refresh requests with the same cookie trigger `refresh_token_reuse` detection and revoke the entire session.
  - Note: Backend `signInBlockReason()` (`src/modules/auth/sign-in-eligibility.ts`) currently allows `DEALER_APPLICANT` when `status === 'ACTIVE'` and `dealer.status !== 'SUSPENDED'`, while blocking `DEALER_USER` / `DEALER_ADMIN` unless `dealer.status === 'APPROVED'`.
  - Invited users (`PENDING_ACTIVATION`) activate by setting their password via `POST /auth/password/forgot` → `verify-code` → `reset`, then sign in with the emailed code like everyone else.

---

## 3. Domain Entities & Data Contracts

### 3.1 Dealership (`DealerAccount`)

Frontend (`lib/types.ts`) requires the following fields beyond the current `dealers` table (`id`, `dealerCode`, `legalName`, `status`, `createdAt`, `updatedAt`):

| Field | Type / Constraint | Notes |
| --- | --- | --- |
| `dealerCode` | `string` (unique) | e.g. `NZ-NIS-AKL01` |
| `legalTradingName` | `string` | Maps to `dealers.legal_name` |
| `nzbn` | `string` (13 digits, unique) | Validated as `/^\d{13}$/` in `DealerRegistrationWizard.tsx` |
| `address` | `string` | Street address (used for `AUTOHUB_DELIVERY` fulfilment) |
| `location` | `string` | Town/city used to look up Component C delivery rate (e.g. `Auckland`, `New Plymouth`) |
| `region` | `string` | NZ region (16 official regions in `DealerRegistrationWizard.tsx`) |
| `complianceCentreId` | `'AKL' \| 'WLG' \| 'NSN' \| 'CHC'` (nullable until assigned/approved) | Auto-mapped at registration via `nearestComplianceCentre()`, confirmed/editable by Autohub |
| `cvsOption` | `'AUTOHUB_MANAGED' \| 'OWN_ACCOUNT'` (optional) | Clean Vehicle Standard responsibility; handled outside portal |
| `status` | `DealerStatus` | `PENDING_APPROVAL`, `APPROVED`, `REJECTED`, `RETURNED_FOR_INFO`, `SUSPENDED` (matches Prisma `DealerStatus`) |
| `primaryContactName`, `primaryContactEmail`, `primaryContactPhone` | `string` | Primary contact & initial `DEALER_APPLICANT` user |
| `termsAcceptedVersion`, `termsAcceptedAt` | `string`, `DateTime` | Recorded at registration |
| `emailVerified` | `boolean` | Verified inbox check |
| `returnReason`, `returnedAt` | `string?`, `DateTime?` | Populated on `RETURNED_FOR_INFO` or `REJECTED` |
| `approvedAt`, `approvedBy` | `DateTime?`, `string?` | Set when Autohub approves |

**Dealer Onboarding Lifecycle (`lib/programme-context.tsx`):**
1. **Public Registration (`POST /register`):** Creates `Dealer` (`PENDING_APPROVAL`) + primary contact `User` (`DEALER_APPLICANT`), auto-computes `complianceCentreId`, records `DEALER_REGISTRATION_SUBMITTED` + `TERMS_ACCEPTED` audit logs, notifies `AUTOHUB_ADMIN`.
2. **Approve (`AUTOHUB_ADMIN`):** Sets `dealer.status = 'APPROVED'`, confirms `complianceCentreId`, sets `approvedAt`/`approvedBy`, promotes all `DEALER_APPLICANT` users of that dealership to `DEALER_ADMIN`, notifies dealership.
3. **Return for Info (`AUTOHUB_ADMIN`):** Sets `status = 'RETURNED_FOR_INFO'`, `returnReason`, `returnedAt`; notifies `DEALER_APPLICANT`.
4. **Resubmit (`DEALER_APPLICANT`):** Only valid when `status === 'RETURNED_FOR_INFO'`; updates `address`, `location`, `region`, `primaryContactName`, `primaryContactPhone`, clears `returnReason`/`returnedAt`, sets `status = 'PENDING_APPROVAL'`, requires a `note` for Autohub.
5. **Reject (`AUTOHUB_ADMIN`):** Sets `status = 'REJECTED'` + `returnReason`; notifies `DEALER_APPLICANT`.

### 3.2 Programme Settings (`ProgrammeSettings`)

Editable by `AUTOHUB_ADMIN` from `/admin/settings` (`AdminSettingsView.tsx`):
- **`pricing` (`PricingConfig`):**
  - `agentFeeBrackets`: `{ id, minCarCostJPY, agentFeeJPY }[]` (must include a bracket with `minCarCostJPY === 0`, unique `minCarCostJPY` values)
  - `locationCharges`: `{ id, location, chargeJPY }[]` (unique case-insensitive location names, e.g. Yokohama, Kobe, Nagoya, Osaka)
  - `jpyPerNzd`: `number > 0` (1 NZD = X JPY; default `90`)
  - `declaredFreightNZD`: `number >= 0` (default `1200`)
  - `customsRate`: `number` in `[0, 1]` (default `0.15` = 15%)
  - `componentBItems`: `{ id, label, amountNZD }[]` (e.g. Port & wharf, MPI biosecurity, Customs entry, MR2A, Marine insurance, Programme admin)
- **`componentC` (`ComponentCConfig`):**
  - `complianceCentres`: `{ id: 'AKL' | 'WLG' | 'NSN' | 'CHC', name, city, address }[]`
  - `deliveryRates`: `{ id, complianceCentreId, dealerLocation, rateNZD }[]`
- **`email` (`EmailConfig`):**
  - `nissanJapan`, `heiwaAuto`, `autohubCc`: `{ name, email }`
- **`listingHours`**: `number` (default `72`)
- **`termsVersion`**: `string` (default `"v1.1 (Dec 2026)"`)

### 3.3 Vehicle (`Vehicle`)

> **Updated for the NPS vehicle sheet (§8).** Where this table and §8.1 differ, §8.1 is current: Stock ID is optional, transmission / fuel / auction grade take the sheet values, and drive type, engine cc and interior / exterior grades are optional with no default.

| Field | Type / Enum | Validation / Notes |
| --- | --- | --- |
| `id` | UUID | Server-generated |
| `stockId` | `string` | Unique among non-`WITHDRAWN` vehicles (case-insensitive) |
| `vinChassis` | `string` | Uppercased; unique among non-`WITHDRAWN` vehicles (case-insensitive) |
| `make` | `string` | Defaults to `"Nissan"` |
| `model`, `grade`, `color` | `string` | Required |
| `year` | `int` | `1990` to `2027` (`MIN_YEAR`–`MAX_YEAR`) |
| `odometerKm` | `number >= 0` | Unit defaults to `'km'` (`'km' \| 'mi'`) |
| `transmission` | `'Automatic' \| 'CVT' \| 'e-Power Drive' \| 'Manual'` | Defaults to `'Automatic'` in batch if omitted |
| `fuelType` | `'Petrol' \| 'Hybrid' \| 'e-Power' \| '100% Electric'` | Defaults to `'Petrol'` in batch if omitted |
| `driveType` | `'2WD' \| '4WD' \| 'e-4ORCE AWD'` | Defaults to `'2WD'` in batch if omitted |
| `engineCc` | `number >= 0` | `0` allowed for electric |
| `auctionGrade` | `'6' \| '5' \| '4.5' \| '4' \| '3.5' \| '3' \| 'R' \| 'RA'` | Defaults to `'4'` in batch if omitted |
| `interiorGrade`, `exteriorGrade` | `'A' \| 'B' \| 'C' \| 'D'` | Default `'B'` in batch if omitted |
| `conditionSummary` | `string?` | Short note |
| `knownDefects` | `string[]` | Pipe-separated `\|` in CSV, newline-separated in single form |
| `inspectionDate` | `YYYY-MM-DD?` | Must not be in the future |
| `conditionReportUrl` | `https://...`? | Optional URL (flagged as tracked optional in batch UI) |
| `location` | `string` | Free-text yard/port description (defaults to `"${japanLocation} yard"`, or `"Japan"` without a Japan location) |
| `japanLocation` | `string \| null` | Optional. When set, must match a configured `PricingConfig.locationCharges[].location` (case-insensitive). `null` (left out on create, `null` or `""` on PATCH) means not set yet: the location charge is `0`. A vehicle without one can be published. A batch update row without one keeps the vehicle's location. |
| `carCostJPY` | `number > 0` | Base vehicle cost in JPY before agent fee and location charge |
| `images` | `string[]` | Up to 6 uploaded JPEG file refs (`StoredFile`) or direct image URLs (non-webpage links) |
| `supportingDocuments` | `{ name, type, url, size?, uploadedAt? }[]?` | Optional vehicle docs |
| `vehicleCharges` | `{ id, label, amountNZD }[]?` | Vehicle-specific Component C charges (`label:amount` in CSV) |
| `status` | `'DRAFT' \| 'AVAILABLE' \| 'SOLD' \| 'WITHDRAWN'` | Lifecycle state |
| `publishedAt`, `listingExpiresAt` | `DateTime?` | Set when published (`listingExpiresAt = publishedAt + listingHours`) |
| `withdrawal` | `{ automatic: boolean, reason: string, at: string, by: string }?` | Set on manual withdrawal or automatic 72h expiry; cleared on re-publish |
| `soldAt`, `soldToDealerId`, `purchaseId` | `DateTime?`, `UUID?`, `UUID?` | Set atomically on Buy Now |

**72-Hour Auto-Withdraw Rule:**
- A background job (similar to `MaintenanceService` with PostgreSQL advisory lock) must transition `AVAILABLE` vehicles whose `listingExpiresAt <= now()` to `WITHDRAWN` (`withdrawal.automatic = true`), record `LISTING_AUTO_WITHDRAWN` audit log, and notify `AUTOHUB_ADMIN`.
- `WITHDRAWN` vehicles do not block re-uploading the same `stockId`/`vinChassis`; however, re-publishing an existing `WITHDRAWN` vehicle must re-check that no other non-`WITHDRAWN` vehicle uses the same `stockId` or `vinChassis`.
- `SOLD` vehicles cannot be edited, re-published, or withdrawn.

### 3.4 Purchase & 6-Step Tracking (`Purchase`)

| Field | Type | Notes |
| --- | --- | --- |
| `id` | UUID | Server-generated |
| `purchaseNumber` | `string` | Sequential format `PUR-NZ-YYYY-NNN` |
| `vehicleId` | UUID | Unique link to `Vehicle` (`SOLD`) |
| `dealerId`, `purchasedByUserId` | UUID | Purchasing dealership and user |
| `purchasedAt` | `DateTime` | Timestamp |
| `priceSnapshot` | `LandedPriceBreakdown` (JSON) | Frozen calculation at purchase time |
| `componentC` | `ComponentCBreakdown` (JSON) | Snapshot of indicative delivery + vehicle charges |
| `fulfilment` | `'SELF_COLLECTION' \| 'AUTOHUB_DELIVERY'` | Selected by dealer at Buy Now |
| `deliveryAddress` | `string` | `dealer.address` if delivery, else `"Collect from compliance centre"` |
| `termsVersion` | `string` | `settings.termsVersion` accepted at Buy Now |
| `status` | `PurchaseStatus` | 6-step enum (below) |
| `statusHistory` | `PurchaseStatusStep[]` | 6 entries with `{ status, label, completedAt?, notes?, updatedBy? }` |
| `documents` | `PurchaseDocument[]` | `{ id, name, type, url/fileId, uploadedAt, uploadedBy }` |
| `vesselName`, `voyageNumber`, `etaDate` | `string?` | Shipping details editable by Autohub |

**6 Purchase Statuses in Strict Linear Order (`lib/purchase-flow.ts`):**
1. `PURCHASE_CONFIRMED` — Purchase Confirmed (set at Buy Now)
2. `EXPORT_PREPARATION` — Payment & Export Preparation (**requires at least 1 uploaded document/invoice** on the purchase before advancing)
3. `VESSEL_BOOKED` — Vessel Booked (**requires `vesselName`** non-empty via input or already saved on purchase)
4. `ARRIVED_NZ` — Arrived New Zealand
5. `AT_COMPLIANCE` — At Compliance
6. `READY_FOR_COLLECTION_DELIVERY` — Delivered / Ready for Collection / Delivery

**Optimistic Concurrency on Status Advance:** Frontend sends `expectedStatus` so concurrent tabs cannot double-advance a purchase.

**Purchase Document Types (`PurchaseDocumentType`):**
`AUCTION_SHEET`, `EXPORT_CERTIFICATE`, `BILL_OF_LADING`, `COMPLIANCE_CERTIFICATE`, `INVOICE_A_B`, `INVOICE_C`, `OTHER`.
(Frontend `useInvoiceUpload` uploads `.pdf`, `.jpg`, `.jpeg`, `.png` up to **15 MB**; backend `UPLOAD_MAX_BYTES` now also defaults to **15 MB**. `POST /files` allows 30 uploads/hour, and `POST /files/batch` allows 20 files per request and 60 requests/hour.)

---

## 4. Exact Pricing Engine Rules (`lib/pricing-calculator.ts`)

Every monetary calculation rounds intermediate steps to 2 decimal places (`round2(n) = Math.round((n + Number.EPSILON) * 100) / 100`).

### 4.1 Components A + B (Total Buy Price — Fixed & Identical for Every Dealer)

1. **Agent fee (`JPY`):** Sort `agentFeeBrackets` ascending by `minCarCostJPY`; pick the bracket with the highest `minCarCostJPY <= carCostJPY` (boundary values go to the higher bracket).
2. **Location charge (`JPY`):** Case-insensitive lookup of `vehicle.japanLocation` in `locationCharges` (else `0`, also when `japanLocation` is `null`).
3. **FOB (`JPY`):** `carCostJPY + agentFeeJPY + locationChargeJPY`.
4. **FOB (`NZD`) = Component A:** `round2(fobJPY / jpyPerNzd)`.
5. **Customs value (`NZD`):** `round2(fobNZD + round2(declaredFreightNZD))`.
6. **Customs / GST amount (`NZD`):** `round2(customsValueNZD * customsRate)` (default `customsRate = 0.15`).
7. **Component B (`NZD`):** `round2(declaredFreightNZD + customsAmountNZD + sum(componentBItems.amountNZD))`.
8. **Total Buy Price (`NZD`):** `round2(componentANZD + componentBNZD)`.

*Brief §4 worked check:* `carCostJPY = 1,500,000`, `Yokohama = 50,000`, bracket `>= 1,000,000` (`100,000`), `jpyPerNzd = 90`, `declaredFreightNZD = 1,200`, `customsRate = 0.15`, `componentBItemsTotal = 2,899` → `Total Buy Price = NZD 25,362.33`.

### 4.2 Component C (Indicative Only — Separate from Total Buy Price)

- If `fulfilment === 'SELF_COLLECTION'`: `deliveryNZD = 0`.
- If `fulfilment === 'AUTOHUB_DELIVERY'`: lookup `deliveryRates` matching `complianceCentreId` and normalized `dealer.location` (`findDeliveryRate`); `null` ("TBC") if no rate is configured.
- `vehicleCharges`: copied from `vehicle.vehicleCharges` (`{ id, label, amountNZD }[]`).
- `totalNZD = round2((deliveryNZD ?? 0) + sum(vehicleCharges.amountNZD))`.

### 4.3 Nearest Compliance Centre Auto-Mapping (`nearestComplianceCentre`)

1. Match normalized `dealer.location` against `componentC.deliveryRates[].dealerLocation` → use that rate's `complianceCentreId`.
2. Else match normalized `dealer.location` against `componentC.complianceCentres[].city`.
3. Else map `dealer.region` (accent-stripped, lowercase) via NZ region table:
   - `AKL`: Northland, Auckland, Waikato, Bay of Plenty
   - `WLG`: Gisborne, Hawke's Bay, Taranaki, Manawatu-Whanganui, Wellington
   - `NSN`: Tasman, Nelson, Marlborough, West Coast
   - `CHC`: Canterbury, Otago, Southland

---

## 5. Bulk Vehicle Upload Flow (`BatchUploadView.tsx`)

1. **Accepted formats:** `.xlsx` (first worksheet parsed via OOXML reader), `.csv`, `.tsv`, `.txt` (`.xls` rejected).
2. **24 Template Columns (`CsvTemplateModal.tsx`):**
   - **Required (9):** `stock_id`, `vin_chassis`, `model`, `grade`, `year`, `odometer_km`, `colour`, `car_cost_jpy`, `japan_location`.
   - **Optional (15):** `make`, `transmission`, `fuel_type`, `drive_type`, `engine_cc`, `auction_grade`, `interior_grade`, `exterior_grade`, `yard_location`, `condition_summary`, `known_defects` (`|` separated), `inspection_date` (`YYYY-MM-DD`, `DD/MM/YYYY`, or Excel serial), `condition_report_url` (`https://...`), `image_urls` (`|`/`:`/newline separated direct image URLs), `vehicle_charges` (`Description:amount|...`).
   - Header normalization accepts common aliases (`stock`/`stockid` → `stock_id`, `vin`/`chassis` → `vin_chassis`, `color` → `colour`, `km`/`mileage` → `odometer_km`, etc.).
3. **JPEG Photo Auto-Matching:**
   - Admin may drop multiple `.jpg`/`.jpeg` files.
   - Filename stem (case-insensitive) matches `stock_id` if `stem === stockId` or `stem.startsWith("${stockId}_")` (e.g. `NIS-2026-9801_1.jpg`, `NIS-2026-9801_2.jpg`).
   - Numeric filename sort, **max 6 photos per vehicle**; uploaded JPEGs take precedence before `image_urls` links.
4. **Server-Side Requirements for Phase 2:**
   - Re-validate all rows and duplicate `stock_id`/`vin_chassis` inside a single DB transaction (`POST /api/v1/vehicles/batch`).
   - Compute landed price on the server (never trust client-calculated totals).
   - For uploaded JPEGs, use `POST /files/batch` (20 files per request, 60 requests/hour), so a batch of 20 vehicles × 6 photos (120 files) takes 6 requests.

---

## 6. Atomic Buy Now, Purchase Emails & Notifications

### 6.1 Buy Now Transaction (`buyNow`)

Preconditions checked server-side in a single transaction with row-level locking (`SELECT ... FOR UPDATE` on the vehicle row):
1. Caller is `ACTIVE`, belongs to the dealership, and has role `DEALER_USER` or `DEALER_ADMIN`.
2. Dealership is `APPROVED` and has a `complianceCentreId` assigned.
3. `termsAccepted === true`.
4. Vehicle exists, `status === 'AVAILABLE'`, and `listingExpiresAt > now()` (otherwise return conflict: `ALREADY_SOLD`, `LISTING_EXPIRED`, or `NOT_AVAILABLE`).
5. Atomically update vehicle to `SOLD` (`soldAt`, `soldToDealerId`, `purchaseId`), create `Purchase` with frozen `priceSnapshot` and `componentC`, append audit logs (`BUY_NOW_PURCHASED`, `PURCHASE_EMAIL_SENT`), enqueue confirmation emails, and emit notifications.

### 6.2 Confirmation Emails (`buildPurchaseEmails`, `lib/email-template.ts`)

Immediately on Buy Now, enqueue **two** encrypted outbox emails via `MailService.enqueue(tx, ...)`:
1. **To `settings.email.nissanJapan` (Party A):** Instructs Nissan Japan to invoice Heiwa Auto (Party B) for this vehicle.
2. **To `settings.email.heiwaAuto` (Party B):** Instructs Heiwa Auto to pay Nissan Japan and prepare export.
- Both include CC to `settings.email.autohubCc` (note: `MailMessage` in `src/modules/mail/mail-transport.ts` currently only models `to`, `subject`, `text` — will need optional `cc` and `html` support for branded HTML templates).
- Note: `EMAIL_OUTBOX_ENABLED = false` currently hides `/admin/emails` in the frontend navigation until outbox viewing is desired.

### 6.3 In-App Notifications (`SystemNotification`)

Frontend expects per-user read tracking (`readBy` / per-user read table) for 9 notification types:
- `STOCK_NEW`, `LISTING_EXPIRED`, `PURCHASE_CONFIRMED`, `STATUS_UPDATED`, `DOCUMENT_ADDED`, `DEALER_APPLICATION`, `DEALER_APPROVED`, `DEALER_RETURNED`, `DEALER_REJECTED`.
- Dealers see notifications scoped to their `dealerId` (and `DEALER_APPLICANT` does not receive `STOCK_NEW`).

---

## 7. Frontend Changes up to `16598c5` and Open Backend Gaps

Five frontend commits landed after `b75c044` (9–10 Dec 2026). They add a bulk photo workflow and spreadsheet updates. §7.1–7.4 are built in the backend (API in §7.6); §7.5 lists what is still open.

### 7.1 Batch Upsert (`batchUpsertVehicles`, `components/admin/batch-upload-engine.ts`)

The batch upload now classifies each row against existing vehicles (`classifyBulkIdentity` in `components/admin/vehicle-validation.ts`). Only non-`WITHDRAWN` vehicles are compared, and Stock ID / VIN are compared case-insensitively:

| Existing match | Result |
| --- | --- |
| No vehicle with this Stock ID or VIN | `CREATE` |
| Same vehicle matches both Stock ID and VIN, not `SOLD` | `UPDATE` |
| Same vehicle matches both, but it is `SOLD` | Conflict: "already sold and cannot be updated" |
| Stock ID and VIN match two different vehicles | Conflict |
| Only the Stock ID, or only the VIN, matches | Conflict |

On `UPDATE` the frontend:
- Keeps the existing photos and appends new ones. Spreadsheet image URLs and queued auto-match photos are merged and de-duplicated, and existing photos are not replaced.
- Sets `status = AVAILABLE` with a fresh listing window when the batch is published. Otherwise an `AVAILABLE` vehicle stays `AVAILABLE`, and any other status becomes `DRAFT`.
- Shares one timestamp across the whole batch.
- Writes audit actions `BATCH_UPLOADED_AND_PUBLISHED` / `BATCH_UPLOADED_DRAFT` with created and updated counts, plus a `STOCK_NEW` notification when the batch is published.

**Built (11 Dec 2026):** `POST /vehicles/batch` with `upsert: true`. See §7.6.

### 7.2 Bulk Photo Upload by VIN / Chassis (`/admin/upload-images`, `components/admin/BulkImagesUploadView.tsx`)

- Admins drop `.zip` archives or folders of photos (`.jpg`, `.jpeg`, `.png`, `.webp`). The browser extracts them (`lib/zip-reader.ts`) and groups the photos by a chassis key taken from the archive or folder name.
- **Chassis key:** `compactChassisKey(raw) = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')`, matched against the vehicle's `vinChassis` in the same compact form.
- **Photos:** resized in the browser to at most 800 px on the long edge and re-encoded as JPEG at quality 0.72. At most 6 photos per vehicle (`MAX_PHOTOS_PER_VEHICLE`).
- **Matched groups** are appended to the vehicle's existing photos, de-duplicated (`attachBulkVehicleImages`). Purchases of that vehicle show the merged photos. Audit action `BULK_IMAGES_ATTACHED` / `BULK_IMAGES_SUBMITTED`.
- **Missing-images view:** lists vehicles with no real photo (`vehicleHasMissingImages`).

### 7.3 Saved Auto-Match Queue (`SavedAutoMatchEntry`, `lib/types.ts`)

Unmatched groups can be queued: `{ id, chassisKey, displayKey, photos[], archiveName, savedBy, savedByEmail?, savedAt }`. When a vehicle with a matching chassis key is created, by the single form or a batch (create or update), the queued photos are attached and the queue entry is consumed. Audit action `BULK_IMAGES_AUTO_MATCHED`. Admins can remove an entry (`AUTO_MATCH_QUEUE_REMOVED`).

**Built (11 Dec 2026):** see §7.6.

### 7.4 `vehicle_zip` Sync (`app/api/vehicle-zip/route.ts`)

A Next.js route lists and streams `.zip` files from a `vehicle_zip/` folder on the frontend server, so admins can sync archives with one click. This reads the web server's own disk and does not work in a production deployment.

**Decided (11 Dec 2026):** the browser opens the zips and uploads the photos through `POST /files/batch` (20 files per request, 60 requests/hour). The backend never accepts zip files.

### 7.5 Other Gaps

- **Email outbox viewer** (`/admin/emails`, behind `EMAIL_OUTBOX_ENABLED = false`): no list route. Outbox bodies are encrypted at rest, so a viewer should expose metadata only unless decided otherwise.
- **Admin Users & Roles** (`/admin/users`, "coming soon"): **built 14 Dec 2026**, see §8.3.

### 7.6 Backend API for §7.1–7.4 (built 11 Dec 2026)

All routes are under `/api/v1` and need an AutoHub admin token. Photos must first be uploaded with `POST /files/batch`; the routes below take the returned file ids.

**Chassis key.** Matching uses `compactChassisKey`: trim, uppercase, keep `A–Z` and `0–9` only. This is the same function as the frontend's, so `"p15 abc-1"` and `"P15ABC1"` match the same vehicle. When several vehicles share a chassis, photos go to the first by status (AVAILABLE, DRAFT, SOLD, WITHDRAWN), then by latest activity, as in `matchZipPhotosToInventory`. A vehicle holds at most 12 photos. A photo already on the vehicle (same file content, or same URL) is skipped, not added twice.

| Route | Body / query | Result |
| --- | --- | --- |
| `POST /vehicles/photos/match` | `{ keys: string[] }` (1–500) | `{ items: [{ key, chassisKey, vehicle: { id, stockId, vinChassis, status, imageCount } \| null, queued: { entryId, photoCount } \| null }] }`. Read-only: use it to fill the Matched / Unmatched tabs before submitting. |
| `POST /vehicles/photos` | `{ groups: [{ key, archiveName, storedFileIds: uuid[] (1–50) }] (1–200), queueUnmatched?: boolean = true }` | `{ attached: [{ key, vehicleId, stockId, added, duplicates, overLimit }], queued: [{ key, entryId, added, duplicates, overLimit }], skippedKeys, attachedPhotosCount, updatedVehiclesCount, queuedPhotosCount, queuedVinsCount }`. One transaction. Same shape as `submitBulkImages`. |
| `GET /vehicles/photo-queue` | `?cursor&limit` | `{ items: [{ id, chassisKey, displayKey, archiveName, savedBy, savedByEmail, savedAt, updatedAt, photos: [{ storedFileId, status, url }] }], nextCursor }`. `url` is a 5-minute signed URL, null until the file is scanned clean. |
| `DELETE /vehicles/photo-queue/:entryId` | — | 204, or 404. |
| `GET /vehicles?hasImages=false` | plus the other list filters | Vehicles with no photo: the "Missing images" tab. |
| `POST /vehicles/batch` | `{ publish, upsert: true, vehicles: [...] }` | `{ items, summary: { created, updated, autoMatchedVehicles, autoMatchedPhotos } }`. Rows follow §7.1. A conflicting row fails the whole batch with 409, and the message names the row (`Row 3: …`). Without `upsert` the old create-only behaviour stays. |
| `POST /settings/reset` | — | The admin settings. Resets pricing, Component C, listing hours and terms version. **Keeps the party email addresses**: the defaults are `.example` placeholders. |

**Saved auto-match queue.** One entry per chassis key: queuing more photos for the same key adds to it. Creating a vehicle (`POST /vehicles`, or a batch create or update row) with that chassis moves the queued photos onto it and deletes the entry, in the same transaction.

**Batch upsert, field by field** (updated row):
- Photos are appended, never replaced.
- Optional columns left empty keep their current value.
- Vehicle charges are replaced by the row's list; an empty list clears them.
- Supporting documents are replaced only when the row has some.
- With `publish: true` the vehicle becomes AVAILABLE with a new listing window. Otherwise its status does not change.

**Audit actions:** `vehicles.batch_upserted`, `vehicles.photos_attached`, `vehicles.photos_queued`, `vehicles.photos_auto_matched`, `vehicles.photo_queue_removed`, `settings.reset`.

## 8. NPS Vehicle Sheet and User Administration (frontend up to `6809f16`, built 14 Dec 2026)

Frontend commits `e80a0f4`, `fb6615a` and `98515ef` moved Add Vehicle and the batch upload to the Nissan **NPS vehicle sheet** (`lib/nps-vehicle.ts`). The backend now accepts and stores the same fields, with the same parsing rules.

### 8.1 Vehicle fields

| Field | Rule |
| --- | --- |
| `stockId` | Optional on create and batch. Left out → the server assigns `NIS-<year>-<number>`, continuing after the highest number in use (9001 upwards), under a transaction lock so two uploads never get the same ID. The frontend should **not** generate IDs any more; send the row without one. |
| `make` | Optional. Left out → from the model (`Corolla/Probox/Prius/Hiace/Townace` Toyota, `Every/Carry/Alto/Wagon R` Suzuki, `Mira/Hijet/Move/Tanto` Daihatsu, else Nissan). |
| `transmission` | Optional. Sheet code, case and spaces ignored: `FAT`, `DAT`, `CAT`, `5FMT`, `5DMT`, `CVT`, or any `\d{0,2}[FDC](AT\|MT)` (e.g. `6FMT`). Old values (`Automatic`, `Manual`, `e-Power Drive`) still accepted. Returned as `null` when not given. |
| `fuelType` | **Required.** `Gasoline`, `Diesel`, `Hybrid`, `Electric` (old `Petrol`, `e-Power`, `100% Electric` still accepted). Synonyms like "petrol → Gasoline" are mapped in the browser, not here. |
| `firstRegistration` | `YYYY.MM` (also `YYYY/MM`, `YYYY-MM`, `YYYY`), 1990 to this year; normalised to `2021.03`. **Sets `year`.** Either this or `year` is required. |
| `auctionCondition` | e.g. `3.5 CC`, `R CB`, `S`. Grade `R`, `RA`, `S` or `1`–`6` in half steps, plus up to two letters A–E. **Sets `auctionGrade`** to its first part. Either this or `auctionGrade` is required. |
| `auctionGrade` | `R`, `RA`, `S`, `1`, `1.5` … `6`. |
| `inspectionExpiry` | `Deregistered` or `YYYY.MM`. |
| `welfareVehicle` | `Taxable` or `Non-taxable`. |
| `vehicleHistory` | `General`, `Rental` or `Lease (business use)`. |
| `doors` | Integer 1–6. |
| `lotNo` (32), `modelCode` (64), `meter` (64), `remarks` (1000) | Free text. |
| `memo` (2000) | **Internal Autohub note.** Returned only to `AUTOHUB_ADMIN` and `READONLY_AUDITOR`; the key is absent for dealers and Heiwa Auto, it is not in purchase responses or emails, and it is never searched. |
| `driveType`, `engineCc`, `interiorGrade`, `exteriorGrade` | Optional, no default; `null` when not given. |

Units: the sheet's Mileage (1,000 km) and Asking Price (¥1,000) are multiplied in the browser; the API takes `odometerKm` and `carCostJPY` as plain km and yen.

An empty string in an optional field counts as "not given" (on create) or "clear it" (on `PATCH /vehicles/:id`; `null` also clears).

### 8.2 Batch upsert by chassis, filters and search

`POST /vehicles/batch` with `upsert: true` follows the frontend's batch engine:

- **Row with a Stock ID:** Stock ID and chassis must belong to the same unsold active vehicle (update), or both be new (create). If no active vehicle uses either, an exact match on a **withdrawn** vehicle updates it.
- **Row without a Stock ID (the NPS sheet):** the chassis decides. The active vehicle with that chassis is updated; else the most recently updated **withdrawn** one; else a new vehicle is created with a server Stock ID. The updated vehicle keeps its Stock ID.
- A **SOLD** match or a Stock ID / chassis pair pointing at two vehicles fails the whole batch with 409 (`Row N: …`).
- Optional cells left empty keep the vehicle's value, **including `memo`**. `vehicleCharges` left out keeps the charges; sent (even empty) replaces them.
- A withdrawn vehicle that is updated stays withdrawn unless `publish: true`.

`GET /vehicles` adds:
- `auctionGrade=3.5,4,R` and `vehicleHistory=General,Rental` (comma-separated, any of).
- `search` now covers Stock ID, chassis, lot no., model code, make, model, grade, first registration, colour, fuel, transmission, auction condition, vehicle history and both locations (same list as `AdminVehiclesView`).

Purchase responses (`vehicle`) add `lotNo`, `modelCode`, `doors`, `firstRegistration`, `inspectionExpiry`, `vehicleHistory`, `auctionCondition`, `remarks`. The Party A/B confirmation emails show Chassis No., Model Code (when set), Color, Mileage, First Registration (or year), Auction Grade / Condition and the Japan location, as in `lib/email-template.ts` and `lib/purchase-flow.ts`.

### 8.3 User administration (`/admin/users`)

| Route | Body | Result |
| --- | --- | --- |
| `PATCH /users/:id` | `{ fullName?, role?, dealerId? }` (at least one) | The user. Dealer roles need a `dealerId`, platform roles must not have one (judged on the result). `DEALER_APPLICANT` cannot be assigned or changed here (use dealer approval). An admin cannot change their own role or dealership. Email is not editable. The new role applies on the user's next request (tokens carry no role). Role changes to or from `AUTOHUB_ADMIN` email every other admin. |
| `DELETE /users/:id` | — | 204. 404 if unknown. 400 for your own account. **409 if the user bought a vehicle, uploaded a file or saved queued photos**: suspend them instead (`PATCH /users/:id/status`), so the records stay attributable. Sessions are deleted with the account. Deleting an admin emails every other admin. |

Both need `users:manage` (AutoHub admin). Dealer admins keep using `/dealers/me/users` for their own team. **Audit actions:** `users.updated`, `users.deleted`.

Reads for the Users page and member page (`users:read`: AutoHub admin and read-only auditor; anyone else gets 403):

| Route | Query | Result |
| --- | --- | --- |
| `GET /users/:id` | — | The list item plus `dealer: { id, legalTradingName } \| null` (null for every role but `DEALER`). 404 "User not found" when the id does not exist or the account was deleted; 400 for a malformed id. |
| `GET /users/roles` | optional `status`, `search`, `dealerId` (same values as `GET /users`; `role` is rejected with 400) | `{ all, items: [{ role, label, count }] }`: every `UserRole` in display order (`AUTOHUB_ADMIN`, `READONLY_AUDITOR`, `HEIWA_AUTO`, `DEALER`, `NISSAN_FINANCIAL_SERVICES`, `NISSAN_NZ`), `count: 0` where there are none. `all` is the total for the same filters. Each `role` is accepted by `GET /users?role=`. |

Audit log `actorRole` is a `UserRole` (or `null` for system actions), so Nissan actions carry `NISSAN_FINANCIAL_SERVICES` or `NISSAN_NZ`; `GET /audit-logs?actorRole=` accepts both.

### 8.4 Bulk-image upload log (`ImageUploadLog`, "Upload logs" tab)

The browser keeps doing the per-zip work: extract, upload with `POST /files/batch`, attach or queue with `POST /vehicles/photos`. When the batch finishes, it records the outcome with one call instead of `recordImageUploadBatch`.

| Route | Body / query | Result |
| --- | --- | --- |
| `POST /vehicles/photo-uploads` | `{ startedAt, completedAt, items: [{ fileName, chassis, result, photos, added, ignored, vehicleId?, reason?, uploadedAt?, images?: [{ name, storedFileId?, existing? }] }] }` (1–5 items) | 201, the log (shape below). Audit `vehicles.photo_upload_batch_completed` with the same counts as the frontend's `BULK_IMAGES_BATCH_COMPLETED`. |
| `GET /vehicles/photo-uploads` | `?cursor&limit&search&result` | `{ items, nextCursor }`, newest first. `search` matches a .zip name or chassis; `result` keeps batches with at least one such .zip. Image `url`s are null here. |
| `GET /vehicles/photo-uploads/:logId` | — | One log, with a 5-minute signed `url` per image once it is scanned clean. |

Log shape: `{ id, startedAt, completedAt, uploadedBy, uploadedByEmail, summary: { zips, photosUploaded, attached, waiting, noNew, empty }, items: [{ fileName, chassis, result, photos, added, ignored, vehicleId, stockId, vehicleLabel, reason, uploadedAt, images: [{ name, storedFileId, existing, status, url }] }] }`. `stockId` and `vehicleLabel` are read from the vehicle, not stored.

Rules the server checks (400 otherwise): `ATTACHED` needs `vehicleId` and `added > 0`; `WAITING` has no `vehicleId` and `added > 0`; `NO_NEW` has `added = 0`; `EMPTY` has no photos and no vehicle; `added <= photos`; referenced vehicles and files must exist; times not in the future and `completedAt >= startedAt`. Changes for the frontend: send `storedFileId` instead of the prototype's `sig` (a hash of a data URL), and drop `id`/`uploadedBy`, which the server sets. The log is admin-only and append-only (no edit or delete, enforced by grants).

### 8.5 Global search (`GlobalSearchModal`)

`GET /search?q=<words>&limit=6` (any signed-in user; `limit` 1–20 per group). Every word must match one of a record's fields; a 4-digit word also matches the vehicle year; for staff a word like `draft` matches the vehicle status, and `pending` the dealer status. Groups follow the frontend's portal rules, decided by permission, with RLS filtering the rows:

| Caller | `vehicles` | `purchases` | `dealers` |
| --- | --- | --- | --- |
| Dealer user / admin | Live Buy Now listings only (make, model, model code, grade, stock ID, chassis, colour, fuel, transmission, auction condition, year) | Their dealership's (number, vehicle fields, year) | — |
| AutoHub admin, auditor | Every vehicle (make, model, model code, grade, stock ID, chassis, lot no., year, status) | All, plus dealer name and code | Name, code, location, region, contact name and email, status |
| Heiwa Auto | — | All, with dealer name and code | — |

A group the caller may not search is **absent** from the response; an empty array means no match. Vehicle hits carry `totalBuyPriceNZD` and `imageUrl` (first photo). The internal `memo` is never searched or returned. The empty-query "Jump to" shortcuts and their counts stay in the browser.

### 8.6 Photo limit

The backend limit of **12 photos per vehicle** is the single source for every path that adds photos (create, update, batch rows, bulk .zip uploads, the auto-match queue). `GET /settings/public` now returns `limits: { maxVehicleImages: 12, maxZipsPerUploadBatch: 5 }`; the browser should read these instead of its own constants. The frontend's `MAX_PHOTOS_PER_VEHICLE = 6` (`batch-upload-engine.ts`) is declared but not used anywhere, and the bulk-image flow sends every photo in a .zip: the backend keeps the first photos up to the limit and reports the rest as `overLimit` in the `POST /vehicles/photos` result.

---

## 9. Direct Photo Uploads and NFS Japan Imports (built 16 Dec 2026)

### 9.1 Direct-to-storage photo uploads (admins)

Photos go from the browser straight to Azure Blob Storage; the API only signs and checks them. Use this for bulk vehicle photos (the bulk-image page can switch to it too: `POST /vehicles/photos` takes the same stored file ids). Dealer documents and invoices still use `POST /files`.

| Step | Call | Notes |
| --- | --- | --- |
| 1 | `POST /files/upload-urls` `{ files: [{ name, contentType, sizeBytes }] }` | Up to 50 per request; `contentType` is `image/jpeg`, `image/png` or `image/webp`; `sizeBytes` is the exact size and at most `UPLOAD_MAX_BYTES` (15 MB). Returns `{ items: [{ fileId, uploadUrl, method: 'PUT', headers, expiresAt }] }`. Links work for 15 minutes and can create the blob once (no overwrite, no read). |
| 2 | `PUT uploadUrl` with exactly `headers` and the bytes | Straight to storage, not to the API. Use a single PUT (files are at most 15 MB). Expect `201`. |
| 3 | `POST /files/complete` `{ fileIds }` | Up to 50. Per file: `STORED` (with the `file`, status `PENDING_SCAN` until the malware scan), `REJECTED` (with `reason`; the blob is deleted) or `NOT_UPLOADED` (nothing was PUT yet and the link is still valid: PUT, then complete again). Safe to repeat. |

Both API calls need `vehicles:batch-import` (AutoHub admins) and share the batch-upload rate limit (60 requests/hour). Upload 4 to 6 photos in parallel. Photos are not re-encoded on this path, so their EXIF stays.

### 9.2 NFS Japan batch import (`/vehicle-imports`, admins)

The batch folder from the shared drive (`vehicles_<batch>.csv`, `photos_<batch>.zip` or `_part1.zip`, `_part2.zip` …) is loaded by hand from the portal:

1. **Optional check:** `POST /vehicle-imports/check` (multipart `vehicles` = the CSV). Returns `{ batchRejected, batchErrors, accepted: [{ line, chassisNumber, photoCount }], rejected: [...] }` and writes nothing. Upload photos only for `accepted` chassis numbers.
2. **Open the zip(s) in the browser** with a streaming reader (for example `@zip.js/zip.js`; parts can be up to 1 GB, so do not load a whole part into memory). Upload each photo named `<chassis>_<NN>.jpg|jpeg|png` with §9.1. Do not upload folders, system files or other names: list them without a file id.
3. **Run:** `POST /vehicle-imports` (multipart):
   - `batchName`: e.g. `2026-12-16_B01`
   - `vehicles`: the CSV, sent with its own file name, which must be `vehicles_<batchName>.csv`
   - `photos`: a JSON file `{ "entries": [{ "zipName", "name", "size", "fileId" }] }` listing **every** entry of every zip part (path inside the zip, forward slashes, folders ending in `/`; `fileId` null when not uploaded). Every `zipName` must be `photos_<batchName>.zip` or `photos_<batchName>_partN.zip`.

   Wrong file names are a `400` and do not use the batch name up. Otherwise the response is `{ result: 'PROCESSED', batch: { id, batchName, status, counts, startedAt, completedAt, startedBy, issues }, vehicles: [{ chassisNumber, vehicleId, stockId, action, photos, flags }] }`, or `{ result: 'SKIPPED', reason: 'ALREADY_PROCESSED' | 'IN_PROGRESS', batch }`. A batch name loads once (`COMPLETED` or `REJECTED` is final; corrections come as a new batch). Only a `FAILED` batch can be run again, with the same uploads.
4. **History and report:** `GET /vehicle-imports?page&limit` (numbered pages, newest first), `GET /vehicle-imports/:id` (with `issues`), `GET /vehicle-imports/:id/report` (`report_<batch>.csv`, for the shared drive's `Errors` folder). Moving the folder to `Processed` is done by hand.

Only the importing admin's own uploads count as photos. A loaded vehicle is a `DRAFT`; flagged ones (photo_count mismatch, gaps in numbering, small or portrait photos) have their reasons in the batch's `FLAGGED` issues.

**Imported fields on the vehicle (added 18 Dec 2026).** `GET /vehicles` and `GET /vehicles/:id` now return the NFS Japan fields the import stores. Vehicles entered by hand have `null` in all of them.

| Field | Who gets it | Meaning |
| --- | --- | --- |
| `bodyType` | Everyone, dealers included | `Hatchback`, `Sedan`, `SUV`, `Wagon`, `MPV`, `Van`, `Ute` or `Kei` (the "Hatchback" in the vehicle page subtitle). |
| `yardLocation`, `nfsReference` | Everyone except dealers (AutoHub staff, auditors, Heiwa Auto) | The yard or bay in Japan, and NFS Japan's own reference. |
| `importFlag`, `importBatchId` | AutoHub admins and auditors only, like `memo` (the key is absent for everyone else) | Why the import wants the vehicle checked (`null` when it does not), and the batch that last loaded it (`GET /vehicle-imports/:id`). |

**Setting `bodyType` by hand.** `POST /vehicles`, `POST /vehicles/batch` rows and `PATCH /vehicles/:id` take an optional `bodyType` from the same list (any case, returned as listed, e.g. `"suv"` → `"SUV"`); anything else is a 400 "Body type must be one of: …". Left out or an empty string means not given, and a batch update keeps the stored value. On `PATCH`, `null` or `""` clears it. The change is audited with the other vehicle fields.

There is no route to clear `importFlag`; a later import of the same chassis replaces it.


### 9.3 Vehicle list import: extract and commit (`/admin/upload`, admins, built 21 Dec 2026)

The browser reads the .csv / .tsv and sends its headers and rows as JSON. Both routes take up to 10 MB and need `vehicles:batch-import`.

1. **Extract:** `POST /vehicle-imports/extract` `{ fileName, encoding, delimiter, headers, rows: [{ line, cells }] }` → 200 `{ columns, rows, stats }`, as in the frontend contract (`schema.ts`, "Vehicle CSV import"). Columns are matched by exact name, then built-in synonyms plus rows of `vehicle_import_column_synonyms` (added by SQL), then one AI call for the rest. Cells go through dictionaries and unit / era rules first; only what is left is translated, cached by (field, text) in `vehicle_import_translations`. A translation failure never fails the request: the cell keeps its text with the warning "Couldn't translate automatically. Check this value." Limits: 60 columns and 2,000 rows (413), 500 characters a cell (422). 422 when no column matches any required field. Japan location is optional: a row without one has no error, and commit saves it with `japanLocation: null` (location charge 0). Rate limit: 30 extracts an hour.
2. **Commit:** `POST /vehicle-imports/commit` with `Idempotency-Key` → 201 `{ importBatchId, publish, createdCount, updatedCount, totalNZD, vehicles }`, or 422 with the standard body plus `rows: [{ line, errors: [{ field, message }] }]` and nothing saved. Saves through the same batch upsert as `POST /vehicles/batch` (`upsert: true`), in one transaction, and records the run as an import batch (`source: CSV_UPLOAD`, `fileName`).

`GET /vehicle-imports` and `GET /vehicle-imports/:id` now return `source` (`NFS_FOLDER` | `CSV_UPLOAD`) and `fileName` (null for NFS folders). A vehicle list batch is named `csv_<yyyymmdd>_<hhmmss>_<4 hex>` (UTC).

Differences from the contract to keep in sync:
- `auctionCondition` must also read as a grade and condition (`4 BB`, `3.5 CC`, `R CB`), because the batch upsert requires it: message "Grade and condition, e.g. 4 BB or 3.5 CC".
- `firstRegistration` must lie between 1990.01 and December of this year ("At least 1990.01" / "At most <year>.12").
- In extract, a sold chassis is a row-level error (`field: null`); in a commit 422 it is on `vinChassis`, as in the contract's examples.
- Audit actions are `vehicles.import_extracted` and `vehicles.import_committed` (Inventory category), not `vehicle_import.*`.

## 10. Nissan Dealer Management: NFS and NNZ (built 16 Dec 2026)

Nissan Financial Services (`NISSAN_FINANCIAL_SERVICES`, short code `NFS`) and Nissan New Zealand (`NISSAN_NZ`, `NNZ`) manage dealerships end to end: approval, return, rejection, edits, restriction, suspension and per-user restriction. **AutoHub administrators only read dealerships** (the admin dealer page shows the NFS/NNZ stamps read-only; no Approve, Return, Reject, Edit or Suspend). Both Nissan roles share the `nissan` portal (`/nissan/dealers`, `/nissan/dealer-lists`, `/nissan/history`); their organisation comes from `user.role`. Accounts are created by an AutoHub admin with `POST /users` `{ email, fullName, role: 'NISSAN_FINANCIAL_SERVICES' | 'NISSAN_NZ' }` (no `dealerId`) and activated through the usual OTP flow.

### 10.1 Dealer response changes (breaking)

`nissanApprovals` is replaced, and `purchasingStop` has a new shape:

```ts
approvals: {
  NFS: { at, byUserId: string | null, byName, legacy: boolean } | null,
  NNZ: { at, byUserId: string | null, byName, legacy: boolean } | null,
  complete: boolean,
  waitingOn: ('NFS' | 'NNZ')[],          // only while PENDING_APPROVAL
},
purchasingStop: { at, byName, org: 'NFS' | 'NNZ' | null, reason: string | null } | null,   // dealer is APPROVED but cannot buy
suspension:     { at, byName, org: 'NFS' | 'NNZ' | null, reason: string | null } | null,   // status SUSPENDED
purchasing: { allowed, blockedReason },  // blockedReason adds 'USER_RESTRICTED'
```

- `legacy: true`: the dealership was approved before both organisations had to approve. The stamp shows that approval (`approvedAt` / `approvedBy`, or "Approved before dual approval").
- `org: null` on a stop or suspension recorded before the organisation was kept.
- The dealer sees the stop and suspension reason (in the email and in `GET /dealers/me`).
- `USER_RESTRICTED` appears only in the dealer's own views (`GET /dealers/me`, `GET /users/me`, the session body). It comes after the dealership-wide reasons: `PENDING_APPROVAL`, `RETURNED_FOR_INFO`, `REJECTED`, `SUSPENDED`, `PURCHASING_STOPPED`, `NO_COMPLIANCE_CENTRE`, then `USER_RESTRICTED`.

### 10.2 Endpoints

| Method and path | Who | Body | Response / errors |
| --- | --- | --- | --- |
| `GET /dealers` | admin, auditor, NFS, NNZ | query adds `section=requests\|lists`, `approval=awaiting-me\|approved-by-me` (Nissan only, else 400), `restricted=true\|false` | `requests` = PENDING_APPROVAL + RETURNED_FOR_INFO; `lists` = APPROVED + SUSPENDED + REJECTED. Filters combine with `tab` / `status`. |
| `GET /dealers/counts` | same | — | adds `byStatus`, `bySection { requests, lists }`, `restricted`, `awaitingMe` (null for non-Nissan) |
| `POST /dealers/:id/approve/nfs` | NFS only | optional `{ complianceCentreId? }` | Dealer (`approvals.complete` says whether this completed it). 403 "Only Nissan Financial Services staff can give this approval."; 409 "This dealer is not awaiting approval." / "Nissan Financial Services has already approved this dealer." Supports `Idempotency-Key`. |
| `POST /dealers/:id/approve/nnz` | NNZ only | same | same, for Nissan New Zealand |
| `POST /dealers/:id/return` | NFS, NNZ | `{ reason }` | Clears both approvals. 409 if not PENDING_APPROVAL. |
| `POST /dealers/:id/reject` | NFS, NNZ | `{ reason }` | 409 unless PENDING_APPROVAL or RETURNED_FOR_INFO |
| `PATCH /dealers/:id` | NFS, NNZ | address, location, region, complianceCentreId, cvsOption, primary contact fields | 409 for a REJECTED dealer. `status` is no longer accepted. |
| `POST /dealers/:id/stop-purchasing` | NFS, NNZ | `{ reason }` (**required**) | Restrict. 409 "Only an approved dealer can be restricted." / "This dealer is already restricted." |
| `POST /dealers/:id/resume-purchasing` | NFS, NNZ | optional `{ note? }` | Lift. 409 "This dealer is not restricted." Users restricted one by one stay restricted. |
| `POST /dealers/:id/suspend` | NFS, NNZ | `{ reason }` | APPROVED → SUSPENDED; every user of it is signed out at once. 409 "Only an approved dealer can be suspended." |
| `POST /dealers/:id/reinstate` | NFS, NNZ | optional `{ note? }` | SUSPENDED → APPROVED (a purchase stop in force stays). 409 "This dealer is not suspended." |
| `GET /dealers/:id/users` | admin, auditor, NFS, NNZ | — | `{ items: [{ id, fullName, email, status, restriction }], orphanedRestrictions }` |
| `POST /dealers/:id/users/restrictions` | NFS, NNZ | `{ email, reason }` | `201` Restriction `{ email, userName, at, byName, org, reason }`. 404 "That user does not belong to this dealership."; 409 "{name} is already restricted."; 422 for a REJECTED dealer. |
| `POST /dealers/:id/users/restrictions/:email/lift` | NFS, NNZ | optional `{ note? }` | `204`; 404 "That user is not restricted." URL-encode the email. |
| `GET /audit-logs/approval-trail` | admin, auditor, NFS, NNZ | query `filter=ALL\|APPROVALS\|STOPS\|APPLICATION`, `q`, `dealerId`, `page`, `limit` | `{ items: [{ id, occurredAt, dealerId, dealerName, action, event, actorName, actorEmail, actorRole, org, details }], total, page }` |
| `GET /audit-logs/approval-trail/export` | same | same filters, `limit` ≤ 10 000 | `text/csv`, UTF-8 BOM. Columns: Date and time (NZ), Dealer, Event, By, Organisation, Email, Details. |

`POST /dealers/:id/approve` is removed. Wrong-role calls on the Nissan routes return 403 "Only Nissan Financial Services or Nissan New Zealand staff can do this." and are audited as `DENIED`. Validation errors (such as a missing reason) keep the API's usual `400` shape, with the message "Give a reason. It is kept in the audit trail."

### 10.3 Permissions (new or changed)

| Permission | AUTOHUB_ADMIN | READONLY_AUDITOR | NFS | NNZ |
| --- | --- | --- | --- | --- |
| `dealers:read` | ✔ | ✔ | ✔ | ✔ |
| `dealer-applications:review` (return, reject) | | | ✔ | ✔ |
| `dealers:approve-nfs` / `dealers:approve-nnz` | | | NFS only | NNZ only |
| `dealers:manage` (edit, suspend, reinstate) | | | ✔ | ✔ |
| `dealers:restrict` (dealership and user restriction) | | | ✔ | ✔ |
| `audit:read` (full log) | ✔ | ✔ | | |
| `audit:read-approvals` (approval trail) | ✔ | ✔ | ✔ | ✔ |
| `reports:export` | ✔ | ✔ | ✔ | ✔ |

`dealers:purchasing-control` is gone (now `dealers:restrict`), and AutoHub admins no longer have `dealers:manage`.

### 10.4 Notifications and emails

New `NotificationType` values: `DEALER_APPROVAL_PROGRESS`, `DEALER_SUSPENDED`, `DEALER_REINSTATED`, `DEALER_USER_RESTRICTED`, `DEALER_USER_RESTRICTION_LIFTED`. A notification can now be for one user only, so a dealer user's restriction appears in that user's feed alone.

| Event | Email | Notification |
| --- | --- | --- |
| Registered / resubmitted | both Nissan approval inboxes (settings `email.nissanFinancialServices` / `email.nissanNz`) | AutoHub, NFS, NNZ |
| One organisation approved | — | the other organisation |
| Both approved | dealer contact | dealer, AutoHub, NFS, NNZ |
| Restricted / suspended | dealer contact (with the reason) | dealer, AutoHub, NFS, NNZ |
| Restriction lifted | dealer contact | dealer, AutoHub |
| Reinstated | dealer contact | dealer, AutoHub, NFS, NNZ |
| User restricted / lifted | that user | that user, AutoHub |

Nissan links point to `/nissan/dealer-lists/{id}` for APPROVED, SUSPENDED and REJECTED dealers, and to `/nissan/dealers/{id}` otherwise.
