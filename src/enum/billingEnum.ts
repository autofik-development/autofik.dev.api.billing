export type BillingStatus =
  | 'PENDING'
  | 'PAID'
  | 'FAILED'
  | 'CANCELLED'
  | 'REFUNDED'
  | 'EXPIRED';

export type PlanTier = 'FREE' | 'STARTER' | 'STANDARD' | 'PRO';

export type BillingCycle = 'MONTHLY' | 'YEARLY';

export type BillingRequestType = 'RENEWAL' | 'PLAN_CHANGE';

export type PaymentStatus = 'PENDING' | 'SUCCESS' | 'FAILED';

export type UserRole = 'GARAGE' | 'MECHANIC' | 'CUSTOM';
