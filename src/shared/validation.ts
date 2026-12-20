import { z } from 'zod';

export const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/;
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const INT32_MAX = 2_147_483_647;

export const objectIdSchema = z
  .string()
  .regex(OBJECT_ID_PATTERN, 'Must be a 24-character lowercase hexadecimal id.');

/** Parses an HTTP query integer strictly from its string representation. */
export function queryIntegerSchema(min: number, max: number) {
  return z
    .string()
    .regex(/^\d+$/, 'Must be an integer.')
    .transform((value) => Number(value))
    .pipe(z.number().int().min(min).max(max));
}

export function paginationQueryShape(defaultLimit: number) {
  return {
    page: queryIntegerSchema(1, INT32_MAX).default(1),
    limit: queryIntegerSchema(1, 100).default(defaultLimit),
  };
}

/** Trims a required string input before enforcing length bounds. */
export function trimmedStringSchema(min: number, max: number) {
  return z.preprocess(
    (value) => (typeof value === 'string' ? value.trim() : value),
    z.string().min(min).max(max),
  );
}

/** Query text: trimmed; empty/whitespace-only values are treated as omitted. */
export function optionalQueryTextSchema(max: number) {
  return z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  }, z.string().min(1).max(max).optional());
}

/** Slugs are normalized (trim + lowercase) before shape validation. */
export function normalizedSlugSchema(minLength: number, maxLength: number) {
  return z.preprocess(
    (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
    z
      .string()
      .min(minLength)
      .max(maxLength)
      .regex(SLUG_PATTERN, 'Must be lowercase kebab-case.'),
  );
}

export function optionalQueryBooleanSchema() {
  return z.preprocess((value) => {
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    return value;
  }, z.boolean().optional());
}
