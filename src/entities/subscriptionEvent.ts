export type SubscriptionEventType =
  | 'subscription.approved'
  | 'subscription.rejected'
  | 'subscription.renewed'
  | 'subscription.plan_changed'
  | 'subscription.cancelled'
  | 'subscription.expired'
  | 'subscription.renewal_requested'
  | 'subscription.plan_change_requested';

export interface SubscriptionApprovedEvent {
  eventType: SubscriptionEventType;
  eventId: string;
  subscriptionId: string;
  userId: string;
  planId: string;
  tier: string;
  amount: number;
  currency: string;
  transactionId: string;
  transactionHash?: string;
  startAt: string;
  expAt: string;
  approvedBy: string;
  approvedAt: string;
  /** Plan's raw token grant for this cycle (informational). */
  tokensGranted?: number;
  /** Absolute running token balance, computed by Billing. Subscription should overwrite its own tokenBalance with this value directly, not add to it. */
  tokenBalance?: number;
}

/**
 * Fired the moment a renewal/plan-change request is created (billing status
 * PENDING) — a notification signal only. Subscription should not mutate
 * planId/tier/expAt off this event since the request can still be rejected;
 * use it for things like a "pending request" flag or admin notification.
 */
export interface SubscriptionRequestPendingEvent {
  eventType: Extract<
    SubscriptionEventType,
    'subscription.renewal_requested' | 'subscription.plan_change_requested'
  >;
  eventId: string;
  billingId: string;
  subscriptionId: string;
  userId: string;
  requestType: 'RENEWAL' | 'PLAN_CHANGE';
  planId: string;
  tier: string;
  amount: number;
  currency: string;
  expAt: string;
  requestedAt: string;
}

export interface SubscriptionExpiredEvent {
  eventType: Extract<SubscriptionEventType, 'subscription.expired'>;
  eventId: string;
  subscriptionId: string;
  userId: string;
  expiredAt: string;
}
