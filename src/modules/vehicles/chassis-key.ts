import type { VehicleStatus } from '../../generated/prisma/enums.js';

/**
 * Most photos one vehicle may hold. The single source for every path that adds photos (create,
 * update, batch rows, bulk .zip uploads, the auto-match queue); published to the frontend through
 * GET /settings/public (`limits.maxVehicleImages`) so the browser does not keep its own number.
 * 20 is the most the NFS Japan file specification allows per vehicle (section 3, photo standards).
 */
export const MAX_VEHICLE_IMAGES = 20;

/** Most chassis .zip files in one bulk-image upload batch (and one upload-log record). */
export const MAX_ZIPS_PER_UPLOAD_BATCH = 5;

/**
 * The form used to match photos to vehicles: uppercase letters and digits only, so that
 * "1g1-y92d 35r5603382" and "1G1Y92D35R5603382" are the same chassis. Must stay identical to
 * the frontend's `compactChassisKey` and to the `vehicles_vin_chassis_compact_idx` expression.
 */
export function compactChassisKey(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const STATUS_RANK: Record<VehicleStatus, number> = { AVAILABLE: 0, DRAFT: 1, SOLD: 2, WITHDRAWN: 3 };

interface MatchCandidate {
  readonly status: VehicleStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly publishedAt: Date | null;
  readonly soldAt: Date | null;
}

/**
 * Picks the vehicle a chassis key's photos belong to when several records share it (a live
 * listing and older withdrawn ones): AVAILABLE, then DRAFT, SOLD, WITHDRAWN; within a status,
 * the most recent activity. Same order as the frontend's `matchZipPhotosToInventory`.
 */
export function pickPhotoTarget<T extends MatchCandidate>(candidates: readonly T[]): T | undefined {
  const lastActivity = (v: MatchCandidate) =>
    Math.max(v.createdAt.getTime(), v.updatedAt.getTime(), v.publishedAt?.getTime() ?? 0, v.soldAt?.getTime() ?? 0);
  return [...candidates].sort(
    (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || lastActivity(b) - lastActivity(a),
  )[0];
}
