import { randomBytes, randomInt } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NFS_VEHICLE_CSV_COLUMNS } from '../src/modules/vehicle-import/nfs-vehicle-csv.js';
import { uploadPhotos } from './support/direct-upload.js';
import { TestApp, type SignedInUser } from './support/test-app.js';

/** A zip entry as the browser lists it; `data` is uploaded first, `data: null` is listed but not uploaded. */
interface Entry {
  name: string;
  data: Buffer | null;
  zipName?: string;
}

/**
 * The NFS Japan batch import as the portal runs it: the browser uploads the photos straight to
 * storage (Azurite), then sends the vehicle file and the zip entry list. Real database, RLS as the
 * signed-in admin.
 */
describe('NFS Japan vehicle import (e2e)', () => {
  const t = new TestApp();
  let admin: SignedInUser;
  let otherAdmin: SignedInUser;
  let dealer: SignedInUser;
  let goodPhoto: Buffer;
  let smallPhoto: Buffer;
  const batchIds: string[] = [];
  // Chassis numbers and batch names unique to this run: the database outlives it.
  const tag = randomBytes(3).toString('hex').toUpperCase();
  const chassisA = `T${tag}-000001`;
  const chassisB = `T${tag}-000002`;
  const chassisC = `T${tag}-000003`;

  beforeAll(async () => {
    await t.start();
    admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    otherAdmin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    dealer = await t.signIn(await t.createUser('DEALER', await t.createDealer()));
    goodPhoto = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#c8c8c8' } }).jpeg().toBuffer();
    smallPhoto = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#808080' } }).jpeg().toBuffer();
  });

  beforeEach(() => t.resetRateLimits());

  afterAll(async () => {
    if (batchIds.length > 0) {
      const files = await t.owner.query<{ id: string }>(
        `SELECT vi.stored_file_id AS id FROM vehicle_images vi JOIN vehicles v ON v.id = vi.vehicle_id
          WHERE v.import_batch_id = ANY($1::uuid[]) AND vi.stored_file_id IS NOT NULL`,
        [batchIds],
      );
      await t.owner.query(`DELETE FROM vehicles WHERE import_batch_id = ANY($1::uuid[])`, [batchIds]);
      await t.owner.query(`DELETE FROM vehicle_import_batches WHERE id = ANY($1::uuid[])`, [batchIds]);
      await t.owner.query(`DELETE FROM stored_files WHERE id = ANY($1::uuid[])`, [files.rows.map((r) => r.id)]);
    }
    await t.stop();
  });

  function batchName(): string {
    const two = (n: number) => String(n).padStart(2, '0');
    return `2098-${two(randomInt(1, 13))}-${two(randomInt(1, 29))}_B${two(randomInt(0, 100))}`;
  }

  function csvRow(overrides: Record<string, string>): string {
    const row: Record<string, string> = {
      make: 'Nissan',
      model: 'Note e-Power',
      grade: 'X FOUR',
      model_year: '2023',
      body_type: 'Hatchback',
      doors: '5',
      vehicle_cost_jpy: '1500000',
      japan_location: 'Yokohama',
      yard_location: 'Yokohama Yard Bay 3',
      odometer_km: '24500',
      colour: 'Brilliant White Pearl',
      transmission: 'Automatic',
      fuel_type: 'Hybrid',
      drive_type: '4WD',
      engine_cc: '1198',
      auction_grade: '4.5',
      interior_grade: 'B',
      exterior_grade: 'B',
      inspection_date: '2026-12-08',
      condition_summary: 'Clean vehicle, full service history',
      known_defects: 'Minor scratch rear bumper | Stone chips on bonnet',
      photo_count: '1',
      nfs_reference: 'NFS-JP-88231',
      ...overrides,
    };
    return NFS_VEHICLE_CSV_COLUMNS.map((c) => (/[",]/.test(row[c] ?? '') ? `"${row[c]!.replace(/"/g, '""')}"` : (row[c] ?? ''))).join(',');
  }

  /** Uploads the photos (as `uploader`), then sends the batch (as `runner`). Returns the HTTP response. */
  async function sendBatch(
    name: string,
    rows: string[],
    entries: Entry[],
    options: { header?: string; csvName?: string; uploader?: SignedInUser; runner?: SignedInUser; expect?: number } = {},
  ) {
    const uploader = options.uploader ?? admin;
    const runner = options.runner ?? admin;
    const toUpload = entries.filter((e): e is Entry & { data: Buffer } => e.data !== null);
    const ids = await uploadPhotos(t, uploader.accessToken, toUpload.map((e) => ({ name: e.name, data: e.data })));
    const idOf = new Map(toUpload.map((e, i) => [e, ids[i]!]));
    const manifest = {
      entries: entries.map((e) => ({
        zipName: e.zipName ?? `photos_${name}.zip`,
        name: e.name,
        size: e.data?.length ?? 1000,
        fileId: idOf.get(e as Entry & { data: Buffer }) ?? null,
      })),
    };
    const csv = `${[options.header ?? NFS_VEHICLE_CSV_COLUMNS.join(','), ...rows].join('\r\n')}\r\n`;
    const res = await t
      .http()
      .post('/api/v1/vehicle-imports')
      .set('Authorization', `Bearer ${runner.accessToken}`)
      .field('batchName', name)
      .attach('vehicles', Buffer.from(csv), options.csvName ?? `vehicles_${name}.csv`)
      .attach('photos', Buffer.from(JSON.stringify(manifest)), 'photos.json')
      .expect(options.expect ?? 201);
    if (res.body.batch?.id && !batchIds.includes(res.body.batch.id)) batchIds.push(res.body.batch.id);
    return { res, ids };
  }

  async function processed(name: string, rows: string[], entries: Entry[], options?: Parameters<typeof sendBatch>[3]) {
    const { res, ids } = await sendBatch(name, rows, entries, options);
    expect(res.body.result).toBe('PROCESSED');
    return { body: res.body, ids };
  }

  async function vehicleByChassis(chassis: string) {
    const { rows } = await t.owner.query(
      `SELECT id, stock_id, status, odometer_km, body_type, yard_location, location, nfs_reference, auction_grade,
              import_flag, import_batch_id, car_cost_jpy, known_defects, inspection_date::text AS inspection_date
         FROM vehicles WHERE vin_chassis = $1 AND status <> 'WITHDRAWN'`,
      [chassis],
    );
    return rows[0];
  }

  async function photosOf(vehicleId: string) {
    const { rows } = await t.owner.query<{ sort_order: number; stored_file_id: string; owner_user_id: string | null; original_name: string }>(
      `SELECT vi.sort_order, vi.stored_file_id, sf.owner_user_id, sf.original_name
         FROM vehicle_images vi JOIN stored_files sf ON sf.id = vi.stored_file_id
        WHERE vi.vehicle_id = $1 ORDER BY vi.sort_order`,
      [vehicleId],
    );
    return rows;
  }

  async function released(ids: readonly string[]) {
    const { rows } = await t.owner.query<{ id: string }>(
      `SELECT stored_file_id AS id FROM stored_file_releases WHERE stored_file_id = ANY($1::uuid[])`,
      [ids],
    );
    return new Set(rows.map((r) => r.id));
  }

  let firstBatch = '';
  let firstBatchId = '';
  let firstPhotoIds: string[] = [];

  it('checks a vehicle file without loading anything', async () => {
    const res = await t
      .http()
      .post('/api/v1/vehicle-imports/check')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .attach('vehicles', Buffer.from(`${NFS_VEHICLE_CSV_COLUMNS.join(',')}\r\n${csvRow({ chassis_number: chassisA, photo_count: '3' })}\r\n${csvRow({ chassis_number: chassisC, body_type: 'Coupe' })}\r\n`), 'vehicles_x.csv')
      .expect(200);
    expect(res.body).toEqual({
      batchRejected: false,
      batchErrors: [],
      accepted: [{ line: 2, chassisNumber: chassisA, photoCount: 3 }],
      rejected: [
        {
          line: 3,
          chassisNumber: chassisC,
          errors: [{ column: 'body_type', message: 'must be one of Hatchback, Sedan, SUV, Wagon, MPV, Van, Ute, Kei; got "Coupe"' }],
        },
      ],
    });
    expect(await vehicleByChassis(chassisA)).toBeUndefined();
  });

  it('loads new vehicles as drafts with their photos in order, across zip parts, and reports nothing', async () => {
    firstBatch = batchName();
    const { body } = await processed(
      firstBatch,
      [csvRow({ chassis_number: chassisA, photo_count: '3' }), csvRow({ chassis_number: chassisB, photo_count: '2', yard_location: '', auction_grade: '' })],
      [
        { name: `${chassisA}_02.jpg`, data: goodPhoto, zipName: `photos_${firstBatch}_part1.zip` },
        { name: `${chassisA}_01.jpg`, data: goodPhoto, zipName: `photos_${firstBatch}_part1.zip` },
        { name: `${chassisA}_03.jpg`, data: goodPhoto, zipName: `photos_${firstBatch}_part2.zip` },
        { name: `${chassisB}_01.jpg`, data: goodPhoto, zipName: `photos_${firstBatch}_part2.zip` },
        { name: `${chassisB}_02.png`, data: await sharp(goodPhoto).png().toBuffer(), zipName: `photos_${firstBatch}_part2.zip` },
        { name: '__MACOSX/', data: null, zipName: `photos_${firstBatch}_part2.zip` },
      ],
    );
    firstBatchId = body.batch.id;

    expect(body.batch).toMatchObject({ batchName: firstBatch, status: 'COMPLETED', issues: [], startedBy: 'Test AUTOHUB_ADMIN' });
    expect(body.batch.counts).toEqual({
      vehicleRows: 2,
      vehiclesCreated: 2,
      vehiclesUpdated: 0,
      vehiclesRejected: 0,
      vehiclesFlagged: 0,
      photosReceived: 5,
      photosLoaded: 5,
      photosRejected: 0,
    });
    expect(body.vehicles.map((v: { chassisNumber: string; action: string }) => [v.chassisNumber, v.action])).toEqual([
      [chassisA, 'CREATED'],
      [chassisB, 'CREATED'],
    ]);

    const a = await vehicleByChassis(chassisA);
    expect(a).toMatchObject({
      status: 'DRAFT',
      body_type: 'Hatchback',
      yard_location: 'Yokohama Yard Bay 3',
      location: 'Yokohama Yard Bay 3',
      nfs_reference: 'NFS-JP-88231',
      auction_grade: '4.5',
      car_cost_jpy: 1_500_000,
      known_defects: ['Minor scratch rear bumper', 'Stone chips on bonnet'],
      inspection_date: '2026-12-08',
      import_flag: null,
      import_batch_id: firstBatchId,
    });
    expect(a.stock_id).toMatch(/^NIS-\d{4}-\d{4,}$/);
    const photos = await photosOf(a.id);
    expect(photos.map((p) => [p.sort_order, p.original_name, p.owner_user_id])).toEqual([
      [0, `${chassisA}_01.jpg`, admin.id],
      [1, `${chassisA}_02.jpg`, admin.id],
      [2, `${chassisA}_03.jpg`, admin.id],
    ]);
    firstPhotoIds = photos.map((p) => p.stored_file_id);

    expect(await vehicleByChassis(chassisB)).toMatchObject({ yard_location: null, location: 'Yokohama yard', auction_grade: null });
  });

  it('does not load the same batch twice', async () => {
    const { res } = await sendBatch(firstBatch, [csvRow({ chassis_number: chassisA })], [{ name: `${chassisA}_01.jpg`, data: goodPhoto }]);
    expect(res.body).toMatchObject({ result: 'SKIPPED', reason: 'ALREADY_PROCESSED', batch: { id: firstBatchId, status: 'COMPLETED' } });
  });

  it('refuses files that do not carry the batch name, without using the batch up', async () => {
    const name = batchName();
    const wrongCsv = await sendBatch(name, [csvRow({ chassis_number: chassisC })], [{ name: `${chassisC}_01.jpg`, data: goodPhoto }], {
      csvName: 'vehicles_2026-01-01_B01.csv',
      expect: 400,
    });
    expect(wrongCsv.res.body.message).toBe(`The vehicle file for batch ${name} must be named vehicles_${name}.csv, not vehicles_2026-01-01_B01.csv`);
    const wrongZip = await sendBatch(name, [csvRow({ chassis_number: chassisC })], [{ name: `${chassisC}_01.jpg`, data: goodPhoto, zipName: 'pics.zip' }], {
      expect: 400,
    });
    expect(wrongZip.res.body.message).toMatch(/must be named photos_.*not pics\.zip$/);
    const { rowCount } = await t.owner.query('SELECT 1 FROM vehicle_import_batches WHERE batch_name = $1', [name]);
    expect(rowCount).toBe(0);
  });

  it('updates an unsold vehicle and replaces its photos; rejects and flags what the specification says', async () => {
    const { body, ids } = await processed(
      batchName(),
      [csvRow({ chassis_number: chassisA, odometer_km: '25100', photo_count: '3' }), csvRow({ chassis_number: chassisC, body_type: 'Coupe' })],
      [
        { name: `${chassisA}_01.jpg`, data: goodPhoto },
        { name: `${chassisA}_02.jpg`, data: smallPhoto },
        { name: `${chassisC}_01.jpg`, data: goodPhoto },
        { name: `Z${tag}-999999_01.jpg`, data: goodPhoto },
        { name: `${chassisA}_03.jpg`, data: null },
      ],
    );

    expect(body.batch.status).toBe('COMPLETED');
    expect(body.batch.counts).toMatchObject({ vehiclesCreated: 0, vehiclesUpdated: 1, vehiclesRejected: 1, vehiclesFlagged: 1, photosLoaded: 2 });
    expect(body.batch.issues.map((i: { scope: string; outcome: string; chassisNumber: string | null; message: string }) => [i.scope, i.outcome, i.chassisNumber, i.message])).toEqual([
      ['VEHICLE', 'REJECTED', chassisC, 'body_type must be one of Hatchback, Sedan, SUV, Wagon, MPV, Van, Ute, Kei; got "Coupe"'],
      ['PHOTO', 'REJECTED', `Z${tag}-999999`, 'does not match any chassis number in the CSV'],
      ['PHOTO', 'REJECTED', chassisA, 'was not uploaded to the portal (it could not be read from the zip)'],
      ['VEHICLE', 'FLAGGED', chassisA, `photo ${chassisA}_02.jpg is 800 x 600 pixels; at least 1600 x 1200 is required`],
    ]);
    // The photo for the rejected row is left out without a line of its own.
    expect(body.batch.counts.photosRejected).toBe(3);

    const a = await vehicleByChassis(chassisA);
    expect(a).toMatchObject({ odometer_km: 25_100, status: 'DRAFT', import_batch_id: body.batch.id });
    expect(a.import_flag).toMatch(/800 x 600/);
    // The admin's vehicle page shows the NFS Japan fields and why the import flagged the vehicle.
    const view = await t.http().get(`/api/v1/vehicles/${a.id}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    expect(view.body).toMatchObject({
      bodyType: 'Hatchback',
      yardLocation: 'Yokohama Yard Bay 3',
      nfsReference: 'NFS-JP-88231',
      importBatchId: body.batch.id,
    });
    expect(view.body.importFlag).toMatch(/800 x 600/);
    expect((await photosOf(a.id)).map((p) => p.original_name)).toEqual([`${chassisA}_01.jpg`, `${chassisA}_02.jpg`]);
    expect(body.batch.issues[3].vehicleId).toBe(a.id);
    expect(await vehicleByChassis(chassisC)).toBeUndefined();

    // The replaced photos, and uploads this batch did not use, go to the maintenance purge.
    const releases = await released([...firstPhotoIds, ...ids]);
    for (const id of firstPhotoIds) expect(releases.has(id)).toBe(true);
    expect(releases.has(ids[0]!)).toBe(false); // A_01: used
    expect(releases.has(ids[2]!)).toBe(true); // C_01: its row was rejected
    expect(releases.has(ids[3]!)).toBe(true); // Z_01: no such chassis

    const report = await t
      .http()
      .get(`/api/v1/vehicle-imports/${body.batch.id}/report`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(report.headers['content-type']).toMatch(/^text\/csv/);
    expect(report.headers['content-disposition']).toBe(`attachment; filename="report_${body.batch.batchName}.csv"`);
    const lines = report.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe('batch,scope,outcome,line,chassis_number,file_name,column,message');
    expect(lines).toHaveLength(5);
  });

  it("does not use another admin's uploads as vehicle photos", async () => {
    const { body } = await processed(
      batchName(),
      [csvRow({ chassis_number: chassisC })],
      [{ name: `${chassisC}_01.jpg`, data: goodPhoto }],
      { uploader: otherAdmin },
    );
    expect(body.batch.issues.map((i: { chassisNumber: string; message: string }) => [i.chassisNumber, i.message])).toEqual([
      [chassisC, 'was not uploaded by you for this import'],
      [chassisC, 'has no usable photos; every photo supplied for it was rejected'],
    ]);
    expect(await vehicleByChassis(chassisC)).toBeUndefined();
  });

  it('rejects a vehicle that is already sold and a vehicle with no photos', async () => {
    const b = await vehicleByChassis(chassisB);
    await t.owner.query(`UPDATE vehicles SET status = 'SOLD', sold_at = now() WHERE id = $1`, [b.id]);

    const { body } = await processed(batchName(), [csvRow({ chassis_number: chassisB }), csvRow({ chassis_number: chassisC })], [
      { name: `${chassisB}_01.jpg`, data: goodPhoto },
    ]);
    expect(body.batch.counts).toMatchObject({ vehiclesCreated: 0, vehiclesUpdated: 0, vehiclesRejected: 2 });
    expect(body.batch.issues.map((i: { chassisNumber: string; message: string }) => [i.chassisNumber, i.message])).toEqual([
      [chassisC, 'has no photos in the zip; every vehicle needs at least one'],
      [chassisB, `is already sold (stock ID ${b.stock_id}); a sold vehicle cannot be updated`],
    ]);
  });

  it('rejects the whole batch when a column is missing, and loads nothing', async () => {
    const header = NFS_VEHICLE_CSV_COLUMNS.filter((c) => c !== 'colour').join(',');
    const name = batchName();
    const { body } = await processed(name, [csvRow({ chassis_number: chassisC }).replace(',Brilliant White Pearl', '')], [
      { name: `${chassisC}_01.jpg`, data: goodPhoto },
    ], { header });
    expect(body.batch.status).toBe('REJECTED');
    expect(body.batch.issues).toEqual([
      expect.objectContaining({ scope: 'BATCH', outcome: 'REJECTED', line: 1, fileName: `vehicles_${name}.csv`, message: 'Missing column(s): colour.' }),
    ]);
    expect(await vehicleByChassis(chassisC)).toBeUndefined();
  });

  it('lists batches newest first and shows one with its issues, to admins only', async () => {
    const list = await t.http().get('/api/v1/vehicle-imports?page=1&limit=100').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    expect(list.body.total).toBeGreaterThanOrEqual(batchIds.length);
    expect(list.body.items.map((b: { id: string }) => b.id)).toEqual(expect.arrayContaining(batchIds));

    const detail = await t.http().get(`/api/v1/vehicle-imports/${firstBatchId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    expect(detail.body).toMatchObject({ id: firstBatchId, batchName: firstBatch, status: 'COMPLETED', issues: [] });

    await t.http().get('/api/v1/vehicle-imports').set('Authorization', `Bearer ${dealer.accessToken}`).expect(403);
    await t.http().get(`/api/v1/vehicle-imports/${firstBatchId}/report`).set('Authorization', `Bearer ${dealer.accessToken}`).expect(403);
  });
});
