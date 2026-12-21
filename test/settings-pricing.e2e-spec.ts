import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PROGRAMME_SETTINGS } from '../src/modules/pricing/pricing.defaults.js';
import { TestApp, type SignedInUser } from './support/test-app.js';

describe('Programme settings & pricing (e2e)', () => {
  const t = new TestApp();
  let dealer: SignedInUser;
  let heiwa: SignedInUser;
  let admin: SignedInUser;
  let originalSettings: unknown;

  beforeAll(async () => {
    await t.start();
    const dealerId = await t.createDealer('APPROVED');
    dealer = await t.signIn(await t.createUser('DEALER', dealerId));
    heiwa = await t.signIn(await t.createUser('HEIWA_AUTO'));
    admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));

    const res = await t.http().get('/api/v1/settings').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    originalSettings = res.body;
  });

  beforeEach(async () => {
    await t.resetRateLimits();
  });

  afterAll(async () => {
    if (originalSettings && typeof originalSettings === 'object') {
      const s = originalSettings as {
        pricing: typeof DEFAULT_PROGRAMME_SETTINGS.pricing;
        componentC: typeof DEFAULT_PROGRAMME_SETTINGS.componentC;
        email: typeof DEFAULT_PROGRAMME_SETTINGS.email;
        listingHours: number;
        termsVersion: string;
      };
      await t
        .http()
        .patch('/api/v1/settings')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({
          pricing: s.pricing,
          componentC: s.componentC,
          email: s.email,
          listingHours: s.listingHours,
          termsVersion: s.termsVersion,
        });
    }
    await t.stop();
  });

  it('exposes only registration metadata publicly without pricing or emails', async () => {
    const res = await t.http().get('/api/v1/settings/public').expect(200);
    expect(res.body).toMatchObject({
      listingHours: expect.any(Number),
      termsVersion: expect.any(String),
      complianceCentres: expect.any(Array),
      deliveryLocations: expect.any(Array),
    });
    expect(res.body.pricing).toBeUndefined();
    expect(res.body.email).toBeUndefined();
  });

  it('hides internal Japan pricing and email config from dealers and Heiwa Auto', async () => {
    for (const caller of [dealer, heiwa]) {
      const res = await t.http().get('/api/v1/settings').set('Authorization', `Bearer ${caller.accessToken}`).expect(200);
      expect(res.body).toHaveProperty('componentC');
      expect(res.body).toHaveProperty('componentBLabels');
      expect(res.body.pricing).toBeUndefined();
      expect(res.body.email).toBeUndefined();
    }

    const adminRes = await t.http().get('/api/v1/settings').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    expect(adminRes.body).toHaveProperty('pricing.jpyPerNzd');
    expect(adminRes.body).toHaveProperty('email.nissanJapan.email');
  });

  it('allows only AutoHub admins to update settings and audits every update', async () => {
    await t
      .http()
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${dealer.accessToken}`)
      .send({ listingHours: 48 })
      .expect(403);

    await t
      .http()
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${heiwa.accessToken}`)
      .send({ listingHours: 48 })
      .expect(403);

    await t
      .http()
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ listingHours: 0 })
      .expect(400);

    const updated = await t
      .http()
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        listingHours: 48,
        pricing: { ...DEFAULT_PROGRAMME_SETTINGS.pricing, jpyPerNzd: 92 },
      })
      .expect(200);

    expect(updated.body.listingHours).toBe(48);
    expect(updated.body.pricing.jpyPerNzd).toBe(92);

    const audit = await t.owner.query(
      `SELECT 1 FROM audit_logs WHERE action = 'settings.updated' AND actor_user_id = $1`,
      [admin.id],
    );
    expect(audit.rowCount).toBeGreaterThanOrEqual(1);
  });

  it('shows in the audit log what each setting was before and what it became', async () => {
    const send = (body: object) =>
      t.http().patch('/api/v1/settings').set('Authorization', `Bearer ${admin.accessToken}`).send(body).expect(200);
    await send({ listingHours: 60, pricing: { ...DEFAULT_PROGRAMME_SETTINGS.pricing, customsRate: 0.15 } });
    await send({ listingHours: 66, pricing: { ...DEFAULT_PROGRAMME_SETTINGS.pricing, customsRate: 0.17 } });

    const res = await t
      .http()
      .get('/api/v1/audit-logs')
      .query({ action: 'settings.updated', actorUserId: admin.id, limit: 1 })
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);

    expect(res.body.items[0].changes).toEqual([
      { field: 'pricing.customsRate', label: 'Pricing › Customs rate', from: 0.15, to: 0.17 },
      { field: 'listingHours', label: 'Buy Now listing window (hours)', from: 60, to: 66 },
    ]);
  });

  it('resets everything except the party email addresses to defaults, for admins only', async () => {
    const customEmail = {
      ...DEFAULT_PROGRAMME_SETTINGS.email,
      nissanJapan: { name: 'Nissan Japan export desk', email: 'real-orders@nissan-japan.test' },
    };
    await t
      .http()
      .patch('/api/v1/settings')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        listingHours: 24,
        termsVersion: 'v9.9 (test)',
        email: customEmail,
        pricing: { ...DEFAULT_PROGRAMME_SETTINGS.pricing, jpyPerNzd: 95 },
      })
      .expect(200);

    await t.http().post('/api/v1/settings/reset').set('Authorization', `Bearer ${dealer.accessToken}`).expect(403);

    const reset = await t
      .http()
      .post('/api/v1/settings/reset')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(reset.body).toMatchObject({
      listingHours: DEFAULT_PROGRAMME_SETTINGS.listingHours,
      termsVersion: DEFAULT_PROGRAMME_SETTINGS.termsVersion,
      pricing: { jpyPerNzd: DEFAULT_PROGRAMME_SETTINGS.pricing.jpyPerNzd },
      componentC: { deliveryRates: DEFAULT_PROGRAMME_SETTINGS.componentC.deliveryRates },
      email: customEmail,
    });

    const audit = await t.owner.query(
      `SELECT metadata FROM audit_logs WHERE action = 'settings.reset' AND actor_user_id = $1`,
      [admin.id],
    );
    expect(audit.rows[0]?.metadata).toMatchObject({ keptSections: ['email'] });
  });
});
