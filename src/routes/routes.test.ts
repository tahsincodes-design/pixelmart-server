import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import express from 'express';
import { env } from '../config/env.js';
import { errorHandler } from '../middleware/error-handler.js';
import { notFoundHandler } from '../middleware/not-found.js';
import { requestContext } from '../middleware/request-context.js';
import { buildOpenApiDocument } from '../openapi.js';
import { createApiV1Router } from './index.js';

test('OpenAPI 3.1 contract covers orders, checkout, catalog, governance and seller products', async () => {
  const document = buildOpenApiDocument();
  assert.equal(document.openapi, '3.1.0');

  const paths = document.paths as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(paths).sort(), [
    '/api/v1/admin/categories',
    '/api/v1/admin/categories/{id}',
    '/api/v1/admin/products',
    '/api/v1/admin/products/{id}',
    '/api/v1/admin/products/{id}/moderation',
    '/api/v1/admin/products/{id}/moderation-assist',
    '/api/v1/ai/catalog-search',
    '/api/v1/ai/listing-assistant',
    '/api/v1/analytics/admin',
    '/api/v1/analytics/buyer',
    '/api/v1/analytics/seller',
    '/api/v1/cart',
    '/api/v1/cart/items/{productId}',
    '/api/v1/categories',
    '/api/v1/checkout/sessions',
    '/api/v1/downloads/{productId}',
    '/api/v1/orders',
    '/api/v1/orders/{id}',
    '/api/v1/orders/{id}/payment-status',
    '/api/v1/orders/{id}/reconcile',
    '/api/v1/products',
    '/api/v1/products/{slug}',
    '/api/v1/seller-applications/admin/applications',
    '/api/v1/seller-applications/admin/applications/{userId}/decision',
    '/api/v1/seller-applications/me',
    '/api/v1/seller/categories',
    '/api/v1/seller/products',
    '/api/v1/seller/products/{id}',
    '/api/v1/seller/products/{id}/archive',
    '/api/v1/seller/products/{id}/deliverable',
    '/api/v1/seller/products/{id}/submit',
    '/api/v1/seller/products/{id}/unpublish',
    '/api/v1/seller/subscription/cancel',
    '/api/v1/seller/subscription/checkout',
    '/api/v1/seller/subscription/confirm',
    '/api/v1/seller/subscription/me',
  ]);
  assert.deepEqual(Object.keys(paths['/api/v1/admin/categories'] ?? {}).sort(), [
    'get',
    'post',
  ]);
  assert.deepEqual(Object.keys(paths['/api/v1/admin/categories/{id}'] ?? {}).sort(), [
    'delete',
    'patch',
  ]);
  assert.deepEqual(Object.keys(paths['/api/v1/admin/products'] ?? {}).sort(), ['get']);
  assert.deepEqual(Object.keys(paths['/api/v1/admin/products/{id}'] ?? {}).sort(), ['get']);
  assert.deepEqual(
    Object.keys(paths['/api/v1/admin/products/{id}/moderation'] ?? {}).sort(),
    ['post'],
  );
  assert.deepEqual(
    Object.keys(paths['/api/v1/admin/products/{id}/moderation-assist'] ?? {}).sort(),
    ['post'],
  );
  assert.deepEqual(
    Object.keys(paths['/api/v1/ai/catalog-search'] ?? {}).sort(),
    ['post'],
  );
  assert.deepEqual(
    Object.keys(paths['/api/v1/orders/{id}/reconcile'] ?? {}).sort(),
    ['post'],
  );
  assert.deepEqual(
    Object.keys(paths['/api/v1/seller/categories'] ?? {}).sort(),
    ['get', 'post'],
  );

  const components = document.components as {
    schemas: Record<string, unknown>;
    securitySchemes: Record<string, unknown>;
  };
  for (const name of [
    'AdminCategory',
    'AdminProduct',
    'Cart',
    'CatalogSearchMeta',
    'ListingAssistantDraft',
    'ModerationAssistResult',
    'CategoryPublic',
    'CheckoutSession',
    'Order',
    'OrderStatus',
    'ErrorEnvelope',
    'PaginationMeta',
    'PreviewMedia',
    'PublicProductCard',
    'PublicProductDetail',
    'SellerProduct',
  ]) {
    assert.ok(name in components.schemas, `Missing schema ${name}`);
  }
  assert.ok('bearerAuth' in components.securitySchemes);

  const artifact = await readFile(new URL('../../openapi.json', import.meta.url), 'utf8');
  assert.deepEqual(JSON.parse(artifact), JSON.parse(JSON.stringify(document)));
});

test('GET /api/v1/openapi.json serves the read-only contract in non-production', async (t) => {
  if (env.isProduction) {
    t.skip('OpenAPI endpoint is disabled in production.');
    return;
  }

  const app = express();
  app.use(requestContext);
  app.use(
    '/api/v1',
    createApiV1Router({
      getDatabase: () => {
        throw new Error('database must not be accessed for the contract endpoint');
      },
    }),
  );
  app.use(notFoundHandler);
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/v1/openapi.json`,
      { headers: { 'X-Request-Id': 'openapi-contract' } },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-request-id'), 'openapi-contract');
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    const body = (await response.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    assert.equal(body.openapi, '3.1.0');
    assert.ok('/api/v1/products' in body.paths);
    assert.ok('/api/v1/ai/catalog-search' in body.paths);
    assert.ok('/api/v1/admin/categories/{id}' in body.paths);
    assert.ok('/api/v1/admin/products/{id}/moderation' in body.paths);
    assert.ok('/api/v1/seller/products/{id}/submit' in body.paths);
    assert.ok('/api/v1/seller/products/{id}/deliverable' in body.paths);
    assert.ok('/api/v1/seller/categories' in body.paths);
    assert.ok('/api/v1/orders/{id}/reconcile' in body.paths);
    assert.ok('/api/v1/downloads/{productId}' in body.paths);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
});
