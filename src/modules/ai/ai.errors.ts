import { AppError } from '../../shared/errors.js';

/** Client-safe message used whenever an AI capability cannot call a provider. */
export const AI_UNAVAILABLE_MESSAGE = 'AI services are temporarily unavailable.';

export type AiErrorKind =
  | 'configuration'
  | 'timeout'
  | 'rate_limited'
  | 'provider_error'
  | 'invalid_output'
  | 'unavailable';

/**
 * Internal AI failure carrying a stable category for logs and cap/fallback
 * decisions. Messages are safe summaries and never include prompts, outputs,
 * provider response bodies or credentials.
 */
export class AiError extends Error {
  readonly kind: AiErrorKind;

  constructor(kind: AiErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AiError';
    this.kind = kind;
  }
}

/**
 * Operational 503 error for AI capabilities without a safe fallback. The
 * envelope always uses the generic client-safe message.
 */
export class AiUnavailableError extends AppError {
  readonly kind: AiErrorKind;

  constructor(kind: AiErrorKind = 'unavailable', message = AI_UNAVAILABLE_MESSAGE) {
    super(503, 'AI_UNAVAILABLE', message);
    this.name = 'AiUnavailableError';
    this.kind = kind;
  }
}

export function createAbortError(message = 'The AI request was aborted.'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError') return true;
  return (error as { code?: unknown }).code === 'ABORT_ERR';
}

export function isAiError(error: unknown): error is AiError {
  return error instanceof AiError;
}

/** Normalizes unknown provider/abort failures into a safe internal AiError. */
export function toAiError(
  error: unknown,
  fallbackKind: AiErrorKind = 'provider_error',
): AiError {
  if (error instanceof AiError) return error;
  if (isAbortError(error)) {
    return new AiError('timeout', 'The AI request timed out or was aborted.', { cause: error });
  }
  return new AiError(fallbackKind, 'The AI provider request failed.', { cause: error });
}

export function createAiUnavailableError(
  kind: AiErrorKind = 'unavailable',
): AiUnavailableError {
  return new AiUnavailableError(kind);
}

/** Maps any AI/provider failure to the 503 AI_UNAVAILABLE contract safely. */
export function toAiUnavailableError(error: unknown): AiUnavailableError {
  const normalized = toAiError(error);
  return new AiUnavailableError(normalized.kind, AI_UNAVAILABLE_MESSAGE);
}
