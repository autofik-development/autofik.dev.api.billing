import { parseTimestamp } from '../../src/utils/response.util';
import './support/env';
import { HttpException } from '@nestjs/common';
import fc from 'fast-check';
import {
  hostileStringArb,
  catalogPlanArb,
  roleArb,
  safeNameArb,
} from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  billingRows,
  createWorld,
  makeCatalogPlan,
  seedSubscription,
  silenceLogs,
  World,
} from './support/harness';

silenceLogs();

const TIERS = ['Free', 'Starter', 'Standard', 'Pro'];
const CYCLES = ['MONTHLY', 'YEARLY'];

const isFiniteNonNegative = (v: unknown): boolean =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Anything getPlan returns must be safe to persist as a billing request. */
function planViolations(plan: any): string[] {
  const out: string[] = [];
  if (typeof plan.id !== 'string' || !plan.id) out.push('id');
  if (!TIERS.includes(plan.tier)) out.push(`tier=${plan.tier}`);
  if (!CYCLES.includes(plan.billingCycle))
    out.push(`billingCycle=${plan.billingCycle}`);
  if (!isFiniteNonNegative(plan.price)) out.push(`price=${String(plan.price)}`);
  if (plan.tokenCredit !== undefined && !isFiniteNonNegative(plan.tokenCredit))
    out.push(`tokenCredit=${String(plan.tokenCredit)}`);
  if (
    plan.currency !== undefined &&
    (typeof plan.currency !== 'string' ||
      plan.currency !== plan.currency.toUpperCase())
  )
    out.push(`currency=${String(plan.currency)}`);
  return out;
}

/**
 * The plan catalogue is cached in Redis (billing-plans:*). These properties
 * check how ONE upstream answer is mapped, so each lookup starts from an
 * empty cache and really asks the stubbed super admin.
 */
function dropPlanCache(world: World): void {
  for (const key of [...world.redis.store.keys()]) {
    if (key.startsWith('billing-plans:')) {
      world.redis.store.delete(key);
    }
  }
}

async function lookup(world: World, planId: string, role?: string) {
  dropPlanCache(world);
  try {
    return {
      plan: await world.planService.getPlan(planId, role),
      error: undefined,
    };
  } catch (error) {
    return { plan: undefined, error };
  }
}

describe('fuzz: PlanService.getPlan', () => {
  let world: World;
  beforeEach(() => {
    world = createWorld();
  });
  afterEach(() => world.dispose());

  it('returns a plan that is safe to persist, or fails with a controlled 4xx/503 - for any catalog content', async () => {
    await assertProperty(
      'plan service: arbitrary plan catalogs',
      fc.asyncProperty(
        fc.array(catalogPlanArb, { minLength: 1, maxLength: 4 }),
        fc.nat(3),
        fc.option(roleArb, { nil: undefined }),
        async (plans, pick, role) => {
          world.planApi.respondWithPlans(plans);
          const wanted = plans[pick % plans.length];
          const { plan, error } = await lookup(world, String(wanted.id), role);
          if (error) {
            if (!(error instanceof HttpException))
              throw new Error(`uncontrolled ${String(error)}`);
            const status = error.getStatus();
            if (![400, 403, 404, 503].includes(status))
              throw new Error(`unexpected status ${status}`);
            return;
          }
          const violations = planViolations(plan);
          if (violations.length) {
            throw new Error(
              `getPlan returned an unsafe plan (${violations.join(', ')}) from ${JSON.stringify(wanted).slice(0, 300)}`,
            );
          }
          if (plan!.userRole && role && plan!.userRole !== role) {
            throw new Error('role-restricted plan handed to a different role');
          }
        },
      ),
      'cheap',
    );
  });

  it('enforces role restrictions for every spelling of the restriction', async () => {
    await assertProperty(
      'plan service: role restriction',
      fc.asyncProperty(
        fc.constantFrom(
          'GARAGE',
          'garage',
          ' Garage ',
          'SUPPLIER',
          'driver',
          'ADMIN',
        ),
        fc.constantFrom('GARAGE', 'SUPPLIER', 'DRIVER', 'ADMIN', undefined),
        async (restriction, caller) => {
          world.planApi.respondWithPlans([
            makeCatalogPlan({ id: 'p1', userRole: restriction }),
          ]);
          const { plan, error } = await lookup(world, 'p1', caller);
          const allowed =
            caller === undefined || restriction.trim().toUpperCase() === caller;
          if (allowed && !plan)
            throw new Error(
              `role ${caller} wrongly refused plan restricted to ${restriction}: ${String(error)}`,
            );
          if (
            !allowed &&
            (!(error instanceof HttpException) || error.getStatus() !== 403)
          ) {
            throw new Error(
              `role ${caller} wrongly admitted to plan restricted to ${restriction}`,
            );
          }
        },
      ),
      'cheap',
    );
  });

  it('survives structurally broken responses without a TypeError', async () => {
    const bodies: unknown[] = [
      null,
      [],
      {},
      'str',
      0,
      true,
      { plans: null },
      { plans: {} },
      { plans: 'x' },
      { plans: 7 },
      { plans: [null] },
      { plans: [1, 'x', [], {}] },
      { data: null },
      { data: 'x' },
      { data: { plans: null } },
      { data: { plans: {} } },
      { data: { plans: [null, undefined] } },
      { plans: [{ id: 1 }] },
      { plans: [{ id: null }] },
      { plans: [{ id: 'p1', features: 'x', metadata: 'y' }] },
      {
        plans: [
          { id: 'p1', price: {}, tokenCredit: [], billingCycle: {}, tier: [] },
        ],
      },
    ];
    for (const body of bodies) {
      world.planApi.next = { status: 200, body };
      const { plan, error } = await lookup(world, 'p1');
      if (error && !(error instanceof HttpException)) {
        throw new Error(
          `body ${JSON.stringify(body)} caused an uncontrolled ${String(error)}`,
        );
      }
      if (plan && planViolations(plan).length) {
        throw new Error(
          `body ${JSON.stringify(body)} produced an unsafe plan: ${planViolations(plan)}`,
        );
      }
    }
    for (const text of [
      '',
      ' ',
      '<html>502</html>',
      '{',
      'null',
      'undefined',
      '\u0000',
      'x'.repeat(50_000),
    ]) {
      world.planApi.next = { status: 200, text };
      const { error } = await lookup(world, 'p1');
      if (error && !(error instanceof HttpException))
        throw new Error(
          `text ${JSON.stringify(text.slice(0, 20))} caused ${String(error)}`,
        );
    }
  });

  it('maps every upstream HTTP status to a controlled error', async () => {
    await assertProperty(
      'plan service: upstream status codes',
      fc.asyncProperty(
        fc.integer({ min: 100, max: 599 }),
        fc.option(hostileStringArb, { nil: undefined }),
        async (status, message) => {
          world.planApi.next = {
            status,
            body: message === undefined ? {} : { message },
          };
          const { plan, error } = await lookup(world, 'p1');
          if (status >= 200 && status < 300) {
            if (error && !(error instanceof HttpException))
              throw new Error('uncontrolled error on 2xx');
            return;
          }
          if (plan) throw new Error(`status ${status} produced a plan`);
          if (!(error instanceof HttpException))
            throw new Error(`status ${status}: uncontrolled ${String(error)}`);
          const expected = status === 400 ? 400 : status === 404 ? 404 : 503;
          if (error.getStatus() !== expected)
            throw new Error(
              `status ${status} => ${error.getStatus()}, expected ${expected}`,
            );
        },
      ),
      'cheap',
    );
  });

  it('turns network failure into 503', async () => {
    world.planApi.next = 'network-error';
    const { error } = await lookup(world, 'p1');
    expect((error as HttpException).getStatus()).toBe(503);
  });

  it('gives up on a stalled plan service instead of hanging the request forever', async () => {
    jest.useFakeTimers();
    try {
      world.planApi.next = 'hang';
      const outcome = world.planService.getPlan('p1').then(
        () => 'resolved' as const,
        (error: unknown) => error,
      );
      await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
      const settled = await Promise.race([
        outcome,
        Promise.resolve('STILL_PENDING' as const),
      ]);
      if (settled === 'STILL_PENDING') {
        throw new Error(
          'getPlan is still pending 10 minutes after a stalled plan service response (no timeout)',
        );
      }
      expect((settled as HttpException).getStatus()).toBe(503);
    } finally {
      jest.useRealTimers();
    }
  });

  it('blank, whitespace and unknown plan ids give 400 / 404', async () => {
    await assertProperty(
      'plan service: plan id validation',
      fc.asyncProperty(
        fc.oneof(hostileStringArb, safeNameArb),
        async (planId) => {
          world.planApi.respondWithPlans([makeCatalogPlan({ id: 'known' })]);
          const { plan, error } = await lookup(world, planId);
          if (planId.trim() === '') {
            if (!(error instanceof HttpException) || error.getStatus() !== 400)
              throw new Error('blank planId must be 400');
          } else if (planId.trim() !== 'known') {
            if (!(error instanceof HttpException) || error.getStatus() !== 404)
              throw new Error(
                `unknown plan ${JSON.stringify(planId).slice(0, 40)} must be 404, got ${String(error)}`,
              );
          } else if (!plan) {
            throw new Error('known plan not found');
          }
        },
      ),
      'cheap',
    );
  });
});

describe('fuzz: billing requests when the plan lookup misbehaves', () => {
  it('never persists a billing row, publishes an event or mutates state when the plan lookup fails or returns garbage', async () => {
    await assertProperty(
      'plan service: failed lookup => no partial mutation',
      fc.asyncProperty(
        catalogPlanArb,
        fc.oneof(
          fc.constant<'network-error'>('network-error'),
          fc
            .integer({ min: 400, max: 599 })
            .map((status) => ({ status, body: { message: 'x' } })),
          fc.constantFrom(
            { status: 200, text: '{' },
            { status: 200, body: null },
            { status: 200, body: { plans: {} } },
          ),
          fc.constant<'garbage-plan'>('garbage-plan'),
        ),
        fc.constantFrom('renew', 'change'),
        async (garbagePlan, failure, kind) => {
          const world = createWorld();
          try {
            world.planApi.respondWithPlans([
              makeCatalogPlan({ id: 'plan-a' }),
              makeCatalogPlan({ id: 'plan-b' }),
            ]);
            await seedSubscription(world, {
              subscriptionId: 'sub-1',
              userId: 'u1',
              planId: 'plan-a',
            });
            const rowsBefore = JSON.stringify(billingRows(world));
            const publishedBefore = world.rabbit.published.length;

            if (failure === 'garbage-plan') {
              world.planApi.respondWithPlans([
                { ...garbagePlan, id: 'plan-b' },
                makeCatalogPlan({ id: 'plan-a' }),
              ]);
            } else {
              world.planApi.next = failure;
            }

            let succeeded = false;
            try {
              if (kind === 'renew')
                await world.billingService.requestRenewal('u1', 'sub-1');
              else
                await world.billingService.requestPlanChange(
                  'u1',
                  'GARAGE',
                  'sub-1',
                  'plan-b',
                );
              succeeded = true;
            } catch (error) {
              if (!(error instanceof HttpException))
                throw new Error(`uncontrolled ${String(error)}`);
            }

            if (succeeded) {
              // Only acceptable if what got persisted is itself well-formed.
              const request = billingRows(world).find(
                (r) => r.status === 'DRAFT',
              );
              if (
                !request ||
                !isFiniteNonNegative(request.amount) ||
                (request.tokenCredit != null &&
                  !isFiniteNonNegative(request.tokenCredit))
              ) {
                throw new Error(
                  `garbage plan persisted: ${JSON.stringify(request)}`,
                );
              }
              if (Number.isNaN(parseTimestamp(request.expAt).getTime()))
                throw new Error('invalid expAt persisted');
            } else {
              if (JSON.stringify(billingRows(world)) !== rowsBefore)
                throw new Error('failed request mutated billing rows');
              if (world.rabbit.published.length !== publishedBefore)
                throw new Error('failed request published an event');
            }
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });
});

describe('plan catalogue cache', () => {
  let world: World;
  beforeEach(() => {
    world = createWorld();
    world.planApi.respondWithPlans([
      { id: 'p1', price: 10, role: 'CUSTOMER', billing_cycle: 'monthly' },
      { id: 'p-mech', price: 20, role: 'MECHANIC', billing_cycle: 'monthly' },
      { id: 'p-garage', price: 30, role: 'GARAGE', billing_cycle: 'monthly' },
    ]);
  });
  afterEach(() => world.dispose());

  const calls = () => world.planApi.requests.length;

  it('one super admin read serves every lookup, also lookups arriving together', async () => {
    await Promise.all(
      Array.from({ length: 10 }, () => world.planService.getPlan('p1')),
    );
    await world.planService.getPlan('p-mech');

    expect(calls()).toBe(1);
    expect(world.redis.store.has('billing-plans:catalog')).toBe(true);
    expect(world.redis.store.has('billing-plans:last-good')).toBe(true);
  });

  it('super admin down after the cache expired: the last good catalogue is served, and cached briefly', async () => {
    await world.planService.getPlan('p1');
    world.redis.store.delete('billing-plans:catalog'); // the 5 minutes ran out
    world.planApi.next = 'network-error';

    await expect(world.planService.getPlan('p1')).resolves.toMatchObject({
      id: 'p1',
    });
    await world.planService.getPlan('p1');

    expect(calls()).toBe(2); // the first good read + one failed try
  });

  it('an empty catalogue never replaces the last good copy', async () => {
    await world.planService.getPlan('p1');
    const lastGood = world.redis.store.get('billing-plans:last-good');
    world.redis.store.delete('billing-plans:catalog');
    world.planApi.next = { status: 200, body: { plans: [] } };

    await world.planService.getPlan('p1').catch(() => undefined);

    expect(world.redis.store.get('billing-plans:last-good')).toBe(lastGood);
  });

  it('the background refresh re-reads the catalogue, one instance per round (Redis lock)', async () => {
    await world.planService.getPlan('p1');
    world.planApi.respondWithPlans([
      { id: 'p1', price: 99, role: 'CUSTOMER', billing_cycle: 'monthly' },
    ]);

    await Promise.all([
      world.planService.refreshInBackground(),
      world.planService.refreshInBackground(),
    ]);

    expect(calls()).toBe(2);
    await expect(world.planService.getPlan('p1')).resolves.toMatchObject({
      price: 99,
    });
  });

  it('a failed background refresh keeps serving the current cache', async () => {
    await world.planService.getPlan('p1');
    world.planApi.next = 'network-error';

    await world.planService.refreshInBackground();

    await expect(world.planService.getPlan('p1')).resolves.toMatchObject({
      id: 'p1',
    });
  });

  it.each([
    ['user', 'p1'],
    ['CUSTOM', 'p1'],
    ['MECHANIC', 'p-mech'],
    ['single-garage', 'p-garage'],
  ])('role %j may take plan %s', async (role, planId) => {
    await expect(
      world.planService.getPlan(planId, role),
    ).resolves.toMatchObject({
      id: planId,
    });
  });

  it.each([
    ['user', 'p-mech'],
    ['MECHANIC', 'p-garage'],
    ['GARAGE', 'p-mech'],
    ['MECHANIC', 'p1'],
  ])('role %j may NOT take plan %s (403)', async (role, planId) => {
    await expect(world.planService.getPlan(planId, role)).rejects.toThrow(
      'Plan is not available for this user role',
    );
  });
});
