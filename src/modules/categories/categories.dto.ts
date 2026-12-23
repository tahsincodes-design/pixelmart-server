import type { ObjectId } from 'mongodb';
import { z } from 'zod';
import { serializeDate } from '../../shared/http.js';

export interface CategoryDocument {
  _id: ObjectId;
  name: string;
  slug: string;
  description?: string | null;
  active: boolean;
  createdBy: ObjectId;
  updatedBy: ObjectId;
  lastChangeReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  deletedBy?: ObjectId | null;
  deleteReason?: string | null;
  schemaVersion?: number;
}

export const categoryPublicSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string(),
});

export type CategoryPublic = z.infer<typeof categoryPublicSchema>;

export const adminCategorySchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  active: z.boolean(),
  createdBy: z.string(),
  updatedBy: z.string(),
  lastChangeReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  productCount: z.number().int().nonnegative().optional(),
});

export type AdminCategory = z.infer<typeof adminCategorySchema>;

function idToString(value: ObjectId): string {
  return value.toHexString();
}

function descriptionOf(value: string | null | undefined): string {
  return typeof value === 'string' ? value : '';
}

export function toCategoryPublic(doc: CategoryDocument): CategoryPublic {
  return {
    id: idToString(doc._id),
    name: doc.name,
    slug: doc.slug,
    description: descriptionOf(doc.description),
  };
}

export function toAdminCategory(doc: CategoryDocument, productCount?: number): AdminCategory {
  return {
    id: idToString(doc._id),
    name: doc.name,
    slug: doc.slug,
    description: descriptionOf(doc.description),
    active: doc.active,
    createdBy: idToString(doc.createdBy),
    updatedBy: idToString(doc.updatedBy),
    lastChangeReason:
      typeof doc.lastChangeReason === 'string' ? doc.lastChangeReason : null,
    createdAt: serializeDate(doc.createdAt),
    updatedAt: serializeDate(doc.updatedAt),
    ...(productCount !== undefined ? { productCount } : {}),
  };
}
