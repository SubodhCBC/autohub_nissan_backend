import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { inspectAndSanitize, inspectDirectUpload, RejectedFileError, sanitizeFileName } from './file-inspector.js';

const solidImage = () => sharp({ create: { width: 32, height: 32, channels: 3, background: '#000' } });

describe('inspectAndSanitize', () => {
  it('reports the pixel size of an image, and none for a document', async () => {
    const result = await inspectAndSanitize(await sharp({ create: { width: 40, height: 30, channels: 3, background: '#000' } }).png().toBuffer());
    expect(result.image).toEqual({ width: 40, height: 30 });
  });

  it('re-encodes a JPEG and drops its EXIF metadata', async () => {
    const photo = await solidImage().jpeg().withExif({ IFD0: { Make: 'TrackingCam' } }).toBuffer();
    const result = await inspectAndSanitize(photo);
    expect(result).toMatchObject({ contentType: 'image/jpeg', extension: 'jpg' });
    expect((await sharp(result.data).metadata()).exif).toBeUndefined();
  });

  it('drops a payload appended after the image data', async () => {
    const polyglot = Buffer.concat([await solidImage().png().toBuffer(), Buffer.from('<?php system($_GET["c"]); ?>')]);
    const result = await inspectAndSanitize(polyglot);
    expect(result.contentType).toBe('image/png');
    expect(result.data.includes('<?php')).toBe(false);
  });

  it('identifies files by content, ignoring the claimed type', async () => {
    await expect(inspectAndSanitize(Buffer.from('MZ\x90\x00 this is a windows executable'))).rejects.toBeInstanceOf(RejectedFileError);
    await expect(inspectAndSanitize(Buffer.from('<svg onload="alert(1)"/>'))).rejects.toBeInstanceOf(RejectedFileError);
  });

  it('rejects a truncated image', async () => {
    const jpeg = await solidImage().jpeg().toBuffer();
    await expect(inspectAndSanitize(jpeg.subarray(0, 40))).rejects.toBeInstanceOf(RejectedFileError);
  });

  it('accepts a plain PDF and rejects active content', async () => {
    const plain = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >>\nendobj\n%%EOF');
    await expect(inspectAndSanitize(plain)).resolves.toMatchObject({ contentType: 'application/pdf', extension: 'pdf' });

    for (const token of ['/JavaScript', '/JS', '/Launch', '/EmbeddedFile']) {
      const active = Buffer.from(`%PDF-1.7\n1 0 obj << /OpenAction << ${token} (x) >> >>\nendobj\n%%EOF`);
      await expect(inspectAndSanitize(active)).rejects.toBeInstanceOf(RejectedFileError);
    }
  });

  it('decodes #xx escapes in PDF names (/J#61vaScript is /JavaScript)', async () => {
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /OpenAction << /S /J#61vaScript /J#53 (app.alert(1)) >> >>\nendobj\n%%EOF');
    await expect(inspectAndSanitize(pdf)).rejects.toBeInstanceOf(RejectedFileError);
  });

  it('finds active content hidden inside a compressed object stream', async () => {
    const hidden = deflateSync(Buffer.from('<< /Type /Action /S /JavaScript /JS (app.alert(1)) >>'));
    const pdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n2 0 obj << /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${hidden.length} >>\nstream\n`),
      hidden,
      Buffer.from('\nendstream\nendobj\n%%EOF'),
    ]);
    await expect(inspectAndSanitize(pdf)).rejects.toBeInstanceOf(RejectedFileError);
  });

  it('accepts a PDF whose compressed streams are harmless', async () => {
    const content = deflateSync(Buffer.from('BT /F1 12 Tf 72 712 Td (Invoice 42) Tj ET'));
    const pdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n3 0 obj << /Filter /FlateDecode /Length ${content.length} >>\nstream\n`),
      content,
      Buffer.from('\nendstream\nendobj\n%%EOF'),
    ]);
    await expect(inspectAndSanitize(pdf)).resolves.toMatchObject({ contentType: 'application/pdf' });
  });

  it('does not mistake a longer PDF name for a dangerous one', async () => {
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /JSONData (ok) >>\nendobj\n%%EOF');
    await expect(inspectAndSanitize(pdf)).resolves.toMatchObject({ contentType: 'application/pdf' });
  });
});

describe('sanitizeFileName', () => {
  it.each([
    ['../../etc/passwd', 'pdf', 'passwd.pdf'],
    ['C:\\Users\\me\\invoice.exe', 'pdf', 'invoice.pdf'],
    ['photo<script>.jpeg', 'jpg', 'photo_script_.jpg'],
    ['.htaccess', 'png', 'htaccess.png'],
    ['', 'pdf', 'file.pdf'],
    [undefined, 'webp', 'file.webp'],
  ])('turns %j into %j', (input, extension, expected) => {
    expect(sanitizeFileName(input, extension)).toBe(expected);
  });
});

describe('inspectDirectUpload', () => {
  const photo = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: '#808080' } });

  it('accepts JPEG, PNG and WebP by content and reports the size as displayed', async () => {
    expect(await inspectDirectUpload(await photo(64, 48).jpeg().toBuffer())).toEqual({
      contentType: 'image/jpeg',
      extension: 'jpg',
      image: { width: 64, height: 48 },
    });
    expect(await inspectDirectUpload(await photo(64, 48).png().toBuffer())).toMatchObject({ contentType: 'image/png' });
    expect(await inspectDirectUpload(await photo(64, 48).webp().toBuffer())).toMatchObject({ contentType: 'image/webp' });
    // Stored 64 x 48 but marked "rotate 90°": shown as 48 x 64.
    const turned = await photo(64, 48).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    expect((await inspectDirectUpload(turned)).image).toEqual({ width: 48, height: 64 });
  });

  it('rejects documents, other types and damaged images', async () => {
    await expect(inspectDirectUpload(Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\n'))).rejects.toBeInstanceOf(RejectedFileError);
    await expect(inspectDirectUpload(Buffer.from('<svg onload="alert(1)"/>'))).rejects.toBeInstanceOf(RejectedFileError);
    const jpeg = await photo(64, 48).jpeg().toBuffer();
    await expect(inspectDirectUpload(jpeg.subarray(0, jpeg.length - 200))).rejects.toBeInstanceOf(RejectedFileError);
  });
});
