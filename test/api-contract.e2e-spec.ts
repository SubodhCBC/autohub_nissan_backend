import { randomInt, randomUUID } from 'node:crypto';
import type { Test } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestApp, type SignedInUser } from './support/test-app.js';

/**
 * The list contract the frontend needs (numbered pages with totals, sort keys, multi-value filters,
 * counts and facets) and Idempotency-Key replay on Buy Now, registration and vehicle batches.
 */
describe('API contract: lists, counts and idempotency (e2e)', () => {
  const t = new TestApp();
  const tag = `AC${Date.now().toString(36).toUpperCase()}${randomInt(100, 999)}`;
  let admin: SignedInUser;
  let dealer: SignedInUser;
  let heiwa: SignedInUser;
  let dealerId: string;
  let vehicleIds: string[];
  const as = (user: SignedInUser) => (req: Test) => req.set('Authorization', `Bearer ${user.accessToken}`);

  const row = (n: number, extra: Record<string, unknown> = {}) => ({
    vinChassis: `${tag}-${n}`,
    model: n === 3 ? 'Leaf' : 'Note',
    grade: 'X',
    odometerKm: [30_000, 10_000, 20_000][n - 1],
    color: 'White',
    fuelType: n === 3 ? 'Electric' : 'Gasoline',
    firstRegistration: '2020.05',
    auctionCondition: '4 B',
    modelCode: `${tag}-MC`,
    japanLocation: 'Yokohama',
    carCostJPY: [900_000, 500_000, 1_500_000][n - 1],
    ...extra,
  });

  beforeAll(async () => {
    await t.start();
    dealerId = await t.createDealer('APPROVED');
    await t.owner.query(
      `UPDATE dealers SET location = 'Tauranga', region = 'Bay of Plenty', compliance_centre_id = 'AKL', legal_name = $2 WHERE id = $1`,
      [dealerId, `${tag} Motors`],
    );
    dealer = await t.signIn(await t.createUser('DEALER', dealerId));
    await t.resetRateLimits();
    admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    heiwa = await t.signIn(await t.createUser('HEIWA_AUTO'));
  });

  beforeEach(async () => {
    await t.resetRateLimits();
  });

  afterAll(async () => {
    await t.stop();
  });

  describe('Idempotency-Key', () => {
    it('replays a vehicle batch instead of running it twice, and refuses a reused key with another body', async () => {
      const key = `batch-${randomUUID()}`;
      const body = { publish: true, vehicles: [row(1), row(2), row(3)] };
      const first = await as(admin)(t.http().post('/api/v1/vehicles/batch')).set('Idempotency-Key', key).send(body).expect(201);
      expect(first.headers['idempotent-replayed']).toBeUndefined();
      vehicleIds = first.body.items.map((v: { id: string }) => v.id);

      const replay = await as(admin)(t.http().post('/api/v1/vehicles/batch')).set('Idempotency-Key', key).send(body).expect(201);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(replay.body.items.map((v: { id: string }) => v.id)).toEqual(vehicleIds);
      const { rows } = await t.owner.query('SELECT count(*)::int AS n FROM vehicles WHERE vin_chassis LIKE $1', [`${tag}-%`]);
      expect(rows[0].n).toBe(3);

      await as(admin)(t.http().post('/api/v1/vehicles/batch'))
        .set('Idempotency-Key', key)
        .send({ ...body, publish: false })
        .expect(422);
      await as(admin)(t.http().post('/api/v1/vehicles/batch')).set('Idempotency-Key', 'short').send(body).expect(400);
    });

    it('replays Buy Now to the buyer, and frees the key when the request fails', async () => {
      const key = `buy-${randomUUID()}`;
      const buy = (vehicleId: string, k: string) =>
        as(dealer)(t.http().post('/api/v1/purchases/buy-now'))
          .set('Idempotency-Key', k)
          .send({ vehicleId, fulfilment: 'SELF_COLLECTION', termsAccepted: true });
      const first = await buy(vehicleIds[0]!, key).expect(201);
      const again = await buy(vehicleIds[0]!, key).expect(201);
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(again.body.purchaseNumber).toBe(first.body.purchaseNumber);

      // A new key for the same vehicle runs again and loses: the vehicle is sold.
      const failKey = `buy-${randomUUID()}`;
      const lost = await buy(vehicleIds[0]!, failKey).expect(409);
      const lostAgain = await buy(vehicleIds[0]!, failKey).expect(409);
      expect(lostAgain.body.message).toBe(lost.body.message);
      expect(lostAgain.headers['idempotent-replayed']).toBeUndefined();
    });

    it('replays a public dealer registration', async () => {
      const suffix = `${Date.now().toString(36)}${randomInt(1000, 9999)}`;
      const reg = {
        legalTradingName: `Idem Motors ${suffix}`,
        dealerCode: `NZ-IDM-${suffix.toUpperCase()}`,
        nzbn: `94290${String(randomInt(10_000_000, 99_999_999))}`,
        address: '1 Test Road, Napier 4110',
        location: 'Napier',
        region: "Hawke's Bay",
        primaryContactName: 'Idem Potent',
        primaryContactEmail: `idem.${suffix}@test.autohub.local`,
        primaryContactPhone: '+64 6 835 0000',
        termsAccepted: true,
      };
      const key = `reg-${randomUUID()}`;
      const first = await t.http().post('/api/v1/dealers/register').set('Idempotency-Key', key).send(reg).expect(201);
      const again = await t.http().post('/api/v1/dealers/register').set('Idempotency-Key', key).send(reg).expect(201);
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(again.body.id).toBe(first.body.id);
      // Without the key the duplicate is still refused by the registration rules.
      await t.http().post('/api/v1/dealers/register').send(reg).expect(409);
    });
  });

  describe('list contract', () => {
    it('pages, sorts and filters vehicles as the catalogue does, with counts and facets', async () => {
      const list = (query: Record<string, unknown>) =>
        as(admin)(t.http().get('/api/v1/vehicles')).query({ search: `${tag}-MC`, ...query }).expect(200);

      // Price ascending, two per page: totals agree with the prices returned.
      const p1 = await list({ page: 1, limit: 2, sort: 'price', dir: 'asc' });
      expect(p1.body).toMatchObject({ total: 3, page: 1, nextCursor: null });
      const p2 = await list({ page: 2, limit: 2, sort: 'price', dir: 'asc' });
      const prices = [...p1.body.items, ...p2.body.items].map((v: { totalBuyPriceNZD: number }) => v.totalBuyPriceNZD);
      expect(prices).toHaveLength(3);
      expect([...prices].sort((a, b) => a - b)).toEqual(prices);

      // Price range uses the same numbers.
      const mid = await list({ page: 1, minPrice: prices[1], maxPrice: prices[1] });
      expect(mid.body.items.map((v: { totalBuyPriceNZD: number }) => v.totalBuyPriceNZD)).toEqual([prices[1]]);

      const byKm = await list({ page: 1, sort: 'km' });
      expect(byKm.body.items.map((v: { odometerKm: number }) => v.odometerKm)).toEqual([10_000, 20_000, 30_000]);
      const multi = await list({ page: 1, fuelType: 'electric,Diesel', model: 'Leaf' });
      expect(multi.body.total).toBe(1);

      // Shown status: vehicle 1 was bought (SOLD); an ended listing counts as WITHDRAWN.
      await t.owner.query(`UPDATE vehicles SET listing_expires_at = now() - interval '1 minute' WHERE id = $1`, [vehicleIds[2]]);
      const counts = await as(admin)(t.http().get('/api/v1/vehicles/counts')).query({ search: `${tag}-MC` }).expect(200);
      expect(counts.body).toMatchObject({ all: 3, byStatus: { AVAILABLE: 1, SOLD: 1, WITHDRAWN: 1, DRAFT: 0 } });
      const withdrawn = await list({ page: 1, status: 'WITHDRAWN' });
      expect(withdrawn.body.items.map((v: { id: string }) => v.id)).toEqual([vehicleIds[2]]);

      const facets = await as(admin)(t.http().get('/api/v1/vehicles/facets')).query({ search: `${tag}-MC`, fuelType: 'Gasoline' }).expect(200);
      // The fuel facet ignores its own filter; the model facet applies it.
      expect(facets.body.fuelType).toEqual([
        { value: 'Electric', count: 1 },
        { value: 'Gasoline', count: 2 },
      ]);
      expect(facets.body.model).toEqual([{ value: 'Note', count: 2 }]);

      // Dealers see the live listing only.
      const stock = await as(dealer)(t.http().get('/api/v1/vehicles')).query({ search: `${tag}-MC`, page: 1, sort: 'price' }).expect(200);
      expect(stock.body.items.map((v: { id: string }) => v.id)).toEqual([vehicleIds[1]]);

      await as(admin)(t.http().get('/api/v1/vehicles')).query({ minPrice: 10, maxPrice: 5 }).expect(400);
      await as(admin)(t.http().get('/api/v1/vehicles')).query({ sort: 'colour' }).expect(400);
    });

    it('pages purchases with views and counts per role, and lists dealers with purchase counts', async () => {
      const mine = await as(admin)(t.http().get('/api/v1/purchases')).query({ search: tag, page: 1, sort: 'price' }).expect(200);
      expect(mine.body).toMatchObject({ total: 1, page: 1 });

      // Fresh purchase: on track for Autohub (updated in the last 24 h), needs attention for Heiwa.
      const adminCounts = await as(admin)(t.http().get('/api/v1/purchases/counts')).query({ search: tag }).expect(200);
      expect(adminCounts.body).toMatchObject({
        all: 1,
        byStatus: { PURCHASE_CONFIRMED: 1 },
        byView: { ATTENTION: 0, ON_TRACK: 1, DELIVERED: 0 },
      });
      const heiwaCounts = await as(heiwa)(t.http().get('/api/v1/purchases/counts')).query({ search: tag }).expect(200);
      expect(heiwaCounts.body.byView).toEqual({ ATTENTION: 1, ON_TRACK: 0, DELIVERED: 0 });
      const invoice = await as(admin)(t.http().get('/api/v1/purchases')).query({ search: tag, invoiceNeeded: 'true', page: 1 }).expect(200);
      expect(invoice.body.total).toBe(1);

      const dealers = await as(admin)(t.http().get('/api/v1/dealers')).query({ search: tag, page: 1 }).expect(200);
      expect(dealers.body).toMatchObject({ total: 1, items: [{ id: dealerId, purchaseCount: 1 }] });
      const dealerCounts = await as(admin)(t.http().get('/api/v1/dealers/counts')).query({ search: tag }).expect(200);
      expect(dealerCounts.body.byTab).toEqual({ PENDING: 0, RETURNED: 0, APPROVED: 1, REJECTED: 0 });
      expect(dealerCounts.body.awaitingReview).toBeGreaterThanOrEqual(0);
    });

    it('pages the audit log by category and users with totals', async () => {
      const audit = await as(admin)(t.http().get('/api/v1/audit-logs')).query({ category: 'INVENTORY', page: 1, limit: 5 }).expect(200);
      expect(audit.body.total).toBeGreaterThan(0);
      expect(audit.body.items.every((i: { category: string }) => i.category === 'INVENTORY')).toBe(true);
      const counts = await as(admin)(t.http().get('/api/v1/audit-logs/counts')).query({ actorUserId: admin.id }).expect(200);
      expect(counts.body.byCategory.INVENTORY).toBeGreaterThan(0);

      const users = await as(admin)(t.http().get('/api/v1/users')).query({ search: dealer.email, page: 1 }).expect(200);
      expect(users.body).toMatchObject({ total: 1, page: 1, items: [{ id: dealer.id }] });
    });
  });
});
