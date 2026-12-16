import { describe, expect, it } from 'vitest';
import {
  addPurchaseDocumentSchema,
  advancePurchaseStatusSchema,
  buyNowSchema,
  listPurchasesQuerySchema,
  updatePurchaseShippingSchema,
} from './purchases.schemas.js';

describe('purchases.schemas', () => {
  const validUuid = '01950000-0000-7000-8000-000000000001';

  it('validates Buy Now payloads and requires explicit terms acceptance', () => {
    expect(
      buyNowSchema.parse({
        vehicleId: validUuid,
        fulfilment: 'SELF_COLLECTION',
        termsAccepted: true,
      }),
    ).toEqual({
      vehicleId: validUuid,
      fulfilment: 'SELF_COLLECTION',
      termsAccepted: true,
    });

    expect(() =>
      buyNowSchema.parse({
        vehicleId: validUuid,
        fulfilment: 'SELF_COLLECTION',
        termsAccepted: false,
      }),
    ).toThrow(/Terms and Conditions/);

    expect(() =>
      buyNowSchema.parse({
        vehicleId: validUuid,
        fulfilment: 'INVALID_METHOD',
        termsAccepted: true,
      }),
    ).toThrow();
  });

  it('validates status advancement and shipping update schemas', () => {
    expect(
      advancePurchaseStatusSchema.parse({
        expectedStatus: 'EXPORT_PREPARATION',
        vesselName: '  MV Tasman Star ',
        etaDate: '2027-01-15',
      }),
    ).toEqual({
      expectedStatus: 'EXPORT_PREPARATION',
      vesselName: 'MV Tasman Star',
      etaDate: '2027-01-15',
    });

    expect(() => updatePurchaseShippingSchema.parse({})).toThrow(/at least one shipping field/);
    expect(updatePurchaseShippingSchema.parse({ voyageNumber: null })).toEqual({ voyageNumber: null });
    expect(() => updatePurchaseShippingSchema.parse({ etaDate: 'not-a-date' })).toThrow();
  });

  it('validates purchase document attachment and query params', () => {
    expect(addPurchaseDocumentSchema.parse({ storedFileId: validUuid })).toEqual({
      storedFileId: validUuid,
      type: 'OTHER',
    });

    expect(
      listPurchasesQuerySchema.parse({
        status: 'PURCHASE_CONFIRMED',
        dealerId: validUuid,
        search: 'PUR-NZ',
      }),
    ).toMatchObject({
      status: 'PURCHASE_CONFIRMED',
      dealerId: [validUuid],
      search: 'PUR-NZ',
      limit: 25,
      sort: 'default',
    });

    // Frontend list parameters: numbered page, sort, multi-value filters, view tab.
    expect(
      listPurchasesQuerySchema.parse({
        page: '2',
        sort: 'price',
        dir: 'asc',
        fulfilment: 'SELF_COLLECTION,AUTOHUB_DELIVERY',
        view: 'ATTENTION',
        invoiceNeeded: 'true',
      }),
    ).toMatchObject({
      page: 2,
      sort: 'price',
      dir: 'asc',
      fulfilment: ['SELF_COLLECTION', 'AUTOHUB_DELIVERY'],
      view: 'ATTENTION',
      invoiceNeeded: true,
    });
    expect(() => listPurchasesQuerySchema.parse({ dealerId: 'not-a-uuid' })).toThrow(/UUID/);
    expect(() => listPurchasesQuerySchema.parse({ sort: 'colour' })).toThrow();
    expect(() => listPurchasesQuerySchema.parse({ fulfilment: 'PIGEON' })).toThrow(/fulfilment/);
  });
});
