import { describe, expect, it } from 'vitest';
import { checkUploadedPhoto, type UploadedPhotoFile } from './nfs-photo-check.js';
import { MAX_PHOTO_BYTES } from './nfs-photos.js';

const ME = 'user-1';

function file(overrides: Partial<UploadedPhotoFile> = {}): UploadedPhotoFile {
  return {
    ownerUserId: ME,
    status: 'PENDING_SCAN',
    contentType: 'image/jpeg',
    sizeBytes: 900_000,
    imageWidth: 1600,
    imageHeight: 1200,
    ...overrides,
  };
}

describe('checkUploadedPhoto', () => {
  it('accepts a landscape JPEG or PNG of at least 1600 x 1200 with nothing to note, scanned or not', () => {
    expect(checkUploadedPhoto(file(), ME)).toEqual({ ok: true, notes: [] });
    expect(checkUploadedPhoto(file({ contentType: 'image/png', status: 'CLEAN', imageWidth: 2000, imageHeight: 1500 }), ME)).toEqual({
      ok: true,
      notes: [],
    });
  });

  it('accepts but notes a photo that is too small or portrait', () => {
    expect(checkUploadedPhoto(file({ imageWidth: 1024, imageHeight: 768 }), ME)).toEqual({
      ok: true,
      notes: ['is 1024 x 768 pixels; at least 1600 x 1200 is required'],
    });
    expect(checkUploadedPhoto(file({ imageWidth: 1200, imageHeight: 1600 }), ME)).toEqual({
      ok: true,
      notes: ['is 1200 x 1600 pixels; at least 1600 x 1200 is required', 'is portrait; photos should be landscape'],
    });
  });

  it('notes nothing when the pixel size is unknown (files stored before it was recorded)', () => {
    expect(checkUploadedPhoto(file({ imageWidth: null, imageHeight: null }), ME)).toEqual({ ok: true, notes: [] });
  });

  it('rejects missing files, other people’s files, infected files, other types and files over 10 MB', () => {
    expect(checkUploadedPhoto(undefined, ME)).toEqual({ ok: false, reason: 'was not uploaded by you for this import' });
    expect(checkUploadedPhoto(file({ ownerUserId: 'someone-else' }), ME)).toEqual({ ok: false, reason: 'was not uploaded by you for this import' });
    expect(checkUploadedPhoto(file({ ownerUserId: null }), ME)).toEqual({ ok: false, reason: 'was not uploaded by you for this import' });
    expect(checkUploadedPhoto(file({ status: 'INFECTED' }), ME)).toEqual({ ok: false, reason: 'failed the malware scan' });
    expect(checkUploadedPhoto(file({ contentType: 'image/webp' }), ME)).toEqual({ ok: false, reason: 'is not a JPEG or PNG image' });
    expect(checkUploadedPhoto(file({ sizeBytes: MAX_PHOTO_BYTES + 1 }), ME)).toEqual({ ok: false, reason: 'is larger than 10 MB' });
  });
});
