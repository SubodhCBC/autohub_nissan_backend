import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SCAN_WEBHOOK_SECRET_HEADER } from '../src/modules/files/scan-webhook.guard.js';
import { completeUploads, putToStorage, requestUploadLinks } from './support/direct-upload.js';
import { TestApp, type SignedInUser } from './support/test-app.js';

/**
 * Photos the browser uploads straight to Blob Storage (Azurite here) with a create-only SAS link,
 * then completes through the API. Runs with MALWARE_SCAN_MODE=defender, so uploads land in
 * quarantine and the scan-result race (result before completion) can be exercised.
 */
describe('Direct-to-storage uploads (e2e)', () => {
  const secret = randomBytes(32).toString('base64');
  process.env['MALWARE_SCAN_MODE'] = 'defender';
  process.env['SCAN_WEBHOOK_SECRET'] = secret;

  const t = new TestApp();
  let admin: SignedInUser;
  let otherAdmin: SignedInUser;
  let dealer: SignedInUser;
  let photo: Buffer;

  beforeAll(async () => {
    await t.start();
    admin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    otherAdmin = await t.signIn(await t.createUser('AUTOHUB_ADMIN'));
    dealer = await t.signIn(await t.createUser('DEALER', await t.createDealer()));
    photo = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#4a6b8c' } })
      .jpeg()
      .withExif({ IFD0: { Make: 'YardCam' } })
      .toBuffer();
  });

  beforeEach(() => t.resetRateLimits());

  afterAll(async () => {
    await t.stop();
  });

  const intent = async (id: string) =>
    (await t.owner.query('SELECT container, blob_name, completed_at, outcome, rejection_reason FROM file_upload_intents WHERE id = $1', [id]))
      .rows[0];
  const storedFile = async (id: string) =>
    (await t.owner.query('SELECT status, container, content_type, size_bytes, image_width, image_height, owner_user_id FROM stored_files WHERE id = $1', [id]))
      .rows[0];
  const scanEvent = (blobName: string) => [
    {
      id: `evt-${blobName}`,
      eventType: 'Microsoft.Security.MalwareScanningResult',
      subject: 'storageAccounts/devstoreaccount1/containers/quarantine',
      data: {
        blobUri: `http://127.0.0.1:10000/devstoreaccount1/quarantine/${blobName}`,
        scanResultType: 'No threats found',
        scanFinishedTimeUtc: new Date().toISOString(),
      },
    },
  ];
  const deliver = (events: unknown) =>
    t.http().post('/api/v1/internal/malware-scan-events').set(SCAN_WEBHOOK_SECRET_HEADER, secret).send(events as object);

  it('stores a photo the browser PUT to its link, without passing the bytes through the API', async () => {
    const [link] = await requestUploadLinks(t, admin.accessToken, [{ name: 'E13-051829_01.jpg', data: photo }]);
    expect(link!.uploadUrl).toMatch(/\/quarantine\/.+\?.*sp=c(&|$)/);
    expect(link!.headers).toEqual({ 'x-ms-blob-type': 'BlockBlob', 'Content-Type': 'image/jpeg' });
    expect(await intent(link!.fileId)).toMatchObject({ container: 'quarantine', completed_at: null, outcome: null });

    // The browser claims a harmless type; the server sets the one it detects.
    const put = await putToStorage({ ...link!, headers: { ...link!.headers, 'Content-Type': 'text/html' } }, photo);
    expect(put.status).toBe(201);

    const [done] = await completeUploads(t, admin.accessToken, [link!.fileId]);
    expect(done).toMatchObject({
      fileId: link!.fileId,
      outcome: 'STORED',
      file: { id: link!.fileId, status: 'PENDING_SCAN', originalName: 'E13-051829_01.jpg', contentType: 'image/jpeg', sizeBytes: photo.length },
    });
    expect(await storedFile(link!.fileId)).toMatchObject({
      status: 'PENDING_SCAN',
      container: 'quarantine',
      image_width: 1600,
      image_height: 1200,
      owner_user_id: admin.id,
    });
    expect(await intent(link!.fileId)).toMatchObject({ outcome: 'STORED', rejection_reason: null });

    // Completing again returns the same result.
    const [again] = await completeUploads(t, admin.accessToken, [link!.fileId]);
    expect(again).toMatchObject({ outcome: 'STORED', file: { id: link!.fileId } });
  });

  it('keeps a scan result that arrives before the upload is completed until it can be applied', async () => {
    const [link] = await requestUploadLinks(t, admin.accessToken, [{ name: 'car.jpg', data: photo }]);
    await putToStorage(link!, photo);
    const { blob_name: blobName } = await intent(link!.fileId);

    // Defender is faster than the browser: Event Grid gets a 503 and delivers again later.
    await deliver(scanEvent(blobName)).expect(503);
    await completeUploads(t, admin.accessToken, [link!.fileId]);
    const delivered = await deliver(scanEvent(blobName)).expect(200);
    expect(delivered.body).toEqual({ processed: ['released'] });
    expect(await storedFile(link!.fileId)).toMatchObject({ status: 'CLEAN', container: 'clean' });
  });

  it('says NOT_UPLOADED while the link is still valid and nothing was PUT', async () => {
    const [link] = await requestUploadLinks(t, admin.accessToken, [{ name: 'later.jpg', data: photo }]);
    const [done] = await completeUploads(t, admin.accessToken, [link!.fileId]);
    expect(done).toMatchObject({ outcome: 'NOT_UPLOADED' });
    expect(await intent(link!.fileId)).toMatchObject({ completed_at: null });
  });

  it('rejects a blob that is not the declared size, or not an image, and deletes it', async () => {
    const links = await requestUploadLinks(t, admin.accessToken, [
      { name: 'short.jpg', data: photo },
      { name: 'notes.jpg', data: Buffer.from('this is not a photo at all') },
    ]);
    await putToStorage(links[0]!, photo.subarray(0, photo.length - 10));
    await putToStorage(links[1]!, Buffer.from('this is not a photo at all'));

    const done = await completeUploads(t, admin.accessToken, links.map((l) => l.fileId));
    expect(done.map((d) => [d.outcome, d.reason])).toEqual([
      ['REJECTED', `The file is ${photo.length - 10} bytes, not the ${photo.length} bytes declared`],
      ['REJECTED', 'Unsupported file type. Allowed: JPEG, PNG, WebP.'],
    ]);
    for (const link of links) {
      expect(await storedFile(link.fileId)).toBeUndefined();
      expect((await fetch(link.uploadUrl.replace(/\?.*$/, ''))).status).not.toBe(200);
    }
    const audit = await t.owner.query(`SELECT 1 FROM audit_logs WHERE action = 'files.rejected' AND target_id = $1`, [links[1]!.fileId]);
    expect(audit.rowCount).toBe(1);
  });

  it('refuses a declared size over the upload limit before signing anything', async () => {
    const res = await t
      .http()
      .post('/api/v1/files/upload-urls')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ files: [{ name: 'huge.jpg', contentType: 'image/jpeg', sizeBytes: 60 * 1024 * 1024 }] })
      .expect(400);
    expect(res.body.message).toMatch(/huge\.jpg is larger than/);
  });

  it('keeps uploads private to their owner and admin-only', async () => {
    const [link] = await requestUploadLinks(t, admin.accessToken, [{ name: 'mine.jpg', data: photo }]);
    await t
      .http()
      .post('/api/v1/files/complete')
      .set('Authorization', `Bearer ${otherAdmin.accessToken}`)
      .send({ fileIds: [link!.fileId] })
      .expect(404);
    await t
      .http()
      .post('/api/v1/files/upload-urls')
      .set('Authorization', `Bearer ${dealer.accessToken}`)
      .send({ files: [{ name: 'x.jpg', contentType: 'image/jpeg', sizeBytes: 10 }] })
      .expect(403);
  });
});
