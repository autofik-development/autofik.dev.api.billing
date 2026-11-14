import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Billing } from '../entities/billing';
import {
  NewTokenAttempt,
  TokenAttemptPage,
  TokenAttemptResult,
} from '../entities/tokenAttempt';
import {
  BillingVerification,
  TokenConsumption,
  TokensConsumedEvent,
  TokenUsage,
} from '../entities/tokenUsage';
import { BillingRepository } from '../repository/billing';
import { TokenAttemptRepository } from '../repository/tokenAttempt';
import { TokenUsageRepository } from '../repository/tokenUsage';
import { errorMessage } from '../utils/errorUtils';
import {
  assertRequestId,
  assertUserUuid,
  parseTokenAttemptQuery,
  parseUserRoleHeader,
} from '../utils/inputValidation';
import { KeyedMutex } from '../utils/keyedMutex';
import { RabbitMQService } from '../utils/rabbitmqUtils';
import { RedisService } from '../utils/redisUtils';
import { ACTIVE_SNAPSHOT_STATUSES, billingCacheKey } from './billing';
import { PlanService } from './plan';

// Plans change on admin action, so a resolved role can live a while; a failed
// lookup is retried sooner but still not on every request while the catalog
// is down.
const PLAN_ROLE_CACHE_TTL_SECONDS = 300;
const PLAN_ROLE_FAILURE_TTL_SECONDS = 30;

const planRoleCacheKey = (planId: string): string => `plan:role:${planId}`;

/**
 * What the SOS service calls, server to server (see ServiceKeyMiddleware):
 * verify the customer's plan before a job, then cut exactly one token once the
 * job is complete. The customer is the SSO uuid SOS got from verify-token.
 */
@Injectable()
export class InternalBillingService {
  private readonly logger = new Logger(InternalBillingService.name);
  // Serialises one customer's cuts inside this process; the atomic update and
  // the unique requestId index cover other instances.
  private readonly locks = new KeyedMutex();

  constructor(
    private readonly billingRepository: BillingRepository,
    private readonly tokenUsageRepository: TokenUsageRepository,
    private readonly tokenAttemptRepository: TokenAttemptRepository,
    private readonly redisService: RedisService,
    private readonly rabbitMQService: RabbitMQService,
    private readonly planService: PlanService,
  ) {}

  /**
   * Read only: cuts nothing. canUse = PAID, not expired, at least 1 token.
   * callerRole is the optional X-User-Role header: the customer's SSO role as
   * SOS resolved it, which wins over the plan-catalog fallback.
   */
  async verify(
    userId: unknown,
    callerRole?: unknown,
  ): Promise<BillingVerification> {
    assertUserUuid(userId);
    const headerRole = parseUserRoleHeader(callerRole);

    const snapshot = await this.currentSnapshot(userId);
    if (!snapshot) {
      return {
        userId,
        billingId: null,
        planId: null,
        tier: null,
        userRole: headerRole,
        tokenBalance: 0,
        expired: false,
        canUse: false,
      };
    }

    const expired = this.isExpired(snapshot, new Date());
    const tokenBalance = snapshot.tokenBalance ?? 0;

    return {
      userId,
      billingId: snapshot.id,
      planId: snapshot.planId ?? null,
      tier: snapshot.tier ?? null,
      userRole: headerRole ?? (await this.lookupUserRole(snapshot.planId)),
      tokenBalance,
      expired,
      canUse: snapshot.status === 'PAID' && !expired && tokenBalance >= 1,
    };
  }

  // Billing rows don't snapshot the plan's role, so when SOS omits X-User-Role
  // it is read from the plan catalog through a short Redis cache (plans change
  // on admin action, not per job - verify must not put a full-catalog fetch on
  // every SOS job, nor stall repeatedly while the catalog is down). The role is
  // informational: a missing plan or an unreachable catalog must not fail
  // verify (canUse is decided from local data alone).
  private async lookupUserRole(
    planId: string | undefined,
  ): Promise<string | null> {
    if (!planId) {
      return null;
    }

    const cacheKey = planRoleCacheKey(planId);
    const cached = await this.readCachedRole(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const plan = await this.planService.getPlan(planId);
      const role = plan.userRole ?? null;
      await this.writeCachedRole(cacheKey, role, PLAN_ROLE_CACHE_TTL_SECONDS);
      return role;
    } catch (error) {
      this.logger.warn(
        `verify could not resolve userRole planId=${loggedValue(planId) ?? 'none'}: ${errorMessage(error)}`,
      );
      await this.writeCachedRole(cacheKey, null, PLAN_ROLE_FAILURE_TTL_SECONDS);
      return null;
    }
  }

  // undefined = cache miss; null = cached "this plan has no role" (or the last
  // lookup failed), so a role-less plan is a hit instead of a repeated fetch.
  private async readCachedRole(
    key: string,
  ): Promise<string | null | undefined> {
    try {
      const cached = await this.redisService.get<unknown>(key);
      if (cached === null || typeof cached !== 'object') {
        return undefined;
      }
      if (!('userRole' in cached)) {
        return undefined;
      }
      const role: unknown = cached.userRole;
      return typeof role === 'string' ? role : null;
    } catch (error) {
      this.logger.warn(
        `Plan role cache read failed key=${key}: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }

  private async writeCachedRole(
    key: string,
    role: string | null,
    ttlSeconds: number,
  ): Promise<void> {
    try {
      await this.redisService.set(key, { userRole: role }, ttlSeconds);
    } catch (error) {
      this.logger.warn(
        `Plan role cache write failed key=${key}: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Cuts exactly one token after an SOS job completed. The same requestId
   * returns the first result (alreadyProcessed) and never cuts twice. Every
   * call, whatever its outcome, is written to the admin's attempt log.
   */
  async consumeToken(
    userId: unknown,
    requestId: unknown,
  ): Promise<TokenConsumption> {
    try {
      assertUserUuid(userId);
      assertRequestId(requestId);

      const consumption = await this.locks.run(
        `user:${userId.toLowerCase()}`,
        () => this.consumeOne(userId, requestId),
      );
      await this.recordAttempt({
        requestId,
        userId,
        billingId: consumption.billingId,
        result: consumption.alreadyProcessed ? 'ALREADY_PROCESSED' : 'SUCCESS',
        httpStatus: 200,
        message: consumption.alreadyProcessed
          ? 'requestId was already consumed; nothing cut'
          : 'Token consumed successfully',
        balanceBefore: consumption.alreadyProcessed
          ? undefined
          : consumption.tokenBalance + 1,
        balanceAfter: consumption.tokenBalance,
      });
      return consumption;
    } catch (error) {
      await this.recordFailedAttempt(userId, requestId, error);
      throw error;
    }
  }

  /** The admin's view of the attempt log: newest first, filtered, paged. */
  async listAttempts(raw: Record<string, unknown>): Promise<TokenAttemptPage> {
    return this.tokenAttemptRepository.findPage(parseTokenAttemptQuery(raw));
  }

  private async consumeOne(
    userId: string,
    requestId: string,
  ): Promise<TokenConsumption> {
    const previous = await this.tokenUsageRepository.findByRequestId(requestId);
    if (previous) {
      return this.replay(previous, userId);
    }

    // Checked again here, not trusted from an earlier verify: the balance or
    // the expiry may have changed while the SOS job ran.
    const now = new Date();
    const snapshot = await this.currentSnapshot(userId);
    this.assertCanConsume(snapshot, now);

    const reservation = await this.tokenUsageRepository.reserve({
      requestId,
      userId,
      billingId: snapshot.id,
    });
    if (!reservation) {
      // Another instance claimed this requestId between the look-up and the
      // insert.
      const winner = await this.tokenUsageRepository.findByRequestId(requestId);
      if (winner) {
        return this.replay(winner, userId);
      }
      throw new ConflictException('requestId is already being processed');
    }

    const balanceAfter = await this.billingRepository.consumeOneToken(
      snapshot.id,
      now,
    );
    if (balanceAfter === undefined) {
      // Lost the race for the last token (or the plan lapsed): nothing was
      // cut, so free the requestId for a retry and say why.
      await this.tokenUsageRepository.release(reservation.id);
      this.assertCanConsume(await this.currentSnapshot(userId), new Date());
      throw new ConflictException('No tokens left');
    }

    const usage = await this.tokenUsageRepository.complete(
      reservation.id,
      balanceAfter + 1,
      balanceAfter,
      now,
    );

    await this.evictCache(snapshot.id);
    this.publishConsumed(snapshot, requestId, balanceAfter, now);
    this.logger.log(
      `token consumed userId=${userId} billingId=${snapshot.id} requestId=${requestId} balance=${balanceAfter + 1}->${balanceAfter}`,
    );

    return {
      userId,
      billingId: snapshot.id,
      requestId,
      consumed: 1,
      tokenBalance: balanceAfter,
      consumedAt: usage?.consumedAt ?? now.toISOString(),
      alreadyProcessed: false,
    };
  }

  private replay(usage: TokenUsage, userId: string): TokenConsumption {
    if (usage.userId !== userId) {
      throw new ConflictException(
        'requestId was already used for another user',
      );
    }
    if (usage.status !== 'DONE' || usage.balanceAfter === undefined) {
      throw new ConflictException('requestId is already being processed');
    }

    return {
      userId,
      billingId: usage.billingId,
      requestId: usage.requestId,
      consumed: 1,
      tokenBalance: usage.balanceAfter,
      consumedAt: usage.consumedAt ?? usage.createdAt,
      alreadyProcessed: true,
    };
  }

  private assertCanConsume(
    snapshot: Billing | undefined,
    now: Date,
  ): asserts snapshot is Billing {
    if (!snapshot) {
      throw new NotFoundException('No active billing for this user');
    }
    if (snapshot.status !== 'PAID' || this.isExpired(snapshot, now)) {
      throw new ForbiddenException('Plan has expired');
    }
    if ((snapshot.tokenBalance ?? 0) < 1) {
      throw new ConflictException('No tokens left');
    }
  }

  /** The customer's current plan: their latest PAID/EXPIRED billing. */
  private currentSnapshot(userId: string): Promise<Billing | undefined> {
    return this.billingRepository.findLatestByUserId(
      userId,
      ACTIVE_SNAPSHOT_STATUSES,
    );
  }

  // EXPIRED rows, and PAID rows past expAt the expiry checker has not reached
  // yet. A row without expAt fails closed.
  private isExpired(billing: Billing, now: Date): boolean {
    if (billing.status === 'EXPIRED' || !billing.expAt) {
      return true;
    }
    return new Date(billing.expAt).getTime() <= now.getTime();
  }

  private publishConsumed(
    billing: Billing,
    requestId: string,
    tokenBalance: number,
    consumedAt: Date,
  ): void {
    const event: TokensConsumedEvent = {
      eventType: 'billing.tokens_consumed',
      eventId: randomUUID(),
      userId: billing.userId,
      subscriptionId: billing.subscriptionId,
      billingId: billing.id,
      requestId,
      consumed: 1,
      tokenBalance,
      consumedAt: consumedAt.toISOString(),
    };

    // The cut is already committed: a broker failure must not turn it into an
    // error for SOS (whose retry would then only replay). Logged for repair.
    try {
      this.rabbitMQService.publish('billing.tokens_consumed', event);
    } catch (error) {
      this.logger.error(
        `billing.tokens_consumed publish failed billingId=${billing.id} requestId=${requestId}: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Logs a failed consume. The billing and its balance at that moment are
   * looked up when the userId is valid, so the admin sees e.g. "NO_TOKENS at
   * balance 0" without cross-checking billings.
   */
  private async recordFailedAttempt(
    userId: unknown,
    requestId: unknown,
    error: unknown,
  ): Promise<void> {
    const { result, httpStatus } = this.classify(error);
    let snapshot: Billing | undefined;
    if (typeof userId === 'string' && result !== 'INVALID_REQUEST') {
      snapshot = await this.currentSnapshot(userId).catch(
        (): undefined => undefined,
      );
    }

    await this.recordAttempt({
      requestId: loggedValue(requestId),
      userId: loggedValue(userId),
      billingId: snapshot?.id,
      result,
      httpStatus,
      message:
        error instanceof HttpException
          ? errorMessage(error)
          : 'Internal server error',
      balanceBefore: snapshot?.tokenBalance,
      balanceAfter: snapshot?.tokenBalance,
    });
  }

  private classify(error: unknown): {
    result: TokenAttemptResult;
    httpStatus: number;
  } {
    if (error instanceof BadRequestException) {
      return { result: 'INVALID_REQUEST', httpStatus: 400 };
    }
    if (error instanceof NotFoundException) {
      return { result: 'NO_SUBSCRIPTION', httpStatus: 404 };
    }
    if (error instanceof ForbiddenException) {
      return { result: 'EXPIRED', httpStatus: 403 };
    }
    if (error instanceof ConflictException) {
      return {
        result:
          errorMessage(error) === 'No tokens left'
            ? 'NO_TOKENS'
            : 'REQUEST_ID_CONFLICT',
        httpStatus: 409,
      };
    }
    if (error instanceof HttpException) {
      return { result: 'ERROR', httpStatus: error.getStatus() };
    }
    return { result: 'ERROR', httpStatus: 500 };
  }

  // The log is an audit trail, not part of the cut: failing to write it must
  // never change what SOS receives (nor undo a cut that already happened).
  private async recordAttempt(attempt: NewTokenAttempt): Promise<void> {
    try {
      await this.tokenAttemptRepository.create(attempt);
    } catch (error) {
      this.logger.error(
        `token attempt log write failed requestId=${attempt.requestId ?? 'none'} result=${attempt.result}: ${errorMessage(error)}`,
      );
    }
  }

  // The cached billing carries tokenBalance; the cache is an optimisation, so
  // a Redis failure only means the stale entry lives out its short TTL.
  private async evictCache(billingId: string): Promise<void> {
    try {
      await this.redisService.del(billingCacheKey(billingId));
    } catch (error) {
      this.logger.warn(
        `Cache eviction failed billingId=${billingId}: ${errorMessage(error)}`,
      );
    }
  }
}

/** What a caller sent, as a short string for the log (any JSON shape). */
function loggedValue(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.slice(0, 200);
}
