import { BadRequestException } from '@nestjs/common';
import type { CreateBillingInput } from '../entities/billing';
import type { SubscriptionApprovedEvent } from '../entities/subscriptionEvent';
import { BILLING_STATUSES, type BillingStatus } from '../enum';

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isAbsent = (value: unknown): boolean =>
  value === undefined || value === null;

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isParseableDate = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(new Date(value).getTime());

function requireString(value: unknown, field: string): void {
  if (!isNonEmptyString(value)) {
    throw new BadRequestException(`${field} is required`);
  }
}

function optionalString(value: unknown, field: string): void {
  if (!isAbsent(value) && typeof value !== 'string') {
    throw new BadRequestException(`${field} must be a string`);
  }
}

function optionalTokens(value: unknown, field: string): void {
  if (!isAbsent(value) && !isFiniteNonNegative(value)) {
    throw new BadRequestException(`${field} must be a non-negative number`);
  }
}

function optionalDate(value: unknown, field: string): void {
  if (!isAbsent(value) && !isParseableDate(value)) {
    throw new BadRequestException(`${field} must be a valid date`);
  }
}

function requireAmount(value: unknown): void {
  if (!isFiniteNonNegative(value)) {
    throw new BadRequestException('amount must be a non-negative number');
  }
}

/** Shape check for POST /billings (CreateBillingInput + the controller's swagger schema). */
export function assertValidCreateBillingInput(input: unknown): void {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new BadRequestException('Request body must be an object');
  }

  const body = input as Partial<Record<keyof CreateBillingInput, unknown>>;

  requireString(body.userId, 'userId');
  requireAmount(body.amount);
  requireString(body.currency, 'currency');
  optionalString(body.subscriptionId, 'subscriptionId');
  optionalString(body.planId, 'planId');
  optionalString(body.tier, 'tier');
  optionalString(body.description, 'description');
  optionalString(body.billingPeriod, 'billingPeriod');
  optionalString(body.sourceEventId, 'sourceEventId');
  optionalTokens(body.tokenCredit, 'tokenCredit');
  optionalTokens(body.tokenBalance, 'tokenBalance');
  optionalDate(body.expAt, 'expAt');
  optionalDate(body.dueAt, 'dueAt');
}

/**
 * Shape check for an inbound subscription.approved message. Messages come from
 * another service over the broker, so a malformed one must be refused (and
 * nacked by the transport) instead of being persisted as a corrupt billing row.
 */
export function assertValidApprovalEvent(event: unknown): void {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    throw new BadRequestException('Subscription event must be an object');
  }

  const body = event as Partial<
    Record<keyof SubscriptionApprovedEvent, unknown>
  >;

  requireString(body.eventId, 'eventId');
  requireString(body.subscriptionId, 'subscriptionId');
  requireString(body.userId, 'userId');
  requireString(body.currency, 'currency');
  requireAmount(body.amount);
  if (typeof body.planId !== 'string') {
    throw new BadRequestException('planId must be a string');
  }
  if (typeof body.tier !== 'string') {
    throw new BadRequestException('tier must be a string');
  }
  if (!isParseableDate(body.startAt)) {
    throw new BadRequestException('startAt must be a valid date');
  }
  if (!isParseableDate(body.expAt)) {
    throw new BadRequestException('expAt must be a valid date');
  }
  optionalTokens(body.tokensGranted, 'tokensGranted');
}

export function assertBillingStatus(
  status: unknown,
): asserts status is BillingStatus {
  if (!(BILLING_STATUSES as readonly unknown[]).includes(status)) {
    throw new BadRequestException(
      `status must be one of ${BILLING_STATUSES.join(', ')}`,
    );
  }
}

/** Free-text reasons (reject / cancel) are stored and echoed in push notifications. */
export function assertReason(reason: unknown): asserts reason is string {
  requireString(reason, 'reason');
}
