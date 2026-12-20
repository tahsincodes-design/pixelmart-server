import type { Request, RequestHandler } from 'express';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';
import { validated } from '../../middleware/validate.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import type { CartService } from './cart.service.js';
import type {
  AddCartItemBody,
  CartProductIdParams,
} from './cart.validator.js';

function requirePrincipal(req: Request): AuthenticatedPrincipal {
  if (req.principal === undefined) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  }
  return req.principal;
}

export function createCartController(getService: () => CartService): {
  get: RequestHandler;
  add: RequestHandler;
  remove: RequestHandler;
  clear: RequestHandler;
} {
  return {
    async get(req, res) {
      setNoStore(res);
      res.status(200).json({ data: await getService().get(requirePrincipal(req)) });
    },
    async add(req, res) {
      setNoStore(res);
      const params = validated<CartProductIdParams>(req, 'params');
      validated<AddCartItemBody>(req, 'body');
      res.status(200).json({
        data: await getService().add(requirePrincipal(req), params.productId),
      });
    },
    async remove(req, res) {
      setNoStore(res);
      const params = validated<CartProductIdParams>(req, 'params');
      res.status(200).json({
        data: await getService().remove(requirePrincipal(req), params.productId),
      });
    },
    async clear(req, res) {
      setNoStore(res);
      res.status(200).json({ data: await getService().clear(requirePrincipal(req)) });
    },
  };
}
