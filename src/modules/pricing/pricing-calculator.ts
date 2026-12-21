import type { ComplianceCentreId, FulfilmentMethod } from '../../generated/prisma/enums.js';
import { DEFAULT_PRICING_CONFIG } from './pricing.defaults.js';
import type {
  AgentFeeBracket,
  ChargeLine,
  ComponentCBreakdown,
  ComponentCConfig,
  DeliveryRate,
  LandedPriceBreakdown,
  PricingConfig,
} from './pricing.types.js';

/** Rounds monetary values to 2 decimal places at each formula step. */
export const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/** Normalises NZ town/region names (strips macrons/diacritics, normalises apostrophes, lower-cases). */
export function normalizePlace(place: string | undefined | null): string {
  return (place ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .trim()
    .toLowerCase();
}

const REGION_CENTRE: Readonly<Record<string, ComplianceCentreId>> = {
  northland: 'AKL',
  auckland: 'AKL',
  waikato: 'AKL',
  'bay of plenty': 'AKL',
  gisborne: 'WLG',
  "hawke's bay": 'WLG',
  taranaki: 'WLG',
  'manawatu-whanganui': 'WLG',
  wellington: 'WLG',
  tasman: 'NSN',
  nelson: 'NSN',
  marlborough: 'NSN',
  'west coast': 'NSN',
  canterbury: 'CHC',
  otago: 'CHC',
  southland: 'CHC',
};

/** Picks the bracket with the largest `minCarCostJPY <= carCostJPY` (edges go to the higher bracket). */
export function lookupAgentFeeJPY(carCostJPY: number, brackets: readonly AgentFeeBracket[]): number {
  const sorted = [...brackets].sort((a, b) => a.minCarCostJPY - b.minCarCostJPY);
  let fee = sorted[0]?.agentFeeJPY ?? 0;
  for (const bracket of sorted) {
    if (carCostJPY >= bracket.minCarCostJPY) fee = bracket.agentFeeJPY;
  }
  return fee;
}

/** The Settings charge for a Japan location; 0 when the location is not set or not configured. */
export function lookupLocationChargeJPY(japanLocation: string | null, config: PricingConfig): number {
  if (japanLocation === null) return 0;
  const needle = japanLocation.trim().toLowerCase();
  const match = config.locationCharges.find((item) => item.location.trim().toLowerCase() === needle);
  return match ? match.chargeJPY : 0;
}

/**
 * Landed cost engine (client brief v1.1 §4):
 *   1. Agent fee      = bracket lookup on car cost (edge value goes to higher bracket)
 *   2. FOB (JPY)      = carCostJPY + agentFeeJPY + locationChargeJPY
 *   3. FOB (NZD)      = round2(fobJPY / jpyPerNzd)   [Component A]
 *   4. Customs value  = round2(fobNZD + declaredFreightNZD)
 *   5. Customs amount = round2(customsValueNZD * customsRate)
 *   6. Component B    = round2(declaredFreightNZD + customsAmountNZD + sum(componentBItems))
 *   7. Total Buy Price = round2(componentANZD + componentBNZD)
 */
export function calculateLandedPrice(
  carCostJPY: number,
  japanLocation: string | null,
  config: PricingConfig = DEFAULT_PRICING_CONFIG,
  calculatedAt: Date = new Date(),
): LandedPriceBreakdown {
  const agentFeeJPY = lookupAgentFeeJPY(carCostJPY, config.agentFeeBrackets);
  const locationChargeJPY = lookupLocationChargeJPY(japanLocation, config);
  const fobJPY = carCostJPY + agentFeeJPY + locationChargeJPY;
  const jpyPerNzd = config.jpyPerNzd > 0 ? config.jpyPerNzd : 1;
  const fobNZD = round2(fobJPY / jpyPerNzd);
  const declaredFreightNZD = round2(config.declaredFreightNZD);
  const customsValueNZD = round2(fobNZD + declaredFreightNZD);
  const customsAmountNZD = round2(customsValueNZD * config.customsRate);
  const componentBItemsTotalNZD = round2(config.componentBItems.reduce((sum, item) => sum + item.amountNZD, 0));

  const componentANZD = fobNZD;
  const componentBNZD = round2(declaredFreightNZD + customsAmountNZD + componentBItemsTotalNZD);

  return {
    carCostJPY,
    agentFeeJPY,
    japanLocation,
    locationChargeJPY,
    fobJPY,
    jpyPerNzd,
    fobNZD,
    declaredFreightNZD,
    customsValueNZD,
    customsRate: config.customsRate,
    customsAmountNZD,
    componentBItems: config.componentBItems.map((item) => ({ ...item })),
    componentBItemsTotalNZD,
    componentANZD,
    componentBNZD,
    totalBuyPriceNZD: round2(componentANZD + componentBNZD),
    calculatedAt: calculatedAt.toISOString(),
  };
}

export function findDeliveryRate(
  componentC: ComponentCConfig,
  centreId: ComplianceCentreId | null | undefined,
  dealerLocation: string | null | undefined,
): DeliveryRate | undefined {
  if (!centreId) return undefined;
  const town = normalizePlace(dealerLocation);
  return componentC.deliveryRates.find(
    (rate) => rate.complianceCentreId === centreId && normalizePlace(rate.dealerLocation) === town,
  );
}

/**
 * Resolves the nearest compliance centre from the dealer's town and region:
 *   1. configured delivery rate for `dealer.location`
 *   2. compliance centre located in `dealer.location`
 *   3. NZ region -> centre mapping
 */
export function nearestComplianceCentre(
  dealer: { readonly location: string; readonly region: string },
  componentC: ComponentCConfig,
): ComplianceCentreId | undefined {
  const town = normalizePlace(dealer.location);
  const rate = componentC.deliveryRates.find((item) => normalizePlace(item.dealerLocation) === town);
  if (rate) return rate.complianceCentreId;

  const inTown = componentC.complianceCentres.find((centre) => normalizePlace(centre.city) === town);
  if (inTown) return inTown.id;

  const byRegion = REGION_CENTRE[normalizePlace(dealer.region)];
  return byRegion && componentC.complianceCentres.some((centre) => centre.id === byRegion) ? byRegion : undefined;
}

export function calculateComponentC(
  vehicleCharges: readonly ChargeLine[],
  dealer: { readonly location: string; readonly complianceCentreId?: ComplianceCentreId | null },
  fulfilment: FulfilmentMethod,
  componentC: ComponentCConfig,
): ComponentCBreakdown {
  const centre = componentC.complianceCentres.find((item) => item.id === dealer.complianceCentreId);
  let deliveryNZD: number | null = 0;
  if (fulfilment === 'AUTOHUB_DELIVERY') {
    const rate = findDeliveryRate(componentC, dealer.complianceCentreId, dealer.location);
    deliveryNZD = rate ? round2(rate.rateNZD) : null;
  }
  const clonedCharges = vehicleCharges.map((charge) => ({ ...charge }));
  const totalNZD = round2((deliveryNZD ?? 0) + clonedCharges.reduce((sum, charge) => sum + charge.amountNZD, 0));

  return {
    fulfilment,
    complianceCentreId: centre?.id,
    complianceCentreName: centre?.name,
    dealerLocation: dealer.location,
    deliveryNZD,
    vehicleCharges: clonedCharges,
    totalNZD,
  };
}
