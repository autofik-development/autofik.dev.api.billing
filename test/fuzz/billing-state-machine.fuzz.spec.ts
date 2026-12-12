import { createdTime, storeDates, parseTimestamp } from '../../src/utils/response.util';
import './support/env';
import { HttpException } from '@nestjs/common';
import fc from 'fast-check';
import {
  Operation,
  operationSequenceArb,
  yieldScheduleArb,
} from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  billingRows,
  createWorld,
  DAY_MS,
  dataViolations,
  describeWorld,
  makeApprovedEvent,
  makeCatalogPlan,
  paymentRows,
  seedSubscription,
  silenceLogs,
  tokenChainViolations,
  World,
} from './support/harness';
import { receiptBytes } from './support/receipts';

silenceLogs();

/**
 * Model-based fuzzing of the billing lifecycle for ONE subscription.
 *
 * A sequence of random operations is applied to the real BillingService /
 * PaymentService / repositories (in-memory persistence). After every step the
 * test checks:
 *   - the operation either succeeded or failed with a controlled HttpException
 *     (4xx) - never an unexpected error,
 *   - a failed operation changed nothing (no partial mutation),
 *   - the outcome matches the business rules in service/billing.ts and
 *     docs/billing-error-use-cases.md,
 *   - token balances follow `new = previous snapshot balance + approved credit`,
 *   - global data invariants (see dataViolations).
 */

const OWNER = 'user-owner';
const STRANGER = 'user-stranger';
const SUB = 'sub-1';

const PLANS = {
  current: makeCatalogPlan({
    id: 'plan-a',
    tier: 'Standard',
    price: 20,
    tokenCredit: 100,
    billingCycle: 'MONTHLY',
    userRole: 'GARAGE',
  }),
  other: makeCatalogPlan({
    id: 'plan-b',
    tier: 'Pro',
    price: 50,
    tokenCredit: 600,
    billingCycle: 'YEARLY',
    userRole: 'GARAGE',
  }),
  restricted: makeCatalogPlan({
    id: 'plan-supplier',
    tier: 'Starter',
    price: 10,
    tokenCredit: 40,
    billingCycle: 'MONTHLY',
    userRole: 'SUPPLIER',
  }),
};

const CREDIT_BY_PLAN: Record<string, number> = {
  'plan-a': PLANS.current.tokenCredit as number,
  'plan-b': PLANS.other.tokenCredit as number,
  'plan-supplier': PLANS.restricted.tokenCredit as number,
};

const planIdFor = (plan: 'same' | 'other' | 'restricted' | 'missing'): string =>
  ({
    same: 'plan-a',
    other: 'plan-b',
    restricted: 'plan-supplier',
    missing: 'plan-ghost',
  })[plan];

interface Outcome {
  ok: boolean;
  value?: any;
  status: number;
  message: string;
}

async function attempt(fn: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: true, value: await fn(), status: 200, message: '' };
  } catch (error) {
    if (error instanceof HttpException) {
      return { ok: false, status: error.getStatus(), message: error.message };
    }
    throw new Error(`UNCONTROLLED error escaped the service: ${String(error)}`);
  }
}

const snapshotOf = (world: World) => {
  const candidates = billingRows(world).filter(
    (r) =>
      r.subscriptionId === SUB &&
      (r.status === 'PAID' || r.status === 'EXPIRED'),
  );
  return candidates.sort(
    (a, b) => createdTime(b) - createdTime(a),
  )[0];
};

const pendingRow = (world: World) =>
  billingRows(world).find(
    (r) => r.subscriptionId === SUB && r.status === 'PENDING' && r.billingState,
  );

const draftRow = (world: World) =>
  billingRows(world).find(
    (r) => r.subscriptionId === SUB && r.status === 'DRAFT' && r.billingState,
  );

const latestRow = (world: World) =>
  [...billingRows(world)].sort(
    (a, b) => createdTime(b) - createdTime(a),
  )[0];

/** Deep copy of everything an operation could touch, for "failed op changed nothing". */
const freeze = (world: World): string =>
  JSON.stringify({
    billings: billingRows(world).map((r) => ({ ...r, id: r.id.toHexString() })),
    payments: paymentRows(world).map((p) => ({
      ...p,
      id: p.id.toHexString(),
      billingId: p.billingId.toHexString(),
    })),
  });

interface Run {
  world: World;
  log: string[];
  eventsSeen: ReturnType<typeof makeApprovedEvent>[];
}

async function applyOperation(
  run: Run,
  op: Operation,
  initialTokens: number,
): Promise<void> {
  const { world, log } = run;
  const publishedBefore = world.rabbit.published.length;
  const before = freeze(world);
  const snapshot = snapshotOf(world);
  const pending = pendingRow(world);
  const draftId = draftRow(world)?.id.toHexString();
  const actor = (a: 'owner' | 'stranger') => (a === 'owner' ? OWNER : STRANGER);
  const describe = `${JSON.stringify(op)} -> `;
  const expectUnchanged = (outcome: Outcome) => {
    if (!outcome.ok && freeze(world) !== before) {
      throw new Error(
        `${describe}failed with ${outcome.status} (${outcome.message}) but mutated state\nworld: ${describeWorld(world)}`,
      );
    }
    if (!outcome.ok && world.rabbit.published.length !== publishedBefore) {
      throw new Error(
        `${describe}failed with ${outcome.status} but still published an event`,
      );
    }
  };
  const fail = (reason: string, outcome?: Outcome): never => {
    throw new Error(
      `${describe}${reason}${outcome ? ` (got ${JSON.stringify(outcome)})` : ''}\nworld: ${describeWorld(world)}`,
    );
  };

  switch (op.kind) {
    case 'renew': {
      const outcome = await attempt(() =>
        world.billingService.requestRenewal(actor(op.actor), SUB),
      );
      log.push(`${describe}${outcome.ok ? 'ok' : outcome.status}`);
      expectUnchanged(outcome);
      if (!snapshot) {
        if (outcome.ok || outcome.status !== 404)
          fail('no snapshot => must be 404', outcome);
      } else if (snapshot.userId !== actor(op.actor)) {
        if (outcome.ok || outcome.status !== 403)
          fail("other user's subscription => must be 403", outcome);
      } else if (pending) {
        if (outcome.ok || outcome.status !== 400)
          fail('pending request exists => must be 400', outcome);
      } else {
        if (!outcome.ok)
          fail(
            'renewal of an owned, unblocked subscription must succeed',
            outcome,
          );
        const result = outcome.value;
        const row = draftRow(world);
        if (draftId && row?.id.toHexString() !== draftId)
          fail('selecting a plan must reuse the open draft');
        if (!row || row.billingState !== 'RENEWAL' || row.status !== 'DRAFT')
          fail('renewal must leave one DRAFT RENEWAL row');
        if (row.tokenBalance !== undefined && row.tokenBalance !== null)
          fail('a pending request must not carry a token balance');
        const carry = snapshot.tokenBalance ?? 0;
        const credit = CREDIT_BY_PLAN[snapshot.planId];
        if (
          result.breakdown.carryOverTokens !== carry ||
          result.breakdown.newPlanTokens !== credit ||
          result.breakdown.projectedTotalTokens !== carry + credit
        ) {
          fail(
            `token breakdown inconsistent: ${JSON.stringify(result.breakdown)} vs carry=${carry} credit=${credit}`,
          );
        }
        if ((snapshotOf(world)?.tokenBalance ?? 0) !== carry)
          fail('requesting a renewal changed the snapshot balance');
        if (world.rabbit.byKey('billing.renewal_requested').length === 0)
          fail('renewal request event not published');
      }
      return;
    }

    case 'changePlan': {
      const outcome = await attempt(() =>
        world.billingService.requestPlanChange(
          actor(op.actor),
          'GARAGE',
          SUB,
          planIdFor(op.plan),
        ),
      );
      log.push(`${describe}${outcome.ok ? 'ok' : outcome.status}`);
      expectUnchanged(outcome);
      if (!snapshot) {
        if (outcome.ok || outcome.status !== 404)
          fail('no snapshot => 404', outcome);
      } else if (snapshot.userId !== actor(op.actor)) {
        if (outcome.ok || outcome.status !== 403)
          fail('other user => 403', outcome);
      } else if (pending) {
        if (outcome.ok || outcome.status !== 400)
          fail('pending exists => 400', outcome);
      } else if (planIdFor(op.plan) === snapshot.planId) {
        if (outcome.ok || outcome.status !== 400)
          fail('same plan => 400', outcome);
      } else if (!snapshot.expAt) {
        if (outcome.ok || outcome.status !== 400)
          fail('missing expAt => 400', outcome);
      } else if (op.plan === 'restricted') {
        if (outcome.ok || outcome.status !== 403)
          fail('role-restricted plan => 403', outcome);
      } else if (op.plan === 'missing') {
        if (outcome.ok || outcome.status !== 404)
          fail('unknown plan => 404', outcome);
      } else {
        if (!outcome.ok)
          fail('plan change to an available plan must succeed', outcome);
        const row = draftRow(world);
        if (draftId && row?.id.toHexString() !== draftId)
          fail('selecting a plan must reuse the open draft');
        if (
          !row ||
          row.billingState !== 'PLAN_CHANGE' ||
          row.planId !== planIdFor(op.plan)
        )
          fail(
            'plan change must leave one DRAFT PLAN_CHANGE row for the target plan',
          );
        const result = outcome.value;
        const carry = snapshot.tokenBalance ?? 0;
        const credit = CREDIT_BY_PLAN[planIdFor(op.plan)];
        if (result.breakdown.projectedTotalTokens !== carry + credit)
          fail('plan-change projection inconsistent');
      }
      return;
    }

    case 'submitPayment': {
      const target =
        op.target === 'latest'
          ? latestRow(world)
          : (pending ?? latestRow(world));
      if (!target) return;
      const paymentsBefore = paymentRows(world).length;
      const eligible =
        (target.status === 'DRAFT' || target.status === 'PENDING') &&
        Boolean(target.billingState);
      const outcome = await attempt(() =>
        world.paymentService.submitPayment(
          actor(op.actor),
          {
            billingId: target.id.toHexString(),
            transactionHash: op.evidence === 'hash' ? '0xhash' : undefined,
          },
          op.evidence === 'receipt'
            ? {
                originalname: 'r.png',
                mimetype: 'image/png',
                buffer: receiptBytes('png'),
                size: 1,
              }
            : undefined,
        ),
      );
      log.push(`${describe}${outcome.ok ? 'ok' : outcome.status}`);
      expectUnchanged(outcome);
      if (target.userId !== actor(op.actor)) {
        if (outcome.ok || outcome.status !== 403)
          fail("payment for another user's billing => 403", outcome);
      } else if (!eligible) {
        if (outcome.ok || outcome.status !== 400)
          fail('payment on a non-pending billing => 400', outcome);
      } else if (op.evidence === 'none') {
        if (outcome.ok || outcome.status !== 400)
          fail('no evidence => 400', outcome);
      } else {
        if (!outcome.ok)
          fail(
            'valid evidence on own pending request must be accepted',
            outcome,
          );
      }
      const delta = paymentRows(world).length - paymentsBefore;
      if (outcome.ok && outcome.value.billing.status !== 'PENDING')
        fail('payment evidence must move the request to PENDING');
      if (outcome.ok ? delta !== 1 : delta !== 0)
        fail(`payment rows changed by ${delta}`);
      return;
    }

    case 'approve': {
      const target =
        op.target === 'latest'
          ? latestRow(world)
          : (pending ?? latestRow(world));
      if (!target) return;
      const payment = paymentRows(world)
        .filter((p) => p.billingId.toHexString() === target.id.toHexString())
        .sort((a, b) => createdTime(b) - createdTime(a))[0];
      const previous = snapshotOf(world);
      const outcome = await attempt(() =>
        world.billingService.approveRequest(target.id.toHexString(), 'admin-1'),
      );
      log.push(`${describe}${outcome.ok ? 'ok' : outcome.status}`);
      expectUnchanged(outcome);
      const eligible =
        target.status === 'PENDING' && Boolean(target.billingState);
      if (!eligible) {
        if (outcome.ok || outcome.status !== 400)
          fail('approving a non-pending billing => 400', outcome);
      } else if (!payment) {
        if (outcome.ok || outcome.status !== 400)
          fail('approving without payment evidence => 400', outcome);
      } else {
        if (!outcome.ok)
          fail(
            'approving a pending request with evidence must succeed',
            outcome,
          );
        const approved = outcome.value;
        const expectedBalance =
          (previous?.tokenBalance ?? 0) + (target.tokenCredit ?? 0);
        if (approved.status !== 'PAID') fail('approved row must be PAID');
        if (approved.tokenBalance !== expectedBalance) {
          fail(
            `token balance ${approved.tokenBalance} != previous ${previous?.tokenBalance ?? 0} + credit ${target.tokenCredit ?? 0}`,
          );
        }
        const paid = paymentRows(world).find(
          (p) => p.id.toHexString() === payment.id.toHexString(),
        );
        if (paid?.status !== 'SUCCESS')
          fail('payment must be SUCCESS after approval');
        if (
          !world.redis.delCalls.includes(`billing:${target.id.toHexString()}`)
        )
          fail('cache entry not invalidated on approval');
        const eventKey =
          target.billingState === 'RENEWAL'
            ? 'billing.subscription_renewed'
            : 'billing.plan_changed';
        const eventsForBilling = world.rabbit.published
          .slice(publishedBefore)
          .filter((e) => e.routingKey === eventKey);
        if (eventsForBilling.length !== 1)
          fail(
            `expected exactly one ${eventKey} event, got ${eventsForBilling.length}`,
          );
      }
      return;
    }

    case 'reject': {
      const target =
        op.target === 'latest'
          ? latestRow(world)
          : (pending ?? latestRow(world));
      if (!target) return;
      const outcome = await attempt(() =>
        world.billingService.rejectRequest(target.id.toHexString(), op.reason),
      );
      log.push(`${describe}${outcome.ok ? 'ok' : outcome.status}`);
      expectUnchanged(outcome);
      const eligible =
        target.status === 'PENDING' && Boolean(target.billingState);
      if (!eligible) {
        if (outcome.ok || outcome.status !== 400)
          fail('rejecting a non-pending billing => 400', outcome);
      } else {
        if (!outcome.ok)
          fail('rejecting a pending request must succeed', outcome);
        const rejected = outcome.value;
        if (rejected.status !== 'FAILED') fail('rejected row must be FAILED');
        if (
          rejected.tokenBalance !== target.tokenBalance &&
          !(rejected.tokenBalance == null && target.tokenBalance == null)
        )
          fail('rejection changed the token balance');
        if (
          (snapshotOf(world)?.tokenBalance ?? 0) !== previousBalance(snapshot)
        )
          fail('rejection changed the snapshot balance');
      }
      return;
    }

    case 'cancel': {
      const alreadyCancelled = Boolean(snapshot?.cancelledAt);
      const outcome = await attempt(() =>
        world.billingService.cancelSubscription(
          actor(op.actor),
          SUB,
          op.reason,
        ),
      );
      log.push(`${describe}${outcome.ok ? 'ok' : outcome.status}`);
      expectUnchanged(outcome);
      if (!snapshot) {
        if (outcome.ok || outcome.status !== 404)
          fail('no snapshot => 404', outcome);
      } else if (snapshot.userId !== actor(op.actor)) {
        if (outcome.ok || outcome.status !== 403)
          fail("cancelling another user's subscription => 403", outcome);
      } else if (
        alreadyCancelled ||
        snapshot.status !== 'PAID' ||
        !snapshot.expAt ||
        parseTimestamp(snapshot.expAt).getTime() <= Date.now()
      ) {
        if (outcome.ok || outcome.status !== 400)
          fail('inactive or already cancelled => 400', outcome);
      } else {
        if (!outcome.ok)
          fail(
            'cancelling an owned, active subscription must succeed',
            outcome,
          );
        const row = billingRows(world).find(
          (r) => r.id.toHexString() === snapshot.id.toHexString(),
        );
        if (row.status !== 'PAID' || !row.cancelledAt)
          fail('scheduled cancellation must retain PAID status and record cancelledAt');
        if (row.tokenBalance !== snapshot.tokenBalance)
          fail('cancellation changed the token balance');
      }
      return;
    }

    case 'expire': {
      // Advance "now" by moving every expAt back in time rather than mutating the clock:
      // equivalent for the job, and keeps the model's createdAt ordering intact.
      for (const doc of world.billingCol.docs.values()) {
        if (doc.expAt != null) {
          const expAt = new Date(parseTimestamp(doc.expAt).getTime() - op.advanceDays * DAY_MS);
          Object.assign(doc, storeDates({ expAt }, doc.expAt instanceof Date));
        }
      }
      const beforeStatuses = new Map(
        billingRows(world).map((r) => [r.id.toHexString(), r.status]),
      );
      const expiredEventsBefore = world.rabbit.byKey(
        'billing.subscription_expired',
      ).length;
      await (
        world.billingService as unknown as { checkExpirations(): Promise<void> }
      ).checkExpirations();
      log.push(`${describe}ran`);
      const now = Date.now();
      let newlyExpired = 0;
      for (const row of billingRows(world)) {
        const was = beforeStatuses.get(row.id.toHexString());
        if (was !== row.status) {
          // An unpaid renewal / plan-change request older than 5 hours is
          // cancelled by the same job (it then no longer blocks a new one).
          if ((was === 'DRAFT' || was === 'PENDING') && row.status === 'CANCELLED') {
            const unpaid = !paymentRows(world).some(
              (p) => String(p.billingId) === row.id.toHexString(),
            );
            const old =
              row.createdAt != null &&
              createdTime(row) < now - 5 * 60 * 60 * 1000;
            if (
              !['RENEWAL', 'PLAN_CHANGE'].includes(row.billingState) ||
              !unpaid ||
              !old
            )
              fail('expiry job cancelled a request that was paid, recent, or not a request');
            continue;
          }
          newlyExpired += 1;
          if (was !== 'PAID' || row.status !== 'EXPIRED')
            fail(`expiry job changed ${was} -> ${row.status}`);
          if (row.expAt == null || parseTimestamp(row.expAt).getTime() > now)
            fail('expiry job expired a row that is not past due');
        }
      }
      const emitted =
        world.rabbit.byKey('billing.subscription_expired').length -
        expiredEventsBefore;
      if (emitted !== newlyExpired)
        fail(
          `expiry job emitted ${emitted} expired events for ${newlyExpired} newly expired rows`,
        );
      // Re-running must be a no-op (idempotent job).
      const afterFirst = freeze(world);
      const emittedAfterFirst = world.rabbit.published.length;
      await (
        world.billingService as unknown as { checkExpirations(): Promise<void> }
      ).checkExpirations();
      if (
        freeze(world).replace(/"updatedAt":"[^"]*"/g, '') !==
          afterFirst.replace(/"updatedAt":"[^"]*"/g, '') ||
        world.rabbit.published.length !== emittedAfterFirst
      ) {
        fail(
          'running the expiry job twice changed state or re-published events',
        );
      }
      // One expired-event per subscription expiry: never two for the same subscription in a row.
      return;
    }

    case 'duplicateEvent': {
      const event = run.eventsSeen[run.eventsSeen.length - 1];
      const rowsBefore = billingRows(world).length;
      const published = world.rabbit.published.length;
      await world.billingService.recordFromApproval(event);
      log.push(`${describe}done`);
      if (billingRows(world).length !== rowsBefore)
        fail('replaying an already-processed event created a billing row');
      if (world.rabbit.published.length !== published)
        fail('replaying an already-processed event published again');
      return;
    }

    case 'newEvent': {
      // A fresh subscription.approved for the SAME subscription in the same month is, by
      // BillingRepository.createIfNotExists, treated as a duplicate (period dedupe).
      const event = makeApprovedEvent({
        subscriptionId: SUB,
        userId: OWNER,
        tokensGranted: initialTokens,
        tokenBalance: initialTokens,
        startAt: run.eventsSeen[0].startAt,
        expAt: run.eventsSeen[0].expAt,
      });
      const rowsBefore = billingRows(world).length;
      await world.billingService.recordFromApproval(event);
      log.push(`${describe}done`);
      if (billingRows(world).length !== rowsBefore)
        fail(
          'second approval event for the same subscription+period must be deduplicated',
        );
      return;
    }
  }
}

const previousBalance = (snapshot: any): number => snapshot?.tokenBalance ?? 0;

function checkInvariants(world: World, step: string): void {
  const violations = [...dataViolations(world), ...tokenChainViolations(world)];
  // Approved requests must carry the balance they were approved with.
  for (const row of billingRows(world)) {
    if (
      row.status === 'PAID' &&
      row.billingState &&
      row.billingState !== 'CREATE' &&
      row.tokenBalance == null
    ) {
      violations.push(
        `billing ${row.id.toHexString()}: PAID ${row.billingState} without tokenBalance`,
      );
    }
  }
  if (violations.length) {
    throw new Error(
      `after ${step}: ${violations.join('; ')}\nworld: ${describeWorld(world)}`,
    );
  }
}

async function runSequence(
  operations: Operation[],
  options: { initialTokens: number; expiresInDays: number; yields: number[] },
): Promise<void> {
  const world = createWorld({ yields: options.yields });
  try {
    world.planApi.respondWithPlans(Object.values(PLANS));
    const event = await seedSubscription(world, {
      subscriptionId: SUB,
      userId: OWNER,
      planId: 'plan-a',
      tier: 'Standard',
      tokensGranted: options.initialTokens,
      tokenBalance: options.initialTokens,
      startAt: new Date().toISOString(),
      expAt: new Date(
        Date.now() + options.expiresInDays * DAY_MS,
      ).toISOString(),
    });
    const run: Run = { world, log: [], eventsSeen: [event] };
    checkInvariants(world, 'seed');

    for (const op of operations) {
      try {
        await applyOperation(run, op, options.initialTokens);
        checkInvariants(world, JSON.stringify(op));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${message}\nsequence so far:\n  ${run.log.join('\n  ')}`,
        );
      }
    }
  } finally {
    world.dispose();
  }
}

describe('fuzz: billing lifecycle state machine', () => {
  // Freeze the clock: expiry compares expAt with "now", and a real clock would make
  // sequences with expAt == now flip between "due" and "not due" from one run to the next.
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-06-15T12:00:00.000Z') });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('every operation sequence stays consistent, controlled and idempotent', async () => {
    await assertProperty(
      'state machine: random operation sequences preserve all lifecycle invariants',
      fc.asyncProperty(
        operationSequenceArb,
        fc.integer({ min: 0, max: 1_000 }),
        fc.integer({ min: -5, max: 60 }),
        yieldScheduleArb,
        async (operations, initialTokens, expiresInDays, yields) => {
          await runSequence(operations, {
            initialTokens,
            expiresInDays,
            yields,
          });
        },
      ),
      'sequence',
    );
  });

  it('token balance equals the sum of approved credits along any approve-only history', async () => {
    await assertProperty(
      'token balance: renew/approve cycles add exactly the plan credit',
      fc.asyncProperty(
        fc.integer({ min: 0, max: 500 }),
        fc.array(fc.constantFrom('renew', 'change'), {
          minLength: 1,
          maxLength: 8,
        }),
        async (initialTokens, cycles) => {
          const world = createWorld();
          try {
            world.planApi.respondWithPlans(Object.values(PLANS));
            await seedSubscription(world, {
              subscriptionId: SUB,
              userId: OWNER,
              planId: 'plan-a',
              tokensGranted: initialTokens,
              tokenBalance: initialTokens,
            });
            let expected = initialTokens;
            let currentPlan = 'plan-a';
            for (const cycle of cycles) {
              let credit: number;
              let result: any;
              if (cycle === 'renew') {
                result = await world.billingService.requestRenewal(OWNER, SUB);
                credit = currentPlan === 'plan-a' ? 100 : 600;
              } else {
                const target = currentPlan === 'plan-a' ? 'plan-b' : 'plan-a';
                result = await world.billingService.requestPlanChange(
                  OWNER,
                  'GARAGE',
                  SUB,
                  target,
                );
                credit = target === 'plan-a' ? 100 : 600;
                currentPlan = target;
              }
              if (result.breakdown.projectedTotalTokens !== expected + credit) {
                throw new Error(
                  `projection ${result.breakdown.projectedTotalTokens} != ${expected} + ${credit}`,
                );
              }
              await world.paymentService.submitPayment(OWNER, {
                billingId: result.billing.id,
                transactionHash: '0xabc',
              });
              const approved = await world.billingService.approveRequest(
                result.billing.id,
                'admin-1',
              );
              expected += credit;
              if (approved.tokenBalance !== expected) {
                throw new Error(
                  `balance ${approved.tokenBalance} != expected ${expected}`,
                );
              }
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
