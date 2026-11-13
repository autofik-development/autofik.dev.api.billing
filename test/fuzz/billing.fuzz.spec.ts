import './support/env';
import { INestApplication } from '@nestjs/common';
import fc from 'fast-check';
import {
  anyIdSegmentArb,
  invalidObjectIdArb,
  mixedCaseObjectIdArb,
  objectIdArb,
} from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  assertEnvelope,
  assertNoServerError,
  billingRows,
  createHttpApp,
  createWorld,
  gatewayHeaders,
  http,
  paymentRows,
  seg,
  silenceLogs,
  validGatewayUser,
  World,
} from './support/harness';

silenceLogs();

describe('POST /billings no longer exists', () => {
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

  // Billings are created only from subscription.approved events. The HTTP
  // create let any caller file a billing for any userId with any amount.
  it.each([
    [{ userId: 'u', amount: 0, currency: 'USD' }],
    [{ userId: 'victim', amount: 1, currency: 'USD', status: 'PAID' }],
    [{}],
  ])('answers %j with 404 and creates nothing', async (body) => {
    const res = await http(app)
      .post('/billings')
      .set(
        gatewayHeaders(
          validGatewayUser('00000000-0000-4000-8000-000000000001'),
        ),
      )
      .send(body);
    assertEnvelope(res, 'POST /billings');
    expect(res.status).toBe(404);
    expect(billingRows(world)).toHaveLength(0);
    expect(world.rabbit.byKey('billing.created')).toHaveLength(0);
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
