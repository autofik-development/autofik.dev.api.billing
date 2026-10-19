import fc from 'fast-check';

/**
 * Run counts and seed are configurable so the same suite is cheap in CI and
 * deep when hunting:
 *
 *   FUZZ_NUM_RUNS=2000 npm run test:fuzz     # deeper run
 *   FUZZ_SEED=123456   npm run test:fuzz     # replay a reported failure
 *   FUZZ_SEED=random   npm run test:fuzz     # explore new inputs
 *
 * The default seed is fixed, so CI is deterministic. fast-check prints the seed,
 * the path and the shrunk counterexample on failure; pass FUZZ_SEED (and
 * optionally FUZZ_PATH) to replay it.
 */
const DEFAULT_SEED = 20261003;

const parsePositiveInt = (
  raw: string | undefined,
  fallback: number,
): number => {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export const FUZZ_NUM_RUNS = parsePositiveInt(process.env.FUZZ_NUM_RUNS, 100);

export const FUZZ_SEED: number =
  process.env.FUZZ_SEED === 'random'
    ? Math.floor(Math.random() * 2 ** 31)
    : parsePositiveInt(process.env.FUZZ_SEED, DEFAULT_SEED);

// Property tests run many iterations inside one jest test: scale the per-test timeout with the run count.
jest.setTimeout(Math.max(30_000, FUZZ_NUM_RUNS * 200));

export type FuzzCost = 'cheap' | 'service' | 'http' | 'sequence';

const COST_FACTOR: Record<FuzzCost, number> = {
  cheap: 4, // pure functions / single service call
  service: 1, // service graph over in-memory fakes
  http: 0.4, // full Nest app + supertest
  sequence: 0.3, // multi-operation state machines
};

/** Parameters for fc.assert, scaled by how expensive one run is. */
export function fuzzParams<T>(
  cost: FuzzCost = 'service',
  extra: fc.Parameters<T> = {},
): fc.Parameters<T> {
  return {
    seed: FUZZ_SEED,
    numRuns: Math.max(10, Math.round(FUZZ_NUM_RUNS * COST_FACTOR[cost])),
    path: process.env.FUZZ_PATH || undefined,
    endOnFailure: false,
    ...extra,
  };
}

/**
 * Runs a property and, on failure, throws an error naming the property and
 * carrying everything needed to replay it: seed, path, the shrunk
 * counterexample and the underlying assertion message.
 */
export async function assertProperty<T>(
  name: string,
  property: fc.IAsyncPropertyWithHooks<T> | fc.IPropertyWithHooks<T>,
  cost: FuzzCost = 'service',
  extra: fc.Parameters<T> = {},
): Promise<void> {
  const details = await fc.check(
    property as fc.IAsyncProperty<T>,
    fuzzParams(cost, extra),
  );
  if (!details.failed) {
    return;
  }

  const cause =
    details.errorInstance instanceof Error
      ? details.errorInstance.message
      : String(details.errorInstance ?? 'property returned false');
  throw new Error(
    [
      `[fuzz property: ${name}]`,
      `cause: ${cause}`,
      `seed: ${details.seed}  (replay: FUZZ_SEED=${details.seed} FUZZ_PATH=${details.counterexamplePath})`,
      `runs before failure: ${details.numRuns}, shrinks: ${details.numShrinks}`,
      `shrunk counterexample: ${fc.stringify(details.counterexample)}`,
    ].join('\n'),
  );
}
