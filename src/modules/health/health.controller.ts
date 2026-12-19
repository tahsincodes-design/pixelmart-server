import type { RequestHandler } from 'express';
import { pingDatabase } from '../../db/mongo.js';
import { AppError } from '../../shared/errors.js';

export const getHealth: RequestHandler = (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    data: {
      status: 'ok',
      timestamp: new Date().toISOString(),
    },
  });
};

export const getReadiness: RequestHandler = async (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');

  const ready = await pingDatabase();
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
