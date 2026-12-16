import type { DealerStatus, PurchaseStatus, VehicleStatus } from '../../generated/prisma/enums.js';

export interface SearchVehicleHit {
  readonly id: string;
  readonly stockId: string;
  readonly vinChassis: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly grade: string;
  readonly odometerKm: number;
  readonly status: VehicleStatus;
  /** Total Buy Price (Components A + B), the price every dealer sees. */
  readonly totalBuyPriceNZD: number;
  /** 5-minute signed URL of the first photo, or its external link; null if none is viewable. */
  readonly imageUrl: string | null;
}

export interface SearchPurchaseHit {
  readonly id: string;
  readonly purchaseNumber: string;
  readonly status: PurchaseStatus;
  readonly purchasedAt: Date;
  readonly totalBuyPriceNZD: number;
  readonly vehicle: {
    readonly year: number;
    readonly make: string;
    readonly model: string;
    readonly grade: string;
    readonly stockId: string;
    readonly vinChassis: string;
  };
  /** Present for staff and Heiwa Auto; a dealer's own purchases leave it out. */
  readonly dealer?: { readonly dealerCode: string; readonly legalTradingName: string };
}

export interface SearchDealerHit {
  readonly id: string;
  readonly dealerCode: string;
  readonly legalTradingName: string;
  readonly location: string;
  readonly region: string;
  readonly status: DealerStatus;
}

/**
 * Header quick search. A group the caller may not see is left out entirely, so the UI can tell
 * "no permission" (missing) from "no match" (empty array).
 */
export interface GlobalSearchResponse {
  readonly terms: readonly string[];
  /** Dealers: live Buy Now listings only. Staff: every vehicle. */
  readonly vehicles?: readonly SearchVehicleHit[];
  /** Dealers: their dealership's purchases (RLS). Staff and Heiwa Auto: all. */
  readonly purchases?: readonly SearchPurchaseHit[];
  readonly dealers?: readonly SearchDealerHit[];
}
