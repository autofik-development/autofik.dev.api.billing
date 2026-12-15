import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  Billing,
  BillingRequestResult,
  CreateBillingInput,
  CreateBillingRequestInput,
  SubscriptionSummary,
} from '../entities/billing.entity';
import { Plan } from '../entities/plan.entity';
import { PaymentTransaction } from '../entities/payment.entity';
import {
  SubscriptionApprovedEvent,
  SubscriptionExpiredEvent,
  SubscriptionRequestPendingEvent,
} from '../entities/subscription-event.entity';
import { BillingStatus, USABLE_BILLING_STATUSES, UserRole } from '../enum';
import { BillingRepository } from '../repository/billing.repository';
import {
  assertBillingStatus,
  assertReason,
  assertValidApprovalEvent,
  assertValidCreateBillingInput,
  assertPlanId,
} from '../utils/input-validation.util';
import { billingLocks } from '../utils/keyed-mutex.util';
import { errorMessage } from '../utils/error.util';
import { normaliseRole } from '../utils/user-role.util';
import { assertObjectId } from '../utils/mongo.util';
import { RabbitMQService } from '../utils/rabbitmq.service';
import { RedisService } from '../utils/redis.service';
import { OneSignalService } from '../utils/one-signal.service';
import { PlanService } from './plan.service';
import { PaymentService } from './payment.service';

const CACHE_TTL_SECONDS = 60;

/** The latest PAID/EXPIRED row is a subscription's current plan snapshot. */
export const ACTIVE_SNAPSHOT_STATUSES: BillingStatus[] = [...USABLE_BILLING_STATUSES, 'EXPIRED'];

// ObjectIds are valid in either hex case, so the key is normalised: otherwise
// an uppercase id would write/evict a different entry than the lowercase one.
export const billingCacheKey = (id: string): string =>
  `billing:${id.toLowerCase()}`;

const EXPIRY_CHECK_INTERVAL_MS = Number(
  process.env.BILLING_EXPIRY_CHECK_INTERVAL_MS ?? 60 * 1000,
);

/**
 * How long a renewal / plan-change request waits for the user to upload a
 * receipt before it is cancelled (it then no longer blocks a new request).
 * Default 5 hours. A request with a receipt waits for the admin, however long.
 */
const REQUEST_PAYMENT_TIMEOUT_HOURS = (() => {
  const hours = Number(process.env.BILLING_REQUEST_PAYMENT_TIMEOUT_HOURS);
  return Number.isFinite(hours) && hours > 0 ? hours : 5;
})();
const REQUEST_PAYMENT_TIMEOUT_MS =
  REQUEST_PAYMENT_TIMEOUT_HOURS * 60 * 60 * 1000;

@Injectable()
export class BillingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingService.name);
  private intervalId?: NodeJS.Timeout;
  private expiryCheckRunning = false;
  // Serialises the read-check-write flows (see KeyedMutex for its scope).
  private readonly locks = billingLocks;

  constructor(
    private readonly billingRepository: BillingRepository,
    private readonly redisService: RedisService,
    private readonly rabbitMQService: RabbitMQService,
    private readonly planService: PlanService,
    private readonly paymentService: PaymentService,
    private readonly oneSignalService: OneSignalService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.intervalId = setInterval(
      () => void this.checkExpirations(),
      EXPIRY_CHECK_INTERVAL_MS,
    );
    this.logger.log(
      `Subscription expiry checker initialized (interval=${EXPIRY_CHECK_INTERVAL_MS}ms)`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.intervalId) {
      clearInterval(this.intervalId);
    }
  }

  async create(input: CreateBillingInput): Promise<Billing> {
    assertValidCreateBillingInput(input);

    await this.assertPlanTransition(input.userId, input.tier);
    const billing = await this.billingRepository.create(input);
    this.rabbitMQService.publish('billing.created', billing);
    return billing;
  }

  async recordFromApproval(event: SubscriptionApprovedEvent): Promise<void> {
    assertValidApprovalEvent(event);

    // createIfNotExists is look-up-then-insert; concurrent deliveries of the
    // same event would otherwise both pass the look-up.
    await this.locks.run(`subscription:${event.subscriptionId}`, () =>
      this.recordPaidFromEvent(event),
    );
  }

  private async recordPaidFromEvent(
    event: SubscriptionApprovedEvent,
  ): Promise<void> {
    if (event.tier.trim().toLowerCase() === 'free' &&
        (await this.billingRepository.findByUserId(event.userId)).some(row => this.isPaidPeriod(row))) {
      this.logger.warn('Ignoring a Free activation after a paid subscription');
      return;
    }
    const billing = await this.billingRepository.createIfNotExists(
      {
        userId: event.userId,
        userRole: normaliseRole(event.userRole),
        subscriptionId: event.subscriptionId,
        planId: event.planId,
        tier: event.tier,
        expAt: event.expAt,
        amount: event.amount,
        currency: event.currency,
        dueAt: event.expAt,
        billingPeriod: this.derivePeriod(event.startAt),
        sourceEventId: event.eventId,
        tokenCredit: event.tokensGranted,
        tokenBalance: event.tokensGranted,
        isUnlimited: event.tier.trim().toLowerCase() === 'unlimited',
        billingState: 'CREATE',
      },
      event.tier.trim().toLowerCase() === 'free' && event.amount === 0 ? 'FREE' : 'PAID',
    );

    if (!billing) {
      this.logger.warn(
        `Duplicate ${event.eventType} event ${event.eventId} for subscription ${event.subscriptionId} — skipped`,
      );
      return;
    }

    this.rabbitMQService.publish('billing.status_changed', billing);
  }

  private derivePeriod(dateIso: string): string {
    return dateIso.slice(0, 7);
  }

  private async checkExpirations(): Promise<void> {
    // setInterval does not wait for the previous run; overlapping runs would
    // each expire and publish the same subscription.
    if (this.expiryCheckRunning) {
      return;
    }

    this.expiryCheckRunning = true;
    try {
      const subscriptionIds =
        await this.billingRepository.findActiveSubscriptionIds();
      const now = new Date();

      for (const subscriptionId of subscriptionIds) {
        try {
          await this.locks.run(`subscription:${subscriptionId}`, () => this.expireIfPastDue(subscriptionId, now));
        } catch (error) {
          this.logger.error(
            `Failed to check expiration for subscription ${subscriptionId}: ${error instanceof Error ? error.message : error}`,
          );
        }
      }

      await this.cancelUnpaidRequests(now);
    } finally {
      this.expiryCheckRunning = false;
    }
  }

  private async expireIfPastDue(
    subscriptionId: string,
    now: Date,
  ): Promise<void> {
    const latest = await this.billingRepository.findLatestBySubscriptionId(
      subscriptionId,
      [...USABLE_BILLING_STATUSES],
    );

    if (
      !latest ||
      !latest.expAt ||
      new Date(latest.expAt).getTime() > now.getTime()
    ) {
      return;
    }

    // An approved renewal/plan change leaves the previous PAID row behind. Once
    // the current snapshot (latest PAID/EXPIRED row) has expired or been
    // cancelled, that older PAID row is superseded and must not be expired a
    // second time, or the expiry event would be published twice.
    const snapshot = await this.billingRepository.findLatestBySubscriptionId(
      subscriptionId,
      ACTIVE_SNAPSHOT_STATUSES,
    );
    if (snapshot && snapshot.id !== latest.id) {
      return;
    }

    const expired = await this.billingRepository.markExpired(latest.id);
    if (!expired) {
      return;
    }

    await this.evictCache(expired.id);
    this.publishExpired(expired, now);
  }

  /**
   * Cancels renewal / plan-change requests whose receipt was not uploaded
   * within REQUEST_PAYMENT_TIMEOUT_HOURS. Nothing else changes: the user's
   * current plan, tokens and expiry live on the PAID billing, which a request
   * never touches until the admin approves it. A request with a receipt is
   * left for the admin.
   */
  private async cancelUnpaidRequests(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - REQUEST_PAYMENT_TIMEOUT_MS);
    const stale =
      await this.billingRepository.findPendingRequestsCreatedBefore(cutoff);

    for (const request of stale) {
      try {
        await this.locks.run(this.billingLockKey(request.id), () =>
          this.cancelIfUnpaid(request, now),
        );
      } catch (error) {
        this.logger.error(
          `Failed to cancel unpaid request ${request.id}: ${errorMessage(error)}`,
        );
      }
    }
  }

  private async cancelIfUnpaid(request: Billing, now: Date): Promise<void> {
    const payment = await this.paymentService.findLatestForBilling(request.id);
    if (payment) {
      return;
    }

    const cancelled = await this.billingRepository.cancelPendingRequest(
      request.id,
      `Payment not submitted within ${REQUEST_PAYMENT_TIMEOUT_HOURS} hours`,
      now,
      ...(request.status === 'DRAFT' ? [request.updatedAt] : []),
    );
    if (!cancelled) {
      return;
    }

    await this.evictCache(cancelled.id);
    this.logger.log(
      `Unpaid ${cancelled.billingState ?? 'request'} cancelled billingId=${cancelled.id} subscriptionId=${cancelled.subscriptionId ?? 'none'}`,
    );
    void this.oneSignalService.notify({
      externalUserId: cancelled.userId,
      heading: 'Request expired',
      content: `Your ${cancelled.tier ?? 'plan'} ${
        cancelled.billingState === 'RENEWAL' ? 'renewal' : 'plan change'
      } request expired because no payment was submitted within ${REQUEST_PAYMENT_TIMEOUT_HOURS} hours. Your current plan is unchanged.`,
      data: {
        type: 'billing_request',
        status: 'CANCELLED',
        billingId: cancelled.id,
        billingState: cancelled.billingState,
      },
    });
  }

  private async finishFreeFallback(expired: Billing, freePlan?: Plan): Promise<void> {
    if (!expired.subscriptionId || !expired.expAt || this.isPaidPeriod(expired)) return;

    const snapshot = await this.billingRepository.findLatestByUserId(
      expired.userId,
      ACTIVE_SNAPSHOT_STATUSES,
    );
    const sourceEventId = `free-fallback:${expired.id}`;
    if (snapshot && snapshot.id !== expired.id && snapshot.sourceEventId !== sourceEventId) {
      await this.billingRepository.completeFreeFallback(expired.id);
      return;
    }

    let freeBilling = snapshot?.sourceEventId === sourceEventId ? snapshot : undefined;
    if (!freeBilling) {
      const plan = freePlan ?? await this.planService.getFreePlan(expired.userRole);
      if (!plan) throw new Error('No eligible Free plan in the catalogue');
      const previousFree = (await this.billingRepository.findByUserId(expired.userId)).find(
        (row) =>
          row.planId === plan.id &&
          ACTIVE_SNAPSHOT_STATUSES.includes(row.status),
      );
      const now = new Date();
      const existingPeriod = previousFree?.expAt && Date.parse(previousFree.expAt) > now.getTime();
      const expAt = existingPeriod
        ? previousFree.expAt
        : this.calculateExpiration(now, plan.billingCycle).toISOString();
      freeBilling = await this.billingRepository.createFreeFallback(expired, {
        subscriptionId: expired.subscriptionId,
        userId: expired.userId,
        userRole: expired.userRole,
        planId: plan.id,
        tier: plan.tier,
        amount: plan.price,
        currency: plan.currency ?? expired.currency,
        tokenCredit: plan.tokenCredit ?? 0,
        tokenBalance: existingPeriod ? (previousFree.tokenBalance ?? 0) : (plan.tokenCredit ?? 0),
        expAt,
        dueAt: expAt,
        sourceEventId,
        billingState: 'CREATE',
      });
    }

    if (!freeBilling.planId || !freeBilling.expAt) throw new Error('Free billing has no plan or expiration');
    await this.rabbitMQService.publishConfirmed('billing.subscription_expired', {
      eventType: 'subscription.expired',
      eventId: sourceEventId,
      subscriptionId: expired.subscriptionId,
      userId: expired.userId,
      expiredAt: expired.expAt,
      previousExpAt: expired.expAt,
      freePlan: {
        billingId: freeBilling.id,
        planId: freeBilling.planId,
        startAt: freeBilling.createdAt,
        expAt: freeBilling.expAt,
        tokenBalance: freeBilling.tokenBalance ?? 0,
      },
    } satisfies SubscriptionExpiredEvent);
    await this.billingRepository.completeFreeFallback(expired.id);
  }

  private publishExpired(billing: Billing, expiredAt: Date): void {
    if (!billing.subscriptionId) {
      return;
    }

    const event: SubscriptionExpiredEvent = {
      eventType: 'subscription.expired',
      eventId: randomUUID(),
      subscriptionId: billing.subscriptionId,
      userId: billing.userId,
      expiredAt: expiredAt.toISOString(),
    };

    this.rabbitMQService.publish('billing.subscription_expired', event);
  }

  /**
   * Current plan snapshot for a subscription — powers the renew-plan screen
   * (remaining tokens, expiry, whether the plan already lapsed).
   */
  async getCurrentSubscription(
    userId: string,
    subscriptionId: string,
  ): Promise<SubscriptionSummary> {
    const snapshot = await this.getActiveSnapshot(userId, subscriptionId);

    let plan: Plan | undefined;
    if (snapshot.planId) {
      try {
        plan = await this.planService.getPlan(snapshot.planId);
      } catch (error) {
        this.logger.warn(
          `Could not retrieve plan ${snapshot.planId} for current subscription: ${errorMessage(error)}`,
        );
      }
    }
    const state = snapshot.cancelledAt
      ? 'CANCELLED'
      : snapshot.status === 'EXPIRED'
        ? 'EXPIRED'
        : 'ACTIVE';

    return {
      subscriptionId,
      planId: snapshot.planId,
      planName: plan?.name ?? null,
      features: {
        items: Object.fromEntries(
          (plan?.features ?? []).map(({ displayOrder, feature }) => [
            String(displayOrder),
            feature,
          ]),
        ),
      },
      tier: snapshot.tier ?? plan?.tier,
      price: snapshot.amount,
      currency: snapshot.currency,
      status: snapshot.status,
      state,
      tokenBalance: snapshot.tokenBalance ?? 0,
      expAt: snapshot.expAt,
    };
  }

  async requestRenewal(
    userId: string,
    subscriptionId: string,
  ): Promise<BillingRequestResult> {
    // check-no-pending-request-then-create must not interleave per subscription
    return this.locks.run(`subscription:${subscriptionId}`, () =>
      this.createRenewalRequest(userId, subscriptionId),
    );
  }

  private async createRenewalRequest(
    userId: string,
    subscriptionId: string,
  ): Promise<BillingRequestResult> {
    const snapshot = await this.getActiveSnapshot(userId, subscriptionId);
    if (snapshot.cancelledAt) {
      throw new BadRequestException(
        'Cancelled subscriptions cannot be renewed. Use change-plan to switch plans.',
      );
    }
    if (snapshot.status === 'FREE' || snapshot.tier?.trim().toLowerCase() === 'free') {
      throw new BadRequestException(
        'Free subscriptions cannot be renewed. Use change-plan to switch plans.',
      );
    }

    await this.assertNoPendingRequest(subscriptionId);

    if (!snapshot.planId) {
      throw new BadRequestException(
        'Subscription snapshot is missing a plan id',
      );
    }

    const plan = await this.planService.getPlan(snapshot.planId);

    const expAt = this.calculateExpiration(new Date(), plan.billingCycle);

    const billing = await this.saveRequestDraft({
      userId: snapshot.userId,
      subscriptionId,
      planId: plan.id,
      tier: plan.tier,
      tokenCredit: plan.tokenCredit,
      isUnlimited: plan.isUnlimited,
      expAt: expAt.toISOString(),
      amount: plan.price,
      currency: plan.currency ?? snapshot.currency,
      userRole: snapshot.userRole,
      billingState: 'RENEWAL',
    });

    this.publishRequestCreated(billing);
    return this.toRequestResult(billing, snapshot, plan);
  }

  async requestPlanChange(
    userId: string,
    userRole: UserRole | undefined,
    subscriptionId: string,
    planId: string,
  ): Promise<BillingRequestResult> {
    return this.locks.run(`subscription:${subscriptionId}`, () =>
      this.createPlanChangeRequest(userId, userRole, subscriptionId, planId),
    );
  }

  private isPaidPeriod(row: Billing): boolean {
    return row.status === 'PAID' ||
      (row.status === 'EXPIRED' && (row.previousStatus === 'PAID' ||
        (!!row.tier && row.tier.trim().toLowerCase() !== 'free') || row.amount > 0));
  }

  private async assertPlanTransition(userId: string, target?: string, current?: Billing): Promise<void> {
    if (target?.trim().toLowerCase() !== 'free') return;
    if ((current && this.isPaidPeriod(current)) ||
        (await this.billingRepository.findByUserId(userId)).some(row => this.isPaidPeriod(row))) {
      throw new BadRequestException('The Free plan is unavailable after a paid subscription.');
    }
  }

  private async createPlanChangeRequest(
    userId: string,
    userRole: UserRole | undefined,
    subscriptionId: string,
    planId: string,
  ): Promise<BillingRequestResult> {
    const snapshot = await this.getActiveSnapshot(userId, subscriptionId);
    await this.assertNoPendingRequest(subscriptionId);

    assertPlanId(planId);
    if (planId === snapshot.planId) {
      throw new BadRequestException('Subscription is already on this plan');
    }

    if (!snapshot.expAt) {
      throw new BadRequestException(
        'Subscription snapshot is missing an expiration date',
      );
    }

    const plan = await this.planService.getPlan(planId, userRole);
    await this.assertPlanTransition(userId, plan.tier, snapshot);
    // A plan can be asked for by its id, key or slug: compare the plan it
    // resolved to, so the current plan's key is not taken as a new plan.
    if (plan.id === snapshot.planId) {
      throw new BadRequestException('Subscription is already on this plan');
    }

    const expAt = this.calculateExpiration(new Date(), plan.billingCycle);

    const billing = await this.saveRequestDraft({
      userId: snapshot.userId,
      subscriptionId,
      planId: plan.id,
      tier: plan.tier,
      tokenCredit: plan.tokenCredit,
      isUnlimited: plan.isUnlimited,
      expAt: expAt.toISOString(),
      amount: plan.price,
      currency: plan.currency ?? snapshot.currency,
      userRole: normaliseRole(userRole) ?? snapshot.userRole,
      billingState: 'PLAN_CHANGE',
    });

    this.publishRequestCreated(billing);
    return this.toRequestResult(billing, snapshot, plan);
  }

  private async saveRequestDraft(
    input: CreateBillingRequestInput,
  ): Promise<Billing> {
    const draft = await this.billingRepository.findDraftRequest(
      input.subscriptionId,
    );
    if (!draft) {
      await this.assertNoPendingRequest(input.subscriptionId);
      return this.billingRepository.createRequest(input);
    }

    return this.locks.run(this.billingLockKey(draft.id), async () => {
      if (await this.paymentService.findLatestForBilling(draft.id)) {
        throw new BadRequestException(
          'Payment evidence already exists for this request',
        );
      }
      const updated = await this.billingRepository.updateDraftRequest(
        draft.id,
        input,
      );
      if (!updated) {
        throw new BadRequestException('The billing draft is no longer editable');
      }
      await this.evictCache(draft.id);
      return updated;
    });
  }

  private toRequestResult(
    billing: Billing,
    snapshot: Billing,
    plan: Plan,
  ): BillingRequestResult {
    const carryOverTokens =
      (snapshot.tier === 'Free' && plan.tier !== 'Free') ||
      snapshot.isUnlimited ||
      plan.isUnlimited
        ? 0
        : (snapshot.tokenBalance ?? 0);
    const newPlanTokens = plan.tokenCredit ?? 0;

    return {
      billing,
      breakdown: {
        carryOverTokens,
        newPlanTokens,
        projectedTotalTokens: carryOverTokens + newPlanTokens,
      },
      // The 5-hour payment limit is enforced in the background
      // (cancelUnpaidRequests); it is not part of the answer.
      payment: {
        qrImage: plan.qrImage,
        deepLink: plan.deepLink,
      },
    };
  }

  async approveRequest(billingId: string, adminId?: string): Promise<Billing> {
    assertObjectId(billingId, 'billingId');

    // pending-check -> credit tokens -> mark PAID must run once per billing
    return this.locks.run(this.billingLockKey(billingId), () =>
      this.approvePendingRequest(billingId, adminId),
    );
  }

  private async approvePendingRequest(
    billingId: string,
    adminId?: string,
  ): Promise<Billing> {
    const pending = await this.getPendingRequest(billingId);

    const payment = await this.paymentService.findLatestForBilling(billingId);
    if (!payment) {
      throw new BadRequestException('Pending payment evidence not found');
    }

    const previous = pending.subscriptionId
      ? await this.billingRepository.findLatestBySubscriptionId(
          pending.subscriptionId,
          ACTIVE_SNAPSHOT_STATUSES,
        )
      : undefined;
    await this.assertPlanTransition(pending.userId, pending.tier, previous);

    const now = new Date();
    await this.paymentService.updatePaymentStatus(payment.id, 'SUCCESS', now);

    const carryOverTokens =
      (previous?.tier === 'Free' && pending.tier !== 'Free') ||
      previous?.isUnlimited ||
      pending.isUnlimited
        ? 0
        : (previous?.tokenBalance ?? 0);
    const newTokenBalance = carryOverTokens + (pending.tokenCredit ?? 0);

    const updated = await this.billingRepository.updateStatus(
      billingId,
      pending.tier === 'Free' && pending.amount === 0 ? 'FREE' : 'PAID',
      newTokenBalance,
    );
    if (!updated) {
      throw new NotFoundException(
        `Billing ${billingId} was removed while the approval was being saved`,
      );
    }

    await this.evictCache(billingId);
    this.publishRequestApproved(updated, payment, adminId, now);
    void this.oneSignalService.notify({
      externalUserId: updated.userId,
      heading: 'Payment approved',
      content: `Your payment has already been approved by admin. Your ${updated.tier ?? 'plan'} ${
        updated.billingState === 'RENEWAL' ? 'renewal' : 'plan change'
      } is now active.`,
      data: {
        type: 'billing_request',
        status: 'APPROVED',
        billingId: updated.id,
        billingState: updated.billingState,
        tier: updated.tier,
      },
    });

    return updated;
  }

  async rejectRequest(billingId: string, reason: string): Promise<Billing> {
    assertObjectId(billingId, 'billingId');
    assertReason(reason);

    return this.locks.run(this.billingLockKey(billingId), () =>
      this.rejectPendingRequest(billingId, reason),
    );
  }

  private async rejectPendingRequest(
    billingId: string,
    reason: string,
  ): Promise<Billing> {
    await this.getPendingRequest(billingId);

    const payment = await this.paymentService.findLatestForBilling(billingId);
    if (payment) {
      await this.paymentService.updatePaymentStatus(payment.id, 'FAILED');
    }

    const updated = await this.billingRepository.reject(billingId, reason);
    if (!updated) {
      throw new NotFoundException(
        `Billing ${billingId} was removed while the rejection was being saved`,
      );
    }

    await this.evictCache(billingId);
    void this.oneSignalService.notify({
      externalUserId: updated.userId,
      heading: 'Billing request rejected',
      content: `Your ${updated.tier ?? 'plan'} request was rejected: ${reason}.`,
      data: {
        type: 'billing_request',
        status: 'REJECTED',
        billingId: updated.id,
        billingState: updated.billingState,
        reason,
      },
    });

    return updated;
  }

  async cancelSubscription(
    userId: string,
    subscriptionId: string,
    reason: string,
  ): Promise<Billing> {
    assertReason(reason);

    return this.locks.run(`subscription:${subscriptionId}`, () =>
      this.cancelActiveSubscription(userId, subscriptionId, reason),
    );
  }

  private async cancelActiveSubscription(
    userId: string,
    subscriptionId: string,
    reason: string,
  ): Promise<Billing> {
    const snapshot = await this.getActiveSnapshot(userId, subscriptionId);

    if (snapshot.cancelledAt) {
      throw new BadRequestException('Subscription is already cancelled');
    }

    if (!USABLE_BILLING_STATUSES.includes(snapshot.status) || !snapshot.expAt || Date.parse(snapshot.expAt) <= Date.now()) {
      throw new BadRequestException('Subscription is no longer active');
    }

    const updated = await this.billingRepository.cancel(snapshot.id, reason);
    if (!updated) {
      throw new BadRequestException('Subscription can no longer be cancelled');
    }

    await this.evictCache(snapshot.id);

    return updated;
  }

  private async getActiveSnapshot(
    userId: string,
    subscriptionId: string,
  ): Promise<Billing> {
    const snapshot = await this.billingRepository.findLatestBySubscriptionId(
      subscriptionId,
      ACTIVE_SNAPSHOT_STATUSES,
    );

    if (!snapshot) {
      throw new NotFoundException(
        `No active billing record found for subscription ${subscriptionId}`,
      );
    }

    if (snapshot.userId !== userId) {
      throw new ForbiddenException('Subscription belongs to another user');
    }

    return snapshot;
  }

  private async assertNoPendingRequest(subscriptionId: string): Promise<void> {
    const pending =
      await this.billingRepository.findPendingRequestBySubscriptionId(
        subscriptionId,
      );

    if (pending) {
      throw new BadRequestException(
        'A renewal or plan-change request is already pending for this subscription',
      );
    }
  }

  private async getPendingRequest(billingId: string): Promise<Billing> {
    assertObjectId(billingId, 'billingId');

    const billing = await this.billingRepository.findById(billingId);
    if (!billing) {
      throw new NotFoundException(`Billing ${billingId} not found`);
    }

    if (billing.status !== 'PENDING' || !billing.billingState) {
      throw new BadRequestException(
        'Only pending renewal/plan-change requests can be approved or rejected',
      );
    }

    return billing;
  }

  private publishRequestCreated(billing: Billing): void {
    if (
      !billing.subscriptionId ||
      !billing.planId ||
      !billing.tier ||
      !billing.expAt
    ) {
      this.logger.warn(
        `Skipping outbound publish for billing ${billing.id}: incomplete snapshot`,
      );
      return;
    }

    const eventType =
      billing.billingState === 'RENEWAL'
        ? 'subscription.renewal_requested'
        : 'subscription.plan_change_requested';
    const routingKey =
      billing.billingState === 'RENEWAL'
        ? 'billing.renewal_requested'
        : 'billing.plan_change_requested';

    const event: SubscriptionRequestPendingEvent = {
      eventType,
      eventId: randomUUID(),
      billingId: billing.id,
      subscriptionId: billing.subscriptionId,
      userId: billing.userId,
      requestType:
        billing.billingState === 'RENEWAL' ? 'RENEWAL' : 'PLAN_CHANGE',
      planId: billing.planId,
      tier: billing.tier,
      amount: billing.amount,
      currency: billing.currency,
      expAt: billing.expAt,
      requestedAt: billing.createdAt,
    };

    this.rabbitMQService.publish(routingKey, event);
  }

  private publishRequestApproved(
    billing: Billing,
    payment: PaymentTransaction,
    adminId: string | undefined,
    approvedAt: Date,
  ): void {
    if (
      !billing.subscriptionId ||
      !billing.planId ||
      !billing.tier ||
      !billing.expAt
    ) {
      this.logger.warn(
        `Skipping outbound publish for billing ${billing.id}: incomplete snapshot`,
      );
      return;
    }

    const eventType =
      billing.billingState === 'RENEWAL'
        ? 'subscription.renewed'
        : 'subscription.plan_changed';
    const routingKey =
      billing.billingState === 'RENEWAL'
        ? 'billing.subscription_renewed'
        : 'billing.plan_changed';

    const event: SubscriptionApprovedEvent = {
      eventType,
      eventId: randomUUID(),
      subscriptionId: billing.subscriptionId,
      userId: billing.userId,
      planId: billing.planId,
      tier: billing.tier,
      amount: billing.amount,
      currency: billing.currency,
      transactionId: payment.id,
      transactionHash: payment.transactionHash,
      startAt: approvedAt.toISOString(),
      expAt: billing.expAt,
      approvedBy: adminId,
      approvedAt: approvedAt.toISOString(),
      tokensGranted: billing.tokenCredit,
      tokenBalance: billing.tokenBalance,
    };

    this.rabbitMQService.publish(routingKey, event);
  }

  private calculateExpiration(startAt: Date, billingCycle: string): Date {
    const expAt = new Date(startAt);
    if (billingCycle === 'YEARLY') {
      expAt.setFullYear(expAt.getFullYear() + 1);
      return expAt;
    }

    expAt.setMonth(expAt.getMonth() + 1);
    return expAt;
  }

  async findDetail(
    userId: string,
    id: string,
  ): Promise<Billing & { transactionId: string | null }> {
    const billing = await this.findById(userId, id);
    const payment = await this.paymentService.findLatestForBilling(billing.id);

    return { ...billing, transactionId: payment?.id ?? null };
  }

  async findById(userId: string, id: string): Promise<Billing> {
    assertObjectId(id, 'billingId');

    const cacheKey = this.cacheKey(id);
    const cached = await this.readCache(cacheKey);
    if (cached) {
      if (cached.userId !== userId) {
        throw new ForbiddenException('Billing belongs to another user');
      }
      return cached;
    }

    const billing = await this.billingRepository.findById(id);
    if (!billing) {
      throw new NotFoundException(`Billing ${id} not found`);
    }

    if (billing.userId !== userId) {
      throw new ForbiddenException('Billing belongs to another user');
    }

    if (billing.status !== 'DRAFT') {
      await this.writeCache(cacheKey, billing);
    }
    return billing;
  }

  async mobileHistory(userId: string): Promise<Billing[]> {
    return this.billingRepository.mobileHistory(userId);
  }

  async listByUser(userId: string): Promise<Billing[]> {
    return this.billingRepository.findByUserId(userId);
  }

  async list(): Promise<Billing[]> {
    return this.billingRepository.list();
  }

  async updateStatus(id: string, status: BillingStatus): Promise<Billing> {
    assertObjectId(id, 'billingId');
    assertBillingStatus(status);

    if (status === 'PAID') {
      const row = await this.billingRepository.findById(id);
      if (row) {
        await this.assertPlanTransition(row.userId, row.tier);
      }
    }

    const billing = await this.billingRepository.updateStatus(id, status);
    if (!billing) {
      throw new NotFoundException(`Billing ${id} not found`);
    }

    await this.evictCache(id);
    this.rabbitMQService.publish('billing.status_changed', billing);
    return billing;
  }

  private cacheKey(id: string): string {
    return billingCacheKey(id);
  }

  private billingLockKey(id: string): string {
    return `billing:${id.toLowerCase()}`;
  }

  // The cache is an optimisation, never a source of truth: any Redis problem
  // (down, timeout, corrupt entry) degrades to the database instead of failing
  // a request - or, worse, failing after the database write already committed.
  private async readCache(key: string): Promise<Billing | undefined> {
    try {
      const cached = await this.redisService.get<unknown>(key);
      return this.isCachedBilling(cached) ? cached : undefined;
    } catch (error) {
      this.logger.warn(
        `Cache read failed key=${key}; using the database: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }

  private async writeCache(key: string, billing: Billing): Promise<void> {
    try {
      await this.redisService.set(key, billing, CACHE_TTL_SECONDS);
    } catch (error) {
      this.logger.warn(`Cache write failed key=${key}: ${errorMessage(error)}`);
    }
  }

  private async evictCache(id: string): Promise<void> {
    try {
      await this.redisService.del(this.cacheKey(id));
    } catch (error) {
      this.logger.warn(
        `Cache eviction failed billingId=${id}; entry expires within ${CACHE_TTL_SECONDS}s: ${errorMessage(error)}`,
      );
    }
  }

  private isCachedBilling(value: unknown): value is Billing {
    return (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof (value as Billing).id === 'string' &&
      typeof (value as Billing).userId === 'string'
    );
  }
}
