import cors, { type CorsOptions } from 'cors';
import type { RequestHandler } from 'express';

const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const ALLOWED_HEADERS = ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Request-Id'];
const EXPOSED_HEADERS = ['X-Request-Id', 'Retry-After'];

/**
 * Default topology (same-origin path routing) keeps CORS disabled.
 * Only when exact trusted origins are configured (same-site subdomain
 * fallback) is CORS enabled for that allowlist. Never uses a wildcard.
 */
export function createCorsMiddleware(trustedOrigins: readonly string[]): RequestHandler | null {
  if (trustedOrigins.length === 0) return null;

  const allowedOrigins = new Set(trustedOrigins);

  const options: CorsOptions = {
    origin(origin, callback) {
      callback(null, origin !== undefined && allowedOrigins.has(origin));
    },
    credentials: true,
    methods: ALLOWED_METHODS,
    allowedHeaders: ALLOWED_HEADERS,
    exposedHeaders: EXPOSED_HEADERS,
    maxAge: 600,
  };

  return cors(options);
}
