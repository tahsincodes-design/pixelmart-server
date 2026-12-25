import { ObjectId } from 'mongodb';
import type { Db, Filter } from 'mongodb';
import { createHash, randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import { getPrivateStorage, type PrivateStorage } from '../../integrations/storage/private-storage.js';
import {
  validateDeliverable,
  type DeliverableFileInput,
} from '../../integrations/storage/validate-deliverable.js';
import { AppError } from '../../shared/errors.js';
import { buildPaginationMeta, type PaginatedResult } from '../../shared/http.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import { listingLimitForPlan } from '../subscriptions/plans.js';
import { toSellerProduct, type SellerProduct } from './seller-products.dto.js';
import {
  findActiveCategory,
  findProductBySlug,
  findSellerProduct,
  insertSellerProduct,
  listSellerProducts,
  replaceSellerProductDeliverable,
  transitionSellerProduct,
  updateSellerProduct as updateSellerProductRecord,
  type SellerProductDocument,
  type SellerProductUpdate,
} from './seller-products.repository.js';
import type {
  ArchiveSellerProductBody,
  CreateSellerProductBody,
  SellerProductListQuery,
  UpdateSellerProductBody,
  UnpublishSellerProductBody,
} from './seller-products.validator.js';

export interface DeliverableInfo {
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
}

export interface DeliverableUploadResult {
  deliverable: DeliverableInfo;
  status: SellerProduct['status'];
  published: boolean;
}

export interface SellerProductsService {
  list(
    principal: AuthenticatedPrincipal,
    query: SellerProductListQuery,
  ): Promise<PaginatedResult<SellerProduct>>;
  create(
    principal: AuthenticatedPrincipal,
    input: CreateSellerProductBody,
  ): Promise<SellerProduct>;
  get(
    principal: AuthenticatedPrincipal,
    productId: string,
  ): Promise<SellerProduct>;
  authorizeDeliverableUpload(
    principal: AuthenticatedPrincipal,
    productId: string,
  ): Promise<void>;
  uploadDeliverable(
    principal: AuthenticatedPrincipal,
    productId: string,
    file: DeliverableFileInput,
  ): Promise<DeliverableUploadResult>;
  update(
    principal: AuthenticatedPrincipal,
    productId: string,
    input: UpdateSellerProductBody,
  ): Promise<SellerProduct>;
  submit(
    principal: AuthenticatedPrincipal,
    productId: string,
  ): Promise<SellerProduct>;
  unpublish(
    principal: AuthenticatedPrincipal,
    productId: string,
    input: UnpublishSellerProductBody,
  ): Promise<SellerProduct>;
  archive(
    principal: AuthenticatedPrincipal,
    productId: string,
    input: ArchiveSellerProductBody,
  ): Promise<SellerProduct>;
}

function assertSellerPrincipal(principal: AuthenticatedPrincipal): ObjectId {
  if (principal.blocked) {
    throw new AppError(403, 'ACCOUNT_BLOCKED', 'This account is blocked.');
  }
  if (principal.role !== 'seller') {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  }
  return new ObjectId(principal.userId);
}

function productNotFound(): AppError {
  return new AppError(404, 'NOT_FOUND', 'The requested product was not found.');
}

function uploadStateError(): AppError {
  return invalidState('This product cannot accept a deliverable while it is archived or under review.');
}

function invalidState(message: string): AppError {
  return new AppError(409, 'INVALID_STATE', message);
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 11000
  );
}

function duplicateSlugError(): AppError {
  return new AppError(409, 'CONFLICT', 'A product with this slug already exists.');
}

function validateCurrency(
  currency: string | undefined,
  marketplaceCurrency: string,
): string {
  if (currency !== undefined && currency !== marketplaceCurrency) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      `Products must use the marketplace currency (${marketplaceCurrency}).`,
      [{ field: 'currency', message: `Use ${marketplaceCurrency}.` }],
    );
  }
  return marketplaceCurrency;
}

async function requireActiveCategory(db: Db, categoryId: ObjectId): Promise<void> {
  if (!(await findActiveCategory(db, categoryId))) {
    throw new AppError(400, 'INVALID_INPUT', 'Choose an active product category.', [
      { field: 'categoryId', message: 'The selected category is unavailable.' },
    ]);
  }
}

function productIdFrom(value: string): ObjectId {
  return new ObjectId(value);
}

function updateToMongo(
  input: UpdateSellerProductBody,
  categoryId: ObjectId | undefined,
  currency: string | undefined,
): SellerProductUpdate {
  const update: SellerProductUpdate = {};
  if (input.title !== undefined) update.title = input.title;
  if (input.slug !== undefined) update.slug = input.slug;
  if (input.description !== undefined) update.description = input.description;
  if (input.priceMinor !== undefined) update.priceMinor = input.priceMinor;
  if (input.previewMedia !== undefined) update.previewMedia = input.previewMedia;
  if (input.releaseNotes !== undefined) update.releaseNotes = input.releaseNotes;
  if (input.tags !== undefined) update.tags = input.tags;
  if (categoryId !== undefined) update.categoryId = categoryId;
  if (currency !== undefined) update.currency = currency;
  return update;
}

export function createSellerProductsService(
  db: Db,
  currency = env.marketplaceCurrency,
  storage: PrivateStorage = getPrivateStorage(),
): SellerProductsService {
  async function findUploadableProduct(
    sellerId: ObjectId,
    productId: string,
  ): Promise<SellerProductDocument> {
    const product = await findSellerProduct(db, sellerId, productIdFrom(productId));
    if (product === null) throw productNotFound();
    if (product.status === 'archived' || product.status === 'pending_review') {
      throw uploadStateError();
    }
    return product;
  }

  async function removeUncommittedObject(key: string, productId: string): Promise<void> {
    try {
      await storage.delete(key);
    } catch (error) {
      console.error(JSON.stringify({
        level: 'error',
        message: 'Failed to remove an uncommitted private upload.',
        productId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }));
    }
  }

  return {
    async list(principal, query) {
      const sellerId = assertSellerPrincipal(principal);
      const { docs, total } = await listSellerProducts(
        db,
        sellerId,
        {
          ...(query.status !== undefined ? { status: query.status } : {}),
          ...(query.q !== undefined ? { q: query.q } : {}),
        },
        (query.page - 1) * query.limit,
        query.limit,
      );
      return {
        data: docs.map(toSellerProduct),
        meta: buildPaginationMeta(query.page, query.limit, total),
      };
    },

    async create(principal, input) {
      const sellerId = assertSellerPrincipal(principal);
      const categoryId = new ObjectId(input.categoryId);
      await requireActiveCategory(db, categoryId);
      validateCurrency(input.currency, currency);
      if ((await findProductBySlug(db, input.slug)) !== null) throw duplicateSlugError();
      const month = new Date();
      const monthKey = `${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
      const subscription = await db.collection('seller_subscriptions').findOne({ sellerId, status: 'active', currentPeriodEnd: { $gt: month } });
      const listingLimit = listingLimitForPlan(subscription?.plan);
      const usage = db.collection<{ sellerId: ObjectId; month: string; count: number }>('seller_listing_usage');
      let reserved;
      try {
        reserved = await usage.findOneAndUpdate(
          { sellerId, month: monthKey, count: { $lt: listingLimit } },
          { $inc: { count: 1 }, $setOnInsert: { sellerId, month: monthKey } },
          { upsert: true, returnDocument: 'after' },
        );
        if (reserved === null) throw new AppError(403, 'LISTING_QUOTA_EXCEEDED', `Your ${subscription?.plan ?? 'free'} plan allows ${listingLimit} new listings this month.`, [{ field: 'quota', message: 'Upgrade your plan to create more products.' }]);
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (isDuplicateKeyError(error)) reserved = await usage.findOneAndUpdate({ sellerId, month: monthKey, count: { $lt: listingLimit } }, { $inc: { count: 1 } }, { returnDocument: 'after' });
        else throw error;
      }
      if (reserved === null) throw new AppError(403, 'LISTING_QUOTA_EXCEEDED', `Your ${subscription?.plan ?? 'free'} plan allows ${listingLimit} new listings this month.`, [{ field: 'quota', message: 'Upgrade your plan to create more products.' }]);
      const now = new Date();
      const product: Omit<SellerProductDocument, '_id'> = {
        sellerId,
        categoryId,
        title: input.title,
        slug: input.slug,
        description: input.description,
        tags: input.tags ?? [],
        priceMinor: input.priceMinor,
        currency: validateCurrency(input.currency, currency),
        previewMedia: input.previewMedia ?? [],
        deliverable: null,
        status: 'draft',
        published: false,
        moderation: {
          submittedAt: null,
          reviewedBy: null,
          reviewedAt: null,
          reason: null,
          unpublishedBy: null,
          unpublishedAt: null,
          unpublishReason: null,
        },
        releaseNotes: input.releaseNotes ?? '',
        currentVersion: 0,
        versionHistory: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };

      try {
        return toSellerProduct(await insertSellerProduct(db, product));
      } catch (error) {
        await usage.updateOne({ sellerId, month: monthKey }, { $inc: { count: -1 } });
        if (isDuplicateKeyError(error)) throw duplicateSlugError();
        throw error;
      }
    },

    async get(principal, productId) {
      const sellerId = assertSellerPrincipal(principal);
      const product = await findSellerProduct(db, sellerId, productIdFrom(productId));
      if (product === null) throw productNotFound();
      return toSellerProduct(product);
    },

    async authorizeDeliverableUpload(principal, productId) {
      const sellerId = assertSellerPrincipal(principal);
      await findUploadableProduct(sellerId, productId);
    },

    async uploadDeliverable(principal, productId, file) {
      const sellerId = assertSellerPrincipal(principal);
      const id = productIdFrom(productId);
      const existing = await findUploadableProduct(sellerId, productId);
      const validatedFile = await validateDeliverable(
        file,
        env.uploadMaxBytes,
        env.uploadAllowedMimeTypes,
      );
      const storageKey = `deliverables/${sellerId.toHexString()}/${id.toHexString()}/${randomUUID()}${validatedFile.extension}`;
      const checksumSha256 = createHash('sha256').update(file.buffer).digest('base64');

      try {
        await storage.put(
          storageKey,
          file.buffer,
          validatedFile.mimeType,
          checksumSha256,
        );
      } catch (error) {
        console.error(JSON.stringify({
          level: 'error',
          message: 'Private deliverable storage write failed.',
          productId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }));
        throw new AppError(
          503,
          'SERVICE_UNAVAILABLE',
          'Private file storage is temporarily unavailable. Try again.',
        );
      }

      const now = new Date();
      const updatedModeration = {
        ...existing.moderation,
        submittedAt: existing.status === 'approved' ? now : existing.moderation.submittedAt,
      };
      const expected: Filter<SellerProductDocument> = {
        status: existing.status,
        updatedAt: existing.updatedAt,
        'deliverable.storageKey': existing.deliverable?.storageKey ?? null,
      };

      let updated: SellerProductDocument | null;
      try {
        updated = await replaceSellerProductDeliverable(
          db,
          sellerId,
          id,
          expected,
          existing.status === 'approved',
          {
            storageKey,
            originalFilename: validatedFile.originalFilename,
            mimeType: validatedFile.mimeType,
            sizeBytes: validatedFile.sizeBytes,
            uploadedAt: now,
          },
          now,
          updatedModeration,
        );
      } catch (error) {
        await removeUncommittedObject(storageKey, productId);
        console.error(JSON.stringify({
          level: 'error',
          message: 'Failed to save private deliverable metadata.',
          productId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }));
        throw new AppError(
          503,
          'SERVICE_UNAVAILABLE',
          'The upload could not be completed. Try again.',
        );
      }

      if (updated === null) {
        await removeUncommittedObject(storageKey, productId);
        const current = await findSellerProduct(db, sellerId, id);
        if (current === null) throw productNotFound();
        throw invalidState('The product changed state before the upload could be saved.');
      }

      const previousKey = existing.deliverable?.storageKey;
      const previousKeyIsVersioned = existing.versionHistory?.some(
        (version) => version.deliverable.storageKey === previousKey,
      ) ?? false;
      if (
        previousKey !== undefined &&
        previousKey !== storageKey &&
        !previousKeyIsVersioned
      ) {
        try {
          await storage.delete(previousKey);
        } catch (error) {
          console.error(JSON.stringify({
            level: 'error',
            message: 'Failed to remove a replaced private deliverable.',
            productId,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          }));
        }
      }

      return {
        deliverable: {
          originalFilename: validatedFile.originalFilename,
          mimeType: validatedFile.mimeType,
          sizeBytes: validatedFile.sizeBytes,
          uploadedAt: now.toISOString(),
        },
        status: updated.status,
        published: updated.published,
      };
    },

    async update(principal, productId, input) {
      const sellerId = assertSellerPrincipal(principal);
      const id = productIdFrom(productId);
      const existing = await findSellerProduct(db, sellerId, id);
      if (existing === null) throw productNotFound();
      if (existing.status === 'archived') {
        throw invalidState('Archived products cannot be edited.');
      }

      const categoryId =
        input.categoryId === undefined ? undefined : new ObjectId(input.categoryId);
      if (categoryId !== undefined) await requireActiveCategory(db, categoryId);
      if (input.slug !== undefined) {
        const sameSlug = await findProductBySlug(db, input.slug);
        if (sameSlug !== null && !sameSlug._id.equals(id)) throw duplicateSlugError();
      }

      const update = updateToMongo(
        input,
        categoryId,
        input.currency === undefined
          ? undefined
          : validateCurrency(input.currency, currency),
      );
      const now = new Date();
      const changesContent = Object.keys(input).length > 0;
      const fields: Partial<SellerProductDocument> = {
        ...update,
        updatedAt: now,
      };
      if (existing.status === 'approved' && changesContent) {
        fields.status = 'pending_review';
        fields.published = false;
        fields.moderation = { ...existing.moderation, submittedAt: now };
      }

      try {
        const updated = await updateSellerProductRecord(db, sellerId, id, fields);
        if (updated === null) {
          const current = await findSellerProduct(db, sellerId, id);
          if (current === null) throw productNotFound();
          throw invalidState('The product changed state before it could be saved.');
        }
        return toSellerProduct(updated);
      } catch (error) {
        if (isDuplicateKeyError(error)) throw duplicateSlugError();
        throw error;
      }
    },

    async submit(principal, productId) {
      const sellerId = assertSellerPrincipal(principal);
      const id = productIdFrom(productId);
      const existing = await findSellerProduct(db, sellerId, id);
      if (existing === null) throw productNotFound();
      if (
        !['draft', 'rejected', 'approved'].includes(existing.status) ||
        existing.published
      ) {
        throw invalidState('Only a draft, rejected, or unpublished approved product can be submitted.');
      }
      if (existing.deliverable == null) {
        throw invalidState('A private deliverable must be uploaded before this product can be submitted.');
      }
      if (
        typeof existing.deliverable.storageKey !== 'string' ||
        existing.deliverable.storageKey === ''
      ) {
        throw invalidState('A valid private deliverable must be uploaded before this product can be submitted.');
      }
      if (!Array.isArray(existing.previewMedia) || existing.previewMedia.length === 0) {
        throw invalidState('Add at least one preview image before submitting this product.');
      }
      await requireActiveCategory(db, existing.categoryId);

      const now = new Date();
      const updated = await transitionSellerProduct(
        db,
        sellerId,
        id,
        { status: { $in: ['draft', 'rejected', 'approved'] }, published: false },
        {
          status: 'pending_review',
          published: false,
          updatedAt: now,
          moderation: { ...existing.moderation, submittedAt: now },
        },
      );
      if (updated === null) {
        throw invalidState('The product changed state before it could be submitted.');
      }
      return toSellerProduct(updated);
    },

    async unpublish(principal, productId, input) {
      const sellerId = assertSellerPrincipal(principal);
      const id = productIdFrom(productId);
      const existing = await findSellerProduct(db, sellerId, id);
      if (existing === null) throw productNotFound();
      if (existing.status !== 'approved' || !existing.published) {
        throw invalidState('Only a published, approved product can be unpublished.');
      }
      const now = new Date();
      const updated = await transitionSellerProduct(
        db,
        sellerId,
        id,
        { status: 'approved', published: true },
        {
          published: false,
          updatedAt: now,
          moderation: {
            ...existing.moderation,
            unpublishedAt: now,
            unpublishReason: input.reason ?? null,
          },
        },
      );
      if (updated === null) {
        throw invalidState('Only a published, approved product can be unpublished.');
      }
      return toSellerProduct(updated);
    },

    async archive(principal, productId, _input) {
      const sellerId = assertSellerPrincipal(principal);
      const existing = await findSellerProduct(db, sellerId, productIdFrom(productId));
      if (existing === null) throw productNotFound();
      if (existing.status === 'archived') {
        throw invalidState('This product is already archived.');
      }
      const updated = await transitionSellerProduct(
        db,
        sellerId,
        existing._id,
        { status: { $ne: 'archived' } },
        { status: 'archived', published: false, updatedAt: new Date() },
      );
      if (updated === null) {
        throw invalidState('The product changed state before it could be archived.');
      }
      return toSellerProduct(updated);
    },
  };
}
