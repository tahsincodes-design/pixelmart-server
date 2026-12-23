import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express, { type RequestHandler } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { requestContext } from '../../middleware/request-context.js';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { AppError } from '../../shared/errors.js';
import { verifyAdmin, type AuthRole, type AuthenticatedPrincipal } from '../auth/middleware.js';
import type { SellerProductDocument } from '../seller-products/seller-products.repository.js';
import { createAdminProductsRouter } from './admin-products.routes.js';
import { createAdminProductsService, type AdminProductsService } from './admin-products.service.js';
import {
  adminProductListQuerySchema,
  productModerationBodySchema,
} from './admin-products.validator.js';

const adminId = new ObjectId('67a000000000000000000010');
const sellerAId = new ObjectId('67a000000000000000000001');
const sellerBId = new ObjectId('67a000000000000000000002');
const productAId = new ObjectId('67b000000000000000000001');
const productBId = new ObjectId('67b000000000000000000002');
const categoryId = new ObjectId('67c000000000000000000001');
const otherCategoryId = new ObjectId('67c000000000000000000002');
const inactiveCategoryId = new ObjectId('67c000000000000000000003');
const privateKey = `deliverables/${sellerAId.toHexString()}/${productAId.toHexString()}/secret.pdf`;
const uploadedAt = new Date('2026-12-01T10:00:00.000Z');
const preview = {
  url: '/images/interface-kit.png',
  altText: 'Interface kit cover',
  width: 1200,
  height: 800,
  sortOrder: 0,
};

const activeCategoryRecords = [
  { _id: categoryId, name: 'UI Kits', slug: 'ui-kits' },
  { _id: otherCategoryId, name: 'Email Templates', slug: 'email-templates' },
];

function principal(
  userId: ObjectId = adminId,
  role: AuthenticatedPrincipal['role'] = 'admin',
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
    _id: productAId,
    sellerId: sellerAId,
    categoryId,
    title: 'Interface Kit',
    slug: 'interface-kit',
    description: 'A complete interface kit for product teams.',
    priceMinor: 1200,
    currency: 'USD',
    previewMedia: [preview],
    deliverable: {
      storageKey: privateKey,
      originalFilename: 'interface-kit.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
      uploadedAt,
    },
    status: 'pending_review',
    published: false,
    moderation: {
      submittedAt: new Date('2026-12-02T10:00:00.000Z'),
      reviewedBy: null,
      reviewedAt: null,
      reason: null,
      unpublishedBy: null,
      unpublishedAt: null,
      unpublishReason: null,
    },
    releaseNotes: 'Initial release',
    currentVersion: 0,
    versionHistory: [],
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-02T10:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  };
}

function fakeDatabase(initial: SellerProductDocument[]) {
  const products = [...initial];
  let updateCount = 0;

  function matches(product: SellerProductDocument, filter: Record<string, unknown>): boolean {
    if (filter._id instanceof ObjectId && !product._id.equals(filter._id)) return false;
    if (filter.sellerId instanceof ObjectId && !product.sellerId.equals(filter.sellerId)) return false;
    if (filter.categoryId instanceof ObjectId && !product.categoryId.equals(filter.categoryId)) return false;
    if (filter.deletedAt === null && product.deletedAt !== null) return false;
    if (typeof filter.status === 'string' && product.status !== filter.status) return false;
    if (typeof filter.published === 'boolean' && product.published !== filter.published) return false;
    if (filter.updatedAt instanceof Date && product.updatedAt.getTime() !== filter.updatedAt.getTime()) return false;
    const expectedKey = filter['deliverable.storageKey'];
    if (expectedKey !== undefined && expectedKey !== (product.deliverable?.storageKey ?? null)) return false;
    if (Array.isArray(filter.$or)) {
      const matchesTerm = filter.$or.some((term) => {
        if (typeof term !== 'object' || term === null) return false;
        const [field, expression] = Object.entries(term)[0] ?? [];
        return (
          (field === 'title' || field === 'slug') &&
          expression instanceof RegExp &&
          expression.test(product[field])
        );
      });
      if (!matchesTerm) return false;
    }
    return true;
  }

  function cursor<T>(values: T[]) {
    let rows = values;
    return {
      sort() { return this; },
      skip(value: number) { rows = rows.slice(value); return this; },
      limit(value: number) { rows = rows.slice(0, value); return this; },
      async toArray() { return rows; },
    };
  }

  const categories = {
    async findOne(filter: Record<string, unknown>) {
      return activeCategoryRecords.find(
        (category) =>
          filter._id instanceof ObjectId &&
          category._id.equals(filter._id) &&
          filter.active === true &&
          filter.deletedAt === null,
      ) ?? null;
    },
    find(filter: Record<string, unknown>) {
      const ids = (filter._id as { $in?: ObjectId[] } | undefined)?.$in ?? [];
      return cursor(activeCategoryRecords.filter((category) =>
        ids.some((id) => id.equals(category._id)),
      ));
    },
  };
  const users = {
    find(filter: Record<string, unknown>) {
      const ids = (filter._id as { $in?: ObjectId[] } | undefined)?.$in ?? [];
      const records = [
        { _id: sellerAId, storeProfile: { name: 'Studio A' }, email: 'private@example.test' },
        { _id: sellerBId, storeProfile: { name: 'Studio B' }, email: 'other@example.test' },
      ].filter((user) => ids.some((id) => id.equals(user._id)));
      return cursor(records);
    },
  };
  const productCollection = {
    find(filter: Record<string, unknown>) {
      return cursor(products.filter((product) => matches(product, filter)));
    },
    async countDocuments(filter: Record<string, unknown>) {
      return products.filter((product) => matches(product, filter)).length;
    },
    async findOne(filter: Record<string, unknown>) {
      return products.find((product) => matches(product, filter)) ?? null;
    },
    async findOneAndUpdate(
      filter: Record<string, unknown>,
      update: { $set: Partial<SellerProductDocument> },
    ) {
      const index = products.findIndex((product) => matches(product, filter));
      if (index < 0) return null;
      updateCount += 1;
      products[index] = { ...products[index]!, ...update.$set };
      return products[index]!;
    },
  };
  const db = {
    collection(name: string) {
      if (name === 'products') return productCollection;
      if (name === 'users') return users;
      if (name === 'categories') return categories;
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;
  return {
    db,
    current(id: ObjectId = productAId) {
      return products.find((product) => product._id.equals(id)) ?? null;
    },
    get updateCount() { return updateCount; },
  };
}

test('admin list validators accept documented filters and reject unsupported values', () => {
  assert.deepEqual(
    adminProductListQuerySchema.parse({
      status: 'pending_review',
      sellerId: sellerAId.toHexString(),
      categoryId: categoryId.toHexString(),
      q: 'interface',
      page: '2',
      limit: '10',
    }),
    {
      status: 'pending_review',
      sellerId: sellerAId.toHexString(),
      categoryId: categoryId.toHexString(),
      q: 'interface',
      page: 2,
      limit: 10,
    },
  );
  assert.equal(adminProductListQuerySchema.safeParse({ status: 'published' }).success, false);
  assert.equal(adminProductListQuerySchema.safeParse({ sellerId: 'bad-id' }).success, false);
});

test('rejection and takedown require a non-empty reason', () => {
  assert.equal(productModerationBodySchema.safeParse({ action: 'reject' }).success, false);
  assert.equal(productModerationBodySchema.safeParse({ action: 'reject', reason: '   ' }).success, false);
  assert.equal(productModerationBodySchema.safeParse({ action: 'unpublish', reason: 'Policy breach' }).success, true);
  assert.equal(productModerationBodySchema.safeParse({ action: 'approve', reason: '  ' }).success, true);
  assert.equal(
    productModerationBodySchema.safeParse({
      action: 'approve',
      categoryId: otherCategoryId.toHexString(),
    }).success,
    true,
  );
  assert.equal(
    productModerationBodySchema.safeParse({ action: 'approve', categoryId: 'bad-id' }).success,
    false,
  );
  assert.equal(
    productModerationBodySchema.safeParse({
      action: 'reject',
      reason: 'Wrong category',
      categoryId: otherCategoryId.toHexString(),
    }).success,
    false,
  );
  assert.equal(
    productModerationBodySchema.safeParse({
      action: 'unpublish',
      reason: 'Policy breach',
      categoryId: otherCategoryId.toHexString(),
    }).success,
    false,
  );
});

test('admin authorization, list filters and DTOs keep storage keys and seller email private', async () => {
  const otherProduct = productDocument({
    _id: productBId,
    sellerId: sellerBId,
    title: 'Motion Pack',
    slug: 'motion-pack',
  });
  const fake = fakeDatabase([productDocument(), otherProduct]);
  const service = createAdminProductsService(fake.db);

  await assert.rejects(
    service.list(principal(sellerAId, 'seller'), { page: 1, limit: 24 }),
    (error: unknown) => error instanceof AppError && error.statusCode === 403,
  );
  await assert.rejects(
    service.get({ ...principal(), blocked: true }, productAId.toHexString()),
    (error: unknown) => error instanceof AppError && error.code === 'ACCOUNT_BLOCKED',
  );

  const all = await service.list(principal(), { page: 1, limit: 24 });
  assert.equal(all.meta.total, 2);
  assert.deepEqual(all.data.map((item) => item.seller.storeName), ['Studio A', 'Studio B']);
  const filtered = await service.list(principal(), {
    sellerId: sellerBId.toHexString(),
    page: 1,
    limit: 24,
  });
  assert.deepEqual(filtered.data.map((item) => item.id), [productBId.toHexString()]);
  const serialized = JSON.stringify(all.data);
  assert.doesNotMatch(serialized, /storageKey|secret\.pdf|private@example\.test|versionHistory/);
  assert.equal(all.data[0]?.deliverable?.originalFilename, 'interface-kit.pdf');
});

test('approval validates prerequisites, records actor and snapshot, and publishes only pending products', async () => {
  const fake = fakeDatabase([productDocument()]);
  const service = createAdminProductsService(fake.db);
  const approved = await service.moderate(principal(), productAId.toHexString(), {
    action: 'approve',
    reason: 'Meets marketplace standards.',
  });

  assert.equal(approved.status, 'approved');
  assert.equal(approved.published, true);
  assert.equal(approved.currentVersion, 1);
  assert.equal(approved.moderation.reviewedBy, adminId.toHexString());
  assert.equal(approved.moderation.reason, 'Meets marketplace standards.');
  assert.equal(fake.current()?.versionHistory?.length, 1);
  assert.equal(fake.current()?.versionHistory?.[0]?.approvedBy.equals(adminId), true);
  assert.doesNotMatch(JSON.stringify(approved), /storageKey|secret\.pdf|versionHistory/);
  await assert.rejects(
    service.moderate(principal(), productAId.toHexString(), { action: 'approve' }),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_STATE',
  );
  assert.equal(fake.updateCount, 1);
});

test('approval can reassign the product to another active category before publishing', async () => {
  const fake = fakeDatabase([productDocument()]);
  const service = createAdminProductsService(fake.db);
  const approved = await service.moderate(principal(), productAId.toHexString(), {
    action: 'approve',
    categoryId: otherCategoryId.toHexString(),
  });

  assert.equal(approved.status, 'approved');
  assert.equal(approved.published, true);
  assert.equal(approved.category?.id, otherCategoryId.toHexString());
  assert.equal(approved.category?.name, 'Email Templates');
  const saved = fake.current();
  assert.equal(saved?.categoryId.equals(otherCategoryId), true);
  assert.equal(saved?.versionHistory?.[0]?.categoryId.equals(otherCategoryId), true);
  assert.equal(saved?.versionHistory?.[0]?.categoryName, 'Email Templates');
});

test('approval rejects an inactive or unknown category override without writing', async () => {
  const fake = fakeDatabase([productDocument()]);
  const service = createAdminProductsService(fake.db);

  for (const category of [inactiveCategoryId, new ObjectId('67c000000000000000000099')]) {
    await assert.rejects(
      () =>
        service.moderate(principal(), productAId.toHexString(), {
          action: 'approve',
          categoryId: category.toHexString(),
        }),
      (error: unknown) =>
        error instanceof AppError &&
        error.statusCode === 400 &&
        error.code === 'INVALID_INPUT',
    );
  }
  assert.equal(fake.updateCount, 0);
  assert.equal(fake.current()?.status, 'pending_review');
});

test('rejection refuses a category override even when called without the HTTP validator', async () => {
  const fake = fakeDatabase([productDocument()]);
  const service = createAdminProductsService(fake.db);
  await assert.rejects(
    () =>
      service.moderate(principal(), productAId.toHexString(), {
        action: 'reject',
        reason: 'Wrong category',
        categoryId: otherCategoryId.toHexString(),
      }),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 400 &&
      error.code === 'VALIDATION_ERROR',
  );
  assert.equal(fake.updateCount, 0);
});

test('approval refuses a missing private deliverable without writing', async () => {
  const fake = fakeDatabase([productDocument({ deliverable: null })]);
  const service = createAdminProductsService(fake.db);

  await assert.rejects(
    service.moderate(principal(), productAId.toHexString(), { action: 'approve' }),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 409 &&
      error.message.includes('private deliverable'),
  );
  assert.equal(fake.updateCount, 0);
});

test('approval appends to and bounds the embedded approved-version history', async () => {
  const history = Array.from({ length: 50 }, (_, index) => ({
    version: index + 1,
    title: `Version ${index + 1}`,
    description: 'A complete interface kit for product teams.',
    priceMinor: 1200,
    currency: 'USD',
    categoryId,
    categoryName: 'UI Kits',
    previewMedia: [preview],
    deliverable: productDocument().deliverable!,
    changelog: null,
    approvedBy: adminId,
    approvedAt: uploadedAt,
  }));
  const fake = fakeDatabase([productDocument({
    currentVersion: 50,
    versionHistory: history,
  })]);
  const service = createAdminProductsService(fake.db);

  const approved = await service.moderate(principal(), productAId.toHexString(), {
    action: 'approve',
  });
  const savedHistory = fake.current()?.versionHistory ?? [];
  assert.equal(approved.currentVersion, 51);
  assert.equal(savedHistory.length, 50);
  assert.equal(savedHistory[0]?.version, 2);
  assert.equal(savedHistory[49]?.version, 51);
});

test('rejection retains the reason and does not create an approved version', async () => {
  const fake = fakeDatabase([productDocument()]);
  const service = createAdminProductsService(fake.db);
  const rejected = await service.moderate(principal(), productAId.toHexString(), {
    action: 'reject',
    reason: 'Add a preview image showing the included files.',
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.published, false);
  assert.equal(rejected.moderation.reviewedBy, adminId.toHexString());
  assert.equal(rejected.moderation.reason, 'Add a preview image showing the included files.');
  assert.equal(fake.current()?.versionHistory?.length, 0);
});

test('moderation service rejects an omitted reason even when called without the HTTP validator', async () => {
  const fake = fakeDatabase([productDocument()]);
  const service = createAdminProductsService(fake.db);
  await assert.rejects(
    service.moderate(principal(), productAId.toHexString(), { action: 'reject' }),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 400 &&
      error.code === 'VALIDATION_ERROR',
  );
  assert.equal(fake.updateCount, 0);
});

test('admin takedown archives an approved product and records its actor and reason', async () => {
  const approvedDoc = productDocument({
    status: 'approved',
    published: true,
    currentVersion: 1,
    moderation: {
      submittedAt: uploadedAt,
      reviewedBy: adminId,
      reviewedAt: uploadedAt,
      reason: null,
      unpublishedBy: null,
      unpublishedAt: null,
      unpublishReason: null,
    },
  });
  const fake = fakeDatabase([approvedDoc]);
  const service = createAdminProductsService(fake.db);
  const archived = await service.moderate(principal(), productAId.toHexString(), {
    action: 'unpublish',
    reason: 'Listing violates marketplace policy.',
  });
  assert.equal(archived.status, 'archived');
  assert.equal(archived.published, false);
  assert.equal(archived.moderation.unpublishedBy, adminId.toHexString());
  assert.equal(archived.moderation.unpublishReason, 'Listing violates marketplace policy.');
});

test('admin routes deny sellers and validate requests before calling the service', async () => {
  const service: AdminProductsService = {
    async list() {
      return { data: [], meta: { page: 1, limit: 24, total: 0, totalPages: 0 } };
    },
    async get() { throw new Error('not used'); },
    async moderate() { throw new Error('not used'); },
  };
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '1mb' }));
  const testPrincipal: RequestHandler = (req, _res, next) => {
    const role = req.get('X-Test-Role');
    if (role !== undefined) {
      req.principal = {
        userId: sellerAId.toHexString(),
        role: role as AuthRole,
        sessionId: '67a000000000000000000003',
        blocked: false,
      };
    }
    next();
  };
  let assistCalls = 0;
  app.use('/api/v1/admin/products', testPrincipal, verifyAdmin, createAdminProductsRouter(() => service, async () => {
    assistCalls += 1;
    return { riskLevel: 'low', detectedIssues: [], policyConcerns: [], missingOrInconsistentInformation: [], suggestedAction: 'approve', suggestionExplanation: 'No material listing issue was identified.', categorySuggestions: [] };
  }));
  app.use('/api/v1/disabled-products', createAdminProductsRouter(() => service));
  app.use(notFoundHandler);
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}/api/v1/admin/products`;
  try {
    const sellerResponse = await fetch(baseUrl, { headers: { 'X-Test-Role': 'seller' } });
    assert.equal(sellerResponse.status, 403);
    const sellerDetailResponse = await fetch(`${baseUrl}/${productAId.toHexString()}`, {
      headers: { 'X-Test-Role': 'seller' },
    });
    assert.equal(sellerDetailResponse.status, 403);
    const sellerDecisionResponse = await fetch(`${baseUrl}/${productAId.toHexString()}/moderation`, {
      method: 'POST',
      headers: { 'X-Test-Role': 'seller', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    });
    assert.equal(sellerDecisionResponse.status, 403);
    const sellerAssistResponse = await fetch(`${baseUrl}/${productAId.toHexString()}/moderation-assist`, {
      method: 'POST', headers: { 'X-Test-Role': 'seller' },
    });
    assert.equal(sellerAssistResponse.status, 403);
    const adminAssistResponse = await fetch(`${baseUrl}/${productAId.toHexString()}/moderation-assist`, {
      method: 'POST', headers: { 'X-Test-Role': 'admin' },
    });
    assert.equal(adminAssistResponse.status, 200);
    assert.equal(assistCalls, 1);
    const disabledAssistResponse = await fetch(`http://127.0.0.1:${address.port}/api/v1/disabled-products/${productAId.toHexString()}/moderation-assist`, { method: 'POST' });
    assert.equal(disabledAssistResponse.status, 404);
    const anonymousResponse = await fetch(baseUrl);
    assert.equal(anonymousResponse.status, 401);
    const anonymousAssistResponse = await fetch(`${baseUrl}/${productAId.toHexString()}/moderation-assist`, { method: 'POST' });
    assert.equal(anonymousAssistResponse.status, 401);
    const invalidReason = await fetch(`${baseUrl}/${productAId.toHexString()}/moderation`, {
      method: 'POST',
      headers: { 'X-Test-Role': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reject' }),
    });
    assert.equal(invalidReason.status, 400);
    const adminResponse = await fetch(baseUrl, { headers: { 'X-Test-Role': 'admin' } });
    assert.equal(adminResponse.status, 200);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
