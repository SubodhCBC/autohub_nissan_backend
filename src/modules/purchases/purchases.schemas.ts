import { z } from 'zod';
import { csvListParam, pageQuerySchema, sortDirSchema } from '../../common/http/pagination.js';
import { FulfilmentMethod, PurchaseDocumentType, PurchaseStatus } from '../../generated/prisma/enums.js';

export const purchaseIdParamSchema = z.uuid();
export const documentIdParamSchema = z.uuid();

export const buyNowSchema = z.strictObject({
  vehicleId: z.uuid(),
  fulfilment: z.enum(FulfilmentMethod),
  termsAccepted: z.literal(true, { error: 'Please accept the Terms and Conditions to continue.' }),
});

export type BuyNowInput = z.infer<typeof buyNowSchema>;

export const advancePurchaseStatusSchema = z.strictObject({
  expectedStatus: z.enum(PurchaseStatus).optional(),
  notes: z.string().trim().max(1000).optional(),
  vesselName: z.string().trim().max(160).optional(),
  voyageNumber: z.string().trim().max(64).optional(),
  etaDate: z.iso.date().optional(),
});

export type AdvancePurchaseStatusInput = z.infer<typeof advancePurchaseStatusSchema>;

export const updatePurchaseShippingSchema = z
  .strictObject({
    vesselName: z.string().trim().max(160).nullable().optional(),
    voyageNumber: z.string().trim().max(64).nullable().optional(),
    etaDate: z.iso.date().nullable().optional(),
  })
  .refine((v) => v.vesselName !== undefined || v.voyageNumber !== undefined || v.etaDate !== undefined, {
    message: 'Provide at least one shipping field to update',
  });

export type UpdatePurchaseShippingInput = z.infer<typeof updatePurchaseShippingSchema>;

export const addPurchaseDocumentSchema = z.strictObject({
  storedFileId: z.uuid(),
  name: z.string().trim().min(1).max(255).optional(),
  type: z.enum(PurchaseDocumentType).default('OTHER'),
});

export type AddPurchaseDocumentInput = z.infer<typeof addPurchaseDocumentSchema>;

/** Sort keys of the purchase tables (admin, dealer and Heiwa). */
export const PURCHASE_SORT_KEYS = [
  'default',
  'vehicle',
  'dealer',
  'stage',
  'purchased',
  'price',
  'fulfilment',
  'eta',
  'fob',
] as const;
export type PurchaseSortKey = (typeof PURCHASE_SORT_KEYS)[number];

/**
 * View tabs. Admin: ATTENTION = not delivered and no status update for 24 h. Heiwa Auto: ATTENTION =
 * still PURCHASE_CONFIRMED (waiting for Heiwa). ON_TRACK = the other undelivered ones; DELIVERED =
 * READY_FOR_COLLECTION_DELIVERY.
 */
export const PURCHASE_VIEWS = ['ATTENTION', 'ON_TRACK', 'DELIVERED'] as const;
export type PurchaseView = (typeof PURCHASE_VIEWS)[number];

const purchaseFilterShape = {
  status: z.enum(PurchaseStatus).optional(),
  dealerId: csvListParam(36).refine((ids) => !ids || ids.every((id) => z.uuid().safeParse(id).success), {
    message: 'dealerId must be one or more comma-separated UUIDs',
  }),
  /** Words separated by spaces; every word must match (number, vehicle, dealer, buyer, vessel …). */
  search: z.string().trim().max(120).optional(),
  /** Period on `purchasedAt`; `from` inclusive, `to` exclusive. */
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  /** The "Invoice needed" chip: PURCHASE_CONFIRMED with no document yet. */
  invoiceNeeded: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  /** Advanced filter "Invoice": `true` = has an INVOICE_A_B or INVOICE_C document. */
  hasInvoice: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  view: z.enum(PURCHASE_VIEWS).optional(),
  model: csvListParam(120),
  fulfilment: csvListParam(32).refine(
    (values) => !values || values.every((v) => (Object.values(FulfilmentMethod) as string[]).includes(v)),
    { message: `fulfilment must be one or more of ${Object.values(FulfilmentMethod).join(', ')}` },
  ),
  region: csvListParam(100),
  /** Buyer names (the dealer portal's "Bought by"). */
  buyer: csvListParam(120),
  minYear: z.coerce.number().int().min(1990).max(2100).optional(),
  maxYear: z.coerce.number().int().min(1990).max(2100).optional(),
  /** Total Buy Price in the purchase snapshot (NZD). */
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
};

export const listPurchasesQuerySchema = pageQuerySchema.extend(purchaseFilterShape).extend({
  /** Needs numbered pages (`page`) unless `default` (newest purchase first). */
  sort: z.enum(PURCHASE_SORT_KEYS).default('default'),
  /** Defaults per key, as the frontend: vehicle/dealer/fulfilment asc, the others desc. */
  dir: sortDirSchema,
});

/** Filters without status/view/paging: for GET /purchases/counts. */
export const purchaseCountsQuerySchema = z.strictObject(purchaseFilterShape);
export type PurchaseFilterQuery = z.infer<typeof purchaseCountsQuerySchema>;

export type ListPurchasesQuery = z.infer<typeof listPurchasesQuerySchema>;
