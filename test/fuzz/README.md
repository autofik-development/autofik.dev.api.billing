# Fuzz / property-based test suite

Property-based tests (fast-check) for the billing service. They drive the **real** controllers, middleware,
services and repositories over **in-memory fakes** of every dependency, so they never touch MongoDB, Redis,
RabbitMQ, S3, OneSignal or Medusa (`support/env.ts` also refuses to run if `NODE_ENV`/`APP_ENV` looks like
prod/staging).

```bash
npm run test:fuzz                       # ~100 runs per property, fixed seed, ~20 s
FUZZ_NUM_RUNS=1000 npm run test:fuzz    # deeper
FUZZ_SEED=random  npm run test:fuzz     # explore new inputs
FUZZ_SEED=<n> FUZZ_PATH=<p> npm run test:fuzz   # replay a reported failure
```

A failing property prints its name, the underlying assertion, the seed, the replay path and the shrunk
counterexample (for state-machine tests, also the operation sequence and a dump of the billing rows).
`npm test` also picks these files up (same defaults).

## Layout

| File | Covers |
|---|---|
| `billing.fuzz.spec.ts` | `POST /billings` is gone (404, nothing stored), admin-token guard on `GET /billings`, `PATCH …/status` and `/admin/billings/*`, ObjectId validation on every `billingId` route |
| `auth.fuzz.spec.ts` | `user-context` / `service-code` fuzzing on the 7 gated routes; unauthenticated routes stay unauthenticated |
| `billing-state-machine.fuzz.spec.ts` | random renew / change-plan / pay / approve / reject / cancel / expire / duplicate-event sequences checked against a model; token-balance chain |
| `payment.fuzz.spec.ts` | receipt metadata + multipart fuzzing, ownership, S3 failure, S3 key safety, admin approve/reject fuzzing |
| `subscription-event.fuzz.spec.ts` | malformed RabbitMQ payloads (decoded and raw bytes), duplicate events |
| `medusa-plan.fuzz.spec.ts` | arbitrary catalogs, every upstream status, network failure, stall/timeout, no partial mutation |
| `expiry.fuzz.spec.ts` | expiry eligibility and boundary (`expAt == now`), idempotent re-runs, failure isolation, interval wiring |
| `cache.fuzz.spec.ts` | corrupt / stale cache entries, Redis outage, invalidation for every id spelling |
| `idempotency.fuzz.spec.ts` | sequential replays and **concurrent** duplicates (seeded interleavings) |
| `response-contract.fuzz.spec.ts` | envelope + no-5xx across every route, prototype pollution, odd content types |
| `receipt.fuzz.spec.ts` | receipt upload validation: real phone/app files (Android JPEG, iPhone HEIC, screenshots, PDF) accepted whatever type/filename they declare; disguised HTML/PHP/exe/video, empty, oversized refused |
| `regressions.fuzz.spec.ts` | one focused test per defect below, with what used to happen |
| `support/` | `arbitraries.ts` (generators), `fakes.ts`, `harness.ts` (service graph, HTTP app, invariants), `fuzzConfig.ts` |

## Defects found and fixed

| # | Bug | Fix |
|---|---|---|
| 1 | `POST /billings` had no validation: `{}` stored a blank billing; a bad date stored an Invalid Date row and *then* returned 500 | `assertValidCreateBillingInput` (`src/utils/inputValidation.ts`) |
| 2 | Oversized body returned 500 (body-parser's 413 mapped to "Internal server error") | `GlobalExceptionFilter` keeps exposed 4xx http-errors |
| 3 | A poison RabbitMQ message (`JSON.parse` throw) escaped the consume callback; amqplib then tears the connection down and the unacked message returns after restart. There is no reconnect logic, so the service stops consuming/publishing | parse inside try, `nack(…, false, false)` |
| 4 | Malformed `subscription.approved` events were persisted (`subscriptionId: 0`, `amount: "abc"`, missing dates → crash in `derivePeriod`) | `assertValidApprovalEvent`; consumer also guards non-object / non-string `eventType` |
| 5 | Expiry job double-published `billing.subscription_expired`: a renewal leaves the old PAID row behind and it was expired again on the next tick; overlapping interval runs also double-expired | skip superseded PAID rows; re-entrancy guard |
| 6 | Races (read-check-write): concurrent approvals double-credited tokens and published twice; double-tapped renew / change-plan made 2 pending requests; double cancel; concurrent duplicate events made 2 rows; approve vs reject could both succeed | in-process `KeyedMutex` per subscription / billing |
| 7 | Redis problems failed requests, even *after* the DB write committed (approval returned 500 and its event was never published); corrupt cache values caused 500/403; an UPPERCASE ObjectId evicted a different key than the lowercase one, leaving a stale entry for 60 s | best-effort cache helpers, shape check, lowercase keys |
| 8 | `user-context` with wrong-typed fields (`TokenStatus: 1`, `role: []`) → TypeError → 500; non-string / blank `uuid` accepted as a caller id | type-checked in `MicroserviceTokenSdk` |
| 9 | Medusa: `null`/odd bodies → TypeError 500; negative / NaN price or negative token credit copied into billing rows; no timeout (a stalled Medusa hung the request forever); non-string currency crashed | structure checks, `assertUsablePlan` (503), `MEDUSA_TIMEOUT_MS` (default 10 s) |
| 10 | `reject`/`cancel` accepted a missing reason (push said "rejected: undefined"); `adminId` of any type was published as `approvedBy`; `PATCH …/status` wrote any string; repeated `?userId=` was forwarded to the query | validated (400) |
| 12 | Receipt uploads had no size or type limit (any file, any size, buffered in memory) | `src/utils/receiptValidation.ts`: content-sniffed JPEG / PNG / WebP / HEIC-HEIF / PDF, 15 MB cap (multer cuts off oversize with 413), stored under the detected type + extension. The declared MIME type and filename are ignored on purpose, because phones send `application/octet-stream`, `image/jpg`, or a HEIC labelled as JPEG |
| 11 | S3 receipt key kept the whole client-chosen extension (thousands of chars) | only `.[a-z0-9]{1,16}` is kept |

New 400 messages: `userId is required`, `amount must be a non-negative number`, `currency is required`,
`<field> must be a string / valid date / non-negative number`, `reason is required`,
`adminId must be a non-empty string`, `status must be one of …`, `userId must be a single value`,
`eventType must be a string`. New 503: `Medusa plan service returned an invalid plan`.

## Reported, deliberately not changed

* **`PATCH /billings/:id/status` has no transition rules.** It can turn a PENDING renewal into PAID with no payment
  evidence and no token credit (the next approval then starts from 0 and tokens are lost). The transition table is a
  product decision, so this is pinned as `it.failing` in `response-contract.fuzz.spec.ts` (it will start failing,
  prompting removal of the marker, once a rule is enforced).
* **`POST /billings` was removed** (any caller could file a billing for any userId and amount; billings come only from
  `subscription.approved`), and **`PATCH /billings/:id/status` now requires `microservice_admin_token`**
  (`AdminTokenMiddleware`, checked against `MICROSERVICE_ADMIN_TOKEN`). The same guard covers `GET /billings` (lists
  every billing) and `/admin/billings/*` (approve / reject). Customers read their own billings via `GET /billings/me`.
* **Locks are per process.** `KeyedMutex` fixes races within one instance only. Two replicas can still race; that needs an
  atomic conditional write (`findOneAndUpdate` on `status: PENDING`) and a DB-level unique guard (the existing TODO on
  `BillingEntity.sourceEventId`). This cannot be validated without a real MongoDB.
* `submitPayment` stores the payment as `SUCCESS` at submission (before admin review) and allows unlimited submissions per
  billing, including a reused `transactionHash`. No rule says otherwise, so it is left alone.
* The duplicate-event guard is `(subscriptionId, billingPeriod)`, not `sourceEventId`: a second *different* approval for the
  same subscription in the same calendar month is treated as a duplicate.
* No DB-write/event-publish atomicity (no outbox): a broker failure after
  commit still returns 500 with the row saved.
* Brief vs. code: `GET /billings/:billingId/payment` does not exist (only `POST`); `subscriptionId` is a free string and is
  not ObjectId-validated, only `billingId` is.

## Limits of this suite

MongoDB, Redis, RabbitMQ, S3, OneSignal and Medusa are faked, so driver behaviour is **not** exercised: real TypeORM/Mongo
semantics (explicit `null` writes, `$set` vs replace, sorting ties, unique indexes), real broker redelivery, S3/SDK errors and
real Redis TTLs. The fake collection is a faithful-enough subset of `MongoRepository`, not the driver. Multi-instance races
are not covered. `test/app.e2e-spec.ts` needs a live MongoDB and fails without one.
