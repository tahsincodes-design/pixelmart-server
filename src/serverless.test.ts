import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Express } from 'express';
import { createApp } from './app.js';
import { createVercelHandler } from './serverless.js';

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void> | void;

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startServer(handler: Handler): Promise<TestServer> {
  const server = createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch(() => {
      if (!response.headersSent) response.statusCode = 500;
      response.end();
    });
  });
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

test('createApp() initializes without MongoDB and health/auth/API fail safely before connecting', async () => {
  const app = createApp();
  const surface = await startServer(app);

  try {
    const health = await fetch(`${surface.baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    const healthBody = (await health.json()) as { data: { status: string } };
    assert.equal(healthBody.data.status, 'ok');

    const products = await fetch(`${surface.baseUrl}/api/v1/products`);
    assert.equal(products.status, 503);
    const productsBody = (await products.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(productsBody.error.code, 'SERVICE_UNAVAILABLE');
    assert.equal(productsBody.error.message, 'Database is unavailable.');

    const session = await fetch(`${surface.baseUrl}/api/auth/get-session`);
    assert.equal(session.status, 503);
    const sessionBody = (await session.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(sessionBody.error.code, 'SERVICE_UNAVAILABLE');
    assert.equal(sessionBody.error.message, 'Database is unavailable.');
  } finally {
    await surface.close();
  }
});

test('Vercel handler construction does not require a database connection', () => {
  const handler = createVercelHandler();
  assert.equal(typeof handler, 'function');
});

test('Vercel handler serves /healthz without touching MongoDB', async () => {
  let connectCalls = 0;
  const app = createApp();
  const handler = createVercelHandler({
    app,
    connectDatabase: async () => {
      connectCalls += 1;
      throw new Error('MongoDB must not be contacted for liveness checks.');
    },
  });
  const surface = await startServer(handler);

  try {
    for (const path of ['/healthz', '/healthz/']) {
      const response = await fetch(`${surface.baseUrl}${path}`);
      assert.equal(response.status, 200, `${path} must stay live without MongoDB`);
      const body = (await response.json()) as { data: { status: string } };
      assert.equal(body.data.status, 'ok');
    }
    assert.equal(connectCalls, 0);
  } finally {
    await surface.close();
  }
});

test('Vercel handler connects MongoDB before invoking the Express app', async () => {
  let connected = false;
  let appCalls = 0;
  const fakeApp = ((_request: IncomingMessage, response: ServerResponse) => {
    appCalls += 1;
    assert.equal(connected, true, 'Express must only run after connectDatabase resolves');
    response.statusCode = 200;
    response.end('ok');
  }) as unknown as Express;

  const handler = createVercelHandler({
    app: fakeApp,
    connectDatabase: async () => {
      connected = true;
    },
  });
  const surface = await startServer(handler);

  try {
    const response = await fetch(`${surface.baseUrl}/api/v1/products`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ok');
    assert.equal(appCalls, 1);
  } finally {
    await surface.close();
  }
});

test('Vercel handler returns the standard 503 envelope when MongoDB is unavailable', async () => {
  let appCalls = 0;
  const fakeApp = (() => {
    appCalls += 1;
  }) as unknown as Express;

  const handler = createVercelHandler({
    app: fakeApp,
    connectDatabase: async () => {
      throw new Error('connection refused');
    },
  });
  const surface = await startServer(handler);

  try {
    const response = await fetch(`${surface.baseUrl}/api/v1/products`);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);

    const body = (await response.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(body.error.code, 'SERVICE_UNAVAILABLE');
    assert.equal(body.error.message, 'Database is unavailable.');
    assert.equal(appCalls, 0);
  } finally {
    await surface.close();
  }
});
