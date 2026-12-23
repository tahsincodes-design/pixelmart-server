import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express, { type RequestHandler } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import { AppError } from '../../shared/errors.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import {
  toPublicProductCard,
  toPublicProductDetail,
  type PublicProductRow,
} from './catalog.dto.js';
import {
  buildCatalogDetailPipeline,
  buildCatalogPipeline,
  escapeCatalogSearch,
  type CatalogPipelineInput,
} from './catalog.repository.js';
import { createCatalogRouter } from './catalog.routes.js';
import { createCatalogService, type CatalogService } from './catalog.service.js';
import { catalogListQuerySchema, productSlugParamsSchema } from './catalog.validator.js';
import { isPubliclyVisibleProduct } from './public-visibility.js';

function productRow(overrides: Partial<PublicProductRow> = {}): PublicProductRow {
  return {
    _id: new ObjectId('67d000000000000000000001'),
    title: 'Editorial UI Kit',
    slug: 'editorial-ui-kit',
    description: 'A dark-first UI kit.',
    priceMinor: 2999,
    currency: 'USD',
    previewMedia: [
      {
        url: 'https://cdn.example/preview-2.webp',
        altText: 'Second',
        width: 1200,
        height: 800,
        sortOrder: 1,
        internalKey: 'must-not-leak',
      },
      {
        url: 'https://cdn.example/preview-1.webp',
        altText: 'Cover',
        width: 1200,
        height: 800,
        sortOrder: 0,
      },
    ],
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-02T10:00:00.000Z'),
    category: {
      _id: new ObjectId('67b000000000000000000001'),
      name: 'UI Kits & Templates',
      slug: 'ui-kits-templates',
    },
    seller: {
      _id: new ObjectId('67c000000000000000000001'),
      storeName: 'Studio Pixel',
    },
    ...overrides,
  };
}

function catalogPipelineInput(
  overrides: Partial<CatalogPipelineInput> = {},
): CatalogPipelineInput {
  return {
    sort: 'newest',
    skip: 0,
    limit: 24,
    ...overrides,
  };
}

test('CAT-U01: catalog query parser applies defaults and normalizes valid input', () => {
  const defaults = catalogListQuerySchema.parse({});
  assert.deepEqual(defaults, { sort: 'newest', page: 1, limit: 24 });

  const parsed = catalogListQuerySchema.parse({
    q: '  ui kit  ',
    category: 'ui-kits-templates',
    minPriceMinor: '0',
    maxPriceMinor: '2147483647',
    sort: 'price_asc',
    page: '2',
    limit: '100',
  });
  assert.deepEqual(parsed, {
    q: 'ui kit',
    category: 'ui-kits-templates',
    minPriceMinor: 0,
    maxPriceMinor: 2_147_483_647,
    sort: 'price_asc',
    page: 2,
    limit: 100,
  });

  const whitespaceKeyword = catalogListQuerySchema.parse({ q: '   ' });
  assert.equal(whitespaceKeyword.q, undefined);

  const emptyKeyword = catalogListQuerySchema.parse({ q: '' });
  assert.equal(emptyKeyword.q, undefined);
});

test('CAT-U01: catalog query parser rejects invalid values, unknown params and reversed price range', () => {
  const invalidInputs: unknown[] = [
    { unknown: '1' },
    { sort: 'popular' },
    { minPriceMinor: '-1' },
    { minPriceMinor: '1.5' },
    { minPriceMinor: 'abc' },
    { minPriceMinor: '1e3' },
    { minPriceMinor: '' },
    { maxPriceMinor: '2147483648' },
    { minPriceMinor: '200', maxPriceMinor: '100' },
    { page: '0' },
    { page: '1.5' },
    { limit: '0' },
    { limit: '101' },
    { category: 'UI-Kits' },
    { category: 'bad slug' },
    { q: 'x'.repeat(101) },
  ];

  for (const input of invalidInputs) {
    const result = catalogListQuerySchema.safeParse(input);
    assert.equal(result.success, false, `Expected invalid query: ${JSON.stringify(input)}`);
  }
});

test('CAT-U01: substring search escapes regex operators and covers listing and category fields', () => {
  assert.equal(escapeCatalogSearch('a.*(b)'), 'a\\.\\*\\(b\\)');
  const pipeline = buildCatalogPipeline(
    catalogPipelineInput({ keyword: 'ui.*', keywordMode: 'substring' }),
  );
  const searchStage = pipeline.find((stage) => '$match' in stage && '$or' in stage.$match) as { $match: { $or: Array<Record<string, RegExp>> } };
  assert.deepEqual(searchStage.$match.$or.map((item) => Object.keys(item)[0]), ['title', 'description', 'tags', 'category.name', 'category.slug']);
  assert.ok(searchStage.$match.$or.every((item) => String(Object.values(item)[0]) === '/ui\\.\\*/i'));
});

test('CAT-U02: price boundaries are inclusive and equal bounds are valid', () => {
  const result = catalogListQuerySchema.safeParse({
    minPriceMinor: '1000',
    maxPriceMinor: '1000',
  });
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.data.minPriceMinor, 1000);
    assert.equal(result.data.maxPriceMinor, 1000);
  }

  const zero = catalogListQuerySchema.safeParse({ minPriceMinor: '0', maxPriceMinor: '0' });
  assert.equal(zero.success, true);
});

test('CAT-U01: product slug params accept kebab-case and reject malformed values', () => {
  assert.equal(productSlugParamsSchema.parse({ slug: 'editorial-ui-kit' }).slug, 'editorial-ui-kit');
  assert.equal(productSlugParamsSchema.safeParse({ slug: 'Editorial-UI-Kit' }).success, false);
  assert.equal(productSlugParamsSchema.safeParse({ slug: 'bad_slug' }).success, false);
  assert.equal(productSlugParamsSchema.safeParse({ slug: '' }).success, false);
});

test('MOD-U02: public visibility predicate requires every condition', () => {
  const product = { status: 'approved', published: true, deletedAt: null };
  const category = { active: true, deletedAt: null };
  const seller = { role: 'seller', blocked: false, deletedAt: null };

  assert.equal(isPubliclyVisibleProduct(product, category, seller), true);

  for (const status of ['draft', 'pending_review', 'rejected', 'archived', 'approved']) {
    const expected = status === 'approved';
    assert.equal(
      isPubliclyVisibleProduct({ ...product, status }, category, seller),
      expected,
      `status=${status}`,
    );
  }
  assert.equal(isPubliclyVisibleProduct({ ...product, status: 'APPROVED' }, category, seller), false);
  assert.equal(isPubliclyVisibleProduct({ ...product, published: false }, category, seller), false);
  assert.equal(isPubliclyVisibleProduct({ ...product, published: undefined }, category, seller), false);
  assert.equal(
    isPubliclyVisibleProduct({ ...product, deletedAt: new Date() }, category, seller),
    false,
  );
  assert.equal(isPubliclyVisibleProduct(product, null, seller), false);
  assert.equal(isPubliclyVisibleProduct(product, { active: false, deletedAt: null }, seller), false);
  assert.equal(
    isPubliclyVisibleProduct(product, { active: true, deletedAt: new Date() }, seller),
    false,
  );
  assert.equal(isPubliclyVisibleProduct(product, { active: true }, seller), false);
  assert.equal(isPubliclyVisibleProduct(product, category, null), false);
  assert.equal(
    isPubliclyVisibleProduct(product, category, { role: 'buyer', blocked: false, deletedAt: null }),
    false,
  );
  assert.equal(
    isPubliclyVisibleProduct(product, category, { role: 'seller', blocked: true, deletedAt: null }),
    false,
  );
  assert.equal(
    isPubliclyVisibleProduct(product, category, {
      role: 'seller',
      blocked: false,
      deletedAt: new Date(),
    }),
    false,
  );
});

test('CAT-U01: catalog pipeline uses the shared predicate, AND filters and deterministic sort', () => {
  const basePipeline = buildCatalogPipeline(catalogPipelineInput());
  assert.deepEqual(basePipeline[0], {
    $match: { status: 'approved', published: true, deletedAt: null },
  });
  assert.deepEqual(basePipeline[5], { $sort: { createdAt: -1, _id: -1 } });

  const serializedBase = JSON.stringify(basePipeline);
  assert.match(serializedBase, /"role":"seller"/);
  assert.match(serializedBase, /"blocked":false/);
  assert.match(serializedBase, /"active":true/);
  assert.doesNotMatch(serializedBase, /storageKey|deliverable|moderation|versionHistory/);

  const lookupUser = basePipeline[1] as {
    $lookup: { from: string; pipeline: Array<{ $match: Record<string, unknown> }> };
  };
  assert.equal(lookupUser.$lookup.from, 'users');
  assert.deepEqual(lookupUser.$lookup.pipeline[0]?.$match.role, 'seller');
  assert.equal(lookupUser.$lookup.pipeline[0]?.$match.blocked, false);
  assert.equal(lookupUser.$lookup.pipeline[0]?.$match.deletedAt, null);

  const categoryId = new ObjectId('67b000000000000000000001');
  const combinedPipeline = buildCatalogPipeline(
    catalogPipelineInput({
      keyword: 'ui kit',
      keywordMode: 'substring',
      categoryId,
      minPriceMinor: 1000,
      maxPriceMinor: 5000,
      sort: 'price_desc',
      skip: 24,
      limit: 24,
    }),
  );
  assert.deepEqual(combinedPipeline[0], {
    $match: {
      status: 'approved',
      published: true,
      deletedAt: null,
      categoryId,
      priceMinor: { $gte: 1000, $lte: 5000 },
    },
  });
  assert.deepEqual(combinedPipeline[6], { $sort: { priceMinor: -1, _id: -1 } });

  const facet = combinedPipeline.at(-1) as {
    $facet: { data: Array<Record<string, unknown>>; meta: Array<Record<string, unknown>> };
  };
  assert.deepEqual(facet.$facet.data, [{ $skip: 24 }, { $limit: 24 }]);
  assert.deepEqual(facet.$facet.meta, [{ $count: 'total' }]);

  const ascending = buildCatalogPipeline(catalogPipelineInput({ sort: 'price_asc' }));
  assert.deepEqual(ascending[5], { $sort: { priceMinor: 1, _id: 1 } });

  const projectStage = combinedPipeline[7] as { $project: Record<string, unknown> };
  assert.deepEqual(Object.keys(projectStage.$project).sort(), [
    '_id',
    'category',
    'createdAt',
    'currency',
    'currentVersion',
    'description',
    'previewMedia',
    'priceMinor',
    'seller',
    'slug',
    'title',
    'updatedAt',
  ]);
});

test('CAT-U01: product detail pipeline enforces the shared predicate and exact slug', () => {
  const pipeline = buildCatalogDetailPipeline('editorial-ui-kit');
  assert.deepEqual(pipeline[0], {
    $match: {
      slug: 'editorial-ui-kit',
      status: 'approved',
      published: true,
      deletedAt: null,
    },
  });
  assert.deepEqual(pipeline.at(-1), { $limit: 1 });
});

test('CAT-U05: public DTO mappers allowlist fields and sort preview media', () => {
  const row = productRow();
  const card = toPublicProductCard(row);

  assert.deepEqual(Object.keys(card).sort(), [
    'category',
    'cover',
    'createdAt',
    'currency',
    'id',
    'priceMinor',
    'seller',
    'slug',
    'title',
  ]);
  assert.equal(card.id, '67d000000000000000000001');
  assert.equal(card.cover?.url, 'https://cdn.example/preview-1.webp');
  assert.equal(card.cover?.sortOrder, 0);
  assert.equal(card.category.slug, 'ui-kits-templates');
  assert.equal(card.seller.storeName, 'Studio Pixel');
  assert.equal(card.createdAt, '2026-12-01T10:00:00.000Z');

  const detail = toPublicProductDetail(row, { owned: true });
  assert.deepEqual(Object.keys(detail).sort(), [
    'category',
    'cover',
    'createdAt',
    'currency',
    'description',
    'id',
    'previewMedia',
    'priceMinor',
    'seller',
    'slug',
    'tags',
    'title',
    'updatedAt',
    'viewer',
  ]);
  assert.deepEqual(detail.previewMedia.map((item) => item.sortOrder), [0, 1]);
  assert.deepEqual(Object.keys(detail.previewMedia[0] ?? {}).sort(), [
    'altText',
    'height',
    'sortOrder',
    'url',
    'width',
  ]);
  assert.deepEqual(detail.viewer, { owned: true });
  assert.equal(toPublicProductDetail(row, null).viewer, null);

  const serialized = JSON.stringify(detail);
  assert.doesNotMatch(serialized, /storageKey|internalKey|deliverable|moderation/);
});

interface FakeCatalogDbHandlers {
  findCategory?: (filter: unknown) => Promise<unknown>;
  aggregateProducts?: (pipeline: unknown[]) => Promise<unknown>;
  findEntitlement?: (filter: unknown) => Promise<unknown>;
}

function createFakeCatalogDb(handlers: FakeCatalogDbHandlers): Db {
  return {
    collection(name: string) {
      if (name === 'categories') {
        return {
          findOne: async (filter: unknown) =>
            handlers.findCategory ? handlers.findCategory(filter) : null,
        };
      }
      if (name === 'products') {
        return {
          aggregate(pipeline: unknown[]) {
            return {
              toArray: async () =>
                handlers.aggregateProducts ? handlers.aggregateProducts(pipeline) : [],
            };
          },
        };
      }
      if (name === 'entitlements') {
        return {
          findOne: async (filter: unknown) =>
            handlers.findEntitlement ? handlers.findEntitlement(filter) : null,
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;
}

test('CAT-U02: unknown or inactive category yields an empty public page without product query', async () => {
  let aggregateCalls = 0;
  let categoryFilter: unknown;
  const db = createFakeCatalogDb({
    findCategory: async (filter) => {
      categoryFilter = filter;
      return null;
    },
    aggregateProducts: async () => {
      aggregateCalls += 1;
      return [];
    },
  });
  const service = createCatalogService(db);
  const result = await service.listPublicProducts(
    catalogListQuerySchema.parse({ category: 'inactive-or-unknown', page: '2', limit: '10' }),
  );

  assert.deepEqual(categoryFilter, {
    slug: 'inactive-or-unknown',
    active: true,
    deletedAt: null,
  });
  assert.equal(aggregateCalls, 0);
  assert.deepEqual(result, {
    data: [],
    meta: { page: 2, limit: 10, total: 0, totalPages: 0 },
  });
});

test('CAT-U01/I03: catalog service maps public rows and pagination metadata', async () => {
  const categoryId = new ObjectId('67b000000000000000000001');
  const row = productRow({ category: { _id: categoryId, name: 'UI Kits', slug: 'ui-kits' } });
  let capturedPipeline: unknown[] = [];
  const db = createFakeCatalogDb({
    findCategory: async () => ({ _id: categoryId }),
    aggregateProducts: async (pipeline) => {
      capturedPipeline = pipeline;
      return [{ data: [row], meta: [{ total: 25 }] }];
    },
  });
  const service = createCatalogService(db);
  const result = await service.listPublicProducts(
    catalogListQuerySchema.parse({
      q: 'ui',
      category: 'ui-kits',
      minPriceMinor: '100',
      maxPriceMinor: '5000',
      sort: 'price_asc',
      page: '2',
      limit: '10',
    }),
  );

  assert.equal(result.data.length, 1);
  assert.equal(result.data[0]?.id, row._id.toHexString());
  assert.deepEqual(result.meta, { page: 2, limit: 10, total: 25, totalPages: 3 });

  const matchStage = capturedPipeline[0] as { $match: Record<string, unknown> };
  assert.deepEqual(matchStage.$match, {
    status: 'approved',
    published: true,
    deletedAt: null,
    categoryId,
    priceMinor: { $gte: 100, $lte: 5000 },
  });
  const facet = capturedPipeline.at(-1) as {
    $facet: { data: Array<Record<string, number>> };
  };
  assert.deepEqual(facet.$facet.data, [{ $skip: 10 }, { $limit: 10 }]);
});

test('CAT-U02: no matching products returns empty list and zero totals', async () => {
  const db = createFakeCatalogDb({ aggregateProducts: async () => [] });
  const result = await createCatalogService(db).listPublicProducts(
    catalogListQuerySchema.parse({ q: 'no-such-product' }),
  );
  assert.deepEqual(result, {
    data: [],
    meta: { page: 1, limit: 24, total: 0, totalPages: 0 },
  });
});

test('CAT-I05: product detail returns 404 for missing or non-public products', async () => {
  const db = createFakeCatalogDb({ aggregateProducts: async () => [] });
  await assert.rejects(
    () => createCatalogService(db).getPublicProductDetail('hidden-product'),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 404 &&
      error.code === 'NOT_FOUND',
  );
});

test('CAT-I05: product detail viewer state depends on fresh unblocked Buyer/Seller entitlement', async () => {
  const productId = new ObjectId('67d000000000000000000001');
  const buyerId = new ObjectId('67a000000000000000000001');
  const row = productRow({ _id: productId });
  const entitlementFilters: unknown[] = [];

  const makeService = (active: boolean) =>
    createCatalogService(
      createFakeCatalogDb({
        aggregateProducts: async () => [row],
        findEntitlement: async (filter) => {
          entitlementFilters.push(filter);
          return active ? { _id: new ObjectId('67e000000000000000000001') } : null;
        },
      }),
    );

  const buyer: AuthenticatedPrincipal = {
    userId: buyerId.toHexString(),
    role: 'buyer',
    sessionId: '67a000000000000000000002',
    blocked: false,
  };
  const seller: AuthenticatedPrincipal = { ...buyer, role: 'seller' };
  const admin: AuthenticatedPrincipal = { ...buyer, role: 'admin' };
  const blockedBuyer: AuthenticatedPrincipal = { ...buyer, blocked: true };

  const guest = await makeService(false).getPublicProductDetail('editorial-ui-kit');
  assert.equal(guest.viewer, null);

  const owned = await makeService(true).getPublicProductDetail('editorial-ui-kit', buyer);
  assert.deepEqual(owned.viewer, { owned: true });
  assert.deepEqual(entitlementFilters.at(-1), {
    buyerId,
    productId,
    status: 'active',
  });

  const notOwned = await makeService(false).getPublicProductDetail('editorial-ui-kit', seller);
  assert.deepEqual(notOwned.viewer, { owned: false });

  const adminViewer = await makeService(true).getPublicProductDetail('editorial-ui-kit', admin);
  assert.equal(adminViewer.viewer, null);

  const blockedViewer = await makeService(true).getPublicProductDetail(
    'editorial-ui-kit',
    blockedBuyer,
  );
  assert.equal(blockedViewer.viewer, null);

  assert.equal(entitlementFilters.length, 2);
});

function defaultCatalogService(): CatalogService {
  return {
    listPublicProducts: async () => ({
      data: [],
      meta: { page: 1, limit: 24, total: 0, totalPages: 0 },
    }),
    getPublicProductDetail: async () => {
      throw new AppError(404, 'NOT_FOUND', 'The requested product was not found.');
    },
    getRecommendations: async () => [],
  };
}

interface Surface {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startCatalogSurface(
  service: CatalogService,
  optionalViewer?: RequestHandler,
): Promise<Surface> {
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1/products', createCatalogRouter(() => service, optionalViewer));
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

test('GET /api/v1/products exposes parsed catalog query and collection envelope', async () => {
  let receivedQuery: unknown;
  const row = productRow();
  const service: CatalogService = {
    ...defaultCatalogService(),
    listPublicProducts: async (query) => {
      receivedQuery = query;
      return {
        data: [toPublicProductCard(row)],
        meta: { page: 1, limit: 5, total: 1, totalPages: 1 },
      };
    },
  };
  const surface = await startCatalogSurface(service);
  try {
    const response = await fetch(
      `${surface.baseUrl}/api/v1/products?q=%20ui%20kit%20&sort=price_asc&limit=5`,
      { headers: { 'X-Request-Id': 'catalog-list-test' } },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-request-id'), 'catalog-list-test');

    const body = (await response.json()) as {
      data: Array<{ id: string; title: string; cover: { url: string } | null }>;
      meta: { page: number; limit: number; total: number; totalPages: number };
    };
    assert.equal(body.data.length, 1);
    assert.equal(body.data[0]?.id, row._id.toHexString());
    assert.equal(body.data[0]?.cover?.url, 'https://cdn.example/preview-1.webp');
    assert.deepEqual(body.meta, { page: 1, limit: 5, total: 1, totalPages: 1 });
    assert.deepEqual(receivedQuery, { q: 'ui kit', sort: 'price_asc', page: 1, limit: 5 });
  } finally {
    await surface.close();
  }
});

test('GET /api/v1/products rejects invalid query with safe 400 envelope', async () => {
  let serviceCalls = 0;
  const service: CatalogService = {
    ...defaultCatalogService(),
    listPublicProducts: async () => {
      serviceCalls += 1;
      return { data: [], meta: { page: 1, limit: 24, total: 0, totalPages: 0 } };
    },
  };
  const surface = await startCatalogSurface(service);
  try {
    for (const query of [
      'limit=101',
      'unknown=1',
      'sort=popular',
      'page=0',
      'minPriceMinor=200&maxPriceMinor=100',
    ]) {
      const response = await fetch(`${surface.baseUrl}/api/v1/products?${query}`, {
        headers: { 'X-Request-Id': 'catalog-bad-query' },
      });
      assert.equal(response.status, 400, query);
      const body = (await response.json()) as {
        error: { code: string; message: string; details?: unknown[]; requestId: string };
      };
      assert.equal(body.error.code, 'VALIDATION_ERROR');
      assert.equal(body.error.message, 'Request validation failed.');
      assert.equal(body.error.requestId, 'catalog-bad-query');
      assert.ok(Array.isArray(body.error.details) && body.error.details.length > 0);
    }
    assert.equal(serviceCalls, 0);
  } finally {
    await surface.close();
  }
});

test('GET /api/v1/products/:slug validates slug, forwards viewer and maps not-found', async () => {
  const calls: Array<{ slug: string; principal: AuthenticatedPrincipal | undefined }> = [];
  const row = productRow();
  const service: CatalogService = {
    ...defaultCatalogService(),
    getPublicProductDetail: async (slug, principal) => {
      calls.push({ slug, principal });
      if (slug === 'missing-product') {
        throw new AppError(404, 'NOT_FOUND', 'The requested product was not found.');
      }
      return toPublicProductDetail(row, { owned: false });
    },
  };
  const testViewer: RequestHandler = (req, _res, next) => {
    if (req.get('X-Test-Principal') !== undefined) {
      req.principal = {
        userId: '67a000000000000000000001',
        role: 'buyer',
        sessionId: '67a000000000000000000002',
        blocked: false,
      };
    }
    next();
  };
  const surface = await startCatalogSurface(service, testViewer);
  try {
    const invalid = await fetch(`${surface.baseUrl}/api/v1/products/Bad_Slug`);
    assert.equal(invalid.status, 400);
    const invalidBody = (await invalid.json()) as { error: { code: string } };
    assert.equal(invalidBody.error.code, 'VALIDATION_ERROR');

    const ok = await fetch(`${surface.baseUrl}/api/v1/products/editorial-ui-kit`, {
      headers: { 'X-Test-Principal': 'buyer' },
    });
    assert.equal(ok.status, 200);
    const okBody = (await ok.json()) as {
      data: { id: string; viewer: { owned: boolean } | null };
    };
    assert.equal(okBody.data.id, row._id.toHexString());
    assert.deepEqual(okBody.data.viewer, { owned: false });
    assert.deepEqual(calls.at(-1)?.principal, {
      userId: '67a000000000000000000001',
      role: 'buyer',
      sessionId: '67a000000000000000000002',
      blocked: false,
    });

    const missing = await fetch(`${surface.baseUrl}/api/v1/products/missing-product`);
    assert.equal(missing.status, 404);
    const missingBody = (await missing.json()) as {
      error: { code: string; requestId: string };
    };
    assert.equal(missingBody.error.code, 'NOT_FOUND');
    assert.equal(typeof missingBody.error.requestId, 'string');
  } finally {
    await surface.close();
  }
});
