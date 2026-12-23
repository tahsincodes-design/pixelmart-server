import { Router, type RequestHandler } from 'express';
import { validateRequest } from '../../middleware/validate.js';
import { verifyToken } from '../auth/middleware.js';
import { createCatalogController } from './catalog.controller.js';
import type { CatalogService } from './catalog.service.js';
import { catalogListQuerySchema, productSlugParamsSchema } from './catalog.validator.js';

/**
 * Resolves an optional session for product detail. Absent, invalid or blocked
 * credentials never fail the public read; the service decides viewer state.
 */
export const resolveOptionalViewer: RequestHandler = (req, res, next) => {
  if (req.get('Authorization') === undefined && req.get('Cookie') === undefined) {
    next();
    return;
  }

  verifyToken({ allowBlocked: true })(req, res, (error?: unknown) => {
    if (error !== undefined) {
      req.principal = undefined;
    }
    next();
  });
};

/** Mounted at /api/v1/products; public reads skip authentication. */
export function createCatalogRouter(
  getService: () => CatalogService,
  optionalViewer: RequestHandler = resolveOptionalViewer,
): Router {
  const controller = createCatalogController(getService);
  const router = Router();
  router.get(
    '/',
    optionalViewer,
    validateRequest({ query: catalogListQuerySchema }),
    controller.list,
  );
  router.get(
    '/:slug/recommendations',
    optionalViewer,
    validateRequest({ params: productSlugParamsSchema }),
    controller.recommendations,
  );
  router.get(
    '/:slug',
    optionalViewer,
    validateRequest({ params: productSlugParamsSchema }),
    controller.detail,
  );
  return router;
}
