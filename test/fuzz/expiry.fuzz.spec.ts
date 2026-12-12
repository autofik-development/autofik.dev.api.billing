import { createdTime, parseTimestamp, storeDates } from '../../src/utils/response.util';
import './support/env';
import { ObjectId } from 'mongodb';
import fc from 'fast-check';
import { billingStatusArb } from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  billingRows,
  createWorld,
  DAY_MS,
  dataViolations,
  makeCatalogPlan,
  paymentRows,
  seedSubscription,
  silenceLogs,
  World,
} from './support/harness';

silenceLogs();

const NOW = new Date('2026-06-15T12:00:00.000Z').getTime();

/** expAt offsets around "now": long gone, 1 ms ago, exactly now, 1 ms ahead, far future, missing. */
const offsetArb = fc.constantFrom(
  -400 * DAY_MS,
  -DAY_MS,
  -1,
  0,
  1,
  DAY_MS,
  400 * DAY_MS,
  undefined,
);

interface RowSpec {
  subscription: number;
  status: string;
  offset: number | undefined;
}

const rowSpecsArb = fc.array(
  fc.record({
    subscription: fc.integer({ min: 0, max: 2 }),
    status: billingStatusArb.filter((status) => status !== 'DRAFT') as fc.Arbitrary<string>,
    offset: offsetArb,
  }),
  { minLength: 1, maxLength: 8 },
);

function insert(world: World, spec: RowSpec, index: number): void {
  const id = new ObjectId();
  const createdAt = new Date(Date.UTC(2020, 0, 1) + (index + 1) * 1000);
  world.billingCol.docs.set(id.toHexString(), {
    id,
    userId: `user-${spec.subscription}`,
    subscriptionId: `sub-${spec.subscription}`,
    planId: 'plan-a',
    tier: 'Standard',
    amount: 20,
    currency: 'USD',
    status: spec.status,
    expAt: spec.offset === undefined ? undefined : new Date(NOW + spec.offset),
    tokenBalance: 10,
    // PENDING + billingState would be a renewal/plan-change request; plain pending rows have none.
    billingState: spec.status === 'PENDING' ? undefined : 'CREATE',
    createdAt,
    updatedAt: createdAt,
  });
}

/** Which rows the job MUST expire: the subscription's latest snapshot, if it is PAID and strictly past due. */
function expectedExpired(world: World): Set<string> {
  const expected = new Set<string>();
  const bySubscription = new Map<string, any[]>();
  for (const row of billingRows(world)) {
    bySubscription.set(row.subscriptionId, [
      ...(bySubscription.get(row.subscriptionId) ?? []),
      row,
    ]);
  }
  for (const rows of bySubscription.values()) {
    if (!rows.some((r) => r.status === 'PAID')) continue; // not "active" for the job
    const snapshot = rows
      .filter((r) => r.status === 'PAID' || r.status === 'EXPIRED')
      .sort((a, b) => createdTime(b) - createdTime(a))[0];
    if (
      snapshot.status === 'PAID' &&
      snapshot.expAt != null &&
      parseTimestamp(snapshot.expAt).getTime() <= NOW
    ) {
      expected.add(snapshot.id.toHexString());
    }
  }
  return expected;
}

const runJob = (world: World): Promise<void> =>
  (
    world.billingService as unknown as { checkExpirations(): Promise<void> }
  ).checkExpirations();

describe('fuzz: subscription expiry job', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('expires exactly the due snapshots, touches nothing else, and is safe to run repeatedly', async () => {
    await assertProperty(
      'expiry: eligibility, boundary and idempotency',
      fc.asyncProperty(rowSpecsArb, async (specs) => {
        const world = createWorld();
        try {
          specs.forEach((spec, index) => insert(world, spec, index));
          const before = new Map(
            billingRows(world).map((r) => [r.id.toHexString(), r.status]),
          );
          const expected = expectedExpired(world);

          await runJob(world);

          const eventsAfterFirstRun = world.rabbit.byKey(
            'billing.subscription_expired',
          );
          for (const row of billingRows(world)) {
            const id = row.id.toHexString();
            const was = before.get(id);
            const shouldExpire = expected.has(id);
            if (shouldExpire && row.status !== 'EXPIRED')
              throw new Error(`row ${id} (${was}) was due but not expired`);
            if (!shouldExpire && row.status !== was)
              throw new Error(
                `row ${id} changed ${was} -> ${row.status} but was not due`,
              );
          }
          if (eventsAfterFirstRun.length !== expected.size) {
            throw new Error(
              `${eventsAfterFirstRun.length} expiry events for ${expected.size} expired rows`,
            );
          }
          const subscriptions = eventsAfterFirstRun.map(
            (e) => e.payload.subscriptionId,
          );
          if (new Set(subscriptions).size !== subscriptions.length) {
            throw new Error(
              `duplicate expiry events: ${JSON.stringify(subscriptions)}`,
            );
          }

          // Idempotency: more runs change nothing and publish nothing.
          const snapshot = JSON.stringify(
            billingRows(world).map((r) => [r.id.toHexString(), r.status]),
          );
          await runJob(world);
          await runJob(world);
          if (
            JSON.stringify(
              billingRows(world).map((r) => [r.id.toHexString(), r.status]),
            ) !== snapshot
          ) {
            throw new Error('re-running the job changed statuses');
          }
          if (
            world.rabbit.byKey('billing.subscription_expired').length !==
            eventsAfterFirstRun.length
          ) {
            throw new Error('re-running the job published more expiry events');
          }
          const violations = dataViolations(world);
          if (violations.length) throw new Error(violations.join('; '));
        } finally {
          world.dispose();
        }
      }),
      'service',
    );
  });

  it('expires at the exact cutoff and stays active one millisecond before it', async () => {
    for (const [offset, shouldExpire] of [
      [0, true],
      [1, false],
      [-1, true],
    ] as const) {
      const world = createWorld();
      try {
        insert(world, { subscription: 0, status: 'PAID', offset }, 0);
        await runJob(world);
        expect(billingRows(world)[0].status).toBe(
          shouldExpire ? 'EXPIRED' : 'PAID',
        );
      } finally {
        world.dispose();
      }
    }
  });

  it('keeps going when one subscription fails mid-run (a bad row must not starve the others)', async () => {
    await assertProperty(
      'expiry: per-subscription failure isolation',
      fc.asyncProperty(fc.integer({ min: 0, max: 3 }), async (poisoned) => {
        const world = createWorld();
        try {
          for (let i = 0; i < 4; i += 1) {
            insert(
              world,
              { subscription: i, status: 'PAID', offset: -DAY_MS },
              i,
            );
          }
          const original = world.billingRepo.markExpired.bind(
            world.billingRepo,
          );
          world.billingRepo.markExpired = async (id: string) => {
            const doc = world.billingCol.docs.get(id);
            if (doc?.subscriptionId === `sub-${poisoned}`)
              throw new Error('disk on fire');
            return original(id);
          };
          await runJob(world);
          const expired = billingRows(world).filter(
            (r) => r.status === 'EXPIRED',
          ).length;
          if (expired !== 3)
            throw new Error(`${expired} of 3 healthy subscriptions expired`);
        } finally {
          world.dispose();
        }
      }),
      'service',
    );
  });

  it('is driven by the interval and stops when the module is destroyed', async () => {
    const world = createWorld();
    try {
      insert(world, { subscription: 0, status: 'PAID', offset: -1 }, 0);
      await world.billingService.onModuleInit();
      await jest.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 50; i += 1) await Promise.resolve();
      expect(billingRows(world)[0].status).toBe('EXPIRED');

      await world.billingService.onModuleDestroy();
      insert(world, { subscription: 1, status: 'PAID', offset: -1 }, 1);
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      for (let i = 0; i < 50; i += 1) await Promise.resolve();
      expect(
        billingRows(world).find((r) => r.subscriptionId === 'sub-1')!.status,
      ).toBe('PAID');
    } finally {
      world.dispose();
    }
  });
});

describe('unpaid renewal / plan-change requests are cancelled after 5 hours', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const OWNER = 'user-unpaid';
  const SUB = 'sub-unpaid';
  let world: World;

  beforeEach(async () => {
    jest.useFakeTimers({ now: NOW });
    world = createWorld();
    world.planApi.respondWithPlans([
      makeCatalogPlan({
        id: 'plan-a',
        tier: 'Standard',
        price: 20,
        tokenCredit: 100,
        billingCycle: 'MONTHLY',
        userRole: 'GARAGE',
      }),
      makeCatalogPlan({
        id: 'plan-b',
        tier: 'Pro',
        price: 50,
        tokenCredit: 600,
        billingCycle: 'YEARLY',
        userRole: 'GARAGE',
      }),
    ]);
    await seedSubscription(world, {
      userId: OWNER,
      subscriptionId: SUB,
      planId: 'plan-a',
      tier: 'Standard',
      tokensGranted: 7,
      expAt: new Date(NOW + 10 * DAY_MS).toISOString(),
    });
  });
  afterEach(() => {
    world.dispose();
    jest.useRealTimers();
  });

  /** Creates a renewal request that was made `hoursAgo` hours before now. */
  async function renewalMade(hoursAgo: number): Promise<string> {
    const { billing } = await world.billingService.requestRenewal(OWNER, SUB);
    const doc = world.billingCol.docs.get(billing.id) as Record<
      string,
      unknown
    >;
    const createdAt = new Date(NOW - hoursAgo * HOUR_MS);
    Object.assign(doc, storeDates({ createdAt, updatedAt: createdAt }));
    return billing.id;
  }
  const row = (id: string) =>
    billingRows(world).find((b) => String(b.id) === id) as Record<string, any>;
  const current = () =>
    billingRows(world).find((b) => b.status === 'PAID') as Record<string, any>;

  it('the 5-hour limit stays in the background: the request answer has no paymentDeadline', async () => {
    const result = await world.billingService.requestRenewal(OWNER, SUB);

    expect(result.payment).not.toHaveProperty('paymentDeadline');
  });

  it('an unpaid request just under 5h old is left alone', async () => {
    const id = await renewalMade(4.9);

    await runJob(world);

    expect(row(id).status).toBe('DRAFT');
  });

  it('an unpaid request older than 5h is CANCELLED; the current plan and tokens are untouched', async () => {
    const before = { ...current() };
    const id = await renewalMade(6);

    await runJob(world);

    expect(row(id)).toMatchObject({
      status: 'CANCELLED',
      cancellationReason: 'Payment not submitted within 5 hours',
    });
    expect(current()).toMatchObject({
      status: 'PAID',
      planId: before.planId,
      tokenBalance: before.tokenBalance,
    });
    expect(world.oneSignal.calls.at(-1)).toMatchObject({
      externalUserId: OWNER,
      heading: 'Request expired',
    });
  });

  it('after the cancel the user can ask again (no longer blocked)', async () => {
    await renewalMade(6);
    await runJob(world);

    await expect(
      world.billingService.requestPlanChange(OWNER, 'GARAGE', SUB, 'plan-b'),
    ).resolves.toMatchObject({ billing: { status: 'DRAFT' } });
  });

  it('an unpaid request younger than 5h stays DRAFT', async () => {
    const id = await renewalMade(4);

    await runJob(world);

    expect(row(id).status).toBe('DRAFT');
  });

  it('a request with a receipt uploaded stays PENDING for the admin, however old', async () => {
    const id = await renewalMade(48);
    await world.paymentService.submitPayment(OWNER, {
      billingId: id,
      transactionHash: 'tx-1',
    });
    expect(paymentRows(world)).toHaveLength(1);

    await runJob(world);

    expect(row(id).status).toBe('PENDING');
  });

  it('a cancelled request cannot take a receipt any more', async () => {
    const id = await renewalMade(6);
    await runJob(world);

    await expect(
      world.paymentService.submitPayment(OWNER, {
        billingId: id,
        transactionHash: 'tx-late',
      }),
    ).rejects.toThrow('Payment can only be submitted for a pending');
  });
});
