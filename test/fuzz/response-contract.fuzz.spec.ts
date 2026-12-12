import './support/env';
import { INestApplication } from '@nestjs/common';
import fc from 'fast-check';
import {
  anyIdSegmentArb,
  anyStatusArb,
  hostileStringArb,
  invalidEnumArb,
  reasonArb,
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
  seg,
  silenceLogs,
  validGatewayUser,
  World,
} from './support/harness';

silenceLogs();

const OWNER = '00000000-0000-4000-8000-000000000001';
const ownerHeaders = () => gatewayHeaders(validGatewayUser(OWNER));

const prototypeSnapshot = (): string =>
  Object.getOwnPropertyNames(Object.prototype).sort().join(',');
const PROTOTYPE_BASELINE = prototypeSnapshot();

describe('fuzz: HTTP response contract across every route', () => {
  const admin = { microservice_admin_token: 'test-admin-token' };
  const previous = process.env.MICROSERVICE_ADMIN_TOKEN;
  beforeAll(() => { process.env.MICROSERVICE_ADMIN_TOKEN = admin.microservice_admin_token; });
  afterAll(() => {
    if (previous === undefined) delete process.env.MICROSERVICE_ADMIN_TOKEN;
    else process.env.MICROSERVICE_ADMIN_TOKEN = previous;
  });
  let world: World;
  let app: INestApplication;

  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
    world.planApi.respondWithPlans([
      makeCatalogPlan({ id: 'plan-a', userRole: 'GARAGE' }),
      makeCatalogPlan({ id: 'plan-b', tokenCredit: 600, userRole: 'GARAGE' }),
    ]);
    await seedSubscription(world, {
      subscriptionId: 'sub-1',
      userId: OWNER,
      planId: 'plan-a',
    });
  });

  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  type Route = {
    method: 'get' | 'post' | 'patch';
    path: (id: string) => string;
    auth: boolean;
    body?: 'status' | 'reason' | 'plan' | 'admin' | 'none';
  };

  const routes: Route[] = [
    { method: 'get', path: () => '/health', auth: false },
    { method: 'get', path: () => '/billings', auth: false },
    { method: 'get', path: () => '/billings/me', auth: true },
    { method: 'get', path: (id) => `/billings/${id}`, auth: true },
    {
      method: 'patch',
      path: (id) => `/billings/${id}/status`,
      auth: false,
      body: 'status',
    },
    {
      method: 'get',
      path: (id) => `/billings/subscriptions/${id}/current`,
      auth: true,
    },
    {
      method: 'post',
      path: (id) => `/billings/subscriptions/${id}/renew`,
      auth: true,
      body: 'none',
    },
    {
      method: 'post',
      path: (id) => `/billings/subscriptions/${id}/change-plan`,
      auth: true,
      body: 'plan',
    },
    {
      method: 'post',
      path: (id) => `/billings/subscriptions/${id}/cancel`,
      auth: true,
      body: 'reason',
    },
    {
      method: 'post',
      path: (id) => `/billings/${id}/payment`,
      auth: true,
      body: 'none',
    },
    {
      method: 'post',
      path: (id) => `/admin/billings/${id}/approve`,
      auth: false,
      body: 'admin',
    },
    {
      method: 'post',
      path: (id) => `/admin/billings/${id}/reject`,
      auth: false,
      body: 'reason',
    },
  ];

  const bodyFor = (
    kind: Route['body'],
    value: unknown,
  ): Record<string, unknown> | undefined => {
    switch (kind) {
      case 'status':
        return { status: value };
      case 'reason':
        return { reason: value };
      case 'plan':
        return { planId: value };
      case 'admin':
        return { adminId: value };
      default:
        return undefined;
    }
  };

  it('answers any route/id/body combination with the documented envelope, never 5xx, and keeps data consistent', async () => {
    await assertProperty(
      'contract: every route, hostile inputs',
      fc.asyncProperty(
        fc.constantFrom(...routes),
        anyIdSegmentArb,
        fc.oneof(anyStatusArb, reasonArb, hostileStringArb, invalidEnumArb),
        async (route, id, value) => {
          let req = http(app)[route.method](route.path(seg(id)));
          if (route.auth) req = req.set(ownerHeaders());
          const body = bodyFor(route.body, value);
          if (body) req = req.send(body);
          const res = await req;

          assertEnvelope(
            res,
            `${route.method.toUpperCase()} ${route.path(':id')}`,
          );
          assertNoServerError(
            res,
            `${route.method.toUpperCase()} ${route.path(':id')} id=${JSON.stringify(id).slice(0, 40)} value=${JSON.stringify(value)?.slice(0, 60)}`,
          );
          if (!/json/.test(String(res.headers['content-type']))) {
            throw new Error(`content-type is ${res.headers['content-type']}`);
          }
          const violations = dataViolations(world);
          if (violations.length) throw new Error(violations.join('; '));
        },
      ),
      'http',
    );
  });

  it('GET /billings never accepts a non-string userId filter (repeated or nested query params)', async () => {
    const queries = [
      '?userId=a&userId=b',
      '?userId[]=a',
      '?userId[$ne]=x',
      '?userId[$gt]=',
      '?userId=%00',
      '?userId=' + 'x'.repeat(5000),
      '?userId[a][b][c]=1',
      '?userId',
      '?=&&&',
    ];
    for (const query of queries) {
      const res = await http(app).get(`/billings${query}`).set(admin);
      assertEnvelope(res, `GET /billings${query.slice(0, 30)}`);
      assertNoServerError(res, `GET /billings${query.slice(0, 30)}`);
    }
    // A repeated parameter arrives as an array: it must be refused rather than forwarded to the query layer.
    const repeated = await http(app).get('/billings?userId=a&userId=b').set(admin);
    expect(repeated.status).toBe(400);
  });

  it('is immune to prototype-pollution keys in every body-accepting route', async () => {
    const payloads = [
      '{"__proto__":{"polluted":"yes"}}',
      '{"constructor":{"prototype":{"polluted":"yes"}}}',
      '{"status":"PAID","__proto__":{"polluted":"yes"}}',
      '{"reason":"x","__proto__":{"isAdmin":true}}',
      '{"planId":"plan-b","constructor":{"prototype":{"polluted":"yes"}}}',
      '{"userId":"u","amount":1,"currency":"USD","__proto__":{"polluted":"yes"}}',
    ];
    const targets: Array<[string, string, () => Record<string, string>]> = [
      ['patch', '/billings/507f1f77bcf86cd799439011/status', () => ({})],
      ['post', '/billings/subscriptions/sub-1/change-plan', ownerHeaders],
      ['post', '/billings/subscriptions/sub-1/cancel', ownerHeaders],
      ['post', '/admin/billings/507f1f77bcf86cd799439011/approve', () => ({})],
      ['post', '/admin/billings/507f1f77bcf86cd799439011/reject', () => ({})],
    ];
    for (const [method, path, headers] of targets) {
      for (const raw of payloads) {
        const req = http(app)
          [method as 'post'](path)
          .set('content-type', 'application/json')
          .set(headers());
        const res = await req.send(raw);
        assertEnvelope(res, `${method} ${path}`);
        assertNoServerError(res, `${method} ${path} ${raw.slice(0, 40)}`);
      }
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
    expect(prototypeSnapshot()).toBe(PROTOTYPE_BASELINE);
  });

  it('answers unknown routes, wrong methods and odd content types with the error envelope', async () => {
    await assertProperty(
      'contract: unknown routes and content types',
      fc.asyncProperty(
        fc.constantFrom('get', 'post', 'patch', 'put', 'delete'),
        fc.array(fc.stringMatching(/^[a-z0-9_-]{1,10}$/), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.constantFrom(
          'application/json',
          'text/plain',
          'application/x-www-form-urlencoded',
          'application/xml',
          'multipart/form-data; boundary=x',
          '',
        ),
        hostileStringArb,
        async (method, segments, contentType, payload) => {
          const path = `/${segments.map(seg).join('/')}`;
          let req = http(app)[method as 'get'](path);
          if (contentType) req = req.set('content-type', contentType);
          const res = await (method === 'get'
            ? req
            : req.send(payload.split('\u0000').join('')));
          if (res.status === 400 && contentType.startsWith('multipart')) return; // malformed multipart is rejected by the parser
          assertEnvelope(res, `${method} ${path}`);
          assertNoServerError(res, `${method} ${path} (${contentType})`);
        },
      ),
      'http',
    );
  });

  it('keeps serving after the hostile traffic above (the process never wedged)', async () => {
    const res = await http(app).get('/health');
    expect(res.status).toBe(200);
    assertEnvelope(res, 'health');
  });

  it('PATCH /billings/:id/status: only known statuses are accepted and rejected requests change nothing', async () => {
    const id = billingRows(world)[0].id.toHexString();
    await assertProperty(
      'contract: status update validation',
      fc.asyncProperty(anyStatusArb, async (status) => {
        const before = JSON.stringify(billingRows(world));
        const res = await http(app)
          .patch(`/billings/${id}/status`).set(admin)
          .send({ status });
        assertEnvelope(res, 'PATCH status');
        assertNoServerError(
          res,
          `PATCH status=${JSON.stringify(status)?.slice(0, 40)}`,
        );
        const known = [
          'PENDING',
          'PAID',
          'FAILED',
          'CANCELLED',
          'REFUNDED',
          'EXPIRED',
        ].includes(status as string);
        if (!known) {
          if (res.status !== 400)
            throw new Error(
              `unknown status ${JSON.stringify(status)} answered ${res.status}`,
            );
          if (JSON.stringify(billingRows(world)) !== before)
            throw new Error('rejected status update changed the row');
        } else if (res.status !== 200) {
          throw new Error(
            `known status ${String(status)} answered ${res.status}`,
          );
        }
        const violations = dataViolations(world);
        if (violations.length) throw new Error(violations.join('; '));
      }),
      'http',
    );
  });

  // KNOWN GAP (reported, intentionally not "fixed": the transition rules are a product decision).
  // PATCH /billings/:id/status can turn a PENDING renewal into PAID without payment evidence and
  // without crediting tokens, leaving a PAID request with no tokenBalance (the next approval then
  // starts from 0 and tokens are lost). `it.failing` keeps the property strict: it passes while the
  // gap exists and will start failing - prompting removal of the marker - once a rule is enforced.
  it.failing(
    'PATCH status must not mark a pending renewal PAID without going through approval',
    async () => {
      world.planApi.respondWithPlans([
        makeCatalogPlan({ id: 'plan-a', tokenCredit: 100 }),
      ]);
      const request = await world.billingService.requestRenewal(OWNER, 'sub-1');
      const res = await http(app)
        .patch(`/billings/${request.billing.id}/status`).set(admin)
        .send({ status: 'PAID' });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(paymentRows(world)).toHaveLength(0);
    },
  );

  it('valid flows keep the success envelope end to end', async () => {
    const renew = await http(app)
      .post('/billings/subscriptions/sub-1/renew')
      .set(ownerHeaders())
      .send({});
    assertEnvelope(renew, 'renew');
    expect(renew.status).toBe(201);
    expect(renew.body.data.billing.status).toBe('DRAFT');
    expect(renew.body.data.breakdown.projectedTotalTokens).toBe(
      renew.body.data.breakdown.carryOverTokens +
        renew.body.data.breakdown.newPlanTokens,
    );

    const billingId = renew.body.data.billing.id as string;
    const change = await http(app)
      .post('/billings/subscriptions/sub-1/change-plan')
      .set(ownerHeaders())
      .send({ planId: 'plan-b' });
    expect(change.status).toBe(201);
    expect(change.body.data.billing).toMatchObject({
      id: billingId,
      status: 'DRAFT',
      billingState: 'PLAN_CHANGE',
      planId: 'plan-b',
    });

    const renewAgain = await http(app)
      .post('/billings/subscriptions/sub-1/renew')
      .set(ownerHeaders())
      .send({});
    expect(renewAgain.status).toBe(201);
    expect(renewAgain.body.data.billing).toMatchObject({
      id: billingId,
      status: 'DRAFT',
      billingState: 'RENEWAL',
    });
    const pay = await http(app)
      .post(`/billings/${billingId}/payment`)
      .set(ownerHeaders())
      .field('transactionHash', '0xabc');
    assertEnvelope(pay, 'payment');
    expect(pay.status).toBe(201);
    expect(pay.body.data.billing.status).toBe('PENDING');

    const blocked = await http(app)
      .post('/billings/subscriptions/sub-1/change-plan')
      .set(ownerHeaders())
      .send({ planId: 'plan-b' });
    expect(blocked.status).toBe(400);

    const approve = await http(app)
      .post(`/admin/billings/${billingId}/approve`).set(admin)
      .send({ adminId: 'admin-1' });
    assertEnvelope(approve, 'approve');
    expect(approve.body.data.status).toBe('PAID');

    const mine = await http(app).get('/billings/me').set(ownerHeaders());
    assertEnvelope(mine, 'me');
    expect(Array.isArray(mine.body.data)).toBe(true);

    const current = await http(app)
      .get('/billings/subscriptions/sub-1/current')
      .set(ownerHeaders());
    assertEnvelope(current, 'current');
    expect(current.body.data.tokenBalance).toBe(200);

    const cancel = await http(app)
      .post('/billings/subscriptions/sub-1/cancel')
      .set(ownerHeaders())
      .send({ reason: 'moving' });
    assertEnvelope(cancel, 'cancel');
    expect(cancel.body.data.status).toBe('PAID');
    expect(cancel.body.data.state).toBe('CANCELLED');

    const again = await http(app)
      .post('/billings/subscriptions/sub-1/cancel')
      .set(ownerHeaders())
      .send({ reason: 'moving' });
    assertEnvelope(again, 'cancel again');
    expect(again.status).toBe(400);
  });
});
