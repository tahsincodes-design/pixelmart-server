import assert from 'node:assert/strict';
import test from 'node:test';
import express, { type RequestHandler } from 'express';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ObjectId, type Db } from 'mongodb';
import { createLocalPrivateStorage, type PrivateStorage } from '../../integrations/storage/private-storage.js';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import { AppError } from '../../shared/errors.js';
import { verifyBuyer } from '../auth/middleware.js';
import { createDownloadsRouter } from './downloads.routes.js';

const BUYER_ID = new ObjectId('67a000000000000000000001');
const OTHER_BUYER_ID = new ObjectId('67a000000000000000000002');
const SELLER_ID = new ObjectId('67a000000000000000000003');
const PRODUCT_ID = new ObjectId('67a000000000000000000004');
const ITEM_ID = new ObjectId('67a000000000000000000005');
const ORDER_ID = new ObjectId('67a000000000000000000006');
const FILE_BODY = Buffer.from('PixelMart private download test');
const STORAGE_KEY = `deliverables/${SELLER_ID.toHexString()}/${PRODUCT_ID.toHexString()}/guide.pdf`;

function makeDatabase(options: {
  includeEntitlement?: boolean;
  entitlementBuyerId?: ObjectId;
  entitlementProductId?: ObjectId;
  entitlementOrderItemId?: ObjectId;
  entitlementVersion?: number;
  entitlementSellerId?: ObjectId;
  orderStatus?: string;
  paymentStatus?: string;
  storageKey?: string;
  approvedVersion?: number;
} = {}): Db {
  const item = {
    _id: ITEM_ID.toHexString(),
    productId: PRODUCT_ID.toHexString(),
    productSlug: 'test-product',
    productVersion: 4,
    sellerId: SELLER_ID.toHexString(),
    sellerStoreName: 'Pixel Studio',
    categoryId: new ObjectId().toHexString(),
    categoryName: 'Design',
    categorySlug: 'design',
    title: 'Test Product',
    unitPriceMinor: 1200,
    currency: 'USD',
    quantity: 1,
    lineTotalMinor: 1200,
  };
  const entitlement = {
    buyerId: options.entitlementBuyerId ?? BUYER_ID,
    productId: options.entitlementProductId ?? PRODUCT_ID,
    orderId: ORDER_ID,
    orderItemId: options.entitlementOrderItemId ?? ITEM_ID,
    sellerId: options.entitlementSellerId ?? SELLER_ID,
    productVersion: options.entitlementVersion ?? 4,
    status: 'active',
  };
  const order = {
    _id: ORDER_ID,
    buyerId: BUYER_ID,
    orderNumber: 'PM-20261221-A1B2C3',
    status: options.orderStatus ?? 'paid',
    items: [item],
    totalMinor: 1200,
    currency: 'USD',
    createdAt: new Date('2026-12-20T12:00:00.000Z'),
    updatedAt: new Date('2026-12-20T12:00:00.000Z'),
  };
  const payment = {
    _id: new ObjectId(),
    orderId: ORDER_ID,
    buyerId: BUYER_ID,
    amountMinor: 1200,
    currency: 'USD',
    status: options.paymentStatus ?? 'paid',
    checkoutIdempotencyKeyHash: 'private-test-hash',
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
  const product = {
    _id: PRODUCT_ID,
    sellerId: SELLER_ID,
    versionHistory: [
      {
        version: options.approvedVersion ?? 4,
        approvedBy: new ObjectId('67a000000000000000000007'),
        approvedAt: new Date('2026-12-19T12:00:00.000Z'),
        deliverable: {
          storageKey: options.storageKey ?? STORAGE_KEY,
          originalFilename: 'guide.pdf',
          mimeType: 'application/pdf',
          sizeBytes: FILE_BODY.byteLength,
        },
      },
    ],
  };

  const sameId = (value: unknown, expected: ObjectId) =>
    value instanceof ObjectId && value.equals(expected);
  return {
    collection(name: string) {
      return {
        async findOne(filter: Record<string, unknown>) {
          if (name === 'entitlements') {
            return options.includeEntitlement === false ||
              !sameId(filter.buyerId, entitlement.buyerId) ||
              !sameId(filter.productId, entitlement.productId) ||
              filter.status !== entitlement.status
              ? null
              : entitlement;
          }
          if (name === 'orders') {
            return sameId(filter._id, order._id) &&
              sameId(filter.buyerId, order.buyerId)
              ? order
              : null;
          }
          if (name === 'payments') {
            return sameId(filter.orderId, payment.orderId) &&
              sameId(filter.buyerId, payment.buyerId)
              ? payment
              : null;
          }
          if (name === 'products') {
            return sameId(filter._id, product._id) &&
              sameId(filter.sellerId, product.sellerId)
              ? product
              : null;
          }
          return null;
        },
      };
    },
  } as unknown as Db;
}

function makeApp(db: Db, storage: PrivateStorage) {
  const app = express();
  const authenticate: RequestHandler = (req, _res, next) => {
    const userId = req.get('x-user-id');
    const role = req.get('x-user-role') ?? 'buyer';
    if (userId === undefined || !ObjectId.isValid(userId)) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
      return;
    }
    req.principal = {
      userId,
      role: role === 'seller' ? 'seller' : role === 'admin' ? 'admin' : 'buyer',
      sessionId: 'test-session',
      blocked: false,
    };
    next();
  };
  app.use(requestContext);
  app.use(
    '/api/v1/downloads',
    createDownloadsRouter({
      getDatabase: () => db,
      getStorage: () => storage,
      authenticate,
      authorizeBuyer: verifyBuyer,
      limitDownloads: (_req, _res, next) => next(),
    }),
  );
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
        server.closeAllConnections();
      }),
  };
}

async function withSurface<T>(
  db: Db,
  storage: PrivateStorage,
  run: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const surface = await startSurface(makeApp(db, storage));
  try {
    return await run(surface.baseUrl);
  } finally {
    await surface.close();
  }
}

test('streams an authorized purchased file with safe download headers and filename', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pixelmart-download-'));
  const storage = createLocalPrivateStorage(root);
  await storage.put(STORAGE_KEY, FILE_BODY, 'application/pdf', 'unused');
  try {
    const response = await withSurface(
      makeDatabase(),
      storage,
      (baseUrl) =>
        fetch(`${baseUrl}/api/v1/downloads/${PRODUCT_ID.toHexString()}`, {
          headers: { 'x-user-id': BUYER_ID.toHexString() },
        }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('content-length'), String(FILE_BODY.byteLength));
    assert.match(
      response.headers.get('content-disposition') ?? '',
      /attachment; filename="guide\.pdf"; filename\*=UTF-8''guide\.pdf/,
    );
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), FILE_BODY);
    assert.doesNotMatch(
      JSON.stringify([...response.headers]),
      /storageKey|pixelmart-download|deliverables\//i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects unauthenticated, unentitled, and cross-user download requests', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pixelmart-download-'));
  const storage = createLocalPrivateStorage(root);
  try {
    const unauthenticated = await withSurface(
      makeDatabase(),
      storage,
      (baseUrl) => fetch(`${baseUrl}/api/v1/downloads/${PRODUCT_ID.toHexString()}`),
    );
    assert.equal(unauthenticated.status, 401);

    const adminRequest = await withSurface(makeDatabase(), storage, (baseUrl) =>
      fetch(`${baseUrl}/api/v1/downloads/${PRODUCT_ID.toHexString()}`, {
        headers: {
          'x-user-id': BUYER_ID.toHexString(),
          'x-user-role': 'admin',
        },
      }),
    );
    assert.equal(adminRequest.status, 403);

    for (const [db, userId] of [
      [makeDatabase({ includeEntitlement: false }), BUYER_ID],
      [makeDatabase(), OTHER_BUYER_ID],
    ] as const) {
      const response = await withSurface(db, storage, (baseUrl) =>
        fetch(`${baseUrl}/api/v1/downloads/${PRODUCT_ID.toHexString()}`, {
          headers: { 'x-user-id': userId.toHexString() },
        }),
      );
      assert.equal(response.status, 404);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pending, failed, or expired order/payment states do not grant downloads', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pixelmart-download-'));
  const storage = createLocalPrivateStorage(root);
  await storage.put(STORAGE_KEY, FILE_BODY, 'application/pdf', 'unused');
  try {
    for (const state of ['pending', 'failed', 'expired']) {
      for (const db of [
        makeDatabase({ orderStatus: state }),
        makeDatabase({ paymentStatus: state }),
      ]) {
        const response = await withSurface(db, storage, (baseUrl) =>
          fetch(`${baseUrl}/api/v1/downloads/${PRODUCT_ID.toHexString()}`, {
            headers: { 'x-user-id': BUYER_ID.toHexString() },
          }),
        );
        assert.equal(response.status, 404, `${state} state must deny download`);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects missing private files and invalid or traversing approved versions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pixelmart-download-'));
  const storage = createLocalPrivateStorage(root);
  try {
    const missingFile = await withSurface(makeDatabase(), storage, (baseUrl) =>
      fetch(`${baseUrl}/api/v1/downloads/${PRODUCT_ID.toHexString()}`, {
        headers: { 'x-user-id': BUYER_ID.toHexString() },
      }),
    );
    assert.equal(missingFile.status, 404);

    for (const db of [
      makeDatabase({ approvedVersion: 3 }),
      makeDatabase({ entitlementVersion: 3 }),
      makeDatabase({
        storageKey: `deliverables/${SELLER_ID.toHexString()}/${PRODUCT_ID.toHexString()}/../private.pdf`,
      }),
      makeDatabase({ entitlementOrderItemId: new ObjectId() }),
      makeDatabase({ entitlementProductId: new ObjectId() }),
    ]) {
      const response = await withSurface(db, storage, (baseUrl) =>
        fetch(`${baseUrl}/api/v1/downloads/${PRODUCT_ID.toHexString()}`, {
          headers: { 'x-user-id': BUYER_ID.toHexString() },
        }),
      );
      assert.equal(response.status, 404);
    }

    const invalidProductId = await withSurface(makeDatabase(), storage, (baseUrl) =>
      fetch(`${baseUrl}/api/v1/downloads/not-a-product`, {
        headers: { 'x-user-id': BUYER_ID.toHexString() },
      }),
    );
    assert.equal(invalidProductId.status, 400);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('seller accounts may download only their own entitled purchases', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pixelmart-download-'));
  const storage = createLocalPrivateStorage(root);
  await storage.put(STORAGE_KEY, FILE_BODY, 'application/pdf', 'unused');
  try {
    const response = await withSurface(makeDatabase(), storage, (baseUrl) =>
      fetch(`${baseUrl}/api/v1/downloads/${PRODUCT_ID.toHexString()}`, {
        headers: {
          'x-user-id': BUYER_ID.toHexString(),
          'x-user-role': 'seller',
        },
      }),
    );
    assert.equal(response.status, 200);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
