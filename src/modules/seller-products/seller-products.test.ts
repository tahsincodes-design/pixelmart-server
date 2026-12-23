import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express, { type RequestHandler } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { errorHandler } from '../../middleware/error-handler.js';
import { AppError } from '../../shared/errors.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import { createSellerProductsRouter } from './seller-products.routes.js';
import { createSellerProductsService } from './seller-products.service.js';
import {
  createSellerProductBodySchema,
  sellerProductListQuerySchema,
  updateSellerProductBodySchema,
} from './seller-products.validator.js';
import type { SellerProductDocument } from './seller-products.repository.js';
import type { SellerProductsService } from './seller-products.service.js';

const sellerAId = new ObjectId('67a000000000000000000001');
const sellerBId = new ObjectId('67a000000000000000000002');
const productId = new ObjectId('67b000000000000000000001');
const categoryId = new ObjectId('67c000000000000000000001');

function principal(
  userId: ObjectId = sellerAId,
  role: AuthenticatedPrincipal['role'] = 'seller',
): AuthenticatedPrincipal {
  return {
    userId: userId.toHexString(),
    role,
    sessionId: '67a000000000000000000003',
    blocked: false,
  };
}

function productDocument(
  overrides: Partial<SellerProductDocument> = {},
): SellerProductDocument {
  return {
    _id: productId,
    sellerId: sellerAId,
    categoryId,
    title: 'Interface Kit',
    slug: 'interface-kit',
    description: 'A complete interface kit for product teams.',
    priceMinor: 1200,
    currency: 'USD',
    previewMedia: [],
    deliverable: null,
    status: 'draft',
    published: false,
    moderation: {
      submittedAt: null,
      reviewedAt: null,
      reason: null,
      unpublishedAt: null,
      unpublishReason: null,
    },
    releaseNotes: '',
    currentVersion: 0,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-02T10:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  };
}

function fakeDatabase(doc: SellerProductDocument | null) {
  let updateCount = 0;
  const products = {
    findOne: async (filter: Record<string, unknown>) => {
      if (typeof filter.slug === 'string') {
        return doc?.slug === filter.slug ? doc : null;
      }
      if (
        filter._id instanceof ObjectId &&
        filter.sellerId instanceof ObjectId &&
        doc?._id.equals(filter._id) &&
        doc.sellerId.equals(filter.sellerId) &&
        doc.deletedAt === null
      ) {
        return doc;
      }
      return null;
    },
    findOneAndUpdate: async () => {
      updateCount += 1;
      return null;
    },
  };
  const categories = {
    findOne: async () => ({ _id: categoryId }),
  };
  const db = {
    collection(name: string) {
      return name === 'categories' ? categories : products;
    },
  } as unknown as Db;
  return { db, get updateCount() { return updateCount; } };
}

test('seller validators enforce product fields, list filters, and strict server-only fields', () => {
  const valid = {
    title: '  Interface Kit  ',
    slug: '  Interface-Kit ',
    description: '  A complete interface kit for product teams.  ',
    priceMinor: 1200,
    categoryId: categoryId.toHexString(),
  };
  const parsed = createSellerProductBodySchema.parse(valid);
  assert.equal(parsed.title, 'Interface Kit');
  assert.equal(parsed.slug, 'interface-kit');
  assert.equal(parsed.priceMinor, 1200);
  assert.equal(createSellerProductBodySchema.safeParse({
    ...valid,
    sellerId: sellerBId.toHexString(),
  }).success, false);
  assert.equal(createSellerProductBodySchema.safeParse({
    ...valid,
    status: 'approved',
  }).success, false);
  assert.equal(createSellerProductBodySchema.safeParse({
    ...valid,
    priceMinor: 0,
  }).success, false);
  const preview = {
    url: '/images/interface-kit.png',
    altText: 'Interface kit cover',
    width: 1200,
    height: 800,
    sortOrder: 0,
  };
  assert.equal(createSellerProductBodySchema.safeParse({
    ...valid,
    previewMedia: [preview],
  }).success, true);
  assert.equal(createSellerProductBodySchema.safeParse({
    ...valid,
    previewMedia: [{ ...preview, url: 'javascript:alert(1)' }],
  }).success, false);
  assert.equal(updateSellerProductBodySchema.safeParse({ status: 'approved' }).success, false);
  assert.deepEqual(
    sellerProductListQuerySchema.parse({ status: 'draft', page: '2', limit: '10' }),
    { status: 'draft', page: 2, limit: 10 },
  );
  assert.equal(sellerProductListQuerySchema.safeParse({ status: 'published' }).success, false);
});

test('seller service hides another seller product and never attempts a cross-owner update', async () => {
  const fake = fakeDatabase(productDocument());
  const service = createSellerProductsService(fake.db);

  await assert.rejects(
    service.get(principal(sellerBId), productId.toHexString()),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 404 &&
      error.code === 'NOT_FOUND',
  );
  await assert.rejects(
    service.update(principal(sellerBId), productId.toHexString(), {
      title: 'Changed by another seller',
    }),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 404 &&
      error.code === 'NOT_FOUND',
  );
  assert.equal(fake.updateCount, 0);
});

test('product submission is blocked until a private deliverable exists', async () => {
  const fake = fakeDatabase(productDocument());
  const service = createSellerProductsService(fake.db);

  await assert.rejects(
    service.submit(principal(), productId.toHexString()),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 409 &&
      error.code === 'INVALID_STATE' &&
      error.message.includes('private deliverable'),
  );
  assert.equal(fake.updateCount, 0);
});

test('seller products route requires authentication and seller role', async () => {
  const service: SellerProductsService = {
    async list() {
      return {
        data: [],
        meta: { page: 1, limit: 24, total: 0, totalPages: 0 },
      };
    },
    async create() { throw new Error('not used'); },
    async get() { throw new Error('not used'); },
    async authorizeDeliverableUpload() { throw new Error('not used'); },
    async uploadDeliverable() { throw new Error('not used'); },
    async update() { throw new Error('not used'); },
    async submit() { throw new Error('not used'); },
    async unpublish() { throw new Error('not used'); },
    async archive() { throw new Error('not used'); },
  };
  const authenticate: RequestHandler = (req, _res, next) => {
    const role = req.get('x-test-role');
    if (role === undefined) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
      return;
    }
    if (role !== 'buyer' && role !== 'seller' && role !== 'admin') {
      next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
      return;
    }
    req.principal = principal(sellerAId, role);
    next();
  };
  const app = express();
  app.use('/seller/products', createSellerProductsRouter(() => service, { authenticate }));
  app.use(errorHandler);
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/seller/products`;

  try {
    assert.equal((await fetch(url)).status, 401);
    assert.equal(
      (await fetch(`${url}/${productId.toHexString()}/deliverable`, { method: 'PUT' })).status,
      401,
    );
    assert.equal((await fetch(url, { headers: { 'x-test-role': 'buyer' } })).status, 403);
    assert.equal(
      (
        await fetch(`${url}/${productId.toHexString()}/deliverable`, {
          method: 'PUT',
          headers: { 'x-test-role': 'buyer' },
        })
      ).status,
      403,
    );
    assert.equal((await fetch(url, { headers: { 'x-test-role': 'admin' } })).status, 403);
    assert.equal((await fetch(url, { headers: { 'x-test-role': 'seller' } })).status, 200);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

function quotaDatabase(plan: 'free' | 'pro' | 'premium' | null = null) {
  let count = 0;
  const records = new Map<string, SellerProductDocument>();
  const categories = { findOne: async () => ({ _id: categoryId }) };
  const subscriptions = { findOne: async () => plan === null ? null : { plan, status: 'active', currentPeriodEnd: new Date(Date.now() + 86_400_000) } };
  const usage = {
    findOneAndUpdate: async (filter: { count: { $lt: number } }, update: { $inc: { count: number } }, _options: { upsert: boolean }) => {
      if (count >= filter.count.$lt) return null;
      count += update.$inc.count;
      return { count };
    },
    updateOne: async (_filter: unknown, update: { $inc: { count: number } }) => { count += update.$inc.count; return { modifiedCount: 1 }; },
  };
  const products = {
    findOne: async (filter: { slug?: string; _id?: ObjectId }) => filter.slug ? [...records.values()].find((item) => item.slug === filter.slug) ?? null : filter._id ? records.get(filter._id.toHexString()) ?? null : null,
    insertOne: async (doc: SellerProductDocument) => { const id = new ObjectId(); records.set(id.toHexString(), { ...doc, _id: id }); return { insertedId: id }; },
  };
  const db = { collection: (name: string) => name === 'categories' ? categories : name === 'seller_subscriptions' ? subscriptions : name === 'seller_listing_usage' ? usage : products } as unknown as Db;
  return { db, get count() { return count; } };
}

test('free sellers are atomically limited to 15 new products per UTC calendar month', async () => {
  const fake = quotaDatabase(); const service = createSellerProductsService(fake.db);
  const input = (index: number) => ({ title: `Product ${index}`, slug: `product-${index}`, description: 'A reusable digital product listing description.', priceMinor: 100, categoryId: categoryId.toHexString() });
  const results = await Promise.all(Array.from({ length: 30 }, (_, index) => service.create(principal(), input(index)).then(() => null).catch((error: unknown) => error)));
  assert.equal(fake.count, 15);
  assert.equal(results.filter((result) => result === null).length, 15);
  assert.equal(results.filter((result) => result instanceof AppError && result.code === 'LISTING_QUOTA_EXCEEDED').length, 15);
});

test('paid seller quota is applied from active subscription entitlement', async () => {
  const fake = quotaDatabase('pro'); const service = createSellerProductsService(fake.db);
  for (let index = 0; index < 16; index += 1) await service.create(principal(), { title: `Product ${index}`, slug: `paid-product-${index}`, description: 'A reusable digital product listing description.', priceMinor: 100, categoryId: categoryId.toHexString() });
  assert.equal(fake.count, 16);
});
