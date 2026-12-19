import 'dotenv/config';
import { ConnectionString } from 'mongodb-connection-string-url';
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

const mongodbUriSchema = z
  .string()
  .trim()
  .min(1, 'MONGODB_URI is required.')
  .superRefine((value, ctx) => {
    if (/\s/.test(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'MONGODB_URI must be a valid mongodb:// or mongodb+srv:// connection string.',
      });
      return;
    }

    let connectionString: ConnectionString;
    try {
      connectionString = new ConnectionString(value);
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'MONGODB_URI must be a valid mongodb:// or mongodb+srv:// connection string.',
      });
      return;
    }

    if (connectionString.hosts.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'MONGODB_URI must include at least one host.',
      });
    }
  });

const databaseNameSchema = z
  .string()
  .trim()
  .min(1, 'DB_NAME is required.')
  .max(63, 'DB_NAME must be at most 63 characters.')
  .regex(
    /^[A-Za-z0-9_-]+$/,
    'DB_NAME may contain only letters, digits, underscores and hyphens.',
  );

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  TRUSTED_ORIGINS: trustedOriginsSchema,
  MONGODB_URI: mongodbUriSchema,
  DB_NAME: databaseNameSchema,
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
  mongodbUri: parsed.data.MONGODB_URI,
  dbName: parsed.data.DB_NAME,
});

export type Env = typeof env;
