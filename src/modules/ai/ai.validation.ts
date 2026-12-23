import { z } from 'zod';
import { AiError } from './ai.errors.js';

// Reject C0/C1 control characters while allowing normal line breaks and tabs
// in user-provided plain text.
const UNSAFE_INPUT_CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export function containsUnsafeControlCharacters(value: string): boolean {
  return UNSAFE_INPUT_CONTROL_CHARACTERS.test(value);
}

/** Shared required plain-text input schema with trimming and a configurable cap. */
export function aiPlainTextInputSchema(maxChars: number) {
  return z.preprocess(
    (value) => (typeof value === 'string' ? value.trim() : value),
    z
      .string()
      .min(1, 'Must not be empty.')
      .max(maxChars, `Must be at most ${maxChars} characters.`)
      .refine(
        (value) => !containsUnsafeControlCharacters(value),
        'Must not contain control characters.',
      ),
  );
}

/** Shared optional plain-text input schema; empty/whitespace values are omitted. */
export function aiOptionalPlainTextInputSchema(maxChars: number) {
  return z.preprocess(
    (value) => {
      if (typeof value !== 'string') return value;
      const trimmed = value.trim();
      return trimmed.length === 0 ? undefined : trimmed;
    },
    z
      .string()
      .max(maxChars, `Must be at most ${maxChars} characters.`)
      .refine(
        (value) => !containsUnsafeControlCharacters(value),
        'Must not contain control characters.',
      )
      .optional(),
  );
}

/** Removes a single markdown code fence wrapper around model JSON output. */
export function stripMarkdownCodeFences(value: string): string {
  let text = value.trim();
  if (!text.startsWith('```')) return text;

  text = text.replace(/^```[A-Za-z0-9_-]*[ \t]*\r?\n?/, '');
  const closingIndex = text.lastIndexOf('```');
  if (closingIndex !== -1) {
    text = text.slice(0, closingIndex);
  }
  return text.trim();
}

export interface ParseAiJsonOptions {
  readonly maxChars?: number;
}

/**
 * Parses model JSON output after stripping markdown fences and validates it
 * against a strict Zod schema. Any failure becomes an invalid_output AiError
 * without exposing raw model text.
 */
export function parseAiJsonOutput<T>(
  value: string,
  schema: z.ZodType<T>,
  options: ParseAiJsonOptions = {},
): T {
  if (options.maxChars !== undefined && value.length > options.maxChars) {
    throw new AiError('invalid_output', 'AI output exceeded the configured length limit.');
  }

  const normalized = stripMarkdownCodeFences(value);
  if (normalized.length === 0) {
    throw new AiError('invalid_output', 'AI output was empty.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch {
    throw new AiError('invalid_output', 'AI output was not valid JSON.');
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new AiError('invalid_output', 'AI output did not match the required schema.');
  }
  return result.data;
}
