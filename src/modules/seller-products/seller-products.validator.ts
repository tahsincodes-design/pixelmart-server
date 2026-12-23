import { z } from 'zod';
import {
  INT32_MAX,
  normalizedSlugSchema,
  objectIdSchema,
  optionalQueryTextSchema,
  paginationQueryShape,
  trimmedStringSchema,
} from '../../shared/validation.js';

export const sellerProductStatuses = [
  'draft',
  'pending_review',
  'approved',
  'rejected',
  'archived',
] as const;

const previewMediaSchema = z.strictObject({
  url: z.string().max(2048).refine((value) => {
    if (value.startsWith('/')) return !value.startsWith('//');
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'https:' || url.protocol === 'http:') &&
        url.username === '' &&
        url.password === ''
      );
    } catch {
      return false;
    }
  }, 'Preview URL must be a root-relative path or use HTTP or HTTPS.'),
  altText: trimmedStringSchema(1, 160),
  width: z.number().int().min(1).max(10_000),
  height: z.number().int().min(1).max(10_000),
  sortOrder: z.number().int().min(0).max(5),
});

const previewMediaListSchema = z
  .array(previewMediaSchema)
  .max(6)
  .refine(
    (items) => new Set(items.map((item) => item.sortOrder)).size === items.length,
    'Preview image sort positions must be unique.',
  );

const productFields = {
  title: trimmedStringSchema(3, 120),
  slug: normalizedSlugSchema(3, 80),
  description: trimmedStringSchema(10, 10_000),
  tags: z.array(trimmedStringSchema(1, 30)).max(10).optional(),
  priceMinor: z.number().int().min(1).max(INT32_MAX),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, 'Currency must be a three-letter code.')
    .optional(),
  categoryId: objectIdSchema,
  previewMedia: previewMediaListSchema.optional(),
  releaseNotes: trimmedStringSchema(0, 1000).optional(),
};

export const sellerProductListQuerySchema = z.strictObject({
  status: z.enum(sellerProductStatuses).optional(),
  q: optionalQueryTextSchema(100),
  ...paginationQueryShape(24),
});

export const sellerProductIdParamsSchema = z.strictObject({
  id: objectIdSchema,
});

export const createSellerProductBodySchema = z.strictObject(productFields);

export const updateSellerProductBodySchema = z
  .strictObject({
    title: productFields.title.optional(),
    slug: productFields.slug.optional(),
    description: productFields.description.optional(),
    tags: productFields.tags,
    priceMinor: productFields.priceMinor.optional(),
    currency: productFields.currency,
    categoryId: productFields.categoryId.optional(),
    previewMedia: productFields.previewMedia,
    releaseNotes: productFields.releaseNotes,
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'At least one product field must be provided.',
  });

export const submitSellerProductBodySchema = z.strictObject({});

const optionalReasonSchema = z.strictObject({
  reason: trimmedStringSchema(0, 1000).optional(),
});

export const archiveSellerProductBodySchema = optionalReasonSchema;
export const unpublishSellerProductBodySchema = optionalReasonSchema;

export type SellerProductListQuery = z.infer<typeof sellerProductListQuerySchema>;
export type SellerProductIdParams = z.infer<typeof sellerProductIdParamsSchema>;
export type CreateSellerProductBody = z.infer<typeof createSellerProductBodySchema>;
export type UpdateSellerProductBody = z.infer<typeof updateSellerProductBodySchema>;
export type UnpublishSellerProductBody = z.infer<typeof unpublishSellerProductBodySchema>;
export type ArchiveSellerProductBody = z.infer<typeof archiveSellerProductBodySchema>;
