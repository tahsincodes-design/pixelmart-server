import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express, { type RequestHandler } from 'express';
import { ObjectId } from 'mongodb';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import { AppError } from '../../shared/errors.js';
import { verifyAdmin, type AuthRole, type AuthenticatedPrincipal } from '../auth/middleware.js';
import { toAdminCategory, toCategoryPublic, type CategoryDocument } from './categories.dto.js';
import {
  createCategoriesAdminRouter,
  createCategoriesPublicRouter,
  createCategoriesSellerRouter,
} from './categories.routes.js';
import {
  createCategoriesService,
  slugifyCategoryName,
  type CategoriesService,
} from './categories.service.js';
import {
  adminCategoryListQuerySchema,
  categoryIdParamsSchema,
  createCategoryBodySchema,
  createSellerCategoryBodySchema,
  deleteCategoryBodySchema,
  publicCategoryListQuerySchema,
  sellerCategoryListQuerySchema,
  updateCategoryBodySchema,
} from './categories.validator.js';

const adminIdHex = '67a000000000000000000001';
const categoryIdHex = '67b000000000000000000001';
const otherCategoryIdHex = '67b000000000000000000002';

const adminPrincipal: AuthenticatedPrincipal = {
  userId: adminIdHex,
  role: 'admin',
  sessionId: '67a000000000000000000003',
  blocked: false,
};

function categoryDoc(overrides: Partial<CategoryDocument> = {}): CategoryDocument {
  return {
    _id: new ObjectId(categoryIdHex),
    name: 'UI Kits',
    slug: 'ui-kits',
    description: 'Ready-to-use interface kits.',
    active: true,
    createdBy: new ObjectId(adminIdHex),
    updatedBy: new ObjectId(adminIdHex),
    lastChangeReason: null,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-02T10:00:00.000Z'),
    deletedAt: null,
    deletedBy: null,
    deleteReason: null,
    schemaVersion: 1,
    ...overrides,
  };
}

test('category validators enforce create defaults, normalization, bounds and strict bodies', () => {
  const created = createCategoryBodySchema.parse({
    name: '  UI Kits  ',
    slug: '  UI-Kits  ',
    description: '  Ready-to-use kits  ',
  });
  assert.deepEqual(created, {
    name: 'UI Kits',
    slug: 'ui-kits',
    description: 'Ready-to-use kits',
    active: true,
  });

  assert.equal(
    createCategoryBodySchema.parse({ name: 'AB', slug: 'ab', active: false }).active,
    false,
  );

  const invalidCreate: unknown[] = [
    {},
    { name: ' A ', slug: 'ab' },
    { name: 'x'.repeat(61), slug: 'ab' },
    { name: 'Valid', slug: 'Bad_Slug' },
    { name: 'Valid', slug: 'ab--cd' },
    { name: 'Valid', slug: 'ab', description: '' },
    { name: 'Valid', slug: 'ab', description: 'x'.repeat(501) },
    { name: 'Valid', slug: 'ab', active: 'true' },
    { name: 'Valid', slug: 'ab', createdBy: adminIdHex },
    { name: 'Valid', slug: 'ab', deletedAt: null },
  ];
  for (const input of invalidCreate) {
    assert.equal(createCategoryBodySchema.safeParse(input).success, false, JSON.stringify(input));
  }
});

test('category validators enforce update, delete, params and list query rules', () => {
  assert.deepEqual(updateCategoryBodySchema.parse({ active: false, reason: '  Pause  ' }), {
    active: false,
    reason: 'Pause',
  });
  assert.deepEqual(
    updateCategoryBodySchema.parse({ slug: ' UI-Kits ' }),
    { slug: 'ui-kits' },
  );

  assert.deepEqual(
    updateCategoryBodySchema.parse({ slug: ' UI-Kits ', reason: '   ' }),
    { slug: 'ui-kits', reason: '' },
  );
  assert.deepEqual(updateCategoryBodySchema.parse({ reason: 'Governance note' }), {
    reason: 'Governance note',
  });

  const invalidUpdates: unknown[] = [
    {},
    { name: 'Valid', updatedBy: adminIdHex },
    { name: 'Valid', deletedAt: new Date() },
    { active: true, reason: 'x'.repeat(501) },
    { description: '   ' },
    { slug: 'Bad Slug' },
  ];
  for (const input of invalidUpdates) {
    assert.equal(updateCategoryBodySchema.safeParse(input).success, false, JSON.stringify(input));
  }

  assert.deepEqual(deleteCategoryBodySchema.parse({ reason: '  Unused  ' }), {
    reason: 'Unused',
  });
  for (const input of [{}, { reason: '  ' }, { reason: 'x'.repeat(501) }, { reason: 'ok', extra: 1 }]) {
    assert.equal(deleteCategoryBodySchema.safeParse(input).success, false, JSON.stringify(input));
  }

  assert.deepEqual(categoryIdParamsSchema.parse({ id: categoryIdHex }), { id: categoryIdHex });
  for (const id of [
    '67B000000000000000000001',
    '67b00000000000000000001',
    'not-an-object-id',
    `${categoryIdHex}0`,
  ]) {
    assert.equal(categoryIdParamsSchema.safeParse({ id }).success, false, id);
  }

  assert.deepEqual(publicCategoryListQuerySchema.parse({}), { page: 1, limit: 20 });
  assert.deepEqual(publicCategoryListQuerySchema.parse({ page: '2', limit: '100' }), {
    page: 2,
    limit: 100,
  });
  for (const input of [
    { q: 'ui' },
    { active: 'true' },
    { page: '0' },
    { limit: '101' },
    { limit: '1.5' },
    { page: '' },
    { unknown: '1' },
  ]) {
    assert.equal(publicCategoryListQuerySchema.safeParse(input).success, false, JSON.stringify(input));
  }

  assert.deepEqual(
    adminCategoryListQuerySchema.parse({ q: '  ui  ', active: 'false', page: '2', limit: '5' }),
    { q: 'ui', active: false, page: 2, limit: 5 },
  );
  const whitespaceQ = adminCategoryListQuerySchema.parse({ q: '   ' });
  assert.equal(whitespaceQ.q, undefined);
  assert.equal(adminCategoryListQuerySchema.parse({ active: 'true' }).active, true);
  for (const input of [
    { active: '1' },
    { active: 'yes' },
    { q: 'x'.repeat(101) },
    { sort: 'name' },
    { limit: '0' },
    { limit: '101' },
  ]) {
    assert.equal(adminCategoryListQuerySchema.safeParse(input).success, false, JSON.stringify(input));
  }
});

test('category DTOs allowlist public and admin fields', () => {
  const doc = categoryDoc({
    lastChangeReason: 'Reviewed',
    deletedAt: new Date('2026-12-03T10:00:00.000Z'),
    deletedBy: new ObjectId(adminIdHex),
    deleteReason: 'Old note',
  });

  const publicDto = toCategoryPublic(doc);
  assert.deepEqual(Object.keys(publicDto).sort(), ['description', 'id', 'name', 'slug']);
  assert.deepEqual(publicDto, {
    id: categoryIdHex,
    name: 'UI Kits',
    slug: 'ui-kits',
    description: 'Ready-to-use interface kits.',
  });
  assert.doesNotMatch(JSON.stringify(publicDto), /active|createdBy|updatedBy|deleted|schemaVersion/);

  const adminDto = toAdminCategory(doc);
  assert.deepEqual(Object.keys(adminDto).sort(), [
    'active',
    'createdAt',
    'createdBy',
    'description',
    'id',
    'lastChangeReason',
    'name',
    'slug',
    'updatedAt',
    'updatedBy',
  ]);
  assert.equal(adminDto.lastChangeReason, 'Reviewed');
  assert.equal(adminDto.createdAt, '2026-12-01T10:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(adminDto), /deletedAt|deletedBy|deleteReason|schemaVersion/);

  assert.equal(toCategoryPublic(categoryDoc({ description: undefined })).description, '');
  assert.equal(toCategoryPublic(categoryDoc({ description: null })).description, '');
});

interface CapturedList {
  filter?: Record<string, unknown>;
  projection?: Record<string, unknown>;
  sort?: Record<string, unknown>;
  skip?: number;
  limit?: number;
}

interface FakeCategoriesDbHandlers {
  findCategories?: (capture: CapturedList) => CategoryDocument[];
  countCategories?: (filter: Record<string, unknown>) => number;
  findCategory?: (
    filter: Record<string, unknown>,
    options: unknown,
  ) => CategoryDocument | null;
  insertCategory?: (doc: CategoryDocument) => ObjectId;
  updateCategory?: (
    filter: Record<string, unknown>,
    update: { $set: Record<string, unknown> },
    options: unknown,
  ) => CategoryDocument | null;
  countProducts?: (filter: Record<string, unknown>) => number;
}

function createFakeCategoriesDb(handlers: FakeCategoriesDbHandlers = {}) {
  const calls = {
    findCategories: [] as CapturedList[],
    countCategories: [] as Record<string, unknown>[],
    findCategory: [] as Array<{ filter: Record<string, unknown>; options: unknown }>,
    insertCategory: [] as CategoryDocument[],
    updateCategory: [] as Array<{
      filter: Record<string, unknown>;
      update: { $set: Record<string, unknown> };
      options: unknown;
    }>,
    countProducts: [] as Record<string, unknown>[],
  };

  const db = {
    collection(name: string) {
      if (name === 'products') {
        return {
          countDocuments: async (filter: Record<string, unknown>) => {
            calls.countProducts.push(filter);
            return handlers.countProducts ? handlers.countProducts(filter) : 0;
          },
        };
      }
      if (name !== 'categories') throw new Error(`Unexpected collection: ${name}`);
      return {
        find(filter: Record<string, unknown>, options?: { projection?: Record<string, unknown> }) {
          const capture: CapturedList = { filter, projection: options?.projection };
          calls.findCategories.push(capture);
          const chain = {
            sort(sort: Record<string, unknown>) {
              capture.sort = sort;
              return chain;
            },
            skip(skip: number) {
              capture.skip = skip;
              return chain;
            },
            limit(limit: number) {
              capture.limit = limit;
              return chain;
            },
            async toArray() {
              return handlers.findCategories ? handlers.findCategories(capture) : [];
            },
          };
          return chain;
        },
        countDocuments: async (filter: Record<string, unknown>) => {
          calls.countCategories.push(filter);
          return handlers.countCategories ? handlers.countCategories(filter) : 0;
        },
        findOne: async (filter: Record<string, unknown>, options?: unknown) => {
          calls.findCategory.push({ filter, options });
          return handlers.findCategory ? handlers.findCategory(filter, options) : null;
        },
        insertOne: async (doc: CategoryDocument) => {
          calls.insertCategory.push(doc);
          return {
            insertedId: handlers.insertCategory
              ? handlers.insertCategory(doc)
              : doc._id ?? new ObjectId(categoryIdHex),
          };
        },
        findOneAndUpdate: async (
          filter: Record<string, unknown>,
          update: { $set: Record<string, unknown> },
          options?: unknown,
        ) => {
          calls.updateCategory.push({ filter, update, options });
          return handlers.updateCategory
            ? handlers.updateCategory(filter, update, options)
            : null;
        },
      };
    },
  };

  return { db: db as unknown as import('mongodb').Db, calls };
}

test('admin category list reads active filter and returns paginated admin DTOs', async () => {
  let findCapture: CapturedList | undefined;
  const deletedCategory = categoryDoc({
    _id: new ObjectId(otherCategoryIdHex),
    name: 'Deleted',
    slug: 'deleted',
    deletedAt: new Date(),
  });
  const { db, calls } = createFakeCategoriesDb({
    findCategories: (capture) => {
      findCapture = capture;
      return [categoryDoc(), deletedCategory];
    },
    countCategories: () => 7,
  });
  const service = createCategoriesService(db);

  const result = await service.listAdmin(
    adminPrincipal,
    adminCategoryListQuerySchema.parse({ q: 'ui.kit', active: 'false', page: '2', limit: '3' }),
  );

  assert.equal(result.data.length, 2);
  assert.deepEqual(result.meta, { page: 2, limit: 3, total: 7, totalPages: 3 });
  assert.equal(result.data[0]?.id, categoryIdHex);
  assert.equal('deletedAt' in (result.data[0] as object), false);

  const findFilter = findCapture?.filter;
  assert.ok(findFilter);
  assert.equal(findFilter.deletedAt, null);
  assert.equal(findFilter.active, false);
  assert.deepEqual(Object.keys(findFilter).sort(), ['$or', 'active', 'deletedAt']);
  const or = findFilter.$or as Array<{ name?: RegExp; slug?: RegExp }>;
  assert.equal(or.length, 2);
  assert.equal(or[0]?.name?.test('UI.Kits Pro'), true);
  assert.equal(or[0]?.name?.test('Super UI.Kits'), true);
  assert.equal(or[1]?.slug?.test('ui.kits'), true);
  assert.equal(or[0]?.name?.test('UIxKits'), false);
  assert.deepEqual(findCapture?.sort, { name: 1, _id: 1 });
  assert.equal(findCapture?.skip, 3);
  assert.equal(findCapture?.limit, 3);
  assert.deepEqual(Object.keys(findCapture?.projection ?? {}).sort(), [
    '_id',
    'active',
    'createdAt',
    'createdBy',
    'description',
    'lastChangeReason',
    'name',
    'slug',
    'updatedAt',
    'updatedBy',
  ]);
  assert.deepEqual(calls.countCategories, [findFilter]);
});

test('public category list returns active non-deleted categories in name order', async () => {
  let findCapture: CapturedList | undefined;
  const { db } = createFakeCategoriesDb({
    findCategories: (capture) => {
      findCapture = capture;
      return [
        categoryDoc({
          _id: new ObjectId(otherCategoryIdHex),
          name: 'Deleted',
          slug: 'deleted',
          deletedAt: new Date(),
          active: true,
        }),
        categoryDoc(),
      ];
    },
    countCategories: () => 25,
  });
  const service = createCategoriesService(db);

  const result = await service.listPublic(
    publicCategoryListQuerySchema.parse({ page: '2', limit: '10' }),
  );

  assert.deepEqual(findCapture?.filter, { active: true, deletedAt: null });
  assert.deepEqual(findCapture?.sort, { name: 1, _id: 1 });
  assert.equal(findCapture?.skip, 10);
  assert.equal(findCapture?.limit, 10);
  assert.deepEqual(Object.keys(findCapture?.projection ?? {}).sort(), [
    '_id',
    'description',
    'name',
    'slug',
  ]);
  assert.deepEqual(result.meta, { page: 2, limit: 10, total: 25, totalPages: 3 });
  assert.equal(result.data.length, 2);
  assert.deepEqual(Object.keys(result.data[0] ?? {}).sort(), [
    'description',
    'id',
    'name',
    'slug',
  ]);
});

test('seller category lookup matches partial names and slugs and returns only existing active categories', async () => {
  let captured: Record<string, unknown> | undefined;
  const { db } = createFakeCategoriesDb({
    findCategories: (request) => { captured = request.filter; return [categoryDoc()]; },
    countCategories: () => 1,
  });
  const seller: AuthenticatedPrincipal = { ...adminPrincipal, role: 'seller' };
  const result = await createCategoriesService(db).listSeller(seller, sellerCategoryListQuerySchema.parse({ q: 'kit', page: '1', limit: '20' }));
  assert.equal(result.data.length, 1);
  assert.deepEqual(captured?.active, true);
  assert.deepEqual(captured?.deletedAt, null);
  const clauses = captured?.$or as Array<{ name?: RegExp; slug?: RegExp }>;
  assert.equal(clauses[0]?.name?.test('UI Kits'), true);
  assert.equal(clauses[0]?.name?.test('Product Kits'), true);
  assert.equal(clauses[1]?.slug?.test('ui-kits'), true);
});

test('admin list returns empty page with zero totalPages', async () => {
  const { db } = createFakeCategoriesDb();
  const result = await createCategoriesService(db).listAdmin(
    adminPrincipal,
    adminCategoryListQuerySchema.parse({}),
  );
  assert.deepEqual(result, {
    data: [],
    meta: { page: 1, limit: 20, total: 0, totalPages: 0 },
  });
});

test('category creation persists server audit fields and normalized input', async () => {
  let insertedDoc: CategoryDocument | undefined;
  const { db, calls } = createFakeCategoriesDb({
    insertCategory: (doc) => {
      insertedDoc = doc;
      return new ObjectId(categoryIdHex);
    },
  });
  const service = createCategoriesService(db);
  const created = await service.createCategory(
    adminPrincipal,
    createCategoryBodySchema.parse({
      name: '  UI   Kits  ',
      slug: '  UI-Kits  ',
      description: '  Interface kits  ',
    }),
  );

  assert.ok(insertedDoc);
  assert.equal(Object.hasOwn(insertedDoc, '_id'), false);
  assert.equal(insertedDoc.name, 'UI Kits');
  assert.equal(insertedDoc.slug, 'ui-kits');
  assert.equal(insertedDoc.description, 'Interface kits');
  assert.equal(insertedDoc.active, true);
  assert.equal(insertedDoc.createdBy.toHexString(), adminIdHex);
  assert.equal(insertedDoc.updatedBy.toHexString(), adminIdHex);
  assert.equal(insertedDoc.lastChangeReason, null);
  assert.equal(insertedDoc.deletedAt, null);
  assert.equal(insertedDoc.deletedBy, null);
  assert.equal(insertedDoc.deleteReason, null);
  assert.equal(insertedDoc.schemaVersion, 1);
  assert.ok(insertedDoc.createdAt instanceof Date);
  assert.ok(insertedDoc.updatedAt instanceof Date);
  assert.equal(insertedDoc.createdAt.getTime(), insertedDoc.updatedAt.getTime());

  assert.deepEqual(Object.keys(created).sort(), [
    'active',
    'createdAt',
    'createdBy',
    'description',
    'id',
    'lastChangeReason',
    'name',
    'slug',
    'updatedAt',
    'updatedBy',
  ]);
  assert.equal(created.id, categoryIdHex);
  assert.equal(created.createdBy, adminIdHex);
  assert.equal(created.updatedBy, adminIdHex);

  assert.equal(calls.findCategory.length, 2);
  assert.deepEqual(calls.findCategory.map((call) => Object.keys(call.filter)), [
    ['slug'],
    ['name', 'deletedAt'],
  ]);

  const inactive = await createCategoriesService(
    createFakeCategoriesDb({}).db,
  ).createCategory(
    adminPrincipal,
    createCategoryBodySchema.parse({ name: 'New', slug: 'new', active: false }),
  );
  assert.equal(inactive.active, false);
});

test('category creation returns 409 CONFLICT for duplicate slug/name and index races', async () => {
  const duplicateSlug = createCategoryBodySchema.parse({ name: 'Other', slug: 'ui-kits' });
  const { db: slugDb, calls: slugCalls } = createFakeCategoriesDb({
    findCategory: (filter) =>
      'slug' in filter
        ? categoryDoc({ _id: new ObjectId(otherCategoryIdHex) })
        : null,
  });
  await assert.rejects(
    () => createCategoriesService(slugDb).createCategory(adminPrincipal, duplicateSlug),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'CONFLICT',
  );
  assert.equal(slugCalls.insertCategory.length, 0);

  const { db: nameDb, calls: nameCalls } = createFakeCategoriesDb({
    findCategory: (filter) =>
      'name' in filter
        ? categoryDoc({ _id: new ObjectId(otherCategoryIdHex) })
        : null,
  });
  await assert.rejects(
    () =>
      createCategoriesService(nameDb).createCategory(
        adminPrincipal,
        createCategoryBodySchema.parse({ name: 'UI Kits', slug: 'ui-kits-2' }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'CONFLICT',
  );
  assert.equal(nameCalls.insertCategory.length, 0);

  const duplicateKey = Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
  const { db: raceDb } = createFakeCategoriesDb({
    findCategory: () => null,
    insertCategory: () => {
      throw duplicateKey;
    },
  });
  await assert.rejects(
    () =>
      createCategoriesService(raceDb).createCategory(
        adminPrincipal,
        createCategoryBodySchema.parse({ name: 'UI Kits', slug: 'ui-kits' }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'CONFLICT',
  );
});

test('category mutations reject non-admin and blocked principals before touching the database', async () => {
  const service = createCategoriesService(
    createFakeCategoriesDb({
      findCategory: () => {
        throw new Error('database should not be called');
      },
    }).db,
  );
  const body = createCategoryBodySchema.parse({ name: 'UI Kits', slug: 'ui-kits' });
  const update = updateCategoryBodySchema.parse({ active: false });

  const buyer: AuthenticatedPrincipal = { ...adminPrincipal, role: 'buyer' };
  const seller: AuthenticatedPrincipal = { ...adminPrincipal, role: 'seller' };
  const blockedAdmin: AuthenticatedPrincipal = { ...adminPrincipal, blocked: true };

  for (const principal of [buyer, seller]) {
    await assert.rejects(
      () => service.createCategory(principal, body),
      (error: unknown) =>
        error instanceof AppError && error.statusCode === 403 && error.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => service.updateCategory(principal, categoryIdHex, update),
      (error: unknown) =>
        error instanceof AppError && error.statusCode === 403 && error.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => service.deleteCategory(principal, categoryIdHex, { reason: 'Unused' }),
      (error: unknown) =>
        error instanceof AppError && error.statusCode === 403 && error.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () =>
        service.listAdmin(
          principal,
          adminCategoryListQuerySchema.parse({}),
        ),
      (error: unknown) =>
        error instanceof AppError && error.statusCode === 403 && error.code === 'FORBIDDEN',
    );
  }

  await assert.rejects(
    () => service.createCategory(blockedAdmin, body),
    (error: unknown) =>
      error instanceof AppError &&
      error.statusCode === 403 &&
      error.code === 'ACCOUNT_BLOCKED',
  );
});

test('category update applies whitelisted fields with audit metadata and conflict checks', async () => {
  let updatedDoc: CategoryDocument | undefined;
  const { db, calls } = createFakeCategoriesDb({
    findCategory: (filter) => {
      if (filter._id instanceof ObjectId) return categoryDoc();
      if (typeof filter.slug === 'string') {
        return categoryDoc({ _id: new ObjectId(otherCategoryIdHex), slug: filter.slug });
      }
      if (typeof filter.name === 'string') return null;
      return null;
    },
    updateCategory: (_filter, update) => {
      updatedDoc = categoryDoc(update.$set);
      return updatedDoc;
    },
  });
  const service = createCategoriesService(db);

  const result = await service.updateCategory(
    adminPrincipal,
    categoryIdHex,
    updateCategoryBodySchema.parse({
      name: '  New Name  ',
      active: false,
      reason: '  Temporarily hidden  ',
    }),
  );

  const updateCall = calls.updateCategory[0];
  assert.ok(updateCall);
  assert.deepEqual(updateCall.filter, {
    _id: new ObjectId(categoryIdHex),
    deletedAt: null,
  });
  assert.deepEqual(updateCall.options, { returnDocument: 'after' });
  assert.equal(updateCall.update.$set.name, 'New Name');
  assert.equal(updateCall.update.$set.active, false);
  assert.equal(updateCall.update.$set.lastChangeReason, 'Temporarily hidden');
  assert.equal(
    (updateCall.update.$set.updatedBy as ObjectId).toHexString(),
    adminIdHex,
  );
  assert.ok(updateCall.update.$set.updatedAt instanceof Date);
  assert.deepEqual(Object.keys(updateCall.update.$set).sort(), [
    'active',
    'lastChangeReason',
    'name',
    'updatedAt',
    'updatedBy',
  ]);
  assert.equal(result.name, 'New Name');
  assert.equal(result.active, false);
  assert.equal(result.lastChangeReason, 'Temporarily hidden');
  assert.equal(result.createdAt, '2026-12-01T10:00:00.000Z');
  assert.equal(updatedDoc?.slug, 'ui-kits');
});

test('category update accepts keeping its own slug and rejects conflicts or missing rows', async () => {
  const { db, calls } = createFakeCategoriesDb({
    findCategory: (filter) => {
      if (filter._id !== undefined) return categoryDoc();
      if (filter.slug === 'ui-kits') return categoryDoc();
      if (filter.name === 'Taken') return categoryDoc({ _id: new ObjectId(otherCategoryIdHex) });
      return null;
    },
    updateCategory: (_filter, update) => categoryDoc({ ...update.$set, slug: 'ui-kits' }),
  });
  const service = createCategoriesService(db);

  const renamedSlug = await service.updateCategory(
    adminPrincipal,
    categoryIdHex,
    updateCategoryBodySchema.parse({ slug: 'ui-kits' }),
  );
  assert.equal(renamedSlug.slug, 'ui-kits');

  const { db: slugDb } = createFakeCategoriesDb({
    findCategory: (filter) =>
      filter._id !== undefined
        ? categoryDoc()
        : filter.slug === 'taken-slug'
          ? categoryDoc({ _id: new ObjectId(otherCategoryIdHex), slug: 'taken-slug' })
          : null,
  });
  await assert.rejects(
    () =>
      createCategoriesService(slugDb).updateCategory(
        adminPrincipal,
        categoryIdHex,
        updateCategoryBodySchema.parse({ slug: 'taken-slug' }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'CONFLICT',
  );

  await assert.rejects(
    () =>
      service.updateCategory(
        adminPrincipal,
        categoryIdHex,
        updateCategoryBodySchema.parse({ name: 'Taken' }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'CONFLICT',
  );

  const duplicateKey = Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
  const { db: raceDb } = createFakeCategoriesDb({
    findCategory: (filter) => (filter._id !== undefined ? categoryDoc() : null),
    updateCategory: () => {
      throw duplicateKey;
    },
  });
  await assert.rejects(
    () =>
      createCategoriesService(raceDb).updateCategory(
        adminPrincipal,
        categoryIdHex,
        updateCategoryBodySchema.parse({ slug: 'brand-new' }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'CONFLICT',
  );

  const { db: missingDb } = createFakeCategoriesDb({ findCategory: () => null });
  await assert.rejects(
    () =>
      createCategoriesService(missingDb).updateCategory(
        adminPrincipal,
        categoryIdHex,
        updateCategoryBodySchema.parse({ active: false }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 404 && error.code === 'NOT_FOUND',
  );

  const { db: raceMissingDb } = createFakeCategoriesDb({
    findCategory: () => categoryDoc(),
    updateCategory: () => null,
  });
  await assert.rejects(
    () =>
      createCategoriesService(raceMissingDb).updateCategory(
        adminPrincipal,
        categoryIdHex,
        updateCategoryBodySchema.parse({ active: false }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 404 && error.code === 'NOT_FOUND',
  );

  // Keeping the same slug performs no conflict-rejection update path above.
  assert.ok(calls.updateCategory.length >= 1);
});

test('category deletion refuses any product reference with 409 CATEGORY_IN_USE and no write', async () => {
  const reasons: Array<{ inUse: number; existing: boolean }> = [
    { inUse: 1, existing: true },
    { inUse: 99, existing: true },
  ];
  for (const { inUse, existing } of reasons) {
    const { db, calls } = createFakeCategoriesDb({
      findCategory: (filter) =>
        existing && filter.deletedAt === null ? categoryDoc() : null,
      countProducts: (filter) => {
        assert.deepEqual(filter, { categoryId: new ObjectId(categoryIdHex) });
        return inUse;
      },
    });
    await assert.rejects(
      () =>
        createCategoriesService(db).deleteCategory(adminPrincipal, categoryIdHex, {
          reason: 'Unused category',
        }),
      (error: unknown) =>
        error instanceof AppError &&
        error.statusCode === 409 &&
        error.code === 'CATEGORY_IN_USE',
    );
    assert.equal(calls.updateCategory.length, 0);
  }

  const { db: missingDb } = createFakeCategoriesDb({ findCategory: () => null });
  await assert.rejects(
    () =>
      createCategoriesService(missingDb).deleteCategory(adminPrincipal, categoryIdHex, {
        reason: 'Unused',
      }),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 404 && error.code === 'NOT_FOUND',
  );
});

test('category deletion soft-deletes with active=false and audit fields', async () => {
  const { db, calls } = createFakeCategoriesDb({
    findCategory: (filter) => (filter.deletedAt === null ? categoryDoc() : null),
    countProducts: () => 0,
    updateCategory: (_filter, update) => categoryDoc(update.$set),
  });

  await createCategoriesService(db).deleteCategory(
    adminPrincipal,
    categoryIdHex,
    deleteCategoryBodySchema.parse({ reason: '  No longer offered  ' }),
  );

  const updateCall = calls.updateCategory[0];
  assert.ok(updateCall);
  assert.deepEqual(updateCall.filter, {
    _id: new ObjectId(categoryIdHex),
    deletedAt: null,
  });
  assert.equal(updateCall.update.$set.active, false);
  assert.ok(updateCall.update.$set.deletedAt instanceof Date);
  assert.equal(
    (updateCall.update.$set.deletedBy as ObjectId).toHexString(),
    adminIdHex,
  );
  assert.equal(updateCall.update.$set.deleteReason, 'No longer offered');
  assert.equal(
    (updateCall.update.$set.updatedBy as ObjectId).toHexString(),
    adminIdHex,
  );
  assert.ok(updateCall.update.$set.updatedAt instanceof Date);
  assert.deepEqual(Object.keys(updateCall.update.$set).sort(), [
    'active',
    'deleteReason',
    'deletedAt',
    'deletedBy',
    'updatedAt',
    'updatedBy',
  ]);
});

const sellerPrincipal: AuthenticatedPrincipal = {
  userId: '67a000000000000000000005',
  role: 'seller',
  sessionId: '67a000000000000000000006',
  blocked: false,
};

test('seller category submission validates name, optional description and strict bodies', () => {
  assert.deepEqual(
    createSellerCategoryBodySchema.parse({
      name: '  Hand Lettering  ',
      description: '  Custom lettering kits  ',
    }),
    { name: 'Hand Lettering', description: 'Custom lettering kits' },
  );
  assert.deepEqual(createSellerCategoryBodySchema.parse({ name: 'AB' }), { name: 'AB' });

  for (const input of [
    {},
    { name: ' A ' },
    { name: 'x'.repeat(61) },
    { name: 'Valid', description: '' },
    { name: 'Valid', description: 'x'.repeat(301) },
    { name: 'Valid', slug: 'taken-over' },
    { name: 'Valid', active: false },
    { name: 'Valid', createdBy: sellerPrincipal.userId },
  ]) {
    assert.equal(
      createSellerCategoryBodySchema.safeParse(input).success,
      false,
      JSON.stringify(input),
    );
  }
  assert.equal(slugifyCategoryName('  Café & Créative — Ideas!  '), 'cafe-creative-ideas');
  assert.equal(slugifyCategoryName('???'), '');
  assert.equal(slugifyCategoryName('a'.repeat(80)).length, 60);
});

test('seller category creation derives a unique slug and records seller audit fields', async () => {
  let insertedDoc: CategoryDocument | undefined;
  const { db, calls } = createFakeCategoriesDb({
    findCategory: () => null,
    insertCategory: (doc) => {
      insertedDoc = doc;
      return new ObjectId(otherCategoryIdHex);
    },
  });
  const service = createCategoriesService(db);
  const created = await service.createSellerCategory(
    sellerPrincipal,
    createSellerCategoryBodySchema.parse({
      name: '  Hand Lettering  ',
      description: '  Custom lettering kits  ',
    }),
  );

  assert.ok(insertedDoc);
  assert.equal(insertedDoc.name, 'Hand Lettering');
  assert.equal(insertedDoc.slug, 'hand-lettering');
  assert.equal(insertedDoc.description, 'Custom lettering kits');
  assert.equal(insertedDoc.active, true);
  assert.equal(insertedDoc.createdBy.toHexString(), sellerPrincipal.userId);
  assert.equal(insertedDoc.updatedBy.toHexString(), sellerPrincipal.userId);
  assert.equal(insertedDoc.lastChangeReason, 'Added by seller');
  assert.equal(insertedDoc.deletedAt, null);
  assert.deepEqual(created, {
    id: otherCategoryIdHex,
    name: 'Hand Lettering',
    slug: 'hand-lettering',
    description: 'Custom lettering kits',
  });
  assert.equal(calls.insertCategory.length, 1);
});

test('seller category creation rejects duplicate names case-insensitively and suffixes colliding slugs', async () => {
  let sawNameRegex = false;
  const duplicateNameDb = createFakeCategoriesDb({
    findCategory: (filter) => {
      if (filter.name instanceof RegExp) {
        sawNameRegex = true;
        assert.equal(filter.name.test('hand lettering'), true);
        assert.equal(filter.name.test('Hand Lettering Pro'), false);
        return categoryDoc({ name: 'Hand Lettering', slug: 'hand-lettering' });
      }
      return null;
    },
  });
  await assert.rejects(
    () =>
      createCategoriesService(duplicateNameDb.db).createSellerCategory(
        sellerPrincipal,
        createSellerCategoryBodySchema.parse({ name: 'Hand Lettering' }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'CONFLICT',
  );
  assert.equal(sawNameRegex, true);
  assert.equal(duplicateNameDb.calls.insertCategory.length, 0);

  let insertedDoc: CategoryDocument | undefined;
  const slugCollisionDb = createFakeCategoriesDb({
    findCategory: (filter) => {
      if (filter.name instanceof RegExp) return null;
      if (filter.slug === 'hand-lettering' || filter.slug === 'hand-lettering-2') {
        return categoryDoc({ slug: String(filter.slug) });
      }
      return null;
    },
    insertCategory: (doc) => {
      insertedDoc = doc;
      return new ObjectId(otherCategoryIdHex);
    },
  });
  const created = await createCategoriesService(slugCollisionDb.db).createSellerCategory(
    sellerPrincipal,
    createSellerCategoryBodySchema.parse({ name: 'Hand Lettering' }),
  );
  assert.equal(created.slug, 'hand-lettering-3');
  assert.equal(insertedDoc?.slug, 'hand-lettering-3');
});

test('seller category creation rejects unusable names and non-seller principals before writing', async () => {
  const unusedDb = createFakeCategoriesDb({
    findCategory: () => {
      throw new Error('database should not be called');
    },
  });
  const service = createCategoriesService(unusedDb.db);

  await assert.rejects(
    () =>
      service.createSellerCategory(
        sellerPrincipal,
        createSellerCategoryBodySchema.parse({ name: '✨✨' }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 400 && error.code === 'VALIDATION_ERROR',
  );

  for (const principal of [
    adminPrincipal,
    { ...sellerPrincipal, role: 'buyer' as const },
    { ...sellerPrincipal, blocked: true },
  ]) {
    await assert.rejects(
      () =>
        service.createSellerCategory(
          principal,
          createSellerCategoryBodySchema.parse({ name: 'Hand Lettering' }),
        ),
      (error: unknown) =>
        error instanceof AppError &&
        error.statusCode === 403 &&
        ['FORBIDDEN', 'ACCOUNT_BLOCKED'].includes(error.code),
    );
  }

  const duplicateKey = Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
  const raceDb = createFakeCategoriesDb({
    findCategory: () => null,
    insertCategory: () => {
      throw duplicateKey;
    },
  });
  await assert.rejects(
    () =>
      createCategoriesService(raceDb.db).createSellerCategory(
        sellerPrincipal,
        createSellerCategoryBodySchema.parse({ name: 'Hand Lettering' }),
      ),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'CONFLICT',
  );
});

test('seller category route enforces seller role and exposes only the public category DTO', async () => {
  let receivedInput: unknown;
  const service: CategoriesService = {
    ...defaultCategoriesService(),
    createSellerCategory: async (_principal, input) => {
      receivedInput = input;
      return toCategoryPublic(
        categoryDoc({ _id: new ObjectId(otherCategoryIdHex), name: 'Hand Lettering', slug: 'hand-lettering' }),
      );
    },
  };
  const authenticate: RequestHandler = (req, _res, next) => {
    const role = req.get('x-test-role') === 'buyer' ? 'buyer' : 'seller';
    req.principal = { ...sellerPrincipal, role };
    next();
  };
  const authorizeSeller: RequestHandler = (req, _res, next) => {
    if (req.principal?.role !== 'seller') {
      next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action.'));
      return;
    }
    next();
  };
  const app = express();
  app.use(requestContext);
  app.use(express.json());
  app.use(
    '/api/v1/seller/categories',
    createCategoriesSellerRouter(() => service, { authenticate, authorizeSeller }),
  );
  app.use(notFoundHandler);
  app.use(errorHandler);

  const surface = await startSurface(app);
  try {
    const matches = await fetch(`${surface.baseUrl}/api/v1/seller/categories?q=hand`);
    assert.equal(matches.status, 200);
    assert.deepEqual(await matches.json(), { data: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0 } });
    const buyerSearch = await fetch(`${surface.baseUrl}/api/v1/seller/categories?q=hand`, { headers: { 'x-test-role': 'buyer' } });
    assert.equal(buyerSearch.status, 403);

    const created = await fetch(`${surface.baseUrl}/api/v1/seller/categories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '  Hand Lettering  ', description: 'Custom lettering kits' }),
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { data: Record<string, unknown> };
    assert.equal(createdBody.data.name, 'Hand Lettering');
    assert.equal(createdBody.data.slug, 'hand-lettering');
    assert.deepEqual(Object.keys(createdBody.data).sort(), ['description', 'id', 'name', 'slug']);
    assert.deepEqual(receivedInput, {
      name: 'Hand Lettering',
      description: 'Custom lettering kits',
    });

    const forbidden = await fetch(`${surface.baseUrl}/api/v1/seller/categories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-role': 'buyer' },
      body: JSON.stringify({ name: 'Not Allowed' }),
    });
    assert.equal(forbidden.status, 403);

    const invalid = await fetch(`${surface.baseUrl}/api/v1/seller/categories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Valid', active: false }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    await surface.close();
  }
});

function defaultCategoriesService(): CategoriesService {
  return {
    listPublic: async () => ({ data: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0 } }),
    listSeller: async () => ({ data: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0 } }),
    listAdmin: async () => ({ data: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0 } }),
    createCategory: async () => toAdminCategory(categoryDoc()),
    createSellerCategory: async () => toCategoryPublic(categoryDoc()),
    updateCategory: async () => toAdminCategory(categoryDoc()),
    deleteCategory: async () => undefined,
  };
}

test('public categories route returns a valid empty collection when no active categories exist', async () => {
  const app = express();
  app.use(requestContext);
  app.use('/api/v1/categories', createCategoriesPublicRouter(defaultCategoriesService));
  app.use(notFoundHandler);
  app.use(errorHandler);

  const surface = await startSurface(app);
  try {
    const response = await fetch(`${surface.baseUrl}/api/v1/categories`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      data: [],
      meta: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });
  } finally {
    await surface.close();
  }
});

test('public categories route preserves the unavailable error when its database is unavailable', async () => {
  const service: CategoriesService = {
    ...defaultCategoriesService(),
    listPublic: async () => {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Database is unavailable.');
    },
  };
  const app = express();
  app.use(requestContext);
  app.use('/api/v1/categories', createCategoriesPublicRouter(() => service));
  app.use(notFoundHandler);
  app.use(errorHandler);

  const surface = await startSurface(app);
  try {
    const response = await fetch(`${surface.baseUrl}/api/v1/categories`);
    assert.equal(response.status, 503);
    const body = (await response.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    assert.equal(body.error.code, 'SERVICE_UNAVAILABLE');
    assert.equal(body.error.message, 'Database is unavailable.');
    assert.equal(typeof body.error.requestId, 'string');
  } finally {
    await surface.close();
  }
});

interface Surface {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startSurface(app: express.Express): Promise<Surface> {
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

function createAdminApp(service: CategoriesService): express.Express {
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '1mb' }));
  const testPrincipal: RequestHandler = (req, _res, next) => {
    const role = req.get('X-Test-Role');
    if (role !== undefined) {
      req.principal = {
        userId: adminIdHex,
        role: role as AuthRole,
        sessionId: '67a000000000000000000003',
        blocked: req.get('X-Test-Blocked') === 'true',
      };
    }
    next();
  };
  app.use(
    '/api/v1/admin/categories',
    testPrincipal,
    verifyAdmin,
    createCategoriesAdminRouter(() => service),
  );
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

function adminHeaders(role = 'admin', extra: Record<string, string> = {}): Record<string, string> {
  return { 'X-Test-Role': role, ...extra };
}

test('public categories route returns collection envelope and rejects unsupported query params', async () => {
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '1mb' }));
  let receivedQuery: unknown;
  const service: CategoriesService = {
    ...defaultCategoriesService(),
    listPublic: async (query) => {
      receivedQuery = query;
      return {
        data: [toCategoryPublic(categoryDoc())],
        meta: { page: 2, limit: 5, total: 7, totalPages: 2 },
      };
    },
  };
  app.use('/api/v1/categories', createCategoriesPublicRouter(() => service));
  app.use(notFoundHandler);
  app.use(errorHandler);

  const surface = await startSurface(app);
  try {
    const response = await fetch(`${surface.baseUrl}/api/v1/categories?page=2&limit=5`, {
      headers: { 'X-Request-Id': 'category-public-list' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-request-id'), 'category-public-list');
    const body = (await response.json()) as {
      data: Array<Record<string, unknown>>;
      meta: { page: number; limit: number; total: number; totalPages: number };
    };
    assert.deepEqual(receivedQuery, { page: 2, limit: 5 });
    assert.deepEqual(body.data, [
      {
        id: categoryIdHex,
        name: 'UI Kits',
        slug: 'ui-kits',
        description: 'Ready-to-use interface kits.',
      },
    ]);
    assert.deepEqual(body.meta, { page: 2, limit: 5, total: 7, totalPages: 2 });

    for (const query of ['q=ui', 'active=true', 'page=0', 'limit=101', 'unknown=1']) {
      const invalid = await fetch(`${surface.baseUrl}/api/v1/categories?${query}`, {
        headers: { 'X-Request-Id': 'category-public-invalid' },
      });
      assert.equal(invalid.status, 400, query);
      const errorBody = (await invalid.json()) as {
        error: { code: string; message: string; details?: unknown[]; requestId: string };
      };
      assert.equal(errorBody.error.code, 'VALIDATION_ERROR');
      assert.equal(errorBody.error.message, 'Request validation failed.');
      assert.equal(errorBody.error.requestId, 'category-public-invalid');
      assert.ok(Array.isArray(errorBody.error.details) && errorBody.error.details.length > 0);
    }
  } finally {
    await surface.close();
  }
});

test('admin category routes enforce Admin RBAC and blocked-account denial', async () => {
  let serviceCalls = 0;
  const service: CategoriesService = {
    ...defaultCategoriesService(),
    listAdmin: async (principal) => {
      serviceCalls += 1;
      assert.equal(principal.role, 'admin');
      return { data: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0 } };
    },
  };
  const surface = await startSurface(createAdminApp(service));
  try {
    const unauthenticated = await fetch(`${surface.baseUrl}/api/v1/admin/categories`, {
      headers: { 'X-Request-Id': 'category-admin-unauth' },
    });
    assert.equal(unauthenticated.status, 401);
    assert.equal(
      ((await unauthenticated.json()) as { error: { code: string; requestId: string } }).error
        .code,
      'UNAUTHENTICATED',
    );

    for (const role of ['buyer', 'seller']) {
      const forbidden = await fetch(`${surface.baseUrl}/api/v1/admin/categories`, {
        headers: adminHeaders(role),
      });
      assert.equal(forbidden.status, 403);
      assert.equal(
        ((await forbidden.json()) as { error: { code: string } }).error.code,
        'FORBIDDEN',
      );
    }

    const blocked = await fetch(`${surface.baseUrl}/api/v1/admin/categories`, {
      headers: adminHeaders('admin', { 'X-Test-Blocked': 'true' }),
    });
    assert.equal(blocked.status, 403);
    assert.equal(
      ((await blocked.json()) as { error: { code: string } }).error.code,
      'ACCOUNT_BLOCKED',
    );
    assert.equal(serviceCalls, 0);

    // Mutation routes also stay behind the same gate.
    for (const [method, path] of [
      ['POST', '/api/v1/admin/categories'],
      ['PATCH', `/api/v1/admin/categories/${categoryIdHex}`],
      ['DELETE', `/api/v1/admin/categories/${categoryIdHex}`],
    ] as const) {
      const response = await fetch(`${surface.baseUrl}${path}`, {
        method,
        headers: { ...adminHeaders('buyer'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'UI Kits', slug: 'ui-kits', reason: 'Test' }),
      });
      assert.equal(response.status, 403, `${method} ${path}`);
    }
    assert.equal(serviceCalls, 0);
  } finally {
    await surface.close();
  }
});

test('admin category routes validate requests, map DTOs and return 201/200/204 envelopes', async () => {
  const calls: Array<{ method: string; principal?: AuthenticatedPrincipal; args: unknown[] }> = [];
  const createdDto = toAdminCategory(categoryDoc());
  const service: CategoriesService = {
    ...defaultCategoriesService(),
    listAdmin: async (principal, query) => {
      calls.push({ method: 'list', principal, args: [query] });
      return { data: [createdDto], meta: { page: 1, limit: 5, total: 1, totalPages: 1 } };
    },
    createCategory: async (principal, input) => {
      calls.push({ method: 'create', principal, args: [input] });
      return createdDto;
    },
    updateCategory: async (principal, id, input) => {
      calls.push({ method: 'update', principal, args: [id, input] });
      return { ...createdDto, active: false, lastChangeReason: 'Paused' };
    },
    deleteCategory: async (principal, id, input) => {
      calls.push({ method: 'delete', principal, args: [id, input] });
    },
  };
  const surface = await startSurface(createAdminApp(service));
  try {
    const list = await fetch(
      `${surface.baseUrl}/api/v1/admin/categories?q=%20ui%20&active=false&limit=5`,
      { headers: adminHeaders() },
    );
    assert.equal(list.status, 200);
    assert.equal(list.headers.get('cache-control'), 'no-store');
    const listBody = (await list.json()) as {
      data: Array<{ id: string; name: string }>;
      meta: { page: number; limit: number; total: number; totalPages: number };
    };
    assert.equal(listBody.data[0]?.id, categoryIdHex);
    assert.deepEqual(listBody.meta, { page: 1, limit: 5, total: 1, totalPages: 1 });
    assert.deepEqual(calls[0]?.principal, adminPrincipal);
    assert.deepEqual(calls[0]?.args, [{ q: 'ui', active: false, page: 1, limit: 5 }]);

    const create = await fetch(`${surface.baseUrl}/api/v1/admin/categories`, {
      method: 'POST',
      headers: adminHeaders('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name: '  UI Kits  ', slug: '  UI-Kits  ', description: 'Kits' }),
    });
    assert.equal(create.status, 201);
    assert.equal(create.headers.get('cache-control'), 'no-store');
    assert.equal(
      ((await create.json()) as { data: { id: string } }).data.id,
      categoryIdHex,
    );
    assert.deepEqual(calls[1], {
      method: 'create',
      principal: adminPrincipal,
      args: [{ name: 'UI Kits', slug: 'ui-kits', description: 'Kits', active: true }],
    });

    const patch = await fetch(
      `${surface.baseUrl}/api/v1/admin/categories/${categoryIdHex}`,
      {
        method: 'PATCH',
        headers: adminHeaders('admin', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ active: false, reason: '  Paused  ' }),
      },
    );
    assert.equal(patch.status, 200);
    const patchBody = (await patch.json()) as {
      data: { active: boolean; lastChangeReason: string };
    };
    assert.equal(patchBody.data.active, false);
    assert.equal(patchBody.data.lastChangeReason, 'Paused');
    assert.deepEqual(calls[2], {
      method: 'update',
      principal: adminPrincipal,
      args: [categoryIdHex, { active: false, reason: 'Paused' }],
    });

    const remove = await fetch(
      `${surface.baseUrl}/api/v1/admin/categories/${categoryIdHex}`,
      {
        method: 'DELETE',
        headers: adminHeaders('admin', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ reason: '  Unused  ' }),
      },
    );
    assert.equal(remove.status, 204);
    assert.equal(remove.headers.get('cache-control'), 'no-store');
    assert.equal(await remove.text(), '');
    assert.deepEqual(calls[3], {
      method: 'delete',
      principal: adminPrincipal,
      args: [categoryIdHex, { reason: 'Unused' }],
    });
  } finally {
    await surface.close();
  }
});

test('admin category routes reject unknown/mass-assigned fields, bad ids and missing delete reason with 400', async () => {
  let serviceCalls = 0;
  const service: CategoriesService = {
    ...defaultCategoriesService(),
    createCategory: async () => {
      serviceCalls += 1;
      return toAdminCategory(categoryDoc());
    },
    updateCategory: async () => {
      serviceCalls += 1;
      return toAdminCategory(categoryDoc());
    },
    deleteCategory: async () => {
      serviceCalls += 1;
    },
  };
  const surface = await startSurface(createAdminApp(service));
  try {
    const requests: Array<{ method: string; path: string; body?: unknown }> = [
      {
        method: 'POST',
        path: '/api/v1/admin/categories',
        body: { name: 'UI Kits', slug: 'ui-kits', createdBy: adminIdHex },
      },
      {
        method: 'POST',
        path: '/api/v1/admin/categories',
        body: { name: 'UI Kits', slug: 'bad_slug' },
      },
      {
        method: 'PATCH',
        path: `/api/v1/admin/categories/${categoryIdHex}`,
        body: { deletedAt: null },
      },
      {
        method: 'PATCH',
        path: `/api/v1/admin/categories/${categoryIdHex}`,
        body: {},
      },
      {
        method: 'PATCH',
        path: '/api/v1/admin/categories/not-an-id',
        body: { active: false },
      },
      { method: 'DELETE', path: `/api/v1/admin/categories/${categoryIdHex}`, body: {} },
      {
        method: 'DELETE',
        path: `/api/v1/admin/categories/${categoryIdHex}`,
        body: { reason: '   ' },
      },
      {
        method: 'DELETE',
        path: '/api/v1/admin/categories/not-an-id',
        body: { reason: 'Unused' },
      },
    ];

    for (const request of requests) {
      const response = await fetch(`${surface.baseUrl}${request.path}`, {
        method: request.method,
        headers: adminHeaders('admin', {
          'Content-Type': 'application/json',
          'X-Request-Id': 'category-admin-invalid',
        }),
        body: JSON.stringify(request.body),
      });
      assert.equal(response.status, 400, `${request.method} ${request.path}`);
      const body = (await response.json()) as {
        error: { code: string; message: string; details?: unknown[]; requestId: string };
      };
      assert.equal(body.error.code, 'VALIDATION_ERROR');
      assert.equal(body.error.requestId, 'category-admin-invalid');
      assert.ok(Array.isArray(body.error.details) && body.error.details.length > 0);
    }
    assert.equal(serviceCalls, 0);

    const malformed = await fetch(`${surface.baseUrl}/api/v1/admin/categories`, {
      method: 'POST',
      headers: adminHeaders('admin', { 'Content-Type': 'application/json' }),
      body: '{"name":',
    });
    assert.equal(malformed.status, 400);
    assert.equal(
      ((await malformed.json()) as { error: { code: string } }).error.code,
      'INVALID_INPUT',
    );
  } finally {
    await surface.close();
  }
});

test('admin category routes map service conflicts and not-found to safe error envelopes', async () => {
  const errors: Array<{ status: number; code: string; message: string }> = [
    { status: 409, code: 'CONFLICT', message: 'A category with this slug already exists.' },
    { status: 409, code: 'CATEGORY_IN_USE', message: 'Category cannot be deleted while products reference it.' },
    { status: 404, code: 'NOT_FOUND', message: 'The requested category was not found.' },
  ];
  let current = 0;
  const service: CategoriesService = {
    ...defaultCategoriesService(),
    createCategory: async () => {
      const spec = errors[current] ?? errors[0]!;
      throw new AppError(spec.status, spec.code as 'CONFLICT', spec.message);
    },
    deleteCategory: async () => {
      current = 1;
      const spec = errors[1]!;
      throw new AppError(spec.status, spec.code as 'CATEGORY_IN_USE', spec.message);
    },
  };
  const surface = await startSurface(createAdminApp(service));
  try {
    const duplicate = await fetch(`${surface.baseUrl}/api/v1/admin/categories`, {
      method: 'POST',
      headers: adminHeaders('admin', {
        'Content-Type': 'application/json',
        'X-Request-Id': 'category-conflict',
      }),
      body: JSON.stringify({ name: 'UI Kits', slug: 'ui-kits' }),
    });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await duplicate.json(), {
      error: {
        code: 'CONFLICT',
        message: 'A category with this slug already exists.',
        requestId: 'category-conflict',
      },
    });
    assert.equal(duplicate.headers.get('cache-control'), null);

    const inUse = await fetch(
      `${surface.baseUrl}/api/v1/admin/categories/${categoryIdHex}`,
      {
        method: 'DELETE',
        headers: adminHeaders('admin', {
          'Content-Type': 'application/json',
          'X-Request-Id': 'category-in-use',
        }),
        body: JSON.stringify({ reason: 'Unused' }),
      },
    );
    assert.equal(inUse.status, 409);
    assert.deepEqual(await inUse.json(), {
      error: {
        code: 'CATEGORY_IN_USE',
        message: 'Category cannot be deleted while products reference it.',
        requestId: 'category-in-use',
      },
    });

    const missingService: CategoriesService = {
      ...defaultCategoriesService(),
      updateCategory: async () => {
        throw new AppError(404, 'NOT_FOUND', 'The requested category was not found.');
      },
    };
    const missingSurface = await startSurface(createAdminApp(missingService));
    try {
      const missing = await fetch(
        `${missingSurface.baseUrl}/api/v1/admin/categories/${otherCategoryIdHex}`,
        {
          method: 'PATCH',
          headers: adminHeaders('admin', { 'Content-Type': 'application/json' }),
          body: JSON.stringify({ active: false }),
        },
      );
      assert.equal(missing.status, 404);
      assert.equal(
        ((await missing.json()) as { error: { code: string } }).error.code,
        'NOT_FOUND',
      );
    } finally {
      await missingSurface.close();
    }
  } finally {
    await surface.close();
  }
});
