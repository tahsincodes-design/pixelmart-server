import type { Request, RequestHandler, Response } from 'express';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';
import { validated } from '../../middleware/validate.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import type { CategoriesService } from './categories.service.js';
import type {
  AdminCategoryListQuery,
  CategoryIdParams,
  CreateCategoryBody,
  CreateSellerCategoryBody,
  DeleteCategoryBody,
  PublicCategoryListQuery,
  SellerCategoryListQuery,
  UpdateCategoryBody,
} from './categories.validator.js';

export interface CategoriesController {
  listPublic: RequestHandler;
  listSeller: RequestHandler;
  listAdmin: RequestHandler;
  create: RequestHandler;
  createSeller: RequestHandler;
  update: RequestHandler;
  remove: RequestHandler;
}

function requirePrincipal(req: Request): AuthenticatedPrincipal {
  if (req.principal === undefined) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  }
  return req.principal;
}

function sendData(res: Response, status: number, data: unknown): void {
  setNoStore(res);
  res.status(status).json({ data });
}

export function createCategoriesController(
  getService: () => CategoriesService,
): CategoriesController {
  return {
    async listPublic(req, res) {
      setNoStore(res);
      const query = validated<PublicCategoryListQuery>(req, 'query');
      const result = await getService().listPublic(query);
      res.status(200).json({ data: result.data, meta: result.meta });
    },

    async listSeller(req, res) {
      setNoStore(res);
      const principal = requirePrincipal(req);
      const query = validated<SellerCategoryListQuery>(req, 'query');
      const result = await getService().listSeller(principal, query);
      res.status(200).json({ data: result.data, meta: result.meta });
    },

    async listAdmin(req, res) {
      setNoStore(res);
      const principal = requirePrincipal(req);
      const query = validated<AdminCategoryListQuery>(req, 'query');
      const result = await getService().listAdmin(principal, query);
      res.status(200).json({ data: result.data, meta: result.meta });
    },

    async create(req, res) {
      const principal = requirePrincipal(req);
      const body = validated<CreateCategoryBody>(req, 'body');
      const category = await getService().createCategory(principal, body);
      sendData(res, 201, category);
    },

    async createSeller(req, res) {
      const principal = requirePrincipal(req);
      const body = validated<CreateSellerCategoryBody>(req, 'body');
      const category = await getService().createSellerCategory(principal, body);
      sendData(res, 201, category);
    },

    async update(req, res) {
      const principal = requirePrincipal(req);
      const params = validated<CategoryIdParams>(req, 'params');
      const body = validated<UpdateCategoryBody>(req, 'body');
      const category = await getService().updateCategory(principal, params.id, body);
      sendData(res, 200, category);
    },

    async remove(req, res) {
      const principal = requirePrincipal(req);
      const params = validated<CategoryIdParams>(req, 'params');
      const body = validated<DeleteCategoryBody>(req, 'body');
      await getService().deleteCategory(principal, params.id, body);
      setNoStore(res);
      res.status(204).end();
    },
  };
}
