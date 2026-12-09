import type { BillingCycle, PlanTier, UserRole } from '../enum';

export interface PlanFeature {
  feature: string;
  displayOrder: number;
}

export interface Plan {
  id: string;
  name?: string;
  description?: string;
  tier: PlanTier;
  userRole?: UserRole;
  price: number;
  currency?: string;
  tokenCredit?: number;
  isUnlimited?: boolean;
  billingCycle: BillingCycle;
  qrImage?: string;
  deepLink?: string;
  features?: PlanFeature[];
}
