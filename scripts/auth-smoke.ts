import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { toNodeHandler } from 'better-auth/node';
import { memoryAdapter, type MemoryDB } from 'better-auth/adapters/memory';
import { errorHandler } from '../src/middleware/error-handler.js';
import { requestContext } from '../src/middleware/request-context.js';
import { AUTH_BODY_SIZE_LIMIT_BYTES, authBodySizeGuard } from '../src/middleware/auth-body-size.js';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017';
process.env.DB_NAME = 'PixelMartAuthSmoke';
process.env.BETTER_AUTH_URL = 'http://localhost:4000/api/auth';
process.env.BETTER_AUTH_SECRET = 'smoke-test-secret-with-at-least-thirty-two-characters';
process.env.TRUSTED_ORIGINS = 'http://localhost:3000';
process.env.JWT_ISSUER = 'http://localhost:4000';
process.env.JWT_AUDIENCE = 'pixelmart-api-smoke';
process.env.JWT_JWKS_URL = 'http://localhost:4000/api/auth/jwks';
process.env.AUTH_RATE_LIMIT_ENABLED = 'false';
process.env.GOOGLE_CLIENT_ID = '';
process.env.GOOGLE_CLIENT_SECRET = '';

const [
  { authNoStore, authPathGuard, createAuth, createAuthTokenGuard },
  { createCorsMiddleware },
] =
  await Promise.all([
    import('../src/modules/auth/auth.js'),
    import('../src/middleware/cors.js'),
  ]);

const memoryDb: MemoryDB = {
  users: [],
  auth_accounts: [],
  auth_sessions: [],
  auth_verifications: [],
  jwks: [],
};
const auth = createAuth(memoryAdapter(memoryDb));
const app = express();
const cors = createCorsMiddleware(['http://localhost:3000']);
if (cors !== null) app.use(cors);
app.use(requestContext);
function getRequestHeaders(req: express.Request): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(','));
  }
  return headers;
}
const smokeTokenGuard = createAuthTokenGuard({
  resolveSession: (req) => auth.api.getSession({ headers: getRequestHeaders(req) }),
  async getUserState(userId) {
    const user = memoryDb.users?.find((candidate) => Reflect.get(candidate, 'id') === userId);
    if (user === undefined) return null;
    return {
      blocked: Reflect.get(user, 'blocked') === true,
      deleted: Reflect.get(user, 'deletedAt') != null,
    };
  },
});
app.all(
  '/api/auth/*splat',
  authNoStore,
  authPathGuard,
  authBodySizeGuard,
  smokeTokenGuard,
  toNodeHandler(auth),
);
app.use(errorHandler);

const server = createServer(app);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (address === null || typeof address === 'string') {
  throw new Error('Smoke-test server did not bind to a TCP port.');
}

const endpoint = `http://127.0.0.1:${address.port}/api/auth`;
const request = (path: string, init?: RequestInit): Promise<Response> => {
  const headers = new Headers(init?.headers);
  if (!headers.has('Origin')) headers.set('Origin', 'http://localhost:3000');
  if (init?.body !== undefined) headers.set('Content-Type', 'application/json');
  return fetch(`${endpoint}${path}`, { ...init, headers });
};

function getSessionCookie(response: Response): string {
  const setCookie = response.headers
    .getSetCookie()
    .find((value) => value.includes('session_token='));
  assert.ok(setCookie, 'Auth response should set a session cookie.');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  return setCookie.split(';', 1)[0]!;
}

try {
  const preflight = await request('/sign-in/email', {
    method: 'OPTIONS',
    headers: {
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');

  const shortPassword = await request('/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({ name: 'Smoke User', email: 'short@pixelmart.test', password: 'abcDe' }),
  });
  assert.ok(shortPassword.status >= 400, 'Passwords shorter than 6 characters must be rejected.');

  const missingUppercase = await request('/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({ name: 'Smoke User', email: 'weak@pixelmart.test', password: 'abcdef' }),
  });
  assert.ok(missingUppercase.status >= 400, 'Passwords without an uppercase letter must be rejected.');

  const longPassword = await request('/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Smoke User',
      email: 'long@pixelmart.test',
      password: `A${'x'.repeat(127)}a`,
    }),
  });
  assert.ok(longPassword.status >= 400, 'Passwords longer than 128 characters must be rejected.');

  const attemptedPrivilegeEscalation = await request('/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Smoke User',
      email: 'privilege@pixelmart.test',
      password: 'Valid-smoke-password',
      role: 'admin',
      blocked: true,
      accountStatus: 'active',
    }),
  });
  assert.equal(attemptedPrivilegeEscalation.status, 400);

  const registration = await request('/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Smoke User',
      email: 'smoke@pixelmart.test',
      password: 'Abcdef',
      image: 'https://pixelmart.test/avatar.png',
    }),
  });
  assert.equal(registration.status, 200);
  assert.equal(registration.headers.get('cache-control'), 'no-store');
  const registrationBody = (await registration.json()) as {
    user: { id: string; role: string; email: string; name: string; image: string | null };
  };
  assert.equal(registrationBody.user.role, 'buyer');
  assert.equal(registrationBody.user.email, 'smoke@pixelmart.test');
  assert.equal(registrationBody.user.name, 'Smoke User');
  assert.equal(registrationBody.user.image, 'https://pixelmart.test/avatar.png');
  const storedUser = memoryDb.users?.[0];
  assert.ok(storedUser);
  assert.equal(storedUser.blocked, false);
  assert.equal(storedUser.deletedAt, null);
  assert.equal(storedUser.governanceRevision, 0);
  assert.equal(storedUser.schemaVersion, 1);
  const registrationCookie = getSessionCookie(registration);

  const maximumPassword = await request('/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Max Password',
      email: 'max-password@pixelmart.test',
      password: `A${'x'.repeat(126)}a`,
    }),
  });
  assert.equal(maximumPassword.status, 200);

  const login = await request('/sign-in/email', {
    method: 'POST',
    body: JSON.stringify({ email: 'smoke@pixelmart.test', password: 'Abcdef' }),
  });
  assert.equal(login.status, 200);
  const sessionCookie = getSessionCookie(login);

  const sessionResponse = await request('/get-session', {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(sessionResponse.status, 200);
  const sessionBody = (await sessionResponse.json()) as {
    user: { id: string; role: string };
    session: { id: string };
  };
  assert.equal(sessionBody.user.role, 'buyer');

  const tokenResponse = await request('/token', {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(tokenResponse.status, 200);
  const tokenBody = (await tokenResponse.json()) as { token: string };
  const tokenPayload = JSON.parse(
    Buffer.from(tokenBody.token.split('.')[1]!, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  assert.equal(tokenPayload.sub, registrationBody.user.id);
  assert.equal(tokenPayload.role, 'buyer');
  assert.equal(tokenPayload.sid, sessionBody.session.id);
  assert.equal(tokenPayload.iss, 'http://localhost:4000');
  assert.equal(tokenPayload.aud, 'pixelmart-api-smoke');
  assert.equal('email' in tokenPayload, false, 'JWT payload should not expose the full user object.');

  assert.ok(storedUser);
  assert.equal(Reflect.set(storedUser, 'blocked', true), true);
  const blockedTokenResponse = await request('/token', {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(blockedTokenResponse.status, 403);
  const blockedSessionResponse = await request('/get-session', {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(blockedSessionResponse.status, 200);

  const jwks = await request('/jwks');
  assert.equal(jwks.status, 200);
  const jwksBody = (await jwks.json()) as { keys: Array<{ x?: string; d?: string }> };
  assert.ok(jwksBody.keys.length > 0);
  assert.equal('d' in jwksBody.keys[0]!, false, 'JWKS response must not expose private key material.');

  const logout = await request('/sign-out', {
    method: 'POST',
    headers: { Cookie: sessionCookie },
    body: JSON.stringify({}),
  });
  assert.equal(logout.status, 200);

  const loggedOutSession = await request('/get-session', {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(await loggedOutSession.json(), null);

  for (const blockedPath of ['/request-password-reset', '/verify-email', '/reset-password']) {
    const response = await request(blockedPath, { method: 'POST', body: JSON.stringify({}) });
    assert.equal(response.status, 404, `${blockedPath} must not be reachable.`);
  }
  const googleWhenUnconfigured = await request('/sign-in/social', {
    method: 'POST',
    body: JSON.stringify({ provider: 'google' }),
  });
  assert.equal(googleWhenUnconfigured.status, 404);

  const deniedCors = await request('/get-session', {
    headers: { Origin: 'https://untrusted.invalid' },
  });
  assert.equal(deniedCors.headers.get('access-control-allow-origin'), null);
  assert.ok(registrationCookie.length > 0);

  // STEP-28 (audit finding C-2 / S-1): oversized auth bodies are rejected with
  // the standard 413 envelope before Better Auth can buffer them.
  const usersBeforeOversized = memoryDb.users?.length ?? 0;

  const oversizedDeclared = await request('/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Oversized User',
      email: 'oversized@pixelmart.test',
      password: 'Abcdef',
      padding: 'x'.repeat(AUTH_BODY_SIZE_LIMIT_BYTES),
    }),
  });
  assert.equal(oversizedDeclared.status, 413);
  const oversizedEnvelope = (await oversizedDeclared.json()) as {
    error: { code: string; message: string; requestId: string };
  };
  assert.equal(oversizedEnvelope.error.code, 'INVALID_INPUT');
  assert.equal(oversizedEnvelope.error.message, 'Request body exceeds the allowed size.');
  assert.ok(oversizedEnvelope.error.requestId.length > 0);

  // Bodies without a Content-Length (chunked transfer encoding) are capped too.
  const oversizedChunked = await new Promise<{
    status: number | undefined;
    body: string;
  }>((resolve, reject) => {
    const clientRequest = httpRequest(
      {
        host: '127.0.0.1',
        port: address.port,
        path: '/api/auth/sign-up/email',
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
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
    const payload = 'x'.repeat(AUTH_BODY_SIZE_LIMIT_BYTES + 1);
    const splitAt = Math.floor(payload.length / 2);
    clientRequest.write(payload.slice(0, splitAt));
    clientRequest.write(payload.slice(splitAt));
    clientRequest.end();
  });
  assert.equal(oversizedChunked.status, 413);
  assert.equal(
    memoryDb.users?.length ?? 0,
    usersBeforeOversized,
    'Oversized bodies must never reach the Better Auth handler.',
  );

  // The auth surface keeps working normally after oversized rejections.
  const registrationAfterOversized = await request('/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Post Limit User',
      email: 'post-limit@pixelmart.test',
      password: 'Abcdef',
    }),
  });
  assert.equal(registrationAfterOversized.status, 200);

  console.log('Authentication smoke passed: registration, login, sessions, JWT/JWKS, CORS, and blocked flows.');
} finally {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
