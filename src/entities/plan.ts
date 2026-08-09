import type { BillingCycle, PlanTier, UserRole } from '../enum';

export interface Plan {
  id: string;
  tier: PlanTier;
  userRole?: UserRole;
  price: number;
  currency?: string;
  tokenCredit?: number;
  billingCycle: BillingCycle;
}
