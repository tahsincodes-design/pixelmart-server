import type { RequestHandler } from 'express';
import { validated } from '../../middleware/validate.js';
import { setNoStore } from '../../shared/http.js';
import { resolveAiRequestSubjectKey } from './ai-subject.js';
import type { CatalogSearchBody } from './ai.validator.js';
import type { CatalogSearchService } from './capabilities/catalog-search.service.js';

export interface AiController {
  catalogSearch: RequestHandler;
}

export function createAiController(
  getService: () => CatalogSearchService,
): AiController {
  return {
    async catalogSearch(req, res) {
      setNoStore(res);
      const body = validated<CatalogSearchBody>(req, 'body');
      const ip = req.ip ?? req.socket.remoteAddress;
      const userId = req.principal?.userId;
      const result = await getService().searchCatalog({
        q: body.q,
        subjectKey: resolveAiRequestSubjectKey({
          ...(userId !== undefined ? { userId } : {}),
          ...(ip !== undefined ? { ip } : {}),
        }),
        requestId: req.requestId,
      });
      res.status(200).json(result);
    },
  };
}
