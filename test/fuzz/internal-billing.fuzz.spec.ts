import './support/env';
import { INestApplication } from '@nestjs/common';
import fc from 'fast-check';
import { InternalBillingService } from '../../src/service/internalBilling';
import { RabbitMQService } from '../../src/utils/rabbitmqUtils';
import { RedisService } from '../../src/utils/redisUtils';
import { yieldScheduleArb } from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  assertEnvelope,
  billingRows,
  createHttpApp,
  createWorld,
  DAY_MS,
  http,
  makeCatalogPlan,
  seedSubscription,
  silenceLogs,
  sosKeyHeaders,
  World,
} from './support/harness';

silenceLogs();

/**
 * The SOS service's internal routes: verify a customer's billing before a job,
 * then cut exactly one token after it. Behind ServiceKeyMiddleware
 * (X-Service-Key = SOS_SERVICE_KEY), reached server to server only.
 */

const USER = '11cf5fc5-20dc-44c8-a346-6dd3b323dd66';
const OTHER = '22cf5fc5-20dc-44c8-a346-6dd3b323dd66';

const verify = (
  app: INestApplication,
  userId: string,
  headers = sosKeyHeaders(),
) => http(app).get('/internal/billings/verify').query({ userId }).set(headers);

const consume = (
  app: INestApplication,
  body: Record<string, unknown>,
  headers = sosKeyHeaders(),
) =>
  http(app).post('/internal/billings/tokens/consume').set(headers).send(body);

const balanceOf = (world: World): number =>
  billingRows(world).find((row) => row.status === 'PAID')?.tokenBalance;

describe('internal billing routes for the SOS service', () => {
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

  describe('X-Service-Key', () => {
    it.each([
      ['missing', {}],
      ['wrong', { 'X-Service-Key': 'not-the-key' }],
    ])(
      'refuses a %s key with 401 on both routes and cuts nothing',
      async (_, headers) => {
        await seedSubscription(world, { userId: USER, tokensGranted: 5 });

        const verified = await verify(app, USER, headers);
        const consumed = await consume(
          app,
          { userId: USER, requestId: 'job-1' },
          headers,
        );

        for (const res of [verified, consumed]) {
          expect(res.status).toBe(401);
          expect(res.body).toMatchObject({
            status: 'error',
            code: 'UNAUTHORIZED',
            data: null,
          });
        }
        expect(balanceOf(world)).toBe(5);
      },
    );

    it('refuses everyone when SOS_SERVICE_KEY is not set', async () => {
      const saved = process.env.SOS_SERVICE_KEY;
      process.env.SOS_SERVICE_KEY = '';
      try {
        const res = await verify(app, USER);
        expect(res.status).toBe(401);
        expect(res.body.message).toBe('Service access is not configured');
      } finally {
        process.env.SOS_SERVICE_KEY = saved;
      }
    });
  });

  describe('GET /internal/billings/verify', () => {
    it('an active plan with tokens can be used; the plan role comes back uppercased', async () => {
      await seedSubscription(world, {
        userId: USER,
        planId: 'plan_pro',
        tier: 'Pro',
        tokensGranted: 12,
      });
      world.planApi.respondWithPlans([
        makeCatalogPlan({ id: 'plan_pro', userRole: 'garage' }),
      ]);

      const res = await verify(app, USER);

      expect(res.status).toBe(200);
      assertEnvelope({ status: res.status, body: res.body });
      expect(res.body).toMatchObject({
        status: 'success',
        code: 'BILLING_VERIFY_SUCCESS',
      });
      expect(res.body.data).toEqual({
        userId: USER,
        billingId: expect.any(String),
        planId: 'plan_pro',
        tier: 'Pro',
        userRole: 'GARAGE',
        tokenBalance: 12,
        expired: false,
        canUse: true,
      });
    });

    it('no paid billing: 200 with canUse false and null plan fields', async () => {
      const res = await verify(app, USER);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        userId: USER,
        billingId: null,
        planId: null,
        tier: null,
        userRole: null,
        tokenBalance: 0,
        expired: false,
        canUse: false,
      });
    });

    it('plan missing from the catalog: userRole null, verify still succeeds', async () => {
      await seedSubscription(world, {
        userId: USER,
        planId: 'plan_gone',
        tokensGranted: 3,
      });
      world.planApi.respondWithPlans([]);

      const res = await verify(app, USER);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        planId: 'plan_gone',
        userRole: null,
        canUse: true,
      });
    });

    it('plan catalog unreachable: userRole null, verify still succeeds', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });
      world.planApi.next = 'network-error';

      const res = await verify(app, USER);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ userRole: null, canUse: true });
    });

    it('plan without a role in the catalog: userRole null', async () => {
      await seedSubscription(world, {
        userId: USER,
        planId: 'plan_pro',
        tokensGranted: 3,
      });
      world.planApi.respondWithPlans([makeCatalogPlan({ id: 'plan_pro' })]);

      const res = await verify(app, USER);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ userRole: null, canUse: true });
    });

    it('X-User-Role header wins, is uppercased, and skips the catalog entirely', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      const res = await verify(app, USER, {
        ...sosKeyHeaders(),
        'X-User-Role': ' garage ',
      });

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ userRole: 'GARAGE', canUse: true });
      expect(world.planApi.requests).toHaveLength(0);
    });

    it('X-User-Role is echoed even when the user has no billing', async () => {
      const res = await verify(app, USER, {
        ...sosKeyHeaders(),
        'X-User-Role': 'GARAGE',
      });

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        billingId: null,
        userRole: 'GARAGE',
        canUse: false,
      });
    });

    it('a blank X-User-Role falls back to the plan catalog', async () => {
      await seedSubscription(world, {
        userId: USER,
        planId: 'plan_pro',
        tokensGranted: 3,
      });
      world.planApi.respondWithPlans([
        makeCatalogPlan({ id: 'plan_pro', userRole: 'GARAGE' }),
      ]);

      const res = await verify(app, USER, {
        ...sosKeyHeaders(),
        'X-User-Role': '   ',
      });

      expect(res.body.data).toMatchObject({ userRole: 'GARAGE' });
    });

    it.each([
      ['has forbidden characters', 'GAR AGE;rm'],
      ['is longer than 64 characters', 'A'.repeat(65)],
      ['starts with a non-letter', '-GARAGE'],
    ])('an X-User-Role that %s is refused with 400', async (_, role) => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      const res = await verify(app, USER, {
        ...sosKeyHeaders(),
        'X-User-Role': role,
      });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe(
        'X-User-Role must be 1-64 characters: a letter then A-Z a-z 0-9 _ -',
      );
    });

    it('without the header the catalog role is cached: one fetch for repeated verifies', async () => {
      await seedSubscription(world, {
        userId: USER,
        planId: 'plan_pro',
        tokensGranted: 3,
      });
      world.planApi.respondWithPlans([
        makeCatalogPlan({ id: 'plan_pro', userRole: 'GARAGE' }),
      ]);

      const first = await verify(app, USER);
      const second = await verify(app, USER);

      expect(first.body.data).toMatchObject({ userRole: 'GARAGE' });
      expect(second.body.data).toMatchObject({ userRole: 'GARAGE' });
      expect(world.planApi.requests).toHaveLength(1);
    });

    it('Redis down: the role still resolves from the catalog, uncached', async () => {
      await seedSubscription(world, {
        userId: USER,
        planId: 'plan_pro',
        tokensGranted: 3,
      });
      world.planApi.respondWithPlans([
        makeCatalogPlan({ id: 'plan_pro', userRole: 'GARAGE' }),
      ]);
      world.redis.mode = 'down';

      const res = await verify(app, USER);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ userRole: 'GARAGE', canUse: true });
    });

    it('a failed catalog lookup is cached too: no per-request fetch during an outage', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });
      world.planApi.next = 'network-error';

      const first = await verify(app, USER);
      const second = await verify(app, USER);

      expect(first.body.data).toMatchObject({ userRole: null, canUse: true });
      expect(second.body.data).toMatchObject({ userRole: null, canUse: true });
      expect(world.planApi.requests).toHaveLength(1);
    });

    it('another user has a plan: this user still has none', async () => {
      await seedSubscription(world, { userId: OTHER, tokensGranted: 5 });

      const res = await verify(app, USER);

      expect(res.body.data).toMatchObject({ billingId: null, canUse: false });
    });

    it('0 tokens left: canUse false', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 0 });

      const res = await verify(app, USER);

      expect(res.body.data).toMatchObject({
        tokenBalance: 0,
        expired: false,
        canUse: false,
      });
    });

    it('past expAt (before the expiry checker ran): expired, canUse false', async () => {
      await seedSubscription(world, {
        userId: USER,
        tokensGranted: 5,
        startAt: new Date(Date.now() - 40 * DAY_MS).toISOString(),
        expAt: new Date(Date.now() - DAY_MS).toISOString(),
      });

      const res = await verify(app, USER);

      expect(res.body.data).toMatchObject({
        tokenBalance: 5,
        expired: true,
        canUse: false,
      });
    });

    it('an EXPIRED snapshot: expired, canUse false', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 5 });
      for (const row of world.billingCol.docs.values()) {
        row.status = 'EXPIRED';
      }

      const res = await verify(app, USER);

      expect(res.body.data).toMatchObject({ expired: true, canUse: false });
    });

    it.each([
      ['missing', undefined],
      ['not a uuid', 'user-1'],
      ['an operator injection', '{"$ne":null}'],
    ])('a %s userId is refused with 400', async (_, userId) => {
      const res = await http(app)
        .get('/internal/billings/verify')
        .query(userId === undefined ? {} : { userId })
        .set(sosKeyHeaders());

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('userId must be a valid uuid');
    });

    it('verify cuts nothing', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      await verify(app, USER);
      await verify(app, USER);

      expect(balanceOf(world)).toBe(3);
      expect(world.tokenUsageCol.docs.size).toBe(0);
    });
  });

  describe('POST /internal/billings/tokens/consume', () => {
    it('cuts exactly 1 token, records it and publishes the new balance', async () => {
      await seedSubscription(world, {
        userId: USER,
        subscriptionId: 'sub-9',
        tokensGranted: 12,
      });

      const res = await consume(app, { userId: USER, requestId: 'sos-job-1' });

      expect(res.status).toBe(200);
      assertEnvelope({ status: res.status, body: res.body });
      expect(res.body).toMatchObject({
        status: 'success',
        code: 'TOKEN_CONSUME_SUCCESS',
      });
      expect(res.body.data).toEqual({
        userId: USER,
        billingId: expect.any(String),
        requestId: 'sos-job-1',
        consumed: 1,
        tokenBalance: 11,
        consumedAt: expect.any(String),
        alreadyProcessed: false,
      });
      expect(balanceOf(world)).toBe(11);

      const [usage] = [...world.tokenUsageCol.docs.values()];
      expect(usage).toMatchObject({
        requestId: 'sos-job-1',
        userId: USER,
        status: 'DONE',
        balanceBefore: 12,
        balanceAfter: 11,
      });

      const event = world.rabbit.published.find(
        (p) => p.routingKey === 'billing.tokens_consumed',
      );
      expect(event?.payload).toMatchObject({
        eventType: 'billing.tokens_consumed',
        userId: USER,
        subscriptionId: 'sub-9',
        requestId: 'sos-job-1',
        consumed: 1,
        tokenBalance: 11,
      });
    });

    it('an amount in the body is ignored: still exactly 1', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 10 });

      const res = await consume(app, {
        userId: USER,
        requestId: 'job-amount',
        amount: 5,
      });

      expect(res.body.data.tokenBalance).toBe(9);
      expect(balanceOf(world)).toBe(9);
    });

    it('the same requestId again replays the first result and never cuts twice', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 5 });

      const first = await consume(app, {
        userId: USER,
        requestId: 'job-retry',
      });
      const second = await consume(app, {
        userId: USER,
        requestId: 'job-retry',
      });

      expect(first.body.data).toMatchObject({
        tokenBalance: 4,
        alreadyProcessed: false,
      });
      expect(second.status).toBe(200);
      expect(second.body.data).toMatchObject({
        tokenBalance: 4,
        alreadyProcessed: true,
        consumedAt: first.body.data.consumedAt,
      });
      expect(balanceOf(world)).toBe(4);
      expect(world.tokenUsageCol.docs.size).toBe(1);
    });

    it('a new requestId cuts again', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 5 });

      await consume(app, { userId: USER, requestId: 'job-a' });
      const res = await consume(app, { userId: USER, requestId: 'job-b' });

      expect(res.body.data.tokenBalance).toBe(3);
    });

    it('a requestId already used for another user is refused with 409', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 5 });
      await seedSubscription(world, {
        userId: OTHER,
        subscriptionId: 'sub-other',
        tokensGranted: 5,
      });

      await consume(app, { userId: USER, requestId: 'job-shared' });
      const res = await consume(app, {
        userId: OTHER,
        requestId: 'job-shared',
      });

      expect(res.status).toBe(409);
      expect(res.body.message).toBe(
        'requestId was already used for another user',
      );
    });

    it('the last token goes to 0, then the next cut is 409', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 1 });

      const last = await consume(app, { userId: USER, requestId: 'job-last' });
      const none = await consume(app, { userId: USER, requestId: 'job-none' });

      expect(last.body.data.tokenBalance).toBe(0);
      expect(none.status).toBe(409);
      expect(none.body).toMatchObject({
        status: 'error',
        code: 'CONFLICT',
        message: 'No tokens left',
      });
      expect(balanceOf(world)).toBe(0);
    });

    it('no paid billing: 404, nothing recorded', async () => {
      const res = await consume(app, { userId: USER, requestId: 'job-x' });

      expect(res.status).toBe(404);
      expect(res.body.message).toBe('No active billing for this user');
      expect(world.tokenUsageCol.docs.size).toBe(0);
    });

    it('an expired plan: 403, nothing cut', async () => {
      await seedSubscription(world, {
        userId: USER,
        tokensGranted: 5,
        startAt: new Date(Date.now() - 40 * DAY_MS).toISOString(),
        expAt: new Date(Date.now() - DAY_MS).toISOString(),
      });

      const res = await consume(app, { userId: USER, requestId: 'job-exp' });

      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Plan has expired');
      expect(balanceOf(world)).toBe(5);
    });

    it.each([
      ['no userId', { requestId: 'job-1' }, 'userId must be a valid uuid'],
      [
        'a non-uuid userId',
        { userId: 'user-1', requestId: 'job-1' },
        'userId must be a valid uuid',
      ],
      [
        'an object userId',
        { userId: { $ne: null }, requestId: 'job-1' },
        'userId must be a valid uuid',
      ],
      ['no requestId', { userId: USER }, 'requestId is required'],
      [
        'an unsafe requestId',
        { userId: USER, requestId: 'job 1; drop' },
        'requestId must be 1-128 characters of A-Z a-z 0-9 _ . : -',
      ],
      [
        'a too long requestId',
        { userId: USER, requestId: 'x'.repeat(129) },
        'requestId must be 1-128 characters of A-Z a-z 0-9 _ . : -',
      ],
    ])('%s is refused with 400 and cuts nothing', async (_, body, message) => {
      await seedSubscription(world, { userId: USER, tokensGranted: 5 });

      const res = await consume(app, body);

      expect(res.status).toBe(400);
      expect(res.body.message).toBe(message);
      expect(balanceOf(world)).toBe(5);
    });

    it('a broker failure after the cut still answers 200', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 5 });
      world.rabbit.failPublish = true;

      const res = await consume(app, { userId: USER, requestId: 'job-broker' });

      expect(res.status).toBe(200);
      expect(res.body.data.tokenBalance).toBe(4);
    });
  });

  describe('concurrency', () => {
    it('concurrent cuts never take more tokens than there are, and never go below 0', async () => {
      await assertProperty(
        'concurrent consume',
        fc.asyncProperty(
          fc.integer({ min: 0, max: 4 }),
          fc.integer({ min: 1, max: 8 }),
          yieldScheduleArb,
          async (tokens, callers, yields) => {
            const local = createWorld({ yields });
            try {
              await seedSubscription(local, {
                userId: USER,
                tokensGranted: tokens,
              });

              const results = await Promise.allSettled(
                Array.from({ length: callers }, (_, i) =>
                  local.internalBillingService.consumeToken(USER, `job-${i}`),
                ),
              );

              const succeeded = results.filter(
                (r) => r.status === 'fulfilled',
              ).length;
              const balance = billingRows(local).find(
                (r) => r.status === 'PAID',
              )?.tokenBalance;

              expect(succeeded).toBe(Math.min(tokens, callers));
              expect(balance).toBe(tokens - succeeded);
              expect(balance).toBeGreaterThanOrEqual(0);
              const done = [...local.tokenUsageCol.docs.values()].filter(
                (u) => u.status === 'DONE',
              );
              expect(done).toHaveLength(succeeded);
            } finally {
              local.dispose();
            }
          },
        ),
        'service',
      );
    });

    it('the same requestId sent concurrently cuts once', async () => {
      await assertProperty(
        'concurrent same requestId',
        fc.asyncProperty(
          fc.integer({ min: 2, max: 6 }),
          yieldScheduleArb,
          async (callers, yields) => {
            const local = createWorld({ yields });
            try {
              await seedSubscription(local, {
                userId: USER,
                tokensGranted: 10,
              });

              const results = await Promise.allSettled(
                Array.from({ length: callers }, () =>
                  local.internalBillingService.consumeToken(USER, 'job-same'),
                ),
              );

              expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
              const balance = billingRows(local).find(
                (r) => r.status === 'PAID',
              )?.tokenBalance;
              expect(balance).toBe(9);
              expect(local.tokenUsageCol.docs.size).toBe(1);
            } finally {
              local.dispose();
            }
          },
        ),
        'service',
      );
    });

    // Two replicas share one database but not the in-process lock: only the
    // atomic update and the unique requestId index stand between them.
    it('two service instances on one database still cut each token once', async () => {
      await assertProperty(
        'two instances',
        fc.asyncProperty(
          fc.integer({ min: 0, max: 4 }),
          fc.integer({ min: 1, max: 8 }),
          fc.boolean(),
          yieldScheduleArb,
          async (tokens, callers, sameRequestId, yields) => {
            const local = createWorld({ yields });
            try {
              await seedSubscription(local, {
                userId: USER,
                tokensGranted: tokens,
              });
              const replica = new InternalBillingService(
                local.billingRepo,
                local.tokenUsageRepo,
                local.tokenAttemptRepo,
                local.redis as unknown as RedisService,
                local.rabbit as unknown as RabbitMQService,
                local.planService,
              );
              const instances = [local.internalBillingService, replica];

              const results = await Promise.allSettled(
                Array.from({ length: callers }, (_, i) =>
                  instances[i % 2].consumeToken(
                    USER,
                    sameRequestId ? 'job-same' : `job-${i}`,
                  ),
                ),
              );

              const balance = billingRows(local).find(
                (r) => r.status === 'PAID',
              )?.tokenBalance;
              const done = [...local.tokenUsageCol.docs.values()].filter(
                (u) => u.status === 'DONE',
              );
              const expectedCuts = sameRequestId
                ? Math.min(tokens, 1)
                : Math.min(tokens, callers);

              expect(balance).toBe(tokens - expectedCuts);
              expect(balance).toBeGreaterThanOrEqual(0);
              expect(done).toHaveLength(expectedCuts);
              if (!sameRequestId) {
                expect(
                  results.filter((r) => r.status === 'fulfilled'),
                ).toHaveLength(expectedCuts);
              }
            } finally {
              local.dispose();
            }
          },
        ),
        'service',
      );
    });
  });
});
