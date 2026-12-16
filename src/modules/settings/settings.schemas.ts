import { z } from 'zod';
import { emailSchema } from '../../common/validation/email.js';
import { ComplianceCentreId } from '../../generated/prisma/enums.js';
import { normalizePlace } from '../pricing/pricing-calculator.js';

const shortIdSchema = z.string().trim().min(1).max(64);

export const agentFeeBracketSchema = z.strictObject({
  id: shortIdSchema,
  minCarCostJPY: z.number().int().min(0).max(1_000_000_000),
  agentFeeJPY: z.number().int().min(0).max(100_000_000),
});

export const locationChargeSchema = z.strictObject({
  id: shortIdSchema,
  location: z.string().trim().min(1).max(100),
  chargeJPY: z.number().int().min(0).max(100_000_000),
});

export const componentBItemSchema = z.strictObject({
  id: shortIdSchema,
  label: z.string().trim().min(1).max(160),
  amountNZD: z.number().finite().min(0).max(1_000_000),
});

export const pricingConfigSchema = z
  .strictObject({
    agentFeeBrackets: z.array(agentFeeBracketSchema).min(1).max(50),
    locationCharges: z.array(locationChargeSchema).min(1).max(100),
    jpyPerNzd: z.number().finite().gt(0).max(10_000),
    declaredFreightNZD: z.number().finite().min(0).max(1_000_000),
    customsRate: z.number().finite().min(0).max(1),
    componentBItems: z.array(componentBItemSchema).max(50),
  })
  .superRefine((cfg, ctx) => {
    const bracketCosts = new Set<number>();
    let hasZeroBracket = false;
    for (const [i, bracket] of cfg.agentFeeBrackets.entries()) {
      if (bracket.minCarCostJPY === 0) hasZeroBracket = true;
      if (bracketCosts.has(bracket.minCarCostJPY)) {
        ctx.addIssue({
          code: 'custom',
          path: ['agentFeeBrackets', i, 'minCarCostJPY'],
          message: 'Agent fee brackets must have unique minimum car costs',
        });
      }
      bracketCosts.add(bracket.minCarCostJPY);
    }
    if (!hasZeroBracket) {
      ctx.addIssue({
        code: 'custom',
        path: ['agentFeeBrackets'],
        message: 'One agent fee bracket must start at JPY 0',
      });
    }

    const locations = new Set<string>();
    for (const [i, loc] of cfg.locationCharges.entries()) {
      const key = loc.location.trim().toLowerCase();
      if (locations.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['locationCharges', i, 'location'],
          message: 'Japan location names must be unique',
        });
      }
      locations.add(key);
    }

    const itemIds = new Set<string>();
    for (const [i, item] of cfg.componentBItems.entries()) {
      if (itemIds.has(item.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['componentBItems', i, 'id'],
          message: 'Component B item IDs must be unique',
        });
      }
      itemIds.add(item.id);
    }
  });

export const complianceCentreSchema = z.strictObject({
  id: z.enum(ComplianceCentreId),
  name: z.string().trim().min(1).max(160),
  city: z.string().trim().min(1).max(100),
  address: z.string().trim().min(1).max(300),
});

export const deliveryRateSchema = z.strictObject({
  id: shortIdSchema,
  complianceCentreId: z.enum(ComplianceCentreId),
  dealerLocation: z.string().trim().min(1).max(100),
  rateNZD: z.number().finite().min(0).max(1_000_000),
});

export const componentCConfigSchema = z
  .strictObject({
    complianceCentres: z.array(complianceCentreSchema).min(1).max(20),
    deliveryRates: z.array(deliveryRateSchema).max(500),
  })
  .superRefine((cfg, ctx) => {
    const centreIds = new Set<ComplianceCentreId>();
    for (const [i, centre] of cfg.complianceCentres.entries()) {
      if (centreIds.has(centre.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['complianceCentres', i, 'id'],
          message: `Duplicate compliance centre "${centre.id}"`,
        });
      }
      centreIds.add(centre.id);
    }

    const rateKeys = new Set<string>();
    for (const [i, rate] of cfg.deliveryRates.entries()) {
      if (!centreIds.has(rate.complianceCentreId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['deliveryRates', i, 'complianceCentreId'],
          message: `Unknown compliance centre "${rate.complianceCentreId}"`,
        });
      }
      const key = `${rate.complianceCentreId}:${normalizePlace(rate.dealerLocation)}`;
      if (rateKeys.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['deliveryRates', i, 'dealerLocation'],
          message: `Duplicate delivery rate for ${rate.complianceCentreId} -> ${rate.dealerLocation}`,
        });
      }
      rateKeys.add(key);
    }
  });

export const emailRecipientSchema = z.strictObject({
  name: z.string().trim().min(1).max(160),
  email: emailSchema,
});

export const emailConfigSchema = z.strictObject({
  nissanJapan: emailRecipientSchema,
  heiwaAuto: emailRecipientSchema,
  autohubCc: emailRecipientSchema,
  nissanFinancialServices: emailRecipientSchema,
  nissanNz: emailRecipientSchema,
});

/** An update names the party addresses it changes; the others keep their stored value. */
export const emailConfigUpdateSchema = emailConfigSchema.partial().refine(
  (value) => Object.values(value).some((recipient) => recipient !== undefined),
  { message: 'Provide at least one email recipient' },
);

export const updateSettingsSchema = z
  .strictObject({
    pricing: pricingConfigSchema.optional(),
    componentC: componentCConfigSchema.optional(),
    email: emailConfigUpdateSchema.optional(),
    listingHours: z.number().int().min(1).max(720).optional(),
    termsVersion: z.string().trim().min(1).max(64).optional(),
  })
  .refine(
    (value) =>
      value.pricing !== undefined ||
      value.componentC !== undefined ||
      value.email !== undefined ||
      value.listingHours !== undefined ||
      value.termsVersion !== undefined,
    { message: 'At least one settings field must be provided' },
  );

export type UpdateSettingsInput = z.infer<typeof updateSettingsSchema>;
