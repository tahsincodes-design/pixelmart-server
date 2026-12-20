import { ObjectId } from 'mongodb';
import type { Db } from 'mongodb';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import { buildPaginationMeta, type PaginatedResult } from '../../shared/http.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import { toSellerProduct, type SellerProduct } from './seller-products.dto.js';
import {
  findActiveCategory,
  findProductBySlug,
  findSellerProduct,
  insertSellerProduct,
  listSellerProducts,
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
  if (categoryId !== undefined) update.categoryId = categoryId;
  if (currency !== undefined) update.currency = currency;
  return update;
}

export function createSellerProductsService(
  db: Db,
  currency = env.marketplaceCurrency,
): SellerProductsService {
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
      if ((await findProductBySlug(db, input.slug)) !== null) {
        throw duplicateSlugError();
      }

      const now = new Date();
      const product: Omit<SellerProductDocument, '_id'> = {
        sellerId,
        categoryId,
        title: input.title,
        slug: input.slug,
        description: input.description,
        priceMinor: input.priceMinor,
        currency: validateCurrency(input.currency, currency),
        previewMedia: input.previewMedia ?? [],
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
        releaseNotes: input.releaseNotes ?? '',
        currentVersion: 0,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };

      try {
        return toSellerProduct(await insertSellerProduct(db, product));
      } catch (error) {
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
