import type { ObjectId, Db } from 'mongodb';
import Stripe from 'stripe';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import type { StoredPayment } from '../checkout/checkout.repository.js';
import {
  applySessionTransition,
  assertApprovedDeliverables,
  checkoutSessionSchema,
  getMismatchReason,
  PaymentStateChangedError,
  unavailable,
  type OrderWithCartSnapshot,
  type TerminalPaymentStatus,
} from './payments.service.js';

export interface PaymentReconciliationDependencies {
  stripe?: Pick<Stripe, 'checkout'>;
  now?: () => Date;
}

export interface ReconcileOrderPaymentInput {
  sessionId?: string;
}

function logReconcile(
  level: 'warn' | 'error',
  message: string,
  fields: { orderId: string; reasonCode?: string },
): void {
  console[level](
    JSON.stringify({
      level,
      component: 'stripe-reconcile',
      message,
      orderId: fields.orderId,
      ...(fields.reasonCode === undefined ? {} : { reasonCode: fields.reasonCode }),
    }),
  );
}

/**
 * Server-side Stripe reconciliation for a buyer-owned order. The browser return
 * URL is only a hint: the stored session id is loaded from the payment record,
 * verified against Stripe, checked for order/buyer/amount/currency consistency,
 * and then applied through the same guarded, idempotent transition used by the
 * signed webhook. Safe to call repeatedly and concurrently with webhook delivery.
 */
export async function reconcileOrderPayment(
  db: Db,
  buyerId: ObjectId,
  orderId: ObjectId,
  input: ReconcileOrderPaymentInput = {},
  dependencies: PaymentReconciliationDependencies = {},
): Promise<void> {
  const orders = db.collection<OrderWithCartSnapshot>('orders');
  const payments = db.collection<StoredPayment>('payments');

  const order = await orders.findOne({ _id: orderId, buyerId });
  if (order === null) {
    throw new AppError(404, 'NOT_FOUND', 'The order was not found.');
  }
  const payment = await payments.findOne({ orderId, buyerId });
  if (payment === null) {
    if (order.status !== 'pending') return;
    throw new AppError(
      409,
      'INVALID_STATE',
      'This order has no Stripe checkout to reconcile.',
    );
  }
  if (order.status !== 'pending' || payment.status !== 'pending') return;

  const sessionId = payment.stripeSessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new AppError(
      409,
      'INVALID_STATE',
      'This order has no Stripe checkout session to reconcile.',
    );
  }
  if (input.sessionId !== undefined && input.sessionId !== sessionId) {
    throw new AppError(
      409,
      'INVALID_STATE',
      'The Stripe checkout session does not match this order.',
    );
  }

  const stripe =
    dependencies.stripe ??
    (env.stripeSecretKey === undefined
      ? undefined
      : new Stripe(env.stripeSecretKey));
  if (stripe === undefined) {
    throw new AppError(
      503,
      'PAYMENTS_NOT_CONFIGURED',
      'Payment verification is not configured.',
    );
  }

  let rawSession: unknown;
  try {
    rawSession = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (error) {
    logReconcile('error', 'Stripe Checkout Session verification failed.', {
      orderId: orderId.toHexString(),
      reasonCode: error instanceof Error ? error.name : 'UnknownError',
    });
    throw unavailable('Stripe could not verify this payment. Try again shortly.');
  }

  const parsedSession = checkoutSessionSchema.safeParse(rawSession);
  if (!parsedSession.success) {
    logReconcile('error', 'Stripe returned an invalid Checkout Session.', {
      orderId: orderId.toHexString(),
    });
    throw unavailable('Stripe returned an invalid Checkout Session.');
  }
  const stripeSession = parsedSession.data;
  if (stripeSession.id !== sessionId) {
    logReconcile('error', 'Stripe returned an unexpected Checkout Session.', {
      orderId: orderId.toHexString(),
    });
    throw unavailable('Stripe returned an invalid Checkout Session.');
  }

  const mismatch = getMismatchReason(payment, order, stripeSession);
  if (mismatch !== undefined) {
    logReconcile('warn', 'Stripe reconciliation found a session mismatch.', {
      orderId: orderId.toHexString(),
      reasonCode: mismatch,
    });
    throw new AppError(
      409,
      'INVALID_STATE',
      'The Stripe session details do not match this order.',
    );
  }

  let nextStatus: TerminalPaymentStatus | null = null;
  if (stripeSession.status === 'complete' && stripeSession.payment_status === 'paid') {
    nextStatus = 'paid';
  } else if (stripeSession.status === 'expired') {
    nextStatus = 'expired';
  }
  // Open sessions and completed sessions awaiting async payment stay pending.
  if (nextStatus === null) return;
  const terminalStatus: TerminalPaymentStatus = nextStatus;

  const processedAt = (dependencies.now ?? (() => new Date()))();
  const mongoSession = db.client.startSession();
  try {
    await mongoSession.withTransaction(
      async () => {
        const currentOrder = await orders.findOne(
          { _id: orderId, buyerId },
          { session: mongoSession },
        );
        const currentPayment = await payments.findOne(
          { _id: payment._id, orderId, buyerId },
          { session: mongoSession },
        );
        if (currentOrder === null || currentPayment === null) return;
        if (currentOrder.status !== 'pending' || currentPayment.status !== 'pending') return;
        if (terminalStatus === 'paid') {
          await assertApprovedDeliverables(db, currentOrder, mongoSession);
        }
        await applySessionTransition(
          db,
          currentPayment,
          currentOrder,
          terminalStatus,
          stripeSession,
          mongoSession,
          processedAt,
        );
      },
      {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        readPreference: 'primary',
      },
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof PaymentStateChangedError) {
      // A concurrent webhook or reconcile call settled the order first.
      const currentOrder = await orders.findOne({ _id: orderId, buyerId });
      const currentPayment = await payments.findOne({ orderId, buyerId });
      if (
        currentOrder !== null &&
        currentPayment !== null &&
        (currentOrder.status !== 'pending' || currentPayment.status !== 'pending')
      ) {
        return;
      }
      throw unavailable('Payment state changed during verification. Try again.');
    }
    logReconcile('error', 'Stripe reconciliation failed before completion.', {
      orderId: orderId.toHexString(),
    });
    throw unavailable('Payment could not be reconciled. Try again.');
  } finally {
    await mongoSession.endSession();
  }
}
