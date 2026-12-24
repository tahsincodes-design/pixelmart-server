import type { Request, RequestHandler } from 'express';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';
import { validated } from '../../middleware/validate.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import type { CheckoutService } from './checkout.service.js';
import type { CheckoutBody } from './checkout.validator.js';

function requirePrincipal(req: Request): AuthenticatedPrincipal {
  if (req.principal === undefined) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  }
  return req.principal;
}

export function createCheckoutController(
  getService: () => CheckoutService,
): { createSession: RequestHandler } {
  return {
    async createSession(req, res) {
      setNoStore(res);
      const { items, source } = validated<CheckoutBody>(req, 'body');
      const idempotencyKey = req.get('Idempotency-Key');
      const result = await getService().create(
        requirePrincipal(req),
        items,
        idempotencyKey,
        source,
      );
      res
        .status(result.replayed ? 200 : 201)
        .json({ data: result.session });
    },
  };
}
