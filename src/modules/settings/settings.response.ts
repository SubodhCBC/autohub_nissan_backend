import { MAX_VEHICLE_IMAGES, MAX_ZIPS_PER_UPLOAD_BATCH } from '../vehicles/chassis-key.js';
import type { ComplianceCentre, ComponentCConfig, EmailConfig, PricingConfig } from '../pricing/pricing.types.js';
import type { ProgrammeSettingsRecord } from './settings.repository.js';

export interface PublicSettingsResponse {
  /** Limits the browser must apply before calling the API (fixed in code, not admin-editable). */
  readonly limits: {
    readonly maxVehicleImages: number;
    readonly maxZipsPerUploadBatch: number;
  };
  readonly listingHours: number;
  readonly termsVersion: string;
  readonly complianceCentres: readonly ComplianceCentre[];
  readonly deliveryLocations: readonly string[];
}

/**
 * Dealer-safe settings view: exposes Component C centres/rates, listing window,
 * terms version, customs percentage, and Component B line-item labels — while
 * withholding internal Japan agent brackets, location charges, FX rate, freight,
 * item amounts, and party email addresses.
 */
export interface DealerSettingsResponse {
  readonly componentC: ComponentCConfig;
  readonly listingHours: number;
  readonly termsVersion: string;
  readonly customsRate: number;
  readonly componentBLabels: readonly string[];
  readonly updatedAt: Date;
}

export interface AdminSettingsResponse {
  readonly pricing: PricingConfig;
  readonly componentC: ComponentCConfig;
  readonly email: EmailConfig;
  readonly listingHours: number;
  readonly termsVersion: string;
  readonly updatedAt: Date;
}

export function toPublicSettingsResponse(record: ProgrammeSettingsRecord): PublicSettingsResponse {
  const deliveryLocations = Array.from(
    new Set(record.componentC.deliveryRates.map((rate) => rate.dealerLocation)),
  ).sort((a, b) => a.localeCompare(b));

  return {
    limits: { maxVehicleImages: MAX_VEHICLE_IMAGES, maxZipsPerUploadBatch: MAX_ZIPS_PER_UPLOAD_BATCH },
    listingHours: record.listingHours,
    termsVersion: record.termsVersion,
    complianceCentres: record.componentC.complianceCentres,
    deliveryLocations,
  };
}

export function toDealerSettingsResponse(record: ProgrammeSettingsRecord): DealerSettingsResponse {
  return {
    componentC: record.componentC,
    listingHours: record.listingHours,
    termsVersion: record.termsVersion,
    customsRate: record.pricing.customsRate,
    componentBLabels: record.pricing.componentBItems.map((item) => item.label),
    updatedAt: record.updatedAt,
  };
}

export function toAdminSettingsResponse(record: ProgrammeSettingsRecord): AdminSettingsResponse {
  return {
    pricing: record.pricing,
    componentC: record.componentC,
    email: record.email,
    listingHours: record.listingHours,
    termsVersion: record.termsVersion,
    updatedAt: record.updatedAt,
  };
}
