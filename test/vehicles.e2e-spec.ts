import sharp from 'sharp';
import type { Test } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MaintenanceService } from '../src/modules/maintenance/maintenance.service.js';
import { VehicleExpiryWorker } from '../src/modules/vehicles/vehicle-expiry.worker.js';
import { TestApp, type SignedInUser } from './support/test-app.js';

describe('Vehicles inventory, batch upload & 72h expiry (e2e)', () => {
  const t = new TestApp();
  let admin: SignedInUser;
  let dealer: SignedInUser;

  beforeAll(async () => {
    await t.start();
    const dealerId = await t.createDealer('APPROVED');
    await t.owner.query(
      `UPDATE dealers SET location = 'Tauranga', region = 'Bay of Plenty', compliance_centre_id = 'AKL' WHERE id = $1`,
      [dealerId],
    );
    dealer = await t.signIn(await t.createUser('DEALER', dealerId));
    admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
  });

  beforeEach(async () => {
    await t.resetRateLimits();
  });

  afterAll(async () => {
    await t.stop();
  });

  it('supports batch photo upload, batch vehicle publish, dealer price hiding, and 72h auto-withdraw', async () => {
    const img1 = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#c3002f' } }).jpeg().toBuffer();
    const img2 = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#0f172a' } }).jpeg().toBuffer();

    const uploaded = await t
      .http()
      .post('/api/v1/files/batch')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .attach('files', img1, 'NIS-1_1.jpg')
      .attach('files', img2, 'NIS-2_1.jpg')
      .expect(201);
    expect(uploaded.body.items).toHaveLength(2);

    const tag = Date.now().toString(36).toUpperCase();
    const batchRes = await t
      .http()
      .post('/api/v1/vehicles/batch')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        publish: true,
        vehicles: [
          {
            stockId: `NIS-${tag}-1`,
            vinChassis: `E13-${tag}1`,
            model: 'Note e-Power',
            grade: 'X',
            year: 2023,
            odometerKm: 14200,
            transmission: 'e-Power Drive',
            color: 'White',
            fuelType: 'e-Power',
            driveType: '2WD',
            engineCc: 1200,
            auctionGrade: '4.5',
            interiorGrade: 'A',
            exteriorGrade: 'B',
            japanLocation: 'Yokohama',
            carCostJPY: 1_500_000,
            images: [{ storedFileId: uploaded.body.items[0].id }],
            vehicleCharges: [{ label: 'Detailing', amountNZD: 120 }],
          },
          {
            stockId: `NIS-${tag}-2`,
            vinChassis: `T33-${tag}2`,
            model: 'X-Trail Hybrid',
            grade: 'G e-4ORCE',
            year: 2022,
            odometerKm: 31000,
            transmission: 'e-Power Drive',
            color: 'Black',
            fuelType: 'e-Power',
            driveType: 'e-4ORCE AWD',
            engineCc: 1500,
            auctionGrade: '4.5',
            interiorGrade: 'B',
            exteriorGrade: 'B',
            japanLocation: 'Kobe',
            carCostJPY: 2_580_000,
            images: [{ storedFileId: uploaded.body.items[1].id }],
          },
        ],
      })
      .expect(201);
    expect(batchRes.body.items).toHaveLength(2);
    const vehicleId = batchRes.body.items[0].id as string;

    // Dealer gets Total Buy Price + indicative Component C only (no carCostJPY/priceBreakdown).
    const dealerView = await t
      .http()
      .get(`/api/v1/vehicles/${vehicleId}`)
      .set('Authorization', `Bearer ${dealer.accessToken}`)
      .expect(200);
    expect(dealerView.body.totalBuyPriceNZD).toBe(25_362.33);
    expect(dealerView.body.carCostJPY).toBeUndefined();
    expect(dealerView.body.priceBreakdown).toBeUndefined();
    expect(dealerView.body.componentCPreview.autohubDelivery.totalNZD).toBe(640); // 520 + 120
    expect(dealerView.body.images[0].url).toBeTruthy();

    // Expire listing and run the 72h worker.
    await t.owner.query(`UPDATE vehicles SET listing_expires_at = now() - interval '1 minute' WHERE id = $1`, [vehicleId]);
    const swept = await t.app.get(VehicleExpiryWorker).sweepExpired();
    expect(swept).toBeGreaterThanOrEqual(1);

    const afterSweep = await t
      .http()
      .get(`/api/v1/vehicles/${vehicleId}`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(afterSweep.body.status).toBe('WITHDRAWN');
    expect(afterSweep.body.withdrawal.automatic).toBe(true);

    // Re-publish works after auto-withdrawal.
    const republished = await t
      .http()
      .post(`/api/v1/vehicles/${vehicleId}/publish`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(republished.body.status).toBe('AVAILABLE');
  });

  it('runs the single-vehicle lifecycle: draft, filters, full edit, publish, withdraw, and its guards', async () => {
    const tag = Date.now().toString(36).toUpperCase();
    const asAdmin = (req: Test) => req.set('Authorization', `Bearer ${admin.accessToken}`);
    const draftBody = {
      stockId: `LC-${tag}`,
      vinChassis: `ze1-${tag}`,
      model: 'Leaf',
      grade: 'G',
      year: 2021,
      odometerKm: 22000,
      color: 'Blue',
      transmission: 'automatic',
      fuelType: '100% Electric',
      driveType: '2WD',
      auctionGrade: '4',
      japanLocation: 'yokohama',
      carCostJPY: 1_200_000,
      fuelEconomy: '6.5 km/kWh',
      overallCondition: 'Very good',
      conditionSummary: 'Light wear on driver seat',
      inspectionDate: '2026-11-20',
      conditionReportUrl: 'https://reports.example.com/leaf.pdf',
      location: 'Yokohama yard B',
      knownDefects: ['Small chip on bonnet'],
      stockReference: `REF-${tag}`,
      images: [{ url: 'https://cdn.example.com/leaf-front.jpg' }],
      vehicleCharges: [{ label: 'Battery health report', amountNZD: 80 }],
      supportingDocuments: [{ name: 'Auction sheet', type: 'AUCTION_SHEET', url: 'https://docs.example.com/sheet.pdf' }],
    };

    const created = await asAdmin(t.http().post('/api/v1/vehicles')).send(draftBody).expect(201);
    const id = created.body.id as string;
    expect(created.body).toMatchObject({
      status: 'DRAFT',
      vinChassis: `ZE1-${tag}`,
      transmission: 'Automatic',
      japanLocation: 'Yokohama',
      publishedAt: null,
      stockReference: `REF-${tag}`,
    });
    expect(created.body.supportingDocuments).toHaveLength(1);

    // Guards on create: unknown Japan location, and an active duplicate Stock ID (case-insensitive).
    await asAdmin(t.http().post('/api/v1/vehicles'))
      .send({ ...draftBody, stockId: `LC2-${tag}`, vinChassis: `ZE1X-${tag}`, japanLocation: 'Sapporo' })
      .expect(400);
    await asAdmin(t.http().post('/api/v1/vehicles'))
      .send({ ...draftBody, stockId: `lc-${tag}`.toLowerCase(), vinChassis: `ZE1Y-${tag}` })
      .expect(409);
    await asAdmin(t.http().post('/api/v1/vehicles/batch'))
      .send({ vehicles: [{ ...draftBody, vinChassis: `ZE1Z-${tag}` }] })
      .expect(409);

    // Every list filter at once finds the draft for staff; RLS hides drafts from dealers.
    const filtered = await asAdmin(t.http().get('/api/v1/vehicles'))
      .query({
        status: 'DRAFT',
        make: 'nissan',
        fuelType: '100% electric',
        transmission: 'automatic',
        driveType: '2wd',
        japanLocation: 'YOKOHAMA',
        minYear: 2020,
        maxYear: 2022,
        search: tag,
        limit: 5,
      })
      .expect(200);
    expect(filtered.body.items.map((v: { id: string }) => v.id)).toEqual([id]);
    await asAdmin(t.http().get('/api/v1/vehicles')).query({ minYear: 2022, maxYear: 2021 }).expect(400);
    const dealerList = await t
      .http()
      .get('/api/v1/vehicles')
      .query({ search: tag })
      .set('Authorization', `Bearer ${dealer.accessToken}`)
      .expect(200);
    expect(dealerList.body.items).toHaveLength(0);
    await t.http().get(`/api/v1/vehicles/${id}`).set('Authorization', `Bearer ${dealer.accessToken}`).expect(404);
    await t.http().post('/api/v1/vehicles').set('Authorization', `Bearer ${dealer.accessToken}`).send(draftBody).expect(403);

    // Full edit: every field, including clearing the nullable ones and replacing the child lists.
    const edited = await asAdmin(t.http().patch(`/api/v1/vehicles/${id}`))
      .send({
        stockId: `LC-${tag}-B`,
        vinChassis: `ze1b-${tag}`,
        make: 'Nissan',
        model: 'Leaf e+',
        grade: 'X',
        year: 2022,
        odometerKm: 30,
        odometerUnit: 'mi',
        transmission: 'Automatic',
        color: 'Silver',
        fuelType: '100% Electric',
        driveType: '2WD',
        engineCc: 0,
        fuelEconomy: null,
        auctionGrade: '5',
        interiorGrade: 'A',
        exteriorGrade: 'A',
        overallCondition: null,
        conditionSummary: null,
        inspectionDate: null,
        conditionReportUrl: null,
        location: 'Kobe yard',
        japanLocation: 'Kobe',
        knownDefects: [],
        carCostJPY: 1_350_000,
        stockReference: null,
        images: [{ url: 'https://cdn.example.com/leaf-side.jpg' }, { url: 'https://cdn.example.com/leaf-rear.jpg' }],
        vehicleCharges: [],
        supportingDocuments: [],
      })
      .expect(200);
    expect(edited.body).toMatchObject({
      stockId: `LC-${tag}-B`,
      vinChassis: `ZE1B-${tag}`,
      odometerUnit: 'mi',
      fuelEconomy: null,
      inspectionDate: null,
      japanLocation: 'Kobe',
      carCostJPY: 1_350_000,
      knownDefects: [],
      vehicleCharges: [],
      supportingDocuments: [],
    });
    expect(edited.body.images).toHaveLength(2);

    // Edit guards: empty body, unknown id, and a Stock ID that another active vehicle holds.
    await asAdmin(t.http().patch(`/api/v1/vehicles/${id}`)).send({}).expect(400);
    await asAdmin(t.http().patch('/api/v1/vehicles/01a2b3c4-0000-7000-8000-000000000000'))
      .send({ color: 'Red' })
      .expect(404);
    const other = await asAdmin(t.http().post('/api/v1/vehicles'))
      .send({ ...draftBody, stockId: `LC-${tag}-O`, vinChassis: `ZE1O-${tag}` })
      .expect(201);
    await asAdmin(t.http().patch(`/api/v1/vehicles/${id}`)).send({ stockId: other.body.stockId }).expect(409);

    // Publish (DRAFT → AVAILABLE): the dealer now sees it, without internal pricing.
    const published = await asAdmin(t.http().post(`/api/v1/vehicles/${id}/publish`)).expect(200);
    expect(published.body.status).toBe('AVAILABLE');
    expect(published.body.listingExpiresAt).toBeTruthy();
    const dealerView = await t
      .http()
      .get(`/api/v1/vehicles/${id}`)
      .set('Authorization', `Bearer ${dealer.accessToken}`)
      .expect(200);
    expect(dealerView.body.carCostJPY).toBeUndefined();
    expect(dealerView.body.withdrawal).toBeUndefined();

    // Manual withdrawal records who and why; unknown ids are 404.
    const withdrawn = await asAdmin(t.http().post(`/api/v1/vehicles/${id}/withdraw`))
      .send({ reason: 'Damaged in yard' })
      .expect(200);
    expect(withdrawn.body.status).toBe('WITHDRAWN');
    expect(withdrawn.body.withdrawal).toMatchObject({ automatic: false, reason: 'Damaged in yard' });
    await asAdmin(t.http().post('/api/v1/vehicles/01a2b3c4-0000-7000-8000-000000000000/withdraw'))
      .send({ reason: 'x' })
      .expect(404);
    await asAdmin(t.http().post('/api/v1/vehicles/01a2b3c4-0000-7000-8000-000000000000/publish')).expect(404);

    // A withdrawn vehicle frees its Stock ID: a new one may take it, and then re-publishing the old one conflicts.
    await asAdmin(t.http().post('/api/v1/vehicles'))
      .send({ ...draftBody, stockId: `LC-${tag}-B`, vinChassis: `ZE1N-${tag}` })
      .expect(201);
    await asAdmin(t.http().post(`/api/v1/vehicles/${id}/publish`)).expect(409);
  });

  it('attaches bulk photos by chassis, queues unmatched ones, auto-matches them on create, and upserts batches', async () => {
    const tag = Date.now().toString(36).toUpperCase();
    const asAdmin = (req: Test) => req.set('Authorization', `Bearer ${admin.accessToken}`);
    const jpeg = (background: string) =>
      sharp({ create: { width: 24, height: 16, channels: 3, background } }).jpeg().toBuffer();
    const upload = async (...colours: string[]) => {
      let req = asAdmin(t.http().post('/api/v1/files/batch'));
      for (const [i, colour] of colours.entries()) req = req.attach('files', await jpeg(colour), `p${i}.jpg`);
      const res = await req.expect(201);
      return res.body.items.map((f: { id: string }) => f.id) as string[];
    };
    const row = (stockId: string, vinChassis: string, extra: Record<string, unknown> = {}) => ({
      stockId,
      vinChassis,
      model: 'Kicks e-Power',
      grade: 'X',
      year: 2022,
      odometerKm: 18000,
      color: 'Grey',
      fuelType: 'Hybrid',
      auctionGrade: '4',
      japanLocation: 'Nagoya',
      carCostJPY: 1_400_000,
      ...extra,
    });

    const target = await asAdmin(t.http().post('/api/v1/vehicles')).send(row(`BP-${tag}`, `P15-${tag}-1`)).expect(201);
    const targetId = target.body.id as string;
    const [red, green, blue, black] = await upload('#ff0000', '#00ff00', '#0000ff', '#000000');

    // Preview: the target's chassis matches whatever its formatting; an unknown chassis does not.
    const preview = await asAdmin(t.http().post('/api/v1/vehicles/photos/match'))
      .send({ keys: [`p15 ${tag.toLowerCase()} 1`, `Q-${tag}`] })
      .expect(200);
    expect(preview.body.items[0]).toMatchObject({ chassisKey: `P15${tag}1`, vehicle: { id: targetId, imageCount: 0 } });
    expect(preview.body.items[1]).toMatchObject({ vehicle: null, queued: null });

    // Missing-images filter lists the target before any photo is attached.
    const missing = await asAdmin(t.http().get('/api/v1/vehicles')).query({ hasImages: 'false', search: tag }).expect(200);
    expect(missing.body.items.map((v: { id: string }) => v.id)).toContain(targetId);

    // Submit: two photos attach to the target, one goes to the auto-match queue for an unknown chassis.
    const submitted = await asAdmin(t.http().post('/api/v1/vehicles/photos'))
      .send({
        groups: [
          { key: `P15-${tag}-1`, archiveName: 'p15.zip', storedFileIds: [red, green] },
          { key: `q-${tag}`, archiveName: 'q.zip', storedFileIds: [blue] },
        ],
      })
      .expect(201);
    expect(submitted.body).toMatchObject({
      attachedPhotosCount: 2,
      updatedVehiclesCount: 1,
      queuedPhotosCount: 1,
      queuedVinsCount: 1,
      skippedKeys: [],
    });
    const withPhotos = await asAdmin(t.http().get(`/api/v1/vehicles/${targetId}`)).expect(200);
    expect(withPhotos.body.images).toHaveLength(2);
    const notMissing = await asAdmin(t.http().get('/api/v1/vehicles')).query({ hasImages: 'false', search: tag }).expect(200);
    expect(notMissing.body.items.map((v: { id: string }) => v.id)).not.toContain(targetId);

    // The same photo uploaded again is recognised by content and not attached twice.
    const [redAgain] = await upload('#ff0000');
    const again = await asAdmin(t.http().post('/api/v1/vehicles/photos'))
      .send({ groups: [{ key: `P15${tag}1`, archiveName: 'again.zip', storedFileIds: [redAgain] }] })
      .expect(201);
    expect(again.body.attached[0]).toMatchObject({ added: 0, duplicates: 1 });

    // Guards: a file twice, a non-image file, no queueing when asked not to, dealers refused.
    await asAdmin(t.http().post('/api/v1/vehicles/photos'))
      .send({ groups: [{ key: 'X1', archiveName: 'x.zip', storedFileIds: [black, black] }] })
      .expect(400);
    const pdf = await asAdmin(t.http().post('/api/v1/files'))
      .attach('file', Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'), 'doc.pdf')
      .expect(201);
    await asAdmin(t.http().post('/api/v1/vehicles/photos'))
      .send({ groups: [{ key: 'X1', archiveName: 'x.zip', storedFileIds: [pdf.body.id] }] })
      .expect(400);
    const skipped = await asAdmin(t.http().post('/api/v1/vehicles/photos'))
      .send({ queueUnmatched: false, groups: [{ key: `NOPE-${tag}`, archiveName: 'n.zip', storedFileIds: [black] }] })
      .expect(201);
    expect(skipped.body.skippedKeys).toEqual([`NOPE-${tag}`]);
    await t
      .http()
      .post('/api/v1/vehicles/photos/match')
      .set('Authorization', `Bearer ${dealer.accessToken}`)
      .send({ keys: ['X1'] })
      .expect(403);

    // The queue lists the unmatched chassis with its photo and who saved it.
    const queue = await asAdmin(t.http().get('/api/v1/vehicles/photo-queue')).query({ limit: 100 }).expect(200);
    const entry = queue.body.items.find((e: { chassisKey: string }) => e.chassisKey === `Q${tag}`);
    expect(entry).toMatchObject({ archiveName: 'q.zip', savedByEmail: admin.email });
    expect(entry.photos).toHaveLength(1);
    expect(entry.photos[0].url).toBeTruthy();

    // Creating a vehicle with that chassis picks up the queued photo and empties the entry.
    const autoMatched = await asAdmin(t.http().post('/api/v1/vehicles')).send(row(`BQ-${tag}`, `Q-${tag}`)).expect(201);
    expect(autoMatched.body.images).toHaveLength(1);
    const after = await asAdmin(t.http().post('/api/v1/vehicles/photos/match')).send({ keys: [`Q-${tag}`] }).expect(200);
    expect(after.body.items[0]).toMatchObject({ vehicle: { id: autoMatched.body.id }, queued: null });

    // Removing a queue entry: 204, then 404.
    await asAdmin(t.http().post('/api/v1/vehicles/photos'))
      .send({ groups: [{ key: `R-${tag}`, archiveName: 'r.zip', storedFileIds: [black] }] })
      .expect(201);
    const queued = await asAdmin(t.http().post('/api/v1/vehicles/photos/match')).send({ keys: [`R-${tag}`] }).expect(200);
    const entryId = queued.body.items[0].queued.entryId as string;
    await asAdmin(t.http().delete(`/api/v1/vehicles/photo-queue/${entryId}`)).expect(204);
    await asAdmin(t.http().delete(`/api/v1/vehicles/photo-queue/${entryId}`)).expect(404);

    // Batch: without upsert an existing vehicle conflicts; with upsert it is updated, photos appended and published,
    // a new row is created and picks up its queued photo.
    await asAdmin(t.http().post('/api/v1/vehicles/photos'))
      .send({ groups: [{ key: `S-${tag}`, archiveName: 's.zip', storedFileIds: [redAgain] }] })
      .expect(201);
    const batch = {
      publish: true,
      vehicles: [
        row(`BP-${tag}`, `P15-${tag}-1`, { color: 'Burgundy', images: [{ url: 'https://cdn.example.com/kicks-rear.jpg' }] }),
        row(`BS-${tag}`, `S-${tag}`),
      ],
    };
    await asAdmin(t.http().post('/api/v1/vehicles/batch')).send(batch).expect(409);
    const upserted = await asAdmin(t.http().post('/api/v1/vehicles/batch')).send({ ...batch, upsert: true }).expect(201);
    expect(upserted.body.summary).toEqual({ created: 1, updated: 1, autoMatchedVehicles: 1, autoMatchedPhotos: 1 });
    expect(upserted.body.items[0]).toMatchObject({ id: targetId, color: 'Burgundy', status: 'AVAILABLE' });
    expect(upserted.body.items[0].images).toHaveLength(3);
    expect(upserted.body.items[1].images).toHaveLength(1);

    // Upsert still refuses a Stock ID that belongs to a different chassis.
    const conflict = await asAdmin(t.http().post('/api/v1/vehicles/batch'))
      .send({ upsert: true, vehicles: [row(`BP-${tag}`, `OTHER-${tag}`)] })
      .expect(409);
    expect(conflict.body.message).toContain('Row 1');
  });

  it('stores NPS sheet vehicles: server stock IDs, memo hidden from dealers, filters, search and chassis upsert', async () => {
    const tag = Date.now().toString(36).toUpperCase();
    const asAdmin = (req: Test) => req.set('Authorization', `Bearer ${admin.accessToken}`);
    const asDealer = (req: Test) => req.set('Authorization', `Bearer ${dealer.accessToken}`);
    const npsRow = (vinChassis: string, extra: Record<string, unknown> = {}) => ({
      vinChassis,
      model: 'Serena',
      grade: 'Highway Star V',
      odometerKm: 84_000,
      transmission: 'cat',
      color: 'Pearl',
      fuelType: 'Gasoline',
      firstRegistration: '2019.04',
      inspectionExpiry: 'Deregistered',
      auctionCondition: '3.5 cc',
      vehicleHistory: 'Rental',
      welfareVehicle: 'Taxable',
      doors: 5,
      lotNo: `L${tag}`,
      modelCode: `5BA-${tag}`,
      meter: 'Replaced',
      remarks: 'Rear bumper scuffs',
      memo: 'Internal: bid ceiling 400k',
      japanLocation: 'Yokohama',
      carCostJPY: 380_000,
      ...extra,
    });

    // Single create without a Stock ID: the server assigns NIS-<year>-<number> and derives year / grade / make.
    const created = await asAdmin(t.http().post('/api/v1/vehicles'))
      .send({ ...npsRow(`C27-${tag}1`), bodyType: 'mpv', publish: true })
      .expect(201);
    expect(created.body.stockId).toMatch(/^NIS-\d{4}-\d{4,}$/);
    expect(created.body).toMatchObject({
      bodyType: 'MPV',
      make: 'Nissan',
      year: 2019,
      transmission: 'CAT',
      auctionGrade: '3.5',
      auctionCondition: '3.5 CC',
      firstRegistration: '2019.04',
      vehicleHistory: 'Rental',
      driveType: null,
      interiorGrade: null,
      memo: 'Internal: bid ceiling 400k',
    });

    // Batch create: rows without Stock IDs get the next consecutive IDs.
    const batch = await asAdmin(t.http().post('/api/v1/vehicles/batch'))
      .send({ publish: true, vehicles: [npsRow(`C27-${tag}2`), npsRow(`C27-${tag}3`, { memo: undefined })] })
      .expect(201);
    const [n1, n2] = batch.body.items.map((v: { stockId: string }) => Number(v.stockId.split('-')[2]));
    expect(n1).toBeGreaterThan(Number(created.body.stockId.split('-')[2]));
    expect(n2).toBe(n1! + 1);

    // Dealers see the NPS fields and remarks, never the memo.
    const dealerView = await asDealer(t.http().get(`/api/v1/vehicles/${created.body.id}`)).expect(200);
    expect(dealerView.body).toMatchObject({ modelCode: `5BA-${tag}`, remarks: 'Rear bumper scuffs', lotNo: `L${tag}`, bodyType: 'MPV' });
    expect(dealerView.body).not.toHaveProperty('memo');

    // Filters on auction grade and vehicle history; search covers model code, lot no. and chassis.
    const filtered = await asAdmin(t.http().get('/api/v1/vehicles'))
      .query({ auctionGrade: '3.5,R', vehicleHistory: 'Rental', search: `5BA-${tag}`, limit: 100 })
      .expect(200);
    expect(filtered.body.items).toHaveLength(3);
    const none = await asAdmin(t.http().get('/api/v1/vehicles'))
      .query({ auctionGrade: '5', search: `L${tag}`, limit: 100 })
      .expect(200);
    expect(none.body.items).toHaveLength(0);
    const dealerSearch = await asDealer(t.http().get('/api/v1/vehicles')).query({ search: 'bid ceiling', limit: 100 }).expect(200);
    expect(dealerSearch.body.items).toHaveLength(0);

    // Chassis-only upsert: updates the active vehicle (empty memo keeps the old one) and a withdrawn one.
    const withdrawnId = batch.body.items[1].id as string;
    await asAdmin(t.http().post(`/api/v1/vehicles/${withdrawnId}/withdraw`)).send({ reason: 'Re-listing' }).expect(200);
    const upsert = await asAdmin(t.http().post('/api/v1/vehicles/batch'))
      .send({
        upsert: true,
        vehicles: [
          npsRow(`c27-${tag}1`, { memo: '', carCostJPY: 395_000, auctionCondition: '4 B' }),
          npsRow(`C27-${tag}3`, { remarks: 'Bumper repaired' }),
        ],
      })
      .expect(201);
    expect(upsert.body.summary).toMatchObject({ created: 0, updated: 2 });
    expect(upsert.body.items[0]).toMatchObject({
      id: created.body.id,
      stockId: created.body.stockId,
      carCostJPY: 395_000,
      auctionGrade: '4',
      memo: 'Internal: bid ceiling 400k',
      bodyType: 'MPV', // the row left it out, so the vehicle keeps it
    });
    expect(upsert.body.items[1]).toMatchObject({ id: withdrawnId, remarks: 'Bumper repaired', status: 'WITHDRAWN' });

    // PATCH changes the body type (any case), clears it with null, and refuses one outside the list.
    const vehiclePath = `/api/v1/vehicles/${created.body.id}`;
    expect((await asAdmin(t.http().patch(vehiclePath)).send({ bodyType: 'van' }).expect(200)).body.bodyType).toBe('Van');
    expect((await asAdmin(t.http().patch(vehiclePath)).send({ bodyType: null }).expect(200)).body.bodyType).toBeNull();
    const badBody = await asAdmin(t.http().patch(vehiclePath)).send({ bodyType: 'Coupe' }).expect(400);
    expect(JSON.stringify(badBody.body)).toContain('Body type must be one of');

    // A sold chassis cannot be updated by the sheet.
    await t.owner.query(`UPDATE vehicles SET status = 'SOLD', sold_at = now() WHERE id = $1`, [batch.body.items[0].id]);
    const sold = await asAdmin(t.http().post('/api/v1/vehicles/batch'))
      .send({ upsert: true, vehicles: [npsRow(`C27-${tag}2`)] })
      .expect(409);
    expect(sold.body.message).toContain('already sold');

    // Bad sheet values are rejected with a clear message.
    const bad = await asAdmin(t.http().post('/api/v1/vehicles'))
      .send(npsRow(`C27-${tag}9`, { transmission: 'Tiptronic', firstRegistration: '2019.13' }))
      .expect(400);
    expect(JSON.stringify(bad.body)).toContain('transmission code');
  });

  it('purges photos dropped from the auto-match queue a day later, keeping any a vehicle took', async () => {
    const tag = Date.now().toString(36).toUpperCase();
    const asAdmin = (req: Test) => req.set('Authorization', `Bearer ${admin.accessToken}`);
    const jpeg = (background: string) => sharp({ create: { width: 20, height: 14, channels: 3, background } }).jpeg().toBuffer();
    const uploaded = await asAdmin(t.http().post('/api/v1/files/batch'))
      .attach('files', await jpeg('#112233'), 'dropped.jpg')
      .attach('files', await jpeg('#445566'), 'kept.jpg')
      .expect(201);
    const [dropped, kept] = uploaded.body.items.map((f: { id: string }) => f.id) as [string, string];

    // Queue both under one chassis, remove the entry: both files are released.
    await asAdmin(t.http().post('/api/v1/vehicles/photos'))
      .send({ groups: [{ key: `PURGE-${tag}`, archiveName: 'p.zip', storedFileIds: [dropped, kept] }] })
      .expect(201);
    const match = await asAdmin(t.http().post('/api/v1/vehicles/photos/match')).send({ keys: [`PURGE-${tag}`] }).expect(200);
    await asAdmin(t.http().delete(`/api/v1/vehicles/photo-queue/${match.body.items[0].queued.entryId}`)).expect(204);
    const released = await t.owner.query('SELECT stored_file_id FROM stored_file_releases WHERE stored_file_id = ANY($1::uuid[])', [
      [dropped, kept],
    ]);
    expect(released.rowCount).toBe(2);

    // A vehicle takes one of them before the purge runs.
    await asAdmin(t.http().post('/api/v1/vehicles'))
      .send({
        vinChassis: `PK-${tag}`,
        model: 'Note',
        grade: 'X',
        odometerKm: 1000,
        color: 'Red',
        fuelType: 'Gasoline',
        firstRegistration: '2021.01',
        auctionCondition: '4 B',
        japanLocation: 'Yokohama',
        carCostJPY: 600_000,
        images: [{ storedFileId: kept }],
      })
      .expect(201);

    const maintenance = t.app.get(MaintenanceService);
    // Inside the grace period nothing is deleted.
    await maintenance.purgeReleasedFiles();
    expect((await t.owner.query('SELECT 1 FROM stored_files WHERE id = $1', [dropped])).rowCount).toBe(1);

    await t.owner.query(`UPDATE stored_file_releases SET released_at = now() - interval '25 hours' WHERE stored_file_id = ANY($1::uuid[])`, [
      [dropped, kept],
    ]);
    const result = await maintenance.purgeReleasedFiles();
    expect(result.ran).toBe(true);
    expect((await t.owner.query('SELECT 1 FROM stored_files WHERE id = $1', [dropped])).rowCount).toBe(0);
    expect((await t.owner.query('SELECT 1 FROM stored_files WHERE id = $1', [kept])).rowCount).toBe(1);
    expect((await t.owner.query('SELECT 1 FROM stored_file_releases WHERE stored_file_id = ANY($1::uuid[])', [[dropped, kept]])).rowCount).toBe(0);
  });

  it('saves a vehicle without a Japan location (location charge 0), and sets or clears it later', async () => {
    const tag = Date.now().toString(36).toUpperCase();
    const asAdmin = (req: Test) => req.set('Authorization', `Bearer ${admin.accessToken}`);
    const body = {
      make: 'Nissan', model: 'Note', grade: 'X', year: 2020, odometerKm: 42000, color: 'White',
      fuelType: 'Gasoline', auctionCondition: '4 B', vinChassis: `NL-${tag}`, carCostJPY: 380_000,
    };

    const created = await asAdmin(t.http().post('/api/v1/vehicles')).send(body).expect(201);
    const id = created.body.id as string;
    expect(created.body).toMatchObject({ japanLocation: null, location: 'Japan', priceBreakdown: { japanLocation: null, locationChargeJPY: 0 } });
    const withoutCharge = created.body.totalBuyPriceNZD as number;

    // Setting a location adds its charge; null clears it again; an unknown one is still refused.
    const set = await asAdmin(t.http().patch(`/api/v1/vehicles/${id}`)).send({ japanLocation: 'yokohama' }).expect(200);
    expect(set.body).toMatchObject({ japanLocation: 'Yokohama' });
    expect(set.body.priceBreakdown.locationChargeJPY).toBeGreaterThan(0);
    expect(set.body.totalBuyPriceNZD).toBeGreaterThan(withoutCharge);
    const cleared = await asAdmin(t.http().patch(`/api/v1/vehicles/${id}`)).send({ japanLocation: null }).expect(200);
    expect(cleared.body).toMatchObject({ japanLocation: null, totalBuyPriceNZD: withoutCharge });
    await asAdmin(t.http().patch(`/api/v1/vehicles/${id}`)).send({ japanLocation: 'Sapporo' }).expect(400);

    // It can be published without one, and the list still prices it.
    await asAdmin(t.http().post(`/api/v1/vehicles/${id}/publish`)).expect(200);
    const list = await asAdmin(t.http().get('/api/v1/vehicles')).query({ search: tag }).expect(200);
    expect(list.body.items).toEqual([expect.objectContaining({ id, japanLocation: null, totalBuyPriceNZD: withoutCharge })]);

    // NULL is the only "no location": the database refuses a blank one.
    await expect(t.owner.query(`UPDATE vehicles SET japan_location = '  ' WHERE id = $1`, [id])).rejects.toThrow(/vehicles_japan_location_chk/);
  });
});
