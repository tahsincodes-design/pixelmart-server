import type { ObjectId } from 'mongodb';
import { z } from 'zod';
import { serializeDate } from '../../shared/http.js';

export const previewMediaSchema = z.strictObject({
  url: z.string(),
  altText: z.string(),
  width: z.number(),
  height: z.number(),
  sortOrder: z.number(),
});

export type PreviewMedia = z.infer<typeof previewMediaSchema>;

export const publicProductCardSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  priceMinor: z.number(),
  currency: z.string(),
  cover: previewMediaSchema.nullable(),
  category: z.strictObject({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
  }),
  seller: z.strictObject({
    id: z.string(),
    storeName: z.string(),
  }),
  createdAt: z.string(),
});

export type PublicProductCard = z.infer<typeof publicProductCardSchema>;

export const publicProductDetailSchema = z.strictObject({
  ...publicProductCardSchema.shape,
  description: z.string(),
  tags: z.array(z.string()),
  previewMedia: z.array(previewMediaSchema),
  updatedAt: z.string(),
  viewer: z.strictObject({ owned: z.boolean() }).nullable(),
});

export type PublicProductDetail = z.infer<typeof publicProductDetailSchema>;

/** Allowlisted repository projection for public product reads. */
export interface PublicProductRow {
  _id: ObjectId;
  title: string;
  slug: string;
  currentVersion?: number;
  description?: string | null;
  priceMinor: number;
  currency: string;
  previewMedia?: unknown;
  createdAt: Date;
  updatedAt: Date;
  tags?: string[];
  category: {
    _id: ObjectId;
    name: string;
    slug: string;
  };
  seller: {
    _id: ObjectId;
    storeName?: string | null;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toPreviewMedia(value: unknown): PreviewMedia | null {
  if (!isRecord(value)) return null;
  const { url, altText, width, height, sortOrder } = value;
  if (
    typeof url !== 'string' ||
    typeof altText !== 'string' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    typeof sortOrder !== 'number'
  ) {
    return null;
  }
  return { url, altText, width, height, sortOrder };
}

function mapPreviewMedia(value: unknown): PreviewMedia[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(toPreviewMedia)
    .filter((item): item is PreviewMedia => item !== null)
    .sort((left, right) => left.sortOrder - right.sortOrder);
}

function toCardFields(row: PublicProductRow): {
  card: PublicProductCard;
  previewMedia: PreviewMedia[];
} {
  const previewMedia = mapPreviewMedia(row.previewMedia);
  const cover = previewMedia[0] ?? null;
  const card: PublicProductCard = {
    id: row._id.toHexString(),
    title: row.title,
    slug: row.slug,
    priceMinor: row.priceMinor,
    currency: row.currency,
    cover,
    category: {
      id: row.category._id.toHexString(),
      name: row.category.name,
      slug: row.category.slug,
    },
    seller: {
      id: row.seller._id.toHexString(),
      storeName: typeof row.seller.storeName === 'string' ? row.seller.storeName : '',
    },
    createdAt: serializeDate(row.createdAt),
  };
  return { card, previewMedia };
}

export function toPublicProductCard(row: PublicProductRow): PublicProductCard {
  return toCardFields(row).card;
}

export function toPublicProductDetail(
  row: PublicProductRow,
  viewer: { owned: boolean } | null,
): PublicProductDetail {
  const { card, previewMedia } = toCardFields(row);
  return {
    ...card,
    description: typeof row.description === 'string' ? row.description : '',
    tags: Array.isArray(row.tags)
      ? row.tags.filter((tag): tag is string => typeof tag === 'string')
      : [],
    previewMedia,
    updatedAt: serializeDate(row.updatedAt),
    viewer: viewer === null ? null : { owned: viewer.owned },
  };
}
