import { Router, type RequestHandler } from 'express';
import { validateRequest } from '../../middleware/validate.js';
import { createAdminProductsController } from './admin-products.controller.js';
import type { AdminProductsService } from './admin-products.service.js';
import {
  adminProductIdParamsSchema,
  adminProductListQuerySchema,
  productModerationBodySchema,
} from './admin-products.validator.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import type { ModerationAssistResult } from '../ai/capabilities/moderation-assist.service.js';
import { setNoStore } from '../../shared/http.js';
import { AppError } from '../../shared/errors.js';
import { validated } from '../../middleware/validate.js';

export type AnalyzeAdminProduct = (principal: AuthenticatedPrincipal, productId: string) => Promise<ModerationAssistResult>;

/** Mount behind verifyToken + verifyAdmin at the central /api/v1 router. */
export function createAdminProductsRouter(
  getService: () => AdminProductsService,
  analyzeModeration?: AnalyzeAdminProduct,
  moderationRateLimit?: RequestHandler,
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
  if (analyzeModeration !== undefined) {
    router.post('/:id/moderation-assist', validateRequest({ params: adminProductIdParamsSchema }), ...(moderationRateLimit !== undefined ? [moderationRateLimit] : []), async (req, res, next) => {
      setNoStore(res);
      try {
        if (req.principal === undefined) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
        const params = validated<{ id: string }>(req, 'params');
        const data = await analyzeModeration(req.principal, params.id);
        res.status(200).json({ data });
      } catch (error) { next(error); }
    });
  }
  return router;
}
