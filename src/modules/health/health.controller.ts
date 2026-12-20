import type { RequestHandler } from 'express';
import { pingDatabase } from '../../db/mongo.js';
import { AppError } from '../../shared/errors.js';

export type ReadinessProbe = () => Promise<boolean>;

/** Liveness: reports process status only and never touches MongoDB. */
export const getHealth: RequestHandler = (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    data: {
      status: 'ok',
      timestamp: new Date().toISOString(),
    },
  });
};

/**
 * Builds the readiness handler with an injectable dependency probe so the
 * ready/unavailable branches can be tested without a live MongoDB instance.
 */
export function createReadinessHandler(
  checkDatabase: ReadinessProbe = pingDatabase,
): RequestHandler {
  return async (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');

    const ready = await checkDatabase();
    if (!ready) {
      next(new AppError(503, 'SERVICE_UNAVAILABLE', 'Service is not ready.'));
      return;
    }

    res.status(200).json({
      data: {
        status: 'ready',
        timestamp: new Date().toISOString(),
      },
    });
  };
}

export const getReadiness: RequestHandler = createReadinessHandler();
