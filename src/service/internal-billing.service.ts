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
import { Billing } from '../entities/billing.entity';
import { USABLE_BILLING_STATUSES } from '../enum';
import {
  NewTokenAttempt,
  TokenAttemptPage,
  TokenAttemptResult,
} from '../entities/token-attempt.entity';
import {
  BillingVerification,
  TokenConsumption,
  TokensConsumedEvent,
  TokenUsage,
} from '../entities/token-usage.entity';
import { BillingRepository } from '../repository/billing.repository';
import { TokenAttemptRepository } from '../repository/token-attempt.repository';
import { TokenUsageRepository } from '../repository/token-usage.repository';
import { errorMessage } from '../utils/error.util';
import {
  assertRequestId,
  assertUserUuid,
  parseTokenAttemptQuery,
  parseUserRole,
} from '../utils/input-validation.util';
import { KeyedMutex } from '../utils/keyed-mutex.util';
import { RabbitMQService } from '../utils/rabbitmq.service';
import { RedisService } from '../utils/redis.service';
import { rolesMatch } from '../utils/user-role.util';
import { ACTIVE_SNAPSHOT_STATUSES, billingCacheKey } from './billing.service';

/** Message of the 403 raised when the presented role is not the billing's. */
export const ROLE_MISMATCH_MESSAGE =
  "User role does not match this customer's billing";

/**
 * What the SOS service calls, server to server (see ServiceKeyMiddleware):
 * verify the customer's plan before a job, then deduct tokens once the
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
  ) {}

  /**
   * Read only: cuts nothing. canUse = PAID, not expired, at least 1 token.
   * userRole is the required `userRole` query parameter - the customer's SSO
   * role as SOS resolved it. A caller that omits it is refused (400), and when
   * the billing row records a role of its own the two must agree (403), so SOS
   * cannot run a job against a customer it has misidentified.
   */
  async verify(
    userId: unknown,
    callerRole: unknown,
  ): Promise<BillingVerification> {
    assertUserUuid(userId);
    const userRole = parseUserRole(callerRole);

    const snapshot = await this.currentSnapshot(userId);
    this.assertRoleMatches(snapshot, userId, userRole);

    if (!snapshot) {
      return {
        userId,
        billingId: null,
        planId: null,
        tier: null,
        userRole,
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
      userRole,
      tokenBalance,
      expired,
      canUse:
        USABLE_BILLING_STATUSES.includes(snapshot.status) &&
        !expired &&
        (this.isUnlimited(snapshot) || tokenBalance >= 1),
    };
  }

  /**
   * The role SOS presents must describe the same kind of account as the one
   * stored on the customer's billing. Spellings differ between services, so
   * the comparison is by role family (see rolesMatch). Rows created before
   * billing recorded a role have none: those cannot be checked, so they are
   * let through rather than locking out every existing customer on deploy.
   * Used by both verify and consume.
   */
  private assertRoleMatches(
    snapshot: Billing | undefined,
    userId: string,
    userRole: string,
  ): void {
    const storedRole = snapshot?.userRole;
    if (!storedRole || rolesMatch(storedRole, userRole)) {
      return;
    }

    this.logger.warn(
      `role mismatch userId=${userId} billingId=${snapshot?.id ?? 'none'} presented=${userRole} stored=${storedRole}`,
    );
    throw new ForbiddenException(ROLE_MISMATCH_MESSAGE);
  }

  /**
   * Deducts the requested amount after a completed job. Retrying with the
   * same requestId and amount returns the original result. Every
   * call, whatever its outcome, is written to the admin's attempt log.
   * callerRole is the required `userRole` body field: the customer's SSO role
   * as SOS resolved it (400 when missing, 403 when it does not match the
   * billing's own role).
   */
  async consumeToken(
    userId: unknown,
    requestId: unknown,
    callerRole: unknown,
    amount: unknown,
  ): Promise<TokenConsumption> {
    try {
      assertUserUuid(userId);
      assertRequestId(requestId);
      const userRole = parseUserRole(callerRole);
      if (
        typeof amount !== 'number' ||
        !Number.isSafeInteger(amount) ||
        amount < 1
      ) {
        throw new BadRequestException('amount must be a positive safe integer');
      }

      const consumption = await this.locks.run(
        `user:${userId.toLowerCase()}`,
        () => this.consume(userId, requestId, userRole, amount),
      );
      await this.recordAttempt({
        requestId,
        userId,
        billingId: consumption.billingId,
        userRole,
        result: consumption.alreadyProcessed ? 'ALREADY_PROCESSED' : 'SUCCESS',
        httpStatus: 200,
        message: consumption.alreadyProcessed
          ? 'requestId was already consumed; nothing cut'
          : 'Token consumed successfully',
        balanceBefore: consumption.alreadyProcessed
          ? undefined
          : consumption.tokenBalance + consumption.consumed,
        balanceAfter: consumption.tokenBalance,
      });
      return consumption;
    } catch (error) {
      await this.recordFailedAttempt(userId, requestId, callerRole, error);
      throw error;
    }
  }

  /** The admin's view of the attempt log: newest first, filtered, paged. */
  async listAttempts(raw: Record<string, unknown>): Promise<TokenAttemptPage> {
    return this.tokenAttemptRepository.findPage(parseTokenAttemptQuery(raw));
  }

  private async consume(
    userId: string,
    requestId: string,
    userRole: string,
    amount: number,
  ): Promise<TokenConsumption> {
    const previous = await this.tokenUsageRepository.findByRequestId(requestId);
    if (previous) {
      return this.replay(previous, userId, userRole, amount);
    }

    // Checked again here, not trusted from an earlier verify: the balance or
    // the expiry may have changed while the SOS job ran.
    const now = new Date();
    const snapshot = await this.currentSnapshot(userId);
    this.assertCanConsume(snapshot, now, amount);
    this.assertRoleMatches(snapshot, userId, userRole);

    const reservation = await this.tokenUsageRepository.reserve({
      requestId,
      userId,
      billingId: snapshot.id,
      userRole,
      requestedAmount: amount,
    });
    if (!reservation) {
      // Another instance claimed this requestId between the look-up and the
      // insert.
      const winner = await this.tokenUsageRepository.findByRequestId(requestId);
      if (winner) {
        return this.replay(winner, userId, userRole, amount);
      }
      throw new ConflictException('requestId is already being processed');
    }

    if (this.isUnlimited(snapshot)) {
      const balanceAfter = snapshot.tokenBalance ?? 0;
      const usage = await this.tokenUsageRepository.complete(
        reservation.id,
        balanceAfter,
        balanceAfter,
        now,
      );

      this.logger.log(
        `unlimited plan usage userId=${userId} billingId=${snapshot.id} requestId=${requestId} userRole=${userRole}`,
      );

      return {
        userId,
        billingId: snapshot.id,
        userRole,
        requestId,
        consumed: 0,
        tokenBalance: balanceAfter,
        consumedAt: usage?.consumedAt ?? now.toISOString(),
        alreadyProcessed: false,
      };
    }

    const balanceAfter = await this.billingRepository.consumeTokens(
      snapshot.id,
      now,
      amount,
    );
    if (balanceAfter === undefined) {
      // The balance or plan changed before the write. Release the requestId
      // so the caller can retry.
      await this.tokenUsageRepository.release(reservation.id);
      this.assertCanConsume(
        await this.currentSnapshot(userId),
        new Date(),
        amount,
      );
      throw new ConflictException('No tokens left');
    }

    const usage = await this.tokenUsageRepository.complete(
      reservation.id,
      balanceAfter + amount,
      balanceAfter,
      now,
    );

    await this.evictCache(snapshot.id);
    this.publishConsumed(
      snapshot,
      requestId,
      balanceAfter,
      now,
      userRole,
      amount,
    );
    this.logger.log(
      `token consumed userId=${userId} billingId=${snapshot.id} requestId=${requestId} userRole=${userRole} balance=${balanceAfter + amount}->${balanceAfter}`,
    );

    return {
      userId,
      billingId: snapshot.id,
      userRole,
      requestId,
      consumed: amount,
      tokenBalance: balanceAfter,
      consumedAt: usage?.consumedAt ?? now.toISOString(),
      alreadyProcessed: false,
    };
  }

  private replay(
    usage: TokenUsage,
    userId: string,
    userRole: string,
    amount: number,
  ): TokenConsumption {
    if (usage.userId !== userId) {
      throw new ConflictException(
        'requestId was already used for another user',
      );
    }
    if (usage.status !== 'DONE' || usage.balanceAfter === undefined) {
      throw new ConflictException('requestId is already being processed');
    }

    const balanceDifference =
      (usage.balanceBefore ?? usage.balanceAfter) - usage.balanceAfter;
    // Older records only stored the balances, so use their actual deduction
    // when present. A legacy unlimited record has no requested amount.
    const originalAmount = usage.requestedAmount ?? (balanceDifference || undefined);
    if (originalAmount !== undefined && originalAmount !== amount) {
      throw new ConflictException(
        'requestId was already used with a different amount',
      );
    }

    return {
      userId,
      billingId: usage.billingId,
      userRole,
      requestId: usage.requestId,
      consumed: balanceDifference === 0 ? 0 : (usage.requestedAmount ?? balanceDifference),
      tokenBalance: usage.balanceAfter,
      consumedAt: usage.consumedAt ?? usage.createdAt,
      alreadyProcessed: true,
    };
  }

  private assertCanConsume(
    snapshot: Billing | undefined,
    now: Date,
    amount: number,
  ): asserts snapshot is Billing {
    if (!snapshot) {
      throw new NotFoundException('No active billing for this user');
    }
    if (!USABLE_BILLING_STATUSES.includes(snapshot.status) || this.isExpired(snapshot, now)) {
      throw new ForbiddenException('Plan has expired');
    }
    if (!this.isUnlimited(snapshot) && (snapshot.tokenBalance ?? 0) < amount) {
      throw new ConflictException('No tokens left');
    }
  }

  private isUnlimited(billing: Billing): boolean {
    return Boolean(billing.isUnlimited || billing.tier === 'Unlimited');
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
    userRole: string,
    amount: number,
  ): void {
    const event: TokensConsumedEvent = {
      eventType: 'billing.tokens_consumed',
      eventId: randomUUID(),
      userId: billing.userId,
      subscriptionId: billing.subscriptionId,
      billingId: billing.id,
      userRole,
      requestId,
      consumed: amount,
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
    callerRole: unknown,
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
      userRole: loggedValue(callerRole),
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
      return {
        result:
          errorMessage(error) === ROLE_MISMATCH_MESSAGE
            ? 'ROLE_MISMATCH'
            : 'EXPIRED',
        httpStatus: 403,
      };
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