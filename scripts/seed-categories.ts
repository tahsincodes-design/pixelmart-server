import { ObjectId, type Document } from 'mongodb';
import { env } from '../src/config/env.js';
import { connectDatabase, disconnectDatabase } from '../src/db/mongo.js';
import type { CategoryDocument } from '../src/modules/categories/categories.dto.js';

interface AdminDocument extends Document {
  role?: unknown;
  blocked?: unknown;
  deletedAt?: unknown;
}

const CATEGORY_SEEDS = [
  {
    name: 'UI Kits & Templates',
    slug: 'ui-kits-templates',
    description: 'Reusable interface kits, templates and design systems.',
  },
  {
    name: 'Graphics & Design',
    slug: 'graphics-design',
    description: 'Illustrations, icons, graphics and other design assets.',
  },
  {
    name: 'Web Development',
    slug: 'web-development',
    description: 'Themes, components and resources for building websites.',
  },
  {
    name: 'Software & Code',
    slug: 'software-code',
    description: 'Software tools, scripts, source code and developer utilities.',
  },
  {
    name: 'E-books & Guides',
    slug: 'ebooks-guides',
    description: 'Digital books, practical guides and reference materials.',
  },
  {
    name: 'Photography & Media',
    slug: 'photography-media',
    description: 'Photographs, stock media and creative visual resources.',
  },
  {
    name: 'Audio & Music',
    slug: 'audio-music',
    description: 'Music, sound effects, loops and audio production resources.',
  },
  {
    name: 'Video & Motion',
    slug: 'video-motion',
    description: 'Video assets, motion graphics and animation resources.',
  },
  {
    name: 'Business & Marketing',
    slug: 'business-marketing',
    description: 'Business resources, marketing materials and growth tools.',
  },
  {
    name: 'Education & Courses',
    slug: 'education-courses',
    description: 'Online courses, lessons and educational resources.',
  },
] as const;

const MONGODB_URI_PATTERN = /mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi;
const PASSWORD_PATTERN = /(password=)[^&\s"'<>]+/gi;

class CategorySeedError extends Error {}

function safeErrorSummary(error: unknown): {
  name: string;
  code?: string | number;
  message: string;
} {
  if (!(error instanceof Error)) {
    return { name: 'UnknownError', message: 'Non-error value thrown' };
  }

  const message = error.message
    .replace(MONGODB_URI_PATTERN, 'mongodb://[redacted]')
    .replace(PASSWORD_PATTERN, '$1[redacted]');
  const rawCode: unknown = (error as { code?: unknown }).code;
  const code =
    typeof rawCode === 'string' || typeof rawCode === 'number'
      ? rawCode
      : undefined;

  return {
    name: error.name,
    ...(code !== undefined ? { code } : {}),
    message,
  };
}

async function main(): Promise<void> {
  if (!process.argv.includes('--confirm')) {
    throw new CategorySeedError(
      'Refusing to write categories without --confirm. Verify MONGODB_URI and DB_NAME first.',
    );
  }
  if (env.isProduction && !process.argv.includes('--confirm-production')) {
    throw new CategorySeedError(
      'Production seeding additionally requires --confirm-production.',
    );
  }

  try {
    const database = await connectDatabase();
    const admin = await database
      .collection<AdminDocument>('users')
      .findOne(
        { role: 'admin', blocked: { $ne: true }, deletedAt: null },
        { projection: { _id: 1 } },
      );
    if (admin === null || !(admin._id instanceof ObjectId)) {
      throw new CategorySeedError(
        'No active, unblocked Admin account was found. Bootstrap an Admin before seeding categories.',
      );
    }

    const categories = database.collection<CategoryDocument>('categories');
    const now = new Date();
    let inserted = 0;
    let alreadyPresent = 0;

    for (const seed of CATEGORY_SEEDS) {
      const document: Omit<CategoryDocument, '_id'> = {
        ...seed,
        active: true,
        createdBy: admin._id,
        updatedBy: admin._id,
        lastChangeReason: null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        deletedBy: null,
        deleteReason: null,
        schemaVersion: 1,
      };
      const result = await categories.updateOne(
        { slug: seed.slug },
        { $setOnInsert: document },
        { upsert: true },
      );
      if (result.upsertedCount === 1) inserted += 1;
      else alreadyPresent += 1;
    }

    console.log(JSON.stringify({
      level: 'info',
      component: 'seed-categories',
      message: 'Category seed completed.',
      inserted,
      alreadyPresent,
    }));
  } finally {
    try {
      await disconnectDatabase();
    } catch {
      process.exitCode = 1;
    }
  }
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    level: 'error',
    component: 'seed-categories',
    message: 'Category seed failed.',
    error: safeErrorSummary(error),
  }));
  process.exitCode = 1;
});
