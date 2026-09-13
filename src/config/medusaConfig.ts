export interface MedusaConfig {
  baseUrl: string;
  publishableKey: string;
}

export const medusaConfig = (): MedusaConfig => ({
  baseUrl: (process.env.MEDUSA_BASE_URL ?? 'http://localhost:9000').replace(
    /\/+$/,
    '',
  ),
  publishableKey: process.env.MEDUSA_PUBLISHABLE_API_KEY ?? '',
});
