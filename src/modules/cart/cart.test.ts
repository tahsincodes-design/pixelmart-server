import assert from 'node:assert/strict';
import test from 'node:test';
import express, { type RequestHandler } from 'express';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { ObjectId, type Db, type Document } from 'mongodb';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import { verifyBuyer } from '../auth/middleware.js';
import type { PublicProductRow } from '../catalog/catalog.dto.js';
import { createCartRouter } from './cart.routes.js';
import {
  addCartProduct,
  type StoredCartItem,
} from './cart.repository.js';
import { createCartService } from './cart.service.js';
import type { CartService } from './cart.service.js';

const USER_ID = new ObjectId('67a000000000000000000001');
const PRODUCT_ID = new ObjectId('67a000000000000000000002');
const OWNED_PRODUCT_ID = new ObjectId('67a000000000000000000003');
const UNAVAILABLE_PRODUCT_ID = new ObjectId('67a000000000000000000004');

function publicProduct(id: ObjectId, priceMinor: number): PublicProductRow {
  return {
    _id: id,
    title: 'Editorial UI Kit',
    slug: 'editorial-ui-kit',
    description: 'Private product description is never copied into cart output.',
    priceMinor,
    currency: env.marketplaceCurrency,
    previewMedia: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    category: {
      _id: new ObjectId('67a000000000000000000010'),
      name: 'Design',
      slug: 'design',
    },
    seller: {
      _id: new ObjectId('67a000000000000000000011'),
      storeName: 'Pixel Studio',
    },
  };
}

function makeServiceDb(options: {
  items?: StoredCartItem[];
  products?: PublicProductRow[];
  ownedIds?: ObjectId[];
} = {}): Db {
  const cartItems = options.items ?? [];
  const products = options.products ?? [];
  const ownedIds = options.ownedIds ?? [];

  return {
    collection(name: string) {
      if (name === 'products') {
        return {
          aggregate(pipeline: Document[]) {
            const filter = pipeline[0]?.$match as
              | { _id?: { $in?: ObjectId[] } }
                & Record<string, unknown>
              | undefined;
            assert.equal(filter?.status, 'approved');
            assert.equal(filter?.published, true);
            assert.equal(filter?.deletedAt, null);
            const requestedIds = filter?._id?.$in ?? [];
            return {
              toArray: async () =>
                products.filter((product) => requestedIds.some((id) => id.equals(product._id))),
            };
          },
        };
      }
      if (name === 'entitlements') {
        return {
          find(filter: { productId: { $in: ObjectId[] } }) {
            return {
              toArray: async () =>
                ownedIds
                  .filter((id) => filter.productId.$in.some((queryId) => queryId.equals(id)))
                  .map((productId) => ({ productId })),
            };
          },
        };
      }
      if (name === 'users') {
        return {
          findOne: async () => ({ _id: USER_ID, cart: { items: cartItems } }),
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;
}

test('cart read reprices from public database products and omits unavailable/private fields', async () => {
  const now = new Date('2026-05-01T12:00:00.000Z');
  const database = makeServiceDb({
    items: [
      { productId: PRODUCT_ID, quantity: 1, addedAt: now },
      { productId: OWNED_PRODUCT_ID, quantity: 1, addedAt: now },
      { productId: UNAVAILABLE_PRODUCT_ID, quantity: 1, addedAt: now },
    ],
    products: [publicProduct(PRODUCT_ID, 8750), publicProduct(OWNED_PRODUCT_ID, 1200)],
    ownedIds: [OWNED_PRODUCT_ID],
  });
  const service = createCartService(database);

  const cart = await service.get({
    userId: USER_ID.toHexString(),
    role: 'buyer',
    sessionId: 'session',
    blocked: false,
  });

  assert.equal(cart.itemCount, 3);
  assert.equal(cart.subtotalMinor, 8750);
  assert.equal(cart.currency, env.marketplaceCurrency);
  assert.equal(cart.items[0]?.purchasable, true);
  assert.equal(cart.items[1]?.owned, true);
  assert.equal(cart.items[1]?.purchasable, false);
  assert.equal(cart.items[2]?.product, null);
  assert.equal(cart.items[2]?.unavailableReason, 'unavailable');
  assert.equal('description' in (cart.items[0]?.product ?? {}), false);
  assert.equal('deliverable' in (cart.items[0]?.product ?? {}), false);
});

test('adding an actively owned product is rejected before the cart is changed', async () => {
  const database = makeServiceDb({
    products: [publicProduct(PRODUCT_ID, 900)],
    ownedIds: [PRODUCT_ID],
  });
  const service = createCartService(database);

  await assert.rejects(
    service.add(
      {
        userId: USER_ID.toHexString(),
        role: 'seller',
        sessionId: 'session',
        blocked: false,
      },
      PRODUCT_ID.toHexString(),
    ),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'ALREADY_OWNED',
  );
});

test('adding a missing or non-public product is rejected', async () => {
  const service = createCartService(makeServiceDb());

  await assert.rejects(
    service.add(
      {
        userId: USER_ID.toHexString(),
        role: 'buyer',
        sessionId: 'session',
        blocked: false,
      },
      UNAVAILABLE_PRODUCT_ID.toHexString(),
    ),
    (error: unknown) =>
      error instanceof Error &&
      'statusCode' in error &&
      error.statusCode === 404,
  );
});

test('cart inserts use a single atomic size guard and product-id duplicate check', async () => {
  const userDocument: { cart: { items: StoredCartItem[]; updatedAt?: Date } } = {
    cart: { items: [] },
  };
  const database = {
    collection(name: string) {
      assert.equal(name, 'users');
      return {
        async findOneAndUpdate(
          filter: Record<string, unknown>,
          update: Document[],
        ) {
          const conditions = filter.$or as Array<Record<string, unknown>>;
          const capacityGuard = conditions[1]?.$expr as {
            $lt: unknown[];
          };
          assert.deepEqual(capacityGuard.$lt[0], {
            $size: { $ifNull: ['$cart.items', []] },
          });
          assert.equal(capacityGuard.$lt[1], 50);

          const addedItem = (
            update[0]?.$set as {
              cart: {
                $mergeObjects: [
                  unknown,
                  { items: { $cond: unknown[] } },
                ];
              };
            }
          ).cart.$mergeObjects[1].items.$cond;
          const productId = (
            conditions[0]?.['cart.items.productId'] as ObjectId
          );
          assert.deepEqual(addedItem[0], { $in: [productId, { $ifNull: ['$cart.items.productId', []] }] });

          const exists = userDocument.cart.items.some((item) =>
            item.productId.equals(productId),
          );
          if (!exists && userDocument.cart.items.length >= 50) return null;
          if (!exists) {
            userDocument.cart.items.push({
              productId,
              quantity: 1,
              addedAt: new Date(),
            });
          }
          return { cart: userDocument.cart };
        },
      };
    },
  } as unknown as Db;

  const ids = Array.from(
    { length: 60 },
    (_, index) => new ObjectId(index.toString(16).padStart(24, '0')),
  );
  const results = await Promise.all(
    ids.map((productId) => addCartProduct(database, USER_ID, productId, new Date())),
  );
  assert.equal(results.filter((result) => result !== null).length, 50);
  assert.equal(userDocument.cart.items.length, 50);

  const duplicateResults = await Promise.all(
    Array.from({ length: 8 }, () =>
      addCartProduct(database, USER_ID, ids[0]!, new Date()),
    ),
  );
  assert.equal(duplicateResults.filter((result) => result !== null).length, 8);
  assert.equal(
    userDocument.cart.items.filter((item) => item.productId.equals(ids[0]!)).length,
    1,
  );
});

interface HttpSurface {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startCartSurface(service: CartService): Promise<HttpSurface> {
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '1mb' }));
  const authenticate: RequestHandler = (req, _res, next) => {
    const role = req.get('x-test-role');
    if (role === 'buyer' || role === 'seller' || role === 'admin') {
      req.principal = {
        userId: USER_ID.toHexString(),
        role,
        sessionId: 'test-session',
        blocked: false,
      };
    }
    next();
  };
  app.use(
    '/api/v1/cart',
    createCartRouter(() => service, { authenticate, authorizeBuyer: verifyBuyer }),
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

function emptyCart() {
  return {
    items: [],
    itemCount: 0,
    subtotalMinor: 0,
    currency: env.marketplaceCurrency,
    updatedAt: null,
  };
}

test('cart routes enforce customer roles and reject client-supplied prices', async () => {
  let additions = 0;
  let removals = 0;
  let clears = 0;
  const service: CartService = {
    get: async () => emptyCart(),
    add: async () => {
      additions += 1;
      return emptyCart();
    },
    remove: async () => {
      removals += 1;
      return emptyCart();
    },
    clear: async () => {
      clears += 1;
      return emptyCart();
    },
  };
  const surface = await startCartSurface(service);

  try {
    const guest = await fetch(`${surface.baseUrl}/api/v1/cart`);
    assert.equal(guest.status, 401);

    const admin = await fetch(`${surface.baseUrl}/api/v1/cart`, {
      headers: { 'x-test-role': 'admin' },
    });
    assert.equal(admin.status, 403);

    const buyer = await fetch(`${surface.baseUrl}/api/v1/cart`, {
      headers: { 'x-test-role': 'buyer' },
    });
    assert.equal(buyer.status, 200);
    assert.equal(buyer.headers.get('cache-control'), 'no-store');

    const tampered = await fetch(
      `${surface.baseUrl}/api/v1/cart/items/${PRODUCT_ID.toHexString()}`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-test-role': 'buyer',
        },
        body: JSON.stringify({ quantity: 1, priceMinor: 1, currency: 'USD' }),
      },
    );
    assert.equal(tampered.status, 400);
    assert.equal(additions, 0);

    const invalidQuantity = await fetch(
      `${surface.baseUrl}/api/v1/cart/items/${PRODUCT_ID.toHexString()}`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-test-role': 'buyer',
        },
        body: JSON.stringify({ quantity: 2 }),
      },
    );
    assert.equal(invalidQuantity.status, 400);
    assert.equal(additions, 0);

    const invalidProductId = await fetch(
      `${surface.baseUrl}/api/v1/cart/items/not-an-object-id`,
      {
        method: 'DELETE',
        headers: { 'x-test-role': 'buyer' },
      },
    );
    assert.equal(invalidProductId.status, 400);
    assert.equal(removals, 0);

    const tamperedRemove = await fetch(
      `${surface.baseUrl}/api/v1/cart/items/${PRODUCT_ID.toHexString()}`,
      {
        method: 'DELETE',
        headers: {
          'content-type': 'application/json',
          'x-test-role': 'buyer',
        },
        body: JSON.stringify({ priceMinor: 1 }),
      },
    );
    assert.equal(tamperedRemove.status, 400);
    assert.equal(removals, 0);

    const removed = await fetch(
      `${surface.baseUrl}/api/v1/cart/items/${PRODUCT_ID.toHexString()}`,
      { method: 'DELETE', headers: { 'x-test-role': 'buyer' } },
    );
    assert.equal(removed.status, 200);
    assert.equal(removals, 1);

    const cleared = await fetch(`${surface.baseUrl}/api/v1/cart`, {
      method: 'DELETE',
      headers: { 'x-test-role': 'buyer' },
    });
    assert.equal(cleared.status, 200);
    assert.equal(clears, 1);
  } finally {
    await surface.close();
  }
});
