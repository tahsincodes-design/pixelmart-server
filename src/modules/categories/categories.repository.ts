import { ObjectId, type Collection, type Db, type Filter } from 'mongodb';
import { buildPublicCategoryFilter } from '../catalog/public-visibility.js';
import type { CategoryDocument } from './categories.dto.js';

export type NewCategoryDocument = Omit<CategoryDocument, '_id'>;
export type CategoryUpdate = Partial<Omit<CategoryDocument, '_id' | 'createdAt' | 'createdBy'>>;

export interface AdminCategoryFilter {
  q?: string;
  active?: boolean;
}

const CATEGORY_COLLECTION = 'categories';
const PRODUCT_COLLECTION = 'products';

const PUBLIC_PROJECTION = {
  _id: 1,
  name: 1,
  slug: 1,
  description: 1,
} as const;

const ADMIN_PROJECTION = {
  _id: 1,
  name: 1,
  slug: 1,
  description: 1,
  active: 1,
  createdBy: 1,
  updatedBy: 1,
  lastChangeReason: 1,
  createdAt: 1,
  updatedAt: 1,
} as const;

function categories(db: Db): Collection<CategoryDocument> {
  return db.collection<CategoryDocument>(CATEGORY_COLLECTION);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildAdminFilter(filter: AdminCategoryFilter): Filter<CategoryDocument> {
  const query: Filter<CategoryDocument> = { deletedAt: null };
  if (filter.active !== undefined) query.active = filter.active;
  if (filter.q !== undefined) {
    const partial = new RegExp(escapeRegex(filter.q), 'i');
    query.$or = [{ name: partial }, { slug: partial }];
  }
  return query;
}

export async function listSellerCategories(db: Db, q: string | undefined, skip: number, limit: number): Promise<{ docs: CategoryDocument[]; total: number }> {
  const query: Filter<CategoryDocument> = { active: true, deletedAt: null };
  if (q !== undefined && q.trim() !== '') {
    const partial = new RegExp(escapeRegex(q.trim()), 'i');
    query.$or = [{ name: partial }, { slug: partial }];
  }
  const collection = categories(db);
  const [docs, total] = await Promise.all([
    collection.find(query, { projection: PUBLIC_PROJECTION }).sort({ name: 1, _id: 1 }).skip(skip).limit(limit).toArray(),
    collection.countDocuments(query),
  ]);
  return { docs, total };
}

export async function listPublicCategories(
  db: Db,
  skip: number,
  limit: number,
): Promise<{ docs: CategoryDocument[]; total: number }> {
  const filter: Filter<CategoryDocument> = { active: true, deletedAt: null };
  const collection = categories(db);
  const [docs, total] = await Promise.all([
    collection
      .find(filter, { projection: PUBLIC_PROJECTION })
      .sort({ name: 1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  return { docs, total };
}

/** Public active category options used to validate AI search plans. */
export async function listActivePublicCategoryOptions(
  db: Db,
): Promise<Array<Pick<CategoryDocument, '_id' | 'name' | 'slug'>>> {
  return categories(db)
    .find(buildPublicCategoryFilter(), {
      projection: { _id: 1, name: 1, slug: 1 },
    })
    .sort({ name: 1, _id: 1 })
    .toArray();
}

export async function listAdminCategories(
  db: Db,
  filter: AdminCategoryFilter,
  skip: number,
  limit: number,
): Promise<{ docs: CategoryDocument[]; total: number }> {
  const query = buildAdminFilter(filter);
  const collection = categories(db);
  const [docs, total] = await Promise.all([
    collection
      .find(query, { projection: ADMIN_PROJECTION })
      .sort({ name: 1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    collection.countDocuments(query),
  ]);
  return { docs, total };
}

export async function findActiveCategoryById(
  db: Db,
  id: ObjectId,
): Promise<CategoryDocument | null> {
  return categories(db).findOne({ _id: id, deletedAt: null });
}

export async function findCategoryBySlugAnyState(
  db: Db,
  slug: string,
): Promise<CategoryDocument | null> {
  return categories(db).findOne({ slug }, { projection: { _id: 1, slug: 1 } });
}

export async function findCategoryByName(
  db: Db,
  name: string,
  excludeId?: ObjectId,
): Promise<CategoryDocument | null> {
  const filter: Filter<CategoryDocument> = { name, deletedAt: null };
  if (excludeId !== undefined) filter._id = { $ne: excludeId };
  return categories(db).findOne(filter, { projection: { _id: 1, name: 1 } });
}

/** Case-insensitive exact-name lookup used by seller-submitted category creation. */
export async function findCategoryByNameInsensitive(
  db: Db,
  name: string,
  excludeId?: ObjectId,
): Promise<CategoryDocument | null> {
  const filter: Filter<CategoryDocument> = {
    name: new RegExp(`^${escapeRegex(name)}$`, 'i'),
    deletedAt: null,
  };
  if (excludeId !== undefined) filter._id = { $ne: excludeId };
  return categories(db).findOne(filter, { projection: { _id: 1, name: 1 } });
}

export async function insertCategory(
  db: Db,
  doc: NewCategoryDocument,
): Promise<ObjectId> {
  const result = await categories(db).insertOne(doc as CategoryDocument);
  return result.insertedId;
}

export async function updateCategory(
  db: Db,
  id: ObjectId,
  update: CategoryUpdate,
): Promise<CategoryDocument | null> {
  return categories(db).findOneAndUpdate({ _id: id, deletedAt: null }, { $set: update }, {
    returnDocument: 'after',
  });
}

export async function countProductsReferencingCategory(
  db: Db,
  categoryId: ObjectId,
): Promise<number> {
  return db.collection(PRODUCT_COLLECTION).countDocuments({ categoryId });
}
