import { z } from 'zod';
import {
  normalizedSlugSchema,
  objectIdSchema,
  optionalQueryBooleanSchema,
  optionalQueryTextSchema,
  paginationQueryShape,
  trimmedStringSchema,
} from '../../shared/validation.js';

export const publicCategoryListQuerySchema = z.strictObject({
  ...paginationQueryShape(20),
});

export const adminCategoryListQuerySchema = z.strictObject({
  q: optionalQueryTextSchema(100),
  active: optionalQueryBooleanSchema(),
  ...paginationQueryShape(20),
});

export const sellerCategoryListQuerySchema = z.strictObject({ q: optionalQueryTextSchema(100), ...paginationQueryShape(20) });

export const categoryIdParamsSchema = z.strictObject({
  id: objectIdSchema,
});

export const createCategoryBodySchema = z.strictObject({
  name: trimmedStringSchema(2, 60),
  slug: normalizedSlugSchema(2, 60),
  description: trimmedStringSchema(1, 500).optional(),
  active: z.boolean().default(true),
});

/**
 * Sellers submit only a display name and optional description. The slug and
 * audit fields are derived and assigned by the server.
 */
export const createSellerCategoryBodySchema = z.strictObject({
  name: trimmedStringSchema(2, 60),
  description: trimmedStringSchema(1, 300).optional(),
});

export const updateCategoryBodySchema = z
  .strictObject({
    name: trimmedStringSchema(2, 60).optional(),
    slug: normalizedSlugSchema(2, 60).optional(),
    description: trimmedStringSchema(1, 500).optional(),
    active: z.boolean().optional(),
    // PATCH reason is optional with only a 500-character upper bound.
    reason: trimmedStringSchema(0, 500).optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.slug !== undefined ||
      value.description !== undefined ||
      value.active !== undefined ||
      value.reason !== undefined,
    { message: 'At least one category field must be provided.' },
  );

export const deleteCategoryBodySchema = z.strictObject({
  reason: trimmedStringSchema(1, 500),
});

export type PublicCategoryListQuery = z.infer<typeof publicCategoryListQuerySchema>;
export type AdminCategoryListQuery = z.infer<typeof adminCategoryListQuerySchema>;
export type SellerCategoryListQuery = z.infer<typeof sellerCategoryListQuerySchema>;
export type CategoryIdParams = z.infer<typeof categoryIdParamsSchema>;
export type CreateCategoryBody = z.infer<typeof createCategoryBodySchema>;
export type CreateSellerCategoryBody = z.infer<typeof createSellerCategoryBodySchema>;
export type UpdateCategoryBody = z.infer<typeof updateCategoryBodySchema>;
export type DeleteCategoryBody = z.infer<typeof deleteCategoryBodySchema>;
