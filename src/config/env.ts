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

function emptyToUndefined(value: unknown): unknown {
  return typeof value === 'string' && value.trim() === '' ? undefined : value;
}

/** Parses an absolute http(s) URL without credentials, query or fragment. */
function parseHttpUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  return url;
}

const booleanStringSchema = z.preprocess((value) => {
  if (value === undefined || value === '') return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return value;
}, z.boolean());

const betterAuthUrlSchema = z
  .string()
  .trim()
  .min(1, 'BETTER_AUTH_URL is required.')
  .superRefine((value, ctx) => {
    const url = parseHttpUrl(value);
    if (url === null) {
      ctx.addIssue({
        code: 'custom',
        message:
          'BETTER_AUTH_URL must be an absolute http(s) URL without credentials, query or hash.',
      });
      return;
    }
    if (url.pathname.replace(/\/+$/, '') !== '/api/auth') {
      ctx.addIssue({
        code: 'custom',
        message: 'BETTER_AUTH_URL must end with /api/auth.',
      });
    }
  })
  .transform((value) => `${new URL(value).origin}/api/auth`);

const optionalJwksUrlSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      if (parseHttpUrl(value) === null) {
        ctx.addIssue({
          code: 'custom',
          message:
            'JWT_JWKS_URL must be an absolute http(s) URL without credentials, query or hash.',
        });
      }
    })
    .optional(),
);

const cookieDomainSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .max(253, 'COOKIE_DOMAIN must be at most 253 characters.')
    .superRefine((value, ctx) => {
      const domain = value.replace(/^\./, '');
      const valid =
        /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(
          domain,
        );
      if (!valid) {
        ctx.addIssue({
          code: 'custom',
          message: 'COOKIE_DOMAIN must be a bare domain name without scheme, port or path.',
        });
      }
    })
    .transform((value) => value.replace(/^\./, ''))
    .optional(),
);

const googleClientIdSchema = z.preprocess(
  emptyToUndefined,
  z.string().trim().min(1).max(256).optional(),
);
const googleClientSecretSchema = z.preprocess(
  emptyToUndefined,
  z.string().trim().min(1).max(512).optional(),
);

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
    MARKETPLACE_CURRENCY: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, 'MARKETPLACE_CURRENCY must be a three-letter currency code.')
      .default('USD'),
    TRUSTED_ORIGINS: trustedOriginsSchema,
    MONGODB_URI: mongodbUriSchema,
    DB_NAME: databaseNameSchema,

    BETTER_AUTH_URL: betterAuthUrlSchema,
    BETTER_AUTH_SECRET: z
      .string()
      .min(32, 'BETTER_AUTH_SECRET must be at least 32 characters.')
      .max(512, 'BETTER_AUTH_SECRET must be at most 512 characters.'),
    JWT_ISSUER: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).max(256).optional(),
    ),
    JWT_AUDIENCE: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).max(256).optional(),
    ),
    JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
    JWT_JWKS_URL: optionalJwksUrlSchema,
    JWT_ROTATION_INTERVAL_SECONDS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(60).max(31_536_000).optional(),
    ),
    JWT_GRACE_PERIOD_SECONDS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(60).max(31_536_000).optional(),
    ),
    SESSION_EXPIRES_IN_SECONDS: z.coerce
      .number()
      .int()
      .min(300)
      .max(31_536_000)
      .default(604_800),
    SESSION_UPDATE_AGE_SECONDS: z.coerce
      .number()
      .int()
      .min(0)
      .max(31_536_000)
      .default(86_400),
    COOKIE_DOMAIN: cookieDomainSchema,

    GOOGLE_CLIENT_ID: googleClientIdSchema,
    GOOGLE_CLIENT_SECRET: googleClientSecretSchema,

    AUTH_RATE_LIMIT_ENABLED: z.preprocess(emptyToUndefined, booleanStringSchema.optional()),
    AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(3_600).default(60),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10_000).default(60),
    AUTH_CREDENTIAL_RATE_LIMIT_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(3_600)
      .default(60),
    AUTH_CREDENTIAL_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10_000).default(10),
    AUTH_TOKEN_RATE_LIMIT_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(3_600)
      .default(60),
    AUTH_TOKEN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10_000).default(30),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production' && new URL(data.BETTER_AUTH_URL).protocol !== 'https:') {
      ctx.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_URL'],
        message: 'BETTER_AUTH_URL must use https in production.',
      });
    }
    if (
      data.NODE_ENV === 'production' &&
      data.JWT_JWKS_URL !== undefined &&
      new URL(data.JWT_JWKS_URL).protocol !== 'https:'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_JWKS_URL'],
        message: 'JWT_JWKS_URL must use https in production.',
      });
    }
    const hasGoogleClientId = data.GOOGLE_CLIENT_ID !== undefined;
    const hasGoogleClientSecret = data.GOOGLE_CLIENT_SECRET !== undefined;
    if (hasGoogleClientId !== hasGoogleClientSecret) {
      ctx.addIssue({
        code: 'custom',
        path: [hasGoogleClientId ? 'GOOGLE_CLIENT_SECRET' : 'GOOGLE_CLIENT_ID'],
        message: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured together.',
      });
    }
    if (data.SESSION_UPDATE_AGE_SECONDS > data.SESSION_EXPIRES_IN_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_UPDATE_AGE_SECONDS'],
        message: 'SESSION_UPDATE_AGE_SECONDS must not exceed SESSION_EXPIRES_IN_SECONDS.',
      });
    }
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

const betterAuthOrigin = new URL(parsed.data.BETTER_AUTH_URL).origin;

export const env = Object.freeze({
  nodeEnv: parsed.data.NODE_ENV,
  isProduction: parsed.data.NODE_ENV === 'production',
  port: parsed.data.PORT,
  trustProxyHops: parsed.data.TRUST_PROXY_HOPS,
  marketplaceCurrency: parsed.data.MARKETPLACE_CURRENCY,
  trustedOrigins: parsed.data.TRUSTED_ORIGINS,
  mongodbUri: parsed.data.MONGODB_URI,
  dbName: parsed.data.DB_NAME,

  betterAuthUrl: parsed.data.BETTER_AUTH_URL,
  betterAuthSecret: parsed.data.BETTER_AUTH_SECRET,
  jwtIssuer: parsed.data.JWT_ISSUER ?? betterAuthOrigin,
  jwtAudience: parsed.data.JWT_AUDIENCE ?? betterAuthOrigin,
  jwtTtlSeconds: parsed.data.JWT_TTL_SECONDS,
  jwtJwksUrl: parsed.data.JWT_JWKS_URL ?? `${parsed.data.BETTER_AUTH_URL}/jwks`,
  jwtRotationIntervalSeconds: parsed.data.JWT_ROTATION_INTERVAL_SECONDS,
  jwtGracePeriodSeconds: parsed.data.JWT_GRACE_PERIOD_SECONDS,
  sessionExpiresInSeconds: parsed.data.SESSION_EXPIRES_IN_SECONDS,
  sessionUpdateAgeSeconds: parsed.data.SESSION_UPDATE_AGE_SECONDS,
  cookieDomain: parsed.data.COOKIE_DOMAIN,
  googleClientId: parsed.data.GOOGLE_CLIENT_ID,
  googleClientSecret: parsed.data.GOOGLE_CLIENT_SECRET,
  authRateLimitEnabled:
    parsed.data.AUTH_RATE_LIMIT_ENABLED ?? parsed.data.NODE_ENV === 'production',
  authRateLimitWindowSeconds: parsed.data.AUTH_RATE_LIMIT_WINDOW_SECONDS,
  authRateLimitMax: parsed.data.AUTH_RATE_LIMIT_MAX,
  authCredentialRateLimitWindowSeconds: parsed.data.AUTH_CREDENTIAL_RATE_LIMIT_WINDOW_SECONDS,
  authCredentialRateLimitMax: parsed.data.AUTH_CREDENTIAL_RATE_LIMIT_MAX,
  authTokenRateLimitWindowSeconds: parsed.data.AUTH_TOKEN_RATE_LIMIT_WINDOW_SECONDS,
  authTokenRateLimitMax: parsed.data.AUTH_TOKEN_RATE_LIMIT_MAX,
});

export type Env = typeof env;
