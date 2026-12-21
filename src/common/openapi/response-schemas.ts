// Response schemas for the OpenAPI document (/docs). The API's response types are TypeScript
// interfaces, which do not exist at runtime; these Zod schemas describe the same JSON and are
// checked against those interfaces at compile time (`schemaMatches` below), so a change to a
// response interface that is not made here too fails `npm run typecheck`.
import { z } from 'zod';
import type { ErrorResponseBody } from '../http/all-exceptions.filter.js';
import {
  ComplianceCentreId,
  NotificationType,
  CvsOption,
  DealerStatus,
  FileStatus,
  FulfilmentMethod,
  PurchaseDocumentType,
  PurchaseStatus,
  UserRole,
  UserStatus,
  VehicleImportBatchStatus,
  VehicleImportIssueOutcome,
  VehicleImportIssueScope,
  VehicleImportSource,
  VehicleStatus,
} from '../../generated/prisma/enums.js';
import type { CommitResponse, ExtractResponse } from '../../modules/vehicle-import/csv/csv-import.response.js';
import { IMPORT_FIELD_KEYS } from '../../modules/vehicle-import/csv/import-fields.js';
import type {
  DealerListItemResponse,
  DealerResponse,
  DealerUserRestrictionResponse,
  DealerUsersResponse,
} from '../../modules/dealers/dealer.response.js';
import type {
  ComponentCBreakdown,
  LandedPriceBreakdown,
} from '../../modules/pricing/pricing.types.js';
import type { PurchaseResponse } from '../../modules/purchases/purchase.response.js';
import type { GlobalSearchResponse } from '../../modules/search/search.response.js';
import type {
  CurrentUserResponse,
  UserDetailResponse,
  UserResponse,
  UserRoleCountsResponse,
} from '../../modules/users/user.response.js';
import type { PhotoUploadLogResponse } from '../../modules/vehicles/vehicle-upload-logs.service.js';
import type { VehicleResponse } from '../../modules/vehicles/vehicle.response.js';
import type {
  AuthenticatedSession,
  LoginCodeResent,
  LoginResult,
} from '../../modules/auth/auth.service.js';
import type { FileResponse } from '../../modules/files/files.service.js';
import type {
  CompleteUploadItem,
  UploadUrlResponse,
} from '../../modules/files/direct-upload.service.js';
import { NFS_VEHICLE_CSV_COLUMNS } from '../../modules/vehicle-import/nfs-vehicle-csv.js';
import type {
  CheckVehicleFileResponse,
  ImportBatchDetailResponse,
  ImportBatchResponse,
  RunImportResponse,
} from '../../modules/vehicle-import/vehicle-import.response.js';
import type { NotificationResponse } from '../../modules/notifications/notification.response.js';
import type {
  MarkAllNotificationsReadResponse,
  MarkNotificationReadResponse,
  NotificationPageResponse,
} from '../../modules/notifications/notifications.service.js';
import type {
  AdminSettingsResponse,
  DealerSettingsResponse,
  PublicSettingsResponse,
} from '../../modules/settings/settings.response.js';
import type { SignedUrl } from '../../modules/storage/blob-storage.service.js';
import type { AuditLogResponse } from '../../modules/audit/audit.service.js';
import type { ApprovalTrailItemResponse } from '../../modules/audit/approval-trail.service.js';
import { AUDIT_CATEGORIES } from '../../modules/audit/audit-categories.js';
import type { DashboardSummaryResponse } from '../../modules/dashboard/dashboard.calculator.js';
import type {
  PhotoMatchResponse,
  QueueEntryResponse,
  SubmitPhotosResponse,
} from '../../modules/vehicles/vehicle-photos.response.js';

// --- compile-time check ---------------------------------------------------------

/** The JSON a value becomes: Dates are ISO strings, readonly is dropped. */
type Jsonified<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Jsonified<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: Jsonified<T[K]> }
      : T;

/** Each side assignable to the other: no field missing, extra or of another type on either side. */
type Matches<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

function schemaMatches<T>() {
  return <S extends z.ZodType>(
    schema: S &
      (Matches<z.output<S>, Jsonified<T>> extends true ? unknown : never),
  ): S => schema;
}

// --- building blocks ------------------------------------------------------------

const dateTime = z.iso.datetime({ offset: true });
const money = z.number();
const uuid = z.uuid();

export const errorResponseSchema = schemaMatches<ErrorResponseBody>()(
  z.object({
    statusCode: z.number().int(),
    error: z.string(),
    message: z.union([z.string(), z.array(z.string())]),
    requestId: z.string().nullable(),
    /** 422 from a vehicle list commit: the rows that failed and why. */
    rows: z
      .array(
        z.object({
          line: z.number().int(),
          errors: z.array(z.object({ field: z.string().nullable(), message: z.string() })),
        }),
      )
      .optional(),
  }),
);

const componentBItem = z.object({
  id: z.string(),
  label: z.string(),
  amountNZD: money,
});
const chargeLine = z.object({
  id: z.string(),
  label: z.string(),
  amountNZD: money,
});

const landedPrice = schemaMatches<LandedPriceBreakdown>()(
  z.object({
    carCostJPY: z.number(),
    agentFeeJPY: z.number(),
    japanLocation: z.string().nullable(),
    locationChargeJPY: z.number(),
    fobJPY: z.number(),
    jpyPerNzd: z.number(),
    fobNZD: money,
    declaredFreightNZD: money,
    customsValueNZD: money,
    customsRate: z.number(),
    customsAmountNZD: money,
    componentBItems: z.array(componentBItem),
    componentBItemsTotalNZD: money,
    componentANZD: money,
    componentBNZD: money,
    totalBuyPriceNZD: money,
    calculatedAt: z.string(),
  }),
);

const componentC = schemaMatches<ComponentCBreakdown>()(
  z.object({
    fulfilment: z.enum(FulfilmentMethod),
    complianceCentreId: z.enum(ComplianceCentreId).optional(),
    complianceCentreName: z.string().optional(),
    dealerLocation: z.string(),
    deliveryNZD: money.nullable(),
    vehicleCharges: z.array(chargeLine),
    totalNZD: money,
  }),
);

/** A cursor page, or a numbered page (`page` given) with `total`. */
export function pageOf<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
    total: z.number().int().optional(),
    page: z.number().int().optional(),
  });
}

// --- vehicles ---------------------------------------------------------------------

const vehicleImage = z.object({
  id: uuid,
  sortOrder: z.number().int(),
  storedFileId: uuid.nullable(),
  status: z.enum(FileStatus).nullable(),
  url: z.string().nullable(),
});

const vehicleDocument = z.object({
  id: uuid,
  name: z.string(),
  type: z.string(),
  storedFileId: uuid.nullable(),
  status: z.enum(FileStatus).nullable(),
  url: z.string().nullable(),
  size: z.string().nullable(),
  uploadedAt: dateTime,
});

/**
 * Dealers get the base fields; AutoHub admins, auditors and Heiwa Auto also get the internal
 * pricing and NFS Japan fields (marked optional here); only AutoHub staff get `memo`, `importFlag`
 * and `importBatchId`.
 */
export const vehicleResponseSchema = schemaMatches<VehicleResponse>()(
  z
    .object({
      id: uuid,
      stockId: z.string(),
      vinChassis: z.string(),
      make: z.string(),
      model: z.string(),
      grade: z.string(),
      year: z.number().int(),
      odometerKm: z.number().int(),
      odometerUnit: z.string(),
      transmission: z.string().nullable(),
      color: z.string(),
      fuelType: z.string(),
      driveType: z.string().nullable(),
      engineCc: z.number().int().nullable(),
      fuelEconomy: z.string().nullable(),
      bodyType: z.string().nullable(),
      auctionGrade: z.string().nullable(),
      interiorGrade: z.string().nullable(),
      exteriorGrade: z.string().nullable(),
      lotNo: z.string().nullable(),
      modelCode: z.string().nullable(),
      doors: z.number().int().nullable(),
      meter: z.string().nullable(),
      firstRegistration: z.string().nullable(),
      inspectionExpiry: z.string().nullable(),
      welfareVehicle: z.string().nullable(),
      vehicleHistory: z.string().nullable(),
      auctionCondition: z.string().nullable(),
      remarks: z.string().nullable(),
      overallCondition: z.string().nullable(),
      conditionSummary: z.string().nullable(),
      inspectionDate: dateTime.nullable(),
      conditionReportUrl: z.string().nullable(),
      location: z.string(),
      japanLocation: z.string().nullable(),
      knownDefects: z.array(z.string()),
      images: z.array(vehicleImage),
      supportingDocuments: z.array(vehicleDocument),
      vehicleCharges: z.array(chargeLine),
      totalBuyPriceNZD: money,
      componentCPreview: z
        .object({ selfCollection: componentC, autohubDelivery: componentC })
        .nullable(),
      status: z.enum(VehicleStatus),
      publishedAt: dateTime.nullable(),
      listingExpiresAt: dateTime.nullable(),
      soldAt: dateTime.nullable(),
      purchaseId: uuid.nullable(),
      createdAt: dateTime,
      updatedAt: dateTime,
    })
    .extend({
      carCostJPY: z.number().int().optional(),
      stockReference: z.string().nullable().optional(),
      yardLocation: z.string().nullable().optional(),
      nfsReference: z.string().nullable().optional(),
      priceBreakdown: landedPrice.optional(),
      withdrawal: z
        .object({
          automatic: z.boolean(),
          reason: z.string(),
          at: dateTime.nullable(),
          by: z.string().nullable(),
        })
        .nullable()
        .optional(),
      soldToDealerId: uuid.nullable().optional(),
      memo: z.string().nullable().optional(),
      importFlag: z.string().nullable().optional(),
      importBatchId: uuid.nullable().optional(),
    }),
);

export const batchVehiclesResponseSchema = z.object({
  items: z.array(vehicleResponseSchema),
  summary: z.object({
    created: z.number().int(),
    updated: z.number().int(),
    autoMatchedVehicles: z.number().int(),
    autoMatchedPhotos: z.number().int(),
  }),
});

const vehicleStatusCounts = z.object({
  DRAFT: z.number().int(),
  AVAILABLE: z.number().int(),
  SOLD: z.number().int(),
  WITHDRAWN: z.number().int(),
});

export const vehicleCountsResponseSchema = z.object({
  all: z.number().int(),
  /** Shown status: live AVAILABLE; AVAILABLE with an ended listing counts as WITHDRAWN. */
  byStatus: vehicleStatusCounts,
  missingImages: z.number().int(),
});

const facet = z.array(z.object({ value: z.string(), count: z.number().int() }));
export const vehicleFacetsResponseSchema = z.object({
  model: facet,
  make: facet,
  fuelType: facet,
  transmission: facet,
  driveType: facet,
  auctionGrade: facet,
  vehicleHistory: facet,
  color: facet,
  japanLocation: facet,
});

export const photoUploadLogResponseSchema =
  schemaMatches<PhotoUploadLogResponse>()(
    z.object({
      id: uuid,
      startedAt: dateTime,
      completedAt: dateTime,
      uploadedBy: z.string(),
      uploadedByEmail: z.string(),
      summary: z.object({
        zips: z.number().int(),
        photosUploaded: z.number().int(),
        attached: z.number().int(),
        waiting: z.number().int(),
        noNew: z.number().int(),
        empty: z.number().int(),
      }),
      items: z.array(
        z.object({
          fileName: z.string(),
          chassis: z.string(),
          result: z.enum(['ATTACHED', 'WAITING', 'NO_NEW', 'EMPTY']),
          photos: z.number().int(),
          added: z.number().int(),
          ignored: z.number().int(),
          vehicleId: uuid.nullable(),
          stockId: z.string().nullable(),
          vehicleLabel: z.string().nullable(),
          reason: z.string().nullable(),
          uploadedAt: dateTime.nullable(),
          images: z.array(
            z.object({
              name: z.string(),
              storedFileId: uuid.nullable(),
              existing: z.boolean(),
              status: z.string().nullable(),
              url: z.string().nullable(),
            }),
          ),
        }),
      ),
    }),
  );

// --- purchases --------------------------------------------------------------------

export const purchaseResponseSchema = schemaMatches<PurchaseResponse>()(
  z.object({
    id: uuid,
    purchaseNumber: z.string(),
    vehicleId: uuid,
    vehicle: z.object({
      id: uuid,
      stockId: z.string(),
      vinChassis: z.string(),
      make: z.string(),
      model: z.string(),
      grade: z.string(),
      year: z.number().int(),
      odometerKm: z.number().int(),
      odometerUnit: z.string(),
      transmission: z.string().nullable(),
      color: z.string(),
      fuelType: z.string(),
      driveType: z.string().nullable(),
      engineCc: z.number().int().nullable(),
      auctionGrade: z.string().nullable(),
      interiorGrade: z.string().nullable(),
      exteriorGrade: z.string().nullable(),
      lotNo: z.string().nullable(),
      modelCode: z.string().nullable(),
      doors: z.number().int().nullable(),
      firstRegistration: z.string().nullable(),
      inspectionExpiry: z.string().nullable(),
      vehicleHistory: z.string().nullable(),
      auctionCondition: z.string().nullable(),
      remarks: z.string().nullable(),
      location: z.string(),
      japanLocation: z.string().nullable(),
      conditionReportUrl: z.string().nullable(),
      knownDefects: z.array(z.string()),
      images: z.array(
        z.object({
          id: uuid,
          url: z.string().nullable(),
          status: z.enum(FileStatus).nullable(),
        }),
      ),
      /** Staff and Heiwa Auto only. */
      carCostJPY: z.number().int().optional(),
    }),
    dealerId: uuid,
    dealer: z.object({
      id: uuid,
      dealerCode: z.string(),
      legalTradingName: z.string(),
      address: z.string(),
      location: z.string(),
      region: z.string(),
      complianceCentreId: z.enum(ComplianceCentreId).nullable(),
      primaryContactName: z.string().optional(),
      primaryContactEmail: z.string().optional(),
      primaryContactPhone: z.string().optional(),
    }),
    purchasedByUserId: uuid,
    purchasedByUserName: z.string(),
    purchasedAt: dateTime,
    /** Full breakdown for staff and Heiwa Auto; dealers get the total only. */
    priceSnapshot: z.union([
      landedPrice,
      z.object({ totalBuyPriceNZD: money, calculatedAt: z.string() }),
    ]),
    componentC,
    fulfilment: z.enum(FulfilmentMethod),
    deliveryAddress: z.string(),
    termsVersion: z.string(),
    status: z.enum(PurchaseStatus),
    statusHistory: z.array(
      z.object({
        status: z.enum(PurchaseStatus),
        label: z.string(),
        completedAt: dateTime.nullable(),
        notes: z.string().nullable(),
        updatedBy: z.string().nullable(),
      }),
    ),
    documents: z.array(
      z.object({
        id: uuid,
        storedFileId: uuid,
        name: z.string(),
        type: z.enum(PurchaseDocumentType),
        status: z.enum(FileStatus),
        url: z.string().nullable(),
        uploadedAt: dateTime,
        uploadedBy: z.string(),
      }),
    ),
    vesselName: z.string().nullable(),
    voyageNumber: z.string().nullable(),
    etaDate: dateTime.nullable(),
  }),
);

export const purchaseCountsResponseSchema = z.object({
  all: z.number().int(),
  /** Per status, over the filters other than status and view. */
  byStatus: z.record(z.enum(PurchaseStatus), z.number().int()),
  /** Per view tab, over the filters other than view. */
  byView: z.object({
    ATTENTION: z.number().int(),
    ON_TRACK: z.number().int(),
    DELIVERED: z.number().int(),
  }),
});

// --- dealers ----------------------------------------------------------------------

const nissanOrg = z.enum(['NFS', 'NNZ']);

/** One Nissan organisation's approval; `legacy` for a dealership approved before dual approval. */
const orgApproval = z.object({
  at: dateTime,
  byUserId: uuid.nullable(),
  byName: z.string(),
  legacy: z.boolean(),
});

/** A Nissan decision in force: the purchase stop or the suspension. */
const nissanAction = z.object({
  at: dateTime,
  byName: z.string(),
  org: nissanOrg.nullable(),
  reason: z.string().nullable(),
});

/** Whether Buy Now is open to a dealership (or, for the dealer's own views, to that user), and why not. */
const purchasingSchema = z.object({
  allowed: z.boolean(),
  blockedReason: z
    .enum([
      'PENDING_APPROVAL',
      'RETURNED_FOR_INFO',
      'REJECTED',
      'SUSPENDED',
      'PURCHASING_STOPPED',
      'NO_COMPLIANCE_CENTRE',
      'USER_RESTRICTED',
    ])
    .nullable(),
});

const dealerShape = {
  id: uuid,
  dealerCode: z.string(),
  legalTradingName: z.string(),
  nzbn: z.string().nullable(),
  address: z.string(),
  location: z.string(),
  region: z.string(),
  complianceCentreId: z.enum(ComplianceCentreId).nullable(),
  cvsOption: z.enum(CvsOption).nullable(),
  status: z.enum(DealerStatus),
  primaryContactName: z.string(),
  primaryContactEmail: z.string(),
  primaryContactPhone: z.string(),
  termsAcceptedVersion: z.string(),
  termsAcceptedAt: dateTime.nullable(),
  emailVerified: z.boolean(),
  returnReason: z.string().nullable(),
  returnedAt: dateTime.nullable(),
  approvedAt: dateTime.nullable(),
  approvedBy: z.string().nullable(),
  approvals: z.object({
    NFS: orgApproval.nullable(),
    NNZ: orgApproval.nullable(),
    complete: z.boolean(),
    waitingOn: z.array(nissanOrg),
  }),
  purchasingStop: nissanAction.nullable(),
  suspension: nissanAction.nullable(),
  purchasing: purchasingSchema,
  createdAt: dateTime,
  updatedAt: dateTime,
};

export const dealerResponseSchema = schemaMatches<DealerResponse>()(
  z.object(dealerShape),
);
export const dealerListItemSchema = schemaMatches<DealerListItemResponse>()(
  z.object({ ...dealerShape, purchaseCount: z.number().int() }),
);

const dealerUserRestriction = z.object({
  email: z.string(),
  userName: z.string(),
  at: dateTime,
  byName: z.string(),
  org: nissanOrg,
  reason: z.string(),
});

export const dealerUserRestrictionResponseSchema =
  schemaMatches<DealerUserRestrictionResponse>()(dealerUserRestriction);

export const dealerUsersResponseSchema = schemaMatches<DealerUsersResponse>()(
  z.object({
    items: z.array(
      z.object({
        id: uuid,
        fullName: z.string(),
        email: z.string(),
        status: z.enum(UserStatus),
        restriction: dealerUserRestriction.nullable(),
      }),
    ),
    orphanedRestrictions: z.array(dealerUserRestriction),
  }),
);

export const dealerCountsResponseSchema = z.object({
  byTab: z.object({
    PENDING: z.number().int(),
    RETURNED: z.number().int(),
    APPROVED: z.number().int(),
    REJECTED: z.number().int(),
  }),
  byStatus: z.record(z.enum(DealerStatus), z.number().int()),
  /** The Nissan portal's pages: requests (awaiting approval, returned) and lists (approved, suspended, rejected). */
  bySection: z.object({ requests: z.number().int(), lists: z.number().int() }),
  /** Approved dealers whose purchases Nissan has stopped. */
  restricted: z.number().int(),
  /** Nissan staff: applications awaiting their own organisation's approval; null for other roles. */
  awaitingMe: z.number().int().nullable(),
  /** All dealers: applications waiting for review. */
  awaitingReview: z.number().int(),
  /** Approved dealers with no compliance centre, or no delivery rate for their centre and town. */
  setupIssues: z.number().int(),
});

// --- users ------------------------------------------------------------------------

const userShape = {
  id: uuid,
  email: z.string(),
  fullName: z.string(),
  role: z.enum(UserRole),
  status: z.enum(UserStatus),
  dealerId: uuid.nullable(),
  lastLoginAt: dateTime.nullable(),
  createdAt: dateTime,
};

export const userResponseSchema = schemaMatches<UserResponse>()(
  z.object(userShape),
);
export const userDetailResponseSchema = schemaMatches<UserDetailResponse>()(
  z.object({
    ...userShape,
    dealer: z.object({ id: uuid, legalTradingName: z.string() }).nullable(),
  }),
);
export const userRoleCountsResponseSchema =
  schemaMatches<UserRoleCountsResponse>()(
    z.object({
      all: z.number().int(),
      items: z.array(
        z.object({
          role: z.enum(UserRole),
          label: z.string(),
          count: z.number().int(),
        }),
      ),
    }),
  );
const { dealerId: _dealerId, ...currentUserShape } = userShape;
export const currentUserResponseSchema = schemaMatches<CurrentUserResponse>()(
  z.object({ ...currentUserShape, purchasing: purchasingSchema.nullable() }),
);

// --- search -----------------------------------------------------------------------

export const globalSearchResponseSchema = schemaMatches<GlobalSearchResponse>()(
  z.object({
    terms: z.array(z.string()),
    vehicles: z
      .array(
        z.object({
          id: uuid,
          stockId: z.string(),
          vinChassis: z.string(),
          year: z.number().int(),
          make: z.string(),
          model: z.string(),
          grade: z.string(),
          odometerKm: z.number().int(),
          status: z.enum(VehicleStatus),
          totalBuyPriceNZD: money,
          imageUrl: z.string().nullable(),
        }),
      )
      .optional(),
    purchases: z
      .array(
        z.object({
          id: uuid,
          purchaseNumber: z.string(),
          status: z.enum(PurchaseStatus),
          purchasedAt: dateTime,
          totalBuyPriceNZD: money,
          vehicle: z.object({
            year: z.number().int(),
            make: z.string(),
            model: z.string(),
            grade: z.string(),
            stockId: z.string(),
            vinChassis: z.string(),
          }),
          dealer: z
            .object({ dealerCode: z.string(), legalTradingName: z.string() })
            .optional(),
        }),
      )
      .optional(),
    dealers: z
      .array(
        z.object({
          id: uuid,
          dealerCode: z.string(),
          legalTradingName: z.string(),
          location: z.string(),
          region: z.string(),
          status: z.enum(DealerStatus),
        }),
      )
      .optional(),
  }),
);

export const auditCountsResponseSchema = z.object({
  all: z.number().int(),
  byCategory: z.record(z.string(), z.number().int()),
});

// --- auth -------------------------------------------------------------------------

export const loginResponseSchema = schemaMatches<LoginResult>()(
  z.object({
    next: z.literal('OTP_VERIFY'),
    challengeToken: z.string(),
    challengeExpiresAt: dateTime,
    codeExpiresAt: dateTime,
  }),
);

export const loginCodeResentResponseSchema = schemaMatches<LoginCodeResent>()(
  z.object({ codeExpiresAt: dateTime }),
);

/** The session body. The refresh token is never in it: it is set as the HttpOnly `ah_refresh` cookie. */
export const sessionResponseSchema = schemaMatches<
  Omit<AuthenticatedSession, 'refreshToken'>
>()(
  z.object({
    accessToken: z.string(),
    tokenType: z.literal('Bearer'),
    expiresIn: z.number().int(),
    user: currentUserResponseSchema,
  }),
);

export const resetTokenResponseSchema = z.object({
  resetToken: z.string(),
  expiresAt: dateTime,
});
export const messageResponseSchema = z.object({ message: z.string() });

// --- files ------------------------------------------------------------------------

export const fileResponseSchema = schemaMatches<FileResponse>()(
  z.object({
    id: uuid,
    status: z.enum(FileStatus),
    originalName: z.string(),
    contentType: z.string(),
    sizeBytes: z.number().int(),
    sha256: z.string(),
    createdAt: dateTime,
  }),
);

export const fileBatchResponseSchema = z.object({
  items: z.array(fileResponseSchema),
});

export const signedUrlResponseSchema = schemaMatches<SignedUrl>()(
  z.object({ url: z.string(), expiresAt: dateTime }),
);

const uploadUrlSchema = schemaMatches<UploadUrlResponse>()(
  z.object({
    fileId: uuid,
    uploadUrl: z.string(),
    method: z.literal('PUT'),
    headers: z.object({
      'x-ms-blob-type': z.literal('BlockBlob'),
      'Content-Type': z.string(),
    }),
    expiresAt: dateTime,
  }),
);

export const uploadUrlsResponseSchema = z.object({
  items: z.array(uploadUrlSchema),
});

const completeUploadItemSchema = schemaMatches<CompleteUploadItem>()(
  z.discriminatedUnion('outcome', [
    z.object({
      fileId: uuid,
      outcome: z.literal('STORED'),
      file: fileResponseSchema,
    }),
    z.object({
      fileId: uuid,
      outcome: z.literal('REJECTED'),
      reason: z.string(),
    }),
    z.object({
      fileId: uuid,
      outcome: z.literal('NOT_UPLOADED'),
      reason: z.string(),
    }),
  ]),
);

export const completeUploadsResponseSchema = z.object({
  items: z.array(completeUploadItemSchema),
});

// --- notifications ----------------------------------------------------------------

const notificationSchema = schemaMatches<NotificationResponse>()(
  z.object({
    id: uuid,
    type: z.enum(NotificationType),
    title: z.string(),
    description: z.string(),
    targetRole: z.enum(UserRole).nullable(),
    dealerId: uuid.nullable(),
    linkUrl: z.string().nullable(),
    createdAt: dateTime,
    unread: z.boolean(),
    readAt: dateTime.nullable(),
  }),
);

export const notificationPageResponseSchema =
  schemaMatches<NotificationPageResponse>()(
    z.object({
      items: z.array(notificationSchema),
      nextCursor: z.string().nullable(),
      unreadCount: z.number().int(),
    }),
  );

export const markNotificationReadResponseSchema =
  schemaMatches<MarkNotificationReadResponse>()(
    z.object({
      id: uuid,
      unread: z.literal(false),
      readAt: dateTime,
      unreadCount: z.number().int(),
    }),
  );

export const markAllNotificationsReadResponseSchema =
  schemaMatches<MarkAllNotificationsReadResponse>()(
    z.object({ markedRead: z.number().int(), unreadCount: z.number().int() }),
  );

// --- settings ---------------------------------------------------------------------

const complianceCentre = z.object({
  id: z.enum(ComplianceCentreId),
  name: z.string(),
  city: z.string(),
  address: z.string(),
});
const componentCConfig = z.object({
  complianceCentres: z.array(complianceCentre),
  deliveryRates: z.array(
    z.object({
      id: z.string(),
      complianceCentreId: z.enum(ComplianceCentreId),
      dealerLocation: z.string(),
      rateNZD: money,
    }),
  ),
});
const recipient = z.object({ name: z.string(), email: z.string() });

export const publicSettingsResponseSchema =
  schemaMatches<PublicSettingsResponse>()(
    z.object({
      limits: z.object({
        maxVehicleImages: z.number().int(),
        maxZipsPerUploadBatch: z.number().int(),
      }),
      listingHours: z.number().int(),
      termsVersion: z.string(),
      complianceCentres: z.array(complianceCentre),
      deliveryLocations: z.array(z.string()),
    }),
  );

const dealerSettingsSchema = schemaMatches<DealerSettingsResponse>()(
  z.object({
    componentC: componentCConfig,
    listingHours: z.number().int(),
    termsVersion: z.string(),
    customsRate: z.number(),
    componentBLabels: z.array(z.string()),
    updatedAt: dateTime,
  }),
);

export const adminSettingsResponseSchema =
  schemaMatches<AdminSettingsResponse>()(
    z.object({
      pricing: z.object({
        agentFeeBrackets: z.array(
          z.object({
            id: z.string(),
            minCarCostJPY: z.number(),
            agentFeeJPY: z.number(),
          }),
        ),
        locationCharges: z.array(
          z.object({
            id: z.string(),
            location: z.string(),
            chargeJPY: z.number(),
          }),
        ),
        jpyPerNzd: z.number(),
        declaredFreightNZD: money,
        customsRate: z.number(),
        componentBItems: z.array(componentBItem),
      }),
      componentC: componentCConfig,
      email: z.object({
        nissanJapan: recipient,
        heiwaAuto: recipient,
        autohubCc: recipient,
        nissanFinancialServices: recipient,
        nissanNz: recipient,
      }),
      listingHours: z.number().int(),
      termsVersion: z.string(),
      updatedAt: dateTime,
    }),
  );

/** One row of the dealer approval trail. */
export const approvalTrailItemSchema =
  schemaMatches<ApprovalTrailItemResponse>()(
    z.object({
      id: uuid,
      occurredAt: dateTime,
      dealerId: z.string(),
      dealerName: z.string().nullable(),
      action: z.string(),
      event: z.string(),
      actorName: z.string().nullable(),
      actorEmail: z.string().nullable(),
      actorRole: z.enum(UserRole).nullable(),
      org: z.enum(['NFS', 'NNZ']).nullable(),
      details: z.string(),
    }),
  );

/** Admins get the full settings; everyone else the dealer-safe view. */
export const settingsForCurrentUserSchema = z.union([
  adminSettingsResponseSchema,
  dealerSettingsSchema,
]);

// --- vehicle photos and the auto-match queue ------------------------------------

export const photoMatchResponseSchema = schemaMatches<PhotoMatchResponse>()(
  z.object({
    items: z.array(
      z.object({
        key: z.string(),
        chassisKey: z.string(),
        vehicle: z
          .object({
            id: uuid,
            stockId: z.string(),
            vinChassis: z.string(),
            status: z.enum(VehicleStatus),
            imageCount: z.number().int(),
          })
          .nullable(),
        queued: z
          .object({ entryId: uuid, photoCount: z.number().int() })
          .nullable(),
      }),
    ),
  }),
);

const photoCounts = {
  added: z.number().int(),
  duplicates: z.number().int(),
  overLimit: z.number().int(),
};

export const submitPhotosResponseSchema = schemaMatches<SubmitPhotosResponse>()(
  z.object({
    attached: z.array(
      z.object({
        key: z.string(),
        vehicleId: uuid,
        stockId: z.string(),
        ...photoCounts,
      }),
    ),
    queued: z.array(
      z.object({ key: z.string(), entryId: uuid, ...photoCounts }),
    ),
    skippedKeys: z.array(z.string()),
    attachedPhotosCount: z.number().int(),
    updatedVehiclesCount: z.number().int(),
    queuedPhotosCount: z.number().int(),
    queuedVinsCount: z.number().int(),
  }),
);

export const queueEntryResponseSchema = schemaMatches<QueueEntryResponse>()(
  z.object({
    id: uuid,
    chassisKey: z.string(),
    displayKey: z.string(),
    archiveName: z.string(),
    savedBy: z.string(),
    savedByEmail: z.string(),
    savedAt: dateTime,
    updatedAt: dateTime,
    photos: z.array(
      z.object({
        storedFileId: uuid,
        status: z.enum(FileStatus),
        url: z.string().nullable(),
      }),
    ),
  }),
);

// --- audit ------------------------------------------------------------------------

/** A before or after value in an audit change; lists and objects arrive flattened to text. */
const auditValue = z.union([z.string(), z.number(), z.boolean()]).nullable();

/** `metadata` is free-form JSON, so it is added after the check. */
export const auditLogResponseSchema = schemaMatches<
  Omit<AuditLogResponse, 'metadata'>
>()(
  z.object({
    id: uuid,
    occurredAt: dateTime,
    action: z.string(),
    outcome: z.enum(['SUCCESS', 'FAILURE', 'DENIED']),
    actorUserId: uuid.nullable(),
    actorRole: z.enum(UserRole).nullable(),
    targetType: z.string().nullable(),
    targetId: z.string().nullable(),
    ipAddress: z.string().nullable(),
    requestId: z.string().nullable(),
    category: z.enum(AUDIT_CATEGORIES).nullable(),
    actor: z.object({ fullName: z.string(), email: z.string() }).nullable(),
    changes: z.array(
      z.object({
        field: z.string(),
        label: z.string(),
        from: auditValue,
        to: auditValue,
      }),
    ),
  }),
).extend({
  /** Non-sensitive context of the action. */
  metadata: z.record(z.string(), z.unknown()).nullable(),
});

// --- health -----------------------------------------------------------------------

export const healthResponseSchema = z.object({ status: z.string() });

// --- dashboard --------------------------------------------------------------------

const comparison = z.object({ current: z.number(), previous: z.number() });
const topDealer = z.object({
  dealerId: uuid,
  dealerCode: z.string(),
  legalTradingName: z.string(),
  location: z.string(),
  region: z.string(),
  purchaseCount: z.number().int(),
  purchaseValueNZD: money,
});

export const dashboardSummaryResponseSchema =
  schemaMatches<DashboardSummaryResponse>()(
    z.object({
      generatedAt: dateTime,
      period: z.object({
        preset: z.enum(['7D', '30D', '90D', '12M', 'CUSTOM']),
        label: z.string(),
        comparisonLabel: z.string(),
        from: dateTime,
        to: dateTime,
        previousFrom: dateTime,
        previousTo: dateTime,
        days: z.number().int(),
        timeZone: z.string(),
      }),
      kpis: z.object({
        purchaseValueNZD: comparison,
        purchaseCount: comparison,
        deliveredCount: comparison,
        inProgressCount: comparison,
        vehiclesListed: comparison,
        dealersApproved: comparison,
        sellThroughRate: z.object({
          current: z.number(),
          previous: z.number(),
          soldCurrent: z.number().int(),
          offeredCurrent: z.number().int(),
          soldPrevious: z.number().int(),
          offeredPrevious: z.number().int(),
        }),
        activeDealers: comparison,
      }),
      inventory: z.object({
        liveNow: z.number().int(),
        draftCount: z.number().int(),
        pendingDealers: z.number().int(),
        returnedDealers: z.number().int(),
        approvedDealersTotal: z.number().int(),
        missingImagesCount: z.number().int(),
      }),
      /**
       * Dealer users by Buy Now access, right now (not the period); total = active + restricted +
       * suspended. Pending-activation users and dealerships not approved or suspended are left out.
       */
      members: z.object({
        total: z.number().int(),
        active: z.number().int(),
        restricted: z.number().int(),
        suspended: z.number().int(),
      }),
      monthlySeries: z.array(
        z.object({
          key: z.string(),
          label: z.string(),
          fullLabel: z.string(),
          from: dateTime,
          to: dateTime,
          purchaseValueNZD: money,
          purchaseCount: z.number().int(),
          vehiclesListed: z.number().int(),
          dealersApproved: z.number().int(),
          sellThroughRate: z.number(),
        }),
      ),
      pipeline: z.array(
        z.object({
          order: z.number().int(),
          status: z.enum(PurchaseStatus),
          label: z.string(),
          count: z.number().int(),
        }),
      ),
      attentionQueue: z.array(
        z.object({
          purchaseId: uuid,
          purchaseNumber: z.string(),
          status: z.enum(PurchaseStatus),
          vehicleLabel: z.string(),
          year: z.number().int(),
          make: z.string(),
          model: z.string(),
          stockId: z.string(),
          dealerName: z.string(),
          lastActivityAt: dateTime,
          needsDailyUpdate: z.boolean(),
        }),
      ),
      attentionTotal: z.number().int(),
      endingSoon: z.array(
        z.object({
          id: uuid,
          stockId: z.string(),
          model: z.string(),
          grade: z.string(),
          year: z.number().int(),
          listingExpiresAt: dateTime,
          hoursRemaining: z.number(),
          totalBuyPriceNZD: money,
          imageUrl: z.string().nullable(),
        }),
      ),
      endingSoonCounts: z.object({
        all: z.number().int(),
        within6h: z.number().int(),
        within24h: z.number().int(),
      }),
      topDealersByCount: z.array(topDealer),
      topDealersByValue: z.array(topDealer),
    }),
  );

// --- NFS Japan vehicle imports ------------------------------------------------------

const importBatchShape = {
  id: uuid,
  batchName: z.string(),
  /** NFS_FOLDER: a batch folder. CSV_UPLOAD: a vehicle list from /admin/upload (see fileName). */
  source: z.enum(VehicleImportSource),
  fileName: z.string().nullable(),
  status: z.enum(VehicleImportBatchStatus),
  counts: z.object({
    vehicleRows: z.number().int(),
    vehiclesCreated: z.number().int(),
    vehiclesUpdated: z.number().int(),
    vehiclesRejected: z.number().int(),
    vehiclesFlagged: z.number().int(),
    photosReceived: z.number().int(),
    photosLoaded: z.number().int(),
    photosRejected: z.number().int(),
  }),
  startedAt: dateTime,
  completedAt: dateTime.nullable(),
  startedBy: z.string().nullable(),
};

export const importBatchResponseSchema = schemaMatches<ImportBatchResponse>()(
  z.object(importBatchShape),
);

export const importBatchDetailResponseSchema =
  schemaMatches<ImportBatchDetailResponse>()(
    z.object({
      ...importBatchShape,
      issues: z.array(
        z.object({
          scope: z.enum(VehicleImportIssueScope),
          outcome: z.enum(VehicleImportIssueOutcome),
          line: z.number().int().nullable(),
          chassisNumber: z.string().nullable(),
          fileName: z.string().nullable(),
          columnName: z.string().nullable(),
          message: z.string(),
          vehicleId: uuid.nullable(),
        }),
      ),
    }),
  );

export const runImportResponseSchema = schemaMatches<RunImportResponse>()(
  z.discriminatedUnion('result', [
    z.object({
      result: z.literal('SKIPPED'),
      reason: z.enum(['ALREADY_PROCESSED', 'IN_PROGRESS']),
      batch: importBatchResponseSchema.nullable(),
    }),
    z.object({
      result: z.literal('PROCESSED'),
      batch: importBatchDetailResponseSchema,
      vehicles: z.array(
        z.object({
          chassisNumber: z.string(),
          vehicleId: uuid,
          stockId: z.string(),
          action: z.enum(['CREATED', 'UPDATED']),
          photos: z.number().int(),
          flags: z.array(z.string()),
        }),
      ),
    }),
  ]),
);

export const checkVehicleFileResponseSchema =
  schemaMatches<CheckVehicleFileResponse>()(
    z.object({
      batchRejected: z.boolean(),
      batchErrors: z.array(
        z.object({ line: z.number().int().nullable(), message: z.string() }),
      ),
      accepted: z.array(
        z.object({
          line: z.number().int(),
          chassisNumber: z.string(),
          photoCount: z.number().int(),
        }),
      ),
      rejected: z.array(
        z.object({
          line: z.number().int(),
          chassisNumber: z.string().nullable(),
          errors: z.array(
            z.object({
              column: z.enum(NFS_VEHICLE_CSV_COLUMNS).nullable(),
              message: z.string(),
            }),
          ),
        }),
      ),
    }),
  );

// --- vehicle list import (/admin/upload) ----------------------------------------------

const importField = z.enum(IMPORT_FIELD_KEYS);
const fieldProblem = z.object({ field: importField.nullable(), message: z.string() });

export const csvExtractResponseSchema = schemaMatches<ExtractResponse>()(
  z.object({
    columns: z.array(
      z.object({
        index: z.number().int(),
        header: z.string(),
        headerEn: z.string().nullable(),
        field: importField.nullable(),
        confidence: z.number(),
      }),
    ),
    rows: z.array(
      z.object({
        line: z.number().int(),
        mode: z.enum(['CREATE', 'UPDATE']),
        existingVehicleId: uuid.nullable(),
        /** Every field, as text, or null when empty. */
        values: z.object(Object.fromEntries(IMPORT_FIELD_KEYS.map((k) => [k, z.string().nullable()])) as Record<
          (typeof IMPORT_FIELD_KEYS)[number],
          z.ZodNullable<z.ZodString>
        >),
        original: z.partialRecord(importField, z.string()),
        translated: z.array(importField),
        errors: z.array(fieldProblem),
        warnings: z.array(fieldProblem),
      }),
    ),
    stats: z.object({
      rowCount: z.number().int(),
      validCount: z.number().int(),
      issueCount: z.number().int(),
      newCount: z.number().int(),
      updateCount: z.number().int(),
      translatedCells: z.number().int(),
      missing: z.array(z.object({ field: importField, count: z.number().int() })),
      unmatchedColumns: z.array(z.string()),
      duplicateChassis: z.array(z.string()),
    }),
  }),
);

export const csvCommitResponseSchema = schemaMatches<CommitResponse>()(
  z.object({
    importBatchId: uuid,
    publish: z.boolean(),
    createdCount: z.number().int(),
    updatedCount: z.number().int(),
    totalNZD: money,
    vehicles: z.array(
      z.object({
        line: z.number().int(),
        vehicleId: uuid,
        stockId: z.string(),
        action: z.enum(['CREATED', 'UPDATED']),
        title: z.string(),
        totalBuyPriceNZD: money,
      }),
    ),
  }),
);
