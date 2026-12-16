import { describe, expect, it } from 'vitest';
import {
  adminUpdateDealerSchema,
  approveDealerSchema,
  registerDealerSchema,
  resubmitDealerSchema,
  stopDealerPurchasingSchema,
} from './dealers.schemas.js';

describe('dealers schemas', () => {
  const validRegistration = {
    legalTradingName: "Hawke's Bay Nissan Hastings Ltd",
    dealerCode: 'NZ-NIS-HST08',
    nzbn: '9429041175302',
    address: '301 Heretaunga Street West, Hastings 4122',
    location: 'Hastings',
    region: "Hawke's Bay",
    primaryContactName: 'Mere Tipene',
    primaryContactEmail: '  Mere.Tipene@HBNissan.co.nz ',
    primaryContactPhone: '+64 6 878 4100',
    cvsOption: 'AUTOHUB_MANAGED',
    termsAccepted: true,
  };

  it('validates registration and normalises email', () => {
    const parsed = registerDealerSchema.parse(validRegistration);
    expect(parsed.primaryContactEmail).toBe('mere.tipene@hbnissan.co.nz');
    expect(parsed.nzbn).toBe('9429041175302');
  });

  it('rejects invalid NZBN, unaccepted terms, or unknown fields on registration', () => {
    expect(() => registerDealerSchema.parse({ ...validRegistration, nzbn: '12345' })).toThrow(/13 digits/);
    expect(() => registerDealerSchema.parse({ ...validRegistration, termsAccepted: false })).toThrow();
    expect(() => registerDealerSchema.parse({ ...validRegistration, role: 'AUTOHUB_ADMIN' })).toThrow();
  });

  it('requires a note when resubmitting a returned application', () => {
    expect(() => resubmitDealerSchema.parse({ address: '123 Main St', note: '   ' })).toThrow();
    expect(resubmitDealerSchema.parse({ address: '123 Main St', note: 'Updated address' }).note).toBe('Updated address');
  });

  it('rejects empty admin updates and non-reviewable statuses', () => {
    expect(() => adminUpdateDealerSchema.parse({})).toThrow();
    expect(() => adminUpdateDealerSchema.parse({ status: 'REJECTED' })).toThrow();
  });

  it('takes an optional compliance centre on approval and an optional reason on a purchase stop', () => {
    expect(approveDealerSchema.parse({})).toEqual({});
    expect(approveDealerSchema.parse({ complianceCentreId: 'AKL' }).complianceCentreId).toBe('AKL');
    expect(() => approveDealerSchema.parse({ complianceCentreId: 'XYZ' })).toThrow();
    expect(stopDealerPurchasingSchema.parse({})).toEqual({});
    expect(stopDealerPurchasingSchema.parse({ reason: '  Credit review ' }).reason).toBe('Credit review');
    expect(() => stopDealerPurchasingSchema.parse({ reason: '' })).toThrow();
  });
});
