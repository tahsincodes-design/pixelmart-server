import type { Request, RequestHandler } from 'express';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';
import { validated } from '../../middleware/validate.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import type { SellerProductsService } from './seller-products.service.js';
import type {
  ArchiveSellerProductBody,
  CreateSellerProductBody,
  SellerProductIdParams,
  SellerProductListQuery,
  UnpublishSellerProductBody,
  UpdateSellerProductBody,
} from './seller-products.validator.js';

function requirePrincipal(req: Request): AuthenticatedPrincipal {
  if (req.principal === undefined) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  }
  return req.principal;
}

export interface SellerProductsController {
  list: RequestHandler;
  create: RequestHandler;
  get: RequestHandler;
  update: RequestHandler;
  submit: RequestHandler;
  unpublish: RequestHandler;
  archive: RequestHandler;
}

export function createSellerProductsController(
  getService: () => SellerProductsService,
): SellerProductsController {
  return {
    async list(req, res) {
      setNoStore(res);
      const result = await getService().list(
        requirePrincipal(req),
        validated<SellerProductListQuery>(req, 'query'),
      );
      res.status(200).json({ data: result.data, meta: result.meta });
    },
    async create(req, res) {
      setNoStore(res);
      const product = await getService().create(
        requirePrincipal(req),
        validated<CreateSellerProductBody>(req, 'body'),
      );
      res.status(201).json({ data: product });
    },
    async get(req, res) {
      setNoStore(res);
      const params = validated<SellerProductIdParams>(req, 'params');
      const product = await getService().get(requirePrincipal(req), params.id);
      res.status(200).json({ data: product });
    },
    async update(req, res) {
      setNoStore(res);
      const params = validated<SellerProductIdParams>(req, 'params');
      const product = await getService().update(
        requirePrincipal(req),
        params.id,
        validated<UpdateSellerProductBody>(req, 'body'),
      );
      res.status(200).json({ data: product });
    },
    async submit(req, res) {
      setNoStore(res);
      const params = validated<SellerProductIdParams>(req, 'params');
      const product = await getService().submit(requirePrincipal(req), params.id);
      res.status(200).json({ data: product });
    },
    async unpublish(req, res) {
      setNoStore(res);
      const params = validated<SellerProductIdParams>(req, 'params');
      const product = await getService().unpublish(
        requirePrincipal(req),
        params.id,
        validated<UnpublishSellerProductBody>(req, 'body'),
      );
      res.status(200).json({ data: product });
    },
    async archive(req, res) {
      setNoStore(res);
      const params = validated<SellerProductIdParams>(req, 'params');
      const product = await getService().archive(
        requirePrincipal(req),
        params.id,
        validated<ArchiveSellerProductBody>(req, 'body'),
      );
      res.status(200).json({ data: product });
    },
  };
}
