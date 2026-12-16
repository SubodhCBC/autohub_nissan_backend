import { describe, expect, it } from 'vitest';
import { DEFAULT_PROGRAMME_SETTINGS } from '../pricing/pricing.defaults.js';
import { calculateLandedPrice } from '../pricing/pricing-calculator.js';
import { buildPurchaseConfirmationEmails } from './purchase-email.template.js';

describe('buildPurchaseConfirmationEmails', () => {
  const purchasedAt = new Date('2026-12-10T01:30:00Z');
  const priceSnapshot = calculateLandedPrice(1_500_000, 'Yokohama', DEFAULT_PROGRAMME_SETTINGS.pricing, purchasedAt);

  it('generates separate Party A (Nissan Japan) and Party B (Heiwa Auto) HTML emails with Autohub CC', () => {
    const messages = buildPurchaseConfirmationEmails(
      {
        purchaseNumber: 'PUR-NZ-2026-001',
        purchasedAt,
        vehicle: {
          year: 2023,
          make: 'Nissan',
          model: 'Note e-Power',
          grade: 'X',
          stockId: 'NIS-2026-0001',
          vinChassis: 'E13-000001',
          color: 'White',
          odometerKm: 14200,
          location: 'Yokohama Yard',
          japanLocation: 'Yokohama',
          modelCode: '6AA-E13',
          firstRegistration: '2023.04',
          auctionGrade: '4.5',
          auctionCondition: '4.5 B',
        },
        priceSnapshot,
        dealerName: 'Auckland Nissan Motors <Ltd>',
        dealerCode: 'NZ-AKL-01',
        purchasedByUserName: 'Jane Buyer',
        fulfilment: 'SELF_COLLECTION',
        termsVersion: 'v1.1 (Dec 2026)',
        portalOrigin: 'https://portal.nissan-autohub.co.nz',
      },
      DEFAULT_PROGRAMME_SETTINGS.email,
    );

    expect(messages).toHaveLength(2);
    const [partyA, partyB] = messages;

    expect(partyA!.to).toBe(DEFAULT_PROGRAMME_SETTINGS.email.nissanJapan.email);
    expect(partyB!.to).toBe(DEFAULT_PROGRAMME_SETTINGS.email.heiwaAuto.email);
    expect(partyA!.cc).toEqual([DEFAULT_PROGRAMME_SETTINGS.email.autohubCc.email]);
    expect(partyB!.cc).toEqual([DEFAULT_PROGRAMME_SETTINGS.email.autohubCc.email]);

    expect(partyA!.subject).toContain('PUR-NZ-2026-001');
    expect(partyA!.text).toContain('Please invoice Heiwa Auto (Party B) for this vehicle.');
    expect(partyA!.text).toContain('FOB (JPY):');
    expect(partyA!.text).toContain('$25,362.33');
    expect(partyA!.text).toContain('Chassis No.:     E13-000001');
    expect(partyA!.text).toContain('Model Code:      6AA-E13');
    expect(partyA!.text).toContain('First reg.:      2023.04');
    expect(partyA!.text).toContain('Auction grade:   4.5 B');
    expect(partyA!.text).toContain('Japan location:  Yokohama');
    expect(partyA!.html).toContain('Auction Grade / Condition');

    expect(partyB!.text).toContain('Nissan Japan (Party A) will invoice you for this vehicle.');
    expect(partyB!.html).toContain('Auckland Nissan Motors &lt;Ltd&gt;');
    expect(partyB!.html).toContain('https://portal.nissan-autohub.co.nz/nissan-logo-white.png');
  });

  it('omits the remote header logo when portalOrigin is missing or non-HTTPS', () => {
    const [partyA] = buildPurchaseConfirmationEmails(
      {
        purchaseNumber: 'PUR-NZ-2026-002',
        purchasedAt,
        vehicle: {
          year: 2022,
          make: 'Nissan',
          model: 'Leaf',
          grade: 'G',
          stockId: 'NIS-2026-0002',
          vinChassis: 'ZE1-000002',
          color: 'Silver',
          odometerKm: 9000,
          location: 'Kobe Yard',
          japanLocation: 'Kobe',
          modelCode: null,
          firstRegistration: null,
          auctionGrade: '4',
          auctionCondition: null,
        },
        priceSnapshot,
        dealerName: 'Wellington Motors',
        dealerCode: 'NZ-WLG-02',
        purchasedByUserName: 'Alex Buyer',
        fulfilment: 'AUTOHUB_DELIVERY',
        termsVersion: 'v1.1',
        portalOrigin: 'http://localhost:3000',
      },
      DEFAULT_PROGRAMME_SETTINGS.email,
    );

    expect(partyA!.html).not.toContain('nissan-logo-white.png');
    // Without the NPS fields the email falls back to the year and the plain auction grade.
    expect(partyA!.text).not.toContain('Model Code');
    expect(partyA!.text).toContain('First reg.:      2022');
    expect(partyA!.text).toContain('Auction grade:   4');
  });
});
