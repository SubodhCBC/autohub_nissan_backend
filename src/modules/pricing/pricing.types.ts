import type { ComplianceCentreId, FulfilmentMethod } from '../../generated/prisma/enums.js';

export interface AgentFeeBracket {
  readonly id: string;
  readonly minCarCostJPY: number;
  readonly agentFeeJPY: number;
}

export interface LocationCharge {
  readonly id: string;
  readonly location: string;
  readonly chargeJPY: number;
}

export interface ComponentBItem {
  readonly id: string;
  readonly label: string;
  readonly amountNZD: number;
}

export interface PricingConfig {
  readonly agentFeeBrackets: readonly AgentFeeBracket[];
  readonly locationCharges: readonly LocationCharge[];
  /** Exchange rate entered as 1 NZD = X JPY. JPY is divided by this value. */
  readonly jpyPerNzd: number;
  readonly declaredFreightNZD: number;
  /** Rate applied to the customs value (e.g. 0.15 for 15%). */
  readonly customsRate: number;
  readonly componentBItems: readonly ComponentBItem[];
}

export interface ComplianceCentre {
  readonly id: ComplianceCentreId;
  readonly name: string;
  readonly city: string;
  readonly address: string;
}

export interface DeliveryRate {
  readonly id: string;
  readonly complianceCentreId: ComplianceCentreId;
  readonly dealerLocation: string;
  readonly rateNZD: number;
}

export interface ComponentCConfig {
  readonly complianceCentres: readonly ComplianceCentre[];
  readonly deliveryRates: readonly DeliveryRate[];
}

export interface EmailRecipient {
  readonly name: string;
  readonly email: string;
}

export interface EmailConfig {
  readonly nissanJapan: EmailRecipient;
  readonly heiwaAuto: EmailRecipient;
  readonly autohubCc: EmailRecipient;
  /** Told when a dealership registers and waits for approval. */
  readonly nissanFinancialServices: EmailRecipient;
  /** Told when a dealership registers and waits for approval. */
  readonly nissanNz: EmailRecipient;
}

export interface ProgrammeSettingsSnapshot {
  readonly pricing: PricingConfig;
  readonly componentC: ComponentCConfig;
  readonly email: EmailConfig;
  readonly listingHours: number;
  readonly termsVersion: string;
}

export interface ChargeLine {
  readonly id: string;
  readonly label: string;
  readonly amountNZD: number;
}

export interface LandedPriceBreakdown {
  readonly carCostJPY: number;
  readonly agentFeeJPY: number;
  /** Null when the vehicle has no Japan location yet: the location charge is then 0. */
  readonly japanLocation: string | null;
  readonly locationChargeJPY: number;
  readonly fobJPY: number;
  readonly jpyPerNzd: number;
  readonly fobNZD: number;
  readonly declaredFreightNZD: number;
  readonly customsValueNZD: number;
  readonly customsRate: number;
  readonly customsAmountNZD: number;
  readonly componentBItems: readonly ComponentBItem[];
  readonly componentBItemsTotalNZD: number;
  readonly componentANZD: number;
  readonly componentBNZD: number;
  readonly totalBuyPriceNZD: number;
  readonly calculatedAt: string;
}

export interface ComponentCBreakdown {
  readonly fulfilment: FulfilmentMethod;
  readonly complianceCentreId?: ComplianceCentreId;
  readonly complianceCentreName?: string;
  readonly dealerLocation: string;
  /** null when no rate is loaded for this centre/location pair yet. */
  readonly deliveryNZD: number | null;
  readonly vehicleCharges: readonly ChargeLine[];
  readonly totalNZD: number;
}
