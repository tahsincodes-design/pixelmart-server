import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express, { type RequestHandler } from 'express';
import { errorHandler } from '../../middleware/error-handler.js';
import { notFoundHandler } from '../../middleware/not-found.js';
import { requestContext } from '../../middleware/request-context.js';
import { catalogSearchResponseSchema, type CatalogSearchResponse } from './ai.dto.js';
import { createAiRateLimiter } from './ai-rate-limit.middleware.js';
import { createAiPublicRouter, type AiPublicRouterOptions } from './ai.routes.js';
import type {
  CatalogSearchInput,
  CatalogSearchService,
} from './capabilities/catalog-search.service.js';

const PRODUCT_CARD = {
  id: '67d000000000000000000001',
  title: 'Editorial UI Kit',
  slug: 'editorial-ui-kit',
  priceMinor: 2999,
  currency: 'USD',
  cover: {
    url: 'https://cdn.example/editorial.webp',
    altText: 'Editorial UI Kit',
    width: 1200,
    height: 800,
    sortOrder: 0,
  },
  category: {
    id: '67b000000000000000000001',
    name: 'UI Kits',
    slug: 'ui-kits',
  },
  seller: {
    id: '67c000000000000000000001',
    storeName: 'Studio Pixel',
  },
  createdAt: '2026-12-01T10:00:00.000Z',
};

const AI_RESPONSE: CatalogSearchResponse = catalogSearchResponseSchema.parse({
  data: [PRODUCT_CARD],
  meta: {
    page: 1,
    limit: 24,
    total: 1,
    totalPages: 1,
    aiApplied: true,
    fallback: null,
    plan: {
      keywords: 'ui kit',
      categorySlug: 'ui-kits',
      maxPriceMinor: 3000,
    },
  },
});

function createStubService(): {
  service: CatalogSearchService;
  inputs: CatalogSearchInput[];
} {
  const inputs: CatalogSearchInput[] = [];
  return {
    inputs,
    service: {
      async searchCatalog(input) {
        inputs.push(input);
        return AI_RESPONSE;
      },
    },
  };
}

const testOptionalViewer: RequestHandler = (req, _res, next) => {
  const userId = req.get('X-Test-User');
  if (userId !== undefined) {
    req.principal = {
      userId,
      role: 'buyer',
      sessionId: '67a000000000000000000002',
      blocked: false,
    };
  }
  next();
};

interface Surface {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startAiSurface(
  service: CatalogSearchService,
  options: AiPublicRouterOptions = {},
): Promise<Surface> {
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1/ai', createAiPublicRouter(() => service, options));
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

function postSearch(
  surface: Surface,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${surface.baseUrl}/api/v1/ai/catalog-search`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('POST /api/v1/ai/catalog-search returns the validated public card contract without auth', async () => {
  const { service, inputs } = createStubService();
  const surface = await startAiSurface(service, { optionalViewer: testOptionalViewer });
  try {
    const response = await postSearch(
      surface,
      { q: '  comfy ui kits under $30  ' },
      { 'X-Request-Id': 'ai-search-1' },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-request-id'), 'ai-search-1');
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);

    const body = await response.json();
    assert.deepEqual(catalogSearchResponseSchema.parse(body), AI_RESPONSE);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0]?.q, 'comfy ui kits under $30');
    assert.equal(inputs[0]?.requestId, 'ai-search-1');
    assert.match(inputs[0]?.subjectKey ?? '', /^ip:[0-9a-f]{64}$/);
  } finally {
    await surface.close();
  }
});

test('catalog search accepts an optional valid session subject and tolerates invalid credentials', async () => {
  const { service, inputs } = createStubService();
  const authenticated = await startAiSurface(service, { optionalViewer: testOptionalViewer });
  try {
    const response = await postSearch(
      authenticated,
      { q: 'ui kit' },
      { 'X-Test-User': 'buyer-42' },
    );
    assert.equal(response.status, 200);
    assert.equal(inputs.at(-1)?.subjectKey, 'user:buyer-42');
  } finally {
    await authenticated.close();
  }

  const anonymousInputs: CatalogSearchInput[] = [];
  const anonymousService: CatalogSearchService = {
    async searchCatalog(input) {
      anonymousInputs.push(input);
      return AI_RESPONSE;
    },
  };
  const anonymous = await startAiSurface(anonymousService);
  try {
    const malformed = await postSearch(
      anonymous,
      { q: 'ui kit' },
      { Authorization: 'Bearer not-a-real-token' },
    );
    assert.equal(malformed.status, 200);
    assert.match(anonymousInputs.at(-1)?.subjectKey ?? '', /^ip:[0-9a-f]{64}$/);

    const noCredentials = await postSearch(anonymous, { q: 'ui kit' });
    assert.equal(noCredentials.status, 200);
    assert.match(anonymousInputs.at(-1)?.subjectKey ?? '', /^ip:[0-9a-f]{64}$/);
  } finally {
    await anonymous.close();
  }
});

test('malformed catalog search requests return 400 before rate limiting or service execution', async () => {
  const { service, inputs } = createStubService();
  const rateLimit = createAiRateLimiter({
    windowSeconds: 60,
    max: 1,
    ipHashSecret: 'test-ip-secret',
    startCleanupTimer: false,
  });
  const surface = await startAiSurface(service, { rateLimit, optionalViewer: testOptionalViewer });
  try {
    const invalidBodies: unknown[] = [
      {},
      { q: '' },
      { q: '    ' },
      { q: 42 },
      { q: 'ui kit', extra: true },
      { q: 'x'.repeat(501) },
      { q: 'bad\u0000query' },
      { q: ['ui kit'] },
    ];
    for (const body of invalidBodies) {
      const response = await postSearch(surface, body, { 'X-Request-Id': 'ai-invalid' });
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const payload = (await response.json()) as {
        error: { code: string; message: string; requestId: string; details?: unknown[] };
      };
      assert.equal(payload.error.code, 'VALIDATION_ERROR');
      assert.equal(payload.error.message, 'Request validation failed.');
      assert.equal(payload.error.requestId, 'ai-invalid');
      assert.ok(Array.isArray(payload.error.details) && payload.error.details.length > 0);
    }

    const invalidJson = await postSearch(surface, '{"q":', { 'X-Request-Id': 'ai-json' });
    assert.equal(invalidJson.status, 400);
    const invalidJsonBody = (await invalidJson.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    assert.equal(invalidJsonBody.error.code, 'INVALID_INPUT');
    assert.equal(invalidJsonBody.error.requestId, 'ai-json');
    assert.equal(inputs.length, 0);

    // None of the rejected requests consumed the single allowed rate-limit slot.
    const valid = await postSearch(surface, { q: 'ui kit' });
    assert.equal(valid.status, 200);
    assert.equal(inputs.length, 1);

    const limited = await postSearch(surface, { q: 'ui kit' });
    assert.equal(limited.status, 429);
  } finally {
    rateLimit.clear();
    await surface.close();
  }
});

test('rate limit returns 429 RATE_LIMITED with Retry-After and no provider/service call', async () => {
  const { service, inputs } = createStubService();
  const rateLimit = createAiRateLimiter({
    windowSeconds: 60,
    max: 1,
    ipHashSecret: 'test-ip-secret',
    startCleanupTimer: false,
  });
  const surface = await startAiSurface(service, { rateLimit, optionalViewer: testOptionalViewer });
  try {
    const first = await postSearch(surface, { q: 'ui kit' }, { 'X-Test-User': 'buyer-1' });
    assert.equal(first.status, 200);

    const second = await postSearch(surface, { q: 'ui kit' }, { 'X-Test-User': 'buyer-1' });
    assert.equal(second.status, 429);
    assert.equal(second.headers.get('cache-control'), 'no-store');
    assert.ok(Number(second.headers.get('retry-after')) >= 1);
    const body = (await second.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    assert.equal(body.error.code, 'RATE_LIMITED');
    assert.equal(body.error.message, 'Too many AI requests. Try again shortly.');
    assert.equal(typeof body.error.requestId, 'string');
    assert.equal(inputs.length, 1);

    // A different authenticated subject has an independent bucket.
    const otherUser = await postSearch(surface, { q: 'ui kit' }, { 'X-Test-User': 'buyer-2' });
    assert.equal(otherUser.status, 200);
    assert.equal(inputs.length, 2);
    assert.equal(inputs.at(-1)?.subjectKey, 'user:buyer-2');
  } finally {
    rateLimit.clear();
    await surface.close();
  }
});

test('unknown AI routes still return 404', async () => {
  const { service } = createStubService();
  const surface = await startAiSurface(service, { optionalViewer: testOptionalViewer });
  try {
    const response = await postSearch(surface, { q: 'ui kit' });
    assert.equal(response.status, 200);
    const missing = await fetch(`${surface.baseUrl}/api/v1/ai/other`, { method: 'POST' });
    assert.equal(missing.status, 404);
  } finally {
    await surface.close();
  }
});
