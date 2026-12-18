# Nissan dealer management (NFS / NNZ): frontend integration

How the frontend connects to the backend for the two Nissan roles. This is the backend as built on 16 Dec 2026. Where it differs from the original Nissan approver spec, the [differences](#12-differences-from-the-original-spec) section lists each change.

All paths start with `/api/v1`. Every route needs `Authorization: Bearer <accessToken>` (except `POST /dealers/register`).

---

## 1. Roles

| | Nissan Financial Services | Nissan New Zealand |
| --- | --- | --- |
| `UserRole` | `NISSAN_FINANCIAL_SERVICES` | `NISSAN_NZ` |
| Short code (UI, audit, emails) | `NFS` | `NNZ` |
| Portal | `nissan` (shared) | `nissan` (shared) |
| Home after sign-in | `/nissan/dealers` | `/nissan/dealers` |
| `dealerId` | always `null` | always `null` |

Work out the organisation from the role. The backend has no `nissanOrg` field.

```ts
const NISSAN_ORG_OF_ROLE = { NISSAN_FINANCIAL_SERVICES: 'NFS', NISSAN_NZ: 'NNZ' } as const;
```

**Who does what.** NFS and NNZ manage dealerships from start to finish: approval, return, rejection, editing details and the compliance centre, restricting (stopping purchases), suspension, and restricting single dealer users.

**AutoHub admins can only read dealerships.** On the admin dealer page, remove these buttons:
- Approve
- Return
- Reject
- Edit
- Suspend
- Restrict

The page shows the NFS and NNZ approval stamps read-only. READONLY_AUDITOR also reads only.

---

## 2. Accounts and sign-in

- **Creating an account.** An AutoHub admin creates it with `POST /users`:
  ```json
  { "email": "olivia@nissan-fs.example", "fullName": "Olivia Grant", "role": "NISSAN_FINANCIAL_SERVICES" }
  ```
  Do not send a `dealerId`; the backend rejects it for these roles. The user starts as `PENDING_ACTIVATION`.
- **Activation.** The user goes through the existing flow: `POST /auth/password/forgot`, then `/auth/password/verify-code`, then `/auth/password/reset`.
- **Sign-in.** The same as every other role: `POST /auth/login`, then `POST /auth/login/verify` with the emailed code.
- **`GET /users/me`** returns `role` as one of the two Nissan roles, with `purchasing: null`.

---

## 3. Frontend wiring checklist

| File | Change |
| --- | --- |
| `src/constants/delta.ts` | Add `"NISSAN_FINANCIAL_SERVICES"` and `"NISSAN_NZ"` to the roles. `proxy.ts` throws on unknown roles. |
| `src/constants/navigation.ts` | `PORTAL_HOME.nissan = "/nissan/dealers"`, `ROUTES.nissan.*`, `NISSAN_NAV`, `ROLE_HOME`, `PORTAL_ROLES.nissan = ["NISSAN_FINANCIAL_SERVICES", "NISSAN_NZ"]`, `ROLE_PORTAL` |
| `src/lib/api/schema.ts` | Both roles in `ActorRoleSchema`. Add the new permissions (§9) and remove `dealers:purchasing-control`. |
| `src/app/(main)/(nissan)/layout.tsx` | Portal guard: if the role is not in `PORTAL_ROLES.nissan`, redirect to `ROLE_HOME[role]` |
| Admin users page `roles.ts` | Both roles in `INVITABLE_ROLES` and `MATRIX_ROLES` |
| Audit constants, profile, settings labels | "Nissan Financial Services" and "Nissan New Zealand" |
| Admin dealer page | Make it read-only (see §1) |
| Dealer `BuyAction` | Handle `USER_RESTRICTED` and show approval progress (§4.3) |
| API types | Re-run `scripts/gen-api-schemas.mjs` against the new OpenAPI spec |

Navigation (`NISSAN_NAV`):

| id | Label | href |
| --- | --- | --- |
| `dealers` | Dealer Requests | `/nissan/dealers` |
| `dealer-lists` | Dealer Lists | `/nissan/dealer-lists` |
| `history` | Audit Log | `/nissan/history` |

A dealer's link depends on its status:
- **APPROVED, SUSPENDED or REJECTED:** `/nissan/dealer-lists/{id}`.
- **Any other status:** `/nissan/dealers/{id}`.

Notification `linkUrl`s already follow this rule.

---

## 4. Dealer response (`DealerSchema`): breaking changes

`nissanApprovals` has been **removed**, and `purchasingStop` has a **new shape**. `suspension` is new.

```ts
type NissanOrg = 'NFS' | 'NNZ';

interface OrgApproval {
  at: string;               // ISO date-time
  byUserId: string | null;  // null for a legacy approval
  byName: string;
  legacy: boolean;          // true: approved before both organisations had to approve
}

interface NissanAction {
  at: string;
  byName: string;
  org: NissanOrg | null;    // null only on records from before the organisation was stored
  reason: string | null;
}

interface Dealer {
  id: string;
  dealerCode: string;
  legalTradingName: string;
  nzbn: string | null;
  address: string;
  location: string;
  region: string;
  complianceCentreId: 'AKL' | 'WLG' | 'NSN' | 'CHC' | null;
  cvsOption: 'AUTOHUB_MANAGED' | 'OWN_ACCOUNT' | null;
  status: 'PENDING_APPROVAL' | 'RETURNED_FOR_INFO' | 'APPROVED' | 'SUSPENDED' | 'REJECTED';
  primaryContactName: string;
  primaryContactEmail: string;
  primaryContactPhone: string;
  termsAcceptedVersion: string;
  termsAcceptedAt: string | null;
  emailVerified: boolean;
  returnReason: string | null;   // also the rejection reason
  returnedAt: string | null;
  approvedAt: string | null;     // when the second approval made it APPROVED
  approvedBy: string | null;

  approvals: {
    NFS: OrgApproval | null;
    NNZ: OrgApproval | null;
    complete: boolean;           // both have approved
    waitingOn: NissanOrg[];      // only while PENDING_APPROVAL, otherwise []
  };
  purchasingStop: NissanAction | null;  // "Restricted": still APPROVED, but cannot buy
  suspension: NissanAction | null;      // status SUSPENDED: no sign-in

  purchasing: { allowed: boolean; blockedReason: PurchasingBlockedReason | null };
  createdAt: string;
  updatedAt: string;
}

// List rows (GET /dealers) also carry purchaseCount: number.
```

### 4.1 "Restricted" is not a status

A restricted dealer has `status: 'APPROVED'` and `purchasingStop !== null`. In the UI, show it as "Approved (restricted)".

### 4.2 Legacy approvals

Dealers approved before dual approval have no NFS or NNZ stamps in the database. The API shows them as approved by both, with `legacy: true`. The stamp then holds that original approval's time and approver, or the name `"Approved before dual approval"`. Suggested UI: "Approved (before dual approval)".

### 4.3 `purchasing.blockedReason`

The first reason that applies is returned, in this order:

| Reason | Meaning | Suggested dealer message |
| --- | --- | --- |
| `PENDING_APPROVAL` | Awaiting approval | Use `approvals.waitingOn`: "NFS has approved. Waiting for NNZ." |
| `RETURNED_FOR_INFO` | Returned for more information | "Update and resubmit your application." |
| `REJECTED` | Rejected | |
| `SUSPENDED` | Suspended by Nissan | |
| `PURCHASING_STOPPED` | Dealership restricted | Show `purchasingStop.reason` (dealers do see the reason) |
| `NO_COMPLIANCE_CENTRE` | No compliance centre assigned | |
| `USER_RESTRICTED` | **New.** This one user is restricted | "Nissan has restricted your account from purchasing." |

`USER_RESTRICTED` appears only in the dealer user's own views: `GET /dealers/me`, `GET /users/me`, and the sign-in session body. Dealer lists and `GET /dealers/:id` show the dealership-level reason only.

---

## 5. Dealer detail page: which action to show

| Dealer state | Nissan footer action |
| --- | --- |
| `PENDING_APPROVAL`, this organisation's stamp is `null` | **Approve for {NFS / NNZ}**. Below it: "{other org} must also approve" or, if the other org has already approved, "Your approval completes it". Also **Return** and **Reject**. |
| `PENDING_APPROVAL`, this organisation has approved | "You approved for {org}. Waiting for {other org}." Also **Return** and **Reject**. |
| `RETURNED_FOR_INFO` | Information only (waiting for the dealer to resubmit). **Reject** is allowed. |
| `APPROVED`, `purchasingStop === null` | **Restrict dealership** (reason required), **Suspend** (reason required), **Edit** |
| `APPROVED`, `purchasingStop !== null` | **Lift restriction** (optional note), **Suspend**, **Edit** |
| `SUSPENDED` | **Reinstate** (optional note), **Edit** |
| `REJECTED` | Information only |

Work out "this organisation's stamp" like this:

```ts
const org = NISSAN_ORG_OF_ROLE[user.role];
const mine = dealer.approvals[org];
```

- **Show the Approve for NFS button only to `NISSAN_FINANCIAL_SERVICES`.** It calls `/approve/nfs`.
- **Show the Approve for NNZ button only to `NISSAN_NZ`.** It calls `/approve/nnz`.

The page also has:
- **Approval status panel:** the `approvals.NFS` and `approvals.NNZ` stamps (who and when).
- **Users panel** (§7): one row per user, with a Restrict or Lift action. Restrictions on emails no longer in the team are listed separately.

---

## 6. Endpoints

### 6.1 Lists and counts

#### `GET /dealers`
Roles: admin, auditor, NFS, NNZ.

| Query | Values | Notes |
| --- | --- | --- |
| `section` | `requests` \| `lists` | `requests` = PENDING_APPROVAL + RETURNED_FOR_INFO. `lists` = APPROVED + SUSPENDED + REJECTED. |
| `tab` | `PENDING` \| `RETURNED` \| `APPROVED` \| `RESTRICTED` \| `SUSPENDED` \| `REJECTED` | `APPROVED` includes suspended and restricted dealers. `RESTRICTED` = APPROVED with purchases stopped (same as `restricted=true`); `SUSPENDED` = status SUSPENDED. Their counts: `restricted` and `byStatus.SUSPENDED` in `/dealers/counts` (not in `byTab`). |
| `status` | any `DealerStatus` | |
| `approval` | `awaiting-me` \| `approved-by-me` | **Nissan only**; other roles get `400`. `awaiting-me` = PENDING_APPROVAL and not yet approved by your organisation. |
| `restricted` | `true` \| `false` | `true` = APPROVED and purchases stopped |
| `search` | text | Name, code, NZBN, location, region, contact |
| `complianceCentreId`, `from`, `to` | | as before |
| `page`, `limit` | | Numbered pages (`page`) return `total`; `limit` ≤ 100 |

All filters combine, so a dealer must match every one given. Examples:
- Dealer Requests: `?section=requests&page=1&limit=20`
- "Awaiting me": `?section=requests&approval=awaiting-me&page=1`
- Dealer Lists, approved tab: `?section=lists&tab=APPROVED&page=1`. Use `&restricted=true` for restricted dealers only.
- Dealer Lists, rejected tab: `?section=lists&status=REJECTED&page=1`

Response: `{ items: DealerListItem[], total, page, nextCursor: null }`

#### `GET /dealers/counts?search=&from=&to=`

```json
{
  "byTab": { "PENDING": 3, "RETURNED": 1, "APPROVED": 40, "REJECTED": 2 },
  "byStatus": { "PENDING_APPROVAL": 3, "RETURNED_FOR_INFO": 1, "APPROVED": 38, "SUSPENDED": 2, "REJECTED": 2 },
  "bySection": { "requests": 4, "lists": 42 },
  "restricted": 1,
  "awaitingMe": 2,
  "awaitingReview": 3,
  "setupIssues": 0
}
```

`awaitingMe` is `null` for roles other than NFS and NNZ.

#### `GET /dealers/:id`
Returns a `Dealer`, or `404`.

### 6.2 Approval

| Method and path | Role | Body |
| --- | --- | --- |
| `POST /dealers/:id/approve/nfs` | `NISSAN_FINANCIAL_SERVICES` only | Optional: `{ "complianceCentreId": "AKL" }` |
| `POST /dealers/:id/approve/nnz` | `NISSAN_NZ` only | Optional: as above |

- **Response:** `200` with a `Dealer`. `approvals.complete === true` means this approval completed it, so the dealer is now `APPROVED` and has been emailed.
- **Double clicks:** send an `Idempotency-Key: <uuid>` header to make double clicks safe.
- **Concurrency:** both organisations can approve at the same moment. The backend locks the row, so exactly one request completes the approval.

| Error | When |
| --- | --- |
| `403` "Only Nissan Financial Services staff can give this approval." | Any other role on `/approve/nfs`, NNZ included |
| `403` "Only Nissan New Zealand staff can give this approval." | Any other role on `/approve/nnz` |
| `404` "Dealer not found" | |
| `409` "This dealer is not awaiting approval." | Status is not `PENDING_APPROVAL` |
| `409` "Nissan Financial Services has already approved this dealer." | Or the same message for Nissan New Zealand |

`POST /dealers/:id/approve` (the single route) **has been removed**.

### 6.3 Return and reject (NFS or NNZ)

| Method and path | Body | Allowed when | Errors |
| --- | --- | --- | --- |
| `POST /dealers/:id/return` | `{ "reason": "…" }` (1–500 characters) | `PENDING_APPROVAL` | `409` "This dealer is not awaiting approval." |
| `POST /dealers/:id/reject` | `{ "reason": "…" }` | `PENDING_APPROVAL` or `RETURNED_FOR_INFO` | `409` |

Return clears **both** NFS and NNZ approvals. Once the dealer resubmits, both organisations must approve again.

### 6.4 Restrict and lift the dealership (NFS or NNZ)

| Method and path | Body | Response | Errors |
| --- | --- | --- | --- |
| `POST /dealers/:id/stop-purchasing` | `{ "reason": "…" }` (**required**, 1–500) | `200` Dealer | `409` "Only an approved dealer can be restricted." · `409` "This dealer is already restricted." |
| `POST /dealers/:id/resume-purchasing` | Optional: `{ "note": "…" }` (≤ 500) | `200` Dealer | `409` "This dealer is not restricted." |

Lifting the dealership restriction does **not** lift restrictions on individual users.

### 6.5 Suspend and reinstate (NFS or NNZ)

| Method and path | Body | Response | Errors |
| --- | --- | --- | --- |
| `POST /dealers/:id/suspend` | `{ "reason": "…" }` (required) | `200` Dealer (`status: SUSPENDED`, `suspension` set) | `409` "Only an approved dealer can be suspended." |
| `POST /dealers/:id/reinstate` | Optional: `{ "note": "…" }` | `200` Dealer (`status: APPROVED`) | `409` "This dealer is not suspended." |

Suspension signs every user of that dealership out at once, and they cannot sign in until the dealership is reinstated. When one of them tries to sign in with the correct password, `POST /auth/login` answers `403 "Your dealership has been suspended. Please contact Nissan or AutoHub to have it reinstated."` instead of the generic `401`. If the dealership was also restricted, the restriction is still in place after reinstatement.

### 6.6 Edit (NFS or NNZ)

`PATCH /dealers/:id` takes any of these fields:

```json
{
  "address": "…",
  "location": "…",
  "region": "…",
  "complianceCentreId": "AKL",
  "cvsOption": "OWN_ACCOUNT",
  "primaryContactName": "…",
  "primaryContactEmail": "…",
  "primaryContactPhone": "…"
}
```

- Send at least one field.
- `status` is **not accepted**; use suspend or reinstate.
- `409` for a REJECTED dealer.
- AutoHub admin gets `403`.

---

## 7. Dealer users and user restrictions

### `GET /dealers/:id/users`
Roles: admin, auditor, NFS, NNZ.

```json
{
  "items": [
    {
      "id": "…",
      "fullName": "Sam Lee",
      "email": "sam@dealer.nz",
      "status": "ACTIVE",
      "restriction": null
    },
    {
      "id": "…",
      "fullName": "Ana Roa",
      "email": "ana@dealer.nz",
      "status": "ACTIVE",
      "restriction": {
        "email": "ana@dealer.nz",
        "userName": "Ana Roa",
        "at": "2026-12-16T03:00:00.000Z",
        "byName": "Olivia Grant",
        "org": "NFS",
        "reason": "Left the company"
      }
    }
  ],
  "orphanedRestrictions": [
    { "email": "old@dealer.nz", "userName": "Old User", "at": "…", "byName": "…", "org": "NNZ", "reason": "…" }
  ]
}
```

`orphanedRestrictions` are restrictions on emails that are no longer in the team. They stay in force: if the same email is invited again, that person is still restricted.

### `POST /dealers/:id/users/restrictions` (NFS or NNZ)

```json
{ "email": "ana@dealer.nz", "reason": "Left the company" }
```

Returns `201` with the Restriction (the same shape as above).

| Error | When |
| --- | --- |
| `404` "That user does not belong to this dealership." | |
| `409` "{name} is already restricted." | |
| `422` "A rejected dealer's users cannot be restricted." | |

### `POST /dealers/:id/users/restrictions/:email/lift` (NFS or NNZ)

- Optional body: `{ "note": "…" }`.
- Returns `204`, or `404` "That user is not restricted.".
- **URL-encode the email:** `encodeURIComponent(email)`.

---

## 8. Approval trail (`/nissan/history`)

### `GET /audit-logs/approval-trail`
Roles: admin, auditor, NFS, NNZ.

| Query | Values |
| --- | --- |
| `filter` | `ALL` (default) \| `APPROVALS` \| `STOPS` \| `APPLICATION` |
| `q` | Dealer name or code, or the name or email of the person who acted |
| `dealerId` | uuid: the trail of one dealer (useful on the detail page) |
| `page`, `limit` | Numbered pages with `total` |

What each filter includes:
- `APPROVALS`: approval given, dealer approved.
- `STOPS`: restricted, lifted, suspended, reinstated, user restricted, user restriction lifted.
- `APPLICATION`: submitted, resubmitted, returned, rejected, details updated.

Response:

```json
{
  "items": [
    {
      "id": "…",
      "occurredAt": "2026-12-16T03:00:00.000Z",
      "dealerId": "…",
      "dealerName": "Hawke's Bay Nissan Ltd",
      "action": "dealers.purchasing_stopped",
      "event": "Dealer restricted",
      "actorName": "Rawiri Tane",
      "actorEmail": "rawiri@nissan-nz.example",
      "actorRole": "NISSAN_NZ",
      "org": "NNZ",
      "details": "Overdue invoice"
    }
  ],
  "total": 1,
  "page": 1,
  "nextCursor": null
}
```

The `action` values and their `event` labels:

| `action` | `event` |
| --- | --- |
| `dealers.registered` | Application submitted |
| `dealers.resubmitted` | Application resubmitted |
| `dealers.returned` | Returned for information |
| `dealers.rejected` | Application rejected |
| `dealers.updated` | Details updated |
| `dealers.approval_recorded` | Approval given |
| `dealers.approved` | Dealer approved |
| `dealers.purchasing_stopped` | Dealer restricted |
| `dealers.purchasing_resumed` | Dealer restriction lifted |
| `dealers.suspended` | Dealer suspended |
| `dealers.reinstated` | Dealer reinstated |
| `dealers.user_restricted` | User restricted |
| `dealers.user_restriction_lifted` | User restriction lifted |

### `GET /audit-logs/approval-trail/export`

- Takes the same filters, without `page`, plus `limit` (up to 10,000; default 5,000).
- Returns `text/csv` with a UTF-8 BOM, as a file download (`approval_trail_YYYY-MM-DD.csv`).
- Columns: `Date and time` (NZ time), `Dealer`, `Event`, `By`, `Organisation`, `Email`, `Details`.

The full audit log (`GET /audit-logs`) stays AutoHub-only; Nissan users get `403`.

---

## 9. Permissions

| Permission | AUTOHUB_ADMIN | READONLY_AUDITOR | NFS | NNZ |
| --- | --- | --- | --- | --- |
| `dealers:read` | ✔ | ✔ | ✔ | ✔ |
| `dealer-applications:review` (return, reject) | | | ✔ | ✔ |
| `dealers:approve-nfs` | | | ✔ | |
| `dealers:approve-nnz` | | | | ✔ |
| `dealers:manage` (edit, suspend, reinstate) | | | ✔ | ✔ |
| `dealers:restrict` (dealership and user restriction) | | | ✔ | ✔ |
| `audit:read` (full log) | ✔ | ✔ | | |
| `audit:read-approvals` (approval trail) | ✔ | ✔ | ✔ | ✔ |
| `reports:export` | ✔ | ✔ | ✔ | ✔ |
| `settings:read` | ✔ | ✔ | ✔ | ✔ |

Changes from before:
- `dealers:purchasing-control` has been **removed** and replaced by `dealers:restrict`.
- AutoHub admin **no longer** has `dealers:manage`.

Nissan roles cannot see vehicles, pricing, purchases, platform users, or the full audit log.

---

## 10. Errors

Every error has the same body:

```json
{ "statusCode": 409, "error": "Conflict", "message": "This dealer is not awaiting approval.", "requestId": "…" }
```

- **Wrong role on a Nissan route:** `403` "Only Nissan Financial Services or Nissan New Zealand staff can do this." The backend also writes an audit row with outcome `DENIED`.
- **Validation errors** (for example a missing reason) are `400`. `message` contains "Give a reason. It is kept in the audit trail."

Show `message` to the user as it is; it is written for people.

---

## 11. Notifications and emails

New `NotificationType` values:
- `DEALER_APPROVAL_PROGRESS`
- `DEALER_SUSPENDED`
- `DEALER_REINSTATED`
- `DEALER_USER_RESTRICTED`
- `DEALER_USER_RESTRICTION_LIFTED`

A notification can now be for one user only, so a user's restriction appears in that user's feed and no one else's. `GET /notifications` already filters this for you.

| Event | Email to | Notification to | `type` |
| --- | --- | --- | --- |
| Registered or resubmitted | NFS and NNZ approval inboxes (Settings → email) | AutoHub, NFS, NNZ | `DEALER_APPLICATION` |
| One organisation approved | | The other organisation | `DEALER_APPROVAL_PROGRESS` |
| Both approved | Dealer contact | Dealer, AutoHub, NFS, NNZ | `DEALER_APPROVED` |
| Returned | Dealer contact | Dealer | `DEALER_RETURNED` |
| Rejected | Dealer contact | Dealer | `DEALER_REJECTED` |
| Dealership restricted | Dealer contact (with the reason) | Dealer, AutoHub, NFS, NNZ | `DEALER_PURCHASING_STOPPED` |
| Dealership restriction lifted | Dealer contact | Dealer, AutoHub | `DEALER_PURCHASING_RESUMED` |
| Suspended | Dealer contact (with the reason) | Dealer, AutoHub, NFS, NNZ | `DEALER_SUSPENDED` |
| Reinstated | Dealer contact | Dealer, AutoHub, NFS, NNZ | `DEALER_REINSTATED` |
| User restricted | That user | That user, AutoHub | `DEALER_USER_RESTRICTED` |
| User restriction lifted | That user (if they still have an account) | That user, AutoHub | `DEALER_USER_RESTRICTION_LIFTED` |

---

## 12. Differences from the original spec

| Topic | Spec said | Built |
| --- | --- | --- |
| Return and reject | AutoHub only | **NFS and NNZ.** AutoHub only reads. |
| Edit details and compliance centre | AutoHub (`PATCH`) | **NFS and NNZ** (`PATCH /dealers/:id`) |
| Suspension | Not covered | **NFS and NNZ**: `POST /suspend` and `POST /reinstate` |
| Reason on a dealership restriction | Hidden from dealers | **Shown to dealers** (in the email and the portal) |
| Nissan lists | requests = PENDING; lists = APPROVED + REJECTED | requests = **PENDING + RETURNED**; lists = **APPROVED + SUSPENDED + REJECTED** |
| Legacy approved dealers | Backfill, or treat as legacy | Treated as **legacy in the API** (`legacy: true`), with no backfill |
| Approval permission | `dealers:approve` plus a role check | `dealers:approve-nfs` and `dealers:approve-nnz` |
| Approve response | Dealer plus a top-level `complete` | Dealer. Use `approvals.complete`. |
| Lift a user restriction | `DELETE …/restrictions/{email}` | `POST …/restrictions/{email}/lift` |
| `approvals.NFS.byUserId` | `string` | `string \| null` (null for legacy) |
| Paging | `page`, `pageSize` | `page`, `limit` |
| Missing reason | `422` | `400` (the usual validation error) |
