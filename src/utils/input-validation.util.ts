import { parseTimestamp } from './response.util';
import { BadRequestException } from '@nestjs/common';
import type { CreateBillingInput } from '../entities/billing.entity';
import type { SubscriptionApprovedEvent } from '../entities/subscription-event.entity';
import {
  TOKEN_ATTEMPT_RESULTS,
  type TokenAttemptQuery,
  type TokenAttemptResult,
} from '../entities/token-attempt.entity';
import { BILLING_STATUSES, type BillingStatus } from '../enum';

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isAbsent = (value: unknown): boolean =>
  value === undefined || value === null;

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isParseableDate = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(parseTimestamp(value).getTime());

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
  optionalString(body.userRole, 'userRole');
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

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** SSO account uuid, the key billing files a customer's rows under. */
export function assertUserUuid(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new BadRequestException('userId must be a valid uuid');
  }
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/** The SOS job id that makes a token cut idempotent. */
export function assertRequestId(value: unknown): asserts value is string {
  if (value === undefined || value === null || value === '') {
    throw new BadRequestException('requestId is required');
  }
  if (typeof value !== 'string' || !REQUEST_ID_PATTERN.test(value)) {
    throw new BadRequestException(
      'requestId must be 1-128 characters of A-Z a-z 0-9 _ . : -',
    );
  }
}

const USER_ROLE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * The required `userRole` query parameter on GET /internal/billings/verify:
 * the customer's SSO role as the SOS service resolved it. Billing stores no
 * role of its own on the request, so a missing or blank value is refused
 * rather than guessed. The value is kept as SOS sent it (only trimmed), never
 * re-cased; verify compares it with rolesMatch, which ignores case. Note Express turns a
 * repeated query parameter into an array, which is rejected below.
 */
export function parseUserRole(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    throw new BadRequestException('userRole is required');
  }
  if (typeof value !== 'string') {
    throw new BadRequestException('userRole must be a string');
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new BadRequestException('userRole is required');
  }
  if (!USER_ROLE_PATTERN.test(trimmed)) {
    throw new BadRequestException(
      'userRole must be 1-64 characters: a letter then A-Z a-z 0-9 _ -',
    );
  }
  return trimmed;
}

const MAX_PAGE_SIZE = 100;

function positiveInt(
  value: unknown,
  field: string,
  fallback: number,
  max?: number,
): number {
  if (value === undefined || value === '') {
    return fallback;
  }
  const parsed = typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || (max && parsed > max)) {
    throw new BadRequestException(
      `${field} must be an integer from 1${max ? ` to ${max}` : ''}`,
    );
  }
  return parsed;
}

function optionalQueryDate(value: unknown, field: string): Date | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  if (!isParseableDate(value)) {
    throw new BadRequestException(`${field} must be a valid date`);
  }
  return parseTimestamp(value);
}

/** Query string of GET /admin/billings/tokens/attempts; every filter is optional. */
export function parseTokenAttemptQuery(
  raw: Record<string, unknown>,
): TokenAttemptQuery {
  const query: TokenAttemptQuery = {
    page: positiveInt(raw.page, 'page', 1),
    limit: positiveInt(raw.limit, 'limit', 20, MAX_PAGE_SIZE),
  };

  if (raw.userId !== undefined && raw.userId !== '') {
    assertUserUuid(raw.userId);
    query.userId = raw.userId;
  }
  if (raw.requestId !== undefined && raw.requestId !== '') {
    assertRequestId(raw.requestId);
    query.requestId = raw.requestId;
  }
  if (raw.userRole !== undefined && raw.userRole !== '') {
    // Same rule as the role SOS sends, so only a plain string reaches Mongo.
    query.userRole = parseUserRole(raw.userRole);
  }
  if (raw.result !== undefined && raw.result !== '') {
    if (!(TOKEN_ATTEMPT_RESULTS as readonly unknown[]).includes(raw.result)) {
      throw new BadRequestException(
        `result must be one of ${TOKEN_ATTEMPT_RESULTS.join(', ')}`,
      );
    }
    query.result = raw.result as TokenAttemptResult;
  }
  query.from = optionalQueryDate(raw.from, 'from');
  query.to = optionalQueryDate(raw.to, 'to');
  if (query.from && query.to && query.from > query.to) {
    throw new BadRequestException('from must not be after to');
  }

  return query;
}

/** Free-text reasons (reject / cancel) are stored and echoed in push notifications. */
export function assertReason(reason: unknown): asserts reason is string {
  requireString(reason, 'reason');
}

/** planId of a plan-change request: a non-empty string (400 otherwise). */
export function assertPlanId(planId: unknown): asserts planId is string {
  if (typeof planId !== 'string' || planId.trim() === '') {
    throw new BadRequestException('planId must be a non-empty string');
  }
}
