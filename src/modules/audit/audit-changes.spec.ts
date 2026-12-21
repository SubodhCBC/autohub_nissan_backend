import { describe, expect, it } from 'vitest';
import { auditChangesOf, changesMetadata, deepChanges, fieldChanges, fieldLabel, MAX_AUDIT_CHANGES } from './audit-changes.js';

describe('fieldChanges', () => {
  it('records only the fields whose value changed', () => {
    const before = { address: '1 Old St', region: 'Auckland', phone: '021 000' };
    const after = { address: '2 New St', region: 'Auckland', phone: '021 000' };
    expect(fieldChanges(before, after, ['address', 'region'])).toEqual([
      { field: 'address', from: '1 Old St', to: '2 New St' },
    ]);
  });

  it('skips fields that are not on both rows and formats dates and lists', () => {
    const before = { etaDate: new Date('2026-12-01T00:00:00.000Z'), knownDefects: ['Dent'] };
    const after = { etaDate: new Date('2026-12-09T00:00:00.000Z'), knownDefects: ['Dent', 'Scratch'], images: [] };
    expect(fieldChanges(before, after, ['etaDate', 'knownDefects', 'images'])).toEqual([
      { field: 'etaDate', from: '2026-12-01', to: '2026-12-09' },
      { field: 'knownDefects', from: 'Dent', to: 'Dent, Scratch' },
    ]);
  });
});

describe('deepChanges', () => {
  const settings = (freight: number, items: Array<{ id: string; label: string; amountNZD: number }>) => ({
    listingHours: 72,
    pricing: { customsRate: 0.15, declaredFreightNZD: freight, componentBItems: items },
  });

  it('matches list items by id and names them', () => {
    const before = settings(1200, [
      { id: 'a', label: 'Freight', amountNZD: 100 },
      { id: 'b', label: 'Cleaning', amountNZD: 50 },
    ]);
    const after = settings(1300, [
      { id: 'b', label: 'Cleaning', amountNZD: 50 },
      { id: 'a', label: 'Freight', amountNZD: 120 },
      { id: 'c', label: 'Wash', amountNZD: 30 },
    ]);
    expect(deepChanges(before, after)).toEqual([
      { field: 'pricing.declaredFreightNZD', from: 1200, to: 1300 },
      { field: 'pricing.componentBItems[Freight].amountNZD', from: 100, to: 120 },
      { field: 'pricing.componentBItems[Wash]', from: null, to: 'label: Wash, amountNZD: 30' },
    ]);
  });

  it('reports a removed item and nothing for an unchanged object', () => {
    const before = settings(1200, [{ id: 'a', label: 'Freight', amountNZD: 100 }]);
    expect(deepChanges(before, settings(1200, []))).toEqual([
      { field: 'pricing.componentBItems[Freight]', from: 'label: Freight, amountNZD: 100', to: null },
    ]);
    expect(deepChanges(before, structuredClone(before))).toEqual([]);
  });

  it('caps the number of changes and flags the cut', () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`k${i}`, n]));
    const changes = deepChanges(many(1), many(2));
    expect(changes).toHaveLength(MAX_AUDIT_CHANGES);
    expect(changesMetadata(changes)).toMatchObject({ changesTruncated: true });
    expect(changesMetadata([])).toEqual({});
  });
});

describe('auditChangesOf', () => {
  it('returns recorded changes with labels', () => {
    expect(
      auditChangesOf({ changes: [{ field: 'pricing.customsRate', from: 0.15, to: 0.17 }] }),
    ).toEqual([{ field: 'pricing.customsRate', label: 'Pricing › Customs rate', from: 0.15, to: 0.17 }]);
  });

  it('reads the from/to pairs of rows written before changes were recorded', () => {
    expect(auditChangesOf({ purchaseNumber: 'P-1', fromStatus: 'ARRIVED_NZ', toStatus: 'AT_COMPLIANCE' })).toEqual([
      { field: 'status', label: 'Status', from: 'ARRIVED_NZ', to: 'AT_COMPLIANCE' },
    ]);
    expect(auditChangesOf({ roleFrom: 'DEALER', roleTo: 'AUTOHUB_ADMIN' })).toEqual([
      { field: 'role', label: 'Role', from: 'DEALER', to: 'AUTOHUB_ADMIN' },
    ]);
  });

  it('ignores malformed entries and non-object metadata', () => {
    expect(auditChangesOf({ changes: [{ field: 'x', from: { a: 1 }, to: 1 }, 'junk'] })).toEqual([]);
    expect(auditChangesOf(null)).toEqual([]);
    expect(auditChangesOf({ mfaMethod: 'email-otp' })).toEqual([]);
  });
});

describe('fieldLabel', () => {
  it('turns a path into readable words', () => {
    expect(fieldLabel('pricing.componentBItems[Freight].amountNZD')).toBe(
      'Pricing › Component B items › Freight › Amount (NZD)',
    );
    expect(fieldLabel('componentC.deliveryRates[AKL → Hamilton].rateNZD')).toBe(
      'Component C › Delivery rates › AKL → Hamilton › Rate (NZD)',
    );
    expect(fieldLabel('primaryContactEmail')).toBe('Primary contact email');
    expect(fieldLabel('jpyPerNzd')).toBe('Exchange rate (JPY per 1 NZD)');
  });
});
