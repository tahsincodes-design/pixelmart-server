import { z } from 'zod';
import { env } from '../../config/env.js';
import { INT32_MAX, SLUG_PATTERN } from '../../shared/validation.js';
import {
  aiPlainTextInputSchema,
  aiOptionalPlainTextInputSchema,
  containsUnsafeControlCharacters,
} from './ai.validation.js';

/** CAP-1 hard input ceiling from the API contract (docs/api-contracts.md). */
export const CATALOG_SEARCH_HARD_MAX_INPUT_CHARS = 500;
export const CATALOG_SEARCH_MAX_INPUT_CHARS = Math.min(
  env.aiMaxInputChars,
  CATALOG_SEARCH_HARD_MAX_INPUT_CHARS,
);
export const CATALOG_SEARCH_PLAN_MAX_KEYWORDS_CHARS = 100;

export function createCatalogSearchBodySchema(maxInputChars: number) {
  return z.strictObject({
    q: aiPlainTextInputSchema(maxInputChars),
  });
}

/** POST /api/v1/ai/catalog-search strict request body. */
export const catalogSearchBodySchema = createCatalogSearchBodySchema(
  CATALOG_SEARCH_MAX_INPUT_CHARS,
);

export type CatalogSearchBody = z.infer<typeof catalogSearchBodySchema>;

export const listingAssistantBodySchema = z.strictObject({
  name: aiPlainTextInputSchema(120).refine((value) => !/[<>]/.test(value), 'Must be plain text.'),
  category: aiPlainTextInputSchema(60).refine((value) => !/[<>]/.test(value), 'Must be plain text.'),
  keyFeatures: z.array(aiPlainTextInputSchema(160).refine((value) => !/[<>]/.test(value), 'Must be plain text.')).min(1).max(12),
  description: aiOptionalPlainTextInputSchema(10_000).refine((value) => value === undefined || !/[<>]/.test(value), 'Must be plain text.'),
  tone: z.enum(['professional', 'friendly', 'concise']).default('professional'),
});
export type ListingAssistantBody = z.infer<typeof listingAssistantBodySchema>;

const safeListingText = (max: number) => z.string().trim().min(1).max(max)
  .refine((value) => !containsUnsafeControlCharacters(value), 'Text contains control characters.')
  .refine((value) => !/[<>]/.test(value), 'Text must be plain text.');
export const listingAssistantOutputSchema = z.strictObject({
  title: safeListingText(120).refine((value) => value.length >= 3),
  description: safeListingText(10_000).refine((value) => value.length >= 10),
  tags: z.array(safeListingText(30)).min(1).max(10),
  categorySlug: z.string().regex(SLUG_PATTERN).optional(),
});
export type ListingAssistantOutput = z.infer<typeof listingAssistantOutputSchema>;

const moderationText = (max: number) => z.string().trim().min(1).max(max);
export const moderationAssistModelOutputSchema = z.strictObject({
  riskLevel: z.enum(['low', 'medium', 'high']),
  detectedIssues: z.array(z.strictObject({
    kind: z.enum(['quality_concern', 'missing_information', 'inconsistency']),
    evidence: moderationText(300),
    explanation: moderationText(400),
  })).max(10),
  missingOrInconsistentInformation: z.array(moderationText(240)).max(10),
  suggestedAction: z.enum(['approve', 'request_changes', 'reject']),
  suggestionExplanation: moderationText(600),
  categorySuggestions: z.array(z.string().regex(SLUG_PATTERN)).max(3).default([]),
});
export type ModerationAssistModelOutput = z.infer<typeof moderationAssistModelOutputSchema>;
export const moderationAssistOutputSchema = moderationAssistModelOutputSchema.extend({
  policyConcerns: z.array(moderationText(400)).max(10),
  categorySuggestions: z.array(z.strictObject({ slug: z.string().regex(SLUG_PATTERN), name: moderationText(60) })).max(3),
});
export type ModerationAssistOutput = z.infer<typeof moderationAssistOutputSchema>;

const KEYWORD_ALLOWED_PATTERN =
  /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} &'’.,+\-()/]*$/u;

const planKeywordsSchema = z.preprocess(
  (value) => {
    if (typeof value !== 'string') return value;
    return value.trim().replace(/\s+/g, ' ');
  },
  z
    .string()
    .min(1, 'keywords must not be empty.')
    .max(
      CATALOG_SEARCH_PLAN_MAX_KEYWORDS_CHARS,
      `keywords must be at most ${CATALOG_SEARCH_PLAN_MAX_KEYWORDS_CHARS} characters.`,
    )
    .refine(
      (value) => !containsUnsafeControlCharacters(value),
      'keywords must not contain control characters.',
    )
    .refine(
      (value) => KEYWORD_ALLOWED_PATTERN.test(value),
      'keywords must contain only plain words and basic punctuation.',
    ),
);

const optionalPlanCategorySlugSchema = z.preprocess(
  (value) => (value === null ? undefined : value),
  z
    .string()
    .trim()
    .min(2)
    .max(60)
    .regex(SLUG_PATTERN, 'categorySlug must be a lowercase kebab-case slug.')
    .optional(),
);

const optionalPlanPriceSchema = z.preprocess(
  (value) => (value === null ? undefined : value),
  z.number().int().min(0).max(INT32_MAX).optional(),
);

/**
 * Strict model-output schema for the CAP-1 search plan. Unknown fields,
 * wrong types, MongoDB operators, HTML and out-of-range prices are rejected;
 * the caller treats any rejection as an invalid plan and falls back.
 */
export const catalogSearchPlanSchema = z
  .strictObject({
    keywords: planKeywordsSchema,
    categorySlug: optionalPlanCategorySlugSchema,
    minPriceMinor: optionalPlanPriceSchema,
    maxPriceMinor: optionalPlanPriceSchema,
  })
  .superRefine((value, ctx) => {
    if (
      value.minPriceMinor !== undefined &&
      value.maxPriceMinor !== undefined &&
      value.minPriceMinor > value.maxPriceMinor
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxPriceMinor'],
        message: 'maxPriceMinor must be greater than or equal to minPriceMinor.',
      });
    }
  });

export type CatalogSearchPlan = z.infer<typeof catalogSearchPlanSchema>;
