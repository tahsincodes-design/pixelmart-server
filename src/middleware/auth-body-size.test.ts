import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import express, { type Request } from 'express';
import { AUTH_BODY_SIZE_LIMIT_BYTES, authBodySizeGuard } from './auth-body-size.js';
import { errorHandler } from './error-handler.js';
import { requestContext } from './request-context.js';

interface AuthSurface {
  port: number;
  handlerCalls: () => number;
  receivedBodies: () => string[];
  close: () => Promise<void>;
}

interface RawResponse {
  status: number | undefined;
  body: string;
}

/** Reads the body the way the Better Auth handler would: buffered stash or raw stream. */
async function collectBody(req: Request): Promise<string> {
  if (typeof req.body === 'string') return req.body;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Minimal stand-in for the Better Auth mount: the guard runs first, then a
 * handler that records how often it was reached and which body it received.
 */
async function startAuthSurface(): Promise<AuthSurface> {
  const app = express();
  const receivedBodies: string[] = [];
  let handlerCalls = 0;

  app.use(requestContext);
  app.all('/api/auth/*splat', authBodySizeGuard, async (req, res) => {
    handlerCalls += 1;
    receivedBodies.push(await collectBody(req));
    res.status(200).json({ ok: true });
  });
  app.use(errorHandler);

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');

  return {
    port: address.port,
    handlerCalls: () => handlerCalls,
    receivedBodies: () => receivedBodies,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

/**
 * Sends a request without a Content-Length so Node frames it with
 * `Transfer-Encoding: chunked`, in two writes to produce multiple chunks.
 */
function sendChunked(port: number, path: string, payload: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const clientRequest = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    clientRequest.on('error', reject);
    const splitAt = Math.floor(payload.length / 2);
    clientRequest.write(payload.slice(0, splitAt));
    clientRequest.write(payload.slice(splitAt));
    clientRequest.end();
  });
}

/** The standard oversized-body contract: 413 with the centralized envelope. */
async function assertSizeLimitEnvelope(status: number | undefined, bodyText: string): Promise<void> {
  assert.equal(status, 413);
  const envelope = JSON.parse(bodyText) as {
    error?: { code?: string; message?: string; requestId?: string };
  };
  assert.equal(envelope.error?.code, 'INVALID_INPUT');
  assert.equal(envelope.error?.message, 'Request body exceeds the allowed size.');
  assert.equal(typeof envelope.error?.requestId, 'string');
  assert.ok((envelope.error?.requestId ?? '').length > 0);
}

test('normal-sized auth requests pass through the guard untouched', async () => {
  const surface = await startAuthSurface();
  try {
    const payload = JSON.stringify({ email: 'normal@pixelmart.test', password: 'Abcdef' });
    const response = await fetch(`http://127.0.0.1:${surface.port}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });

    assert.equal(response.status, 200);
    assert.equal(surface.handlerCalls(), 1);
    assert.deepEqual(surface.receivedBodies(), [payload]);
  } finally {
    await surface.close();
  }
});

test('GET auth requests are not body-handled by the guard', async () => {
  const surface = await startAuthSurface();
  try {
    const response = await fetch(`http://127.0.0.1:${surface.port}/api/auth/get-session`);

    assert.equal(response.status, 200);
    assert.equal(surface.handlerCalls(), 1);
  } finally {
    await surface.close();
  }
});

test('a chunked auth body within the limit reaches the handler intact', async () => {
  const surface = await startAuthSurface();
  try {
    const payload = JSON.stringify({ email: 'chunked@pixelmart.test', password: 'Abcdef' });
    const response = await sendChunked(surface.port, '/api/auth/sign-in/email', payload);

    assert.equal(response.status, 200);
    assert.equal(surface.handlerCalls(), 1);
    assert.deepEqual(surface.receivedBodies(), [payload]);
  } finally {
    await surface.close();
  }
});

test('a body of exactly 1 MB is accepted', async () => {
  const surface = await startAuthSurface();
  try {
    const payload = 'x'.repeat(AUTH_BODY_SIZE_LIMIT_BYTES);
    const response = await fetch(`http://127.0.0.1:${surface.port}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });

    assert.equal(response.status, 200);
    assert.equal(surface.handlerCalls(), 1);
    assert.deepEqual(surface.receivedBodies(), [payload]);
  } finally {
    await surface.close();
  }
});

test('a declared Content-Length above 1 MB is rejected before the handler runs', async () => {
  const surface = await startAuthSurface();
  try {
    const oversized = JSON.stringify({
      email: 'oversized@pixelmart.test',
      password: 'Abcdef',
      padding: 'x'.repeat(AUTH_BODY_SIZE_LIMIT_BYTES),
    });
    const response = await fetch(`http://127.0.0.1:${surface.port}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversized,
    });

    await assertSizeLimitEnvelope(response.status, await response.text());
    assert.equal(surface.handlerCalls(), 0, 'An oversized body must never reach the auth handler.');
    assert.deepEqual(surface.receivedBodies(), []);
  } finally {
    await surface.close();
  }
});

test('a chunked body above 1 MB is rejected and never reaches the handler', async () => {
  const surface = await startAuthSurface();
  try {
    const response = await sendChunked(
      surface.port,
      '/api/auth/sign-up/email',
      'x'.repeat(AUTH_BODY_SIZE_LIMIT_BYTES + 1),
    );

    await assertSizeLimitEnvelope(response.status, response.body);
    assert.equal(surface.handlerCalls(), 0, 'An oversized body must never reach the auth handler.');
    assert.deepEqual(surface.receivedBodies(), []);
  } finally {
    await surface.close();
  }
});
