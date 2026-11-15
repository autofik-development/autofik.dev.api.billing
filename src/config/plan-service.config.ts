/**
 * Where plans come from: the super admin's internal plan API (it replaced
 * Medusa's /store/plans). The service key is a secret the super admin issues
 * to this service - read from env only, never from a request.
 */
export interface PlanServiceConfig {
  /** PLAN_SERVICE_URL - the super admin's base URL; empty = not configured. */
  baseUrl: string;
  /**
   * Env `X-Service-Key` (same name as subscription; set it in .env, Docker or
   * Kubernetes - a shell `export` cannot use dashes) - sent as the
   * X-Service-Key header.
   */
  serviceKey: string;
  /** Upper bound for one catalog request; a stalled plan service must not hang the caller. */
  timeoutMs: number;
}

export const PLAN_SERVICE_PLANS_PATH = '/api/admin/internal/plans';

export const planServiceConfig = (): PlanServiceConfig => ({
  baseUrl: (process.env.PLAN_SERVICE_URL ?? '').trim().replace(/\/+$/, ''),
  serviceKey: (process.env['X-Service-Key'] ?? '').trim(),
  timeoutMs: Number(process.env.PLAN_SERVICE_TIMEOUT_MS) || 10_000,
});
