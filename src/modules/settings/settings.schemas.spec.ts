import { describe, expect, it } from 'vitest';
import { DEFAULT_PROGRAMME_SETTINGS } from '../pricing/pricing.defaults.js';
import { toAdminSettingsResponse, toDealerSettingsResponse, toPublicSettingsResponse } from './settings.response.js';
import { updateSettingsSchema } from './settings.schemas.js';

describe('settings schemas & response mappers', () => {
  it('accepts valid partial updates', () => {
    const parsed = updateSettingsSchema.parse({
      listingHours: 48,
      termsVersion: 'v1.2 (Jan 2027)',
    });
    expect(parsed).toEqual({ listingHours: 48, termsVersion: 'v1.2 (Jan 2027)' });
  });

  it('rejects an empty update payload and unknown keys', () => {
    expect(() => updateSettingsSchema.parse({})).toThrow();
    expect(() => updateSettingsSchema.parse({ listingHours: 72, extra: true })).toThrow();
  });

  it('requires an agent fee bracket starting at JPY 0 and unique bracket thresholds', () => {
    expect(() =>
      updateSettingsSchema.parse({
        pricing: {
          ...DEFAULT_PROGRAMME_SETTINGS.pricing,
          agentFeeBrackets: [{ id: 'BR1', minCarCostJPY: 500_000, agentFeeJPY: 80_000 }],
        },
      }),
    ).toThrow(/start at JPY 0/i);

    expect(() =>
      updateSettingsSchema.parse({
        pricing: {
          ...DEFAULT_PROGRAMME_SETTINGS.pricing,
          agentFeeBrackets: [
            { id: 'BR1', minCarCostJPY: 0, agentFeeJPY: 70_000 },
            { id: 'BR2', minCarCostJPY: 0, agentFeeJPY: 80_000 },
          ],
        },
      }),
    ).toThrow(/unique minimum car costs/i);
  });

  it('rejects duplicate Japan locations (case-insensitive) and duplicate delivery rates', () => {
    expect(() =>
      updateSettingsSchema.parse({
        pricing: {
          ...DEFAULT_PROGRAMME_SETTINGS.pricing,
          locationCharges: [
            { id: 'L1', location: 'Yokohama', chargeJPY: 50_000 },
            { id: 'L2', location: ' yokohama ', chargeJPY: 55_000 },
          ],
        },
      }),
    ).toThrow(/location names must be unique/i);

    expect(() =>
      updateSettingsSchema.parse({
        componentC: {
          ...DEFAULT_PROGRAMME_SETTINGS.componentC,
          deliveryRates: [
            { id: 'D1', complianceCentreId: 'AKL', dealerLocation: 'Auckland', rateNZD: 180 },
            { id: 'D2', complianceCentreId: 'AKL', dealerLocation: 'auckland', rateNZD: 200 },
          ],
        },
      }),
    ).toThrow(/Duplicate delivery rate/i);
  });

  it('hides internal pricing and email addresses from public and dealer views', () => {
    const record = { ...DEFAULT_PROGRAMME_SETTINGS, updatedAt: new Date('2026-12-10T00:00:00Z') };

    const pub = toPublicSettingsResponse(record);
    expect(pub.listingHours).toBe(72);
    expect(pub.limits).toEqual({ maxVehicleImages: 20, maxZipsPerUploadBatch: 5 });
    expect(pub.deliveryLocations).toContain('Auckland');
    expect(pub).not.toHaveProperty('pricing');
    expect(pub).not.toHaveProperty('email');

    const dealer = toDealerSettingsResponse(record);
    expect(dealer.customsRate).toBe(0.15);
    expect(dealer.componentBLabels).toContain('Entry certification (MR2A)');
    expect(dealer).not.toHaveProperty('pricing');
    expect(dealer).not.toHaveProperty('email');

    const admin = toAdminSettingsResponse(record);
    expect(admin.pricing.jpyPerNzd).toBe(90);
    expect(admin.email.nissanJapan.email).toBe('export-orders@nissan-japan.example');
  });
});
