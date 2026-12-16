import { describe, expect, it } from 'vitest';
import {
  calculateComponentC,
  calculateLandedPrice,
  lookupAgentFeeJPY,
  nearestComplianceCentre,
} from './pricing-calculator.js';
import { DEFAULT_PRICING_CONFIG, DEFAULT_PROGRAMME_SETTINGS } from './pricing.defaults.js';

describe('pricing calculator', () => {
  it('reproduces the brief §4 worked example (NZD 25,362.33)', () => {
    const breakdown = calculateLandedPrice(1_500_000, 'Yokohama', DEFAULT_PRICING_CONFIG, new Date('2026-12-01T00:00:00Z'));

    expect(breakdown.agentFeeJPY).toBe(100_000);
    expect(breakdown.locationChargeJPY).toBe(50_000);
    expect(breakdown.fobJPY).toBe(1_650_000);
    expect(breakdown.fobNZD).toBe(18_333.33);
    expect(breakdown.customsValueNZD).toBe(19_533.33);
    expect(breakdown.customsAmountNZD).toBe(2_930);
    expect(breakdown.componentBItemsTotalNZD).toBe(2_899);
    expect(breakdown.componentANZD).toBe(18_333.33);
    expect(breakdown.componentBNZD).toBe(7_029);
    expect(breakdown.totalBuyPriceNZD).toBe(25_362.33);
  });

  it('assigns bracket boundary car costs to the higher bracket', () => {
    const { agentFeeBrackets } = DEFAULT_PRICING_CONFIG;
    expect(lookupAgentFeeJPY(999_999, agentFeeBrackets)).toBe(70_000);
    expect(lookupAgentFeeJPY(1_000_000, agentFeeBrackets)).toBe(100_000);
    expect(lookupAgentFeeJPY(2_000_000, agentFeeBrackets)).toBe(130_000);
    expect(lookupAgentFeeJPY(3_000_000, agentFeeBrackets)).toBe(160_000);
  });

  it('matches Japan locations case-insensitively and falls back to 0 when unconfigured', () => {
    const kobe = calculateLandedPrice(1_200_000, '  kobe ', DEFAULT_PRICING_CONFIG);
    expect(kobe.locationChargeJPY).toBe(55_000);

    const unknown = calculateLandedPrice(1_200_000, 'Sapporo', DEFAULT_PRICING_CONFIG);
    expect(unknown.locationChargeJPY).toBe(0);
  });

  it('calculates indicative Component C for self-collection and Autohub delivery', () => {
    const charges = [{ id: 'c1', label: 'Replacement tyres', amountNZD: 250 }];
    const { componentC } = DEFAULT_PROGRAMME_SETTINGS;

    const selfCollect = calculateComponentC(
      charges,
      { location: 'Tauranga', complianceCentreId: 'AKL' },
      'SELF_COLLECTION',
      componentC,
    );
    expect(selfCollect.deliveryNZD).toBe(0);
    expect(selfCollect.totalNZD).toBe(250);

    const delivered = calculateComponentC(
      charges,
      { location: 'Tauranga', complianceCentreId: 'AKL' },
      'AUTOHUB_DELIVERY',
      componentC,
    );
    expect(delivered.deliveryNZD).toBe(520);
    expect(delivered.totalNZD).toBe(770);

    const tbc = calculateComponentC(
      charges,
      { location: 'Whangarei', complianceCentreId: 'AKL' },
      'AUTOHUB_DELIVERY',
      componentC,
    );
    expect(tbc.deliveryNZD).toBeNull();
    expect(tbc.totalNZD).toBe(250);
  });

  it('maps dealers to the nearest compliance centre via town rate, city, or region (macron-insensitive)', () => {
    const { componentC } = DEFAULT_PROGRAMME_SETTINGS;
    expect(nearestComplianceCentre({ location: 'Hastings', region: "Hawke's Bay" }, componentC)).toBe('WLG');
    expect(nearestComplianceCentre({ location: 'Whangarei', region: 'Northland' }, componentC)).toBe('AKL');
    expect(nearestComplianceCentre({ location: 'Feilding', region: 'Manawatū-Whanganui' }, componentC)).toBe('WLG');
    expect(nearestComplianceCentre({ location: 'Greymouth', region: 'West Coast' }, componentC)).toBe('NSN');
    expect(nearestComplianceCentre({ location: 'Queenstown', region: 'Otago' }, componentC)).toBe('CHC');
  });
});
