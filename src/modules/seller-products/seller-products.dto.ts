import type { ObjectId } from 'mongodb';
import { z } from 'zod';
import { serializeDate } from '../../shared/http.js';
import { previewMediaSchema, type PreviewMedia } from '../catalog/catalog.dto.js';
import type { SellerProductDocument } from './seller-products.repository.js';

const dateOrNullSchema = z.string().nullable();

export const sellerProductSchema = z.strictObject({
  id: z.string(),
  sellerId: z.string(),
  categoryId: z.string(),
  title: z.string(),
  slug: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  priceMinor: z.number(),
  currency: z.string(),
  previewMedia: z.array(previewMediaSchema),
  deliverable: z.strictObject({
    originalFilename: z.string(),
    mimeType: z.string(),
    sizeBytes: z.number(),
    uploadedAt: z.string(),
  }).nullable(),
  status: z.enum(['draft', 'pending_review', 'approved', 'rejected', 'archived']),
  published: z.boolean(),
  moderation: z.strictObject({
    submittedAt: dateOrNullSchema,
    reviewedAt: dateOrNullSchema,
    reason: z.string().nullable(),
    unpublishedAt: dateOrNullSchema,
    unpublishReason: z.string().nullable(),
  }),
  releaseNotes: z.string(),
  currentVersion: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SellerProduct = z.infer<typeof sellerProductSchema>;

function serializedNullableDate(value: Date | null | undefined): string | null {
  return value == null ? null : serializeDate(value);
}

function safeDeliverable(
  value: SellerProductDocument['deliverable'],
): SellerProduct['deliverable'] {
  if (
    value == null ||
    typeof value.originalFilename !== 'string' ||
    typeof value.mimeType !== 'string' ||
    typeof value.sizeBytes !== 'number' ||
    !(value.uploadedAt instanceof Date)
  ) {
    return null;
  }
  return {
    originalFilename: value.originalFilename,
    mimeType: value.mimeType,
    sizeBytes: value.sizeBytes,
    uploadedAt: serializeDate(value.uploadedAt),
  };
}

function asId(value: ObjectId): string {
  return value.toHexString();
}

export function toSellerProduct(doc: SellerProductDocument): SellerProduct {
  const media: PreviewMedia[] = Array.isArray(doc.previewMedia)
    ? doc.previewMedia
    : [];
  return {
    id: asId(doc._id),
    sellerId: asId(doc.sellerId),
    categoryId: asId(doc.categoryId),
    title: doc.title,
    slug: doc.slug,
    description: doc.description,
    tags: doc.tags ?? [],
    priceMinor: doc.priceMinor,
    currency: doc.currency,
    previewMedia: media,
    deliverable: safeDeliverable(doc.deliverable),
    status: doc.status,
    published: doc.published,
    moderation: {
      submittedAt: serializedNullableDate(doc.moderation?.submittedAt),
      reviewedAt: serializedNullableDate(doc.moderation?.reviewedAt),
      reason: doc.moderation?.reason ?? null,
      unpublishedAt: serializedNullableDate(doc.moderation?.unpublishedAt),
      unpublishReason: doc.moderation?.unpublishReason ?? null,
    },
    releaseNotes: doc.releaseNotes ?? '',
    currentVersion: doc.currentVersion ?? 0,
    createdAt: serializeDate(doc.createdAt),
    updatedAt: serializeDate(doc.updatedAt),
  };
}
