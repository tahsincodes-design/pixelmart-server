import { Router } from 'express';
import { validateRequest } from '../../middleware/validate.js';
import { createCategoriesController } from './categories.controller.js';
import type { CategoriesService } from './categories.service.js';
import {
  adminCategoryListQuerySchema,
  categoryIdParamsSchema,
  createCategoryBodySchema,
  deleteCategoryBodySchema,
  publicCategoryListQuerySchema,
  updateCategoryBodySchema,
} from './categories.validator.js';

export function createCategoriesPublicRouter(
  getService: () => CategoriesService,
): Router {
  const controller = createCategoriesController(getService);
  const router = Router();
  router.get(
    '/',
    validateRequest({ query: publicCategoryListQuerySchema }),
    controller.listPublic,
  );
  return router;
}

/** Mounted behind verifyToken + verifyAdmin at the central /api/v1 router. */
export function createCategoriesAdminRouter(
  getService: () => CategoriesService,
): Router {
  const controller = createCategoriesController(getService);
  const router = Router();
  router.get(
    '/',
    validateRequest({ query: adminCategoryListQuerySchema }),
    controller.listAdmin,
  );
  router.post(
    '/',
    validateRequest({ body: createCategoryBodySchema }),
    controller.create,
  );
  router.patch(
    '/:id',
    validateRequest({ params: categoryIdParamsSchema, body: updateCategoryBodySchema }),
    controller.update,
  );
  router.delete(
    '/:id',
    validateRequest({ params: categoryIdParamsSchema, body: deleteCategoryBodySchema }),
    controller.remove,
  );
  return router;
}
