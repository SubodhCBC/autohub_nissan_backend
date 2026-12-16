import type { TestApp } from './test-app.js';

export interface UploadLink {
  fileId: string;
  uploadUrl: string;
  headers: Record<string, string>;
}

/** What the browser does: ask for upload links for these photos. */
export async function requestUploadLinks(
  t: TestApp,
  token: string,
  photos: readonly { name: string; data: Buffer; contentType?: string }[],
): Promise<UploadLink[]> {
  const res = await t
    .http()
    .post('/api/v1/files/upload-urls')
    .set('Authorization', `Bearer ${token}`)
    .send({ files: photos.map((p) => ({ name: p.name, contentType: p.contentType ?? 'image/jpeg', sizeBytes: p.data.length })) })
    .expect(201);
  return res.body.items as UploadLink[];
}

/** What the browser does: PUT the bytes straight to storage (Azurite in tests). */
export async function putToStorage(link: UploadLink, data: Buffer): Promise<Response> {
  return fetch(link.uploadUrl, { method: 'PUT', headers: link.headers, body: new Uint8Array(data) });
}

export async function completeUploads(t: TestApp, token: string, fileIds: readonly string[]) {
  const res = await t.http().post('/api/v1/files/complete').set('Authorization', `Bearer ${token}`).send({ fileIds }).expect(200);
  return res.body.items as { fileId: string; outcome: string; reason?: string; file?: { id: string; status: string } }[];
}

/** Link, PUT, complete; returns the stored file ids in the same order. Every photo must be accepted. */
export async function uploadPhotos(t: TestApp, token: string, photos: readonly { name: string; data: Buffer }[]): Promise<string[]> {
  if (photos.length === 0) return [];
  const links = await requestUploadLinks(t, token, photos);
  for (const [i, link] of links.entries()) {
    const put = await putToStorage(link, photos[i]!.data);
    if (!put.ok) throw new Error(`PUT ${photos[i]!.name} failed: ${put.status}`);
  }
  const done = await completeUploads(t, token, links.map((l) => l.fileId));
  const failed = done.find((d) => d.outcome !== 'STORED');
  if (failed) throw new Error(`${failed.fileId} was not stored: ${failed.reason}`);
  return links.map((l) => l.fileId);
}
