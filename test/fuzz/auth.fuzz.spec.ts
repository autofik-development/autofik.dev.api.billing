import { FUZZ_SERVICE_CODE } from './support/env';
import { INestApplication } from '@nestjs/common';
import fc from 'fast-check';
import type { Request } from 'express';
import {
  invalidUserContextHeaderArb,
  junkUserArb,
  safeNameArb,
  serviceCodeArb,
  uuidArb,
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
  headerSafe,
  http,
  silenceLogs,
  validGatewayUser,
  World,
} from './support/harness';
import { MicroserviceTokenSdk } from '../../src/graphql/context/microserviceTokenSdk';

silenceLogs();

const OID = '507f1f77bcf86cd799439011';

describe('fuzz: gateway identity headers (AuthMiddleware)', () => {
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

  /** Every route the real AppModule gates behind AuthMiddleware. */
  const protectedRoutes = (headers: Record<string, string>) =>
    [
      {
        name: 'GET /billings/me',
        call: () => http(app).get('/billings/me').set(headers),
      },
      {
        name: 'GET /billings/:billingId',
        call: () => http(app).get(`/billings/${OID}`).set(headers),
      },
      {
        name: 'POST /billings/:billingId/payment',
        call: () =>
          http(app)
            .post(`/billings/${OID}/payment`)
            .set(headers)
            .field('transactionHash', 'abc'),
      },
      {
        name: 'GET /billings/subscriptions/:id/current',
        call: () =>
          http(app).get('/billings/subscriptions/sub-1/current').set(headers),
      },
      {
        name: 'POST /billings/subscriptions/:id/renew',
        call: () =>
          http(app)
            .post('/billings/subscriptions/sub-1/renew')
            .set(headers)
            .send({}),
      },
      {
        name: 'POST /billings/subscriptions/:id/change-plan',
        call: () =>
          http(app)
            .post('/billings/subscriptions/sub-1/change-plan')
            .set(headers)
            .send({ planId: 'p' }),
      },
      {
        name: 'POST /billings/subscriptions/:id/cancel',
        call: () =>
          http(app)
            .post('/billings/subscriptions/sub-1/cancel')
            .set(headers)
            .send({ reason: 'r' }),
      },
    ] as const;

  const rawHeaders = (
    userContext: string | undefined,
    serviceCode: string | null = FUZZ_SERVICE_CODE,
  ) => {
    const headers: Record<string, string> = {};
    if (userContext !== undefined) {
      headers['user-context'] = headerSafe(userContext);
    }
    if (serviceCode !== null) {
      headers['service-code'] = headerSafe(serviceCode);
    }
    return headers;
  };

  // Node's own HTTP parser rejects oversized headers (431) before Nest ever sees them.
  const handledByTransport = (status: number) => status === 431;

  it('rejects every malformed / unverified user-context with 401 or 403 and touches no data', async () => {
    await assertProperty(
      'auth: invalid user-context never reaches a handler',
      fc.asyncProperty(invalidUserContextHeaderArb, async (userContext) => {
        const queries = world.billingCol.queryCount;
        for (const route of protectedRoutes(rawHeaders(userContext))) {
          const res = await route.call();
          if (handledByTransport(res.status)) continue;
          assertEnvelope(res, route.name);
          if (res.status !== 401 && res.status !== 403) {
            throw new Error(
              `${route.name} answered ${res.status} for user-context ${JSON.stringify(userContext)?.slice(0, 120)}: ${JSON.stringify(res.body).slice(0, 160)}`,
            );
          }
        }
        if (world.billingCol.queryCount !== queries) {
          throw new Error(
            'a handler queried the database for an unauthenticated caller',
          );
        }
        if (
          world.rabbit.published.length !== 0 ||
          billingRows(world).length !== 0
        ) {
          throw new Error('an unauthenticated request produced side effects');
        }
      }),
      'http',
    );
  });

  it('only lets a caller through when the service-code matches (case/space-insensitive)', async () => {
    await assertProperty(
      'auth: service-code gate',
      fc.asyncProperty(serviceCodeArb, async (serviceCode) => {
        const headers = gatewayHeaders(
          validGatewayUser('00000000-0000-4000-8000-000000000001'),
          serviceCode,
        );
        const sentCode =
          serviceCode === null ? undefined : headerSafe(serviceCode);
        const matches =
          sentCode !== undefined &&
          sentCode.trim().toLowerCase() === FUZZ_SERVICE_CODE.toLowerCase();

        for (const route of protectedRoutes(headers)) {
          const res = await route.call();
          if (handledByTransport(res.status)) continue;
          assertEnvelope(res, route.name);
          assertNoServerError(res, route.name);
          const passed = res.status !== 401 && res.status !== 403;
          if (matches && !passed) {
            throw new Error(
              `${route.name}: matching service-code rejected (${res.status})`,
            );
          }
          if (!matches && res.status !== 403) {
            throw new Error(
              `${route.name}: wrong service-code answered ${res.status}, expected 403`,
            );
          }
        }
      }),
      'http',
    );
  });

  it('never answers 5xx for junk in individual user fields, and only admits well-formed verified users', async () => {
    await assertProperty(
      'auth: junk user fields => 401/403 unless fully verified',
      fc.asyncProperty(junkUserArb, async (user) => {
        const headers = gatewayHeaders(user);
        for (const route of protectedRoutes(headers)) {
          const res = await route.call();
          if (handledByTransport(res.status)) continue;
          assertEnvelope(res, route.name);
          assertNoServerError(
            res,
            `${route.name} user=${JSON.stringify(user).slice(0, 160)}`,
          );

          const passed = res.status !== 401 && res.status !== 403;
          if (!passed) continue;

          // Necessary conditions for being let in (security contract, not implementation detail).
          const uuidOk =
            typeof user.uuid === 'string' && user.uuid.trim().length > 0;
          const verified =
            Boolean(user.otpVerify) && Boolean(user.profileVerify);
          const sessionOk = !user.isLogout;
          const status =
            typeof user.TokenStatus === 'string'
              ? user.TokenStatus.toLowerCase()
              : '';
          const tokenOk = !['unauth', 'expired', 'failed'].includes(status);
          if (!(uuidOk && verified && sessionOk && tokenOk)) {
            throw new Error(
              `${route.name}: let in a caller that fails the identity contract: ${JSON.stringify(user).slice(0, 200)}`,
            );
          }
        }
      }),
      'http',
    );
  });

  it('keeps the documented unauthenticated routes unauthenticated (headers change nothing)', async () => {
    const adminAndOpen = (headers: Record<string, string>) =>
      [
        () => http(app).get('/billings').set(headers).set(adminTokenHeaders()),
        () =>
          http(app)
            .patch(`/billings/${OID}/status`)
            .set(headers)
            .set(adminTokenHeaders())
            .send({ status: 'PAID' }),
        () =>
          http(app)
            .post(`/admin/billings/${OID}/approve`)
            .set(adminTokenHeaders())
            .set(headers)
            .send({}),
        () =>
          http(app)
            .post(`/admin/billings/${OID}/reject`)
            .set(adminTokenHeaders())
            .set(headers)
            .send({ reason: 'r' }),
        () => http(app).get('/health').set(headers),
      ] as const;

    await assertProperty(
      'auth: unauthenticated routes ignore identity headers',
      fc.asyncProperty(
        invalidUserContextHeaderArb,
        serviceCodeArb,
        async (userContext, serviceCode) => {
          const baseline = [];
          for (const call of adminAndOpen({})) {
            baseline.push((await call()).status);
          }
          const hostile = [];
          for (const call of adminAndOpen(
            rawHeaders(userContext, serviceCode),
          )) {
            const res = await call();
            if (handledByTransport(res.status)) {
              hostile.push(undefined);
              continue;
            }
            assertEnvelope(res, 'unauthenticated route');
            hostile.push(res.status);
          }
          hostile.forEach((status, index) => {
            if (status !== undefined && status !== baseline[index]) {
              throw new Error(
                `route #${index} behaves differently with hostile identity headers: ${status} vs ${baseline[index]}`,
              );
            }
            if (status === 401) {
              throw new Error(
                `route #${index} unexpectedly demands authentication`,
              );
            }
          });
        },
      ),
      'http',
    );
  });

  it('GET /billings/:billingId/payment does not exist - a controlled 404 regardless of headers', async () => {
    // The task brief lists this route as protected; AppModule only gates POST /billings/:billingId/payment.
    await assertProperty(
      'auth: GET payment route is a plain 404',
      fc.asyncProperty(invalidUserContextHeaderArb, async (userContext) => {
        const res = await http(app)
          .get(`/billings/${OID}/payment`)
          .set(rawHeaders(userContext));
        if (handledByTransport(res.status)) return;
        assertEnvelope(res, 'GET payment');
        if (res.status !== 404) {
          throw new Error(
            `expected 404 for a route that does not exist, got ${res.status}`,
          );
        }
      }),
      'http',
    );
  });

  it('accepts any well-formed verified caller (no false rejections)', async () => {
    await assertProperty(
      'auth: well-formed verified caller is admitted',
      fc.asyncProperty(uuidArb, safeNameArb, async (uuid, role) => {
        const res = await http(app)
          .get('/billings/me')
          .set(gatewayHeaders(validGatewayUser(uuid, role)));
        assertEnvelope(res, 'GET /billings/me');
        if (res.status !== 200) {
          throw new Error(
            `verified caller rejected: ${res.status} ${JSON.stringify(res.body)}`,
          );
        }
      }),
      'http',
    );
  });
});

describe('fuzz: MicroserviceTokenSdk without SERVICE_CODE configured', () => {
  it('skips the service-code check entirely (local-dev behaviour), whatever the header says', async () => {
    const original = process.env.SERVICE_CODE;
    delete process.env.SERVICE_CODE;
    try {
      // The expected code is captured at import time, so load a fresh copy of the module.
      let sdk!: MicroserviceTokenSdk;
      jest.isolateModules(() => {
        const loaded = jest.requireActual<
          typeof import('../../src/graphql/context/microserviceTokenSdk')
        >('../../src/graphql/context/microserviceTokenSdk');
        sdk = new loaded.MicroserviceTokenSdk();
      });
      await assertProperty(
        'auth: unset SERVICE_CODE accepts any service-code header',
        fc.property(serviceCodeArb, (serviceCode) => {
          const req = {
            headers: {
              ...(serviceCode === null ? {} : { 'service-code': serviceCode }),
              'user-context': JSON.stringify({ user: validGatewayUser('u-1') }),
            },
            socket: {},
          } as unknown as Request;
          return sdk.resolveCurrentUser(req).id === 'u-1';
        }),
        'cheap',
      );
    } finally {
      process.env.SERVICE_CODE = original;
    }
  });
});

describe('fuzz: MicroserviceTokenSdk resolveCurrentUser (unit level)', () => {
  const sdk = new MicroserviceTokenSdk();

  it('only ever throws HTTP exceptions (401/403), never a TypeError, for any header combination', async () => {
    await assertProperty(
      'auth: resolveCurrentUser throws only controlled errors',
      fc.property(junkUserArb, serviceCodeArb, (user, serviceCode) => {
        const req = {
          headers: {
            ...(serviceCode === null ? {} : { 'service-code': serviceCode }),
            'user-context': JSON.stringify({ user }),
          },
          socket: {},
        } as unknown as Request;
        try {
          sdk.resolveCurrentUser(req);
        } catch (error) {
          const status = (error as { getStatus?: () => number }).getStatus?.();
          if (status !== 401 && status !== 403) {
            throw new Error(
              `uncontrolled ${String(error)} for user=${JSON.stringify(user).slice(0, 160)}`,
            );
          }
        }
      }),
      'cheap',
    );
  });
});
