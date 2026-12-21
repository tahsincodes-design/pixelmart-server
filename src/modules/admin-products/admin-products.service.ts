import { ObjectId, type Db, type Filter } from 'mongodb';
import { AppError } from '../../shared/errors.js';
import { buildPaginationMeta, type PaginatedResult } from '../../shared/http.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import { createSellerProductBodySchema } from '../seller-products/seller-products.validator.js';
import {
  findActiveCategoryForModeration,
  type ProductVersionDocument,
  type SellerProductDocument,
} from '../seller-products/seller-products.repository.js';
import { toAdminProduct, type AdminProduct } from './admin-products.dto.js';
import {
  findAdminProduct,
  listAdminProducts,
  transitionAdminProduct,
} from './admin-products.repository.js';
import type {
  AdminProductListQuery,
  ProductModerationBody,
} from './admin-products.validator.js';

export interface AdminProductsService {
  list(
    principal: AuthenticatedPrincipal,
    query: AdminProductListQuery,
  ): Promise<PaginatedResult<AdminProduct>>;
  get(principal: AuthenticatedPrincipal, productId: string): Promise<AdminProduct>;
  moderate(
    principal: AuthenticatedPrincipal,
    productId: string,
    input: ProductModerationBody,
  ): Promise<AdminProduct>;
}

function assertAdminPrincipal(principal: AuthenticatedPrincipal): ObjectId {
  if (principal.blocked) {
    throw new AppError(403, 'ACCOUNT_BLOCKED', 'This account is blocked.');
  }
  if (principal.role !== 'admin') {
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

function productIdFrom(value: string): ObjectId {
  return new ObjectId(value);
}

function validateProductForApproval(
  product: SellerProductDocument,
  categoryId: ObjectId,
): void {
  const parsed = createSellerProductBodySchema.safeParse({
    title: product.title,
    slug: product.slug,
    description: product.description,
    priceMinor: product.priceMinor,
    currency: product.currency,
    categoryId: categoryId.toHexString(),
    previewMedia: product.previewMedia,
    releaseNotes: product.releaseNotes ?? '',
  });
  if (!parsed.success) {
    throw invalidState('The product listing is incomplete or invalid and cannot be approved.');
  }
  const deliverable = product.deliverable;
  if (
    deliverable == null ||
    typeof deliverable.storageKey !== 'string' ||
    deliverable.storageKey.length === 0 ||
    typeof deliverable.originalFilename !== 'string' ||
    deliverable.originalFilename.length === 0 ||
    typeof deliverable.mimeType !== 'string' ||
    deliverable.mimeType.length === 0 ||
    !Number.isSafeInteger(deliverable.sizeBytes) ||
    deliverable.sizeBytes <= 0 ||
    !(deliverable.uploadedAt instanceof Date)
  ) {
    throw invalidState('A valid private deliverable is required before approval.');
  }
  if (!Array.isArray(product.previewMedia) || product.previewMedia.length === 0) {
    throw invalidState('At least one preview image is required before approval.');
  }
}

function snapshotForApproval(
  product: SellerProductDocument,
  categoryId: ObjectId,
  categoryName: string,
  actorId: ObjectId,
  approvedAt: Date,
): ProductVersionDocument {
  return {
    version: (product.currentVersion ?? 0) + 1,
    title: product.title,
    description: product.description,
    priceMinor: product.priceMinor,
    currency: product.currency,
    categoryId,
    categoryName,
    previewMedia: product.previewMedia ?? [],
    deliverable: product.deliverable!,
    changelog: product.releaseNotes ?? null,
    approvedBy: actorId,
    approvedAt,
  };
}

function expectedCurrentProduct(product: SellerProductDocument): Filter<SellerProductDocument> {
  return {
    status: product.status,
    published: product.published,
    updatedAt: product.updatedAt,
    'deliverable.storageKey': product.deliverable?.storageKey ?? null,
  };
}

export function createAdminProductsService(db: Db): AdminProductsService {
  return {
    async list(principal, query) {
      assertAdminPrincipal(principal);
      const { records, total } = await listAdminProducts(
        db,
        {
          ...(query.status !== undefined ? { status: query.status } : {}),
          ...(query.sellerId !== undefined ? { sellerId: new ObjectId(query.sellerId) } : {}),
          ...(query.categoryId !== undefined ? { categoryId: new ObjectId(query.categoryId) } : {}),
          ...(query.q !== undefined ? { q: query.q } : {}),
        },
        (query.page - 1) * query.limit,
        query.limit,
      );
      return {
        data: records.map(toAdminProduct),
        meta: buildPaginationMeta(query.page, query.limit, total),
      };
    },

    async get(principal, productId) {
      assertAdminPrincipal(principal);
      const record = await findAdminProduct(db, productIdFrom(productId));
      if (record === null) throw productNotFound();
      return toAdminProduct(record);
    },

    async moderate(principal, productId, input) {
      const actorId = assertAdminPrincipal(principal);
      const reason = input.reason?.trim();
      if (
        (input.action !== 'approve' && (!reason || reason.length === 0)) ||
        (reason !== undefined && reason.length > 1000)
      ) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          input.action === 'approve'
            ? 'The moderation note cannot exceed 1000 characters.'
            : 'A reason of 1 to 1000 characters is required.',
        );
      }
      if (input.action !== 'approve' && input.categoryId !== undefined) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'A category can only be reassigned when approving a product.',
        );
      }
      const id = productIdFrom(productId);
      const record = await findAdminProduct(db, id);
      if (record === null) throw productNotFound();
      const existing = record.product;
      const now = new Date();
      let update: Partial<SellerProductDocument>;

      if (input.action === 'approve') {
        if (existing.status !== 'pending_review' || existing.published) {
          throw invalidState('Only an unpublished submission can be approved.');
        }
        const categoryId =
          input.categoryId === undefined ? existing.categoryId : new ObjectId(input.categoryId);
        validateProductForApproval(existing, categoryId);
        const category = await findActiveCategoryForModeration(db, categoryId);
        if (category === null) {
          if (input.categoryId !== undefined) {
            throw new AppError(
              400,
              'INVALID_INPUT',
              'Choose an active product category.',
              [{ field: 'categoryId', message: 'The selected category is unavailable.' }],
            );
          }
          throw invalidState('The product category must be active before approval.');
        }
        const version = snapshotForApproval(existing, categoryId, category.name, actorId, now);
        const history = Array.isArray(existing.versionHistory) ? existing.versionHistory : [];
        update = {
          status: 'approved',
          published: true,
          categoryId,
          currentVersion: version.version,
          versionHistory: [...history.slice(-49), version],
          updatedAt: now,
          moderation: {
            ...existing.moderation,
            reviewedBy: actorId,
            reviewedAt: now,
            reason: reason ?? null,
          },
        };
      } else if (input.action === 'reject') {
        if (existing.status !== 'pending_review' || existing.published) {
          throw invalidState('Only an unpublished submission can be rejected.');
        }
        update = {
          status: 'rejected',
          published: false,
          updatedAt: now,
          moderation: {
            ...existing.moderation,
            reviewedBy: actorId,
            reviewedAt: now,
            reason: reason!,
          },
        };
      } else {
        if (existing.status !== 'approved') {
          throw invalidState('Only an approved product can be taken down.');
        }
        update = {
          status: 'archived',
          published: false,
          updatedAt: now,
          moderation: {
            ...existing.moderation,
            unpublishedBy: actorId,
            unpublishedAt: now,
            unpublishReason: reason!,
          },
        };
      }

      const updated = await transitionAdminProduct(
        db,
        id,
        expectedCurrentProduct(existing),
        update,
      );
      if (updated === null) {
        const current = await findAdminProduct(db, id);
        if (current === null) throw productNotFound();
        throw invalidState('The product changed before the moderation decision could be saved.');
      }
      const updatedRecord = await findAdminProduct(db, id);
      if (updatedRecord === null) throw productNotFound();
      return toAdminProduct(updatedRecord);
    },
  };
}
