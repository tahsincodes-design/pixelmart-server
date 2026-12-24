import assert from 'node:assert/strict';
import test from 'node:test';
import express, { type RequestHandler } from 'express';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { ObjectId, type Db, type Document } from 'mongodb';
import type Stripe from 'stripe';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import { verifyBuyer } from '../auth/middleware.js';
import type { PublicProductRow } from '../catalog/catalog.dto.js';
import { createCheckoutRouter } from './checkout.routes.js';
import type {
  StoredOrder,
  StoredPayment,
} from './checkout.repository.js';
import {
  createCheckoutService,
  type CheckoutService,
  type StripeCheckout,
} from './checkout.service.js';
import { checkoutBodySchema } from './checkout.validator.js';

const BUYER_ID = new ObjectId('67a000000000000000000001');
const PRODUCT_ID = new ObjectId('67a000000000000000000002');
const OTHER_PRODUCT_ID = new ObjectId('67a000000000000000000003');
const SELLER_ID = new ObjectId('67a000000000000000000004');
const KEY = 'checkout-idempotency-00001';

function publicProduct(
  id: ObjectId,
  priceMinor = 2450,
  currency = env.marketplaceCurrency,
): PublicProductRow {
  return {
    _id: id,
    title: 'Editorial UI Kit',
    slug: 'editorial-ui-kit',
    currentVersion: 3,
    description: 'Public description',
    priceMinor,
    currency,
    previewMedia: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    category: {
      _id: new ObjectId('67a000000000000000000010'),
      name: 'Design',
      slug: 'design',
    },
    seller: { _id: SELLER_ID, storeName: 'Pixel Studio' },
  };
}

function isSameId(left: unknown, right: ObjectId): boolean {
  return left instanceof ObjectId && left.equals(right);
}

function makeDb(options: {
  cart?: ObjectId[];
  products?: PublicProductRow[];
  owned?: ObjectId[];
  failSessionPersistence?: boolean;
} = {}): {
  db: Db;
  orders: StoredOrder[];
  payments: StoredPayment[];
  cleared: number;
} {
  const cartIds = options.cart ?? [PRODUCT_ID];
  const products = options.products ?? [publicProduct(PRODUCT_ID)];
  const owned = options.owned ?? [];
  const orders: StoredOrder[] = [];
  const payments: StoredPayment[] = [];
  const cartItems = cartIds.map((productId) => ({
    productId,
    cartItemId: new ObjectId(),
    quantity: 1 as const,
    addedAt: new Date('2026-01-01T00:00:00.000Z'),
  }));
  const state = { cleared: 0 };

  const db = {
    collection(name: string) {
      if (name === 'users') {
        return {
          findOne: async () => ({
            _id: BUYER_ID,
            cart: {
              items: cartItems,
            },
          }),
          updateOne: async () => {
            state.cleared += 1;
            return { matchedCount: 1 };
          },
        };
      }
      if (name === 'products') {
        return {
          aggregate(pipeline: Document[]) {
            const filter = pipeline[0]?.$match as
              | { _id?: { $in?: ObjectId[] } }
              | undefined;
            return {
              toArray: async () =>
                products.filter((product) =>
                  filter?._id?.$in?.some((id) => id.equals(product._id)),
                ),
            };
          },
        };
      }
      if (name === 'entitlements') {
        return {
          find(filter: { productId: { $in: ObjectId[] } }) {
            return {
              toArray: async () =>
                owned
                  .filter((id) => filter.productId.$in.some((query) => query.equals(id)))
                  .map((productId) => ({ productId })),
            };
          },
        };
      }
      if (name === 'orders') {
        return {
          async findOne(filter: Record<string, unknown>) {
            if (filter.status === 'pending') {
              return (
                orders.find(
                  (order) =>
                    isSameId(filter.buyerId, order.buyerId) &&
                    order.status === 'pending',
                ) ?? null
              );
            }
            return (
              orders.find(
                (order) =>
                  isSameId(filter.buyerId, order.buyerId) &&
                  order.checkoutIdempotencyKeyHash ===
                    filter.checkoutIdempotencyKeyHash,
              ) ?? null
            );
          },
          async insertOne(order: StoredOrder) {
            if (
              orders.some(
                (existing) =>
                  existing.status === 'pending' &&
                  existing.buyerId.equals(order.buyerId),
              )
            ) {
              throw Object.assign(new Error('duplicate key'), { code: 11000 });
            }
            orders.push(order);
            return { insertedId: order._id };
          },
          async updateOne(
            filter: Record<string, unknown>,
            update: { $set: Record<string, unknown> },
          ) {
            const order = orders.find(
              (candidate) =>
                isSameId(filter._id, candidate._id) &&
                candidate.status === filter.status,
            );
            if (order === undefined) return { matchedCount: 0 };
            Object.assign(order, update.$set);
            return { matchedCount: 1 };
          },
        };
      }
      if (name === 'payments') {
        return {
          async findOne(filter: Record<string, unknown>) {
            return (
              payments.find(
                (payment) =>
                  (filter.orderId === undefined ||
                    isSameId(filter.orderId, payment.orderId)) &&
                  (filter.buyerId === undefined ||
                    isSameId(filter.buyerId, payment.buyerId)) &&
                  (filter.checkoutIdempotencyKeyHash === undefined ||
                    payment.checkoutIdempotencyKeyHash ===
                      filter.checkoutIdempotencyKeyHash),
              ) ?? null
            );
          },
          async insertOne(payment: StoredPayment) {
            if (
              payments.some(
                (existing) =>
                  existing.buyerId.equals(payment.buyerId) &&
                  existing.checkoutIdempotencyKeyHash ===
                    payment.checkoutIdempotencyKeyHash,
              )
            ) {
              throw Object.assign(new Error('duplicate key'), { code: 11000 });
            }
            payments.push(payment);
            return { insertedId: payment._id };
          },
          async updateOne(
            filter: Record<string, unknown>,
            update: { $set: Record<string, unknown> },
          ) {
            if (
              options.failSessionPersistence === true &&
              'stripeSessionId' in update.$set
            ) {
              throw new Error('Database write failed');
            }
            const payment = payments.find(
              (candidate) =>
                isSameId(filter._id, candidate._id) &&
                isSameId(filter.orderId, candidate.orderId) &&
                candidate.status === filter.status,
            );
            if (payment === undefined) return { matchedCount: 0 };
            Object.assign(payment, update.$set);
            return { matchedCount: 1 };
          },
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;
  return { db, orders, payments, cleared: state.cleared };
}

function makeStripe(options: { failFirst?: boolean } = {}): {
  stripe: StripeCheckout;
  calls: Array<{
    params: Stripe.Checkout.SessionCreateParams;
    idempotencyKey: string | undefined;
  }>;
  state: { created: number; retrieved: number; expired: number };
} {
  const state = { created: 0, retrieved: 0, expired: 0 };
  const calls: Array<{
    params: Stripe.Checkout.SessionCreateParams;
    idempotencyKey: string | undefined;
  }> = [];
  let status: Stripe.Checkout.Session.Status = 'open';
  const sessions = {
    async create(
      params: Stripe.Checkout.SessionCreateParams,
      requestOptions?: Stripe.RequestOptions,
    ) {
      calls.push({
        params,
        idempotencyKey: requestOptions?.idempotencyKey,
      });
      state.created += 1;
      if (options.failFirst && state.created === 1) {
        throw new Error('Stripe unavailable');
      }
      status = 'open';
      return {
        id: `cs_test_${state.created}`,
        url: `https://checkout.stripe.com/c/pay/cs_test_${state.created}`,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        status,
      } as Stripe.Checkout.Session;
    },
    async retrieve() {
      state.retrieved += 1;
      return {
        id: 'cs_test_1',
        url: 'https://checkout.stripe.com/c/pay/cs_test_1',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        status,
      } as Stripe.Checkout.Session;
    },
    async expire() {
      state.expired += 1;
      status = 'expired';
      return {
        id: 'cs_test_1',
        url: null,
        expires_at: Math.floor(Date.now() / 1000),
        status,
      } as Stripe.Checkout.Session;
    },
  };
  return {
    stripe: { checkout: { sessions: sessions as never } } as unknown as StripeCheckout,
    calls,
    state,
  };
}

const principal = {
  userId: BUYER_ID.toHexString(),
  role: 'buyer' as const,
  sessionId: 'session',
  blocked: false,
};

const urls = {
  successUrl: 'http://localhost:3000/checkout/success',
  cancelUrl: 'http://localhost:3000/checkout/cancel',
};

test('checkout prices a database cart and persists pending immutable order/payment snapshots', async () => {
  const database = makeDb({
    products: [publicProduct(PRODUCT_ID, 3499)],
  });
  const stripe = makeStripe();
  const service = createCheckoutService(database.db, {
    stripe: stripe.stripe,
    ...urls,
  });

  const result = await service.create(
    principal,
    [{ productId: PRODUCT_ID.toHexString(), quantity: 1 }],
    KEY,
  );

  assert.equal(result.replayed, false);
  assert.equal(result.session.amountMinor, 3499);
  assert.equal(result.session.currency, env.marketplaceCurrency);
  assert.equal(result.session.status, 'pending');
  assert.equal(database.orders.length, 1);
  assert.equal(database.payments.length, 1);
  assert.equal(database.orders[0]?.status, 'pending');
  assert.equal(database.payments[0]?.status, 'pending');
  assert.equal(database.orders[0]?.items[0]?.sellerId, SELLER_ID.toHexString());
  assert.equal(database.orders[0]?.items[0]?.productVersion, 3);
  assert.equal(database.orders[0]?.items[0]?.unitPriceMinor, 3499);
  assert.equal(stripe.calls[0]?.params.mode, 'payment');
  assert.equal(
    stripe.calls[0]?.params.line_items?.[0]?.price_data?.unit_amount,
    3499,
  );
  assert.equal(stripe.calls[0]?.params.metadata?.buyerId, BUYER_ID.toHexString());
  assert.match(stripe.calls[0]?.params.success_url ?? '', /\{CHECKOUT_SESSION_ID\}/);
  assert.equal(database.cleared, 0);
});

test('direct Buy Now checkout uses only its requested product and keeps the cart snapshot empty', async () => {
  const database = makeDb({ cart: [OTHER_PRODUCT_ID], products: [publicProduct(PRODUCT_ID, 3499)] });
  const stripe = makeStripe();
  const service = createCheckoutService(database.db, { stripe: stripe.stripe, ...urls });
  const result = await service.create(principal, [{ productId: PRODUCT_ID.toHexString(), quantity: 1 }], KEY, 'direct');
  assert.equal(result.session.amountMinor, 3499);
  assert.equal(database.orders.length, 1);
  assert.equal(database.orders[0]?.items[0]?.productId, PRODUCT_ID.toHexString());
  assert.deepEqual(database.orders[0]?.cartSnapshot, []);
  assert.equal(database.cleared, 0);
});

test('an idempotent replay reuses one order and one Stripe session', async () => {
  const database = makeDb();
  const stripe = makeStripe();
  const service = createCheckoutService(database.db, {
    stripe: stripe.stripe,
    ...urls,
  });
  const items = [{ productId: PRODUCT_ID.toHexString(), quantity: 1 as const }];

  const first = await service.create(principal, items, KEY);
  const replay = await service.create(principal, items, KEY);

  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.equal(replay.session.orderId, first.session.orderId);
  assert.equal(database.orders.length, 1);
  assert.equal(database.payments.length, 1);
  assert.equal(stripe.state.created, 1);
  assert.equal(stripe.state.retrieved, 1);
});

test('a different checkout key expires the previous session before creating an order', async () => {
  const database = makeDb();
  const stripe = makeStripe();
  const service = createCheckoutService(database.db, {
    stripe: stripe.stripe,
    ...urls,
  });
  const items = [{ productId: PRODUCT_ID.toHexString(), quantity: 1 as const }];

  const first = await service.create(principal, items, KEY);
  const next = await service.create(
    principal,
    items,
    'checkout-idempotency-00002',
  );

  assert.notEqual(next.session.orderId, first.session.orderId);
  assert.equal(database.orders.length, 2);
  assert.equal(database.orders[0]?.status, 'expired');
  assert.equal(database.payments[0]?.status, 'expired');
  assert.equal(stripe.state.expired, 1);
});

test('empty, mismatched, unavailable, owned, and unsupported-currency carts are rejected', async (t) => {
  const stripe = makeStripe();
  const dependencies = { stripe: stripe.stripe, ...urls };
  const items = [{ productId: PRODUCT_ID.toHexString(), quantity: 1 as const }];
  const cases: Array<{
    name: string;
    options: Parameters<typeof makeDb>[0];
    requested?: typeof items;
    code: string;
    status?: number;
  }> = [
    { name: 'empty cart', options: { cart: [] }, requested: [], code: 'INVALID_STATE' },
    {
      name: 'request does not match cart',
      options: { cart: [OTHER_PRODUCT_ID] },
      code: 'CHECKOUT_CONFLICT',
    },
    {
      name: 'unavailable product',
      options: { products: [] },
      code: 'NOT_FOUND',
      status: 404,
    },
    {
      name: 'already owned product',
      options: { owned: [PRODUCT_ID] },
      code: 'ALREADY_OWNED',
    },
    {
      name: 'unsupported currency',
      options: { products: [publicProduct(PRODUCT_ID, 100, 'EUR')] },
      code: 'INVALID_STATE',
    },
    {
      name: 'total exceeds the documented integer bound',
      options: {
        cart: [PRODUCT_ID, OTHER_PRODUCT_ID],
        products: [
          publicProduct(PRODUCT_ID, 1_500_000_000),
          publicProduct(OTHER_PRODUCT_ID, 1_500_000_000),
        ],
      },
      requested: [
        { productId: PRODUCT_ID.toHexString(), quantity: 1 },
        { productId: OTHER_PRODUCT_ID.toHexString(), quantity: 1 },
      ],
      code: 'INVALID_STATE',
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const database = makeDb(scenario.options);
      const service = createCheckoutService(database.db, dependencies);
      await assert.rejects(
        service.create(principal, scenario.requested ?? items, KEY),
        (error: unknown) =>
          error instanceof Error &&
          'code' in error &&
          error.code === scenario.code &&
          (scenario.status === undefined ||
            ('statusCode' in error && error.statusCode === scenario.status)),
      );
      assert.equal(database.orders.length, 0);
      assert.equal(stripe.state.created, 0);
    });
  }
});

test('Stripe failure leaves the order/payment pending and a same-key retry succeeds', async () => {
  const database = makeDb();
  const stripe = makeStripe({ failFirst: true });
  const service = createCheckoutService(database.db, {
    stripe: stripe.stripe,
    ...urls,
  });
  const items = [{ productId: PRODUCT_ID.toHexString(), quantity: 1 as const }];

  await assert.rejects(service.create(principal, items, KEY), {
    code: 'SERVICE_UNAVAILABLE',
  });
  assert.equal(database.orders[0]?.status, 'pending');
  assert.equal(database.payments[0]?.status, 'pending');

  const retry = await service.create(principal, items, KEY);
  assert.equal(retry.replayed, true);
  assert.equal(retry.session.status, 'pending');
  assert.equal(stripe.state.created, 2);
});

test('session persistence failure expires Stripe session and returns no checkout URL', async () => {
  const database = makeDb({ failSessionPersistence: true });
  const stripe = makeStripe();
  const service = createCheckoutService(database.db, {
    stripe: stripe.stripe,
    ...urls,
  });

  await assert.rejects(
    service.create(
      principal,
      [{ productId: PRODUCT_ID.toHexString(), quantity: 1 }],
      KEY,
    ),
    { code: 'SERVICE_UNAVAILABLE' },
  );
  assert.equal(stripe.state.expired, 1);
  assert.equal(database.orders[0]?.status, 'expired');
  assert.equal(database.payments[0]?.status, 'expired');
});

test('checkout request rejects client-supplied prices and duplicate products', () => {
  assert.equal(
    checkoutBodySchema.safeParse({
      items: [{ productId: PRODUCT_ID.toHexString(), quantity: 1, priceMinor: 1 }],
    }).success,
    false,
  );
  assert.equal(
    checkoutBodySchema.safeParse({
      items: [
        { productId: PRODUCT_ID.toHexString(), quantity: 1 },
        { productId: PRODUCT_ID.toHexString(), quantity: 1 },
      ],
    }).success,
    false,
  );
});

interface HttpSurface {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startCheckoutSurface(
  service: CheckoutService,
): Promise<HttpSurface> {
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '1mb' }));
  const authenticate: RequestHandler = (req, _res, next) => {
    const role = req.get('x-test-role');
    if (role === 'buyer' || role === 'seller' || role === 'admin') {
      req.principal = {
        userId: BUYER_ID.toHexString(),
        role,
        sessionId: 'session',
        blocked: false,
      };
    }
    next();
  };
  app.use(
    '/api/v1/checkout',
    createCheckoutRouter(
      () => service,
      { authenticate, authorizeBuyer: verifyBuyer },
    ),
  );
  app.use(notFoundHandler);
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

test('checkout endpoint authenticates, restricts roles, rejects tampering, and replays idempotently', async () => {
  const session = {
    orderId: '67a000000000000000000020',
    orderNumber: 'PM-20260101-ABCDEF0123',
    status: 'pending' as const,
    amountMinor: 2450,
    currency: env.marketplaceCurrency,
    checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  let calls = 0;
  const service: CheckoutService = {
    create: async () => {
      calls += 1;
      return { session, replayed: calls > 1 };
    },
  };
  const surface = await startCheckoutSurface(service);

  try {
    const guest = await fetch(`${surface.baseUrl}/api/v1/checkout/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ productId: PRODUCT_ID.toHexString(), quantity: 1 }] }),
    });
    assert.equal(guest.status, 401);

    const admin = await fetch(`${surface.baseUrl}/api/v1/checkout/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-role': 'admin',
      },
      body: JSON.stringify({ items: [{ productId: PRODUCT_ID.toHexString(), quantity: 1 }] }),
    });
    assert.equal(admin.status, 403);

    const tampered = await fetch(`${surface.baseUrl}/api/v1/checkout/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-role': 'buyer',
      },
      body: JSON.stringify({
        items: [{ productId: PRODUCT_ID.toHexString(), quantity: 1 }],
        totalMinor: 1,
      }),
    });
    assert.equal(tampered.status, 400);
    assert.equal(calls, 0);

    const first = await fetch(`${surface.baseUrl}/api/v1/checkout/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-role': 'buyer',
        'idempotency-key': KEY,
      },
      body: JSON.stringify({ items: [{ productId: PRODUCT_ID.toHexString(), quantity: 1 }] }),
    });
    assert.equal(first.status, 201);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    const firstBody = await first.json() as { data: { status: string } };
    assert.equal(firstBody.data.status, 'pending');

    const replay = await fetch(`${surface.baseUrl}/api/v1/checkout/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-role': 'buyer',
        'idempotency-key': KEY,
      },
      body: JSON.stringify({ items: [{ productId: PRODUCT_ID.toHexString(), quantity: 1 }] }),
    });
    assert.equal(replay.status, 200);
    assert.equal(calls, 2);
  } finally {
    await surface.close();
  }
});
