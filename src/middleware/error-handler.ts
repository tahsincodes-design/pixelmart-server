import type { ErrorRequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import { AppError, type ErrorCode, type ErrorDetail } from '../shared/errors.js';

interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    details?: ErrorDetail[];
    requestId: string;
  };
}

interface BodyParserError extends Error {
  status?: number;
  type?: string;
}

function isBodyParserError(error: unknown): error is BodyParserError {
  return (
    error instanceof Error &&
    typeof (error as BodyParserError).type === 'string' &&
    typeof (error as BodyParserError).status === 'number'
  );
}

function sendError(
  res: Response,
  statusCode: number,
  code: ErrorCode,
  message: string,
  requestId: string,
  details?: ErrorDetail[],
): void {
  const body: ErrorEnvelope = {
    error: {
      code,
      message,
      ...(details !== undefined && details.length > 0 ? { details } : {}),
      requestId,
    },
  };
  res.status(statusCode).json(body);
}

/**
 * Single place that converts AppError, Zod validation failures, malformed
 * request bodies and unexpected exceptions into the standard error envelope.
 * Stack traces are logged server-side and never returned to clients.
 */
export const errorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  const requestId = req.requestId ?? 'unknown';

  if (error instanceof AppError) {
    sendError(res, error.statusCode, error.code, error.message, requestId, error.details);
    return;
  }

  if (error instanceof ZodError) {
    const details: ErrorDetail[] = error.issues.map((issue) => ({
      field: issue.path.join('.') || 'request',
      message: issue.message,
    }));
    sendError(res, 400, 'VALIDATION_ERROR', 'Request validation failed.', requestId, details);
    return;
  }

  if (isBodyParserError(error)) {
    if (error.type === 'entity.too.large') {
      sendError(res, 413, 'INVALID_INPUT', 'Request body exceeds the allowed size.', requestId);
      return;
    }
    if (error.type === 'entity.parse.failed') {
      sendError(res, 400, 'INVALID_INPUT', 'Request body must be valid JSON.', requestId);
      return;
    }
    if (error.status !== undefined && error.status >= 400 && error.status < 500) {
      sendError(res, error.status, 'INVALID_INPUT', 'The request could not be processed.', requestId);
      return;
    }
  }

  console.error(
    JSON.stringify({
      level: 'error',
      message: 'Unhandled application error',
      requestId,
      method: req.method,
      path: req.originalUrl,
      error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error),
    }),
  );

  sendError(res, 500, 'INTERNAL_ERROR', 'An unexpected error occurred.', requestId);
};
