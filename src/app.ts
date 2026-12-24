/// <reference path="./types/express.d.ts" />

import { toNodeHandler } from 'better-auth/node';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { authBodySizeGuard } from './middleware/auth-body-size.js';
import { createCorsMiddleware } from './middleware/cors.js';
import { errorHandler } from './middleware/error-handler.js';
import { notFoundHandler } from './middleware/not-found.js';
import { requestContext } from './middleware/request-context.js';
import { createPaymentWebhookRouter } from './modules/payments/payments.routes.js';
import {
  authNoStore,
  authPathGuard,
  authTokenGuard,
  getAuth,
} from './modules/auth/auth.js';
import {
  healthzRouter,
  readinessRouter,
} from './modules/health/health.routes.js';
import { apiV1Router } from './routes/index.js';

/** Express app assembly. Middleware order follows docs/architecture.md §6.2. */
export function createApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.trustProxyHops > 0 ? env.trustProxyHops : false);

  // Request context and security headers.
  app.use(requestContext);
  app.use(helmet());

  // CORS stays disabled in the default same-origin topology.
  const corsMiddleware = createCorsMiddleware(env.trustedOrigins);
  if (corsMiddleware !== null) {
    app.use(corsMiddleware);
  }

  // Better Auth consumes the raw request body; mount before express.json().
  // authBodySizeGuard enforces the 1 MB cap before any body is buffered.
  app.all(
    '/api/auth/*splat',
    authNoStore,
    authPathGuard,
    authBodySizeGuard,
    authTokenGuard,
    toNodeHandler(getAuth()),
  );

  // Stripe authenticates this endpoint with its signature over the raw body.
  app.use('/api/v1/payments', createPaymentWebhookRouter());

  // Body parsing with a bounded payload size.
  app.use(express.json({ limit: '1mb' }));

  // Operational health probes, outside the versioned API and unauthenticated.
  // Liveness has no database dependency; readiness pings MongoDB.
  app.use('/healthz', healthzRouter);
  app.use('/readyz', readinessRouter);

  // Versioned API routes.
  app.use('/api/v1', apiV1Router);

  // Unmatched routes and centralized error handling.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
