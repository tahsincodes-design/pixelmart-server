import type { ObjectId } from 'mongodb';
import { z } from 'zod';
import { sellerProductSchema, toSellerProduct } from '../seller-products/seller-products.dto.js';
import type { SellerProductDocument } from '../seller-products/seller-products.repository.js';

const nullableIdSchema = z.string().nullable();

export const adminProductSchema = z.strictObject({
  ...sellerProductSchema.shape,
  seller: z.strictObject({
    id: z.string(),
    storeName: z.string(),
  }),
  category: z.strictObject({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
  }).nullable(),
  moderation: sellerProductSchema.shape.moderation.extend({
    reviewedBy: nullableIdSchema,
    unpublishedBy: nullableIdSchema,
  }),
});

export type AdminProduct = z.infer<typeof adminProductSchema>;

export interface AdminProductRecord {
  product: SellerProductDocument;
  sellerStoreName: string | null;
  category: {
    id: string;
    name: string;
    slug: string;
  } | null;
}

function nullableObjectId(value: ObjectId | null | undefined): string | null {
  return value == null ? null : value.toHexString();
}

export function toAdminProduct(record: AdminProductRecord): AdminProduct {
  const { product } = record;
  const base = toSellerProduct(product);
  return {
    ...base,
    seller: {
      id: product.sellerId.toHexString(),
      storeName: record.sellerStoreName ?? '',
    },
    category: record.category,
    moderation: {
      ...base.moderation,
      reviewedBy: nullableObjectId(product.moderation?.reviewedBy),
      unpublishedBy: nullableObjectId(product.moderation?.unpublishedBy),
    },
  };
}
