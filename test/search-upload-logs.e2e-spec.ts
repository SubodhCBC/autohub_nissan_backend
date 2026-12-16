import sharp from 'sharp';
import type { Test } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestApp, type SignedInUser } from './support/test-app.js';

describe('Global search & bulk-image upload logs (e2e)', () => {
  const t = new TestApp();
  const tag = `GS${Date.now().toString(36).toUpperCase()}`;
  let admin: SignedInUser;
  let dealer: SignedInUser;
  let otherDealer: SignedInUser;
  let heiwa: SignedInUser;
  let auditor: SignedInUser;
  let dealerCode: string;
  let liveId: string;
  let draftId: string;
  const as = (user: SignedInUser) => (req: Test) => req.set('Authorization', `Bearer ${user.accessToken}`);

  const npsRow = (vinChassis: string, extra: Record<string, unknown> = {}) => ({
    vinChassis,
    model: 'Note',
    grade: 'X',
    odometerKm: 40_000,
    color: 'White',
    fuelType: 'Gasoline',
    firstRegistration: '2019.06',
    auctionCondition: '4 B',
    modelCode: `${tag}-E12`,
    lotNo: `${tag}L`,
    memo: `secret-${tag}`,
    japanLocation: 'Yokohama',
    carCostJPY: 500_000,
    ...extra,
  });

  beforeAll(async () => {
    await t.start();
    const dealerId = await t.createDealer('APPROVED');
    await t.owner.query(
      `UPDATE dealers SET location = 'Tauranga', region = 'Bay of Plenty', compliance_centre_id = 'AKL', legal_name = $2 WHERE id = $1`,
      [dealerId, `${tag} Motors`],
    );
    dealerCode = (await t.owner.query('SELECT dealer_code FROM dealers WHERE id = $1', [dealerId])).rows[0].dealer_code;
    dealer = await t.signIn(await t.createUser('DEALER', dealerId));
    otherDealer = await t.signIn(await t.createUser('DEALER', await t.createDealer('APPROVED')));
    await t.resetRateLimits();
    admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    heiwa = await t.signIn(await t.createUser('HEIWA_AUTO'));
    auditor = await t.signIn(await t.createUser('READONLY_AUDITOR'));

    const live = await as(admin)(t.http().post('/api/v1/vehicles'))
      .send({ ...npsRow(`E12-${tag}1`), publish: true })
      .expect(201);
    liveId = live.body.id;
    const draft = await as(admin)(t.http().post('/api/v1/vehicles')).send(npsRow(`E12-${tag}2`, { model: 'Leaf' })).expect(201);
    draftId = draft.body.id;
  });

  beforeEach(async () => {
    await t.resetRateLimits();
  });

  afterAll(async () => {
    await t.stop();
  });

  describe('GET /search', () => {
    it('gives staff vehicles (any status), purchases and dealers, matching every word', async () => {
      const res = await as(admin)(t.http().get('/api/v1/search')).query({ q: tag }).expect(200);
      expect(res.body.vehicles.map((v: { id: string }) => v.id).sort()).toEqual([liveId, draftId].sort());
      expect(res.body.dealers).toEqual([expect.objectContaining({ dealerCode, legalTradingName: `${tag} Motors` })]);
      expect(res.body.purchases).toEqual([]);
      expect(res.body.vehicles[0]).not.toHaveProperty('memo');

      // Every word must match; a year matches the vehicle year; a status word matches the status.
      const narrowed = await as(admin)(t.http().get('/api/v1/search')).query({ q: `${tag.toLowerCase()} leaf 2019 draft` }).expect(200);
      expect(narrowed.body.vehicles.map((v: { id: string }) => v.id)).toEqual([draftId]);
      const none = await as(admin)(t.http().get('/api/v1/search')).query({ q: `${tag} 2018` }).expect(200);
      expect(none.body.vehicles).toEqual([]);

      const audited = await as(auditor)(t.http().get('/api/v1/search')).query({ q: tag }).expect(200);
      expect(audited.body.vehicles).toHaveLength(2);
      expect(audited.body.dealers).toHaveLength(1);
    });

    it('gives dealers live listings and their own purchases only, never searching the memo', async () => {
      const res = await as(dealer)(t.http().get('/api/v1/search')).query({ q: tag }).expect(200);
      expect(res.body.vehicles).toEqual([
        expect.objectContaining({ id: liveId, status: 'AVAILABLE', totalBuyPriceNZD: expect.any(Number) }),
      ]);
      expect(res.body).not.toHaveProperty('dealers');
      expect(res.body.purchases).toEqual([]);

      const memo = await as(dealer)(t.http().get('/api/v1/search')).query({ q: `secret-${tag}` }).expect(200);
      expect(memo.body.vehicles).toEqual([]);

      // After Buy Now the purchase is found by its number, by the buyer only; Heiwa sees it with the dealer.
      const bought = await as(dealer)(t.http().post('/api/v1/purchases/buy-now'))
        .send({ vehicleId: liveId, fulfilment: 'SELF_COLLECTION', termsAccepted: true })
        .expect(201);
      const number = bought.body.purchaseNumber as string;
      const mine = await as(dealer)(t.http().get('/api/v1/search')).query({ q: number }).expect(200);
      expect(mine.body.purchases).toEqual([expect.objectContaining({ purchaseNumber: number })]);
      expect(mine.body.purchases[0]).not.toHaveProperty('dealer');
      const theirs = await as(otherDealer)(t.http().get('/api/v1/search')).query({ q: number }).expect(200);
      expect(theirs.body.purchases).toEqual([]);

      const heiwaRes = await as(heiwa)(t.http().get('/api/v1/search')).query({ q: `${tag} Motors` }).expect(200);
      expect(heiwaRes.body).not.toHaveProperty('vehicles');
      expect(heiwaRes.body).not.toHaveProperty('dealers');
      expect(heiwaRes.body.purchases).toEqual([
        expect.objectContaining({ purchaseNumber: number, dealer: { dealerCode, legalTradingName: `${tag} Motors` } }),
      ]);
    });

    it('requires a query and a signed-in user', async () => {
      await as(admin)(t.http().get('/api/v1/search')).query({ q: '   ' }).expect(400);
      await t.http().get('/api/v1/search').query({ q: tag }).expect(401);
    });
  });

  describe('bulk-image upload logs', () => {
    it('records a finished batch, lists and opens it with photo links, and checks what it references', async () => {
      const photo = await sharp({ create: { width: 16, height: 12, channels: 3, background: '#335577' } }).jpeg().toBuffer();
      const uploaded = await as(admin)(t.http().post('/api/v1/files/batch')).attach('files', photo, 'front.jpg').expect(201);
      const fileId = uploaded.body.items[0].id as string;
      await as(admin)(t.http().post('/api/v1/vehicles/photos'))
        .send({ groups: [{ key: `E12-${tag}2`, archiveName: `E12-${tag}2.zip`, storedFileIds: [fileId] }] })
        .expect(201);

      const startedAt = new Date(Date.now() - 60_000).toISOString();
      const body = {
        startedAt,
        completedAt: new Date().toISOString(),
        items: [
          {
            fileName: `E12-${tag}2.zip`,
            chassis: `E12-${tag}2`,
            result: 'ATTACHED',
            photos: 1,
            added: 1,
            ignored: 2,
            vehicleId: draftId,
            uploadedAt: new Date().toISOString(),
            images: [{ name: 'front.jpg', storedFileId: fileId }],
          },
          { fileName: `EMPTY-${tag}.zip`, chassis: `EMPTY-${tag}`, result: 'EMPTY', photos: 0, added: 0, ignored: 0, reason: 'The folder is empty' },
        ],
      };
      const created = await as(admin)(t.http().post('/api/v1/vehicles/photo-uploads')).send(body).expect(201);
      expect(created.body).toMatchObject({
        uploadedByEmail: admin.email,
        summary: { zips: 2, photosUploaded: 1, attached: 1, waiting: 0, noNew: 0, empty: 1 },
      });
      expect(created.body.items[0]).toMatchObject({ vehicleId: draftId, vehicleLabel: '2019 Nissan Leaf', stockId: expect.stringMatching(/^NIS-/) });
      expect(created.body.items[0].images[0]).toMatchObject({ name: 'front.jpg', storedFileId: fileId, existing: false });
      expect(created.body.items[1]).toMatchObject({ result: 'EMPTY', reason: 'The folder is empty', images: [] });

      const listed = await as(admin)(t.http().get('/api/v1/vehicles/photo-uploads')).query({ search: `empty-${tag}` }).expect(200);
      expect(listed.body.items.map((l: { id: string }) => l.id)).toEqual([created.body.id]);
      expect(listed.body.items[0].items[0].images[0].url).toBeNull();
      const byResult = await as(admin)(t.http().get('/api/v1/vehicles/photo-uploads'))
        .query({ search: tag, result: 'WAITING' })
        .expect(200);
      expect(byResult.body.items).toEqual([]);

      const opened = await as(admin)(t.http().get(`/api/v1/vehicles/photo-uploads/${created.body.id}`)).expect(200);
      expect(opened.body.items[0].images[0].status).toBeTruthy();

      // Inconsistent reports and unknown references are refused.
      await as(admin)(t.http().post('/api/v1/vehicles/photo-uploads'))
        .send({ ...body, items: [{ ...body.items[0], vehicleId: undefined }] })
        .expect(400);
      await as(admin)(t.http().post('/api/v1/vehicles/photo-uploads'))
        .send({ ...body, items: [{ ...body.items[1], added: 1, photos: 1 }] })
        .expect(400);
      await as(admin)(t.http().post('/api/v1/vehicles/photo-uploads'))
        .send({ ...body, items: Array.from({ length: 6 }, () => body.items[1]) })
        .expect(400);
      await as(admin)(t.http().post('/api/v1/vehicles/photo-uploads'))
        .send({ ...body, items: [{ ...body.items[0], vehicleId: '01950000-0000-7000-8000-000000000999' }] })
        .expect(400);
      await as(admin)(t.http().post('/api/v1/vehicles/photo-uploads'))
        .send({ ...body, completedAt: new Date(Date.parse(startedAt) - 1000).toISOString() })
        .expect(400);

      // Admin-only.
      await as(dealer)(t.http().get('/api/v1/vehicles/photo-uploads')).expect(403);
      await as(auditor)(t.http().post('/api/v1/vehicles/photo-uploads')).send(body).expect(403);
      await as(admin)(t.http().get('/api/v1/vehicles/photo-uploads/01950000-0000-7000-8000-000000000999')).expect(404);

      const { rows } = await t.owner.query(
        `SELECT metadata FROM audit_logs WHERE action = 'vehicles.photo_upload_batch_completed' AND target_id = $1`,
        [created.body.id],
      );
      expect(rows[0].metadata).toMatchObject({ zips: 2, photosUploaded: 1, attached: 1, empty: 1 });
    });

    it('publishes the photo and batch limits for the browser', async () => {
      const res = await t.http().get('/api/v1/settings/public').expect(200);
      expect(res.body.limits).toEqual({ maxVehicleImages: 20, maxZipsPerUploadBatch: 5 });
    });
  });
});
