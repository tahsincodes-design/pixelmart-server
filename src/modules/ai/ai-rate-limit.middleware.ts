import type { RequestHandler } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import { getDefaultAiIpHashSecret, resolveAiSubjectKey } from './ai-subject.js';

interface RateLimitBucket {
  startedAt: number;
  count: number;
}

export interface AiRateLimiterOptions {
  readonly windowSeconds: number;
  readonly max: number;
  readonly now?: () => number;
  readonly ipHashSecret?: string;
  readonly startCleanupTimer?: boolean;
}

export type AiRateLimitHandler = RequestHandler & {
  clear(): void;
};

/**
 * Creates a per-subject fixed-window rate limiter. Authenticated requests use
 * the user id; anonymous requests use an HMAC-SHA256 hash of the client IP.
 * Limits are in-memory per API instance (single-replica baseline).
 */
export function createAiRateLimiter(options: AiRateLimiterOptions): AiRateLimitHandler {
  const windowMs = options.windowSeconds * 1_000;
  const max = options.max;
  const now = options.now ?? Date.now;
  const ipHashSecret = options.ipHashSecret ?? getDefaultAiIpHashSecret();
  const buckets = new Map<string, RateLimitBucket>();

  const cleanupExpired = () => {
    const current = now();
    for (const [key, bucket] of buckets) {
      if (current - bucket.startedAt >= windowMs) {
        buckets.delete(key);
      }
    }
  };

  const timer =
    options.startCleanupTimer === false
      ? null
      : setInterval(cleanupExpired, Math.max(windowMs, 1_000));
  timer?.unref();

  const middleware = ((req, res, next) => {
    let subjectKey: string;
    try {
      subjectKey = resolveAiSubjectKey({
        userId: req.principal?.userId,
        ip: req.ip ?? req.socket?.remoteAddress,
        ipHashSecret,
      });
    } catch (error) {
      next(error);
      return;
    }

    const current = now();
    const bucket = buckets.get(subjectKey);
    if (bucket === undefined || current - bucket.startedAt >= windowMs) {
      buckets.set(subjectKey, { startedAt: current, count: 1 });
      next();
      return;
    }

    if (bucket.count >= max) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((windowMs - (current - bucket.startedAt)) / 1_000),
      );
      res.setHeader('Retry-After', String(retryAfterSeconds));
      next(new AppError(429, 'RATE_LIMITED', 'Too many AI requests. Try again shortly.'));
      return;
    }

    bucket.count += 1;
    next();
  }) as AiRateLimitHandler;

  middleware.clear = () => {
    if (timer !== null) clearInterval(timer);
    buckets.clear();
  };

  return middleware;
}

let sharedAiRateLimiter: RequestHandler | null = null;

/**
 * Shared middleware using validated AI_RATE_LIMIT_* environment settings so
 * all AI capabilities share one per-subject window bucket.
 */
export function aiRateLimit(): RequestHandler {
  if (sharedAiRateLimiter === null) {
    sharedAiRateLimiter = createAiRateLimiter({
      windowSeconds: env.aiRateLimitWindowSeconds,
      max: env.aiRateLimitMax,
    });
  }
  return sharedAiRateLimiter;
}
