import { randomInt } from 'node:crypto';
import type { Test } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PROGRAMME_SETTINGS } from '../src/modules/pricing/pricing.defaults.js';
import {
  STRONG_PASSWORD,
  TestApp,
  type SignedInUser,
} from './support/test-app.js';

describe('Dealers onboarding, Nissan approval & purchase stop (e2e)', () => {
  const t = new TestApp();
  const tag = `DL${Date.now().toString(36).toUpperCase()}${randomInt(100, 999)}`;
  let staff: SignedInUser;
  let nfs: SignedInUser;
  let nnz: SignedInUser;
  let vehicleId: string;
  const as = (user: SignedInUser | string) => (req: Test) =>
    req.set(
      'Authorization',
      `Bearer ${typeof user === 'string' ? user : user.accessToken}`,
    );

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
    await t
      .http()
      .post('/api/v1/auth/password/forgot')
      .send({ email })
      .expect(202);
    const otp = await t.mailedCodeFor(email);
    const verified = await t
      .http()
      .post('/api/v1/auth/password/verify-code')
      .send({ email, code: otp })
      .expect(200);
    await t
      .http()
      .post('/api/v1/auth/password/reset')
      .send({
        resetToken: verified.body.resetToken,
        newPassword: STRONG_PASSWORD,
      })
      .expect(204);

    const login = await t
      .http()
      .post('/api/v1/auth/login')
      .send({ email, password: STRONG_PASSWORD })
      .expect(200);
    const signedIn = await t
      .http()
      .post('/api/v1/auth/login/verify')
      .send({
        challengeToken: login.body.challengeToken,
        code: await t.mailedCodeFor(email),
      })
      .expect(200);
    // The session body carries the dealership's Buy Now state, so the portal knows it at sign-in.
    expect(signedIn.body.user.purchasing).toMatchObject({ allowed: false });
    return signedIn.body.accessToken as string;
  }

  const buy = (token: string) =>
    as(token)(t.http().post('/api/v1/purchases/buy-now')).send({
      vehicleId,
      fulfilment: 'SELF_COLLECTION',
      termsAccepted: true,
    });

  const approve = (
    user: SignedInUser | string,
    org: 'nfs' | 'nnz',
    dealerId: string,
  ) => as(user)(t.http().post(`/api/v1/dealers/${dealerId}/approve/${org}`));

  /** An approved dealership that can buy, with its own contact email. */
  async function approvedDealer(label: string) {
    const dealerId = await t.createDealer('APPROVED');
    const email = `${label}.${dealerId.slice(0, 8)}@test.autohub.local`;
    await t.owner.query(
      `UPDATE dealers SET compliance_centre_id = 'WLG', primary_contact_email = $2, approved_at = now() WHERE id = $1`,
      [dealerId, email],
    );
    return { dealerId, email };
  }

  it('needs both Nissan approvals, each through its own endpoint; a pending dealer browses but cannot buy; return clears approvals', async () => {
    const since = await t.dbNow();
    const reg = uniqueRegistration();
    const created = await t
      .http()
      .post('/api/v1/dealers/register')
      .send(reg)
      .expect(201);
    expect(created.body).toMatchObject({
      dealerCode: reg.dealerCode,
      status: 'PENDING_APPROVAL',
      complianceCentreId: 'WLG',
      approvals: {
        NFS: null,
        NNZ: null,
        complete: false,
        waitingOn: ['NFS', 'NNZ'],
      },
      purchasingStop: null,
      suspension: null,
      purchasing: { allowed: false, blockedReason: 'PENDING_APPROVAL' },
    });
    const dealerId = created.body.id as string;

    // Both Nissan approvers are emailed and notified.
    const mail = await t.queuedMailSince(since);
    const awaiting = mail
      .filter(
        (m) =>
          m.subject === `Dealer awaiting approval: ${reg.legalTradingName}`,
      )
      .map((m) => m.to);
    expect(awaiting.sort()).toEqual(
      [
        DEFAULT_PROGRAMME_SETTINGS.email.nissanFinancialServices.email,
        DEFAULT_PROGRAMME_SETTINGS.email.nissanNz.email,
      ].sort(),
    );
    const nfsInbox = await as(nfs)(t.http().get('/api/v1/notifications'))
      .query({ limit: 100 })
      .expect(200);
    expect(
      nfsInbox.body.items.some((n: { description: string }) =>
        n.description.includes(reg.legalTradingName),
      ),
    ).toBe(true);

    // Duplicate NZBN or email returns 409.
    await t.http().post('/api/v1/dealers/register').send(reg).expect(409);

    // The applicant signs in as a DEALER, browses live stock, but Buy Now is refused with a clear message.
    const dealerToken = await activateAndSignIn(reg.primaryContactEmail);
    const me = await as(dealerToken)(t.http().get('/api/v1/users/me')).expect(
      200,
    );
    expect(me.body).toMatchObject({
      role: 'DEALER',
      purchasing: { allowed: false, blockedReason: 'PENDING_APPROVAL' },
    });
    await as(dealerToken)(t.http().get(`/api/v1/vehicles/${vehicleId}`)).expect(
      200,
    );
    const pendingBuy = await buy(dealerToken).expect(403);
    expect(pendingBuy.body.message).toContain(
      'awaiting approval from Nissan Financial Services and Nissan New Zealand',
    );

    // AutoHub admin, the dealer and the other organisation cannot give an organisation's approval.
    await approve(staff, 'nfs', dealerId).expect(403);
    await approve(dealerToken, 'nnz', dealerId).expect(403);
    const wrongOrg = await approve(nnz, 'nfs', dealerId).expect(403);
    expect(wrongOrg.body.message).toBe(
      'Only Nissan Financial Services staff can give this approval.',
    );
    const wrongOrg2 = await approve(nfs, 'nnz', dealerId).expect(403);
    expect(wrongOrg2.body.message).toBe(
      'Only Nissan New Zealand staff can give this approval.',
    );
    await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/approve`))
      .send({})
      .expect(404);

    // First approval is recorded, the dealership still waits; the same organisation cannot approve twice.
    const first = await approve(nfs, 'nfs', dealerId).expect(200);
    expect(first.body.status).toBe('PENDING_APPROVAL');
    expect(first.body.approvals).toMatchObject({
      NFS: {
        byUserId: nfs.id,
        byName: 'Test NISSAN_FINANCIAL_SERVICES',
        legacy: false,
      },
      NNZ: null,
      complete: false,
      waitingOn: ['NNZ'],
    });
    const twice = await approve(nfs, 'nfs', dealerId).expect(409);
    expect(twice.body.message).toBe(
      'Nissan Financial Services has already approved this dealer.',
    );
    // The other organisation is told its approval is needed.
    const progress = await as(nnz)(t.http().get('/api/v1/notifications'))
      .query({ type: 'DEALER_APPROVAL_PROGRESS', limit: 100 })
      .expect(200);
    expect(
      progress.body.items.some((n: { description: string }) =>
        n.description.includes(reg.legalTradingName),
      ),
    ).toBe(true);
    const nfsProgress = await as(nfs)(t.http().get('/api/v1/notifications'))
      .query({ type: 'DEALER_APPROVAL_PROGRESS', limit: 100 })
      .expect(200);
    expect(
      nfsProgress.body.items.some((n: { description: string }) =>
        n.description.includes(reg.legalTradingName),
      ),
    ).toBe(false);

    // Nissan NZ returns it for information: the approval given so far is cleared.
    const returned = await as(nnz)(
      t.http().post(`/api/v1/dealers/${dealerId}/return`),
    )
      .send({ reason: 'Confirm street number' })
      .expect(200);
    expect(returned.body).toMatchObject({
      status: 'RETURNED_FOR_INFO',
      approvals: { NFS: null, NNZ: null, complete: false, waitingOn: [] },
      purchasing: { blockedReason: 'RETURNED_FOR_INFO' },
    });
    const notPending = await approve(nfs, 'nfs', dealerId).expect(409);
    expect(notPending.body.message).toBe(
      'This dealer is not awaiting approval.',
    );
    await as(dealerToken)(t.http().get(`/api/v1/vehicles/${vehicleId}`)).expect(
      200,
    );

    // Resubmitting tells both approval inboxes again.
    const resubmittedSince = await t.dbNow();
    const resubmitted = await as(dealerToken)(
      t.http().post('/api/v1/dealers/me/resubmit'),
    )
      .send({
        address: '102 Main Road, Hastings 4122',
        note: 'Updated street number to 102',
      })
      .expect(200);
    expect(resubmitted.body.status).toBe('PENDING_APPROVAL');
    expect(
      (await t.queuedMailSince(resubmittedSince)).filter(
        (m) =>
          m.subject === `Dealer awaiting approval: ${reg.legalTradingName}`,
      ),
    ).toHaveLength(2);

    // Both approve (in either order); the second one makes it APPROVED and tells the dealer.
    const approvedSince = await t.dbNow();
    await approve(nnz, 'nnz', dealerId).send({}).expect(200);
    const approved = await approve(nfs, 'nfs', dealerId)
      .send({ complianceCentreId: 'AKL' })
      .expect(200);
    expect(approved.body).toMatchObject({
      status: 'APPROVED',
      complianceCentreId: 'AKL',
      approvedBy: 'Test NISSAN_FINANCIAL_SERVICES',
      approvals: {
        NNZ: { byName: 'Test NISSAN_NZ' },
        complete: true,
        waitingOn: [],
      },
      purchasing: { allowed: true, blockedReason: null },
    });
    const meApproved = await as(dealerToken)(
      t.http().get('/api/v1/users/me'),
    ).expect(200);
    expect(meApproved.body.purchasing).toEqual({
      allowed: true,
      blockedReason: null,
    });
    expect(
      (await t.queuedMailSince(approvedSince)).some(
        (m) =>
          m.to === reg.primaryContactEmail &&
          m.subject === 'Your dealership has been approved',
      ),
    ).toBe(true);
    const adminInbox = await as(staff)(t.http().get('/api/v1/notifications'))
      .query({ type: 'DEALER_APPROVED', limit: 100 })
      .expect(200);
    expect(
      adminInbox.body.items.some((n: { description: string }) =>
        n.description.includes(reg.legalTradingName),
      ),
    ).toBe(true);

    // Who approved, and when, is in the audit trail; the wrong organisation's attempt is a DENIED row.
    const { rows: trail } = await t.owner.query(
      `SELECT action, actor_role::text AS role FROM audit_logs WHERE target_id = $1 AND action LIKE 'dealers.%' ORDER BY occurred_at`,
      [dealerId],
    );
    expect(trail.map((r: { action: string }) => r.action)).toEqual(
      expect.arrayContaining([
        'dealers.approval_recorded',
        'dealers.returned',
        'dealers.approved',
      ]),
    );
    expect(
      trail.find((r: { action: string }) => r.action === 'dealers.approved'),
    ).toMatchObject({
      role: 'NISSAN_FINANCIAL_SERVICES',
    });
    const { rows: denied } = await t.owner.query(
      `SELECT 1 FROM audit_logs WHERE action = 'authz.access_denied' AND outcome = 'DENIED' AND actor_user_id = $1 AND occurred_at >= $2`,
      [nnz.id, since],
    );
    expect(denied.length).toBeGreaterThan(0);

    // The approved dealer edits its own contact details.
    await as(dealerToken)(t.http().patch('/api/v1/dealers/me/contact'))
      .send({
        primaryContactName: 'Mere Tipene',
        primaryContactEmail: reg.primaryContactEmail,
        primaryContactPhone: '+64 6 878 4999',
      })
      .expect(200);
  });

  it('completes the dealership exactly once when both organisations approve at the same moment', async () => {
    const dealerId = await t.createDealer('PENDING_APPROVAL');
    const contact = `race.${dealerId.slice(0, 8)}@test.autohub.local`;
    await t.owner.query(
      `UPDATE dealers SET primary_contact_email = $2 WHERE id = $1`,
      [dealerId, contact],
    );
    const since = await t.dbNow();

    const [a, b] = await Promise.all([
      approve(nfs, 'nfs', dealerId),
      approve(nnz, 'nnz', dealerId),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(
      [a.body.status, b.body.status].sort((x: string, y: string) =>
        x.localeCompare(y),
      ),
    ).toEqual(['APPROVED', 'PENDING_APPROVAL']);

    const { rows } = await t.owner.query(
      `SELECT action FROM audit_logs WHERE target_id = $1 AND action IN ('dealers.approved', 'dealers.approval_recorded')`,
      [dealerId],
    );
    expect(rows.map((r: { action: string }) => r.action).sort()).toEqual([
      'dealers.approval_recorded',
      'dealers.approved',
    ]);
    expect(
      (await t.queuedMailSince(since)).filter((m) => m.to === contact),
    ).toHaveLength(1);
  });

  it('lets Nissan restrict and lift an approved dealer: browsing stays, Buy Now is blocked, the dealer is emailed', async () => {
    const { dealerId, email } = await approvedDealer('stopped');
    const dealer = await t.signIn(await t.createUser('DEALER', dealerId));

    // A reason is required; only an approved dealership can be restricted; only Nissan staff can restrict.
    const noReason = await as(nnz)(
      t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`),
    )
      .send({})
      .expect(400);
    expect(JSON.stringify(noReason.body)).toContain('Give a reason');
    const pendingId = await t.createDealer('PENDING_APPROVAL');
    const notApproved = await as(nnz)(
      t.http().post(`/api/v1/dealers/${pendingId}/stop-purchasing`),
    )
      .send({ reason: 'x' })
      .expect(409);
    expect(notApproved.body.message).toBe(
      'Only an approved dealer can be restricted.',
    );
    const adminTry = await as(staff)(
      t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`),
    )
      .send({ reason: 'x' })
      .expect(403);
    expect(adminTry.body.message).toBe(
      'Only Nissan Financial Services or Nissan New Zealand staff can do this.',
    );
    await as(dealer)(
      t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`),
    )
      .send({ reason: 'x' })
      .expect(403);

    const since = await t.dbNow();
    const stopped = await as(nnz)(
      t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`),
    )
      .send({ reason: 'Credit review' })
      .expect(200);
    expect(stopped.body).toMatchObject({
      status: 'APPROVED',
      purchasingStop: {
        byName: 'Test NISSAN_NZ',
        org: 'NNZ',
        reason: 'Credit review',
      },
      purchasing: { allowed: false, blockedReason: 'PURCHASING_STOPPED' },
    });
    await as(nfs)(t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`))
      .send({ reason: 'Again' })
      .expect(409);
    const stopMail = (await t.queuedMailSince(since)).find(
      (m) => m.subject === 'Purchases stopped for your dealership',
    );
    expect(stopMail?.to).toBe(email);
    expect(stopMail?.text).toContain('Reason: Credit review');

    // The dealer still signs in and browses, sees why on its profile, and Buy Now is refused.
    const mine = await as(dealer)(t.http().get('/api/v1/dealers/me')).expect(
      200,
    );
    expect(mine.body.purchasing).toEqual({
      allowed: false,
      blockedReason: 'PURCHASING_STOPPED',
    });
    expect(mine.body.purchasingStop.reason).toBe('Credit review');
    const meNissan = await as(nnz)(t.http().get('/api/v1/users/me')).expect(
      200,
    );
    expect(meNissan.body.purchasing).toBeNull();
    await as(dealer)(t.http().get(`/api/v1/vehicles/${vehicleId}`)).expect(200);
    const refused = await buy(dealer.accessToken).expect(403);
    expect(refused.body.message).toContain(
      'Nissan has stopped purchases for your dealership',
    );
    const inbox = await as(dealer)(t.http().get('/api/v1/notifications'))
      .query({ type: 'DEALER_PURCHASING_STOPPED' })
      .expect(200);
    expect(inbox.body.items).toHaveLength(1);
    const adminInbox = await as(staff)(t.http().get('/api/v1/notifications'))
      .query({ type: 'DEALER_PURCHASING_STOPPED', limit: 100 })
      .expect(200);
    expect(
      adminInbox.body.items.some(
        (n: { linkUrl: string }) => n.linkUrl === `/admin/dealers/${dealerId}`,
      ),
    ).toBe(true);

    // Either Nissan organisation lifts it, with an optional note.
    const resumed = await as(nfs)(
      t.http().post(`/api/v1/dealers/${dealerId}/resume-purchasing`),
    )
      .send({ note: 'Credit review passed' })
      .expect(200);
    expect(resumed.body).toMatchObject({
      purchasingStop: null,
      purchasing: { allowed: true, blockedReason: null },
    });
    const lifted = await as(nfs)(
      t.http().post(`/api/v1/dealers/${dealerId}/resume-purchasing`),
    ).expect(409);
    expect(lifted.body.message).toBe('This dealer is not restricted.');

    const { rows } = await t.owner.query(
      `SELECT action, actor_user_id, metadata->>'org' AS org, metadata->>'note' AS note
         FROM audit_logs WHERE target_id = $1 AND action LIKE 'dealers.purchasing_%' ORDER BY occurred_at`,
      [dealerId],
    );
    expect(rows).toEqual([
      {
        action: 'dealers.purchasing_stopped',
        actor_user_id: nnz.id,
        org: 'NNZ',
        note: null,
      },
      {
        action: 'dealers.purchasing_resumed',
        actor_user_id: nfs.id,
        org: 'NFS',
        note: 'Credit review passed',
      },
    ]);
  });

  it('restricts one dealer user from Buy Now, independently of the dealership, and lifts it', async () => {
    const { dealerId } = await approvedDealer('team');
    const userA = await t.createUser('DEALER', dealerId);
    const userB = await t.createUser('DEALER', dealerId);
    const signedA = await t.signIn(userA);
    await t.resetRateLimits();
    const signedB = await t.signIn(userB);
    const restrictions = `/api/v1/dealers/${dealerId}/users/restrictions`;

    // Only Nissan restricts, only a member of the dealership, with a reason.
    await as(staff)(t.http().post(restrictions))
      .send({ email: userA.email, reason: 'x' })
      .expect(403);
    await as(signedB)(t.http().post(restrictions))
      .send({ email: userA.email, reason: 'x' })
      .expect(403);
    await as(nfs)(t.http().post(restrictions))
      .send({ email: userA.email })
      .expect(400);
    const outsider = await as(nfs)(t.http().post(restrictions))
      .send({ email: nnz.email, reason: 'x' })
      .expect(404);
    expect(outsider.body.message).toBe(
      'That user does not belong to this dealership.',
    );

    const since = await t.dbNow();
    const restricted = await as(nfs)(t.http().post(restrictions))
      .send({ email: userA.email.toUpperCase(), reason: 'Left the company' })
      .expect(201);
    expect(restricted.body).toMatchObject({
      email: userA.email,
      userName: 'Test DEALER',
      byName: 'Test NISSAN_FINANCIAL_SERVICES',
      org: 'NFS',
      reason: 'Left the company',
    });
    const again = await as(nnz)(t.http().post(restrictions))
      .send({ email: userA.email, reason: 'x' })
      .expect(409);
    expect(again.body.message).toBe('Test DEALER is already restricted.');

    // Only that user is blocked, told by email and in their own feed.
    const meA = await as(signedA)(t.http().get('/api/v1/users/me')).expect(200);
    expect(meA.body.purchasing).toEqual({
      allowed: false,
      blockedReason: 'USER_RESTRICTED',
    });
    const dealerA = await as(signedA)(
      t.http().get('/api/v1/dealers/me'),
    ).expect(200);
    expect(dealerA.body.purchasing.blockedReason).toBe('USER_RESTRICTED');
    const meB = await as(signedB)(t.http().get('/api/v1/users/me')).expect(200);
    expect(meB.body.purchasing).toEqual({ allowed: true, blockedReason: null });
    const refused = await buy(signedA.accessToken).expect(403);
    expect(refused.body.message).toContain(
      'Nissan has restricted your account from purchasing',
    );
    const mail = (await t.queuedMailSince(since)).filter(
      (m) => m.subject === 'Your account is restricted from purchasing',
    );
    expect(mail.map((m) => m.to)).toEqual([userA.email]);
    const feedA = await as(signedA)(t.http().get('/api/v1/notifications'))
      .query({ type: 'DEALER_USER_RESTRICTED' })
      .expect(200);
    expect(feedA.body.items).toHaveLength(1);
    const feedB = await as(signedB)(t.http().get('/api/v1/notifications'))
      .query({ type: 'DEALER_USER_RESTRICTED' })
      .expect(200);
    expect(feedB.body.items).toHaveLength(0);

    // A dealership restriction and its lifting leave the user's own restriction in place.
    await as(nnz)(t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`))
      .send({ reason: 'Audit' })
      .expect(200);
    await as(nnz)(
      t.http().post(`/api/v1/dealers/${dealerId}/resume-purchasing`),
    )
      .send({})
      .expect(200);
    expect(
      (await as(signedA)(t.http().get('/api/v1/users/me')).expect(200)).body
        .purchasing.blockedReason,
    ).toBe('USER_RESTRICTED');

    // The users panel (Nissan and AutoHub; not dealers). A removed user's restriction stays listed.
    const userC = await t.createUser('DEALER', dealerId);
    await as(nnz)(t.http().post(restrictions))
      .send({ email: userC.email, reason: 'Unknown staff' })
      .expect(201);
    await t.owner.query('DELETE FROM users WHERE id = $1', [userC.id]);
    const panel = await as(nnz)(
      t.http().get(`/api/v1/dealers/${dealerId}/users`),
    ).expect(200);
    const byEmail = new Map(
      panel.body.items.map((u: { email: string }) => [u.email, u]),
    );
    expect(byEmail.get(userA.email)).toMatchObject({
      id: userA.id,
      status: 'ACTIVE',
      restriction: { org: 'NFS' },
    });
    expect(byEmail.get(userB.email)).toMatchObject({ restriction: null });
    expect(panel.body.orphanedRestrictions).toEqual([
      expect.objectContaining({ email: userC.email, org: 'NNZ' }),
    ]);
    await as(staff)(t.http().get(`/api/v1/dealers/${dealerId}/users`)).expect(
      200,
    );
    await as(signedB)(t.http().get(`/api/v1/dealers/${dealerId}/users`)).expect(
      403,
    );

    // Lifting: either organisation, an optional note; the user can buy again.
    const lift = (email: string) =>
      as(nnz)(
        t.http().post(`${restrictions}/${encodeURIComponent(email)}/lift`),
      );
    await lift(userA.email).send({ note: 'Back on the team' }).expect(204);
    expect(
      (await as(signedA)(t.http().get('/api/v1/users/me')).expect(200)).body
        .purchasing,
    ).toEqual({
      allowed: true,
      blockedReason: null,
    });
    const notRestricted = await lift(userA.email).expect(404);
    expect(notRestricted.body.message).toBe('That user is not restricted.');
    await lift(userC.email).expect(204);

    // A rejected dealership's users cannot be restricted.
    const rejectedId = await t.createDealer('REJECTED');
    const rejectedUser = await t.createUser('DEALER', rejectedId);
    await as(nfs)(
      t.http().post(`/api/v1/dealers/${rejectedId}/users/restrictions`),
    )
      .send({ email: rejectedUser.email, reason: 'x' })
      .expect(422);

    const { rows } = await t.owner.query(
      `SELECT action, metadata->>'email' AS email, metadata->>'org' AS org FROM audit_logs
        WHERE target_id = $1 AND action IN ('dealers.user_restricted', 'dealers.user_restriction_lifted')
        ORDER BY occurred_at, id`,
      [dealerId],
    );
    expect(rows).toEqual([
      { action: 'dealers.user_restricted', email: userA.email, org: 'NFS' },
      { action: 'dealers.user_restricted', email: userC.email, org: 'NNZ' },
      {
        action: 'dealers.user_restriction_lifted',
        email: userA.email,
        org: 'NNZ',
      },
      {
        action: 'dealers.user_restriction_lifted',
        email: userC.email,
        org: 'NNZ',
      },
    ]);
  });

  it('lets Nissan suspend, reinstate and edit dealerships; AutoHub admin only reads them', async () => {
    const { dealerId, email } = await approvedDealer('suspend');
    const dealer = await t.signIn(await t.createUser('DEALER', dealerId));

    // AutoHub administrators read dealers but cannot change them.
    await as(staff)(t.http().get(`/api/v1/dealers/${dealerId}`)).expect(200);
    await as(staff)(t.http().patch(`/api/v1/dealers/${dealerId}`))
      .send({ region: 'Otago' })
      .expect(403);
    await as(staff)(t.http().post(`/api/v1/dealers/${dealerId}/suspend`))
      .send({ reason: 'x' })
      .expect(403);
    await as(staff)(t.http().post(`/api/v1/dealers/${dealerId}/return`))
      .send({ reason: 'x' })
      .expect(403);

    // Nissan edits every editable field; status is not one of them.
    const edited = await as(nfs)(t.http().patch(`/api/v1/dealers/${dealerId}`))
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
    expect(edited.body).toMatchObject({
      location: 'Auckland',
      complianceCentreId: 'AKL',
      cvsOption: 'OWN_ACCOUNT',
    });
    await as(nfs)(t.http().patch(`/api/v1/dealers/${dealerId}`))
      .send({ status: 'SUSPENDED' })
      .expect(400);

    // Suspension: reason required; the dealer is shut out at once and emailed.
    await as(nnz)(t.http().post(`/api/v1/dealers/${dealerId}/suspend`))
      .send({})
      .expect(400);
    const since = await t.dbNow();
    const suspended = await as(nnz)(
      t.http().post(`/api/v1/dealers/${dealerId}/suspend`),
    )
      .send({ reason: 'Dealer licence lapsed' })
      .expect(200);
    expect(suspended.body).toMatchObject({
      status: 'SUSPENDED',
      suspension: {
        byName: 'Test NISSAN_NZ',
        org: 'NNZ',
        reason: 'Dealer licence lapsed',
      },
      purchasing: { allowed: false, blockedReason: 'SUSPENDED' },
    });
    await as(dealer)(t.http().get('/api/v1/dealers/me')).expect(401);
    const relogin = await t
      .http()
      .post('/api/v1/auth/login')
      .send({ email: dealer.email, password: dealer.password })
      .expect(403);
    expect(relogin.body.message).toBe(
      'Your dealership has been suspended. Please contact Nissan or AutoHub to have it reinstated.',
    );
    expect(
      (await t.queuedMailSince(since)).some(
        (m) =>
          m.to === email && m.subject === 'Your dealership has been suspended',
      ),
    ).toBe(true);
    const twice = await as(nfs)(
      t.http().post(`/api/v1/dealers/${dealerId}/suspend`),
    )
      .send({ reason: 'x' })
      .expect(409);
    expect(twice.body.message).toBe(
      'Only an approved dealer can be suspended.',
    );

    // Either organisation reinstates it.
    const reinstated = await as(nfs)(
      t.http().post(`/api/v1/dealers/${dealerId}/reinstate`),
    )
      .send({ note: 'Licence renewed' })
      .expect(200);
    expect(reinstated.body).toMatchObject({
      status: 'APPROVED',
      suspension: null,
      purchasing: { allowed: true },
    });
    const notSuspended = await as(nfs)(
      t.http().post(`/api/v1/dealers/${dealerId}/reinstate`),
    ).expect(409);
    expect(notSuspended.body.message).toBe('This dealer is not suspended.');
    await t.signIn(await t.createUser('DEALER', dealerId));
  });

  it('rejects applications and refuses invalid transitions; unknown ids are 404', async () => {
    const missingId = '01a2b3c4-0000-7000-8000-000000000000';

    // Reject is final: no approval, return, reject again or edit afterwards. A rejected dealer cannot browse.
    const rejectedReg = uniqueRegistration();
    const toReject = await t
      .http()
      .post('/api/v1/dealers/register')
      .send(rejectedReg)
      .expect(201);
    const rejected = await as(nfs)(
      t.http().post(`/api/v1/dealers/${toReject.body.id}/reject`),
    )
      .send({ reason: 'Not a franchised Nissan dealer' })
      .expect(200);
    expect(rejected.body).toMatchObject({
      status: 'REJECTED',
      returnReason: 'Not a franchised Nissan dealer',
    });
    await approve(nnz, 'nnz', toReject.body.id).expect(409);
    await as(nnz)(t.http().post(`/api/v1/dealers/${toReject.body.id}/return`))
      .send({ reason: 'x' })
      .expect(409);
    await as(nnz)(t.http().post(`/api/v1/dealers/${toReject.body.id}/reject`))
      .send({ reason: 'x' })
      .expect(409);
    await as(nfs)(t.http().patch(`/api/v1/dealers/${toReject.body.id}`))
      .send({ region: 'Otago' })
      .expect(409);
    const rejectedToken = await activateAndSignIn(
      rejectedReg.primaryContactEmail,
    );
    await as(rejectedToken)(
      t.http().get(`/api/v1/vehicles/${vehicleId}`),
    ).expect(404);
    const rejectedMine = await as(rejectedToken)(
      t.http().get('/api/v1/dealers/me'),
    ).expect(200);
    expect(rejectedMine.body.purchasing.blockedReason).toBe('REJECTED');

    // Unknown ids are 404 on every decision route.
    await as(nfs)(t.http().get(`/api/v1/dealers/${missingId}`)).expect(404);
    await approve(nfs, 'nfs', missingId)
      .send({ complianceCentreId: 'AKL' })
      .expect(404);
    await as(nfs)(t.http().post(`/api/v1/dealers/${missingId}/return`))
      .send({ reason: 'x' })
      .expect(404);
    await as(nfs)(t.http().post(`/api/v1/dealers/${missingId}/reject`))
      .send({ reason: 'x' })
      .expect(404);
    await as(nfs)(t.http().post(`/api/v1/dealers/${missingId}/stop-purchasing`))
      .send({ reason: 'x' })
      .expect(404);
    await as(nfs)(t.http().post(`/api/v1/dealers/${missingId}/suspend`))
      .send({ reason: 'x' })
      .expect(404);
    await as(nfs)(t.http().patch(`/api/v1/dealers/${missingId}`))
      .send({ region: 'Otago' })
      .expect(404);
    await as(nfs)(t.http().get(`/api/v1/dealers/${missingId}/users`)).expect(
      404,
    );

    // A dealer cannot resubmit unless returned.
    const reg = uniqueRegistration();
    await t.http().post('/api/v1/dealers/register').send(reg).expect(201);
    const dealerToken = await activateAndSignIn(reg.primaryContactEmail);
    await as(dealerToken)(t.http().post('/api/v1/dealers/me/resubmit'))
      .send({ note: 'Nothing changed' })
      .expect(400);
  });

  it('lists dealers by Nissan section and by the caller’s own approval, with counts', async () => {
    const pendingId = await t.createDealer('PENDING_APPROVAL');
    const returnedId = await t.createDealer('RETURNED_FOR_INFO');
    const suspendedId = await t.createDealer('SUSPENDED');
    const rejectedId = await t.createDealer('REJECTED');
    const nfsApprovedId = await t.createDealer('PENDING_APPROVAL');
    await approve(nfs, 'nfs', nfsApprovedId).expect(200);

    /** Whether the dealer is in the list for this query (searched by its own code). */
    const listed = async (
      user: SignedInUser,
      id: string,
      query: Record<string, string | number>,
    ) => {
      const res = await as(user)(t.http().get('/api/v1/dealers'))
        .query({ search: `T-${id.slice(0, 8)}`, ...query })
        .expect(200);
      return res.body.items.some((d: { id: string }) => d.id === id);
    };
    for (const id of [pendingId, returnedId, nfsApprovedId]) {
      expect(await listed(nfs, id, { section: 'requests' })).toBe(true);
      expect(await listed(nfs, id, { section: 'lists' })).toBe(false);
    }
    for (const id of [suspendedId, rejectedId]) {
      expect(await listed(nnz, id, { section: 'lists', page: 1 })).toBe(true);
      expect(await listed(nnz, id, { section: 'requests', page: 1 })).toBe(
        false,
      );
    }

    // SUSPENDED and RESTRICTED tabs narrow the APPROVED tab, which keeps both.
    const approvedId = await t.createDealer('APPROVED');
    const restrictedId = await t.createDealer('APPROVED');
    await as(nnz)(t.http().post(`/api/v1/dealers/${restrictedId}/stop-purchasing`))
      .send({ reason: 'Overdue invoice' })
      .expect(200);
    const tabs = { approvedId, restrictedId, suspendedId, rejectedId };
    const expected: Record<string, (keyof typeof tabs)[]> = {
      APPROVED: ['approvedId', 'restrictedId', 'suspendedId'],
      RESTRICTED: ['restrictedId'],
      SUSPENDED: ['suspendedId'],
    };
    for (const [tab, members] of Object.entries(expected)) {
      for (const [name, id] of Object.entries(tabs)) {
        expect([tab, name, await listed(staff, id, { tab, page: 1 })]).toEqual([
          tab,
          name,
          members.includes(name as keyof typeof tabs),
        ]);
      }
    }
    await as(staff)(t.http().get('/api/v1/dealers')).query({ tab: 'LOCKED' }).expect(400);

    expect(await listed(nfs, pendingId, { approval: 'awaiting-me' })).toBe(
      true,
    );
    expect(await listed(nfs, nfsApprovedId, { approval: 'awaiting-me' })).toBe(
      false,
    );
    expect(await listed(nnz, nfsApprovedId, { approval: 'awaiting-me' })).toBe(
      true,
    );
    expect(
      await listed(nfs, nfsApprovedId, { approval: 'approved-by-me' }),
    ).toBe(true);
    expect(
      await listed(nnz, nfsApprovedId, { approval: 'approved-by-me' }),
    ).toBe(false);
    await as(staff)(t.http().get('/api/v1/dealers'))
      .query({ approval: 'awaiting-me' })
      .expect(400);

    const nfsCounts = await as(nfs)(
      t.http().get('/api/v1/dealers/counts'),
    ).expect(200);
    expect(nfsCounts.body.awaitingMe).toBeGreaterThanOrEqual(1);
    expect(nfsCounts.body.bySection.requests).toBeGreaterThanOrEqual(3);
    expect(nfsCounts.body.byStatus.SUSPENDED).toBeGreaterThanOrEqual(1);
    const staffCounts = await as(staff)(
      t.http().get('/api/v1/dealers/counts'),
    ).expect(200);
    expect(staffCounts.body.awaitingMe).toBeNull();
  });

  it('shows the approval trail to Nissan and AutoHub staff, filtered and as CSV', async () => {
    const { dealerId } = await approvedDealer('trail');
    const { rows: names } = await t.owner.query(
      `SELECT legal_name FROM dealers WHERE id = $1`,
      [dealerId],
    );
    const dealerName = names[0].legal_name as string;
    await as(nnz)(t.http().post(`/api/v1/dealers/${dealerId}/stop-purchasing`))
      .send({ reason: 'Overdue invoice' })
      .expect(200);
    await as(nfs)(
      t.http().post(`/api/v1/dealers/${dealerId}/resume-purchasing`),
    )
      .send({ note: 'Paid' })
      .expect(200);
    await as(nfs)(t.http().patch(`/api/v1/dealers/${dealerId}`))
      .send({ region: 'Otago' })
      .expect(200);

    const trail = await as(nfs)(
      t.http().get('/api/v1/audit-logs/approval-trail'),
    )
      .query({ dealerId, page: 1 })
      .expect(200);
    expect(trail.body.total).toBe(3);
    expect(trail.body.items[0]).toMatchObject({
      dealerId,
      dealerName,
      action: 'dealers.updated',
      event: 'Details updated',
      details: 'Changed: region',
      org: 'NFS',
    });
    expect(trail.body.items[2]).toMatchObject({
      action: 'dealers.purchasing_stopped',
      event: 'Dealer restricted',
      actorName: 'Test NISSAN_NZ',
      actorEmail: nnz.email,
      actorRole: 'NISSAN_NZ',
      org: 'NNZ',
      details: 'Overdue invoice',
    });

    const stops = await as(staff)(
      t.http().get('/api/v1/audit-logs/approval-trail'),
    )
      .query({ dealerId, filter: 'STOPS', page: 1 })
      .expect(200);
    expect(stops.body.items.map((i: { action: string }) => i.action)).toEqual([
      'dealers.purchasing_resumed',
      'dealers.purchasing_stopped',
    ]);
    const byName = await as(nnz)(
      t.http().get('/api/v1/audit-logs/approval-trail'),
    )
      .query({ q: dealerName, page: 1 })
      .expect(200);
    expect(byName.body.total).toBe(3);

    const csv = await as(nnz)(
      t.http().get('/api/v1/audit-logs/approval-trail/export'),
    )
      .query({ dealerId })
      .expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(
      csv.text.startsWith(
        '﻿Date and time,Dealer,Event,By,Organisation,Email,Details\r\n',
      ),
    ).toBe(true);
    expect(csv.text).toContain('Overdue invoice');

    // The full audit log stays AutoHub's; dealers see neither.
    await as(nfs)(t.http().get('/api/v1/audit-logs')).expect(403);
    const dealer = await t.signIn(await t.createUser('DEALER', dealerId));
    await as(dealer)(t.http().get('/api/v1/audit-logs/approval-trail')).expect(
      403,
    );
  });
});
