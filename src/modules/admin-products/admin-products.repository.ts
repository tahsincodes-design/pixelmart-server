import { ObjectId, type Db, type Document, type Filter } from 'mongodb';
import type { AdminProductListQuery } from './admin-products.validator.js';
import type { SellerProductDocument } from '../seller-products/seller-products.repository.js';

interface SellerRecord extends Document {
  _id: ObjectId;
  storeProfile?: { name?: string | null } | null;
}

interface CategoryRecord extends Document {
  _id: ObjectId;
  name: string;
  slug: string;
}

export interface AdminProductFilter {
  status?: AdminProductListQuery['status'];
  sellerId?: ObjectId;
  categoryId?: ObjectId;
  q?: string;
}

const PRODUCTS = 'products';
const USERS = 'users';
const CATEGORIES = 'categories';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function hydrateAdminProducts(
  db: Db,
  products: SellerProductDocument[],
) {
  const sellerIds = [...new Map(
    products.map((product) => [product.sellerId.toHexString(), product.sellerId]),
  ).values()];
  const categoryIds = [...new Map(
    products.map((product) => [product.categoryId.toHexString(), product.categoryId]),
  ).values()];

  const [sellers, categories] = await Promise.all([
    sellerIds.length === 0
      ? Promise.resolve([])
      : db.collection<SellerRecord>(USERS)
          .find({ _id: { $in: sellerIds } }, { projection: { _id: 1, 'storeProfile.name': 1 } })
          .toArray(),
    categoryIds.length === 0
      ? Promise.resolve([])
      : db.collection<CategoryRecord>(CATEGORIES)
          .find({ _id: { $in: categoryIds } }, { projection: { _id: 1, name: 1, slug: 1 } })
          .toArray(),
  ]);
  const sellersById = new Map(sellers.map((seller) => [seller._id.toHexString(), seller]));
  const categoriesById = new Map(categories.map((category) => [category._id.toHexString(), category]));

  return products.map((product) => {
    const seller = sellersById.get(product.sellerId.toHexString());
    const category = categoriesById.get(product.categoryId.toHexString());
    return {
      product,
      sellerStoreName: seller?.storeProfile?.name ?? null,
      category: category === undefined
        ? null
        : {
            id: category._id.toHexString(),
            name: category.name,
            slug: category.slug,
          },
    };
  });
}

export async function listAdminProducts(
  db: Db,
  filter: AdminProductFilter,
  skip: number,
  limit: number,
) {
  const query: Filter<SellerProductDocument> = { deletedAt: null };
  if (filter.status !== undefined) query.status = filter.status;
  if (filter.sellerId !== undefined) query.sellerId = filter.sellerId;
  if (filter.categoryId !== undefined) query.categoryId = filter.categoryId;
  if (filter.q !== undefined) {
    const phrase = new RegExp(escapeRegex(filter.q), 'i');
    query.$or = [{ title: phrase }, { slug: phrase }];
  }

  const collection = db.collection<SellerProductDocument>(PRODUCTS);
  const [products, total] = await Promise.all([
    collection.find(query, { projection: { storageKey: 0 } })
      .sort({ updatedAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    collection.countDocuments(query),
  ]);
  return {
    records: await hydrateAdminProducts(db, products),
    total,
  };
}

export async function findAdminProduct(
  db: Db,
  productId: ObjectId,
) {
  const product = await db.collection<SellerProductDocument>(PRODUCTS)
    .findOne({ _id: productId, deletedAt: null });
  if (product === null) return null;
  const [record] = await hydrateAdminProducts(db, [product]);
  return record ?? null;
}

export async function transitionAdminProduct(
  db: Db,
  productId: ObjectId,
  expected: Filter<SellerProductDocument>,
  update: Partial<SellerProductDocument>,
): Promise<SellerProductDocument | null> {
  return db.collection<SellerProductDocument>(PRODUCTS).findOneAndUpdate(
    { _id: productId, deletedAt: null, ...expected },
    { $set: update },
    { returnDocument: 'after' },
  );
}
