import { APIError, createAuthMiddleware } from 'better-auth/api';
import { betterAuth } from 'better-auth';
import { mongodbAdapter } from '@better-auth/mongo-adapter';
import type { RequestHandler } from 'express';
import { jwt } from 'better-auth/plugins';
import { env } from '../../config/env.js';
import { getDatabase, getMongoClient } from '../../db/mongo.js';
import { AppError } from '../../shared/errors.js';

const CLIENT_MANAGED_FIELDS = [
  'id',
  '_id',
  'userId',
  'role',
  'blocked',
  'status',
  'accountStatus',
  'emailVerified',
  'governanceRevision',
  'blockAudit',
  'roleAudit',
  'storeProfile',
  'sellerApplications',
  'cart',
  'wishlist',
  'deletedAt',
  'deletedBy',
  'deleteReason',
  'schemaVersion',
] as const;

const authClientDataGuard = createAuthMiddleware(async (context) => {
  if (context.path !== '/sign-up/email' && context.path !== '/update-user') return;

  const body: unknown = context.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return;

  if (context.path === '/sign-up/email') {
    const password: unknown = Reflect.get(body, 'password');
    if (
      typeof password === 'string' &&
      (!/[a-z]/.test(password) || !/[A-Z]/.test(password))
    ) {
      throw APIError.from('BAD_REQUEST', {
        code: 'VALIDATION_ERROR',
        message: 'Password must include uppercase and lowercase letters.',
      });
    }
  }

  const suppliedFields = CLIENT_MANAGED_FIELDS.filter((field) =>
    Object.hasOwn(body, field),
  );
  if (suppliedFields.length > 0) {
    throw APIError.from('BAD_REQUEST', {
      code: 'VALIDATION_ERROR',
      message: 'Server-managed user fields cannot be supplied by clients.',
    });
  }
});

const googleEnabled = env.googleClientId !== undefined && env.googleClientSecret !== undefined;
type AuthDatabaseAdapter = ReturnType<typeof mongodbAdapter>;

const allowedAuthPaths = new Set([
  '/sign-up/email',
  '/sign-in/email',
  '/sign-out',
  '/get-session',
  '/token',
  '/jwks',
  ...(googleEnabled ? ['/sign-in/social', '/callback/google', '/error'] : []),
]);

export const authPathGuard: RequestHandler = (req, _res, next) => {
  const authRelativePath = req.path.slice('/api/auth'.length) || '/';
  if (!allowedAuthPaths.has(authRelativePath)) {
    next(new AppError(404, 'NOT_FOUND', 'The requested resource was not found.'));
    return;
  }
  next();
};

export function createAuth(database: AuthDatabaseAdapter) {
  return betterAuth({
    appName: 'PixelMart',
    baseURL: env.betterAuthUrl,
    secret: env.betterAuthSecret,
    trustedOrigins: env.trustedOrigins,
    database,
    user: {
      modelName: 'users',
      additionalFields: {
        role: {
          type: 'string',
          required: true,
          defaultValue: 'buyer',
          input: false,
        },
        blocked: {
          type: 'boolean',
          required: true,
          defaultValue: false,
          input: false,
          returned: false,
        },
        governanceRevision: {
          type: 'number',
          required: true,
          defaultValue: 0,
          input: false,
          returned: false,
        },
        deletedAt: {
          type: 'date',
          required: false,
          defaultValue: null,
          input: false,
          returned: false,
        },
        schemaVersion: {
          type: 'number',
          required: true,
          defaultValue: 1,
          input: false,
          returned: false,
        },
      },
    },
    verification: {
      modelName: 'auth_verifications',
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      minPasswordLength: 6,
      maxPasswordLength: 128,
    },
    ...(googleEnabled
      ? {
          socialProviders: {
            google: {
              clientId: env.googleClientId!,
              clientSecret: env.googleClientSecret!,
              prompt: 'select_account' as const,
            },
          },
        }
      : {}),
    account: {
      modelName: 'auth_accounts',
      ...(googleEnabled
        ? {
            accountLinking: {
              enabled: true,
              disableImplicitLinking: true,
              requireLocalEmailVerified: true,
            },
          }
        : {}),
    },
    databaseHooks: {
      user: {
        create: {
          async before(user) {
            return {
              data: {
                ...user,
                role: 'buyer',
                blocked: false,
                governanceRevision: 0,
                deletedAt: null,
                schemaVersion: 1,
              },
            };
          },
        },
      },
    },
    hooks: {
      before: authClientDataGuard,
    },
    disabledPaths: [
      '/request-password-reset',
      '/reset-password',
      '/forget-password',
      '/send-verification-email',
      '/verify-email',
    ],
    session: {
      modelName: 'auth_sessions',
      expiresIn: env.sessionExpiresInSeconds,
      updateAge: env.sessionUpdateAgeSeconds,
    },
    advanced: {
      useSecureCookies: env.isProduction,
      defaultCookieAttributes: {
        httpOnly: true,
        secure: env.isProduction,
        sameSite: 'lax',
        path: '/',
        ...(env.cookieDomain !== undefined ? { domain: env.cookieDomain } : {}),
      },
    },
    rateLimit: {
      enabled: env.authRateLimitEnabled,
      window: env.authRateLimitWindowSeconds,
      max: env.authRateLimitMax,
      customRules: {
        '/sign-in/email': {
          window: env.authCredentialRateLimitWindowSeconds,
          max: env.authCredentialRateLimitMax,
        },
        '/sign-up/email': {
          window: env.authCredentialRateLimitWindowSeconds,
          max: env.authCredentialRateLimitMax,
        },
        '/token': {
          window: env.authTokenRateLimitWindowSeconds,
          max: env.authTokenRateLimitMax,
        },
      },
    },
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          issuer: env.jwtIssuer,
          audience: env.jwtAudience,
          expirationTime: `${env.jwtTtlSeconds}s`,
          definePayload: ({ user, session }) => ({
            sid: session.id,
            role: user.role,
          }),
        },
        jwks: {
          ...(env.jwtRotationIntervalSeconds !== undefined
            ? { rotationInterval: env.jwtRotationIntervalSeconds }
            : {}),
          ...(env.jwtGracePeriodSeconds !== undefined
            ? { gracePeriod: env.jwtGracePeriodSeconds }
            : {}),
        },
      }),
    ],
  });
}

let authInstance: ReturnType<typeof createAuth> | undefined;

export function getAuth(): ReturnType<typeof createAuth> {
  if (authInstance === undefined) {
    authInstance = createAuth(mongodbAdapter(getDatabase(), { client: getMongoClient() }));
  }
  return authInstance;
}

export const authNoStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
