import { BillingRepository } from '../../src/repository/billing.repository';


const originalTtl = process.env.BILLING_HISTORY_CACHE_TTL_SECONDS;
beforeEach(() => {
  delete process.env.BILLING_HISTORY_CACHE_TTL_SECONDS;
});
afterEach(() => {
  if (originalTtl === undefined) delete process.env.BILLING_HISTORY_CACHE_TTL_SECONDS;
  else process.env.BILLING_HISTORY_CACHE_TTL_SECONDS = originalTtl;
});

test.each([
  ['60', 60],
  ['0', 10],
  ['-1', 10],
  ['1.5', 10],
  ['invalid', 10],
  ['', 10],
] as const)('handles TTL setting %s', async (raw, seconds) => {
  process.env.BILLING_HISTORY_CACHE_TTL_SECONDS = raw;
  const { repo, ttl } = setup();
  await repo.mobileHistory('alice');
  expect(ttl).toHaveBeenCalledWith(seconds);
});

function setup() {
  const values = new Map<string, unknown>();
  const row = { userId: 'alice', id: '0123456789abcdef01234567', tokenBalance: 2 };
  const mongo = {
    findOneBy: jest.fn(),
    findOneAndUpdate: jest.fn().mockResolvedValue(row),
  };
  const ttl = jest.fn();
  const redis = {
    get: jest.fn(async (key: string) => values.get(key)),
    setIfAbsent: async (key: string, marker: string) => {
      if (values.has(key)) return false;
      values.set(key, marker);
      return true;
    },
    del: async (key: string) => values.delete(key),
    getClient: () => ({
      eval: async (_: string, n: number, key: string, marker: string, rows: string, seconds: number) => {
        ttl(seconds);
        if (values.get(key) === JSON.parse(marker)) values.set(key, JSON.parse(rows));
      },
    }),
  };
  const repo = new BillingRepository(mongo as never, redis as never);
  const read = jest.spyOn(repo, 'findByUserId').mockResolvedValue([row] as never);
  return { repo, read, redis, row, ttl };
}

test('reuses history for the same user and rejects mismatched owners', async () => {
  const { repo, read, redis, row } = setup();
  await repo.mobileHistory('alice');
  expect(await repo.mobileHistory('alice')).toEqual([row]);
  expect(read).toHaveBeenCalledTimes(1);
  redis.get.mockResolvedValueOnce([row]);
  read.mockResolvedValueOnce([]);
  expect(await repo.mobileHistory('bob')).toEqual([]);
  expect(read).toHaveBeenLastCalledWith('bob');
});

test('payment submission and token consumption invalidate history', async () => {
  const { repo, read, row } = setup();
  jest.spyOn(repo, 'findById').mockResolvedValue(row as never);
  await repo.mobileHistory('alice');
  await repo.submitDraftRequest(row.id);
  await repo.mobileHistory('alice');
  await repo.consumeTokens(row.id, new Date(), 1);
  await repo.mobileHistory('alice');
  expect(read).toHaveBeenCalledTimes(3);
});

test('a write during a cache miss prevents stale refill', async () => {
  const { repo, read, row } = setup();
  read.mockImplementationOnce(async () => {
    await repo.consumeTokens(row.id, new Date(), 1);
    return [row] as never;
  });
  await repo.mobileHistory('alice');
  await repo.mobileHistory('alice');
  expect(read).toHaveBeenCalledTimes(2);
});

test('falls back to MongoDB on Redis failure', async () => {
  const { repo, redis, row } = setup();
  redis.get.mockRejectedValueOnce(new Error('offline'));
  expect(await repo.mobileHistory('alice')).toEqual([row]);
});
