import type { Request, RequestHandler } from 'express';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';
import { validated } from '../../middleware/validate.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import type { AdminProductsService } from './admin-products.service.js';
import type {
  AdminProductIdParams,
  AdminProductListQuery,
  ProductModerationBody,
} from './admin-products.validator.js';

function requirePrincipal(req: Request): AuthenticatedPrincipal {
  if (req.principal === undefined) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  }
  return req.principal;
}

export function createAdminProductsController(
  getService: () => AdminProductsService,
) {
  return {
    async list(req: Request, res: Parameters<RequestHandler>[1]) {
      setNoStore(res);
      const result = await getService().list(
        requirePrincipal(req),
        validated<AdminProductListQuery>(req, 'query'),
      );
      res.status(200).json({ data: result.data, meta: result.meta });
    },

    async get(req: Request, res: Parameters<RequestHandler>[1]) {
      setNoStore(res);
      const params = validated<AdminProductIdParams>(req, 'params');
      const product = await getService().get(requirePrincipal(req), params.id);
      res.status(200).json({ data: product });
    },

    async moderate(req: Request, res: Parameters<RequestHandler>[1]) {
      setNoStore(res);
      const params = validated<AdminProductIdParams>(req, 'params');
      const product = await getService().moderate(
        requirePrincipal(req),
        params.id,
        validated<ProductModerationBody>(req, 'body'),
      );
      res.status(200).json({ data: product });
    },
  };
}
