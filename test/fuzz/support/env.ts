/**
 * MUST be the first import of every fuzz spec.
 *
 * Several src modules read process.env at import time (SERVICE_CODE,
 * the expiry interval, ...). This file pins every infrastructure setting to an
 * unroutable placeholder and refuses to run when the environment looks like a
 * real deployment, so a fuzz run can never reach a real database, broker,
 * bucket, push provider or plan service. All collaborators are replaced by
 * in-memory fakes (see fakes.ts) regardless.
 */

const looksLikeProduction = (value: string | undefined): boolean =>
  /^(prod|production|prd|stg|staging)$/i.test((value ?? '').trim());

if (
  looksLikeProduction(process.env.NODE_ENV) ||
  looksLikeProduction(process.env.APP_ENV) ||
  looksLikeProduction(process.env.ENV)
) {
  throw new Error(
    'Refusing to run the fuzz suite: the environment looks like a production/staging deployment.',
  );
}

process.env.NODE_ENV = 'test';

// Unroutable (.invalid is reserved by RFC 2606) placeholders - never real hosts.
process.env.DATABASE_URI = 'mongodb://fuzz.invalid:27017';
process.env.DATABASE_NAME = 'fuzz_never_connected';
process.env.REDIS_HOST = 'fuzz.invalid';
process.env.RABBITMQ_URI = 'amqp://fuzz.invalid:5672';
process.env.PLAN_SERVICE_URL = 'http://plans.fuzz.invalid';
process.env.PLAN_SERVICE_KEY = 'fuzz-plan-service-key';
process.env.S3_BUCKET_NAME = 'fuzz-bucket';
process.env.S3_FILE_URL = 'https://receipts.fuzz.invalid';
process.env.S3_ENDPOINT = 'http://s3.fuzz.invalid';
process.env.S3_ACCESS_KEY_ID = '';
process.env.S3_SECRET_ACCESS_KEY = '';
process.env.ONESIGNAL_APP_ID = '';
process.env.ONESIGNAL_API_KEY = '';

// Caller-identity check is exercised with a known value; the "unset" branch is
// covered with jest.isolateModules in auth.fuzz.spec.ts.
export const FUZZ_SERVICE_CODE = 'billing-fuzz';
process.env.SERVICE_CODE = FUZZ_SERVICE_CODE;

// Admin-only routes (AdminTokenMiddleware) are exercised with a known secret.
export const FUZZ_ADMIN_TOKEN = 'fuzz-admin-token';
process.env.MICROSERVICE_ADMIN_TOKEN = FUZZ_ADMIN_TOKEN;

// The SOS service's internal routes (ServiceKeyMiddleware) likewise.
export const FUZZ_SOS_KEY = 'fuzz-sos-service-key';
process.env.SOS_SERVICE_KEY = FUZZ_SOS_KEY;

// Keep the (faked-timer) expiry checker from firing on its own in service-level tests.
process.env.BILLING_EXPIRY_CHECK_INTERVAL_MS = '60000';

export {};
