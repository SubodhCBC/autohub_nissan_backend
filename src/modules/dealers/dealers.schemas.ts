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

/**
 * The admin list's tabs and the dealer statuses each one holds. `APPROVED` keeps suspended and
 * restricted dealers too; `SUSPENDED` and `RESTRICTED` narrow to them. `RESTRICTED` is approved
 * dealers whose purchases Nissan has stopped (the list adds that condition). Their counts are
 * `byStatus.SUSPENDED` and `restricted` in GET /dealers/counts, not in `byTab`, which the frontend sums.
 */
export const DEALER_TABS = {
  PENDING: ['PENDING_APPROVAL'],
  RETURNED: ['RETURNED_FOR_INFO'],
  APPROVED: ['APPROVED', 'SUSPENDED'],
  RESTRICTED: ['APPROVED'],
  SUSPENDED: ['SUSPENDED'],
  REJECTED: ['REJECTED'],
} as const satisfies Record<string, readonly DealerStatus[]>;
export type DealerTab = keyof typeof DEALER_TABS;

/**
 * The Nissan portal's two pages. Nissan sees every dealership: `requests` are applications still
 * open (awaiting approval, or returned for information), `lists` are decided ones.
 */
export const DEALER_SECTIONS = {
  requests: ['PENDING_APPROVAL', 'RETURNED_FOR_INFO'],
  lists: ['APPROVED', 'SUSPENDED', 'REJECTED'],
} as const satisfies Record<string, readonly DealerStatus[]>;
export type DealerSection = keyof typeof DEALER_SECTIONS;

/**
 * Nissan staff only, by the caller's own organisation's stamp: `awaiting-me` is an application
 * awaiting approval that this organisation has not approved yet; `approved-by-me` has its approval.
 */
export const DEALER_APPROVAL_FILTERS = ['awaiting-me', 'approved-by-me'] as const;
export type DealerApprovalFilter = (typeof DEALER_APPROVAL_FILTERS)[number];

const dealerFilterShape = {
  /** Name, code, NZBN, location, region, contact name and email. */
  search: z.string().trim().max(120).optional(),
  /** Period on `approvedAt`; `from` inclusive, `to` exclusive. */
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
};

/**
 * Dealer list. Numbered pages (`page`) are ordered as the frontend: latest of approval,
 * return and terms acceptance first. Without `page`: cursor pages in id order.
 * `section`, `tab` and `status` narrow together (a dealer must match each one given).
 */
export const listDealersQuerySchema = pageQuerySchema.extend({
  ...dealerFilterShape,
  section: z.enum(Object.keys(DEALER_SECTIONS) as [DealerSection, ...DealerSection[]]).optional(),
  tab: z.enum(Object.keys(DEALER_TABS) as [DealerTab, ...DealerTab[]]).optional(),
  status: z.enum(DealerStatus).optional(),
  complianceCentreId: z.enum(ComplianceCentreId).optional(),
  approval: z.enum(DEALER_APPROVAL_FILTERS).optional(),
  /** Only approved dealerships whose purchases Nissan has stopped (true) or not (false). */
  restricted: z.stringbool().optional(),
});

/** For GET /dealers/counts: tab counts over these filters. */
export const dealerCountsQuerySchema = z.strictObject(dealerFilterShape);
export type DealerCountsQuery = z.infer<typeof dealerCountsQuerySchema>;

export type ListDealersQuery = z.infer<typeof listDealersQuerySchema>;

/**
 * A Nissan organisation's approval; the body may be left out. Registration already picks the
 * nearest compliance centre; the approver may set another one here (or later with PATCH).
 */
export const approveDealerSchema = z
  .strictObject({
    complianceCentreId: z.enum(ComplianceCentreId).optional(),
  })
  .optional();

export type ApproveDealerInput = z.infer<typeof approveDealerSchema>;

export const dealerReasonSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
});

export type DealerReasonInput = z.infer<typeof dealerReasonSchema>;

/** Nissan edits a dealership's details. Suspension has its own endpoints. */
export const updateDealerSchema = z
  .strictObject({
    address: z.string().trim().min(1).max(300).optional(),
    location: z.string().trim().min(1).max(100).optional(),
    region: z.string().trim().min(1).max(100).optional(),
    complianceCentreId: z.enum(ComplianceCentreId).optional(),
    cvsOption: z.enum(CvsOption).optional(),
    primaryContactName: z.string().trim().min(1).max(120).optional(),
    primaryContactEmail: emailSchema.optional(),
    primaryContactPhone: phoneSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Provide at least one field to update',
  });

export type UpdateDealerInput = z.infer<typeof updateDealerSchema>;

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

const reasonSchema = z
  .string({ error: 'Give a reason. It is kept in the audit trail.' })
  .trim()
  .min(1, 'Give a reason. It is kept in the audit trail.')
  .max(500);

/** Stopping purchases or suspending: the reason is kept in the audit trail and told to the dealer. */
export const stopDealerPurchasingSchema = z.strictObject({ reason: reasonSchema });
export type StopDealerPurchasingInput = z.infer<typeof stopDealerPurchasingSchema>;

export const suspendDealerSchema = z.strictObject({ reason: reasonSchema });
export type SuspendDealerInput = z.infer<typeof suspendDealerSchema>;

/** Lifting a stop, suspension or user restriction: an optional note for the audit trail; the body may be left out. */
export const liftNoteSchema = z.strictObject({ note: z.string().trim().min(1).max(500).optional() }).optional();
export type LiftNoteInput = z.infer<typeof liftNoteSchema>;

/** Nissan restricts one dealer user (by email) from Buy Now. */
export const restrictDealerUserSchema = z.strictObject({ email: emailSchema, reason: reasonSchema });
export type RestrictDealerUserInput = z.infer<typeof restrictDealerUserSchema>;

export const restrictionEmailParamSchema = emailSchema;
