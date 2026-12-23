export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_INPUT'
  | 'UNAUTHENTICATED'
  | 'SESSION_EXPIRED'
  | 'FORBIDDEN'
  | 'ACCOUNT_BLOCKED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID_STATE'
  | 'CATEGORY_IN_USE'
  | 'ALREADY_OWNED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'CHECKOUT_CONFLICT'
  | 'PAYMENTS_NOT_CONFIGURED'
  | 'INVALID_SIGNATURE'
  | 'INVALID_FILE_TYPE'
  | 'FILE_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE'
  | 'AI_UNAVAILABLE'
  | 'APPLICATION_PENDING'
  | 'APPLICATION_STATE_CHANGED'
  | 'LISTING_QUOTA_EXCEEDED'
  | 'PLAN_NOT_CONFIGURED'
  | 'SUBSCRIPTION_EXISTS';

export interface ErrorDetail {
  field: string;
  message: string;
}

/**
 * Operational error carrying an HTTP status, a stable machine-readable code
 * and a message that is safe to return to clients.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly details?: ErrorDetail[];
  readonly isOperational = true;

  constructor(statusCode: number, code: ErrorCode, message: string, details?: ErrorDetail[]) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
