import assert from 'node:assert/strict';
import test from 'node:test';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Db } from 'mongodb';
import { ObjectId } from 'mongodb';
import { AppError } from '../../shared/errors.js';
import {
  createVerifyToken,
  verifyAdmin,
  verifyBuyer,
  type AuthMiddlewareDependencies,
} from './middleware.js';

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
