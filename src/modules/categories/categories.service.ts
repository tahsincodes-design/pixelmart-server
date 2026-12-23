import { ObjectId, type Db } from 'mongodb';
import { AppError } from '../../shared/errors.js';
import { buildPaginationMeta, type PaginatedResult } from '../../shared/http.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import {
  toAdminCategory,
  toCategoryPublic,
  type AdminCategory,
  type CategoryDocument,
  type CategoryPublic,
} from './categories.dto.js';
import {
  countProductsReferencingCategory,
  findActiveCategoryById,
  findCategoryByNameInsensitive,
  findCategoryBySlugAnyState,
  insertCategory,
  listAdminCategories,
  listPublicCategories,
  listSellerCategories,
  updateCategory as updateCategoryRecord,
  type AdminCategoryFilter,
  type CategoryUpdate,
} from './categories.repository.js';
import type {
  AdminCategoryListQuery,
  CreateCategoryBody,
  CreateSellerCategoryBody,
  DeleteCategoryBody,
  PublicCategoryListQuery,
  SellerCategoryListQuery,
  UpdateCategoryBody,
} from './categories.validator.js';

export interface CategoriesService {
  listPublic(query: PublicCategoryListQuery): Promise<PaginatedResult<CategoryPublic>>;
  listSeller(principal: AuthenticatedPrincipal, query: SellerCategoryListQuery): Promise<PaginatedResult<CategoryPublic>>;
  listAdmin(
    principal: AuthenticatedPrincipal,
    query: AdminCategoryListQuery,
  ): Promise<PaginatedResult<AdminCategory>>;
  createCategory(
    principal: AuthenticatedPrincipal,
    input: CreateCategoryBody,
  ): Promise<AdminCategory>;
  createSellerCategory(
    principal: AuthenticatedPrincipal,
    input: CreateSellerCategoryBody,
  ): Promise<CategoryPublic>;
  updateCategory(
    principal: AuthenticatedPrincipal,
    categoryId: string,
    input: UpdateCategoryBody,
  ): Promise<AdminCategory>;
  deleteCategory(
    principal: AuthenticatedPrincipal,
    categoryId: string,
    input: DeleteCategoryBody,
  ): Promise<void>;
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

function assertSellerPrincipal(principal: AuthenticatedPrincipal): ObjectId {
  if (principal.blocked) {
    throw new AppError(403, 'ACCOUNT_BLOCKED', 'This account is blocked.');
  }
  if (principal.role !== 'seller') {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  }
  return new ObjectId(principal.userId);
}

/** Derives a lowercase kebab-case category slug from a display name. */
export function slugifyCategoryName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

function normalizeCategoryName(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}

function categorySlugIsUsable(slug: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length >= 2;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 11000
  );
}

function duplicateSlugError(): AppError {
  return new AppError(409, 'CONFLICT', 'A category with this slug already exists.');
}

function duplicateNameError(): AppError {
  return new AppError(409, 'CONFLICT', 'A category with this name already exists.');
}

function skipFor(page: number, limit: number): number {
  return (page - 1) * limit;
}

export function createCategoriesService(db: Db): CategoriesService {
  return {
    async listPublic(query) {
      const { docs, total } = await listPublicCategories(
        db,
        skipFor(query.page, query.limit),
        query.limit,
      );
      return {
        data: docs.map(toCategoryPublic),
        meta: buildPaginationMeta(query.page, query.limit, total),
      };
    },

    async listSeller(principal, query) {
      assertSellerPrincipal(principal);
      const { docs, total } = await listSellerCategories(db, query.q, skipFor(query.page, query.limit), query.limit);
      return { data: docs.map(toCategoryPublic), meta: buildPaginationMeta(query.page, query.limit, total) };
    },

    async listAdmin(principal, query) {
      assertAdminPrincipal(principal);
      const filter: AdminCategoryFilter = {};
      if (query.q !== undefined) filter.q = query.q;
      if (query.active !== undefined) filter.active = query.active;
      const { docs, total } = await listAdminCategories(
        db,
        filter,
        skipFor(query.page, query.limit),
        query.limit,
      );
      const counts = await Promise.all(docs.map((doc) => countProductsReferencingCategory(db, doc._id)));
      return {
        data: docs.map((doc, index) => toAdminCategory(doc, counts[index] ?? 0)),
        meta: buildPaginationMeta(query.page, query.limit, total),
      };
    },

    async createCategory(principal, input) {
      const actorId = assertAdminPrincipal(principal);
      const name = normalizeCategoryName(input.name);

      if ((await findCategoryBySlugAnyState(db, input.slug)) !== null) {
        throw duplicateSlugError();
      }
      if ((await findCategoryByNameInsensitive(db, name)) !== null) {
        throw duplicateNameError();
      }

      const now = new Date();
      const doc: Omit<CategoryDocument, '_id'> = {
        name,
        slug: input.slug,
        active: input.active,
        createdBy: actorId,
        updatedBy: actorId,
        lastChangeReason: null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        deletedBy: null,
        deleteReason: null,
        schemaVersion: 1,
        ...(input.description !== undefined ? { description: input.description } : {}),
      };

      try {
        const insertedId = await insertCategory(db, doc);
        return toAdminCategory({ _id: insertedId, ...doc });
      } catch (error) {
        if (isDuplicateKeyError(error)) throw duplicateSlugError();
        throw error;
      }
    },

    async createSellerCategory(principal, input) {
      const actorId = assertSellerPrincipal(principal);
      const name = normalizeCategoryName(input.name);
      const slugBase = slugifyCategoryName(name);
      if (!categorySlugIsUsable(slugBase)) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'Category name must include at least two letters or numbers.',
          [{ field: 'name', message: 'Use letters or numbers in the category name.' }],
        );
      }
      if ((await findCategoryByNameInsensitive(db, name)) !== null) {
        throw duplicateNameError();
      }

      let slug = slugBase;
      let suffixNumber = 2;
      while ((await findCategoryBySlugAnyState(db, slug)) !== null) {
        const suffix = `-${suffixNumber}`;
        slug = `${slugBase.slice(0, 60 - suffix.length).replace(/-+$/g, '')}${suffix}`;
        suffixNumber += 1;
        if (suffixNumber > 50) throw duplicateSlugError();
      }

      const now = new Date();
      const doc: Omit<CategoryDocument, '_id'> = {
        name,
        slug,
        active: true,
        createdBy: actorId,
        updatedBy: actorId,
        lastChangeReason: 'Added by seller',
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        deletedBy: null,
        deleteReason: null,
        schemaVersion: 1,
        ...(input.description !== undefined ? { description: input.description } : {}),
      };

      try {
        const insertedId = await insertCategory(db, doc);
        return toCategoryPublic({ _id: insertedId, ...doc });
      } catch (error) {
        if (isDuplicateKeyError(error)) throw duplicateSlugError();
        throw error;
      }
    },

    async updateCategory(principal, categoryId, input) {
      const actorId = assertAdminPrincipal(principal);
      const id = new ObjectId(categoryId);
      const existing = await findActiveCategoryById(db, id);
      if (existing === null) {
        throw new AppError(404, 'NOT_FOUND', 'The requested category was not found.');
      }

      if (input.slug !== undefined) {
        const sameSlug = await findCategoryBySlugAnyState(db, input.slug);
        if (sameSlug !== null && !sameSlug._id.equals(id)) {
          throw duplicateSlugError();
        }
      }
      if (input.name !== undefined) {
        const sameName = await findCategoryByNameInsensitive(db, normalizeCategoryName(input.name), id);
        if (sameName !== null) {
          throw duplicateNameError();
        }
      }

      const update: CategoryUpdate = {
        updatedBy: actorId,
        updatedAt: new Date(),
      };
      if (input.name !== undefined) update.name = normalizeCategoryName(input.name);
      if (input.slug !== undefined) update.slug = input.slug;
      if (input.description !== undefined) update.description = input.description;
      if (input.active !== undefined) update.active = input.active;
      if (input.reason !== undefined) update.lastChangeReason = input.reason;

      try {
        const updated = await updateCategoryRecord(db, id, update);
        if (updated === null) {
          throw new AppError(404, 'NOT_FOUND', 'The requested category was not found.');
        }
        return toAdminCategory(updated);
      } catch (error) {
        if (isDuplicateKeyError(error)) throw duplicateSlugError();
        throw error;
      }
    },

    async deleteCategory(principal, categoryId, input) {
      const actorId = assertAdminPrincipal(principal);
      const id = new ObjectId(categoryId);

      const existing = await findActiveCategoryById(db, id);
      if (existing === null) {
        throw new AppError(404, 'NOT_FOUND', 'The requested category was not found.');
      }

      const references = await countProductsReferencingCategory(db, id);
      if (references > 0) {
        throw new AppError(
          409,
          'CATEGORY_IN_USE',
          'Category cannot be deleted while products reference it.',
        );
      }

      const now = new Date();
      const updated = await updateCategoryRecord(db, id, {
        active: false,
        deletedAt: now,
        deletedBy: actorId,
        deleteReason: input.reason,
        updatedBy: actorId,
        updatedAt: now,
      });
      if (updated === null) {
        throw new AppError(404, 'NOT_FOUND', 'The requested category was not found.');
      }
    },
  };
}
