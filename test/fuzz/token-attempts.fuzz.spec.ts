import './support/env';
import { INestApplication } from '@nestjs/common';
import {
  assertEnvelope,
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
 * The attempt log: every POST /internal/billings/tokens/consume call is
 * recorded, success or failure, and read at
 * GET /admin/billings/tokens/attempts.
 */

const USER = '11cf5fc5-20dc-44c8-a346-6dd3b323dd66';
const OTHER = '22cf5fc5-20dc-44c8-a346-6dd3b323dd66';

/** userRole is required on consume, so it rides along unless the body sets it. */
const consume = (app: INestApplication, body: Record<string, unknown>) =>
  http(app)
    .post('/internal/billings/tokens/consume')
    .set(sosKeyHeaders())
    .send({ userRole: 'GARAGE', amount: 1, ...body });

const adminToken = 'test-admin-token';
const attempts = (
  app: INestApplication,
  query: Record<string, string | number> = {},
) => http(app).get('/admin/billings/tokens/attempts').set('microservice_admin_token', adminToken).query(query);

const rows = (world: World): any[] => [...world.tokenAttemptCol.docs.values()];

describe('token attempt log', () => {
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

  describe('every consume call is recorded', () => {
    it('a successful cut: SUCCESS, 200, balance before and after', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      await consume(app, { userId: USER, requestId: 'job-1' });

      expect(rows(world)).toEqual([
        expect.objectContaining({
          requestId: 'job-1',
          userId: USER,
          billingId: expect.any(String),
          userRole: 'GARAGE',
          result: 'SUCCESS',
          httpStatus: 200,
          balanceBefore: 3,
          balanceAfter: 2,
        }),
      ]);
    });

    it('a retry with the same requestId: ALREADY_PROCESSED, nothing cut', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      await consume(app, { userId: USER, requestId: 'job-1' });
      await consume(app, { userId: USER, requestId: 'job-1' });

      expect(rows(world).map((r) => r.result)).toEqual([
        'SUCCESS',
        'ALREADY_PROCESSED',
      ]);
      expect(rows(world)[1]).toMatchObject({
        httpStatus: 200,
        balanceAfter: 2,
      });
    });

    it('no tokens left: NO_TOKENS, 409, at balance 0', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 0 });

      await consume(app, { userId: USER, requestId: 'job-1' });

      expect(rows(world)[0]).toMatchObject({
        result: 'NO_TOKENS',
        httpStatus: 409,
        message: 'No tokens left',
        billingId: expect.any(String),
        balanceBefore: 0,
        balanceAfter: 0,
      });
    });

    it('an expired plan: EXPIRED, 403', async () => {
      await seedSubscription(world, {
        userId: USER,
        tokensGranted: 5,
        startAt: new Date(Date.now() - 40 * DAY_MS).toISOString(),
        expAt: new Date(Date.now() - DAY_MS).toISOString(),
      });

      await consume(app, { userId: USER, requestId: 'job-1' });

      expect(rows(world)[0]).toMatchObject({
        result: 'EXPIRED',
        httpStatus: 403,
        balanceAfter: 5,
      });
    });

    it('no paid billing: NO_SUBSCRIPTION, 404, no billing id', async () => {
      await consume(app, { userId: USER, requestId: 'job-1' });

      expect(rows(world)[0]).toMatchObject({
        result: 'NO_SUBSCRIPTION',
        httpStatus: 404,
        userId: USER,
      });
      expect(rows(world)[0].billingId).toBeUndefined();
    });

    it('a requestId used for another user: REQUEST_ID_CONFLICT, 409', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 5 });
      await seedSubscription(world, {
        userId: OTHER,
        subscriptionId: 'sub-other',
        tokensGranted: 5,
      });

      await consume(app, { userId: USER, requestId: 'job-shared' });
      await consume(app, { userId: OTHER, requestId: 'job-shared' });

      expect(rows(world)[1]).toMatchObject({
        result: 'REQUEST_ID_CONFLICT',
        httpStatus: 409,
        userId: OTHER,
      });
    });

    it("a role that is not the billing's: ROLE_MISMATCH, 403, nothing cut", async () => {
      await seedSubscription(world, {
        userId: USER,
        userRole: 'GARAGE',
        tokensGranted: 3,
      });

      await consume(app, {
        userId: USER,
        requestId: 'job-1',
        userRole: 'USER',
      });

      expect(rows(world)[0]).toMatchObject({
        result: 'ROLE_MISMATCH',
        httpStatus: 403,
        userRole: 'USER',
        billingId: expect.any(String),
        balanceBefore: 3,
        balanceAfter: 3,
      });
    });

    it('no userRole: INVALID_REQUEST, 400', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      await http(app)
        .post('/internal/billings/tokens/consume')
        .set(sosKeyHeaders())
        .send({ userId: USER, requestId: 'job-1' });

      expect(rows(world)[0]).toMatchObject({
        result: 'INVALID_REQUEST',
        httpStatus: 400,
        message: 'userRole is required',
      });
    });

    it('bad input: INVALID_REQUEST, 400, the sent values kept as short strings', async () => {
      await consume(app, { userId: { $ne: null }, requestId: 'x'.repeat(300) });

      const [row] = rows(world);
      expect(row).toMatchObject({
        result: 'INVALID_REQUEST',
        httpStatus: 400,
        userId: '{"$ne":null}',
        message: 'userId must be a valid uuid',
      });
      expect(row.requestId).toHaveLength(200);
    });

    it('a bad X-Service-Key never reaches the service and is not logged', async () => {
      await http(app)
        .post('/internal/billings/tokens/consume')
        .set({ 'X-Service-Key': 'wrong' })
        .send({ userId: USER, requestId: 'job-1' });

      expect(rows(world)).toHaveLength(0);
    });

    it('verify calls are not logged', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });

      await http(app)
        .get('/internal/billings/verify')
        .query({ userId: USER, userRole: 'GARAGE' })
        .set(sosKeyHeaders());

      expect(rows(world)).toHaveLength(0);
    });

    it('a failing log write does not change what SOS receives', async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 3 });
      world.tokenAttemptCol.failNext = new Error('mongo down');

      const res = await consume(app, { userId: USER, requestId: 'job-1' });

      expect(res.status).toBe(200);
      expect(res.body.data.tokenBalance).toBe(2);
    });
  });

  describe('GET /admin/billings/tokens/attempts', () => {
    const previous = process.env.MICROSERVICE_ADMIN_TOKEN;
    beforeAll(() => { process.env.MICROSERVICE_ADMIN_TOKEN = adminToken; });
    afterAll(() => {
      if (previous === undefined) delete process.env.MICROSERVICE_ADMIN_TOKEN;
      else process.env.MICROSERVICE_ADMIN_TOKEN = previous;
    });
    const seedAttempts = async () => {
      await seedSubscription(world, { userId: USER, tokensGranted: 2 });
      await consume(app, { userId: USER, requestId: 'job-1' }); // SUCCESS
      await consume(app, { userId: USER, requestId: 'job-1' }); // ALREADY_PROCESSED
      await consume(app, { userId: USER, requestId: 'job-2' }); // SUCCESS
      await consume(app, { userId: USER, requestId: 'job-3' }); // NO_TOKENS
      await consume(app, { userId: OTHER, requestId: 'job-9' }); // NO_SUBSCRIPTION
    };

    it('lists every attempt, newest first, in the envelope', async () => {
      await seedAttempts();

      const res = await attempts(app);

      expect(res.status).toBe(200);
      assertEnvelope({ status: res.status, body: res.body });
      expect(res.body).toMatchObject({
        status: 'success',
        code: 'TOKEN_ATTEMPTS_SUCCESS',
      });
      expect(res.body.data).toMatchObject({ page: 1, limit: 20, total: 5 });
      expect(
        res.body.data.items.map((i: any) => `${i.requestId}:${i.result}`),
      ).toEqual([
        'job-9:NO_SUBSCRIPTION',
        'job-3:NO_TOKENS',
        'job-2:SUCCESS',
        'job-1:ALREADY_PROCESSED',
        'job-1:SUCCESS',
      ]);
      expect(res.body.data.items[2]).toEqual({
        id: expect.any(String),
        requestId: 'job-2',
        userId: USER,
        billingId: expect.any(String),
        userRole: 'GARAGE',
        result: 'SUCCESS',
        httpStatus: 200,
        message: 'Token consumed successfully',
        balanceBefore: 1,
        balanceAfter: 0,
        createdAt: expect.any(String),
      });
    });

    it('filters by userRole', async () => {
      await seedAttempts();
      await consume(app, {
        userId: USER,
        requestId: 'job-4',
        userRole: 'MECHANIC',
      });

      const byRole = await attempts(app, { userRole: 'MECHANIC' });

      expect(byRole.body.data.total).toBe(1);
      expect(byRole.body.data.items[0]).toMatchObject({
        requestId: 'job-4',
        userRole: 'MECHANIC',
      });
    });

    it('filters by userId, requestId and result', async () => {
      await seedAttempts();

      const byUser = await attempts(app, { userId: OTHER });
      const byRequest = await attempts(app, { requestId: 'job-1' });
      const byResult = await attempts(app, { result: 'SUCCESS' });

      expect(byUser.body.data.total).toBe(1);
      expect(byRequest.body.data.items.map((i: any) => i.result)).toEqual([
        'ALREADY_PROCESSED',
        'SUCCESS',
      ]);
      expect(byResult.body.data.items.map((i: any) => i.requestId)).toEqual([
        'job-2',
        'job-1',
      ]);
    });

    it('filters by a from/to date range (inclusive)', async () => {
      await seedAttempts();
      const all = (await attempts(app)).body.data.items;
      const middle = all[2].createdAt;

      const from = await attempts(app, { from: middle });
      const to = await attempts(app, { to: middle });

      expect(from.body.data.total).toBe(3);
      expect(to.body.data.total).toBe(3);
    });

    it('pages with page and limit', async () => {
      await seedAttempts();

      const first = await attempts(app, { page: 1, limit: 2 });
      const third = await attempts(app, { page: 3, limit: 2 });

      expect(first.body.data).toMatchObject({ page: 1, limit: 2, total: 5 });
      expect(first.body.data.items).toHaveLength(2);
      expect(third.body.data.items).toHaveLength(1);
    });

    it('no attempts: an empty page, still 200', async () => {
      const res = await attempts(app, { userId: USER });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        items: [],
        page: 1,
        limit: 20,
        total: 0,
      });
    });

    it.each([
      [{ userId: 'user-1' }, 'userId must be a valid uuid'],
      [
        { requestId: 'bad id!' },
        'requestId must be 1-128 characters of A-Z a-z 0-9 _ . : -',
      ],
      [{ result: 'WON' }, 'result must be one of'],
      [
        { userRole: 'bad role!' },
        'userRole must be 1-64 characters: a letter then A-Z a-z 0-9 _ -',
      ],
      [{ from: 'yesterday' }, 'from must be a valid date'],
      [{ from: '2026-02-01', to: '2026-01-01' }, 'from must not be after to'],
      [{ page: 0 }, 'page must be an integer from 1'],
      [{ limit: 101 }, 'limit must be an integer from 1 to 100'],
    ])('refuses %j with 400', async (query, message) => {
      const res = await attempts(app, query);

      expect(res.status).toBe(400);
      expect(res.body.message).toContain(message);
    });
  });
});
