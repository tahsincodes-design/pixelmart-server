import { env } from '../../config/env.js';

export const SELLER_PLANS = {
  pro: { monthlyListingLimit: 100, monthlyPriceMinor: 499, currency: 'USD', stripePriceId: env.stripeProPriceId, benefits: ['Double daily AI listing-assistance allowance'] },
  premium: { monthlyListingLimit: 500, monthlyPriceMinor: 1499, currency: 'USD', stripePriceId: env.stripePremiumPriceId, benefits: ['Four times the free daily AI listing-assistance allowance'] },
} as const;
export type PaidSellerPlan = keyof typeof SELLER_PLANS;
