import { storeDates } from '../../../src/utils/response.util';
import { ObjectId } from 'mongodb';
import type { UploadableFile } from '../../../src/utils/s3.service';

/**
 * In-memory stand-ins for every external dependency. Nothing here opens a
 * socket: the fuzz suite can never touch MongoDB, Redis, RabbitMQ, S3,
 * OneSignal or the plan service.
 *
 * The REAL BillingRepository / PaymentRepository run on top of
 * FakeMongoCollection, so their query + mapping code is exercised too.
 */

/** Monotonic clock so createdAt ordering is total and independent of jest fake timers. */
export class SeqClock {
  private seq = 0;
  next(): Date {
    this.seq += 1;
    return new Date(Date.UTC(2020, 0, 1) + this.seq * 1000);
  }
}

/**
 * Injects scheduling points into every fake I/O call. Concurrent operations
 * therefore interleave the way real network I/O does, instead of each call
 * completing atomically. A seeded list of yield counts keeps interleavings
 * reproducible.
 */
export class Scheduler {
  private index = 0;
  constructor(private readonly yields: number[] = [1]) {}

  async tick(): Promise<void> {
    const count = this.yields.length
      ? this.yields[this.index++ % this.yields.length]
      : 0;
    for (let i = 0; i < count; i += 1) {
      await Promise.resolve();
    }
  }
}

type Doc = Record<string, unknown> & {
  id?: ObjectId;
  createdAt?: Date | string;
  updatedAt?: Date | string;
};

const comparable = (value: unknown): number | undefined =>
  value instanceof Date
    ? value.getTime()
    : typeof value === 'number'
      ? value
      : undefined;

type RangeQuery = {
  $gt?: unknown;
  $gte?: unknown;
  $lt?: unknown;
  $lte?: unknown;
};

/** The comparison operators the repositories use ($gt, $gte, $lt, $lte). */
const isOperatorQuery = (wanted: unknown): wanted is RangeQuery =>
  wanted !== null &&
  typeof wanted === 'object' &&
  !(wanted instanceof ObjectId) &&
  !(wanted instanceof Date) &&
  Object.keys(wanted).every(
    (key) =>
      key === '$gt' || key === '$gte' || key === '$lt' || key === '$lte',
  );

const sameValue = (stored: unknown, wanted: unknown): boolean => {
  if (stored instanceof ObjectId && wanted instanceof ObjectId) {
    return stored.equals(wanted);
  }
  if (stored instanceof Date && wanted instanceof Date) {
    return stored.getTime() === wanted.getTime();
  }
  if (isOperatorQuery(wanted)) {
    const value = comparable(stored);
    if (value === undefined) {
      return false;
    }
    const bound = (op: keyof RangeQuery, ok: (limit: number) => boolean) => {
      if (wanted[op] === undefined) {
        return true;
      }
      const limit = comparable(wanted[op]);
      return limit !== undefined && ok(limit);
    };
    return (
      bound('$gt', (limit) => value > limit) &&
      bound('$gte', (limit) => value >= limit) &&
      bound('$lt', (limit) => value < limit) &&
      bound('$lte', (limit) => value <= limit)
    );
  }
  // A MongoDB null query also matches an absent field.
  return wanted === null ? stored == null : stored === wanted;
};

/** The subset of TypeORM's MongoRepository the repositories use. */
export class FakeMongoCollection<T extends Doc> {
  readonly docs = new Map<string, T>();
  failNext?: Error;
  saveCount = 0;
  /** Number of read queries issued (find/findOneBy). */
  queryCount = 0;

  constructor(
    private readonly clock: SeqClock,
    private readonly scheduler: Scheduler,
    private readonly stampUpdatedAt = false,
    /** Fields with a unique index: a save that duplicates one fails with code 11000. */
    private readonly uniqueFields: string[] = [],
  ) {}

  create(partial: Partial<T>): T {
    return { ...partial } as T;
  }

  merge(entity: T, ...partials: Array<Partial<T>>): T {
    for (const partial of partials) {
      for (const [key, value] of Object.entries(partial)) {
        // TypeORM's merge skips undefined values.
        if (value !== undefined) {
          (entity as Doc)[key] = value;
        }
      }
    }
    return entity;
  }

  async save(entity: T): Promise<T> {
    await this.scheduler.tick();
    this.throwIfFailing();
    if (!entity.id) {
      entity.id = new ObjectId();
      Object.assign(entity, storeDates({ createdAt: this.clock.next() }, typeof entity.createdAt !== 'string'));
    }
    if (this.stampUpdatedAt) {
      Object.assign(entity, storeDates({ updatedAt: this.clock.next() }, typeof entity.createdAt !== 'string'));
    }
    this.throwIfDuplicate(entity);
    this.saveCount += 1;
    // Whole-document write: concurrent read-modify-write cycles lose updates
    // exactly as they would against the real collection.
    this.docs.set(entity.id.toHexString(), { ...entity });
    return { ...entity };
  }

  async insertOne({ _id, ...fields }: Record<string, unknown>): Promise<void> {
    await this.scheduler.tick();
    this.throwIfFailing();
    const id = _id as ObjectId;
    if (this.docs.has(id.toHexString())) {
      throw Object.assign(new Error('Duplicate _id'), { code: 11000 });
    }
    this.docs.set(id.toHexString(), { ...fields, id } as unknown as T);
    this.saveCount += 1;
  }

  async find(options?: { where?: Record<string, unknown> }): Promise<T[]> {
    this.queryCount += 1;
    await this.scheduler.tick();
    this.throwIfFailing();
    return [...this.docs.values()]
      .filter((doc) => this.matches(doc, options?.where))
      .map((doc) => ({ ...doc }));
  }

  async findOneBy(where: Record<string, unknown>): Promise<T | null> {
    const [first] = await this.find({ where });
    return first ?? null;
  }

  /** find + count, with the order / skip / take paging the repositories use. */
  async findAndCount(options: {
    where?: Record<string, unknown>;
    order?: Record<string, 'ASC' | 'DESC'>;
    skip?: number;
    take?: number;
  }): Promise<[T[], number]> {
    const matching = await this.find({ where: options.where });
    const [field, direction] = Object.entries(options.order ?? {})[0] ?? [];
    if (field) {
      const sign = direction === 'DESC' ? -1 : 1;
      matching.sort(
        (a, b) =>
          sign *
          ((comparable((a as Doc)[field]) ?? 0) -
            (comparable((b as Doc)[field]) ?? 0)),
      );
    }
    const skip = options.skip ?? 0;
    const page = matching.slice(
      skip,
      options.take === undefined ? undefined : skip + options.take,
    );
    return [page, matching.length];
  }

  /**
   * Atomic match-and-update, as MongoDB's findOneAndUpdate: the match and the
   * write happen with no yield in between, so concurrent callers cannot both
   * pass the filter. Supports the $inc / $set updates the repositories use.
   */
  async findOneAndUpdate(
    query: Record<string, unknown>,
    update: { $inc?: Record<string, number>; $set?: Record<string, unknown> },
    options?: { returnDocument?: 'before' | 'after' },
  ): Promise<Record<string, unknown> | null> {
    await this.scheduler.tick();
    this.throwIfFailing();
    const doc = [...this.docs.values()].find((candidate) =>
      this.matches(candidate, query),
    );
    if (!doc) {
      return null;
    }

    const before = { ...doc };
    for (const [key, by] of Object.entries(update.$inc ?? {})) {
      (doc as Doc)[key] = (((doc as Doc)[key] as number) ?? 0) + by;
    }
    for (const [key, value] of Object.entries(update.$set ?? {})) {
      (doc as Doc)[key] = value;
    }
    this.saveCount += 1;

    const returned = options?.returnDocument === 'after' ? doc : before;
    const { id, ...rest } = returned;
    return { _id: id, ...rest };
  }

  async deleteOne(query: Record<string, unknown>): Promise<void> {
    await this.scheduler.tick();
    this.throwIfFailing();
    for (const [key, doc] of this.docs) {
      if (this.matches(doc, query)) {
        this.docs.delete(key);
        return;
      }
    }
  }

  private throwIfDuplicate(entity: T): void {
    for (const field of this.uniqueFields) {
      const clash = [...this.docs.values()].some(
        (doc) =>
          (doc as Doc)[field] === (entity as Doc)[field] &&
          !(doc.id && entity.id && doc.id.equals(entity.id)),
      );
      if (clash) {
        throw Object.assign(new Error(`E11000 duplicate key: ${field}`), {
          code: 11000,
        });
      }
    }
  }

  private matches(doc: T, where?: Record<string, unknown>): boolean {
    if (!where) {
      return true;
    }
    return Object.entries(where).every(([key, wanted]) => {
      if (key === '$or' && Array.isArray(wanted)) {
        return wanted.some((clause) => this.matches(doc, clause));
      }
      if (wanted && typeof wanted === 'object' && '$in' in wanted && Array.isArray(wanted.$in)) {
        return wanted.$in.some(item => sameValue(doc[key], item));
      }
      const field = key === '_id' ? 'id' : key;
      return sameValue((doc as Doc)[field], wanted);
    });
  }

  private throwIfFailing(): void {
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
  }
}

/** JSON round-trip, like a real broker/cache would do. Throws on unserialisable values. */
const throughJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export class FakeRedis {
  readonly store = new Map<string, string>();
  readonly delCalls: string[] = [];
  readonly getCalls: string[] = [];
  /** 'down' makes every call reject like an unreachable server. */
  mode: 'up' | 'down' = 'up';
  /** Per-operation failure switches for targeted fault injection. */
  failOps = new Set<'get' | 'set' | 'del'>();

  constructor(private readonly scheduler: Scheduler) {}

  private async guard(op: 'get' | 'set' | 'del'): Promise<void> {
    await this.scheduler.tick();
    if (this.mode === 'down' || this.failOps.has(op)) {
      throw new Error(`Redis ${op} failed: connection refused`);
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    this.getCalls.push(key);
    await this.guard('get');
    const value = this.store.get(key);
    // Mirrors RedisService.get: malformed JSON throws.
    return value ? (JSON.parse(value) as T) : undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.guard('set');
    this.store.set(key, JSON.stringify(value));
  }

  /** SET NX: the check and the write happen in one step, like Redis. TTL is not modelled. */
  async setIfAbsent(
    key: string,
    value: unknown,
    _ttlSeconds: number,
  ): Promise<boolean> {
    await this.guard('set');
    if (this.store.has(key)) {
      return false;
    }
    this.store.set(key, JSON.stringify(value));
    return true;
  }

  async del(key: string): Promise<void> {
    this.delCalls.push(key);
    await this.guard('del');
    this.store.delete(key);
  }

  /** Plant raw (possibly malformed) cache content. */
  plant(key: string, raw: string): void {
    this.store.set(key, raw);
  }
}

export interface Published {
  routingKey: string;
  payload: any;
}

export class FakeRabbit {
  readonly published: Published[] = [];
  failPublish = false;
  private handler?: (payload: unknown) => Promise<void> | void;
  subscription?: { queue: string; routingKey: string };

  async publishConfirmed(routingKey: string, payload: unknown): Promise<void> {
    this.publish(routingKey, payload);
  }

  publish(routingKey: string, payload: unknown): void {
    if (this.failPublish) {
      throw new Error('RabbitMQ channel is not initialized');
    }
    this.published.push({ routingKey, payload: throughJson(payload) });
  }

  async subscribe(
    queue: string,
    routingKey: string,
    handler: (payload: unknown) => Promise<void> | void,
  ): Promise<void> {
    this.subscription = { queue, routingKey };
    this.handler = handler;
  }

  /** Deliver a message the way RabbitMQService would after JSON.parse. */
  async deliver(payload: unknown): Promise<void> {
    if (!this.handler) {
      throw new Error('no consumer registered');
    }
    await this.handler(payload);
  }

  byKey(routingKey: string): Published[] {
    return this.published.filter((entry) => entry.routingKey === routingKey);
  }
}

export interface NotifyCall {
  externalUserId: string;
  heading: string;
  content: string;
  data: Record<string, unknown>;
}

export class FakeOneSignal {
  readonly calls: NotifyCall[] = [];
  /** Contract of the real service is "never throws"; keep the fake honest. */
  async notify(input: NotifyCall): Promise<void> {
    this.calls.push(input);
  }
}

export class FakeS3 {
  readonly uploads: UploadableFile[] = [];
  failUpload?: Error;

  async uploadPaymentReceipt(
    file: UploadableFile,
  ): Promise<{ receiptKey: string; receiptUrl: string }> {
    if (this.failUpload) {
      throw this.failUpload;
    }
    this.uploads.push(file);
    const key = `billing-receipts/fuzz/${this.uploads.length}`;
    return {
      receiptKey: key,
      receiptUrl: `https://receipts.fuzz.invalid/${key}`,
    };
  }
}

export interface FakeResponseInit {
  status?: number;
  body?: unknown;
  /** Raw text body; wins over `body` (use for malformed JSON). */
  text?: string;
}

/** Controllable stand-in for global fetch, used for the plan service catalog. */
export class FakePlanService {
  readonly requests: string[] = [];
  /** What the next /store/plans call returns. */
  next: FakeResponseInit | 'network-error' | 'hang' = { body: { plans: [] } };
  /** Signals the service passed to fetch (to prove it can give up on a stalled upstream). */
  readonly signals: Array<AbortSignal | undefined> = [];
  private original?: typeof fetch;

  install(): void {
    this.original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      this.requests.push(String(url));
      this.signals.push(init?.signal ?? undefined);
      if (this.next === 'hang') {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(
              Object.assign(new Error('The operation was aborted'), {
                name: 'AbortError',
              }),
            ),
          );
        });
      }
      if (this.next === 'network-error') {
        throw new TypeError('fetch failed');
      }
      const { status = 200, body, text } = this.next;
      const payload = text ?? (body === undefined ? '' : JSON.stringify(body));
      return {
        status,
        ok: status >= 200 && status < 300,
        text: async () => payload,
      } as unknown as Response;
    }) as typeof fetch;
  }

  restore(): void {
    if (this.original) {
      globalThis.fetch = this.original;
    }
  }

  respondWithPlans(plans: unknown[]): void {
    this.next = { status: 200, body: { plans } };
  }
}
