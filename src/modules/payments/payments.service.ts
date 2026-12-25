import {
  ObjectId,
  type ClientSession,
  type Db,
  type Document,
} from 'mongodb';
import Stripe from 'stripe';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import type {
  StoredOrder,
  StoredPayment,
} from '../checkout/checkout.repository.js';
import { applySellerSubscriptionEvent } from '../subscriptions/subscriptions.webhook.js';

const eventTypes = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.payment_succeeded',
  'invoice.payment_failed',
] as const;

export const checkoutSessionSchema = z.object({
  object: z.literal('checkout.session'),
  id: z.string().regex(/^cs_[A-Za-z0-9_]+$/),
  status: z.enum(['open', 'complete', 'expired']),
  payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
  amount_total: z.number().int().nonnegative().nullable(),
  currency: z.string().length(3).nullable(),
  client_reference_id: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.string()).nullable(),
  payment_intent: z
    .union([z.string(), z.object({ id: z.string() }), z.null()])
    .optional(),
});

const supportedEventSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]+$/),
  type: z.enum(eventTypes),
  data: z.object({ object: checkoutSessionSchema }),
});

export type CheckoutSessionPayload = z.infer<typeof checkoutSessionSchema>;

type SupportedEventType = (typeof eventTypes)[number];
export type TerminalPaymentStatus = 'paid' | 'failed' | 'expired';
type ReceiptOutcome =
  | 'fulfilled'
  | 'activated'
  | 'updated'
  | 'pending'
  | 'failed'
  | 'cancelled'
  | 'expired'
  | 'awaiting_async_payment'
  | 'ignored';

interface WebhookEventRecord extends Document {
  provider: 'stripe';
  eventId: string;
  type: SupportedEventType;
  outcome: ReceiptOutcome;
  processedAt: Date;
  reasonCode?: string;
}

interface UserCartDocument extends Document {
  cart?: {
    items?: Array<{
      productId: ObjectId;
      cartItemId: ObjectId;
      addedAt: Date;
    }>;
  };
}

interface FulfillmentItem {
  _id: string;
  productId: string;
  productVersion: number;
  sellerId: string;
}

export interface OrderWithCartSnapshot extends StoredOrder {
  cartSnapshot?: Array<{
    productId: ObjectId;
    cartItemId: ObjectId;
    addedAt: Date;
  }>;
}

/** Raised when a guarded pending -> terminal write loses a race; callers retry or re-read. */
export class PaymentStateChangedError extends Error {
  constructor(message = 'Payment state changed during processing.') {
    super(message);
    this.name = 'PaymentStateChangedError';
  }
}

interface PaymentWebhookDependencies {
  stripe?: Pick<Stripe, 'webhooks'> &
    Partial<Pick<Stripe, 'subscriptions'>>;
  webhookSecret?: string;
  now?: () => Date;
}

interface PaymentWebhookService {
  process(
    rawBody: Buffer,
    signature: string | undefined,
    requestId?: string,
  ): Promise<{ received: true }>;
}

function isDuplicateEventIdError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 11000 &&
    'keyPattern' in error &&
    typeof error.keyPattern === 'object' &&
    error.keyPattern !== null &&
    'provider' in error.keyPattern &&
    'eventId' in error.keyPattern
  );
}

export function unavailable(message = 'Payment processing is temporarily unavailable.') {
  return new AppError(503, 'SERVICE_UNAVAILABLE', message);
}

function validObjectId(value: string): ObjectId | null {
  return /^[a-f\d]{24}$/i.test(value) ? new ObjectId(value) : null;
}

function paymentIntentId(
  value: string | { id: string } | null | undefined,
): string | undefined {
  if (typeof value === 'string') return value;
  return value !== null && value !== undefined ? value.id : undefined;
}

function isValidDeliverable(
  value: unknown,
  productId: ObjectId,
  sellerId: ObjectId,
): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const deliverable = value as {
    storageKey?: unknown;
    originalFilename?: unknown;
    mimeType?: unknown;
    sizeBytes?: unknown;
  };
  const expectedPrefix = `deliverables/${sellerId.toHexString()}/${productId.toHexString()}/`;
  return (
    typeof deliverable.storageKey === 'string' &&
    deliverable.storageKey.startsWith(expectedPrefix) &&
    !deliverable.storageKey.includes('\\') &&
    !deliverable.storageKey.split('/').some((part) => part === '.' || part === '..') &&
    typeof deliverable.originalFilename === 'string' &&
    deliverable.originalFilename.length > 0 &&
    typeof deliverable.mimeType === 'string' &&
    deliverable.mimeType.length > 0 &&
    typeof deliverable.sizeBytes === 'number' &&
    Number.isSafeInteger(deliverable.sizeBytes) &&
    deliverable.sizeBytes > 0
  );
}

export async function assertApprovedDeliverables(
  db: Db,
  order: StoredOrder,
  session: ClientSession,
): Promise<void> {
  const products = db.collection<
    Document & {
      _id: ObjectId;
      sellerId: ObjectId;
      status?: unknown;
      deliverable?: unknown;
      versionHistory?: Array<{
        version?: unknown;
        deliverable?: unknown;
        approvedBy?: unknown;
        approvedAt?: unknown;
      }>;
    }
  >('products');

  for (const item of order.items as FulfillmentItem[]) {
    const productId = validObjectId(item.productId);
    const sellerId = validObjectId(item.sellerId);
    if (productId === null || sellerId === null) throw unavailable();

    const product = await products.findOne(
      { _id: productId, sellerId },
      { session, projection: { status: 1, deliverable: 1, versionHistory: 1 } },
    );
    if (product === null) {
      throw unavailable('A purchased product deliverable could not be verified.');
    }

    const currentApproved =
      product.status === 'approved' &&
      isValidDeliverable(product.deliverable, productId, sellerId);
    const retainedApproved = product.versionHistory?.some(
      (version) =>
        version.version === item.productVersion &&
        version.approvedBy instanceof ObjectId &&
        version.approvedAt instanceof Date &&
        isValidDeliverable(version.deliverable, productId, sellerId),
    ) === true;

    if (!currentApproved && !retainedApproved) {
      throw unavailable('A purchased product deliverable could not be verified.');
    }
  }
}

export function getMismatchReason(
  payment: StoredPayment,
  order: StoredOrder,
  session: CheckoutSessionPayload,
): string | undefined {
  const metadata = session.metadata;
  if (
    metadata?.orderId !== order._id.toHexString() ||
    session.client_reference_id !== order._id.toHexString()
  ) {
    return 'order_mismatch';
  }
  if (
    metadata?.buyerId !== payment.buyerId.toHexString() ||
    !order.buyerId.equals(payment.buyerId)
  ) {
    return 'buyer_mismatch';
  }
  if (
    session.amount_total === null ||
    payment.amountMinor !== order.totalMinor ||
    session.amount_total !== payment.amountMinor
  ) {
    return 'amount_mismatch';
  }
  if (
    session.currency === null ||
    session.currency.toUpperCase() !== payment.currency ||
    payment.currency !== order.currency
  ) {
    return 'currency_mismatch';
  }
  return undefined;
}

async function updateOrderCart(
  db: Db,
  order: OrderWithCartSnapshot,
  paidAt: Date,
  session: ClientSession,
): Promise<void> {
  const cartSnapshot = order.cartSnapshot;
  if (cartSnapshot === undefined || cartSnapshot.length === 0) return;

  const matches = cartSnapshot.map(({ productId, cartItemId, addedAt }) => ({
    productId,
    cartItemId,
    addedAt,
  }));
  await db.collection<UserCartDocument>('users').updateOne(
    {
      _id: order.buyerId,
      'cart.items': { $elemMatch: { $or: matches } },
    },
    [
      {
        $set: {
          cart: {
            $mergeObjects: [
              { $ifNull: ['$cart', {}] },
              {
                items: {
                  $filter: {
                    input: { $ifNull: ['$cart.items', []] },
                    as: 'cartItem',
                    cond: {
                      $not: [
                        {
                          $anyElementTrue: [
                            {
                              $map: {
                                input: { $literal: matches },
                                as: 'purchased',
                                in: {
                                  $and: [
                                    {
                                      $eq: [
                                        '$$cartItem.productId',
                                        '$$purchased.productId',
                                      ],
                                    },
                                    {
                                      $eq: [
                                        '$$cartItem.cartItemId',
                                        '$$purchased.cartItemId',
                                      ],
                                    },
                                    {
                                      $eq: [
                                        '$$cartItem.addedAt',
                                        '$$purchased.addedAt',
                                      ],
                                    },
                                  ],
                                },
                              },
                            },
                          ],
                        },
                      ],
                    },
                  },
                },
                updatedAt: paidAt,
              },
            ],
          },
          updatedAt: paidAt,
        },
      },
    ],
    { session },
  );
}

/**
 * Applies a verified terminal Stripe outcome to a still-pending order/payment
 * pair inside the caller's MongoDB transaction. Both guarded updates must match
 * exactly one document; any lost race throws so the transaction aborts.
 * Paid outcomes grant entitlements and clear the purchased cart snapshot.
 */
export async function applySessionTransition(
  db: Db,
  payment: StoredPayment,
  order: OrderWithCartSnapshot,
  nextStatus: TerminalPaymentStatus,
  stripeSession: CheckoutSessionPayload,
  mongoSession: ClientSession,
  processedAt: Date,
): Promise<void> {
  const setFields: Record<string, unknown> = {
    status: nextStatus,
    updatedAt: processedAt,
    ...(nextStatus === 'paid'
      ? {
          paidAt: processedAt,
          ...(paymentIntentId(stripeSession.payment_intent) === undefined
            ? {}
            : {
                stripePaymentIntentId: paymentIntentId(
                  stripeSession.payment_intent,
                ),
              }),
        }
      : nextStatus === 'failed'
        ? {
            failedAt: processedAt,
            failureCode: 'async_payment_failed',
          }
        : { expiredAt: processedAt }),
  };

  const paymentUpdate = await db.collection('payments').updateOne(
    {
      _id: payment._id,
      orderId: order._id,
      buyerId: order.buyerId,
      status: 'pending',
    },
    { $set: setFields },
    { session: mongoSession },
  );
  const orderUpdate = await db.collection('orders').updateOne(
    {
      _id: order._id,
      buyerId: order.buyerId,
      status: 'pending',
      totalMinor: order.totalMinor,
      currency: order.currency,
    },
    {
      $set: {
        status: nextStatus,
        updatedAt: processedAt,
        ...(nextStatus === 'paid'
          ? { paidAt: processedAt }
          : nextStatus === 'failed'
            ? {
                failedAt: processedAt,
                closedReason: 'async_payment_failed',
              }
            : {
                expiredAt: processedAt,
                closedReason: 'checkout_session_expired',
              }),
      },
    },
    { session: mongoSession },
  );

  if (
    paymentUpdate.modifiedCount !== 1 ||
    orderUpdate.modifiedCount !== 1
  ) {
    throw new PaymentStateChangedError();
  }

  if (nextStatus === 'paid') {
    const items = order.items as FulfillmentItem[];
    const entitlements = items.map((item) => {
      const productId = validObjectId(item.productId);
      const sellerId = validObjectId(item.sellerId);
      const orderItemId = validObjectId(item._id);
      if (productId === null || sellerId === null || orderItemId === null) {
        throw unavailable('The order snapshot cannot be fulfilled.');
      }
      return {
        _id: new ObjectId(),
        buyerId: order.buyerId,
        productId,
        orderId: order._id,
        orderItemId,
        sellerId,
        productVersion: item.productVersion,
        status: 'active',
        grantedAt: processedAt,
      };
    });
    await db
      .collection('entitlements')
      .insertMany(entitlements, { ordered: true, session: mongoSession });
    await updateOrderCart(db, order, processedAt, mongoSession);
  }
}

function logWebhook(
  level: 'warn' | 'error',
  message: string,
  requestId: string | undefined,
  eventId: string,
  eventType: string,
  reasonCode?: string,
): void {
  console[level](
    JSON.stringify({
      level,
      component: 'stripe-webhook',
      message,
      ...(requestId === undefined ? {} : { requestId }),
      eventId,
      eventType,
      ...(reasonCode === undefined ? {} : { reasonCode }),
    }),
  );
}

export function createPaymentWebhookService(
  db: Db,
  dependencies: PaymentWebhookDependencies = {},
): PaymentWebhookService {
  const stripe =
    dependencies.stripe ??
    (env.stripeSecretKey === undefined
      ? undefined
      : new Stripe(env.stripeSecretKey));
  const secret = dependencies.webhookSecret ?? env.stripeWebhookSecret;
  const now = dependencies.now ?? (() => new Date());

  async function process(
    rawBody: Buffer,
    signature: string | undefined,
    requestId?: string,
  ): Promise<{ received: true }> {
    if (!Buffer.isBuffer(rawBody) || signature === undefined || signature === '') {
      throw new AppError(
        400,
        'INVALID_SIGNATURE',
        'The Stripe webhook signature is missing or invalid.',
      );
    }
    if (stripe === undefined || secret === undefined) {
      throw new AppError(
        503,
        'PAYMENTS_NOT_CONFIGURED',
        'Stripe webhook processing is not configured.',
      );
    }

    let verifiedEvent: Stripe.Event;
    try {
      verifiedEvent = stripe.webhooks.constructEvent(rawBody, signature, secret);
    } catch {
      throw new AppError(
        400,
        'INVALID_SIGNATURE',
        'The Stripe webhook signature is missing or invalid.',
      );
    }

    if (!eventTypes.includes(verifiedEvent.type as SupportedEventType)) {
      return { received: true };
    }

    // Recurring seller subscriptions use the same signed webhook endpoint and
    // receipt collection as one-time checkout, with their own guarded records.
    if (
      verifiedEvent.type.startsWith('customer.subscription.') ||
      verifiedEvent.type.startsWith('invoice.payment_') ||
      (verifiedEvent.type.startsWith('checkout.session.') &&
        (verifiedEvent.data.object as { mode?: string }).mode === 'subscription')
    ) {
      const eventType = verifiedEvent.type as SupportedEventType;
      const dbSession = db.client.startSession();
      try {
        await dbSession.withTransaction(
          async () => {
            const receipts = db.collection<WebhookEventRecord>('webhook_events');
            const existing = await receipts.findOne(
              { provider: 'stripe', eventId: verifiedEvent.id },
              { session: dbSession },
            );
            if (existing !== null) return;
            const result = await applySellerSubscriptionEvent(
              db,
              verifiedEvent,
              {
                session: dbSession,
                ...(stripe.subscriptions === undefined
                  ? {}
                  : { stripe: { subscriptions: stripe.subscriptions } }),
                now,
              },
            );
            await receipts.insertOne(
              {
                provider: 'stripe',
                eventId: verifiedEvent.id,
                type: eventType,
                outcome: result.outcome as ReceiptOutcome,
                processedAt: now(),
                ...(result.reasonCode === undefined
                  ? {}
                  : { reasonCode: result.reasonCode }),
              },
              { session: dbSession },
            );
          },
          {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
            readPreference: 'primary',
          },
        );
      } catch (error) {
        if (isDuplicateEventIdError(error)) return { received: true };
        logWebhook(
          'error',
          'Stripe subscription webhook processing failed; Stripe may retry the event.',
          requestId,
          verifiedEvent.id,
          verifiedEvent.type,
        );
        if (error instanceof AppError) throw error;
        throw unavailable();
      } finally {
        await dbSession.endSession();
      }
      return { received: true };
    }

    const parsedEvent = supportedEventSchema.safeParse(verifiedEvent);
    if (!parsedEvent.success) {
      throw new AppError(
        400,
        'INVALID_INPUT',
        'The signed Stripe event has an invalid payload.',
      );
    }

    const event = parsedEvent.data;
    const stripeSession = event.data.object;
    const mongoSession = db.client.startSession();

    try {
      const outcome = await mongoSession.withTransaction(
        async () => {
          const receipts = db.collection<WebhookEventRecord>('webhook_events');
          const existingReceipt = await receipts.findOne(
            { provider: 'stripe', eventId: event.id },
            { session: mongoSession },
          );
          if (existingReceipt !== null) return 'duplicate' as const;

          const payment = await db
            .collection<StoredPayment>('payments')
            .findOne(
              { stripeSessionId: stripeSession.id },
              { session: mongoSession },
            );
          if (payment === null) throw unavailable('The Stripe session is not linked to a payment.');

          const order = await db
            .collection<OrderWithCartSnapshot>('orders')
            .findOne(
              { _id: payment.orderId, buyerId: payment.buyerId },
              { session: mongoSession },
            );
          if (order === null) throw unavailable('The Stripe payment is not linked to an order.');

          let reasonCode = getMismatchReason(payment, order, stripeSession);
          let receiptOutcome: ReceiptOutcome = 'ignored';

          if (reasonCode === undefined) {
            const isPaidEvent =
              event.type === 'checkout.session.completed' ||
              event.type === 'checkout.session.async_payment_succeeded';
            const isStillPending =
              payment.status === 'pending' && order.status === 'pending';

            if (!isStillPending) {
              reasonCode =
                isPaidEvent && (payment.status === 'failed' || payment.status === 'expired')
                  ? 'late_payment_terminal_attempt'
                  : 'already_terminal';
            } else if (
              event.type === 'checkout.session.completed' &&
              stripeSession.payment_status !== 'paid'
            ) {
              receiptOutcome = 'awaiting_async_payment';
            } else if (
              isPaidEvent &&
              (stripeSession.status !== 'complete' ||
                stripeSession.payment_status !== 'paid')
            ) {
              reasonCode = 'payment_status_mismatch';
            } else if (
              event.type === 'checkout.session.expired' &&
              stripeSession.status !== 'expired'
            ) {
              reasonCode = 'session_status_mismatch';
            } else if (
              event.type === 'checkout.session.async_payment_failed' &&
              (stripeSession.status !== 'complete' ||
                stripeSession.payment_status === 'paid')
            ) {
              reasonCode = 'payment_status_mismatch';
            } else if (isPaidEvent) {
              await assertApprovedDeliverables(db, order, mongoSession);
              receiptOutcome = 'fulfilled';
            } else if (event.type === 'checkout.session.async_payment_failed') {
              receiptOutcome = 'failed';
            } else {
              receiptOutcome = 'expired';
            }
          }

          const processedAt = now();
          await receipts.insertOne(
            {
              provider: 'stripe',
              eventId: event.id,
              type: event.type,
              outcome: receiptOutcome,
              processedAt,
              ...(reasonCode === undefined ? {} : { reasonCode }),
            },
            { session: mongoSession },
          );

          if (reasonCode !== undefined) {
            if (
              reasonCode === 'late_payment_terminal_attempt' ||
              reasonCode === 'amount_mismatch' ||
              reasonCode === 'currency_mismatch' ||
              reasonCode === 'buyer_mismatch' ||
              reasonCode === 'order_mismatch'
            ) {
              logWebhook(
                'warn',
                'Stripe event was ignored after reconciliation.',
                requestId,
                event.id,
                event.type,
                reasonCode,
              );
            }
            return receiptOutcome;
          }

          if (receiptOutcome === 'awaiting_async_payment') return receiptOutcome;

          const nextStatus: TerminalPaymentStatus =
            receiptOutcome === 'fulfilled'
              ? 'paid'
              : receiptOutcome === 'failed'
                ? 'failed'
                : 'expired';
          try {
            await applySessionTransition(
              db,
              payment,
              order,
              nextStatus,
              stripeSession,
              mongoSession,
              processedAt,
            );
          } catch (error) {
            if (error instanceof PaymentStateChangedError) {
              throw unavailable('Payment state changed during webhook processing.');
            }
            throw error;
          }

          return receiptOutcome;
        },
        {
          readConcern: { level: 'snapshot' },
          writeConcern: { w: 'majority' },
          readPreference: 'primary',
        },
      );

      if (outcome === 'duplicate') {
        return { received: true };
      }
      if (outcome === undefined) throw unavailable();
      return { received: true };
    } catch (error) {
      if (isDuplicateEventIdError(error)) return { received: true };
      logWebhook(
        'error',
        'Stripe webhook processing failed; Stripe may retry the event.',
        requestId,
        event.id,
        event.type,
      );
      if (error instanceof AppError) throw error;
      throw unavailable();
    } finally {
      await mongoSession.endSession();
    }
  }

  return { process };
}
