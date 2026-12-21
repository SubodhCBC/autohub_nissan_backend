import type {
  ComplianceCentreId,
  FileStatus,
  FulfilmentMethod,
  PurchaseDocumentType,
  PurchaseStatus,
} from '../../generated/prisma/enums.js';
import type { ComponentCBreakdown, LandedPriceBreakdown } from '../pricing/pricing.types.js';
import type { PurchaseWithRelations } from './purchases.repository.js';

export interface PurchaseStepResponse {
  readonly status: PurchaseStatus;
  readonly label: string;
  readonly completedAt: Date | null;
  readonly notes: string | null;
  readonly updatedBy: string | null;
}

export interface PurchaseDocumentResponse {
  readonly id: string;
  readonly storedFileId: string;
  readonly name: string;
  readonly type: PurchaseDocumentType;
  readonly status: FileStatus;
  readonly url: string | null;
  readonly uploadedAt: Date;
  readonly uploadedBy: string;
}

export interface PurchaseVehicleSummary {
  readonly id: string;
  readonly stockId: string;
  readonly vinChassis: string;
  readonly make: string;
  readonly model: string;
  readonly grade: string;
  readonly year: number;
  readonly odometerKm: number;
  readonly odometerUnit: string;
  readonly transmission: string | null;
  readonly color: string;
  readonly fuelType: string;
  readonly driveType: string | null;
  readonly engineCc: number | null;
  readonly auctionGrade: string | null;
  readonly interiorGrade: string | null;
  readonly exteriorGrade: string | null;
  readonly lotNo: string | null;
  readonly modelCode: string | null;
  readonly doors: number | null;
  readonly firstRegistration: string | null;
  readonly inspectionExpiry: string | null;
  readonly vehicleHistory: string | null;
  readonly auctionCondition: string | null;
  readonly remarks: string | null;
  readonly location: string;
  readonly japanLocation: string | null;
  readonly conditionReportUrl: string | null;
  readonly knownDefects: readonly string[];
  readonly images: readonly { readonly id: string; readonly url: string | null; readonly status: FileStatus | null }[];
}

export interface PurchaseDealerSummary {
  readonly id: string;
  readonly dealerCode: string;
  readonly legalTradingName: string;
  readonly address: string;
  readonly location: string;
  readonly region: string;
  readonly complianceCentreId: ComplianceCentreId | null;
  readonly primaryContactName?: string;
  readonly primaryContactEmail?: string;
  readonly primaryContactPhone?: string;
}

export interface DealerPurchasePriceSummary {
  readonly totalBuyPriceNZD: number;
  readonly calculatedAt: string;
}

export interface PurchaseResponse {
  readonly id: string;
  readonly purchaseNumber: string;
  readonly vehicleId: string;
  readonly vehicle: PurchaseVehicleSummary & { readonly carCostJPY?: number };
  readonly dealerId: string;
  readonly dealer: PurchaseDealerSummary;
  readonly purchasedByUserId: string;
  readonly purchasedByUserName: string;
  readonly purchasedAt: Date;
  readonly priceSnapshot: LandedPriceBreakdown | DealerPurchasePriceSummary;
  readonly componentC: ComponentCBreakdown;
  readonly fulfilment: FulfilmentMethod;
  readonly deliveryAddress: string;
  readonly termsVersion: string;
  readonly status: PurchaseStatus;
  readonly statusHistory: readonly PurchaseStepResponse[];
  readonly documents: readonly PurchaseDocumentResponse[];
  readonly vesselName: string | null;
  readonly voyageNumber: string | null;
  readonly etaDate: Date | null;
}

export function toPurchaseResponse(
  purchase: PurchaseWithRelations,
  options: {
    readonly includeFullPricing: boolean;
    readonly includeDealerContact: boolean;
    readonly purchasedByUserName?: string;
    readonly vehicleImages: readonly { readonly id: string; readonly url: string | null; readonly status: FileStatus | null }[];
    readonly documents: readonly PurchaseDocumentResponse[];
  },
): PurchaseResponse {
  const fullPrice = purchase.priceSnapshot as unknown as LandedPriceBreakdown;
  const componentC = purchase.componentC as unknown as ComponentCBreakdown;
  const v = purchase.vehicle;
  const d = purchase.dealer;
  const purchasedByUserName =
    options.purchasedByUserName ??
    purchase.statusHistory.find((s) => s.status === 'PURCHASE_CONFIRMED')?.updatedBy ??
    'Authorized Dealer User';

  return {
    id: purchase.id,
    purchaseNumber: purchase.purchaseNumber,
    vehicleId: purchase.vehicleId,
    vehicle: {
      id: v.id,
      stockId: v.stockId,
      vinChassis: v.vinChassis,
      make: v.make,
      model: v.model,
      grade: v.grade,
      year: v.year,
      odometerKm: v.odometerKm,
      odometerUnit: v.odometerUnit,
      transmission: v.transmission,
      color: v.color,
      fuelType: v.fuelType,
      driveType: v.driveType,
      engineCc: v.engineCc,
      auctionGrade: v.auctionGrade,
      interiorGrade: v.interiorGrade,
      exteriorGrade: v.exteriorGrade,
      lotNo: v.lotNo,
      modelCode: v.modelCode,
      doors: v.doors,
      firstRegistration: v.firstRegistration,
      inspectionExpiry: v.inspectionExpiry,
      vehicleHistory: v.vehicleHistory,
      auctionCondition: v.auctionCondition,
      remarks: v.remarks,
      location: v.location,
      japanLocation: v.japanLocation,
      conditionReportUrl: v.conditionReportUrl,
      knownDefects: v.knownDefects,
      images: options.vehicleImages,
      ...(options.includeFullPricing ? { carCostJPY: v.carCostJPY } : {}),
    },
    dealerId: purchase.dealerId,
    dealer: {
      id: d.id,
      dealerCode: d.dealerCode,
      legalTradingName: d.legalName,
      address: d.address,
      location: d.location,
      region: d.region,
      complianceCentreId: d.complianceCentreId,
      ...(options.includeDealerContact
        ? {
            primaryContactName: d.primaryContactName,
            primaryContactEmail: d.primaryContactEmail,
            primaryContactPhone: d.primaryContactPhone,
          }
        : {}),
    },
    purchasedByUserId: purchase.purchasedByUserId,
    purchasedByUserName,
    purchasedAt: purchase.purchasedAt,
    priceSnapshot: options.includeFullPricing
      ? fullPrice
      : { totalBuyPriceNZD: fullPrice.totalBuyPriceNZD, calculatedAt: fullPrice.calculatedAt },
    componentC,
    fulfilment: purchase.fulfilment,
    deliveryAddress: purchase.deliveryAddress,
    termsVersion: purchase.termsVersion,
    status: purchase.status,
    statusHistory: purchase.statusHistory.map((step) => ({
      status: step.status,
      label: step.label,
      completedAt: step.completedAt,
      notes: step.notes,
      updatedBy: step.updatedBy,
    })),
    documents: options.documents,
    vesselName: purchase.vesselName,
    voyageNumber: purchase.voyageNumber,
    etaDate: purchase.etaDate,
  };
}
