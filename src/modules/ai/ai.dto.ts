import { z } from 'zod';
import { publicProductCardSchema } from '../catalog/catalog.dto.js';

export const catalogSearchPlanDtoSchema = z.strictObject({
  keywords: z.string().min(1).max(100),
  categorySlug: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .optional(),
  minPriceMinor: z.number().int().min(0).max(2_147_483_647).optional(),
  maxPriceMinor: z.number().int().min(0).max(2_147_483_647).optional(),
});

export type CatalogSearchPlanDto = z.infer<typeof catalogSearchPlanDtoSchema>;

export const catalogSearchFallbackSchema = z.enum(['keyword']);
export type CatalogSearchFallback = z.infer<typeof catalogSearchFallbackSchema>;

export const catalogSearchMetaSchema = z
  .strictObject({
    page: z.number().int().min(1),
    limit: z.number().int().min(1).max(100),
    total: z.number().int().min(0),
    totalPages: z.number().int().min(0),
    aiApplied: z.boolean(),
    fallback: catalogSearchFallbackSchema.nullable(),
    plan: catalogSearchPlanDtoSchema.optional(),
    notice: z.string().min(1).max(300).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.aiApplied) {
      if (value.fallback !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['fallback'],
          message: 'AI-applied responses must have a null fallback.',
        });
      }
      if (value.plan === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['plan'],
          message: 'AI-applied responses must include the applied search plan.',
        });
      }
      if (value.notice !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['notice'],
          message: 'AI-applied responses must not include a fallback notice.',
        });
      }
      return;
    }

    if (value.fallback !== 'keyword') {
      ctx.addIssue({
        code: 'custom',
        path: ['fallback'],
        message: 'Fallback responses must use the keyword fallback.',
      });
    }
    if (value.plan !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['plan'],
        message: 'Fallback responses must not include a search plan.',
      });
    }
    if (value.notice === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['notice'],
        message: 'Fallback responses must include a notice.',
      });
    }
  });

export type CatalogSearchMeta = z.infer<typeof catalogSearchMetaSchema>;

export const catalogSearchResponseSchema = z.strictObject({
  data: z.array(publicProductCardSchema),
  meta: catalogSearchMetaSchema,
});

export type CatalogSearchResponse = z.infer<typeof catalogSearchResponseSchema>;
