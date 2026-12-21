import assert from 'node:assert/strict';
import test from 'node:test';
import express, { type RequestHandler } from 'express';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { ObjectId, type Db } from 'mongodb';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import { AppError } from '../../shared/errors.js';
import { verifyBuyer } from '../auth/middleware.js';
import type { StoredOrder, StoredPayment } from '../checkout/checkout.repository.js';
import { createOrdersRouter } from './orders.routes.js';
import type { OrdersRouterDependencies } from './orders.routes.js';

const BUYER_ID = new ObjectId('67a000000000000000000001');
const OTHER_BUYER_ID = new ObjectId('67a000000000000000000002');
const PRODUCT_ID = new ObjectId('67a000000000000000000003');
const ORDER_IDS = [
  new ObjectId('67a000000000000000000011'),
  new ObjectId('67a000000000000000000012'),
  new ObjectId('67a000000000000000000013'),
];

function makeOrder(
  id: ObjectId,
  buyerId: ObjectId,
  status: StoredOrder['status'],
  createdAt: Date,
): StoredOrder {
  return {
    _id: id,
    buyerId,
    orderNumber: `PM-20260101-${id.toHexString().slice(-5).toUpperCase()}`,
    status,
    items: [
      {
        _id: new ObjectId().toHexString(),
        productId: PRODUCT_ID.toHexString(),
        productSlug: 'editorial-ui-kit',
        productVersion: 3,
        sellerId: new ObjectId().toHexString(),
        sellerStoreName: 'Pixel Studio',
        categoryId: new ObjectId().toHexString(),
        categoryName: 'Design',
        categorySlug: 'design',
        title: 'Editorial UI Kit',
        unitPriceMinor: 2450,
        currency: 'USD',
        quantity: 1,
        lineTotalMinor: 2450,
      },
    ],
    totalMinor: 2450,
    currency: 'USD',
    checkoutIdempotencyKeyHash: 'private-checkout-hash',
    checkoutPayloadHash: 'private-payload-hash',
    createdAt,
    updatedAt: createdAt,
    ...(status === 'paid' ? { paidAt: createdAt } : {}),
  };
}

function sameId(value: unknown, id: ObjectId): boolean {
  return value instanceof ObjectId && value.equals(id);
}

function makeDatabase() {
  const orders = [
    makeOrder(ORDER_IDS[0]!, BUYER_ID, 'pending', new Date('2026-01-03T00:00:00Z')),
    makeOrder(ORDER_IDS[1]!, BUYER_ID, 'paid', new Date('2026-01-02T00:00:00Z')),
    makeOrder(ORDER_IDS[2]!, BUYER_ID, 'failed', new Date('2026-01-01T00:00:00Z')),
    makeOrder(new ObjectId(), OTHER_BUYER_ID, 'paid', new Date('2026-01-04T00:00:00Z')),
  ];
  const payments: StoredPayment[] = orders.map((order) => ({
    _id: new ObjectId(),
    orderId: order._id,
    buyerId: order.buyerId,
    amountMinor: order.totalMinor,
    currency: order.currency,
    status: order.status,
    checkoutIdempotencyKeyHash: 'private-payment-hash',
    stripeSessionId: 'private-stripe-session',
    checkoutUrl: 'https://private.example/checkout',
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  }));
  const paidOrder = orders[1]!;
  const paidItem = paidOrder.items[0]!;
  const entitlements = [
    {
      orderId: paidOrder._id,
      buyerId: BUYER_ID,
      orderItemId: new ObjectId(paidItem._id),
      productId: PRODUCT_ID,
      sellerId: new ObjectId(paidItem.sellerId),
      productVersion: paidItem.productVersion,
      status: 'active',
    },
  ];

  const db = {
    collection(name: string) {
      if (name === 'orders') {
        return {
          find(filter: Record<string, unknown>) {
            let skip = 0;
            let limit = orders.length;
            const status = filter.status;
            const buyerId = filter.buyerId;
            const matching = orders.filter(
              (order) =>
                sameId(buyerId, order.buyerId) &&
                (typeof status !== 'string' || order.status === status),
            );
            const cursor = {
              sort() {
                matching.sort(
                  (left, right) =>
                    right.createdAt.getTime() - left.createdAt.getTime() ||
                    right._id.toHexString().localeCompare(left._id.toHexString()),
                );
                return cursor;
              },
              skip(value: number) {
                skip = value;
                return cursor;
              },
              limit(value: number) {
                limit = value;
                return cursor;
              },
              async toArray() {
                return matching.slice(skip, skip + limit);
              },
            };
            return cursor;
          },
          async countDocuments(filter: Record<string, unknown>) {
            return orders.filter(
              (order) =>
                sameId(filter.buyerId, order.buyerId) &&
                (typeof filter.status !== 'string' ||
                  order.status === filter.status),
            ).length;
          },
          async findOne(filter: Record<string, unknown>) {
            return (
              orders.find(
                (order) =>
                  sameId(filter._id, order._id) &&
                  sameId(filter.buyerId, order.buyerId),
              ) ?? null
            );
          },
        };
      }
      if (name === 'payments') {
        return {
          async findOne(filter: Record<string, unknown>) {
            return (
              payments.find(
                (payment) =>
                  sameId(filter.orderId, payment.orderId) &&
                  sameId(filter.buyerId, payment.buyerId),
              ) ?? null
            );
          },
          find(filter: Record<string, unknown>) {
            const ids = (
              filter.orderId as { $in?: ObjectId[] } | undefined
            )?.$in ?? [];
            return {
              async toArray() {
                return payments.filter(
                  (payment) =>
                    sameId(filter.buyerId, payment.buyerId) &&
                    ids.some((id) => id.equals(payment.orderId)),
                );
              },
            };
          },
        };
      }
      return {
        find(filter: Record<string, unknown>) {
          const ids = (
            filter.orderId as { $in?: ObjectId[] } | undefined
          )?.$in ?? [];
          return {
            async toArray() {
              return entitlements.filter(
                (entitlement) =>
                  sameId(filter.buyerId, entitlement.buyerId) &&
                  ids.some((id) => id.equals(entitlement.orderId)) &&
                  entitlement.status === filter.status,
              );
            },
          };
        },
      };
    },
  } as unknown as Db;

  return { db, orders };
}

function makeApp(db: Db, stripe?: OrdersRouterDependencies['stripe']) {
  const app = express();
  const authenticate: RequestHandler = (req, _res, next) => {
    const userId = req.get('x-user-id');
    const role = req.get('x-user-role') ?? 'buyer';
    if (userId === undefined || !ObjectId.isValid(userId)) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
      return;
    }
    if (role !== 'buyer' && role !== 'seller' && role !== 'admin') {
      next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
      return;
    }
    req.principal = {
      userId,
      role,
      sessionId: 'test-session',
      blocked: false,
    };
    next();
  };
  app.use(requestContext);
  app.use(express.json());
  app.use('/api/v1/orders', createOrdersRouter({
    getDatabase: () => db,
    authenticate,
    authorizeBuyer: verifyBuyer,
    ...(stripe === undefined ? {} : { stripe }),
  }));
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

async function startSurface(app: express.Express) {
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port.');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

test('order history is buyer-scoped, paginated and status-filterable', async () => {
  const { db } = makeDatabase();
  const surface = await startSurface(makeApp(db));
  try {
    const headers = { 'x-user-id': BUYER_ID.toHexString() };
    const firstPage = await fetch(
      `${surface.baseUrl}/api/v1/orders?page=1&limit=1`,
      { headers },
    );
    assert.equal(firstPage.status, 200);
    const firstPageBody = (await firstPage.json()) as {
      data: Array<Record<string, unknown>>;
      meta: Record<string, number>;
    };
    assert.deepEqual(firstPageBody.meta, {
      page: 1,
      limit: 1,
      total: 3,
      totalPages: 3,
    });
    assert.equal(firstPageBody.data[0]?.status, 'pending');

    const filtered = await fetch(
      `${surface.baseUrl}/api/v1/orders?status=failed`,
      { headers },
    );
    const filteredBody = (await filtered.json()) as {
      data: Array<Record<string, unknown>>;
      meta: Record<string, number>;
    };
    assert.equal(filtered.status, 200);
    assert.equal(filteredBody.meta.total, 1);
    assert.equal(filteredBody.data[0]?.status, 'failed');
  } finally {
    await surface.close();
  }
});

test('order details use immutable safe snapshots and hide internal payment fields', async () => {
  const { db } = makeDatabase();
  const surface = await startSurface(makeApp(db));
  try {
    const response = await fetch(
      `${surface.baseUrl}/api/v1/orders/${ORDER_IDS[1]!.toHexString()}`,
      { headers: { 'x-user-id': BUYER_ID.toHexString() } },
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      data: Record<string, unknown> & {
        items: Array<Record<string, unknown>>;
      };
    };
    assert.equal(body.data.paymentStatus, 'paid');
    assert.equal(body.data.fulfillmentStatus, 'fulfilled');
    assert.equal(body.data.subtotalMinor, 2450);
    assert.equal(body.data.totalMinor, 2450);
    assert.deepEqual(body.data.items[0], {
      productId: PRODUCT_ID.toHexString(),
      productSlug: 'editorial-ui-kit',
      title: 'Editorial UI Kit',
      quantity: 1,
      unitPriceMinor: 2450,
      lineTotalMinor: 2450,
      currency: 'USD',
      downloadAvailable: true,
    });
    assert.equal('buyerId' in body.data, false);
    assert.equal('checkoutIdempotencyKeyHash' in body.data, false);
    assert.equal('stripeSessionId' in body.data, false);
    assert.equal('checkoutUrl' in body.data, false);
    assert.equal('sellerId' in body.data.items[0]!, false);
  } finally {
    await surface.close();
  }
});

test('unauthorized roles and cross-buyer order reads are rejected', async () => {
  const { db } = makeDatabase();
  const surface = await startSurface(makeApp(db));
  try {
    const missingIdentity = await fetch(`${surface.baseUrl}/api/v1/orders`);
    assert.equal(missingIdentity.status, 401);

    const adminRequest = await fetch(`${surface.baseUrl}/api/v1/orders`, {
      headers: {
        'x-user-id': BUYER_ID.toHexString(),
        'x-user-role': 'admin',
      },
    });
    assert.equal(adminRequest.status, 403);

    const anotherBuyer = await fetch(
      `${surface.baseUrl}/api/v1/orders/${ORDER_IDS[1]!.toHexString()}`,
      { headers: { 'x-user-id': OTHER_BUYER_ID.toHexString() } },
    );
    assert.equal(anotherBuyer.status, 404);
  } finally {
    await surface.close();
  }
});

test('pending and failed orders are not marked as fulfilled purchases', async () => {
  const { db } = makeDatabase();
  const surface = await startSurface(makeApp(db));
  try {
    for (const [orderId, status] of [
      [ORDER_IDS[0]!, 'pending'],
      [ORDER_IDS[2]!, 'failed'],
    ] as const) {
      const response = await fetch(
        `${surface.baseUrl}/api/v1/orders/${orderId.toHexString()}`,
        { headers: { 'x-user-id': BUYER_ID.toHexString() } },
      );
      const body = (await response.json()) as {
        data: {
          status: string;
          paymentStatus: string;
          fulfilled: boolean;
          items: Array<{ downloadAvailable: boolean }>;
        };
      };
      assert.equal(body.data.status, status);
      assert.equal(body.data.paymentStatus, status);
      assert.equal(body.data.fulfilled, false);
      assert.equal(body.data.items[0]?.downloadAvailable, false);
    }
  } finally {
    await surface.close();
  }
});

test('reconcile route is buyer-only, validates input and scopes orders to the buyer', async () => {
  const { db } = makeDatabase();
  const stripe = {
    checkout: {
      sessions: {
        retrieve: async () => {
          throw new Error('Stripe must not be called for invalid requests.');
        },
      },
    },
  } as unknown as OrdersRouterDependencies['stripe'];
  const surface = await startSurface(makeApp(db, stripe));
  const url = `${surface.baseUrl}/api/v1/orders/${ORDER_IDS[0]!.toHexString()}/reconcile`;
  try {
    const anonymous = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(anonymous.status, 401);

    const admin = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': BUYER_ID.toHexString(),
        'x-user-role': 'admin',
      },
      body: '{}',
    });
    assert.equal(admin.status, 403);

    const invalidField = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': BUYER_ID.toHexString(),
      },
      body: JSON.stringify({ sessionId: 'cs_test_ok', status: 'paid' }),
    });
    assert.equal(invalidField.status, 400);

    const invalidSession = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': BUYER_ID.toHexString(),
      },
      body: JSON.stringify({ sessionId: 'not-a-stripe-session' }),
    });
    assert.equal(invalidSession.status, 400);

    const otherBuyer = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': OTHER_BUYER_ID.toHexString(),
      },
      body: '{}',
    });
    assert.equal(otherBuyer.status, 404);

    const mismatchedSession = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': BUYER_ID.toHexString(),
      },
      body: JSON.stringify({ sessionId: 'cs_test_other_session' }),
    });
    assert.equal(mismatchedSession.status, 409);
    const errorBody = (await mismatchedSession.json()) as { error: { code: string } };
    assert.equal(errorBody.error.code, 'INVALID_STATE');
  } finally {
    await surface.close();
  }
});
