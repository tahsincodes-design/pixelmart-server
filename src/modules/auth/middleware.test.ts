import assert from 'node:assert/strict';
import test from 'node:test';
import express, { type ErrorRequestHandler, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Db } from 'mongodb';
import { ObjectId } from 'mongodb';
import { AppError } from '../../shared/errors.js';
import { authPathGuard, validateProfileUpdate } from './auth.js';
import {
  authorizeRoles,
  createVerifyToken,
  verifyAdmin,
  verifyBuyer,
  verifyBuyerOnly,
  verifySeller,
  type AuthMiddlewareDependencies,
} from './middleware.js';
import { authorizeResourceOwner, isResourceOwner } from './policies.js';

test('profile updates accept only a valid name and image URL', () => {
  assert.doesNotThrow(() =>
    validateProfileUpdate({
      name: 'Pixel Mart User',
      image: 'https://images.example.com/profile.png',
    }),
  );
  assert.doesNotThrow(() => validateProfileUpdate({ image: null }));
  assert.throws(() =>
    validateProfileUpdate({ name: 'Pixel Mart User', email: 'new@example.com' }),
  );
  assert.throws(() => validateProfileUpdate({ name: 'Pixel Mart User', role: 'admin' }));
  assert.throws(() => validateProfileUpdate({ name: '   ' }));
  assert.throws(() => validateProfileUpdate({ image: 'javascript:alert(1)' }));
});

test('auth path allowlist permits profile updates and still rejects other paths', async () => {
  assert.equal(
    await invoke(authPathGuard, { path: '/api/auth/update-user' } as Partial<Request>),
    undefined,
  );
  assert.equal(
    (await invoke(authPathGuard, { path: '/api/auth/change-email' } as Partial<Request>))
      ?.statusCode,
    404,
  );
});

function invoke(
  middleware: RequestHandler,
  req: Partial<Request>,
): Promise<AppError | undefined> {
  return new Promise((resolve) => {
    const next: NextFunction = (error?: unknown) => {
      resolve(error instanceof AppError ? error : undefined);
    };
    middleware(req as Request, { setHeader: () => undefined } as unknown as Response, next);
  });
}

test('invalid Authorization bearer does not fall back to a cookie', async () => {
  let cookieResolutionAttempts = 0;
  const dependencies = {
    getDatabase: () => ({}) as Db,
    resolveCookieSession: async () => {
      cookieResolutionAttempts += 1;
      return { session: { id: '67a000000000000000000001' } };
    },
    jwks: {} as AuthMiddlewareDependencies['jwks'],
  };
  const middleware = createVerifyToken(dependencies)();
  const req = {
    get(name: string) {
      return name === 'Authorization' ? 'Bearer not-a-jwt' : undefined;
    },
  } as unknown as Partial<Request>;

  const error = await invoke(middleware, req);

  assert.equal(cookieResolutionAttempts, 0);
  assert.equal(error?.statusCode, 401);
  assert.equal(error?.code, 'UNAUTHENTICATED');
});

test('blocked cookie account is rejected with the account-blocked contract', async () => {
  const userId = new ObjectId('67a000000000000000000001');
  const sessionId = new ObjectId('67a000000000000000000002');
  const database = {
    collection(name: string) {
      if (name === 'auth_sessions') {
        return {
          findOne: async () => ({
            _id: sessionId,
            id: sessionId.toHexString(),
            userId,
            expiresAt: new Date(Date.now() + 60_000),
          }),
        };
      }
      if (name === 'users') {
        return {
          findOne: async () => ({
            _id: userId,
            role: 'buyer',
            blocked: true,
            deletedAt: null,
          }),
        };
      }
      if (name === 'auth_accounts') {
        return { findOne: async () => ({ userId }) };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;

  const middleware = createVerifyToken({
    getDatabase: () => database,
    resolveCookieSession: async () => ({
      session: {
        id: sessionId.toHexString(),
        _id: sessionId,
        userId,
        expiresAt: new Date(Date.now() + 60_000),
      },
    }),
    jwks: {} as AuthMiddlewareDependencies['jwks'],
  })();

  const error = await invoke(middleware, {
    get: () => undefined,
  });

  assert.equal(error?.statusCode, 403);
  assert.equal(error?.code, 'ACCOUNT_BLOCKED');
});

test('role gates use the attached database role', async () => {
  const buyerResult = await new Promise<AppError | undefined>((resolve) => {
    verifyBuyer(
      { principal: { userId: '67a000000000000000000001', role: 'buyer', sessionId: '67a000000000000000000002', blocked: false } } as Request,
      {} as Response,
      (error?: unknown) => resolve(error instanceof AppError ? error : undefined),
    );
  });
  assert.equal(buyerResult, undefined);

  const adminResult = await new Promise<AppError | undefined>((resolve) => {
    verifyAdmin(
      { principal: { userId: '67a000000000000000000001', role: 'buyer', sessionId: '67a000000000000000000002', blocked: false } } as Request,
      {} as Response,
      (error?: unknown) => resolve(error instanceof AppError ? error : undefined),
    );
  });
  assert.equal(adminResult?.statusCode, 403);
  assert.equal(adminResult?.code, 'FORBIDDEN');
});

test('role gates support explicit role sets and block blocked principals', async () => {
  const principal = {
    userId: '67a000000000000000000001',
    role: 'seller' as const,
    sessionId: '67a000000000000000000002',
    blocked: false,
  };

  assert.equal(await invoke(authorizeRoles('seller', 'admin'), { principal } as Partial<Request>), undefined);
  assert.equal(await invoke(verifyBuyer, { principal } as Partial<Request>), undefined);
  assert.equal(
    (await invoke(verifyBuyerOnly, { principal } as Partial<Request>))?.code,
    'FORBIDDEN',
  );
  assert.equal(
    (await invoke(verifySeller, { principal } as Partial<Request>))?.code,
    undefined,
  );

  const blockedError = await invoke(verifyAdmin, {
    principal: { ...principal, role: 'admin', blocked: true },
  } as Partial<Request>);
  assert.equal(blockedError?.code, 'ACCOUNT_BLOCKED');
});

test('resource ownership checks compare normalized ids and hide non-owned resources', async () => {
  const ownerId = new ObjectId('67a000000000000000000001');
  const principal = {
    userId: ownerId.toHexString().toUpperCase(),
    role: 'buyer' as const,
    sessionId: '67a000000000000000000002',
    blocked: false,
  };
  assert.equal(isResourceOwner(principal, ownerId), true);

  const ownershipGate = authorizeResourceOwner((req) => {
    const ownerId = req.params.ownerId;
    return typeof ownerId === 'string' ? ownerId : null;
  });
  assert.equal(
    await invoke(ownershipGate, {
      principal,
      params: { ownerId: ownerId.toHexString() },
    } as Partial<Request>),
    undefined,
  );
  assert.equal(
    (await invoke(ownershipGate, {
      principal,
      params: { ownerId: '67a000000000000000000003' },
    } as Partial<Request>))?.code,
    'NOT_FOUND',
  );
});

test('protected route observes the current database role on every request', async () => {
  const userId = new ObjectId('67a000000000000000000001');
  const sessionId = new ObjectId('67a000000000000000000002');
  let currentRole: 'buyer' | 'seller' = 'buyer';
  const database = {
    collection(name: string) {
      if (name === 'auth_sessions') {
        return {
          findOne: async () => ({
            _id: sessionId,
            userId,
            expiresAt: new Date(Date.now() + 60_000),
          }),
        };
      }
      if (name === 'users') {
        return {
          findOne: async () => ({
            _id: userId,
            role: currentRole,
            blocked: false,
            deletedAt: null,
          }),
        };
      }
      if (name === 'auth_accounts') return { findOne: async () => ({ userId }) };
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;

  const app = express();
  app.get(
    '/seller/protected',
    createVerifyToken({
      getDatabase: () => database,
      resolveCookieSession: async () => ({
        session: {
          id: sessionId.toHexString(),
          userId,
          expiresAt: new Date(Date.now() + 60_000),
        },
      }),
      jwks: {} as AuthMiddlewareDependencies['jwks'],
    })(),
    verifySeller,
    (_req, res) => res.sendStatus(204),
  );
  const errorResponder: ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ code: error.code });
      return;
    }
    next(error);
  };
  app.use(errorResponder);

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');

  try {
    const url = `http://127.0.0.1:${address.port}/seller/protected`;
    const buyerResponse = await fetch(url, { headers: { 'X-Role': 'seller' } });
    assert.equal(buyerResponse.status, 403);

    currentRole = 'seller';
    const sellerResponse = await fetch(url, { headers: { 'X-Role': 'admin' } });
    assert.equal(sellerResponse.status, 204);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
