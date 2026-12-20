import { Router, type RequestHandler } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { pipeline } from 'node:stream/promises';
import {
  getPrivateStorage,
  type PrivateStorage,
} from '../../integrations/storage/private-storage.js';
import { getDatabase } from '../../db/mongo.js';
import { validateRequest, validated } from '../../middleware/validate.js';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';
import { verifyBuyer, verifyToken } from '../auth/middleware.js';
import { downloadProductIdParamsSchema } from './downloads.dto.js';
import { getProductDownload } from './downloads.service.js';

const downloadAttempts = new Map<string, { startedAt: number; count: number }>();
const DOWNLOAD_WINDOW_MS = 60_000;
const DOWNLOAD_MAX_REQUESTS = 30;

export const limitProductDownloads: RequestHandler = (req, res, next) => {
  const principal = req.principal;
  if (principal === undefined) {
    next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
    return;
  }

  const now = Date.now();
  if (downloadAttempts.size > 10_000) {
    for (const [userId, attempt] of downloadAttempts) {
      if (now - attempt.startedAt >= DOWNLOAD_WINDOW_MS) {
        downloadAttempts.delete(userId);
      }
    }
  }
  const current = downloadAttempts.get(principal.userId);
  if (current === undefined || now - current.startedAt >= DOWNLOAD_WINDOW_MS) {
    downloadAttempts.set(principal.userId, { startedAt: now, count: 1 });
    next();
    return;
  }
  if (current.count >= DOWNLOAD_MAX_REQUESTS) {
    res.setHeader(
      'Retry-After',
      String(
        Math.max(
          1,
          Math.ceil((DOWNLOAD_WINDOW_MS - (now - current.startedAt)) / 1_000),
        ),
      ),
    );
    next(new AppError(429, 'RATE_LIMITED', 'Too many download requests. Try again shortly.'));
    return;
  }
  current.count += 1;
  next();
};

function contentDisposition(filename: string): string {
  const fallback = filename
    .replace(/[^\x20-\x7e]|["\\;]/g, '_')
    .trim() || 'download';
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export interface DownloadsRouterDependencies {
  getDatabase?: () => Db;
  authenticate?: RequestHandler;
  authorizeBuyer?: RequestHandler;
  limitDownloads?: RequestHandler;
  getStorage?: () => PrivateStorage;
}

export function createDownloadsRouter(
  dependencies: DownloadsRouterDependencies = {},
): Router {
  const router = Router();
  const resolveDatabase = dependencies.getDatabase ?? getDatabase;
  const resolveStorage = dependencies.getStorage ?? getPrivateStorage;
  router.use(
    dependencies.authenticate ?? verifyToken(),
    dependencies.authorizeBuyer ?? verifyBuyer,
  );
  router.get(
    '/:productId',
    dependencies.limitDownloads ?? limitProductDownloads,
    validateRequest({ params: downloadProductIdParamsSchema }),
    async (req, res, next) => {
      try {
        const userId = req.principal?.userId;
        const { productId } = validated<{
          productId: string;
        }>(req, 'params');
        if (userId === undefined || !ObjectId.isValid(userId)) {
          throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
        }

        const download = await getProductDownload(
          resolveDatabase(),
          new ObjectId(userId),
          new ObjectId(productId),
          resolveStorage(),
        );
        setNoStore(res);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(download.sizeBytes));
        res.setHeader('Content-Disposition', contentDisposition(download.filename));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.status(200);
        await pipeline(download.body, res);
      } catch (error) {
        next(error);
      }
    },
  );
  return router;
}
