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
  SubscriptionSummary,
} from '../entities/billing';
import { Plan } from '../entities/plan';
import { PaymentTransaction } from '../entities/payment';
import {
  SubscriptionApprovedEvent,
  SubscriptionExpiredEvent,
  SubscriptionRequestPendingEvent,
} from '../entities/subscriptionEvent';
import { BillingStatus, UserRole } from '../enum';
import { BillingRepository } from '../repository/billing';
import { assertObjectId } from '../utils/mongoUtils';
import { RabbitMQService } from '../utils/rabbitmqUtils';
import { RedisService } from '../utils/redisUtils';
import { OneSignalService } from '../utils/oneSignalUtils';
import { MedusaPlanService } from './medusaPlan';
import { PaymentService } from './payment';

const CACHE_TTL_SECONDS = 60;

const ACTIVE_SNAPSHOT_STATUSES: BillingStatus[] = ['PAID', 'EXPIRED'];

const EXPIRY_CHECK_INTERVAL_MS = Number(
  process.env.BILLING_EXPIRY_CHECK_INTERVAL_MS ?? 60 * 1000,
);

@Injectable()
export class BillingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingService.name);
  private intervalId?: NodeJS.Timeout;

  constructor(
    private readonly billingRepository: BillingRepository,
    private readonly redisService: RedisService,
    private readonly rabbitMQService: RabbitMQService,
    private readonly medusaPlanService: MedusaPlanService,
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
    const billing = await this.billingRepository.create(input);
    this.rabbitMQService.publish('billing.created', billing);
    return billing;
  }

  async recordFromApproval(event: SubscriptionApprovedEvent): Promise<void> {
    await this.recordPaidFromEvent(event);
  }

  private async recordPaidFromEvent(
    event: SubscriptionApprovedEvent,
  ): Promise<void> {
    const billing = await this.billingRepository.createIfNotExists(
      {
        userId: event.userId,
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
        billingState: 'CREATE',
      },
      'PAID',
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
    const subscriptionIds =
      await this.billingRepository.findActiveSubscriptionIds();
    const now = new Date();

    for (const subscriptionId of subscriptionIds) {
      try {
        await this.expireIfPastDue(subscriptionId, now);
      } catch (error) {
        this.logger.error(
          `Failed to check expiration for subscription ${subscriptionId}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
  }

  private async expireIfPastDue(
    subscriptionId: string,
    now: Date,
  ): Promise<void> {
    const latest = await this.billingRepository.findLatestBySubscriptionId(
      subscriptionId,
      'PAID',
    );

    if (
      !latest ||
      !latest.expAt ||
      new Date(latest.expAt).getTime() >= now.getTime()
    ) {
      return;
    }

    const expired = await this.billingRepository.markExpired(latest.id);
    if (!expired) {
      return;
    }

    await this.redisService.del(this.cacheKey(expired.id));
    this.publishExpired(expired, now);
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

    return {
      subscriptionId,
      planId: snapshot.planId,
      tier: snapshot.tier,
      status: snapshot.status,
      tokenBalance: snapshot.tokenBalance ?? 0,
      expAt: snapshot.expAt,
    };
  }

  async requestRenewal(
    userId: string,
    subscriptionId: string,
  ): Promise<BillingRequestResult> {
    const snapshot = await this.getActiveSnapshot(userId, subscriptionId);
    await this.assertNoPendingRequest(subscriptionId);

    if (!snapshot.planId) {
      throw new BadRequestException(
        'Subscription snapshot is missing a plan id',
      );
    }

    const plan = await this.medusaPlanService.getPlan(snapshot.planId);

    const baseDate =
      snapshot.expAt && new Date(snapshot.expAt).getTime() > Date.now()
        ? new Date(snapshot.expAt)
        : new Date();
    const expAt = this.calculateExpiration(baseDate, plan.billingCycle);

    const billing = await this.billingRepository.createRequest({
      userId: snapshot.userId,
      subscriptionId,
      planId: plan.id,
      tier: plan.tier,
      tokenCredit: plan.tokenCredit,
      expAt: expAt.toISOString(),
      amount: plan.price,
      currency: plan.currency ?? snapshot.currency,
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
    const snapshot = await this.getActiveSnapshot(userId, subscriptionId);
    await this.assertNoPendingRequest(subscriptionId);

    if (planId === snapshot.planId) {
      throw new BadRequestException('Subscription is already on this plan');
    }

    if (!snapshot.expAt) {
      throw new BadRequestException(
        'Subscription snapshot is missing an expiration date',
      );
    }

    const plan = await this.medusaPlanService.getPlan(planId, userRole);

    const stillWithinCycle = new Date(snapshot.expAt).getTime() > Date.now();
    const expAt = stillWithinCycle
      ? new Date(snapshot.expAt)
      : this.calculateExpiration(new Date(), plan.billingCycle);

    const billing = await this.billingRepository.createRequest({
      userId: snapshot.userId,
      subscriptionId,
      planId: plan.id,
      tier: plan.tier,
      tokenCredit: plan.tokenCredit,
      expAt: expAt.toISOString(),
      amount: plan.price,
      currency: plan.currency ?? snapshot.currency,
      billingState: 'PLAN_CHANGE',
    });

    this.publishRequestCreated(billing);
    return this.toRequestResult(billing, snapshot, plan);
  }

  private toRequestResult(
    billing: Billing,
    snapshot: Billing,
    plan: Plan,
  ): BillingRequestResult {
    const carryOverTokens = snapshot.tokenBalance ?? 0;
    const newPlanTokens = plan.tokenCredit ?? 0;

    return {
      billing,
      breakdown: {
        carryOverTokens,
        newPlanTokens,
        projectedTotalTokens: carryOverTokens + newPlanTokens,
      },
      payment: {
        qrImage: plan.qrImage,
        deepLink: plan.deepLink,
      },
    };
  }

  async approveRequest(billingId: string, adminId: string): Promise<Billing> {
    const pending = await this.getPendingRequest(billingId);

    const payment = await this.paymentService.findLatestForBilling(billingId);
    if (!payment) {
      throw new BadRequestException('Pending payment evidence not found');
    }

    const now = new Date();
    await this.paymentService.updatePaymentStatus(payment.id, 'SUCCESS', now);

    const previous = pending.subscriptionId
      ? await this.billingRepository.findLatestBySubscriptionId(
          pending.subscriptionId,
          ACTIVE_SNAPSHOT_STATUSES,
        )
      : undefined;
    const newTokenBalance =
      (previous?.tokenBalance ?? 0) + (pending.tokenCredit ?? 0);

    const updated = await this.billingRepository.updateStatus(
      billingId,
      'PAID',
      newTokenBalance,
    );
    if (!updated) {
      throw new NotFoundException(
        `Billing ${billingId} was removed while the approval was being saved`,
      );
    }

    await this.redisService.del(this.cacheKey(billingId));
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

    await this.redisService.del(this.cacheKey(billingId));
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
    const snapshot = await this.getActiveSnapshot(userId, subscriptionId);

    if (snapshot.cancelledAt) {
      throw new BadRequestException('Subscription is already cancelled');
    }

    const updated = await this.billingRepository.cancel(snapshot.id, reason);
    if (!updated) {
      throw new NotFoundException(
        `Billing ${snapshot.id} was removed while the cancellation was being saved`,
      );
    }

    await this.redisService.del(this.cacheKey(snapshot.id));

    if (updated.cancelledAt) {
      this.publishExpired(updated, new Date(updated.cancelledAt));
    } else {
      this.logger.warn(
        `Skipping subscription.expired publish for billing ${updated.id}: missing cancelledAt`,
      );
    }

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
    adminId: string,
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

  async findById(userId: string, id: string): Promise<Billing> {
    assertObjectId(id, 'billingId');

    const cacheKey = this.cacheKey(id);
    const cached = await this.redisService.get<Billing>(cacheKey);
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

    await this.redisService.set(cacheKey, billing, CACHE_TTL_SECONDS);
    return billing;
  }

  async listByUser(userId: string): Promise<Billing[]> {
    return this.billingRepository.findByUserId(userId);
  }

  async list(): Promise<Billing[]> {
    return this.billingRepository.list();
  }

  async updateStatus(id: string, status: BillingStatus): Promise<Billing> {
    assertObjectId(id, 'billingId');

    const billing = await this.billingRepository.updateStatus(id, status);
    if (!billing) {
      throw new NotFoundException(`Billing ${id} not found`);
    }

    await this.redisService.del(this.cacheKey(id));
    this.rabbitMQService.publish('billing.status_changed', billing);
    return billing;
  }

  private cacheKey(id: string): string {
    return `billing:${id}`;
  }
}
