import type { UploadableFile } from '../../../src/utils/s3.service';

/**
 * Byte-accurate receipt fixtures: the headers real phones and apps produce,
 * padded to any size. Used by the receipt tests and by every fuzz test that
 * needs an upload the service must accept.
 */

const text = (value: string): Buffer => Buffer.from(value, 'latin1');
const hex = (value: string): Buffer =>
  Buffer.from(value.replace(/\s/g, ''), 'hex');

export type ReceiptKind =
  | 'jpeg-exif' // Android + iPhone camera (what a normal photo is)
  | 'jpeg-jfif' // screenshots / exported / edited photos
  | 'png' // screenshots
  | 'webp' // Android screenshots, web exports
  | 'heic' // iPhone photos taken with "High Efficiency"
  | 'heic-mif1'
  | 'heic-heix'
  | 'pdf'; // banking app "download receipt"

const HEADERS: Record<ReceiptKind, Buffer> = {
  'jpeg-exif': Buffer.concat([
    hex('ffd8ffe1 0016'),
    text('Exif\0\0MM\0*\0\0\0\b\0\0'),
  ]),
  'jpeg-jfif': Buffer.concat([
    hex('ffd8ffe0 0010'),
    text('JFIF\0\x01\x01\0\0\x01\0\x01\0\0'),
  ]),
  png: Buffer.concat([hex('89504e47 0d0a1a0a 0000000d'), text('IHDR')]),
  webp: Buffer.concat([text('RIFF'), hex('24000000'), text('WEBPVP8 ')]),
  heic: Buffer.concat([
    hex('00000018'),
    text('ftypheic'),
    hex('00000000'),
    text('mif1heic'),
  ]),
  'heic-mif1': Buffer.concat([
    hex('0000001c'),
    text('ftypmif1'),
    hex('00000000'),
    text('mif1heic'),
  ]),
  'heic-heix': Buffer.concat([
    hex('00000018'),
    text('ftypheix'),
    hex('00000000'),
    text('mif1heix'),
  ]),
  pdf: text(
    '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n',
  ),
};

const TRAILERS: Partial<Record<ReceiptKind, Buffer>> = {
  'jpeg-exif': hex('ffd9'),
  'jpeg-jfif': hex('ffd9'),
  pdf: text('\ntrailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n'),
};

export const RECEIPT_KINDS = Object.keys(HEADERS) as ReceiptKind[];

export const DETECTED: Record<
  ReceiptKind,
  { mimetype: string; extension: string }
> = {
  'jpeg-exif': { mimetype: 'image/jpeg', extension: 'jpg' },
  'jpeg-jfif': { mimetype: 'image/jpeg', extension: 'jpg' },
  png: { mimetype: 'image/png', extension: 'png' },
  webp: { mimetype: 'image/webp', extension: 'webp' },
  heic: { mimetype: 'image/heic', extension: 'heic' },
  'heic-mif1': { mimetype: 'image/heic', extension: 'heic' },
  'heic-heix': { mimetype: 'image/heic', extension: 'heic' },
  pdf: { mimetype: 'application/pdf', extension: 'pdf' },
};

/** What a client of each kind plausibly declares as the file's type. */
export const DECLARED_TYPES: Record<ReceiptKind, string[]> = {
  'jpeg-exif': [
    'image/jpeg',
    'image/jpg',
    'image/pjpeg',
    'application/octet-stream',
    '',
    'IMAGE/JPEG',
    'image/jpeg; charset=binary',
  ],
  'jpeg-jfif': ['image/jpeg', 'image/jpg', 'application/octet-stream', ''],
  png: ['image/png', 'application/octet-stream', ''],
  webp: ['image/webp', 'application/octet-stream', ''],
  heic: [
    'image/heic',
    'image/heif',
    'image/heic-sequence',
    'image/jpeg' /* iOS converts on share but keeps the claim */,
    'application/octet-stream',
    '',
  ],
  'heic-mif1': ['image/heif', 'image/heic', 'application/octet-stream'],
  'heic-heix': ['image/heic', 'application/octet-stream'],
  pdf: ['application/pdf', 'application/octet-stream', ''],
};

/** A valid receipt of the given kind, padded (with non-signature bytes) to `size` bytes. */
export function receiptBytes(kind: ReceiptKind, size?: number): Buffer {
  const header = HEADERS[kind];
  const trailer = TRAILERS[kind] ?? Buffer.alloc(0);
  const minimum = header.length + trailer.length;
  const total = Math.max(size ?? minimum, minimum);
  return Buffer.concat([header, Buffer.alloc(total - minimum, 0x20), trailer]);
}

export function receiptFile(
  kind: ReceiptKind = 'png',
  overrides: Partial<UploadableFile> = {},
): UploadableFile {
  const buffer = receiptBytes(kind);
  return {
    originalname: `receipt.${DETECTED[kind].extension}`,
    mimetype: DETECTED[kind].mimetype,
    buffer,
    size: buffer.length,
    ...overrides,
  };
}

/** Things that must never be accepted as a receipt, whatever they claim to be. */
export const NOT_RECEIPTS: Record<string, Buffer> = {
  html: text('<!DOCTYPE html><html><script>alert(1)</script></html>'),
  htmlNoDoctype: text('<html><body onload=alert(1)>'),
  php: text('<?php system($_GET["c"]); ?>'),
  shell: text('#!/bin/sh\nrm -rf /\n'),
  windowsExe: Buffer.concat([text('MZ'), Buffer.alloc(64)]),
  elf: Buffer.concat([hex('7f454c46'), Buffer.alloc(64)]),
  svgWithScript: text(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  ),
  gif: text('GIF89a\x01\0\x01\0'),
  zip: Buffer.concat([text('PK\x03\x04'), Buffer.alloc(64)]),
  json: text('{"receipt":true}'),
  plainText: text('this is not a receipt'),
  mp4Video: Buffer.concat([
    hex('00000020'),
    text('ftypisom'),
    hex('00000200'),
    text('isomiso2avc1mp41'),
  ]),
  movVideo: Buffer.concat([
    hex('00000014'),
    text('ftypqt  '),
    hex('00000000'),
    text('qt  '),
  ]),
  mp4V2: Buffer.concat([
    hex('00000018'),
    text('ftypmp42'),
    hex('00000000'),
    text('mp42isom'),
  ]),
  avif: Buffer.concat([
    hex('00000020'),
    text('ftypavif'),
    hex('00000000'),
    text('avifmif1'),
  ]),
  truncatedJpeg: hex('ffd8'),
  truncatedPng: hex('89504e47'),
  riffNotWebp: Buffer.concat([text('RIFF'), hex('24000000'), text('WAVEfmt ')]),
  pdfWithoutEof: text('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'),
  nullBytes: Buffer.alloc(256),
};
