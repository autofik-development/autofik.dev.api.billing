export type BillingStatus =
  | 'DRAFT'
  | 'PENDING'
  | 'PAID'
  | 'FREE'
  | 'FAILED'
  | 'CANCELLED'
  | 'REFUNDED'
  | 'EXPIRED';

export const USABLE_BILLING_STATUSES: readonly BillingStatus[] = ['PAID', 'FREE'];

export type PlanTier =
  | 'Free'
  | 'Starter'
  | 'Standard'
  | 'Pro'
  | 'Active'
  | 'Unlimited'
  | 'Basic'
  | 'Premium';

export type BillingCycle = 'MONTHLY' | 'YEARLY';

export type BillingRequestType = 'CREATE' | 'RENEWAL' | 'PLAN_CHANGE';

export type PaymentStatus = 'PENDING' | 'SUCCESS' | 'FAILED';

export type UserRole = string;

// Drafts are created through the checkout endpoints.
export const BILLING_STATUSES: readonly BillingStatus[] = [
  'PENDING',
  'PAID',
  'FAILED',
  'CANCELLED',
  'REFUNDED',
  'EXPIRED',
];
