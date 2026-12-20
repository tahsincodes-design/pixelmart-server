import type { Request, RequestHandler } from 'express';
import { AppError } from '../shared/errors.js';

/**
 * Maximum request body accepted on `/api/auth/*`. Matches the
 * `express.json({ limit: "1mb" })` cap applied to `/api/v1` so the entire API
 * surface shares the single approved 1 MB limit (docs/security.md §8).
 */
export const AUTH_BODY_SIZE_LIMIT_BYTES = 1024 * 1024;

/** Same wording the error handler uses for body-parser limit failures. */
const BODY_TOO_LARGE_MESSAGE = 'Request body exceeds the allowed size.';
const REQUEST_FAILED_MESSAGE = 'The request could not be processed.';

function bodyTooLargeError(): AppError {
  return new AppError(413, 'INVALID_INPUT', BODY_TOO_LARGE_MESSAGE);
}

type BoundedReadOutcome = 'stored' | 'empty' | 'too-large' | 'aborted';

/**
 * Buffers a request body that has no usable `Content-Length` (chunked
 * transfer encoding) under a hard byte cap, then exposes it through `req.body`
 * so better-call reuses the buffered bytes instead of streaming the socket a
 * second time. A body larger than `limit` is never stored and never handed on.
 *
 * Bodies that declare a `Content-Length` are never read here: the header check
 * in `authBodySizeGuard` bounds them, and Node/better-call refuse to buffer
 * past the declared length.
 */
function readBoundedBody(req: Request, limit: number): Promise<BoundedReadOutcome> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (outcome: BoundedReadOutcome): void => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
      if (outcome === 'too-large') {
        // Stop pulling bytes; the unread remainder is discarded when the
        // connection is closed after the 413 response.
        req.pause();
      }
      resolve(outcome);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += bytes.length;
      if (totalBytes > limit) {
        finish('too-large');
        return;
      }
      chunks.push(bytes);
    };

    const onEnd = (): void => {
      if (totalBytes > 0) {
        // Authentication payloads are JSON/form-urlencoded text, so a UTF-8
        // round trip preserves the exact bytes the auth handler will parse.
        req.body = Buffer.concat(chunks).toString('utf8');
        finish('stored');
        return;
      }
      finish('empty');
    };

    // Connection-level failure or client abort: never hand a partial body to
    // the auth handler; the caller turns this into a safe 4xx envelope.
    const onError = (): void => finish('aborted');
    const onClose = (): void => finish('aborted');

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

/**
 * Enforces the 1 MB request-body limit on `/api/auth/*` before the Better Auth
 * handler can buffer anything (STEP-27 audit finding C-2 / S-1):
 *
 * - A declared `Content-Length` above the limit is refused from the headers
 *   alone, without reading a single body byte.
 * - A body with no usable `Content-Length` (chunked transfer encoding) is read
 *   here under a hard byte cap; an oversized body is rejected and never reaches
 *   the Better Auth handler.
 * - Requests within the limit pass through untouched, so Better Auth keeps
 *   reading them exactly as before — no duplicate body parsing.
 *
 * Oversized requests receive the standard `413` envelope through the
 * centralized error handler (docs/security.md §8, §9.2). Request bodies, cookies
 * and tokens are never logged.
 */
export const authBodySizeGuard: RequestHandler = async (req, _res, next) => {
  // Better Auth never reads GET/HEAD bodies, so there is nothing to bound.
  if (req.method === 'GET' || req.method === 'HEAD') {
    next();
    return;
  }

  const declaredLength = req.headers['content-length'];
  if (declaredLength !== undefined) {
    const bytes = Number(declaredLength);
    if (Number.isFinite(bytes) && bytes >= 0 && bytes <= AUTH_BODY_SIZE_LIMIT_BYTES) {
      // Within the declared limit: better-call refuses to buffer past the
      // Content-Length it is given, so the body stays bounded upstream.
      next();
      return;
    }
    next(bodyTooLargeError());
    return;
  }

  if (req.headers['transfer-encoding'] === undefined) {
    // No framed body (for example a body-less POST): nothing to read.
    next();
    return;
  }

  const outcome = await readBoundedBody(req, AUTH_BODY_SIZE_LIMIT_BYTES);
  if (outcome === 'too-large') {
    next(bodyTooLargeError());
    return;
  }
  if (outcome === 'aborted') {
    next(new AppError(400, 'INVALID_INPUT', REQUEST_FAILED_MESSAGE));
    return;
  }
  next();
};
