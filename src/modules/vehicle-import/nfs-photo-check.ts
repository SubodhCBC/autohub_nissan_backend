import type { FileStatus } from '../../generated/prisma/enums.js';
import { MAX_PHOTO_BYTES } from './nfs-photos.js';

// Section 3 "Photo standards", applied to a photo the browser already uploaded and the server
// already checked (real type, full decode, pixel size: see DirectUploadService). JPEG preferred,
// PNG accepted; at most 10 MB; at least 1600 x 1200; landscape. A photo that is smaller than the
// standard or portrait still loads and flags its vehicle: the specification sets the standard but
// does not say such a photo is refused.

export const MIN_PHOTO_WIDTH = 1600;
export const MIN_PHOTO_HEIGHT = 1200;

/** What the import reads about one uploaded photo. */
export interface UploadedPhotoFile {
  readonly ownerUserId: string | null;
  readonly status: FileStatus;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly imageWidth: number | null;
  readonly imageHeight: number | null;
}

export type PhotoFileCheck = { readonly ok: true; readonly notes: readonly string[] } | { readonly ok: false; readonly reason: string };

/**
 * Whether an uploaded file can be a vehicle photo in a batch run by `importerUserId`. Only the
 * importer's own uploads are accepted, so a batch cannot pick up someone else's file (a dealer's
 * document, say) and show it to every dealer as a vehicle photo.
 */
export function checkUploadedPhoto(file: UploadedPhotoFile | undefined, importerUserId: string): PhotoFileCheck {
  if (!file || file.ownerUserId !== importerUserId) return { ok: false, reason: 'was not uploaded by you for this import' };
  if (file.status === 'INFECTED') return { ok: false, reason: 'failed the malware scan' };
  if (file.contentType !== 'image/jpeg' && file.contentType !== 'image/png') return { ok: false, reason: 'is not a JPEG or PNG image' };
  if (file.sizeBytes > MAX_PHOTO_BYTES) return { ok: false, reason: 'is larger than 10 MB' };

  const notes: string[] = [];
  const { imageWidth: width, imageHeight: height } = file;
  if (width !== null && height !== null) {
    if (width < MIN_PHOTO_WIDTH || height < MIN_PHOTO_HEIGHT) {
      notes.push(`is ${width} x ${height} pixels; at least ${MIN_PHOTO_WIDTH} x ${MIN_PHOTO_HEIGHT} is required`);
    }
    if (height > width) notes.push('is portrait; photos should be landscape');
  }
  return { ok: true, notes };
}
