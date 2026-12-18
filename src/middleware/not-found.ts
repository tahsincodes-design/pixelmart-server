import type { RequestHandler } from 'express';
import { AppError } from '../shared/errors.js';

/** Forwards any unmatched route to the centralized error handler. */
export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', 'The requested resource was not found.'));
};
