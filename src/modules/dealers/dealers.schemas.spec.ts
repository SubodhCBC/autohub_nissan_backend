import { describe, expect, it } from 'vitest';
import {
  approveDealerSchema,
  liftNoteSchema,
  registerDealerSchema,
  restrictDealerUserSchema,
  resubmitDealerSchema,
  stopDealerPurchasingSchema,
  updateDealerSchema,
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

  it('rejects empty updates and status changes (suspension has its own endpoints)', () => {
    expect(() => updateDealerSchema.parse({})).toThrow();
    expect(() => updateDealerSchema.parse({ status: 'SUSPENDED' })).toThrow();
    expect(updateDealerSchema.parse({ complianceCentreId: 'AKL' })).toEqual({ complianceCentreId: 'AKL' });
  });

  it('takes an optional body on approval and requires a reason to restrict', () => {
    expect(approveDealerSchema.parse(undefined)).toBeUndefined();
    expect(approveDealerSchema.parse({ complianceCentreId: 'AKL' })?.complianceCentreId).toBe('AKL');
    expect(() => approveDealerSchema.parse({ complianceCentreId: 'XYZ' })).toThrow();
    expect(() => stopDealerPurchasingSchema.parse({})).toThrow(/Give a reason/);
    expect(stopDealerPurchasingSchema.parse({ reason: '  Credit review ' }).reason).toBe('Credit review');
    expect(() => stopDealerPurchasingSchema.parse({ reason: ' ' })).toThrow(/Give a reason/);
    expect(liftNoteSchema.parse(undefined)).toBeUndefined();
    expect(liftNoteSchema.parse({ note: 'Cleared' })).toEqual({ note: 'Cleared' });
    expect(restrictDealerUserSchema.parse({ email: ' Sam@Dealer.NZ ', reason: 'Left company' }).email).toBe('sam@dealer.nz');
  });
});
