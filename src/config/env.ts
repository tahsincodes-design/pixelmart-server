import dotenv from 'dotenv';
dotenv.config({
  path: process.env.PIXELMART_ENV_FILE ?? '.env',
  override: process.env.PIXELMART_ENV_FILE !== undefined,
});
import { ConnectionString } from 'mongodb-connection-string-url';
import { z } from 'zod';
import { DEFAULT_DELIVERABLE_MIME_TYPES, SUPPORTED_DELIVERABLE_TYPES } from '../integrations/storage/upload-types.js';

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
const optionalStorageString = (max: number) =>
  z.preprocess(
    emptyToUndefined,
    z.string().trim().min(1).max(max).optional(),
  );
const optionalStripeSecretKey = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^sk_(test|live)_/, 'STRIPE_SECRET_KEY must be a Stripe secret key.')
    .optional(),
);
const optionalStripeWebhookSecret = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .min(1)
    .max(256)
    .regex(/^whsec_[A-Za-z0-9_+/=-]+$/, 'STRIPE_WEBHOOK_SECRET must be a Stripe webhook signing secret.')
    .optional(),
);
const optionalStripePriceId = (field: string) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^price_[A-Za-z0-9]+$/, `${field} must be a Stripe Price ID.`)
      .optional(),
  );
const optionalStripeReturnUrl = (field: string, pathname: string) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .superRefine((value, ctx) => {
        const url = parseHttpUrl(value);
        if (
          url === null ||
          url.search !== '' ||
          url.hash !== '' ||
          url.pathname.replace(/\/+$/, '') !== pathname
        ) {
          ctx.addIssue({
            code: 'custom',
            message: `${field} must be an absolute http(s) URL ending in ${pathname}, without credentials, query or hash.`,
          });
        }
      })
      .optional(),
  );
const deliverableMimeTypesSchema = z
  .string()
  .default(DEFAULT_DELIVERABLE_MIME_TYPES.join(','))
  .transform((value) => value.split(',').map((entry) => entry.trim()))
  .superRefine((value, ctx) => {
    const supported = new Set(Object.keys(SUPPORTED_DELIVERABLE_TYPES));
    if (value.length === 0 || value.some((entry) => !supported.has(entry))) {
      ctx.addIssue({
        code: 'custom',
        message: 'UPLOAD_ALLOWED_MIME_TYPES must contain only supported deliverable MIME types.',
      });
    }
  });

const optionalAiSecret = (max: number) =>
  z.preprocess(
    emptyToUndefined,
    z.string().trim().min(1).max(max).optional(),
  );

const aiProviderSchema = z.preprocess(
  (value) => {
    const normalized = emptyToUndefined(value);
    return typeof normalized === 'string' ? normalized.trim() : normalized;
  },
  z.enum(['openai-compatible', 'mock']).optional(),
);

const aiBaseUrlSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      if (parseHttpUrl(value) === null) {
        ctx.addIssue({
          code: 'custom',
          message:
            'AI_BASE_URL must be an absolute http(s) URL without credentials, query or hash.',
        });
      }
    })
    .optional(),
);

const aiFeatureFlagSchema = z.preprocess((value) => {
  if (value === undefined || value === '') return false;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return value;
}, z.boolean());

export const envSchema = z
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
    STRIPE_SECRET_KEY: optionalStripeSecretKey,
    STRIPE_WEBHOOK_SECRET: optionalStripeWebhookSecret,
    STRIPE_PRO_PRICE_ID: optionalStripePriceId('STRIPE_PRO_PRICE_ID'),
    STRIPE_PREMIUM_PRICE_ID: optionalStripePriceId('STRIPE_PREMIUM_PRICE_ID'),
    STRIPE_SUCCESS_URL: optionalStripeReturnUrl(
      'STRIPE_SUCCESS_URL',
      '/checkout/success',
    ),
    STRIPE_CANCEL_URL: optionalStripeReturnUrl(
      'STRIPE_CANCEL_URL',
      '/checkout/cancel',
    ),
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
    STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_ROOT: optionalStorageString(2048),
    S3_ENDPOINT: optionalStorageString(2048).superRefine((value, ctx) => {
      if (value === undefined) return;
      const url = parseHttpUrl(value);
      if (url === null) {
        ctx.addIssue({
          code: 'custom',
          message: 'S3_ENDPOINT must be an absolute http(s) URL without credentials, query or hash.',
        });
      }
    }),
    S3_REGION: z.string().trim().min(1).max(64).default('us-east-1'),
    S3_BUCKET_PRIVATE: optionalStorageString(255),
    S3_ACCESS_KEY_ID: optionalStorageString(256),
    S3_SECRET_ACCESS_KEY: optionalStorageString(512),
    UPLOAD_MAX_BYTES: z.coerce.number().int().min(1_024).max(104_857_600).default(52_428_800),
    UPLOAD_ALLOWED_MIME_TYPES: deliverableMimeTypesSchema,
    UPLOAD_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(3_600).default(60),
    UPLOAD_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1_000).default(10),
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

    AI_PROVIDER: aiProviderSchema,
    AI_BASE_URL: aiBaseUrlSchema,
    AI_API_KEY: optionalAiSecret(1024),
    AI_MODEL: optionalAiSecret(100),
    AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(12_000),
    AI_MAX_INPUT_CHARS: z.coerce.number().int().min(50).max(2_000).default(500),
    AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(64).max(4_096).default(600),
    AI_MAX_OUTPUT_CHARS: z.coerce.number().int().min(200).max(20_000).default(8_000),
    AI_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(3_600).default(60),
    AI_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1_000).default(10),
    AI_DAILY_CAP_CATALOG_SEARCH: z.coerce
      .number()
      .int()
      .min(1)
      .max(100_000)
      .default(100),
    AI_DAILY_CAP_LISTING_ASSISTANT: z.coerce
      .number()
      .int()
      .min(1)
      .max(100_000)
      .default(50),
    AI_DAILY_CAP_RECOMMENDATIONS: z.coerce
      .number()
      .int()
      .min(1)
      .max(100_000)
      .default(200),
    AI_DAILY_CAP_MODERATION_ASSIST: z.coerce
      .number()
      .int()
      .min(1)
      .max(100_000)
      .default(100),
    AI_IP_HASH_SECRET: optionalAiSecret(512),
    FEATURE_AI_RECOMMENDATIONS: aiFeatureFlagSchema,
    FEATURE_AI_MODERATION_ASSIST: aiFeatureFlagSchema,
  })
  .superRefine((data, ctx) => {
    const stripeSettings = [
      data.STRIPE_SECRET_KEY,
      data.STRIPE_WEBHOOK_SECRET,
      data.STRIPE_SUCCESS_URL,
      data.STRIPE_CANCEL_URL,
    ];
    const configuredStripeSettings = stripeSettings.filter(
      (value) => value !== undefined,
    ).length;
    if (
      configuredStripeSettings !== 0 &&
      configuredStripeSettings !== stripeSettings.length
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['STRIPE_SECRET_KEY'],
        message:
          'STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_SUCCESS_URL and STRIPE_CANCEL_URL must be configured together.',
      });
    }
    if (
      data.STRIPE_SUCCESS_URL !== undefined &&
      data.STRIPE_CANCEL_URL !== undefined &&
      new URL(data.STRIPE_SUCCESS_URL).origin !==
        new URL(data.STRIPE_CANCEL_URL).origin
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['STRIPE_CANCEL_URL'],
        message: 'Stripe success and cancellation URLs must use the same application origin.',
      });
    }
    if (
      data.STRIPE_SECRET_KEY?.startsWith('sk_live_') === true &&
      data.NODE_ENV !== 'production'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['STRIPE_SECRET_KEY'],
        message: 'Live Stripe keys may be used only when NODE_ENV=production.',
      });
    }
    if (
      data.NODE_ENV === 'production' &&
      data.STRIPE_SUCCESS_URL !== undefined &&
      data.STRIPE_CANCEL_URL !== undefined &&
      (new URL(data.STRIPE_SUCCESS_URL).protocol !== 'https:' ||
        new URL(data.STRIPE_CANCEL_URL).protocol !== 'https:')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['STRIPE_SUCCESS_URL'],
        message: 'Stripe return URLs must use https in production.',
      });
    }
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
    if (data.NODE_ENV === 'production' && data.STORAGE_DRIVER !== 's3') {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_DRIVER'],
        message: 'Production requires STORAGE_DRIVER=s3.',
      });
    }
    if (data.STORAGE_DRIVER === 's3' && data.S3_BUCKET_PRIVATE === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_BUCKET_PRIVATE'],
        message: 'S3_BUCKET_PRIVATE is required when STORAGE_DRIVER=s3.',
      });
    }
    if (
      (data.S3_ACCESS_KEY_ID === undefined) !==
      (data.S3_SECRET_ACCESS_KEY === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: [data.S3_ACCESS_KEY_ID === undefined ? 'S3_ACCESS_KEY_ID' : 'S3_SECRET_ACCESS_KEY'],
        message: 'S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be configured together.',
      });
    }
    if (
      data.NODE_ENV === 'production' &&
      data.S3_ENDPOINT !== undefined &&
      new URL(data.S3_ENDPOINT).protocol !== 'https:'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_ENDPOINT'],
        message: 'S3_ENDPOINT must use https in production.',
      });
    }

    if (data.AI_PROVIDER === 'mock' && data.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['AI_PROVIDER'],
        message: 'AI_PROVIDER=mock is not allowed in production.',
      });
    }
    if (data.AI_PROVIDER === 'openai-compatible') {
      const requiredFields = [
        ['AI_BASE_URL', data.AI_BASE_URL],
        ['AI_API_KEY', data.AI_API_KEY],
        ['AI_MODEL', data.AI_MODEL],
      ] as const;
      for (const [field, value] of requiredFields) {
        if (value === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} is required when AI_PROVIDER=openai-compatible.`,
          });
        }
      }
    }
    if (
      data.NODE_ENV === 'production' &&
      data.AI_PROVIDER !== undefined &&
      data.AI_IP_HASH_SECRET === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AI_IP_HASH_SECRET'],
        message: 'AI_IP_HASH_SECRET is required in production when AI_PROVIDER is configured.',
      });
    }
    if (
      data.NODE_ENV === 'production' &&
      data.AI_BASE_URL !== undefined &&
      new URL(data.AI_BASE_URL).protocol !== 'https:'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AI_BASE_URL'],
        message: 'AI_BASE_URL must use https in production.',
      });
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;

export function parseEnvConfig(source: Record<string, unknown>) {
  return envSchema.safeParse(source);
}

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
  stripeSecretKey: parsed.data.STRIPE_SECRET_KEY,
  stripeWebhookSecret: parsed.data.STRIPE_WEBHOOK_SECRET,
  stripeProPriceId: parsed.data.STRIPE_PRO_PRICE_ID,
  stripePremiumPriceId: parsed.data.STRIPE_PREMIUM_PRICE_ID,
  stripeSuccessUrl: parsed.data.STRIPE_SUCCESS_URL,
  stripeCancelUrl: parsed.data.STRIPE_CANCEL_URL,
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
  storageDriver: parsed.data.STORAGE_DRIVER,
  storageLocalRoot: parsed.data.STORAGE_LOCAL_ROOT,
  s3Endpoint: parsed.data.S3_ENDPOINT,
  s3Region: parsed.data.S3_REGION,
  s3BucketPrivate: parsed.data.S3_BUCKET_PRIVATE,
  s3AccessKeyId: parsed.data.S3_ACCESS_KEY_ID,
  s3SecretAccessKey: parsed.data.S3_SECRET_ACCESS_KEY,
  uploadMaxBytes: parsed.data.UPLOAD_MAX_BYTES,
  uploadAllowedMimeTypes: parsed.data.UPLOAD_ALLOWED_MIME_TYPES,
  uploadRateLimitWindowSeconds: parsed.data.UPLOAD_RATE_LIMIT_WINDOW_SECONDS,
  uploadRateLimitMax: parsed.data.UPLOAD_RATE_LIMIT_MAX,
  authRateLimitEnabled:
    parsed.data.AUTH_RATE_LIMIT_ENABLED ?? parsed.data.NODE_ENV === 'production',
  authRateLimitWindowSeconds: parsed.data.AUTH_RATE_LIMIT_WINDOW_SECONDS,
  authRateLimitMax: parsed.data.AUTH_RATE_LIMIT_MAX,
  authCredentialRateLimitWindowSeconds: parsed.data.AUTH_CREDENTIAL_RATE_LIMIT_WINDOW_SECONDS,
  authCredentialRateLimitMax: parsed.data.AUTH_CREDENTIAL_RATE_LIMIT_MAX,
  authTokenRateLimitWindowSeconds: parsed.data.AUTH_TOKEN_RATE_LIMIT_WINDOW_SECONDS,
  authTokenRateLimitMax: parsed.data.AUTH_TOKEN_RATE_LIMIT_MAX,

  aiProvider: parsed.data.AI_PROVIDER,
  aiBaseUrl: parsed.data.AI_BASE_URL,
  aiApiKey: parsed.data.AI_API_KEY,
  aiModel: parsed.data.AI_MODEL,
  aiTimeoutMs: parsed.data.AI_TIMEOUT_MS,
  aiMaxInputChars: parsed.data.AI_MAX_INPUT_CHARS,
  aiMaxOutputTokens: parsed.data.AI_MAX_OUTPUT_TOKENS,
  aiMaxOutputChars: parsed.data.AI_MAX_OUTPUT_CHARS,
  aiRateLimitWindowSeconds: parsed.data.AI_RATE_LIMIT_WINDOW_SECONDS,
  aiRateLimitMax: parsed.data.AI_RATE_LIMIT_MAX,
  aiDailyCapCatalogSearch: parsed.data.AI_DAILY_CAP_CATALOG_SEARCH,
  aiDailyCapListingAssistant: parsed.data.AI_DAILY_CAP_LISTING_ASSISTANT,
  aiDailyCapRecommendations: parsed.data.AI_DAILY_CAP_RECOMMENDATIONS,
  aiDailyCapModerationAssist: parsed.data.AI_DAILY_CAP_MODERATION_ASSIST,
  aiIpHashSecret: parsed.data.AI_IP_HASH_SECRET,
  featureAiRecommendations: parsed.data.FEATURE_AI_RECOMMENDATIONS,
  featureAiModerationAssist: parsed.data.FEATURE_AI_MODERATION_ASSIST,
});

export type Env = typeof env;
