import { ObjectId, type Db } from 'mongodb';
import Stripe from 'stripe';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { validateRequest, validated } from '../../middleware/validate.js';
import { verifySeller, verifyToken } from '../auth/middleware.js';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';
import { SELLER_PLANS, type PaidSellerPlan } from './plans.js';

const checkoutBody = z.strictObject({ plan: z.enum(['pro', 'premium']) });
export function createSubscriptionsRouter(getDb: () => Db): Router {
  const router = Router(); router.use(verifyToken(), verifySeller);
  router.get('/me', async (req, res, next) => { try {
    setNoStore(res); const sellerId = new ObjectId(req.principal!.userId); const now = new Date(); const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const [subscription, usage] = await Promise.all([getDb().collection('seller_subscriptions').findOne({ sellerId }, { sort: { updatedAt: -1 } }), getDb().collection('seller_listing_usage').findOne({ sellerId, month })]);
    const periodEnded = subscription?.status === 'active' && subscription.currentPeriodEnd instanceof Date && subscription.currentPeriodEnd <= now;
    if (periodEnded) await getDb().collection('seller_subscriptions').updateOne({ _id: subscription!._id, status: 'active', currentPeriodEnd: { $lte: now } }, { $set: { status: 'expired', updatedAt: now } });
    const active = subscription?.status === 'active' && subscription.currentPeriodEnd instanceof Date && subscription.currentPeriodEnd > now;
    const plan = active ? subscription.plan as string : 'free'; const limit = plan === 'premium' ? 500 : plan === 'pro' ? 100 : 15; const used = typeof usage?.count === 'number' ? usage.count : 0;
    const billing = await getDb().collection('seller_billing').find({ sellerId }).sort({ createdAt: -1 }).limit(50).toArray();
    res.json({ data: { plan, status: active ? 'active' : subscription?.status ?? 'active', currentPeriodEnd: subscription?.currentPeriodEnd ?? null, cancelAtPeriodEnd: subscription?.cancelAtPeriodEnd ?? false, usage: { month, used, limit, remaining: Math.max(0, limit - used) }, plans: { free: { monthlyListingLimit: 15 }, pro: { monthlyListingLimit: SELLER_PLANS.pro.monthlyListingLimit, monthlyPriceMinor: SELLER_PLANS.pro.monthlyPriceMinor, currency: SELLER_PLANS.pro.currency, benefits: SELLER_PLANS.pro.benefits }, premium: { monthlyListingLimit: SELLER_PLANS.premium.monthlyListingLimit, monthlyPriceMinor: SELLER_PLANS.premium.monthlyPriceMinor, currency: SELLER_PLANS.premium.currency, benefits: SELLER_PLANS.premium.benefits } }, billingHistory: billing } });
  } catch (error) { next(error); } });
  router.post('/checkout', validateRequest({ body: checkoutBody }), async (req, res, next) => { try {
    const { plan } = validated<z.infer<typeof checkoutBody>>(req, 'body'); const config = SELLER_PLANS[plan as PaidSellerPlan];
    if (config.stripePriceId === undefined) throw new AppError(503, 'PLAN_NOT_CONFIGURED', `The ${plan} Stripe Price ID is not configured.`);
    if (env.stripeSecretKey === undefined || env.stripeSuccessUrl === undefined || env.stripeCancelUrl === undefined) throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', 'Stripe Checkout is not configured.');
    const sellerId = new ObjectId(req.principal!.userId); const collection = getDb().collection('seller_subscriptions'); const now = new Date();
    const existing = await collection.findOne({ sellerId });
    if (existing?.status === 'pending' || (existing?.status === 'active' && existing.currentPeriodEnd instanceof Date && existing.currentPeriodEnd > now)) throw new AppError(409, 'SUBSCRIPTION_EXISTS', 'An active or pending subscription already exists.');
    try {
      await collection.updateOne({ sellerId, status: { $nin: ['active', 'pending'] } }, { $set: { sellerId, plan, status: 'pending', updatedAt: now }, $setOnInsert: { createdAt: now } }, { upsert: true });
    } catch (error) { if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) throw new AppError(409, 'SUBSCRIPTION_EXISTS', 'An active or pending subscription already exists.'); throw error; }
    const reservation = await collection.findOne({ sellerId, status: 'pending' });
    if (reservation?.updatedAt?.getTime?.() !== now.getTime()) throw new AppError(409, 'SUBSCRIPTION_EXISTS', 'An active or pending subscription already exists.');
    const customer = await getDb().collection('users').findOne({ _id: sellerId }, { projection: { email: 1, stripeCustomerId: 1 } });
    try {
      const stripe = new Stripe(env.stripeSecretKey); const session = await stripe.checkout.sessions.create({ mode: 'subscription', line_items: [{ price: config.stripePriceId, quantity: 1 }], ...(typeof customer?.stripeCustomerId === 'string' ? { customer: customer.stripeCustomerId } : { customer_email: typeof customer?.email === 'string' ? customer.email : undefined }), success_url: `${env.stripeSuccessUrl}?session_id={CHECKOUT_SESSION_ID}&seller_subscription=1`, cancel_url: `${env.stripeCancelUrl}?seller_subscription=1`, client_reference_id: sellerId.toHexString(), metadata: { kind: 'seller_subscription', sellerId: sellerId.toHexString(), plan }, subscription_data: { metadata: { kind: 'seller_subscription', sellerId: sellerId.toHexString(), plan } } }, { idempotencyKey: `seller-subscription:${sellerId.toHexString()}:${plan}:${now.toISOString().slice(0, 10)}` });
      await collection.updateOne({ _id: reservation!._id, status: 'pending' }, { $set: { stripeCheckoutSessionId: session.id, updatedAt: now } });
      res.status(201).json({ data: { checkoutUrl: session.url } });
    } catch (error) { await collection.updateOne({ _id: reservation!._id, status: 'pending' }, { $set: { status: 'failed', updatedAt: new Date() } }); throw error; }
  } catch (error) { next(error); } });
  router.post('/cancel', async (req, res, next) => { try { const sellerId = new ObjectId(req.principal!.userId); const subscription = await getDb().collection('seller_subscriptions').findOne({ sellerId, status: 'active', stripeSubscriptionId: { $type: 'string' } }); if (!subscription) throw new AppError(404, 'NOT_FOUND', 'No active subscription was found.'); if (env.stripeSecretKey === undefined) throw new AppError(503, 'PAYMENTS_NOT_CONFIGURED', 'Stripe is not configured.'); await new Stripe(env.stripeSecretKey).subscriptions.update(String(subscription.stripeSubscriptionId), { cancel_at_period_end: true }); await getDb().collection('seller_subscriptions').updateOne({ _id: subscription._id, status: 'active' }, { $set: { cancelAtPeriodEnd: true, updatedAt: new Date() } }); res.json({ data: { cancelAtPeriodEnd: true } }); } catch (error) { next(error); } });
  return router;
}
