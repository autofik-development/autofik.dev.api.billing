import { ObjectId } from 'mongodb';
import {
  Column,
  Entity,
  Index,
  ObjectIdColumn,
} from 'typeorm';

export type TokenUsageStatus = 'PENDING' | 'DONE';

/**
 * One token consumed by the SOS service. requestId is SOS's own job id: the
 * unique index makes a retried consume (same requestId) return the first
 * result instead of cutting a second token, even across service instances.
 * The row is also the audit trail of every cut.
 */
@Entity('token_usages')
export class TokenUsageEntity {
  @ObjectIdColumn()
  id!: ObjectId;

  @Index({ unique: true })
  @Column()
  requestId!: string;

  @Column()
  userId!: string;

  @Column()
  billingId!: string;

  @Column({ nullable: true })
  userRole?: string;

  /** PENDING while the cut is in flight, DONE once the balance was decremented. */
  @Column()
  status!: TokenUsageStatus;

  @Column({ nullable: true })
  balanceBefore?: number;

  @Column({ nullable: true })
  balanceAfter?: number;

  @Column({ nullable: true })
  consumedAt?: string | Date;

  @Column({ nullable: true })
  consumedAtMs?: number;

  @Column()
  createdAt!: string | Date;

  @Column({ nullable: true })
  createdAtMs?: number;
}

export interface TokenUsage {
  id: string;
  requestId: string;
  userId: string;
  billingId: string;
  userRole?: string;
  status: TokenUsageStatus;
  balanceBefore?: number;
  balanceAfter?: number;
  consumedAt?: string;
  createdAt: string;
}

/** GET /internal/billings/verify - what SOS reads before starting a job. */
export interface BillingVerification {
  userId: string;
  billingId: string | null;
  planId: string | null;
  tier: string | null;
  /**
   * The customer's role (e.g. GARAGE), echoed from the required `userRole`
   * query parameter, uppercased. Informational: it never changes canUse.
   */
  userRole: string;
  tokenBalance: number;
  expired: boolean;
  canUse: boolean;
}

/** POST /internal/billings/tokens/consume - the result of one cut. */
export interface TokenConsumption {
  userId: string;
  billingId: string;
  userRole?: string;
  requestId: string;
  consumed: 0 | 1;
  tokenBalance: number;
  consumedAt: string;
  alreadyProcessed: boolean;
}

/** Published as billing.tokens_consumed so Subscription can mirror the balance. */
export interface TokensConsumedEvent {
  eventType: 'billing.tokens_consumed';
  eventId: string;
  userId: string;
  subscriptionId?: string;
  billingId: string;
  userRole?: string;
  requestId: string;
  consumed: 0 | 1;
  /** Absolute balance after the cut, as approve/renew events carry it. */
  tokenBalance: number;
  consumedAt: string;
}
