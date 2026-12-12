import { ObjectId } from 'mongodb';
import {
  Column,
  Entity,
  Index,
  ObjectIdColumn,
} from 'typeorm';

/** How one consume call ended. */
export const TOKEN_ATTEMPT_RESULTS = [
  'SUCCESS',
  'ALREADY_PROCESSED',
  'NO_TOKENS',
  'EXPIRED',
  'NO_SUBSCRIPTION',
  'REQUEST_ID_CONFLICT',
  'INVALID_REQUEST',
  'ERROR',
  'ROLE_MISMATCH',
] as const;

export type TokenAttemptResult = (typeof TOKEN_ATTEMPT_RESULTS)[number];

/**
 * One POST /internal/billings/tokens/consume call, whatever its outcome - the
 * admin's audit log of every cut SOS asked for. token_usages holds only the
 * cuts that happened (and makes requestId idempotent); this holds every
 * attempt, failed ones included. Calls refused for a bad X-Service-Key never
 * reach the service and are not logged here.
 */
@Entity('token_attempts')
export class TokenAttemptEntity {
  @ObjectIdColumn()
  id!: ObjectId;

  /** Absent when the call sent none; otherwise as sent (cut to 200 chars). */
  @Index()
  @Column({ nullable: true })
  requestId?: string;

  @Index()
  @Column({ nullable: true })
  userId?: string;

  @Column({ nullable: true })
  billingId?: string;

  @Index()
  @Column({ nullable: true })
  userRole?: string;

  @Column()
  result!: TokenAttemptResult;

  /** The HTTP status SOS received. */
  @Column()
  httpStatus!: number;

  @Column()
  message!: string;

  @Column({ nullable: true })
  balanceBefore?: number;

  @Column({ nullable: true })
  balanceAfter?: number;

  @Index()
  @Column()
  createdAt!: string | Date;

  @Index()
  @Column({ nullable: true })
  createdAtMs?: number;
}

export interface TokenAttempt {
  id: string;
  requestId?: string;
  userId?: string;
  billingId?: string;
  userRole?: string;
  result: TokenAttemptResult;
  httpStatus: number;
  message: string;
  balanceBefore?: number;
  balanceAfter?: number;
  createdAt: string;
}

export type NewTokenAttempt = Omit<TokenAttempt, 'id' | 'createdAt'>;

/** Admin filters for the attempt log; every field is optional. */
export interface TokenAttemptQuery {
  userId?: string;
  requestId?: string;
  userRole?: string;
  result?: TokenAttemptResult;
  from?: Date;
  to?: Date;
  page: number;
  limit: number;
}

export interface TokenAttemptPage {
  items: TokenAttempt[];
  page: number;
  limit: number;
  total: number;
}
