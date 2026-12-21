# Heiwa Auto portal: frontend integration

For the frontend developer building the Heiwa Auto pages (`/heiwa/purchases`, `/heiwa/purchases/[id]`).

Heiwa Auto is **Party B**, the Japan export desk. After a dealer buys a vehicle, Heiwa pays Nissan Japan and prepares the export. Both happen outside the portal. In the portal Heiwa **only reads**:
- purchased vehicles;
- the buying dealer;
- the full Japan price breakdown;
- the documents;
- the 6-step tracking.

Heiwa cannot change anything.

All routes are under `/api/v1` and need `Authorization: Bearer <accessToken>` unless marked public. Every error uses the standard body `{ statusCode, error, message, requestId }`; show `message` as sent.

---

## 1. Account and sign-in

| Step | Call |
| --- | --- |
| Account created | An AutoHub admin calls `POST /users` with `{ "email": "...", "fullName": "...", "role": "HEIWA_AUTO" }` (no `dealerId`). The user starts as `PENDING_ACTIVATION`. |
| Activate / set password | `POST /auth/password/forgot` `{ email }` → `POST /auth/password/verify-code` `{ email, code }` → `POST /auth/password/reset` `{ resetToken, newPassword }` |
| Sign in | `POST /auth/login` `{ email, password }` → `POST /auth/login/verify` `{ challengeToken, code }` (6-digit code emailed). `POST /auth/login/resend` `{ challengeToken }` sends a new code. |
| Refresh / sign out | `POST /auth/refresh`, `POST /auth/logout`, `POST /auth/logout-all` |
| Change password | `POST /auth/password/change` `{ currentPassword, newPassword }` |
| Profile | `GET /users/me` → `{ id, email, fullName, role: "HEIWA_AUTO", status, lastLoginAt, createdAt, purchasing: null }` |

**Routing.** When `user.role === "HEIWA_AUTO"`, send the user to `/heiwa/purchases`. Permissions are not sent to the client: the server checks every route and answers 403.

---

## 2. What Heiwa can call

| Purpose | Endpoint |
| --- | --- |
| Purchases table | `GET /purchases` |
| Tab and status counts | `GET /purchases/counts` |
| Purchase detail (dealer, pricing, documents, tracking) | `GET /purchases/:id` |
| File metadata | `GET /files/:id` |
| Fresh download link | `GET /files/:id/download-url` |
| Header search | `GET /search?q=` |
| Notifications | `GET /notifications`, `POST /notifications/:id/read`, `POST /notifications/read-all` |
| Settings (dealer-safe view, e.g. compliance centre names) | `GET /settings` |
| Public settings | `GET /settings/public` (no token needed) |
| Sold vehicles (optional; the purchase detail already has the vehicle) | `GET /vehicles`, `/vehicles/counts`, `/vehicles/facets`, `/vehicles/:id`. Only `SOLD` vehicles are returned. |

Every other route returns **403**, including:
- purchase advance, shipping edits, and attaching or removing documents;
- the dashboard;
- users;
- dealers;
- audit logs;
- settings updates;
- file uploads.

Do not show buttons for them.

---

## 3. Purchases table: `GET /purchases`

Heiwa sees **every** purchase from every dealer.

### Query

| Param | Values |
| --- | --- |
| `page` | 1-based page number. Send it for a numbered table (the response then has `total`). Required for any `sort` other than `default`. |
| `limit` | 1–100, default 25 |
| `cursor` | Cursor paging instead of `page` (default sort only) |
| `sort` | `default` (newest first), `vehicle`, `dealer`, `stage`, `purchased`, `price`, `fulfilment`, `eta`, `fob` |
| `dir` | `asc` / `desc`. Defaults: `vehicle`, `dealer` and `fulfilment` sort `asc`; the others sort `desc`. A missing ETA sorts last ascending and first descending. |
| `view` | `ATTENTION`, `ON_TRACK`, `DELIVERED` (the tabs, see below) |
| `status` | One `PurchaseStatus` |
| `search` | Words separated by spaces; every word must match one of: purchase number, vessel, make, model, grade, stock ID, VIN/chassis, year, buyer name, dealer name, dealer code, dealer location, dealer region |
| `dealerId` | One or more dealer UUIDs, comma-separated |
| `from`, `to` | ISO date-times with offset on `purchasedAt` (`from` inclusive, `to` exclusive) |
| `invoiceNeeded` | `true` = still `PURCHASE_CONFIRMED` with no document yet |
| `hasInvoice` | `true` / `false`: has an `INVOICE_A_B` or `INVOICE_C` document |
| `model`, `region` | Comma-separated lists |
| `fulfilment` | `SELF_COLLECTION`, `AUTOHUB_DELIVERY` (comma-separated) |
| `buyer` | Buyer full names, comma-separated |
| `minYear`, `maxYear` | 1990–2100 |
| `minPrice`, `maxPrice` | Total Buy Price in NZD |

### Tabs (Heiwa's rules)

| `view` | Meaning for Heiwa |
| --- | --- |
| `ATTENTION` ("Needs attention") | Still at `PURCHASE_CONFIRMED`: waiting for Heiwa to pay and start export |
| `ON_TRACK` | Past step 1 and not yet delivered |
| `DELIVERED` | `READY_FOR_COLLECTION_DELIVERY` |

This differs from the admin rule, where "attention" means no update for 24 hours. The backend applies the Heiwa rule automatically from the role.

### Response

With `page`: `{ items: Purchase[], total, page, nextCursor: null }`. Without `page`: `{ items, nextCursor }`. Each item is the full `Purchase` object (§5).

---

## 4. Counts: `GET /purchases/counts`

Takes the same filters as the list, without `page`, `limit`, `cursor`, `sort` or `dir`.

```json
{
  "all": 12,
  "byStatus": { "PURCHASE_CONFIRMED": 3, "EXPORT_PREPARATION": 2, "VESSEL_BOOKED": 4 },
  "byView": { "ATTENTION": 3, "ON_TRACK": 8, "DELIVERED": 1 }
}
```

- `byStatus` ignores `status` and `view`, and leaves out statuses with no purchases. Treat a missing key as 0.
- `byView` and `all` apply every filter except `view`.
- Price limits are not applied to counts.

---

## 5. Purchase detail: `GET /purchases/:id`

404 "Purchase not found" when the id does not exist. A malformed id returns 400.

```ts
interface Purchase {
  id: string;
  purchaseNumber: string;              // e.g. "PUR-NZ-…"
  vehicleId: string;
  vehicle: {
    id: string; stockId: string; vinChassis: string;
    make: string; model: string; grade: string; year: number;
    odometerKm: number; odometerUnit: string;
    transmission: string | null; color: string; fuelType: string;
    driveType: string | null; engineCc: number | null;
    auctionGrade: string | null; interiorGrade: string | null; exteriorGrade: string | null;
    lotNo: string | null; modelCode: string | null; doors: number | null;
    firstRegistration: string | null; inspectionExpiry: string | null;
    vehicleHistory: string | null; auctionCondition: string | null; remarks: string | null;
    location: string; japanLocation: string;
    conditionReportUrl: string | null;
    knownDefects: string[];
    images: { id: string; url: string | null; status: 'PENDING_SCAN' | 'CLEAN' | 'INFECTED' | null }[];
    carCostJPY: number;                // Heiwa and staff only
  };
  dealerId: string;
  dealer: {                            // the purchasing dealer
    id: string;
    dealerCode: string;
    legalTradingName: string;
    address: string;
    location: string;
    region: string;
    complianceCentreId: 'AKL' | 'WLG' | 'NSN' | 'CHC' | null;
    primaryContactName: string;
    primaryContactEmail: string;
    primaryContactPhone: string;
  };
  purchasedByUserId: string;
  purchasedByUserName: string;
  purchasedAt: string;                 // ISO date-time
  priceSnapshot: LandedPriceBreakdown; // full breakdown for Heiwa (dealers get only the total)
  componentC: ComponentCBreakdown;
  fulfilment: 'SELF_COLLECTION' | 'AUTOHUB_DELIVERY';
  deliveryAddress: string;
  termsVersion: string;
  status: PurchaseStatus;
  statusHistory: {
    status: PurchaseStatus;
    label: string;
    completedAt: string | null;        // null = step not reached yet
    notes: string | null;
    updatedBy: string | null;
  }[];
  documents: {
    id: string;
    storedFileId: string;
    name: string;
    type: 'AUCTION_SHEET' | 'EXPORT_CERTIFICATE' | 'BILL_OF_LADING' | 'COMPLIANCE_CERTIFICATE'
        | 'INVOICE_A_B' | 'INVOICE_C' | 'OTHER';
    status: 'PENDING_SCAN' | 'CLEAN' | 'INFECTED';
    url: string | null;                // 5-minute signed link; null unless CLEAN
    uploadedAt: string;
    uploadedBy: string;
  }[];
  vesselName: string | null;
  voyageNumber: string | null;
  etaDate: string | null;              // null = "TBC"
}
```

### Pricing (Japan breakdown, frozen at purchase time)

```ts
interface LandedPriceBreakdown {
  carCostJPY: number;
  agentFeeJPY: number;
  japanLocation: string;
  locationChargeJPY: number;
  fobJPY: number;                // FOB in yen: the figure Heiwa pays against
  jpyPerNzd: number;             // 1 NZD = X JPY at purchase time
  fobNZD: number;
  declaredFreightNZD: number;
  customsValueNZD: number;
  customsRate: number;           // e.g. 0.15
  customsAmountNZD: number;
  componentBItems: { id: string; label: string; amountNZD: number }[];
  componentBItemsTotalNZD: number;
  componentANZD: number;
  componentBNZD: number;
  totalBuyPriceNZD: number;
  calculatedAt: string;
}

interface ComponentCBreakdown {
  fulfilment: 'SELF_COLLECTION' | 'AUTOHUB_DELIVERY';
  complianceCentreId?: 'AKL' | 'WLG' | 'NSN' | 'CHC';
  complianceCentreName?: string;
  dealerLocation: string;
  deliveryNZD: number | null;    // null = no rate loaded yet
  vehicleCharges: { id: string; label: string; amountNZD: number }[];
  totalNZD: number;
}
```

The snapshot never changes after the purchase. Later settings changes do not affect it.

### Tracking: the 6 steps

`statusHistory` always holds the steps in this order. Use `completedAt` to tick each one.

| # | `status` | `label` |
| --- | --- | --- |
| 1 | `PURCHASE_CONFIRMED` | Purchase Confirmed |
| 2 | `EXPORT_PREPARATION` | Payment & Export Preparation |
| 3 | `VESSEL_BOOKED` | Vessel Booked |
| 4 | `ARRIVED_NZ` | Arrived New Zealand |
| 5 | `AT_COMPLIANCE` | At Compliance |
| 6 | `READY_FOR_COLLECTION_DELIVERY` | Delivered |

`status` is the current step. Show the vessel block from `vesselName`, `voyageNumber` and `etaDate`; show "TBC" when `etaDate` is null.

AutoHub admins move purchases between steps. Heiwa only sees the result. Moving to step 2 needs an invoice or export document first, so in practice `ATTENTION` lists the purchases where Heiwa's paperwork is still pending.

### Not in the response for Heiwa

- The internal Autohub `memo` is never sent.
- Internal pricing settings (fee brackets, exchange rate config) and email config: Heiwa gets only the frozen snapshot above.

---

## 6. Documents

- Open documents with `documents[].url`, a 5-minute signed link. It is `null` while the file is `PENDING_SCAN` or when it is `INFECTED`.
- When a link has expired (the page stayed open), call `GET /files/:storedFileId/download-url`. It returns `{ url, expiresAt }`. It also returns:
  - 409 "The file is still being scanned for malware" while the scan runs;
  - 409 "The file is not available" when the file is infected;
  - 404 when Heiwa may not see the file.
- `GET /files/:id` returns metadata: `{ id, status, originalName, contentType, sizeBytes, sha256, createdAt }`.
- Heiwa sees only files attached to purchases. Vehicle photos come signed in `vehicle.images[].url`.

Suggested labels for `type`:

| `type` | Label |
| --- | --- |
| `AUCTION_SHEET` | Auction sheet |
| `EXPORT_CERTIFICATE` | Export certificate |
| `BILL_OF_LADING` | Bill of lading |
| `COMPLIANCE_CERTIFICATE` | Compliance certificate |
| `INVOICE_A_B` | Invoice (Nissan Japan / Heiwa) |
| `INVOICE_C` | Invoice (Component C) |
| `OTHER` | Other |

---

## 7. Header search: `GET /search?q=…&limit=6`

`limit` is 1–20 per group.

For Heiwa the response has **only** `purchases`. The keys `vehicles` and `dealers` are absent, not empty: hide those groups.

```json
{
  "terms": ["navara", "akl"],
  "purchases": [
    {
      "id": "uuid",
      "purchaseNumber": "PUR-NZ-…",
      "status": "VESSEL_BOOKED",
      "purchasedAt": "2026-12-10T02:15:00.000Z",
      "totalBuyPriceNZD": 23450,
      "vehicle": { "year": 2021, "make": "Nissan", "model": "Navara", "grade": "ST-X", "stockId": "…", "vinChassis": "…" },
      "dealer": { "dealerCode": "AKL-001", "legalTradingName": "…" }
    }
  ]
}
```

Link each hit to `/heiwa/purchases/{id}`.

---

## 8. Notifications

`GET /notifications?limit=&cursor=&unreadOnly=true&type=` returns `{ items, nextCursor, unreadCount }`. Each item has this shape:

```ts
{ id, type, title, description, targetRole: 'HEIWA_AUTO', dealerId: null, linkUrl, createdAt, unread, readAt }
```

Heiwa receives:

| `type` | When | `title` |
| --- | --- | --- |
| `PURCHASE_CONFIRMED` | A dealer buys a vehicle | `New export purchase: {purchaseNumber}` |
| `STATUS_UPDATED` | Admin moves a purchase to the next step | `{purchaseNumber} moved to {step label}` |
| `DOCUMENT_ADDED` | Admin attaches a document | `Document added to {purchaseNumber}` |

`linkUrl` is `/purchases/{id}`. In the Heiwa portal, map it to `/heiwa/purchases/{id}`.

Mark as read with `POST /notifications/:id/read` or `POST /notifications/read-all`.

**Email.** On every purchase, the outbox also emails Heiwa's Party B address, which is set by AutoHub in settings. The email asks Heiwa to pay Nissan Japan and prepare the export. The portal does not handle the email.

---

## 9. Out of scope

- No Nissan payment processing and no Heiwa export processing in the portal: no pay button, no export form, no status change by Heiwa.
- No access to Autohub admin functions or dealer admin functions.

---

## 10. Quick checklist

- [ ] Route `HEIWA_AUTO` to `/heiwa/purchases` after sign-in.
- [ ] Table: `GET /purchases?page=1&limit=25&view=ATTENTION`, tabs from `GET /purchases/counts` `byView`.
- [ ] Status filter counts from `byStatus` (missing key = 0).
- [ ] Detail page: vehicle, dealer card with contact, Japan pricing (`priceSnapshot`, `componentC`, `vehicle.carCostJPY`), 6-step timeline, vessel/ETA, documents.
- [ ] Documents: use `url`; refresh with `GET /files/:storedFileId/download-url` after 5 minutes.
- [ ] Header search shows only purchases.
- [ ] Notification links: `/purchases/{id}` → `/heiwa/purchases/{id}`.
- [ ] No edit, advance, upload or admin buttons anywhere.
