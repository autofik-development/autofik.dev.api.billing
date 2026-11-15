import fc from 'fast-check';
import { ObjectId } from 'mongodb';
import type { SubscriptionApprovedEvent } from '../../../src/entities/subscription-event.entity';
import { BILLING_STATES, BILLING_STATUSES } from './harness';

/**
 * Reusable generators. Each domain value comes in four flavours: valid,
 * boundary, invalid and adversarial, mixed with weights so runs are not
 * dominated by pure noise (which would only ever hit the first validation).
 */

const HEX = '0123456789abcdef'.split('');
const hexChar = fc.constantFrom(...HEX);
const hexOf = (length: number) =>
  fc
    .array(hexChar, { minLength: length, maxLength: length })
    .map((c) => c.join(''));

// --- strings ---------------------------------------------------------------

/** Hand-picked strings that historically break parsers, loggers and queries. */
export const nastyStrings = [
  '',
  ' ',
  '   ',
  '\t\n\r',
  '\u0000',
  'a\u0000b',
  'line1\r\nX-Injected: yes',
  '‮⁦bidi',
  '😀',
  '👨‍👩‍👧‍👦',
  'é', // precomposed
  'é', // decomposed
  'İstanbul',
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  '$ne',
  '$where',
  '{"$gt":""}',
  "'; DROP TABLE billings;--",
  '<script>alert(1)</script>',
  '${jndi:ldap://fuzz.invalid/a}',
  '../../etc/passwd',
  'null',
  'undefined',
  'NaN',
  'true',
  '0',
  '-1',
  '%',
  '%00',
  '\\',
  '"',
  'x'.repeat(1_000),
  'x'.repeat(10_000),
  'ü'.repeat(2_000),
];

export const hostileStringArb: fc.Arbitrary<string> = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...nastyStrings) },
  { weight: 3, arbitrary: fc.string({ unit: 'binary', maxLength: 64 }) },
  { weight: 2, arbitrary: fc.string({ maxLength: 40 }) },
  { weight: 1, arbitrary: fc.string({ minLength: 2_000, maxLength: 4_000 }) },
);

export const safeNameArb: fc.Arbitrary<string> = fc
  .stringMatching(/^[A-Za-z0-9_-]{1,24}$/)
  .filter((value) => value.length > 0);

// --- ids ---------------------------------------------------------------------

export const objectIdArb: fc.Arbitrary<string> = hexOf(24);
export const uuidArb: fc.Arbitrary<string> = fc.uuid();

/** Not rejected by ObjectId.isValid, but a different spelling of a valid id. */
export const mixedCaseObjectIdArb: fc.Arbitrary<string> = fc
  .tuple(hexOf(24), fc.array(fc.boolean(), { minLength: 24, maxLength: 24 }))
  .map(([hex, flips]) =>
    hex
      .split('')
      .map((char, index) => (flips[index] ? char.toUpperCase() : char))
      .join(''),
  );

const reserved = new Set(['', 'me', '.', '..']);

/**
 * Strings assertObjectId must reject. Excludes the handful of values that are
 * not "invalid ids" at the routing layer (empty segment, dot segments and the
 * literal /billings/me route), which resolve to other endpoints.
 */
export const invalidObjectIdArb: fc.Arbitrary<string> = fc
  .oneof(
    fc.constantFrom(
      'null',
      'undefined',
      '0',
      '-1',
      'NaN',
      '[object Object]',
      ' ',
      '%00',
      '12345',
      'abcdefghijkl', // 12 chars: legacy "valid" ObjectId form in older drivers
      '507f1f77bcf86cd79943901', // 23 hex
      '507f1f77bcf86cd7994390111', // 25 hex
      '507f1f77bcf86cd79943901z', // 24 chars, one non-hex
      '507f1f77bcf86cd79943901 ',
      ' 507f1f77bcf86cd799439011',
      '507f1f77bcf86cd799439011\n',
      '0x507f1f77bcf86cd799439011',
    ),
    hexOf(23),
    hexOf(25),
    hexOf(48),
    // 24 chars with one invalid character spliced in
    fc
      .tuple(
        hexOf(24),
        fc.integer({ min: 0, max: 23 }),
        fc.constantFrom('g', 'z', 'G', '-', ' ', '_', '😀'.charAt(0), 'é'),
      )
      .map(([hex, at, bad]) => `${hex.slice(0, at)}${bad}${hex.slice(at + 1)}`),
    fc.string({ unit: 'binary', minLength: 1, maxLength: 40 }),
    fc.string({ minLength: 200, maxLength: 600 }),
    hostileStringArb,
  )
  .filter((value) => !reserved.has(value) && !ObjectId.isValid(value));

export const anyIdSegmentArb: fc.Arbitrary<string> = fc.oneof(
  { weight: 2, arbitrary: objectIdArb },
  { weight: 1, arbitrary: mixedCaseObjectIdArb },
  { weight: 4, arbitrary: invalidObjectIdArb },
);

// --- domain enums --------------------------------------------------------------

export const billingStatusArb = fc.constantFrom(...BILLING_STATUSES);
export const billingStateArb = fc.constantFrom(...BILLING_STATES);
export const billingCycleArb = fc.constantFrom('MONTHLY', 'YEARLY');
export const planTierArb = fc.constantFrom(
  'Free',
  'Starter',
  'Standard',
  'Pro',
);
export const currencyArb = fc.constantFrom('USD', 'KHR', 'EUR', 'THB');
export const roleArb = fc.constantFrom('GARAGE', 'SUPPLIER', 'DRIVER', 'ADMIN');

export const invalidEnumArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(
    '',
    'pending',
    'Paid',
    'BANANA',
    'PAID ',
    '__proto__',
    'constructor',
  ),
  hostileStringArb,
  fc.integer(),
  fc.constantFrom(null, true, false),
  fc.array(fc.string(), { maxLength: 3 }),
  fc.dictionary(fc.string({ maxLength: 5 }), fc.string({ maxLength: 5 }), {
    maxKeys: 3,
  }),
);

/** Any status a client could send: valid or not. */
export const anyStatusArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 3, arbitrary: billingStatusArb },
  { weight: 2, arbitrary: invalidEnumArb },
);

// --- numbers -------------------------------------------------------------------

export const validAmountArb = fc.oneof(
  fc.constantFrom(0, 1, 0.01, 19.99, 25, 1_000_000),
  fc.double({ min: 0, max: 1_000_000, noNaN: true, noDefaultInfinity: true }),
  fc.integer({ min: 0, max: 10_000 }),
);

/** Numbers/strings a billing amount must NOT accept. */
export const invalidAmountArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(
    -1,
    -0.01,
    -1e9,
    Number.NEGATIVE_INFINITY,
    null,
    '',
    '20',
    '1e3',
    'NaN',
    'Infinity',
    true,
    [],
    {},
    [1],
    { value: 1 },
  ),
  fc.double({
    min: -1e12,
    max: -Number.MIN_VALUE,
    noNaN: true,
    noDefaultInfinity: true,
  }),
  hostileStringArb,
);

/** Representable in JSON but huge: still a finite number, so allowed by the contract. */
export const boundaryAmountArb = fc.constantFrom(
  0,
  Number.MIN_VALUE,
  Number.EPSILON,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_VALUE,
  0.1 + 0.2,
);

export const tokenArb = fc.oneof(
  fc.constantFrom(0, 1, 100, 600, 1_000_000),
  fc.integer({ min: 0, max: 5_000 }),
);

// --- dates ---------------------------------------------------------------------

export const validIsoDateArb: fc.Arbitrary<string> = fc
  .date({
    min: new Date('1970-01-01T00:00:00.000Z'),
    max: new Date('2100-01-01T00:00:00.000Z'),
    noInvalidDate: true,
  })
  .map((date) => date.toISOString());

export const boundaryDateStringArb = fc.constantFrom(
  '0001-01-01T00:00:00.000Z',
  '1970-01-01T00:00:00.000Z',
  '1969-12-31T23:59:59.999Z',
  '2038-01-19T03:14:08.000Z',
  '9999-12-31T23:59:59.999Z',
  '+275760-09-13T00:00:00.000Z',
  '2026-02-29', // not a real date, engines disagree
);

export const invalidDateArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(
    'not-a-date',
    '',
    ' ',
    '2026-13-45T99:99:99Z',
    '31/12/2026',
    'tomorrow',
    '+275760-09-13T00:00:00.001Z',
    20260101,
    -1,
    null,
    true,
    [],
    {},
  ),
  hostileStringArb.filter((value) => Number.isNaN(new Date(value).getTime())),
);

// --- caller identity -------------------------------------------------------------

export const gatewayUserArb = fc.record({
  uuid: uuidArb,
  role: roleArb,
});

const junkValueArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(
    null,
    true,
    false,
    0,
    1,
    -1,
    '',
    ' ',
    'true',
    'false',
    [],
    {},
  ),
  hostileStringArb,
  fc.integer(),
  fc.array(fc.string({ maxLength: 4 }), { maxLength: 3 }),
  fc.dictionary(fc.string({ maxLength: 4 }), fc.string({ maxLength: 4 }), {
    maxKeys: 3,
  }),
);

/**
 * Raw `user-context` header values the gateway would never send. The second
 * member says whether the actual AuthMiddleware must let the caller through
 * (never, for any of these).
 */
export const invalidUserContextHeaderArb: fc.Arbitrary<string | undefined> =
  fc.oneof(
    fc.constantFrom<string | undefined>(
      undefined,
      '',
      ' ',
      'null',
      '{}',
      '[]',
      '"str"',
      '123',
      'true',
      '{"user":null}',
      '{"user":{}}',
      '{"user":[]}',
      '{"user":"x"}',
      '{"user":{"uuid":""}}',
      '{"user":{"uuid":null}}',
      '{"user":{"uuid":0}}',
      '{not json',
      '{"user":{"uuid":"u1"',
    ),
    fc.string({ maxLength: 60 }),
    // wrong-typed / missing verification flags
    fc
      .record({ uuid: uuidArb, role: roleArb })
      .chain((base) =>
        fc.constantFrom(
          { ...base, otpVerify: false, profileVerify: true },
          { ...base, otpVerify: true, profileVerify: false },
          { ...base, otpVerify: true, profileVerify: true, isLogout: true },
          {
            ...base,
            otpVerify: true,
            profileVerify: true,
            TokenStatus: 'expired',
          },
          {
            ...base,
            otpVerify: true,
            profileVerify: true,
            TokenStatus: 'UNAUTH',
          },
          {
            ...base,
            otpVerify: true,
            profileVerify: true,
            TokenStatus: 'Failed',
          },
          { ...base },
        ),
      )
      .map((user) => JSON.stringify({ user })),
    // deeply nested
    fc.integer({ min: 1, max: 200 }).map((depth) => {
      let value: unknown = { uuid: 'deep' };
      for (let i = 0; i < depth; i += 1) {
        value = { user: value };
      }
      return JSON.stringify(value);
    }),
    // oversized
    fc
      .integer({ min: 20_000, max: 60_000 })
      .map((size) =>
        JSON.stringify({ user: { uuid: 'big', pad: 'p'.repeat(size) } }),
      ),
  );

/** user objects with junk in individual fields; may or may not authenticate. */
export const junkUserArb: fc.Arbitrary<Record<string, unknown>> = fc.record(
  {
    uuid: junkValueArb,
    userId: junkValueArb,
    role: junkValueArb,
    otpVerify: junkValueArb,
    profileVerify: junkValueArb,
    isLogout: junkValueArb,
    TokenStatus: junkValueArb,
  },
  { requiredKeys: [] },
);

export const serviceCodeArb: fc.Arbitrary<string | null> = fc.oneof(
  fc.constantFrom<string | null>(
    null,
    '',
    ' ',
    'billing',
    'BILLING-FUZZ ',
    'billing-fuzz\t',
    'other-service',
    '0',
    'billing-fuzzé',
  ),
  hostileStringArb,
  fc.string({ minLength: 3_000, maxLength: 6_000 }),
);

// --- billing create bodies -------------------------------------------------------

const optional = <T>(arb: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
  fc.option(arb, { nil: undefined, freq: 3 });

export const validCreateBodyArb = fc.record({
  userId: fc.oneof(uuidArb, safeNameArb),
  amount: fc.oneof(validAmountArb, boundaryAmountArb),
  currency: currencyArb,
  description: optional(fc.string({ maxLength: 80 })),
  dueAt: optional(fc.oneof(validIsoDateArb, boundaryDateStringArb)),
});

const maybeJunk = <T>(valid: fc.Arbitrary<T>, junk: fc.Arbitrary<unknown>) =>
  fc.oneof(
    { weight: 3, arbitrary: valid as fc.Arbitrary<unknown> },
    { weight: 2, arbitrary: junk },
  );

/** Mostly-plausible bodies with some fields corrupted, plus unexpected extras. */
export const fuzzyCreateBodyArb: fc.Arbitrary<Record<string, unknown>> = fc
  .record(
    {
      userId: maybeJunk(fc.oneof(uuidArb, safeNameArb), hostileStringArb),
      amount: maybeJunk(validAmountArb, invalidAmountArb),
      currency: maybeJunk(currencyArb, invalidEnumArb),
      description: maybeJunk(fc.string({ maxLength: 40 }), hostileStringArb),
      dueAt: maybeJunk(validIsoDateArb, invalidDateArb),
      expAt: maybeJunk(validIsoDateArb, invalidDateArb),
      subscriptionId: maybeJunk(
        fc.oneof(uuidArb, safeNameArb),
        hostileStringArb,
      ),
      planId: maybeJunk(safeNameArb, hostileStringArb),
      tier: maybeJunk(planTierArb, invalidEnumArb),
      tokenCredit: maybeJunk(tokenArb, invalidAmountArb),
      tokenBalance: maybeJunk(tokenArb, invalidAmountArb),
      billingPeriod: maybeJunk(
        fc.constantFrom('2026-01', '2026-12'),
        hostileStringArb,
      ),
      sourceEventId: maybeJunk(safeNameArb, hostileStringArb),
      billingState: maybeJunk(billingStateArb, invalidEnumArb),
    },
    { requiredKeys: [] },
  )
  .chain((base) =>
    fc
      .record(
        {
          // fields a client must never be able to set through POST /billings
          status: anyStatusArb,
          id: fc.oneof(objectIdArb, hostileStringArb),
          _id: objectIdArb,
          createdAt: validIsoDateArb,
          paidAt: validIsoDateArb,
          cancelledAt: validIsoDateArb,
          rejectionReason: hostileStringArb,
          isAdmin: fc.boolean(),
          role: roleArb,
        },
        { requiredKeys: [] },
      )
      .map((extras) => ({ ...extras, ...base })),
  );

// --- rejection / cancellation reasons -------------------------------------------

export const reasonArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 3, arbitrary: fc.string({ minLength: 1, maxLength: 80 }) },
  { weight: 3, arbitrary: hostileStringArb },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      undefined,
      null,
      '',
      ' ',
      0,
      1,
      true,
      [],
      {},
      ['a'],
      { $ne: 1 },
      { __proto__: 1 },
    ),
  },
);

export const transactionHashArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 3, arbitrary: hexOf(64).map((hex) => `0x${hex}`) },
  { weight: 2, arbitrary: hostileStringArb },
  { weight: 1, arbitrary: fc.constantFrom(undefined, '', ' ', 'dup-hash') },
);

// --- Plan service ------------------------------------------------------------------

export const catalogPlanArb: fc.Arbitrary<Record<string, unknown>> = fc
  .record(
    {
      id: safeNameArb,
      key: safeNameArb,
      slug: safeNameArb,
      name: fc.string({ maxLength: 20 }),
      tier: fc.oneof(
        planTierArb,
        fc.constantFrom('free', 'PRO', 'business', 'unknown', ''),
        hostileStringArb,
      ),
      price: fc.oneof(
        validAmountArb,
        fc.constantFrom(-5, 0, '25', '', null, 'abc', 1e308),
      ),
      currency: fc.oneof(
        currencyArb,
        fc.constantFrom('usd', 'khr', '', 'DOLLARS'),
        hostileStringArb,
      ),
      currency_code: fc.constantFrom('usd', 'khr'),
      billingCycle: fc.oneof(
        billingCycleArb,
        fc.constantFrom('monthly', 'weekly', '', null, 7),
      ),
      billing_cycle: fc.constantFrom('month', 'year', 'yearly', 'daily'),
      tokenCredit: fc.oneof(
        tokenArb,
        fc.constantFrom(-10, '50', '', null, 'abc', 1e308, Number.NaN),
      ),
      yearly_tokens: tokenArb,
      userRole: fc.oneof(
        roleArb,
        fc.constantFrom('garage', ' GARAGE ', '', null, 7),
      ),
      role: roleArb,
      qrImage: fc.oneof(fc.webUrl(), fc.constantFrom(null, '', 7)),
      deepLink: fc.oneof(
        fc.string({ maxLength: 20 }),
        fc.constantFrom(null, '', 7),
      ),
      features: fc.oneof(
        fc.constantFrom(null, 'x', 7, [], [null], [{ feature: 5 }]),
        fc.record({
          items: fc.array(fc.oneof(fc.string({ maxLength: 8 }), fc.integer()), {
            maxLength: 3,
          }),
        }),
        fc.array(
          fc.record({
            feature: fc.string({ maxLength: 8 }),
            displayOrder: fc.oneof(fc.integer(), fc.constant('x')),
          }),
          { maxLength: 3 },
        ),
      ),
      metadata: fc.oneof(
        fc.constantFrom(null, 'str', 7, [], {}),
        fc.record(
          {
            tier: planTierArb,
            user_role: roleArb,
            token_credit: tokenArb,
            billing_cycle: billingCycleArb,
          },
          { requiredKeys: [] },
        ),
      ),
    },
    { requiredKeys: ['id'] },
  )
  .map((plan) => ({ ...plan }));

// --- subscription events -------------------------------------------------------------

export const subscriptionEventTypeArb = fc.constantFrom(
  'subscription.approved',
  'subscription.rejected',
  'subscription.renewed',
  'subscription.plan_changed',
  'subscription.cancelled',
  'subscription.expired',
  'subscription.renewal_requested',
  'subscription.plan_change_requested',
);

export const validSubscriptionEventArb: fc.Arbitrary<SubscriptionApprovedEvent> =
  fc
    .record({
      eventType: fc.constant('subscription.approved' as const),
      eventId: fc.oneof(uuidArb, safeNameArb),
      subscriptionId: fc.oneof(uuidArb, safeNameArb),
      userId: fc.oneof(uuidArb, safeNameArb),
      planId: safeNameArb,
      tier: planTierArb,
      amount: validAmountArb,
      currency: currencyArb,
      transactionId: safeNameArb,
      startAt: validIsoDateArb,
      expAt: validIsoDateArb,
      approvedBy: safeNameArb,
      approvedAt: validIsoDateArb,
      tokensGranted: optional(tokenArb),
    })
    .map((event) => ({
      ...event,
      tokenBalance: event.tokensGranted,
    }));

/** Valid event with a handful of fields corrupted or removed, plus unknown extras. */
export const malformedSubscriptionEventArb: fc.Arbitrary<unknown> = fc.oneof(
  {
    weight: 1,
    arbitrary: fc.constantFrom(
      null,
      undefined,
      '',
      'str',
      0,
      42,
      true,
      [],
      {},
      [{}],
      ' ',
    ),
  },
  {
    weight: 6,
    arbitrary: fc
      .tuple(
        validSubscriptionEventArb,
        fc.array(
          fc.tuple(
            fc.constantFrom(
              'eventType',
              'eventId',
              'subscriptionId',
              'userId',
              'planId',
              'tier',
              'amount',
              'currency',
              'startAt',
              'expAt',
              'tokensGranted',
              'tokenBalance',
            ),
            fc.oneof(
              fc.constant(undefined),
              fc.constant(null),
              hostileStringArb,
              fc.integer(),
              invalidAmountArb,
              invalidDateArb,
              fc.dictionary(
                fc.string({ maxLength: 5 }),
                fc.string({ maxLength: 5 }),
                { maxKeys: 2 },
              ),
              fc.array(fc.string({ maxLength: 3 }), { maxLength: 2 }),
            ),
          ),
          { minLength: 1, maxLength: 4 },
        ),
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 8 }),
          fc.jsonValue(),
          { maxKeys: 3 },
        ),
      )
      .map(([event, corruptions, extras]) => {
        const out: Record<string, unknown> = { ...extras, ...event };
        for (const [key, value] of corruptions) {
          if (value === undefined) {
            delete out[key];
          } else {
            out[key] = value;
          }
        }
        return out;
      }),
  },
  {
    weight: 2,
    arbitrary: fc.record(
      { eventType: subscriptionEventTypeArb },
      { requiredKeys: ['eventType'] },
    ),
  },
);

// --- operations for the state machine ---------------------------------------------------

/** A reason the API accepts: non-blank text. */
const validReasonArb = fc
  .string({ minLength: 1, maxLength: 20 })
  .filter((text) => text.trim().length > 0);

export type Operation =
  | { kind: 'renew'; actor: 'owner' | 'stranger' }
  | {
      kind: 'changePlan';
      actor: 'owner' | 'stranger';
      plan: 'same' | 'other' | 'restricted' | 'missing';
    }
  | {
      kind: 'submitPayment';
      actor: 'owner' | 'stranger';
      target: 'latest' | 'any';
      evidence: 'hash' | 'receipt' | 'none';
    }
  | { kind: 'approve'; target: 'latest' | 'any' }
  | { kind: 'reject'; target: 'latest' | 'any'; reason: string }
  | { kind: 'cancel'; actor: 'owner' | 'stranger'; reason: string }
  | { kind: 'expire'; advanceDays: number }
  | { kind: 'duplicateEvent' }
  | { kind: 'newEvent' };

const actorArb = fc.constantFrom('owner', 'owner', 'owner', 'stranger');
const targetArb = fc.constantFrom('latest', 'latest', 'any');

export const operationArb: fc.Arbitrary<Operation> = fc.oneof(
  {
    weight: 3,
    arbitrary: actorArb.map((actor) => ({ kind: 'renew', actor }) as Operation),
  },
  {
    weight: 3,
    arbitrary: fc
      .tuple(
        actorArb,
        fc.constantFrom('same', 'other', 'other', 'restricted', 'missing'),
      )
      .map(
        ([actor, plan]) => ({ kind: 'changePlan', actor, plan }) as Operation,
      ),
  },
  {
    weight: 4,
    arbitrary: fc
      .tuple(actorArb, targetArb, fc.constantFrom('hash', 'receipt', 'none'))
      .map(
        ([actor, target, evidence]) =>
          ({ kind: 'submitPayment', actor, target, evidence }) as Operation,
      ),
  },
  {
    weight: 4,
    arbitrary: targetArb.map(
      (target) => ({ kind: 'approve', target }) as Operation,
    ),
  },
  {
    weight: 2,
    arbitrary: fc
      .tuple(targetArb, validReasonArb)
      .map(
        ([target, reason]) => ({ kind: 'reject', target, reason }) as Operation,
      ),
  },
  {
    weight: 2,
    arbitrary: fc
      .tuple(actorArb, validReasonArb)
      .map(
        ([actor, reason]) => ({ kind: 'cancel', actor, reason }) as Operation,
      ),
  },
  {
    weight: 2,
    arbitrary: fc
      .integer({ min: 0, max: 90 })
      .map((advanceDays) => ({ kind: 'expire', advanceDays }) as Operation),
  },
  {
    weight: 1,
    arbitrary: fc.constant({ kind: 'duplicateEvent' } as Operation),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'newEvent' } as Operation) },
);

export const operationSequenceArb = fc.array(operationArb, {
  minLength: 1,
  maxLength: 25,
});

/** Per-call microtask yield counts, so concurrent runs interleave differently. */
export const yieldScheduleArb = fc.array(fc.integer({ min: 0, max: 3 }), {
  minLength: 1,
  maxLength: 8,
});
