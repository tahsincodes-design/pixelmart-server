import { z } from 'zod';
import {
  objectIdSchema,
  optionalQueryTextSchema,
  paginationQueryShape,
  trimmedStringSchema,
} from '../../shared/validation.js';
import { sellerProductStatuses } from '../seller-products/seller-products.validator.js';

export const adminProductListQuerySchema = z.strictObject({
  status: z.enum(sellerProductStatuses).optional(),
  sellerId: objectIdSchema.optional(),
  categoryId: objectIdSchema.optional(),
  q: optionalQueryTextSchema(100),
  ...paginationQueryShape(24),
});

export const adminProductIdParamsSchema = z.strictObject({
  id: objectIdSchema,
});

export const productModerationBodySchema = z
  .strictObject({
    action: z.enum(['approve', 'reject', 'unpublish']),
    reason: trimmedStringSchema(0, 1000).optional(),
    categoryId: objectIdSchema.optional(),
  })
  .superRefine((value, context) => {
    if (
      (value.action === 'reject' || value.action === 'unpublish') &&
      (!value.reason || value.reason.length === 0)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'A reason is required for rejection and takedown.',
      });
    }
    if (value.action !== 'approve' && value.categoryId !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['categoryId'],
        message: 'A category can only be reassigned when approving a product.',
      });
    }
  });

export type AdminProductListQuery = z.infer<typeof adminProductListQuerySchema>;
export type AdminProductIdParams = z.infer<typeof adminProductIdParamsSchema>;
export type ProductModerationBody = z.infer<typeof productModerationBodySchema>;
