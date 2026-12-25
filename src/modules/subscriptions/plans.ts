import { env } from '../../config/env.js';

export const FREE_PLAN_LISTING_LIMIT = 15;

export const SELLER_PLANS = {
  pro: { monthlyListingLimit: 100, monthlyPriceMinor: 499, currency: 'USD', stripePriceId: env.stripeProPriceId, benefits: ['Double daily AI listing-assistance allowance'] },
  premium: { monthlyListingLimit: 500, monthlyPriceMinor: 1499, currency: 'USD', stripePriceId: env.stripePremiumPriceId, benefits: ['Four times the free daily AI listing-assistance allowance'] },
} as const;

export type PaidSellerPlan = keyof typeof SELLER_PLANS;
export type SellerPlan = 'free' | PaidSellerPlan;
export type SellerSubscriptionStatus = 'pending' | 'active' | 'failed' | 'cancelled' | 'expired';

export function isPaidSellerPlan(value: unknown): value is PaidSellerPlan {
  return value === 'pro' || value === 'premium';
}

export function listingLimitForPlan(plan: unknown): number {
  return isPaidSellerPlan(plan) ? SELLER_PLANS[plan].monthlyListingLimit : FREE_PLAN_LISTING_LIMIT;
}

export function isActiveSellerSubscription(
  subscription: { status?: unknown; currentPeriodEnd?: unknown } | null | undefined,
  now: Date = new Date(),
): boolean {
  return (
    subscription?.status === 'active' &&
    subscription.currentPeriodEnd instanceof Date &&
    !Number.isNaN(subscription.currentPeriodEnd.getTime()) &&
    subscription.currentPeriodEnd.getTime() > now.getTime()
  );
}

export function listingAssistantMultiplierForPlan(plan: unknown): number {
  return plan === 'premium' ? 4 : plan === 'pro' ? 2 : 1;
}

export function mapStripeSubscriptionStatus(status: unknown): SellerSubscriptionStatus {
  if (status === 'active' || status === 'trialing') return 'active';
  if (status === 'canceled') return 'cancelled';
  if (status === 'incomplete_expired') return 'expired';
  if (status === 'past_due' || status === 'unpaid') return 'failed';
  return 'pending';
}

function timestampToDate(value: unknown): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Reads the billing period from a Stripe Subscription payload. Newer Stripe
 * API versions expose the period on subscription items instead of the
 * subscription root, so both shapes are accepted.
 */
export function extractSubscriptionBillingPeriod(value: unknown): {
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
} {
  if (typeof value !== 'object' || value === null) {
    return { currentPeriodStart: null, currentPeriodEnd: null };
  }
  const record = value as Record<string, unknown>;
  let currentPeriodStart = timestampToDate(record.current_period_start);
  let currentPeriodEnd = timestampToDate(record.current_period_end);

  const itemsContainer = record.items;
  const items =
    typeof itemsContainer === 'object' && itemsContainer !== null
      ? (itemsContainer as Record<string, unknown>).data
      : undefined;
  if (Array.isArray(items)) {
    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue;
      const itemRecord = item as Record<string, unknown>;
      if (currentPeriodStart === null) {
        currentPeriodStart = timestampToDate(itemRecord.current_period_start);
      }
      if (currentPeriodEnd === null) {
        currentPeriodEnd = timestampToDate(itemRecord.current_period_end);
      }
      if (currentPeriodStart !== null && currentPeriodEnd !== null) break;
    }
  }

  return { currentPeriodStart, currentPeriodEnd };
}
