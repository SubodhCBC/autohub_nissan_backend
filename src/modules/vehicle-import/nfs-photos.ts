import { compactChassisKey } from '../vehicles/chassis-key.js';
import { MAX_PHOTOS_PER_VEHICLE } from './nfs-vehicle-csv.js';

// Photo zip rules of the NFS Japan specification (section 3 "Photo files", section 4 "Chassis
// number rules", section 5 "Common reasons for rejection"). The browser opens the zip file(s) and
// sends the list of entries, with the stored file id of each photo it uploaded; this decides from
// the names alone. The uploaded files themselves are checked by the import service.

/** Section 3: no more than 10 MB per photo. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** Entries listed for one batch, across its zip parts (500 vehicles × 20 photos, with room to spare). */
export const MAX_ZIP_ENTRIES = 20_000;

const PHOTO_EXTENSIONS = new Set(['jpg', 'jpeg', 'png']);
/** Chassis number (section 4), underscore, two-digit number. */
const PHOTO_STEM = /^([A-Z0-9]+(?:-[A-Z0-9]+)*)_(\d{2})$/;

/** One entry of a batch's zip file(s), as the browser read it. */
export interface ZipPhotoSource {
  /** The zip part it came from, e.g. `photos_2026-12-16_B01_part2.zip`. */
  readonly zipName: string;
  /** Path inside the zip, with forward slashes; folders end with `/`. */
  readonly name: string;
  /** Uncompressed size in bytes. */
  readonly size: number;
  /** The stored file the browser uploaded it as; null when it was not uploaded. */
  readonly fileId: string | null;
}

/** A photo whose name passed every check, in the order it will be shown. */
export interface PlannedPhoto {
  readonly zipName: string;
  readonly entryName: string;
  /** The two-digit number from the name; 1 is the main photo. */
  readonly sequence: number;
  readonly fileId: string;
}

export interface PlannedVehiclePhotos {
  readonly chassisNumber: string;
  /** Sorted by `sequence`. */
  readonly photos: readonly PlannedPhoto[];
  /** Reasons to load the vehicle but flag it for an admin to check. */
  readonly flags: readonly string[];
}

/** A photo that is not loaded, as listed in the batch report. */
export interface PhotoIssue {
  readonly zipName: string;
  readonly fileName: string;
  readonly chassisNumber: string | null;
  readonly message: string;
}

export interface PhotoPlan {
  /** Vehicles from the CSV with at least one usable photo, in CSV order. */
  readonly vehicles: readonly PlannedVehiclePhotos[];
  /** Vehicles from the CSV with no usable photo: section 5 rejects the vehicle. */
  readonly vehiclesWithoutPhotos: readonly string[];
  readonly issues: readonly PhotoIssue[];
  /** Photos of vehicles whose CSV row was rejected; not loaded, and not listed one by one. */
  readonly photosOfRejectedVehicles: number;
  /** Folders and system files (__MACOSX, .DS_Store, Thumbs.db) skipped without a report line. */
  readonly ignored: number;
}

export interface PhotoPlanInput {
  /** Vehicles whose CSV row was accepted, in file order. */
  readonly vehicles: readonly { readonly chassisNumber: string; readonly photoCount: number }[];
  /** Chassis numbers of CSV rows that were rejected (as written in the file). */
  readonly rejectedChassisNumbers: readonly string[];
  /** Every entry of every zip part of the batch. */
  readonly entries: readonly ZipPhotoSource[];
}

/**
 * Matches the photos in a batch's zip file(s) to the vehicles in its CSV by file name.
 *
 * A photo is rejected (and listed) when it is in a folder, was not uploaded, is over 10 MB, is not
 * named `<chassis number>_<NN>.jpg|png`, numbers past 20, repeats a number already used for the
 * same vehicle, or names a chassis number that is not in the CSV exactly as written.
 * A vehicle with no photo left is rejected. A vehicle is loaded but flagged when its photos are not
 * numbered 01, 02, 03 … without gaps (including a missing main photo _01), or when the number of
 * photos supplied differs from its photo_count.
 */
export function planBatchPhotos(input: PhotoPlanInput): PhotoPlan {
  const accepted = new Map(input.vehicles.map((v) => [v.chassisNumber, v]));
  const rejectedRows = new Set(input.rejectedChassisNumbers);
  /** Compact form → chassis number as written in the CSV, for "did you mean" hints. */
  const byCompactKey = new Map(
    [...accepted.keys(), ...rejectedRows].map((chassis) => [compactChassisKey(chassis), chassis] as const),
  );

  const issues: PhotoIssue[] = [];
  const reject = (entry: ZipPhotoSource, chassisNumber: string | null, message: string) => {
    issues.push({ zipName: entry.zipName, fileName: entry.name, chassisNumber, message });
  };

  /** Correctly named photos per chassis number, before size and readability checks. */
  const supplied = new Map<string, number>();
  const photosByChassis = new Map<string, Map<number, PlannedPhoto>>();
  let photosOfRejectedVehicles = 0;
  let ignored = 0;

  for (const entry of input.entries) {
    if (entry.name.endsWith('/') || isSystemFile(entry.name)) {
      ignored += 1;
      continue;
    }
    if (entry.name.includes('/')) {
      reject(entry, null, 'is inside a folder; put every photo at the top level of the zip');
      continue;
    }

    const name = parsePhotoFileName(entry.name);
    if ('error' in name) {
      reject(entry, null, name.error);
      continue;
    }
    const { chassisNumber, sequence } = name;

    if (rejectedRows.has(chassisNumber)) {
      photosOfRejectedVehicles += 1;
      continue;
    }
    if (!accepted.has(chassisNumber)) {
      const similar = byCompactKey.get(compactChassisKey(chassisNumber));
      reject(
        entry,
        chassisNumber,
        similar
          ? `does not match the chassis number exactly as written in the CSV (${similar})`
          : 'does not match any chassis number in the CSV',
      );
      continue;
    }

    supplied.set(chassisNumber, (supplied.get(chassisNumber) ?? 0) + 1);
    if (sequence > MAX_PHOTOS_PER_VEHICLE) {
      reject(entry, chassisNumber, `is numbered past ${MAX_PHOTOS_PER_VEHICLE}; at most ${MAX_PHOTOS_PER_VEHICLE} photos are accepted per vehicle`);
      continue;
    }
    if (!entry.fileId) {
      reject(entry, chassisNumber, 'was not uploaded to the portal (it could not be read from the zip)');
      continue;
    }
    if (entry.size > MAX_PHOTO_BYTES) {
      reject(entry, chassisNumber, 'is larger than 10 MB');
      continue;
    }
    const photos = photosByChassis.get(chassisNumber) ?? new Map<number, PlannedPhoto>();
    photosByChassis.set(chassisNumber, photos);
    const earlier = photos.get(sequence);
    if (earlier) {
      reject(entry, chassisNumber, `repeats photo number ${pad(sequence)} for this vehicle (already used by ${earlier.entryName})`);
      continue;
    }
    photos.set(sequence, { zipName: entry.zipName, entryName: entry.name, sequence, fileId: entry.fileId });
  }

  const vehicles: PlannedVehiclePhotos[] = [];
  const vehiclesWithoutPhotos: string[] = [];
  for (const { chassisNumber, photoCount } of input.vehicles) {
    const photos = [...(photosByChassis.get(chassisNumber)?.values() ?? [])].sort((a, b) => a.sequence - b.sequence);
    if (photos.length === 0) {
      vehiclesWithoutPhotos.push(chassisNumber);
      continue;
    }
    vehicles.push({
      chassisNumber,
      photos,
      flags: photoFlags(photos.map((p) => p.sequence), photoCount, supplied.get(chassisNumber) ?? 0),
    });
  }

  return { vehicles, vehiclesWithoutPhotos, issues, photosOfRejectedVehicles, ignored };
}

/** Splits `E13-051829_01.jpg` into its chassis number and photo number, or says what is wrong. */
export function parsePhotoFileName(fileName: string): { chassisNumber: string; sequence: number } | { error: string } {
  const dot = fileName.lastIndexOf('.');
  const extension = dot < 0 ? '' : fileName.slice(dot + 1).toLowerCase();
  if (!PHOTO_EXTENSIONS.has(extension)) return { error: 'is not a JPEG (.jpg) or PNG (.png) photo' };

  const match = PHOTO_STEM.exec(fileName.slice(0, dot));
  if (!match) {
    return {
      error: 'is not named chassis number, underscore, two-digit number (for example E13-051829_01.jpg)',
    };
  }
  const sequence = Number(match[2]);
  if (sequence === 0) return { error: 'is numbered 00; photo numbers start at 01' };
  return { chassisNumber: match[1]!, sequence };
}

function photoFlags(sequences: readonly number[], photoCount: number, supplied: number): string[] {
  const flags: string[] = [];
  if (sequences[0] !== 1) {
    flags.push(`has no main photo _01; photo _${pad(sequences[0]!)} is shown first`);
  } else if (sequences.some((s, i) => s !== i + 1)) {
    flags.push(`photos are not numbered without gaps (found ${sequences.map(pad).join(', ')})`);
  }
  if (supplied !== photoCount) {
    flags.push(`photo_count is ${photoCount} but ${supplied} photo${supplied === 1 ? ' was' : 's were'} supplied`);
  }
  return flags;
}

/** Files zip tools and operating systems add on their own. */
function isSystemFile(name: string): boolean {
  const base = name.split('/').pop()!;
  return name.startsWith('__MACOSX/') || base.startsWith('.') || /^(thumbs\.db|desktop\.ini)$/i.test(base);
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}
