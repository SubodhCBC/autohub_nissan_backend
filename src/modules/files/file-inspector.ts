import { fileTypeFromBuffer } from 'file-type';
import { constants as zlibConstants, inflateSync } from 'node:zlib';
import sharp from 'sharp';

/** Allow-list by REAL content type (magic bytes) — the client's MIME type and extension are ignored. */
const ALLOWED_TYPES = {
  'image/jpeg': { extension: 'jpg', kind: 'image' },
  'image/png': { extension: 'png', kind: 'image' },
  'image/webp': { extension: 'webp', kind: 'image' },
  'application/pdf': { extension: 'pdf', kind: 'document' },
} as const;

type AllowedMime = keyof typeof ALLOWED_TYPES;

/** Decompression-bomb guard: ~40 megapixels is far above any vehicle photo. */
const MAX_IMAGE_PIXELS = 40_000_000;

/**
 * PDF features that execute or embed content.
 *
 * This is a BEST-EFFORT filter, not a PDF parser: it decodes `#xx` name escapes
 * and inflates FlateDecode streams (object streams can hide dictionaries), but
 * other filters and encryption are not decoded. Defender for Storage remains
 * the real malware control and is mandatory in production.
 */
const DANGEROUS_PDF_TOKENS = ['/JavaScript', '/JS', '/Launch', '/EmbeddedFile', '/RichMedia', '/XFA'];
/** Inflated size allowed per non-image stream, and in total, before the PDF is refused as too complex. */
const MAX_INFLATED_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_INFLATED_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_STREAMS = 5_000;

export class RejectedFileError extends Error {}

export interface InspectedFile {
  readonly contentType: AllowedMime;
  readonly extension: string;
  /** Bytes to store: images are re-encoded, which drops EXIF/GPS and any appended payload. */
  readonly data: Buffer;
  /** Pixel size of an image as displayed; null for documents. */
  readonly image: ImageSize | null;
}

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/** Image types a browser may upload straight to storage (documents always go through the API). */
const DIRECT_UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type DirectUploadContentType = (typeof DIRECT_UPLOAD_TYPES)[number];

export interface InspectedDirectUpload {
  readonly contentType: DirectUploadContentType;
  readonly extension: string;
  readonly image: ImageSize;
}

export async function inspectAndSanitize(buffer: Buffer): Promise<InspectedFile> {
  const detected = await fileTypeFromBuffer(buffer);
  if (!detected || !(detected.mime in ALLOWED_TYPES)) {
    throw new RejectedFileError('Unsupported file type. Allowed: JPEG, PNG, WebP, PDF.');
  }
  const contentType = detected.mime as AllowedMime;
  const { extension, kind } = ALLOWED_TYPES[contentType];

  if (kind === 'document') return { contentType, extension, data: assertSafePdf(buffer), image: null };
  return { contentType, extension, ...(await reencodeImage(buffer, contentType)) };
}

/**
 * Checks a photo the browser uploaded straight to storage. It is NOT re-encoded (that would mean
 * uploading it again from the server), so EXIF metadata stays; the type is still decided by the
 * real content, and the whole image must decode. Throws `RejectedFileError` otherwise.
 */
export async function inspectDirectUpload(buffer: Buffer): Promise<InspectedDirectUpload> {
  const detected = await fileTypeFromBuffer(buffer);
  const contentType = DIRECT_UPLOAD_TYPES.find((type) => type === detected?.mime);
  if (!contentType) throw new RejectedFileError('Unsupported file type. Allowed: JPEG, PNG, WebP.');
  try {
    // A full decode (not just the header) so a truncated or corrupt photo is refused now.
    const { info } = await sharp(buffer, { failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS })
      .rotate()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { contentType, extension: ALLOWED_TYPES[contentType].extension, image: { width: info.width, height: info.height } };
  } catch {
    throw new RejectedFileError('The image could not be processed');
  }
}

/**
 * Decodes and re-encodes the image. Applies the EXIF orientation first, then
 * writes a fresh file without metadata (sharp drops EXIF, GPS, XMP and ICC
 * comments unless asked to keep them).
 */
async function reencodeImage(buffer: Buffer, contentType: AllowedMime): Promise<{ data: Buffer; image: ImageSize }> {
  try {
    const pipeline = sharp(buffer, { failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS }).rotate();
    const encoded =
      contentType === 'image/jpeg'
        ? pipeline.jpeg({ quality: 90 })
        : contentType === 'image/png'
          ? pipeline.png()
          : pipeline.webp({ quality: 90 });
    const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
    return { data, image: { width: info.width, height: info.height } };
  } catch {
    throw new RejectedFileError('The image could not be processed');
  }
}

function assertSafePdf(buffer: Buffer): Buffer {
  const raw = buffer.toString('latin1');
  for (const text of [raw, ...inflatedStreams(buffer, raw)]) {
    const normalised = decodeNameEscapes(text);
    if (DANGEROUS_PDF_TOKENS.some((token) => new RegExp(`${escapeRegExp(token)}(?![A-Za-z])`).test(normalised))) {
      throw new RejectedFileError('PDFs with scripts, launch actions or embedded files are not accepted');
    }
  }
  return buffer;
}

/** PDF names may escape any byte as `#xx` (`/J#61vaScript` is `/JavaScript`). */
function decodeNameEscapes(text: string): string {
  return text.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/**
 * The decompressed content of every FlateDecode stream that is not an image
 * (pixel data cannot carry actions). Streams that fail to inflate are skipped.
 */
function inflatedStreams(buffer: Buffer, raw: string): string[] {
  const streams: string[] = [];
  const marker = /\bstream\r?\n/g;
  let total = 0;
  let count = 0;
  for (let match = marker.exec(raw); match; match = marker.exec(raw)) {
    if (++count > MAX_STREAMS) throw new RejectedFileError('The PDF is too complex to inspect');
    const start = match.index + match[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    marker.lastIndex = end;

    const dictionary = decodeNameEscapes(raw.slice(Math.max(0, match.index - 2048), match.index));
    const ownDictionary = dictionary.slice(dictionary.lastIndexOf('<<'));
    if (!/\/FlateDecode\b/.test(ownDictionary) || /\/Subtype\s*\/Image\b/.test(ownDictionary)) continue;

    let inflated: Buffer;
    try {
      inflated = inflateSync(buffer.subarray(start, end), {
        maxOutputLength: MAX_INFLATED_STREAM_BYTES,
        finishFlush: zlibConstants.Z_SYNC_FLUSH,
      });
    } catch (error) {
      if (error instanceof RangeError) throw new RejectedFileError('The PDF is too complex to inspect');
      continue; // corrupt or not really Flate — nothing to scan
    }
    total += inflated.length;
    if (total > MAX_INFLATED_TOTAL_BYTES) throw new RejectedFileError('The PDF is too complex to inspect');
    streams.push(inflated.toString('latin1'));
  }
  return streams;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A display-safe file name: no path segments, control characters or odd symbols. */
export function sanitizeFileName(name: string | undefined, extension: string): string {
  const base = (name ?? '')
    .split(/[\\/]/)
    .pop()!
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} ._()-]/gu, '_')
    .replace(/^[.\s]+/, '')
    .slice(0, 200);
  const stem = base.replace(/\.[^.]*$/, '') || 'file';
  return `${stem}.${extension}`;
}
