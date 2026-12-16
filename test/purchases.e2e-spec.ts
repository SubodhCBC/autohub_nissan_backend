import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PROGRAMME_SETTINGS } from '../src/modules/pricing/pricing.defaults.js';
import { TestApp, type SignedInUser } from './support/test-app.js';

const MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n',
  'utf8',
);

describe('Purchases Buy Now, Party A/B emails, tracking & document gates (e2e)', () => {
  const t = new TestApp();
  let admin: SignedInUser;
  let heiwa: SignedInUser;
  let dealerA: SignedInUser;
  let dealerB: SignedInUser;
  let dealerAId: string;
  let dealerBId: string;

  beforeAll(async () => {
    await t.start();
    dealerAId = await t.createDealer('APPROVED');
    dealerBId = await t.createDealer('APPROVED');
    await t.owner.query(
      `UPDATE dealers SET location = 'Wellington', region = 'Wellington', compliance_centre_id = 'WLG' WHERE id = ANY($1::uuid[])`,
      [[dealerAId, dealerBId]],
    );
    admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    heiwa = await t.signIn(await t.createUser('HEIWA_AUTO'));
    dealerA = await t.signIn(await t.createUser('DEALER', dealerAId));
    dealerB = await t.signIn(await t.createUser('DEALER', dealerBId));
  });

  beforeEach(async () => {
    await t.resetRateLimits();
  });

  afterAll(async () => {
    await t.stop();
  });

  it('prevents double-purchase under concurrent Buy Now, emails Party A/B with CC, and advances 6-step tracking', async () => {
    const since = await t.dbNow();
    const tag = Date.now().toString(36).toUpperCase();
    const createdVehicle = await t
      .http()
      .post('/api/v1/vehicles/batch')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        publish: true,
        vehicles: [
          {
            stockId: `PUR-STK-${tag}`,
            vinChassis: `E13-PUR-${tag}`,
            model: 'Note e-Power',
            grade: 'X',
            year: 2023,
            odometerKm: 12000,
            transmission: 'e-Power Drive',
            color: 'Pearl White',
            fuelType: 'e-Power',
            driveType: '2WD',
            engineCc: 1200,
            auctionGrade: '4.5',
            interiorGrade: 'A',
            exteriorGrade: 'B',
            japanLocation: 'Yokohama',
            carCostJPY: 1_500_000,
            images: [{ url: 'https://cdn.example.com/note-front.jpg' }],
            vehicleCharges: [{ label: 'Pre-export detailing', amountNZD: 150 }],
          },
        ],
      })
      .expect(201);
    const vehicleId = createdVehicle.body.items[0].id as string;

    // Concurrent Buy Now from two dealers: exactly one 201 winner and one 409 conflict.
    const [resA, resB] = await Promise.all([
      t
        .http()
        .post('/api/v1/purchases/buy-now')
        .set('Authorization', `Bearer ${dealerA.accessToken}`)
        .send({ vehicleId, fulfilment: 'SELF_COLLECTION', termsAccepted: true }),
      t
        .http()
        .post('/api/v1/purchases/buy-now')
        .set('Authorization', `Bearer ${dealerB.accessToken}`)
        .send({ vehicleId, fulfilment: 'AUTOHUB_DELIVERY', termsAccepted: true }),
    ]);

    const sorted = [resA, resB].sort((x, y) => x.status - y.status);
    expect(sorted.map((r) => r.status)).toEqual([201, 409]);

    const winRes = sorted[0]!;
    const winner = resA.status === 201 ? dealerA : dealerB;
    const loser = resA.status === 201 ? dealerB : dealerA;
    const purchaseId = winRes.body.id as string;

    expect(winRes.body.purchaseNumber).toMatch(/^PUR-NZ-\d{4}-\d{3,}$/);
    expect(winRes.body.status).toBe('PURCHASE_CONFIRMED');
    expect(winRes.body.priceSnapshot.totalBuyPriceNZD).toBeGreaterThan(20_000);
    expect(winRes.body.priceSnapshot.carCostJPY).toBeUndefined();
    expect(winRes.body.vehicle.carCostJPY).toBeUndefined();

    // The outbox holds Party A (Nissan Japan) and Party B (Heiwa Auto) emails with Autohub CC.
    const sent = await t.queuedMailSince(since);
    const partyA = sent.find(
      (m) => m.to === DEFAULT_PROGRAMME_SETTINGS.email.nissanJapan.email && m.subject.includes(winRes.body.purchaseNumber),
    );
    const partyB = sent.find(
      (m) => m.to === DEFAULT_PROGRAMME_SETTINGS.email.heiwaAuto.email && m.subject.includes(winRes.body.purchaseNumber),
    );
    expect(partyA).toBeDefined();
    expect(partyB).toBeDefined();
    expect(partyA!.cc).toEqual([DEFAULT_PROGRAMME_SETTINGS.email.autohubCc.email]);
    expect(partyB!.cc).toEqual([DEFAULT_PROGRAMME_SETTINGS.email.autohubCc.email]);
    expect(partyA!.html).toContain('Nissan Japan (Party A)');
    expect(partyB!.html).toContain('Heiwa Auto (Party B)');

    // Cross-tenant isolation vs Heiwa read-only visibility.
    await t.http().get(`/api/v1/purchases/${purchaseId}`).set('Authorization', `Bearer ${loser.accessToken}`).expect(404);
    const heiwaView = await t
      .http()
      .get(`/api/v1/purchases/${purchaseId}`)
      .set('Authorization', `Bearer ${heiwa.accessToken}`)
      .expect(200);
    expect(heiwaView.body.vehicle.carCostJPY).toBe(1_500_000);
    expect(heiwaView.body.priceSnapshot.agentFeeJPY).toBeTypeOf('number');

    await t
      .http()
      .post(`/api/v1/purchases/${purchaseId}/advance`)
      .set('Authorization', `Bearer ${heiwa.accessToken}`)
      .send({})
      .expect(403);

    // Step 2 gate: requires invoice/export document first.
    await t
      .http()
      .post(`/api/v1/purchases/${purchaseId}/advance`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({})
      .expect(400);

    const uploadedDoc = await t
      .http()
      .post('/api/v1/files')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .attach('file', MINIMAL_PDF, 'invoice-a-b.pdf')
      .expect(201);
    const docFileId = uploadedDoc.body.id as string;

    const withDoc = await t
      .http()
      .post(`/api/v1/purchases/${purchaseId}/documents`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ storedFileId: docFileId, type: 'INVOICE_A_B', name: 'Invoice A-B.pdf' })
      .expect(201);
    const purchaseDocId = withDoc.body.documents[0].id as string;

    // Step 2 succeeds with document present.
    await t
      .http()
      .post(`/api/v1/purchases/${purchaseId}/advance`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ expectedStatus: 'PURCHASE_CONFIRMED', notes: 'Heiwa invoiced' })
      .expect(200);

    // Deleting the last document after step 1 is blocked.
    await t
      .http()
      .delete(`/api/v1/purchases/${purchaseId}/documents/${purchaseDocId}`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(400);

    // Step 3 gate: requires vessel name.
    await t
      .http()
      .post(`/api/v1/purchases/${purchaseId}/advance`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({})
      .expect(400);

    await t
      .http()
      .post(`/api/v1/purchases/${purchaseId}/advance`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ vesselName: 'MV Hoegh Tracer', voyageNumber: 'V-412', etaDate: '2027-02-01' })
      .expect(200);

    // Advance remaining steps 4, 5, 6 and confirm winner can read the full timeline.
    await t.http().post(`/api/v1/purchases/${purchaseId}/advance`).set('Authorization', `Bearer ${admin.accessToken}`).send({}).expect(200);
    await t.http().post(`/api/v1/purchases/${purchaseId}/advance`).set('Authorization', `Bearer ${admin.accessToken}`).send({}).expect(200);
    const finalRes = await t
      .http()
      .post(`/api/v1/purchases/${purchaseId}/advance`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ notes: 'Ready at Wellington Compliance' })
      .expect(200);
    expect(finalRes.body.status).toBe('READY_FOR_COLLECTION_DELIVERY');
    expect(finalRes.body.statusHistory.every((s: { completedAt: string | null }) => s.completedAt !== null)).toBe(true);

    const winnerView = await t
      .http()
      .get(`/api/v1/purchases/${purchaseId}`)
      .set('Authorization', `Bearer ${winner.accessToken}`)
      .expect(200);
    expect(winnerView.body.vesselName).toBe('MV Hoegh Tracer');
  });
});
