import type { FileStatus, VehicleStatus } from '../../generated/prisma/enums.js';

export interface PhotoMatchVehicle {
  readonly id: string;
  readonly stockId: string;
  readonly vinChassis: string;
  readonly status: VehicleStatus;
  readonly imageCount: number;
}

export interface PhotoMatchItem {
  /** The key as sent. */
  readonly key: string;
  /** Uppercase letters and digits only: the form used for matching. */
  readonly chassisKey: string;
  /** The vehicle these photos would attach to, or null when they would be queued. */
  readonly vehicle: PhotoMatchVehicle | null;
  /** The saved auto-match entry already waiting for this chassis, if any. */
  readonly queued: { readonly entryId: string; readonly photoCount: number } | null;
}

export interface PhotoMatchResponse {
  readonly items: PhotoMatchItem[];
}

export interface AttachedPhotosItem {
  readonly key: string;
  readonly vehicleId: string;
  readonly stockId: string;
  readonly added: number;
  /** Photos already on the vehicle (same file content). */
  readonly duplicates: number;
  /** Photos left out because the vehicle reached its photo limit. */
  readonly overLimit: number;
}

export interface QueuedPhotosItem {
  readonly key: string;
  readonly entryId: string;
  readonly added: number;
  readonly duplicates: number;
  readonly overLimit: number;
}

export interface SubmitPhotosResponse {
  readonly attached: AttachedPhotosItem[];
  readonly queued: QueuedPhotosItem[];
  /** Keys that matched no vehicle and were not queued (`queueUnmatched: false`). */
  readonly skippedKeys: string[];
  readonly attachedPhotosCount: number;
  readonly updatedVehiclesCount: number;
  readonly queuedPhotosCount: number;
  readonly queuedVinsCount: number;
}

export interface QueuePhotoResponse {
  readonly storedFileId: string;
  readonly status: FileStatus;
  /** Short-lived signed URL; null until the file is scanned clean. */
  readonly url: string | null;
}

export interface QueueEntryResponse {
  readonly id: string;
  readonly chassisKey: string;
  readonly displayKey: string;
  readonly archiveName: string;
  readonly savedBy: string;
  readonly savedByEmail: string;
  readonly savedAt: Date;
  readonly updatedAt: Date;
  readonly photos: QueuePhotoResponse[];
}

/** Outcome of moving queued photos onto a vehicle when it is created or updated. */
export interface AutoMatchResult {
  readonly entryId: string;
  readonly added: number;
}
