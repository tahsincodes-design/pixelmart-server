import type { RequestHandler } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';

const attempts = new Map<string, { startedAt: number; count: number }>();

export const limitSellerDeliverableUploads: RequestHandler = (req, res, next) => {
  const principal = req.principal;
  if (principal === undefined) {
    next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
    return;
  }

  const now = Date.now();
  const windowMs = env.uploadRateLimitWindowSeconds * 1_000;
  const current = attempts.get(principal.userId);
  if (current === undefined || now - current.startedAt >= windowMs) {
    attempts.set(principal.userId, { startedAt: now, count: 1 });
    next();
    return;
  }
  if (current.count >= env.uploadRateLimitMax) {
    res.setHeader(
      'Retry-After',
      String(Math.max(1, Math.ceil((windowMs - (now - current.startedAt)) / 1_000))),
    );
    next(new AppError(429, 'RATE_LIMITED', 'Too many upload attempts. Try again shortly.'));
    return;
  }
  current.count += 1;
  next();
};
