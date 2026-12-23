import { createHmac, randomBytes } from 'node:crypto';
import { env } from '../../config/env.js';
import { AiError } from './ai.errors.js';

const ephemeralIpHashSecret = randomBytes(32).toString('hex');

/** Shared fallback secret for development/test when AI_IP_HASH_SECRET is unset. */
export function getDefaultAiIpHashSecret(): string {
  return env.aiIpHashSecret ?? ephemeralIpHashSecret;
}

export function userSubjectKey(userId: string): string {
  return `user:${userId}`;
}

export function normalizeIpAddress(ip: string): string {
  const normalized = ip.trim().toLowerCase();
  return normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized;
}

/** Produces a non-reversible subject key; raw IP addresses are never stored. */
export function hashClientIp(ip: string, secret: string): string {
  if (secret.trim().length === 0) {
    throw new AiError(
      'configuration',
      'AI_IP_HASH_SECRET is required to hash client IP addresses.',
    );
  }
  const normalized = normalizeIpAddress(ip);
  if (normalized.length === 0) {
    throw new AiError('configuration', 'A client IP address is required.');
  }
  const digest = createHmac('sha256', secret).update(normalized).digest('hex');
  return `ip:${digest}`;
}

export interface AiSubjectInput {
  readonly userId?: string;
  readonly ip?: string;
  readonly ipHashSecret: string;
}

/** Authenticated subjects use the user id; anonymous subjects use an HMAC IP hash. */
export function resolveAiSubjectKey(input: AiSubjectInput): string {
  if (input.userId !== undefined && input.userId.length > 0) {
    return userSubjectKey(input.userId);
  }
  const ip = input.ip !== undefined && input.ip.trim().length > 0 ? input.ip : 'unknown';
  return hashClientIp(ip, input.ipHashSecret);
}

/** Resolves a request subject using the configured server IP hash secret. */
export function resolveAiRequestSubjectKey(input: {
  readonly userId?: string;
  readonly ip?: string;
}): string {
  return resolveAiSubjectKey({
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    ...(input.ip !== undefined ? { ip: input.ip } : {}),
    ipHashSecret: getDefaultAiIpHashSecret(),
  });
}
