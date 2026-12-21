import type { FileStatus, VehicleStatus } from '../../generated/prisma/enums.js';
import type { ChargeLine, ComponentCBreakdown, LandedPriceBreakdown } from '../pricing/pricing.types.js';
import type { VehicleWithRelations } from './vehicles.repository.js';

export interface VehicleImageResponse {
  readonly id: string;
  readonly sortOrder: number;
  readonly storedFileId: string | null;
  readonly status: FileStatus | null;
  readonly url: string | null;
}

export interface VehicleDocumentResponse {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly storedFileId: string | null;
  readonly status: FileStatus | null;
  readonly url: string | null;
  readonly size: string | null;
  readonly uploadedAt: Date;
}

export interface VehicleWithdrawalResponse {
  readonly automatic: boolean;
  readonly reason: string;
  readonly at: Date | null;
  readonly by: string | null;
}

export interface DealerComponentCPreview {
  readonly selfCollection: ComponentCBreakdown;
  readonly autohubDelivery: ComponentCBreakdown;
}

/** Dealer-facing vehicle shape: hides internal Japan costs, agent fees, FX rate and Component B breakdown. */
export interface DealerVehicleResponse {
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
  readonly fuelEconomy: string | null;
  /** Hatchback, Sedan, SUV, Wagon, MPV, Van, Ute or Kei. Set by the NFS Japan import; null for vehicles entered by hand. */
  readonly bodyType: string | null;
  readonly auctionGrade: string | null;
  readonly interiorGrade: string | null;
  readonly exteriorGrade: string | null;
  readonly lotNo: string | null;
  readonly modelCode: string | null;
  readonly doors: number | null;
  readonly meter: string | null;
  readonly firstRegistration: string | null;
  readonly inspectionExpiry: string | null;
  readonly welfareVehicle: string | null;
  readonly vehicleHistory: string | null;
  readonly auctionCondition: string | null;
  readonly remarks: string | null;
  readonly overallCondition: string | null;
  readonly conditionSummary: string | null;
  readonly inspectionDate: Date | null;
  readonly conditionReportUrl: string | null;
  readonly location: string;
  readonly japanLocation: string | null;
  readonly knownDefects: readonly string[];
  readonly images: readonly VehicleImageResponse[];
  readonly supportingDocuments: readonly VehicleDocumentResponse[];
  readonly vehicleCharges: readonly ChargeLine[];
  readonly totalBuyPriceNZD: number;
  readonly componentCPreview: DealerComponentCPreview | null;
  readonly status: VehicleStatus;
  readonly publishedAt: Date | null;
  readonly listingExpiresAt: Date | null;
  readonly soldAt: Date | null;
  readonly purchaseId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AdminVehicleResponse extends DealerVehicleResponse {
  readonly carCostJPY: number;
  readonly stockReference: string | null;
  /** Yard or bay in Japan where the vehicle is held (NFS Japan import). */
  readonly yardLocation: string | null;
  /** NFS Japan's own reference for the vehicle (NFS Japan import). */
  readonly nfsReference: string | null;
  readonly priceBreakdown: LandedPriceBreakdown;
  readonly withdrawal: VehicleWithdrawalResponse | null;
  readonly soldToDealerId: string | null;
  /** Internal Autohub note. Present only for Autohub staff; never sent to dealers or Heiwa Auto. */
  readonly memo?: string | null;
  /** Why the NFS Japan import wants an admin to check this vehicle. Autohub staff only. */
  readonly importFlag?: string | null;
  /** The import batch that last created or updated the vehicle; null if entered by hand. Autohub staff only. */
  readonly importBatchId?: string | null;
}

export type VehicleResponse = AdminVehicleResponse | DealerVehicleResponse;

export function toVehicleResponse(
  vehicle: VehicleWithRelations,
  options: {
    readonly includeInternalPricing: boolean;
    /** Autohub staff only. Ignored unless `includeInternalPricing` is also set. */
    readonly includeMemo?: boolean;
    readonly priceBreakdown: LandedPriceBreakdown;
    readonly images: readonly VehicleImageResponse[];
    readonly supportingDocuments: readonly VehicleDocumentResponse[];
    readonly componentCPreview: DealerComponentCPreview | null;
  },
): VehicleResponse {
  const charges: ChargeLine[] = vehicle.charges.map((c) => ({
    id: c.id,
    label: c.label,
    amountNZD: Number(c.amountNzd),
  }));

  const base: DealerVehicleResponse = {
    id: vehicle.id,
    stockId: vehicle.stockId,
    vinChassis: vehicle.vinChassis,
    make: vehicle.make,
    model: vehicle.model,
    grade: vehicle.grade,
    year: vehicle.year,
    odometerKm: vehicle.odometerKm,
    odometerUnit: vehicle.odometerUnit,
    transmission: vehicle.transmission,
    color: vehicle.color,
    fuelType: vehicle.fuelType,
    driveType: vehicle.driveType,
    engineCc: vehicle.engineCc,
    fuelEconomy: vehicle.fuelEconomy,
    bodyType: vehicle.bodyType,
    auctionGrade: vehicle.auctionGrade,
    interiorGrade: vehicle.interiorGrade,
    exteriorGrade: vehicle.exteriorGrade,
    lotNo: vehicle.lotNo,
    modelCode: vehicle.modelCode,
    doors: vehicle.doors,
    meter: vehicle.meter,
    firstRegistration: vehicle.firstRegistration,
    inspectionExpiry: vehicle.inspectionExpiry,
    welfareVehicle: vehicle.welfareVehicle,
    vehicleHistory: vehicle.vehicleHistory,
    auctionCondition: vehicle.auctionCondition,
    remarks: vehicle.remarks,
    overallCondition: vehicle.overallCondition,
    conditionSummary: vehicle.conditionSummary,
    inspectionDate: vehicle.inspectionDate,
    conditionReportUrl: vehicle.conditionReportUrl,
    location: vehicle.location,
    japanLocation: vehicle.japanLocation,
    knownDefects: vehicle.knownDefects,
    images: options.images,
    supportingDocuments: options.supportingDocuments,
    vehicleCharges: charges,
    totalBuyPriceNZD: options.priceBreakdown.totalBuyPriceNZD,
    componentCPreview: options.componentCPreview,
    status: vehicle.status,
    publishedAt: vehicle.publishedAt,
    listingExpiresAt: vehicle.listingExpiresAt,
    soldAt: vehicle.soldAt,
    purchaseId: vehicle.purchase?.id ?? null,
    createdAt: vehicle.createdAt,
    updatedAt: vehicle.updatedAt,
  };

  if (!options.includeInternalPricing) return base;

  return {
    ...base,
    carCostJPY: vehicle.carCostJPY,
    stockReference: vehicle.stockReference,
    yardLocation: vehicle.yardLocation,
    nfsReference: vehicle.nfsReference,
    priceBreakdown: options.priceBreakdown,
    withdrawal: vehicle.status === 'WITHDRAWN'
      ? {
          automatic: Boolean(vehicle.withdrawnAutomatic),
          reason: vehicle.withdrawalReason ?? '',
          at: vehicle.withdrawnAt,
          by: vehicle.withdrawnBy,
        }
      : null,
    soldToDealerId: vehicle.soldToDealerId,
    ...(options.includeMemo
      ? { memo: vehicle.memo, importFlag: vehicle.importFlag, importBatchId: vehicle.importBatchId }
      : {}),
  };
}
