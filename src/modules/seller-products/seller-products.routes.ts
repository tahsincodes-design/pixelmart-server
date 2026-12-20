import { Router, type RequestHandler } from 'express';
import { validateRequest } from '../../middleware/validate.js';
import { verifySeller, verifyToken } from '../auth/middleware.js';
import { createSellerProductsController } from './seller-products.controller.js';
import type { SellerProductsService } from './seller-products.service.js';
import {
  archiveSellerProductBodySchema,
  createSellerProductBodySchema,
  sellerProductIdParamsSchema,
  sellerProductListQuerySchema,
  submitSellerProductBodySchema,
  unpublishSellerProductBodySchema,
  updateSellerProductBodySchema,
} from './seller-products.validator.js';

export interface SellerProductsRouterAuth {
  authenticate?: RequestHandler;
  authorizeSeller?: RequestHandler;
}

export function createSellerProductsRouter(
  getService: () => SellerProductsService,
  auth: SellerProductsRouterAuth = {},
): Router {
  const controller = createSellerProductsController(getService);
  const router = Router();

  router.use(auth.authenticate ?? verifyToken(), auth.authorizeSeller ?? verifySeller);
  router.get('/', validateRequest({ query: sellerProductListQuerySchema }), controller.list);
  router.post('/', validateRequest({ body: createSellerProductBodySchema }), controller.create);
  router.get(
    '/:id',
    validateRequest({ params: sellerProductIdParamsSchema }),
    controller.get,
  );
  router.patch(
    '/:id',
    validateRequest({
      params: sellerProductIdParamsSchema,
      body: updateSellerProductBodySchema,
    }),
    controller.update,
  );
  router.post(
    '/:id/submit',
    validateRequest({
      params: sellerProductIdParamsSchema,
      body: submitSellerProductBodySchema,
    }),
    controller.submit,
  );
  router.post(
    '/:id/unpublish',
    validateRequest({
      params: sellerProductIdParamsSchema,
      body: unpublishSellerProductBodySchema,
    }),
    controller.unpublish,
  );
  router.post(
    '/:id/archive',
    validateRequest({
      params: sellerProductIdParamsSchema,
      body: archiveSellerProductBodySchema,
    }),
    controller.archive,
  );
  return router;
}
