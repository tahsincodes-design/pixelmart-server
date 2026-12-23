import { ObjectId, type Db, type Document } from 'mongodb';
import type { PublicProductRow } from './catalog.dto.js';
import {
  buildPublicCategoryFilter,
  buildPublicProductFilter,
  buildPublicSellerFilter,
} from './public-visibility.js';

export type CatalogSort = 'newest' | 'price_asc' | 'price_desc';

export interface CatalogPipelineInput {
  sellerId?: ObjectId;
  keyword?: string;
  keywordMode?: 'text' | 'substring';
  categoryId?: ObjectId;
  minPriceMinor?: number;
  maxPriceMinor?: number;
  sort: CatalogSort;
  skip: number;
  limit: number;
}

const PRODUCT_COLLECTION = 'products';
const CATEGORY_COLLECTION = 'categories';
const USER_COLLECTION = 'users';
const ENTITLEMENT_COLLECTION = 'entitlements';

/** Treat catalog input as literal text, never as user supplied regex syntax. */
export function escapeCatalogSearch(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PUBLIC_PRODUCT_PROJECTION = {
  _id: 1,
  title: 1,
  slug: 1,
  currentVersion: 1,
  description: 1,
  priceMinor: 1,
  currency: 1,
  previewMedia: { $ifNull: ['$previewMedia', []] },
  createdAt: 1,
  updatedAt: 1,
  category: {
    _id: '$category._id',
    name: '$category.name',
    slug: '$category.slug',
  },
  seller: {
    _id: '$seller._id',
    storeName: '$seller.storeName',
  },
};

function sortSpecFor(sort: CatalogSort): Record<string, 1 | -1> {
  switch (sort) {
    case 'price_asc':
      return { priceMinor: 1, _id: 1 };
    case 'price_desc':
      return { priceMinor: -1, _id: -1 };
    case 'newest':
      return { createdAt: -1, _id: -1 };
  }
}

function buildLookupStages(): Document[] {
  return [
    {
      $lookup: {
        from: USER_COLLECTION,
        let: { sellerId: '$sellerId' },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ['$_id', '$$sellerId'] },
              ...buildPublicSellerFilter(),
            },
          },
          { $project: { _id: 1, storeName: '$storeProfile.name' } },
        ],
        as: 'seller',
      },
    },
    { $unwind: '$seller' },
    {
      $lookup: {
        from: CATEGORY_COLLECTION,
        let: { categoryId: '$categoryId' },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ['$_id', '$$categoryId'] },
              ...buildPublicCategoryFilter(),
            },
          },
          { $project: { _id: 1, name: 1, slug: 1 } },
        ],
        as: 'category',
      },
    },
    { $unwind: '$category' },
  ];
}

/** Builds the public catalog aggregation pipeline with the shared predicate. */
export function buildCatalogPipeline(input: CatalogPipelineInput): Document[] {
  const match: Record<string, unknown> = { ...buildPublicProductFilter() };
  if (input.sellerId !== undefined) match.sellerId = input.sellerId;
  if (input.categoryId !== undefined) match.categoryId = input.categoryId;
  const priceFilter: Record<string, number> = {};
  if (input.minPriceMinor !== undefined) priceFilter.$gte = input.minPriceMinor;
  if (input.maxPriceMinor !== undefined) priceFilter.$lte = input.maxPriceMinor;
  if (Object.keys(priceFilter).length > 0) match.priceMinor = priceFilter;

  const search = input.keyword === undefined ? null : new RegExp(escapeCatalogSearch(input.keyword), 'i');
  return [
    { $match: match },
    ...buildLookupStages(),
    ...(search === null ? [] : [{ $match: { $or: [
      { title: search }, { description: search }, { tags: search },
      { 'category.name': search }, { 'category.slug': search },
    ] } }]),
    { $sort: sortSpecFor(input.sort) },
    { $project: PUBLIC_PRODUCT_PROJECTION },
    {
      $facet: {
        data: [{ $skip: input.skip }, { $limit: input.limit }],
        meta: [{ $count: 'total' }],
      },
    },
  ];
}

export function buildCatalogDetailPipeline(slug: string, sellerId?: ObjectId): Document[] {
  return [
    { $match: { slug, ...buildPublicProductFilter(), ...(sellerId ? { sellerId } : {}) } },
    ...buildLookupStages(),
    { $project: { ...PUBLIC_PRODUCT_PROJECTION, tags: { $ifNull: ['$tags', []] } } },
    { $limit: 1 },
  ];
}

export async function findPublicCategoryIdBySlug(
  db: Db,
  slug: string,
): Promise<ObjectId | null> {
  const category = await db
    .collection<{ _id: ObjectId }>(CATEGORY_COLLECTION)
    .findOne(
      { slug, ...buildPublicCategoryFilter() },
      { projection: { _id: 1 } },
    );
  return category?._id ?? null;
}

export async function aggregatePublicProducts(
  db: Db,
  input: CatalogPipelineInput,
): Promise<{ rows: PublicProductRow[]; total: number }> {
  const results = await db
    .collection(PRODUCT_COLLECTION)
    .aggregate<{ data?: PublicProductRow[]; meta?: Array<{ total?: number }> }>(
      buildCatalogPipeline(input),
    )
    .toArray();
  const page = results[0];
  const total = page?.meta?.[0]?.total;
  return {
    rows: page?.data ?? [],
    total: typeof total === 'number' ? total : 0,
  };
}

export async function findPublicProductBySlug(
  db: Db,
  slug: string,
  sellerId?: ObjectId,
): Promise<PublicProductRow | null> {
  const rows = await db
    .collection(PRODUCT_COLLECTION)
    .aggregate<PublicProductRow>(buildCatalogDetailPipeline(slug, sellerId))
    .toArray();
  return rows[0] ?? null;
}

/** Returns visible products in the same category or sharing source tags. */
export async function findRelatedPublicProducts(
  db: Db,
  source: PublicProductRow & { tags?: string[] },
  limit: number,
  sellerId?: ObjectId,
): Promise<PublicProductRow[]> {
  const related: Record<string, unknown>[] = [{ categoryId: source.category._id }];
  if (source.tags?.length) related.push({ tags: { $in: source.tags } });
  return db.collection(PRODUCT_COLLECTION).aggregate<PublicProductRow>([
    { $match: { ...buildPublicProductFilter(), ...(sellerId ? { sellerId } : {}), _id: { $ne: source._id }, $or: related } },
    ...buildLookupStages(),
    { $project: PUBLIC_PRODUCT_PROJECTION },
    { $limit: limit },
  ]).toArray();
}

export async function findPublicProductsByIds(
  db: Db,
  productIds: ObjectId[],
): Promise<PublicProductRow[]> {
  if (productIds.length === 0) return [];
  return db
    .collection(PRODUCT_COLLECTION)
    .aggregate<PublicProductRow>([
      { $match: { _id: { $in: productIds }, ...buildPublicProductFilter() } },
      ...buildLookupStages(),
      { $project: PUBLIC_PRODUCT_PROJECTION },
    ])
    .toArray();
}

/** Ownership predicate D-04: an active entitlement for this buyer+product. */
export async function hasActiveEntitlement(
  db: Db,
  buyerId: ObjectId,
  productId: ObjectId,
): Promise<boolean> {
  const entitlement = await db
    .collection(ENTITLEMENT_COLLECTION)
    .findOne(
      { buyerId, productId, status: 'active' },
      { projection: { _id: 1 } },
    );
  return entitlement !== null;
}
