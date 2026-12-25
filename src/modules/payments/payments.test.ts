import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express from 'express';
import { ObjectId, type Db, type Document } from 'mongodb';
import Stripe from 'stripe';
import { errorHandler } from '../../middleware/error-handler.js';
import { AppError } from '../../shared/errors.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import type {
  StoredOrder,
  StoredPayment,
} from '../checkout/checkout.repository.js';
import { createPaymentWebhookRouter } from './payments.routes.js';
import { createPaymentWebhookService } from './payments.service.js';
import { reconcileOrderPayment } from './payments.reconciliation.js';
import { getOrderStatus } from '../orders/orders.service.js';

const BUYER_ID = new ObjectId('67a000000000000000000001');
const SELLER_ID = new ObjectId('67a000000000000000000002');
const PRODUCT_ID = new ObjectId('67a000000000000000000003');
const ITEM_ID = new ObjectId('67a000000000000000000004');
const ORDER_ID = new ObjectId('67a000000000000000000005');
const PAYMENT_ID = new ObjectId('67a000000000000000000006');
const ADDED_AT = new Date('2026-12-20T12:00:00.000Z');
const PROCESSED_AT = new Date('2026-12-21T00:00:00.000Z');
const SECRET = 'whsec_pixelmart_webhook_test_secret';
const stripe = new Stripe('sk_test_pixelmart');

interface TestState {
  order: StoredOrder & { cartSnapshot: Array<{ productId: ObjectId; addedAt: Date }> };
  payment: StoredPayment;
  products: Document[];
  receipts: Document[];
  entitlements: Document[];
  cart: Array<{
    productId: ObjectId;
    cartItemId: ObjectId;
    addedAt: Date;
    quantity: 1;
  }>;
  failEntitlementInsert: boolean;
}

function cloneValue<T>(value: T): T {
  if (value instanceof ObjectId) return new ObjectId(value.toHexString()) as T;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  if (typeof value === 'object' && value !== null) {
    const clone: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      clone[key] = cloneValue(nested);
    }
    return clone as T;
  }
  return value;
}

function makeDatabase(options: {
  orderStatus?: StoredOrder['status'];
  paymentStatus?: StoredPayment['status'];
  cart?: TestState['cart'];
  failEntitlementInsert?: boolean;
} = {}): { db: Db; state: () => TestState } {
  const product = {
    _id: PRODUCT_ID,
    sellerId: SELLER_ID,
    status: 'approved',
    deliverable: {
      storageKey: `deliverables/${SELLER_ID.toHexString()}/${PRODUCT_ID.toHexString()}/sample.pdf`,
      originalFilename: 'sample.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 123,
    },
  };
  let state: TestState = {
    order: {
      _id: ORDER_ID,
      buyerId: BUYER_ID,
      orderNumber: 'PM-20261221-A1B2C3',
      status: options.orderStatus ?? 'pending',
      items: [
        {
          _id: ITEM_ID.toHexString(),
          productId: PRODUCT_ID.toHexString(),
          productSlug: 'sample-product',
          productVersion: 1,
          sellerId: SELLER_ID.toHexString(),
          sellerStoreName: 'Pixel Studio',
          categoryId: new ObjectId('67a000000000000000000007').toHexString(),
          categoryName: 'Design',
          categorySlug: 'design',
          title: 'Sample product',
          unitPriceMinor: 1200,
          currency: 'USD',
          quantity: 1,
          lineTotalMinor: 1200,
        },
      ],
      cartSnapshot: [{
        productId: PRODUCT_ID,
        cartItemId: new ObjectId('67a000000000000000000009'),
        addedAt: ADDED_AT,
      }],
      totalMinor: 1200,
      currency: 'USD',
      checkoutIdempotencyKeyHash: 'key-hash',
      checkoutPayloadHash: 'payload-hash',
      createdAt: ADDED_AT,
      updatedAt: ADDED_AT,
    },
    payment: {
      _id: PAYMENT_ID,
      provider: 'stripe',
      method: 'checkout',
      orderId: ORDER_ID,
      buyerId: BUYER_ID,
      amountMinor: 1200,
      currency: 'USD',
      status: options.paymentStatus ?? 'pending',
      checkoutIdempotencyKeyHash: 'key-hash',
      stripeSessionId: 'cs_test_pixelmart_session',
      createdAt: ADDED_AT,
      updatedAt: ADDED_AT,
    },
    products: [product],
    receipts: [],
    entitlements: [],
    cart:
      options.cart ??
      [
        {
          productId: PRODUCT_ID,
          cartItemId: new ObjectId('67a000000000000000000009'),
          addedAt: ADDED_AT,
          quantity: 1,
        },
        {
          productId: PRODUCT_ID,
          cartItemId: new ObjectId('67a000000000000000000010'),
          addedAt: ADDED_AT,
          quantity: 1,
        },
        {
          productId: new ObjectId('67a000000000000000000008'),
          cartItemId: new ObjectId('67a000000000000000000011'),
          addedAt: ADDED_AT,
          quantity: 1,
        },
      ],
    failEntitlementInsert: options.failEntitlementInsert ?? false,
  };
  let failEntitlementOnce = options.failEntitlementInsert ?? false;

  let transactionTail: Promise<void> = Promise.resolve();
  const db = {
    client: {
      startSession() {
        return {
          async withTransaction<T>(callback: () => Promise<T>): Promise<T> {
            const previous = transactionTail;
            let release: () => void = () => {};
            transactionTail = new Promise<void>((resolve) => {
              release = resolve;
            });
            await previous;
            const backup = cloneValue(state);
            try {
              return await callback();
            } catch (error) {
              state = backup;
              throw error;
            } finally {
              release();
            }
          },
          async endSession() {},
        };
      },
    },
    collection(name: string) {
      if (name === 'webhook_events') {
        return {
          async findOne(filter: Record<string, unknown>) {
            return (
              state.receipts.find(
                (record) =>
                  record.provider === filter.provider &&
                  record.eventId === filter.eventId,
              ) ?? null
            );
          },
          async insertOne(record: Document) {
            if (
              state.receipts.some(
                (existing) =>
                  existing.provider === record.provider &&
                  existing.eventId === record.eventId,
              )
            ) {
              throw Object.assign(new Error('duplicate key'), {
                code: 11000,
                keyPattern: { provider: 1, eventId: 1 },
              });
            }
            state.receipts.push(cloneValue(record));
            return { insertedId: record._id };
          },
        };
      }
      if (name === 'payments') {
        return {
          async findOne(filter: Record<string, unknown>) {
            if (
              filter.stripeSessionId !== undefined &&
              filter.stripeSessionId !== state.payment.stripeSessionId
            ) {
              return null;
            }
            if (
              filter.orderId instanceof ObjectId &&
              !filter.orderId.equals(state.payment.orderId)
            ) {
              return null;
            }
            if (
              filter.buyerId instanceof ObjectId &&
              !filter.buyerId.equals(state.payment.buyerId)
            ) {
              return null;
            }
            return state.payment;
          },
          async updateOne(
            filter: Record<string, unknown>,
            update: { $set: Record<string, unknown> },
          ) {
            if (
              filter._id instanceof ObjectId &&
              filter._id.equals(state.payment._id) &&
              filter.status === state.payment.status
            ) {
              Object.assign(state.payment, update.$set);
              return { matchedCount: 1, modifiedCount: 1 };
            }
            return { matchedCount: 0, modifiedCount: 0 };
          },
        };
      }
      if (name === 'orders') {
        return {
          async findOne(filter: Record<string, unknown>) {
            return filter._id instanceof ObjectId &&
              filter._id.equals(state.order._id) &&
              filter.buyerId instanceof ObjectId &&
              filter.buyerId.equals(state.order.buyerId)
              ? state.order
              : null;
          },
          async updateOne(
            filter: Record<string, unknown>,
            update: { $set: Record<string, unknown> },
          ) {
            if (
              filter._id instanceof ObjectId &&
              filter._id.equals(state.order._id) &&
              filter.status === state.order.status
            ) {
              Object.assign(state.order, update.$set);
              return { matchedCount: 1, modifiedCount: 1 };
            }
            return { matchedCount: 0, modifiedCount: 0 };
          },
        };
      }
      if (name === 'products') {
        return {
          async findOne(filter: Record<string, unknown>) {
            return state.products.find(
              (product) =>
                product._id instanceof ObjectId &&
                filter._id instanceof ObjectId &&
                product._id.equals(filter._id) &&
                product.sellerId instanceof ObjectId &&
                filter.sellerId instanceof ObjectId &&
                product.sellerId.equals(filter.sellerId),
            ) ?? null;
          },
        };
      }
      if (name === 'entitlements') {
        return {
          find(filter: Record<string, unknown>) {
            return {
              async toArray() {
                return state.entitlements.filter(
                  (entitlement) =>
                    entitlement.orderId instanceof ObjectId &&
                    filter.orderId instanceof ObjectId &&
                    entitlement.orderId.equals(filter.orderId) &&
                    entitlement.status === filter.status,
                );
              },
            };
          },
          async insertMany(records: Document[]) {
            if (failEntitlementOnce) {
              failEntitlementOnce = false;
              state.entitlements.push(cloneValue(records[0]!));
              throw new Error('injected entitlement write failure');
            }
            for (const record of records) {
              if (
                state.entitlements.some(
                  (existing) =>
                    existing.buyerId instanceof ObjectId &&
                    existing.productId instanceof ObjectId &&
                    record.buyerId instanceof ObjectId &&
                    record.productId instanceof ObjectId &&
                    existing.buyerId.equals(record.buyerId) &&
                    existing.productId.equals(record.productId),
                )
              ) {
                throw Object.assign(new Error('duplicate entitlement'), {
                  code: 11000,
                  keyPattern: { buyerId: 1, productId: 1 },
                });
              }
            }
            state.entitlements.push(...cloneValue(records));
            return { insertedCount: records.length };
          },
        };
      }
      if (name === 'users') {
        return {
          async updateOne(filter: Record<string, unknown>) {
            const cartFilter = filter['cart.items'] as
              | {
                  $elemMatch?: {
                    $or?: Array<{
                      productId: ObjectId;
                      cartItemId: ObjectId;
                      addedAt: Date;
                    }>;
                  };
                }
              | undefined;
            const matches = cartFilter?.$elemMatch?.$or ?? [];
            const includesSnapshot = state.cart.some((item) =>
              matches.some(
                (match) =>
                  item.productId.equals(match.productId) &&
                  item.cartItemId.equals(match.cartItemId) &&
                  item.addedAt.getTime() === match.addedAt.getTime(),
              ),
            );
            if (!includesSnapshot) return { matchedCount: 0, modifiedCount: 0 };
            state.cart = state.cart.filter(
              (item) =>
                !matches.some(
                  (match) =>
                    item.productId.equals(match.productId) &&
                    item.cartItemId.equals(match.cartItemId) &&
                    item.addedAt.getTime() === match.addedAt.getTime(),
                ),
            );
            return { matchedCount: 1, modifiedCount: 1 };
          },
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;

  return { db, state: () => state };
}

function makeEvent(
  type: string,
  overrides: Record<string, unknown> = {},
  eventId = 'evt_test_pixelmart_event',
): Record<string, unknown> {
  const session = {
    object: 'checkout.session',
    id: 'cs_test_pixelmart_session',
    status: 'complete',
    payment_status: 'paid',
    amount_total: 1200,
    currency: 'usd',
    client_reference_id: ORDER_ID.toHexString(),
    metadata: {
      orderId: ORDER_ID.toHexString(),
      buyerId: BUYER_ID.toHexString(),
    },
    payment_intent: 'pi_test_pixelmart_intent',
    ...overrides,
  };
  return {
    id: eventId,
    object: 'event',
    type,
    created: 1_798_000_000,
    livemode: false,
    pending_webhooks: 1,
    request: null,
    api_version: '2025-01-27.acacia',
    data: { object: session },
  };
}

function signedEvent(
  event: Record<string, unknown>,
  payload = JSON.stringify(event),
): { raw: Buffer; signature: string } {
  const raw = Buffer.from(payload);
  return {
    raw,
    signature: stripe.webhooks.generateTestHeaderString({
      payload: raw.toString('utf8'),
      secret: SECRET,
    }),
  };
}

function service(db: Db) {
  return createPaymentWebhookService(db, {
    stripe,
    webhookSecret: SECRET,
    now: () => new Date(PROCESSED_AT),
  });
}

test('rejects missing and invalid Stripe signatures without database mutation', async () => {
  const database = makeDatabase();
  const handler = service(database.db);
  const { raw, signature } = signedEvent(
    makeEvent('checkout.session.completed'),
  );

  await assert.rejects(handler.process(raw, undefined), {
    code: 'INVALID_SIGNATURE',
  });
  await assert.rejects(handler.process(raw, `${signature}invalid`), {
    code: 'INVALID_SIGNATURE',
  });
  assert.equal(database.state().receipts.length, 0);
  assert.equal(database.state().order.status, 'pending');
});

test('signed subscription Checkout and lifecycle webhooks update seller status idempotently', async () => {
  const receipts: Document[] = [];
  const billing: Array<Record<string, unknown>> = [];
  const sellerSubscription: Record<string, unknown> = { _id: new ObjectId(), sellerId: SELLER_ID, status: 'pending', stripeCheckoutSessionId: 'cs_test_pixelmart_session', plan: 'pro' };
  const db = {
    client: { startSession: () => ({ withTransaction: async (callback: () => Promise<unknown>) => callback(), endSession: async () => {} }) },
    collection(name: string) {
      if (name === 'webhook_events') return { findOne: async (filter: Record<string, unknown>) => receipts.find((receipt) => receipt.eventId === filter.eventId) ?? null, insertOne: async (receipt: Document) => { receipts.push(receipt); return { insertedId: new ObjectId() }; } };
      if (name === 'seller_subscriptions') return { findOne: async (filter: Record<string, unknown>) => filter.stripeSubscriptionId === sellerSubscription.stripeSubscriptionId || filter.sellerId instanceof ObjectId && filter.sellerId.equals(sellerSubscription.sellerId as ObjectId) ? sellerSubscription : null, updateOne: async (_filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => { Object.assign(sellerSubscription, update.$set); return { modifiedCount: 1 }; } };
      if (name === 'seller_billing') return { updateOne: async (filter: Record<string, unknown>, update: { $set: Record<string, unknown>; $setOnInsert: Record<string, unknown> }) => { let row = billing.find((record) => record.stripeInvoiceId === filter.stripeInvoiceId); if (!row) { row = {}; billing.push(row); Object.assign(row, update.$setOnInsert); } Object.assign(row, update.$set); return { modifiedCount: 1 }; } };
      throw new Error(`Unexpected subscription webhook collection: ${name}`);
    },
  } as unknown as Db;
  const subscriptionStripe = {
    webhooks: stripe.webhooks,
    subscriptions: {
      retrieve: async (id: string) => ({
        id,
        object: 'subscription',
        status: 'active',
        customer: 'cus_test_pixelmart',
        cancel_at_period_end: false,
        metadata: {
          kind: 'seller_subscription',
          sellerId: SELLER_ID.toHexString(),
          plan: 'pro',
        },
        items: {
          data: [
            {
              current_period_start: 1_798_000_000,
              current_period_end: 1_800_000_000,
            },
          ],
        },
      }),
    },
  } as unknown as Stripe;
  const handler = createPaymentWebhookService(db, {
    stripe: subscriptionStripe,
    webhookSecret: SECRET,
    now: () => new Date(PROCESSED_AT),
  });
  const checkout = signedEvent(makeEvent('checkout.session.completed', { mode: 'subscription', client_reference_id: SELLER_ID.toHexString(), subscription: 'sub_test_pixelmart', customer: 'cus_test_pixelmart', metadata: { kind: 'seller_subscription', sellerId: SELLER_ID.toHexString(), plan: 'pro' } }));
  await handler.process(checkout.raw, checkout.signature);
  await handler.process(checkout.raw, checkout.signature);
  assert.equal(receipts.length, 1);
  assert.equal(sellerSubscription.status, 'active');
  assert.equal((sellerSubscription.currentPeriodEnd as Date).getTime(), 1_800_000_000_000);
  assert.equal(sellerSubscription.stripeCheckoutSessionId, 'cs_test_pixelmart_session');
  const lifecycle = signedEvent(makeEvent('customer.subscription.updated', { object: 'subscription', id: 'sub_test_pixelmart', customer: 'cus_test_pixelmart', status: 'active', cancel_at_period_end: true, current_period_start: 1_798_000_000, current_period_end: 1_800_000_000, metadata: { sellerId: SELLER_ID.toHexString(), plan: 'pro' } }, 'evt_test_pixelmart_subscription_update'));
  await handler.process(lifecycle.raw, lifecycle.signature);
  assert.equal(sellerSubscription.cancelAtPeriodEnd, true);
  assert.equal((sellerSubscription.currentPeriodEnd as Date).getTime(), 1_800_000_000_000);
  const invoice = signedEvent(makeEvent('invoice.payment_failed', { object: 'invoice', id: 'in_test_pixelmart', subscription: 'sub_test_pixelmart', amount_due: 1200, currency: 'usd' }, 'evt_test_pixelmart_invoice_failed'));
  await handler.process(invoice.raw, invoice.signature);
  assert.equal(sellerSubscription.status, 'failed');
  assert.equal(billing[0]?.status, 'failed');
});

test('verifies the exact raw body on the unauthenticated webhook route', async () => {
  const database = makeDatabase();
  const app = express();
  app.use(requestContext);
  app.use(
    '/api/v1/payments',
    createPaymentWebhookRouter({
      getDatabase: () => database.db,
      stripe,
      webhookSecret: SECRET,
    }),
  );
  app.use(express.json());
  app.use(notFoundHandler);
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');

  try {
    const event = makeEvent('checkout.session.completed');
    const exactPayload = JSON.stringify(event, null, 2);
    const { signature } = signedEvent(event, exactPayload);
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/v1/payments/webhook`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signature,
        },
        body: exactPayload,
      },
    );

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(database.state().order.status, 'paid');
    assert.equal(database.state().entitlements.length, 1);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
});

test('fulfills verified paid sessions and snapshots payment references', async () => {
  const database = makeDatabase();
  const { raw, signature } = signedEvent(
    makeEvent('checkout.session.completed'),
  );

  await service(database.db).process(raw, signature);

  const state = database.state();
  assert.equal(state.order.status, 'paid');
  assert.equal(state.payment.status, 'paid');
  assert.equal(state.payment.stripePaymentIntentId, 'pi_test_pixelmart_intent');
  assert.equal(state.order.paidAt?.getTime(), PROCESSED_AT.getTime());
  assert.equal(state.entitlements.length, 1);
  assert.equal(state.entitlements[0]?.status, 'active');
  assert.equal(state.entitlements[0]?.grantedAt?.getTime(), PROCESSED_AT.getTime());
  assert.equal(state.receipts[0]?.outcome, 'fulfilled');
  const status = await getOrderStatus(database.db, BUYER_ID, ORDER_ID);
  assert.equal(status.fulfilled, true);
  assert.equal(status.paymentStatus, 'paid');
});

test('duplicate and concurrent event deliveries create one receipt and entitlement', async () => {
  const database = makeDatabase();
  const handler = service(database.db);
  const { raw, signature } = signedEvent(
    makeEvent('checkout.session.completed'),
  );

  await Promise.all([
    handler.process(raw, signature),
    handler.process(raw, signature),
  ]);
  await handler.process(raw, signature);

  assert.equal(database.state().receipts.length, 1);
  assert.equal(database.state().entitlements.length, 1);
  assert.equal(database.state().order.status, 'paid');
});

test('a different success event for an already-paid order cannot duplicate its entitlement', async () => {
  const database = makeDatabase();
  const handler = service(database.db);
  const completed = signedEvent(
    makeEvent('checkout.session.completed'),
  );
  await handler.process(completed.raw, completed.signature);

  const laterSuccess = signedEvent(
    makeEvent(
      'checkout.session.async_payment_succeeded',
      {},
      'evt_test_pixelmart_late_success',
    ),
  );
  await handler.process(laterSuccess.raw, laterSuccess.signature);

  assert.equal(database.state().receipts.length, 2);
  assert.equal(database.state().entitlements.length, 1);
  assert.equal(database.state().receipts[1]?.reasonCode, 'already_terminal');
});

test('failed and expired sessions become terminal without granting entitlements', async (t) => {
  const scenarios = [
    {
      name: 'async payment failure',
      type: 'checkout.session.async_payment_failed',
      overrides: { payment_status: 'unpaid' },
      expected: 'failed',
    },
    {
      name: 'expired session',
      type: 'checkout.session.expired',
      overrides: { status: 'expired', payment_status: 'unpaid' },
      expected: 'expired',
    },
  ] as const;

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const database = makeDatabase();
      const { raw, signature } = signedEvent(
        makeEvent(scenario.type, scenario.overrides),
      );
      await service(database.db).process(raw, signature);

      assert.equal(database.state().order.status, scenario.expected);
      assert.equal(database.state().payment.status, scenario.expected);
      assert.equal(database.state().entitlements.length, 0);
      assert.equal(database.state().receipts[0]?.outcome, scenario.expected);
    });
  }
});

test('delayed payment completion waits for a verified async success', async () => {
  const database = makeDatabase();
  const handler = service(database.db);
  const completed = signedEvent(
    makeEvent('checkout.session.completed', { payment_status: 'unpaid' }),
  );
  await handler.process(completed.raw, completed.signature);
  assert.equal(database.state().order.status, 'pending');
  assert.equal(database.state().entitlements.length, 0);
  assert.equal(database.state().receipts[0]?.outcome, 'awaiting_async_payment');

  const succeeded = signedEvent(
    makeEvent(
      'checkout.session.async_payment_succeeded',
      { payment_status: 'paid' },
      'evt_test_pixelmart_async_success',
    ),
  );
  await handler.process(succeeded.raw, succeeded.signature);
  assert.equal(database.state().order.status, 'paid');
  assert.equal(database.state().entitlements.length, 1);
});

test('reconciliation mismatches are recorded as ignored without state changes', async (t) => {
  const scenarios = [
    {
      name: 'incorrect order reference',
      overrides: { client_reference_id: '67a000000000000000000009' },
      reason: 'order_mismatch',
    },
    {
      name: 'incorrect buyer',
      overrides: {
        metadata: {
          orderId: ORDER_ID.toHexString(),
          buyerId: '67a000000000000000000009',
        },
      },
      reason: 'buyer_mismatch',
    },
    { name: 'incorrect amount', overrides: { amount_total: 1201 }, reason: 'amount_mismatch' },
    { name: 'incorrect currency', overrides: { currency: 'eur' }, reason: 'currency_mismatch' },
  ] as const;

  for (const [index, scenario] of scenarios.entries()) {
    await t.test(scenario.name, async () => {
      const database = makeDatabase();
      const { raw, signature } = signedEvent(
        makeEvent(
          'checkout.session.completed',
          scenario.overrides,
          `evt_test_pixelmart_mismatch_${index}`,
        ),
      );
      await service(database.db).process(raw, signature);

      assert.equal(database.state().order.status, 'pending');
      assert.equal(database.state().payment.status, 'pending');
      assert.equal(database.state().entitlements.length, 0);
      assert.equal(database.state().receipts[0]?.outcome, 'ignored');
      assert.equal(database.state().receipts[0]?.reasonCode, scenario.reason);
    });
  }
});

test('unmatched Stripe session is retryable and never creates an order or receipt', async () => {
  const database = makeDatabase();
  const { raw, signature } = signedEvent(
    makeEvent('checkout.session.completed', {
      id: 'cs_test_not_in_database',
    }),
  );
  await assert.rejects(service(database.db).process(raw, signature), {
    code: 'SERVICE_UNAVAILABLE',
  });
  assert.equal(database.state().receipts.length, 0);
  assert.equal(database.state().order.status, 'pending');
});

test('a late paid event cannot revive a failed order or grant entitlements', async () => {
  const database = makeDatabase({
    orderStatus: 'expired',
    paymentStatus: 'expired',
  });
  const { raw, signature } = signedEvent(
    makeEvent('checkout.session.async_payment_succeeded'),
  );
  await service(database.db).process(raw, signature);

  assert.equal(database.state().order.status, 'expired');
  assert.equal(database.state().payment.status, 'expired');
  assert.equal(database.state().entitlements.length, 0);
  assert.equal(
    database.state().receipts[0]?.reasonCode,
    'late_payment_terminal_attempt',
  );
});

test('partial fulfillment failure rolls back payment, event and entitlement writes for retry', async () => {
  const database = makeDatabase({ failEntitlementInsert: true });
  const handler = service(database.db);
  const { raw, signature } = signedEvent(
    makeEvent('checkout.session.completed'),
  );

  await assert.rejects(handler.process(raw, signature), {
    code: 'SERVICE_UNAVAILABLE',
  });
  assert.equal(database.state().order.status, 'pending');
  assert.equal(database.state().payment.status, 'pending');
  assert.equal(database.state().receipts.length, 0);
  assert.equal(database.state().entitlements.length, 0);

  await handler.process(raw, signature);
  assert.equal(database.state().order.status, 'paid');
  assert.equal(database.state().payment.status, 'paid');
  assert.equal(database.state().receipts.length, 1);
  assert.equal(database.state().entitlements.length, 1);
});

test('cart cleanup removes only purchased entries with the original addedAt value', async () => {
  const database = makeDatabase();
  const { raw, signature } = signedEvent(
    makeEvent('checkout.session.completed'),
  );
  await service(database.db).process(raw, signature);

  const remaining = database.state().cart;
  assert.equal(remaining.length, 2);
  assert.equal(
    remaining.some(
      (item) =>
        item.productId.equals(PRODUCT_ID) &&
          item.cartItemId.toHexString() === '67a000000000000000000009',
    ),
    false,
  );
  assert.equal(
    remaining.some(
      (item) =>
        item.productId.equals(PRODUCT_ID) &&
          item.cartItemId.toHexString() === '67a000000000000000000010',
    ),
    true,
  );
  assert.equal(
    remaining.some((item) => item.productId.toHexString() === '67a000000000000000000008'),
    true,
  );
});

test('unpaid signed completion never captures payment even if a later status field is supplied', async () => {
  const database = makeDatabase();
  const { raw, signature } = signedEvent(
    makeEvent('checkout.session.completed', { payment_status: 'unpaid' }),
  );
  await service(database.db).process(raw, signature);
  assert.equal(database.state().payment.status, 'pending');
  assert.equal(database.state().order.status, 'pending');
  assert.equal(database.state().entitlements.length, 0);
});

function sessionPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const event = makeEvent('checkout.session.completed');
  const base = (event.data as { object: Record<string, unknown> }).object;
  return { ...base, ...overrides };
}

function reconciliationStripe(
  outcome:
    | { session: Record<string, unknown> }
    | { error: Error },
  onRetrieve?: (sessionId: string) => void,
): Pick<Stripe, 'checkout'> {
  return {
    checkout: {
      sessions: {
        retrieve: async (sessionId: string) => {
          onRetrieve?.(sessionId);
          if ('error' in outcome) throw outcome.error;
          return outcome.session;
        },
      },
    },
  } as unknown as Pick<Stripe, 'checkout'>;
}

test('reconcile fulfills a paid Stripe session without webhook delivery and is idempotent', async () => {
  const database = makeDatabase();
  const retrieved: string[] = [];
  const stripeStub = reconciliationStripe(
    { session: sessionPayload() },
    (sessionId) => retrieved.push(sessionId),
  );

  await reconcileOrderPayment(
    database.db,
    BUYER_ID,
    ORDER_ID,
    { sessionId: 'cs_test_pixelmart_session' },
    { stripe: stripeStub, now: () => new Date(PROCESSED_AT) },
  );

  const state = database.state();
  assert.deepEqual(retrieved, ['cs_test_pixelmart_session']);
  assert.equal(state.order.status, 'paid');
  assert.equal(state.payment.status, 'paid');
  assert.equal(state.payment.stripePaymentIntentId, 'pi_test_pixelmart_intent');
  assert.equal(state.order.paidAt?.getTime(), PROCESSED_AT.getTime());
  assert.equal(state.entitlements.length, 1);
  assert.equal(state.cart.length, 2);
  const status = await getOrderStatus(database.db, BUYER_ID, ORDER_ID);
  assert.equal(status.fulfilled, true);

  // A repeat call (e.g. polling retry or webhook arriving later) does not
  // retrieve Stripe again or grant a second entitlement.
  await reconcileOrderPayment(
    database.db,
    BUYER_ID,
    ORDER_ID,
    { sessionId: 'cs_test_pixelmart_session' },
    { stripe: stripeStub, now: () => new Date(PROCESSED_AT) },
  );
  assert.deepEqual(retrieved, ['cs_test_pixelmart_session']);

  const { raw, signature } = signedEvent(makeEvent('checkout.session.completed'));
  await service(database.db).process(raw, signature);
  assert.equal(database.state().entitlements.length, 1);
  assert.equal(database.state().order.status, 'paid');
});

test('concurrent reconcile and webhook delivery grant exactly one entitlement', async () => {
  const database = makeDatabase();
  const stripeStub = reconciliationStripe({ session: sessionPayload() });
  const { raw, signature } = signedEvent(makeEvent('checkout.session.completed'));

  await Promise.all([
    reconcileOrderPayment(
      database.db,
      BUYER_ID,
      ORDER_ID,
      {},
      { stripe: stripeStub, now: () => new Date(PROCESSED_AT) },
    ),
    service(database.db).process(raw, signature),
    reconcileOrderPayment(
      database.db,
      BUYER_ID,
      ORDER_ID,
      {},
      { stripe: stripeStub, now: () => new Date(PROCESSED_AT) },
    ),
  ]);

  assert.equal(database.state().order.status, 'paid');
  assert.equal(database.state().payment.status, 'paid');
  assert.equal(database.state().entitlements.length, 1);
});

test('reconcile rejects a mismatched browser session id before contacting Stripe', async () => {
  const database = makeDatabase();
  let called = false;
  const stripeStub = reconciliationStripe(
    { session: sessionPayload() },
    () => { called = true; },
  );

  await assert.rejects(
    () =>
      reconcileOrderPayment(
        database.db,
        BUYER_ID,
        ORDER_ID,
        { sessionId: 'cs_test_different_session' },
        { stripe: stripeStub },
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'INVALID_STATE',
  );
  assert.equal(called, false);
  assert.equal(database.state().order.status, 'pending');
});

test('reconcile refuses sessions whose order, buyer, amount or currency do not match', async (t) => {
  const scenarios = [
    { name: 'order', overrides: { client_reference_id: '67a000000000000000000009' } },
    {
      name: 'buyer',
      overrides: {
        metadata: {
          orderId: ORDER_ID.toHexString(),
          buyerId: '67a000000000000000000009',
        },
      },
    },
    { name: 'amount', overrides: { amount_total: 1201 } },
    { name: 'currency', overrides: { currency: 'eur' } },
  ] as const;

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const database = makeDatabase();
      await assert.rejects(
        () =>
          reconcileOrderPayment(
            database.db,
            BUYER_ID,
            ORDER_ID,
            {},
            { stripe: reconciliationStripe({ session: sessionPayload(scenario.overrides) }) },
          ),
        (error: unknown) =>
          error instanceof AppError && error.statusCode === 409 && error.code === 'INVALID_STATE',
      );
      assert.equal(database.state().order.status, 'pending');
      assert.equal(database.state().payment.status, 'pending');
      assert.equal(database.state().entitlements.length, 0);
    });
  }
});

test('reconcile leaves open or async-pending sessions pending and expires expired ones', async () => {
  const openDatabase = makeDatabase();
  await reconcileOrderPayment(
    openDatabase.db,
    BUYER_ID,
    ORDER_ID,
    {},
    {
      stripe: reconciliationStripe({
        session: sessionPayload({ status: 'open', payment_status: 'unpaid' }),
      }),
    },
  );
  assert.equal(openDatabase.state().order.status, 'pending');
  assert.equal(openDatabase.state().payment.status, 'pending');

  const asyncDatabase = makeDatabase();
  await reconcileOrderPayment(
    asyncDatabase.db,
    BUYER_ID,
    ORDER_ID,
    {},
    {
      stripe: reconciliationStripe({
        session: sessionPayload({ status: 'complete', payment_status: 'unpaid' }),
      }),
    },
  );
  assert.equal(asyncDatabase.state().order.status, 'pending');

  const expiredDatabase = makeDatabase();
  await reconcileOrderPayment(
    expiredDatabase.db,
    BUYER_ID,
    ORDER_ID,
    {},
    {
      stripe: reconciliationStripe({
        session: sessionPayload({ status: 'expired', payment_status: 'unpaid' }),
      }),
      now: () => new Date(PROCESSED_AT),
    },
  );
  assert.equal(expiredDatabase.state().order.status, 'expired');
  assert.equal(expiredDatabase.state().payment.status, 'expired');
  assert.equal(expiredDatabase.state().entitlements.length, 0);
});

test('reconcile scopes lookup to the buyer and maps Stripe outages safely', async () => {
  const database = makeDatabase();
  await assert.rejects(
    () =>
      reconcileOrderPayment(
        database.db,
        new ObjectId('67a000000000000000000009'),
        ORDER_ID,
        {},
        { stripe: reconciliationStripe({ session: sessionPayload() }) },
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 404 && error.code === 'NOT_FOUND',
  );

  await assert.rejects(
    () =>
      reconcileOrderPayment(
        database.db,
        BUYER_ID,
        ORDER_ID,
        {},
        { stripe: reconciliationStripe({ error: new Error('network down') }) },
      ),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 503 &&
      error.code === 'SERVICE_UNAVAILABLE',
  );
  assert.equal(database.state().order.status, 'pending');
});
