import { Router, type RequestHandler } from 'express';
import { validateRequest } from '../../middleware/validate.js';
import { setNoStore } from '../../shared/http.js';
import { resolveOptionalViewer } from '../catalog/catalog.routes.js';
import { createAiController } from './ai.controller.js';
import { aiRateLimit } from './ai-rate-limit.middleware.js';
import { catalogSearchBodySchema } from './ai.validator.js';
import { listingAssistantBodySchema } from './ai.validator.js';
import { verifySeller, verifyToken } from '../auth/middleware.js';
import { resolveAiRequestSubjectKey } from './ai-subject.js';
import { validated } from '../../middleware/validate.js';
import type { ListingAssistantBody } from './ai.validator.js';
import type { Db } from 'mongodb';
import { createListingAssistantService } from './capabilities/listing-assistant.service.js';
import type { AiProvider } from './provider.js';
import type { CatalogSearchService } from './capabilities/catalog-search.service.js';

export interface AiPublicRouterOptions {
  readonly rateLimit?: RequestHandler;
  readonly optionalViewer?: RequestHandler;
  readonly getDatabase?: () => Db;
  readonly getProvider?: () => AiProvider | null;
  readonly authenticateSeller?: RequestHandler;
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

  if (options.getDatabase !== undefined && options.getProvider !== undefined) {
    const noStore: RequestHandler = (_req, res, next) => { setNoStore(res); next(); };
    const generateListing: RequestHandler = async (req, res, next) => {
        try {
          const body = validated<ListingAssistantBody>(req, 'body');
          const result = await createListingAssistantService(options.getDatabase!(), options.getProvider!()).generate({
            ...body, subjectKey: resolveAiRequestSubjectKey({ userId: req.principal!.userId }), requestId: req.requestId,
          });
          res.status(200).json({ data: result });
        } catch (error) { next(error); }
      };
    router.post('/listing-assistant', noStore, ...(options.authenticateSeller !== undefined ? [options.authenticateSeller] : [verifyToken, verifySeller]),
      validateRequest({ body: listingAssistantBodySchema }), rateLimit, generateListing);
  }

  return router;
}
