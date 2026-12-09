import './support/env';
import { HttpException } from '@nestjs/common';
import type { Request } from 'express';
import { MicroserviceTokenSdk } from '../../src/graphql/context/microservice-token-sdk';
import { RabbitMQService } from '../../src/utils/rabbitmq.service';
import { S3Service } from '../../src/utils/s3.service';
import {
  assertEnvelope,
  billingRows,
  createHttpApp,
  createWorld,
  DAY_MS,
  gatewayHeaders,
  makeApprovedEvent,
  http,
  makeCatalogPlan,
  paymentRows,
  seedSubscription,
  silenceLogs,
  validGatewayUser,
  World,
} from './support/harness';
import './support/fuzzConfig'; // sets the jest timeout

silenceLogs();

/**
 * One focused, fast, deterministic test per defect the fuzz suite uncovered.
 * The property tests elsewhere in test/fuzz keep hunting for the whole class;
 * these pin the exact counterexample so a regression names itself.
 * Each test says what used to happen.
 */

const OWNER = 'user-owner';
const SUB = 'sub-1';
const OID = '507f1f77bcf86cd799439011';

const PLAN_A = makeCatalogPlan({
  id: 'plan-a',
  tokenCredit: 100,
  userRole: 'GARAGE',
});
const PLAN_B = makeCatalogPlan({
  id: 'plan-b',
  tokenCredit: 600,
  userRole: 'GARAGE',
});

async function worldWithRequest(withPayment = true) {
  const world = createWorld({ yields: [0] });
  world.planApi.respondWithPlans([PLAN_A, PLAN_B]);
  await seedSubscription(world, {
    subscriptionId: SUB,
    userId: OWNER,
    planId: 'plan-a',
    tokensGranted: 50,
    tokenBalance: 50,
  });
  const request = await world.billingService.requestRenewal(OWNER, SUB);
  if (withPayment) {
    await world.paymentService.submitPayment(OWNER, {
      billingId: request.billing.id,
      transactionHash: '0xabc',
    });
  }
  return { world, id: request.billing.id };
}

const statusOf = async (promise: Promise<unknown>): Promise<number | 'ok'> => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    if (error instanceof HttpException) return error.getStatus();
    throw error;
  }
};

describe('regression: POST /billings input validation', () => {
  let world: World;
  let app: Awaited<ReturnType<typeof createHttpApp>>;
  beforeEach(async () => {
    world = createWorld();
    app = await createHttpApp(world);
  });
  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  // Before: POST /billings stored whatever it was sent (any userId, any
  // amount). The route is gone - billings come only from subscription.approved.
  it('POST /billings is gone: 404 and nothing stored', async () => {
    const res = await http(app)
      .post('/billings')
      .send({ userId: 'u', amount: 1, currency: 'USD' });
    assertEnvelope(res);
    expect(res.status).toBe(404);
    expect(billingRows(world)).toHaveLength(0);
  });

  // Before: 500 PayloadTooLargeError mapped to "Internal server error".
  it('answers an oversized body with 413 and the error envelope', async () => {
    const res = await http(app)
      .patch('/billings/507f1f77bcf86cd799439011/status')
      .send({ status: 'PAID', note: 'x'.repeat(2_000_000) });
    assertEnvelope(res);
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  // Before: 200 listing everything / array forwarded into the query layer.
  it('GET /billings refuses a repeated userId filter', async () => {
    const res = await http(app).get('/billings?userId=a&userId=b');
    expect(res.status).toBe(400);
  });

  it('requires the admin token before a billing status update', async () => {
    const previous = process.env.MICROSERVICE_ADMIN_TOKEN;
    process.env.MICROSERVICE_ADMIN_TOKEN = 'fuzz-admin-token';
    try {
      const id = '507f1f77bcf86cd799439011';
      const missing = await http(app).patch(`/billings/${id}/status`).send({ status: 'PAID' });
      expect(missing.status).toBe(401);

      const allowed = await http(app).patch(`/billings/${id}/status`)
        .set('microservice_admin_token', 'fuzz-admin-token')
        .send({ status: 'PAID' });
      expect(allowed.status).toBe(404);
    } finally {
      if (previous === undefined) delete process.env.MICROSERVICE_ADMIN_TOKEN;
      else process.env.MICROSERVICE_ADMIN_TOKEN = previous;
    }
  });

  // Before: any string (even "BANANA", "") was written to the billing.
  it.each(['BANANA', '', 'paid', null, 5, ['PAID']])(
    'PATCH status refuses %j',
    async (status) => {
      const { world: w, id } = await worldWithRequest(false);
      const a = await createHttpApp(w);
      try {
        const res = await http(a)
          .patch(`/billings/${id}/status`)
          .send({ status });
        expect(res.status).toBe(400);
        expect(
          billingRows(w).find((r) => r.id.toHexString() === id).status,
        ).toBe('DRAFT');
      } finally {
        await a.close();
        w.dispose();
      }
    },
  );
});

describe('regression: gateway identity header handling', () => {
  const sdk = new MicroserviceTokenSdk();
  const resolve = (user: Record<string, unknown>) =>
    sdk.resolveCurrentUser({
      headers: {
        'service-code': 'billing-fuzz',
        'user-context': JSON.stringify({ user }),
      },
      socket: {},
    } as unknown as Request);
  const verified = { otpVerify: true, profileVerify: true };

  // Before: TypeError (.toLowerCase / .trim is not a function) => HTTP 500.
  it.each([
    [{ uuid: 'u', ...verified, TokenStatus: 123 }],
    [{ uuid: 'u', ...verified, TokenStatus: {} }],
    [{ uuid: 'u', ...verified, role: [] }],
    [{ uuid: 'u', ...verified, role: 7 }],
  ])('does not throw a TypeError for %j', (user) => {
    expect(() => resolve(user)).not.toThrow(TypeError);
    // wrong-typed TokenStatus/role are ignored; the caller is still a verified user
    expect(resolve(user).id).toBe('u');
  });

  // Before: a truthy non-string uuid (number/object/array) was accepted as the caller id.
  it.each([[1], [{ $ne: '' }], [['a']], [' '], [true]])(
    'rejects uuid %j as unauthenticated',
    (uuid) => {
      expect(() => resolve({ uuid, ...verified })).toThrow(
        /Missing or invalid user context/,
      );
    },
  );
});

describe('regression: RabbitMQ consumer', () => {
  // Before: JSON.parse threw out of amqplib's consume callback, which tears the whole
  // connection down (and the unacked poison message came back after every restart).
  it('parks a malformed message in q.dead (then acks) instead of throwing', async () => {
    const service = new RabbitMQService();
    const acked: unknown[] = [];
    const sentTo: string[] = [];
    let onMessage!: (m: unknown) => void;
    (service as any).channel = {
      assertQueue: async () => undefined,
      bindQueue: async () => undefined,
      consume: async (_q: string, cb: typeof onMessage) => {
        onMessage = cb;
        return { consumerTag: 'tag' };
      },
      sendToQueue: (queue: string) => sentTo.push(queue),
      ack: (message: unknown) => acked.push(message),
      nack: () => undefined,
    };
    await service.subscribe('q', 'subscription.*', async () => undefined);
    const message = { content: Buffer.from('{not json') };
    expect(() => onMessage(message)).not.toThrow();
    expect(sentTo).toEqual(['q.dead']);
    expect(acked).toEqual([message]);
  });

  // Before: persisted a billing row with subscriptionId: 0 / amount: "abc" / missing dates.
  it.each([
    [{ subscriptionId: 0 }],
    [{ amount: 'abc' }],
    [{ amount: -5 }],
    [{ currency: undefined }],
    [{ startAt: undefined }],
    [{ expAt: 'garbage' }],
    [{ tokensGranted: -1 }],
    [{ userId: '' }],
  ])('refuses a subscription.approved event with %j', async (corruption) => {
    const world = createWorld();
    try {
      await world.consumer.onModuleInit();
      const event = { ...(await seedFreshEvent()), ...corruption };
      await expect(world.rabbit.deliver(event)).rejects.toBeInstanceOf(
        HttpException,
      );
      expect(billingRows(world)).toHaveLength(0);
    } finally {
      world.dispose();
    }
  });

  // Before: `null.eventType` TypeError while logging.
  it.each([[null], ['str'], [42], [[]]])(
    'rejects non-object payload %j with a controlled error',
    async (payload) => {
      const world = createWorld();
      try {
        await world.consumer.onModuleInit();
        await expect(world.rabbit.deliver(payload)).rejects.toBeInstanceOf(
          HttpException,
        );
      } finally {
        world.dispose();
      }
    },
  );
});

const seedFreshEvent = async () => {
  return makeApprovedEvent({
    subscriptionId: 'fresh-sub',
    userId: 'fresh-user',
  });
};

describe('regression: expiry job', () => {
  it('parks the Free balance during a paid upgrade and restores it on expiry', async () => {
    const world = createWorld();
    try {
      const owner = '00000000-0000-4000-8000-000000000009';
      world.planApi.respondWithPlans([
        makeCatalogPlan({ id: 'garage-free', tier: 'Free', price: 0, tokenCredit: 100, userRole: 'GARAGE' }),
        makeCatalogPlan({ id: 'garage-pro', tier: 'Pro', price: 20, tokenCredit: 300, userRole: 'GARAGE' }),
      ]);
      await seedSubscription(world, {
        subscriptionId: SUB,
        userId: owner,
        userRole: 'garage',
        planId: 'garage-free',
        tier: 'Free',
        amount: 0,
        tokensGranted: 25,
      });
      const upgrade = await world.billingService.requestPlanChange(owner, 'garage', SUB, 'garage-pro');
      expect(upgrade.breakdown).toMatchObject({ carryOverTokens: 0, projectedTotalTokens: 300 });
      await world.paymentService.submitPayment(owner, { billingId: upgrade.billing.id, transactionHash: 'upgrade-paid' });
      const approved = await world.billingService.approveRequest(upgrade.billing.id, 'admin');
      expect(approved.tokenBalance).toBe(300);

      const paid = world.billingCol.docs.get(approved.id);
      if (!paid) throw new Error('Expected the paid upgrade');
      paid.expAt = new Date(Date.now() - 1000);
      const job = world.billingService as unknown as { checkExpirations(): Promise<void> };
      await job.checkExpirations();
      await expect(world.billingService.getCurrentSubscription(owner, SUB))
        .resolves.toMatchObject({ tier: 'Free', status: 'FREE', tokenBalance: 25 });
    } finally {
      world.dispose();
    }
  });

  it.each([true, false])('uses the correct Free balance after paid expiry (open Free period: %s)', async (openFreePeriod) => {
    const world = createWorld();
    try {
      const owner = '00000000-0000-4000-8000-000000000008';
      world.planApi.respondWithPlans([
        makeCatalogPlan({ id: 'garage-free', tier: 'Free', price: 0, tokenCredit: 100, billingCycle: 'YEARLY', userRole: 'GARAGE' }),
      ]);
      const now = Date.now();
      await seedSubscription(world, {
        subscriptionId: SUB,
        userId: owner,
        userRole: 'garage',
        planId: 'garage-free',
        tier: 'Free',
        amount: 0,
        tokensGranted: 0,
        startAt: new Date(now - 65 * DAY_MS).toISOString(),
        expAt: new Date(now + (openFreePeriod ? 30 : -2) * DAY_MS).toISOString(),
      });
      await seedSubscription(world, {
        subscriptionId: SUB,
        userId: owner,
        userRole: 'garage',
        planId: 'garage-pro',
        tier: 'Pro',
        startAt: new Date(now - DAY_MS).toISOString(),
        expAt: new Date(now - 1000).toISOString(),
      });
      const job = world.billingService as unknown as { checkExpirations(): Promise<void> };
      world.rabbit.failPublish = openFreePeriod;
      await job.checkExpirations();
      world.rabbit.failPublish = false;
      await job.checkExpirations();
      await job.checkExpirations();

      await expect(world.billingService.getCurrentSubscription(owner, SUB)).resolves.toMatchObject({
        planId: 'garage-free',
        tier: 'Free',
        status: 'FREE',
        state: 'ACTIVE',
        tokenBalance: openFreePeriod ? 0 : 100,
      });
      const events = world.rabbit.byKey('billing.subscription_expired');
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({
        freePlan: { planId: 'garage-free', tokenBalance: openFreePeriod ? 0 : 100 },
      });
      expect(billingRows(world)).toHaveLength(3);
    } finally {
      world.dispose();
    }
  });

  // Before: renew+approve leaves the old PAID row behind; after the current row expired, the next
  // tick expired the old row too and published a SECOND subscription_expired for the same subscription.
  it('publishes one expiry per subscription even though a superseded PAID row is left behind', async () => {
    const { world, id } = await worldWithRequest();
    try {
      await world.billingService.approveRequest(id, 'admin');
      for (const doc of world.billingCol.docs.values())
        doc.expAt = new Date(Date.now() - DAY_MS);
      const job = world.billingService as unknown as {
        checkExpirations(): Promise<void>;
      };
      await job.checkExpirations();
      await job.checkExpirations();
      await job.checkExpirations();
      expect(world.rabbit.byKey('billing.subscription_expired')).toHaveLength(
        1,
      );
    } finally {
      world.dispose();
    }
  });

  // Before: setInterval ticks could overlap and both expire/publish the same subscription.
  it('overlapping runs do not double-publish', async () => {
    const world = createWorld({ yields: [2] });
    try {
      await seedSubscription(world, { subscriptionId: SUB, userId: OWNER });
      for (const doc of world.billingCol.docs.values())
        doc.expAt = new Date(Date.now() - 1000);
      const job = world.billingService as unknown as {
        checkExpirations(): Promise<void>;
      };
      await Promise.all([
        job.checkExpirations(),
        job.checkExpirations(),
        job.checkExpirations(),
      ]);
      expect(world.rabbit.byKey('billing.subscription_expired')).toHaveLength(
        1,
      );
    } finally {
      world.dispose();
    }
  });
});

describe('regression: plan service lookup', () => {
  // Before: TypeError "Cannot read properties of null (reading 'data')" => HTTP 500.
  it.each([
    [null],
    [{ plans: {} }],
    [{ plans: 'x' }],
    [{ data: null }],
    [{ plans: [null, 1] }],
  ])('survives catalog body %j', async (body) => {
    const world = createWorld();
    try {
      world.planApi.next = { status: 200, body };
      expect(await statusOf(world.planService.getPlan('p1'))).toBe(404);
    } finally {
      world.dispose();
    }
  });

  // Before: price -5 / NaN / negative token credit flowed straight into the billing request.
  it.each([[{ price: -5 }], [{ price: 'abc' }], [{ tokenCredit: -10 }]])(
    'refuses plan %j with 503',
    async (bad) => {
      const world = createWorld();
      try {
        world.planApi.respondWithPlans([
          makeCatalogPlan({ id: 'p1', ...(bad as Record<string, unknown>) }),
        ]);
        expect(await statusOf(world.planService.getPlan('p1'))).toBe(503);
      } finally {
        world.dispose();
      }
    },
  );

  // Before: a stalled plan service left the request pending forever.
  it('times out a stalled plan service with 503', async () => {
    jest.useFakeTimers();
    const world = createWorld();
    try {
      world.planApi.next = 'hang';
      const pending = statusOf(world.planService.getPlan('p1'));
      await jest.advanceTimersByTimeAsync(60_000);
      expect(await pending).toBe(503);
      expect(world.planApi.signals[0]).toBeDefined();
    } finally {
      jest.useRealTimers();
      world.dispose();
    }
  });

  // Before: TypeError on a non-string currency.
  it('ignores a non-string currency instead of crashing', async () => {
    const world = createWorld();
    try {
      world.planApi.respondWithPlans([
        makeCatalogPlan({ id: 'p1', currency: 7 as unknown as string }),
      ]);
      const plan = await world.planService.getPlan('p1');
      expect(plan.currency).toBeUndefined();
    } finally {
      world.dispose();
    }
  });
});

describe('regression: cache', () => {
  // Before: approval with an UPPERCASE ObjectId evicted "billing:<UPPER>" while the entry lived under
  // "billing:<lower>", so the client kept reading PENDING for up to 60 s.
  it('evicts the cached billing when the write used another hex case', async () => {
    const { world, id } = await worldWithRequest();
    try {
      expect((await world.billingService.findById(OWNER, id)).status).toBe(
        'PENDING',
      );
      await world.billingService.approveRequest(id.toUpperCase(), 'admin');
      expect((await world.billingService.findById(OWNER, id)).status).toBe(
        'PAID',
      );
    } finally {
      world.dispose();
    }
  });

  // Before: 500 SyntaxError / 403 for owner when the cached value was not a billing.
  it.each([[' '], ['{bad'], ['[]'], ['123'], ['{"userId":5}']])(
    'treats cache content %j as a miss',
    async (raw) => {
      const { world, id } = await worldWithRequest(false);
      try {
        world.redis.plant(`billing:${id}`, raw);
        expect((await world.billingService.findById(OWNER, id)).id).toBe(id);
      } finally {
        world.dispose();
      }
    },
  );

  // Before: Redis.del threw AFTER the database commit: client saw 500, the approval event was never published.
  it('approval still publishes its event when Redis is down', async () => {
    const { world, id } = await worldWithRequest();
    try {
      world.redis.mode = 'down';
      await world.billingService.approveRequest(id, 'admin');
      expect(world.rabbit.byKey('billing.subscription_renewed')).toHaveLength(
        1,
      );
      expect(
        billingRows(world).find((r) => r.id.toHexString() === id).status,
      ).toBe('PAID');
    } finally {
      world.dispose();
    }
  });
});

describe('regression: concurrency', () => {
  // Before: all callers passed the "still pending" check before any wrote => every one approved.
  it('three concurrent approvals credit the tokens once', async () => {
    const { world, id } = await worldWithRequest();
    try {
      const results = await Promise.all(
        [1, 2, 3].map(() =>
          statusOf(world.billingService.approveRequest(id, 'admin')),
        ),
      );
      expect(results.filter((r) => r === 'ok')).toHaveLength(1);
      expect(
        billingRows(world).find((r) => r.id.toHexString() === id).tokenBalance,
      ).toBe(150);
      expect(world.rabbit.byKey('billing.subscription_renewed')).toHaveLength(
        1,
      );
    } finally {
      world.dispose();
    }
  });

  // Before: two pending requests for one subscription.
  it('double-tapped renew reuses one draft', async () => {
    const world = createWorld({ yields: [0] });
    try {
      world.planApi.respondWithPlans([PLAN_A]);
      await seedSubscription(world, {
        subscriptionId: SUB,
        userId: OWNER,
        planId: 'plan-a',
      });
      const results = await Promise.all(
        [1, 2].map(() =>
          statusOf(world.billingService.requestRenewal(OWNER, SUB)),
        ),
      );
      expect(results.sort()).toEqual(['ok', 'ok']);
      expect(
        billingRows(world).filter((r) => r.status === 'DRAFT'),
      ).toHaveLength(1);
    } finally {
      world.dispose();
    }
  });

  // Duplicate cancellation schedules the end of the period once.
  it('double-tapped cancel cancels once', async () => {
    const world = createWorld({ yields: [0] });
    try {
      await seedSubscription(world, { subscriptionId: SUB, userId: OWNER });
      const results = await Promise.all(
        [1, 2].map(() =>
          statusOf(world.billingService.cancelSubscription(OWNER, SUB, 'bye')),
        ),
      );
      expect(results.sort()).toEqual([400, 'ok']);
      expect(world.rabbit.byKey('billing.subscription_expired')).toHaveLength(
        0,
      );
    } finally {
      world.dispose();
    }
  });

  // Before: N concurrent deliveries of one event each passed the duplicate look-up.
  it('a redelivered subscription.approved processed concurrently creates one row', async () => {
    const world = createWorld({ yields: [0] });
    try {
      const event = makeApprovedEvent({
        subscriptionId: 'dup-sub',
      });
      await Promise.all(
        [1, 2, 3].map(() => world.billingService.recordFromApproval(event)),
      );
      expect(billingRows(world)).toHaveLength(1);
    } finally {
      world.dispose();
    }
  });
});

describe('regression: admin / reject / payment inputs', () => {
  let ctx: { world: World; id: string };
  let app: Awaited<ReturnType<typeof createHttpApp>>;
  beforeEach(async () => {
    ctx = await worldWithRequest();
    app = await createHttpApp(ctx.world);
  });
  afterEach(async () => {
    await app.close();
    ctx.world.dispose();
  });

  // Before: 200, rejectionReason undefined and a push saying "was rejected: undefined".
  it.each([
    [{}],
    [{ reason: '' }],
    [{ reason: '  ' }],
    [{ reason: 5 }],
    [{ reason: { $ne: 1 } }],
  ])('reject needs a text reason: %j', async (body) => {
    const res = await http(app)
      .post(`/admin/billings/${ctx.id}/reject`)
      .send(body);
    expect(res.status).toBe(400);
    expect(
      billingRows(ctx.world).find((r) => r.id.toHexString() === ctx.id).status,
    ).toBe('PENDING');
    expect(ctx.world.oneSignal.calls).toHaveLength(0);
  });

  // Before: approvedBy was published as a number/object.
  it.each([[1], [{ id: 1 }], [['a']], [''], ['  ']])(
    'approve refuses adminId %j',
    async (adminId) => {
      const res = await http(app)
        .post(`/admin/billings/${ctx.id}/approve`)
        .send({ adminId });
      expect(res.status).toBe(400);
      expect(
        ctx.world.rabbit.byKey('billing.subscription_renewed'),
      ).toHaveLength(0);
    },
  );

  it('keeps tokens usable until the scheduled cancellation takes effect', async () => {
    const owner = '00000000-0000-4000-8000-000000000001';
    const subscriptionId = 'scheduled-cancellation';
    await seedSubscription(ctx.world, {
      subscriptionId,
      userId: owner,
      tokensGranted: 50,
      tokenBalance: 50,
    });
    const res = await http(app)
      .post(`/billings/subscriptions/${subscriptionId}/cancel`)
      .set(gatewayHeaders(validGatewayUser(owner)))
      .send({ reason: 'Too expensive' });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      status: 'PAID',
      state: 'CANCELLED',
      cancellationReason: 'Too expensive',
    });
    const current = await ctx.world.billingService.getCurrentSubscription(owner, subscriptionId);
    expect(current).toMatchObject({ status: 'PAID', state: 'CANCELLED' });
    const billing = await ctx.world.internalBillingService.verify(owner, 'GARAGE');
    expect(billing).toMatchObject({ canUse: true, tokenBalance: 50 });
    await expect(ctx.world.internalBillingService.consumeToken(owner, 'job-before-expiry', 'GARAGE'))
      .resolves.toMatchObject({ tokenBalance: 49 });
    expect(ctx.world.rabbit.byKey('billing.subscription_expired')).toHaveLength(0);

    const saved = [...ctx.world.billingCol.docs.values()]
      .find((row) => row.subscriptionId === subscriptionId && row.status === 'PAID');
    if (!saved) throw new Error('Expected the paid subscription billing');
    saved.expAt = new Date(Date.now() - 1000);
    const job = ctx.world.billingService as unknown as { checkExpirations(): Promise<void> };
    await job.checkExpirations();

    await expect(ctx.world.internalBillingService.verify(owner, 'GARAGE'))
      .resolves.toMatchObject({ canUse: false, expired: true });
    await expect(ctx.world.internalBillingService.consumeToken(owner, 'job-after-expiry', 'GARAGE'))
      .rejects.toThrow('Plan has expired');
    await expect(ctx.world.billingService.getCurrentSubscription(owner, subscriptionId))
      .resolves.toMatchObject({ status: 'EXPIRED', state: 'CANCELLED' });
    expect(ctx.world.rabbit.byKey('billing.subscription_expired')).toHaveLength(1);
  });

  it('cancel needs a text reason', async () => {
    const res = await http(app)
      .post(`/billings/subscriptions/${SUB}/cancel`)
      .set(gatewayHeaders(validGatewayUser(OWNER)))
      .send({});
    expect(res.status).toBe(400);
    expect(paymentRows(ctx.world).length).toBe(1);
  });

  // Before: the whole client-chosen extension (thousands of characters) went into the S3 key.
  it('S3 receipt keys only keep a short alphanumeric extension', () => {
    const s3 = new S3Service() as unknown as {
      buildReceiptKey(name: string): string;
    };
    expect(s3.buildReceiptKey('scan.PNG')).toMatch(/\.png$/);
    expect(s3.buildReceiptKey(`x.${'e'.repeat(5000)}`)).not.toContain('.eee');
    expect(s3.buildReceiptKey('../../etc/passwd')).toMatch(
      /^billing-receipts\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}$/,
    );
  });
});

describe('regression: unrouted path from the brief', () => {
  // The task brief lists "GET /billings/:billingId/payment"; the service only has POST. Keep it a clean 404.
  it('GET /billings/:id/payment is a 404 envelope', async () => {
    const world = createWorld();
    const app = await createHttpApp(world);
    try {
      const res = await http(app)
        .get(`/billings/${OID}/payment`)
        .set(gatewayHeaders(validGatewayUser(OWNER)));
      assertEnvelope(res);
      expect(res.status).toBe(404);
    } finally {
      await app.close();
      world.dispose();
    }
  });
});

describe('regression: change plan input', () => {
  let world: World;
  let app: Awaited<ReturnType<typeof createHttpApp>>;
  beforeEach(async () => {
    world = createWorld({ yields: [0] });
    // The current plan can also be found by its key or slug.
    world.planApi.respondWithPlans([
      { ...PLAN_A, key: 'garage-standard', slug: 'standard' },
      PLAN_B,
    ]);
    await seedSubscription(world, {
      subscriptionId: SUB,
      userId: OWNER,
      planId: 'plan-a',
      tokensGranted: 50,
      tokenBalance: 50,
    });
    app = await createHttpApp(world);
  });
  afterEach(async () => {
    await app.close();
    world.dispose();
  });

  const changePlan = (body: Record<string, unknown>) =>
    http(app)
      .post(`/billings/subscriptions/${SUB}/change-plan`)
      .set(gatewayHeaders(validGatewayUser(OWNER)))
      .send(body);
  const draftRequests = () =>
    billingRows(world).filter((row) => row.status === 'DRAFT');

  // Before: 500 - planId.trim is not a function.
  it.each([[123], [{ $ne: null }], [null], [['plan-b']], [''], ['  ']])(
    'planId %j answers 400 and creates nothing',
    async (planId) => {
      const res = await changePlan({ planId });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('planId must be a non-empty string');
      expect(draftRequests()).toHaveLength(0);
    },
  );

  // Before: the current plan's key / slug created a "plan change" to the same
  // plan, which the user would pay for again.
  it.each([['plan-a'], ['garage-standard'], ['standard']])(
    'the current plan asked for as %j is refused',
    async (planId) => {
      const res = await changePlan({ planId });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Subscription is already on this plan');
      expect(draftRequests()).toHaveLength(0);
    },
  );

  it('another plan is still accepted', async () => {
    const res = await changePlan({ planId: 'plan-b' });

    expect(res.status).toBe(201);
    expect(draftRequests()).toHaveLength(1);
  });
});
