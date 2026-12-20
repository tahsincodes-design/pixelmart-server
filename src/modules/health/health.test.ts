import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express from 'express';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import { apiV1Router } from '../../routes/index.js';
import { createReadinessRouter, healthzRouter } from './health.routes.js';

interface HealthSurface {
  baseUrl: string;
  close: () => Promise<void>;
}

interface SuccessBody {
  data: {
    status: string;
    timestamp: string;
  };
}

interface ErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

/**
 * Builds the operational surface exactly as app.ts mounts it (outside
 * /api/v1) without connecting to MongoDB or instantiating Better Auth.
 */
async function startHealthSurface(
  readinessProbe: () => Promise<boolean>,
): Promise<HealthSurface> {
  const app = express();

  app.use(requestContext);
  app.use('/healthz', healthzRouter);
  app.use('/readyz', createReadinessRouter(readinessProbe));
  app.use('/api/v1', apiV1Router);
  app.use(notFoundHandler);
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

test('GET /healthz returns 200 without requiring MongoDB', async () => {
  const surface = await startHealthSurface(async () => {
    throw new Error('The readiness probe must not run for liveness checks.');
  });

  try {
    const response = await fetch(`${surface.baseUrl}/healthz`, {
      headers: { 'X-Request-Id': 'healthz-liveness-test' },
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-request-id'), 'healthz-liveness-test');

    const body = (await response.json()) as SuccessBody;
    assert.equal(body.data.status, 'ok');
    assert.equal(typeof body.data.timestamp, 'string');
  } finally {
    await surface.close();
  }
});

test('GET /readyz returns 200 when dependencies are ready', async () => {
  const surface = await startHealthSurface(async () => true);

  try {
    const response = await fetch(`${surface.baseUrl}/readyz`);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');

    const body = (await response.json()) as SuccessBody;
    assert.equal(body.data.status, 'ready');
    assert.equal(typeof body.data.timestamp, 'string');
  } finally {
    await surface.close();
  }
});

test('GET /readyz returns 503 without secrets while liveness stays 200', async () => {
  const surface = await startHealthSurface(async () => false);

  try {
    const [readyResponse, healthResponse] = await Promise.all([
      fetch(`${surface.baseUrl}/readyz`),
      fetch(`${surface.baseUrl}/healthz`),
    ]);

    assert.equal(healthResponse.status, 200);
    assert.equal(readyResponse.status, 503);
    assert.equal(readyResponse.headers.get('cache-control'), 'no-store');

    const rawBody = await readyResponse.text();
    assert.doesNotMatch(rawBody, /mongodb(\+srv)?:\/\//i);
    assert.doesNotMatch(rawBody, /password=/i);
    assert.doesNotMatch(rawBody, /stack/i);

    const body = JSON.parse(rawBody) as ErrorBody;
    assert.equal(body.error.code, 'SERVICE_UNAVAILABLE');
    assert.equal(body.error.message, 'Service is not ready.');
    assert.equal(typeof body.error.requestId, 'string');
  } finally {
    await surface.close();
  }
});

test('health endpoints are accessible without authentication', async () => {
  const surface = await startHealthSurface(async () => true);

  try {
    for (const path of ['/healthz', '/readyz']) {
      const response = await fetch(`${surface.baseUrl}${path}`, {
        headers: { Authorization: 'Bearer invalid-token' },
      });
      assert.equal(response.status, 200, `${path} must not require authentication`);
    }
  } finally {
    await surface.close();
  }
});

test('legacy GET /api/v1/health is no longer canonical', async () => {
  const surface = await startHealthSurface(async () => true);

  try {
    const legacyResponse = await fetch(`${surface.baseUrl}/api/v1/health`);
    assert.equal(legacyResponse.status, 404);

    const body = (await legacyResponse.json()) as ErrorBody;
    assert.equal(body.error.code, 'NOT_FOUND');

    const canonicalResponse = await fetch(`${surface.baseUrl}/healthz`);
    assert.equal(canonicalResponse.status, 200);
  } finally {
    await surface.close();
  }
});
