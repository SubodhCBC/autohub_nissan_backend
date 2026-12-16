import { randomInt } from 'node:crypto';
import type { Test } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PROGRAMME_SETTINGS } from '../src/modules/pricing/pricing.defaults.js';
import { STRONG_PASSWORD, TestApp, type SignedInUser } from './support/test-app.js';

describe('Dealers onboarding, Nissan approval & purchase stop (e2e)', () => {
  const t = new TestApp();
  const tag = `DL${Date.now().toString(36).toUpperCase()}${randomInt(100, 999)}`;
  let staff: SignedInUser;
  let nfs: SignedInUser;
  let nnz: SignedInUser;
  let vehicleId: string;
  const as = (user: SignedInUser | string) => (req: Test) =>
    req.set('Authorization', `Bearer ${typeof user === 'string' ? user : user.accessToken}`);

  beforeAll(async () => {
    await t.start();
    staff = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    nfs = await t.signIn(await t.createUser('NISSAN_FINANCIAL_SERVICES'));
    await t.resetRateLimits();
    nnz = await t.signIn(await t.createUser('NISSAN_NZ'));

    // One live vehicle that dealers can browse and try to buy.
    const batch = await as(staff)(t.http().post('/api/v1/vehicles/batch'))
      .send({
        publish: true,
        vehicles: [
          {
            vinChassis: `${tag}-1`,
            model: 'Note',
            grade: 'X',
            odometerKm: 10_000,
            color: 'White',
            fuelType: 'Gasoline',
            firstRegistration: '2020.05',
            auctionCondition: '4 B',
            modelCode: `${tag}-MC`,
            japanLocation: 'Yokohama',
            carCostJPY: 900_000,
          },
        ],
      })
      .expect(201);
    vehicleId = batch.body.items[0].id;
  });

  beforeEach(async () => {
    await t.resetRateLimits();
  });

  afterAll(async () => {
    await t.stop();
  });

  function uniqueRegistration() {
    const reg = `${Date.now().toString(36)}-${randomInt(1000, 9999)}`;
    const nzbn = `94290${String(randomInt(10_000_000, 99_999_999))}`;
    return {
      legalTradingName: `Test Nissan ${reg}`,
      dealerCode: `NZ-TST-${reg.toUpperCase()}`,
      nzbn,
      address: '100 Main Road, Hastings 4122',
      location: 'Hastings',
      region: "Hawke's Bay",
      primaryContactName: 'Mere Tipene',
      primaryContactEmail: `applicant.${reg}@test.autohub.local`,
      primaryContactPhone: '+64 6 878 4100',
      cvsOption: 'AUTOHUB_MANAGED' as const,
      termsAccepted: true as const,
    };
  }

  async function activateAndSignIn(email: string) {
    await t.http().post('/api/v1/auth/password/forgot').send({ email }).expect(202);
    const otp = await t.mailedCodeFor(email);
    const verified = await t.http().post('/api/v1/auth/password/verify-code').send({ email, code: otp }).expect(200);
    await t.http().post('/api/v1/auth/password/reset').send({ resetToken: verified.body.resetToken, newPassword: STRONG_PASSWORD }).expect(204);

    const login = await t.http().post('/api/v1/auth/login').send({ email, password: STRONG_PASSWORD }).expect(200);
    const signedIn = await t
      .http()
      .post('/api/v1/auth/login/verify')
      .send({ challengeToken: login.body.challengeToken, code: await t.mailedCodeFor(email) })
      .expect(200);
    // The session body carries the dealership's Buy Now state, so the portal knows it at sign-in.
    expect(signedIn.body.user.purchasing).toMatchObject({ allowed: false });
    return signedIn.body.accessToken as string;
  }

  const buy = (token: string) =>
    as(token)(t.http().post('/api/v1/purchases/buy-now')).send({ vehicleId, fulfilment: 'SELF_COLLECTION', termsAccepted: true });

  it('needs both Nissan approvals; a pending dealer browses but cannot buy; return clears approvals', async () => {
    const since = await t.dbNow();
    const reg = uniqueRegistration();
    const created = await t.http().post('/api/v1/dealers/register').send(reg).expect(201);
    expect(created.body).toMatchObject({
      dealerCode: reg.dealerCode,
      status: 'PENDING_APPROVAL',
      complianceCentreId: 'WLG',
      nissanApprovals: { nissanFinancialServices: null, nissanNz: null },
      purchasing: { allowed: false, blockedReason: 'PENDING_APPROVAL' },
    });
    const dealerId = created.body.id as string;

    // Both Nissan approvers are emailed and notified.
    const mail = await t.queuedMailSince(since);
    const awaiting = mail.filter((m) => m.subject === `Dealer awaiting approval: ${reg.legalTradingName}`).map((m) => m.to);
    expect(awaiting.sort()).toEqual(
      [DEFAULT_PROGRAMME_SETTINGS.email.nissanFinancialServices.email, DEFAULT_PROGRAMME_SETTINGS.email.nissanNz.email].sort(),
    );
    const nfsInbox = await as(nfs)(t.http().get('/api/v1/notifications')).query({ limit: 100 }).expect(200);
    expect(nfsInbox.body.items.some((n: { title: string; description: string }) => n.description.includes(reg.legalTradingName))).toBe(true);

    // Duplicate NZBN or email returns 409.
    await t.http().post('/api/v1/dealers/register').send(reg).expect(409);

    // The applicant signs in as a DEALER, browses live stock, but Buy Now is refused with a clear message.
    const dealerToken = await activateAndSignIn(reg.primaryContactEmail);
    const me = await as(dealerToken)(t.http().get('/api/v1/users/me')).expect(200);
    expect(me.body).toMatchObject({ role: 'DEALER', purchasing: { allowed: false, blockedReason: 'PENDING_APPROVAL' } });
    await as(dealerToken)(t.http().get(`/api/v1/vehicles/${vehicleId}`)).expect(200);
    const pendingBuy = await buy(dealerToken).expect(403);
    expect(pendingBuy.body.message).toContain('awaiting approval from Nissan Financial Services and Nissan New Zealand');

    // AutoHub admin and the dealer cannot review; Nissan staff can.
    await as(staff)(t.http().post(`/api/v1/dealers/${dealerId}/approve`)).send({}).expect(403);
    await as(dealerToken)(t.http().post(`/api/v1/dealers/${dealerId}/approve`)).send({}).expect(403);

    // First approval is recorded, the dealership still waits; the same organisation cannot approve twice.
    const first = await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/approve`)).send({}).expect(200);
    expect(first.body.status).toBe('PENDING_APPROVAL');
    expect(first.body.nissanApprovals.nissanFinancialServices).toMatchObject({ approvedBy: 'Test NISSAN_FINANCIAL_SERVICES' });
    await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/approve`)).send({}).expect(409);

    // Nissan NZ returns it for information: the approval given so far is cleared.
    const returned = await as(nnz)(t.http().post(`/api/v1/dealers/${dealerId}/return`))
      .send({ reason: 'Confirm street number' })
      .expect(200);
    expect(returned.body).toMatchObject({
      status: 'RETURNED_FOR_INFO',
      nissanApprovals: { nissanFinancialServices: null, nissanNz: null },
      purchasing: { blockedReason: 'RETURNED_FOR_INFO' },
    });
    await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/approve`)).send({}).expect(400);
    await as(dealerToken)(t.http().get(`/api/v1/vehicles/${vehicleId}`)).expect(200);

    const resubmitted = await as(dealerToken)(t.http().post('/api/v1/dealers/me/resubmit'))
      .send({ address: '102 Main Road, Hastings 4122', note: 'Updated street number to 102' })
      .expect(200);
    expect(resubmitted.body.status).toBe('PENDING_APPROVAL');

    // Both approve (in either order); the second one makes it APPROVED and tells the dealer.
    const approvedSince = await t.dbNow();
    await as(nnz)(t.http().post(`/api/v1/dealers/${dealerId}/approve`)).send({}).expect(200);
    const approved = await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/approve`))
      .send({ complianceCentreId: 'AKL' })
      .expect(200);
    expect(approved.body).toMatchObject({
      status: 'APPROVED',
      complianceCentreId: 'AKL',
      approvedBy: 'Test NISSAN_FINANCIAL_SERVICES',
      purchasing: { allowed: true, blockedReason: null },
    });
    expect(approved.body.nissanApprovals.nissanNz).toMatchObject({ approvedBy: 'Test NISSAN_NZ' });
    const meApproved = await as(dealerToken)(t.http().get('/api/v1/users/me')).expect(200);
    expect(meApproved.body.purchasing).toEqual({ allowed: true, blockedReason: null });
    expect(
      (await t.queuedMailSince(approvedSince)).some(
        (m) => m.to === reg.primaryContactEmail && m.subject === 'Your dealership has been approved',
      ),
    ).toBe(true);

    // Who approved, and when, is in the audit trail.
    const { rows: trail } = await t.owner.query(
      `SELECT action, actor_role::text AS role FROM audit_logs WHERE target_id = $1 AND action LIKE 'dealers.%' ORDER BY occurred_at`,
      [dealerId],
    );
    expect(trail.map((r: { action: string }) => r.action)).toEqual(
      expect.arrayContaining(['dealers.approval_recorded', 'dealers.returned', 'dealers.approved']),
    );
    expect(trail.find((r: { action: string }) => r.action === 'dealers.approved')).toMatchObject({
      role: 'NISSAN_FINANCIAL_SERVICES',
    });

    // The approved dealer edits its own contact details.
    await as(dealerToken)(t.http().patch('/api/v1/dealers/me/contact'))
      .send({ primaryContactName: 'Mere Tipene', primaryContactEmail: reg.primaryContactEmail, primaryContactPhone: '+64 6 878 4999' })
      .expect(200);
  });

  it('lets Nissan stop and resume an approved dealer: browsing stays, Buy Now is blocked, the dealer is emailed', async () => {
    const dealerId = await t.createDealer('APPROVED');
    await t.owner.query(`UPDATE dealers SET compliance_centre_id = 'WLG', primary_contact_email = $2 WHERE id = $1`, [
      dealerId,
      `stopped.${tag.toLowerCase()}@test.autohub.local`,
    ]);
    const dealer = await t.signIn(await t.createUser('DEALER', dealerId));

    // Only an approved dealership can be stopped; only Nissan staff can stop it.
    const pendingId = await t.createDealer('PENDING_APPROVAL');
    await as(nnz)(t.http().post(`/api/v1/dealers/${pendingId}/stop-purchasing`)).send({}).expect(400);
    await as(staff)(t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`)).send({}).expect(403);
    await as(dealer)(t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`)).send({}).expect(403);

    const since = await t.dbNow();
    const stopped = await as(nnz)(t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`))
      .send({ reason: 'Credit review' })
      .expect(200);
    expect(stopped.body).toMatchObject({
      status: 'APPROVED',
      purchasingStop: { stoppedBy: 'Test NISSAN_NZ', reason: 'Credit review' },
      purchasing: { allowed: false, blockedReason: 'PURCHASING_STOPPED' },
    });
    await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`)).send({}).expect(409);
    const stopMail = (await t.queuedMailSince(since)).find((m) => m.subject === 'Purchases stopped for your dealership');
    expect(stopMail?.to).toBe(`stopped.${tag.toLowerCase()}@test.autohub.local`);
    expect(stopMail?.text).toContain('Reason: Credit review');

    // The dealer still signs in and browses, sees why on its profile, and Buy Now is refused.
    const mine = await as(dealer)(t.http().get('/api/v1/dealers/me')).expect(200);
    expect(mine.body.purchasing).toEqual({ allowed: false, blockedReason: 'PURCHASING_STOPPED' });
    const meStopped = await as(dealer)(t.http().get('/api/v1/users/me')).expect(200);
    expect(meStopped.body.purchasing).toEqual({ allowed: false, blockedReason: 'PURCHASING_STOPPED' });
    const meNissan = await as(nnz)(t.http().get('/api/v1/users/me')).expect(200);
    expect(meNissan.body.purchasing).toBeNull();
    await as(dealer)(t.http().get(`/api/v1/vehicles/${vehicleId}`)).expect(200);
    const refused = await buy(dealer.accessToken).expect(403);
    expect(refused.body.message).toContain('Nissan has stopped purchases for your dealership');
    const inbox = await as(dealer)(t.http().get('/api/v1/notifications')).query({ type: 'DEALER_PURCHASING_STOPPED' }).expect(200);
    expect(inbox.body.items).toHaveLength(1);

    // Either Nissan organisation resumes it.
    const resumed = await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/resume-purchasing`)).expect(200);
    expect(resumed.body).toMatchObject({ purchasingStop: null, purchasing: { allowed: true, blockedReason: null } });
    const meResumed = await as(dealer)(t.http().get('/api/v1/users/me')).expect(200);
    expect(meResumed.body.purchasing).toEqual({ allowed: true, blockedReason: null });
    await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/resume-purchasing`)).expect(409);

    const { rows } = await t.owner.query(
      `SELECT action, actor_user_id FROM audit_logs WHERE target_id = $1 AND action LIKE 'dealers.purchasing_%' ORDER BY occurred_at`,
      [dealerId],
    );
    expect(rows).toEqual([
      { action: 'dealers.purchasing_stopped', actor_user_id: nnz.id },
      { action: 'dealers.purchasing_resumed', actor_user_id: nfs.id },
    ]);
  });

  it('rejects applications, refuses invalid review transitions, and lets staff filter, edit and suspend dealers', async () => {
    const missingId = '01a2b3c4-0000-7000-8000-000000000000';

    // Reject is final: no approve, return, reject again or admin edit afterwards. A rejected dealer cannot browse.
    const rejectedReg = uniqueRegistration();
    const toReject = await t.http().post('/api/v1/dealers/register').send(rejectedReg).expect(201);
    const rejected = await as(nfs)(t.http().post(`/api/v1/dealers/${toReject.body.id}/reject`))
      .send({ reason: 'Not a franchised Nissan dealer' })
      .expect(200);
    expect(rejected.body).toMatchObject({ status: 'REJECTED', returnReason: 'Not a franchised Nissan dealer' });
    await as(nnz)(t.http().post(`/api/v1/dealers/${toReject.body.id}/approve`)).send({}).expect(400);
    await as(nnz)(t.http().post(`/api/v1/dealers/${toReject.body.id}/return`)).send({ reason: 'x' }).expect(400);
    await as(nnz)(t.http().post(`/api/v1/dealers/${toReject.body.id}/reject`)).send({ reason: 'x' }).expect(400);
    await as(staff)(t.http().patch(`/api/v1/dealers/${toReject.body.id}`)).send({ region: 'Otago' }).expect(400);
    const rejectedToken = await activateAndSignIn(rejectedReg.primaryContactEmail);
    await as(rejectedToken)(t.http().get(`/api/v1/vehicles/${vehicleId}`)).expect(404);
    const rejectedMine = await as(rejectedToken)(t.http().get('/api/v1/dealers/me')).expect(200);
    expect(rejectedMine.body.purchasing.blockedReason).toBe('REJECTED');

    // Unknown ids are 404 on every review route.
    await as(nfs)(t.http().get(`/api/v1/dealers/${missingId}`)).expect(404);
    await as(nfs)(t.http().post(`/api/v1/dealers/${missingId}/approve`)).send({ complianceCentreId: 'AKL' }).expect(404);
    await as(nfs)(t.http().post(`/api/v1/dealers/${missingId}/return`)).send({ reason: 'x' }).expect(404);
    await as(nfs)(t.http().post(`/api/v1/dealers/${missingId}/reject`)).send({ reason: 'x' }).expect(404);
    await as(nfs)(t.http().post(`/api/v1/dealers/${missingId}/stop-purchasing`)).send({}).expect(404);
    await as(staff)(t.http().patch(`/api/v1/dealers/${missingId}`)).send({ region: 'Otago' }).expect(404);

    // A pending application's status changes only through review; a dealer cannot resubmit unless returned.
    const reg = uniqueRegistration();
    const pending = await t.http().post('/api/v1/dealers/register').send(reg).expect(201);
    const dealerId = pending.body.id as string;
    await as(staff)(t.http().patch(`/api/v1/dealers/${dealerId}`)).send({ status: 'APPROVED' }).expect(400);
    const dealerToken = await activateAndSignIn(reg.primaryContactEmail);
    await as(dealerToken)(t.http().post('/api/v1/dealers/me/resubmit')).send({ note: 'Nothing changed' }).expect(400);
    const mine = await as(dealerToken)(t.http().get('/api/v1/dealers/me')).expect(200);
    expect(mine.body.id).toBe(dealerId);

    // Nissan staff read dealers but cannot edit them; the dealer list filters on the approved centre.
    await as(nfs)(t.http().patch(`/api/v1/dealers/${dealerId}`)).send({ region: 'Otago' }).expect(403);
    await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/approve`)).send({ complianceCentreId: 'AKL' }).expect(200);
    await as(nnz)(t.http().post(`/api/v1/dealers/${dealerId}/approve`)).send({}).expect(200);
    const listed = await as(nnz)(t.http().get('/api/v1/dealers'))
      .query({ status: 'APPROVED', complianceCentreId: 'AKL', search: reg.dealerCode, limit: 5 })
      .expect(200);
    expect(listed.body.items.map((d: { id: string }) => d.id)).toEqual([dealerId]);

    // AutoHub staff edit every editable field of an approved dealership.
    const edited = await as(staff)(t.http().patch(`/api/v1/dealers/${dealerId}`))
      .send({
        address: '1 Quay Street, Auckland 1010',
        location: 'Auckland',
        region: 'Auckland',
        complianceCentreId: 'AKL',
        cvsOption: 'OWN_ACCOUNT',
        primaryContactName: 'Aroha Smith',
        primaryContactPhone: '+64 9 300 1000',
      })
      .expect(200);
    expect(edited.body).toMatchObject({ location: 'Auckland', cvsOption: 'OWN_ACCOUNT', primaryContactName: 'Aroha Smith' });

    // Suspending the dealership (AutoHub only) shuts the dealer out at once.
    await as(staff)(t.http().patch(`/api/v1/dealers/${dealerId}`)).send({ status: 'SUSPENDED' }).expect(200);
    await as(dealerToken)(t.http().get('/api/v1/dealers/me')).expect(401);
  });
});
