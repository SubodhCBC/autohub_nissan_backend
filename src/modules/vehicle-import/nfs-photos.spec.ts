import { describe, expect, it } from 'vitest';
import { MAX_PHOTO_BYTES, parsePhotoFileName, planBatchPhotos, type PhotoPlanInput, type ZipPhotoSource } from './nfs-photos.js';

const ZIP = 'photos_2026-12-16_B01.zip';

function entry(name: string, overrides: Partial<ZipPhotoSource> = {}): ZipPhotoSource {
  return { zipName: ZIP, name, size: 500_000, fileId: `id:${name}`, ...overrides };
}

function plan(entries: ZipPhotoSource[], overrides: Partial<PhotoPlanInput> = {}) {
  return planBatchPhotos({
    vehicles: [
      { chassisNumber: 'E13-051829', photoCount: 3 },
      { chassisNumber: 'P15-284910', photoCount: 2 },
    ],
    rejectedChassisNumbers: [],
    entries,
    ...overrides,
  });
}

describe('parsePhotoFileName', () => {
  it('reads the chassis number and photo number', () => {
    expect(parsePhotoFileName('E13-051829_01.jpg')).toEqual({ chassisNumber: 'E13-051829', sequence: 1 });
    expect(parsePhotoFileName('E13-051829_12.JPEG')).toEqual({ chassisNumber: 'E13-051829', sequence: 12 });
    expect(parsePhotoFileName('SNT33-007215_03.png')).toEqual({ chassisNumber: 'SNT33-007215', sequence: 3 });
  });

  it('explains names that break the section 3 naming rules', () => {
    const naming = 'is not named chassis number, underscore, two-digit number (for example E13-051829_01.jpg)';
    for (const name of ['E13-051829-1.jpg', 'E13-051829 (1).jpg', 'E13-051829_1.jpg', 'e13-051829_01.jpg', 'E13_051829_01.jpg']) {
      expect({ name, result: parsePhotoFileName(name) }).toEqual({ name, result: { error: naming } });
    }
    expect(parsePhotoFileName('E13-051829_01.webp')).toEqual({ error: 'is not a JPEG (.jpg) or PNG (.png) photo' });
    expect(parsePhotoFileName('E13-051829_01')).toEqual({ error: 'is not a JPEG (.jpg) or PNG (.png) photo' });
    expect(parsePhotoFileName('E13-051829_00.jpg')).toEqual({ error: 'is numbered 00; photo numbers start at 01' });
  });
});

describe('planBatchPhotos', () => {
  it('matches the specification worked example: photos in order, nothing to report', () => {
    const result = plan([
      entry('E13-051829_02.jpg'),
      entry('E13-051829_01.jpg'),
      entry('E13-051829_03.jpg'),
      entry('P15-284910_01.jpg'),
      entry('P15-284910_02.png'),
    ]);
    expect(result).toEqual({
      vehicles: [
        {
          chassisNumber: 'E13-051829',
          photos: [
            { zipName: ZIP, entryName: 'E13-051829_01.jpg', sequence: 1, fileId: 'id:E13-051829_01.jpg' },
            { zipName: ZIP, entryName: 'E13-051829_02.jpg', sequence: 2, fileId: 'id:E13-051829_02.jpg' },
            { zipName: ZIP, entryName: 'E13-051829_03.jpg', sequence: 3, fileId: 'id:E13-051829_03.jpg' },
          ],
          flags: [],
        },
        {
          chassisNumber: 'P15-284910',
          photos: [
            { zipName: ZIP, entryName: 'P15-284910_01.jpg', sequence: 1, fileId: 'id:P15-284910_01.jpg' },
            { zipName: ZIP, entryName: 'P15-284910_02.png', sequence: 2, fileId: 'id:P15-284910_02.png' },
          ],
          flags: [],
        },
      ],
      vehiclesWithoutPhotos: [],
      issues: [],
      photosOfRejectedVehicles: 0,
      ignored: 0,
    });
  });

  it('collects photos across zip parts', () => {
    const result = plan([
      entry('E13-051829_01.jpg', { zipName: 'photos_2026-12-16_B01_part1.zip' }),
      entry('E13-051829_02.jpg', { zipName: 'photos_2026-12-16_B01_part1.zip' }),
      entry('E13-051829_03.jpg', { zipName: 'photos_2026-12-16_B01_part2.zip' }),
      entry('P15-284910_01.jpg', { zipName: 'photos_2026-12-16_B01_part2.zip' }),
      entry('P15-284910_02.jpg', { zipName: 'photos_2026-12-16_B01_part2.zip' }),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.vehicles[0]!.photos.map((p) => p.zipName)).toEqual([
      'photos_2026-12-16_B01_part1.zip',
      'photos_2026-12-16_B01_part1.zip',
      'photos_2026-12-16_B01_part2.zip',
    ]);
  });

  it('rejects a vehicle with no photos', () => {
    const result = plan([entry('E13-051829_01.jpg'), entry('E13-051829_02.jpg'), entry('E13-051829_03.jpg')]);
    expect(result.vehicles.map((v) => v.chassisNumber)).toEqual(['E13-051829']);
    expect(result.vehiclesWithoutPhotos).toEqual(['P15-284910']);
  });

  it('rejects photos that match no chassis number, with a hint when only the writing differs', () => {
    const result = plan([
      entry('E13-051829_01.jpg'),
      entry('E13051829_02.jpg'),
      entry('Z99-000001_01.jpg'),
      entry('P15-284910_01.jpg'),
    ]);
    expect(result.issues).toEqual([
      {
        zipName: ZIP,
        fileName: 'E13051829_02.jpg',
        chassisNumber: 'E13051829',
        message: 'does not match the chassis number exactly as written in the CSV (E13-051829)',
      },
      { zipName: ZIP, fileName: 'Z99-000001_01.jpg', chassisNumber: 'Z99-000001', message: 'does not match any chassis number in the CSV' },
    ]);
  });

  it('rejects photos in folders, badly named, not uploaded, too large, past 20 or repeated', () => {
    const result = plan(
      [
        entry('E13-051829/01.jpg'),
        entry('E13-051829-1.jpg'),
        entry('E13-051829_01.jpg'),
        entry('E13-051829_01.png'),
        entry('E13-051829_02.jpg', { fileId: null }),
        entry('E13-051829_03.jpg', { size: MAX_PHOTO_BYTES + 1 }),
        entry('E13-051829_21.jpg'),
        entry('P15-284910_01.jpg'),
      ],
      { vehicles: [{ chassisNumber: 'E13-051829', photoCount: 5 }, { chassisNumber: 'P15-284910', photoCount: 1 }] },
    );
    expect(result.issues.map((i) => [i.fileName, i.message])).toEqual([
      ['E13-051829/01.jpg', 'is inside a folder; put every photo at the top level of the zip'],
      ['E13-051829-1.jpg', 'is not named chassis number, underscore, two-digit number (for example E13-051829_01.jpg)'],
      ['E13-051829_01.png', 'repeats photo number 01 for this vehicle (already used by E13-051829_01.jpg)'],
      ['E13-051829_02.jpg', 'was not uploaded to the portal (it could not be read from the zip)'],
      ['E13-051829_03.jpg', 'is larger than 10 MB'],
      ['E13-051829_21.jpg', 'is numbered past 20; at most 20 photos are accepted per vehicle'],
    ]);
    expect(result.vehicles[0]!.photos.map((p) => p.entryName)).toEqual(['E13-051829_01.jpg']);
  });

  it('flags gaps, a missing main photo and a photo_count that does not match', () => {
    const result = plan([
      entry('E13-051829_01.jpg'),
      entry('E13-051829_03.jpg'),
      entry('E13-051829_07.jpg'),
      entry('P15-284910_02.jpg'),
    ]);
    expect(result.vehicles.map((v) => [v.chassisNumber, v.flags])).toEqual([
      ['E13-051829', ['photos are not numbered without gaps (found 01, 03, 07)']],
      [
        'P15-284910',
        ['has no main photo _01; photo _02 is shown first', 'photo_count is 2 but 1 photo was supplied'],
      ],
    ]);
  });

  it('counts rejected photos as supplied when comparing photo_count', () => {
    const result = plan([
      entry('E13-051829_01.jpg'),
      entry('E13-051829_02.jpg'),
      entry('E13-051829_03.jpg', { size: MAX_PHOTO_BYTES + 1 }),
      entry('P15-284910_01.jpg'),
      entry('P15-284910_02.jpg'),
    ]);
    expect(result.vehicles[0]!.flags).toEqual([]);
    expect(result.issues).toHaveLength(1);
  });

  it('leaves out photos of rejected CSV rows, folders and system files without listing them', () => {
    const result = plan(
      [
        entry('E13-051829_01.jpg'),
        entry('E13-051829_02.jpg'),
        entry('E13-051829_03.jpg'),
        entry('P15-284910_01.jpg'),
        entry('P15-284910_02.jpg'),
        entry('GC28-104552_01.jpg'),
        entry('GC28-104552_02.jpg'),
        entry('__MACOSX/._E13-051829_01.jpg'),
        entry('.DS_Store'),
        entry('Thumbs.db'),
        entry('empty-folder/'),
      ],
      { rejectedChassisNumbers: ['GC28-104552'] },
    );
    expect(result.issues).toEqual([]);
    expect(result.photosOfRejectedVehicles).toBe(2);
    expect(result.ignored).toBe(4);
  });
});
