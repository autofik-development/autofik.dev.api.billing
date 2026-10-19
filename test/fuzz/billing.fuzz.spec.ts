import './support/env';
import { INestApplication } from '@nestjs/common';
import fc from 'fast-check';
import {
  anyIdSegmentArb,
  fuzzyCreateBodyArb,
  invalidObjectIdArb,
  mixedCaseObjectIdArb,
  objectIdArb,
  validCreateBodyArb,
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
  paymentRows,
  seg,
  silenceLogs,
  validGatewayUser,
  World,
} from './support/harness';

silenceLogs();

/**
 * Contract for POST /billings, derived from CreateBillingInput + the swagger
 * schema on the controller: userId/currency are non-empty strings, amount is a
 * finite non-negative number, optional text fields are strings, optional dates
 * are parseable. (See "Bugs found" in test/fuzz/README.md - the service did not
 * enforce any of this before the fuzz suite was added.)
 */
const isNonEmptyString = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0;
const isOptionalString = (v: unknown): boolean =>
  v === undefined || v === null || typeof v === 'string';
const isOptionalNonNegative = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  (typeof v === 'number' && Number.isFinite(v) && v >= 0);
const isOptionalDate = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  (typeof v === 'string' && !Number.isNaN(new Date(v).getTime()));

const isValidCreateBody = (b: Record<string, unknown>): boolean =>
  isNonEmptyString(b.userId) &&
  typeof b.amount === 'number' &&
  Number.isFinite(b.amount) &&
  b.amount >= 0 &&
  isNonEmptyString(b.currency) &&
  [
    b.subscriptionId,
    b.planId,
    b.tier,
    b.description,
    b.billingPeriod,
    b.sourceEventId,
  ].every(isOptionalString) &&
  [b.tokenCredit, b.tokenBalance].every(isOptionalNonNegative) &&
  [b.expAt, b.dueAt].every(isOptionalDate);

describe('fuzz: billing creation (POST /billings)', () => {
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

  it('never crashes, always answers with the envelope, and persists only well-formed documents', async () => {
    await assertProperty(
      'create: controlled response + no malformed document persisted',
      fc.asyncProperty(fuzzyCreateBodyArb, async (body) => {
        const before = billingRows(world).length;
        const res = await http(app).post('/billings').send(body);

        assertEnvelope(res, 'POST /billings');

        const persisted = billingRows(world).length - before;
        if (isValidCreateBody(body)) {
          if (res.status !== 201) {
            throw new Error(
              `valid body rejected with ${res.status}: ${JSON.stringify(res.body)}`,
            );
          }
          if (persisted !== 1) {
            throw new Error(`valid body persisted ${persisted} documents`);
          }
        } else {
          if (res.status < 400 || res.status >= 500) {
            throw new Error(
              `invalid body answered ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`,
            );
          }
          if (persisted !== 0) {
            throw new Error(`invalid body persisted ${persisted} document(s)`);
          }
        }

        const violations = dataViolations(world);
        if (violations.length) {
          throw new Error(`data invariants violated: ${violations.join('; ')}`);
        }
      }),
      'http',
    );
  });

  it('never lets the client choose server-controlled fields', async () => {
    await assertProperty(
      'create: status/id/timestamps/rejection fields are server-controlled',
      fc.asyncProperty(
        fuzzyCreateBodyArb.filter(isValidCreateBody),
        async (body) => {
          const before = new Set(
            billingRows(world).map((r) => r.id.toHexString()),
          );
          const res = await http(app).post('/billings').send(body);
          if (res.status !== 201) {
            throw new Error(`valid body rejected with ${res.status}`);
          }
          const created = billingRows(world).filter(
            (r) => !before.has(r.id.toHexString()),
          );
          if (created.length !== 1) {
            throw new Error(
              `expected exactly one new row, got ${created.length}`,
            );
          }
          const [row] = created;
          if (row.status !== 'PENDING') {
            throw new Error(
              `client-supplied status leaked: ${String(row.status)}`,
            );
          }
          if (row.paidAt || row.cancelledAt || row.rejectionReason) {
            throw new Error(
              'client-supplied paidAt/cancelledAt/rejectionReason leaked',
            );
          }
          if (typeof body.id === 'string' && row.id.toHexString() === body.id) {
            throw new Error('client-supplied id leaked');
          }
          if (row.billingState) {
            throw new Error(
              `client-supplied billingState leaked: ${String(row.billingState)}`,
            );
          }
          if (({} as Record<string, unknown>).isAdmin !== undefined) {
            throw new Error('Object.prototype was polluted');
          }
        },
      ),
      'http',
    );
  });

  it('accepts every valid body and publishes exactly one billing.created', async () => {
    await assertProperty(
      'create: valid input succeeds and publishes once',
      fc.asyncProperty(validCreateBodyArb, async (body) => {
        const events = world.rabbit.byKey('billing.created').length;
        const res = await http(app).post('/billings').send(body);
        assertEnvelope(res, 'POST /billings');
        if (res.status !== 201) {
          throw new Error(
            `valid body rejected with ${res.status}: ${JSON.stringify(res.body)}`,
          );
        }
        if (
          res.body.data.userId !== body.userId ||
          res.body.data.amount !== body.amount ||
          res.body.data.currency !== body.currency
        ) {
          throw new Error('response does not echo the stored billing');
        }
        if (res.body.data.status !== 'PENDING') {
          throw new Error(
            `new billing is ${res.body.data.status}, expected PENDING`,
          );
        }
        if (world.rabbit.byKey('billing.created').length !== events + 1) {
          throw new Error('billing.created was not published exactly once');
        }
      }),
      'http',
    );
  });

  it('survives hostile raw bodies (prototype keys, duplicate keys, control chars, deep nesting)', async () => {
    const rawBodies = [
      '{"__proto__":{"isAdmin":true},"userId":"u","amount":1,"currency":"USD"}',
      '{"constructor":{"prototype":{"isAdmin":true}},"userId":"u","amount":1,"currency":"USD"}',
      '{"userId":"u","userId":"victim","amount":1,"currency":"USD"}',
      '{"userId":"u\\u0000x","amount":1,"currency":"US\\r\\nD"}',
      '{"userId":"u","amount":1e999,"currency":"USD"}',
      '{"userId":"u","amount":-0,"currency":"USD"}',
      `${'['.repeat(5_000)}${']'.repeat(5_000)}`,
      '{"userId":' +
        '{"a":'.repeat(500) +
        '1' +
        '}'.repeat(500) +
        ',"amount":1,"currency":"USD"}',
      '{"userId":"u","amount":1,"currency":"USD"',
      '',
      'null',
      '[]',
      '"str"',
      '123',
    ];
    for (const raw of rawBodies) {
      const res = await http(app)
        .post('/billings')
        .set('content-type', 'application/json')
        .send(raw);
      assertEnvelope(res, `raw body ${raw.slice(0, 40)}`);
      assertNoServerError(res, `raw body ${raw.slice(0, 40)}`);
    }
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
    const violations = dataViolations(world);
    expect(violations).toEqual([]);
  });

  it('answers oversized bodies with a controlled 4xx, not a 5xx', async () => {
    const res = await http(app)
      .post('/billings')
      .send({
        userId: 'u',
        amount: 1,
        currency: 'USD',
        description: 'x'.repeat(2_000_000),
      });
    assertEnvelope(res, 'oversized body');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(billingRows(world)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// ObjectId validation across every endpoint that takes a billing id
// ---------------------------------------------------------------------------

describe('fuzz: billingId validation (assertObjectId convention)', () => {
  let world: World;
  let app: INestApplication;
  const caller = validGatewayUser('00000000-0000-4000-8000-000000000001');

  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
  });

  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  const endpoints = (id: string) =>
    [
      {
        name: 'GET /billings/:id',
        call: () =>
          http(app)
            .get(`/billings/${seg(id)}`)
            .set(gatewayHeaders(caller)),
      },
      {
        name: 'PATCH /billings/:id/status',
        call: () =>
          http(app)
            .patch(`/billings/${seg(id)}/status`)
            .send({ status: 'PAID' }),
      },
      {
        name: 'POST /billings/:id/payment',
        call: () =>
          http(app)
            .post(`/billings/${seg(id)}/payment`)
            .set(gatewayHeaders(caller))
            .field('transactionHash', 'abc'),
      },
      {
        name: 'POST /admin/billings/:id/approve',
        call: () =>
          http(app)
            .post(`/admin/billings/${seg(id)}/approve`)
            .send({}),
      },
      {
        name: 'POST /admin/billings/:id/reject',
        call: () =>
          http(app)
            .post(`/admin/billings/${seg(id)}/reject`)
            .send({ reason: 'no' }),
      },
    ] as const;

  it('rejects every malformed id with a controlled 400 and never queries the database', async () => {
    await assertProperty(
      'invalid ObjectId => 400, no DB query, no cache/S3 side effect',
      fc.asyncProperty(invalidObjectIdArb, async (id) => {
        for (const endpoint of endpoints(id)) {
          const queriesBefore =
            world.billingCol.queryCount + world.paymentCol.queryCount;
          const cacheReadsBefore = world.redis.getCalls.length;

          const res = await endpoint.call();

          assertEnvelope(
            res,
            `${endpoint.name} id=${JSON.stringify(id).slice(0, 60)}`,
          );
          if (res.status !== 400) {
            throw new Error(
              `${endpoint.name} id=${JSON.stringify(id).slice(0, 60)} answered ${res.status}, expected 400: ${JSON.stringify(res.body).slice(0, 160)}`,
            );
          }
          if (
            world.billingCol.queryCount + world.paymentCol.queryCount !==
            queriesBefore
          ) {
            throw new Error(
              `${endpoint.name}: database queried for an invalid id`,
            );
          }
          if (world.redis.getCalls.length !== cacheReadsBefore) {
            throw new Error(`${endpoint.name}: cache read for an invalid id`);
          }
        }
        if (world.s3.uploads.length !== 0) {
          throw new Error('receipt uploaded for an invalid id');
        }
      }),
      'http',
    );
  });

  it('answers well-formed but unknown ids (any case) with 404, never 5xx', async () => {
    await assertProperty(
      'valid-form unknown ObjectId => 404',
      fc.asyncProperty(
        fc.oneof(objectIdArb, mixedCaseObjectIdArb),
        async (id) => {
          for (const endpoint of endpoints(id)) {
            const res = await endpoint.call();
            assertEnvelope(res, endpoint.name);
            if (res.status !== 404) {
              throw new Error(
                `${endpoint.name} id=${id} answered ${res.status}, expected 404`,
              );
            }
          }
        },
      ),
      'http',
    );
  });

  it('never answers 5xx for any id spelling', async () => {
    await assertProperty(
      'any id spelling => no 5xx',
      fc.asyncProperty(anyIdSegmentArb, async (id) => {
        for (const endpoint of endpoints(id)) {
          const res = await endpoint.call();
          assertEnvelope(res, endpoint.name);
          assertNoServerError(
            res,
            `${endpoint.name} id=${JSON.stringify(id).slice(0, 60)}`,
          );
        }
        expect(paymentRows(world)).toHaveLength(0);
      }),
      'http',
    );
  });
});
