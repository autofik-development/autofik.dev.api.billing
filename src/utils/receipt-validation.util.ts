import { BadRequestException } from '@nestjs/common';
import type { UploadableFile } from './s3.service';

/**
 * Largest receipt accepted. Also enforced by the multer interceptor so an
 * oversized upload is cut off before it is buffered in memory. Sized for phone
 * cameras: a 12 MP JPEG is 3-8 MB, a 48/50 MP HEIC or JPEG can reach ~12 MB.
 */
export const MAX_RECEIPT_BYTES = 15 * 1024 * 1024;

export interface ValidatedReceipt {
  /** Type detected from the file content (never the client's claim). */
  mimetype: string;
  /** Safe extension for that type, without the dot. */
  extension: string;
}

const ascii = (buffer: Buffer, start: number, end: number): string =>
  buffer.subarray(start, end).toString('latin1');

// Brands of an ISO-BMFF "ftyp" box that mean a HEIC/HEIF still image. A plain
// "ftyp" check would also let MP4/MOV video through.
const HEIF_BRANDS = new Set([
  'heic',
  'heix',
  'heim',
  'heis',
  'hevc',
  'hevx',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
]);

const isHeif = (buffer: Buffer): boolean =>
  buffer.length >= 12 &&
  ascii(buffer, 4, 8) === 'ftyp' &&
  HEIF_BRANDS.has(ascii(buffer, 8, 12).toLowerCase());

interface ReceiptType extends ValidatedReceipt {
  matches: (buffer: Buffer) => boolean;
}

/** Content signatures of the accepted receipt formats. */
const RECEIPT_TYPES: readonly ReceiptType[] = [
  {
    mimetype: 'image/jpeg',
    extension: 'jpg',
    // Covers JFIF (E0), EXIF (E1, what phone cameras write) and the rest.
    matches: (b) =>
      b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    mimetype: 'image/png',
    extension: 'png',
    matches: (b) =>
      b.length >= 8 &&
      b[0] === 0x89 &&
      ascii(b, 1, 4) === 'PNG' &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a,
  },
  {
    mimetype: 'image/webp',
    extension: 'webp',
    matches: (b) =>
      b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP',
  },
  {
    mimetype: 'image/heic',
    extension: 'heic',
    matches: isHeif,
  },
  {
    mimetype: 'application/pdf',
    extension: 'pdf',
    // Readers tolerate junk before the header and after %%EOF, so look for both
    // within a window instead of insisting on exact offsets.
    matches: (b) =>
      b.subarray(0, 1024).includes('%PDF-') &&
      b.subarray(Math.max(0, b.length - 2048)).includes('%%EOF'),
  },
];

export const ACCEPTED_RECEIPT_TYPES = RECEIPT_TYPES.map(
  (type) => type.mimetype,
);

/**
 * Accepts a payment receipt only if its CONTENT is a JPEG, PNG, WebP, HEIC/HEIF
 * or PDF of at most MAX_RECEIPT_BYTES.
 *
 * The declared mimetype and filename are deliberately ignored. Phone uploads
 * routinely arrive as `application/octet-stream`, `image/jpg`, an empty type,
 * or with an iPhone's HEIC photo labelled as JPEG, and refusing those would
 * block genuine customers. What matters for safety is the bytes: an HTML page,
 * script or executable renamed to .jpg has no image signature and is refused.
 * The caller stores the file under the returned (detected) type and extension.
 */
export function validateReceipt(file: UploadableFile): ValidatedReceipt {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    throw new BadRequestException('A receipt file is required');
  }

  if (file.buffer.length === 0) {
    throw new BadRequestException('The receipt file is empty');
  }

  if (file.buffer.length > MAX_RECEIPT_BYTES) {
    throw new BadRequestException(
      `The receipt file exceeds ${MAX_RECEIPT_BYTES / (1024 * 1024)} MB`,
    );
  }

  const detected = RECEIPT_TYPES.find((type) => type.matches(file.buffer));
  if (!detected) {
    throw new BadRequestException(
      'The receipt must be a photo (JPEG, PNG, WebP, HEIC) or a PDF',
    );
  }

  return { mimetype: detected.mimetype, extension: detected.extension };
}

/** A storage key we could have written: a relative path of safe characters. */
const SAFE_RECEIPT_KEY = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,511}$/;

/**
 * The app may upload the receipt image to S3 itself and send its address as
 * text (receiptUrl / receiptKey) instead of the file. That text must point at
 * OUR storage, so the admin is never shown a link to another site, a
 * `javascript:` link, an internal address, or a `../` path:
 * - receiptUrl: same scheme and host as S3_FILE_URL, under its path, no `..`.
 * - receiptKey: a relative path of safe characters, no `..`.
 * Not checked here: that the object exists, or which user uploaded it.
 * With S3_FILE_URL unset no receiptUrl is accepted (fail closed).
 */
export function assertTrustedReceiptReference(
  input: { receiptUrl?: unknown; receiptKey?: unknown },
  storageBaseUrl: string | undefined = process.env.S3_FILE_URL,
): void {
  if (isPresent(input.receiptUrl)) {
    if (
      typeof input.receiptUrl !== 'string' ||
      !isInStorage(input.receiptUrl, storageBaseUrl)
    ) {
      throw new BadRequestException('Receipt must be uploaded to our storage');
    }
  }

  if (isPresent(input.receiptKey)) {
    if (
      typeof input.receiptKey !== 'string' ||
      !SAFE_RECEIPT_KEY.test(input.receiptKey) ||
      input.receiptKey.includes('..')
    ) {
      throw new BadRequestException('Invalid receipt key');
    }
  }
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

function isInStorage(
  value: string,
  storageBaseUrl: string | undefined,
): boolean {
  // `..` in any spelling (also encoded, which the URL parser would resolve):
  // the address we store and show must be the address that is checked.
  if (/\.\.|%2e/i.test(value)) {
    return false;
  }

  const base = parseUrl((storageBaseUrl ?? '').trim());
  const url = parseUrl(value.trim());
  if (!base || !url || url.username || url.password) {
    return false;
  }

  const basePath = base.pathname.endsWith('/')
    ? base.pathname
    : `${base.pathname}/`;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }

  return (
    url.protocol === base.protocol &&
    url.host === base.host &&
    url.pathname.startsWith(basePath) &&
    url.pathname.length > basePath.length &&
    !path.includes('..') &&
    !path.includes(String.fromCharCode(92)) // no backslash
  );
}

function parseUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}
