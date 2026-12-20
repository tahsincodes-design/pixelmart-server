import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ObjectId, type Db } from 'mongodb';
import { Readable } from 'node:stream';
import { AppError } from '../../shared/errors.js';
import { validateDeliverable } from '../../integrations/storage/validate-deliverable.js';
import {
  createLocalPrivateStorage,
  type PrivateStorage,
} from '../../integrations/storage/private-storage.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import type { SellerProductDocument } from './seller-products.repository.js';
import { createSellerProductsService } from './seller-products.service.js';

const sellerId = new ObjectId('67a000000000000000000001');
const otherSellerId = new ObjectId('67a000000000000000000002');
const productId = new ObjectId('67b000000000000000000001');
const categoryId = new ObjectId('67c000000000000000000001');
const preview = {
  url: '/images/product.png',
  altText: 'Product preview',
  width: 1200,
  height: 800,
  sortOrder: 0,
};

function principal(userId = sellerId): AuthenticatedPrincipal {
  return {
    userId: userId.toHexString(),
    role: 'seller',
    sessionId: '67a000000000000000000003',
    blocked: false,
  };
}

function productDocument(
  overrides: Partial<SellerProductDocument> = {},
): SellerProductDocument {
  return {
    _id: productId,
    sellerId,
    categoryId,
    title: 'Interface Kit',
    slug: 'interface-kit',
    description: 'A complete interface kit for product teams.',
    priceMinor: 1200,
    currency: 'USD',
    previewMedia: [preview],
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

function fakeDatabase(initial: SellerProductDocument, allowUpdate = true) {
  let doc = initial;
  const products = {
    findOne: async (filter: Record<string, unknown>) => {
      if (filter._id instanceof ObjectId && filter.sellerId instanceof ObjectId) {
        return doc._id.equals(filter._id) &&
          doc.sellerId.equals(filter.sellerId) &&
          doc.deletedAt === null
          ? doc
          : null;
      }
      return null;
    },
    findOneAndUpdate: async (
      filter: Record<string, unknown>,
      update: { $set: Partial<SellerProductDocument> },
    ) => {
      if (!allowUpdate || !doc._id.equals(filter._id as ObjectId)) return null;
      if (
        filter.sellerId instanceof ObjectId &&
        !doc.sellerId.equals(filter.sellerId)
      ) return null;
      if (filter.status !== undefined) {
        const statusFilter = filter.status;
        if (
          typeof statusFilter === 'string' &&
          doc.status !== statusFilter
        ) return null;
        if (
          typeof statusFilter === 'object' &&
          statusFilter !== null &&
          '$in' in statusFilter &&
          Array.isArray(statusFilter.$in) &&
          !statusFilter.$in.includes(doc.status)
        ) return null;
      }
      if (filter.updatedAt instanceof Date && doc.updatedAt !== filter.updatedAt) {
        if (doc.updatedAt.getTime() !== filter.updatedAt.getTime()) return null;
      }
      const expectedStorageKey = filter['deliverable.storageKey'];
      if (
        expectedStorageKey !== undefined &&
        expectedStorageKey !== (doc.deliverable?.storageKey ?? null)
      ) return null;
      if (filter.published === false && doc.published) return null;
      doc = { ...doc, ...update.$set };
      return doc;
    },
  };
  const categories = { findOne: async () => ({ _id: categoryId }) };
  const db = {
    collection(name: string) {
      return name === 'categories' ? categories : products;
    },
  } as unknown as Db;
  return { db, current: () => doc };
}

function storageFake(options: { failPut?: boolean } = {}) {
  const objects = new Map<string, Buffer>();
  const storage: PrivateStorage = {
    async put(key, body) {
      if (options.failPut) throw new Error('test storage failure');
      objects.set(key, body);
    },
    async delete(key) {
      objects.delete(key);
    },
    async open(key) {
      const body = objects.get(key);
      if (body === undefined) {
        throw Object.assign(new Error('File not found.'), { code: 'ENOENT' });
      }
      return { body: Readable.from([body]), sizeBytes: body.byteLength };
    },
  };
  return { storage, objects };
}

function pdfFile(
  overrides: Partial<{ originalname: string; mimetype: string; buffer: Buffer }> = {},
) {
  const buffer = overrides.buffer ?? Buffer.from('%PDF-1.7\nPixelMart test PDF\n');
  return {
    buffer,
    originalname: overrides.originalname ?? 'guide.pdf',
    mimetype: overrides.mimetype ?? 'application/pdf',
    size: buffer.byteLength,
  };
}

test('upload validation checks magic bytes, extension, size, and sanitizes path-like filenames', async () => {
  const valid = await validateDeliverable(
    pdfFile({ originalname: 'C:\\private\\guide.pdf' }),
    1024,
    ['application/pdf'],
  );
  assert.equal(valid.originalFilename, 'guide.pdf');
  assert.equal(valid.mimeType, 'application/pdf');
  assert.equal(valid.extension, '.pdf');

  await assert.rejects(
    validateDeliverable(pdfFile({ mimetype: 'image/png' }), 1024, ['image/png']),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_FILE_TYPE',
  );
  await assert.rejects(
    validateDeliverable(pdfFile(), 4, ['application/pdf']),
    (error: unknown) => error instanceof AppError && error.code === 'FILE_TOO_LARGE',
  );
});

test('local private storage writes only under its private root and rejects unsafe keys', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pixelmart-private-'));
  const storage = createLocalPrivateStorage(root);
  const key = `deliverables/${sellerId.toHexString()}/${productId.toHexString()}/sample.pdf`;
  const contents = Buffer.from('private deliverable');
  try {
    await storage.put(key, contents, 'application/pdf', 'ignored-by-local-adapter');
    assert.deepEqual(
      await readFile(path.join(root, ...key.split('/'))),
      contents,
    );
    const stored = await storage.open(key);
    assert.equal(stored.sizeBytes, contents.byteLength);
    const chunks: Buffer[] = [];
    for await (const chunk of stored.body) {
      chunks.push(Buffer.from(chunk));
    }
    assert.deepEqual(Buffer.concat(chunks), contents);
    await assert.rejects(
      storage.put('../../outside.pdf', contents, 'application/pdf', 'unused'),
      /Invalid private storage key/,
    );
    const unsafeStorage = createLocalPrivateStorage(
      path.resolve(process.cwd(), 'public', 'private'),
    );
    await assert.rejects(
      unsafeStorage.put(key, contents, 'application/pdf', 'unused'),
      /outside the application web roots/,
    );
    await storage.delete(key);
    await assert.rejects(readFile(path.join(root, ...key.split('/'))));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('owned seller uploads a private deliverable and can submit the product', async () => {
  const fake = fakeDatabase(productDocument());
  const storage = storageFake();
  const service = createSellerProductsService(fake.db, 'USD', storage.storage);

  await assert.rejects(
    service.authorizeDeliverableUpload(principal(otherSellerId), productId.toHexString()),
    (error: unknown) => error instanceof AppError && error.statusCode === 404,
  );
  await assert.rejects(
    service.authorizeDeliverableUpload(
      { ...principal(), role: 'buyer' },
      productId.toHexString(),
    ),
    (error: unknown) => error instanceof AppError && error.statusCode === 403,
  );
  await assert.rejects(
    service.authorizeDeliverableUpload(
      { ...principal(), blocked: true },
      productId.toHexString(),
    ),
    (error: unknown) => error instanceof AppError && error.code === 'ACCOUNT_BLOCKED',
  );
  assert.equal(storage.objects.size, 0);

  const result = await service.uploadDeliverable(
    principal(),
    productId.toHexString(),
    pdfFile(),
  );
  assert.equal(result.deliverable.originalFilename, 'guide.pdf');
  assert.equal(result.status, 'draft');
  assert.equal('storageKey' in result.deliverable, false);
  assert.equal(fake.current().deliverable?.storageKey?.startsWith(
    `deliverables/${sellerId.toHexString()}/${productId.toHexString()}/`,
  ), true);
  assert.equal(storage.objects.size, 1);

  const submitted = await service.submit(principal(), productId.toHexString());
  assert.equal(submitted.status, 'pending_review');
});

test('storage failure leaves product deliverable metadata unchanged', async () => {
  const fake = fakeDatabase(productDocument());
  const storage = storageFake({ failPut: true });
  const service = createSellerProductsService(fake.db, 'USD', storage.storage);

  await assert.rejects(
    service.uploadDeliverable(principal(), productId.toHexString(), pdfFile()),
    (error: unknown) =>
      error instanceof AppError && error.code === 'SERVICE_UNAVAILABLE',
  );
  assert.equal(fake.current().deliverable, null);
});

test('metadata failure removes the newly stored object and does not commit it', async () => {
  const fake = fakeDatabase(productDocument(), false);
  const storage = storageFake();
  const service = createSellerProductsService(fake.db, 'USD', storage.storage);

  await assert.rejects(
    service.uploadDeliverable(principal(), productId.toHexString(), pdfFile()),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_STATE',
  );
  assert.equal(fake.current().deliverable, null);
  assert.equal(storage.objects.size, 0);
});

test('replacing an approved deliverable returns the product to review and removes the old object', async () => {
  const oldKey = `deliverables/${sellerId.toHexString()}/${productId.toHexString()}/old.pdf`;
  const previous = productDocument({
    status: 'approved',
    published: true,
    deliverable: {
      storageKey: oldKey,
      originalFilename: 'old.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 12,
      uploadedAt: new Date('2026-12-01T10:00:00.000Z'),
    },
  });
  const fake = fakeDatabase(previous);
  const storage = storageFake();
  storage.objects.set(oldKey, Buffer.from('old'));
  const service = createSellerProductsService(fake.db, 'USD', storage.storage);

  const result = await service.uploadDeliverable(
    principal(),
    productId.toHexString(),
    pdfFile({ originalname: 'replacement.pdf' }),
  );
  assert.equal(result.status, 'pending_review');
  assert.equal(result.published, false);
  assert.equal(storage.objects.has(oldKey), false);
  assert.equal(storage.objects.size, 1);
});

test('replacing a deliverable retains the prior object while an approved version references it', async () => {
  const oldKey = `deliverables/${sellerId.toHexString()}/${productId.toHexString()}/version-1.pdf`;
  const oldDeliverable = {
    storageKey: oldKey,
    originalFilename: 'version-1.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 12,
    uploadedAt: new Date('2026-12-01T10:00:00.000Z'),
  };
  const previous = productDocument({
    status: 'approved',
    published: true,
    deliverable: oldDeliverable,
    versionHistory: [{
      version: 1,
      title: 'Interface Kit',
      description: 'A complete interface kit for product teams.',
      priceMinor: 1200,
      currency: 'USD',
      categoryId,
      categoryName: 'UI Kits',
      previewMedia: [preview],
      deliverable: oldDeliverable,
      changelog: null,
      approvedBy: sellerId,
      approvedAt: new Date('2026-12-01T11:00:00.000Z'),
    }],
  });
  const fake = fakeDatabase(previous);
  const storage = storageFake();
  storage.objects.set(oldKey, Buffer.from('retained approved file'));
  const service = createSellerProductsService(fake.db, 'USD', storage.storage);

  const result = await service.uploadDeliverable(
    principal(),
    productId.toHexString(),
    pdfFile({ originalname: 'replacement.pdf' }),
  );
  assert.equal(result.status, 'pending_review');
  assert.equal(storage.objects.has(oldKey), true);
  assert.equal(storage.objects.size, 2);
});
