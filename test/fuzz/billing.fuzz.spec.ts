import './support/env';
import { INestApplication } from '@nestjs/common';
import fc from 'fast-check';
import { FUZZ_ADMIN_TOKEN } from './support/env';
import {
  anyIdSegmentArb,
  invalidObjectIdArb,
  mixedCaseObjectIdArb,
  objectIdArb,
} from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  adminTokenHeaders,
  assertEnvelope,
  assertNoServerError,
  billingRows,
  createHttpApp,
  createWorld,
  gatewayHeaders,
  http,
  paymentRows,
  seedSubscription,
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
      .set(adminTokenHeaders())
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

describe('GET /billings and /admin/billings/* are admin-only (microservice_admin_token)', () => {
  let world: World;
  let app: INestApplication;
  let billingId: string;
  const customer = gatewayHeaders(
    validGatewayUser('00000000-0000-4000-8000-000000000001'),
  );

  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
    await seedSubscription(world);
    billingId = billingRows(world)[0].id.toHexString();
  });

  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  const routes = () => [
    { name: 'GET /billings', call: () => http(app).get('/billings') },
    {
      name: 'POST /admin/billings/:id/approve',
      call: () => http(app).post(`/admin/billings/${billingId}/approve`),
    },
    {
      name: 'POST /admin/billings/:id/reject',
      call: () =>
        http(app)
          .post(`/admin/billings/${billingId}/reject`)
          .send({ reason: 'no' }),
    },
  ];

  it.each([
    ['no header', {}],
    ['wrong token', { microservice_admin_token: 'not-the-token' }],
    ['a customer identity only', customer],
  ])('refuses %s with 401 and reads nothing', async (_name, headers) => {
    for (const route of routes()) {
      const queries = world.billingCol.queryCount;
      const res = await route.call().set(headers);
      assertEnvelope(res, route.name);
      if (res.status !== 401)
        throw new Error(`${route.name} answered ${res.status}, expected 401`);
      expect(world.billingCol.queryCount).toBe(queries);
    }
  });

  it('lets the admin token list every billing, or one user’s', async () => {
    const all = await http(app).get('/billings').set(adminTokenHeaders());
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(1);

    const filtered = await http(app)
      .get('/billings?userId=nobody')
      .set(adminTokenHeaders());
    expect(filtered.status).toBe(200);
    expect(filtered.body.data).toHaveLength(0);
  });

  it('leaves GET /billings/me to the customer, without the admin token', async () => {
    const res = await http(app).get('/billings/me').set(customer);
    expect(res.status).toBe(200);
  });
});

describe('PATCH /billings/:id/status is admin-only (microservice_admin_token)', () => {
  let world: World;
  let app: INestApplication;
  let id: string;
  let initial: string;

  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
    await seedSubscription(world);
    const [row] = billingRows(world);
    id = row.id.toHexString();
    initial = String(row.status);
  });

  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  const patch = (headers: Record<string, string>) =>
    http(app)
      .patch(`/billings/${id}/status`)
      .set(headers)
      .send({ status: 'FAILED' });
  const statusOf = () =>
    billingRows(world).find((r) => r.id.toHexString() === id)?.status;

  it.each([
    ['no header', {}],
    ['wrong token', { microservice_admin_token: 'not-the-token' }],
    [
      'token with a suffix',
      { microservice_admin_token: `${FUZZ_ADMIN_TOKEN}x` },
    ],
    [
      'a customer identity only',
      gatewayHeaders(validGatewayUser('00000000-0000-4000-8000-000000000001')),
    ],
  ])('refuses %s with 401 and changes nothing', async (_name, headers) => {
    const queries = world.billingCol.queryCount;
    const res = await patch(headers);
    assertEnvelope(res, 'PATCH status');
    expect(res.status).toBe(401);
    expect(statusOf()).toBe(initial);
    expect(world.billingCol.queryCount).toBe(queries);
  });

  it('accepts the admin token', async () => {
    const res = await patch(adminTokenHeaders());
    assertEnvelope(res, 'PATCH status');
    expect(res.status).toBe(200);
    expect(statusOf()).toBe('FAILED');
  });

  it('refuses everyone when MICROSERVICE_ADMIN_TOKEN is unset', async () => {
    const saved = process.env.MICROSERVICE_ADMIN_TOKEN;
    delete process.env.MICROSERVICE_ADMIN_TOKEN;
    try {
      const res = await patch(adminTokenHeaders());
      expect(res.status).toBe(401);
      expect(statusOf()).toBe(initial);
    } finally {
      process.env.MICROSERVICE_ADMIN_TOKEN = saved;
    }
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
            .set(adminTokenHeaders())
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
            .set(adminTokenHeaders())
            .send({}),
      },
      {
        name: 'POST /admin/billings/:id/reject',
        call: () =>
          http(app)
            .post(`/admin/billings/${seg(id)}/reject`)
            .set(adminTokenHeaders())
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
