import { z } from 'zod';
import {
  INT32_MAX,
  SLUG_PATTERN,
  optionalQueryTextSchema,
  paginationQueryShape,
  queryIntegerSchema,
} from '../../shared/validation.js';

export const catalogListQuerySchema = z
  .strictObject({
    q: optionalQueryTextSchema(100),
    category: z
      .string()
      .regex(SLUG_PATTERN, 'Must be a valid category slug.')
      .optional(),
    minPriceMinor: queryIntegerSchema(0, INT32_MAX).optional(),
    maxPriceMinor: queryIntegerSchema(0, INT32_MAX).optional(),
    sort: z.enum(['newest', 'price_asc', 'price_desc']).default('newest'),
    ...paginationQueryShape(24),
  })
  .superRefine((value, ctx) => {
    if (
      value.minPriceMinor !== undefined &&
      value.maxPriceMinor !== undefined &&
      value.minPriceMinor > value.maxPriceMinor
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxPriceMinor'],
        message: 'maxPriceMinor must be greater than or equal to minPriceMinor.',
      });
    }
  });

export const productSlugParamsSchema = z.strictObject({
  slug: z.string().regex(SLUG_PATTERN, 'Must be a valid product slug.'),
});

export type CatalogListQuery = z.infer<typeof catalogListQuerySchema>;
export type ProductSlugParams = z.infer<typeof productSlugParamsSchema>;
