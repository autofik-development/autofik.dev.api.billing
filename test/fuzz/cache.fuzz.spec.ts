import './support/env';
import { HttpException } from '@nestjs/common';
import fc from 'fast-check';
import { hostileStringArb } from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  billingRows,
  createWorld,
  makeCatalogPlan,
  paymentRows,
  seedSubscription,
  silenceLogs,
  World,
} from './support/harness';

silenceLogs();

const OWNER = 'user-owner';
const STRANGER = 'user-stranger';
const SUB = 'sub-1';

async function worldWithPendingRequest(): Promise<{
  world: World;
  id: string;
}> {
  const world = createWorld();
  world.planApi.respondWithPlans([
    makeCatalogPlan({ id: 'plan-a', tokenCredit: 100 }),
  ]);
  await seedSubscription(world, {
    subscriptionId: SUB,
    userId: OWNER,
    planId: 'plan-a',
    tokensGranted: 50,
    tokenBalance: 50,
  });
  const request = await world.billingService.requestRenewal(OWNER, SUB);
  await world.paymentService.submitPayment(OWNER, {
    billingId: request.billing.id,
    transactionHash: '0xabc',
  });
  return { world, id: request.billing.id };
}

const cacheKey = (id: string): string => `billing:${id}`;

async function outcomeOf<T>(
  promise: Promise<T>,
): Promise<{ value?: T; error?: unknown }> {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}

describe('fuzz: billing-by-id cache', () => {
  it('treats any malformed / wrongly-shaped cache entry as a miss and serves the database row', async () => {
    await assertProperty(
      'cache: corrupted entries never break reads',
      fc.asyncProperty(
        fc.oneof(
          fc.constantFrom(
            '',
            '{',
            '{bad json',
            'null',
            'false',
            '0',
            '""',
            '[]',
            '{}',
            '123',
            '"str"',
            'true',
            '[1,2]',
            '{"userId":5}',
            '{"userId":null}',
            '{"userId":["user-owner"]}',
            '\u0000',
          ),
          hostileStringArb,
          fc.jsonValue().map((value) => JSON.stringify(value)),
        ),
        async (raw) => {
          const { world, id } = await worldWithPendingRequest();
          try {
            world.redis.plant(cacheKey(id), raw);
            const { value, error } = await outcomeOf(
              world.billingService.findById(OWNER, id),
            );
            if (error) {
              throw new Error(
                `read failed for cache content ${JSON.stringify(raw).slice(0, 80)}: ${String(error)}`,
              );
            }
            if (
              value.id !== id ||
              value.status !== 'PENDING' ||
              value.userId !== OWNER
            ) {
              throw new Error(
                `served ${JSON.stringify(value).slice(0, 120)} instead of the database row`,
              );
            }
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });

  it('keeps ownership checks on the cached path (another user always gets 403)', async () => {
    await assertProperty(
      'cache: ownership on hit and miss',
      fc.asyncProperty(fc.boolean(), async (warm) => {
        const { world, id } = await worldWithPendingRequest();
        try {
          if (warm) await world.billingService.findById(OWNER, id);
          const { error } = await outcomeOf(
            world.billingService.findById(STRANGER, id),
          );
          if (!(error instanceof HttpException) || error.getStatus() !== 403) {
            throw new Error(`stranger got ${String(error)}`);
          }
        } finally {
          world.dispose();
        }
      }),
      'service',
    );
  });

  it('degrades to the database when Redis is unavailable, for reads and for every write', async () => {
    await assertProperty(
      'cache: Redis outage does not fail or corrupt billing operations',
      fc.asyncProperty(
        fc.constantFrom('down', 'get', 'set', 'del'),
        fc.constantFrom('read', 'approve', 'reject', 'cancel', 'updateStatus'),
        async (fault, action) => {
          const { world, id } = await worldWithPendingRequest();
          try {
            if (fault === 'down') world.redis.mode = 'down';
            else world.redis.failOps.add(fault);

            const run = () => {
              switch (action) {
                case 'read':
                  return world.billingService.findById(OWNER, id);
                case 'approve':
                  return world.billingService.approveRequest(id, 'admin');
                case 'reject':
                  return world.billingService.rejectRequest(id, 'no');
                case 'cancel':
                  return world.billingService.cancelSubscription(
                    OWNER,
                    SUB,
                    'bye',
                  );
                default:
                  return world.billingService.updateStatus(id, 'FAILED');
              }
            };
            const { error } = await outcomeOf(run());
            if (error)
              throw new Error(
                `${action} failed during a Redis ${fault} fault: ${String(error)}`,
              );

            // The database result must be complete: state, payment and outbound event agree.
            const row = billingRows(world).find(
              (r) => r.id.toHexString() === id,
            )!;
            if (action === 'approve') {
              if (row.status !== 'PAID' || row.tokenBalance !== 150)
                throw new Error(
                  `approve left ${row.status}/${row.tokenBalance}`,
                );
              if (paymentRows(world)[0].status !== 'SUCCESS')
                throw new Error('payment not marked SUCCESS');
              if (
                world.rabbit.byKey('billing.subscription_renewed').length !== 1
              ) {
                throw new Error(
                  'approval committed but the event was never published',
                );
              }
            }
            if (action === 'reject' && row.status !== 'FAILED')
              throw new Error('reject not applied');
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });

  it('never serves a stale billing after a write, whichever way the id is spelled', async () => {
    await assertProperty(
      'cache: writes invalidate the entry for every id spelling',
      fc.asyncProperty(
        fc.constantFrom('approve', 'reject', 'updateStatus'),
        fc.boolean(),
        async (action, upperCase) => {
          const { world, id } = await worldWithPendingRequest();
          try {
            // Warm the cache the way a client normally would (canonical lowercase id).
            const warm = await world.billingService.findById(OWNER, id);
            if (warm.status !== 'PENDING')
              throw new Error('setup: expected PENDING');

            const spelled = upperCase ? id.toUpperCase() : id;
            if (action === 'approve')
              await world.billingService.approveRequest(spelled, 'admin');
            if (action === 'reject')
              await world.billingService.rejectRequest(spelled, 'no');
            if (action === 'updateStatus')
              await world.billingService.updateStatus(spelled, 'CANCELLED');

            const fresh = await world.billingService.findById(OWNER, id);
            const truth = billingRows(world).find(
              (r) => r.id.toHexString() === id,
            )!.status;
            if (fresh.status !== truth) {
              throw new Error(
                `${action}(${upperCase ? 'UPPERCASE' : 'lowercase'} id) left a stale cache: served ${fresh.status}, database says ${truth}`,
              );
            }
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });

  it('accepts any hex case for lookups and resolves to the same billing', async () => {
    await assertProperty(
      'cache: id case does not change which billing is read',
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 24, maxLength: 24 }),
        async (flips) => {
          const { world, id } = await worldWithPendingRequest();
          try {
            const spelled = id
              .split('')
              .map((char, index) => (flips[index] ? char.toUpperCase() : char))
              .join('');
            const { value, error } = await outcomeOf(
              world.billingService.findById(OWNER, spelled),
            );
            if (error)
              throw new Error(`lookup by ${spelled} failed: ${String(error)}`);
            if (value.id !== id)
              throw new Error('resolved a different billing');
          } finally {
            world.dispose();
          }
        },
      ),
      'service',
    );
  });

  it('stores entries with the documented 60 second TTL', async () => {
    const { world, id } = await worldWithPendingRequest();
    try {
      const sets: Array<number | undefined> = [];
      const original = world.redis.set.bind(world.redis);
      world.redis.set = async (key: string, value: unknown, ttl?: number) => {
        sets.push(ttl);
        return original(key, value);
      };
      await world.billingService.findById(OWNER, id);
      expect(sets).toEqual([60]);
    } finally {
      world.dispose();
    }
  });
});
