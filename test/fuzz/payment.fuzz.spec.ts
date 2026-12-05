import './support/env';
import { INestApplication } from '@nestjs/common';
import fc from 'fast-check';
import {
  hostileStringArb,
  reasonArb,
  transactionHashArb,
} from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  assertEnvelope,
  assertNoServerError,
  billingRows,
  createHttpApp,
  createWorld,
  dataViolations,
  gatewayHeaders,
  http,
  makeCatalogPlan,
  paymentRows,
  seedSubscription,
  silenceLogs,
  validGatewayUser,
  World,
} from './support/harness';
import { receiptBytes } from './support/receipts';
import { S3Service } from '../../src/utils/s3.service';
import { assertTrustedReceiptReference } from '../../src/utils/receipt-validation.util';

silenceLogs();

const OWNER = '00000000-0000-4000-8000-000000000001';
const STRANGER = '00000000-0000-4000-8000-000000000002';
const ownerHeaders = () => gatewayHeaders(validGatewayUser(OWNER));
const strangerHeaders = () => gatewayHeaders(validGatewayUser(STRANGER));

async function pendingRenewal(world: World): Promise<string> {
  world.planApi.respondWithPlans([
    makeCatalogPlan({ id: 'plan-a', userRole: 'GARAGE' }),
  ]);
  await seedSubscription(world, {
    subscriptionId: 'sub-1',
    userId: OWNER,
    planId: 'plan-a',
  });
  const result = await world.billingService.requestRenewal(OWNER, 'sub-1');
  return result.billing.id;
}

const stringOrAbsent = (value: unknown): value is string =>
  typeof value === 'string';

describe('fuzz: payment evidence (POST /billings/:billingId/payment)', () => {
  let world: World;
  let app: INestApplication;
  let billingId: string;

  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
    billingId = await pendingRenewal(world);
  });

  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  it('answers every metadata combination with a controlled response and never stores a malformed payment', async () => {
    await assertProperty(
      'payment: receiptUrl/receiptKey/transactionHash fuzz',
      fc.asyncProperty(
        transactionHashArb,
        fc.oneof(hostileStringArb, fc.constant(undefined)),
        fc.oneof(hostileStringArb, fc.constant(undefined)),
        async (transactionHash, receiptUrl, receiptKey) => {
          const before = paymentRows(world).length;
          const req = http(app)
            .post(`/billings/${billingId}/payment`)
            .set(ownerHeaders());
          if (transactionHash !== undefined)
            req.field('transactionHash', String(transactionHash));
          if (receiptUrl !== undefined) req.field('receiptUrl', receiptUrl);
          if (receiptKey !== undefined) req.field('receiptKey', receiptKey);
          const res = await req;

          assertEnvelope(res, 'submit payment');
          assertNoServerError(res, 'submit payment');
          const created = paymentRows(world).length - before;

          const hasEvidence =
            Boolean(transactionHash) ||
            Boolean(receiptUrl) ||
            Boolean(receiptKey);
          // A receiptUrl / receiptKey sent as text must point at our storage
          // (explicit cases below); anything else is refused with nothing stored.
          let trustedReference = true;
          try {
            assertTrustedReceiptReference({ receiptUrl, receiptKey });
          } catch {
            trustedReference = false;
          }
          if (!trustedReference) {
            if (res.status !== 400 || created !== 0) {
              throw new Error(
                `untrusted receipt reference answered ${res.status}, ${created} row(s)`,
              );
            }
            return;
          }
          if (hasEvidence && res.status !== 201) {
            throw new Error(
              `evidence supplied but answered ${res.status}: ${JSON.stringify(res.body).slice(0, 160)}`,
            );
          }
          if (!hasEvidence && res.status !== 400) {
            throw new Error(`no evidence but answered ${res.status}`);
          }
          if (created !== (res.status === 201 ? 1 : 0)) {
            throw new Error(
              `status ${res.status} but ${created} payment row(s) created`,
            );
          }
          for (const payment of paymentRows(world)) {
            for (const field of [
              'transactionHash',
              'receiptUrl',
              'receiptKey',
            ]) {
              if (
                payment[field] !== undefined &&
                payment[field] !== null &&
                !stringOrAbsent(payment[field])
              ) {
                throw new Error(
                  `payment.${field} stored as ${typeof payment[field]}`,
                );
              }
            }
          }
          const violations = dataViolations(world);
          if (violations.length) throw new Error(violations.join('; '));
        },
      ),
      'http',
    );
  });

  it.each([
    ['another site', { receiptUrl: 'https://evil.example/r.jpg' }],
    ['a javascript: link', { receiptUrl: 'javascript:alert(1)' }],
    [
      'an internal address',
      { receiptUrl: 'http://169.254.169.254/latest/meta-data/' },
    ],
    [
      'our host over http',
      { receiptUrl: 'http://receipts.fuzz.invalid/a.jpg' },
    ],
    [
      'a path escaping the storage',
      { receiptUrl: 'https://receipts.fuzz.invalid/%2e%2e/x.jpg' },
    ],
    [
      'credentials in the URL',
      { receiptUrl: 'https://user:pw@receipts.fuzz.invalid/a.jpg' },
    ],
    ['the storage root only', { receiptUrl: 'https://receipts.fuzz.invalid/' }],
    [
      'a key escaping the folder',
      { receiptKey: '../../another-users-receipt.jpg' },
    ],
    ['an absolute key', { receiptKey: '/etc/passwd' }],
  ])(
    'refuses a receipt reference to %s (400, nothing stored)',
    async (_label, fields) => {
      const before = paymentRows(world).length;
      const req = http(app)
        .post(`/billings/${billingId}/payment`)
        .set(ownerHeaders());
      for (const [key, value] of Object.entries(fields)) req.field(key, value);
      const res = await req;

      expect(res.status).toBe(400);
      expect(paymentRows(world)).toHaveLength(before);
    },
  );

  it.each([
    [
      'our storage URL',
      {
        receiptUrl:
          'https://receipts.fuzz.invalid/billing-receipts/2026-11-14/a.jpg',
      },
    ],
    [
      'a key in our folder',
      { receiptKey: 'billing-receipts/2026-11-14/a.jpg' },
    ],
  ])('accepts %s and stores the payment as PENDING', async (_label, fields) => {
    const req = http(app)
      .post(`/billings/${billingId}/payment`)
      .set(ownerHeaders());
    for (const [key, value] of Object.entries(fields)) req.field(key, value);
    const res = await req;

    expect(res.status).toBe(201);
    expect(paymentRows(world).at(-1)).toMatchObject({ status: 'PENDING' });
  });

  it('survives hostile multipart uploads (names, MIME types, sizes, repeated fields) without side effects on failure', async () => {
    await assertProperty(
      'payment: multipart receipt fuzz',
      fc.asyncProperty(
        fc.oneof(
          fc.constantFrom(
            'r.png',
            '../../etc/passwd',
            '..\\..\\win.ini',
            '',
            '.',
            '.hidden',
            'a.b.c.d',
            'x.' + 'a'.repeat(2000),
            'con.png',
            'r\u0000.png',
            'ré.png',
            '😀.jpg',
            'receipt',
          ),
          hostileStringArb.map(
            (name) => name.replace(/["\r\n\\]/g, '_') || 'f',
          ),
        ),
        fc.constantFrom(
          'image/png',
          'application/pdf',
          'text/html',
          'application/x-msdownload',
          '',
          'bogus',
          'image/png; charset=utf-8',
          'multipart/mixed',
        ),
        fc.oneof(
          fc.constant(0),
          fc.integer({ min: 1, max: 64 }),
          fc.constant(256 * 1024),
        ),
        fc.constantFrom('receipt', 'receipt', 'receipts', 'file'),
        async (filename, mimetype, size, fieldName) => {
          const before = paymentRows(world).length;
          const uploadsBefore = world.s3.uploads.length;
          const req = http(app)
            .post(`/billings/${billingId}/payment`)
            .set(ownerHeaders());
          req.attach(fieldName, receiptBytes('png', size), {
            filename,
            contentType: mimetype || undefined,
          });
          const res = await req;

          assertEnvelope(res, 'multipart upload');
          assertNoServerError(
            res,
            `multipart upload filename=${JSON.stringify(filename).slice(0, 40)}`,
          );

          const created = paymentRows(world).length - before;
          if (res.status === 201) {
            if (
              created !== 1 ||
              world.s3.uploads.length !== uploadsBefore + 1
            ) {
              throw new Error(
                'accepted upload must create exactly one payment and one S3 object',
              );
            }
          } else if (created !== 0) {
            throw new Error(
              `rejected upload (${res.status}) still created ${created} payment(s)`,
            );
          }
        },
      ),
      'http',
    );
  });

  it("never lets another user attach evidence to someone else's billing", async () => {
    await assertProperty(
      'payment: ownership is enforced before any upload',
      fc.asyncProperty(transactionHashArb, async (transactionHash) => {
        const req = http(app)
          .post(`/billings/${billingId}/payment`)
          .set(strangerHeaders());
        req.field('transactionHash', String(transactionHash ?? 'abc'));
        req.attach('receipt', receiptBytes('png'), {
          filename: 'r.png',
          contentType: 'image/png',
        });
        const res = await req;
        assertEnvelope(res, 'foreign payment');
        if (res.status !== 403)
          throw new Error(`expected 403, got ${res.status}`);
        if (paymentRows(world).length !== 0)
          throw new Error('payment stored for a non-owner');
        if (world.s3.uploads.length !== 0)
          throw new Error('receipt uploaded for a non-owner');
      }),
      'http',
    );
  });

  it('refuses evidence for billings that are not pending requests, before touching S3', async () => {
    await assertProperty(
      'payment: only DRAFT and legacy PENDING requests accept evidence',
      fc.asyncProperty(
        fc.constantFrom('PAID', 'FAILED', 'CANCELLED', 'REFUNDED', 'EXPIRED'),
        async (status) => {
          const doc = world.billingCol.docs.get(billingId)!;
          doc.status = status;
          const res = await http(app)
            .post(`/billings/${billingId}/payment`)
            .set(ownerHeaders())
            .field('transactionHash', 'abc')
            .attach('receipt', receiptBytes('png'), {
              filename: 'r.png',
              contentType: 'image/png',
            });
          assertEnvelope(res, 'payment on non-pending');
          if (res.status !== 400)
            throw new Error(`${status}: expected 400, got ${res.status}`);
          if (
            world.s3.uploads.length !== 0 ||
            paymentRows(world).length !== 0
          ) {
            throw new Error(
              `${status}: side effects for a rejected submission`,
            );
          }
        },
      ),
      'http',
    );
  });

  it('leaves no payment behind when the receipt upload fails', async () => {
    world.s3.failUpload = new Error('S3 is down');
    const res = await http(app)
      .post(`/billings/${billingId}/payment`)
      .set(ownerHeaders())
      .attach('receipt', receiptBytes('png'), {
        filename: 'r.png',
        contentType: 'image/png',
      });
    assertEnvelope(res, 'S3 failure');
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(paymentRows(world)).toHaveLength(0);
    expect(
      billingRows(world).find((r) => r.id.toHexString() === billingId)?.status,
    ).toBe('DRAFT');
  });
});

describe('fuzz: S3Service receipt key', () => {
  it('builds keys that cannot escape the receipts prefix, for any client-supplied filename', async () => {
    const s3 = new S3Service() as unknown as {
      buildReceiptKey(name: string): string;
    };
    await assertProperty(
      's3: receipt key is a safe, bounded object key',
      fc.property(
        fc.oneof(
          hostileStringArb,
          fc.constantFrom(
            '../../a.png',
            '..\\x.png',
            'a/../../b',
            'x.' + 'e'.repeat(5000),
          ),
        ),
        (filename) => {
          const key = s3.buildReceiptKey(filename);
          const ok =
            /^billing-receipts\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}(\.[a-z0-9]{1,16})?$/.test(
              key,
            ) &&
            !key.includes('..') &&
            Buffer.byteLength(key) <= 1024;
          if (!ok) {
            throw new Error(
              `unsafe key ${JSON.stringify(key).slice(0, 120)} (len ${key.length}) from filename ${JSON.stringify(filename).slice(0, 60)}`,
            );
          }
        },
      ),
      'cheap',
    );
  });
});

describe('fuzz: admin approve / reject', () => {
  let world: World;
  let app: INestApplication;

  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
  });

  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  const adminIdArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.constant(undefined),
    fc.uuid(),
    hostileStringArb,
    fc.constantFrom(null, '', ' ', 0, 1, true, [], {}, ['a'], { id: 1 }),
  );

  it('approve: any adminId yields a controlled response and only string approvers are ever published', async () => {
    await assertProperty(
      'admin approve: adminId fuzz',
      fc.asyncProperty(adminIdArb, async (adminId) => {
        const w = createWorld();
        const a = await createHttpApp(w);
        try {
          const id = await pendingRenewal(w);
          await w.paymentService.submitPayment(OWNER, {
            billingId: id,
            transactionHash: '0xabc',
          });
          const body = adminId === undefined ? {} : { adminId };
          const res = await http(a)
            .post(`/admin/billings/${id}/approve`)
            .send(body);
          assertEnvelope(res, 'approve');
          if (res.status === 201) {
            const billing = billingRows(w).find((row) => row.id.toHexString() === id);
            const payment = paymentRows(w).at(-1);
            expect(billing?.paidAt).toEqual(new Date(res.body.data.paidAt.replace(' ', 'T') + 'Z'));
            expect(billing?.dueAt).toBeInstanceOf(Date);
            expect((billing?.dueAt as Date).getUTCHours()).toBe(0);
            expect(payment?.paidAt).toEqual(new Date(res.body.data.paidAt.replace(' ', 'T') + 'Z'));
            expect(res.body.data.paidAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
          }
          assertNoServerError(
            res,
            `approve adminId=${JSON.stringify(adminId)?.slice(0, 60)}`,
          );
          for (const event of w.rabbit.published) {
            const approvedBy = event.payload?.approvedBy;
            if (approvedBy !== undefined && typeof approvedBy !== 'string') {
              throw new Error(
                `published approvedBy is a ${typeof approvedBy}, breaking the event contract`,
              );
            }
          }
          if (
            res.status >= 400 &&
            billingRows(w).find((r) => r.id.toHexString() === id)?.status !==
              'PENDING'
          ) {
            throw new Error('rejected approval still changed the billing');
          }
        } finally {
          await a.close();
          w.dispose();
        }
      }),
      'http',
    );
  });

  it('reject: any reason yields a controlled response; stored reason is always a non-empty string', async () => {
    await assertProperty(
      'admin reject: reason fuzz',
      fc.asyncProperty(reasonArb, async (reason) => {
        const w = createWorld();
        const a = await createHttpApp(w);
        try {
          const id = await pendingRenewal(w);
          await w.paymentService.submitPayment(OWNER, {
            billingId: id,
            transactionHash: '0xabc',
          });
          const res = await http(a)
            .post(`/admin/billings/${id}/reject`)
            .send(reason === undefined ? {} : { reason });
          assertEnvelope(res, 'reject');
          assertNoServerError(
            res,
            `reject reason=${JSON.stringify(reason)?.slice(0, 60)}`,
          );
          const row = billingRows(w).find((r) => r.id.toHexString() === id);
          if (res.status < 300) {
            if (
              typeof row.rejectionReason !== 'string' ||
              row.rejectionReason.trim() === ''
            ) {
              throw new Error(
                `rejection accepted but stored reason is ${JSON.stringify(row.rejectionReason)}`,
              );
            }
            if (row.status !== 'FAILED')
              throw new Error('rejected request is not FAILED');
          } else if (row.status !== 'PENDING') {
            throw new Error('rejected-with-error request still changed state');
          }
        } finally {
          await a.close();
          w.dispose();
        }
      }),
      'http',
    );
  });

  it('approve/reject on a billing in any status either follows the rules or fails with 400, never 5xx', async () => {
    await assertProperty(
      'admin: every status x evidence combination is controlled',
      fc.asyncProperty(
        fc.constantFrom(
          'DRAFT',
          'PENDING',
          'PAID',
          'FAILED',
          'CANCELLED',
          'REFUNDED',
          'EXPIRED',
        ),
        fc.constantFrom('RENEWAL', 'PLAN_CHANGE', 'CREATE', undefined),
        fc.boolean(),
        fc.constantFrom('approve', 'reject'),
        async (status, billingState, withPayment, action) => {
          const w = createWorld();
          const a = await createHttpApp(w);
          try {
            const id = await pendingRenewal(w);
            const doc = w.billingCol.docs.get(id)!;
            doc.status = status;
            doc.billingState = billingState;
            if (withPayment) {
              await w.paymentRepo.createPayment({
                billingId: id,
                userId: OWNER,
                amount: 20,
                currency: 'USD',
                transactionHash: '0x1',
                status: 'SUCCESS',
              });
            }
            const res = await http(a)
              .post(`/admin/billings/${id}/${action}`)
              .send(action === 'reject' ? { reason: 'no' } : {});
            assertEnvelope(res, `${action} ${status}`);
            assertNoServerError(res, `${action} ${status}/${billingState}`);
            const eligible = status === 'PENDING' && Boolean(billingState);
            if (!eligible && res.status !== 400)
              throw new Error(
                `${action} on ${status}/${billingState} answered ${res.status}, expected 400`,
              );
            if (
              eligible &&
              action === 'approve' &&
              withPayment !== (res.status === 200 || res.status === 201)
            ) {
              throw new Error(
                `approve eligibility mismatch: withPayment=${withPayment} status=${res.status}`,
              );
            }
            if (
              !eligible &&
              JSON.stringify(w.billingCol.docs.get(id)) !==
                JSON.stringify({ ...doc })
            ) {
              throw new Error('ineligible request was modified');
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

describe('payment evidence: the admins are told on Telegram', () => {
  let world: World;
  let app: INestApplication;

  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
  });

  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  it('posts the receipt and the renewal details once the payment is saved', async () => {
    const billingId = await pendingRenewal(world);

    const res = await http(app)
      .post(`/billings/${billingId}/payment`)
      .set(ownerHeaders())
      .attach('receipt', receiptBytes('png'), {
        filename: 'r.png',
        contentType: 'image/png',
      });

    expect(res.status).toBe(201);
    expect(world.telegramNotices).toHaveLength(1);
    expect(world.telegramNotices[0]).toMatchObject({
      billingId,
      billingState: 'RENEWAL',
      subscriptionId: 'sub-1',
      userId: OWNER,
      paymentId: paymentRows(world).at(-1)?.id?.toString(),
      receipt: { mimetype: 'image/png', filename: 'receipt.png' },
    });
  });

  it('posts nothing when the payment is refused', async () => {
    const billingId = await pendingRenewal(world);

    const res = await http(app)
      .post(`/billings/${billingId}/payment`)
      .set(strangerHeaders())
      .field('transactionHash', 'ABA-1');

    expect(res.status).toBe(403);
    expect(world.telegramNotices).toHaveLength(0);
  });
});

describe('payment evidence: transactionHash works as in subscription', () => {
  let world: World;
  let app: INestApplication;

  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
  });

  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  const send = (billingId: string, hash?: string) => {
    const req = http(app)
      .post(`/billings/${billingId}/payment`)
      .set(ownerHeaders());
    if (hash !== undefined) req.field('transactionHash', hash);
    return req.attach('receipt', receiptBytes('png'), {
      filename: 'r.png',
      contentType: 'image/png',
    });
  };

  it('keeps the hash the user sent together with the photo', async () => {
    const billingId = await pendingRenewal(world);

    const res = await send(billingId, 'ABA-0002');

    expect(res.status).toBe(201);
    expect(res.body.data.payment.transactionHash).toBe('ABA-0002');
    expect(paymentRows(world).at(-1)).toMatchObject({
      transactionHash: 'ABA-0002',
      receiptUrl: expect.stringMatching(/^https:\/\/receipts\.fuzz\.invalid\//),
    });
    expect(world.telegramNotices[0].transactionHash).toBe('ABA-0002');
  });

  it('generates one when the user sends none, the same value everywhere', async () => {
    const billingId = await pendingRenewal(world);

    const res = await send(billingId);

    const hash = res.body.data.payment.transactionHash as string;
    expect(res.status).toBe(201);
    expect(hash).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(paymentRows(world).at(-1).transactionHash).toBe(hash);
    expect(world.telegramNotices[0].transactionHash).toBe(hash);
  });

  it('a generated hash is not proof of payment: no photo and no hash is still 400', async () => {
    const billingId = await pendingRenewal(world);

    const res = await http(app)
      .post(`/billings/${billingId}/payment`)
      .set(ownerHeaders())
      .send({});

    expect(res.status).toBe(400);
    expect(paymentRows(world)).toHaveLength(0);
  });
});
