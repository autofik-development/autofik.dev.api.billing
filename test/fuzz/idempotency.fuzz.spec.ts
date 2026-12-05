import './support/env';
import { HttpException } from '@nestjs/common';
import fc from 'fast-check';
import {
  validSubscriptionEventArb,
  yieldScheduleArb,
} from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  billingRows,
  createWorld,
  dataViolations,
  describeWorld,
  makeCatalogPlan,
  paymentRows,
  seedSubscription,
  silenceLogs,
  tokenChainViolations,
  World,
} from './support/harness';

silenceLogs();

/**
 * Concurrency / idempotency fuzzing. Every fake I/O call yields a seeded
 * number of microtasks, so N concurrent callers genuinely interleave between
 * their read and their write - the shape of a real double-click, a broker
 * redelivery or two admins pressing "approve" together.
 */

const OWNER = 'user-owner';
const SUB = 'sub-1';

const PLANS = [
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
];

const copiesArb = fc.integer({ min: 2, max: 6 });

async function freshWorld(
  yields: number[],
  initialTokens = 100,
): Promise<World> {
  const world = createWorld({ yields });
  world.planApi.respondWithPlans(PLANS);
  await seedSubscription(world, {
    subscriptionId: SUB,
    userId: OWNER,
    planId: 'plan-a',
    tokensGranted: initialTokens,
    tokenBalance: initialTokens,
  });
  return world;
}

/** Runs the same thunk `copies` times concurrently; non-HTTP failures are bugs. */
async function race<T>(copies: number, run: (index: number) => Promise<T>) {
  const settled = await Promise.allSettled(
    Array.from({ length: copies }, (_, i) => run(i)),
  );
  const fulfilled = settled.filter(
    (s): s is PromiseFulfilledResult<Awaited<T>> => s.status === 'fulfilled',
  );
  const rejected = settled.filter(
    (s): s is PromiseRejectedResult => s.status === 'rejected',
  );
  for (const failure of rejected) {
    if (!(failure.reason instanceof HttpException)) {
      throw new Error(
        `uncontrolled error under concurrency: ${String(failure.reason)}`,
      );
    }
  }
  return { fulfilled, rejected };
}

function expectConsistent(world: World, context: string): void {
  const violations = [...dataViolations(world), ...tokenChainViolations(world)];
  if (violations.length) {
    throw new Error(
      `${context}: ${violations.join('; ')}\nworld: ${describeWorld(world)}`,
    );
  }
}

async function pendingWithPayment(world: World): Promise<string> {
  const request = await world.billingService.requestRenewal(OWNER, SUB);
  await world.paymentService.submitPayment(OWNER, {
    billingId: request.billing.id,
    transactionHash: '0xabc',
  });
  return request.billing.id;
}

describe('fuzz: idempotency under sequential duplicates', () => {
  it('replaying any operation after it succeeded never succeeds twice', async () => {
    await assertProperty(
      'idempotency: approve/reject/cancel/renew replays are refused',
      fc.asyncProperty(
        fc.constantFrom('approve', 'reject', 'cancel', 'renew'),
        copiesArb,
        async (action, copies) => {
          const world = await freshWorld([1]);
          try {
            const id = await pendingWithPayment(world);
            const attempts = [] as Array<'ok' | number>;
            for (let i = 0; i < copies; i += 1) {
              try {
                if (action === 'approve')
                  await world.billingService.approveRequest(id, 'admin');
                if (action === 'reject')
                  await world.billingService.rejectRequest(id, 'no');
                if (action === 'cancel')
                  await world.billingService.cancelSubscription(
                    OWNER,
                    SUB,
                    'bye',
                  );
                if (action === 'renew')
                  await world.billingService.requestRenewal(OWNER, SUB);
                attempts.push('ok');
              } catch (error) {
                if (!(error instanceof HttpException)) throw error;
                attempts.push(error.getStatus());
              }
            }
            const successes = attempts.filter((a) => a === 'ok').length;
            // renew is blocked while a request is pending; the others are one-shot per state.
            const allowed = action === 'renew' ? 0 : 1;
            if (successes !== allowed)
              throw new Error(
                `${action}: ${successes} successes in ${JSON.stringify(attempts)}, expected ${allowed}`,
              );
            expectConsistent(world, action);
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });
});

describe('fuzz: concurrent operations', () => {
  it('N concurrent copies of one subscription.approved event create exactly one billing record', async () => {
    await assertProperty(
      'concurrency: duplicate event deliveries',
      fc.asyncProperty(
        validSubscriptionEventArb,
        copiesArb,
        yieldScheduleArb,
        async (event, copies, yields) => {
          const world = createWorld({ yields });
          try {
            await Promise.all(
              Array.from({ length: copies }, () =>
                world.billingService.recordFromApproval(event),
              ),
            );
            const rows = billingRows(world);
            if (rows.length !== 1)
              throw new Error(
                `${copies} concurrent deliveries created ${rows.length} billing rows`,
              );
            if (world.rabbit.byKey('billing.status_changed').length !== 1)
              throw new Error('status_changed published more than once');
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });

  it('N concurrent approvals credit the tokens exactly once', async () => {
    await assertProperty(
      'concurrency: duplicate approval never double-credits',
      fc.asyncProperty(
        copiesArb,
        yieldScheduleArb,
        fc.integer({ min: 0, max: 500 }),
        async (copies, yields, initial) => {
          const world = await freshWorld(yields, initial);
          try {
            const id = await pendingWithPayment(world);
            const { fulfilled } = await race(copies, () =>
              world.billingService.approveRequest(id, 'admin'),
            );
            if (fulfilled.length !== 1)
              throw new Error(
                `${fulfilled.length} of ${copies} concurrent approvals succeeded`,
              );
            const row = billingRows(world).find(
              (r) => r.id.toHexString() === id,
            );
            if (row.tokenBalance !== initial + 100)
              throw new Error(
                `token balance ${row.tokenBalance}, expected ${initial + 100}`,
              );
            if (world.rabbit.byKey('billing.subscription_renewed').length !== 1)
              throw new Error('approval event published more than once');
            if (world.oneSignal.calls.length !== 1)
              throw new Error(
                `${world.oneSignal.calls.length} approval notifications sent`,
              );
            expectConsistent(world, 'approve race');
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });

  it('concurrent checkout requests reuse one draft', async () => {
    await assertProperty(
      'concurrency: only one draft per subscription',
      fc.asyncProperty(
        copiesArb,
        yieldScheduleArb,
        fc.constantFrom('renew', 'change'),
        async (copies, yields, kind) => {
          const world = await freshWorld(yields);
          try {
            const { fulfilled } = await race(copies, () =>
              kind === 'renew'
                ? world.billingService.requestRenewal(OWNER, SUB)
                : world.billingService.requestPlanChange(
                    OWNER,
                    'GARAGE',
                    SUB,
                    'plan-b',
                  ),
            );
            const drafts = billingRows(world).filter(
              (r) => r.status === 'DRAFT' && r.billingState,
            );
            if (
              drafts.length !== 1 ||
              fulfilled.length !== copies ||
              fulfilled.some(
                ({ value }) => value.billing.id !== drafts[0].id.toHexString(),
              )
            ) {
              throw new Error(
                `${copies} concurrent ${kind} requests produced ${drafts.length} draft rows (${fulfilled.length} succeeded)`,
              );
            }
            const events = world.rabbit.published.filter((e) =>
              /requested$/.test(e.routingKey),
            );
            if (events.length !== copies)
              throw new Error(`${events.length} request events published`);
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });

  it('N concurrent cancellations schedule once without publishing an early expiry', async () => {
    await assertProperty(
      'concurrency: duplicate cancellation',
      fc.asyncProperty(copiesArb, yieldScheduleArb, async (copies, yields) => {
        const world = await freshWorld(yields);
        try {
          const { fulfilled } = await race(copies, () =>
            world.billingService.cancelSubscription(OWNER, SUB, 'bye'),
          );
          if (fulfilled.length !== 1)
            throw new Error(
              `${fulfilled.length} of ${copies} concurrent cancellations succeeded`,
            );
          const expired = world.rabbit.byKey(
            'billing.subscription_expired',
          ).length;
          if (expired !== 0)
            throw new Error(`${expired} subscription_expired events published`);
        } finally {
          world.dispose();
        }
      }),
      'service',
    );
  });

  it('approve racing reject never leaves a billing/payment pair in contradictory states', async () => {
    await assertProperty(
      'concurrency: approve vs reject',
      fc.asyncProperty(
        yieldScheduleArb,
        fc.boolean(),
        async (yields, approveFirst) => {
          const world = await freshWorld(yields);
          try {
            const id = await pendingWithPayment(world);
            const calls = [
              () => world.billingService.approveRequest(id, 'admin'),
              () => world.billingService.rejectRequest(id, 'no'),
            ];
            if (!approveFirst) calls.reverse();
            const { fulfilled } = await race(2, (i) => calls[i]());
            if (fulfilled.length !== 1)
              throw new Error(
                `${fulfilled.length} of 2 conflicting decisions succeeded`,
              );
            const row = billingRows(world).find(
              (r) => r.id.toHexString() === id,
            );
            const payment = paymentRows(world)[0];
            const consistent =
              (row.status === 'PAID' && payment.status === 'SUCCESS') ||
              (row.status === 'FAILED' && payment.status === 'FAILED');
            if (!consistent)
              throw new Error(
                `billing ${row.status} with payment ${payment.status}`,
              );
            expectConsistent(world, 'approve vs reject');
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });

  it('concurrent payment submissions never corrupt the later approval (one credit, latest evidence wins)', async () => {
    await assertProperty(
      'concurrency: duplicate payment submissions',
      fc.asyncProperty(copiesArb, yieldScheduleArb, async (copies, yields) => {
        const world = await freshWorld(yields, 0);
        try {
          const request = await world.billingService.requestRenewal(OWNER, SUB);
          const { fulfilled } = await race(copies, (i) =>
            world.paymentService.submitPayment(OWNER, {
              billingId: request.billing.id,
              transactionHash: `0x${i}`,
            }),
          );
          if (fulfilled.length !== copies)
            throw new Error('every well-formed submission should be accepted');
          if (paymentRows(world).length !== copies)
            throw new Error('payment rows != accepted submissions');
          await world.billingService.approveRequest(
            request.billing.id,
            'admin',
          );
          const row = billingRows(world).find(
            (r) => r.id.toHexString() === request.billing.id,
          );
          if (row.tokenBalance !== 100)
            throw new Error(`balance ${row.tokenBalance}, expected 100`);
          expectConsistent(world, 'submit race');
        } finally {
          world.dispose();
        }
      }),
      'service',
    );
  });

  it('overlapping expiry job runs expire and publish each subscription once', async () => {
    await assertProperty(
      'concurrency: overlapping expiry checks',
      fc.asyncProperty(copiesArb, yieldScheduleArb, async (copies, yields) => {
        const world = await freshWorld(yields);
        try {
          for (const doc of world.billingCol.docs.values())
            doc.expAt = new Date(Date.now() - 1000);
          const job = world.billingService as unknown as {
            checkExpirations(): Promise<void>;
          };
          await Promise.all(
            Array.from({ length: copies }, () => job.checkExpirations()),
          );
          const expired = world.rabbit.byKey(
            'billing.subscription_expired',
          ).length;
          if (expired !== 1)
            throw new Error(
              `${copies} overlapping runs published ${expired} expiry events`,
            );
        } finally {
          world.dispose();
        }
      }),
      'service',
    );
  });
});
