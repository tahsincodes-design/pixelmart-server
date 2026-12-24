import { APIError, createAuthMiddleware } from 'better-auth/api';
import { betterAuth } from 'better-auth';
import { toNodeHandler } from 'better-auth/node';
import { mongodbAdapter } from '@better-auth/mongo-adapter';
import type { Request, RequestHandler } from 'express';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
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

const PROFILE_UPDATE_FIELDS = new Set(['name', 'image']);

export function validateProfileUpdate(body: unknown): void {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return;

  const fields = Object.keys(body);
  if (fields.some((field) => !PROFILE_UPDATE_FIELDS.has(field))) {
    throw APIError.from('BAD_REQUEST', {
      code: 'VALIDATION_ERROR',
      message: 'Only your name and profile image can be updated.',
    });
  }

  const name: unknown = Reflect.get(body, 'name');
  if (
    name !== undefined &&
    (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > 100)
  ) {
    throw APIError.from('BAD_REQUEST', {
      code: 'VALIDATION_ERROR',
      message: 'Name must be between 1 and 100 characters.',
    });
  }

  const image: unknown = Reflect.get(body, 'image');
  if (image !== undefined && image !== null) {
    let validImageUrl = false;
    if (typeof image === 'string' && image.length <= 2048) {
      try {
        const url = new URL(image);
        validImageUrl =
          (url.protocol === 'https:' || url.protocol === 'http:') &&
          url.username === '' &&
          url.password === '';
      } catch {
        validImageUrl = false;
      }
    }

    if (!validImageUrl) {
      throw APIError.from('BAD_REQUEST', {
        code: 'VALIDATION_ERROR',
        message: 'Profile image must be a valid http or https URL.',
      });
    }
  }
}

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

  if (context.path === '/update-user') {
    validateProfileUpdate(body);
    return;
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
  '/update-user',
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

function getRequestHeaders(req: Request): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(','));
  }
  return headers;
}

export interface AuthTokenGuardDependencies {
  resolveSession: (
    req: Request,
  ) => Promise<{ user: { id: string } } | null>;
  getUserState: (
    userId: string,
  ) => Promise<{ blocked: boolean; deleted: boolean } | null>;
}

export function createAuthTokenGuard(
  dependencies: AuthTokenGuardDependencies,
): RequestHandler {
  return async (req, _res, next) => {
    if (req.method !== 'GET' || req.path !== '/api/auth/token') {
      next();
      return;
    }

    try {
      const session = await dependencies.resolveSession(req);
      if (session === null) {
        next();
        return;
      }

      const user = await dependencies.getUserState(session.user.id);
      if (user === null || user.deleted) {
        next(new AppError(401, 'UNAUTHENTICATED', 'The authenticated account is unavailable.'));
        return;
      }
      if (user.blocked) {
        next(new AppError(403, 'ACCOUNT_BLOCKED', 'This account is blocked.'));
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

export const authTokenGuard = createAuthTokenGuard({
  resolveSession: (req) => getAuth().api.getSession({ headers: getRequestHeaders(req) }),
  async getUserState(userId) {
    if (!/^[0-9a-f]{24}$/i.test(userId)) return null;
    const user = await getDatabase()
      .collection<{ blocked?: unknown; deletedAt?: unknown }>('users')
      .findOne(
        { _id: new ObjectId(userId) },
        { projection: { blocked: 1, deletedAt: 1 } },
      );
    if (user === null) return null;
    return { blocked: user.blocked === true, deleted: user.deletedAt != null };
  },
});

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
                cart: { items: [], updatedAt: new Date() },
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

export type AuthInstanceFactory = (
  database: Db,
  client: MongoClient,
) => ReturnType<typeof createAuth>;

export interface AuthResolverDependencies {
  getDatabase: () => Db;
  getMongoClient: () => MongoClient;
  createAuthInstance?: AuthInstanceFactory;
}

/**
 * Lazily binds Better Auth to the active MongoDB connection. The instance is
 * only created after the database is initialized, and is rebuilt whenever the
 * underlying connection is replaced (for example after a reconnect).
 */
export function createAuthResolver(dependencies: AuthResolverDependencies) {
  const createAuthInstance: AuthInstanceFactory =
    dependencies.createAuthInstance ??
    ((database, client) => createAuth(mongodbAdapter(database, { client })));
  let authInstance: ReturnType<typeof createAuth> | undefined;
  let authDatabase: Db | undefined;
  let authNodeHandler: ReturnType<typeof toNodeHandler> | undefined;

  function getAuth(): ReturnType<typeof createAuth> {
    const currentDatabase = dependencies.getDatabase();
    if (authInstance === undefined || authDatabase !== currentDatabase) {
      authInstance = createAuthInstance(currentDatabase, dependencies.getMongoClient());
      authDatabase = currentDatabase;
      authNodeHandler = undefined;
    }
    return authInstance;
  }

  function getAuthNodeHandler(): ReturnType<typeof toNodeHandler> {
    const auth = getAuth();
    if (authNodeHandler === undefined) {
      authNodeHandler = toNodeHandler(auth);
    }
    return authNodeHandler;
  }

  return { getAuth, getAuthNodeHandler };
}

const defaultAuthResolver = createAuthResolver({ getDatabase, getMongoClient });

export const getAuth = defaultAuthResolver.getAuth;
export const getAuthNodeHandler = defaultAuthResolver.getAuthNodeHandler;

export const authNoStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
