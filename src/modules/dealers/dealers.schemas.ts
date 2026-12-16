import { z } from 'zod';
import { pageQuerySchema } from '../../common/http/pagination.js';
import { emailSchema } from '../../common/validation/email.js';
import { ComplianceCentreId, CvsOption, DealerStatus } from '../../generated/prisma/enums.js';

const phoneSchema = z
  .string()
  .trim()
  .min(7)
  .max(40)
  .regex(/^[+\d][\d\s()-]{6,39}$/, 'Enter a valid phone number');

export const dealerIdParamSchema = z.uuid();

export const registerDealerSchema = z.strictObject({
  legalTradingName: z.string().trim().min(1).max(200),
  dealerCode: z.string().trim().min(1).max(32),
  nzbn: z.string().trim().regex(/^\d{13}$/, 'NZBN must be exactly 13 digits'),
  address: z.string().trim().min(1).max(300),
  location: z.string().trim().min(1).max(100),
  region: z.string().trim().min(1).max(100),
  primaryContactName: z.string().trim().min(1).max(120),
  primaryContactEmail: emailSchema,
  primaryContactPhone: phoneSchema,
  cvsOption: z.enum(CvsOption).optional(),
  termsAccepted: z.literal(true, { error: 'The Terms and Conditions must be accepted.' }),
});

export type RegisterDealerInput = z.infer<typeof registerDealerSchema>;

/** The admin list's tabs and the dealer statuses each one holds. */
export const DEALER_TABS = {
  PENDING: ['PENDING_APPROVAL'],
  RETURNED: ['RETURNED_FOR_INFO'],
  APPROVED: ['APPROVED', 'SUSPENDED'],
  REJECTED: ['REJECTED'],
} as const satisfies Record<string, readonly DealerStatus[]>;
export type DealerTab = keyof typeof DEALER_TABS;

const dealerFilterShape = {
  /** Name, code, NZBN, location, region, contact name and email. */
  search: z.string().trim().max(120).optional(),
  /** Period on `approvedAt`; `from` inclusive, `to` exclusive. */
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
};

/**
 * Admin dealer list. Numbered pages (`page`) are ordered as the frontend: latest of approval,
 * return and terms acceptance first. Without `page`: cursor pages in id order.
 */
export const listDealersQuerySchema = pageQuerySchema.extend({
  ...dealerFilterShape,
  tab: z.enum(Object.keys(DEALER_TABS) as [DealerTab, ...DealerTab[]]).optional(),
  status: z.enum(DealerStatus).optional(),
  complianceCentreId: z.enum(ComplianceCentreId).optional(),
});

/** For GET /dealers/counts: tab counts over these filters. */
export const dealerCountsQuerySchema = z.strictObject(dealerFilterShape);
export type DealerCountsQuery = z.infer<typeof dealerCountsQuerySchema>;

export type ListDealersQuery = z.infer<typeof listDealersQuerySchema>;

/**
 * A Nissan organisation's approval. Registration already picks the nearest compliance centre;
 * the reviewer may set another one here.
 */
export const approveDealerSchema = z.strictObject({
  complianceCentreId: z.enum(ComplianceCentreId).optional(),
});

export type ApproveDealerInput = z.infer<typeof approveDealerSchema>;

export const dealerReasonSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
});

export type DealerReasonInput = z.infer<typeof dealerReasonSchema>;

export const adminUpdateDealerSchema = z
  .strictObject({
    address: z.string().trim().min(1).max(300).optional(),
    location: z.string().trim().min(1).max(100).optional(),
    region: z.string().trim().min(1).max(100).optional(),
    complianceCentreId: z.enum(ComplianceCentreId).optional(),
    cvsOption: z.enum(CvsOption).optional(),
    status: z.enum(['APPROVED', 'SUSPENDED']).optional(),
    primaryContactName: z.string().trim().min(1).max(120).optional(),
    primaryContactEmail: emailSchema.optional(),
    primaryContactPhone: phoneSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Provide at least one field to update',
  });

export type AdminUpdateDealerInput = z.infer<typeof adminUpdateDealerSchema>;

export const resubmitDealerSchema = z.strictObject({
  address: z.string().trim().min(1).max(300).optional(),
  location: z.string().trim().min(1).max(100).optional(),
  region: z.string().trim().min(1).max(100).optional(),
  primaryContactName: z.string().trim().min(1).max(120).optional(),
  primaryContactPhone: phoneSchema.optional(),
  note: z.string().trim().min(1).max(500),
});

export type ResubmitDealerInput = z.infer<typeof resubmitDealerSchema>;

export const updateDealerContactSchema = z.strictObject({
  primaryContactName: z.string().trim().min(1).max(120),
  primaryContactEmail: emailSchema,
  primaryContactPhone: phoneSchema,
});

export type UpdateDealerContactInput = z.infer<typeof updateDealerContactSchema>;

/** Stopping purchases: the reason is optional and is included in the email to the dealer. */
export const stopDealerPurchasingSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500).optional(),
});

export type StopDealerPurchasingInput = z.infer<typeof stopDealerPurchasingSchema>;
