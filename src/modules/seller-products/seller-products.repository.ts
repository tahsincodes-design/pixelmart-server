import { ObjectId, type Db, type Document, type Filter } from 'mongodb';
import type { PreviewMedia } from '../catalog/catalog.dto.js';
import type {
  CreateSellerProductBody,
  SellerProductListQuery,
} from './seller-products.validator.js';

export type SellerProductStatus =
  | 'draft'
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 'archived';

export interface ProductDeliverableDocument {
  storageKey?: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: Date;
  sha256?: string;
}

export interface ProductVersionDocument {
  version: number;
  title: string;
  description: string;
  tags?: string[];
  priceMinor: number;
  currency: string;
  categoryId: ObjectId;
  categoryName: string;
  previewMedia: PreviewMedia[];
  deliverable: ProductDeliverableDocument;
  changelog: string | null;
  approvedBy: ObjectId;
  approvedAt: Date;
}

export interface SellerProductDocument extends Document {
  _id: ObjectId;
  sellerId: ObjectId;
  categoryId: ObjectId;
  title: string;
  slug: string;
  description: string;
  tags?: string[];
  priceMinor: number;
  currency: string;
  previewMedia?: PreviewMedia[];
  deliverable?: ProductDeliverableDocument | null;
  status: SellerProductStatus;
  published: boolean;
  moderation: {
    submittedAt: Date | null;
    reviewedBy?: ObjectId | null;
    reviewedAt: Date | null;
    reason: string | null;
    unpublishedBy?: ObjectId | null;
    unpublishedAt: Date | null;
    unpublishReason: string | null;
  };
  releaseNotes?: string;
  currentVersion?: number;
  versionHistory?: ProductVersionDocument[];
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
}

export type SellerProductCreate = Omit<CreateSellerProductBody, 'categoryId' | 'currency'> & {
  categoryId: ObjectId;
  currency: string;
};

export type SellerProductUpdate = Partial<
  Pick<
    SellerProductDocument,
    | 'title'
    | 'slug'
    | 'description'
    | 'tags'
    | 'priceMinor'
    | 'currency'
    | 'categoryId'
    | 'previewMedia'
    | 'releaseNotes'
  >
>;

export interface SellerProductListFilter {
  status?: SellerProductListQuery['status'];
  q?: string;
}

const PRODUCTS = 'products';
const CATEGORIES = 'categories';

function productCollection(db: Db) {
  return db.collection<SellerProductDocument>(PRODUCTS);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ownedProductFilter(
  sellerId: ObjectId,
  productId: ObjectId,
): Filter<SellerProductDocument> {
  return { _id: productId, sellerId, deletedAt: null };
}

export async function listSellerProducts(
  db: Db,
  sellerId: ObjectId,
  filter: SellerProductListFilter,
  skip: number,
  limit: number,
): Promise<{ docs: SellerProductDocument[]; total: number }> {
  const query: Filter<SellerProductDocument> = { sellerId, deletedAt: null };
  if (filter.status !== undefined) query.status = filter.status;
  if (filter.q !== undefined) {
    const phrase = new RegExp(escapeRegex(filter.q), 'i');
    query.$or = [{ title: phrase }, { slug: phrase }];
  }

  const collection = productCollection(db);
  const [docs, total] = await Promise.all([
    collection
      .find(query, { projection: { storageKey: 0 } })
      .sort({ updatedAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    collection.countDocuments(query),
  ]);
  return { docs, total };
}

export async function findSellerProduct(
  db: Db,
  sellerId: ObjectId,
  productId: ObjectId,
): Promise<SellerProductDocument | null> {
  return productCollection(db).findOne(ownedProductFilter(sellerId, productId));
}

export async function findProductBySlug(
  db: Db,
  slug: string,
): Promise<SellerProductDocument | null> {
  return productCollection(db).findOne({ slug }, { projection: { _id: 1, sellerId: 1 } });
}

export async function findActiveCategory(
  db: Db,
  categoryId: ObjectId,
): Promise<boolean> {
  const category = await db.collection(CATEGORIES).findOne(
    { _id: categoryId, active: true, deletedAt: null },
    { projection: { _id: 1 } },
  );
  return category !== null;
}

export async function findActiveCategoryForModeration(
  db: Db,
  categoryId: ObjectId,
): Promise<{ name: string; slug: string } | null> {
  const category = await db.collection<{ name: string; slug: string }>(CATEGORIES).findOne(
    { _id: categoryId, active: true, deletedAt: null },
    { projection: { _id: 0, name: 1, slug: 1 } },
  );
  return category === null ? null : { name: category.name, slug: category.slug };
}

export async function insertSellerProduct(
  db: Db,
  doc: Omit<SellerProductDocument, '_id'>,
): Promise<SellerProductDocument> {
  const result = await productCollection(db).insertOne(doc as SellerProductDocument);
  const inserted = await productCollection(db).findOne({ _id: result.insertedId });
  if (inserted === null) {
    throw new Error('Inserted seller product could not be read back.');
  }
  return inserted;
}

export async function updateSellerProduct(
  db: Db,
  sellerId: ObjectId,
  productId: ObjectId,
  update: Partial<SellerProductDocument>,
): Promise<SellerProductDocument | null> {
  return productCollection(db).findOneAndUpdate(
    {
      ...ownedProductFilter(sellerId, productId),
      status: { $ne: 'archived' },
    },
    { $set: update },
    { returnDocument: 'after' },
  );
}

export async function transitionSellerProduct(
  db: Db,
  sellerId: ObjectId,
  productId: ObjectId,
  expected: Filter<SellerProductDocument>,
  update: Partial<SellerProductDocument>,
): Promise<SellerProductDocument | null> {
  return productCollection(db).findOneAndUpdate(
    { ...ownedProductFilter(sellerId, productId), ...expected },
    { $set: update },
    { returnDocument: 'after' },
  );
}

export async function replaceSellerProductDeliverable(
  db: Db,
  sellerId: ObjectId,
  productId: ObjectId,
  expected: Filter<SellerProductDocument>,
  wasApproved: boolean,
  deliverable: NonNullable<SellerProductDocument['deliverable']>,
  updatedAt: Date,
  moderation: SellerProductDocument['moderation'],
): Promise<SellerProductDocument | null> {
  return productCollection(db).findOneAndUpdate(
    { ...ownedProductFilter(sellerId, productId), ...expected },
    {
      $set: {
        deliverable,
        updatedAt,
        ...(wasApproved
          ? {
              status: 'pending_review',
              published: false,
              moderation,
            }
          : {}),
      },
    },
    { returnDocument: 'after' },
  );
}
