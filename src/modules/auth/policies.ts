import type { Request, RequestHandler } from 'express';
import { ObjectId } from 'mongodb';
import { AppError } from '../../shared/errors.js';
import type { AuthenticatedPrincipal } from './middleware.js';

export type ResourceOwnerId = string | ObjectId;
export type ResourceOwnerResolver = (req: Request) => ResourceOwnerId | null;

function normalizeOwnerId(value: ResourceOwnerId): string | null {
  if (value instanceof ObjectId) return value.toHexString();
  return /^[0-9a-f]{24}$/i.test(value) ? value.toLowerCase() : null;
}

export function isResourceOwner(
  principal: AuthenticatedPrincipal,
  resourceOwnerId: ResourceOwnerId,
): boolean {
  const ownerId = normalizeOwnerId(resourceOwnerId);
  return ownerId !== null && ownerId === principal.userId.toLowerCase();
}

export interface ResourceOwnershipOptions {
  hideExistence?: boolean;
}

/** Run after authentication and resource loading; non-owned resources default to 404. */
export function authorizeResourceOwner(
  resolveOwnerId: ResourceOwnerResolver,
  options: ResourceOwnershipOptions = {},
): RequestHandler {
  const denied = options.hideExistence === false
    ? new AppError(403, 'FORBIDDEN', 'You do not have permission to access this resource.')
    : new AppError(404, 'NOT_FOUND', 'The requested resource was not found.');

  return (req, _res, next) => {
    const principal = req.principal;
    if (principal === undefined) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
      return;
    }
    if (principal.blocked) {
      next(new AppError(403, 'ACCOUNT_BLOCKED', 'This account is blocked.'));
      return;
    }

    const ownerId = resolveOwnerId(req);
    if (ownerId === null || !isResourceOwner(principal, ownerId)) {
      next(denied);
      return;
    }
    next();
  };
}
