import { Injectable } from '@nestjs/common';
import type { ComplianceCentreId, FulfilmentMethod } from '../../generated/prisma/enums.js';
import {
  calculateComponentC,
  calculateLandedPrice,
  findDeliveryRate,
  nearestComplianceCentre,
} from './pricing-calculator.js';
import type {
  ChargeLine,
  ComponentCBreakdown,
  ComponentCConfig,
  DeliveryRate,
  LandedPriceBreakdown,
  PricingConfig,
} from './pricing.types.js';

/** Injectable wrapper around the deterministic pricing and compliance-centre math. */
@Injectable()
export class PricingService {
  calculateLandedPrice(
    carCostJPY: number,
    japanLocation: string | null,
    config: PricingConfig,
    calculatedAt?: Date,
  ): LandedPriceBreakdown {
    return calculateLandedPrice(carCostJPY, japanLocation, config, calculatedAt);
  }

  calculateComponentC(
    vehicleCharges: readonly ChargeLine[],
    dealer: { readonly location: string; readonly complianceCentreId?: ComplianceCentreId | null },
    fulfilment: FulfilmentMethod,
    componentC: ComponentCConfig,
  ): ComponentCBreakdown {
    return calculateComponentC(vehicleCharges, dealer, fulfilment, componentC);
  }

  nearestComplianceCentre(
    dealer: { readonly location: string; readonly region: string },
    componentC: ComponentCConfig,
  ): ComplianceCentreId | undefined {
    return nearestComplianceCentre(dealer, componentC);
  }

  findDeliveryRate(
    componentC: ComponentCConfig,
    centreId: ComplianceCentreId | null | undefined,
    dealerLocation: string | null | undefined,
  ): DeliveryRate | undefined {
    return findDeliveryRate(componentC, centreId, dealerLocation);
  }
}
