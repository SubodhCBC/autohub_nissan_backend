import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestApp, type SignedInUser } from './support/test-app.js';

/** Vehicle list import (/admin/upload): extract (match, translate, check) and commit. */
describe('Vehicle list import (e2e)', () => {
  const t = new TestApp();
  let admin: SignedInUser;
  let dealer: SignedInUser;
  let location: string;
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const chassis = (n: number) => `DR17V-${tag}${n}`;

  const headers = [
    'ロットNo.', '車台番号', '車名', '型式', 'グレード', 'ドア', 'シフト', '色', '燃料', '走行(千km)',
    '初度登録', '車検', '評価点', '備考', '希望価格(千円)', '福祉車両', '使用歴', '社内コード',
  ];
  const sampleRows = () => [
    ['1', chassis(1), 'NV100クリッパー', 'HBD-DR17V', 'DX', '5', 'AT', '白', 'ガソリン', '84', '2018.11', '抹消', 'R CC', '修復歴あり', '230', '', '', 'X1'],
    ['2', chassis(2), 'ノート', 'DBA-E12', 'X', '5', 'CVT', 'パールホワイト', 'ガソリン', '42', 'R2.03', 'R6.03', '4 B', 'ナビ・バックカメラ付', '380', '課税', '', 'X2'],
    ['3', chassis(3), 'セレナ', 'DAA-GFC27', 'ハイウェイスターV', '5', 'CVT', '黒', 'ハイブリッド', '61', 'H30.06', '', '3.5 CC', '', '640', '', 'レンタカー使用', 'X3'],
    ['4', chassis(4), 'デイズ', 'DBA-B21W', 'J', '5', 'コラムAT', '銀', 'ガソリン', '98', '2016.02', '2025.02', '3.5 BB', '', '150', '', '', 'X4'],
    ['5', chassis(5), 'サクラ', 'ZAA-B6AW', 'G', '5', '', 'ライトブルー', '電気', '12', '令和4年11月', '', '4.5 AA', '', '1,350', '', 'リース', 'X5'],
    ['6', chassis(6), 'リーフ', 'ZAA-ZE1', 'X', '5', '', '赤', '電気', '35', '2019.05', '', '4 BB', '', '980', '', '', 'X6'],
  ];
  const extract = (rows: string[][], user: SignedInUser = admin, hdrs = headers) =>
    t
      .http()
      .post('/api/v1/vehicle-imports/extract')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        fileName: 'nps-2026-12.csv',
        encoding: 'UTF-8',
        delimiter: 'comma',
        headers: hdrs,
        rows: rows.map((cells, i) => ({ line: i + 2, cells })),
      });
  const commit = (rows: { line: number; values: Record<string, string | null> }[], key = randomUUID(), publish = false) =>
    t
      .http()
      .post('/api/v1/vehicle-imports/commit')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .set('Idempotency-Key', key)
      .send({ fileName: 'nps-2026-12.csv', publish, rows });
  /** The extract's rows as a commit sends them: non-empty values, optionally the location set for all. */
  const toCommit = (rows: { line: number; values: Record<string, string | null> }[], withLocation = true) =>
    rows.map((r) => ({
      line: r.line,
      values: Object.fromEntries(
        Object.entries({
          ...r.values,
          japanLocation: withLocation ? location : null,
          transmission: r.values['transmission'] ?? 'FAT',
        }).filter(
          ([, v]) => v !== null,
        ),
      ) as Record<string, string>,
    }));

  let existingId: string;

  beforeAll(async () => {
    await t.start();
    admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    dealer = await t.signIn(await t.createUser('DEALER', await t.createDealer('APPROVED')));
    const settings = await t.http().get('/api/v1/settings').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    location = settings.body.pricing.locationCharges[0].location;
    // An unsold vehicle with chassis 6: that row updates it.
    const created = await t
      .http()
      .post('/api/v1/vehicles')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        vinChassis: chassis(6), model: 'Leaf', grade: 'S', color: 'Red', fuelType: 'Electric', odometerKm: 30000,
        firstRegistration: '2019.05', auctionCondition: '4 BB', carCostJPY: 900000, japanLocation: location,
      })
      .expect(201);
    existingId = created.body.id;
    t.ai.translations.set('ナビ・バックカメラ付', 'Navigation and reversing camera');
    t.ai.columns.set('社内コード', { field: null, confidence: 0, headerEn: 'Internal code' });
  });

  beforeEach(async () => {
    await t.resetRateLimits();
    t.ai.failing = false;
  });

  afterAll(async () => {
    await t.stop();
  });

  it('extracts the sample: columns matched, cells translated and normalised, rows checked', async () => {
    const res = await extract(sampleRows()).expect(200);
    const { columns, rows, stats } = res.body;

    expect(columns[1]).toEqual({ index: 1, header: '車台番号', headerEn: 'Chassis No.', field: 'vinChassis', confidence: 0.95 });
    expect(columns[9]).toMatchObject({ field: 'odometerKm', headerEn: 'Mileage (1,000 km)' });
    expect(columns[14]).toMatchObject({ field: 'carCostJPY', headerEn: 'Asking price (¥1,000)' });
    expect(columns[17]).toEqual({ index: 17, header: '社内コード', headerEn: 'Internal code', field: null, confidence: 0 });

    expect(rows).toHaveLength(6);
    for (const row of rows) expect(Object.keys(row.values).sort()).toEqual(expect.arrayContaining(['vinChassis', 'memo', 'japanLocation']));
    expect(Object.keys(rows[0].values)).toHaveLength(20);

    const [first, second, third, , fifth, sixth] = rows;
    expect(first.values).toMatchObject({
      vinChassis: chassis(1), model: 'NV100 Clipper', odometerKm: '84000', carCostJPY: '230000',
      inspectionExpiry: 'Deregistered', transmission: null, color: 'White', fuelType: 'Gasoline',
      remarks: 'Repair history', japanLocation: null,
    });
    expect(first.original).toMatchObject({ model: 'NV100クリッパー', transmission: 'AT', odometerKm: '84', carCostJPY: '230' });
    expect(first.translated).toEqual(expect.arrayContaining(['model', 'color', 'fuelType', 'inspectionExpiry', 'remarks']));
    expect(first.warnings).toContainEqual({ field: 'transmission', message: '"AT" isn\'t a known transmission code. Choose one.' });
    // Japan location is optional: no column for it is not an error.
    expect(first.errors).toEqual([]);
    expect(first.mode).toBe('CREATE');
    expect(first.warnings).toContainEqual({ field: null, message: 'No photos yet. Use Bulk upload images.' });

    expect(second.values).toMatchObject({
      model: 'Note', color: 'Pearl White', firstRegistration: '2020.03', inspectionExpiry: '2024.03',
      carCostJPY: '380000', welfareVehicle: 'Taxable', remarks: 'Navigation and reversing camera',
    });
    expect(third.values).toMatchObject({ grade: 'Highway Star V', vehicleHistory: 'Rental', firstRegistration: '2018.06', fuelType: 'Hybrid' });
    expect(fifth.values).toMatchObject({ firstRegistration: '2022.11', carCostJPY: '1350000', vehicleHistory: 'Lease (business use)' });
    expect(sixth).toMatchObject({ mode: 'UPDATE', existingVehicleId: existingId });

    expect(stats).toMatchObject({ rowCount: 6, validCount: 6, issueCount: 0, newCount: 5, updateCount: 1, unmatchedColumns: ['社内コード'], duplicateChassis: [] });
    expect(stats.translatedCells).toBeGreaterThan(0);
    expect(stats.missing).toContainEqual({ field: 'japanLocation', count: 6 });

    // The remark is now in the cache: a second extract sends nothing to translation.
    const callsBefore = t.ai.calls.filter((c) => c.startsWith('translate')).length;
    const again = await extract(sampleRows()).expect(200);
    expect(again.body.rows[1].values.remarks).toBe('Navigation and reversing camera');
    expect(t.ai.calls.filter((c) => c.startsWith('translate')).length).toBe(callsBefore);
  });

  it('commits the verified rows once, without a Japan location: 5 created, 1 updated, recorded as an import batch', async () => {
    const extracted = await extract(sampleRows()).expect(200);
    const rows = toCommit(extracted.body.rows, false);
    const key = randomUUID();
    const res = await commit(rows, key).expect(201);
    expect(res.body).toMatchObject({ publish: false, createdCount: 5, updatedCount: 1 });
    expect(res.body.vehicles).toHaveLength(6);
    expect(res.body.vehicles[0]).toMatchObject({ line: 2, action: 'CREATED', title: '2018 Nissan NV100 Clipper' });
    expect(res.body.vehicles[5]).toMatchObject({ line: 7, vehicleId: existingId, action: 'UPDATED' });
    const sum = res.body.vehicles.reduce((s: number, v: { totalBuyPriceNZD: number }) => s + v.totalBuyPriceNZD, 0);
    expect(res.body.totalNZD).toBeCloseTo(sum, 2);

    const vehicle = await t.http().get(`/api/v1/vehicles/${existingId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    // The updated vehicle keeps its own location; a new one has none, and a location charge of 0.
    expect(vehicle.body).toMatchObject({
      importBatchId: res.body.importBatchId, odometerKm: 35000, carCostJPY: 980000, status: 'DRAFT', japanLocation: location,
    });
    const created = await t.http().get(`/api/v1/vehicles/${res.body.vehicles[0].vehicleId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    expect(created.body).toMatchObject({ japanLocation: null, location: 'Japan', priceBreakdown: { japanLocation: null, locationChargeJPY: 0 } });
    expect(created.body.totalBuyPriceNZD).toBe(res.body.vehicles[0].totalBuyPriceNZD);
    const batch = await t.http().get(`/api/v1/vehicle-imports/${res.body.importBatchId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    expect(batch.body).toMatchObject({ source: 'CSV_UPLOAD', fileName: 'nps-2026-12.csv', status: 'COMPLETED', counts: { vehiclesCreated: 5, vehiclesUpdated: 1 } });

    // The same key again: the first answer, and nothing created.
    const count = async () => (await t.owner.query(`SELECT count(*)::int AS n FROM vehicles WHERE vin_chassis LIKE $1`, [`DR17V-${tag}%`])).rows[0].n;
    const before = await count();
    const replay = await commit(rows, key).expect(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(res.body);
    expect(await count()).toBe(before);

    const { rows: audit } = await t.owner.query(
      `SELECT action, metadata->>'createdCount' AS created FROM audit_logs WHERE action = 'vehicles.import_committed' AND target_id = $1`,
      [res.body.importBatchId],
    );
    expect(audit).toEqual([{ action: 'vehicles.import_committed', created: '5' }]);
  });

  it('flags the same chassis on two rows and a sold chassis', async () => {
    const rows = sampleRows().slice(0, 2);
    rows[1]![1] = chassis(1);
    const dup = await extract(rows).expect(200);
    expect(dup.body.rows[0].errors).toContainEqual({ field: null, message: 'Same chassis No. as row 3' });
    expect(dup.body.rows[1].errors).toContainEqual({ field: null, message: 'Same chassis No. as row 2' });
    expect(dup.body.stats.duplicateChassis).toEqual([chassis(1)]);

    await t.owner.query(`UPDATE vehicles SET status = 'SOLD', sold_at = now() WHERE vin_chassis = $1`, [chassis(1)]);
    const sold = await extract(sampleRows().slice(0, 1)).expect(200);
    expect(sold.body.rows[0].errors).toContainEqual({ field: null, message: 'This chassis is already sold.' });
    const refused = await commit(toCommit(sold.body.rows)).expect(422);
    expect(refused.body.rows).toEqual([{ line: 2, errors: [{ field: 'vinChassis', message: 'This chassis is already sold.' }] }]);
  });

  it('refuses a commit with a bad value: 422 naming the line and field, nothing saved', async () => {
    const extracted = await extract([sampleRows()[3]!]).expect(200);
    const rows = toCommit(extracted.body.rows);
    rows[0]!.values['odometerKm'] = '84k';
    const res = await commit(rows).expect(422);
    expect(res.body).toMatchObject({
      statusCode: 422,
      error: 'Unprocessable Entity',
      message: "1 row didn't pass the check.",
      rows: [{ line: 2, errors: [{ field: 'odometerKm', message: 'Whole number' }] }],
    });
    const { rows: saved } = await t.owner.query(`SELECT 1 FROM vehicles WHERE vin_chassis = $1`, [chassis(4)]);
    expect(saved.length).toBeLessThanOrEqual(1); // created by the earlier commit, not by this one
    await commit([{ line: 2, values: { ...rows[0]!.values, odometerKm: '84000', bogus: 'x' } as Record<string, string> }]).expect(400);
  });

  it('keeps going when translation fails, with a warning on the cell', async () => {
    t.ai.failing = true;
    const rows = [sampleRows()[1]!];
    rows[0]![13] = 'ワンオーナー禁煙車';
    const res = await extract(rows).expect(200);
    expect(res.body.rows[0].values.remarks).toBe('ワンオーナー禁煙車');
    expect(res.body.rows[0].warnings).toContainEqual({ field: 'remarks', message: "Couldn't translate automatically. Check this value." });
    // The unmatched column keeps its header.
    expect(res.body.columns[17].headerEn).toBe('社内コード');
  });

  it('refuses other roles, files over the limits and files with no usable column', async () => {
    await extract(sampleRows(), dealer).expect(403);
    const tooWide = Array.from({ length: 61 }, (_, i) => `col${i}`);
    expect((await extract([['1']], admin, tooWide).expect(413)).body.message).toBe('The file has 61 columns; the most is 60.');
    const none = await extract([['a', 'b']], admin, ['foo', 'bar']).expect(422);
    expect(none.body.message).toMatch(/^None of the columns could be matched to Chassis No\., Model/);
    await extract([]).expect(422);
  });
});
