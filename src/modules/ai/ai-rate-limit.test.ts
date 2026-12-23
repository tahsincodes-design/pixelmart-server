import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request, Response } from 'express';
import { AppError } from '../../shared/errors.js';
import { createAiRateLimiter, aiRateLimit } from './ai-rate-limit.middleware.js';
import {
  hashClientIp,
  normalizeIpAddress,
  resolveAiSubjectKey,
  userSubjectKey,
} from './ai-subject.js';

function invoke(
  handler: ReturnType<typeof createAiRateLimiter>,
  req: Partial<Request>,
): Promise<{ error?: AppError; headers: Record<string, string> }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = {};
    const res = {
      setHeader(name: string, value: string | number | readonly string[]) {
        headers[name.toLowerCase()] = Array.isArray(value) ? value.join(',') : String(value);
      },
    } as unknown as Response;
    handler(req as Request, res, (error?: unknown) => {
      resolve({
        error: error instanceof AppError ? error : undefined,
        headers,
      });
    });
  });
}

test('per-subject limiter allows up to max then returns 429 with Retry-After', async () => {
  let current = 1_000_000;
  const limiter = createAiRateLimiter({
    windowSeconds: 60,
    max: 2,
    now: () => current,
    ipHashSecret: 'test-ip-secret',
    startCleanupTimer: false,
  });

  const req = { ip: '203.0.113.10' } as Partial<Request>;
  assert.equal((await invoke(limiter, req)).error, undefined);
  assert.equal((await invoke(limiter, req)).error, undefined);

  const blocked = await invoke(limiter, req);
  assert.equal(blocked.error?.statusCode, 429);
  assert.equal(blocked.error?.code, 'RATE_LIMITED');
  assert.equal(blocked.headers['retry-after'], '60');

  current += 30_000;
  const stillBlocked = await invoke(limiter, req);
  assert.equal(stillBlocked.error?.code, 'RATE_LIMITED');
  assert.equal(stillBlocked.headers['retry-after'], '30');

  current += 30_001;
  assert.equal((await invoke(limiter, req)).error, undefined);
  limiter.clear();
});

test('limiter keeps independent buckets per user and IP subject', async () => {
  const limiter = createAiRateLimiter({
    windowSeconds: 60,
    max: 1,
    now: () => 5_000_000,
    ipHashSecret: 'test-ip-secret',
    startCleanupTimer: false,
  });

  assert.equal((await invoke(limiter, { ip: '203.0.113.1' })).error, undefined);
  assert.equal((await invoke(limiter, { ip: '203.0.113.2' })).error, undefined);
  assert.equal((await invoke(limiter, { ip: '203.0.113.1' })).error?.code, 'RATE_LIMITED');

  const userReq = {
    ip: '203.0.113.9',
    principal: { userId: 'user-a' },
  } as Partial<Request>;
  assert.equal((await invoke(limiter, userReq)).error, undefined);
  assert.equal((await invoke(limiter, userReq)).error?.code, 'RATE_LIMITED');

  const sameUserOtherIp = {
    ip: '198.51.100.20',
    principal: { userId: 'user-a' },
  } as Partial<Request>;
  assert.equal((await invoke(limiter, sameUserOtherIp)).error?.code, 'RATE_LIMITED');

  const otherUser = {
    ip: '203.0.113.9',
    principal: { userId: 'user-b' },
  } as Partial<Request>;
  assert.equal((await invoke(limiter, otherUser)).error, undefined);
  limiter.clear();
});

test('anonymous IP subjects normalize IPv4-mapped addresses and never expose raw IP', async () => {
  const limiter = createAiRateLimiter({
    windowSeconds: 60,
    max: 1,
    now: () => 7_000_000,
    ipHashSecret: 'test-ip-secret',
    startCleanupTimer: false,
  });

  assert.equal((await invoke(limiter, { ip: '203.0.113.7' })).error, undefined);
  assert.equal(
    (await invoke(limiter, { ip: '::ffff:203.0.113.7' })).error?.code,
    'RATE_LIMITED',
  );
  limiter.clear();
});

test('subject helpers produce non-reversible stable keys', () => {
  assert.equal(normalizeIpAddress(' ::FFFF:203.0.113.7 '), '203.0.113.7');
  assert.equal(userSubjectKey('user-1'), 'user:user-1');

  const key = hashClientIp('203.0.113.7', 'secret-one');
  assert.equal(key, hashClientIp('::ffff:203.0.113.7', 'secret-one'));
  assert.notEqual(key, hashClientIp('203.0.113.7', 'secret-two'));
  assert.equal(key.startsWith('ip:'), true);
  assert.equal(key.includes('203.0.113.7'), false);
  assert.throws(() => hashClientIp('203.0.113.7', ''));
  assert.throws(() => hashClientIp('', 'secret-one'));

  assert.equal(
    resolveAiSubjectKey({ userId: 'user-1', ip: '203.0.113.7', ipHashSecret: 'secret' }),
    'user:user-1',
  );
  assert.equal(
    resolveAiSubjectKey({ ip: '203.0.113.7', ipHashSecret: 'secret-one' }),
    key,
  );
});

test('default aiRateLimit middleware factory returns a handler', () => {
  const middleware = aiRateLimit();
  assert.equal(typeof middleware, 'function');
});
