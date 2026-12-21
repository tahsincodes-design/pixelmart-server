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
  // Documents & Printables
  {
    name: 'E-books & Guides',
    slug: 'ebooks-guides',
    description: 'Downloadable books, how-to guides and in-depth reference reads.',
  },
  {
    name: 'Checklists & Cheat Sheets',
    slug: 'checklists-cheat-sheets',
    description: 'Actionable checklists and quick-reference cheat sheets for everyday work.',
  },
  {
    name: 'Printable Planners & Journals',
    slug: 'printable-planners-journals',
    description: 'Print-ready planners, trackers and journals for organizing life and work.',
  },
  {
    name: 'Study Notes & Worksheets',
    slug: 'study-notes-worksheets',
    description: 'Structured study notes and practice worksheets for learners and educators.',
  },
  {
    name: 'Resume & CV Layouts',
    slug: 'resume-cv-layouts',
    description: 'Editable resume and CV templates for standout job applications.',
  },
  {
    name: 'Business & Legal Templates',
    slug: 'business-legal-templates',
    description: 'Ready-to-customize business documents, contracts and legal templates.',
  },
  {
    name: 'Recipes & Meal Plans',
    slug: 'recipes-meal-plans',
    description: 'Printable recipe collections and organized weekly meal plans.',
  },
  {
    name: 'Printable Art & Posters',
    slug: 'printable-art-posters',
    description: 'Print-ready wall art, posters and decorative prints.',
  },
  {
    name: 'Coloring Pages & Activity Sheets',
    slug: 'coloring-pages-activity-sheets',
    description: 'Coloring pages and fun activity sheets for kids and adults.',
  },
  // Visuals & Graphics
  {
    name: 'Wallpapers & Backgrounds',
    slug: 'wallpapers-backgrounds',
    description: 'High-resolution wallpapers and backgrounds for screens and projects.',
  },
  {
    name: 'Digital Art & Illustrations',
    slug: 'digital-art-illustrations',
    description: 'Original digital artwork and illustrations for personal or commercial use.',
  },
  {
    name: 'Stock Photography',
    slug: 'stock-photography',
    description: 'Curated photographs ready for websites, campaigns and creative projects.',
  },
  {
    name: 'Icons & UI Graphics',
    slug: 'icons-ui-graphics',
    description: 'Icon sets and interface graphics for polished digital products.',
  },
  {
    name: 'Social Media Graphics',
    slug: 'social-media-graphics',
    description: 'Templates and graphics for engaging social media content.',
  },
  {
    name: 'Textures & Overlays',
    slug: 'textures-overlays',
    description: 'Textures, overlays and finishing assets for richer visuals.',
  },
  {
    name: 'Clipart & Stickers',
    slug: 'clipart-stickers',
    description: 'Clipart packs and sticker designs for print and digital projects.',
  },
  {
    name: 'Product Mockup Images',
    slug: 'product-mockup-images',
    description: 'Realistic mockups for showcasing products, packaging and branding.',
  },
  {
    name: 'Logos & Brand Marks',
    slug: 'logos-brand-marks',
    description: 'Logo designs and brand marks ready to represent a business.',
  },
  // Audio
  {
    name: 'Royalty-Free Music',
    slug: 'royalty-free-music',
    description: 'Licensed music tracks for videos, podcasts and commercial projects.',
  },
  {
    name: 'Sound Effects',
    slug: 'sound-effects',
    description: 'Sound effects and audio accents for video, games and productions.',
  },
  {
    name: 'Podcasts & Audio Lessons',
    slug: 'podcasts-audio-lessons',
    description: 'Podcast episodes and listenable audio lessons on useful topics.',
  },
  {
    name: 'Ambient & Lo-Fi Tracks',
    slug: 'ambient-lofi-tracks',
    description: 'Relaxing ambient and lo-fi tracks for focus, study and unwinding.',
  },
  // Video
  {
    name: 'Stock Video Footage',
    slug: 'stock-video-footage',
    description: 'High-quality video clips for editing, ads and creative storytelling.',
  },
  {
    name: 'Motion Backgrounds & Loops',
    slug: 'motion-backgrounds-loops',
    description: 'Loopable motion backgrounds and animated visuals for any screen.',
  },
  {
    name: 'Video Tutorials & Workshops',
    slug: 'video-tutorials-workshops',
    description: 'Practical video courses and workshops to build new skills.',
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
