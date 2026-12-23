import { Router, type RequestHandler } from 'express';
import { validateRequest } from '../../middleware/validate.js';
import { setNoStore } from '../../shared/http.js';
import { resolveOptionalViewer } from '../catalog/catalog.routes.js';
import { createAiController } from './ai.controller.js';
import { aiRateLimit } from './ai-rate-limit.middleware.js';
import { catalogSearchBodySchema } from './ai.validator.js';
import type { CatalogSearchService } from './capabilities/catalog-search.service.js';

export interface AiPublicRouterOptions {
  readonly rateLimit?: RequestHandler;
  readonly optionalViewer?: RequestHandler;
}

/**
 * Public AI capability routes mounted at /api/v1/ai.
 * Body validation runs before optional session resolution and the rate limiter
 * so malformed requests never consume rate-limit or provider usage budgets.
 */
export function createAiPublicRouter(
  getService: () => CatalogSearchService,
  options: AiPublicRouterOptions = {},
): Router {
  const controller = createAiController(getService);
  const rateLimit = options.rateLimit ?? aiRateLimit();
  const optionalViewer = options.optionalViewer ?? resolveOptionalViewer;
  const router = Router();

  router.post(
    '/catalog-search',
    (_req, res, next) => {
      setNoStore(res);
      next();
    },
    validateRequest({ body: catalogSearchBodySchema }),
    optionalViewer,
    rateLimit,
    controller.catalogSearch,
  );

  return router;
}
