import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { ObjectId, type Db, type Document } from 'mongodb';
import { env } from '../../config/env.js';
import { getDatabase } from '../../db/mongo.js';
import { AppError } from '../../shared/errors.js';
import { getAuth } from './auth.js';

export type AuthRole = 'buyer' | 'seller' | 'admin';

export interface AuthenticatedPrincipal {
  userId: string;
  role: AuthRole;
  sessionId: string;
  blocked: boolean;
}

interface UserDocument extends Document {
  role?: unknown;
  blocked?: unknown;
  deletedAt?: unknown;
}

interface SessionDocument extends Document {
  userId?: unknown;
  expiresAt?: unknown;
}

export interface AuthMiddlewareDependencies {
  getDatabase: () => Db;
  resolveCookieSession: (req: Request) => Promise<unknown>;
  jwks: ReturnType<typeof createRemoteJWKSet>;
}

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

export function createRemoteJwtKeySet(): ReturnType<typeof createRemoteJWKSet> {
  return createRemoteJWKSet(new URL(env.jwtJwksUrl), { timeoutDuration: 5_000 });
}

function unauthenticated(message = 'Authentication is required.') {
  return new AppError(401, 'UNAUTHENTICATED', message);
}

function sessionExpired() {
  return new AppError(401, 'SESSION_EXPIRED', 'The authentication session has expired.');
}

function asObjectId(value: string): ObjectId {
  return new ObjectId(value);
}

function stringId(value: unknown): string | null {
  if (typeof value === 'string' && OBJECT_ID_PATTERN.test(value)) return value.toLowerCase();
  if (value instanceof ObjectId) return value.toHexString();
  return null;
}

function normalizeExpiry(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function isActiveSession(session: SessionDocument, now: number): boolean {
  const expiresAt = normalizeExpiry(session.expiresAt);
  return expiresAt !== null && expiresAt.getTime() > now;
}

async function loadActivePrincipal(
  database: Db,
  userId: string,
  sessionId: string,
  allowBlocked: boolean,
  now: number,
): Promise<AuthenticatedPrincipal> {
  const sessionFilter = {
    $or: [
      { _id: asObjectId(sessionId) },
      { id: sessionId },
    ],
  };
  const session = await database.collection<SessionDocument>('auth_sessions').findOne(sessionFilter);
  if (session === null) throw unauthenticated('The authentication session is invalid.');
  if (!isActiveSession(session, now)) throw sessionExpired();

  const sessionUserId = stringId(session.userId);
  if (sessionUserId !== userId) throw unauthenticated('The authentication session is invalid.');

  const userObjectId = asObjectId(userId);
  const user = await database.collection<UserDocument>('users').findOne({ _id: userObjectId });
  if (user === null || user.deletedAt != null) {
    throw unauthenticated('The authenticated account is unavailable.');
  }

  const account = await database.collection<Document>('auth_accounts').findOne({
    $or: [{ userId: userObjectId }, { userId }],
  });
  if (account === null) {
    throw unauthenticated('The authenticated account is unavailable.');
  }

  const role: unknown = user.role;
  if (role !== 'buyer' && role !== 'seller' && role !== 'admin') {
    throw unauthenticated('The authenticated account is unavailable.');
  }

  const blocked = user.blocked === true;
  if (blocked && !allowBlocked) {
    throw new AppError(403, 'ACCOUNT_BLOCKED', 'This account is blocked.');
  }

  return { userId, role, sessionId, blocked };
}

function requiredClaim(payload: JWTPayload, claim: 'sub' | 'sid' | 'iat' | 'exp'): string | number {
  const value = payload[claim];
  if (claim === 'sub' || claim === 'sid') {
    if (typeof value !== 'string' || !OBJECT_ID_PATTERN.test(value)) {
      throw unauthenticated('The access token is invalid.');
    }
    return value.toLowerCase();
  }
  if (typeof value !== 'number') throw unauthenticated('The access token is invalid.');
  return value;
}

async function verifyBearer(
  req: Request,
  dependencies: AuthMiddlewareDependencies,
  allowBlocked: boolean,
): Promise<AuthenticatedPrincipal> {
  const authorization = req.get('Authorization');
  if (authorization === undefined) {
    throw unauthenticated();
  }
  const match = /^Bearer[ \t]+([^ \t]+)$/i.exec(authorization);
  if (match === null) throw unauthenticated();

  let payload: JWTPayload;
  try {
    const result = await jwtVerify(match[1]!, dependencies.jwks, {
      issuer: env.jwtIssuer,
      audience: env.jwtAudience,
      algorithms: ['EdDSA'],
      clockTolerance: 5,
    });
    payload = result.payload;
  } catch (error) {
    if (error instanceof Error && error.name === 'JWTExpired') {
      throw sessionExpired();
    }
    throw unauthenticated();
  }

  const sub = String(requiredClaim(payload, 'sub')).toLowerCase();
  const sid = String(requiredClaim(payload, 'sid')).toLowerCase();
  requiredClaim(payload, 'iat');
  requiredClaim(payload, 'exp');

  return loadActivePrincipal(dependencies.getDatabase(), sub, sid, allowBlocked, Date.now());
}

async function verifyCookie(
  req: Request,
  dependencies: AuthMiddlewareDependencies,
  allowBlocked: boolean,
): Promise<AuthenticatedPrincipal> {
  const result: unknown = await dependencies.resolveCookieSession(req);
  if (result === null || typeof result !== 'object') throw unauthenticated();

  const record = result as {
    session?: { id?: unknown; _id?: unknown; userId?: unknown; expiresAt?: unknown };
  };
  const session = record.session;
  if (session === undefined) throw unauthenticated();

  const userId =
    typeof session.userId === 'string'
      ? session.userId
      : session.userId instanceof ObjectId
        ? session.userId.toHexString()
        : null;
  const sessionId =
    typeof session.id === 'string'
      ? session.id
      : session._id instanceof ObjectId
        ? session._id.toHexString()
        : null;

  if (userId === null || !OBJECT_ID_PATTERN.test(userId) || sessionId === null) {
    throw unauthenticated();
  }

  return loadActivePrincipal(
    dependencies.getDatabase(),
    userId.toLowerCase(),
    sessionId.toLowerCase(),
    allowBlocked,
    Date.now(),
  );
}

export interface VerifyTokenOptions {
  allowBlocked?: boolean;
}

export function createVerifyToken(dependencies: AuthMiddlewareDependencies) {
  return function verifyToken(options: VerifyTokenOptions = {}): RequestHandler {
    return (async (req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        if (req.get('Authorization') !== undefined) {
          req.principal = await verifyBearer(req, dependencies, options.allowBlocked === true);
        } else {
          req.principal = await verifyCookie(req, dependencies, options.allowBlocked === true);
        }
        next();
      } catch (error) {
        next(error instanceof AppError ? error : unauthenticated());
      }
    }) as RequestHandler;
  };
}

export function authorizeRoles(...allowed: [AuthRole, ...AuthRole[]]): RequestHandler {
  return (req, _res, next) => {
    if (req.principal === undefined) {
      next(unauthenticated());
      return;
    }
    if (req.principal.blocked) {
      next(new AppError(403, 'ACCOUNT_BLOCKED', 'This account is blocked.'));
      return;
    }
    if (!allowed.includes(req.principal.role)) {
      next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action.'));
      return;
    }
    next();
  };
}

export const verifyBuyer = authorizeRoles('buyer', 'seller');
export const verifyBuyerOnly = authorizeRoles('buyer');
export const verifySeller = authorizeRoles('seller');
export const verifyAdmin = authorizeRoles('admin');

const defaultDependencies: AuthMiddlewareDependencies = {
  getDatabase,
  jwks: createRemoteJwtKeySet(),
  resolveCookieSession: async (req) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
      else if (Array.isArray(value)) headers.set(name, value.join(','));
    }
    return getAuth().api.getSession({ headers });
  },
};

export const verifyToken = createVerifyToken(defaultDependencies);
