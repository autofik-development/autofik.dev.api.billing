import { ObjectId } from 'mongodb';
import {
  Column,
  Entity,
  Index,
  ObjectIdColumn,
} from 'typeorm';
import type { BillingRequestType, BillingStatus } from '../enum';

@Entity('billings')
export class BillingEntity {
  @ObjectIdColumn()
  id!: ObjectId;

  @Index()
  @Column()
  userId!: string;

  /**
   * The customer's SSO role when this billing was created (e.g. GARAGE).
   * Optional: rows created before roles were recorded have none, and billing
   * cannot invent one for them.
   */
  @Column()
  userRole!: string;

  @Column({ nullable: true })
  subscriptionId?: string;

  @Column({ nullable: true })
  planId?: string;

  @Column({ nullable: true })
  tier?: string;

  @Column({ nullable: true })
  tokenCredit?: number;

  /** Running total token balance for this subscription, as of this row. Billing's own copy (source of truth); Subscription mirrors it. */
  @Column({ nullable: true })
  tokenBalance?: number;

  @Column({ nullable: true })
  isUnlimited?: boolean;

  @Column({ nullable: true })
  expAt?: string | Date;

  @Column({ nullable: true })
  expAtMs?: number;

  @Column()
  amount!: number;

  @Column()
  currency!: string;

  @Column({ nullable: true })
  description?: string;

  @Column()
  status!: BillingStatus;

  @Column({ nullable: true })
  previousStatus?: BillingStatus;

  @Column({ nullable: true })
  dueAt?: string | Date;

  @Column({ nullable: true })
  dueAtMs?: number;

  @Column({ nullable: true })
  paidAt?: string | Date;

  @Column({ nullable: true })
  paidAtMs?: number;

  @Column({ nullable: true })
  billingPeriod?: string;

  // NOTE: no unique index here. TypeORM's MongoDB driver writes an explicit
  // null for unset optional columns instead of omitting the key, which
  // defeats Mongo's sparse-index null exclusion and collides across
  // unrelated rows that never set sourceEventId (e.g. createRequest()).
  // Duplicate inbound-event protection is enforced in application code via
  // BillingRepository.createIfNotExists()'s pre-insert lookup instead.
  // TODO(pre-production): revisit a real DB-level guard, e.g. a manually
  // created partial index (MongoDB partialFilterExpression) applied outside
  // TypeORM's synchronize, which doesn't support partial indexes.
  @Column({ nullable: true })
  sourceEventId?: string;

  @Column({ nullable: true })
  billingState?: BillingRequestType;

  @Column({ nullable: true })
  rejectionReason?: string;

  @Column({ nullable: true })
  cancelledAt?: string | Date;

  @Column({ nullable: true })
  cancelledAtMs?: number;

  @Column({ nullable: true })
  cancellationReason?: string;

  @Column({ nullable: true })
  freeFallbackPending?: boolean;

  @Column()
  createdAt!: string | Date;

  @Column({ nullable: true })
  createdAtMs?: number;

  @Column()
  updatedAt!: string | Date;

  @Column({ nullable: true })
  updatedAtMs?: number;
}

export interface Billing {
  id: string;
  userId: string;
  userRole: string;
  subscriptionId?: string;
  planId?: string;
  tier?: string;
  tokenCredit?: number;
  tokenBalance?: number;
  isUnlimited?: boolean;
  expAt?: string;
  amount: number;
  currency: string;
  description?: string;
  status: BillingStatus;
  previousStatus?: BillingStatus;
  dueAt?: string;
  paidAt?: string;
  billingPeriod?: string;
  sourceEventId?: string;
  billingState?: BillingRequestType;
  rejectionReason?: string;
  cancelledAt?: string;
  cancellationReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBillingInput {
  userId: string;
  userRole?: string;
  subscriptionId?: string;
  planId?: string;
  tier?: string;
  tokenCredit?: number;
  tokenBalance?: number;
  isUnlimited?: boolean;
  expAt?: string;
  amount: number;
  currency: string;
  description?: string;
  dueAt?: string;
  billingPeriod?: string;
  sourceEventId?: string;
  billingState?: BillingRequestType;
}

/** Token math shown on the renewal/plan-change confirmation screen. */
export interface BillingBreakdown {
  carryOverTokens: number;
  newPlanTokens: number;
  projectedTotalTokens: number;
}

/** Static KHQR details carried on the target plan, for the pay-detail screen. */
export interface BillingRequestPayment {
  qrImage?: string;
  deepLink?: string;
}

export interface BillingRequestResult {
  billing: Billing;
  breakdown: BillingBreakdown;
  payment: BillingRequestPayment;
}

/** Current plan snapshot for a subscription, for the renew-plan screen. */
export interface SubscriptionSummary {
  subscriptionId: string;
  planId?: string;
  planName: string | null;
  features: { items: Record<string, string> };
  tier?: string;
  price: number;
  currency: string;
  status: BillingStatus;
  previousStatus?: BillingStatus;
  state: 'ACTIVE' | 'EXPIRED' | 'CANCELLED';
  tokenBalance: number;
  expAt?: string;
}

export interface CreateBillingRequestInput {
  userId: string;
  userRole?: string;
  subscriptionId: string;
  planId: string;
  tier: string;
  tokenCredit?: number;
  expAt: string;
  isUnlimited?: boolean;
  amount: number;
  currency: string;
  billingState: BillingRequestType;
}
