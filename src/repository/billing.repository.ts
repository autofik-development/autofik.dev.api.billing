import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { ObjectId } from 'mongodb';
import { MongoRepository } from 'typeorm';
import {
  Billing,
  BillingEntity,
  CreateBillingInput,
  CreateBillingRequestInput,
} from '../entities/billing.entity';
import { BillingStatus, USABLE_BILLING_STATUSES } from '../enum';
import { toIsoTimestamp } from '../utils/response.util';

@Injectable()
export class BillingRepository {
  constructor(
    @InjectRepository(BillingEntity)
    private readonly billingRepository: MongoRepository<BillingEntity>,
  ) {}

  async create(input: CreateBillingInput): Promise<Billing> {
    const billing = this.billingRepository.create({
      userId: input.userId,
      userRole: input.userRole,
      subscriptionId: input.subscriptionId,
      planId: input.planId,
      tier: input.tier,
      expAt: input.expAt ? new Date(input.expAt) : undefined,
      amount: input.amount,
      currency: input.currency,
      description: input.description,
      status: 'PENDING',
      dueAt: input.dueAt ? new Date(input.dueAt) : undefined,
      billingPeriod: input.billingPeriod,
      sourceEventId: input.sourceEventId,
      tokenCredit: input.tokenCredit,
      tokenBalance: input.tokenBalance,
    });

    const saved = await this.billingRepository.save(billing);
    return this.toBilling(saved);
  }

  async createIfNotExists(
    input: CreateBillingInput,
    status: BillingStatus,
  ): Promise<Billing | undefined> {
    if (input.subscriptionId && input.billingPeriod) {
      const existing = await this.billingRepository.findOneBy({
        subscriptionId: input.subscriptionId,
        billingPeriod: input.billingPeriod,
      });

      if (existing) {
        return undefined;
      }
    }

    const billing = this.billingRepository.create({
      userId: input.userId,
      userRole: input.userRole,
      subscriptionId: input.subscriptionId,
      planId: input.planId,
      tier: input.tier,
      expAt: input.expAt ? new Date(input.expAt) : undefined,
      amount: input.amount,
      currency: input.currency,
      description: input.description,
      status,
      dueAt: input.dueAt ? new Date(input.dueAt) : undefined,
      paidAt: status === 'PAID' ? new Date() : undefined,
      billingPeriod: input.billingPeriod,
      sourceEventId: input.sourceEventId,
      tokenCredit: input.tokenCredit,
      tokenBalance: input.tokenBalance,
      ...(input.isUnlimited ? { isUnlimited: true } : {}),
      billingState: input.billingState,
    });

    try {
      const saved = await this.billingRepository.save(billing);
      return this.toBilling(saved);
    } catch (error) {
      if (this.isDuplicateSourceEvent(error)) {
        return undefined;
      }

      throw error;
    }
  }

  async createRequest(input: CreateBillingRequestInput): Promise<Billing> {
    const billing = this.billingRepository.create({
      ...this.requestFields(input),
      status: 'DRAFT',
    });
    return this.toBilling(await this.billingRepository.save(billing));
  }

  async findDraftRequest(subscriptionId: string): Promise<Billing | undefined> {
    const draft = await this.billingRepository.findOneBy({
      subscriptionId,
      status: 'DRAFT',
    });
    return draft ? this.toBilling(draft) : undefined;
  }

  async updateDraftRequest(id: string, input: CreateBillingRequestInput) {
    return this.updateDraft(id, this.requestFields(input));
  }

  async submitDraftRequest(id: string) {
    return this.updateDraft(id, { status: 'PENDING' });
  }

  private async updateDraft(id: string, fields: Record<string, unknown>) {
    const updated = await this.billingRepository.findOneAndUpdate(
      { _id: new ObjectId(id), status: 'DRAFT' },
      { $set: { ...fields, updatedAt: new Date() } },
      { returnDocument: 'after' },
    );
    return updated ? this.findById(id) : undefined;
  }

  private requestFields(input: CreateBillingRequestInput) {
    return {
      userId: input.userId,
      userRole: input.userRole,
      subscriptionId: input.subscriptionId,
      planId: input.planId,
      tier: input.tier,
      tokenCredit: input.tokenCredit ?? 0,
      ...(input.isUnlimited ? { isUnlimited: true } : {}),
      expAt: new Date(input.expAt),
      amount: input.amount,
      currency: input.currency,
      dueAt: new Date(input.expAt),
      billingState: input.billingState,
    };
  }

  async findLatestBySubscriptionId(
    subscriptionId: string,
    status?: BillingStatus | BillingStatus[],
  ): Promise<Billing | undefined> {
    const allowedStatuses = Array.isArray(status)
      ? new Set(status)
      : status
        ? new Set([status])
        : undefined;

    const billings = await this.billingRepository.find({
      where: { subscriptionId },
    });

    const matching = allowedStatuses
      ? billings.filter((billing) => allowedStatuses.has(billing.status))
      : billings;

    const latest = matching.sort(
      (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
    )[0];

    return latest ? this.toBilling(latest) : undefined;
  }

  /** Distinct subscriptionIds that currently have at least one PAID billing row. */
  async findActiveSubscriptionIds(): Promise<string[]> {
    const billings = await this.billingRepository.find({
      where: { status: { $in: USABLE_BILLING_STATUSES } } as unknown as Partial<BillingEntity>,
    });

    const ids = new Set<string>();
    for (const billing of billings) {
      if (billing.subscriptionId) {
        ids.add(billing.subscriptionId);
      }
    }

    return Array.from(ids);
  }

  async markExpired(id: string, freeFallbackPending = false): Promise<Billing | undefined> {
    const now = new Date();
    for (const previousStatus of USABLE_BILLING_STATUSES) {
      const updated = await this.billingRepository.findOneAndUpdate(
        { _id: new ObjectId(id), status: previousStatus },
        {
          $set: {
            status: 'EXPIRED',
            previousStatus,
            updatedAt: now,
            ...(freeFallbackPending && { freeFallbackPending }),
          },
        },
        { returnDocument: 'after' },
      );

      if (updated) {
        return this.findById(id);
      }
    }

    return undefined;
  }

  async findPendingFreeFallbacks(): Promise<Billing[]> {
    const rows = await this.billingRepository.find({ where: { freeFallbackPending: true } });
    return rows.map((row) => this.toBilling(row));
  }

  async completeFreeFallback(id: string): Promise<void> {
    await this.billingRepository.findOneAndUpdate(
      { _id: new ObjectId(id), freeFallbackPending: true },
      { $set: { freeFallbackPending: false } },
    );
  }

  async createFreeFallback(expired: Billing, input: CreateBillingInput): Promise<Billing> {
    const id = new ObjectId(createHash('sha256').update(`free-fallback:${expired.id}`).digest('hex').slice(0, 24));
    const existing = await this.findById(id.toHexString());
    if (existing) return existing;

    const now = new Date(Math.max(Date.now(), Date.parse(expired.createdAt) + 1));
    try {
      await this.billingRepository.insertOne({
        _id: id,
        ...input,
        status: 'FREE',
        expAt: input.expAt ? new Date(input.expAt) : undefined,
        dueAt: input.dueAt ? new Date(input.dueAt) : undefined,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 11000) {
        throw error;
      }
    }
    const current = await this.findById(id.toHexString());
    if (!current) throw new Error('Free fallback billing was not saved');
    return current;
  }

  async findPendingRequestBySubscriptionId(
    subscriptionId: string,
  ): Promise<Billing | undefined> {
    const billings = await this.billingRepository.find({
      where: { subscriptionId, status: 'PENDING' },
    });

    const pendingRequest = billings.find((billing) => !!billing.billingState);
    return pendingRequest ? this.toBilling(pendingRequest) : undefined;
  }

  /**
   * Drafts last updated before, or legacy pending requests created before
   * `createdBefore`: candidates for the unpaid-request timeout. (The caller
   * still checks that no payment was submitted.)
   */
  async findPendingRequestsCreatedBefore(
    createdBefore: Date,
  ): Promise<Billing[]> {
    const billings = await this.billingRepository.find({
      where: {
        $or: [
          { status: 'DRAFT', updatedAt: { $lt: createdBefore } },
          { status: 'PENDING', createdAt: { $lt: createdBefore } },
        ],
      } as unknown as Partial<BillingEntity>,
    });

    return billings
      .filter(
        (billing) =>
          billing.billingState === 'RENEWAL' ||
          billing.billingState === 'PLAN_CHANGE',
      )
      .map((billing) => this.toBilling(billing));
  }

  /**
   * Cancels a stale draft or legacy pending request in one atomic step, so a request
   * that was approved, rejected or paid meanwhile is never cancelled.
   * Undefined when it changed while the timeout job was running.
   */
  async cancelPendingRequest(
    id: string,
    reason: string,
    now: Date,
    draftUpdatedAt?: string,
  ): Promise<Billing | undefined> {
    const updated = await this.billingRepository.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        ...(draftUpdatedAt
          ? { status: 'DRAFT', updatedAt: new Date(draftUpdatedAt) }
          : { status: 'PENDING' }),
      },
      {
        // No cancelledAt: on a billing row that marks a cancelled
        // SUBSCRIPTION (status EXPIRED). updatedAt records when this happened.
        $set: {
          status: 'CANCELLED',
          cancellationReason: reason,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' },
    );

    return updated ? this.findById(id) : undefined;
  }

  async reject(id: string, reason: string): Promise<Billing | undefined> {
    const billing = await this.billingRepository.findOneBy(this.byObjectId(id));

    if (!billing) {
      return undefined;
    }

    const updated = this.billingRepository.merge(billing, {
      status: 'FAILED',
      rejectionReason: reason,
    });

    const saved = await this.billingRepository.save(updated);
    return this.toBilling(saved);
  }

  async cancel(id: string, reason: string): Promise<Billing | undefined> {
    const now = new Date();
    const updated = await this.billingRepository.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        status: { $in: USABLE_BILLING_STATUSES },
        cancelledAt: null,
        expAt: { $gt: now },
      },
      {
        $set: { cancelledAt: now, cancellationReason: reason, updatedAt: now },
      },
      { returnDocument: 'after' },
    );

    return updated ? this.findById(id) : undefined;
  }

  async findById(id: string): Promise<Billing | undefined> {
    const billing = await this.billingRepository.findOneBy(this.byObjectId(id));

    return billing ? this.toBilling(billing) : undefined;
  }

  async findByUserId(userId: string): Promise<Billing[]> {
    const billings = await this.billingRepository.find({
      where: { userId },
    });

    return billings
      .sort(
        (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
      )
      .map((billing) => this.toBilling(billing));
  }

  /** The user's latest billing in one of the given statuses (by createdAt). */
  async findLatestByUserId(
    userId: string,
    statuses: BillingStatus[],
  ): Promise<Billing | undefined> {
    const allowed = new Set(statuses);
    const billings = await this.billingRepository.find({
      where: { userId },
    });

    const latest = billings
      .filter((billing) => allowed.has(billing.status))
      .sort(
        (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
      )[0];

    return latest ? this.toBilling(latest) : undefined;
  }

  /**
   * Takes exactly one token off a PAID, unexpired billing in a single atomic
   * update: two concurrent cuts can never both take the last token, and the
   * balance never goes below 0 - also across service instances, which the
   * in-process lock does not cover. Returns the balance after the cut, or
   * undefined when the row no longer qualifies.
   */
  async consumeOneToken(id: string, now: Date): Promise<number | undefined> {
    const updated = await this.billingRepository.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        status: { $in: USABLE_BILLING_STATUSES },
        tokenBalance: { $gte: 1 },
        expAt: { $gt: now },
      },
      { $inc: { tokenBalance: -1 }, $set: { updatedAt: now } },
      { returnDocument: 'after' },
    );

    const balance = (updated as { tokenBalance?: unknown } | null)
      ?.tokenBalance;
    return typeof balance === 'number' ? balance : undefined;
  }

  async list(): Promise<Billing[]> {
    const billings = await this.billingRepository.find();

    return billings
      .sort(
        (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
      )
      .map((billing) => this.toBilling(billing));
  }

  async updateStatus(
    id: string,
    status: BillingStatus,
    tokenBalance?: number,
  ): Promise<Billing | undefined> {
    const billing = await this.billingRepository.findOneBy(this.byObjectId(id));

    if (!billing) {
      return undefined;
    }

    const updated = this.billingRepository.merge(billing, {
      status,
      paidAt: status === 'PAID' ? new Date() : billing.paidAt,
      tokenBalance: tokenBalance ?? billing.tokenBalance,
    });

    const saved = await this.billingRepository.save(updated);
    return this.toBilling(saved);
  }

  private toBilling(billing: BillingEntity): Billing {
    return {
      id: billing.id.toHexString(),
      userId: billing.userId,
      userRole: billing.userRole,
      subscriptionId: billing.subscriptionId,
      planId: billing.planId,
      tier: billing.tier,
      tokenCredit: billing.tokenCredit,
      tokenBalance: billing.tokenBalance,
      ...(billing.isUnlimited || billing.tier === 'Unlimited' ? { isUnlimited: true } : {}),
      expAt: this.toOptionalISOString(billing.expAt),
      amount: billing.amount,
      currency: billing.currency,
      description: billing.description,
      status: billing.status,
      previousStatus:
        billing.previousStatus ??
        (billing.status === 'EXPIRED'
          ? billing.paidAt && billing.amount > 0
            ? 'PAID'
            : 'FREE'
          : undefined),
      dueAt: toIsoTimestamp(billing.dueAt),
      paidAt: toIsoTimestamp(billing.paidAt),
      billingPeriod: billing.billingPeriod,
      sourceEventId: billing.sourceEventId,
      billingState: billing.billingState,
      rejectionReason: billing.rejectionReason,
      cancelledAt: this.toOptionalISOString(billing.cancelledAt),
      cancellationReason: billing.cancellationReason,
      createdAt: billing.createdAt.toISOString(),
      updatedAt: billing.updatedAt.toISOString(),
    };
  }

  private byObjectId(id: string): Partial<BillingEntity> {
    return { _id: new ObjectId(id) } as unknown as Partial<BillingEntity>;
  }

  private toOptionalISOString(value: Date | undefined): string | undefined {
    return value ? value.toISOString() : undefined;
  }

  private isDuplicateSourceEvent(error: unknown): boolean {
    return (error as { code?: number } | undefined)?.code === 11000;
  }
}
