import './support/env';
import { HttpException } from '@nestjs/common';
import fc from 'fast-check';
import {
  MAX_RECEIPT_BYTES,
  validateReceipt,
} from '../../src/utils/receipt-validation.util';
import { hostileStringArb } from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  assertEnvelope,
  billingRows,
  createHttpApp,
  createWorld,
  gatewayHeaders,
  http,
  makeCatalogPlan,
  paymentRows,
  seedSubscription,
  silenceLogs,
  validGatewayUser,
  World,
} from './support/harness';
import {
  DECLARED_TYPES,
  DETECTED,
  NOT_RECEIPTS,
  RECEIPT_KINDS,
  receiptBytes,
  receiptFile,
  ReceiptKind,
} from './support/receipts';

silenceLogs();

const kindArb = fc.constantFrom(...RECEIPT_KINDS);

const outcome = (fn: () => unknown): 'accepted' | number => {
  try {
    fn();
    return 'accepted';
  } catch (error) {
    if (error instanceof HttpException) return error.getStatus();
    throw new Error(`uncontrolled error: ${String(error)}`);
  }
};

describe('receipt validation: genuine phone / app uploads are accepted', () => {
  it('accepts every real format whatever type or filename the client declares', async () => {
    await assertProperty(
      'receipt: genuine files are accepted and typed by content',
      fc.property(
        kindArb,
        fc.nat(),
        fc.oneof(
          fc.constantFrom(...Object.values(DECLARED_TYPES).flat()),
          hostileStringArb,
          fc.constantFrom(undefined, null, 0, {}),
        ),
        hostileStringArb,
        (kind, pad, declared, filename) => {
          const size = receiptBytes(kind).length + (pad % 5_000);
          const buffer = receiptBytes(kind, size);
          const result = validateReceipt({
            originalname: filename,
            mimetype: declared as string,
            buffer,
            size: buffer.length,
          });
          if (
            result.mimetype !== DETECTED[kind].mimetype ||
            result.extension !== DETECTED[kind].extension
          ) {
            throw new Error(`${kind} detected as ${JSON.stringify(result)}`);
          }
        },
      ),
      'cheap',
    );
  });

  it.each(
    RECEIPT_KINDS.flatMap((kind) =>
      DECLARED_TYPES[kind].map(
        (declared) => [kind, declared] as [ReceiptKind, string],
      ),
    ),
  )('accepts %s sent as %j', (kind, declared) => {
    expect(
      outcome(() => validateReceipt(receiptFile(kind, { mimetype: declared }))),
    ).toBe('accepted');
  });

  it('accepts full-size phone photos (up to the limit) and rejects one byte more', () => {
    for (const kind of ['jpeg-exif', 'heic', 'png'] as const) {
      const atLimit = receiptBytes(kind, MAX_RECEIPT_BYTES);
      expect(atLimit).toHaveLength(MAX_RECEIPT_BYTES);
      expect(
        outcome(() => validateReceipt(receiptFile(kind, { buffer: atLimit }))),
      ).toBe('accepted');

      const over = receiptBytes(kind, MAX_RECEIPT_BYTES + 1);
      expect(
        outcome(() => validateReceipt(receiptFile(kind, { buffer: over }))),
      ).toBe(400);
    }
  });

  it('keeps room for a 50 MP phone photo (the limit is at least 12 MB)', () => {
    expect(MAX_RECEIPT_BYTES).toBeGreaterThanOrEqual(12 * 1024 * 1024);
  });

  it('tolerates a PDF with bytes before the header and after %%EOF', () => {
    const pdf = Buffer.concat([
      Buffer.from('\r\n\r\n'),
      receiptBytes('pdf'),
      Buffer.from('\r\n\0\0\0'),
    ]);
    expect(
      outcome(() => validateReceipt(receiptFile('pdf', { buffer: pdf }))),
    ).toBe('accepted');
  });
});

describe('receipt validation: disguised or broken files are refused', () => {
  it.each(Object.entries(NOT_RECEIPTS))(
    'refuses %s even when labelled as an image',
    (_name, buffer) => {
      for (const mimetype of [
        'image/jpeg',
        'image/png',
        'application/pdf',
        'image/heic',
        'application/octet-stream',
        '',
      ]) {
        expect(
          outcome(() =>
            validateReceipt(
              receiptFile('png', {
                buffer,
                mimetype,
                originalname: 'receipt.jpg',
              }),
            ),
          ),
        ).toBe(400);
      }
    },
  );

  it('refuses an empty file', () => {
    expect(
      outcome(() =>
        validateReceipt(receiptFile('png', { buffer: Buffer.alloc(0) })),
      ),
    ).toBe(400);
  });

  it('never accepts content without a known signature, and never throws anything but a 400', async () => {
    await assertProperty(
      'receipt: arbitrary bytes',
      fc.property(
        fc.oneof(
          fc.uint8Array({ maxLength: 2_048 }),
          fc
            .uint8Array({ minLength: 1, maxLength: 64 })
            .map((bytes) => bytes.map((b) => b & 0x7f)),
        ),
        fc.oneof(
          hostileStringArb,
          fc.constantFrom('image/png', 'application/pdf', 'image/jpeg'),
        ),
        (bytes, mimetype) => {
          const buffer = Buffer.from(bytes);
          const result = outcome(() =>
            validateReceipt({
              originalname: 'x',
              mimetype,
              buffer,
              size: buffer.length,
            }),
          );
          // Independent oracle: the accepted formats all start with one of these markers.
          const looksLikeReceipt =
            (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) ||
            buffer
              .subarray(0, 8)
              .equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
            (buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
              buffer.subarray(8, 12).toString('latin1') === 'WEBP') ||
            buffer.subarray(4, 8).toString('latin1') === 'ftyp' ||
            buffer.subarray(0, 1024).includes('%PDF-');
          if (result === 'accepted' && !looksLikeReceipt) {
            throw new Error(
              `accepted bytes without any receipt signature: ${buffer.subarray(0, 16).toString('hex')}`,
            );
          }
        },
      ),
      'cheap',
    );
  });

  it('survives garbage instead of a file object', () => {
    for (const bad of [
      undefined,
      null,
      {},
      { buffer: 'not a buffer' },
      { buffer: 123 },
      { buffer: [1, 2, 3] },
    ]) {
      expect(outcome(() => validateReceipt(bad as never))).toBe(400);
    }
  });
});

describe('receipt upload over HTTP (what the phone actually does)', () => {
  const OWNER = '00000000-0000-4000-8000-000000000001';
  let world: World;
  let app: Awaited<ReturnType<typeof createHttpApp>>;
  let billingId: string;

  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
    world.planApi.respondWithPlans([
      makeCatalogPlan({ id: 'plan-a', userRole: 'GARAGE' }),
    ]);
    await seedSubscription(world, {
      subscriptionId: 'sub-1',
      userId: OWNER,
      planId: 'plan-a',
    });
    billingId = (await world.billingService.requestRenewal(OWNER, 'sub-1'))
      .billing.id;
  });

  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  const upload = (
    kind: ReceiptKind,
    {
      filename,
      type,
      size,
    }: { filename: string; type?: string; size?: number },
  ) =>
    http(app)
      .post(`/billings/${billingId}/payment`)
      .set(gatewayHeaders(validGatewayUser(OWNER)))
      .attach('receipt', receiptBytes(kind, size), {
        filename,
        contentType: type,
      });

  it.each([
    [
      'Android camera JPEG',
      'jpeg-exif',
      'IMG_20261003_101530.jpg',
      'image/jpeg',
    ],
    [
      'Android gallery pick (no real type)',
      'jpeg-exif',
      'image_picker_8F2A.jpg',
      'application/octet-stream',
    ],
    ['Android "image/jpg"', 'jpeg-exif', 'photo.jpg', 'image/jpg'],
    ['iPhone HEIC photo', 'heic', 'IMG_4821.HEIC', 'image/heic'],
    [
      'iPhone HEIC labelled image/heif',
      'heic-mif1',
      'IMG_4822.heif',
      'image/heif',
    ],
    [
      'iPhone HEIC from a cross-platform app',
      'heic',
      'IMG_4823.HEIC',
      'application/octet-stream',
    ],
    ['iPhone HEIC mislabelled as JPEG', 'heic', 'IMG_4824.jpeg', 'image/jpeg'],
    [
      'screenshot PNG',
      'png',
      'Screenshot 2026-10-03 at 10.15.30.png',
      'image/png',
    ],
    ['Android WebP screenshot', 'webp', 'Screenshot_2026.webp', 'image/webp'],
    ['banking app PDF', 'pdf', 'receipt.pdf', 'application/pdf'],
    ['file with no extension at all', 'jpeg-exif', 'blob', 'image/jpeg'],
    ['non-latin filename (Khmer)', 'jpeg-exif', 'វិក្កយបត្រ.jpg', 'image/jpeg'],
    ['emoji filename', 'png', '🧾 payment.png', 'image/png'],
  ] as const)('accepts: %s', async (_label, kind, filename, type) => {
    const res = await upload(kind, { filename, type });
    assertEnvelope(res);
    expect(res.status).toBe(201);
    expect(paymentRows(world)).toHaveLength(1);
    expect(world.s3.uploads).toHaveLength(1);

    // stored under the type/extension detected from the bytes, not the client's claim
    const [stored] = world.s3.uploads;
    expect(stored.mimetype).toBe(DETECTED[kind].mimetype);
    expect(stored.originalname).toBe(`receipt.${DETECTED[kind].extension}`);
  });

  it('accepts a large (14 MB) phone photo', async () => {
    const res = await upload('jpeg-exif', {
      filename: 'IMG_BIG.jpg',
      type: 'image/jpeg',
      size: 14 * 1024 * 1024,
    });
    expect(res.status).toBe(201);
    expect(world.s3.uploads).toHaveLength(1);
  });

  it('cuts off an oversized upload with 413 before anything is stored or uploaded', async () => {
    const res = await upload('jpeg-exif', {
      filename: 'huge.jpg',
      type: 'image/jpeg',
      size: MAX_RECEIPT_BYTES + 1024,
    });
    assertEnvelope(res);
    expect(res.status).toBe(413);
    expect(world.s3.uploads).toHaveLength(0);
    expect(paymentRows(world)).toHaveLength(0);
  });

  it.each(Object.keys(NOT_RECEIPTS))(
    'refuses %s sent as receipt.jpg with 400 and stores nothing',
    async (name) => {
      const res = await http(app)
        .post(`/billings/${billingId}/payment`)
        .set(gatewayHeaders(validGatewayUser(OWNER)))
        .attach(
          'receipt',
          NOT_RECEIPTS[name].length ? NOT_RECEIPTS[name] : Buffer.from(''),
          {
            filename: 'receipt.jpg',
            contentType: 'image/jpeg',
          },
        );
      assertEnvelope(res);
      expect(res.status).toBe(400);
      expect(world.s3.uploads).toHaveLength(0);
      expect(paymentRows(world)).toHaveLength(0);
      expect(
        billingRows(world).find((r) => r.id.toHexString() === billingId)
          ?.status,
      ).toBe('PENDING');
    },
  );

  it('still accepts a transaction hash with no file (receipt is optional)', async () => {
    const res = await http(app)
      .post(`/billings/${billingId}/payment`)
      .set(gatewayHeaders(validGatewayUser(OWNER)))
      .field('transactionHash', '0xabc');
    expect(res.status).toBe(201);
    expect(world.s3.uploads).toHaveLength(0);
  });

  it('accepts any genuine file for any filename/type combination (property)', async () => {
    await assertProperty(
      'receipt over HTTP: genuine files are never refused',
      fc.asyncProperty(
        kindArb,
        fc.constantFrom(
          'a.jpg',
          'a.JPG',
          'photo',
          '.hidden',
          'x.exe',
          'x.html',
          'a b c.png',
          '../../x.png',
          'é.heic',
        ),
        fc.constantFrom(...Object.values(DECLARED_TYPES).flat()),
        async (kind, filename, type) => {
          const w = createWorld();
          const a = await createHttpApp(w);
          try {
            w.planApi.respondWithPlans([
              makeCatalogPlan({ id: 'plan-a', userRole: 'GARAGE' }),
            ]);
            await seedSubscription(w, {
              subscriptionId: 'sub-1',
              userId: OWNER,
              planId: 'plan-a',
            });
            const id = (await w.billingService.requestRenewal(OWNER, 'sub-1'))
              .billing.id;
            const res = await http(a)
              .post(`/billings/${id}/payment`)
              .set(gatewayHeaders(validGatewayUser(OWNER)))
              .attach('receipt', receiptBytes(kind), {
                filename,
                contentType: type || undefined,
              });
            if (res.status !== 201) {
              throw new Error(
                `${kind} as ${filename}/${type} answered ${res.status}: ${JSON.stringify(res.body)}`,
              );
            }
            const key = w.s3.uploads[0];
            if (key.originalname !== `receipt.${DETECTED[kind].extension}`) {
              throw new Error(`stored name ${key.originalname}`);
            }
          } finally {
            await a.close();
            w.dispose();
          }
        },
      ),
      'http',
    );
  });
});
