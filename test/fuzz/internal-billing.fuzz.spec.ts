import './support/env';
import { INestApplication } from '@nestjs/common';
import fc from 'fast-check';
import {
  InternalBillingService,
  ROLE_MISMATCH_MESSAGE,
} from '../../src/service/internal-billing.service';
import { RabbitMQService } from '../../src/utils/rabbitmq.service';
import { RedisService } from '../../src/utils/redis.service';
import { yieldScheduleArb } from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  assertEnvelope,
  billingRows,
  createHttpApp,
  createWorld,
  DAY_MS,
  http,
  seedSubscription,
  silenceLogs,
  sosKeyHeaders,
  World,
} from './support/harness';

silenceLogs();

/**
 * The SOS service's internal routes: verify a customer's billing before a job,
 * then deduct the requested amount after it. Behind ServiceKeyMiddleware
 * (X-Service-Key = SOS_SERVICE_KEY), reached server to server only.
 */

const USER = '11cf5fc5-20dc-44c8-a346-6dd3b323dd66';
const OTHER = '22cf5fc5-20dc-44c8-a346-6dd3b323dd66';

/** userRole is required on verify, so it rides along by default. */
const verify = (
  app: INestApplication,
  userId: string,
  // null leaves the parameter off the query string entirely.
  userRole: string | null = 'GARAGE',
  headers: Record<string, string> = sosKeyHeaders(),
) =>
  http(app)
    .get('/internal/billings/verify')
    .query(userRole === null ? { userId } : { userId, userRole })
    .set(headers);

/**
 * userRole is required on consume too, so it rides along by default;
 * userRole: null leaves it out of the body.
 */
const consume = (
  app: INestApplication,
  body: Record<string, unknown>,
  headers = sosKeyHeaders(),
) => {
  const sent: Record<string, unknown> = { userRole: 'GARAGE', amount: 1, ...body };
  if (sent.userRole === null) {
    delete sent.userRole;
  }
  return http(app)
    .post('/internal/billings/tokens/consume')
    .set(headers)
    .send(sent);
};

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

        const verified = await verify(app, USER, 'GARAGE', headers);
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
    it('an active plan with tokens can be used; the role is echoed as SOS sent it (only trimmed)', async () => {
      await seedSubscription(world, {
        userId: USER,
        planId: 'plan_pro',
        tier: 'Pro',
        tokensGranted: 12,
      });

      const res = await verify(app, USER, ' garage ');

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
        userRole: 'garage',
        tokenBalance: 12,
        expired: false,
        canUse: true,
      });
    });

    it('verify never calls the plan service: the role comes from the query alone', async () => {
      await seedSubscription(world, {
        userId: USER,
        planId: 'plan_pro',
        tokensGranted: 3,
      });

      await verify(app, USER);
      await verify(app, USER);

      expect(world.planApi.requests).toHaveLength(0);
    });

    it('no paid billing: 200 with canUse false, null plan fields, role echoed', async () => {
      const res = await verify(app, USER);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        userId: USER,
        billingId: null,
        planId: null,
        tier: null,
        userRole: 'GARAGE',
        tokenBalance: 0,
        expired: false,
        canUse: false,
      });
    });

    it.each([
      ['missing', null],
      ['blank', ''],
      ['only whitespace', '   '],
    ])('a %s userRole is refused with 400', async (_, role) => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      const res = await verify(app, USER, role);

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('userRole is required');
    });

    it.each([
      ['has forbidden characters', 'GAR AGE;rm'],
      ['is longer than 64 characters', 'A'.repeat(65)],
      ['starts with a non-letter', '-GARAGE'],
    ])('a userRole that %s is refused with 400', async (_, role) => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      const res = await verify(app, USER, role);

      expect(res.status).toBe(400);
      expect(res.body.message).toBe(
        'userRole must be 1-64 characters: a letter then A-Z a-z 0-9 _ -',
      );
    });

    it('a bad userId is reported before the missing role', async () => {
      const res = await http(app)
        .get('/internal/billings/verify')
        .query({ userId: 'user-1' })
        .set(sosKeyHeaders());

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('userId must be a valid uuid');
    });

    it('a refused role cuts nothing and reaches no billing row', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      await verify(app, USER, null);

      expect(balanceOf(world)).toBe(3);
    });

    it('the role on the approval event is stored exactly as sent and accepted', async () => {
      await seedSubscription(world, {
        userId: USER,
        userRole: 'user',
        tokensGranted: 3,
      });

      // Kept as SSO / subscription sent it: "user" stays "user", never re-cased.
      expect(billingRows(world)[0].userRole).toBe('user');

      const res = await verify(app, USER, 'USER');

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ userRole: 'USER', canUse: true });
    });

    // SOS collapses GARAGE into MECHANIC and CUSTOM/CUSTOMER into USER before
    // it calls, so these spellings must not be read as a different customer.
    it.each([
      ['GARAGE', 'MECHANIC'],
      ['MECHANIC', 'GARAGE'],
      ['CUSTOM', 'USER'],
      ['CUSTOM', 'CUSTOMER'],
    ])(
      'a %s subscription accepts the %s role SOS sends',
      async (stored, presented) => {
        await seedSubscription(world, {
          userId: USER,
          userRole: stored,
          tokensGranted: 3,
        });

        const res = await verify(app, USER, presented);

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
          userRole: presented.toUpperCase(),
          canUse: true,
        });
      },
    );

    it.each([
      ['GARAGE', 'USER'],
      ['CUSTOM', 'MECHANIC'],
    ])(
      'a %s subscription refuses a %s caller with 403, cutting nothing',
      async (stored, presented) => {
        await seedSubscription(world, {
          userId: USER,
          userRole: stored,
          tokensGranted: 3,
        });

        const res = await verify(app, USER, presented);

        expect(res.status).toBe(403);
        expect(res.body.message).toBe(
          "User role does not match this customer's billing",
        );
        expect(balanceOf(world)).toBe(3);
      },
    );

    it('a role billing does not know must match literally', async () => {
      await seedSubscription(world, {
        userId: USER,
        userRole: 'AUDITOR',
        tokensGranted: 3,
      });

      const same = await verify(app, USER, 'auditor');
      const other = await verify(app, USER, 'MECHANIC');

      expect(same.status).toBe(200);
      expect(other.status).toBe(403);
    });

    it('a billing row with no stored role is let through: legacy rows still work', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      expect(billingRows(world)[0].userRole).toBeUndefined();

      const res = await verify(app, USER, 'ANYTHING');

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        userRole: 'ANYTHING',
        canUse: true,
      });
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
      ['missing', null],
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
        userRole: 'GARAGE',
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
        userRole: 'GARAGE',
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
        userRole: 'GARAGE',
        requestId: 'sos-job-1',
        consumed: 1,
        tokenBalance: 11,
      });
    });

    describe('userRole', () => {
      it.each([
        ['missing', null, 'userRole is required'],
        ['empty', '', 'userRole is required'],
        ['not a string', 7, 'userRole must be a string'],
        [
          'an unsafe value',
          'GARAGE;drop',
          'userRole must be 1-64 characters: a letter then A-Z a-z 0-9 _ -',
        ],
      ])(
        'a %s userRole is refused with 400 and cuts nothing',
        async (_, userRole, message) => {
          await seedSubscription(world, {
            userId: USER,
            userRole: 'GARAGE',
            tokensGranted: 5,
          });

          const res = await consume(app, {
            userId: USER,
            requestId: 'job-role',
            userRole,
          });

          expect(res.status).toBe(400);
          expect(res.body.message).toBe(message);
          expect(balanceOf(world)).toBe(5);
          expect(world.tokenUsageCol.docs.size).toBe(0);
        },
      );

      // Same families as verify: SOS may send GARAGE as MECHANIC and
      // CUSTOM / CUSTOMER as USER.
      it.each([
        ['GARAGE', 'GARAGE'],
        ['GARAGE', 'MECHANIC'],
        ['user', 'USER'],
        ['CUSTOM', 'CUSTOMER'],
      ])(
        'a %s billing accepts a %s caller and cuts 1 token',
        async (stored, presented) => {
          await seedSubscription(world, {
            userId: USER,
            userRole: stored,
            tokensGranted: 5,
          });

          const res = await consume(app, {
            userId: USER,
            requestId: 'job-role',
            userRole: presented,
          });

          expect(res.status).toBe(200);
          expect(res.body.data).toMatchObject({
            userRole: presented,
            tokenBalance: 4,
          });
          expect(balanceOf(world)).toBe(4);
        },
      );

      it.each([
        ['GARAGE', 'USER'],
        ['CUSTOM', 'MECHANIC'],
      ])(
        'a %s billing refuses a %s caller with 403 and cuts nothing',
        async (stored, presented) => {
          await seedSubscription(world, {
            userId: USER,
            userRole: stored,
            tokensGranted: 5,
          });

          const res = await consume(app, {
            userId: USER,
            requestId: 'job-role',
            userRole: presented,
          });

          expect(res.status).toBe(403);
          expect(res.body.message).toBe(ROLE_MISMATCH_MESSAGE);
          expect(balanceOf(world)).toBe(5);
          expect(world.tokenUsageCol.docs.size).toBe(0);
          expect(
            world.rabbit.published.some(
              (p) => p.routingKey === 'billing.tokens_consumed',
            ),
          ).toBe(false);
        },
      );

      it('a billing row with no stored role is let through: legacy rows still work', async () => {
        await seedSubscription(world, { userId: USER, tokensGranted: 5 });

        const res = await consume(app, {
          userId: USER,
          requestId: 'job-legacy',
          userRole: 'ANYTHING',
        });

        expect(res.status).toBe(200);
        expect(balanceOf(world)).toBe(4);
      });
    });

    it('deducts the requested amount and replays only the same request', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 50 });
      const request = { userId: USER, requestId: 'job-amount', amount: 20 };

      const first = await consume(app, request);
      const retry = await consume(app, request);
      const changed = await consume(app, { ...request, amount: 5 });

      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ consumed: 20, tokenBalance: 30 });
      expect(retry.status).toBe(200);
      expect(retry.body.data).toMatchObject({
        ...first.body.data,
        alreadyProcessed: true,
      });
      expect(changed.status).toBe(409);
      expect(balanceOf(world)).toBe(30);
      const [usage] = [...world.tokenUsageCol.docs.values()];
      expect(usage).toMatchObject({
        requestedAmount: 20,
        balanceBefore: 50,
        balanceAfter: 30,
      });
      const events = world.rabbit.published.filter(
        (event) => event.routingKey === 'billing.tokens_consumed',
      );
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({ consumed: 20, tokenBalance: 30 });
    });

    it('rejects a charge above the balance without cutting tokens', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 19 });

      const res = await consume(app, {
        userId: USER,
        requestId: 'job-too-expensive',
        amount: 20,
      });

      expect(res.status).toBe(409);
      expect(balanceOf(world)).toBe(19);
      expect(world.tokenUsageCol.docs.size).toBe(0);
    });

    it.each([undefined, 0, -1, 1.5, '20', null, Number.MAX_SAFE_INTEGER + 1])(
      'rejects invalid amount %p without cutting tokens',
      async (amount) => {
        await seedSubscription(world, { userId: USER, tokensGranted: 50 });

        const res = await consume(app, {
          userId: USER,
          requestId: 'job-invalid-amount',
          amount,
        });

        expect(res.status).toBe(400);
        expect(balanceOf(world)).toBe(50);
        expect(world.tokenUsageCol.docs.size).toBe(0);
      },
    );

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
                  local.internalBillingService.consumeToken(
                    USER,
                    `job-${i}`,
                    'GARAGE',
                    1,
                  ),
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
                  local.internalBillingService.consumeToken(
                    USER,
                    'job-same',
                    'GARAGE',
                    1,
                  ),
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
              );
              const instances = [local.internalBillingService, replica];

              const results = await Promise.allSettled(
                Array.from({ length: callers }, (_, i) =>
                  instances[i % 2].consumeToken(
                    USER,
                    sameRequestId ? 'job-same' : `job-${i}`,
                    'GARAGE',
                    1,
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
