import type { Request, RequestHandler } from 'express';
import type { ZodType } from 'zod';

export interface RequestValidationSchemas {
  params?: ZodType;
  query?: ZodType;
  body?: ZodType;
}

export interface ValidatedRequestData {
  params?: unknown;
  query?: unknown;
  body?: unknown;
}

/**
 * Runs Zod schemas against params/query/body before the controller. Zod
 * failures are forwarded to the centralized error handler as 400
 * VALIDATION_ERROR. Parsed values replace raw input via req.validated.
 */
export function validateRequest(schemas: RequestValidationSchemas): RequestHandler {
  return (req, _res, next) => {
    try {
      const validated: ValidatedRequestData = { ...req.validated };
      if (schemas.params !== undefined) {
        validated.params = schemas.params.parse(req.params);
      }
      if (schemas.query !== undefined) {
        validated.query = schemas.query.parse(req.query);
      }
      if (schemas.body !== undefined) {
        validated.body = schemas.body.parse(req.body ?? {});
      }
      req.validated = validated;
      next();
    } catch (error) {
      next(error);
    }
  };
}

/** Reads a value produced by validateRequest with the validator's inferred type. */
export function validated<T>(req: Request, key: keyof ValidatedRequestData): T {
  return req.validated?.[key] as T;
}
