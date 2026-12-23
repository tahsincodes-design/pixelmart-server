import type { RequestHandler } from 'express';
import { setNoStore } from '../../shared/http.js';
import { validated } from '../../middleware/validate.js';
import type { CatalogService } from './catalog.service.js';
import type { CatalogListQuery, ProductSlugParams } from './catalog.validator.js';

export interface CatalogController {
  list: RequestHandler;
  detail: RequestHandler;
  recommendations: RequestHandler;
}

export function createCatalogController(
  getService: () => CatalogService,
): CatalogController {
  return {
    async list(req, res) {
      setNoStore(res);
      const query = validated<CatalogListQuery>(req, 'query');
      const result = await getService().listPublicProducts(query, req.principal);
      res.status(200).json({ data: result.data, meta: result.meta });
    },

    async detail(req, res) {
      setNoStore(res);
      const params = validated<ProductSlugParams>(req, 'params');
      const detail = await getService().getPublicProductDetail(params.slug, req.principal);
      res.status(200).json({ data: detail });
    },
    async recommendations(req, res) {
      setNoStore(res);
      const params = validated<ProductSlugParams>(req, 'params');
      const products = await getService().getRecommendations(params.slug, req.principal);
      res.status(200).json({ data: products });
    },
  };
}
