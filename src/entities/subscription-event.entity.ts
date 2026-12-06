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
  /**
   * The subscriber's role exactly as SSO sent it (e.g. "user", "mechanic",
   * "garage"); older subscriptions may still say GARAGE / MECHANIC / CUSTOM.
   * Stored as-is. Optional: events published before the subscription service
   * started sending it have none, and billing must still accept those.
   */
  userRole?: string;
  planId: string;
  tier: string;
  amount: number;
  currency: string;
  transactionId: string;
  transactionHash?: string;
  startAt: string;
  expAt: string;
  approvedBy?: string;
  approvedAt: string;
  tokensGranted?: number;
  tokenBalance?: number;
}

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
  previousExpAt?: string;
  freePlan?: {
    billingId: string;
    planId: string;
    startAt: string;
    expAt: string;
    tokenBalance: number;
  };
}
