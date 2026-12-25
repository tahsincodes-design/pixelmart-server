import assert from 'node:assert/strict';
import test from 'node:test';
import express, { type RequestHandler } from 'express';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { ObjectId, type Db } from 'mongodb';
import Stripe from 'stripe';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import { createPaymentWebhookService } from '../payments/payments.service.js';
import {
  SELLER_PLANS,
  isActiveSellerSubscription,
  listingAssistantMultiplierForPlan,
  listingLimitForPlan,
} from './plans.js';
import { createSubscriptionsRouter } from './subscriptions.routes.js';
import {
  createSubscriptionsService,
  type SellerSubscriptionDocument,
  type SellerSubscriptionPlans,
  type SubscriptionsStripe,
} from './subscriptions.service.js';

const SELLER_A = new ObjectId('67a000000000000000000011');
const SELLER_B = new ObjectId('67a000000000000000000012');
const NOW = new Date('2026-12-21T00:00:00.000Z');
const PERIOD_START = new Date('2026-12-10T00:00:00.000Z');
const PERIOD_END = new Date('2027-01-10T00:00:00.000Z');
const EVENT_SECONDS = Math.floor(NOW.getTime() / 1000);
const SECRET = 'whsec_pixelmart_subscriptions_test';
const stripeSdk = new Stripe('sk_test_pixelmart');

const TEST_PLANS: SellerSubscriptionPlans = {
  pro: {
    monthlyListingLimit: 100,
    monthlyPriceMinor: 499,
    currency: 'USD',
    stripePriceId: 'price_pro_test',
    benefits: SELLER_PLANS.pro.benefits,
  },
  premium: {
    monthlyListingLimit: 500,
    monthlyPriceMinor: 1499,
    currency: 'USD',
    stripePriceId: 'price_premium_test',
    benefits: SELLER_PLANS.premium.benefits,
  },
};

interface StoredUser {
  _id: ObjectId;
  email: string;
  cart: {
    items: Array<{
      productId: ObjectId;
      cartItemId: ObjectId;
      addedAt: Date;
    }>;
  };
}

interface FakeDatabase {
  db: Db;
  subscriptions: SellerSubscriptionDocument[];
  receipts: Array<Record<string, unknown>>;
  billing: Array<Record<string, unknown>>;
  usage: Array<{ sellerId: ObjectId; month: string; count: number }>;
  user: StoredUser;
  touched: string[];
  userMutations: number;
}

function valueEquals(left: unknown, right: unknown): boolean {
  if (left instanceof ObjectId && right instanceof ObjectId) {
    return left.equals(right);
  }
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() === right.getTime();
  }
  return left === right;
}

function matches(documentRecord: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$or') {
      const clauses = condition as Array<Record<string, unknown>>;
      if (!clauses.some((clause) => matches(documentRecord, clause))) return false;
      continue;
    }
    const actual = documentRecord[key];
    if (
      condition !== null &&
      typeof condition === 'object' &&
      !(condition instanceof ObjectId) &&
      !(condition instanceof Date)
    ) {
      const operators = condition as Record<string, unknown>;
      const operatorKeys = Object.keys(operators).filter((name) => name.startsWith('$'));
      if (operatorKeys.length > 0) {
        for (const operator of operatorKeys) {
          const expected = operators[operator];
          if (operator === '$in' && !(expected as unknown[]).some((item) => valueEquals(actual, item))) return false;
          if (operator === '$nin' && (expected as unknown[]).some((item) => valueEquals(actual, item))) return false;
          if (operator === '$exists') {
            const exists = actual !== undefined;
            if (exists !== expected) return false;
          }
          if (operator === '$type') {
            if (expected === 'null' && actual !== null) return false;
            if (expected === 'string' && typeof actual !== 'string') return false;
          }
          if (operator === '$lte') {
            if (!(actual instanceof Date) || !(expected instanceof Date) || actual.getTime() > expected.getTime()) return false;
          }
          if (operator === '$lt') {
            if (!(actual instanceof Date) || !(expected instanceof Date) || actual.getTime() >= expected.getTime()) return false;
          }
          if (operator === '$gt') {
            if (!(actual instanceof Date) || !(expected instanceof Date) || actual.getTime() <= expected.getTime()) return false;
          }
          if (operator === '$gte') {
            if (!(actual instanceof Date) || !(expected instanceof Date) || actual.getTime() < expected.getTime()) return false;
          }
        }
        continue;
      }
    }
    if (!valueEquals(actual ?? null, condition ?? null)) return false;
  }
  return true;
}

function createFakeDatabase(): FakeDatabase {
  const subscriptions: SellerSubscriptionDocument[] = [];
  const receipts: Array<Record<string, unknown>> = [];
  const billing: Array<Record<string, unknown>> = [];
  const usage: Array<{ sellerId: ObjectId; month: string; count: number }> = [];
  const touched: string[] = [];
  let userMutations = 0;
  const user: StoredUser = {
    _id: SELLER_A,
    email: 'seller@example.test',
    cart: {
      items: [
        {
          productId: new ObjectId('67a000000000000000000099'),
          cartItemId: new ObjectId('67a000000000000000000098'),
          addedAt: new Date('2026-12-19T00:00:00.000Z'),
        },
      ],
    },
  };

  const applyUpdate = (
    target: Record<string, unknown>,
    update: Record<string, unknown>,
    isInsert: boolean,
  ) => {
    if (isInsert) Object.assign(target, update.$setOnInsert ?? {});
    for (const [key, value] of Object.entries((update.$set ?? {}) as Record<string, unknown>)) {
      target[key] = value;
    }
    for (const key of Object.keys((update.$unset ?? {}) as Record<string, unknown>)) {
      delete target[key];
    }
  };

  const collection = (name: string) => {
    touched.push(name);
    if (name === 'seller_subscriptions') {
      return {
        async findOne(
          filter: Record<string, unknown>,
          options?: { sort?: Record<string, number> },
        ) {
          let rows = subscriptions.filter((row) => matches(row as unknown as Record<string, unknown>, filter));
          if (options?.sort?.updatedAt === -1) {
            rows = [...rows].sort(
              (left, right) =>
                (right.updatedAt?.getTime() ?? 0) - (left.updatedAt?.getTime() ?? 0),
            );
          }
          return rows[0] ?? null;
        },
        async updateOne(
          filter: Record<string, unknown>,
          update: Record<string, unknown>,
          options?: { upsert?: boolean },
        ) {
          const existing = subscriptions.find((row) =>
            matches(row as unknown as Record<string, unknown>, filter),
          );
          if (existing === undefined) {
            if (options?.upsert !== true) {
              return { matchedCount: 0, modifiedCount: 0 };
            }
            const inserted: Record<string, unknown> = {
              _id: new ObjectId(),
              updatedAt: NOW,
            };
            for (const [key, value] of Object.entries(filter)) {
              if (!key.startsWith('$') && typeof value !== 'object' && value !== null) {
                inserted[key] = value;
              }
            }
            applyUpdate(inserted, update, true);
            subscriptions.push(inserted as unknown as SellerSubscriptionDocument);
            return { matchedCount: 1, modifiedCount: 1, upsertedId: inserted._id };
          }
          applyUpdate(existing as unknown as Record<string, unknown>, update, false);
          return { matchedCount: 1, modifiedCount: 1 };
        },
      };
    }
    if (name === 'seller_listing_usage') {
      return {
        async findOne(filter: Record<string, unknown>) {
          return (
            usage.find((row) =>
              matches(row as unknown as Record<string, unknown>, filter),
            ) ?? null
          );
        },
      };
    }
    if (name === 'seller_billing') {
      return {
        find(filter: Record<string, unknown>) {
          let rows = billing.filter((row) => matches(row, filter));
          const cursor = {
            sort() {
              rows = [...rows].sort(
                (left, right) =>
                  ((right.createdAt as Date | undefined)?.getTime() ?? 0) -
                  ((left.createdAt as Date | undefined)?.getTime() ?? 0),
              );
              return cursor;
            },
            limit(count: number) {
              rows = rows.slice(0, count);
              return cursor;
            },
            async toArray() {
              return rows;
            },
          };
          return cursor;
        },
        async updateOne(
          filter: Record<string, unknown>,
          update: Record<string, unknown>,
          options?: { upsert?: boolean },
        ) {
          const existing = billing.find((row) => matches(row, filter));
          if (existing === undefined) {
            if (options?.upsert !== true) {
              return { matchedCount: 0, modifiedCount: 0 };
            }
            const inserted: Record<string, unknown> = {};
            applyUpdate(inserted, update, true);
            billing.push(inserted);
            return { matchedCount: 1, modifiedCount: 1 };
          }
          applyUpdate(existing, update, false);
          return { matchedCount: 1, modifiedCount: 1 };
        },
      };
    }
    if (name === 'webhook_events') {
      return {
        async findOne(filter: Record<string, unknown>) {
          return receipts.find((row) => matches(row, filter)) ?? null;
        },
        async insertOne(receipt: Record<string, unknown>) {
          if (receipts.some((row) => row.provider === receipt.provider && row.eventId === receipt.eventId)) {
            throw { code: 11000, keyPattern: { provider: 1, eventId: 1 } };
          }
          receipts.push({ ...receipt });
          return { insertedId: new ObjectId() };
        },
      };
    }
    if (name === 'users') {
      return {
        async findOne() {
          return user;
        },
        async updateOne() {
          userMutations += 1;
          throw new Error('Seller subscription flow must not mutate buyer users or carts.');
        },
      };
    }
    throw new Error(`Unexpected collection: ${name}`);
  };

  const db = {
    collection,
    client: {
      startSession: () => ({
        withTransaction: async (callback: () => Promise<unknown>) => callback(),
        endSession: async () => undefined,
      }),
    },
  } as unknown as Db;

  return {
    db,
    subscriptions,
    receipts,
    billing,
    usage,
    user,
    touched,
    get userMutations() {
      return userMutations;
    },
  } as FakeDatabase;
}

interface StripeMockOptions {
  session?: Record<string, unknown> | null;
  subscription?: Record<string, unknown> | null;
  retrieveSessionError?: Error;
}

function createStripeMock(options: StripeMockOptions = {}) {
  const calls = {
    sessionsRetrieve: [] as string[],
    sessionsCreate: [] as Array<Record<string, unknown>>,
    subscriptionsRetrieve: [] as string[],
    subscriptionsUpdate: [] as string[],
  };
  const session = options.session ?? {
    object: 'checkout.session',
    id: 'cs_test_seller_a',
    mode: 'subscription',
    status: 'complete',
    payment_status: 'paid',
    subscription: 'sub_test_seller_a',
    customer: 'cus_seller_a',
    client_reference_id: SELLER_A.toHexString(),
    metadata: {
      kind: 'seller_subscription',
      sellerId: SELLER_A.toHexString(),
      plan: 'pro',
    },
  };
  const subscription = options.subscription ?? {
    id: 'sub_test_seller_a',
    object: 'subscription',
    status: 'active',
    customer: 'cus_seller_a',
    cancel_at_period_end: false,
    metadata: {
      kind: 'seller_subscription',
      sellerId: SELLER_A.toHexString(),
      plan: 'pro',
    },
    items: {
      data: [
        {
          current_period_start: Math.floor(PERIOD_START.getTime() / 1000),
          current_period_end: Math.floor(PERIOD_END.getTime() / 1000),
        },
      ],
    },
  };
  const stripe = {
    webhooks: stripeSdk.webhooks,
    checkout: {
      sessions: {
        async retrieve(id: string) {
          calls.sessionsRetrieve.push(id);
          if (options.retrieveSessionError !== undefined) throw options.retrieveSessionError;
          return session;
        },
        async create(params: Record<string, unknown>) {
          calls.sessionsCreate.push(params);
          return {
            id: 'cs_test_seller_a',
            url: 'https://checkout.stripe.test/session',
          };
        },
      },
    },
    subscriptions: {
      async retrieve(id: string) {
        calls.subscriptionsRetrieve.push(id);
        return subscription;
      },
      async update(id: string) {
        calls.subscriptionsUpdate.push(id);
        return { ...subscription, cancel_at_period_end: true };
      },
    },
  } as unknown as SubscriptionsStripe & Pick<Stripe, 'webhooks'>;
  return { stripe, calls };
}

function createService(
  database: FakeDatabase,
  stripe: SubscriptionsStripe | null,
) {
  return createSubscriptionsService(database.db, {
    stripe,
    now: () => NOW,
    plans: TEST_PLANS,
    successUrl: 'https://app.pixelmart.test/checkout/success',
    cancelUrl: 'https://app.pixelmart.test/checkout/cancel',
  });
}

function makeEvent(
  type: string,
  object: Record<string, unknown>,
  options: { id?: string; created?: number } = {},
) {
  return {
    id: options.id ?? 'evt_test_subscription_event',
    object: 'event',
    type,
    created: options.created ?? EVENT_SECONDS,
    livemode: false,
    pending_webhooks: 1,
    request: null,
    api_version: '2025-01-27.acacia',
    data: { object },
  };
}

function signedEvent(event: Record<string, unknown>) {
  const raw = Buffer.from(JSON.stringify(event));
  return {
    raw,
    signature: stripeSdk.webhooks.generateTestHeaderString({
      payload: raw.toString('utf8'),
      secret: SECRET,
    }),
  };
}

function checkoutSessionObject(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    object: 'checkout.session',
    id: 'cs_test_seller_a',
    mode: 'subscription',
    status: 'complete',
    payment_status: 'paid',
    subscription: 'sub_test_seller_a',
    customer: 'cus_seller_a',
    client_reference_id: SELLER_A.toHexString(),
    metadata: {
      kind: 'seller_subscription',
      sellerId: SELLER_A.toHexString(),
      plan: 'pro',
    },
    ...overrides,
  };
}

function stripeSubscriptionObject(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'sub_test_seller_a',
    object: 'subscription',
    status: 'active',
    customer: 'cus_seller_a',
    cancel_at_period_end: false,
    metadata: {
      kind: 'seller_subscription',
      sellerId: SELLER_A.toHexString(),
      plan: 'pro',
    },
    items: {
      data: [
        {
          current_period_start: Math.floor(PERIOD_START.getTime() / 1000),
          current_period_end: Math.floor(PERIOD_END.getTime() / 1000),
        },
      ],
    },
    ...overrides,
  };
}

function webhookService(
  database: FakeDatabase,
  stripe: SubscriptionsStripe & Pick<Stripe, 'webhooks'>,
) {
  return createPaymentWebhookService(database.db, {
    stripe,
    webhookSecret: SECRET,
    now: () => NOW,
  });
}

async function deliver(
  database: FakeDatabase,
  stripe: SubscriptionsStripe & Pick<Stripe, 'webhooks'>,
  event: Record<string, unknown>,
) {
  const { raw, signature } = signedEvent(event);
  return webhookService(database, stripe).process(raw, signature);
}

async function seedPending(
  database: FakeDatabase,
  sellerId = SELLER_A,
  plan: 'pro' | 'premium' = 'pro',
  sessionId = 'cs_test_seller_a',
): Promise<SellerSubscriptionDocument> {
  const document: SellerSubscriptionDocument = {
    _id: new ObjectId(),
    sellerId,
    plan,
    status: 'pending',
    stripeCheckoutSessionId: sessionId,
    cancelAtPeriodEnd: false,
    createdAt: NOW,
    updatedAt: NOW,
  };
  database.subscriptions.push(document);
  return document;
}

test('seller subscription checkout scopes a pending plan to the seller and leaves the buyer cart untouched', async () => {
  const database = createFakeDatabase();
  const cartBefore = {
    items: database.user.cart.items.map((item) => ({ ...item })),
  };
  const { stripe, calls } = createStripeMock();
  const service = createService(database, stripe);

  const result = await service.createCheckout(SELLER_A, 'pro');

  assert.equal(result.checkoutUrl, 'https://checkout.stripe.test/session');
  assert.equal(database.subscriptions.length, 1);
  const stored = database.subscriptions[0]!;
  assert.equal(stored.sellerId.equals(SELLER_A), true);
  assert.equal(stored.plan, 'pro');
  assert.equal(stored.status, 'pending');
  assert.equal(stored.stripeCheckoutSessionId, 'cs_test_seller_a');

  assert.equal(calls.sessionsCreate.length, 1);
  const params = calls.sessionsCreate[0]!;
  assert.equal(params.mode, 'subscription');
  assert.equal(params.client_reference_id, SELLER_A.toHexString());
  assert.deepEqual(params.line_items, [{ price: 'price_pro_test', quantity: 1 }]);
  assert.deepEqual(params.metadata, {
    kind: 'seller_subscription',
    sellerId: SELLER_A.toHexString(),
    plan: 'pro',
  });
  assert.deepEqual(params.subscription_data, {
    metadata: {
      kind: 'seller_subscription',
      sellerId: SELLER_A.toHexString(),
      plan: 'pro',
    },
  });
  assert.match(String(params.success_url), /session_id=\{CHECKOUT_SESSION_ID\}/);
  assert.match(String(params.success_url), /seller_subscription=1/);
  assert.match(String(params.cancel_url), /seller_subscription=1/);

  const overview = await service.getOverview(SELLER_A);
  assert.equal(overview.plan, 'free');
  assert.equal(overview.status, 'pending');
  assert.equal(overview.pendingPlan, 'pro');
  assert.equal(overview.usage.limit, 15);
  assert.equal(overview.plans.pro.monthlyListingLimit, 100);
  assert.deepEqual(overview.plans.pro.benefits, TEST_PLANS.pro.benefits);

  assert.deepEqual(database.user.cart, cartBefore);
  assert.equal(database.userMutations, 0);
  assert.equal(database.touched.includes('carts'), false);
});

test('pending checkout blocks repurchase and an unpaid return never activates the plan', async () => {
  const database = createFakeDatabase();
  const openSession = {
    object: 'checkout.session',
    id: 'cs_test_seller_a',
    mode: 'subscription',
    status: 'open',
    payment_status: 'unpaid',
    subscription: null,
    customer: 'cus_seller_a',
    client_reference_id: SELLER_A.toHexString(),
    metadata: {
      kind: 'seller_subscription',
      sellerId: SELLER_A.toHexString(),
      plan: 'pro',
    },
  };
  const { stripe, calls } = createStripeMock({ session: openSession });
  const service = createService(database, stripe);
  await seedPending(database);

  await assert.rejects(service.createCheckout(SELLER_A, 'premium'), {
    statusCode: 409,
    code: 'SUBSCRIPTION_EXISTS',
  });
  await assert.rejects(service.createCheckout(SELLER_A, 'pro'), {
    statusCode: 409,
    code: 'SUBSCRIPTION_EXISTS',
  });

  await assert.rejects(service.confirm(SELLER_A, 'cs_test_another_session'), {
    statusCode: 409,
    code: 'INVALID_STATE',
  });
  assert.equal(calls.sessionsRetrieve.length, 0);

  const overview = await service.confirm(SELLER_A, 'cs_test_seller_a');
  assert.equal(calls.sessionsRetrieve[0], 'cs_test_seller_a');
  assert.equal(overview.plan, 'free');
  assert.equal(overview.status, 'pending');
  assert.equal(database.subscriptions[0]?.status, 'pending');

  // Another seller is isolated and can start their own checkout.
  const otherStripe = createStripeMock({
    session: { ...openSession, id: 'cs_test_seller_b', client_reference_id: SELLER_B.toHexString(), metadata: { kind: 'seller_subscription', sellerId: SELLER_B.toHexString(), plan: 'premium' } },
  });
  const otherService = createService(database, otherStripe.stripe);
  await otherService.createCheckout(SELLER_B, 'premium');
  assert.equal(database.subscriptions.filter((row) => row.sellerId.equals(SELLER_B)).length, 1);
  assert.equal(database.subscriptions.find((row) => row.sellerId.equals(SELLER_B))?.plan, 'premium');
});

test('verified paid webhook activates the seller plan with item-level billing period, applies benefits, and is idempotent', async () => {
  const database = createFakeDatabase();
  await seedPending(database);
  const { stripe, calls } = createStripeMock({
    subscription: stripeSubscriptionObject(),
  });

  const checkoutEvent = makeEvent(
    'checkout.session.completed',
    checkoutSessionObject(),
  );
  await deliver(database, stripe, checkoutEvent);
  await deliver(database, stripe, checkoutEvent);

  assert.equal(database.receipts.length, 1);
  assert.equal(database.receipts[0]?.outcome, 'activated');
  assert.equal(calls.subscriptionsRetrieve.length, 1);

  const stored = database.subscriptions[0]!;
  assert.equal(stored.sellerId.equals(SELLER_A), true);
  assert.equal(stored.status, 'active');
  assert.equal(stored.plan, 'pro');
  assert.equal(stored.stripeSubscriptionId, 'sub_test_seller_a');
  assert.equal(stored.stripeCustomerId, 'cus_seller_a');
  assert.equal(stored.currentPeriodStart?.getTime(), PERIOD_START.getTime());
  assert.equal(stored.currentPeriodEnd?.getTime(), PERIOD_END.getTime());
  assert.equal(isActiveSellerSubscription(stored, NOW), true);

  // Replaying the same session with a different event id is idempotent.
  await deliver(
    database,
    stripe,
    makeEvent('checkout.session.completed', checkoutSessionObject(), {
      id: 'evt_test_subscription_replay',
    }),
  );
  assert.equal(database.subscriptions.length, 1);
  assert.equal(database.receipts.length, 2);
  assert.equal(database.receipts[1]?.outcome, 'ignored');
  assert.equal(database.receipts[1]?.reasonCode, 'already_active');
  assert.equal(calls.subscriptionsRetrieve.length, 1);

  // A fresh service instance (page refresh / new sign-in) reads persisted state
  // without needing another Stripe lookup.
  const freshService = createService(database, null);
  const overview = await freshService.getOverview(SELLER_A);
  assert.equal(overview.plan, 'pro');
  assert.equal(overview.status, 'active');
  assert.equal(overview.pendingPlan, null);
  assert.equal(overview.usage.limit, 100);
  assert.equal(overview.usage.remaining, 100);
  assert.equal(
    new Date(overview.currentPeriodEnd as Date).getTime(),
    PERIOD_END.getTime(),
  );
  assert.deepEqual(overview.plans.pro.benefits, TEST_PLANS.pro.benefits);

  // Benefits and limits resolve from the activated subscription record.
  assert.equal(listingLimitForPlan(stored.plan), 100);
  assert.equal(listingAssistantMultiplierForPlan(stored.plan), 2);
  assert.equal(listingLimitForPlan('free'), 15);
  assert.equal(listingAssistantMultiplierForPlan('premium'), 4);
  assert.equal(listingAssistantMultiplierForPlan(null), 1);

  // Active subscriptions cannot be repurchased.
  const blocked = createStripeMock();
  const blockedService = createService(database, blocked.stripe);
  await assert.rejects(blockedService.createCheckout(SELLER_A, 'pro'), {
    statusCode: 409,
    code: 'SUBSCRIPTION_EXISTS',
  });
  await assert.rejects(blockedService.createCheckout(SELLER_A, 'premium'), {
    statusCode: 409,
    code: 'SUBSCRIPTION_EXISTS',
  });
  assert.equal(blocked.calls.sessionsCreate.length, 0);
});

test('non-paid, failed, cancelled and expired events never activate a plan', async () => {
  const database = createFakeDatabase();
  await seedPending(database);
  const { stripe, calls } = createStripeMock();

  await deliver(
    database,
    stripe,
    makeEvent(
      'checkout.session.completed',
      checkoutSessionObject({ payment_status: 'unpaid' }),
      { id: 'evt_test_unpaid' },
    ),
  );
  assert.equal(database.subscriptions[0]?.status, 'pending');
  assert.equal(database.receipts[0]?.outcome, 'pending');
  assert.equal(calls.subscriptionsRetrieve.length, 0);

  // Subscription lifecycle events alone cannot verify checkout payment.
  await deliver(
    database,
    stripe,
    makeEvent(
      'customer.subscription.updated',
      stripeSubscriptionObject(),
      { id: 'evt_test_pending_update' },
    ),
  );
  assert.equal(database.subscriptions[0]?.status, 'pending');
  assert.equal(database.subscriptions[0]?.stripeSubscriptionId, 'sub_test_seller_a');
  assert.equal(database.receipts[1]?.outcome, 'pending');
  assert.equal(database.receipts[1]?.reasonCode, 'awaiting_checkout_verification');

  // A float/async checkout failure marks only the pending attempt as failed.
  const databaseTwo = createFakeDatabase();
  await seedPending(databaseTwo);
  await deliver(
    databaseTwo,
    stripe,
    makeEvent(
      'checkout.session.async_payment_failed',
      checkoutSessionObject({ status: 'complete', payment_status: 'unpaid' }),
      { id: 'evt_test_async_failed' },
    ),
  );
  assert.equal(databaseTwo.subscriptions[0]?.status, 'failed');
  assert.equal(databaseTwo.receipts[0]?.outcome, 'failed');
  const failedOverview = await createService(databaseTwo, null).getOverview(SELLER_A);
  assert.equal(failedOverview.plan, 'free');
  assert.equal(failedOverview.status, 'failed');
  assert.equal(failedOverview.usage.limit, 15);

  // Expired checkout attempts free the seller to start a fresh checkout.
  const databaseThree = createFakeDatabase();
  await seedPending(databaseThree);
  await deliver(
    databaseThree,
    stripe,
    makeEvent(
      'checkout.session.expired',
      checkoutSessionObject({ status: 'expired', payment_status: 'unpaid' }),
      { id: 'evt_test_expired' },
    ),
  );
  assert.equal(databaseThree.subscriptions[0]?.status, 'expired');
  const expiredOverview = await createService(databaseThree, null).getOverview(SELLER_A);
  assert.equal(expiredOverview.plan, 'free');
  assert.equal(expiredOverview.status, 'expired');
  assert.equal(expiredOverview.pendingPlan, 'pro');
  const fresh = createStripeMock();
  await createService(databaseThree, fresh.stripe).createCheckout(SELLER_A, 'pro');
  assert.equal(databaseThree.subscriptions[0]?.status, 'pending');
  assert.equal(databaseThree.subscriptions[0]?.stripeSubscriptionId, undefined);
});

test('active lifecycle statuses reconcile, failed billing downgrades entitlements, and stale events cannot resurrect cancelled plans', async () => {
  const database = createFakeDatabase();
  await seedPending(database);
  const { stripe } = createStripeMock({
    subscription: stripeSubscriptionObject(),
  });
  await deliver(
    database,
    stripe,
    makeEvent('checkout.session.completed', checkoutSessionObject(), {
      id: 'evt_test_activate',
    }),
  );
  assert.equal(database.subscriptions[0]?.status, 'active');

  // past_due / unpaid downgrade the plan until payment recovers.
  await deliver(
    database,
    stripe,
    makeEvent(
      'customer.subscription.updated',
      stripeSubscriptionObject({ status: 'past_due' }),
      { id: 'evt_test_past_due', created: EVENT_SECONDS + 10 },
    ),
  );
  assert.equal(database.subscriptions[0]?.status, 'failed');
  let overview = await createService(database, null).getOverview(SELLER_A);
  assert.equal(overview.plan, 'free');
  assert.equal(overview.status, 'failed');
  assert.equal(overview.usage.limit, 15);
  assert.equal(listingAssistantMultiplierForPlan(database.subscriptions[0]?.plan), 2);

  await deliver(
    database,
    stripe,
    makeEvent(
      'invoice.payment_succeeded',
      {
        object: 'invoice',
        id: 'in_test_recovered',
        subscription: 'sub_test_seller_a',
        amount_paid: 499,
        currency: 'usd',
      },
      { id: 'evt_test_invoice_paid', created: EVENT_SECONDS + 20 },
    ),
  );
  assert.equal(database.subscriptions[0]?.status, 'active');
  assert.equal(database.billing[0]?.stripeInvoiceId, 'in_test_recovered');
  assert.equal(database.billing[0]?.sellerId instanceof ObjectId, true);
  assert.equal((database.billing[0]?.sellerId as ObjectId).equals(SELLER_A), true);
  assert.equal(database.billing[0]?.status, 'paid');
  overview = await createService(database, null).getOverview(SELLER_A);
  assert.equal(overview.plan, 'pro');
  assert.equal(overview.status, 'active');

  // A newer deletion cancels the subscription.
  await deliver(
    database,
    stripe,
    makeEvent(
      'customer.subscription.deleted',
      stripeSubscriptionObject({ status: 'canceled' }),
      { id: 'evt_test_deleted', created: EVENT_SECONDS + 30 },
    ),
  );
  assert.equal(database.subscriptions[0]?.status, 'cancelled');
  overview = await createService(database, null).getOverview(SELLER_A);
  assert.equal(overview.plan, 'free');
  assert.equal(overview.status, 'cancelled');
  assert.equal(
    new Date(overview.currentPeriodEnd as Date).getTime(),
    PERIOD_END.getTime(),
  );

  // An older active update that arrives late is ignored.
  await deliver(
    database,
    stripe,
    makeEvent(
      'customer.subscription.updated',
      stripeSubscriptionObject({ status: 'active' }),
      { id: 'evt_test_stale', created: EVENT_SECONDS + 25 },
    ),
  );
  assert.equal(database.subscriptions[0]?.status, 'cancelled');
  assert.equal(database.receipts.at(-1)?.reasonCode, 'stale_event');

  // incomplete_expired and invoice failures map to expired/failed.
  const secondDatabase = createFakeDatabase();
  await seedPending(secondDatabase);
  await deliver(
    secondDatabase,
    stripe,
    makeEvent('checkout.session.completed', checkoutSessionObject(), {
      id: 'evt_test_activate_two',
    }),
  );
  await deliver(
    secondDatabase,
    stripe,
    makeEvent(
      'customer.subscription.updated',
      stripeSubscriptionObject({ status: 'incomplete_expired' }),
      { id: 'evt_test_incomplete_expired', created: EVENT_SECONDS + 10 },
    ),
  );
  assert.equal(secondDatabase.subscriptions[0]?.status, 'expired');
  const expiredOverview = await createService(secondDatabase, null).getOverview(SELLER_A);
  assert.equal(expiredOverview.status, 'expired');
  assert.equal(expiredOverview.plan, 'free');
});

test('subscription webhooks reject seller, plan and metadata mismatches without activating', async () => {
  // Retrieved Stripe subscription belongs to a different seller than the pending record.
  const database = createFakeDatabase();
  await seedPending(database);
  const mismatchedStripe = createStripeMock({
    subscription: stripeSubscriptionObject({
      metadata: {
        kind: 'seller_subscription',
        sellerId: SELLER_B.toHexString(),
        plan: 'pro',
      },
    }),
  });
  await deliver(
    database,
    mismatchedStripe.stripe,
    makeEvent('checkout.session.completed', checkoutSessionObject()),
  );
  assert.equal(database.subscriptions[0]?.status, 'pending');
  assert.equal(database.receipts[0]?.reasonCode, 'subscription_mismatch');
  assert.equal(mismatchedStripe.calls.subscriptionsRetrieve.length, 1);

  // Lifecycle event metadata naming another seller is ignored.
  const lifecycleStripe = createStripeMock();
  await deliver(
    database,
    lifecycleStripe.stripe,
    makeEvent(
      'customer.subscription.updated',
      stripeSubscriptionObject({
        metadata: {
          kind: 'seller_subscription',
          sellerId: SELLER_B.toHexString(),
          plan: 'pro',
        },
      }),
      { id: 'evt_test_wrong_seller', created: EVENT_SECONDS + 5 },
    ),
  );
  assert.equal(database.subscriptions[0]?.status, 'pending');
  assert.equal(database.receipts[1]?.reasonCode, 'subscription_not_found');

  // A checkout reference claiming another seller never matches pending state.
  const otherSession = createStripeMock();
  await deliver(
    database,
    otherSession.stripe,
    makeEvent(
      'checkout.session.completed',
      checkoutSessionObject({ client_reference_id: SELLER_B.toHexString() }),
      { id: 'evt_test_wrong_reference' },
    ),
  );
  assert.equal(database.subscriptions[0]?.status, 'pending');
  assert.equal(database.receipts[2]?.reasonCode, 'seller_mismatch');

  // A different session id cannot activate this seller's pending plan.
  await deliver(
    database,
    otherSession.stripe,
    makeEvent(
      'checkout.session.completed',
      checkoutSessionObject({ id: 'cs_test_other_session' }),
      { id: 'evt_test_wrong_session' },
    ),
  );
  assert.equal(database.subscriptions[0]?.status, 'pending');
  assert.equal(database.receipts[3]?.reasonCode, 'subscription_not_found');
});

test('confirm verifies the stored Stripe checkout session and subscription before activating', async () => {
  const database = createFakeDatabase();
  await seedPending(database);
  const { stripe, calls } = createStripeMock();

  const overview = await createService(database, stripe).confirm(
    SELLER_A,
    'cs_test_seller_a',
  );
  assert.deepEqual(calls.sessionsRetrieve, ['cs_test_seller_a']);
  assert.deepEqual(calls.subscriptionsRetrieve, ['sub_test_seller_a']);
  assert.equal(overview.plan, 'pro');
  assert.equal(overview.status, 'active');
  assert.equal(overview.usage.limit, 100);
  const stored = database.subscriptions[0]!;
  assert.equal(stored.status, 'active');
  assert.equal(stored.stripeSubscriptionId, 'sub_test_seller_a');
  assert.equal(stored.currentPeriodStart?.getTime(), PERIOD_START.getTime());
  assert.equal(stored.currentPeriodEnd?.getTime(), PERIOD_END.getTime());

  // Persistence after refresh/sign-in: a new service instance returns the active
  // plan from the database and does not need the browser redirect or Stripe.
  const freshStripe = createStripeMock();
  const freshOverview = await createService(database, freshStripe.stripe).getOverview(
    SELLER_A,
  );
  assert.equal(freshOverview.plan, 'pro');
  assert.equal(freshOverview.status, 'active');
  assert.equal(freshStripe.calls.sessionsRetrieve.length, 0);
  assert.equal(freshStripe.calls.subscriptionsRetrieve.length, 0);

  // A browser-supplied session hint must match the seller's stored checkout
  // session, and another seller's session cannot confirm this seller's plan.
  const databaseTwo = createFakeDatabase();
  await seedPending(databaseTwo);
  const { stripe: stripeTwo, calls: callsTwo } = createStripeMock();
  await assert.rejects(
    createService(databaseTwo, stripeTwo).confirm(SELLER_A, 'cs_test_other_session'),
    { statusCode: 409, code: 'INVALID_STATE' },
  );
  assert.equal(callsTwo.sessionsRetrieve.length, 0);
  assert.equal(databaseTwo.subscriptions[0]?.status, 'pending');
  // Seller B has no pending subscription, so another seller's session id is
  // ignored and no Stripe lookup is performed.
  const sellerBOverview = await createService(databaseTwo, stripeTwo).confirm(
    SELLER_B,
    'cs_test_seller_a',
  );
  assert.equal(sellerBOverview.plan, 'free');
  assert.equal(callsTwo.sessionsRetrieve.length, 0);
  assert.equal(databaseTwo.subscriptions[0]?.status, 'pending');

  // Stripe metadata mismatch blocks activation.
  const databaseThree = createFakeDatabase();
  await seedPending(databaseThree);
  const mismatched = createStripeMock({
    session: {
      object: 'checkout.session',
      id: 'cs_test_seller_a',
      mode: 'subscription',
      status: 'complete',
      payment_status: 'paid',
      subscription: 'sub_test_seller_a',
      customer: 'cus_seller_a',
      client_reference_id: SELLER_A.toHexString(),
      metadata: {
        kind: 'seller_subscription',
        sellerId: SELLER_B.toHexString(),
        plan: 'pro',
      },
    },
  });
  await assert.rejects(
    createService(databaseThree, mismatched.stripe).confirm(SELLER_A, 'cs_test_seller_a'),
    { statusCode: 409, code: 'INVALID_STATE' },
  );
  assert.equal(databaseThree.subscriptions[0]?.status, 'pending');

  // Stripe outage leaves the pending record untouched and returns 503.
  const databaseFour = createFakeDatabase();
  await seedPending(databaseFour);
  const outage = createStripeMock({
    retrieveSessionError: new Error('network down'),
  });
  await assert.rejects(
    createService(databaseFour, outage.stripe).confirm(SELLER_A, 'cs_test_seller_a'),
    { statusCode: 503, code: 'SERVICE_UNAVAILABLE' },
  );
  assert.equal(databaseFour.subscriptions[0]?.status, 'pending');
});

test('router binds subscription actions to the authenticated seller and validates checkout bodies', async () => {
  const database = createFakeDatabase();
  await seedPending(database);
  const { stripe, calls } = createStripeMock();
  void calls;
  const authenticate: RequestHandler = (req, _res, next) => {
    (req as unknown as { principal: Record<string, unknown> }).principal = {
      userId: SELLER_A.toHexString(),
      role: 'seller',
      sessionId: 'session_test',
      blocked: false,
    };
    next();
  };
  const app = express();
  app.use(requestContext);
  app.use(express.json());
  app.use(
    '/api/v1/seller/subscription',
    createSubscriptionsRouter(() => database.db, {
      stripe,
      now: () => NOW,
      plans: TEST_PLANS,
      successUrl: 'https://app.pixelmart.test/checkout/success',
      cancelUrl: 'https://app.pixelmart.test/checkout/cancel',
      authenticate,
      authorizeSeller: (_req, _res, next) => next(),
    }),
  );
  app.use(notFoundHandler);
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/v1/seller/subscription`;

  try {
    const me = await fetch(`${base}/me`);
    assert.equal(me.status, 200);
    assert.equal(me.headers.get('cache-control'), 'no-store');
    const mePayload = (await me.json()) as { data: Record<string, unknown> };
    assert.equal(mePayload.data.plan, 'free');
    assert.equal(mePayload.data.status, 'pending');

    const invalidBody = await fetch(`${base}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'pro', sellerId: SELLER_B.toHexString() }),
    });
    assert.equal(invalidBody.status, 400);

    const confirmMismatch = await fetch(`${base}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'cs_test_other_session' }),
    });
    assert.equal(confirmMismatch.status, 409);
    assert.equal(calls.sessionsRetrieve.length, 0);

    const confirm = await fetch(`${base}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'cs_test_seller_a' }),
    });
    assert.equal(confirm.status, 200);
    const confirmPayload = (await confirm.json()) as {
      data: { plan: string; status: string; usage: { limit: number } };
    };
    assert.equal(confirmPayload.data.plan, 'pro');
    assert.equal(confirmPayload.data.status, 'active');
    assert.equal(confirmPayload.data.usage.limit, 100);

    const repurchase = await fetch(`${base}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' }),
    });
    assert.equal(repurchase.status, 409);
    assert.equal(calls.sessionsCreate.length, 0);
    assert.equal(database.userMutations, 0);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
});
