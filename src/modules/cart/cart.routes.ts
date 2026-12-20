import { Router, type RequestHandler } from 'express';
import { validateRequest } from '../../middleware/validate.js';
import { verifyBuyer, verifyToken } from '../auth/middleware.js';
import { createCartController } from './cart.controller.js';
import type { CartService } from './cart.service.js';
import {
  addCartItemBodySchema,
  cartProductIdParamsSchema,
  emptyCartBodySchema,
} from './cart.validator.js';

export interface CartRouterAuth {
  authenticate?: RequestHandler;
  authorizeBuyer?: RequestHandler;
}

export function createCartRouter(
  getService: () => CartService,
  auth: CartRouterAuth = {},
): Router {
  const controller = createCartController(getService);
  const router = Router();

  router.use(auth.authenticate ?? verifyToken(), auth.authorizeBuyer ?? verifyBuyer);
  router.get('/', controller.get);
  router.put(
    '/items/:productId',
    validateRequest({
      params: cartProductIdParamsSchema,
      body: addCartItemBodySchema,
    }),
    controller.add,
  );
  router.delete(
    '/items/:productId',
    validateRequest({
      params: cartProductIdParamsSchema,
      body: emptyCartBodySchema,
    }),
    controller.remove,
  );
  router.delete(
    '/',
    validateRequest({ body: emptyCartBodySchema }),
    controller.clear,
  );
  return router;
}
