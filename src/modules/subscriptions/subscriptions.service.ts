import { ObjectId, type Db, type Document } from 'mongodb';
import Stripe from 'stripe';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import {
  SELLER_PLANS,
  extractSubscriptionBillingPeriod,
  isActiveSellerSubscription,
  isPaidSellerPlan,
  mapStripeSubscriptionStatus,
  listingLimitForPlan,
  type PaidSellerPlan,
  type SellerSubscriptionStatus,
} from './plans.js';

export type SubscriptionsStripe = Pick<Stripe, 'checkout' | 'subscriptions'>;

export interface SellerSubscriptionDocument extends Document {
  _id: ObjectId;
  sellerId: ObjectId;
  plan: PaidSellerPlan;
  status: SellerSubscriptionStatus;
  stripeCheckoutSessionId?: string;
  stripeSubscriptionId?: string;
  stripeCustomerId?: string | null;
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  cancelAtPeriodEnd?: boolean;
  lastStripeEventCreated?: number;
  createdAt?: Date;
  updatedAt: Date;
}

export interface SellerSubscriptionPlans {
  pro: { monthlyListingLimit: number; monthlyPriceMinor: number; currency: string; stripePriceId?: string; benefits: readonly string[] };
  premium: { monthlyListingLimit: number; monthlyPriceMinor: number; currency: string; stripePriceId?: string; benefits: readonly string[] };
}

export interface SubscriptionsServiceDependencies {
  /** `null` explicitly disables Stripe (useful in tests); `undefined` uses env config. */
  stripe?: SubscriptionsStripe | null;
  now?: () => Date;
  plans?: SellerSubscriptionPlans;
  successUrl?: string | null;
  cancelUrl?: string | null;
}

export interface SellerSubscriptionOverview {
  plan: 'free' | PaidSellerPlan;
  status: string;
  pendingPlan: PaidSellerPlan | null;
  currentPeriodEnd: Date | string | null;
  cancelAtPeriodEnd: boolean;
  usage: { month: string; used: number; limit: number; remaining: number };
  plans: {
    free: { monthlyListingLimit: number };
    pro: { monthlyListingLimit: number; monthlyPriceMinor: number; currency: string; benefits: readonly string[] };
    premium: { monthlyListingLimit: number; monthlyPriceMinor: number; currency: string; benefits: readonly string[] };
  };
  billingHistory: Document[];
}

export interface SubscriptionsService {
  getOverview(sellerId: ObjectId): Promise<SellerSubscriptionOverview>;
  confirm(sellerId: ObjectId, sessionIdHint?: string): Promise<SellerSubscriptionOverview>;
  createCheckout(sellerId: ObjectId, plan: PaidSellerPlan): Promise<{ checkoutUrl: string | null }>;
  cancel(sellerId: ObjectId): Promise<{ cancelAtPeriodEnd: boolean }>;
}

const checkoutSessionSchema = z.object({
  object: z.literal('checkout.session'),
  id: z.string().regex(/^cs_[A-Za-z0-9_]+$/),
  mode: z.literal('subscription'),
  status: z.enum(['open', 'complete', 'expired']),
  payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
  subscription: z.string().regex(/^sub_[A-Za-z0-9_]+$/).nullable(),
  customer: z
    .union([z.string(), z.object({ id: z.string() }), z.null()])
    .optional(),
  client_reference_id: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.string()).nullable().optional(),
});

const stripeSubscriptionSchema = z
  .object({
    id: z.string().regex(/^sub_[A-Za-z0-9_]+$/),
    status: z.string(),
    cancel_at_period_end: z.boolean().optional(),
    customer: z
      .union([z.string(), z.object({ id: z.string() }), z.null()])
      .optional(),
    metadata: z.record(z.string(), z.string()).nullable().optional(),
  })
  .passthrough();

function monthKey(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function customerIdFrom(
  value: string | { id: string } | null | undefined,
): string | null {
  if (typeof value === 'string') return value;
  if (value !== null && value !== undefined) return value.id;
  return null;
}

function resolveStripe(
  dependencies: SubscriptionsServiceDependencies,
): SubscriptionsStripe | undefined {
  if (dependencies.stripe === null) return undefined;
  if (dependencies.stripe !== undefined) return dependencies.stripe;
  if (env.stripeSecretKey === undefined) return undefined;
  return new Stripe(env.stripeSecretKey);
}

function resolveSuccessUrl(
  dependencies: SubscriptionsServiceDependencies,
): string | undefined {
  if (dependencies.successUrl === null) return undefined;
  return dependencies.successUrl ?? env.stripeSuccessUrl;
}

function resolveCancelUrl(
  dependencies: SubscriptionsServiceDependencies,
): string | undefined {
  if (dependencies.cancelUrl === null) return undefined;
  return dependencies.cancelUrl ?? env.stripeCancelUrl;
}

function unavailable(message: string): AppError {
  return new AppError(503, 'SERVICE_UNAVAILABLE', message);
}

function subscriptionMismatch(): AppError {
  return new AppError(
    409,
    'INVALID_STATE',
    'The Stripe checkout session does not match this subscription.',
  );
}

function assertSubscriptionMetadata(
  metadata: Record<string, string> | null | undefined,
  sellerId: ObjectId,
  plan: PaidSellerPlan,
): boolean {
  if (metadata === null || metadata === undefined) return true;
  if (
    metadata.sellerId !== undefined &&
    metadata.sellerId !== sellerId.toHexString()
  ) {
    return false;
  }
  if (metadata.plan !== undefined && metadata.plan !== plan) return false;
  return true;
}

export function createSubscriptionsService(
  db: Db,
  dependencies: SubscriptionsServiceDependencies = {},
): SubscriptionsService {
  const plans = dependencies.plans ?? SELLER_PLANS;
  const now = dependencies.now ?? (() => new Date());
  const subscriptions = () =>
    db.collection<SellerSubscriptionDocument>('seller_subscriptions');

  async function refreshActiveSubscription(
    subscription: SellerSubscriptionDocument,
    sellerId: ObjectId,
    currentTime: Date,
  ): Promise<SellerSubscriptionDocument | null> {
    const stripe = resolveStripe(dependencies);
    if (
      stripe === undefined ||
      typeof subscription.stripeSubscriptionId !== 'string'
    ) {
      return null;
    }
    let raw: unknown;
    try {
      raw = await stripe.subscriptions.retrieve(
        subscription.stripeSubscriptionId,
      );
    } catch {
      return null;
    }
    const parsed = stripeSubscriptionSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.id !== subscription.stripeSubscriptionId ||
      !assertSubscriptionMetadata(parsed.data.metadata, sellerId, subscription.plan)
    ) {
      return null;
    }
    const status = mapStripeSubscriptionStatus(parsed.data.status);
    const period = extractSubscriptionBillingPeriod(raw);
    const update: Partial<SellerSubscriptionDocument> = {
      status,
      updatedAt: currentTime,
      cancelAtPeriodEnd: parsed.data.cancel_at_period_end === true,
    };
    if (period.currentPeriodStart !== null) {
      update.currentPeriodStart = period.currentPeriodStart;
    }
    if (period.currentPeriodEnd !== null) {
      update.currentPeriodEnd = period.currentPeriodEnd;
    }
    const customerId = customerIdFrom(parsed.data.customer);
    if (customerId !== null) update.stripeCustomerId = customerId;
    await subscriptions().updateOne(
      { _id: subscription._id, sellerId },
      { $set: update },
    );
    return { ...subscription, ...update };
  }

  async function getOverview(
    sellerId: ObjectId,
  ): Promise<SellerSubscriptionOverview> {
    const currentTime = now();
    const month = monthKey(currentTime);
    const [storedSubscription, usage] = await Promise.all([
      subscriptions().findOne({ sellerId }, { sort: { updatedAt: -1 } }),
      db
        .collection<{ count?: number }>('seller_listing_usage')
        .findOne({ sellerId, month }),
    ]);

    let subscription = storedSubscription;
    if (subscription?.status === 'active') {
      if (!isActiveSellerSubscription(subscription, currentTime)) {
        const refreshed = await refreshActiveSubscription(
          subscription,
          sellerId,
          currentTime,
        );
        if (refreshed !== null) subscription = refreshed;
      }
      if (
        subscription?.status === 'active' &&
        subscription.currentPeriodEnd instanceof Date &&
        subscription.currentPeriodEnd.getTime() <= currentTime.getTime()
      ) {
        await subscriptions().updateOne(
          {
            _id: subscription._id,
            sellerId,
            status: 'active',
            currentPeriodEnd: { $lte: currentTime },
          },
          { $set: { status: 'expired', updatedAt: currentTime } },
        );
        subscription = { ...subscription, status: 'expired' };
      }
    }

    const active = isActiveSellerSubscription(subscription, currentTime);
    const plan: 'free' | PaidSellerPlan =
      active && isPaidSellerPlan(subscription?.plan) ? subscription.plan : 'free';
    const limit = listingLimitForPlan(plan);
    const used = typeof usage?.count === 'number' ? usage.count : 0;
    const billing = await db
      .collection('seller_billing')
      .find({ sellerId })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();

    const status = active
      ? 'active'
      : subscription?.status === 'active'
        ? 'expired'
        : subscription?.status ?? 'active';

    return {
      plan,
      status,
      pendingPlan:
        !active && isPaidSellerPlan(subscription?.plan)
          ? subscription.plan
          : null,
      currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: active && subscription?.cancelAtPeriodEnd === true,
      usage: {
        month,
        used,
        limit,
        remaining: Math.max(0, limit - used),
      },
      plans: {
        free: { monthlyListingLimit: listingLimitForPlan('free') },
        pro: {
          monthlyListingLimit: plans.pro.monthlyListingLimit,
          monthlyPriceMinor: plans.pro.monthlyPriceMinor,
          currency: plans.pro.currency,
          benefits: plans.pro.benefits,
        },
        premium: {
          monthlyListingLimit: plans.premium.monthlyListingLimit,
          monthlyPriceMinor: plans.premium.monthlyPriceMinor,
          currency: plans.premium.currency,
          benefits: plans.premium.benefits,
        },
      },
      billingHistory: billing,
    };
  }

  async function confirm(
    sellerId: ObjectId,
    sessionIdHint?: string,
  ): Promise<SellerSubscriptionOverview> {
    const currentTime = now();
    const subscription = await subscriptions().findOne({ sellerId });
    if (subscription === null) return getOverview(sellerId);
    if (subscription.status !== 'pending') return getOverview(sellerId);

    const storedSessionId = subscription.stripeCheckoutSessionId;
    if (typeof storedSessionId !== 'string' || storedSessionId.length === 0) {
      return getOverview(sellerId);
    }
    if (sessionIdHint !== undefined && sessionIdHint !== storedSessionId) {
      throw subscriptionMismatch();
    }

    const stripe = resolveStripe(dependencies);
    if (stripe === undefined) {
      throw new AppError(
        503,
        'PAYMENTS_NOT_CONFIGURED',
        'Stripe is not configured.',
      );
    }

    let rawSession: unknown;
    try {
      rawSession = await stripe.checkout.sessions.retrieve(storedSessionId);
    } catch {
      throw unavailable(
        'Stripe could not verify this subscription payment. Try again shortly.',
      );
    }
    const parsedSession = checkoutSessionSchema.safeParse(rawSession);
    if (!parsedSession.success) {
      throw unavailable('Stripe returned an invalid checkout session.');
    }
    const session = parsedSession.data;
    if (session.id !== storedSessionId) {
      throw unavailable('Stripe returned an unexpected checkout session.');
    }
    if (
      session.metadata?.kind !== 'seller_subscription' ||
      session.metadata.sellerId !== sellerId.toHexString() ||
      session.metadata.plan !== subscription.plan ||
      (session.client_reference_id !== null &&
        session.client_reference_id !== undefined &&
        session.client_reference_id !== sellerId.toHexString())
    ) {
      throw subscriptionMismatch();
    }

    if (session.status === 'expired') {
      await subscriptions().updateOne(
        { _id: subscription._id, sellerId, status: 'pending' },
        { $set: { status: 'expired', updatedAt: currentTime } },
      );
      return getOverview(sellerId);
    }
    if (
      session.status !== 'complete' ||
      session.payment_status !== 'paid' ||
      session.subscription === null
    ) {
      return getOverview(sellerId);
    }

    let rawSubscription: unknown;
    try {
      rawSubscription = await stripe.subscriptions.retrieve(
        session.subscription,
      );
    } catch {
      throw unavailable(
        'Stripe could not verify this subscription. Try again shortly.',
      );
    }
    const parsedSubscription = stripeSubscriptionSchema.safeParse(rawSubscription);
    if (
      !parsedSubscription.success ||
      parsedSubscription.data.id !== session.subscription
    ) {
      throw unavailable('Stripe returned an invalid subscription.');
    }
    const stripeSubscription = parsedSubscription.data;
    if (
      stripeSubscription.metadata?.kind !== 'seller_subscription' ||
      stripeSubscription.metadata.sellerId !== sellerId.toHexString() ||
      stripeSubscription.metadata.plan !== subscription.plan
    ) {
      throw subscriptionMismatch();
    }
    if (mapStripeSubscriptionStatus(stripeSubscription.status) !== 'active') {
      return getOverview(sellerId);
    }
    const period = extractSubscriptionBillingPeriod(rawSubscription);
    if (
      period.currentPeriodEnd === null ||
      period.currentPeriodEnd.getTime() <= currentTime.getTime()
    ) {
      throw unavailable('Stripe returned an incomplete billing period.');
    }

    const update: Partial<SellerSubscriptionDocument> = {
      status: 'active',
      plan: subscription.plan,
      stripeSubscriptionId: stripeSubscription.id,
      stripeCustomerId: customerIdFrom(stripeSubscription.customer),
      currentPeriodStart:
        period.currentPeriodStart ?? currentTime,
      currentPeriodEnd: period.currentPeriodEnd,
      cancelAtPeriodEnd: stripeSubscription.cancel_at_period_end === true,
      updatedAt: currentTime,
    };
    const updated = await subscriptions().updateOne(
      { _id: subscription._id, sellerId, status: 'pending' },
      { $set: update },
    );
    if (updated.modifiedCount !== 1) {
      const latest = await subscriptions().findOne({ sellerId });
      if (
        latest?.status === 'active' &&
        latest.stripeSubscriptionId === stripeSubscription.id
      ) {
        return getOverview(sellerId);
      }
      throw new AppError(
        409,
        'INVALID_STATE',
        'This subscription changed while it was being confirmed.',
      );
    }
    return getOverview(sellerId);
  }

  async function createCheckout(
    sellerId: ObjectId,
    plan: PaidSellerPlan,
  ): Promise<{ checkoutUrl: string | null }> {
    const config = plans[plan];
    if (config.stripePriceId === undefined) {
      throw new AppError(
        503,
        'PLAN_NOT_CONFIGURED',
        `The ${plan} Stripe Price ID is not configured.`,
      );
    }
    const stripe = resolveStripe(dependencies);
    const successUrl = resolveSuccessUrl(dependencies);
    const cancelUrl = resolveCancelUrl(dependencies);
    if (
      stripe === undefined ||
      successUrl === undefined ||
      cancelUrl === undefined
    ) {
      throw new AppError(
        503,
        'PAYMENTS_NOT_CONFIGURED',
        'Stripe Checkout is not configured.',
      );
    }

    const currentTime = now();
    const existing = await subscriptions().findOne({ sellerId });
    if (existing?.status === 'pending') {
      throw new AppError(
        409,
        'SUBSCRIPTION_EXISTS',
        'An active or pending subscription already exists.',
      );
    }
    if (
      existing?.status === 'active' &&
      isActiveSellerSubscription(existing, currentTime)
    ) {
      throw new AppError(
        409,
        'SUBSCRIPTION_EXISTS',
        'An active or pending subscription already exists.',
      );
    }
    if (existing?.status === 'active') {
      await subscriptions().updateOne(
        {
          _id: existing._id,
          sellerId,
          status: 'active',
          $or: [
            { currentPeriodEnd: { $lte: currentTime } },
            { currentPeriodEnd: { $exists: false } },
            { currentPeriodEnd: { $type: 'null' } },
          ],
        },
        { $set: { status: 'expired', updatedAt: currentTime } },
      );
    }

    try {
      await subscriptions().updateOne(
        { sellerId, status: { $nin: ['active', 'pending'] } },
        {
          $set: {
            sellerId,
            plan,
            status: 'pending',
            cancelAtPeriodEnd: false,
            updatedAt: currentTime,
          },
          $setOnInsert: { createdAt: currentTime },
          $unset: {
            stripeCheckoutSessionId: '',
            stripeSubscriptionId: '',
            stripeCustomerId: '',
            currentPeriodStart: '',
            currentPeriodEnd: '',
            lastStripeEventCreated: '',
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 11000
      ) {
        throw new AppError(
          409,
          'SUBSCRIPTION_EXISTS',
          'An active or pending subscription already exists.',
        );
      }
      throw error;
    }

    const reservation = await subscriptions().findOne({ sellerId });
    if (
      reservation === null ||
      reservation.status !== 'pending' ||
      reservation.plan !== plan ||
      reservation.updatedAt?.getTime?.() !== currentTime.getTime()
    ) {
      throw new AppError(
        409,
        'SUBSCRIPTION_EXISTS',
        'An active or pending subscription already exists.',
      );
    }

    const customer = await db.collection('users').findOne(
      { _id: sellerId },
      { projection: { email: 1, stripeCustomerId: 1 } },
    );

    try {
      const session = await stripe.checkout.sessions.create(
        {
          mode: 'subscription',
          line_items: [{ price: config.stripePriceId, quantity: 1 }],
          ...(typeof customer?.stripeCustomerId === 'string'
            ? { customer: customer.stripeCustomerId }
            : typeof customer?.email === 'string'
              ? { customer_email: customer.email }
              : {}),
          success_url: `${successUrl}?session_id={CHECKOUT_SESSION_ID}&seller_subscription=1`,
          cancel_url: `${cancelUrl}?seller_subscription=1`,
          client_reference_id: sellerId.toHexString(),
          metadata: {
            kind: 'seller_subscription',
            sellerId: sellerId.toHexString(),
            plan,
          },
          subscription_data: {
            metadata: {
              kind: 'seller_subscription',
              sellerId: sellerId.toHexString(),
              plan,
            },
          },
        },
        {
          idempotencyKey: `seller-subscription:${reservation._id.toHexString()}:${currentTime.getTime()}`,
        },
      );
      const saved = await subscriptions().updateOne(
        { _id: reservation._id, sellerId, status: 'pending' },
        {
          $set: {
            stripeCheckoutSessionId: session.id,
            updatedAt: currentTime,
          },
        },
      );
      if (saved.modifiedCount !== 1) {
        throw new AppError(
          409,
          'INVALID_STATE',
          'This subscription changed while checkout was being created.',
        );
      }
      return { checkoutUrl: session.url };
    } catch (error) {
      if (error instanceof AppError) throw error;
      await subscriptions().updateOne(
        { _id: reservation._id, sellerId, status: 'pending' },
        { $set: { status: 'failed', updatedAt: new Date() } },
      );
      throw unavailable(
        'Stripe could not start subscription checkout. Try again shortly.',
      );
    }
  }

  async function cancel(
    sellerId: ObjectId,
  ): Promise<{ cancelAtPeriodEnd: boolean }> {
    const subscription = await subscriptions().findOne({
      sellerId,
      status: 'active',
      stripeSubscriptionId: { $type: 'string' },
    });
    if (subscription === null) {
      throw new AppError(404, 'NOT_FOUND', 'No active subscription was found.');
    }
    const stripe = resolveStripe(dependencies);
    if (stripe === undefined) {
      throw new AppError(
        503,
        'PAYMENTS_NOT_CONFIGURED',
        'Stripe is not configured.',
      );
    }
    await stripe.subscriptions.update(
      String(subscription.stripeSubscriptionId),
      { cancel_at_period_end: true },
    );
    const currentTime = now();
    const updated = await subscriptions().updateOne(
      { _id: subscription._id, sellerId, status: 'active' },
      { $set: { cancelAtPeriodEnd: true, updatedAt: currentTime } },
    );
    if (updated.modifiedCount !== 1) {
      throw new AppError(
        409,
        'INVALID_STATE',
        'This subscription changed while it was being updated.',
      );
    }
    return { cancelAtPeriodEnd: true };
  }

  return { getOverview, confirm, createCheckout, cancel };
}
