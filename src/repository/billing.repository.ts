import { storeDates, readIso, createdTime, parseTimestamp } from '../utils/response.util';
import { RedisService } from '../utils/redis.service';
import { Injectable, Logger } from '@nestjs/common';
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

function historyTtlSeconds(): number {
  const raw = process.env.BILLING_HISTORY_CACHE_TTL_SECONDS?.trim() ?? '';
  const seconds = Number(raw);
  return /^\d+$/.test(raw) && seconds > 0 && Number.isSafeInteger(seconds * 1000)
    ? seconds
    : 10;
}

@Injectable()
export class BillingRepository {
  private readonly logger = new Logger(BillingRepository.name);

  constructor(
    @InjectRepository(BillingEntity)
    private readonly billingRepository: MongoRepository<BillingEntity>,
    private readonly redis?: RedisService,
  ) {}

  private historyKey(userId: string): string {
    return 'billing:history:v1:' + userId;
  }

  private async invalidateHistory(userId: string): Promise<void> {
    try {
      await this.redis?.del(this.historyKey(userId));
    } catch {
      this.logger.warn('Billing history eviction failed. The entry will expire automatically.');
    }
  }

  private async afterWrite<T extends Billing | undefined>(row: T): Promise<T> {
    if (row) await this.invalidateHistory(row.userId);
    return row;
  }

  // Only the mobile history view may use cached data. Eligibility and payment
  // decisions always use fresh reads. A concurrent write deletes the marker,
  // preventing an older in-flight read from restoring stale history.
  async mobileHistory(userId: string): Promise<Billing[]> {
    if (!this.redis) return this.findByUserId(userId);
    const key = this.historyKey(userId);
    const marker = new ObjectId().toHexString();
    let ownsMarker = false;
    try {
      const cached = await this.redis.get<unknown>(key);
      if (Array.isArray(cached) && cached.length &&
          cached.every(row => row?.userId === userId && typeof row.id === 'string')) {
        return cached;
      }
      if (cached === undefined) {
        ownsMarker = await this.redis.setIfAbsent(key, marker, 5);
      }
    } catch {
      this.logger.warn('Billing history cache unavailable');
    }

    const rows = await this.findByUserId(userId);
    if (ownsMarker && rows.length) {
      try {
        await this.redis.getClient().eval(
          "if redis.call('GET', KEYS[1]) == ARGV[1] then " +
          "return redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) end return 0",
          1, key, JSON.stringify(marker), JSON.stringify(rows), historyTtlSeconds(),
        );
      } catch {
        this.logger.warn('Billing history cache fill failed');
      }
    }
    return rows;
  }

  // Keep the original BSON date type when updating pre-rollout documents.
  private async usesLegacyDates(id: string): Promise<boolean> {
    const row = await this.billingRepository.findOneBy(this.byObjectId(id));
    return row?.createdAt instanceof Date;
  }

  async create(input: CreateBillingInput): Promise<Billing> {
    const billing = this.billingRepository.create(storeDates({
      createdAt: new Date(),
      updatedAt: new Date(),
      userId: input.userId,
      userRole: input.userRole,
      subscriptionId: input.subscriptionId,
      planId: input.planId,
      tier: input.tier,
      expAt: input.expAt ? parseTimestamp(input.expAt) : undefined,
      amount: input.amount,
      currency: input.currency,
      description: input.description,
      status: 'PENDING' as const,
      dueAt: input.dueAt ? parseTimestamp(input.dueAt) : undefined,
      billingPeriod: input.billingPeriod,
      sourceEventId: input.sourceEventId,
      tokenCredit: input.tokenCredit,
      tokenBalance: input.tokenBalance,
    }));

    const saved = await this.billingRepository.save(billing);
    return this.afterWrite(this.toBilling(saved));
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

    const billing = this.billingRepository.create(storeDates({
      createdAt: new Date(),
      updatedAt: new Date(),
      userId: input.userId,
      userRole: input.userRole,
      subscriptionId: input.subscriptionId,
      planId: input.planId,
      tier: input.tier,
      expAt: input.expAt ? parseTimestamp(input.expAt) : undefined,
      amount: input.amount,
      currency: input.currency,
      description: input.description,
      status,
      dueAt: input.dueAt ? parseTimestamp(input.dueAt) : undefined,
      paidAt: status === 'PAID' ? new Date() : undefined,
      billingPeriod: input.billingPeriod,
      sourceEventId: input.sourceEventId,
      tokenCredit: input.tokenCredit,
      tokenBalance: input.tokenBalance,
      ...(input.isUnlimited ? { isUnlimited: true } : {}),
      billingState: input.billingState,
    }));

    try {
      const saved = await this.billingRepository.save(billing);
      return this.afterWrite(this.toBilling(saved));
    } catch (error) {
      if (this.isDuplicateSourceEvent(error)) {
        return undefined;
      }

      throw error;
    }
  }

  async createRequest(input: CreateBillingRequestInput): Promise<Billing> {
    const billing = this.billingRepository.create(storeDates({
      createdAt: new Date(),
      updatedAt: new Date(),
      ...this.requestFields(input),
      status: 'DRAFT' as const,
    }));
    return this.afterWrite(this.toBilling(await this.billingRepository.save(billing)));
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
      { $set: storeDates({ ...fields, updatedAt: new Date() }, await this.usesLegacyDates(id)) },
      { returnDocument: 'after' },
    );
    return updated ? this.afterWrite(await this.findById(id)) : undefined;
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
      expAt: parseTimestamp(input.expAt),
      amount: input.amount,
      currency: input.currency,
      dueAt: parseTimestamp(input.expAt),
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
      (left, right) => createdTime(right) - createdTime(left),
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
    const legacy = await this.usesLegacyDates(id);
    for (const previousStatus of USABLE_BILLING_STATUSES) {
      const updated = await this.billingRepository.findOneAndUpdate(
        { _id: new ObjectId(id), status: previousStatus },
        {
          $set: {
            status: 'EXPIRED',
            previousStatus,
            ...storeDates({ updatedAt: now }, legacy),
            ...(freeFallbackPending && { freeFallbackPending }),
          },
        },
        { returnDocument: 'after' },
      );

      if (updated) {
        return this.afterWrite(await this.findById(id));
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
      await this.billingRepository.insertOne(storeDates({
        _id: id,
        ...input,
        status: 'FREE',
        expAt: input.expAt ? parseTimestamp(input.expAt) : undefined,
        dueAt: input.dueAt ? parseTimestamp(input.dueAt) : undefined,
        createdAt: now,
        updatedAt: now,
      }));
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 11000) {
        throw error;
      }
    }
    const current = await this.findById(id.toHexString());
    if (!current) throw new Error('Free fallback billing was not saved');
    return this.afterWrite(current);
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
          { status: 'DRAFT', updatedAtMs: { $lt: createdBefore.getTime() } },
          { status: 'PENDING', createdAtMs: { $lt: createdBefore.getTime() } },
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
    const legacy = await this.usesLegacyDates(id);
    const updated = await this.billingRepository.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        ...(draftUpdatedAt
          ? { status: 'DRAFT', ...(legacy ? { updatedAt: new Date(draftUpdatedAt) } : { updatedAtMs: Date.parse(draftUpdatedAt) }) }
          : { status: 'PENDING' }),
      },
      {
        // No cancelledAt: on a billing row that marks a cancelled
        // SUBSCRIPTION (status EXPIRED). updatedAt records when this happened.
        $set: {
          status: 'CANCELLED',
          cancellationReason: reason,
          ...storeDates({ updatedAt: now }, legacy),
        },
      },
      { returnDocument: 'after' },
    );

    return updated ? this.afterWrite(await this.findById(id)) : undefined;
  }

  async reject(id: string, reason: string): Promise<Billing | undefined> {
    const billing = await this.billingRepository.findOneBy(this.byObjectId(id));

    if (!billing) {
      return undefined;
    }

    const updated = this.billingRepository.merge(billing, {
      status: 'FAILED',
      ...storeDates({ updatedAt: new Date() }, billing.createdAt instanceof Date),
      rejectionReason: reason,
    });

    const saved = await this.billingRepository.save(updated);
    return this.afterWrite(this.toBilling(saved));
  }

  async cancel(id: string, reason: string): Promise<Billing | undefined> {
    const legacy = await this.usesLegacyDates(id);
    const now = new Date();
    const updated = await this.billingRepository.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        status: { $in: USABLE_BILLING_STATUSES },
        cancelledAt: null,
        ...(legacy ? { expAt: { $gt: now } } : { expAtMs: { $gt: now.getTime() } }),
      },
      {
        $set: storeDates({ cancelledAt: now, cancellationReason: reason, updatedAt: now }, legacy),
      },
      { returnDocument: 'after' },
    );

    return updated ? this.afterWrite(await this.findById(id)) : undefined;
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
        (left, right) => createdTime(right) - createdTime(left),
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
        (left, right) => createdTime(right) - createdTime(left),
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
    const legacy = await this.usesLegacyDates(id);
    const updated = await this.billingRepository.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        status: { $in: USABLE_BILLING_STATUSES },
        tokenBalance: { $gte: 1 },
        ...(legacy ? { expAt: { $gt: now } } : { expAtMs: { $gt: now.getTime() } }),
      },
      { $inc: { tokenBalance: -1 }, $set: storeDates({ updatedAt: now }, legacy) },
      { returnDocument: 'after' },
    );

    if (updated?.userId) await this.invalidateHistory(updated.userId);
    const balance = (updated as { tokenBalance?: unknown } | null)
      ?.tokenBalance;
    return typeof balance === 'number' ? balance : undefined;
  }

  async list(): Promise<Billing[]> {
    const billings = await this.billingRepository.find();

    return billings
      .sort(
        (left, right) => createdTime(right) - createdTime(left),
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
      ...storeDates({
        updatedAt: new Date(),
        ...(status === 'PAID' && { paidAt: new Date() }),
      }, billing.createdAt instanceof Date),
      tokenBalance: tokenBalance ?? billing.tokenBalance,
    });

    const saved = await this.billingRepository.save(updated);
    return this.afterWrite(this.toBilling(saved));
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
      expAt: readIso(billing.expAt, billing.expAtMs),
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
      dueAt: readIso(billing.dueAt, billing.dueAtMs),
      paidAt: readIso(billing.paidAt, billing.paidAtMs),
      billingPeriod: billing.billingPeriod,
      sourceEventId: billing.sourceEventId,
      billingState: billing.billingState,
      rejectionReason: billing.rejectionReason,
      cancelledAt: readIso(billing.cancelledAt, billing.cancelledAtMs),
      cancellationReason: billing.cancellationReason,
      createdAt: readIso(billing.createdAt, billing.createdAtMs),
      updatedAt: readIso(billing.updatedAt, billing.updatedAtMs),
    };
  }

  private byObjectId(id: string): Partial<BillingEntity> {
    return { _id: new ObjectId(id) } as unknown as Partial<BillingEntity>;
  }


  private isDuplicateSourceEvent(error: unknown): boolean {
    return (error as { code?: number } | undefined)?.code === 11000;
  }
}
