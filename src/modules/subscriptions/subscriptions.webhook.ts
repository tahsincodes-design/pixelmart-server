import { ObjectId, type ClientSession, type Db } from 'mongodb';
import type Stripe from 'stripe';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import {
  extractSubscriptionBillingPeriod,
  isPaidSellerPlan,
  mapStripeSubscriptionStatus,
  type SellerSubscriptionStatus,
} from './plans.js';
import type { SellerSubscriptionDocument } from './subscriptions.service.js';

export type SubscriptionWebhookOutcome =
  | 'activated'
  | 'updated'
  | 'pending'
  | 'failed'
  | 'cancelled'
  | 'expired'
  | 'ignored';

export interface SubscriptionWebhookResult {
  outcome: SubscriptionWebhookOutcome;
  reasonCode?: string;
}

export interface SubscriptionWebhookDependencies {
  session: ClientSession;
  stripe?: Pick<Stripe, 'subscriptions'>;
  now: () => Date;
}

const CHECKOUT_ACTIVATION_TYPES = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
]);

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function metadataOf(
  value: Record<string, unknown>,
): Record<string, unknown> | null {
  return recordOf(value.metadata);
}

function objectIdValue(value: unknown): ObjectId | null {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) return null;
  return new ObjectId(value);
}

function customerIdFrom(value: unknown): string | null {
  if (typeof value === 'string') return value;
  const record = recordOf(value);
  return record === null ? null : stringValue(record.id);
}

function subscriptionReference(value: Record<string, unknown>): string | null {
  const direct = stringValue(value.subscription);
  if (direct !== null && direct.startsWith('sub_')) return direct;
  const parent = recordOf(value.parent);
  const details = parent === null ? null : recordOf(parent.subscription_details);
  const nested = details === null ? null : details.subscription;
  if (typeof nested === 'string' && nested.startsWith('sub_')) return nested;
  const nestedRecord = recordOf(nested);
  const nestedId = nestedRecord === null ? null : stringValue(nestedRecord.id);
  return nestedId !== null && nestedId.startsWith('sub_') ? nestedId : null;
}

function isNewerOrEqualEvent(
  lastStripeEventCreated: unknown,
  eventCreated: number,
): boolean {
  return (
    !Number.isInteger(lastStripeEventCreated) ||
    Number(lastStripeEventCreated) <= eventCreated
  );
}

function verifiedSubscriptionMetadata(
  metadata: Record<string, unknown> | null,
  sellerId: ObjectId,
  plan: string,
): boolean {
  if (metadata === null) return false;
  if (
    metadata.kind !== undefined &&
    metadata.kind !== 'seller_subscription'
  ) {
    return false;
  }
  return (
    metadata.sellerId === sellerId.toHexString() && metadata.plan === plan
  );
}

function outcomeForStatus(
  status: SellerSubscriptionStatus,
): SubscriptionWebhookOutcome {
  if (status === 'active') return 'updated';
  return status;
}

function unavailable(message: string): AppError {
  return new AppError(503, 'SERVICE_UNAVAILABLE', message);
}

/**
 * Applies one signed Stripe subscription webhook event inside the caller's
 * MongoDB transaction. Seller subscriptions are never activated from browser
 * redirects: checkout completion is only accepted after Stripe confirms the
 * session was paid and the referenced Subscription is active with a current
 * billing period. Every branch is idempotent and guarded against stale events.
 */
export async function applySellerSubscriptionEvent(
  db: Db,
  event: Stripe.Event,
  dependencies: SubscriptionWebhookDependencies,
): Promise<SubscriptionWebhookResult> {
  const { session, now } = dependencies;
  const object = recordOf(event.data.object);
  if (object === null) return { outcome: 'ignored', reasonCode: 'invalid_object' };

  const subscriptions = db.collection<SellerSubscriptionDocument>('seller_subscriptions');
  const eventAt = new Date(event.created * 1000);
  const processedAt = now();
  const metadata = metadataOf(object);
  const sellerFromMetadata = objectIdValue(metadata?.sellerId);
  const planFromMetadata = isPaidSellerPlan(metadata?.plan)
    ? metadata.plan
    : null;

  if (event.type.startsWith('checkout.session.')) {
    const sessionId = stringValue(object.id);
    if (sessionId === null) {
      return { outcome: 'ignored', reasonCode: 'missing_session_id' };
    }

    if (CHECKOUT_ACTIVATION_TYPES.has(event.type)) {
      if (
        object.mode !== 'subscription' ||
        object.status !== 'complete' ||
        object.payment_status !== 'paid'
      ) {
        return { outcome: 'pending', reasonCode: 'payment_not_verified' };
      }
      const subscriptionId = stringValue(object.subscription);
      if (
        metadata?.kind !== 'seller_subscription' ||
        sellerFromMetadata === null ||
        planFromMetadata === null ||
        subscriptionId === null ||
        !subscriptionId.startsWith('sub_')
      ) {
        return { outcome: 'ignored', reasonCode: 'invalid_subscription_metadata' };
      }
      const reference = object.client_reference_id;
      if (
        reference !== null &&
        reference !== undefined &&
        reference !== sellerFromMetadata.toHexString()
      ) {
        return { outcome: 'ignored', reasonCode: 'seller_mismatch' };
      }

      const pending = await subscriptions.findOne(
        {
          sellerId: sellerFromMetadata,
          stripeCheckoutSessionId: sessionId,
          status: 'pending',
        },
        { session },
      );
      if (pending === null) {
        const current = await subscriptions.findOne(
          { stripeCheckoutSessionId: sessionId },
          { session },
        );
        if (
          current?.status === 'active' &&
          current.stripeSubscriptionId === subscriptionId
        ) {
          return { outcome: 'ignored', reasonCode: 'already_active' };
        }
        return { outcome: 'ignored', reasonCode: 'subscription_not_found' };
      }
      if (pending.plan !== planFromMetadata) {
        return { outcome: 'ignored', reasonCode: 'plan_mismatch' };
      }
      if (dependencies.stripe === undefined) {
        throw unavailable('Stripe subscription verification is unavailable.');
      }

      let rawSubscription: unknown;
      try {
        rawSubscription = await dependencies.stripe.subscriptions.retrieve(
          subscriptionId,
        );
      } catch {
        throw unavailable(
          'Stripe could not verify the subscription payment. Stripe may retry this event.',
        );
      }
      const verified = recordOf(rawSubscription);
      if (
        verified === null ||
        verified.id !== subscriptionId ||
        !verifiedSubscriptionMetadata(
          metadataOf(verified),
          sellerFromMetadata,
          planFromMetadata,
        )
      ) {
        return { outcome: 'ignored', reasonCode: 'subscription_mismatch' };
      }
      const stripeStatus = mapStripeSubscriptionStatus(verified.status);
      if (stripeStatus !== 'active') {
        if (
          stripeStatus === 'failed' ||
          stripeStatus === 'cancelled' ||
          stripeStatus === 'expired'
        ) {
          await subscriptions.updateOne(
            {
              _id: pending._id,
              sellerId: sellerFromMetadata,
              status: 'pending',
            },
            {
              $set: {
                status: stripeStatus,
                updatedAt: processedAt,
                lastStripeEventCreated: event.created,
              },
            },
            { session },
          );
          return {
            outcome: stripeStatus,
            reasonCode: 'subscription_not_active',
          };
        }
        return {
          outcome: 'pending',
          reasonCode: 'subscription_not_active',
        };
      }

      const period = extractSubscriptionBillingPeriod(rawSubscription);
      if (
        period.currentPeriodEnd === null ||
        period.currentPeriodEnd.getTime() <= processedAt.getTime()
      ) {
        await subscriptions.updateOne(
          {
            _id: pending._id,
            sellerId: sellerFromMetadata,
            status: 'pending',
          },
          {
            $set: {
              status: 'expired',
              updatedAt: processedAt,
              lastStripeEventCreated: event.created,
            },
          },
          { session },
        );
        return { outcome: 'expired', reasonCode: 'billing_period_expired' };
      }

      const customerId = customerIdFrom(verified.customer);
      const lastEvent = Math.max(
        Number.isInteger(pending.lastStripeEventCreated)
          ? Number(pending.lastStripeEventCreated)
          : 0,
        event.created,
      );
      const updated = await subscriptions.updateOne(
        {
          _id: pending._id,
          sellerId: sellerFromMetadata,
          status: 'pending',
        },
        {
          $set: {
            status: 'active',
            plan: planFromMetadata,
            stripeSubscriptionId: subscriptionId,
            stripeCustomerId:
              customerId ?? customerIdFrom(object.customer) ?? null,
            currentPeriodStart: period.currentPeriodStart ?? processedAt,
            currentPeriodEnd: period.currentPeriodEnd,
            cancelAtPeriodEnd: verified.cancel_at_period_end === true,
            updatedAt: processedAt,
            lastStripeEventCreated: lastEvent,
          },
        },
        { session },
      );
      if (updated.modifiedCount === 1) {
        return { outcome: 'activated' };
      }
      const latest = await subscriptions.findOne(
        { sellerId: sellerFromMetadata, stripeCheckoutSessionId: sessionId },
        { session },
      );
      if (
        latest?.status === 'active' &&
        latest.stripeSubscriptionId === subscriptionId
      ) {
        return { outcome: 'ignored', reasonCode: 'already_active' };
      }
      return { outcome: 'ignored', reasonCode: 'state_changed' };
    }

    // Pending/failed checkout events only downgrade a still-pending attempt.
    const current = await subscriptions.findOne(
      { stripeCheckoutSessionId: sessionId },
      { session },
    );
    if (current === null || current.status !== 'pending') {
      return { outcome: 'ignored', reasonCode: 'not_pending' };
    }
    if (!isNewerOrEqualEvent(current.lastStripeEventCreated, event.created)) {
      return { outcome: 'ignored', reasonCode: 'stale_event' };
    }
    if (event.type === 'checkout.session.expired') {
      if (object.status !== 'expired') {
        return { outcome: 'ignored', reasonCode: 'session_status_mismatch' };
      }
      await subscriptions.updateOne(
        { _id: current._id, status: 'pending' },
        {
          $set: {
            status: 'expired',
            updatedAt: eventAt,
            lastStripeEventCreated: event.created,
          },
        },
        { session },
      );
      return { outcome: 'expired' };
    }
    if (event.type === 'checkout.session.async_payment_failed') {
      await subscriptions.updateOne(
        { _id: current._id, status: 'pending' },
        {
          $set: {
            status: 'failed',
            updatedAt: eventAt,
            lastStripeEventCreated: event.created,
          },
        },
        { session },
      );
      return { outcome: 'failed' };
    }
    return { outcome: 'ignored', reasonCode: 'unhandled_checkout_event' };
  }

  if (event.type.startsWith('customer.subscription.')) {
    const subscriptionId = stringValue(object.id);
    if (subscriptionId === null || !subscriptionId.startsWith('sub_')) {
      return { outcome: 'ignored', reasonCode: 'missing_subscription_id' };
    }
    if (
      metadata !== null &&
      metadata.kind !== undefined &&
      metadata.kind !== 'seller_subscription'
    ) {
      return { outcome: 'ignored', reasonCode: 'not_seller_subscription' };
    }

    let current = await subscriptions.findOne(
      { stripeSubscriptionId: subscriptionId },
      { session },
    );
    if (current === null && sellerFromMetadata !== null) {
      const candidate = await subscriptions.findOne(
        { sellerId: sellerFromMetadata, status: 'pending' },
        { session },
      );
      if (candidate !== null) {
        if (planFromMetadata !== null && candidate.plan !== planFromMetadata) {
          return { outcome: 'ignored', reasonCode: 'plan_mismatch' };
        }
        current = candidate;
      }
    }
    if (current === null) {
      return { outcome: 'ignored', reasonCode: 'subscription_not_found' };
    }
    if (
      metadata !== null &&
      sellerFromMetadata !== null &&
      !sellerFromMetadata.equals(current.sellerId)
    ) {
      return { outcome: 'ignored', reasonCode: 'seller_mismatch' };
    }
    if (
      planFromMetadata !== null &&
      current.plan !== planFromMetadata
    ) {
      return { outcome: 'ignored', reasonCode: 'plan_mismatch' };
    }
    if (!isNewerOrEqualEvent(current.lastStripeEventCreated, event.created)) {
      return { outcome: 'ignored', reasonCode: 'stale_event' };
    }

    const mapped =
      event.type === 'customer.subscription.deleted'
        ? 'cancelled'
        : mapStripeSubscriptionStatus(object.status);
    const isTerminal = current.status === 'cancelled' || current.status === 'expired';
    if (
      isTerminal &&
      (mapped === 'active' || mapped === 'pending')
    ) {
      return { outcome: 'ignored', reasonCode: 'terminal_subscription' };
    }
    // A subscription lifecycle event must never activate a checkout that has
    // not yet been verified as paid. It may still cancel/expire/fail it.
    let nextStatus: SellerSubscriptionStatus = mapped;
    if (current.status === 'pending' && mapped === 'active') {
      nextStatus = 'pending';
    }

    const period = extractSubscriptionBillingPeriod(object);
    const update: Partial<SellerSubscriptionDocument> = {
      status: nextStatus,
      cancelAtPeriodEnd: object.cancel_at_period_end === true,
      updatedAt: processedAt,
      lastStripeEventCreated: event.created,
      stripeSubscriptionId: subscriptionId,
    };
    const customerId = customerIdFrom(object.customer);
    if (customerId !== null) update.stripeCustomerId = customerId;
    if (period.currentPeriodStart !== null) {
      update.currentPeriodStart = period.currentPeriodStart;
    }
    if (period.currentPeriodEnd !== null) {
      update.currentPeriodEnd = period.currentPeriodEnd;
    }
    await subscriptions.updateOne(
      { _id: current._id },
      { $set: update },
      { session },
    );
    if (current.status === 'pending' && mapped === 'active') {
      return { outcome: 'pending', reasonCode: 'awaiting_checkout_verification' };
    }
    return { outcome: outcomeForStatus(nextStatus) };
  }

  if (event.type.startsWith('invoice.payment_')) {
    const subscriptionId = subscriptionReference(object);
    if (subscriptionId === null) {
      return { outcome: 'ignored', reasonCode: 'missing_subscription_id' };
    }
    const current = await subscriptions.findOne(
      { stripeSubscriptionId: subscriptionId },
      { session },
    );
    if (current === null) {
      return { outcome: 'ignored', reasonCode: 'subscription_not_found' };
    }
    if (!isNewerOrEqualEvent(current.lastStripeEventCreated, event.created)) {
      return { outcome: 'ignored', reasonCode: 'stale_event' };
    }
    const invoiceId = stringValue(object.id);
    const succeeded = event.type === 'invoice.payment_succeeded';
    const terminal = current.status === 'cancelled' || current.status === 'expired';
    const unverified = current.status === 'pending';
    const shouldUpdateStatus = !terminal && !unverified;
    const update: Partial<SellerSubscriptionDocument> = {
      updatedAt: processedAt,
      lastStripeEventCreated: event.created,
    };
    if (shouldUpdateStatus) {
      update.status = succeeded ? 'active' : 'failed';
    }
    await subscriptions.updateOne(
      { _id: current._id },
      { $set: update },
      { session },
    );
    if (invoiceId !== null) {
      await db.collection('seller_billing').updateOne(
        { stripeInvoiceId: invoiceId },
        {
          $set: {
            sellerId: current.sellerId,
            amountPaid: succeeded
              ? (typeof object.amount_paid === 'number' ? object.amount_paid : 0)
              : (typeof object.amount_due === 'number'
                  ? object.amount_due
                  : typeof object.amount_paid === 'number'
                    ? object.amount_paid
                    : 0),
            currency:
              typeof object.currency === 'string'
                ? object.currency.toLowerCase()
                : env.marketplaceCurrency.toLowerCase(),
            status: succeeded ? 'paid' : 'failed',
            updatedAt: processedAt,
          },
          $setOnInsert: {
            stripeInvoiceId: invoiceId,
            createdAt: processedAt,
          },
        },
        { upsert: true, session },
      );
    }
    if (!shouldUpdateStatus) {
      return {
        outcome: 'ignored',
        reasonCode: unverified ? 'awaiting_checkout_verification' : 'terminal_subscription',
      };
    }
    return { outcome: succeeded ? 'updated' : 'failed' };
  }

  return { outcome: 'ignored', reasonCode: 'unhandled_event' };
}
