import 'dotenv/config';
import { z } from 'zod';

/**
 * Parses a single allowlisted browser origin.
 * Accepts only full http/https origins (scheme + host + optional port).
 */
function normalizeOrigin(entry: string): string | null {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;

  return url.origin;
}

const trustedOriginsSchema = z
  .string()
  .trim()
  .default('')
  .superRefine((value, ctx) => {
    if (value === '') return;

    for (const entry of value.split(',')) {
      const candidate = entry.trim();
      if (candidate === '' || normalizeOrigin(candidate) === null) {
        ctx.addIssue({
          code: 'custom',
          message: 'Each entry must be an exact http(s) origin, e.g. https://app.example.com',
        });
      }
    }
  })
  .transform((value): string[] => {
    if (value === '') return [];
    const origins = value
      .split(',')
      .map((entry) => normalizeOrigin(entry.trim()))
      .filter((origin): origin is string => origin !== null);
    return [...new Set(origins)];
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  TRUSTED_ORIGINS: trustedOriginsSchema,
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Fail fast without printing environment values.
  const issues = parsed.error.issues.map((issue) => {
    const field = issue.path.join('.') || 'env';
    return `  - ${field}: ${issue.message}`;
  });
  console.error(`Invalid environment configuration:\n${issues.join('\n')}`);
  process.exit(1);
}

export const env = Object.freeze({
  nodeEnv: parsed.data.NODE_ENV,
  isProduction: parsed.data.NODE_ENV === 'production',
  port: parsed.data.PORT,
  trustProxyHops: parsed.data.TRUST_PROXY_HOPS,
  trustedOrigins: parsed.data.TRUSTED_ORIGINS,
});

export type Env = typeof env;
