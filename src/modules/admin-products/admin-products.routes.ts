import { Router } from 'express';
import { validateRequest } from '../../middleware/validate.js';
import { createAdminProductsController } from './admin-products.controller.js';
import type { AdminProductsService } from './admin-products.service.js';
import {
  adminProductIdParamsSchema,
  adminProductListQuerySchema,
  productModerationBodySchema,
} from './admin-products.validator.js';

/** Mount behind verifyToken + verifyAdmin at the central /api/v1 router. */
export function createAdminProductsRouter(
  getService: () => AdminProductsService,
): Router {
  const controller = createAdminProductsController(getService);
  const router = Router();

  router.get('/', validateRequest({ query: adminProductListQuerySchema }), controller.list);
  router.get(
    '/:id',
    validateRequest({ params: adminProductIdParamsSchema }),
    controller.get,
  );
  router.post(
    '/:id/moderation',
    validateRequest({
      params: adminProductIdParamsSchema,
      body: productModerationBodySchema,
    }),
    controller.moderate,
  );
  return router;
}
