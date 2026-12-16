import { describe, expect, it } from 'vitest';
import { compactChassisKey, MAX_VEHICLE_IMAGES, pickPhotoTarget } from './chassis-key.js';
import { planImageAppend } from './vehicle-photos.service.js';

describe('compactChassisKey', () => {
  it('keeps uppercase letters and digits only', () => {
    expect(compactChassisKey(' 1g1-y92d 35r5603382 ')).toBe('1G1Y92D35R5603382');
    expect(compactChassisKey('E13-123456')).toBe('E13123456');
    expect(compactChassisKey('--')).toBe('');
  });
});

describe('pickPhotoTarget', () => {
  const at = (iso: string) => new Date(iso);
  const vehicle = (id: string, status: 'AVAILABLE' | 'DRAFT' | 'SOLD' | 'WITHDRAWN', updated: string) => ({
    id,
    status,
    createdAt: at('2026-01-01T00:00:00Z'),
    updatedAt: at(updated),
    publishedAt: null,
    soldAt: null,
  });

  it('prefers AVAILABLE, then DRAFT, SOLD, WITHDRAWN', () => {
    const picked = pickPhotoTarget([
      vehicle('w', 'WITHDRAWN', '2026-12-10T00:00:00Z'),
      vehicle('s', 'SOLD', '2026-12-09T00:00:00Z'),
      vehicle('d', 'DRAFT', '2026-12-08T00:00:00Z'),
    ]);
    expect(picked?.id).toBe('d');
  });

  it('takes the most recent activity within one status', () => {
    const picked = pickPhotoTarget([
      vehicle('old', 'WITHDRAWN', '2026-11-01T00:00:00Z'),
      vehicle('new', 'WITHDRAWN', '2026-12-01T00:00:00Z'),
    ]);
    expect(picked?.id).toBe('new');
    expect(pickPhotoTarget([])).toBeUndefined();
  });
});

describe('planImageAppend', () => {
  const file = (n: number) => ({ storedFileId: `f${n}`, sha256: `h${n}` });

  it('appends after the highest sort order and skips content already present', () => {
    const plan = planImageAppend(
      [
        { sortOrder: 0, sha256: 'h1', externalUrl: null },
        { sortOrder: 4, sha256: null, externalUrl: 'https://cdn.example.com/a.jpg' },
      ],
      [file(1), file(2), { url: 'https://cdn.example.com/a.jpg' }, { url: 'https://cdn.example.com/b.jpg' }, file(2)],
    );
    expect(plan.accepted).toEqual([
      { storedFileId: 'f2', sha256: 'h2', sortOrder: 5 },
      { url: 'https://cdn.example.com/b.jpg', sortOrder: 6 },
    ]);
    expect(plan.duplicates).toBe(3);
    expect(plan.overLimit).toBe(0);
  });

  it('stops at the photo limit and counts what was left out', () => {
    const existing = Array.from({ length: MAX_VEHICLE_IMAGES - 1 }, (_, i) => ({
      sortOrder: i,
      sha256: `old${i}`,
      externalUrl: null,
    }));
    const plan = planImageAppend(existing, [file(1), file(2), file(3)]);
    expect(plan.accepted.map((a) => ('storedFileId' in a ? a.storedFileId : a.url))).toEqual(['f1']);
    expect(plan.overLimit).toBe(2);
  });
});
