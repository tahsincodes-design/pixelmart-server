import { z } from 'zod';
import { env } from '../../config/env.js';
import { INT32_MAX, SLUG_PATTERN } from '../../shared/validation.js';
import {
  aiPlainTextInputSchema,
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
