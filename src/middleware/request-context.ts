import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Accepts a caller-supplied X-Request-Id only when it matches a strict safe
 * pattern; otherwise generates a new server-side ID. The ID is echoed in the
 * response header and in error envelopes.
 */
export const requestContext: RequestHandler = (req, res, next) => {
  const incoming = req.get('X-Request-Id');
  const requestId =
    incoming !== undefined && SAFE_REQUEST_ID_PATTERN.test(incoming)
      ? incoming
      : `req_${randomUUID()}`;

  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
};
