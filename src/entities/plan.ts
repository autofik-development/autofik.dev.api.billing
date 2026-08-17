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
  billingCycle: BillingCycle;
  /** Static KHQR image configured on the plan in Medusa. */
  qrImage?: string;
  /** Bank app deep link paired with `qrImage`. */
  deepLink?: string;
  features?: PlanFeature[];
}
