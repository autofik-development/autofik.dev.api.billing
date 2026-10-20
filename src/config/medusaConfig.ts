export interface MedusaConfig {
  baseUrl: string;
  publishableKey: string;
  /** Upper bound for one catalog request; a stalled Medusa must not hang the caller. */
  timeoutMs: number;
}

export const medusaConfig = (): MedusaConfig => ({
  baseUrl: (process.env.MEDUSA_BASE_URL ?? 'http://localhost:9000').replace(
    /\/+$/,
    '',
  ),
  publishableKey: process.env.MEDUSA_PUBLISHABLE_API_KEY ?? '',
  timeoutMs: Number(process.env.MEDUSA_TIMEOUT_MS) || 10_000,
});
