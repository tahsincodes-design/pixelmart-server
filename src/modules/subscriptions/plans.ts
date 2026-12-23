/** Stripe Price IDs are intentionally deployment code configuration, not new environment variables. */
export const SELLER_PLANS = {
  pro: { monthlyListingLimit: 100, stripePriceId: undefined as string | undefined, benefits: ['Double daily AI listing-assistance allowance'] },
  premium: { monthlyListingLimit: 500, stripePriceId: undefined as string | undefined, benefits: ['Four times the free daily AI listing-assistance allowance'] },
} as const;
export type PaidSellerPlan = keyof typeof SELLER_PLANS;
