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
  findCategoryByName,
  findCategoryBySlugAnyState,
  insertCategory,
  listAdminCategories,
  listPublicCategories,
  updateCategory as updateCategoryRecord,
  type AdminCategoryFilter,
  type CategoryUpdate,
} from './categories.repository.js';
import type {
  AdminCategoryListQuery,
  CreateCategoryBody,
  DeleteCategoryBody,
  PublicCategoryListQuery,
  UpdateCategoryBody,
} from './categories.validator.js';

export interface CategoriesService {
  listPublic(query: PublicCategoryListQuery): Promise<PaginatedResult<CategoryPublic>>;
  listAdmin(
    principal: AuthenticatedPrincipal,
    query: AdminCategoryListQuery,
  ): Promise<PaginatedResult<AdminCategory>>;
  createCategory(
    principal: AuthenticatedPrincipal,
    input: CreateCategoryBody,
  ): Promise<AdminCategory>;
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
      return {
        data: docs.map(toAdminCategory),
        meta: buildPaginationMeta(query.page, query.limit, total),
      };
    },

    async createCategory(principal, input) {
      const actorId = assertAdminPrincipal(principal);

      if ((await findCategoryBySlugAnyState(db, input.slug)) !== null) {
        throw duplicateSlugError();
      }
      if ((await findCategoryByName(db, input.name)) !== null) {
        throw duplicateNameError();
      }

      const now = new Date();
      const doc: Omit<CategoryDocument, '_id'> = {
        name: input.name,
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
        const sameName = await findCategoryByName(db, input.name, id);
        if (sameName !== null) {
          throw duplicateNameError();
        }
      }

      const update: CategoryUpdate = {
        updatedBy: actorId,
        updatedAt: new Date(),
      };
      if (input.name !== undefined) update.name = input.name;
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
