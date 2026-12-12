import { createdTime, parseTimestamp } from '../../../src/utils/response.util';
import { INestApplication, Logger, Module, NestModule } from '@nestjs/common';
import type { MiddlewareConsumer } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ObjectId } from 'mongodb';
import request from 'supertest';
import { AppModule } from '../../../src/app.module';
import { SubscriptionEventConsumer } from '../../../src/consumer/subscription-event.consumer';
import {
  AdminBillingController,
  AdminTokenAttemptController,
  BillingController,
  BillingPaymentController,
  HealthController,
  InternalBillingController,
} from '../../../src/controller';
import type { SubscriptionApprovedEvent } from '../../../src/entities/subscription-event.entity';
import { MicroserviceTokenSdk } from '../../../src/graphql/context/microservice-token-sdk';
import { BillingRepository } from '../../../src/repository/billing.repository';
import { PaymentRepository } from '../../../src/repository/payment.repository';
import { TokenAttemptRepository } from '../../../src/repository/token-attempt.repository';
import { TokenUsageRepository } from '../../../src/repository/token-usage.repository';
import { BillingService } from '../../../src/service/billing.service';
import { InternalBillingService } from '../../../src/service/internal-billing.service';
import { PlanService } from '../../../src/service/plan.service';
import { PaymentService } from '../../../src/service/payment.service';
import { GlobalExceptionFilter } from '../../../src/utils/global-exception.filter';
import { OneSignalService } from '../../../src/utils/one-signal.service';
import { RabbitMQService } from '../../../src/utils/rabbitmq.service';
import { RedisService } from '../../../src/utils/redis.service';
import { S3Service } from '../../../src/utils/s3.service';
import type {
  PaymentNotice,
  TelegramService,
} from '../../../src/service/telegram.service';
import { FUZZ_SERVICE_CODE, FUZZ_SOS_KEY } from './env';
import {
  FakePlanService,
  FakeMongoCollection,
  FakeOneSignal,
  FakeRabbit,
  FakeRedis,
  FakeS3,
  Scheduler,
  SeqClock,
} from './fakes';

/** The fuzz suite asserts on behaviour, not log lines; thousands of runs would drown the output. */
export const silenceLogs = (): void => {
  Logger.overrideLogger(false);
};

/** The header the SOS service's internal routes (ServiceKeyMiddleware) require. */
export const sosKeyHeaders = (): Record<string, string> => ({
  'X-Service-Key': FUZZ_SOS_KEY,
});

export const BILLING_STATUSES = [
  'DRAFT',
  'PENDING',
  'PAID',
  'FAILED',
  'CANCELLED',
  'REFUNDED',
  'EXPIRED',
] as const;
export const BILLING_STATES = ['CREATE', 'RENEWAL', 'PLAN_CHANGE'] as const;
export const PAYMENT_STATUSES = ['PENDING', 'SUCCESS', 'FAILED'] as const;

// ---------------------------------------------------------------------------
// Service graph (real services + real repositories, fake infrastructure)
// ---------------------------------------------------------------------------

export interface World {
  clock: SeqClock;
  scheduler: Scheduler;
  billingCol: FakeMongoCollection<any>;
  paymentCol: FakeMongoCollection<any>;
  tokenUsageCol: FakeMongoCollection<any>;
  tokenAttemptCol: FakeMongoCollection<any>;
  billingRepo: BillingRepository;
  paymentRepo: PaymentRepository;
  tokenUsageRepo: TokenUsageRepository;
  tokenAttemptRepo: TokenAttemptRepository;
  redis: FakeRedis;
  rabbit: FakeRabbit;
  oneSignal: FakeOneSignal;
  s3: FakeS3;
  /** What would have been posted to the admins' Telegram group. */
  telegramNotices: PaymentNotice[];
  planApi: FakePlanService;
  planService: PlanService;
  paymentService: PaymentService;
  billingService: BillingService;
  internalBillingService: InternalBillingService;
  consumer: SubscriptionEventConsumer;
  dispose(): void;
}

export function createWorld(options: { yields?: number[] } = {}): World {
  const clock = new SeqClock();
  const scheduler = new Scheduler(options.yields ?? [1]);
  const billingCol = new FakeMongoCollection<any>(clock, scheduler, true);
  const paymentCol = new FakeMongoCollection<any>(clock, scheduler, false);
  const tokenUsageCol = new FakeMongoCollection<any>(clock, scheduler, false, [
    'requestId',
  ]);
  const tokenAttemptCol = new FakeMongoCollection<any>(clock, scheduler);

  const billingRepo = new BillingRepository(billingCol as any);
  const paymentRepo = new PaymentRepository(paymentCol as any);
  const tokenUsageRepo = new TokenUsageRepository(tokenUsageCol as any);
  const tokenAttemptRepo = new TokenAttemptRepository(tokenAttemptCol as any);
  const redis = new FakeRedis(scheduler);
  const rabbit = new FakeRabbit();
  const oneSignal = new FakeOneSignal();
  const s3 = new FakeS3();
  const planApi = new FakePlanService();
  planApi.install();

  const planService = new PlanService(redis as unknown as RedisService);
  const telegramNotices: PaymentNotice[] = [];
  const telegram = {
    notifyPayment: (notice: PaymentNotice) => {
      telegramNotices.push(notice);
      return Promise.resolve();
    },
  };
  const paymentService = new PaymentService(
    paymentRepo,
    billingRepo,
    s3 as unknown as S3Service,
    telegram as unknown as TelegramService,
  );
  const billingService = new BillingService(
    billingRepo,
    redis as unknown as RedisService,
    rabbit as unknown as RabbitMQService,
    planService,
    paymentService,
    oneSignal as unknown as OneSignalService,
  );
  const internalBillingService = new InternalBillingService(
    billingRepo,
    tokenUsageRepo,
    tokenAttemptRepo,
    redis as unknown as RedisService,
    rabbit as unknown as RabbitMQService,
  );
  const consumer = new SubscriptionEventConsumer(
    rabbit as unknown as RabbitMQService,
    billingService,
  );

  return {
    clock,
    scheduler,
    billingCol,
    paymentCol,
    tokenUsageCol,
    tokenAttemptCol,
    billingRepo,
    paymentRepo,
    tokenUsageRepo,
    tokenAttemptRepo,
    redis,
    rabbit,
    oneSignal,
    s3,
    telegramNotices,
    planApi,
    planService,
    paymentService,
    billingService,
    internalBillingService,
    consumer,
    dispose: () => planApi.restore(),
  };
}

export const billingRows = (world: World): any[] => [
  ...world.billingCol.docs.values(),
];
export const paymentRows = (world: World): any[] => [
  ...world.paymentCol.docs.values(),
];

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export interface PlanFixture {
  id: string;
  tier?: string;
  price?: number;
  currency?: string;
  tokenCredit?: number;
  billingCycle?: string;
  userRole?: string;
  [extra: string]: unknown;
}

export const makeCatalogPlan = (
  plan: PlanFixture,
): Record<string, unknown> => ({
  key: plan.id,
  name: `Plan ${plan.id}`,
  tier: 'Standard',
  price: 20,
  currency: 'usd',
  tokenCredit: 100,
  billingCycle: 'MONTHLY',
  qrImage: `https://qr.fuzz.invalid/${plan.id}.png`,
  deepLink: `khqr://fuzz/${plan.id}`,
  ...plan,
});

export const DAY_MS = 24 * 60 * 60 * 1000;
let eventCounter = 0;

export const makeApprovedEvent = (
  overrides: Partial<SubscriptionApprovedEvent> = {},
): SubscriptionApprovedEvent => {
  eventCounter += 1;
  return {
    eventType: 'subscription.approved',
    eventId: `evt-${eventCounter}`,
    subscriptionId: 'sub-1',
    userId: 'user-1',
    planId: 'plan-a',
    tier: 'Standard',
    amount: 20,
    currency: 'USD',
    transactionId: `txn-${eventCounter}`,
    startAt: new Date(Date.now() - DAY_MS).toISOString(),
    expAt: new Date(Date.now() + 29 * DAY_MS).toISOString(),
    approvedBy: 'admin-1',
    approvedAt: new Date().toISOString(),
    tokensGranted: 100,
    tokenBalance: 100,
    ...overrides,
  };
};

/** Seeds a PAID subscription snapshot through the real consumer path. */
export async function seedSubscription(
  world: World,
  overrides: Partial<SubscriptionApprovedEvent> = {},
): Promise<SubscriptionApprovedEvent> {
  const event = makeApprovedEvent(overrides);
  await world.billingService.recordFromApproval(event);
  return event;
}

// ---------------------------------------------------------------------------
// Gateway identity + HTTP helpers
// ---------------------------------------------------------------------------

export interface GatewayUser {
  uuid?: unknown;
  userId?: unknown;
  role?: unknown;
  otpVerify?: unknown;
  profileVerify?: unknown;
  isLogout?: unknown;
  TokenStatus?: unknown;
  [extra: string]: unknown;
}

export const validGatewayUser = (
  uuid: string,
  role = 'GARAGE',
): GatewayUser => ({
  uuid,
  userId: uuid,
  role,
  otpVerify: true,
  profileVerify: true,
  isLogout: false,
});

/**
 * Node refuses header values outside latin1/visible-ASCII. Real clients send
 * UTF-8 bytes, which the server reads back as latin1 characters - reproduce
 * exactly that, and drop the control characters Node's client would reject.
 */
export const headerSafe = (value: string): string =>
  Buffer.from(value, 'utf8')
    .toString('latin1')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, '');

export const gatewayHeaders = (
  user: GatewayUser,
  serviceCode: string | null = FUZZ_SERVICE_CODE,
): Record<string, string> => {
  const headers: Record<string, string> = {
    'user-context': headerSafe(JSON.stringify({ user })),
    authorization: 'Bearer fuzz-token-not-a-secret',
  };
  if (serviceCode !== null) {
    headers['service-code'] = headerSafe(serviceCode);
  }
  return headers;
};

const CONTROLLERS = [
  BillingController,
  AdminBillingController,
  BillingPaymentController,
  HealthController,
  InternalBillingController,
  AdminTokenAttemptController,
];

/**
 * Same controllers, same AuthMiddleware route table as AppModule - the route
 * table is borrowed from AppModule.configure so the two cannot drift - but
 * wired to the in-memory world instead of Mongo/Redis/RabbitMQ.
 */
export async function createHttpApp(world: World): Promise<INestApplication> {
  @Module({
    controllers: CONTROLLERS,
    providers: [
      MicroserviceTokenSdk,
      { provide: BillingService, useValue: world.billingService },
      { provide: PaymentService, useValue: world.paymentService },
      { provide: BillingRepository, useValue: world.billingRepo },
      { provide: PaymentRepository, useValue: world.paymentRepo },
      { provide: TokenUsageRepository, useValue: world.tokenUsageRepo },
      { provide: TokenAttemptRepository, useValue: world.tokenAttemptRepo },
      {
        provide: InternalBillingService,
        useValue: world.internalBillingService,
      },
      { provide: SubscriptionEventConsumer, useValue: world.consumer },
    ],
  })
  class FuzzAppModule implements NestModule {
    configure(consumer: MiddlewareConsumer): void {
      AppModule.prototype.configure.call(this, consumer);
    }
  }

  const moduleRef = await Test.createTestingModule({
    imports: [FuzzAppModule],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.useGlobalFilters(new GlobalExceptionFilter());
  // Listen once on an ephemeral loopback port. Without this supertest opens (and
  // then leaves in TIME_WAIT) a fresh connection per request, which exhausts the
  // OS port range during deep runs (FUZZ_NUM_RUNS in the thousands).
  await app.listen(0, '127.0.0.1');
  return app;
}

export const http = (app: INestApplication) =>
  request(app.getHttpServer() as Parameters<typeof request>[0]);

/** Encodes an arbitrary string as a single URL path segment (lone surrogates cannot be URL-encoded). */
export const seg = (value: string): string =>
  encodeURIComponent(
    Array.from(value, (char) => {
      const code = char.charCodeAt(0);
      return char.length === 1 && code >= 0xd800 && code <= 0xdfff ? '�' : char;
    }).join(''),
  );

// ---------------------------------------------------------------------------
// Response contract
// ---------------------------------------------------------------------------

export interface HttpResult {
  status: number;
  body: any;
}

/** Throws a descriptive Error when the response does not follow the project's envelope. */
export function assertEnvelope(result: HttpResult, context = ''): void {
  const where = context ? ` [${context}]` : '';
  const { status, body } = result;
  const isRecord = body !== null && typeof body === 'object';
  if (!isRecord) {
    throw new Error(
      `${where} response body is not a JSON object (status ${status}): ${String(body).slice(0, 200)}`,
    );
  }
  if (status >= 200 && status < 300) {
    const ok =
      body.status === 'success' &&
      typeof body.message === 'string' &&
      typeof body.code === 'string' &&
      'data' in body;
    if (!ok) {
      throw new Error(
        `${where} malformed success envelope (status ${status}): ${JSON.stringify(body).slice(0, 300)}`,
      );
    }
    return;
  }
  const ok =
    body.status === 'error' &&
    typeof body.message === 'string' &&
    typeof body.code === 'string' &&
    body.data === null;
  if (!ok) {
    throw new Error(
      `${where} malformed error envelope (status ${status}): ${JSON.stringify(body).slice(0, 300)}`,
    );
  }
}

/** Client-caused input must never surface as a 5xx. */
export function assertNoServerError(result: HttpResult, context = ''): void {
  if (result.status >= 500) {
    throw new Error(
      `[${context}] unexpected ${result.status}: ${JSON.stringify(result.body).slice(0, 300)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Global data invariants (must hold after ANY sequence of operations)
// ---------------------------------------------------------------------------

const isFiniteNonNegative = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === 'number' && Number.isFinite(value) && value >= 0);

const isValidDate = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (value instanceof Date && !Number.isNaN(value.getTime())) ||
  (typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) &&
    Number.isFinite(parseTimestamp(value).getTime()));

export function dataViolations(world: World): string[] {
  const violations: string[] = [];
  const rows = billingRows(world);
  const pendingBySubscription = new Map<string, number>();

  for (const row of rows) {
    const label = `billing ${row.id.toHexString()}`;
    if (!(BILLING_STATUSES as readonly string[]).includes(row.status)) {
      violations.push(`${label}: invalid status ${JSON.stringify(row.status)}`);
    }
    if (
      row.billingState !== undefined &&
      row.billingState !== null &&
      !(BILLING_STATES as readonly string[]).includes(row.billingState)
    ) {
      violations.push(
        `${label}: invalid billingState ${JSON.stringify(row.billingState)}`,
      );
    }
    if (typeof row.userId !== 'string' || row.userId.length === 0) {
      violations.push(`${label}: userId is not a non-empty string`);
    }
    if (
      typeof row.amount !== 'number' ||
      !Number.isFinite(row.amount) ||
      row.amount < 0
    ) {
      violations.push(`${label}: invalid amount ${JSON.stringify(row.amount)}`);
    }
    if (typeof row.currency !== 'string' || row.currency.length === 0) {
      violations.push(
        `${label}: invalid currency ${JSON.stringify(row.currency)}`,
      );
    }
    if (!isFiniteNonNegative(row.tokenBalance)) {
      violations.push(
        `${label}: invalid tokenBalance ${JSON.stringify(row.tokenBalance)}`,
      );
    }
    if (!isFiniteNonNegative(row.tokenCredit)) {
      violations.push(
        `${label}: invalid tokenCredit ${JSON.stringify(row.tokenCredit)}`,
      );
    }
    // Legacy records may still contain a BSON Date.
    const paidAt = row.paidAt;
    if (!isValidDate(paidAt) && !(typeof paidAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(paidAt))) {
      violations.push(`${label}: paidAt is not a valid date (${String(paidAt)})`);
    }
    for (const field of [
      'expAt',
      'cancelledAt',
      'createdAt',
      'updatedAt',
    ]) {
      if (!isValidDate(row[field])) {
        violations.push(
          `${label}: ${field} is not a valid Date (${String(row[field])})`,
        );
      }
    }
    for (const field of [
      'subscriptionId',
      'planId',
      'tier',
      'description',
      'billingPeriod',
      'sourceEventId',
      'rejectionReason',
      'cancellationReason',
    ]) {
      const value = row[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        violations.push(`${label}: ${field} is not a string (${typeof value})`);
      }
    }
    if (row.cancelledAt && row.status !== 'EXPIRED' && row.status !== 'PAID') {
      violations.push(
        `${label}: cancelledAt set while status is ${row.status}`,
      );
    }
    if (row.rejectionReason && row.status !== 'FAILED') {
      violations.push(
        `${label}: rejectionReason set while status is ${row.status}`,
      );
    }
    if ((row.status === 'DRAFT' || row.status === 'PENDING') && row.billingState && row.subscriptionId) {
      pendingBySubscription.set(
        row.subscriptionId,
        (pendingBySubscription.get(row.subscriptionId) ?? 0) + 1,
      );
    }
  }

  for (const [subscriptionId, count] of pendingBySubscription) {
    if (count > 1) {
      violations.push(
        `subscription ${subscriptionId}: ${count} simultaneous open requests`,
      );
    }
  }

  const billingIds = new Set(rows.map((row) => row.id.toHexString()));
  for (const payment of paymentRows(world)) {
    const label = `payment ${payment.id.toHexString()}`;
    if (
      !(payment.billingId instanceof ObjectId) ||
      !billingIds.has(payment.billingId.toHexString())
    ) {
      violations.push(`${label}: references a billing that does not exist`);
    }
    if (!(PAYMENT_STATUSES as readonly string[]).includes(payment.status)) {
      violations.push(
        `${label}: invalid status ${JSON.stringify(payment.status)}`,
      );
    }
  }

  return violations;
}

/** Compact, secret-free dump for failure reports. */
export function describeWorld(world: World): string {
  return JSON.stringify(
    billingRows(world).map((row) => ({
      id: row.id.toHexString(),
      sub: row.subscriptionId,
      user: row.userId,
      status: row.status,
      state: row.billingState,
      credit: row.tokenCredit,
      balance: row.tokenBalance,
      exp: row.expAt instanceof Date ? row.expAt.toISOString() : row.expAt,
      cancelled: Boolean(row.cancelledAt),
    })),
  );
}

/**
 * Token chain: an approved request's balance must equal the balance of the
 * snapshot that preceded it plus its own credit. A duplicated approval (or a
 * stale read) breaks this.
 */
export function tokenChainViolations(world: World): string[] {
  const violations: string[] = [];
  const rows = billingRows(world).sort(
    (a, b) => createdTime(a) - createdTime(b),
  );
  for (const row of rows) {
    if (
      row.status !== 'PAID' ||
      !row.billingState ||
      row.billingState === 'CREATE' ||
      row.tokenBalance == null
    ) {
      continue;
    }
    const previous = rows
      .filter(
        (candidate) =>
          candidate.subscriptionId === row.subscriptionId &&
          createdTime(candidate) < createdTime(row) &&
          (candidate.status === 'PAID' || candidate.status === 'EXPIRED'),
      )
      .pop();
    const expected = (previous?.tokenBalance ?? 0) + (row.tokenCredit ?? 0);
    if (row.tokenBalance !== expected) {
      violations.push(
        `billing ${row.id.toHexString()}: tokenBalance ${row.tokenBalance} != previous ${previous?.tokenBalance ?? 0} + credit ${row.tokenCredit ?? 0}`,
      );
    }
  }
  return violations;
}
