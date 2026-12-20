import { Router, type RequestHandler } from 'express';
import { validateRequest } from '../../middleware/validate.js';
import { verifyBuyer, verifyToken } from '../auth/middleware.js';
import { createCheckoutController } from './checkout.controller.js';
import type { CheckoutService } from './checkout.service.js';
import { checkoutBodySchema, idempotencyKeySchema } from './checkout.validator.js';

export interface CheckoutRouterAuth {
  authenticate?: RequestHandler;
  authorizeBuyer?: RequestHandler;
}

export function createCheckoutRouter(
  getService: () => CheckoutService,
  auth: CheckoutRouterAuth = {},
): Router {
  const controller = createCheckoutController(getService);
  const router = Router();

  router.use(auth.authenticate ?? verifyToken(), auth.authorizeBuyer ?? verifyBuyer);
  router.post(
    '/sessions',
    (req, _res, next) => {
      const value = req.get('Idempotency-Key');
      if (value === undefined) {
        next();
        return;
      }
      const result = idempotencyKeySchema.safeParse(value);
      if (!result.success) {
        next(result.error);
        return;
      }
      next();
    },
    validateRequest({ body: checkoutBodySchema }),
    controller.createSession,
  );
  return router;
}
